import { AlertTriangle, Code2, Grid2x2, ImageOff } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import {
  formatLocalImageBytes,
  isLocalRasterImagePath,
  isLocalSvgImagePath,
  type ProjectFile,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type { ProjectFileTarget } from '../conversation/MessageMarkdown'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  isRichPayloadWithinBudget,
  readCurrentDocumentTheme,
  utf8ByteLength,
} from '../conversation/rich-media/rich-media-types'
import { sanitizeSvgDocument } from '../conversation/rich-media/svg-sanitizer'
import { RichPreviewProvider } from '../conversation/rich-media/WorkspaceImageEmbed'
import { ProjectBinaryFallback } from '../project-file/ProjectBinaryFallback'
import { ProjectHtmlViewer, type HtmlViewportMode } from '../project-file/ProjectHtmlViewer'
import { CodeLensImageStage } from '../project-file/ProjectImageViewer'
import {
  evaluateMarkdownPreviewAdmission,
  ProjectMarkdownViewer,
} from '../project-file/ProjectMarkdownViewer'

export type CodeReviewTextPreviewKind = 'markdown' | 'svg' | 'html'
export type CodeReviewViewMode = 'diff' | 'file' | 'preview'

export function detectCodeReviewTextPreviewKind(
  path: string | undefined,
): CodeReviewTextPreviewKind | undefined {
  if (!path) return undefined
  if (/\.mdx?$/iu.test(path)) return 'markdown'
  if (isLocalSvgImagePath(path, { literalPath: true })) return 'svg'
  if (/\.html?$/iu.test(path)) return 'html'
  return undefined
}

export interface CodeReviewRichCapabilities {
  readonly isRasterImage: boolean
  readonly isDeletedImage: boolean
  readonly textPreviewKind: CodeReviewTextPreviewKind | undefined
  readonly canPreviewText: boolean
  readonly defaultUntouchedMode: 'file' | 'preview'
}

export function resolveCodeReviewRichCapabilities(input: {
  readonly path: string | undefined
  readonly content: string
  readonly changeKind?: WorkspaceFileChange['kind'] | undefined
  readonly isBinaryFallback: boolean
  readonly hasFileError: boolean
  readonly isFileLoading: boolean
}): CodeReviewRichCapabilities {
  const isRasterImage = Boolean(
    input.path && isLocalRasterImagePath(input.path, { literalPath: true }),
  )
  const isDeletedImage = isRasterImage && input.changeKind === 'deleted'
  const textPreviewKind = isRasterImage ? undefined : detectCodeReviewTextPreviewKind(input.path)

  if (
    !textPreviewKind ||
    input.changeKind === 'deleted' ||
    input.isBinaryFallback ||
    input.hasFileError ||
    input.isFileLoading
  ) {
    return {
      isRasterImage,
      isDeletedImage,
      textPreviewKind,
      canPreviewText: false,
      defaultUntouchedMode: 'file',
    }
  }

  const contentBytes = utf8ByteLength(input.content)
  if (textPreviewKind === 'markdown') {
    const admission = evaluateMarkdownPreviewAdmission(input.content, contentBytes)
    return {
      isRasterImage: false,
      isDeletedImage: false,
      textPreviewKind,
      canPreviewText: true,
      defaultUntouchedMode: admission.withinRenderBudget ? 'preview' : 'file',
    }
  }

  if (textPreviewKind === 'svg') {
    const withinBudget = isRichPayloadWithinBudget(input.content, contentBytes)
    return {
      isRasterImage: false,
      isDeletedImage: false,
      textPreviewKind,
      canPreviewText: withinBudget,
      defaultUntouchedMode: withinBudget ? 'preview' : 'file',
    }
  }

  // HTML defaults to Code so Angular *.component.html templates keep syntax highlighting & LSP,
  // while offering one-click sandboxed Preview in the walkthrough bar.
  return {
    isRasterImage: false,
    isDeletedImage: false,
    textPreviewKind,
    canPreviewText: true,
    defaultUntouchedMode: 'file',
  }
}

