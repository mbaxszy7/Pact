import type * as monaco from 'monaco-editor/editor/editor.api.js'

import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  PanelLeft,
  RotateCcw,
  Search,
  Send,
  X,
} from 'lucide-react'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  Group,
  type Layout,
  type LayoutChangedMeta,
  Panel,
  Separator,
  usePanelRef,
} from 'react-resizable-panels'

import {
  buildFileLineRangeCommentAnchor,
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  type AnchoredComment,
  type FileCommentAnchor,
  type Project,
  type WorkspaceSymbolDefinitionCandidate,
} from '@pact/contracts'

import type { PreviewTab } from '../../app/preview-tabs'
import type { CodeReviewWorkbenchState } from '../../app/useCodeReviewWorkbench'
import type { CodeTrailDisplayThread, CodeTrailState } from '../../app/useCodeTrail'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { DiffHunkState, ProjectDiffViewerHandle } from '../project-file/ProjectCodeViewer'
import type { FileCommentSaveOutcome } from '../project-file/ProjectFilePanel'

import { useIsRemoteHost, useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { PreviewTabStrip } from '../project-file/PreviewTabStrip'
import { projectFileLanguage } from '../project-file/project-file-language'
import { ProjectBinaryFallback } from '../project-file/ProjectBinaryFallback'
import { isDiffPanelShortcutBlocked, SavedCodeBoundary } from '../project-file/WholeSessionDiffView'
import {
  CodeReviewEditorOverlay,
  MAX_INLINE_HUNK_ZONES,
  type ActiveCodeTrailOverlayData,
  type ActiveInlineComposerOverlayState,
} from './CodeReviewEditorOverlay'
import { CodeReviewExplorerRail } from './CodeReviewExplorerRail'
import { CodeReviewOverlapDiscardModal } from './CodeReviewInlineComments'
import { CodeReviewQuickOpenModal } from './CodeReviewQuickOpenModal'
import {
  CodeReviewSymbolPopover,
  type CodeReviewSymbolPopoverState,
} from './CodeReviewSymbolPopover'
import { CodeReviewWalkthroughBar } from './CodeReviewWalkthroughBar'
import { CodeTrailFloatingReturnPill, CodeTrailMissingFileStage } from './CodeTrailOverlayCards'
import {
  normalizeMonacoLineChanges,
  useCodeReviewFileContent,
  type CodeReviewSymbolJumpTrigger,
  type NormalizedDiffHunk,
} from './project-code-review-addons'

type CodeReviewViewerShellProps =
  | {
      readonly mode: 'diff'
      readonly path: string
      readonly before: string
      readonly after: string
      readonly beforeContentHash: string | undefined
      readonly afterContentHash: string | undefined
      readonly language: string
      readonly renderSideBySide: boolean
      readonly hideUnchangedRegions: boolean
      readonly refreshToken: number
      readonly location: { lineStart: number; lineEnd: number } | undefined
      readonly openRequest: unknown
      readonly suppressAutoScroll: boolean
      readonly viewerRef: React.RefObject<ProjectDiffViewerHandle | null>
      readonly onHunkStateChange: (state: DiffHunkState) => void
      readonly onLineChanges: (changes: readonly monaco.editor.ILineChange[]) => void
      readonly onDiffEditorReady: (
        diffEditor: monaco.editor.IStandaloneDiffEditor | undefined,
      ) => void
      readonly onCreateComment:
        | ((selection: { startLine: number; endLine: number }) => void)
        | undefined
      readonly overlay: React.ReactNode
    }
  | {
      readonly mode: 'file'
      readonly path: string
      readonly content: string
      readonly contentHash: string | undefined
      readonly language: string
      readonly location: { lineStart: number; lineEnd: number } | undefined
      readonly openRequest: unknown
      readonly suppressAutoScroll: boolean
      readonly onEditorReady: (editor: monaco.editor.IStandaloneCodeEditor | undefined) => void
      readonly onCreateComment:
        | ((selection: { startLine: number; endLine: number }) => void)
        | undefined
      readonly overlay: React.ReactNode
    }

let viewerModuleInFlight: Promise<typeof import('../project-file/ProjectCodeViewer')> | undefined

function loadViewerModule(): Promise<typeof import('../project-file/ProjectCodeViewer')> {
  if (viewerModuleInFlight) return viewerModuleInFlight
  const pending = import('../project-file/ProjectCodeViewer').catch((error: unknown) => {
    if (viewerModuleInFlight === pending) viewerModuleInFlight = undefined
    throw error
  })
  viewerModuleInFlight = pending
  return pending
}

function createCodeReviewViewerShell(
  module: typeof import('../project-file/ProjectCodeViewer'),
): (props: CodeReviewViewerShellProps) => React.JSX.Element {
  const { ProjectCodeViewer, ProjectDiffViewer } = module
  return function CodeReviewViewerShell(props: CodeReviewViewerShellProps): React.JSX.Element {
    if (props.mode === 'diff') {
      return (
        <ProjectDiffViewer
          path={props.path}
          before={props.before}
          after={props.after}
          beforeContentHash={props.beforeContentHash}
          afterContentHash={props.afterContentHash}
          language={props.language}
          renderSideBySide={props.renderSideBySide}
          hideUnchangedRegions={props.hideUnchangedRegions}
          refreshToken={props.refreshToken}
          location={props.location}
          openRequest={props.openRequest}
          suppressAutoScroll={props.suppressAutoScroll}
          viewerRef={props.viewerRef}
          onHunkStateChange={props.onHunkStateChange}
          onLineChanges={props.onLineChanges}
          onDiffEditorReady={props.onDiffEditorReady}
          onCreateComment={props.onCreateComment}
          overlay={props.overlay}
        />
      )
    }
    return (
      <ProjectCodeViewer
        path={props.path}
        content={props.content}
        contentHash={props.contentHash}
        language={props.language}
        location={props.location}
        openRequest={props.openRequest}
        suppressAutoScroll={props.suppressAutoScroll}
        onEditorReady={props.onEditorReady}
        onCreateComment={props.onCreateComment}
        overlay={props.overlay}
      />
    )
  }
}

// Single stable React.lazy shell keeps Monaco's React element type constant (never unmounting
// on first `onEditorReady` re-render) and eliminates Suspense flashes on `diff <-> file` switches.
const LazyCodeReviewViewer = lazy(async () => ({
  default: createCodeReviewViewerShell(await loadViewerModule()),
}))

export interface CodeReviewWorkbenchProps {
  readonly workbench: CodeReviewWorkbenchState
  readonly codeTrail?: CodeTrailState | undefined
  readonly projectKind?: Project['kind'] | undefined
  readonly onLocateChatMessage?: ((messageId: string) => void) | undefined
  readonly sessionId: string
  readonly sessionTitle: string
  readonly projectId: string
  readonly projectName: string
  readonly worktreeId?: string | undefined
  readonly platform?: string | undefined
  readonly draftComments: readonly AnchoredComment[]
  readonly nativeInputBlocked: boolean
  readonly recoveryBlocked: boolean
  readonly onCreateFileComment: (
    anchor: FileCommentAnchor,
    body: string,
  ) => Promise<FileCommentSaveOutcome>
  readonly onRemoveCommentDraft: (commentId: string) => Promise<boolean> | void
  readonly onNotice: (message: string) => void
  readonly onToast: (message: string) => void
}

export function normalizeTrailProjectFilePath(rawPath: string): string | undefined {
  const normalized = rawPath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/u, '')
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^(?:[a-z][a-z\d+.-]*:|~)/iu.test(normalized) ||
    /[\0\r\n]/u.test(normalized) ||
    normalized
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
  ) {
    return undefined
  }
  return normalized
}

const EMPTY_LINE_CHANGES: readonly monaco.editor.ILineChange[] = []
const EMPTY_HUNKS: readonly NormalizedDiffHunk[] = []

function baseNameOf(path: string): string {
  return path.split('/').at(-1) ?? path
}

const RELATIVE_IMPORT_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.vue',
  '.svelte',
  '.astro',
  '.json',
  '.css',
  '.scss',
  '.less',
  '.h',
  '.hpp',
  '.c',
  '.cpp',
  '.java',
  '.kt',
  '.swift',
  '.rb',
  '.php',
  '.dart',
] as const

function normalizeRelativeModulePath(fromPath: string, specifier: string): string | undefined {
  const fromSegments = fromPath.split('/').slice(0, -1)
  const rawSegments = specifier.replaceAll('\\', '/').split('/')
  const resolved = [...fromSegments]
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (resolved.length === 0) return undefined
      resolved.pop()
      continue
    }
    resolved.push(segment)
  }
  return resolved.length > 0 ? resolved.join('/') : undefined
}

function buildModuleCandidatePaths(resolvedBase: string, originPath: string): string[] {
  const candidates: string[] = [resolvedBase]
  if (/\.js$/iu.test(resolvedBase)) {
    const stem = resolvedBase.slice(0, -3)
    candidates.push(`${stem}.ts`, `${stem}.tsx`)
  } else if (/\.jsx$/iu.test(resolvedBase)) {
    candidates.push(`${resolvedBase.slice(0, -4)}.tsx`)
  } else if (/\.mjs$/iu.test(resolvedBase)) {
    candidates.push(`${resolvedBase.slice(0, -4)}.mts`)
  } else if (/\.cjs$/iu.test(resolvedBase)) {
    candidates.push(`${resolvedBase.slice(0, -4)}.cts`)
  }
  const lastSegment = resolvedBase.split('/').at(-1) ?? ''
  if (!lastSegment.includes('.')) {
    const originExt = originPath.split('/').at(-1)?.split('.').at(-1)?.toLowerCase()
    const prioritizedExts: string[] =
      originExt === 'py' || originExt === 'pyi'
        ? ['.py', '.pyi']
        : originExt === 'c' ||
            originExt === 'h' ||
            originExt === 'cpp' ||
            originExt === 'cc' ||
            originExt === 'hpp'
          ? ['.h', '.hpp', '.c', '.cpp']
          : originExt === 'rs'
            ? ['.rs']
            : originExt === 'go'
              ? ['.go']
              : []
    const orderedExts = [
      ...prioritizedExts,
      ...RELATIVE_IMPORT_EXTENSIONS.filter((ext) => !prioritizedExts.includes(ext)),
    ]
    for (const ext of orderedExts) {
      candidates.push(`${resolvedBase}${ext}`)
    }
    const indexCandidates =
      originExt === 'py' || originExt === 'pyi'
        ? [
            `${resolvedBase}/__init__.py`,
            `${resolvedBase}/index.ts`,
            `${resolvedBase}/index.tsx`,
            `${resolvedBase}/index.js`,
          ]
        : originExt === 'rs'
          ? [`${resolvedBase}/mod.rs`, `${resolvedBase}/index.ts`]
          : [
              `${resolvedBase}/index.ts`,
              `${resolvedBase}/index.tsx`,
              `${resolvedBase}/index.mts`,
              `${resolvedBase}/index.js`,
              `${resolvedBase}/index.jsx`,
              `${resolvedBase}/index.mjs`,
              `${resolvedBase}/__init__.py`,
              `${resolvedBase}/mod.rs`,
            ]
    candidates.push(...indexCandidates)
  }
  return candidates
}

function isNarrowWorkbenchViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return !window.matchMedia('(min-width: 860px)').matches
}

function isMobileWorkbenchViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return !window.matchMedia('(min-width: 700px)').matches
}

export function CodeReviewWorkbench({
  workbench,
  codeTrail,
  projectKind,
  onLocateChatMessage,
  sessionId,
  sessionTitle,
  projectId,
  projectName,
  worktreeId,
  platform,
  draftComments,
  nativeInputBlocked,
  recoveryBlocked,
  onCreateFileComment,
  onRemoveCommentDraft,
  onNotice,
  onToast,
}: CodeReviewWorkbenchProps): React.JSX.Element {
  const { t } = useI18n()
  const hostKey = useWorkspaceHostKey()
  const isRemoteHost = useIsRemoteHost()
  const offlineBlocked = Boolean(workbench.remoteDisconnected)
  const rootRef = useRef<HTMLDivElement>(null)
  const explorerToggleRef = useRef<HTMLButtonElement>(null)
  const explorerDrawerRef = useRef<HTMLDialogElement>(null)
  const diffViewerHandleRef = useRef<ProjectDiffViewerHandle | null>(null)
  const explorerPanelRef = usePanelRef()
  const symbolJumpSeqRef = useRef(0)
  const composerOpenNonceRef = useRef(0)
  const mountedRef = useRef(true)
  const activePathRef = useRef(workbench.activePath)
  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  useLayoutEffect(() => {
    activePathRef.current = workbench.activePath
  }, [workbench.activePath])

  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(isNarrowWorkbenchViewport)
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(isMobileWorkbenchViewport)
  const [explorerOpen, setExplorerOpen] = useState<boolean>(() => !isNarrowWorkbenchViewport())
  const [viewMode, setViewMode] = useState<'diff' | 'file'>('diff')
  const [renderSideBySide, setRenderSideBySide] = useState(false)
  const [foldUnchanged, setFoldUnchanged] = useState(false)
  const [quickOpenVisible, setQuickOpenVisible] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [fileRetryNonce, setFileRetryNonce] = useState(0)
  // Never pre-fill feedback note per UX rule.
  const [feedbackNote, setFeedbackNote] = useState('')
  const [symbolPopoverState, setSymbolPopoverState] = useState<
    { readonly key: string; readonly popover: CodeReviewSymbolPopoverState } | undefined
  >(undefined)
  const [inlineComposerState, setInlineComposerState] = useState<
    { readonly key: string; readonly composer: ActiveInlineComposerOverlayState } | undefined
  >(undefined)

  const [codeEditor, setCodeEditor] = useState<monaco.editor.IStandaloneCodeEditor | undefined>(
    undefined,
  )
  const [diffEditor, setDiffEditor] = useState<monaco.editor.IStandaloneDiffEditor | undefined>(
    undefined,
  )
  const [rawLineChangesState, setRawLineChangesState] = useState<{
    readonly key: string
    readonly changes: readonly monaco.editor.ILineChange[]
  }>({ key: '', changes: EMPTY_LINE_CHANGES })
  const [hunksState, setHunksState] = useState<{
    readonly key: string
    readonly hunks: readonly NormalizedDiffHunk[]
  }>({ key: '', hunks: EMPTY_HUNKS })
  const [diffHunkState, setDiffHunkState] = useState<{
    readonly key: string
    readonly state: DiffHunkState
  }>({ key: '', state: { currentIndex: -1, total: 0 } })

  // Track responsive narrow (< 860px) and mobile (< 700px) viewports.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const narrowMql = window.matchMedia('(min-width: 860px)')
    const mobileMql = window.matchMedia('(min-width: 700px)')
    const onNarrowChange = (): void => {
      const narrow = !narrowMql.matches
      setIsNarrowViewport(narrow)
      if (narrow) setExplorerOpen(false)
    }
    const onMobileChange = (): void => {
      setIsMobileViewport(!mobileMql.matches)
    }
    narrowMql.addEventListener('change', onNarrowChange)
    mobileMql.addEventListener('change', onMobileChange)
    return () => {
      narrowMql.removeEventListener('change', onNarrowChange)
      mobileMql.removeEventListener('change', onMobileChange)
    }
  }, [])

  const toggleExplorer = useCallback((): void => {
    setExplorerOpen((prev) => {
      const next = !prev
      if (!isNarrowViewport) {
        if (next) explorerPanelRef.current?.expand()
        else explorerPanelRef.current?.collapse()
      }
      return next
    })
  }, [explorerPanelRef, isNarrowViewport])

  // Manage narrow drawer focus trap + Escape close + trigger focus restoration.
  useEffect(() => {
    if (!isNarrowViewport || !explorerOpen) return undefined
    const toggleButton = explorerToggleRef.current
    const frameId = window.requestAnimationFrame(() => {
      const firstFocusable = explorerDrawerRef.current?.querySelector<HTMLElement>(
        'button:not(:disabled), input:not(:disabled)',
      )
      firstFocusable?.focus()
    })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setExplorerOpen(false)
      } else if (event.key === 'Tab' && explorerDrawerRef.current) {
        const focusables = [
          ...explorerDrawerRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled)',
          ),
        ]
        if (focusables.length === 0) return
        const idx = focusables.findIndex((el) => el === document.activeElement)
        event.preventDefault()
        const nextIdx = event.shiftKey
          ? idx <= 0
            ? focusables.length - 1
            : idx - 1
          : (idx + 1) % focusables.length
        focusables[nextIdx]?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.cancelAnimationFrame(frameId)
      window.removeEventListener('keydown', onKeyDown, true)
      if (toggleButton?.isConnected) toggleButton.focus()
    }
  }, [explorerOpen, isNarrowViewport])

  const handleDesktopLayoutChanged = useCallback((layout: Layout, meta: LayoutChangedMeta) => {
    if (!meta.isUserInteraction) return
    const explorerSize = layout['cr-explorer']
    if (typeof explorerSize !== 'number') return
    setExplorerOpen(explorerSize > 0.5)
  }, [])

  const activePath = workbench.activePath
  const activeTrail = codeTrail?.activeTrail
  const activeTrailStep = codeTrail?.activeStep
  const activeTrailStepIndex = codeTrail?.activeStepIndex ?? 0
  const isExploreChrome = projectKind === 'directory' || activeTrail?.mode === 'explore'
  const [returnToStepNonce, setReturnToStepNonce] = useState(0)
  const trailStepNavKey =
    activeTrail && activeTrailStep ? `${activeTrail.trailId}:${activeTrailStep.stepId}` : undefined
  const trailVisibilityToken = trailStepNavKey
    ? `${trailStepNavKey}:${returnToStepNonce}`
    : undefined
  const [trailZoneVisibilityState, setTrailZoneVisibilityState] = useState<{
    readonly token: string | undefined
    readonly visible: boolean
  }>({ token: undefined, visible: true })
  const trailZoneVisible =
    trailZoneVisibilityState.token === trailVisibilityToken
      ? trailZoneVisibilityState.visible
      : true
  const [syncedTrailStepKey, setSyncedTrailStepKey] = useState<string | undefined>(trailStepNavKey)
  const [pendingStepFileNav, setPendingStepFileNav] = useState<
    { readonly stepKey: string; readonly targetPath: string } | undefined
  >(undefined)

  if (trailStepNavKey !== syncedTrailStepKey) {
    setSyncedTrailStepKey(trailStepNavKey)
    if (activeTrailStep) {
      setViewMode(activeTrailStep.viewMode)
      if (activePath !== activeTrailStep.filePath) {
        setPendingStepFileNav({
          stepKey: trailStepNavKey!,
          targetPath: activeTrailStep.filePath,
        })
      } else if (pendingStepFileNav !== undefined) {
        setPendingStepFileNav(undefined)
      }
    } else if (pendingStepFileNav !== undefined) {
      setPendingStepFileNav(undefined)
    }
  } else if (
    pendingStepFileNav &&
    (pendingStepFileNav.stepKey !== trailStepNavKey || activePath === pendingStepFileNav.targetPath)
  ) {
    setPendingStepFileNav(undefined)
  }

  const lastNavigatedTrailStepKeyRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!activeTrail || !activeTrailStep || !trailStepNavKey) {
      lastNavigatedTrailStepKeyRef.current = undefined
      return
    }
    if (lastNavigatedTrailStepKeyRef.current === trailStepNavKey) return
    lastNavigatedTrailStepKeyRef.current = trailStepNavKey
    if (
      activeTrail.mode === 'changes' &&
      activeTrail.scope !== 'files' &&
      activeTrail.scope !== workbench.scope &&
      !(activeTrail.scope === 'session' && workbench.noBaselineFallback)
    ) {
      workbench.setScope(activeTrail.scope)
    }
    // Omit `line` so `CodeReviewEditorOverlay` is the single owner of Code Trail optical centering
    // after the step's ViewZone mounts (avoiding competing immediate startLine jumps).
    workbench.openFile(activeTrailStep.filePath, {
      pin: false,
      transient: false,
    })
  }, [activeTrail, activeTrailStep, trailStepNavKey, workbench])

  const activeChangedFile = useMemo(
    () =>
      activePath
        ? (workbench.changedFiles.find((f) => f.path === activePath) ??
          workbench.lookedUpFilesByPath?.get(activePath))
        : undefined,
    [activePath, workbench.changedFiles, workbench.lookedUpFilesByPath],
  )
  const isChangedFile = Boolean(activeChangedFile)
  const effectiveMode: 'diff' | 'file' = isChangedFile ? viewMode : 'file'

  // Load active file diff or full content.
  const targetKey = `${hostKey}:${sessionId}:${workbench.scope}:${effectiveMode}:${activePath ?? ''}`
  const contentKey = `${targetKey}:${activeChangedFile?.kind ?? ''}:${workbench.refreshNonce}:${fileRetryNonce}`
  const contentKeyRef = useRef(contentKey)
  const symbolPopover =
    symbolPopoverState?.key === contentKey ? symbolPopoverState.popover : undefined
  const inlineComposer =
    inlineComposerState?.key === targetKey ? inlineComposerState.composer : undefined

  const {
    resolvedFileState,
    activeDisplayState,
    displayedPath,
    displayedMode,
    fileLoading,
    fileError,
    isRetainedLoading,
    showInitialLoading,
    offlineFileMissing,
  } = useCodeReviewFileContent({
    hostKey,
    sessionId,
    scope: workbench.scope,
    refreshNonce: workbench.refreshNonce,
    fileRetryNonce,
    offlineBlocked,
    activePath,
    effectiveMode,
    contentKey,
    activeChangedFile,
    changedFiles: workbench.changedFiles,
    lookedUpFilesByPath: workbench.lookedUpFilesByPath,
    activeTrail,
    activeTrailStep,
    activeTrailStepIndex,
    unavailableMessage: t('file.preview.unavailable'),
  })

  const beforeContent =
    activeDisplayState?.beforePreview?.status === 'available'
      ? activeDisplayState.beforePreview.file.content
      : ''
  const afterContent =
    activeDisplayState?.afterPreview?.status === 'available'
      ? activeDisplayState.afterPreview.file.content
      : activeDisplayState?.fullFile
        ? activeDisplayState.fullFile.content
        : ''
  // Keep viewer model cache hashes aligned with `displayedPath` while never leaking retained
  // File A hashes into File B's decisions, comments, or accept/reject mutations.
  const displayedBeforeContentHash =
    activeDisplayState?.beforePreview?.status === 'available'
      ? activeDisplayState.beforePreview.file.contentHash
      : undefined
  const displayedAfterContentHash =
    activeDisplayState?.afterPreview?.status === 'available'
      ? activeDisplayState.afterPreview.file.contentHash
      : activeDisplayState?.fullFile
        ? activeDisplayState.fullFile.contentHash
        : undefined
  const displayedRevisionKey = `${sessionId}:${workbench.scope}:${displayedMode}:${displayedPath ?? ''}:${displayedBeforeContentHash ?? ''}:${displayedAfterContentHash ?? ''}`
  const rawLineChanges =
    rawLineChangesState.key === displayedRevisionKey
      ? rawLineChangesState.changes
      : EMPTY_LINE_CHANGES
  // Preserve legitimate `null` hashes for missing added/deleted sides (never replace with EMPTY_SHA256).
  const beforeContentHash =
    activeChangedFile?.kind === 'added'
      ? null
      : !isRetainedLoading && activeDisplayState?.beforePreview?.status === 'available'
        ? activeDisplayState.beforePreview.file.contentHash
        : (activeChangedFile?.before.hash ?? null)
  const afterContentHash =
    activeChangedFile?.kind === 'deleted'
      ? null
      : !isRetainedLoading
        ? activeDisplayState?.afterPreview?.status === 'available'
          ? activeDisplayState.afterPreview.file.contentHash
          : activeDisplayState?.fullFile
            ? activeDisplayState.fullFile.contentHash
            : (activeChangedFile?.after.hash ?? null)
        : (activeChangedFile?.after.hash ?? null)
  const binaryFallbackFile =
    effectiveMode === 'file' &&
    resolvedFileState?.key === contentKey &&
    !fileLoading &&
    !fileError &&
    resolvedFileState.fullFile?.binaryFallback
      ? resolvedFileState.fullFile
      : undefined

  // Normalize Monaco diff line changes into canonical 1-based hunk descriptors with SHA-256 digests.
  const hunksKey = `${displayedRevisionKey}:${rawLineChanges.length}`
  useEffect(() => {
    if (displayedMode !== 'diff' || rawLineChanges.length === 0) {
      return undefined
    }
    let cancelled = false
    void (async () => {
      const result = await normalizeMonacoLineChanges(
        rawLineChanges,
        beforeContent,
        afterContent,
        () => cancelled,
      )
      if (!cancelled) setHunksState({ key: hunksKey, hunks: result })
    })()
    return () => {
      cancelled = true
    }
  }, [afterContent, beforeContent, displayedMode, hunksKey, rawLineChanges])

  const hunks =
    displayedMode === 'diff' && rawLineChanges.length > 0 && hunksState.key === hunksKey
      ? hunksState.hunks
      : EMPTY_HUNKS
  const compactHunkMode = displayedMode === 'diff' && hunks.length > MAX_INLINE_HUNK_ZONES

  // Comment counts and strict contentHash-matched active-file draft comments (B2).
  const commentCountByPath = useMemo(() => {
    const counts = new Map<string, number>()
    for (const comment of draftComments) {
      if (comment.anchor.type === 'file') {
        counts.set(comment.anchor.path, (counts.get(comment.anchor.path) ?? 0) + 1)
      }
    }
    return counts
  }, [draftComments])

  const activeFileDraftComments = useMemo(() => {
    if (!activePath || !afterContentHash) return []
    return draftComments.filter(
      (comment) =>
        comment.anchor.type === 'file' &&
        comment.anchor.path === activePath &&
        comment.anchor.contentHash === afterContentHash,
    )
  }, [activePath, afterContentHash, draftComments])

  const localFileDraftCount = useMemo(
    () => draftComments.filter((c) => c.anchor.type === 'file').length,
    [draftComments],
  )
  const localChatDraftCount = draftComments.length - localFileDraftCount
  const totalDraftCount = workbench.unqueuedDraftCounts?.total ?? draftComments.length
  const fileDraftCount = workbench.unqueuedDraftCounts?.file ?? localFileDraftCount
  const chatDraftCount = workbench.unqueuedDraftCounts?.chat ?? localChatDraftCount

  const diffPreviewUnavailable =
    effectiveMode === 'diff' &&
    resolvedFileState?.key === contentKey &&
    (resolvedFileState.beforePreview?.status === 'unavailable' ||
      resolvedFileState.afterPreview?.status === 'unavailable')

  // Strict hash-matched decisions (no null wildcard matching stale revisions — B10).
  const rawActiveFileDecisions = activePath ? workbench.decisionsByFile.get(activePath) : undefined
  const activeFileDecisions = useMemo(() => {
    if (!rawActiveFileDecisions) return undefined
    const filtered = new Map<
      string,
      typeof rawActiveFileDecisions extends ReadonlyMap<string, infer V> ? V : never
    >()
    for (const [k, d] of rawActiveFileDecisions) {
      if (d.baseHash === beforeContentHash && d.modifiedHash === afterContentHash) {
        filtered.set(k, d)
      }
    }
    return filtered
  }, [afterContentHash, beforeContentHash, rawActiveFileDecisions])

  const isWholeFileAccepted = activeFileDecisions?.get('__file__')?.decision === 'accepted'
  const hasPendingHunkException = useMemo(() => {
    if (!activeFileDecisions) return false
    for (const entry of activeFileDecisions.values()) {
      if (entry.hunkKey !== '__file__' && entry.decision === 'pending') return true
    }
    return false
  }, [activeFileDecisions])
  const isHunkAccepted = useCallback(
    (hunk: NormalizedDiffHunk): boolean => {
      const hunkDecision = activeFileDecisions?.get(hunk.hunkKey)?.decision
      return hunkDecision === 'accepted' || (isWholeFileAccepted && hunkDecision !== 'pending')
    },
    [activeFileDecisions, isWholeFileAccepted],
  )

  const acceptedHunkCount = useMemo(
    () => hunks.filter((h) => isHunkAccepted(h)).length,
    [hunks, isHunkAccepted],
  )
  const isFileAccepted =
    (isWholeFileAccepted && !hasPendingHunkException) ||
    (hunks.length > 0 && acceptedHunkCount === hunks.length)
  const rejectDisabledForFile = activeChangedFile?.kind === 'renamed' || offlineBlocked

  const currentHunkIndex =
    diffHunkState.key === displayedRevisionKey ? diffHunkState.state.currentIndex : -1
  const activeCompactHunk = useMemo(() => {
    if (!compactHunkMode || hunks.length === 0) return undefined
    if (currentHunkIndex >= 0 && currentHunkIndex < hunks.length) return hunks[currentHunkIndex]
    return hunks[0]
  }, [compactHunkMode, currentHunkIndex, hunks])
  const activeCompactHunkAccepted = activeCompactHunk ? isHunkAccepted(activeCompactHunk) : false

  // Live Monaco editor instance for overlay view zones, gutter `+`, and Cmd/Ctrl+Click symbol jump.
  const viewerMounted = Boolean(
    activePath &&
    !showInitialLoading &&
    !offlineFileMissing &&
    !fileError &&
    !diffPreviewUnavailable &&
    !binaryFallbackFile,
  )
  const activeMonacoEditor = useMemo<monaco.editor.ICodeEditor | undefined>(() => {
    if (!viewerMounted) return undefined
    if (displayedMode === 'diff') {
      const mod = diffEditor?.getModifiedEditor()
      return mod && mod.getDomNode()?.isConnected ? mod : undefined
    }
    return codeEditor && codeEditor.getDomNode()?.isConnected ? codeEditor : undefined
  }, [codeEditor, diffEditor, displayedMode, viewerMounted])
  const secondaryMonacoEditor = useMemo<monaco.editor.ICodeEditor | undefined>(() => {
    if (!viewerMounted || displayedMode !== 'diff') return undefined
    const orig = diffEditor?.getOriginalEditor()
    return orig && orig.getDomNode()?.isConnected ? orig : undefined
  }, [diffEditor, displayedMode, viewerMounted])

  const canCommentActiveFile =
    Boolean(activePath) &&
    !recoveryBlocked &&
    !offlineBlocked &&
    activeChangedFile?.kind !== 'deleted' &&
    Boolean(afterContentHash) &&
    !fileLoading &&
    !fileError

  const handleOpenLineComposer = useCallback(
    (lineNumber: number, endLine?: number, options?: { readonly trailStepId?: string }): void => {
      if (!activePath || !canCommentActiveFile) {
        if (activeChangedFile?.kind === 'deleted') {
          onNotice(t('code_review.comment.empty_file_notice'))
        }
        return
      }
      composerOpenNonceRef.current += 1
      const openNonce = composerOpenNonceRef.current
      const start = Math.max(1, lineNumber)
      const end = Math.max(start, endLine ?? start)
      const matchedStepIdx =
        options?.trailStepId && activeTrail
          ? activeTrail.steps.findIndex((step) => step.stepId === options.trailStepId)
          : -1
      const matchedStep = matchedStepIdx >= 0 ? activeTrail?.steps[matchedStepIdx] : undefined
      setInlineComposerState((prev) => {
        const keepDraft =
          prev?.key === targetKey &&
          prev.composer.path === activePath &&
          prev.composer.sourceContentHash === (afterContentHash ?? '') &&
          prev.composer.startLine === start &&
          prev.composer.endLine === end &&
          prev.composer.trailStepId === options?.trailStepId
            ? prev.composer.draftBody
            : ''
        return {
          key: targetKey,
          composer: {
            path: activePath,
            sourceContentHash: afterContentHash ?? '',
            startLine: start,
            endLine: end,
            ...(activeTrail ? { trailId: activeTrail.trailId } : {}),
            ...(options?.trailStepId ? { trailStepId: options.trailStepId } : {}),
            ...(matchedStep && activeTrail
              ? {
                  trailStepMeta: {
                    stepNumber: matchedStepIdx + 1,
                    totalSteps: activeTrail.steps.length,
                    stepTitle: matchedStep.title,
                  },
                }
              : {}),
            openNonce,
            draftBody: keepDraft,
            submitting: false,
          },
        }
      })
    },
    [
      activeChangedFile?.kind,
      activePath,
      activeTrail,
      afterContentHash,
      canCommentActiveFile,
      onNotice,
      t,
      targetKey,
    ],
  )

  const handleComposerDraftChange = useCallback(
    (value: string): void => {
      setInlineComposerState((prev) =>
        prev?.key === targetKey
          ? { key: targetKey, composer: { ...prev.composer, draftBody: value } }
          : prev,
      )
    },
    [targetKey],
  )

  const handleCancelInlineComposer = useCallback((): void => {
    setInlineComposerState(undefined)
  }, [])

  const handleSaveInlineComment = useCallback(
    async (body: string): Promise<void> => {
      if (
        !inlineComposer ||
        !activePath ||
        !afterContentHash ||
        recoveryBlocked ||
        offlineBlocked
      ) {
        return
      }
      const submittedNonce = inlineComposer.openNonce
      const startPath = activePath
      const startTargetKey = targetKey
      if (
        inlineComposer.sourceContentHash &&
        inlineComposer.sourceContentHash !== afterContentHash
      ) {
        setInlineComposerState((prev) =>
          prev?.key === startTargetKey && prev.composer.openNonce === submittedNonce
            ? {
                key: startTargetKey,
                composer: {
                  ...prev.composer,
                  submitting: false,
                  error: t('file.comment.changed_since_review'),
                },
              }
            : prev,
        )
        return
      }
      const submittedDraftBody = inlineComposer.draftBody
      const anchorResult = buildFileLineRangeCommentAnchor(
        {
          relativePath: activePath,
          anchorPath: activePath,
          content: afterContent,
          contentHash: afterContentHash,
        },
        inlineComposer.startLine,
        inlineComposer.endLine,
      )
      if (!anchorResult.ok) {
        setInlineComposerState((prev) =>
          prev?.key === targetKey && prev.composer.openNonce === submittedNonce
            ? { key: targetKey, composer: { ...prev.composer, error: anchorResult.message } }
            : prev,
        )
        return
      }
      setInlineComposerState((prev) =>
        prev?.key === targetKey && prev.composer.openNonce === submittedNonce
          ? {
              key: targetKey,
              composer: { ...prev.composer, submitting: true, error: undefined },
            }
          : prev,
      )
      const explicitStepTrail =
        inlineComposer.trailId && inlineComposer.trailStepId
          ? { trailId: inlineComposer.trailId, stepId: inlineComposer.trailStepId }
          : undefined
      const effectiveTrailId = explicitStepTrail?.trailId ?? activeTrail?.trailId
      const anchorWithTrail: FileCommentAnchor = effectiveTrailId
        ? {
            ...anchorResult.anchor,
            trail: explicitStepTrail ?? { trailId: effectiveTrailId },
          }
        : anchorResult.anchor
      const outcome = await onCreateFileComment(anchorWithTrail, body)
      if (!mountedRef.current) return
      if (outcome === true || typeof outcome === 'string') {
        setInlineComposerState((prev) => {
          if (!prev) return undefined
          if (
            prev.key === startTargetKey &&
            prev.composer.openNonce === submittedNonce &&
            prev.composer.draftBody === submittedDraftBody
          ) {
            return undefined
          }
          if (prev.key === startTargetKey && prev.composer.openNonce === submittedNonce) {
            return { key: startTargetKey, composer: { ...prev.composer, submitting: false } }
          }
          return prev
        })
        if (activePathRef.current === startPath) {
          workbench.openFile(startPath, { pin: false, transient: false, pushHistory: false })
        }
        return
      }
      const isConflict = typeof outcome === 'object' && outcome !== null && 'conflict' in outcome
      setInlineComposerState((prev) =>
        prev?.key === startTargetKey && prev.composer.openNonce === submittedNonce
          ? {
              key: startTargetKey,
              composer: {
                ...prev.composer,
                submitting: false,
                ...(isConflict ? { error: t('file.comment.changed_since_review') } : {}),
              },
            }
          : prev,
      )
    },
    [
      activePath,
      activeTrail,
      afterContent,
      afterContentHash,
      inlineComposer,
      offlineBlocked,
      onCreateFileComment,
      recoveryBlocked,
      t,
      targetKey,
      workbench,
    ],
  )

  const quickOpenShortcut =
    platform === 'darwin'
      ? t('code_review.header.quick_open_shortcut')
      : t('code_review.header.quick_open_shortcut_win')

  const handleSymbolJump = useCallback(
    async (trigger: CodeReviewSymbolJumpTrigger): Promise<void> => {
      if (!activePath) return
      const seq = symbolJumpSeqRef.current + 1
      symbolJumpSeqRef.current = seq
      const originPath = trigger.sourcePath ?? activePath
      const originKey = contentKey

      // Direct relative import / #include module specifier jump.
      if (trigger.moduleSpecifier) {
        const resolvedBase = normalizeRelativeModulePath(originPath, trigger.moduleSpecifier)
        if (!resolvedBase || /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(resolvedBase)) {
          onNotice(t('code_review.symbol.not_found', { symbol: trigger.moduleSpecifier }))
          return
        }
        const expectedPaths = buildModuleCandidatePaths(resolvedBase, originPath)
        const queryStem = resolvedBase
          .split('/')
          .slice(-2)
          .join('/')
          .replace(/\.(?:[cm]?[jt]sx?|py|go|rs|h|hpp|c|cpp)$/iu, '')
          .slice(0, 128)
        let searchRes:
          | Awaited<ReturnType<NonNullable<typeof window.pact.searchWorkspaceFiles>>>
          | undefined
        try {
          searchRes = await window.pact.searchWorkspaceFiles?.({
            projectId,
            activeSessionId: sessionId,
            query: queryStem,
            limit: WORKSPACE_FILE_MENTION_MAX_RESULTS,
          })
        } catch {
          searchRes = undefined
        }
        if (symbolJumpSeqRef.current !== seq || contentKeyRef.current !== originKey) return
        if (searchRes?.ok) {
          const hitSet = new Set(searchRes.value.hits.map((hit) => hit.path))
          const matched = expectedPaths.find((candidate) => hitSet.has(candidate))
          if (matched) {
            workbench.openFile(matched, { line: 1, column: 1, pin: false, transient: false })
            return
          }
        }
        onNotice(t('code_review.symbol.not_found', { symbol: trigger.moduleSpecifier }))
        return
      }

      // Combine Tier 1 local candidates with Tier 2 Utility git-grep / bounded directory lookup.
      const candidates: WorkspaceSymbolDefinitionCandidate[] = [...trigger.localCandidates]
      let remoteRes:
        | Awaited<ReturnType<NonNullable<typeof window.pact.findWorkspaceSymbolDefinitions>>>
        | undefined
      try {
        remoteRes = await window.pact.findWorkspaceSymbolDefinitions?.({
          sessionId,
          symbol: trigger.symbol,
          fromPath: originPath,
          importHints: trigger.importHints,
        })
      } catch {
        remoteRes = undefined
      }
      // Discard stale jump response if the user clicked again, switched files, or closed workbench.
      if (symbolJumpSeqRef.current !== seq || contentKeyRef.current !== originKey) return
      if (remoteRes?.ok) {
        const seen = new Set(candidates.map((c) => `${c.path}:${c.line}`))
        for (const item of remoteRes.value.candidates) {
          const k = `${item.path}:${item.line}`
          if (!seen.has(k)) {
            seen.add(k)
            candidates.push(item)
          }
        }
      }
      // Exclude the exact declaration line the user clicked on when other candidates exist.
      const nonSelf =
        trigger.sourceSide === 'secondary'
          ? candidates
          : candidates.filter((c) => !(c.path === originPath && c.line === trigger.line))
      const effective = nonSelf.length > 0 ? nonSelf : candidates
      if (effective.length === 0) {
        if (remoteRes?.ok && remoteRes.value.truncated) {
          onNotice(t('code_review.symbol.timed_out', { shortcut: quickOpenShortcut }))
        } else {
          onNotice(t('code_review.symbol.not_found', { symbol: trigger.symbol }))
        }
        return
      }
      if (effective.length === 1) {
        const target = effective[0]!
        workbench.openFile(target.path, {
          line: target.line,
          column: target.column,
          pin: false,
          transient: false,
        })
        return
      }
      setSymbolPopoverState({
        key: originKey,
        popover: {
          symbol: trigger.symbol,
          x: trigger.clientX,
          y: trigger.clientY,
          candidates: effective.slice(0, 12),
        },
      })
    },
    [activePath, contentKey, onNotice, projectId, quickOpenShortcut, sessionId, t, workbench],
  )

  // Reset symbol-jump sequence whenever active file/session changes or workbench unmounts.
  useEffect(() => {
    contentKeyRef.current = contentKey
    symbolJumpSeqRef.current += 1
    return () => {
      symbolJumpSeqRef.current += 1
    }
  }, [contentKey])

  const handleAcceptHunk = useCallback(
    async (hunk: NormalizedDiffHunk): Promise<void> => {
      if (!activePath || fileLoading || workbench.rejecting || offlineBlocked) return
      const hunkIsAccepted = isHunkAccepted(hunk)
      const baseHash =
        activeChangedFile?.kind === 'added'
          ? null
          : (beforeContentHash ?? activeChangedFile?.before.hash ?? null)
      const modifiedHash =
        activeChangedFile?.kind === 'deleted'
          ? null
          : (afterContentHash ?? activeChangedFile?.after.hash ?? null)

      if (hunkIsAccepted) {
        // Atomic single-RPC toggle: backend persists a `'pending'` exception row when `__file__='accepted'` (B10).
        await workbench.setHunkDecision({
          filePath: activePath,
          hunkKeys: [hunk.hunkKey],
          decision: 'pending',
          baseHash,
          modifiedHash,
        })
        return
      }

      const willCompleteFile =
        !isWholeFileAccepted &&
        hunks.length > 0 &&
        hunks.every((other) => other.hunkKey === hunk.hunkKey || isHunkAccepted(other))
      await workbench.setHunkDecision({
        filePath: activePath,
        hunkKeys: willCompleteFile ? [hunk.hunkKey, '__file__'] : [hunk.hunkKey],
        decision: 'accepted',
        baseHash,
        modifiedHash,
      })
    },
    [
      activeChangedFile,
      activePath,
      afterContentHash,
      beforeContentHash,
      fileLoading,
      hunks,
      isHunkAccepted,
      isWholeFileAccepted,
      offlineBlocked,
      workbench,
    ],
  )

  const handleRejectHunk = useCallback(
    async (hunk: NormalizedDiffHunk): Promise<void> => {
      if (!activePath || !workbench.scopeKey || fileLoading || offlineBlocked) return
      const isWholeFileKind =
        activeChangedFile?.kind === 'added' || activeChangedFile?.kind === 'deleted'
      await workbench.rejectChange({
        sessionId,
        scope: workbench.scope,
        scopeKey: workbench.scopeKey,
        path: activePath,
        hunkKey: hunk.hunkKey,
        wholeFile: isWholeFileKind,
        origStartLine: hunk.origStartLine,
        origLineCount: hunk.origLineCount,
        modStartLine: hunk.modStartLine,
        modLineCount: hunk.modLineCount,
        expectedBeforeSha256:
          activeChangedFile?.kind === 'added'
            ? null
            : (beforeContentHash ?? activeChangedFile?.before.hash ?? null),
        expectedLiveSha256:
          activeChangedFile?.kind === 'deleted'
            ? null
            : (afterContentHash ?? activeChangedFile?.after.hash ?? null),
        ...(isWholeFileKind &&
        activeChangedFile?.kind !== 'deleted' &&
        activeChangedFile?.after.mode !== undefined
          ? { expectedLiveExecutable: (activeChangedFile.after.mode & 0o111) !== 0 }
          : {}),
        hunkBeforeSha256: hunk.hunkBeforeSha256,
        hunkAfterSha256: hunk.hunkAfterSha256,
      })
    },
    [
      activeChangedFile,
      activePath,
      afterContentHash,
      beforeContentHash,
      fileLoading,
      offlineBlocked,
      sessionId,
      workbench,
    ],
  )

  const handleAcceptFile = useCallback(async (): Promise<void> => {
    if (!activePath || !activeChangedFile || fileLoading || workbench.rejecting || offlineBlocked) {
      return
    }
    const nextDecision = isFileAccepted ? 'pending' : 'accepted'
    // Single `__file__` row — never fan out O(hunks) rows on whole-file Accept (B10).
    const ok = await workbench.setHunkDecision({
      filePath: activePath,
      hunkKeys: ['__file__'],
      decision: nextDecision,
      baseHash:
        activeChangedFile.kind === 'added'
          ? null
          : (beforeContentHash ?? activeChangedFile.before.hash ?? null),
      modifiedHash:
        activeChangedFile.kind === 'deleted'
          ? null
          : (afterContentHash ?? activeChangedFile.after.hash ?? null),
    })
    if (ok && nextDecision === 'accepted') {
      if (workbench.advanceAfterAccept) {
        await workbench.advanceAfterAccept(activePath)
      } else {
        const nextUnreviewed = workbench.changedFiles.find(
          (file) => file.path !== activePath && !workbench.reviewedFilePaths.has(file.path),
        )
        if (nextUnreviewed) {
          workbench.openFile(nextUnreviewed.path, { pin: false })
        } else if (workbench.hasMoreChanged) {
          void workbench.loadMoreChanged()
        } else if (workbench.completeness === 'truncated') {
          onToast(
            t('code_review.toast.page_limit_reviewed', {
              count: Math.max(workbench.totalChangedCount, workbench.changedFiles.length),
            }),
          )
        } else {
          onToast(t('code_review.toast.all_reviewed'))
        }
      }
    }
  }, [
    activeChangedFile,
    activePath,
    afterContentHash,
    beforeContentHash,
    fileLoading,
    isFileAccepted,
    offlineBlocked,
    onToast,
    t,
    workbench,
  ])

  const handleRejectFile = useCallback(async (): Promise<void> => {
    if (!activePath || !activeChangedFile || !workbench.scopeKey || fileLoading || offlineBlocked) {
      return
    }
    await workbench.rejectChange({
      sessionId,
      scope: workbench.scope,
      scopeKey: workbench.scopeKey,
      path: activePath,
      wholeFile: true,
      origStartLine: 1,
      origLineCount: 0,
      modStartLine: 1,
      modLineCount: 0,
      expectedBeforeSha256:
        activeChangedFile.kind === 'added'
          ? null
          : (beforeContentHash ?? activeChangedFile.before.hash ?? null),
      expectedLiveSha256:
        activeChangedFile.kind === 'deleted'
          ? null
          : (afterContentHash ?? activeChangedFile.after.hash ?? null),
      ...(activeChangedFile.kind !== 'deleted' && activeChangedFile.after.mode !== undefined
        ? { expectedLiveExecutable: (activeChangedFile.after.mode & 0o111) !== 0 }
        : {}),
    })
  }, [
    activeChangedFile,
    activePath,
    afterContentHash,
    beforeContentHash,
    fileLoading,
    offlineBlocked,
    sessionId,
    workbench,
  ])

  const stepChangedFile = useCallback(
    (delta: -1 | 1) => {
      if (workbench.changedFiles.length === 0) return
      const currentIdx = activePath
        ? workbench.changedFiles.findIndex((f) => f.path === activePath)
        : -1
      const nextIdx =
        currentIdx < 0
          ? 0
          : (currentIdx + delta + workbench.changedFiles.length) % workbench.changedFiles.length
      const nextFile = workbench.changedFiles[nextIdx]
      if (nextFile) {
        workbench.openFile(nextFile.path, { pin: false, transient: false })
        setViewMode('diff')
      }
    },
    [activePath, workbench],
  )

  // Global workbench keyboard shortcuts (`Cmd/Ctrl+P`, `Cmd/Ctrl+B`, `Alt+[` / `Alt+]`).
  useEffect(() => {
    const isMac = platform === 'darwin'
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event)) return
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (event.code === 'KeyP' || event.key.toLowerCase() === 'p')
      ) {
        event.preventDefault()
        setQuickOpenVisible(true)
        return
      }
      const modKeyMatches = isMac
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey
      if (modKeyMatches && !event.altKey && event.code === 'KeyB') {
        event.preventDefault()
        toggleExplorer()
        return
      }
      // Use physical key codes so macOS Option+[ (which types `“`) triggers file navigation reliably.
      if (event.altKey && (event.code === 'BracketLeft' || event.key === '[')) {
        event.preventDefault()
        stepChangedFile(-1)
      } else if (event.altKey && (event.code === 'BracketRight' || event.key === ']')) {
        event.preventDefault()
        stepChangedFile(1)
      } else if (
        codeTrail?.activeTrail &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        event.key === '['
      ) {
        event.preventDefault()
        codeTrail.prevStep()
      } else if (
        codeTrail?.activeTrail &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        event.key === ']'
      ) {
        event.preventDefault()
        codeTrail.nextStep()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [codeTrail, platform, stepChangedFile, toggleExplorer])

  // Adapt workbench open paths to PreviewTabStrip (filtering external / rich-block).
  const stripTabs = useMemo<PreviewTab[]>(
    () =>
      workbench.openPaths.map((entry) => ({
        id: entry.path,
        sessionId,
        kind: 'file',
        title: baseNameOf(entry.path),
        subtitle: entry.path,
        pinned: entry.pinned,
        ...(entry.transient ? { transient: true } : {}),
        lastAccessedAt: 0,
        loading: false,
        htmlViewport: 'desktop',
        dirtyOnDisk: false,
        reloadNonce: 0,
      })),
    [sessionId, workbench.openPaths],
  )

  const handleRemoveDraftStable = useCallback(
    (id: string) => {
      if (offlineBlocked) return
      void onRemoveCommentDraft(id)
    },
    [offlineBlocked, onRemoveCommentDraft],
  )

  const handleSymbolJumpStable = useCallback(
    (trigger: CodeReviewSymbolJumpTrigger) => {
      void handleSymbolJump(trigger)
    },
    [handleSymbolJump],
  )

  const handleAcceptHunkStable = useCallback(
    (hunk: NormalizedDiffHunk) => {
      void handleAcceptHunk(hunk)
    },
    [handleAcceptHunk],
  )

  const handleRejectHunkStable = useCallback(
    (hunk: NormalizedDiffHunk) => {
      void handleRejectHunk(hunk)
    },
    [handleRejectHunk],
  )

  const trailStepNumbersByPath = useMemo(() => {
    if (!activeTrail) return undefined
    const map = new Map<string, number[]>()
    activeTrail.steps.forEach((step, idx) => {
      const existing = map.get(step.filePath) ?? []
      existing.push(idx + 1)
      map.set(step.filePath, existing)
    })
    return map
  }, [activeTrail])

  const handleOpenTrailProjectFile = useCallback(
    (target: ProjectFileTarget) => {
      const normalized = normalizeTrailProjectFilePath(target.path)
      if (!normalized) return
      workbench.openFile(normalized, {
        ...(target.lineStart ? { line: target.lineStart } : {}),
        ...(target.startColumn ? { column: target.startColumn } : {}),
        pushHistory: true,
      })
    },
    [workbench],
  )

  const { stepThreads: activeTrailStepThreads, standaloneThreadsByLine } = useMemo(() => {
    const empty = {
      stepThreads: [] as CodeTrailDisplayThread[],
      standaloneThreadsByLine: new Map<number, CodeTrailDisplayThread[]>(),
    }
    if (!codeTrail || !activeTrail || !activeTrailStep) return empty
    const stepThreads = codeTrail.threads.filter((item) => item.stepId === activeTrailStep.stepId)
    const standalone = new Map<number, CodeTrailDisplayThread[]>()
    for (const item of codeTrail.threads) {
      if (item.stepId || item.filePath !== activePath) continue
      // Only pin standalone Q&A to a specific line when the file content hash still matches;
      // stale standalone threads fold into the active step's Q&A collapsible instead of mis-anchoring.
      if (afterContentHash && item.contentHash !== afterContentHash) {
        if (activeTrailStep.filePath === activePath) stepThreads.push(item)
        continue
      }
      const bucket = standalone.get(item.endLine) ?? []
      bucket.push(item)
      standalone.set(item.endLine, bucket)
    }
    return { stepThreads, standaloneThreadsByLine: standalone }
  }, [activePath, activeTrail, activeTrailStep, afterContentHash, codeTrail])

  const codeTrailOverlay = useMemo<ActiveCodeTrailOverlayData | undefined>(() => {
    if (!codeTrail || !activeTrail || !activeTrailStep) return undefined
    const isStepStale =
      activePath === activeTrailStep.filePath &&
      !fileLoading &&
      !offlineFileMissing &&
      Boolean(afterContentHash) &&
      afterContentHash !== activeTrailStep.contentHash
    return {
      trail: activeTrail,
      step: activeTrailStep,
      stepIndex: activeTrailStepIndex,
      returnToStepNonce,
      isStepStale,
      stepThreads: activeTrailStepThreads,
      standaloneThreadsByLine,
      hasOlderThreads: codeTrail.hasOlderThreads,
      onSelectStep: (idx) => {
        codeTrail.selectStep(idx)
      },
      onPrevStep: () => {
        codeTrail.prevStep()
      },
      onNextStep: () => {
        codeTrail.nextStep()
      },
      onExitTrail: codeTrail.exitTrail,
      onAskStep: () => {
        const lineCount =
          afterContent.length > 0 ? afterContent.replace(/\r\n?/gu, '\n').split('\n').length : 0
        const clampedStart =
          lineCount > 0
            ? Math.min(Math.max(1, activeTrailStep.startLine), lineCount)
            : activeTrailStep.startLine
        const clampedEnd =
          lineCount > 0
            ? Math.max(clampedStart, Math.min(activeTrailStep.endLine, lineCount))
            : activeTrailStep.endLine
        handleOpenLineComposer(clampedStart, clampedEnd, {
          trailStepId: activeTrailStep.stepId,
        })
      },
      onLocateInChat: onLocateChatMessage,
      onOpenProjectFile: handleOpenTrailProjectFile,
      onTrailZoneVisibleChange: (visible) => {
        setTrailZoneVisibilityState((prev) =>
          prev.token === trailVisibilityToken && prev.visible === visible
            ? prev
            : { token: trailVisibilityToken, visible },
        )
      },
    }
  }, [
    activePath,
    activeTrail,
    activeTrailStep,
    activeTrailStepIndex,
    activeTrailStepThreads,
    afterContent,
    afterContentHash,
    codeTrail,
    fileLoading,
    handleOpenLineComposer,
    handleOpenTrailProjectFile,
    offlineFileMissing,
    onLocateChatMessage,
    returnToStepNonce,
    standaloneThreadsByLine,
    trailVisibilityToken,
  ])

  const editorOverlay = (
    <CodeReviewEditorOverlay
      editor={activeMonacoEditor}
      secondaryEditor={secondaryMonacoEditor}
      activePath={activePath}
      secondaryFilePath={activeChangedFile?.previousPath ?? activePath}
      effectiveMode={displayedMode}
      changeKind={activeChangedFile?.kind}
      isChangedFile={isChangedFile}
      isRetainedLoading={isRetainedLoading}
      compactMobileLayout={isMobileViewport}
      canComment={canCommentActiveFile}
      acceptDisabled={offlineBlocked}
      rejecting={workbench.rejecting}
      rejectDisabledForFile={rejectDisabledForFile}
      hunks={hunks}
      activeFileDecisions={activeFileDecisions}
      isWholeFileAccepted={isWholeFileAccepted}
      activeFileDraftComments={activeFileDraftComments}
      inlineComposer={
        inlineComposer
          ? { ...inlineComposer, submitting: inlineComposer.submitting || offlineBlocked }
          : undefined
      }
      codeTrailOverlay={codeTrailOverlay}
      onOpenLineComposer={handleOpenLineComposer}
      onComposerDraftChange={handleComposerDraftChange}
      onSaveInlineComment={handleSaveInlineComment}
      onCancelInlineComposer={handleCancelInlineComposer}
      onRemoveCommentDraft={handleRemoveDraftStable}
      onAcceptHunk={handleAcceptHunkStable}
      onRejectHunk={handleRejectHunkStable}
      onSymbolJump={handleSymbolJumpStable}
    />
  )

  const feedbackBlocked = nativeInputBlocked || recoveryBlocked || offlineBlocked
  const canSendFeedback =
    !feedbackBlocked &&
    !workbench.sendingFeedback &&
    (totalDraftCount > 0 || feedbackNote.trim().length > 0)

  const closeQuickOpen = useCallback(() => setQuickOpenVisible(false), [])
  const viewerLocation = useMemo(
    () =>
      !isRetainedLoading && workbench.activeLocation
        ? {
            lineStart: workbench.activeLocation.lineStart,
            lineEnd: workbench.activeLocation.lineStart,
          }
        : undefined,
    [isRetainedLoading, workbench.activeLocation],
  )
  const suppressViewerAutoScroll = Boolean(
    activeTrailStep &&
    displayedPath === activeTrailStep.filePath &&
    !isRetainedLoading &&
    !viewerLocation,
  )

  const totalChangedFiles = Math.max(workbench.totalChangedCount, workbench.changedFiles.length)
  const isDesktopExplorerOpen = !isNarrowViewport && explorerOpen
  const explorerRailElement = (
    <CodeReviewExplorerRail
      key={`${hostKey}:${sessionId}`}
      sessionId={sessionId}
      projectId={projectId}
      scopeRootLabel={projectName}
      changedFiles={workbench.changedFiles}
      totalChangedCount={totalChangedFiles}
      hasMoreChanged={workbench.hasMoreChanged}
      loadingMoreChanged={workbench.loadingMoreChanged}
      loadMoreChangedError={workbench.loadMoreChangedError}
      changedError={
        workbench.changedError ??
        (workbench.completeness === 'unavailable' ? workbench.unavailableReason : undefined)
      }
      changedLoading={workbench.changedLoading}
      refreshNonce={workbench.refreshNonce}
      reviewedFilePaths={workbench.reviewedFilePaths}
      activePath={activePath}
      commentCountByPath={commentCountByPath}
      exploreOnly={isExploreChrome}
      trailStepNumbersByPath={trailStepNumbersByPath}
      onSelectChangedFile={(path) => {
        workbench.openFile(path, { pin: false, transient: false })
        setViewMode('diff')
        if (isNarrowViewport) setExplorerOpen(false)
      }}
      onSelectProjectFile={(path, keep) => {
        workbench.openFile(path, { pin: false, transient: !keep })
        if (isNarrowViewport) setExplorerOpen(false)
      }}
      onLoadMoreChanged={() => void workbench.loadMoreChanged()}
      onRetryChanged={workbench.refresh}
    />
  )

  const showPreviewTabStrip = !isMobileViewport || stripTabs.length > 1

  const scopeSwitcherElement = !isExploreChrome ? (
    <fieldset
      data-titlebar-interactive
      aria-label={t('changes.scope_aria')}
      className={
        isMobileViewport
          ? 'm-0 mx-3 mt-2.5 mb-1 grid shrink-0 grid-cols-2 rounded-lg bg-surface-muted/90 p-0.5 text-caption'
          : 'm-0 inline-flex shrink-0 items-center justify-self-center rounded-lg bg-surface-muted/90 p-0.5 text-caption'
      }
    >
      <button
        type="button"
        disabled={workbench.noBaselineFallback || offlineBlocked}
        title={workbench.noBaselineFallback ? t('code_review.empty.no_baseline') : undefined}
        data-pact-cr-scope="session"
        className={`h-6.5 shrink-0 whitespace-nowrap rounded-md px-2.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          workbench.scope === 'session'
            ? 'cursor-pointer bg-surface-raised text-primary shadow-xs'
            : 'cursor-pointer text-secondary hover:text-primary'
        }`}
        onClick={() => workbench.setScope('session')}
      >
        {t('code_review.header.scope_session')}
      </button>
      <button
        type="button"
        disabled={offlineBlocked}
        data-pact-cr-scope="uncommitted"
        className={`h-6.5 shrink-0 cursor-pointer whitespace-nowrap rounded-md px-2.5 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
          workbench.scope === 'uncommitted'
            ? 'bg-surface-raised text-primary shadow-xs'
            : 'text-secondary hover:text-primary'
        }`}
        onClick={() => workbench.setScope('uncommitted')}
      >
        {t('code_review.header.scope_uncommitted')}
      </button>
    </fieldset>
  ) : null

  const editorSheetElement = (
    <main
      data-pact-cr-editor-sheet
      className="workspace-sheet flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
    >
      {showPreviewTabStrip ? (
        <PreviewTabStrip
          tabs={stripTabs}
          activeTabId={activePath}
          leadingSlot={
            stripTabs.length > 0 || workbench.canGoBack || workbench.canGoForward ? (
              <div
                className={`flex shrink-0 items-center gap-0.5 ${
                  stripTabs.length > 0 ? 'mr-1 border-r border-border pr-1.5' : ''
                }`}
              >
                <button
                  type="button"
                  disabled={!workbench.canGoBack}
                  aria-label={t('code_review.walkthrough.back_aria')}
                  title={t('code_review.walkthrough.back_aria')}
                  data-pact-cr-history-back
                  className="grid size-6.5 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-35"
                  onClick={workbench.goBack}
                >
                  <ArrowLeft aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  disabled={!workbench.canGoForward}
                  aria-label={t('code_review.walkthrough.forward_aria')}
                  title={t('code_review.walkthrough.forward_aria')}
                  data-pact-cr-history-forward
                  className="grid size-6.5 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-35"
                  onClick={workbench.goForward}
                >
                  <ArrowRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </button>
              </div>
            ) : undefined
          }
          onSelectTab={(tabId) => workbench.openFile(tabId, { pushHistory: true })}
          onPinTab={(tabId, pinned) => workbench.pinTab(tabId, pinned)}
          onCloseTab={(tabId) => workbench.closeTab(tabId)}
          onCloseOtherTabs={(tabId) => workbench.closeOtherTabs(tabId)}
          onCloseTabsToRight={(tabId) => workbench.closeTabsToRight(tabId)}
        />
      ) : null}

      <CodeReviewWalkthroughBar
        activePath={activePath}
        changeKind={activeChangedFile?.kind}
        isChangedFile={isChangedFile}
        fileAccepted={isFileAccepted}
        currentHunkIndex={currentHunkIndex}
        totalHunks={hunks.length}
        viewMode={effectiveMode}
        renderSideBySide={renderSideBySide}
        foldUnchanged={foldUnchanged}
        fileLoading={fileLoading}
        compactHunkMode={compactHunkMode}
        maxInlineHunks={MAX_INLINE_HUNK_ZONES}
        currentHunkAccepted={activeCompactHunkAccepted}
        rejecting={workbench.rejecting}
        acceptDisabled={offlineBlocked}
        rejectDisabled={rejectDisabledForFile}
        refreshDisabled={offlineBlocked}
        rejectDisabledReason={
          offlineBlocked
            ? t('code_review.feedback.blocked_disconnected')
            : t('code_review.hunk.renamed_reject_unsupported')
        }
        projectId={projectId}
        sessionId={sessionId}
        worktreeId={worktreeId}
        platform={platform}
        onPrevHunk={() => diffViewerHandleRef.current?.goToHunk(-1)}
        onNextHunk={() => diffViewerHandleRef.current?.goToHunk(1)}
        onAcceptCurrentHunk={
          activeCompactHunk ? () => void handleAcceptHunk(activeCompactHunk) : undefined
        }
        onRejectCurrentHunk={
          activeCompactHunk ? () => void handleRejectHunk(activeCompactHunk) : undefined
        }
        onAcceptFile={() => void handleAcceptFile()}
        onRejectFile={() => void handleRejectFile()}
        onViewModeChange={setViewMode}
        onToggleSplit={() => setRenderSideBySide((v) => !v)}
        onToggleFold={() => setFoldUnchanged((v) => !v)}
        onRefresh={workbench.refresh}
        onNotice={onNotice}
      />

      {offlineBlocked ? (
        <output
          data-pact-cr-disconnected-banner
          className="flex items-center gap-2 border-b border-status-warning/30 bg-status-warning-muted/70 px-3 py-1.5 text-[11.5px] text-status-warning-foreground"
        >
          <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{t('code_review.feedback.blocked_disconnected')}</span>
        </output>
      ) : null}

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {!activePath ? (
          <div className="grid h-full place-items-center p-8 text-center text-caption text-tertiary">
            {t('code_review.empty.select_file')}
          </div>
        ) : showInitialLoading ? (
          <div className="grid h-full place-items-center text-caption text-secondary">
            {t('file.preview.loading')}
          </div>
        ) : offlineFileMissing ? (
          <div
            data-pact-cr-file-offline
            className="grid h-full place-items-center p-8 text-center text-caption text-status-warning-foreground"
          >
            <div className="flex max-w-sm flex-col items-center gap-2">
              <AlertTriangle aria-hidden="true" className="size-4" strokeWidth={1.75} />
              <span>{t('code_review.feedback.blocked_disconnected')}</span>
            </div>
          </div>
        ) : fileError ? (
          activeTrail &&
          activeTrailStep &&
          codeTrail &&
          activePath === activeTrailStep.filePath &&
          !pendingStepFileNav ? (
            <CodeTrailMissingFileStage
              trail={activeTrail}
              step={activeTrailStep}
              stepIndex={activeTrailStepIndex}
              stepThreads={activeTrailStepThreads}
              hasOlderThreads={codeTrail.hasOlderThreads}
              message={fileError}
              isError
              retryDisabled={offlineBlocked}
              onRetry={() => setFileRetryNonce((n) => n + 1)}
              onSelectStep={(idx) => {
                codeTrail.selectStep(idx)
              }}
              onPrevStep={() => {
                codeTrail.prevStep()
              }}
              onNextStep={() => {
                codeTrail.nextStep()
              }}
              onExitTrail={codeTrail.exitTrail}
              onAskHere={() => undefined}
              onLocateInChat={onLocateChatMessage}
              onOpenProjectFile={handleOpenTrailProjectFile}
            />
          ) : (
            <div className="grid h-full place-items-center p-8 text-center text-caption text-status-danger-foreground">
              <div className="flex max-w-sm flex-col items-center gap-3">
                <span>{fileError}</span>
                <button
                  type="button"
                  disabled={offlineBlocked}
                  data-pact-cr-file-retry
                  className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-row-hover disabled:cursor-not-allowed disabled:opacity-45"
                  onClick={() => setFileRetryNonce((n) => n + 1)}
                >
                  <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                  <span>{t('common.retry')}</span>
                </button>
              </div>
            </div>
          )
        ) : binaryFallbackFile ? (
          <ProjectBinaryFallback
            file={binaryFallbackFile}
            platform={platform}
            onCopyPath={() => {
              void navigator.clipboard?.writeText(binaryFallbackFile.relativePath).then(
                () => onToast(t('file.image.copied_path')),
                () => onNotice(t('file.image.copy_failed')),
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
                        relativePath: binaryFallbackFile.relativePath,
                        persistPreference: false,
                      })
                      .catch(() => undefined)
                  }
                : undefined
            }
          />
        ) : diffPreviewUnavailable ? (
          activeTrail &&
          activeTrailStep &&
          codeTrail &&
          activePath === activeTrailStep.filePath &&
          !pendingStepFileNav ? (
            <CodeTrailMissingFileStage
              trail={activeTrail}
              step={activeTrailStep}
              stepIndex={activeTrailStepIndex}
              stepThreads={activeTrailStepThreads}
              hasOlderThreads={codeTrail.hasOlderThreads}
              message={t('code_review.empty.diff_unavailable')}
              isError={false}
              onSelectStep={(idx) => {
                codeTrail.selectStep(idx)
              }}
              onPrevStep={() => {
                codeTrail.prevStep()
              }}
              onNextStep={() => {
                codeTrail.nextStep()
              }}
              onExitTrail={codeTrail.exitTrail}
              onAskHere={() => undefined}
              onLocateInChat={onLocateChatMessage}
              onOpenProjectFile={handleOpenTrailProjectFile}
            />
          ) : (
            <div className="grid h-full place-items-center p-8 text-center text-caption text-secondary">
              {t('code_review.empty.diff_unavailable')}
            </div>
          )
        ) : (
          <SavedCodeBoundary
            resetKey={`${contentKey}:${displayedPath ?? ''}`}
            fallback={
              <div
                data-pact-cr-viewer-fallback
                className="flex min-h-0 flex-1 items-center justify-center p-8"
                role="alert"
              >
                <div className="w-full max-w-72 text-center">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mx-auto size-5 text-status-warning-foreground"
                    strokeWidth={1.75}
                  />
                  <h3 className="mt-2 text-body font-medium text-primary">
                    {t('changes.code_viewer.unavailable_title')}
                  </h3>
                  <p className="mt-1 text-caption leading-relaxed text-secondary">
                    {t('changes.code_viewer.unavailable_desc')}
                  </p>
                  <button
                    type="button"
                    data-pact-cr-viewer-retry
                    className="pact-pressable mt-3 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-row-hover"
                    onClick={() => setFileRetryNonce((n) => n + 1)}
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    <span>{t('common.retry')}</span>
                  </button>
                </div>
              </div>
            }
          >
            <Suspense
              fallback={
                <div className="grid h-full place-items-center text-caption text-secondary">
                  {displayedMode === 'diff'
                    ? t('diff.viewer.loading')
                    : t('file.code_viewer.loading')}
                </div>
              }
            >
              {displayedMode === 'diff' ? (
                <LazyCodeReviewViewer
                  mode="diff"
                  path={displayedPath ?? activePath}
                  before={beforeContent}
                  after={afterContent}
                  beforeContentHash={displayedBeforeContentHash}
                  afterContentHash={displayedAfterContentHash}
                  language={
                    projectFileLanguage(
                      displayedPath ?? activePath,
                      afterContent || beforeContent,
                    ) ?? 'plaintext'
                  }
                  renderSideBySide={renderSideBySide}
                  hideUnchangedRegions={foldUnchanged}
                  refreshToken={workbench.refreshNonce}
                  location={viewerLocation}
                  openRequest={!isRetainedLoading ? workbench.activeLocation?.nonce : undefined}
                  suppressAutoScroll={suppressViewerAutoScroll}
                  viewerRef={diffViewerHandleRef}
                  onHunkStateChange={(state) => {
                    if (!isRetainedLoading) setDiffHunkState({ key: displayedRevisionKey, state })
                  }}
                  onLineChanges={(changes) => {
                    if (!isRetainedLoading) {
                      setRawLineChangesState({ key: displayedRevisionKey, changes })
                    }
                  }}
                  onDiffEditorReady={setDiffEditor}
                  onCreateComment={
                    !isRetainedLoading
                      ? (selection) =>
                          handleOpenLineComposer(selection.startLine, selection.endLine)
                      : undefined
                  }
                  overlay={editorOverlay}
                />
              ) : (
                <LazyCodeReviewViewer
                  mode="file"
                  path={displayedPath ?? activePath}
                  content={afterContent}
                  contentHash={displayedAfterContentHash}
                  language={
                    projectFileLanguage(
                      displayedPath ?? activePath,
                      afterContent || beforeContent,
                    ) ?? 'plaintext'
                  }
                  location={viewerLocation}
                  openRequest={!isRetainedLoading ? workbench.activeLocation?.nonce : undefined}
                  suppressAutoScroll={suppressViewerAutoScroll}
                  onEditorReady={setCodeEditor}
                  onCreateComment={
                    !isRetainedLoading
                      ? (selection) =>
                          handleOpenLineComposer(selection.startLine, selection.endLine)
                      : undefined
                  }
                  overlay={editorOverlay}
                />
              )}
            </Suspense>
          </SavedCodeBoundary>
        )}

        {activeTrail &&
        activeTrailStep &&
        codeTrail &&
        !pendingStepFileNav &&
        !(
          activePath === activeTrailStep.filePath && Boolean(fileError || diffPreviewUnavailable)
        ) &&
        (activePath !== activeTrailStep.filePath ||
          (!fileLoading &&
            !isRetainedLoading &&
            (!trailZoneVisible || Boolean(binaryFallbackFile || offlineFileMissing)))) ? (
          <CodeTrailFloatingReturnPill
            stepIndex={activeTrailStepIndex}
            totalSteps={activeTrail.steps.length}
            stepTitle={activeTrailStep.title}
            onReturnToStep={() => {
              setViewMode(activeTrailStep.viewMode)
              setReturnToStepNonce((n) => n + 1)
              workbench.openFile(activeTrailStep.filePath, {
                pin: false,
                transient: false,
              })
            }}
            onNextStep={() => {
              codeTrail.nextStep()
            }}
            onExitTrail={codeTrail.exitTrail}
          />
        ) : null}
      </div>
    </main>
  )

  return (
    <section
      ref={rootRef}
      aria-label={t('code_review.header.aria')}
      data-pact-code-review-workbench
      data-explorer-open={isDesktopExplorerOpen ? 'true' : 'false'}
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-canvas text-primary"
    >
      {/* Borderless Warm Porcelain Atelier Titlebar — calm 3-zone Left / Center / Right rhythm */}
      <header className="pact-titlebar workspace-titlebar h-12 shrink-0 bg-canvas">
        <div
          data-pact-cr-titlebar-content
          className="pact-titlebar-content flex h-full min-w-0 items-center justify-between gap-2 px-3 lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] lg:gap-3 lg:px-3.5"
        >
          {/* Left: borderless explorer toggle + quiet Back to Chat + subtle project context */}
          <div className="flex min-w-0 items-center gap-1">
            <button
              ref={explorerToggleRef}
              type="button"
              data-pact-cr-explorer-toggle
              aria-expanded={explorerOpen}
              aria-label={t('code_review.header.toggle_explorer')}
              title={t('code_review.header.toggle_explorer')}
              className={`pact-pressable relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                explorerOpen
                  ? 'bg-row-selected text-primary'
                  : 'text-secondary hover:bg-row-hover hover:text-primary'
              }`}
              onClick={toggleExplorer}
            >
              <PanelLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
              {isMobileViewport && !isExploreChrome && totalChangedFiles > 0 ? (
                <span
                  aria-hidden="true"
                  data-pact-cr-explorer-badge
                  className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-inverse px-1 text-[10px] leading-none font-semibold tabular-nums text-inverse"
                >
                  {totalChangedFiles > 99 ? '99+' : totalChangedFiles}
                </span>
              ) : null}
            </button>

            <button
              type="button"
              data-pact-cr-back-to-chat
              className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              onClick={workbench.closeWorkbench}
            >
              <ArrowLeft aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{t('code_review.header.back_to_chat')}</span>
            </button>

            <div
              className="hidden min-w-0 items-center gap-1.5 text-caption lg:flex"
              title={`${projectName} / ${sessionTitle}`}
            >
              <span aria-hidden="true" className="shrink-0 text-border-strong">
                /
              </span>
              <span className="max-w-40 truncate text-tertiary">{projectName}</span>
            </div>
          </div>

          {/* Center: single primary scope switcher (relocated into Explorer drawer on < 700px mobile) */}
          {!isExploreChrome && !isMobileViewport ? (
            scopeSwitcherElement
          ) : (
            <div aria-hidden="true" className="hidden lg:block" />
          )}

          {/* Right: review progress -> Quick Open -> Send feedback */}
          <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5">
            {!isExploreChrome ? (
              <div
                data-pact-cr-files-progress
                title={t('code_review.header.files_reviewed', {
                  reviewed: workbench.reviewedFilePaths.size,
                  total: totalChangedFiles,
                })}
                className="hidden shrink-0 items-center gap-1.5 whitespace-nowrap px-1.5 text-[11.5px] font-medium tabular-nums text-secondary lg:inline-flex"
              >
                <span
                  aria-hidden="true"
                  className="inline-block h-1 w-7 overflow-hidden rounded-full bg-border-strong"
                >
                  <span
                    className={`block h-full rounded-full transition-all duration-200 ${
                      totalChangedFiles > 0 && workbench.reviewedFilePaths.size >= totalChangedFiles
                        ? 'bg-diff-added-foreground'
                        : 'bg-focus'
                    }`}
                    style={{
                      width: `${
                        totalChangedFiles > 0
                          ? Math.min(
                              100,
                              Math.round(
                                (workbench.reviewedFilePaths.size / totalChangedFiles) * 100,
                              ),
                            )
                          : 0
                      }%`,
                    }}
                  />
                </span>
                <span>
                  {workbench.reviewedFilePaths.size} / {totalChangedFiles}
                </span>
              </div>
            ) : null}

            <button
              type="button"
              aria-label={t('code_review.header.quick_open')}
              title={t('code_review.header.quick_open')}
              data-pact-cr-quick-open-btn
              className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-caption text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              onClick={() => setQuickOpenVisible(true)}
            >
              <Search aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <kbd className="hidden rounded bg-surface-muted px-1 py-0.5 font-mono text-[10px] text-tertiary lg:inline">
                {quickOpenShortcut}
              </kbd>
            </button>

            {/* Decoupled Send feedback trigger & popover */}
            <div className="relative shrink-0" data-titlebar-interactive>
              <button
                type="button"
                data-pact-cr-send-feedback-btn
                className="pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-surface-inverse px-3 text-caption font-medium text-inverse hover:brightness-95 focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => setFeedbackOpen((v) => !v)}
              >
                <Send aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                <span>
                  {totalDraftCount > 0
                    ? t('code_review.header.send_feedback_count', { count: totalDraftCount })
                    : t('code_review.header.send_feedback')}
                </span>
              </button>

              {feedbackOpen ? (
                <dialog
                  open
                  aria-label={t('code_review.feedback.title')}
                  data-pact-cr-feedback-popover
                  className="select-text absolute top-10 right-0 left-auto z-40 m-0 w-[min(22rem,calc(100vw-1.5rem))] rounded-2xl border border-border-strong bg-surface-raised p-3.5 text-caption text-primary shadow-popover"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="font-semibold text-primary">
                      {t('code_review.feedback.title')}
                    </span>
                    <button
                      type="button"
                      aria-label={t('common.close')}
                      className="grid size-5 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
                      onClick={() => setFeedbackOpen(false)}
                    >
                      <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>

                  {feedbackBlocked ? (
                    <div className="mb-3 rounded-xl border border-status-warning/40 bg-status-warning-muted p-2.5 text-status-warning-foreground">
                      <div className="flex items-start gap-2">
                        <AlertTriangle
                          aria-hidden="true"
                          className="mt-0.5 size-4 shrink-0"
                          strokeWidth={1.75}
                        />
                        <p className="leading-relaxed">
                          {offlineBlocked
                            ? t('code_review.feedback.blocked_disconnected')
                            : nativeInputBlocked
                              ? t('code_review.feedback.blocked_native_input')
                              : t('code_review.feedback.blocked_recovery')}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="mt-2 inline-flex h-7 cursor-pointer items-center rounded-lg bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover"
                        onClick={() => {
                          setFeedbackOpen(false)
                          workbench.closeWorkbench()
                        }}
                      >
                        {t('code_review.feedback.go_to_chat')}
                      </button>
                    </div>
                  ) : null}

                  <p data-pact-cr-feedback-summary className="mb-2 text-secondary">
                    {totalDraftCount === 0
                      ? t('code_review.feedback.no_comments')
                      : chatDraftCount > 0
                        ? t('code_review.feedback.mixed_summary', {
                            fileCount: fileDraftCount,
                            chatCount: chatDraftCount,
                          })
                        : t('code_review.feedback.file_only_summary', { count: fileDraftCount })}
                  </p>

                  <label className="mb-1 block text-[11px] font-medium text-secondary">
                    {t('code_review.feedback.note_label')}
                  </label>
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={feedbackNote}
                    placeholder={t('code_review.feedback.note_placeholder')}
                    data-pact-cr-feedback-note
                    className="w-full resize-none rounded-xl border border-border bg-surface px-2.5 py-2 text-[12.5px] text-primary outline-none focus:border-focus"
                    onChange={(event) => setFeedbackNote(event.target.value)}
                  />
                  <p className="mt-1.5 text-[11px] text-tertiary">
                    {t('code_review.feedback.composer_preserved')}
                  </p>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      className="pact-pressable h-7.5 cursor-pointer rounded-lg border border-border bg-surface px-2.5 font-medium text-secondary hover:bg-row-hover hover:text-primary"
                      onClick={() => setFeedbackOpen(false)}
                    >
                      {t('code_review.comment.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={!canSendFeedback}
                      data-pact-cr-feedback-submit
                      className="pact-pressable inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-3 font-medium text-inverse disabled:cursor-default disabled:opacity-45"
                      onClick={() => {
                        const submittedNote = feedbackNote
                        void (async () => {
                          const ok = await workbench.sendReviewFeedback({ note: submittedNote })
                          if (ok) {
                            setFeedbackNote((prev) => (prev === submittedNote ? '' : prev))
                            setFeedbackOpen(false)
                          }
                        })()
                      }}
                    >
                      <Send aria-hidden="true" className="size-3" strokeWidth={1.75} />
                      <span>
                        {workbench.sendingFeedback
                          ? t('code_review.feedback.sending')
                          : t('code_review.feedback.send')}
                      </span>
                    </button>
                  </div>
                </dialog>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      {/* Main Warm Porcelain Atelier Split Body */}
      {isNarrowViewport ? (
        <div data-pact-cr-body-layout className="relative flex min-h-0 flex-1 overflow-hidden">
          <div
            data-pact-cr-editor-pane
            aria-hidden={explorerOpen}
            inert={explorerOpen}
            className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
          >
            {editorSheetElement}
          </div>
          {explorerOpen ? (
            <div
              data-pact-cr-explorer-drawer
              className="absolute inset-0 z-30 flex bg-canvas/55 backdrop-blur-[1px]"
            >
              <dialog
                ref={explorerDrawerRef}
                open
                aria-modal="true"
                aria-label={t('code_review.header.toggle_explorer')}
                data-pact-cr-explorer-pane
                className="m-0 flex h-full w-72 max-w-[85vw] flex-col border-0 border-r border-border bg-canvas p-0 text-primary shadow-dialog"
              >
                {isMobileViewport ? scopeSwitcherElement : null}
                {explorerRailElement}
              </dialog>
              <button
                type="button"
                tabIndex={-1}
                aria-label={t('common.close')}
                className="h-full flex-1 cursor-default bg-transparent"
                onClick={() => setExplorerOpen(false)}
              />
            </div>
          ) : null}
        </div>
      ) : (
        <Group
          data-pact-cr-body-layout
          className="flex min-h-0 flex-1 overflow-hidden"
          id="code-review-workbench-layout"
          orientation="horizontal"
          resizeTargetMinimumSize={{ coarse: 28, fine: 16 }}
          onLayoutChanged={handleDesktopLayoutChanged}
        >
          <Panel
            data-pact-cr-explorer-pane
            id="cr-explorer"
            panelRef={explorerPanelRef}
            collapsible
            collapsedSize="0%"
            defaultSize={explorerOpen ? '22%' : '0%'}
            minSize="13rem"
            maxSize="36%"
            data-open={explorerOpen}
            className="min-w-0 overflow-hidden bg-transparent"
          >
            <div
              className="h-full min-h-0 overflow-hidden"
              aria-hidden={!explorerOpen}
              inert={!explorerOpen}
            >
              {explorerRailElement}
            </div>
          </Panel>
          <Separator
            className="workspace-separator"
            data-open={explorerOpen}
            disabled={!explorerOpen}
            aria-label={t('workspace.shell.resize_navigation_aria')}
          />
          <Panel
            data-pact-cr-editor-pane
            id="cr-editor"
            minSize="22rem"
            className="relative min-w-0 overflow-hidden"
          >
            {editorSheetElement}
          </Panel>
        </Group>
      )}

      {quickOpenVisible ? (
        <CodeReviewQuickOpenModal
          open
          projectId={projectId}
          sessionId={sessionId}
          onClose={closeQuickOpen}
          onSelectFile={(path) => workbench.openFile(path, { pin: false, transient: false })}
        />
      ) : null}

      <CodeReviewSymbolPopover
        state={symbolPopover}
        onClose={() => setSymbolPopoverState(undefined)}
        onSelect={(candidate) => {
          workbench.openFile(candidate.path, {
            line: candidate.line,
            column: candidate.column,
            pin: false,
            transient: false,
          })
        }}
      />

      <CodeReviewOverlapDiscardModal
        targetPath={workbench.pendingOverlapReject?.request.path}
        comments={workbench.pendingOverlapReject?.comments}
        busy={workbench.rejecting}
        confirmDisabled={offlineBlocked}
        onConfirm={() => void workbench.confirmOverlapReject()}
        onCancel={workbench.cancelOverlapReject}
      />
    </section>
  )
}
