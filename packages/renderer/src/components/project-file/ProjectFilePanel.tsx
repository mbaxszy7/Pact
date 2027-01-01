import {
  AlertTriangle,
  ArrowUpRight,
  ChevronLeft,
  Code2,
  FileText,
  FileWarning,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Monitor,
  RotateCcw,
  RotateCw,
  Smartphone,
  TextWrap,
  X,
} from 'lucide-react'
import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  buildFileLineRangeCommentAnchor,
  formatLocalImageBytes,
  isLocalSvgImagePath,
  type FileCommentAnchor,
  type ProjectFile,
  type ProjectImage,
} from '@pact/contracts'

import type { PreviewTabViewMode } from '../../app/preview-tabs'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { FileLocation } from './file-location'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { useCodeReviewEntry } from '../code-review/CodeReviewEntryContext'
import {
  isRichPayloadWithinBudget,
  readCurrentDocumentTheme,
  utf8ByteLength,
} from '../conversation/rich-media/rich-media-types'
import { sanitizeSvgDocument } from '../conversation/rich-media/svg-sanitizer'
import { ScrollArea } from '../ui/ScrollArea'
import { FileMoreMenu } from './FileMoreMenu'
import { OpenInSplitButton } from './OpenInSplitButton'
import { NATIVE_PLAIN_LINE_LIMIT, PlainFileViewer } from './PlainFileViewer'
import { projectFileLanguage } from './project-file-language'
import { ProjectBinaryFallback } from './ProjectBinaryFallback'
import { ProjectHtmlViewer, type HtmlViewportMode } from './ProjectHtmlViewer'
import { ProjectImageViewer, revealLabelForPlatform } from './ProjectImageViewer'
import { evaluateMarkdownPreviewAdmission, ProjectMarkdownViewer } from './ProjectMarkdownViewer'

const ProjectCodeViewer = lazy(async () => {
  const module = await import('./ProjectCodeViewer')
  return { default: module.ProjectCodeViewer }
})

export type FileCommentSaveOutcome = boolean | string | { conflict: true }

export interface ProjectFilePanelState {
  target: ProjectFileTarget
  file?: ProjectFile | undefined
  image?: ProjectImage | undefined
  loading: boolean
  error?: string | undefined
  requestId?: number | undefined
}

interface ProjectFileCommentOptions {
  commentId?: string | undefined
  sessionId?: string | undefined
  requestId?: string | undefined
  mode?: 'create' | 'edit' | undefined
}

interface ProjectFilePanelProps {
  state: ProjectFilePanelState
  expanded: boolean
  projectId?: string | undefined
  sessionId?: string | undefined
  worktreeId?: string | undefined
  platform?: string | undefined
  tabStrip?: ReactNode | undefined
  viewMode?: PreviewTabViewMode | undefined
  onViewModeChange?: ((mode: PreviewTabViewMode) => void) | undefined
  htmlViewport?: HtmlViewportMode | undefined
  onHtmlViewportChange?: ((viewport: HtmlViewportMode) => void) | undefined
  dirtyOnDisk?: boolean | undefined
  reloadNonce?: number | undefined
  onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
  onStartComment?: (() => void) | undefined
  onClose: () => void
  onCloseTab?: (() => void) | undefined
  onBackToSideChat?: (() => void) | undefined
  backLabel?: string | undefined
  onExpandedChange: (expanded: boolean) => void
  onRetry: () => void
  onCreateComment: (
    anchor: FileCommentAnchor,
    body: string,
    options?: ProjectFileCommentOptions,
  ) => Promise<FileCommentSaveOutcome>
  onNotice?: ((message: string) => void) | undefined
  commentingDisabled?: boolean | undefined
}

interface PendingFileCommentSubmit {
  requestId: string
  body: string
  mode: 'create' | 'edit'
}

interface FileCommentDraft {
  fileKey: string
  draftId: string
  commentId: string
  persisted: boolean
  pendingSubmit?: PendingFileCommentSubmit | undefined
  anchor: FileCommentAnchor
  quote: string
  body: string
  findingId?: string | undefined
  changedAfterReview?: boolean | undefined
}

const MAX_COMMENT_DRAFTS = 8

function putBoundedCommentDraft(
  drafts: ReadonlyMap<string, FileCommentDraft>,
  fileKey: string,
  draft: FileCommentDraft,
): { next: Map<string, FileCommentDraft>; evictedBlocked: boolean } {
  const next = new Map(drafts)
  if (next.has(fileKey)) {
    next.delete(fileKey)
    next.set(fileKey, draft)
    return { next, evictedBlocked: false }
  }
  while (next.size >= MAX_COMMENT_DRAFTS) {
    let emptyKey: string | undefined
    for (const [key, entry] of next) {
      if (entry.body.trim().length === 0) {
        emptyKey = key
        break
      }
    }
    if (emptyKey === undefined) {
      return { next: new Map(drafts), evictedBlocked: true }
    }
    next.delete(emptyKey)
  }
  next.set(fileKey, draft)
  return { next, evictedBlocked: false }
}

class CodeViewerBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: string },
  { failed: boolean; failedKey?: string | undefined }
