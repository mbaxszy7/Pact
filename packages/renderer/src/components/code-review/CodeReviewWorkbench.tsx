import type * as monaco from 'monaco-editor/editor/editor.api.js'

import { AlertTriangle, ArrowLeft, ArrowRight, RotateCcw } from 'lucide-react'
import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
  type AnchoredComment,
  type CodeSourceKind,
  type FileCommentAnchor,
  type Project,
} from '@pact/contracts'

import type { PreviewTab } from '../../app/preview-tabs'
import type { CodeReviewWorkbenchState } from '../../app/useCodeReviewWorkbench'
import type { CodeTrailDisplayThread, CodeTrailState } from '../../app/useCodeTrail'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { DiffHunkState, ProjectDiffViewerHandle } from '../project-file/ProjectCodeViewer'
import type { FileCommentSaveOutcome } from '../project-file/ProjectFilePanel'
import type { HtmlViewportMode } from '../project-file/ProjectHtmlViewer'

import { useIsRemoteHost, useWorkspaceHostKey } from '../../app/remote-host-scope'
import { useCodeIntelligence, type SyncedCodeDocument } from '../../app/useCodeIntelligence'
import { useI18n } from '../../i18n/LocaleProvider'
import { PreviewTabStrip } from '../project-file/PreviewTabStrip'
import { projectFileLanguage } from '../project-file/project-file-language'
import { isDiffPanelShortcutBlocked, SavedCodeBoundary } from '../project-file/WholeSessionDiffView'
import { CodeLensLanguageServicesModal } from './CodeLensLanguageServicesModal'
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
  CodeReviewRichPreviewStage,
  normalizeWorkspaceRelativePath,
  resolveCodeReviewStageState,
  type CodeReviewViewMode,
} from './CodeReviewRichPreviewStage'
import { CodeReviewStatusBar, formatLanguageDisplay } from './CodeReviewStatusBar'
import { LazyCodeReviewViewer } from './CodeReviewViewerShell'
import { CodeReviewWalkthroughBar } from './CodeReviewWalkthroughBar'
import { CodeReviewWorkbenchHeader } from './CodeReviewWorkbenchHeader'
import { CodeTrailFloatingReturnPill, CodeTrailMissingFileStage } from './CodeTrailOverlayCards'
import {
  bindEditorCodeIntelligence,
  disposePeekModelsForAuthority,
} from './project-code-intelligence'
import {
  normalizeMonacoLineChanges,
  useCodeReviewFileContent,
  type NormalizedDiffHunk,
} from './project-code-review-addons'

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
  readonly workspaceGeneration?: number | undefined
  readonly recoveryGeneration?: number | undefined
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

export const normalizeTrailProjectFilePath = normalizeWorkspaceRelativePath

const EMPTY_LINE_CHANGES: readonly monaco.editor.ILineChange[] = []
const EMPTY_HUNKS: readonly NormalizedDiffHunk[] = []

function baseNameOf(path: string): string {
  return path.split('/').at(-1) ?? path
}

interface DependencyTabState {
  readonly tabId: string
  readonly targetId: string
  readonly displayName: string
  readonly packageLabel?: string | undefined
  readonly languageId: string
  readonly content?: string | undefined
  readonly contentHash?: string | undefined
  readonly loading: boolean
  readonly error?: string | undefined
  readonly line?: number | undefined
  readonly nonce: number
}

