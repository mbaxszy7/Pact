import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileDiff,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
} from 'lucide-react'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'

import {
  isLocalRasterImagePath,
  WORKSPACE_CHANGE_FILES,
  type FileCommentAnchor,
  type ProjectFile,
} from '@pact/contracts'

import type {
  DiffHunkState,
  ProjectDiffViewerHandle,
  RenderedViewerTarget,
} from './ProjectCodeViewer'
import type { FileCommentSaveOutcome } from './ProjectFilePanel'

import { useKeybinding } from '../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../i18n/LocaleProvider'
import { useCodeReviewEntry } from '../code-review/CodeReviewEntryContext'
import { ScrollArea } from '../ui/ScrollArea'
import { OpenInSplitButton } from './OpenInSplitButton'
import { PlainFileViewer } from './PlainFileViewer'
import { projectFileLanguage } from './project-file-language'
import { InlineChangesImagePreview } from './ProjectImageViewer'
import {
  readError,
  useChangedFilesList,
  useNextSavedFile,
  useSavedPreview,
  type CachedPreviewEntry,
  type WorkspaceChangesPanelState,
} from './useWorkspaceChangesData'
import {
  DEFAULT_DIFF_VIEWER_PREFERENCES,
  DiffControlsStrip,
  isDiffPanelShortcutBlocked,
  SavedCodeBoundary,
  WholeSessionDiffView,
  WorkspaceChangesScopeBar,
  type DiffViewerPreferences,
  type WorkspaceChangesScope,
} from './WholeSessionDiffView'
import {
  FILE_KIND_BADGE,
  getFileKindBadgeLabel,
  isWorkspaceFileUndone,
  MAX_COMMENT_DRAFTS,
  putBoundedCommentDraft,
  putBoundedPreviewCache,
  splitFilePath,
  unavailableMessage,
  type PendingWorkspaceCommentSubmit,
  type PendingWorkspaceNavigation,
  type WorkspaceChangesCommentOptions,
  type WorkspaceChangesNavigationTarget,
  type WorkspaceCommentDraft,
} from './workspace-changes-helpers'
import { WorktreeDeliveryBar, type WorktreeDeliveryBarProps } from './WorktreeDeliveryBar'

export type { WorkspaceChangesPanelState }

const ProjectCodeViewer = lazy(async () => {
  const module = await import('./ProjectCodeViewer')
  return { default: module.ProjectCodeViewer }
})
const ProjectDiffViewer = lazy(async () => {
  const module = await import('./ProjectCodeViewer')
  return { default: module.ProjectDiffViewer }
})
const RecordedPatchViewer = lazy(async () => {
  const module = await import('./RecordedPatchViewer')
  return { default: module.RecordedPatchViewer }
})

interface SettledPreviewSnapshot {
  revision: number
  path: string
  language: string
  before?: ProjectFile | undefined
  after?: ProjectFile | undefined
  patchFile?: ProjectFile | undefined
  patches?: string[] | undefined
  needsPatch: boolean
}

interface WorkspaceChangesPanelProps {
  state?: WorkspaceChangesPanelState | undefined
  sessionId?: string | undefined
  projectId?: string | undefined
  worktreeId?: string | undefined
  sessionWorkspaceGeneration?: number | undefined
  platform?: string | undefined
  expanded: boolean
  onClose: () => void
  onBackToSideChat?: (() => void) | undefined
  backLabel?: string | undefined
  isSideChatPreview?: boolean | undefined
  onExpandedChange: (expanded: boolean) => void
  onSelectFile?: ((path: string) => void) | undefined
  onUndoFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  workspaceMutationBlocked?: boolean | undefined
  onCreateComment?:
    | ((
        anchor: FileCommentAnchor,
        body: string,
        options?: WorkspaceChangesCommentOptions,
      ) => Promise<FileCommentSaveOutcome>)
    | undefined
  commentingDisabled?: boolean | undefined
  filePath?: string | undefined
  navigationEpoch?: number | undefined
  changesNavigationToken?: number | undefined
  onRegisterNavigationGuard?:
    | ((guard: ((target: WorkspaceChangesNavigationTarget) => boolean) | undefined) => void)
    | undefined
  onConfirmExternalNavigation?: ((target: WorkspaceChangesNavigationTarget) => void) | undefined
  onFocusChanges?: (() => void) | undefined
  canShowWholeSession?: boolean | undefined
  canShowUncommitted?: boolean | undefined
  sessionDiffRefreshToken?: string | number | undefined
  onRequestRevertAll?: ((baselineCheckpointId: string) => void) | undefined
  onJumpToMessage?: ((userMessageId: string) => void) | undefined
  onNotice?: ((message: string) => void) | undefined
  worktreeDelivery?: WorktreeDeliveryBarProps | undefined
}

export function WorkspaceChangesPanel(props: WorkspaceChangesPanelProps): React.JSX.Element {
  if (!props.state) {
    return (
      <UncommittedOnlyChangesPanel
        key={`uncommitted:${props.sessionId ?? ''}`}
        sessionId={props.sessionId ?? ''}
        projectId={props.projectId}
        worktreeId={props.worktreeId}
        platform={props.platform}
        expanded={props.expanded}
        onClose={props.onClose}
        onBackToSideChat={props.onBackToSideChat}
        backLabel={props.backLabel}
        isSideChatPreview={props.isSideChatPreview}
        onExpandedChange={props.onExpandedChange}
        onCreateComment={props.onCreateComment}
        commentingDisabled={props.commentingDisabled}
        sessionDiffRefreshToken={props.sessionDiffRefreshToken}
        onNotice={props.onNotice}
        worktreeDelivery={props.worktreeDelivery}
      />
    )
  }
  return (
    <SavedChangesPanel
      key={JSON.stringify([props.state.sessionId, props.state.changeSetId])}
      {...props}
      state={props.state}
    />
  )
}

function UncommittedOnlyChangesPanel({
  sessionId,
  projectId,
  worktreeId,
  platform,
  expanded,
  onClose,
  onBackToSideChat,
  backLabel,
  isSideChatPreview,
  onExpandedChange,
  onCreateComment,
  commentingDisabled = false,
  sessionDiffRefreshToken = 0,
  onNotice,
  worktreeDelivery,
}: Omit<WorkspaceChangesPanelProps, 'state'> & { sessionId: string }): React.JSX.Element {
  const { t } = useI18n()
  const codeReviewEntry = useCodeReviewEntry()
  const [diffPrefs, setDiffPrefs] = useState<DiffViewerPreferences>(DEFAULT_DIFF_VIEWER_PREFERENCES)
  const [uncommittedCount, setUncommittedCount] = useState<number | null>(null)
  const [activeUncommittedPathState, setActiveUncommittedPathState] = useState<{
    sessionId: string
    path: string | undefined
  }>({ sessionId, path: undefined })
  const activeUncommittedPath =
    activeUncommittedPathState.sessionId === sessionId ? activeUncommittedPathState.path : undefined
  const handleUncommittedActivePathChange = useCallback(
    (path: string | undefined): void => {
      setActiveUncommittedPathState({ sessionId, path })
    },
    [sessionId],
  )
  const scopeIdPrefix = useId()
  const uncommittedTabId = `${scopeIdPrefix}-uncommitted-tab`
  const uncommittedPanelId = `${scopeIdPrefix}-uncommitted-panel`

  return (
    <section className="flex h-full min-h-0 flex-col" aria-labelledby="workspace-changes-title">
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

      <WorkspaceChangesScopeBar
        scope="uncommitted"
        showReplyTab={false}
        showSessionTab={false}
        showUncommittedTab
        wholeSessionCount={null}
        uncommittedCount={uncommittedCount}
        expanded={expanded}
        uncommittedTabId={uncommittedTabId}
        uncommittedPanelId={uncommittedPanelId}
        onScopeChange={() => undefined}
        onOpenCodeReview={
          !isSideChatPreview && !onBackToSideChat && codeReviewEntry.canOpenCodeReview
            ? () =>
                codeReviewEntry.openCodeReview({
                  initialScope: 'uncommitted',
                  ...(activeUncommittedPath ? { initialPath: activeUncommittedPath } : {}),
                })
            : undefined
        }
        onExpandedChange={onExpandedChange}
        onClose={onClose}
      />

      {worktreeDelivery ? <WorktreeDeliveryBar {...worktreeDelivery} /> : null}

      <WholeSessionDiffView
        source="uncommitted"
        sessionId={sessionId}
        projectId={projectId}
        worktreeId={worktreeId}
        platform={platform}
        refreshToken={sessionDiffRefreshToken}
        titleId="workspace-changes-title"
        panelId={uncommittedPanelId}
        labelledById={uncommittedTabId}
        diffPrefs={diffPrefs}
        onChangeDiffPrefs={setDiffPrefs}
        onFileCountChange={setUncommittedCount}
        onActivePathChange={handleUncommittedActivePathChange}
        onCreateComment={onCreateComment}
        commentingDisabled={commentingDisabled}
        onNotice={onNotice}
      />
    </section>
  )
}