> {
  override state: { failed: boolean; failedKey?: string | undefined } = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { failed: boolean; failedKey?: string | undefined },
  ): { failed: boolean; failedKey?: string | undefined } | null {
    if (state.failed && state.failedKey === undefined) {
      return { failed: true, failedKey: props.resetKey }
    }
    if (state.failed && state.failedKey !== props.resetKey) {
      return { failed: false, failedKey: undefined }
    }
    return null
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

function resolveViewerLanguage(file: ProjectFile | undefined): string | undefined {
  if (!file) return undefined
  return (
    projectFileLanguage(file.relativePath, file.content) ??
    (file.lineCount > NATIVE_PLAIN_LINE_LIMIT ? 'plaintext' : undefined)
  )
}

export function ProjectFilePanel({
  state,
  expanded,
  projectId,
  sessionId,
  worktreeId,
  platform,
  tabStrip,
  viewMode: controlledViewMode,
  onViewModeChange,
  htmlViewport: controlledHtmlViewport,
  onHtmlViewportChange,
  dirtyOnDisk = false,
  reloadNonce = 0,
  onOpenProjectFile,
  onStartComment,
  onClose,
  onCloseTab,
  onBackToSideChat,
  backLabel,
  onExpandedChange,
  onRetry,
  onCreateComment,
  onNotice,
  commentingDisabled = false,
}: ProjectFilePanelProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const codeReviewEntry = useCodeReviewEntry()
  const [wrapPlain, setWrapPlain] = useState(false)
  const [svgCheckerboard, setSvgCheckerboard] = useState(false)
  const [uncontrolledViewport, setUncontrolledViewport] = useState<HtmlViewportMode>('desktop')
  const htmlViewport = controlledHtmlViewport ?? uncontrolledViewport
  const setHtmlViewport = (next: HtmlViewportMode): void => {
    if (onHtmlViewportChange) onHtmlViewportChange(next)
    else setUncontrolledViewport(next)
  }

  const isBinaryFile = Boolean(state.file?.binaryFallback)
  const viewerLanguage = isBinaryFile ? undefined : resolveViewerLanguage(state.file)
  const isHtmlPath = Boolean(state.file && /\.html?$/iu.test(state.file.relativePath))
  const isMarkdownPath = Boolean(state.file && /\.mdx?$/iu.test(state.file.relativePath))
  const isSvgPath = Boolean(state.file && isLocalSvgImagePath(state.file.relativePath))

  // Compute exact UTF-8 byte length and Markdown complexity admission ONCE per immutable `state.file`.
  const fileContentBytes = useMemo(
    () =>
      state.file && !state.file.binaryFallback ? utf8ByteLength(state.file.content) : undefined,
    [state.file],
  )
  const markdownAdmission = useMemo(
    () =>
      state.file && !state.file.binaryFallback && isMarkdownPath
        ? evaluateMarkdownPreviewAdmission(state.file.content, fileContentBytes)
        : undefined,
    [state.file, isMarkdownPath, fileContentBytes],
  )

  const canPreviewHtml = Boolean(
    state.file && !state.loading && !state.error && !isBinaryFile && isHtmlPath,
  )
  const canPreviewMarkdown = Boolean(
    state.file && !state.loading && !state.error && !isBinaryFile && isMarkdownPath,
  )
  const canPreviewSvg = Boolean(
    state.file &&
    !state.loading &&
    !state.error &&
    !isBinaryFile &&
    isSvgPath &&
    isRichPayloadWithinBudget(state.file.content, fileContentBytes),
  )
  const targetIsSvg = isLocalSvgImagePath(state.target.path, {
    literalPath: !/^file:/iu.test(state.target.path),
  })
  const targetIsHtml = /\.html?$/iu.test(state.target.path)
  const targetIsMarkdown = /\.mdx?$/iu.test(state.target.path)
  const isLargeMarkdown = Boolean(
    canPreviewMarkdown && markdownAdmission && !markdownAdmission.withinRenderBudget,
  )

  const previewRequestKey = `${state.requestId ?? ''}:${state.target.path}:${state.target.initialView ?? ''}`
  const defaultPreviewMode: PreviewTabViewMode =
    targetIsHtml || targetIsSvg
      ? state.target.initialView === 'code' || state.target.lineStart !== undefined
        ? 'code'
        : 'preview'
      : targetIsMarkdown
        ? state.target.initialView === 'code' ||
          state.target.lineStart !== undefined ||
          isLargeMarkdown
          ? 'code'
          : 'preview'
        : state.target.initialView === 'preview'
          ? 'preview'
          : 'code'
  const [uncontrolledViewState, setUncontrolledViewState] = useState<{
    key: string
    mode: PreviewTabViewMode
  }>({
    key: previewRequestKey,
    mode: defaultPreviewMode,
  })
  if (uncontrolledViewState.key !== previewRequestKey) {
    setUncontrolledViewState({
      key: previewRequestKey,
      mode: defaultPreviewMode,
    })
  }
  const activeViewMode: PreviewTabViewMode = controlledViewMode ?? uncontrolledViewState.mode
  const setActiveViewMode = (mode: PreviewTabViewMode): void => {
    if (onViewModeChange) onViewModeChange(mode)
    else setUncontrolledViewState({ key: previewRequestKey, mode })
  }

  const supportsPreviewToggle = canPreviewHtml || canPreviewMarkdown || canPreviewSvg
  const showingHtmlPreview = canPreviewHtml && activeViewMode === 'preview'
  const showingMarkdownPreview = canPreviewMarkdown && activeViewMode === 'preview'
  const showingSvgPreview = canPreviewSvg && activeViewMode === 'preview'

  const sanitizedSvg = useMemo(() => {
    if (!showingSvgPreview || !state.file) return null
    return sanitizeSvgDocument(state.file.content, { theme: readCurrentDocumentTheme() })
  }, [showingSvgPreview, state.file])

  const fileMetaLine = useMemo(() => {
    if (!state.file) return undefined
    if (state.file.binaryFallback) {
      const ext = state.file.binaryFallback.extension.replace(/^\./u, '').toUpperCase() || 'BIN'
      return `${ext} · ${formatLocalImageBytes(state.file.binaryFallback.byteLength)}`
    }
    const sizeText = formatLocalImageBytes(fileContentBytes ?? 0)
    if (canPreviewHtml) return `HTML · ${sizeText} · ${t('file.preview.meta_html_sandbox')}`
    if (canPreviewMarkdown) {
      return `Markdown · ${sizeText} · ${t('file.preview.meta_lines', { count: state.file.lineCount })}`
    }
    if (canPreviewSvg) return `SVG · ${sizeText}`
    return `${sizeText} · ${t('file.preview.meta_lines', { count: state.file.lineCount })}`
  }, [canPreviewHtml, canPreviewMarkdown, canPreviewSvg, fileContentBytes, state.file, t])

  const showContent = Boolean(state.file && !state.loading && !state.error)
  const showImage = Boolean(state.image && !state.loading && !state.error)
  const isShowingRichPreview = showingHtmlPreview || showingMarkdownPreview || showingSvgPreview
  const currentFileKey =
    state.file && !state.file.binaryFallback
      ? `${state.file.relativePath}:${state.file.contentHash}`
      : undefined
  const [activatedCodeFileKey, setActivatedCodeFileKey] = useState<string | undefined>()
  const [hasActiveCommentDrafts, setHasActiveCommentDrafts] = useState(false)

  const wantsCodeViewerVisible =
    !isBinaryFile &&
    !isShowingRichPreview &&
    (showContent ||
      (state.loading &&
        activeViewMode === 'code' &&
        !targetIsHtml &&
        !targetIsSvg &&
        !targetIsMarkdown))
  if (
    showContent &&
    currentFileKey &&
    !isShowingRichPreview &&
    !isBinaryFile &&
    activatedCodeFileKey !== currentFileKey
  ) {
    setActivatedCodeFileKey(currentFileKey)
  }

  // Retain the last loaded Monaco file ONLY once code mode has been entered so Preview-only
  // Markdown/HTML/SVG documents never lazily import or mount hidden Monaco editors.
  const [retained, setRetained] = useState<
    | {
        file: ProjectFile
        target: ProjectFileTarget
        language: string | undefined
        requestId?: number | undefined
      }
    | undefined
  >(undefined)
  const canHydrateRetained = Boolean(
    showContent &&
    state.file &&
    !state.file.binaryFallback &&
    (!isShowingRichPreview || activatedCodeFileKey === currentFileKey),
  )
  if (
    canHydrateRetained &&
    state.file &&
    (retained?.file !== state.file ||
      retained.target !== state.target ||
      retained.language !== viewerLanguage ||
      retained.requestId !== state.requestId)
  ) {
    setRetained({
      file: state.file,
      target: state.target,
      language: viewerLanguage,
      requestId: state.requestId,
    })
  }

  const shouldMountCodeViewer =
    wantsCodeViewerVisible ||
    (currentFileKey !== undefined && activatedCodeFileKey === currentFileKey) ||
    hasActiveCommentDrafts
  const activeContent = shouldMountCodeViewer
    ? canHydrateRetained && state.file && !state.file.binaryFallback
      ? {
          file: state.file,
          target: state.target,
          language: viewerLanguage,
          requestId: state.requestId,
        }
      : !isBinaryFile && retained && (Boolean(retained.language) || hasActiveCommentDrafts)
        ? retained
        : undefined
    : undefined

  const editorTarget = useMemo(() => {
    if (!state.file || state.file.binaryFallback || !projectId) return undefined
    const kind = state.file.sourceKind
    if (kind === 'external') return undefined
    if (kind === 'worktree') {
      if (!state.file.sourceWorktreeId || !state.file.sourceRelativePath) return undefined
      return {
        projectId,
        sessionId: undefined,
        worktreeId: state.file.sourceWorktreeId,
        relativePath: state.file.sourceRelativePath,
      }
    }
    if (kind === 'main') {
      if (!state.file.sourceRelativePath) return undefined
      return {
        projectId,
        sessionId: undefined,
        worktreeId: undefined,
        relativePath: state.file.sourceRelativePath,
      }
    }
    if (state.file.isExternal) return undefined
    const rel =
      state.file.sourceRelativePath ??
      state.file.anchorPath ??
      state.file.relativePath.replaceAll('\\', '/')
    if (!rel) return undefined
    return {
      projectId,
      sessionId,
      worktreeId,
      relativePath: rel,
    }
  }, [projectId, sessionId, state.file, worktreeId])

  const displayPath =
    state.image?.absolutePath ??
    state.file?.absolutePath ??
    state.image?.relativePath ??
    state.file?.relativePath ??
    state.target.path
  const fileLabel = state.image?.relativePath ?? state.file?.relativePath ?? state.target.path
  const subtitlePath = (
    state.file?.sourceKind === 'main' ||
    state.file?.sourceKind === 'worktree' ||
    state.file?.sourceKind === 'current'
      ? state.file.relativePath
      : displayPath
  ).replaceAll('\\', '/')
  const lineLabel = formatLineLabel(state.file?.lineStart, state.file?.lineEnd, t)
  const canRevealLocal = Boolean(
    !isRemoteHost &&
    sessionId &&
    typeof window !== 'undefined' &&
    typeof window.pact?.revealLocalFile === 'function',
  )
  const canOpenHtmlBrowser = Boolean(
    !isRemoteHost &&
    canPreviewHtml &&
    sessionId &&
    typeof window !== 'undefined' &&
    typeof window.pact?.openLocalHtmlInBrowser === 'function',
  )

  const handleCopyPath = async (): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(displayPath)
      return true
    } catch {
      onNotice?.(t('file.image.copy_failed'))
      return false
    }
  }

  const handleRevealTarget = async (): Promise<void> => {
    if (!sessionId || !window.pact?.revealLocalFile) return
    try {
      const targetPath = state.file?.absolutePath ?? state.file?.sourceRelativePath ?? displayPath
      const targetWorktree =
        state.file?.sourceKind === 'worktree'
          ? state.file.sourceWorktreeId
          : state.file?.sourceKind === 'main'
            ? undefined
            : worktreeId
      const result = await window.pact.revealLocalFile({
        sessionId,
        path: targetPath,
        ...(projectId ? { projectId } : {}),
        ...(targetWorktree ? { worktreeId: targetWorktree } : {}),
      })
      if (!result.ok) onNotice?.(result.error.message)
    } catch {
      onNotice?.(t('file.preview.unavailable'))
    }
  }

  const handleOpenInBrowser = async (): Promise<void> => {
    if (!sessionId || !window.pact?.openLocalHtmlInBrowser) return
    try {
      const targetPath = state.file?.absolutePath ?? state.file?.sourceRelativePath ?? displayPath
      const targetWorktree =
        state.file?.sourceKind === 'worktree'
          ? state.file.sourceWorktreeId
          : state.file?.sourceKind === 'main'
            ? undefined
            : worktreeId
      const result = await window.pact.openLocalHtmlInBrowser({
        sessionId,
        path: targetPath,
        ...(projectId ? { projectId } : {}),
        ...(targetWorktree ? { worktreeId: targetWorktree } : {}),
      })
      if (!result.ok) onNotice?.(result.error.message)
    } catch {
      onNotice?.(t('file.preview.unavailable'))
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col" aria-labelledby="project-file-title">
      {onBackToSideChat ? (
        <div className="flex h-10 shrink-0 items-center border-b border-border px-3">
          <button
            type="button"
            className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-control px-2 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            onClick={onBackToSideChat}
          >
            <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {backLabel ?? t('file.back_to_side_chat')}
          </button>
        </div>
      ) : null}
      {tabStrip}
      {showImage && state.image ? (
        <ProjectImageViewer
          image={state.image}
          targetPath={state.target.path}
          requestId={state.requestId}
          sessionId={sessionId}
          projectId={projectId}
          worktreeId={worktreeId}
          platform={platform}
          dirtyOnDisk={dirtyOnDisk}
          onClose={onClose}
          onRetry={onRetry}
          onNotice={onNotice}
        />
      ) : (
        <>
          <header className="@container relative z-20 flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`grid size-7 shrink-0 place-items-center rounded-lg ${
                  isBinaryFile
                    ? 'bg-status-warning-muted text-status-warning-foreground'
                    : 'bg-status-info-muted text-status-info-foreground'
                }`}
              >
                {canPreviewSvg ? (
                  <ImageIcon aria-hidden="true" className="size-4" strokeWidth={1.75} />
                ) : canPreviewHtml ? (
                  <Code2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
                ) : isBinaryFile ? (
                  <FileWarning aria-hidden="true" className="size-4" strokeWidth={1.75} />
                ) : (
                  <FileText aria-hidden="true" className="size-4" strokeWidth={1.75} />
                )}
              </span>
              <div className="min-w-0">
                <h2 id="project-file-title" className="truncate text-body font-medium text-primary">
                  {fileName(fileLabel)}
                </h2>
                <p
                  className="mt-0.5 truncate font-mono text-caption text-tertiary"
                  title={displayPath}
                >
                  {subtitlePath}
                  {lineLabel ? ` · ${lineLabel}` : ''}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {supportsPreviewToggle ? (
                <div
                  data-pact-preview-mode-switch
                  className="mr-0.5 inline-flex rounded-lg bg-surface-muted p-0.5 ring-1 ring-inset ring-border"
                >
                  <button
                    type="button"
                    data-pact-preview-mode="preview"
                    aria-pressed={activeViewMode === 'preview'}
                    className={`h-6 cursor-pointer rounded-md px-1.5 text-[11.5px] font-medium transition-colors ${
                      activeViewMode === 'preview'
                        ? 'bg-surface-raised text-primary shadow-xs'
                        : 'text-secondary hover:text-primary'
                    }`}
                    onClick={() => setActiveViewMode('preview')}
                  >
                    {t('message.preview.tab_preview')}
                  </button>
                  <button
                    type="button"
                    data-pact-preview-mode="code"
                    aria-pressed={activeViewMode === 'code'}
                    className={`h-6 cursor-pointer rounded-md px-1.5 text-[11.5px] font-medium transition-colors ${
                      activeViewMode === 'code'
                        ? 'bg-surface-raised text-primary shadow-xs'
                        : 'text-secondary hover:text-primary'
                    }`}
                    onClick={() => setActiveViewMode('code')}
                  >
                    {t('message.preview.tab_code')}
                  </button>
                </div>
              ) : null}

              {showingHtmlPreview ? (
                <button
                  type="button"
                  data-pact-html-viewport-toggle
                  aria-pressed={htmlViewport === 'mobile'}
                  aria-label={
                    htmlViewport === 'mobile'
                      ? t('file.preview.viewport_desktop_aria')
                      : t('file.preview.viewport_mobile_aria')
                  }
                  title={
                    htmlViewport === 'mobile'
                      ? t('file.preview.viewport_desktop_aria')
                      : t('file.preview.viewport_mobile_aria')
                  }
                  className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-control transition-colors ${
                    htmlViewport === 'mobile'
                      ? 'bg-status-info-muted text-status-info-foreground'
                      : 'text-secondary hover:bg-surface-muted hover:text-primary'
                  }`}
                  onClick={() => setHtmlViewport(htmlViewport === 'mobile' ? 'desktop' : 'mobile')}
                >
                  {htmlViewport === 'mobile' ? (
                    <Monitor aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  ) : (
                    <Smartphone aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  )}
                </button>
              ) : null}

              {showContent &&
              !isBinaryFile &&
              editorTarget &&
              !state.file?.isExternal &&
              !onBackToSideChat &&
              codeReviewEntry.canOpenCodeReview ? (
                <button
                  type="button"
                  data-pact-open-code-review-btn
                  title={t('code_review.entry.open_workbench_title')}
                  aria-label={t('code_review.entry.open_workbench')}
                  className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-control border border-border bg-surface-raised px-1.5 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus @[480px]:px-2"
                  onClick={() =>
                    codeReviewEntry.openCodeReview({
                      initialPath: editorTarget.relativePath,
                      initialLine: state.file?.lineStart ?? state.target.lineStart,
                    })
                  }
                >
                  <span className="hidden @[480px]:inline">{t('code_review.header.title')}</span>
                  <ArrowUpRight
                    aria-hidden="true"
                    className="size-3.5 shrink-0 opacity-75"
                    strokeWidth={1.75}
                  />
                </button>
              ) : null}

              {showContent && !supportsPreviewToggle && !isBinaryFile && editorTarget ? (
                <OpenInSplitButton
                  projectId={editorTarget.projectId}
                  sessionId={editorTarget.sessionId}
                  worktreeId={editorTarget.worktreeId}
                  targetKind="file"
                  relativePath={editorTarget.relativePath}
                  line={state.file?.lineStart ?? state.target.lineStart}
                  column={state.target.startColumn}
                  copyText={displayPath}
                  platform={platform}
                  onNotice={onNotice}
                />
              ) : null}

              {showContent && dirtyOnDisk ? (
                <button
                  type="button"
                  data-pact-preview-reload
                  aria-label={t('file.preview.reload_aria')}
                  title={t('file.preview.updated_notice')}
                  className="pact-pressable relative grid size-7 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
                  onClick={onRetry}
                >
                  <RotateCw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  <span
                    data-pact-reload-dirty-dot
                    aria-hidden="true"
                    className="absolute top-1 right-1 size-1.5 rounded-full bg-status-info"
                  />
                </button>
              ) : null}

              {showContent ? (
                <FileMoreMenu
                  copyPath={displayPath}
                  metaLine={fileMetaLine}
                  platform={platform}
                  canOpenInBrowser={canOpenHtmlBrowser}
                  onOpenInBrowser={() => void handleOpenInBrowser()}
                  canRevealFile={canRevealLocal}
                  onRevealFile={() => void handleRevealTarget()}
                  showCheckerboardOption={showingSvgPreview}
                  checkerboard={svgCheckerboard}
                  onToggleCheckerboard={() => setSvgCheckerboard((current) => !current)}
                  onReload={onRetry}
                  onNotice={onNotice}
                />
              ) : null}

              {!supportsPreviewToggle &&
              !isBinaryFile &&
              state.file &&
              !state.loading &&
              !state.error &&
              !viewerLanguage ? (
                <button
                  className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-control hover:bg-surface-muted hover:text-primary ${wrapPlain ? 'bg-surface-muted text-primary' : 'text-secondary'}`}
                  type="button"
                  aria-label={wrapPlain ? t('file.wrap.stop_aria') : t('file.wrap.start_aria')}
                  aria-pressed={wrapPlain}
                  title={wrapPlain ? t('file.wrap.stop_title') : t('file.wrap.start_title')}
                  onClick={() => setWrapPlain((current) => !current)}
                >
                  <TextWrap aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </button>
              ) : null}

              <button
                className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
                type="button"
                aria-label={
                  expanded ? t('file.preview.restore_aria') : t('file.preview.expand_aria')
                }
                title={expanded ? t('file.preview.restore_title') : t('file.preview.expand_title')}
                onClick={() => onExpandedChange(!expanded)}
              >
                {expanded ? (
                  <Minimize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                ) : (
                  <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                )}
              </button>
              <button
                className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
                type="button"
                aria-label={t('file.preview.close_aria')}
                title={t('file.preview.close_title')}
                onClick={onClose}
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              </button>
            </div>
          </header>

          {dirtyOnDisk && showContent ? (
            <div
              data-pact-file-dirty-strip
              className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-status-info-muted px-3 py-1.5 text-caption text-status-info-foreground"
            >
              <span>{t('file.preview.updated_notice')}</span>
              <button
                type="button"
                data-pact-file-dirty-refresh
                className="cursor-pointer rounded-md bg-focus px-2 py-0.5 text-[11.5px] font-medium text-white hover:opacity-90"
                onClick={onRetry}
              >
                {t('file.preview.refresh_now')}
              </button>
            </div>
          ) : isLargeMarkdown && activeViewMode === 'code' && showContent ? (
            <div className="flex shrink-0 items-center border-b border-border bg-surface-muted/60 px-3 py-1.5 text-caption text-secondary">
              <span>{t('file.preview.markdown_large_notice')}</span>
            </div>
          ) : null}

          {state.loading && (!activeContent || !wantsCodeViewerVisible) ? (
            <FileLoadingState label={t('file.preview.loading')} />
          ) : null}
          {state.error && !state.loading ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-section">
              <div className="w-full max-w-72 text-center" role="alert">
                <span className="mx-auto grid size-10 place-items-center rounded-pill bg-status-warning-muted text-status-warning-foreground">
                  <AlertTriangle aria-hidden="true" className="size-5" strokeWidth={1.65} />
                </span>
                <h3 className="mt-group text-body font-medium text-primary">
                  {t('file.preview.unavailable')}
                </h3>
                <p className="mt-1 text-caption leading-relaxed text-secondary">{state.error}</p>
                <div className="mt-section flex flex-wrap items-center justify-center gap-2">
                  {canRevealLocal ? (
                    <button
                      className="pact-pressable inline-flex h-9 cursor-pointer items-center gap-2 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90"
                      type="button"
                      onClick={() => void handleRevealTarget()}
                    >
                      <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                      {revealLabelForPlatform(platform, t)}
                    </button>
                  ) : null}
                  <button
                    className="pact-pressable inline-flex h-9 cursor-pointer items-center gap-2 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
                    type="button"
                    onClick={onRetry}
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    {t('common.retry')}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          {showContent && isBinaryFile && state.file ? (
            <ProjectBinaryFallback
              file={state.file}
              platform={platform}
              onCopyPath={handleCopyPath}
              onRevealFile={canRevealLocal ? () => void handleRevealTarget() : undefined}
            />
          ) : null}
          {showingHtmlPreview && state.file ? (
            <ProjectHtmlViewer
              html={state.file.content}
              title={fileName(fileLabel)}
              viewport={htmlViewport}
              reloadKey={reloadNonce}
              onOpenInBrowser={canOpenHtmlBrowser ? () => void handleOpenInBrowser() : undefined}
              onShortcut={(action) => {
                if (action === 'escape') onClose()
                else if (action === 'close-preview') (onCloseTab ?? onClose)()
                else if (action === 'toggle-expand') onExpandedChange(!expanded)
              }}
              onNotice={onNotice}
            />
          ) : null}
          {showingMarkdownPreview && state.file ? (
            <ProjectMarkdownViewer
              file={state.file}
              admission={markdownAdmission}
              onOpenProjectFile={(target) => onOpenProjectFile?.(target)}
              onSwitchToCode={() => setActiveViewMode('code')}
            />
          ) : null}
          {showingSvgPreview && state.file ? (
            <ScrollArea
              inset="sheet"
              data-pact-svg-file-preview
              className={`relative min-h-0 flex-1 p-6 ${
                svgCheckerboard ? 'pact-image-checkerboard' : 'bg-canvas/40'
              }`}
              viewportClassName="flex items-center justify-center"
            >
              {sanitizedSvg ? (
                <div className="rounded-xl border border-border bg-surface-raised p-4 shadow-xs">
                  <img
                    src={sanitizedSvg.dataUrl}
                    alt={fileName(fileLabel)}
                    className="block max-h-[70dvh] max-w-full object-contain"
                  />
                </div>
              ) : (
                <p className="text-caption text-secondary">{t('file.image.svg_invalid')}</p>
              )}
            </ScrollArea>
          ) : null}
          {activeContent ? (
            <div
              className={
                wantsCodeViewerVisible
                  ? 'relative flex min-h-0 flex-1 flex-col overflow-hidden'
                  : 'hidden'
              }
              aria-busy={state.loading ? 'true' : undefined}
            >
              <div
                className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
                inert={state.loading && activeContent.target.path !== state.target.path}
                aria-hidden={
                  state.loading && activeContent.target.path !== state.target.path
                    ? 'true'
                    : undefined
                }
              >
                <FileContent
                  file={activeContent.file}
                  target={activeContent.target}
                  requestId={activeContent.requestId}
                  language={activeContent.language}
                  wrapPlain={wrapPlain}
                  onCreateComment={onCreateComment}
                  onStartComment={onStartComment}
                  onDraftsPresenceChange={setHasActiveCommentDrafts}
                  commentingDisabled={commentingDisabled || state.loading}
                />
              </div>
              {state.loading && activeContent.target.path !== state.target.path ? (
                <div className="absolute inset-0 z-10 flex bg-surface" aria-busy="true">
                  <FileLoadingState label={t('file.preview.loading')} />
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  )
}

function FileContent({
  file,
  target,
  requestId,
  language,
  wrapPlain,
  onCreateComment,
  onStartComment,
  onDraftsPresenceChange,
  commentingDisabled,
}: {
  file: ProjectFile
  target: ProjectFileTarget
  requestId?: number | undefined
  language: string | undefined
  wrapPlain: boolean
  onCreateComment: (
    anchor: FileCommentAnchor,
    body: string,
    options?: ProjectFileCommentOptions,
  ) => Promise<FileCommentSaveOutcome>
  onStartComment?: (() => void) | undefined
  onDraftsPresenceChange?: ((hasDrafts: boolean) => void) | undefined
  commentingDisabled: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const autoStartLine = target.autoComment?.startLine
  const autoEndLine = target.autoComment?.endLine
  const clampTargetStartLine = target.clampLineRange ? target.lineStart : undefined
  const clampTargetEndLine = target.clampLineRange ? target.lineEnd : undefined
  const location = useMemo<FileLocation | undefined>(() => {
    const rawStart = file.lineStart ?? autoStartLine ?? clampTargetStartLine
    const rawEnd = file.lineEnd ?? autoEndLine ?? clampTargetEndLine
    if (rawStart === undefined) return undefined
    const lineStart =
      file.lineCount > 0 ? Math.min(Math.max(1, rawStart), file.lineCount) : rawStart
    const lineEnd =
      rawEnd !== undefined
        ? file.lineCount > 0
          ? Math.min(Math.max(lineStart, rawEnd), file.lineCount)
          : Math.max(lineStart, rawEnd)
        : undefined
    return {
      lineStart,
      lineEnd,
      startColumn: target.startColumn,
      endColumn: target.endColumn,
    }
  }, [
    file.lineStart,
    file.lineEnd,
    file.lineCount,
    autoStartLine,
    autoEndLine,
    clampTargetStartLine,
    clampTargetEndLine,
    target.startColumn,
    target.endColumn,
  ])
  const fileKey = `${file.relativePath}:${file.contentHash}`
  const [draftsByKey, setDraftsByKey] = useState<ReadonlyMap<string, FileCommentDraft>>(
    () => new Map(),
  )
  const [draftLimitNotice, setDraftLimitNotice] = useState<string | undefined>()
  const [pendingReplacement, setPendingReplacement] = useState<
    | {
        fileKey: string
        anchor: FileCommentAnchor
        quote: string
        findingId?: string | undefined
        changedAfterReview?: boolean | undefined
      }
    | undefined
  >()
  const [savingRequest, setSavingRequest] = useState<
    { requestId: string; draftId: string; fileKey: string } | undefined
  >()
  const savingRequestRef = useRef<
    { requestId: string; draftId: string; fileKey: string } | undefined
  >(undefined)
  const [handledAutoCommentKey, setHandledAutoCommentKey] = useState<string | undefined>()
  const commentTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const selection = draftsByKey.get(fileKey)
  const selectionFindingId = selection?.findingId
  const selectionStartLine = selection?.anchor.startLine
  const selectionEndLine = selection?.anchor.endLine
  const selectionStartColumn = selection?.anchor.startColumn
  const selectionEndColumn = selection?.anchor.endColumn
  const effectiveLocation = useMemo<FileLocation | undefined>(
    () =>
      location ??
      (selectionFindingId && selectionStartLine !== undefined
        ? {
            lineStart: selectionStartLine,
            lineEnd: selectionEndLine,
            startColumn: selectionStartColumn,
            endColumn: selectionEndColumn,
          }
        : undefined),
    [
      location,
      selectionFindingId,
      selectionStartLine,
      selectionEndLine,
      selectionStartColumn,
      selectionEndColumn,
    ],
  )
  const activePendingReplacement =
    pendingReplacement?.fileKey === fileKey ? pendingReplacement : undefined
  const savingCurrent =
    savingRequest?.fileKey === fileKey && savingRequest.draftId === selection?.draftId

  const clearDraftForKey = (key: string): void => {
    setDraftsByKey((current) => {
      if (!current.has(key)) return current
      const next = new Map(current)
      next.delete(key)
      return next
    })
    setPendingReplacement((current) => (current?.fileKey === key ? undefined : current))
    setDraftLimitNotice(undefined)
  }

  const startCommentDraft = (
    anchor: FileCommentAnchor,
    quote: string,
    meta?: { findingId?: string | undefined; changedAfterReview?: boolean | undefined },
  ): void => {
    onStartComment?.()
    const existing = draftsByKey.get(fileKey)
    if (existing && existing.body.trim().length > 0) {
      setPendingReplacement({
        fileKey,
        anchor,
        quote,
        findingId: meta?.findingId,
        changedAfterReview: meta?.changedAfterReview,
      })
      return
    }
    const newDraft: FileCommentDraft = {
      fileKey,
      draftId: crypto.randomUUID(),
      commentId: crypto.randomUUID(),
      persisted: false,
      anchor,
      quote,
      body: '',
      findingId: meta?.findingId,
      changedAfterReview: meta?.changedAfterReview,
    }
    const preview = putBoundedCommentDraft(draftsByKey, fileKey, newDraft)
    if (preview.evictedBlocked) {
      setDraftLimitNotice(t('file.comment.draft_limit', { max: MAX_COMMENT_DRAFTS }))
      return
    }
    setPendingReplacement(undefined)
    setDraftLimitNotice(undefined)
    setDraftsByKey((current) => {
      const result = putBoundedCommentDraft(current, fileKey, newDraft)
      return result.evictedBlocked ? current : result.next
    })
  }

  const autoComment = target.autoComment
  const autoCommentKey = autoComment
    ? `${requestId ?? ''}:${fileKey}:${autoComment.findingId}:${autoComment.startLine}:${autoComment.endLine}`
    : undefined
  if (
    autoComment &&
    autoCommentKey &&
    !commentingDisabled &&
    !file.isExternal &&
    handledAutoCommentKey !== autoCommentKey
  ) {
    setHandledAutoCommentKey(autoCommentKey)
    const rawStartLine = autoComment.startLine
    const rawEndLine = autoComment.endLine
    const clampedStartLine =
      file.lineCount > 0 ? Math.min(Math.max(1, rawStartLine), file.lineCount) : rawStartLine
    const clampedEndLine =
      file.lineCount > 0
        ? Math.min(Math.max(clampedStartLine, rawEndLine), file.lineCount)
        : rawEndLine
    const built = buildFileLineRangeCommentAnchor(file, clampedStartLine, clampedEndLine)
    if (!built.ok) {
      setDraftLimitNotice(built.message)
    } else {
      startCommentDraft(built.anchor, built.anchor.quote, {
        findingId: autoComment.findingId,
        changedAfterReview: autoComment.changedAfterReview,
      })
    }
  }

  useEffect(() => {
    let hasUnsaved = false
    for (const draft of draftsByKey.values()) {
      if (draft.body.trim().length > 0 || Boolean(draft.pendingSubmit)) {
        hasUnsaved = true
        break
      }
    }
    onDraftsPresenceChange?.(hasUnsaved)
  }, [draftsByKey, onDraftsPresenceChange])

  useEffect(() => {
    if (selection?.draftId) {
      commentTextareaRef.current?.focus()
    }
  }, [selection?.draftId])

  const saveSelection = async (): Promise<void> => {
    if (!selection?.body.trim() || commentingDisabled || savingRequestRef.current) return
    const reusedSubmit =
      selection.pendingSubmit && selection.pendingSubmit.body === selection.body
        ? selection.pendingSubmit
        : undefined
    const pendingSubmit: PendingFileCommentSubmit = reusedSubmit ?? {
      requestId: crypto.randomUUID(),
      body: selection.body,
      mode: selection.persisted ? 'edit' : 'create',
    }
    const submitted = {
      ...selection,
      requestId: pendingSubmit.requestId,
      mode: pendingSubmit.mode,
      sessionId: file.sessionId,
    }
    const token = {
      requestId: submitted.requestId,
      draftId: submitted.draftId,
      fileKey: submitted.fileKey,
    }
    savingRequestRef.current = token
    setSavingRequest(token)
    if (!reusedSubmit) {
      setDraftsByKey((current) => {
        const live = current.get(submitted.fileKey)
        if (!live || live.draftId !== submitted.draftId) return current
        const next = new Map(current)
        next.set(submitted.fileKey, { ...live, pendingSubmit })
        return next
      })
    }
    try {
      const saved = await onCreateComment(submitted.anchor, submitted.body, {
        commentId: submitted.commentId,
        sessionId: submitted.sessionId,
        requestId: submitted.requestId,
        mode: submitted.mode,
      })
      if (saved === false) return
      if (typeof saved === 'object' && saved !== null && 'conflict' in saved) {
        setDraftsByKey((current) => {
          const live = current.get(submitted.fileKey)
          if (
            !live ||
            live.draftId !== submitted.draftId ||
            live.commentId !== submitted.commentId
          ) {
            return current
          }
          const next = new Map(current)
          next.set(submitted.fileKey, {
            ...live,
            draftId: crypto.randomUUID(),
            pendingSubmit: undefined,
          })
          return next
        })
        return
      }
      const succeeded = saved === true || (typeof saved === 'string' && saved.length > 0)
      if (!succeeded) return
      const savedCommentId = typeof saved === 'string' ? saved : submitted.commentId
      setDraftsByKey((current) => {
        const live = current.get(submitted.fileKey)
        if (!live || live.draftId !== submitted.draftId || live.commentId !== submitted.commentId) {
          return current
        }
        const next = new Map(current)
        if (live.body === submitted.body) {
          next.delete(submitted.fileKey)
        } else {
          // User kept editing after submit: keep the persisted commentId so the next save edits instead of duplicating.
          next.set(submitted.fileKey, {
            ...live,
            draftId: crypto.randomUUID(),
            commentId: savedCommentId,
            persisted: true,
            pendingSubmit: undefined,
          })
        }
        return next
      })
      setPendingReplacement((current) =>
        current?.fileKey === submitted.fileKey ? undefined : current,
      )
      setDraftLimitNotice(undefined)
    } finally {
      if (savingRequestRef.current?.requestId === submitted.requestId) {
        savingRequestRef.current = undefined
        setSavingRequest(undefined)
      }
    }
  }
  const plainTextFallback = (
    <PlainFileViewer
      key={`${file.relativePath}:${file.contentHash}:${effectiveLocation?.lineStart ?? ''}:${effectiveLocation?.lineEnd ?? ''}`}
      file={file}
      location={effectiveLocation}
      wrapLines={language ? true : wrapPlain}
    />
  )

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-surface" data-pact-surface>
      {language ? (
        <CodeViewerBoundary
          resetKey={`${file.relativePath}:${file.updatedAt}`}
          fallback={plainTextFallback}
        >
          <Suspense fallback={<FileLoadingState label={t('file.code_viewer.loading_label')} />}>
            <ProjectCodeViewer
              path={file.relativePath}
              content={file.content}
              contentHash={file.contentHash}
              language={language}
              location={effectiveLocation}
              openRequest={requestId ?? target}
              activeCommentRange={selection?.anchor}
              onCreateComment={
                language === 'plaintext' || commentingDisabled || file.isExternal
                  ? undefined
                  : (range) =>
                      startCommentDraft(
                        {
                          type: 'file',
                          path: file.anchorPath ?? file.relativePath.replace(/\\/gu, '/'),
                          contentHash: file.contentHash,
                          startLine: range.startLine,
                          startColumn: range.startColumn,
                          endLine: range.endLine,
                          endColumn: range.endColumn,
                          quote: range.quote,
                        },
                        range.quote,
                      )
              }
            />
          </Suspense>
        </CodeViewerBoundary>
      ) : (
        plainTextFallback
      )}
      {draftLimitNotice && !selection ? (
        <div
          role="alert"
          className="absolute inset-x-3 bottom-3 z-20 flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3 py-2.5 text-caption text-status-warning-foreground shadow-popover"
        >
          <span>{draftLimitNotice}</span>
          <button
            type="button"
            aria-label={t('file.comment.dismiss_notice_aria')}
            className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
            onClick={() => setDraftLimitNotice(undefined)}
          >
            <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      ) : null}
      {selection ? (
        <section className="absolute inset-x-3 bottom-3 z-20 rounded-xl border border-border bg-surface-raised p-3 shadow-popover">
          {draftLimitNotice ? (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-2 text-caption text-status-warning-foreground"
            >
              <span>{draftLimitNotice}</span>
              <button
                type="button"
                aria-label={t('file.comment.dismiss_notice_aria')}
                className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-raised hover:text-primary"
                onClick={() => setDraftLimitNotice(undefined)}
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              </button>
            </div>
          ) : null}
          {activePendingReplacement ? (
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-2 text-caption">
              <span className="text-primary">{t('file.comment.replace_prompt')}</span>
              <div className="flex gap-1.5">
                <button
                  type="button"
                  className="pact-pressable h-7 cursor-pointer rounded-control px-2 text-secondary hover:bg-surface-raised hover:text-primary"
                  onClick={() => setPendingReplacement(undefined)}
                >
                  {t('file.comment.keep_editing')}
                </button>
                <button
                  type="button"
                  className="pact-pressable h-7 cursor-pointer rounded-control bg-surface-inverse px-2 font-medium text-inverse"
                  onClick={() => {
                    const replacement = activePendingReplacement
                    setPendingReplacement(undefined)
                    setDraftLimitNotice(undefined)
                    setDraftsByKey((current) => {
                      const result = putBoundedCommentDraft(current, fileKey, {
                        fileKey,
                        draftId: crypto.randomUUID(),
                        commentId: crypto.randomUUID(),
                        persisted: false,
                        anchor: replacement.anchor,
                        quote: replacement.quote,
                        body: '',
                        findingId: replacement.findingId,
                        changedAfterReview: replacement.changedAfterReview,
                      })
                      return result.evictedBlocked ? current : result.next
                    })
                  }}
                >
                  {t('file.comment.discard_replace')}
                </button>
              </div>
            </div>
          ) : null}
          {selection.changedAfterReview ? (
            <div className="mb-2 rounded-lg bg-status-warning-muted px-2.5 py-1.5 text-caption text-status-warning-foreground">
              {t('file.comment.changed_since_review')}
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            <p
              className="min-w-0 flex-1 line-clamp-2 text-caption text-secondary"
              title={selection.quote}
            >
              {t('file.comment.on_quote', { quote: selection.quote })}
            </p>
            {selection.findingId ? (
              <span className="shrink-0 rounded-md bg-surface-muted px-1.5 py-0.5 font-mono text-[11px] text-secondary">
                {selection.findingId} · L{selection.anchor.startLine}
                {selection.anchor.endLine !== selection.anchor.startLine
                  ? `–${selection.anchor.endLine}`
                  : ''}
              </span>
            ) : null}
          </div>
          <textarea
            ref={commentTextareaRef}
            className="mt-2 min-h-16 w-full resize-y rounded-control bg-surface-muted p-2 text-caption text-primary outline-none focus:outline-2 focus:outline-focus"
            value={selection.body}
            disabled={commentingDisabled}
            placeholder={t('file.comment.placeholder')}
            onChange={(event) => {
              const body = event.target.value
              setDraftsByKey((current) => {
                const live = current.get(fileKey)
                if (!live) return current
                const nextPendingSubmit =
                  live.pendingSubmit && live.pendingSubmit.body === body
                    ? live.pendingSubmit
                    : undefined
                const result = putBoundedCommentDraft(current, fileKey, {
                  ...live,
                  body,
                  pendingSubmit: nextPendingSubmit,
                })
                return result.evictedBlocked ? current : result.next
              })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !savingCurrent) clearDraftForKey(fileKey)
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void saveSelection()
              }
            }}
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-caption text-tertiary">{t('file.comment.shortcut_hint')}</p>
            <div className="flex gap-2">
              <button
                className="pact-pressable h-8 cursor-pointer rounded-control px-3 text-caption text-secondary hover:bg-surface-muted"
                type="button"
                disabled={commentingDisabled || savingCurrent}
                onClick={() => clearDraftForKey(fileKey)}
              >
                {t('common.cancel')}
              </button>
              <button
                className="pact-pressable h-8 cursor-pointer rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse disabled:opacity-40"
                type="button"
                disabled={!selection.body.trim() || commentingDisabled || savingCurrent}
                onClick={() => void saveSelection()}
              >
                {savingCurrent ? t('common.saving') : t('file.comment.save')}
              </button>
            </div>
          </div>
        </section>
      ) : null}
    </div>
  )
}

function FileLoadingState({ label }: { label: string }): React.JSX.Element {
  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-hidden p-panel" aria-busy="true">
      <p className="sr-only">{label}</p>
      {Array.from({ length: 12 }, (_, index) => (
        <div
          // The uneven widths evoke code without flashing placeholder text.
          key={index}
          className="h-3 animate-pulse rounded-pill bg-surface-muted"
          style={{ width: `${48 + ((index * 17) % 45)}%` }}
        />
      ))}
    </div>
  )
}

function fileName(path: string): string {
  const cleaned = path.replace(/^\[[^\]]+\]\s*/u, '')
  const name = cleaned.split(/[\\/]/u).at(-1)
  return name || cleaned || path
}

function formatLineLabel(
  lineStart: number | undefined,
  lineEnd: number | undefined,
  t: I18nRuntime['t'],
): string | undefined {
  if (!lineStart) return undefined
  return lineEnd && lineEnd !== lineStart
    ? t('file.line_range', { start: lineStart, end: lineEnd })
    : t('file.line_single', { line: lineStart })
}