function isViewportBelow(minWidthPx: number): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    !window.matchMedia(`(min-width: ${minWidthPx}px)`).matches
  )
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
  workspaceGeneration,
  recoveryGeneration,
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
  const composerOpenNonceRef = useRef(0)
  const depNavNonceRef = useRef(0)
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

  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => isViewportBelow(860))
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => isViewportBelow(700))
  const [explorerOpen, setExplorerOpen] = useState<boolean>(() => !isViewportBelow(860))
  const [viewModeOverride, setViewModeOverride] = useState<
    { readonly key: string; readonly mode: CodeReviewViewMode } | undefined
  >(undefined)
  const [htmlViewport, setHtmlViewport] = useState<HtmlViewportMode>('desktop')
  const [imageMetaState, setImageMetaState] = useState<{
    readonly path: string
    readonly meta: string | undefined
  }>({ path: '', meta: undefined })
  const [renderSideBySide, setRenderSideBySide] = useState(false)
  const [foldUnchanged, setFoldUnchanged] = useState(false)
  const [quickOpenVisible, setQuickOpenVisible] = useState(false)
  const [quickOpenPrefix, setQuickOpenPrefix] = useState<'' | '@' | '#' | ':'>('')
  const [searchFocusNonce, setSearchFocusNonce] = useState(0)
  const [cursorPosition, setCursorPosition] = useState<{
    readonly line: number
    readonly column: number
  }>({
    line: 1,
    column: 1,
  })
  const [lspModalState, setLspModalState] = useState<{
    readonly open: boolean
    readonly focusServerId?: string | undefined
  }>({ open: false })
  const [dependencyTabs, setDependencyTabs] = useState<readonly DependencyTabState[]>([])
  const [activeDependencyTabId, setActiveDependencyTabId] = useState<string | undefined>(undefined)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [fileRetryNonce, setFileRetryNonce] = useState(0)
  // Never pre-fill feedback note per UX rule.
  const [feedbackNote, setFeedbackNote] = useState('')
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
  const activeChangedFile = useMemo(
    () =>
      activePath
        ? (workbench.changedFiles.find((f) => f.path === activePath) ??
          workbench.lookedUpFilesByPath?.get(activePath))
        : undefined,
    [activePath, workbench.changedFiles, workbench.lookedUpFilesByPath],
  )
  const isChangedFile = Boolean(activeChangedFile)

  const [syncedTrailStep, setSyncedTrailStep] = useState<{
    readonly key: string | undefined
    readonly filePath?: string | undefined
    readonly viewMode?: 'diff' | 'file' | undefined
  }>({
    key: trailStepNavKey,
    filePath: activeTrailStep?.filePath,
    viewMode: activeTrailStep?.viewMode,
  })
  const [pendingStepFileNav, setPendingStepFileNav] = useState<
    | { readonly stepKey: string; readonly targetPath: string; readonly holdMode: 'diff' | 'file' }
    | undefined
  >(undefined)

  if (trailStepNavKey !== syncedTrailStep.key) {
    const prevKey = `${activePath ?? ''}:${workbench.activeLocation?.nonce ?? 0}:${syncedTrailStep.key ?? ''}:${returnToStepNonce}`
    const prevMode =
      viewModeOverride?.key === prevKey
        ? viewModeOverride.mode
        : syncedTrailStep.filePath && activePath === syncedTrailStep.filePath
          ? syncedTrailStep.viewMode
          : undefined
    const holdMode: 'diff' | 'file' =
      isChangedFile && prevMode !== 'file' && prevMode !== 'preview' ? 'diff' : 'file'
    setSyncedTrailStep({
      key: trailStepNavKey,
      filePath: activeTrailStep?.filePath,
      viewMode: activeTrailStep?.viewMode,
    })
    if (activeTrailStep && activePath !== activeTrailStep.filePath) {
      setPendingStepFileNav({
        stepKey: trailStepNavKey!,
        targetPath: activeTrailStep.filePath,
        holdMode,
      })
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

  const activeViewOverrideKey = `${activePath ?? ''}:${workbench.activeLocation?.nonce ?? 0}:${trailStepNavKey ?? ''}:${returnToStepNonce}`
  const setViewMode = useCallback(
    (mode: CodeReviewViewMode) => {
      setViewModeOverride({ key: activeViewOverrideKey, mode })
    },
    [activeViewOverrideKey],
  )
  const manualViewMode: CodeReviewViewMode | undefined =
    pendingStepFileNav && activePath !== pendingStepFileNav.targetPath
      ? pendingStepFileNav.holdMode
      : viewModeOverride?.key === activeViewOverrideKey
        ? viewModeOverride.mode
        : activeTrailStep && activePath === activeTrailStep.filePath
          ? activeTrailStep.viewMode
          : undefined
  const effectiveMode: 'diff' | 'file' =
    isChangedFile &&
    manualViewMode !== 'file' &&
    !(manualViewMode === 'preview' && activeChangedFile?.kind !== 'deleted')
      ? 'diff'
      : 'file'

  // Load active file diff or full content.
  const targetKey = `${hostKey}:${sessionId}:${workbench.scope}:${effectiveMode}:${activePath ?? ''}`
  const contentKey = `${targetKey}:${activeChangedFile?.kind ?? ''}:${workbench.refreshNonce}:${fileRetryNonce}`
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
    resolvedFileState?.key === contentKey &&
    !fileLoading &&
    !fileError &&
    resolvedFileState.fullFile?.binaryFallback
      ? resolvedFileState.fullFile
      : undefined
  const hasLineOrTrailAnchor = Boolean(
    workbench.activeLocation !== undefined ||
    (activeTrail && activeTrailStep && activeTrailStep.filePath === activePath),
  )
  const stagePath = activePath ? (displayedPath ?? activePath) : undefined
  const stageIsRetainedOther = Boolean(stagePath && activePath && stagePath !== activePath)
  const stageManualMode = stageIsRetainedOther
    ? viewModeOverride?.key.startsWith(`${stagePath}:`)
      ? viewModeOverride.mode
      : undefined
    : manualViewMode
  const {
    richCaps,
    uiViewMode,
    activeRichStageKind,
    isRichPreviewActive,
    previewSummary: richPreviewSummary,
  } = resolveCodeReviewStageState({
    path: stagePath,
    content: afterContent,
    lineCount: activeDisplayState?.fullFile?.lineCount,
    changeKind: stageIsRetainedOther ? undefined : activeChangedFile?.kind,
    isChangedFile: stageIsRetainedOther ? displayedMode === 'diff' : isChangedFile,
    effectiveMode: displayedMode,
    manualViewMode: stageManualMode,
    hasLineOrTrailAnchor: stageIsRetainedOther ? false : hasLineOrTrailAnchor,
    hasActiveDependencyTab: Boolean(activeDependencyTabId),
    binaryFallbackFile,
    hasFileError: Boolean(fileError),
    isFileLoading: showInitialLoading,
    imageMeta: imageMetaState.path === stagePath ? imageMetaState.meta : undefined,
  })
  const handleImageMetaChange = useCallback(
    (meta: string | undefined) => {
      if (!activePath) return
      setImageMetaState((prev) =>
        prev.path === activePath && prev.meta === meta ? prev : { path: activePath, meta },
      )
    },
    [activePath],
  )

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
    !isRichPreviewActive &&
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

  const activeDependencyTab = useMemo(
    () =>
      activeDependencyTabId
        ? dependencyTabs.find((tab) => tab.tabId === activeDependencyTabId)
        : undefined,
    [activeDependencyTabId, dependencyTabs],
  )

  // Determine exact LSP sourceKind per 4-row Diff truth:
  // `file` mode & live working-tree Diff `modified` side (`uncommitted` & default `session` working_tree)
  // bind to LSP with verified `afterContentHash`; deleted files & historical original snapshots never do.
  const activeCodeSourceKind = useMemo<CodeSourceKind | undefined>(() => {
    if (activeDependencyTab || !activePath) return undefined
    if (activeChangedFile?.kind === 'deleted') return 'deleted'
    if (displayedMode === 'file') return 'file'
    if (workbench.scope === 'uncommitted' || workbench.scope === 'session') return 'diff_modified'
    return 'diff_checkpoint_modified'
  }, [activeChangedFile?.kind, activeDependencyTab, activePath, displayedMode, workbench.scope])

  const syncedCodeDocuments = useMemo<readonly SyncedCodeDocument[]>(() => {
    if (!activePath || !activeCodeSourceKind || activeDependencyTab || fileLoading) {
      return []
    }
    if (activeCodeSourceKind !== 'file' && activeCodeSourceKind !== 'diff_modified') {
      return []
    }
    if (!afterContentHash || fileError) {
      return []
    }
    return [
      {
        relativePath: activePath,
        expectedContentHash: afterContentHash,
        sourceKind: activeCodeSourceKind,
      },
    ]
  }, [
    activeCodeSourceKind,
    activeDependencyTab,
    activePath,
    afterContentHash,
    fileError,
    fileLoading,
  ])

  const codeIntelligence = useCodeIntelligence({
    enabled: !offlineBlocked,
    sessionId,
    projectId,
    activeHostKey: hostKey,
    remoteDisconnected: offlineBlocked,
    workspaceIdentity: `${worktreeId ?? ''}:${workspaceGeneration ?? 0}`,
    recoveryGeneration,
    documents: syncedCodeDocuments,
    holdSync: Boolean(activeDependencyTab || fileLoading),
  })

  const openDependencyTarget = useCallback(
    async (target: {
      readonly targetId: string
      readonly displayName: string
      readonly packageLabel?: string | undefined
      readonly languageId?: string | undefined
      readonly line?: number | undefined
      readonly column?: number | undefined
    }): Promise<void> => {
      const leaseId = codeIntelligence.leaseId
      if (!leaseId) return
      const tabId = `dep:${target.targetId}`
      const nonce = ++depNavNonceRef.current
      const existingLoaded = dependencyTabs.find(
        (item) => item.tabId === tabId && item.content !== undefined && !item.error,
      )
      setActiveDependencyTabId(tabId)
      setDependencyTabs((prev) => {
        const existing = prev.find((item) => item.tabId === tabId)
        if (existing) {
          return prev.map((item) =>
            item.tabId === tabId
              ? { ...item, line: target.line, loading: !existingLoaded, nonce }
              : item,
          )
        }
        const next: DependencyTabState = {
          tabId,
          targetId: target.targetId,
          displayName: target.displayName,
          packageLabel: target.packageLabel,
          languageId: target.languageId ?? projectFileLanguage(target.displayName) ?? 'plaintext',
          loading: true,
          line: target.line,
          nonce,
        }
        return [...prev.slice(-3), next]
      })
      if (existingLoaded) return
      try {
        const res = await window.pact.readCodeTarget?.({
          sessionId,
          leaseId,
          targetId: target.targetId,
        })
        if (!mountedRef.current) return
        if (res?.ok) {
          setDependencyTabs((prev) =>
            prev.map((item) =>
              item.tabId === tabId
                ? {
                    ...item,
                    displayName: res.value.displayName,
                    packageLabel: res.value.packageLabel ?? item.packageLabel,
                    languageId: res.value.languageId || item.languageId,
                    content: res.value.content,
                    contentHash: res.value.contentHash,
                    loading: false,
                    error: undefined,
                  }
                : item,
            ),
          )
        } else {
          setDependencyTabs((prev) =>
            prev.map((item) =>
              item.tabId === tabId
                ? {
                    ...item,
                    loading: false,
                    error: res?.error.message ?? t('code_review.dependency.load_failed'),
                  }
                : item,
            ),
          )
        }
      } catch {
        if (!mountedRef.current) return
        setDependencyTabs((prev) =>
          prev.map((item) =>
            item.tabId === tabId
              ? { ...item, loading: false, error: t('code_review.dependency.load_failed') }
              : item,
          ),
        )
      }
    },
    [codeIntelligence.leaseId, dependencyTabs, sessionId, t],
  )

  const handleOpenWorkspaceFromLsp = useCallback(
    (
      relativePath: string,
      location?: { readonly line?: number | undefined; readonly column?: number | undefined },
    ) => {
      setActiveDependencyTabId(undefined)
      workbench.openFile(relativePath, {
        ...(location?.line ? { line: location.line } : {}),
        ...(location?.column ? { column: location.column } : {}),
        pin: false,
        transient: false,
        pushHistory: true,
      })
    },
    [workbench],
  )

  // Bind active Code Lens Monaco editor model to the live LSP lease
  useEffect(() => {
    if (
      !activeMonacoEditor ||
      activeDependencyTab ||
      !codeIntelligence.leaseId ||
      !activePath ||
      !afterContentHash ||
      !activeCodeSourceKind ||
      (activeCodeSourceKind !== 'file' && activeCodeSourceKind !== 'diff_modified') ||
      isRetainedLoading
    ) {
      return undefined
    }
    return bindEditorCodeIntelligence(activeMonacoEditor, {
      sessionId,
      leaseId: codeIntelligence.leaseId,
      relativePath: activePath,
      contentHash: afterContentHash,
      sourceKind: activeCodeSourceKind,
      onOpenWorkspaceFile: handleOpenWorkspaceFromLsp,
      onOpenDependencyTarget: (target) => {
        void openDependencyTarget(target)
      },
    })
  }, [
    activeCodeSourceKind,
    activeDependencyTab,
    activeMonacoEditor,
    activePath,
    afterContentHash,
    codeIntelligence.leaseId,
    handleOpenWorkspaceFromLsp,
    isRetainedLoading,
    openDependencyTarget,
    sessionId,
  ])

  // Clean up ephemeral Peek models when lease/editor tears down or workspace refreshes (F4)
  const peekAuthorityRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!codeIntelligence.leaseId && !activeMonacoEditor) return undefined
    const syncAuthority = (): void => {
      const next = activeMonacoEditor?.getModel()?.uri.authority
      if (next) peekAuthorityRef.current = next
    }
    syncAuthority()
    const sub = activeMonacoEditor?.onDidChangeModel(() => {
      syncAuthority()
    })
    return () => {
      sub?.dispose()
      const authority = peekAuthorityRef.current ?? activeMonacoEditor?.getModel()?.uri.authority
      if (authority) disposePeekModelsForAuthority(authority)
      peekAuthorityRef.current = undefined
    }
  }, [activeMonacoEditor, codeIntelligence.leaseId])

  useEffect(() => {
    const authority = peekAuthorityRef.current
    if (authority && workbench.refreshNonce > 0) {
      disposePeekModelsForAuthority(authority, 'pact-code')
    }
  }, [workbench.refreshNonce])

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
        setViewModeOverride(undefined)
      }
    },
    [activePath, workbench],
  )

  // Global workbench keyboard shortcuts (`Cmd/Ctrl+P`, `Cmd/Ctrl+Shift+O` -> @, `Cmd/Ctrl+T` -> #, `Ctrl+G` -> :, `Cmd/Ctrl+Shift+F` -> Search, `Cmd/Ctrl+B`, `Alt+[` / `Alt+]`).
  useEffect(() => {
    const isMac = platform === 'darwin'
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isDiffPanelShortcutBlocked(rootRef.current, event)) return
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (event.code === 'KeyP' || event.key.toLowerCase() === 'p')
      ) {
        event.preventDefault()
        setQuickOpenPrefix('')
        setQuickOpenVisible(true)
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyO' || event.key.toLowerCase() === 'o')
      ) {
        event.preventDefault()
        setQuickOpenPrefix('@')
        setQuickOpenVisible(true)
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyT' || event.key.toLowerCase() === 't')
      ) {
        event.preventDefault()
        setQuickOpenPrefix('#')
        setQuickOpenVisible(true)
        return
      }
      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyG' || event.key.toLowerCase() === 'g')
      ) {
        event.preventDefault()
        setQuickOpenPrefix(':')
        setQuickOpenVisible(true)
        return
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        (event.code === 'KeyF' || event.key.toLowerCase() === 'f')
      ) {
        event.preventDefault()
        if (!explorerOpen) toggleExplorer()
        setSearchFocusNonce((n) => n + 1)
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
  }, [codeTrail, explorerOpen, platform, stepChangedFile, toggleExplorer])

  // Adapt workbench open paths + read-only external dependency tabs to PreviewTabStrip.
  const stripTabs = useMemo<PreviewTab[]>(
    () => [
      ...workbench.openPaths.map((entry) => ({
        id: entry.path,
        sessionId,
        kind: 'file' as const,
        title: baseNameOf(entry.path),
        subtitle: entry.path,
        pinned: entry.pinned,
        ...(entry.transient ? { transient: true } : {}),
        lastAccessedAt: 0,
        loading: false,
        htmlViewport: 'desktop' as const,
        dirtyOnDisk: false,
        reloadNonce: 0,
      })),
      ...dependencyTabs.map((dep) => ({
        id: dep.tabId,
        sessionId,
        kind: 'file' as const,
        title: dep.displayName,
        subtitle: dep.packageLabel ? `${dep.packageLabel}/${dep.displayName}` : dep.displayName,
        pinned: false,
        lastAccessedAt: 0,
        loading: dep.loading,
        htmlViewport: 'desktop' as const,
        dirtyOnDisk: false,
        reloadNonce: 0,
      })),
    ],
    [dependencyTabs, sessionId, workbench.openPaths],
  )

  const handleRemoveDraftStable = useCallback(
    (id: string) => {
      if (offlineBlocked) return
      void onRemoveCommentDraft(id)
    },
    [offlineBlocked, onRemoveCommentDraft],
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
            ...(workbench.activeLocation.column !== undefined
              ? { startColumn: workbench.activeLocation.column }
              : {}),
            ...(workbench.activeLocation.endColumn !== undefined
              ? { endColumn: workbench.activeLocation.endColumn }
              : {}),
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
      leaseId={codeIntelligence.leaseId}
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
      activePath={activeDependencyTab ? undefined : activePath}
      commentCountByPath={commentCountByPath}
      exploreOnly={isExploreChrome}
      searchFocusNonce={searchFocusNonce}
      trailStepNumbersByPath={trailStepNumbersByPath}
      onSelectChangedFile={(path) => {
        setActiveDependencyTabId(undefined)
        workbench.openFile(path, { pin: false, transient: false })
        setViewModeOverride(undefined)
        if (isNarrowViewport) setExplorerOpen(false)
      }}
      onSelectProjectFile={(path, keep, location) => {
        setActiveDependencyTabId(undefined)
        workbench.openFile(path, {
          ...(location?.line ? { line: location.line } : {}),
          ...(location?.column ? { column: location.column } : {}),
          ...(location?.endColumn ? { endColumn: location.endColumn } : {}),
          pin: false,
          transient: !keep,
        })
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
          activeTabId={activeDependencyTab ? activeDependencyTab.tabId : activePath}
          leadingSlot={
            stripTabs.length > 0 ||
            workbench.canGoBack ||
            workbench.canGoForward ||
            Boolean(activeDependencyTab && activePath) ? (
              <div
                className={`flex shrink-0 items-center gap-0.5 ${
                  stripTabs.length > 0 ? 'mr-1 border-r border-border pr-1.5' : ''
                }`}
              >
                <button
                  type="button"
                  disabled={!workbench.canGoBack && !(activeDependencyTab && activePath)}
                  aria-label={t('code_review.walkthrough.back_aria')}
                  title={t('code_review.walkthrough.back_aria')}
                  data-pact-cr-history-back
                  className="grid size-6.5 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-35"
                  onClick={() => {
                    if (activeDependencyTab) {
                      setActiveDependencyTabId(undefined)
                      return
                    }
                    workbench.goBack()
                  }}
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
                  onClick={() => {
                    setActiveDependencyTabId(undefined)
                    workbench.goForward()
                  }}
                >
                  <ArrowRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </button>
              </div>
            ) : undefined
          }
          onSelectTab={(tabId) => {
            if (tabId.startsWith('dep:')) {
              setActiveDependencyTabId(tabId)
            } else {
              setActiveDependencyTabId(undefined)
              workbench.openFile(tabId, { pushHistory: true })
            }
          }}
          onPinTab={(tabId, pinned) => {
            if (!tabId.startsWith('dep:')) workbench.pinTab(tabId, pinned)
          }}
          onCloseTab={(tabId) => {
            if (tabId.startsWith('dep:')) {
              setDependencyTabs((prev) => prev.filter((item) => item.tabId !== tabId))
              setActiveDependencyTabId((prev) => (prev === tabId ? undefined : prev))
            } else {
              workbench.closeTab(tabId)
            }
          }}
          onCloseOtherTabs={(tabId) => {
            if (tabId.startsWith('dep:')) {
              setDependencyTabs((prev) => prev.filter((item) => item.tabId === tabId))
            } else {
              setDependencyTabs([])
              setActiveDependencyTabId(undefined)
              workbench.closeOtherTabs(tabId)
            }
          }}
          onCloseTabsToRight={(tabId) => {
            if (!tabId.startsWith('dep:')) {
              setDependencyTabs([])
              setActiveDependencyTabId(undefined)
              workbench.closeTabsToRight(tabId)
            }
          }}
        />
      ) : null}

      {!activeDependencyTab ? (
        <CodeReviewWalkthroughBar
          activePath={activePath}
          changeKind={activeChangedFile?.kind}
          isChangedFile={isChangedFile}
          fileAccepted={isFileAccepted}
          currentHunkIndex={currentHunkIndex}
          totalHunks={hunks.length}
          viewMode={uiViewMode}
          supportsPreviewToggle={richCaps.canPreviewText}
          hideTextModeToggle={richCaps.isRasterImage || Boolean(binaryFallbackFile)}
          htmlViewport={
            richCaps.textPreviewKind === 'html' && uiViewMode === 'preview'
              ? htmlViewport
              : undefined
          }
          onHtmlViewportChange={
            richCaps.textPreviewKind === 'html' && uiViewMode === 'preview'
              ? setHtmlViewport
              : undefined
          }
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
      ) : null}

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
        {activeDependencyTab ? (
          activeDependencyTab.loading ? (
            <div className="grid h-full place-items-center text-caption text-secondary">
              {t('file.preview.loading')}
            </div>
          ) : activeDependencyTab.error ? (
            <div className="grid h-full place-items-center p-8 text-center text-caption text-status-danger-foreground">
              {activeDependencyTab.error}
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="grid h-full place-items-center text-caption text-secondary">
                  {t('file.code_viewer.loading')}
                </div>
              }
            >
              <LazyCodeReviewViewer
                mode="file"
                path={
                  activeDependencyTab.packageLabel
                    ? `${activeDependencyTab.packageLabel}/${activeDependencyTab.displayName}`
                    : activeDependencyTab.displayName
                }
                content={activeDependencyTab.content ?? ''}
                contentHash={activeDependencyTab.contentHash}
                language={activeDependencyTab.languageId || 'typescript'}
                location={
                  activeDependencyTab.line
                    ? { lineStart: activeDependencyTab.line, lineEnd: activeDependencyTab.line }
                    : undefined
                }
                openRequest={activeDependencyTab.nonce}
                suppressAutoScroll={false}
                enableCodeIntelligence
                onCursorPositionChange={setCursorPosition}
                onEditorReady={() => undefined}
                onCreateComment={undefined}
                overlay={null}
              />
            </Suspense>
          )
        ) : !activePath ? (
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
        ) : activeRichStageKind && stagePath ? (
          <CodeReviewRichPreviewStage
            kind={activeRichStageKind}
            path={stagePath}
            sessionId={sessionId}
            projectId={projectId}
            worktreeId={worktreeId}
            platform={platform}
            refreshNonce={workbench.refreshNonce}
            file={binaryFallbackFile ?? activeDisplayState?.fullFile}
            htmlViewport={htmlViewport}
            onOpenWorkspaceFile={(targetPath, loc) => {
              setActiveDependencyTabId(undefined)
              workbench.openFile(targetPath, {
                ...(loc?.line ? { line: loc.line } : {}),
                pin: false,
                transient: false,
                pushHistory: true,
              })
            }}
            onSwitchToCode={() => setViewMode('file')}
            onImageMetaChange={handleImageMetaChange}
            onNotice={onNotice}
            onToast={onToast}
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
                  enableCodeIntelligence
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
                  onCursorPositionChange={setCursorPosition}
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
                  enableCodeIntelligence
                  onEditorReady={setCodeEditor}
                  onCursorPositionChange={setCursorPosition}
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
            (!trailZoneVisible ||
              isRichPreviewActive ||
              Boolean(binaryFallbackFile || offlineFileMissing)))) ? (
          <CodeTrailFloatingReturnPill
            stepIndex={activeTrailStepIndex}
            totalSteps={activeTrail.steps.length}
            stepTitle={activeTrailStep.title}
            onReturnToStep={() => {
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

      {/* Slim 24px VS Code bottom status bar + bottom-right flyout & missing-LSP toast */}
      <CodeReviewStatusBar
        languageLabel={formatLanguageDisplay(
          activeDependencyTab
            ? activeDependencyTab.languageId || 'typescript'
            : activePath
              ? (projectFileLanguage(activePath, afterContent || beforeContent) ?? 'plaintext')
              : 'plaintext',
        )}
        cursorPosition={cursorPosition}
        activeServer={
          activeDependencyTab
            ? codeIntelligence.statuses.find((s) => s.serverId === 'typescript')
            : codeIntelligence.serverForPath(activePath)
        }
        dependencyPackageLabel={
          activeDependencyTab
            ? (activeDependencyTab.packageLabel ?? activeDependencyTab.displayName)
            : undefined
        }
        isRichPreview={isRichPreviewActive}
        previewSummary={richPreviewSummary}
        isRemote={isRemoteHost}
        reprobing={codeIntelligence.reprobing}
        toastDismissed={(() => {
          if (lspModalState.open) return true
          const srv = activeDependencyTab ? undefined : codeIntelligence.serverForPath(activePath)
          return srv ? codeIntelligence.isToastDismissed(srv.serverId) : true
        })()}
        onDismissToast={codeIntelligence.dismissToast}
        onRestartServer={(serverId) => {
          void codeIntelligence.reprobe({ serverId, restart: true })
        }}
        onRecheckServer={(serverId) => {
          void codeIntelligence.reprobe({ serverId, refreshPath: true })
        }}
        onTrustWorkspace={(serverId) => {
          void codeIntelligence.configure({
            action: 'set_project_override',
            projectId,
            sessionId,
            serverId,
            trustedWorkspace: true,
            enabled: true,
          })
        }}
        onOpenLanguageServices={(focusServerId) => {
          setLspModalState({ open: true, focusServerId })
        }}
      />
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
      <CodeReviewWorkbenchHeader
        explorerToggleRef={explorerToggleRef}
        explorerOpen={explorerOpen}
        isMobileViewport={isMobileViewport}
        isExploreChrome={isExploreChrome}
        projectName={projectName}
        sessionTitle={sessionTitle}
        reviewedCount={workbench.reviewedFilePaths.size}
        totalChangedFiles={totalChangedFiles}
        quickOpenShortcut={quickOpenShortcut}
        scopeSwitcherElement={scopeSwitcherElement}
        feedbackOpen={feedbackOpen}
        feedbackBlocked={feedbackBlocked}
        offlineBlocked={offlineBlocked}
        nativeInputBlocked={nativeInputBlocked}
        totalDraftCount={totalDraftCount}
        fileDraftCount={fileDraftCount}
        chatDraftCount={chatDraftCount}
        feedbackNote={feedbackNote}
        canSendFeedback={canSendFeedback}
        sendingFeedback={workbench.sendingFeedback}
        onToggleExplorer={toggleExplorer}
        onCloseWorkbench={workbench.closeWorkbench}
        onOpenQuickOpen={() => {
          setQuickOpenPrefix('')
          setQuickOpenVisible(true)
        }}
        onToggleFeedbackOpen={() => setFeedbackOpen((v) => !v)}
        onCloseFeedback={() => setFeedbackOpen(false)}
        onFeedbackNoteChange={setFeedbackNote}
        onSendFeedback={() => {
          const submittedNote = feedbackNote
          void (async () => {
            const ok = await workbench.sendReviewFeedback({ note: submittedNote })
            if (ok) {
              setFeedbackNote((prev) => (prev === submittedNote ? '' : prev))
              setFeedbackOpen(false)
            }
          })()
        }}
      />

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
          initialPrefix={quickOpenPrefix}
          projectId={projectId}
          sessionId={sessionId}
          leaseId={codeIntelligence.leaseId}
          activePath={activeDependencyTab ? undefined : activePath}
          activeContentHash={activeDependencyTab ? undefined : (afterContentHash ?? undefined)}
          activeSourceKind={activeCodeSourceKind}
          onClose={closeQuickOpen}
          onSelectFile={(path, loc) => {
            setActiveDependencyTabId(undefined)
            workbench.openFile(path, {
              ...(loc?.line ? { line: loc.line } : {}),
              ...(loc?.column ? { column: loc.column } : {}),
              pin: false,
              transient: false,
            })
          }}
          onSelectDependencyTarget={(target) => {
            void openDependencyTarget(target)
          }}
          onGoToLine={(line) => {
            if (activeMonacoEditor) {
              activeMonacoEditor.setPosition({ lineNumber: line, column: 1 })
              activeMonacoEditor.revealLineInCenter(line)
              activeMonacoEditor.focus()
            } else if (activePath) {
              workbench.openFile(activePath, { line, column: 1 })
            }
          }}
        />
      ) : null}

      {lspModalState.open ? (
        <CodeLensLanguageServicesModal
          open
          sessionId={sessionId}
          projectId={projectId}
          isRemote={isRemoteHost}
          focusServerId={lspModalState.focusServerId}
          statuses={codeIntelligence.statuses}
          customServers={codeIntelligence.customServers}
          reprobing={codeIntelligence.reprobing}
          onClose={() => setLspModalState({ open: false })}
          onReprobe={codeIntelligence.reprobe}
          onConfigure={codeIntelligence.configure}
        />
      ) : null}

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