function SavedChangesPanel({
  state,
  projectId,
  worktreeId,
  sessionWorkspaceGeneration,
  platform,
  expanded,
  onClose,
  onBackToSideChat,
  backLabel,
  isSideChatPreview,
  onExpandedChange,
  onSelectFile,
  onUndoFile,
  workspaceMutationBlocked = false,
  onCreateComment,
  commentingDisabled = false,
  filePath,
  navigationEpoch,
  changesNavigationToken,
  onRegisterNavigationGuard,
  onConfirmExternalNavigation,
  onFocusChanges,
  canShowWholeSession,
  canShowUncommitted = false,
  sessionDiffRefreshToken = 0,
  onRequestRevertAll,
  onJumpToMessage,
  onNotice,
  worktreeDelivery,
}: Omit<WorkspaceChangesPanelProps, 'state'> & {
  state: WorkspaceChangesPanelState
}): React.JSX.Element {
  const { t } = useI18n()
  const codeReviewEntry = useCodeReviewEntry()
  const [activeWholeDiffPathState, setActiveWholeDiffPathState] = useState<{
    key: string
    path: string | undefined
  }>({ key: '', path: undefined })
  const effectiveIsSideChatPreview = Boolean(isSideChatPreview)
  const effectiveCanShowWholeSession = canShowWholeSession ?? !effectiveIsSideChatPreview
  const effectivePath = filePath ?? state.path
  const effectiveState: WorkspaceChangesPanelState =
    effectivePath === state.path ? state : { ...state, path: effectivePath }
  const normalizedEffectivePath = effectiveState.path.replace(/\\/gu, '/')

  const showWholeSessionTab =
    effectiveCanShowWholeSession &&
    !effectiveIsSideChatPreview &&
    typeof window.pact?.readSessionDiff === 'function'
  const showUncommittedTab =
    canShowUncommitted &&
    !effectiveIsSideChatPreview &&
    typeof window.pact?.readWorkingTreeDiff === 'function'
  const showScopeBar = showWholeSessionTab || showUncommittedTab
  const scopeIdPrefix = useId()
  const undoFileTooltipId = useId()
  const [undoFileTooltipDismissed, setUndoFileTooltipDismissed] = useState(false)
  const replyTabId = `${scopeIdPrefix}-reply-tab`
  const sessionTabId = `${scopeIdPrefix}-session-tab`
  const uncommittedTabId = `${scopeIdPrefix}-uncommitted-tab`
  const replyPanelId = `${scopeIdPrefix}-reply-panel`
  const sessionPanelId = `${scopeIdPrefix}-session-panel`
  const uncommittedPanelId = `${scopeIdPrefix}-uncommitted-panel`
  const replyScopeKey = `${effectiveState.path}:${changesNavigationToken ?? 0}`
  const [scopeState, setScopeState] = useState<{ scope: WorkspaceChangesScope; key: string }>(
    () => ({
      scope: 'reply',
      key: replyScopeKey,
    }),
  )
  const scope: WorkspaceChangesScope = scopeState.key === replyScopeKey ? scopeState.scope : 'reply'
  const setScope = useCallback(
    (nextScope: WorkspaceChangesScope): void => {
      setScopeState({ scope: nextScope, key: replyScopeKey })
    },
    [replyScopeKey],
  )
  const sessionActivePathKey = `session:${replyScopeKey}`
  const uncommittedActivePathKey = `uncommitted:${replyScopeKey}`
  const activeWholeDiffPathKey = `${scope}:${replyScopeKey}`
  const scopedActiveWholeDiffPath =
    activeWholeDiffPathState.key === activeWholeDiffPathKey
      ? activeWholeDiffPathState.path
      : undefined
  const handleSessionActivePathChange = useCallback(
    (path: string | undefined): void => {
      setActiveWholeDiffPathState({ key: sessionActivePathKey, path })
    },
    [sessionActivePathKey],
  )
  const handleUncommittedActivePathChange = useCallback(
    (path: string | undefined): void => {
      setActiveWholeDiffPathState({ key: uncommittedActivePathKey, path })
    },
    [uncommittedActivePathKey],
  )
  const [mode, setMode] = useState<'diff' | 'after'>('diff')
  const [diffPrefs, setDiffPrefs] = useState<DiffViewerPreferences>(DEFAULT_DIFF_VIEWER_PREFERENCES)
  const countRequestKey = `${effectiveState.sessionId}:${sessionDiffRefreshToken}:${diffPrefs.ignoreWhitespace ? 'ws1' : 'ws0'}`
  const [wholeSessionCountState, setWholeSessionCountState] = useState<{
    key: string
    count: number | null
  }>({ key: countRequestKey, count: null })
  const wholeSessionCount =
    wholeSessionCountState.key === countRequestKey ? wholeSessionCountState.count : null
  const handleWholeSessionCountChange = useCallback(
    (count: number | null): void => {
      setWholeSessionCountState({ key: countRequestKey, count })
    },
    [countRequestKey],
  )
  const [uncommittedCountState, setUncommittedCountState] = useState<{
    key: string
    count: number | null
  }>({ key: countRequestKey, count: null })
  const uncommittedCount =
    uncommittedCountState.key === countRequestKey ? uncommittedCountState.count : null
  const handleUncommittedCountChange = useCallback(
    (count: number | null): void => {
      setUncommittedCountState({ key: countRequestKey, count })
    },
    [countRequestKey],
  )

  useEffect(() => {
    if (
      !showUncommittedTab ||
      scope === 'uncommitted' ||
      typeof window.pact?.readWorkingTreeDiff !== 'function'
    ) {
      return undefined
    }
    let cancelled = false
    const key = countRequestKey
    const loadCount = async (): Promise<void> => {
      try {
        const result = await window.pact.readWorkingTreeDiff?.({
          sessionId: effectiveState.sessionId,
          ignoreWhitespace: diffPrefs.ignoreWhitespace,
        })
        if (!result || cancelled) return
        if (result.ok && result.value.gitSupported && !result.value.unavailableReason) {
          setUncommittedCountState({ key, count: result.value.fileCount })
        } else {
          setUncommittedCountState({ key, count: null })
        }
      } catch {
        if (!cancelled) setUncommittedCountState({ key, count: null })
      }
    }
    void loadCount()
    return () => {
      cancelled = true
    }
  }, [
    showUncommittedTab,
    scope,
    effectiveState.sessionId,
    countRequestKey,
    diffPrefs.ignoreWhitespace,
  ])

  useEffect(() => {
    if (
      !showWholeSessionTab ||
      scope === 'session' ||
      typeof window.pact?.readSessionDiff !== 'function'
    )
      return undefined
    let cancelled = false
    const key = countRequestKey
    const loadCount = async (): Promise<void> => {
      try {
        const result = await window.pact.readSessionDiff?.({
          sessionId: effectiveState.sessionId,
          target: 'working_tree',
          ignoreWhitespace: diffPrefs.ignoreWhitespace,
        })
        if (!result) return
        if (cancelled) return
        if (result.ok && !result.value.unavailableReason) {
          setWholeSessionCountState({ key, count: result.value.fileCount })
        } else {
          setWholeSessionCountState({ key, count: null })
        }
      } catch {
        if (!cancelled) setWholeSessionCountState({ key, count: null })
      }
    }
    void loadCount()
    return () => {
      cancelled = true
    }
  }, [
    showWholeSessionTab,
    scope,
    effectiveState.sessionId,
    countRequestKey,
    diffPrefs.ignoreWhitespace,
  ])

  const [replyHunkState, setReplyHunkState] = useState<DiffHunkState>({
    currentIndex: -1,
    total: 0,
  })
  const replyDiffViewerRef = useRef<ProjectDiffViewerHandle | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [undoingFile, setUndoingFile] = useState(false)
  const [locallyUndonePaths, setLocallyUndonePaths] = useState<ReadonlySet<string>>(() => new Set())
  const [commentDrafts, setCommentDrafts] = useState<ReadonlyMap<string, WorkspaceCommentDraft>>(
    () => new Map(),
  )
  const [commentDraftLimitNotice, setCommentDraftLimitNotice] = useState<string | undefined>()
  const [pendingCommentReplacement, setPendingCommentReplacement] = useState<
    { draftKey: string; anchor: FileCommentAnchor; quote: string } | undefined
  >()
  const [pendingNavigation, setPendingNavigation] = useState<
    PendingWorkspaceNavigation | undefined
  >()
  const [savingComment, setSavingComment] = useState<
    { requestId: string; draftId: string; draftKey: string } | undefined
  >()
  const [monacoViewerActivated, setMonacoViewerActivated] = useState(false)
  const [renderedViewerTarget, setRenderedViewerTarget] = useState<
    RenderedViewerTarget | undefined
  >()

  const mountedRef = useRef(true)
  const commentDraftsRef = useRef<ReadonlyMap<string, WorkspaceCommentDraft>>(commentDrafts)
  const pendingNavigationRef = useRef<PendingWorkspaceNavigation | undefined>(pendingNavigation)
  const navigationEpochRef = useRef(navigationEpoch ?? 0)
  const prevNavigationEpochRef = useRef(navigationEpoch ?? 0)
  const savingCommentRef = useRef<
    { requestId: string; draftId: string; draftKey: string } | undefined
  >(undefined)

  const drawerId = useId()
  const panelRef = useRef<HTMLElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const slideDirectionRef = useRef<number>(0)
  const prevPathIndexRef = useRef<{ path: string; index: number }>({
    path: effectiveState.path,
    index: -1,
  })

  // Sliding-pill mode switcher refs
  const modeGroupRef = useRef<HTMLDivElement>(null)
  const modeIndicatorRef = useRef<HTMLSpanElement>(null)
  const modeButtonRefs = useRef(new Map<'diff' | 'after', HTMLButtonElement | null>())

  const changedFiles = useChangedFilesList({
    sessionId: effectiveState.sessionId,
    changeSetId: effectiveState.changeSetId,
    revision: effectiveState.revision,
    workspaceGeneration: sessionWorkspaceGeneration,
  })
  const {
    mergePage: mergeChangedFilesPage,
    loadMore: loadMoreChangedFiles,
    error: changedFilesError,
    loadMoreError: changedFilesLoadMoreError,
    loading: changedFilesLoading,
    loadingMore: changedFilesLoadingMore,
    nextPath: changedFilesNextPath,
    files: changedFilesList,
  } = changedFiles
  const effectiveRevision = Math.max(effectiveState.revision ?? 0, changedFiles.loadedRevision ?? 0)
  const previewState: WorkspaceChangesPanelState =
    effectiveRevision !== (effectiveState.revision ?? 0)
      ? { ...effectiveState, revision: effectiveRevision }
      : effectiveState

  const [previewCacheState, setPreviewCacheState] = useState<{
    revision: number
    entries: ReadonlyMap<string, CachedPreviewEntry>
  }>(() => ({ revision: effectiveRevision, entries: new Map() }))
  if (previewCacheState.revision !== effectiveRevision) {
    setPreviewCacheState({ revision: effectiveRevision, entries: new Map() })
  }
  const previewCache =
    previewCacheState.revision === effectiveRevision
      ? previewCacheState.entries
      : new Map<string, CachedPreviewEntry>()

  const cachePreviewEntry = useCallback((entryKey: string, entry: CachedPreviewEntry) => {
    setPreviewCacheState((current) => ({
      ...current,
      entries: putBoundedPreviewCache(current.entries, entryKey, entry),
    }))
  }, [])

  const evictPreviewEntry = useCallback((entryKey: string) => {
    setPreviewCacheState((current) => {
      if (!current.entries.has(entryKey)) return current
      const next = new Map(current.entries)
      next.delete(entryKey)
      return { ...current, entries: next }
    })
  }, [])

  const currentIndex = changedFilesList.findIndex((item) => item.path === effectiveState.path)
  const hasLoadedNextInList = currentIndex >= 0 && currentIndex + 1 < changedFilesList.length
  const nextFile = useNextSavedFile(
    {
      ...effectiveState,
      revision: changedFiles.loadedRevision ?? effectiveState.revision,
    },
    Boolean(onSelectFile) && !hasLoadedNextInList,
  )

  useEffect(() => {
    if (nextFile.page && nextFile.afterPath) {
      mergeChangedFilesPage(nextFile.page, nextFile.afterPath)
    }
  }, [mergeChangedFilesPage, nextFile.afterPath, nextFile.page])

  // If opened directly on a file beyond page 1 (21+ files), page forward until its metadata loads.
  useEffect(() => {
    if (
      currentIndex === -1 &&
      !changedFilesLoading &&
      !changedFilesLoadingMore &&
      !changedFilesError &&
      !changedFilesLoadMoreError &&
      changedFilesNextPath &&
      changedFilesList.length < WORKSPACE_CHANGE_FILES
    ) {
      loadMoreChangedFiles()
    }
  }, [
    changedFilesError,
    changedFilesList.length,
    changedFilesLoadMoreError,
    changedFilesLoading,
    changedFilesLoadingMore,
    changedFilesNextPath,
    currentIndex,
    loadMoreChangedFiles,
  ])

  const beforeRead = useSavedPreview(
    previewState,
    'before',
    previewCache,
    cachePreviewEntry,
    evictPreviewEntry,
  )
  const afterRead = useSavedPreview(
    previewState,
    'after',
    previewCache,
    cachePreviewEntry,
    evictPreviewEntry,
  )
  const before = beforeRead.preview?.status === 'available' ? beforeRead.preview.file : undefined
  const after = afterRead.preview?.status === 'available' ? afterRead.preview.file : undefined
  const needsPatch = !before || !after
  const patchCount = afterRead.preview?.patchCount ?? beforeRead.preview?.patchCount ?? 0
  const versionsSettled = !beforeRead.loading && !afterRead.loading
  const patchRead = useSavedPreview(
    previewState,
    'patch',
    previewCache,
    cachePreviewEntry,
    evictPreviewEntry,
    needsPatch && patchCount > 0,
    patchCount,
  )
  const patchFile = patchRead.preview?.status === 'available' ? patchRead.preview.file : undefined
  const previewFile = mode === 'after' ? after : needsPatch ? patchFile : after
  const selectedRead =
    mode === 'after'
      ? afterRead
      : needsPatch && patchCount > 0
        ? patchRead
        : before
          ? afterRead
          : beforeRead
  const error = readError(selectedRead, t)
  const previewLoading =
    !previewFile &&
    (mode === 'after' ? afterRead.loading : !versionsSettled || selectedRead.loading)
  const unavailable =
    !previewFile && !error && !previewLoading ? t('changes.saved_unavailable_fallback') : undefined

  const language = projectFileLanguage(effectiveState.path) ?? 'plaintext'
  const { name: label } = splitFilePath(effectiveState.path)

  // Retain the last settled preview within the SAME revision so path switches keep Monaco mounted
  // underneath while an opaque loading overlay covers stale content. Revision bumps discard immediately.
  const [settledSnapshot, setSettledSnapshot] = useState<SettledPreviewSnapshot | undefined>()
  if (
    previewFile &&
    (settledSnapshot?.revision !== effectiveRevision ||
      settledSnapshot.path !== effectiveState.path ||
      settledSnapshot.before !== before ||
      settledSnapshot.after !== after ||
      settledSnapshot.patchFile !== patchFile ||
      settledSnapshot.needsPatch !== needsPatch)
  ) {
    setSettledSnapshot({
      revision: effectiveRevision,
      path: effectiveState.path,
      language,
      before,
      after,
      patchFile,
      patches: patchRead.patches,
      needsPatch,
    })
  }
  const reusableSnapshot =
    settledSnapshot && settledSnapshot.revision === effectiveRevision ? settledSnapshot : undefined

  const reusablePreviewFile =
    mode === 'after'
      ? reusableSnapshot?.after
      : reusableSnapshot?.needsPatch
        ? reusableSnapshot.patchFile
        : reusableSnapshot?.after
  const showRetainedWhileLoading =
    previewLoading && Boolean(reusableSnapshot) && Boolean(reusablePreviewFile)

  const displayBefore = previewFile
    ? before
    : showRetainedWhileLoading
      ? reusableSnapshot?.before
      : undefined
  const displayAfter = previewFile
    ? after
    : showRetainedWhileLoading
      ? reusableSnapshot?.after
      : undefined
  const displayPatchFile = previewFile
    ? patchFile
    : showRetainedWhileLoading
      ? reusableSnapshot?.patchFile
      : undefined
  const displayPatches = previewFile
    ? patchRead.patches
    : showRetainedWhileLoading
      ? reusableSnapshot?.patches
      : undefined
  const displayNeedsPatch = previewFile
    ? needsPatch
    : showRetainedWhileLoading
      ? (reusableSnapshot?.needsPatch ?? needsPatch)
      : needsPatch
  const displayPath = previewFile
    ? effectiveState.path
    : showRetainedWhileLoading
      ? reusableSnapshot!.path
      : effectiveState.path
  const displayLanguage = previewFile
    ? language
    : showRetainedWhileLoading
      ? (reusableSnapshot?.language ?? language)
      : language
  const displayPreviewFile =
    mode === 'after' ? displayAfter : displayNeedsPatch ? displayPatchFile : displayAfter

  const handleRenderedTargetChange = useCallback((mounted: RenderedViewerTarget | undefined) => {
    setMonacoViewerActivated(true)
    setRenderedViewerTarget(mounted)
  }, [])

  const usesMonacoDiffViewer = Boolean(
    displayPreviewFile && mode === 'diff' && displayBefore && displayAfter,
  )
  const usesMonacoCodeViewer = Boolean(
    displayPreviewFile && !usesMonacoDiffViewer && !(mode === 'diff' && displayNeedsPatch),
  )
  const usesMonacoViewer = usesMonacoDiffViewer || usesMonacoCodeViewer
  const expectedViewerPath = `${effectiveState.changeSetId}/${effectiveState.path}`
    .replace(/\\/gu, '/')
    .replace(/^\/+/u, '')
  const viewerTargetAligned =
    !usesMonacoViewer ||
    !monacoViewerActivated ||
    Boolean(
      renderedViewerTarget &&
      renderedViewerTarget.path === expectedViewerPath &&
      (usesMonacoDiffViewer
        ? before !== undefined &&
          after !== undefined &&
          renderedViewerTarget.contentHash === after.contentHash &&
          renderedViewerTarget.beforeContentHash === before.contentHash
        : previewFile !== undefined &&
          renderedViewerTarget.contentHash === previewFile.contentHash &&
          renderedViewerTarget.beforeContentHash === undefined),
    )
  const switchingPreview =
    (previewLoading && displayPath !== effectiveState.path) ||
    (!previewLoading && Boolean(previewFile) && !viewerTargetAligned)

  const currentFile = currentIndex >= 0 ? changedFiles.files[currentIndex] : undefined
  const totalFiles = changedFiles.changeSet?.fileCount ?? changedFiles.files.length
  const prevPath = currentIndex > 0 ? changedFiles.files[currentIndex - 1]?.path : undefined
  const resolvedNextPath =
    (hasLoadedNextInList ? changedFiles.files[currentIndex + 1]?.path : undefined) ??
    nextFile.path ??
    undefined

  const isCurrentFileUndone = isWorkspaceFileUndone(
    currentFile,
    changedFiles.changeSet,
    locallyUndonePaths,
    effectiveRevision,
    effectiveState.path,
  )
  const hasVerifiedCurrentFile =
    Boolean(currentFile) &&
    !changedFiles.loading &&
    changedFiles.changeSet !== undefined &&
    changedFiles.loadedRevision === effectiveRevision &&
    (changedFiles.changeSet.revision ?? 0) >= effectiveRevision
  const previewEndpointsAligned = Boolean(
    currentFile &&
    (!before || !currentFile.before.hash || before.contentHash === currentFile.before.hash) &&
    (!after || !currentFile.after.hash || after.contentHash === currentFile.after.hash) &&
    (!displayNeedsPatch || patchCount === (currentFile.patchVersions?.length ?? patchCount)),
  )
  const hasRoundWideMixedBlock =
    changedFiles.changeSet?.undoUnavailableCode === 'concurrent_write_overlap' ||
    changedFiles.changeSet?.undoUnavailableCode === 'inherited_history' ||
    changedFiles.changeSet?.undoUnavailableCode === 'earlier_workspace' ||
    changedFiles.changeSet?.undoUnavailableCode === 'file_limit_exceeded' ||
    changedFiles.changeSet?.undoUnavailableCode === 'recording_interrupted' ||
    changedFiles.changeSet?.undoUnavailableCode === 'snapshot_aged_out'
  const canAttemptPerFileUndoSet = Boolean(
    changedFiles.changeSet &&
    (sessionWorkspaceGeneration === undefined ||
      (changedFiles.changeSet.workspaceGeneration ?? 0) === sessionWorkspaceGeneration) &&
    ((changedFiles.changeSet.state === 'ready' &&
      !changedFiles.changeSet.undoUnavailableCode &&
      !changedFiles.changeSet.undoUnavailableReason &&
      (changedFiles.changeSet.undoableFileCount ?? changedFiles.changeSet.fileCount) > 0) ||
      (changedFiles.changeSet.state === 'mixed' &&
        !hasRoundWideMixedBlock &&
        (changedFiles.changeSet.undoableFileCount ?? 0) > 0)),
  )
  const previewAlignedForUndo =
    !previewLoading &&
    displayPath === effectiveState.path &&
    viewerTargetAligned &&
    changedFiles.loadedRevision === effectiveRevision &&
    previewEndpointsAligned
  const canShowUndoCurrentFile =
    Boolean(onUndoFile) &&
    hasVerifiedCurrentFile &&
    !isCurrentFileUndone &&
    currentFile?.undoStrategy !== 'unavailable' &&
    canAttemptPerFileUndoSet
  const canExecuteUndoCurrentFile =
    canShowUndoCurrentFile && previewAlignedForUndo && !undoingFile && !workspaceMutationBlocked
  const undoCurrentFileBusyReason =
    canShowUndoCurrentFile && workspaceMutationBlocked
      ? t('conversation.changes_card.undo_workspace_busy')
      : undefined

  const activeDraftKey = after
    ? `${effectiveState.changeSetId}:${after.relativePath.replace(/\\/gu, '/')}:${after.contentHash}`
    : undefined
  const activeCommentDraft = commentingDisabled
    ? undefined
    : activeDraftKey
      ? commentDrafts.get(activeDraftKey)
      : afterRead.loading
        ? [...commentDrafts.values()].find((draft) => draft.path === normalizedEffectivePath)
        : undefined
  const pendingExternalDraft =
    !commentingDisabled && pendingNavigation?.kind === 'external'
      ? commentDrafts.get(pendingNavigation.sourceDraftKey)
      : undefined
  const displayedCommentDraft = pendingExternalDraft ?? activeCommentDraft
  const activePendingReplacement =
    pendingCommentReplacement &&
    displayedCommentDraft &&
    pendingCommentReplacement.draftKey === displayedCommentDraft.draftKey
      ? pendingCommentReplacement
      : undefined
  const activePendingNavigation =
    pendingNavigation &&
    displayedCommentDraft &&
    pendingNavigation.sourceDraftKey === displayedCommentDraft.draftKey
      ? pendingNavigation
      : undefined
  const savingCurrentComment = Boolean(
    savingComment &&
    displayedCommentDraft &&
    savingComment.draftKey === displayedCommentDraft.draftKey &&
    savingComment.draftId === displayedCommentDraft.draftId,
  )

  const previewAlignedForComment =
    !previewLoading &&
    displayPath === effectiveState.path &&
    viewerTargetAligned &&
    !changedFiles.loading &&
    (changedFiles.loadedRevision === undefined ||
      (changedFiles.loadedRevision === effectiveRevision && previewEndpointsAligned))
  const canCommentOnAfter =
    Boolean(onCreateComment) &&
    !commentingDisabled &&
    !switchingPreview &&
    previewAlignedForComment &&
    Boolean(after) &&
    !after?.isExternal &&
    !isCurrentFileUndone &&
    currentFile?.kind !== 'deleted'

  const effectiveStateRef = useRef({
    sessionId: effectiveState.sessionId,
    changeSetId: effectiveState.changeSetId,
    path: effectiveState.path,
  })
  const activeCommentDraftRef = useRef(activeCommentDraft)
  const commentingDisabledRef = useRef(commentingDisabled)
  const onFocusChangesRef = useRef(onFocusChanges)
  const onConfirmExternalNavigationRef = useRef(onConfirmExternalNavigation)

  useLayoutEffect(() => {
    commentDraftsRef.current = commentDrafts
    pendingNavigationRef.current = pendingNavigation
    navigationEpochRef.current = navigationEpoch ?? 0
    effectiveStateRef.current = {
      sessionId: effectiveState.sessionId,
      changeSetId: effectiveState.changeSetId,
      path: effectiveState.path,
    }
    activeCommentDraftRef.current = activeCommentDraft
    commentingDisabledRef.current = commentingDisabled
    onFocusChangesRef.current = onFocusChanges
    onConfirmExternalNavigationRef.current = onConfirmExternalNavigation
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingNavigationRef.current = undefined
    }
  }, [])

  useEffect(() => {
    const currentEpoch = navigationEpoch ?? 0
    if (prevNavigationEpochRef.current !== currentEpoch) {
      prevNavigationEpochRef.current = currentEpoch
      pendingNavigationRef.current = undefined
      setPendingNavigation(undefined)
    }
  }, [navigationEpoch])

  useEffect(() => {
    if (!onRegisterNavigationGuard) return undefined
    const guard = (target: WorkspaceChangesNavigationTarget): boolean => {
      if (commentingDisabledRef.current) return false
      const current = effectiveStateRef.current
      const sameContext =
        target.sessionId === current.sessionId && target.changeSetId === current.changeSetId
      const sameTarget = sameContext && target.path === current.path
      if (sameTarget) return false

      const activeDraft = activeCommentDraftRef.current
      let dirtyDraft: WorkspaceCommentDraft | undefined
      if (activeDraft && activeDraft.body.trim().length > 0) {
        dirtyDraft = activeDraft
      } else if (!sameContext) {
        for (const draft of commentDraftsRef.current.values()) {
          if (draft.body.trim().length > 0) {
            dirtyDraft = draft
            break
          }
        }
      }
      if (!dirtyDraft) return false

      onFocusChangesRef.current?.()
      setDrawerOpen(false)
      const nextPending: PendingWorkspaceNavigation = {
        kind: 'external',
        target,
        sourceDraftKey: dirtyDraft.draftKey,
        capturedEpoch: navigationEpochRef.current,
      }
      pendingNavigationRef.current = nextPending
      setPendingNavigation(nextPending)
      return true
    }
    onRegisterNavigationGuard(guard)
    return () => {
      onRegisterNavigationGuard(undefined)
    }
  }, [onRegisterNavigationGuard])

  const commitCommentDrafts = useCallback(
    (
      updater: (
        current: ReadonlyMap<string, WorkspaceCommentDraft>,
      ) => ReadonlyMap<string, WorkspaceCommentDraft>,
    ): ReadonlyMap<string, WorkspaceCommentDraft> => {
      const next = updater(commentDraftsRef.current)
      if (next === commentDraftsRef.current) return next
      commentDraftsRef.current = next
      setCommentDrafts(next)
      return next
    },
    [],
  )

  const clearDraftByKey = useCallback(
    (draftKey: string) => {
      commitCommentDrafts((current) => {
        if (!current.has(draftKey)) return current
        const next = new Map(current)
        next.delete(draftKey)
        return next
      })
      setCommentDraftLimitNotice(undefined)
      setPendingCommentReplacement((current) =>
        current?.draftKey === draftKey ? undefined : current,
      )
      setPendingNavigation((current) => {
        const next = current?.sourceDraftKey === draftKey ? undefined : current
        pendingNavigationRef.current = next
        return next
      })
    },
    [commitCommentDrafts],
  )

  const performNavigateToFile = useCallback(
    (targetPath: string, direction: number) => {
      if (!onSelectFile || targetPath === effectiveState.path) return
      pendingNavigationRef.current = undefined
      setPendingNavigation(undefined)
      slideDirectionRef.current = direction
      setDrawerOpen(false)
      onSelectFile(targetPath)
    },
    [effectiveState.path, onSelectFile],
  )

  const navigateToFile = useCallback(
    (targetPath: string, direction: number) => {
      if (!onSelectFile || targetPath === effectiveState.path) return
      if (activeCommentDraft && activeCommentDraft.body.trim().length > 0) {
        setDrawerOpen(false)
        const nextPending: PendingWorkspaceNavigation = {
          kind: 'internal',
          targetPath,
          direction,
          sourceDraftKey: activeCommentDraft.draftKey,
          capturedEpoch: navigationEpochRef.current,
        }
        pendingNavigationRef.current = nextPending
        setPendingNavigation(nextPending)
        return
      }
      performNavigateToFile(targetPath, direction)
    },
    [activeCommentDraft, effectiveState.path, onSelectFile, performNavigateToFile],
  )

  const handleStepPrev = useCallback(() => {
    if (prevPath) navigateToFile(prevPath, -1)
  }, [navigateToFile, prevPath])

  const handleStepNext = useCallback(() => {
    if (nextFile.error) {
      nextFile.retry()
      return
    }
    if (nextFile.page && nextFile.afterPath) {
      changedFiles.mergePage(nextFile.page, nextFile.afterPath)
    }
    if (resolvedNextPath) navigateToFile(resolvedNextPath, 1)
  }, [changedFiles, navigateToFile, nextFile, resolvedNextPath])

  const handleUndoCurrentFile = async (): Promise<void> => {
    if (!onUndoFile || !canExecuteUndoCurrentFile) return
    const targetChangeSetId = effectiveState.changeSetId
    const targetPath = effectiveState.path
    const targetRevision = effectiveRevision
    setUndoingFile(true)
    try {
      const ok = await onUndoFile(targetChangeSetId, targetPath)
      if (ok) {
        setLocallyUndonePaths((current) => {
          const next = new Set(current)
          next.add(`${targetRevision}:${targetPath}`)
          return next
        })
        changedFiles.refresh()
      }
    } finally {
      setUndoingFile(false)
    }
  }

  const handleOpenCommentComposer = useCallback(
    (range: {
      startLine: number
      startColumn: number
      endLine: number
      endColumn: number
      quote: string
    }) => {
      if (!after || !activeDraftKey || !canCommentOnAfter) return
      const anchor: FileCommentAnchor = {
        type: 'file',
        path: after.relativePath.replace(/\\/gu, '/'),
        contentHash: after.contentHash,
        startLine: range.startLine,
        startColumn: range.startColumn,
        endLine: range.endLine,
        endColumn: range.endColumn,
        quote: range.quote,
      }
      const existing = commentDraftsRef.current.get(activeDraftKey)
      if (existing && existing.body.trim().length > 0) {
        setPendingCommentReplacement({ draftKey: activeDraftKey, anchor, quote: range.quote })
        return
      }
      const newDraft: WorkspaceCommentDraft = {
        draftKey: activeDraftKey,
        path: anchor.path,
        contentHash: after.contentHash,
        draftId: crypto.randomUUID(),
        commentId: crypto.randomUUID(),
        persisted: false,
        anchor,
        quote: range.quote,
        body: '',
      }
      const result = putBoundedCommentDraft(commentDraftsRef.current, activeDraftKey, newDraft)
      if (result.evictedBlocked) {
        setCommentDraftLimitNotice(t('file.comment.draft_limit', { max: MAX_COMMENT_DRAFTS }))
        return
      }
      setPendingCommentReplacement(undefined)
      setCommentDraftLimitNotice(undefined)
      commentDraftsRef.current = result.next
      setCommentDrafts(result.next)
    },
    [activeDraftKey, after, canCommentOnAfter, t],
  )

  const saveCommentDraft = async (
    targetDraft: WorkspaceCommentDraft | undefined = displayedCommentDraft,
    options?: { keepPendingNavigation?: boolean },
  ): Promise<{ cleared: boolean }> => {
    if (
      !onCreateComment ||
      !targetDraft?.body.trim() ||
      commentingDisabled ||
      savingCommentRef.current
    ) {
      return { cleared: false }
    }
    const reusedSubmit =
      targetDraft.pendingSubmit && targetDraft.pendingSubmit.body === targetDraft.body
        ? targetDraft.pendingSubmit
        : undefined
    const pendingSubmit: PendingWorkspaceCommentSubmit = reusedSubmit ?? {
      requestId: crypto.randomUUID(),
      body: targetDraft.body,
      mode: targetDraft.persisted ? 'edit' : 'create',
    }
    const submitted = {
      ...targetDraft,
      requestId: pendingSubmit.requestId,
      mode: pendingSubmit.mode,
      sessionId: effectiveState.sessionId,
    }
    const token = {
      requestId: submitted.requestId,
      draftId: submitted.draftId,
      draftKey: submitted.draftKey,
    }
    savingCommentRef.current = token
    setSavingComment(token)
    if (!reusedSubmit) {
      commitCommentDrafts((current) => {
        const live = current.get(submitted.draftKey)
        if (!live || live.draftId !== submitted.draftId) return current
        const next = new Map(current)
        next.set(submitted.draftKey, { ...live, pendingSubmit })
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
      if (!mountedRef.current) return { cleared: false }
      if (saved === false) return { cleared: false }
      if (typeof saved === 'object' && saved !== null && 'conflict' in saved) {
        commitCommentDrafts((current) => {
          const live = current.get(submitted.draftKey)
          if (
            !live ||
            live.draftId !== submitted.draftId ||
            live.commentId !== submitted.commentId
          ) {
            return current
          }
          const next = new Map(current)
          next.set(submitted.draftKey, {
            ...live,
            draftId: crypto.randomUUID(),
            pendingSubmit: undefined,
          })
          return next
        })
        return { cleared: false }
      }
      const succeeded = saved === true || (typeof saved === 'string' && saved.length > 0)
      if (!succeeded) return { cleared: false }
      const savedCommentId = typeof saved === 'string' ? saved : submitted.commentId
      const liveBeforeUpdate = commentDraftsRef.current.get(submitted.draftKey)
      if (
        !liveBeforeUpdate ||
        liveBeforeUpdate.draftId !== submitted.draftId ||
        liveBeforeUpdate.commentId !== submitted.commentId
      ) {
        return { cleared: false }
      }
      const cleared = liveBeforeUpdate.body === submitted.body
      commitCommentDrafts((current) => {
        const live = current.get(submitted.draftKey)
        if (!live || live.draftId !== submitted.draftId || live.commentId !== submitted.commentId) {
          return current
        }
        const next = new Map(current)
        if (live.body === submitted.body) {
          next.delete(submitted.draftKey)
        } else {
          // User kept editing while saving: preserve saved commentId and mark persisted so next save edits.
          next.set(submitted.draftKey, {
            ...live,
            draftId: crypto.randomUUID(),
            commentId: savedCommentId,
            persisted: true,
            pendingSubmit: undefined,
          })
        }
        return next
      })
      setPendingCommentReplacement((current) =>
        current?.draftKey === submitted.draftKey ? undefined : current,
      )
      setCommentDraftLimitNotice(undefined)
      if (cleared && !options?.keepPendingNavigation) {
        setPendingNavigation((current) => {
          const next = current?.sourceDraftKey === submitted.draftKey ? undefined : current
          pendingNavigationRef.current = next
          return next
        })
      }
      return { cleared }
    } finally {
      if (savingCommentRef.current?.requestId === submitted.requestId) {
        savingCommentRef.current = undefined
        if (mountedRef.current) {
          setSavingComment(undefined)
        }
      }
    }
  }

  // Sliding pill position sync for Diff / After mode switcher.
  useLayoutEffect(() => {
    if (scope !== 'reply') return undefined
    const syncIndicator = (): void => {
      const indicator = modeIndicatorRef.current
      const activeButton = modeButtonRefs.current.get(mode)
      if (!indicator || !activeButton) {
        if (indicator) indicator.style.opacity = '0'
        return
      }
      const left = activeButton.offsetLeft
      const width = activeButton.offsetWidth
      indicator.style.opacity = width > 0 ? '1' : '0'
      indicator.style.width = `${width}px`
      indicator.style.transform = `translate3d(${left}px, 0, 0)`
    }
    syncIndicator()
    const group = modeGroupRef.current
    if (!group || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(syncIndicator)
    observer.observe(group)
    return () => observer.disconnect()
  }, [mode, scope])

  // Directional ±10px silk slide when switching files without unmounting Monaco.
  useEffect(() => {
    const prev = prevPathIndexRef.current
    let direction = slideDirectionRef.current
    slideDirectionRef.current = 0
    if (
      direction === 0 &&
      prev.path !== effectiveState.path &&
      prev.index >= 0 &&
      currentIndex >= 0
    ) {
      direction = currentIndex > prev.index ? 1 : currentIndex < prev.index ? -1 : 0
    }
    prevPathIndexRef.current = { path: effectiveState.path, index: currentIndex }
    const el = viewportRef.current
    if (!el || direction === 0 || typeof el.animate !== 'function') return undefined
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const animation = el.animate(
      reduced
        ? [{ opacity: 0.65 }, { opacity: 1 }]
        : [
            { opacity: 0.35, transform: `translate3d(${direction > 0 ? 10 : -10}px, 0, 0)` },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' },
          ],
      {
        duration: reduced ? 100 : 200,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
    )
    return () => animation.cancel()
  }, [effectiveState.path, currentIndex])

  // Escape closes the changed-file dropdown drawer without closing the narrow-viewport Inspector.
  useEffect(() => {
    if (scope !== 'reply' || !drawerOpen) return undefined
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (isDiffPanelShortcutBlocked(panelRef.current, event, { allowEditableTarget: true })) {
          return
        }
        event.preventDefault()
        setDrawerOpen(false)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [drawerOpen, scope])

  const replyShortcutsEnabled = scope === 'reply'
  useKeybinding(
    'diff.previousFile',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(panelRef.current, event) || !onSelectFile || !prevPath) {
        return false
      }
      handleStepPrev()
      return true
    },
    {
      enabled: Boolean(replyShortcutsEnabled && onSelectFile && prevPath),
      priority: 15,
      scopeRef: panelRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.nextFile',
    ({ event }) => {
      if (
        isDiffPanelShortcutBlocked(panelRef.current, event) ||
        !onSelectFile ||
        !(resolvedNextPath || nextFile.error)
      ) {
        return false
      }
      handleStepNext()
      return true
    },
    {
      enabled: Boolean(
        replyShortcutsEnabled && onSelectFile && (resolvedNextPath || nextFile.error),
      ),
      priority: 15,
      scopeRef: panelRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.previousHunk',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(panelRef.current, event) || mode !== 'diff') return false
      replyDiffViewerRef.current?.goToHunk(-1)
      return true
    },
    {
      enabled: replyShortcutsEnabled && mode === 'diff',
      priority: 15,
      scopeRef: panelRef,
      modalPolicy: 'search-exceptions',
    },
  )
  useKeybinding(
    'diff.nextHunk',
    ({ event }) => {
      if (isDiffPanelShortcutBlocked(panelRef.current, event) || mode !== 'diff') return false
      replyDiffViewerRef.current?.goToHunk(1)
      return true
    },
    {
      enabled: replyShortcutsEnabled && mode === 'diff',
      priority: 15,
      scopeRef: panelRef,
      modalPolicy: 'search-exceptions',
    },
  )

  const currentBadge = currentFile ? FILE_KIND_BADGE[currentFile.kind] : undefined
  const indexLabel =
    currentIndex >= 0 && totalFiles > 0
      ? `${currentIndex + 1} / ${totalFiles}`
      : totalFiles > 0
        ? `${totalFiles}`
        : undefined
  const canOpenDrawer = changedFiles.files.length > 0 || changedFiles.loading

  return (
    <section
      ref={panelRef}
      className="flex h-full min-h-0 flex-col"
      aria-labelledby="workspace-changes-title"
    >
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

      {showScopeBar ? (
        <WorkspaceChangesScopeBar
          scope={scope}
          showReplyTab
          showSessionTab={showWholeSessionTab}
          showUncommittedTab={showUncommittedTab}
          wholeSessionCount={wholeSessionCount}
          uncommittedCount={uncommittedCount}
          expanded={expanded}
          replyTabId={replyTabId}
          sessionTabId={sessionTabId}
          uncommittedTabId={uncommittedTabId}
          replyPanelId={replyPanelId}
          sessionPanelId={sessionPanelId}
          uncommittedPanelId={uncommittedPanelId}
          onScopeChange={setScope}
          onOpenCodeReview={
            !effectiveIsSideChatPreview && !onBackToSideChat && codeReviewEntry.canOpenCodeReview
              ? () => {
                  const resolvedInitialPath =
                    scope === 'reply' ? effectiveState.path : scopedActiveWholeDiffPath
                  codeReviewEntry.openCodeReview({
                    initialScope: scope === 'uncommitted' ? 'uncommitted' : 'session',
                    ...(resolvedInitialPath ? { initialPath: resolvedInitialPath } : {}),
                  })
                }
              : undefined
          }
          onExpandedChange={onExpandedChange}
          onClose={onClose}
        />
      ) : null}

      {worktreeDelivery ? <WorktreeDeliveryBar {...worktreeDelivery} /> : null}

      {showWholeSessionTab && scope === 'session' ? (
        <WholeSessionDiffView
          source="session"
          sessionId={effectiveState.sessionId}
          projectId={projectId}
          worktreeId={worktreeId}
          platform={platform}
          preferredPath={effectiveState.path}
          refreshToken={sessionDiffRefreshToken}
          titleId="workspace-changes-title"
          panelId={sessionPanelId}
          labelledById={sessionTabId}
          diffPrefs={diffPrefs}
          onChangeDiffPrefs={setDiffPrefs}
          onFileCountChange={handleWholeSessionCountChange}
          onActivePathChange={handleSessionActivePathChange}
          onRequestRevertAll={onRequestRevertAll}
          onCreateComment={onCreateComment}
          commentingDisabled={commentingDisabled}
          onJumpToMessage={onJumpToMessage}
          onNotice={onNotice}
        />
      ) : showUncommittedTab && scope === 'uncommitted' ? (
        <WholeSessionDiffView
          source="uncommitted"
          sessionId={effectiveState.sessionId}
          projectId={projectId}
          worktreeId={worktreeId}
          platform={platform}
          preferredPath={effectiveState.path}
          refreshToken={sessionDiffRefreshToken}
          titleId="workspace-changes-title"
          panelId={uncommittedPanelId}
          labelledById={uncommittedTabId}
          diffPrefs={diffPrefs}
          onChangeDiffPrefs={setDiffPrefs}
          onFileCountChange={handleUncommittedCountChange}
          onActivePathChange={handleUncommittedActivePathChange}
          onCreateComment={onCreateComment}
          commentingDisabled={commentingDisabled}
          onNotice={onNotice}
        />
      ) : (
        <div
          id={showScopeBar ? replyPanelId : undefined}
          role={showScopeBar ? 'tabpanel' : undefined}
          aria-labelledby={showScopeBar ? replyTabId : undefined}
          className="flex min-h-0 flex-1 flex-col"
        >
          <header
            className={`shrink-0 border-b border-border bg-surface-muted/70 px-3 ${showScopeBar ? 'pt-0 pb-2' : 'py-2'}`}
          >
            <div className="@container flex items-center gap-1.5">
              <button
                type="button"
                id="workspace-changes-title"
                aria-expanded={canOpenDrawer ? drawerOpen : undefined}
                aria-controls={canOpenDrawer ? drawerId : undefined}
                disabled={!canOpenDrawer}
                title={effectiveState.path}
                onClick={() => setDrawerOpen((open) => !open)}
                className="pact-pressable flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface-raised px-2.5 text-left text-caption transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:hover:bg-surface-raised"
              >
                {currentBadge && currentFile ? (
                  <span
                    className={`inline-grid size-5 shrink-0 place-items-center rounded-md font-mono text-[10px] font-semibold ${currentBadge.className}`}
                    aria-label={getFileKindBadgeLabel(currentFile.kind, t)}
                  >
                    {currentBadge.code}
                  </span>
                ) : (
                  <FileDiff
                    aria-hidden="true"
                    className="size-3.5 shrink-0 text-secondary"
                    strokeWidth={1.75}
                  />
                )}
                <span
                  className={`min-w-0 truncate font-mono font-medium text-primary ${isCurrentFileUndone ? 'line-through opacity-55' : ''}`}
                >
                  {label}
                </span>
                {isCurrentFileUndone ? (
                  <span className="shrink-0 rounded-pill bg-surface-muted px-1.5 py-0.5 text-[10px] font-medium text-tertiary">
                    {t('changes.undone_badge')}
                  </span>
                ) : null}
                <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-tertiary">
                  {indexLabel ? <span>{indexLabel}</span> : null}
                  {canOpenDrawer ? (
                    <ChevronDown
                      aria-hidden="true"
                      className={`size-3.5 transition-transform duration-200 ease-[var(--ease-silk-out)] ${drawerOpen ? 'rotate-180' : ''}`}
                      strokeWidth={1.8}
                    />
                  ) : null}
                </span>
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label={t('changes.prev_file_aria')}
                  title={
                    prevPath
                      ? t('changes.prev_file_title', { path: prevPath })
                      : t('changes.first_file_title')
                  }
                  disabled={!onSelectFile || !prevPath}
                  onClick={handleStepPrev}
                  className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-lg border border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  aria-label={t('changes.next_file_aria')}
                  aria-busy={nextFile.loading}
                  title={
                    nextFile.error ??
                    (nextFile.loading
                      ? t('changes.next_file_loading')
                      : resolvedNextPath
                        ? t('changes.next_file_title', { path: resolvedNextPath })
                        : t('changes.last_file_title'))
                  }
                  disabled={
                    !onSelectFile ||
                    (nextFile.loading && !resolvedNextPath) ||
                    (!nextFile.error && !resolvedNextPath)
                  }
                  onClick={handleStepNext}
                  className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-lg border border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  {nextFile.loading && !resolvedNextPath ? (
                    <span className="primary-action-spinner" aria-hidden="true" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="size-4" strokeWidth={1.75} />
                  )}
                </button>
                {!showScopeBar ? (
                  <>
                    {!effectiveIsSideChatPreview &&
                    !onBackToSideChat &&
                    codeReviewEntry.canOpenCodeReview ? (
                      <button
                        type="button"
                        data-pact-open-code-review-btn
                        aria-label={t('code_review.entry.open_workbench')}
                        title={t('code_review.entry.open_workbench_title')}
                        onClick={() =>
                          codeReviewEntry.openCodeReview({
                            initialPath: effectiveState.path,
                            initialScope: 'session',
                          })
                        }
                        className="pact-pressable inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-border bg-surface-raised px-0 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus @[420px]:w-auto @[420px]:px-2"
                      >
                        <span className="hidden @[420px]:inline">
                          {t('code_review.header.title')}
                        </span>
                        <ArrowUpRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 opacity-75"
                          strokeWidth={1.75}
                        />
                      </button>
                    ) : null}
                    <button
                      className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                      type="button"
                      aria-label={
                        expanded
                          ? t('changes.preview.restore_aria')
                          : t('changes.preview.expand_aria')
                      }
                      title={
                        expanded ? t('file.preview.restore_title') : t('file.preview.expand_title')
                      }
                      onClick={() => onExpandedChange(!expanded)}
                    >
                      {expanded ? (
                        <Minimize2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
                      ) : (
                        <Maximize2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
                      )}
                    </button>
                    <button
                      className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                      type="button"
                      aria-label={t('changes.preview.close_aria')}
                      title={t('file.preview.close_title')}
                      onClick={onClose}
                    >
                      <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    </button>
                  </>
                ) : null}
              </div>
            </div>

            {/* Smooth CSS-grid 0fr -> 1fr changed-file dropdown drawer */}
            <div
              id={drawerId}
              aria-hidden={!drawerOpen}
              inert={!drawerOpen}
              className={`grid transition-[grid-template-rows,opacity] duration-250 ease-[var(--ease-silk-out)] motion-reduce:transition-opacity motion-reduce:duration-100 ${
                drawerOpen ? 'mt-2 grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
              }`}
            >
              <div className="min-h-0 overflow-hidden">
                <ScrollArea
                  axis="y"
                  inset="compact"
                  className="max-h-56 rounded-xl border border-border bg-surface-raised p-1 text-caption shadow-sm"
                  viewportClassName="space-y-0.5"
                >
                  {changedFiles.files.map((file, index) => {
                    const badge = FILE_KIND_BADGE[file.kind]
                    const { name, directory } = splitFilePath(file.path)
                    const isSelected = file.path === effectiveState.path
                    const fileUndone = isWorkspaceFileUndone(
                      file,
                      changedFiles.changeSet,
                      locallyUndonePaths,
                      effectiveRevision,
                      file.path,
                    )
                    return (
                      <button
                        key={file.path}
                        type="button"
                        tabIndex={drawerOpen ? 0 : -1}
                        aria-current={isSelected ? 'true' : undefined}
                        title={
                          file.previousPath ? `${file.previousPath} → ${file.path}` : file.path
                        }
                        onClick={() => {
                          const dir =
                            currentIndex >= 0
                              ? index > currentIndex
                                ? 1
                                : index < currentIndex
                                  ? -1
                                  : 0
                              : 0
                          navigateToFile(file.path, dir)
                        }}
                        className={`relative flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                          isSelected ? 'bg-accent-soft' : 'hover:bg-row-hover'
                        }`}
                      >
                        {isSelected ? (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute top-1.5 bottom-1.5 left-1 w-[3px] rounded-pill bg-focus"
                          />
                        ) : null}
                        <span
                          className={`inline-grid size-4 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold ${badge.className}`}
                          aria-label={getFileKindBadgeLabel(file.kind, t)}
                        >
                          {badge.code}
                        </span>
                        <span className="min-w-0 flex-1 truncate">
                          <span
                            className={`font-mono font-medium text-primary ${fileUndone ? 'line-through opacity-55' : ''}`}
                          >
                            {name}
                          </span>
                          {directory ? (
                            <span className="ml-1.5 font-mono text-[11px] text-tertiary">
                              {directory}
                            </span>
                          ) : null}
                        </span>
                        {fileUndone ? (
                          <span className="shrink-0 rounded-pill bg-surface-muted px-1.5 py-0.5 text-[10px] text-tertiary">
                            {t('changes.undone_badge')}
                          </span>
                        ) : null}
                        {file.additions !== null && file.deletions !== null ? (
                          <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                            <span className="text-diff-added-foreground">+{file.additions}</span>
                            <span className="text-diff-removed-foreground">−{file.deletions}</span>
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                  {changedFiles.loadMoreError ? (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-caption text-status-warning-foreground"
                    >
                      <span className="min-w-0 flex-1">{changedFiles.loadMoreError}</span>
                      <button
                        type="button"
                        tabIndex={drawerOpen ? 0 : -1}
                        disabled={changedFiles.loadingMore}
                        onClick={changedFiles.loadMore}
                        className="pact-pressable shrink-0 cursor-pointer rounded-md px-2 py-0.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
                      >
                        {t('side_chats.retry')}
                      </button>
                    </div>
                  ) : changedFiles.nextPath ? (
                    <button
                      type="button"
                      tabIndex={drawerOpen ? 0 : -1}
                      disabled={changedFiles.loadingMore}
                      onClick={changedFiles.loadMore}
                      className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
                    >
                      {changedFiles.loadingMore ? (
                        <>
                          <span className="primary-action-spinner" aria-hidden="true" />{' '}
                          {t('changes.loading_more')}
                        </>
                      ) : (
                        t('changes.load_more_files')
                      )}
                    </button>
                  ) : null}
                </ScrollArea>
              </div>
            </div>

            {/* Mode sliding-pill switcher + single-file Undo action */}
            <div className="mt-2 flex items-center justify-between gap-2 text-caption">
              <div
                ref={modeGroupRef}
                className="relative inline-flex items-center gap-0.5 rounded-xl bg-surface p-0.5 border border-border"
              >
                <span
                  ref={modeIndicatorRef}
                  aria-hidden="true"
                  className="pact-inspector-tab-indicator"
                  style={{ opacity: 0 }}
                />
                {(['diff', 'after'] as const).map((option) => (
                  <button
                    key={option}
                    ref={(node) => {
                      modeButtonRefs.current.set(option, node)
                    }}
                    className={`relative z-10 h-6 cursor-pointer rounded-[10px] px-2.5 text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                      mode === option ? 'text-primary' : 'text-secondary hover:text-primary'
                    }`}
                    type="button"
                    aria-pressed={mode === option}
                    disabled={
                      option === 'after' &&
                      afterRead.preview?.status === 'unavailable' &&
                      afterRead.preview.reason !== 'temporary_io'
                    }
                    title={
                      option === 'after' && afterRead.preview?.status === 'unavailable'
                        ? unavailableMessage(afterRead.preview.reason, t)
                        : undefined
                    }
                    onClick={() => setMode(option)}
                  >
                    {option === 'diff' ? t('changes.mode.diff') : t('changes.mode.after')}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5">
                {mode === 'diff' &&
                previewFile &&
                (readError(beforeRead, t)?.retryable || readError(afterRead, t)?.retryable) ? (
                  <button
                    type="button"
                    aria-label={t('changes.retry_versions')}
                    title={t('changes.retry_versions')}
                    className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                    onClick={() => {
                      if (readError(beforeRead, t)?.retryable) beforeRead.retry()
                      if (readError(afterRead, t)?.retryable) afterRead.retry()
                    }}
                  >
                    <RotateCcw aria-hidden="true" className="size-3.5" />
                  </button>
                ) : null}

                {canShowUndoCurrentFile ? (
                  // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Disabled button with pointer-events-none needs a focusable hover wrapper for tooltips.
                  <span
                    className={
                      undoCurrentFileBusyReason
                        ? 'group/undo-file relative inline-flex rounded-lg focus-visible:outline-2 focus-visible:outline-focus'
                        : 'inline-flex'
                    }
                    tabIndex={undoCurrentFileBusyReason ? 0 : undefined}
                    role={undoCurrentFileBusyReason ? 'group' : undefined}
                    aria-label={
                      undoCurrentFileBusyReason
                        ? t('conversation.changes_card.undo_unavailable_aria')
                        : undefined
                    }
                    aria-describedby={
                      undoCurrentFileBusyReason && !undoFileTooltipDismissed
                        ? undoFileTooltipId
                        : undefined
                    }
                    onMouseEnter={() => setUndoFileTooltipDismissed(false)}
                    onFocus={() => setUndoFileTooltipDismissed(false)}
                    onKeyDown={(event) => {
                      if (
                        event.key === 'Escape' &&
                        undoCurrentFileBusyReason &&
                        !undoFileTooltipDismissed
                      ) {
                        setUndoFileTooltipDismissed(true)
                        event.stopPropagation()
                      }
                    }}
                  >
                    <button
                      type="button"
                      disabled={!canExecuteUndoCurrentFile}
                      onClick={() => void handleUndoCurrentFile()}
                      className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-caption font-medium text-status-info-foreground hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:cursor-default disabled:opacity-50"
                    >
                      {undoingFile ? (
                        <span className="primary-action-spinner" aria-hidden="true" />
                      ) : (
                        <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                      )}
                      <span>{undoingFile ? t('changes.undoing') : t('changes.undo_file')}</span>
                    </button>
                    {undoCurrentFileBusyReason && !undoFileTooltipDismissed ? (
                      <span
                        id={undoFileTooltipId}
                        role="tooltip"
                        className="invisible absolute top-full right-0 z-30 w-56 max-w-[calc(100vw-2rem)] pt-2 opacity-0 transition-opacity duration-150 group-hover/undo-file:visible group-hover/undo-file:opacity-100 group-focus-within/undo-file:visible group-focus-within/undo-file:opacity-100 motion-reduce:transition-none"
                      >
                        <span className="block rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-caption font-normal leading-relaxed text-primary shadow-popover">
                          {undoCurrentFileBusyReason}
                        </span>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            </div>
          </header>

          <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1 text-[11px] text-tertiary">
            <span className="min-w-0 flex-1 truncate font-mono" title={effectiveState.path}>
              {effectiveState.path}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {mode === 'diff' && displayBefore && displayAfter ? (
                <DiffControlsStrip
                  prefs={diffPrefs}
                  hunkState={replyHunkState}
                  onChangePrefs={setDiffPrefs}
                  onGoToHunk={(direction) => replyDiffViewerRef.current?.goToHunk(direction)}
                />
              ) : canCommentOnAfter ? (
                <span className="shrink-0">{t('changes.select_code_to_comment')}</span>
              ) : null}
              {projectId && currentFile?.kind !== 'deleted' ? (
                <OpenInSplitButton
                  projectId={projectId}
                  sessionId={effectiveState.sessionId}
                  worktreeId={worktreeId}
                  targetKind="file"
                  relativePath={effectiveState.path}
                  line={replyHunkState.currentLine}
                  copyText={effectiveState.path}
                  platform={platform}
                  onNotice={onNotice}
                />
              ) : null}
            </div>
          </div>

          {changedFiles.error ? (
            <div
              role="alert"
              className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-panel py-2 text-caption text-status-warning-foreground"
            >
              <span className="min-w-0 flex-1">{changedFiles.error}</span>
              <button
                type="button"
                onClick={changedFiles.refresh}
                className="pact-pressable shrink-0 cursor-pointer rounded-md border border-border bg-surface-raised px-2 py-0.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
              >
                {t('side_chats.retry')}
              </button>
            </div>
          ) : null}

          {nextFile.error ? (
            <p
              role="alert"
              className="shrink-0 border-b border-border px-panel py-2 text-caption text-status-warning-foreground"
            >
              {nextFile.error}
            </p>
          ) : null}

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {previewLoading && !showRetainedWhileLoading ? (
              <div
                className="grid min-h-0 flex-1 place-items-center text-caption text-secondary"
                aria-busy="true"
              >
                {t('changes.loading_saved')}
              </div>
            ) : (error || unavailable) && !showRetainedWhileLoading ? (
              currentFile?.kind !== 'deleted' &&
              isLocalRasterImagePath(effectiveState.path) &&
              afterRead.preview?.status === 'unavailable' &&
              afterRead.preview.reason === 'unsupported_encoding' ? (
                <InlineChangesImagePreview
                  sessionId={effectiveState.sessionId}
                  path={effectiveState.path}
                />
              ) : (
                <div
                  className="flex min-h-0 flex-1 items-center justify-center p-section"
                  role="alert"
                >
                  <div className="w-full max-w-72 text-center">
                    <AlertTriangle
                      aria-hidden="true"
                      className="mx-auto size-5 text-status-warning-foreground"
                      strokeWidth={1.75}
                    />
                    <h3 className="mt-group text-body font-medium text-primary">
                      {t('changes.saved_unavailable_title')}
                    </h3>
                    <p className="mt-1 text-caption leading-relaxed text-secondary">
                      {error?.message ?? unavailable}
                    </p>
                    {error?.retryable ? (
                      <button
                        className="pact-pressable mt-section inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                        type="button"
                        onClick={selectedRead.retry}
                      >
                        <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                        {t('common.retry')}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            ) : displayPreviewFile ? (
              <div
                ref={viewportRef}
                className="relative min-h-0 flex-1 overflow-hidden bg-surface"
                data-pact-surface
                aria-busy={previewLoading ? 'true' : undefined}
              >
                <div
                  className="h-full min-h-0 w-full"
                  inert={switchingPreview}
                  aria-hidden={switchingPreview ? 'true' : undefined}
                >
                  <SavedCodeBoundary
                    resetKey={`${effectiveState.changeSetId}:${effectiveRevision}:${displayPath}:${mode}`}
                    fallback={
                      mode === 'after' ? (
                        <PlainFileViewer file={displayPreviewFile} wrapLines />
                      ) : (
                        <div className="p-panel text-caption text-secondary" role="alert">
                          {t('changes.diff_fallback')}
                        </div>
                      )
                    }
                  >
                    <Suspense
                      fallback={
                        <div
                          className="grid h-full place-items-center text-caption text-secondary"
                          aria-busy="true"
                        >
                          {t('file.code_viewer.loading')}
                        </div>
                      }
                    >
                      {mode === 'diff' && displayBefore && displayAfter ? (
                        <ProjectDiffViewer
                          path={`${effectiveState.changeSetId}/${displayPath}`}
                          before={displayBefore.content}
                          after={displayAfter.content}
                          beforeContentHash={displayBefore.contentHash}
                          afterContentHash={displayAfter.contentHash}
                          language={displayLanguage}
                          renderSideBySide={diffPrefs.split}
                          wordWrap={diffPrefs.wordWrap}
                          ignoreWhitespace={diffPrefs.ignoreWhitespace}
                          viewerRef={replyDiffViewerRef}
                          onHunkStateChange={setReplyHunkState}
                          onRenderedTargetChange={handleRenderedTargetChange}
                          onCreateComment={
                            canCommentOnAfter && !previewLoading
                              ? handleOpenCommentComposer
                              : undefined
                          }
                        />
                      ) : mode === 'diff' && displayNeedsPatch ? (
                        <RecordedPatchViewer
                          key={`${effectiveState.changeSetId}:${effectiveRevision}:${displayPath}:${displayPatchFile?.contentHash ?? ''}`}
                          path={displayPath}
                          contents={displayPatches ?? [displayPreviewFile.content]}
                        />
                      ) : (
                        <ProjectCodeViewer
                          path={`${effectiveState.changeSetId}/${displayPath}`}
                          content={displayPreviewFile.content}
                          contentHash={displayPreviewFile.contentHash}
                          language={
                            displayNeedsPatch && mode === 'diff' ? 'plaintext' : displayLanguage
                          }
                          wordWrap={diffPrefs.wordWrap}
                          onRenderedTargetChange={handleRenderedTargetChange}
                          onCreateComment={
                            mode === 'after' && canCommentOnAfter && !previewLoading
                              ? handleOpenCommentComposer
                              : undefined
                          }
                        />
                      )}
                    </Suspense>
                  </SavedCodeBoundary>
                </div>

                {switchingPreview ? (
                  <div
                    className="absolute inset-0 z-10 grid place-items-center bg-surface text-caption text-secondary"
                    aria-busy="true"
                  >
                    {t('changes.loading_saved')}
                  </div>
                ) : null}
              </div>
            ) : null}

            {commentDraftLimitNotice && !displayedCommentDraft ? (
              <div
                role="alert"
                className="absolute inset-x-3 bottom-3 z-20 flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3 py-2.5 text-caption text-status-warning-foreground shadow-popover"
              >
                <span>{commentDraftLimitNotice}</span>
                <button
                  type="button"
                  aria-label={t('file.comment.dismiss_notice_aria')}
                  className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
                  onClick={() => setCommentDraftLimitNotice(undefined)}
                >
                  <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                </button>
              </div>
            ) : null}

            {displayedCommentDraft ? (
              <section className="absolute inset-x-3 bottom-3 z-20 rounded-xl border border-border bg-surface-raised p-3 shadow-popover">
                {commentDraftLimitNotice ? (
                  <div
                    role="alert"
                    className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-2 text-caption text-status-warning-foreground"
                  >
                    <span>{commentDraftLimitNotice}</span>
                    <button
                      type="button"
                      aria-label={t('file.comment.dismiss_notice_aria')}
                      className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-raised hover:text-primary"
                      onClick={() => setCommentDraftLimitNotice(undefined)}
                    >
                      <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                ) : null}
                {activePendingNavigation ? (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-2 text-caption">
                    <span className="text-primary">{t('changes.nav_guard.prompt')}</span>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={savingCurrentComment}
                        className="pact-pressable h-7 cursor-pointer rounded-control px-2 text-secondary hover:bg-surface-raised hover:text-primary disabled:opacity-40"
                        onClick={() => {
                          pendingNavigationRef.current = undefined
                          setPendingNavigation(undefined)
                        }}
                      >
                        {t('changes.nav_guard.stay')}
                      </button>
                      <button
                        type="button"
                        disabled={savingCurrentComment}
                        className="pact-pressable h-7 cursor-pointer rounded-control px-2 text-secondary hover:bg-surface-raised hover:text-primary disabled:opacity-40"
                        onClick={() => {
                          const next = activePendingNavigation
                          clearDraftByKey(displayedCommentDraft.draftKey)
                          if (next.kind === 'external') {
                            const sameContext =
                              next.target.sessionId === effectiveStateRef.current.sessionId &&
                              next.target.changeSetId === effectiveStateRef.current.changeSetId
                            if (!sameContext) {
                              let remainingDirty: WorkspaceCommentDraft | undefined
                              for (const draft of commentDraftsRef.current.values()) {
                                if (draft.body.trim().length > 0) {
                                  remainingDirty = draft
                                  break
                                }
                              }
                              if (remainingDirty) {
                                const chained: PendingWorkspaceNavigation = {
                                  ...next,
                                  sourceDraftKey: remainingDirty.draftKey,
                                }
                                pendingNavigationRef.current = chained
                                setPendingNavigation(chained)
                                return
                              }
                            }
                            pendingNavigationRef.current = undefined
                            setPendingNavigation(undefined)
                            onConfirmExternalNavigationRef.current?.(next.target)
                          } else {
                            performNavigateToFile(next.targetPath, next.direction)
                          }
                        }}
                      >
                        {t('changes.nav_guard.discard_switch')}
                      </button>
                      <button
                        type="button"
                        disabled={savingCurrentComment || !displayedCommentDraft.body.trim()}
                        className="pact-pressable h-7 cursor-pointer rounded-control bg-surface-inverse px-2 font-medium text-inverse disabled:opacity-40"
                        onClick={() => {
                          const next = activePendingNavigation
                          const draftToSave = displayedCommentDraft
                          void (async () => {
                            const result = await saveCommentDraft(draftToSave, {
                              keepPendingNavigation: true,
                            })
                            if (
                              !result.cleared ||
                              !mountedRef.current ||
                              navigationEpochRef.current !== next.capturedEpoch ||
                              pendingNavigationRef.current !== next
                            ) {
                              return
                            }
                            const liveDraft = commentDraftsRef.current.get(next.sourceDraftKey)
                            if (liveDraft && liveDraft.body.trim().length > 0) {
                              return
                            }
                            if (next.kind === 'external') {
                              const sameContext =
                                next.target.sessionId === effectiveStateRef.current.sessionId &&
                                next.target.changeSetId === effectiveStateRef.current.changeSetId
                              if (!sameContext) {
                                let remainingDirty: WorkspaceCommentDraft | undefined
                                for (const draft of commentDraftsRef.current.values()) {
                                  if (draft.body.trim().length > 0) {
                                    remainingDirty = draft
                                    break
                                  }
                                }
                                if (remainingDirty) {
                                  const chained: PendingWorkspaceNavigation = {
                                    ...next,
                                    sourceDraftKey: remainingDirty.draftKey,
                                  }
                                  pendingNavigationRef.current = chained
                                  setPendingNavigation(chained)
                                  return
                                }
                              }
                              pendingNavigationRef.current = undefined
                              setPendingNavigation(undefined)
                              onConfirmExternalNavigationRef.current?.(next.target)
                            } else {
                              performNavigateToFile(next.targetPath, next.direction)
                            }
                          })()
                        }}
                      >
                        {savingCurrentComment
                          ? t('common.saving')
                          : t('changes.nav_guard.save_switch')}
                      </button>
                    </div>
                  </div>
                ) : activePendingReplacement ? (
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-muted px-2.5 py-2 text-caption">
                    <span className="text-primary">{t('file.comment.replace_prompt')}</span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={savingCurrentComment}
                        className="pact-pressable h-7 cursor-pointer rounded-control px-2 text-secondary hover:bg-surface-raised hover:text-primary disabled:opacity-40"
                        onClick={() => setPendingCommentReplacement(undefined)}
                      >
                        {t('file.comment.keep_editing')}
                      </button>
                      <button
                        type="button"
                        disabled={savingCurrentComment}
                        className="pact-pressable h-7 cursor-pointer rounded-control bg-surface-inverse px-2 font-medium text-inverse disabled:opacity-40"
                        onClick={() => {
                          const replacement = activePendingReplacement
                          setPendingCommentReplacement(undefined)
                          setCommentDraftLimitNotice(undefined)
                          commitCommentDrafts((current) => {
                            const result = putBoundedCommentDraft(current, replacement.draftKey, {
                              draftKey: replacement.draftKey,
                              path: replacement.anchor.path,
                              contentHash: replacement.anchor.contentHash,
                              draftId: crypto.randomUUID(),
                              commentId: crypto.randomUUID(),
                              persisted: false,
                              anchor: replacement.anchor,
                              quote: replacement.quote,
                              body: '',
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
                <p
                  className="line-clamp-2 text-caption text-secondary"
                  title={displayedCommentDraft.quote}
                >
                  {displayedCommentDraft.path !== normalizedEffectivePath
                    ? `${displayedCommentDraft.path} · `
                    : ''}
                  {t('file.comment.on_quote', { quote: displayedCommentDraft.quote })}
                </p>
                <textarea
                  className="mt-2 min-h-16 w-full resize-y rounded-control bg-surface-muted p-2 text-caption text-primary outline-none focus:outline-2 focus:outline-focus"
                  value={displayedCommentDraft.body}
                  disabled={commentingDisabled}
                  placeholder={t('file.comment.placeholder')}
                  onChange={(event) => {
                    const body = event.target.value
                    const key = displayedCommentDraft.draftKey
                    commitCommentDrafts((current) => {
                      const live = current.get(key)
                      if (!live) return current
                      const nextPendingSubmit =
                        live.pendingSubmit && live.pendingSubmit.body === body
                          ? live.pendingSubmit
                          : undefined
                      const result = putBoundedCommentDraft(current, key, {
                        ...live,
                        body,
                        pendingSubmit: nextPendingSubmit,
                      })
                      return result.evictedBlocked ? current : result.next
                    })
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      if (!savingCurrentComment) {
                        clearDraftByKey(displayedCommentDraft.draftKey)
                      }
                      return
                    }
                    if (
                      event.key === 'Enter' &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault()
                      void saveCommentDraft(displayedCommentDraft)
                    }
                  }}
                />
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-caption text-tertiary">{t('file.comment.shortcut_hint')}</p>
                  <div className="flex gap-2">
                    <button
                      className="pact-pressable h-8 cursor-pointer rounded-control px-3 text-caption text-secondary hover:bg-surface-muted"
                      type="button"
                      disabled={commentingDisabled || savingCurrentComment}
                      onClick={() => clearDraftByKey(displayedCommentDraft.draftKey)}
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      className="pact-pressable h-8 cursor-pointer rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse disabled:opacity-40"
                      type="button"
                      disabled={
                        !displayedCommentDraft.body.trim() ||
                        commentingDisabled ||
                        savingCurrentComment
                      }
                      onClick={() => void saveCommentDraft(displayedCommentDraft)}
                    >
                      {savingCurrentComment ? t('common.saving') : t('file.comment.save')}
                    </button>
                  </div>
                </div>
              </section>
            ) : null}
          </div>
        </div>
      )}
    </section>
  )
}