export function formatCodeReviewPreviewSummary(input: {
  readonly path: string | undefined
  readonly textPreviewKind: CodeReviewTextPreviewKind | undefined
  readonly content: string
  readonly lineCount?: number | undefined
  readonly binaryFallbackFile?: ProjectFile | undefined
  readonly imageMeta?: string | undefined
  readonly isDeletedImage: boolean
}): string | undefined {
  if (input.isDeletedImage) {
    const ext = input.path?.split('.').at(-1)?.toUpperCase() || 'IMAGE'
    return ext
  }
  if (input.imageMeta) return input.imageMeta
  if (input.binaryFallbackFile?.binaryFallback) {
    const ext =
      input.binaryFallbackFile.binaryFallback.extension.replace(/^\./u, '').toUpperCase() || 'BIN'
    return `${ext} · ${formatLocalImageBytes(input.binaryFallbackFile.binaryFallback.byteLength)}`
  }
  if (input.textPreviewKind) {
    const sizeText = formatLocalImageBytes(utf8ByteLength(input.content))
    if (input.textPreviewKind === 'markdown') {
      return input.lineCount !== undefined
        ? `Markdown · ${sizeText} · ${input.lineCount}L`
        : `Markdown · ${sizeText}`
    }
    if (input.textPreviewKind === 'svg') return `SVG · ${sizeText}`
    return `HTML · ${sizeText}`
  }
  return undefined
}

export type CodeReviewRichStageKind =
  | 'image'
  | 'deleted-image'
  | 'svg'
  | 'markdown'
  | 'html'
  | 'binary'

export interface ResolvedCodeReviewStageState {
  readonly richCaps: CodeReviewRichCapabilities
  readonly uiViewMode: CodeReviewViewMode
  readonly activeRichStageKind: CodeReviewRichStageKind | undefined
  readonly isRichPreviewActive: boolean
  readonly previewSummary: string | undefined
}

export function resolveCodeReviewStageState(input: {
  readonly path: string | undefined
  readonly content: string
  readonly lineCount?: number | undefined
  readonly changeKind?: WorkspaceFileChange['kind'] | undefined
  readonly isChangedFile: boolean
  readonly effectiveMode: 'diff' | 'file'
  readonly manualViewMode: CodeReviewViewMode | undefined
  readonly hasLineOrTrailAnchor: boolean
  readonly hasActiveDependencyTab: boolean
  readonly binaryFallbackFile: ProjectFile | undefined
  readonly hasFileError: boolean
  readonly isFileLoading: boolean
  readonly imageMeta?: string | undefined
}): ResolvedCodeReviewStageState {
  const richCaps = resolveCodeReviewRichCapabilities({
    path: input.path,
    content: input.content,
    changeKind: input.changeKind,
    isBinaryFallback: Boolean(input.binaryFallbackFile),
    hasFileError: input.hasFileError,
    isFileLoading: input.isFileLoading,
  })
  const uiViewMode: CodeReviewViewMode =
    input.manualViewMode !== undefined
      ? input.manualViewMode === 'preview' && !richCaps.canPreviewText
        ? input.effectiveMode
        : input.manualViewMode
      : input.isChangedFile
        ? 'diff'
        : input.hasLineOrTrailAnchor
          ? 'file'
          : richCaps.canPreviewText
            ? richCaps.defaultUntouchedMode
            : 'file'
  const activeRichStageKind: CodeReviewRichStageKind | undefined = input.hasActiveDependencyTab
    ? undefined
    : richCaps.isDeletedImage
      ? 'deleted-image'
      : richCaps.isRasterImage
        ? 'image'
        : input.binaryFallbackFile
          ? 'binary'
          : uiViewMode === 'preview' && richCaps.canPreviewText && richCaps.textPreviewKind
            ? richCaps.textPreviewKind
            : undefined
  const isRichPreviewActive = Boolean(activeRichStageKind)
  const previewSummary = isRichPreviewActive
    ? formatCodeReviewPreviewSummary({
        path: input.path,
        textPreviewKind: richCaps.textPreviewKind,
        content: input.content,
        lineCount: input.lineCount,
        binaryFallbackFile: input.binaryFallbackFile,
        imageMeta: input.imageMeta,
        isDeletedImage: richCaps.isDeletedImage,
      })
    : undefined
  return { richCaps, uiViewMode, activeRichStageKind, isRichPreviewActive, previewSummary }
}

export interface CodeReviewRichPreviewStageProps {
  readonly kind: 'image' | 'deleted-image' | 'svg' | 'markdown' | 'html' | 'binary'
  readonly path: string
  readonly sessionId: string
  readonly projectId?: string | undefined
  readonly worktreeId?: string | undefined
  readonly platform?: string | undefined
  readonly refreshNonce: number
  readonly file?: ProjectFile | undefined
  readonly htmlViewport: HtmlViewportMode
  readonly onOpenWorkspaceFile: (
    relativePath: string,
    location?: { readonly line?: number | undefined },
  ) => void
  readonly onSwitchToCode: () => void
  readonly onCloseActiveTab?: (() => void) | undefined
  readonly onCloseWorkbench?: (() => void) | undefined
  readonly onImageMetaChange: (meta: string | undefined) => void
  readonly onNotice: (message: string) => void
  readonly onToast: (message: string) => void
}

export function normalizeWorkspaceRelativePath(rawPath: string): string | undefined {
  const cleaned = rawPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
  if (
    !cleaned ||
    cleaned.startsWith('/') ||
    /^(?:[a-z][a-z\d+.-]*:|~)/iu.test(cleaned) ||
    /[\0\r\n]/u.test(cleaned) ||
    cleaned
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
  ) {
    return undefined
  }
  return cleaned
}

export function CodeReviewRichPreviewStage({
  kind,
  path,
  sessionId,
  projectId,
  worktreeId,
  platform,
  refreshNonce,
  file,
  htmlViewport,
  onOpenWorkspaceFile,
  onSwitchToCode,
  onCloseActiveTab,
  onCloseWorkbench,
  onImageMetaChange,
  onNotice,
  onToast,
}: CodeReviewRichPreviewStageProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const [svgCheckerboard, setSvgCheckerboard] = useState(false)
  const [docTheme, setDocTheme] = useState<'light' | 'dark'>(() => readCurrentDocumentTheme())

  useEffect(() => {
    if (kind !== 'svg' || typeof document === 'undefined') {
      return undefined
    }
    const syncTheme = (): void => {
      setDocTheme(readCurrentDocumentTheme())
    }
    syncTheme()
    const observer =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(syncTheme) : undefined
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    const mql =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : undefined
    mql?.addEventListener('change', syncTheme)
    return () => {
      observer?.disconnect()
      mql?.removeEventListener('change', syncTheme)
    }
  }, [kind])

  const sanitizedSvg = useMemo(() => {
    if (kind !== 'svg' || !file) return null
    return sanitizeSvgDocument(file.content, { theme: docTheme })
  }, [docTheme, file, kind])

  const markdownAdmission = useMemo(() => {
    if (kind !== 'markdown' || !file) return undefined
    return evaluateMarkdownPreviewAdmission(file.content)
  }, [file, kind])

  const richSession = useMemo(
    () => ({
      id: sessionId,
      ...(worktreeId ? { worktree: { id: worktreeId } } : {}),
    }),
    [sessionId, worktreeId],
  )

  if (kind === 'deleted-image') {
    const fileName = path.split('/').at(-1) ?? path
    return (
      <div
        data-pact-cr-deleted-image-stage
        className="flex min-h-0 flex-1 items-center justify-center bg-canvas/35 p-8"
      >
        <div className="w-full max-w-sm rounded-2xl border border-border bg-surface-raised p-6 text-center shadow-xs">
          <span className="mx-auto grid size-11 place-items-center rounded-2xl bg-diff-removed text-diff-removed-foreground">
            <ImageOff aria-hidden="true" className="size-5" strokeWidth={1.7} />
          </span>
          <h3 className="mt-3 text-body font-medium text-primary">
            {t('code_review.preview.deleted_image_title')}
          </h3>
          <p className="mt-1 truncate font-mono text-caption text-tertiary" title={path}>
            {fileName}
          </p>
          <p className="mt-2 text-caption leading-relaxed text-secondary">
            {t('code_review.preview.deleted_image_desc')}
          </p>
        </div>
      </div>
    )
  }

  if (kind === 'image') {
    return (
      <CodeLensImageStage
        sessionId={sessionId}
        worktreeId={worktreeId}
        path={path}
        refreshNonce={refreshNonce}
        onMetaChange={onImageMetaChange}
      />
    )
  }

  if (kind === 'binary' && file) {
    return (
      <ProjectBinaryFallback
        file={file}
        platform={platform}
        onCopyPath={() => {
          if (!navigator.clipboard?.writeText) {
            onNotice(t('file.image.copy_failed'))
            return Promise.resolve(false)
          }
          return navigator.clipboard.writeText(file.relativePath).then(
            () => {
              onToast(t('file.image.copied_path'))
              return true
            },
            () => {
              onNotice(t('file.image.copy_failed'))
              return false
            },
          )
        }}
        onRevealFile={
          !isRemoteHost && projectId
            ? () => {
                void window.pact
                  .openInEditor?.({
                    editorId: 'file-manager',
                    projectId,
                    sessionId,
                    ...(worktreeId ? { worktreeId } : {}),
                    targetKind: 'file',
                    relativePath: file.relativePath,
                    persistPreference: false,
                  })
                  .catch(() => undefined)
              }
            : undefined
        }
      />
    )
  }

  if (kind === 'svg') {
    if (!sanitizedSvg?.dataUrl) {
      return (
        <div
          data-pact-cr-svg-fallback
          className="flex min-h-0 flex-1 items-center justify-center p-8"
          role="alert"
        >
          <div className="w-full max-w-xs text-center">
            <AlertTriangle
              aria-hidden="true"
              className="mx-auto size-5 text-status-warning-foreground"
              strokeWidth={1.75}
            />
            <p className="mt-2 text-caption leading-relaxed text-secondary">
              {t('code_review.preview.svg_unavailable')}
            </p>
            <button
              type="button"
              className="pact-pressable mt-3 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-row-hover"
              onClick={onSwitchToCode}
            >
              <Code2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>{t('code_review.walkthrough.mode_code')}</span>
            </button>
          </div>
        </div>
      )
    }
    return (
      <div
        data-pact-cr-svg-stage
        className={`relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6 ${
          svgCheckerboard ? 'pact-image-checkerboard' : 'bg-canvas/40'
        }`}
      >
        <div className="absolute top-3 right-3 z-10 flex items-center gap-1 rounded-full border border-border-strong bg-surface-raised/90 p-1 shadow-xs backdrop-blur-xs">
          <button
            type="button"
            aria-pressed={svgCheckerboard}
            aria-label={t('code_review.preview.checkerboard')}
            title={t('code_review.preview.checkerboard')}
            data-pact-cr-svg-checkerboard
            className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-full transition-colors ${
              svgCheckerboard
                ? 'bg-accent-soft text-focus'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
            onClick={() => setSvgCheckerboard((current) => !current)}
          >
            <Grid2x2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
        <div className="max-h-full max-w-full">
          <img
            src={sanitizedSvg.dataUrl}
            alt={path.split('/').at(-1) || 'SVG'}
            draggable={false}
            className="block max-h-[70dvh] max-w-full object-contain"
          />
        </div>
      </div>
    )
  }

  if (kind === 'markdown' && file) {
    const handleOpenTarget = (target: ProjectFileTarget): void => {
      const normalized = normalizeWorkspaceRelativePath(target.path)
      if (!normalized) return
      onOpenWorkspaceFile(normalized, target.lineStart ? { line: target.lineStart } : undefined)
    }
    return (
      <div data-pact-cr-markdown-stage className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <RichPreviewProvider
          session={richSession}
          cacheVersion={refreshNonce}
          onOpenProjectFile={(rawPath) => {
            const normalized = normalizeWorkspaceRelativePath(rawPath)
            if (normalized) onOpenWorkspaceFile(normalized)
          }}
        >
          <ProjectMarkdownViewer
            file={file}
            admission={markdownAdmission}
            onOpenProjectFile={handleOpenTarget}
            onSwitchToCode={onSwitchToCode}
          />
        </RichPreviewProvider>
      </div>
    )
  }

  if (kind === 'html' && file) {
    return (
      <div data-pact-cr-html-stage className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ProjectHtmlViewer
          html={file.content}
          title={path}
          viewport={htmlViewport}
          reloadKey={refreshNonce}
          onShortcut={(action) => {
            if (action === 'close-preview') onCloseActiveTab?.()
            else if (action === 'escape') onCloseWorkbench?.()
          }}
          onNotice={onNotice}
        />
      </div>
    )
  }

  return <div className="min-h-0 flex-1" />
}
