import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  WORKSPACE_CHANGE_FILES,
  type AnchoredComment,
  type CodeReviewDecisionsListResult,
  type ConversationMessageRoute,
  type ConversationPatch,
  type Project,
  type RpcResult,
  type SessionDiffPage,
  type WorkingTreeDiffPage,
  type WorkspaceFileChange,
  type WorkspaceHunkOverlapComment,
  type WorkspaceHunkRejectInput,
  type WorkspaceReviewDecision,
} from '@pact/contracts'

import type { OpenCodeReviewOptions } from '../components/code-review/CodeReviewEntryContext'

import { useI18n } from '../i18n/LocaleProvider'
import {
  WarmWorkbenchViewStore,
  warmPhysicalWorkspaceKey,
  type WarmEvictionFilter,
  type WarmWorkspaceIdentity,
} from './code-review-warm-cache'

export type CodeReviewScope = 'session' | 'uncommitted'
export type CodeReviewDiffCompleteness = 'complete' | 'truncated' | 'unavailable'

export type CodeReviewNavigationEntry =
  | {
      readonly kind?: 'workspace' | undefined
      readonly path: string
      readonly line?: number | undefined
      readonly column?: number | undefined
      readonly nonce: number
    }
  | {
      readonly kind: 'dependency'
      readonly tabId: string
      readonly targetId: string
      readonly displayName: string
      readonly packageLabel?: string | undefined
      readonly languageId?: string | undefined
      readonly line?: number | undefined
      readonly column?: number | undefined
      readonly nonce: number
    }

export type CodeReviewNavigationTargetInput =
  | {
      readonly kind: 'workspace'
      readonly path: string
      readonly line?: number | undefined
      readonly column?: number | undefined
    }
  | {
      readonly kind: 'dependency'
      readonly tabId: string
      readonly targetId: string
      readonly displayName: string
      readonly packageLabel?: string | undefined
      readonly languageId?: string | undefined
      readonly line?: number | undefined
      readonly column?: number | undefined
    }

export interface CodeReviewNavigationOriginInput {
  readonly kind: 'workspace' | 'dependency'
  readonly path?: string | undefined
  readonly tabId?: string | undefined
  readonly line: number
  readonly column?: number | undefined
}

export interface PendingOverlapRejectState {
  readonly request: WorkspaceHunkRejectInput
  readonly commentsRevision: number
  readonly comments: readonly WorkspaceHunkOverlapComment[]
}

export interface CodeReviewUnqueuedDraftCounts {
  readonly total: number
  readonly file: number
  readonly chat: number
}

export interface CodeReviewWorkbenchState {
  readonly open: boolean
  readonly scope: CodeReviewScope
  readonly scopeKey: string | undefined
  readonly noBaselineFallback: boolean
  readonly changedFiles: readonly WorkspaceFileChange[]
  readonly lookedUpFilesByPath?: ReadonlyMap<string, WorkspaceFileChange> | undefined
  readonly completeness?: CodeReviewDiffCompleteness | undefined
  readonly unavailableReason?: string | undefined
  readonly unqueuedDraftCounts?: CodeReviewUnqueuedDraftCounts | undefined
  readonly totalChangedCount: number
  readonly hasMoreChanged: boolean
  readonly loadingMoreChanged: boolean
  readonly loadMoreChangedError: string | undefined
  readonly changedLoading: boolean
  readonly changedError: string | undefined
  readonly loadMoreChanged: () => Promise<void>
  readonly advanceAfterAccept?: ((acceptedPath: string) => Promise<void>) | undefined
  readonly decisionsByFile: ReadonlyMap<string, ReadonlyMap<string, WorkspaceReviewDecision>>
  readonly reviewedFilePaths: ReadonlySet<string>
  readonly activePath: string | undefined
  readonly activeLocation:
    | {
        lineStart: number
        column?: number | undefined
        endColumn?: number | undefined
        nonce: number
      }
    | undefined
  readonly openPaths: readonly {
    readonly path: string
    readonly pinned: boolean
    readonly transient?: boolean | undefined
  }[]
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly refreshNonce: number
  readonly filesRefreshNonce?: number | undefined
  readonly evictWarmState?: ((filter: WarmEvictionFilter) => void) | undefined
  readonly rejecting: boolean
  readonly sendingFeedback: boolean
  readonly remoteDisconnected?: boolean | undefined
  readonly pendingOverlapReject: PendingOverlapRejectState | undefined
  readonly openWorkbench: (options?: OpenCodeReviewOptions) => void
  readonly closeWorkbench: () => void
  readonly setScope: (scope: CodeReviewScope) => void
  readonly refresh: () => void
  readonly openFile: (
    path: string,
    options?: {
      readonly line?: number | undefined
      readonly column?: number | undefined
      readonly endColumn?: number | undefined
      readonly pin?: boolean | undefined
      readonly transient?: boolean | undefined
      readonly pushHistory?: boolean | undefined
    },
  ) => void
  readonly pinTab: (path: string, pinned?: boolean) => void
  readonly closeTab: (path: string) => void
  readonly closeOtherTabs: (path: string) => void
  readonly closeTabsToRight: (path: string) => void
  readonly recordNavigationOrigin?: ((origin: CodeReviewNavigationOriginInput) => void) | undefined
  readonly pushNavigationEntry?: ((entry: CodeReviewNavigationTargetInput) => void) | undefined
  readonly goBack: () => CodeReviewNavigationEntry | void
  readonly goForward: () => CodeReviewNavigationEntry | void
  readonly setHunkDecision: (input: {
    filePath: string
    hunkKeys: readonly string[]
    decision: 'accepted' | 'rejected' | 'pending'
    baseHash: string | null
    modifiedHash: string | null
  }) => Promise<boolean>
  readonly rejectChange: (request: WorkspaceHunkRejectInput) => Promise<boolean>
  readonly confirmOverlapReject: () => Promise<boolean>
  readonly cancelOverlapReject: () => void
  readonly sendReviewFeedback: (input: {
    note: string
    route?: ConversationMessageRoute | undefined
  }) => Promise<boolean>
}

export interface UseCodeReviewWorkbenchOptions {
  readonly activeHostKey?: string | undefined
  readonly remoteDisconnected?: boolean | undefined
  readonly recoveryGeneration?: number | undefined
  readonly onCacheConversationPatch?: ((patch: ConversationPatch) => void) | undefined
  readonly onRefreshConversation?: (() => void) | undefined
  readonly sessionId: string | undefined
  readonly projectId: string | undefined
  readonly projectKind?: Project['kind'] | undefined
  readonly worktreeId?: string | undefined
  readonly workspaceGeneration?: number | undefined
  readonly workspaceChangeToken?: string | undefined
  readonly onWorkspaceMutated?: ((physicalWorkspaceKey: string) => void) | undefined
  readonly enabled: boolean
  readonly draftComments: readonly AnchoredComment[]
  readonly commentsRevision: number
  readonly onNotice: (message: string) => void
  readonly onToast: (message: string) => void
}

const MAX_WORKBENCH_TABS = 8
const MAX_HISTORY_ITEMS = 64
const MAX_LOOKED_UP_FILES = 128
const FOCUS_REFRESH_THROTTLE_MS = 1_500
const EMPTY_CHANGED_FILES: readonly WorkspaceFileChange[] = []

// Coalesce identical Page-1 diff reads triggered back-to-back by React <StrictMode> double-mount.
const inFlightSessionDiffPage1 = new Map<string, Promise<RpcResult<SessionDiffPage> | undefined>>()
const inFlightWorkingTreeDiffPage1 = new Map<
  string,
  Promise<RpcResult<WorkingTreeDiffPage> | undefined>
>()
const inFlightListDecisions = new Map<
  string,
  Promise<RpcResult<CodeReviewDecisionsListResult> | undefined>
>()

function readDecisionsCoalesced(
  key: string,
  sessionId: string,
  scopeKey: string,
): Promise<RpcResult<CodeReviewDecisionsListResult> | undefined> {
  const existing = inFlightListDecisions.get(key)
  if (existing) return existing
  const promise = Promise.resolve(
    window.pact.listCodeReviewDecisions?.({ sessionId, scopeKey }),
  ).finally(() => {
    if (inFlightListDecisions.get(key) === promise) inFlightListDecisions.delete(key)
  })
  inFlightListDecisions.set(key, promise)
  return promise
}

function capLookedUpMap(
  prev: ReadonlyMap<string, WorkspaceFileChange>,
  entry: WorkspaceFileChange,
): { readonly map: Map<string, WorkspaceFileChange>; readonly evicted: string[] } {
  const next = new Map(prev)
  const evicted: string[] = []
  next.delete(entry.path)
  next.set(entry.path, entry)
  while (next.size > MAX_LOOKED_UP_FILES) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
    evicted.push(oldest)
  }
  return { map: next, evicted }
}

function readSessionDiffPage1Coalesced(
  key: string,
  sessionId: string,
  lookupPath?: string,
): Promise<RpcResult<SessionDiffPage> | undefined> {
  const existing = inFlightSessionDiffPage1.get(key)
  if (existing) return existing
  const promise = Promise.resolve(
    window.pact.readSessionDiff?.({
      sessionId,
      target: 'working_tree',
      ...(lookupPath ? { lookupPath } : {}),
    }),
  ).finally(() => {
    if (inFlightSessionDiffPage1.get(key) === promise) {
      inFlightSessionDiffPage1.delete(key)
    }
  })
  inFlightSessionDiffPage1.set(key, promise)
  return promise
}

function readWorkingTreeDiffPage1Coalesced(
  key: string,
  sessionId: string,
  lookupPath?: string,
): Promise<RpcResult<WorkingTreeDiffPage> | undefined> {
  const existing = inFlightWorkingTreeDiffPage1.get(key)
  if (existing) return existing
  const promise = Promise.resolve(
    window.pact.readWorkingTreeDiff?.({
      sessionId,
      ...(lookupPath ? { lookupPath } : {}),
    }),
  ).finally(() => {
    if (inFlightWorkingTreeDiffPage1.get(key) === promise) {
      inFlightWorkingTreeDiffPage1.delete(key)
    }
  })
  inFlightWorkingTreeDiffPage1.set(key, promise)
  return promise
}

function deriveCompleteness(
  page:
    | Pick<SessionDiffPage, 'completeness' | 'unavailableReason'>
    | Pick<WorkingTreeDiffPage, 'completeness' | 'unavailableReason'>
    | undefined,
): CodeReviewDiffCompleteness {
  if (page?.completeness) return page.completeness
  if (page?.unavailableReason) {
    return /exceeded 256|skipped >256/iu.test(page.unavailableReason) ? 'truncated' : 'unavailable'
  }
  return 'complete'
}

export function useCodeReviewWorkbench({
  activeHostKey,
  remoteDisconnected = false,
  recoveryGeneration = 0,
  onCacheConversationPatch,
  onRefreshConversation,
  sessionId,
  projectId,
  projectKind,
  worktreeId,
  workspaceGeneration,
  workspaceChangeToken,
  onWorkspaceMutated,
  enabled,
  draftComments,
  commentsRevision,
  onNotice,
  onToast,
}: UseCodeReviewWorkbenchOptions): CodeReviewWorkbenchState {
  const { t } = useI18n()
  const hostKey = activeHostKey ?? 'local'
  const currentOwnerKey = sessionId ? `${hostKey}:${sessionId}` : undefined
  const currentViewOwnerKey = sessionId
    ? `${hostKey}:${projectId ?? ''}:${sessionId}:${worktreeId ?? ''}:${workspaceGeneration ?? 0}`
    : undefined
  const [openOwnerKey, setOpenOwnerKey] = useState<string | undefined>(undefined)
  const suspendedReturnOwnerRef = useRef<string | undefined>(undefined)
  const [scope, setScopeState] = useState<CodeReviewScope>('session')
  const [scopeKey, setScopeKey] = useState<string | undefined>(undefined)
  const [noBaselineFallback, setNoBaselineFallback] = useState(false)
  const [changedFiles, setChangedFiles] = useState<readonly WorkspaceFileChange[]>([])
  const [lookedUpFilesByPath, setLookedUpFilesByPath] = useState<
    ReadonlyMap<string, WorkspaceFileChange>
  >(() => new Map())
  const [completeness, setCompleteness] = useState<CodeReviewDiffCompleteness>('complete')
  const [unavailableReason, setUnavailableReason] = useState<string | undefined>(undefined)
  const [unqueuedDraftCountsState, setUnqueuedDraftCountsState] = useState<
    | {
        readonly ownerKey: string
        readonly commentsRevision: number
        readonly counts: CodeReviewUnqueuedDraftCounts
      }
    | undefined
  >(undefined)
  const [totalChangedCount, setTotalChangedCount] = useState(0)
  const [pagingState, setPagingState] = useState<{
    readonly key: string
    readonly nextPath: string | null
    readonly snapshotId: string | undefined
  }>({ key: '', nextPath: null, snapshotId: undefined })
  const [loadMoreState, setLoadMoreState] = useState<{
    readonly key: string
    readonly loading: boolean
    readonly error?: string | undefined
  }>({ key: '', loading: false })
  const [loadedState, setLoadedState] = useState<{
    readonly key: string
    readonly error?: string | undefined
  }>({ key: '' })
  const [decisions, setDecisions] = useState<readonly WorkspaceReviewDecision[]>([])
  const [openTabs, setOpenTabs] = useState<
    readonly {
      readonly path: string
      readonly pinned: boolean
      readonly transient?: boolean | undefined
    }[]
  >([])
  const [activePath, setActivePath] = useState<string | undefined>(undefined)
  const [activeLocation, setActiveLocation] = useState<
    | {
        lineStart: number
        column?: number | undefined
        endColumn?: number | undefined
        nonce: number
      }
    | undefined
  >(undefined)
  const [historyState, setHistoryState] = useState<{
    readonly entries: readonly CodeReviewNavigationEntry[]
    readonly index: number
  }>({ entries: [], index: -1 })
  const historyStateRef = useRef(historyState)
  useEffect(() => {
    historyStateRef.current = historyState
  }, [historyState])
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [filesRefreshNonce, setFilesRefreshNonce] = useState(0)
  const [warmViewStore] = useState(() => new WarmWorkbenchViewStore())
  const [trackedWorkspaceToken, setTrackedWorkspaceToken] = useState<{
    readonly tokensByOwner: Readonly<Record<string, string>>
    readonly diffBumps: number
    readonly filesBumps: number
  }>({ tokensByOwner: {}, diffBumps: 0, filesBumps: 0 })
  const [rejecting, setRejecting] = useState(false)
  const [sendingFeedback, setSendingFeedback] = useState(false)
  const [trackedOwnerKey, setTrackedOwnerKey] = useState(currentOwnerKey)
  const [awaitingRecovery, setAwaitingRecovery] = useState<
    { readonly hostKey: string; readonly fromGeneration: number } | undefined
  >(undefined)
  const [pendingOverlapReject, setPendingOverlapReject] = useState<
    PendingOverlapRejectState | undefined
  >(undefined)

  if (trackedOwnerKey !== currentOwnerKey) {
    setTrackedOwnerKey(currentOwnerKey)
    setRejecting(false)
    setSendingFeedback(false)
  }
  if (hostKey !== 'local' && remoteDisconnected) {
    if (
      !awaitingRecovery ||
      awaitingRecovery.hostKey !== hostKey ||
      awaitingRecovery.fromGeneration !== recoveryGeneration
    ) {
      setAwaitingRecovery({ hostKey, fromGeneration: recoveryGeneration })
    }
  } else if (
    awaitingRecovery &&
    (hostKey === 'local' ||
      awaitingRecovery.hostKey !== hostKey ||
      awaitingRecovery.fromGeneration !== recoveryGeneration)
  ) {
    setAwaitingRecovery(undefined)
  }
  const effectivelyDisconnected = Boolean(
    remoteDisconnected ||
    (hostKey !== 'local' &&
      awaitingRecovery &&
      awaitingRecovery.hostKey === hostKey &&
      awaitingRecovery.fromGeneration === recoveryGeneration),
  )

  const navNonceRef = useRef(0)
  const activationEpochRef = useRef(0)
  const loadEpochRef = useRef(0)
  const pagingEpochRef = useRef(0)
  const draftCountsEpochRef = useRef(0)
  const rejectOpIdRef = useRef(0)
  const feedbackOpIdRef = useRef(0)
  const warmExpiryTimerRef = useRef<number | undefined>(undefined)
  const liveSessionSnapshotRef = useRef<
    | {
        readonly identity: WarmWorkspaceIdentity
        readonly scope: CodeReviewScope
        readonly noBaselineFallback: boolean
        readonly openTabs: readonly {
          readonly path: string
          readonly pinned: boolean
          readonly transient?: boolean | undefined
        }[]
        readonly activePath?: string | undefined
        readonly activeLocation?:
          | {
              lineStart: number
              column?: number | undefined
              endColumn?: number | undefined
              nonce: number
            }
          | undefined
        readonly history: {
          readonly entries: readonly CodeReviewNavigationEntry[]
          readonly index: number
        }
      }
    | undefined
  >(undefined)
  const lastWorkspaceTokenByOwnerRef = useRef<Map<string, string>>(new Map())
  const onWorkspaceMutatedRef = useRef(onWorkspaceMutated)
  useLayoutEffect(() => {
    onWorkspaceMutatedRef.current = onWorkspaceMutated
  }, [onWorkspaceMutated])
  const commentsRevisionRef = useRef(commentsRevision)
  useEffect(() => {
    commentsRevisionRef.current = commentsRevision
  }, [commentsRevision])
  const activeIdentityRef = useRef('')
  const activePathRef = useRef<string | undefined>(undefined)
  const activeSnapshotIdRef = useRef<string | undefined>(undefined)
  const loadKeyRef = useRef('')
  const loadedKeyRef = useRef('')
  const scopeKeyRef = useRef<string | undefined>(undefined)
  const checkedLookupPathsRef = useRef<{ key: string; paths: Set<string> }>({
    key: '',
    paths: new Set(),
  })
  const settledDraftCountsKeyRef = useRef('')
  const fallbackRefreshNonceRef = useRef<number | null>(null)
  const pendingInitialPathRef = useRef<
    { path?: string | undefined; line?: number | undefined } | undefined
  >(undefined)
  const lastFocusRefreshAtRef = useRef(0)
  const hostKeyRef = useRef(hostKey)
  const sessionIdRef = useRef(sessionId)
  const ownerKeyRef = useRef(currentOwnerKey)
  const remoteDisconnectedRef = useRef(effectivelyDisconnected)
  const rejectingRef = useRef(rejecting)
  const sendingFeedbackRef = useRef(sendingFeedback)
  useLayoutEffect(() => {
    hostKeyRef.current = hostKey
    sessionIdRef.current = sessionId
    ownerKeyRef.current = currentOwnerKey
    remoteDisconnectedRef.current = effectivelyDisconnected
  }, [currentOwnerKey, effectivelyDisconnected, hostKey, sessionId])
  useEffect(() => {
    rejectingRef.current = rejecting
  }, [rejecting])
  useEffect(() => {
    sendingFeedbackRef.current = sendingFeedback
  }, [sendingFeedback])

  const open = Boolean(enabled && currentViewOwnerKey && openOwnerKey === currentViewOwnerKey)
  if (enabled && currentOwnerKey && workspaceChangeToken !== undefined) {
    const prevTokenForOwner = trackedWorkspaceToken.tokensByOwner[currentOwnerKey]
    if (prevTokenForOwner !== workspaceChangeToken) {
      const shouldBump = prevTokenForOwner !== undefined && open && !effectivelyDisconnected
      setTrackedWorkspaceToken((prev) => {
        const nextTokens: Record<string, string> = {}
        const entries = Object.entries(prev.tokensByOwner).filter(([k]) => k !== currentOwnerKey)
        const trimmed = entries.length >= 16 ? entries.slice(entries.length - 15) : entries
        for (const [k, v] of trimmed) nextTokens[k] = v
        nextTokens[currentOwnerKey] = workspaceChangeToken
        return {
          tokensByOwner: nextTokens,
          diffBumps: shouldBump ? prev.diffBumps + 1 : prev.diffBumps,
          filesBumps: shouldBump ? prev.filesBumps + 1 : prev.filesBumps,
        }
      })
    }
  }
  const isDirectoryProject = projectKind === 'directory'
  const effectiveRefreshNonce = refreshNonce + trackedWorkspaceToken.diffBumps + recoveryGeneration
  const effectiveFilesRefreshNonce =
    filesRefreshNonce + trackedWorkspaceToken.filesBumps + recoveryGeneration
  const workspaceIdentity = `${hostKey}:${sessionId ?? ''}:${worktreeId ?? ''}`
  const loadKey = `${workspaceIdentity}:${scope}:${effectiveRefreshNonce}`
  const changedLoading = Boolean(
    open &&
    sessionId &&
    !isDirectoryProject &&
    !effectivelyDisconnected &&
    loadedState.key !== loadKey,
  )
  const changedError = isDirectoryProject
    ? undefined
    : loadedState.key === loadKey
      ? loadedState.error
      : undefined
  const loadingMoreChanged =
    !isDirectoryProject && loadMoreState.key === loadKey && loadMoreState.loading
  const loadMoreChangedError = isDirectoryProject
    ? undefined
    : loadMoreState.key === loadKey
      ? loadMoreState.error
      : undefined
  const nextChangedPath =
    !isDirectoryProject && pagingState.key === loadKey ? pagingState.nextPath : null
  const activeSnapshotId =
    !isDirectoryProject && pagingState.key === loadKey ? pagingState.snapshotId : undefined
  const hasMoreChanged = Boolean(
    nextChangedPath &&
    changedFiles.length < WORKSPACE_CHANGE_FILES &&
    !changedLoading &&
    !changedError,
  )

  const scheduleWarmExpirySweep = useCallback(() => {
    const arm = (): void => {
      if (warmExpiryTimerRef.current !== undefined) {
        window.clearTimeout(warmExpiryTimerRef.current)
        warmExpiryTimerRef.current = undefined
      }
      const earliest = warmViewStore.nearestExpiry()
      if (earliest === undefined) return
      const delay = Math.max(0, earliest - Date.now())
      warmExpiryTimerRef.current = window.setTimeout(() => {
        warmExpiryTimerRef.current = undefined
        warmViewStore.pruneExpired(Date.now())
        arm()
      }, delay)
    }
    arm()
  }, [warmViewStore])

  const freezeActiveSnapshot = useCallback(() => {
    const snap = liveSessionSnapshotRef.current
    if (!snap) return
    liveSessionSnapshotRef.current = undefined
    warmViewStore.set(snap)
    scheduleWarmExpirySweep()
  }, [scheduleWarmExpirySweep, warmViewStore])

  const evictWarmState = useCallback(
    (filter: WarmEvictionFilter) => {
      warmViewStore.evict(filter)
      const live = liveSessionSnapshotRef.current
      if (live) {
        const matches =
          (filter.hostKey === undefined || live.identity.hostKey === filter.hostKey) &&
          (filter.projectId === undefined || live.identity.projectId === filter.projectId) &&
          (filter.sessionId === undefined || live.identity.sessionId === filter.sessionId) &&
          (filter.worktreeId === undefined ||
            (live.identity.worktreeId ?? '') === filter.worktreeId)
        if (
          matches &&
          (filter.hostKey !== undefined ||
            filter.projectId !== undefined ||
            filter.sessionId !== undefined ||
            filter.worktreeId !== undefined)
        ) {
          liveSessionSnapshotRef.current = undefined
        }
      }
      if (
        suspendedReturnOwnerRef.current &&
        (filter.hostKey === undefined ||
          suspendedReturnOwnerRef.current.startsWith(`${filter.hostKey}:`)) &&
        (filter.sessionId === undefined ||
          suspendedReturnOwnerRef.current.includes(`:${filter.sessionId}:`))
      ) {
        suspendedReturnOwnerRef.current = undefined
      }
      scheduleWarmExpirySweep()
    },
    [scheduleWarmExpirySweep, warmViewStore],
  )

  useEffect(() => {
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        warmViewStore.pruneExpired(Date.now())
        scheduleWarmExpirySweep()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (warmExpiryTimerRef.current !== undefined) {
        window.clearTimeout(warmExpiryTimerRef.current)
        warmExpiryTimerRef.current = undefined
      }
    }
  }, [scheduleWarmExpirySweep, warmViewStore])

  useLayoutEffect(() => {
    if (open && currentViewOwnerKey && sessionId && projectId) {
      liveSessionSnapshotRef.current = {
        identity: {
          hostKey,
          projectId,
          sessionId,
          worktreeId,
          workspaceGeneration,
        },
        scope,
        noBaselineFallback,
        openTabs,
        activePath,
        activeLocation,
        history: historyState,
      }
      return
    }
    if (liveSessionSnapshotRef.current) {
      freezeActiveSnapshot()
    }
  }, [
    activeLocation,
    activePath,
    currentViewOwnerKey,
    freezeActiveSnapshot,
    historyState,
    hostKey,
    noBaselineFallback,
    open,
    openTabs,
    projectId,
    scope,
    sessionId,
    workspaceGeneration,
    worktreeId,
  ])

  const clearActiveViewProjection = useCallback(() => {
    setOpenOwnerKey(undefined)
    setOpenTabs([])
    setActivePath(undefined)
    setActiveLocation(undefined)
    const emptyHistory = { entries: [], index: -1 }
    historyStateRef.current = emptyHistory
    setHistoryState(emptyHistory)
  }, [])

  const prevTrackedOwnerRef = useRef(currentViewOwnerKey)
  useLayoutEffect(() => {
    if (prevTrackedOwnerRef.current !== currentViewOwnerKey) {
      prevTrackedOwnerRef.current = currentViewOwnerKey
      activationEpochRef.current += 1
      suspendedReturnOwnerRef.current = undefined
      if (liveSessionSnapshotRef.current) {
        freezeActiveSnapshot()
      }
      // Clear active view state immediately when leaving an owner (native session nav or worktree
      // generation switch) so returning later always runs through L1 identity/TTL/dependency filtering.
      clearActiveViewProjection()
    }
  }, [clearActiveViewProjection, currentViewOwnerKey, freezeActiveSnapshot])

  useLayoutEffect(() => {
    activeIdentityRef.current = `${workspaceIdentity}:${scope}:${scopeKey ?? ''}`
    activePathRef.current = activePath
    activeSnapshotIdRef.current = activeSnapshotId
    loadKeyRef.current = loadKey
    loadedKeyRef.current = loadedState.error ? '' : loadedState.key
    scopeKeyRef.current = scopeKey
  }, [activePath, activeSnapshotId, loadKey, loadedState, scope, scopeKey, workspaceIdentity])

  const openFile = useCallback(
    (
      path: string,
      options?: {
        readonly line?: number | undefined
        readonly column?: number | undefined
        readonly endColumn?: number | undefined
        readonly pin?: boolean | undefined
        readonly transient?: boolean | undefined
        readonly pushHistory?: boolean | undefined
      },
    ) => {
      const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '')
      if (!normalized) return
      const pushHistory = options?.pushHistory !== false
      const nonce = ++navNonceRef.current

      setOpenTabs((prev) => {
        const existingIdx = prev.findIndex((tab) => tab.path === normalized)
        if (existingIdx >= 0) {
          const existing = prev[existingIdx]!
          const nextPinned = existing.pinned || Boolean(options?.pin)
          const nextTransient = nextPinned
            ? false
            : options?.transient === false
              ? false
              : existing.transient
          return prev.map((tab, idx) =>
            idx === existingIdx
              ? {
                  ...tab,
                  pinned: nextPinned,
                  ...(nextTransient ? { transient: true } : { transient: undefined }),
                }
              : tab,
          )
        }
        const fresh = {
          path: normalized,
          pinned: Boolean(options?.pin),
          ...(options?.transient && !options?.pin ? { transient: true } : {}),
        }
        let next = [...prev]
        if (fresh.transient) {
          const transientIdx = next.findIndex((tab) => tab.transient && !tab.pinned)
          if (transientIdx >= 0) {
            next[transientIdx] = fresh
            return next
          }
        }
        next.push(fresh)
        while (next.length > MAX_WORKBENCH_TABS) {
          const transientEvictIdx = next.findIndex(
            (tab) => tab.transient && !tab.pinned && tab.path !== normalized,
          )
          if (transientEvictIdx >= 0) {
            next.splice(transientEvictIdx, 1)
            continue
          }
          const evictIdx = next.findIndex((tab) => !tab.pinned && tab.path !== normalized)
          if (evictIdx >= 0) {
            next.splice(evictIdx, 1)
          } else {
            const fallbackIdx = next.findIndex((tab) => tab.path !== normalized)
            if (fallbackIdx < 0) break
            next.splice(fallbackIdx, 1)
          }
        }
        return next
      })

      setActivePath(normalized)
      if (options?.line !== undefined) {
        setActiveLocation({
          lineStart: options.line,
          column: options.column,
          endColumn: options.endColumn,
          nonce,
        })
      } else {
        setActiveLocation(undefined)
      }

      if (pushHistory) {
        setHistoryState((prev) => {
          const sliced = prev.entries.slice(0, prev.index + 1)
          const entry: CodeReviewNavigationEntry = {
            kind: 'workspace',
            path: normalized,
            ...(options?.line !== undefined ? { line: options.line } : {}),
            ...(options?.column !== undefined ? { column: options.column } : {}),
            nonce,
          }
          const last = sliced.at(-1)
          if (
            last &&
            last.kind !== 'dependency' &&
            last.path === entry.path &&
            last.line === entry.line
          ) {
            const nextState = { entries: sliced, index: sliced.length - 1 }
            historyStateRef.current = nextState
            return nextState
          }
          const combined = [...sliced, entry]
          const trimmed =
            combined.length > MAX_HISTORY_ITEMS
              ? combined.slice(combined.length - MAX_HISTORY_ITEMS)
              : combined
          const nextState = { entries: trimmed, index: trimmed.length - 1 }
          historyStateRef.current = nextState
          return nextState
        })
      }
    },
    [],
  )

  const openWorkbench = useCallback(
    (options?: OpenCodeReviewOptions) => {
      if (!enabled || !currentOwnerKey || !currentViewOwnerKey) return
      if (effectivelyDisconnected && openOwnerKey !== currentViewOwnerKey) return
      suspendedReturnOwnerRef.current = undefined
      if (openOwnerKey !== currentViewOwnerKey) {
        freezeActiveSnapshot()
        activationEpochRef.current += 1
        loadEpochRef.current += 1
        pagingEpochRef.current += 1
        rejectOpIdRef.current += 1
        feedbackOpIdRef.current += 1
        setRejecting(false)
        setSendingFeedback(false)
        setChangedFiles([])
        setLookedUpFilesByPath(new Map())
        setCompleteness('complete')
        setUnavailableReason(undefined)
        setUnqueuedDraftCountsState(undefined)
        setTotalChangedCount(0)
        setPagingState({ key: '', nextPath: null, snapshotId: undefined })
        setLoadMoreState({ key: '', loading: false })
        setDecisions([])
        setPendingOverlapReject(undefined)
        setScopeKey(undefined)
        setNoBaselineFallback(false)
        fallbackRefreshNonceRef.current = null
        setLoadedState({ key: '' })

        const warmSnapshot =
          sessionId && projectId
            ? warmViewStore.get(currentOwnerKey, {
                hostKey,
                projectId,
                sessionId,
                worktreeId,
                workspaceGeneration,
              })
            : undefined
        if (warmSnapshot) {
          let maxNonce = navNonceRef.current
          for (const entry of warmSnapshot.history.entries) {
            if (entry.nonce > maxNonce) maxNonce = entry.nonce
          }
          if (warmSnapshot.activeLocation && warmSnapshot.activeLocation.nonce > maxNonce) {
            maxNonce = warmSnapshot.activeLocation.nonce
          }
          navNonceRef.current = maxNonce + 1
          setOpenTabs(warmSnapshot.openTabs)
          setActivePath(warmSnapshot.activePath)
          setActiveLocation(warmSnapshot.activeLocation)
          const restoredHistory = {
            entries: warmSnapshot.history.entries,
            index: warmSnapshot.history.index,
          }
          historyStateRef.current = restoredHistory
          setHistoryState(restoredHistory)
          const nextScope = options?.initialScope ?? warmSnapshot.scope
          setScopeState(nextScope)
          if (
            !options?.initialScope &&
            warmSnapshot.noBaselineFallback &&
            nextScope === 'uncommitted'
          ) {
            setNoBaselineFallback(true)
            fallbackRefreshNonceRef.current = effectiveRefreshNonce
          }
        } else {
          setOpenTabs([])
          setActivePath(undefined)
          setActiveLocation(undefined)
          const emptyHistory = { entries: [], index: -1 }
          historyStateRef.current = emptyHistory
          setHistoryState(emptyHistory)
          setScopeState(options?.initialScope ?? 'session')
        }
        scheduleWarmExpirySweep()
      } else if (
        !effectivelyDisconnected &&
        options?.initialScope &&
        options.initialScope !== scope
      ) {
        loadEpochRef.current += 1
        pagingEpochRef.current += 1
        setChangedFiles([])
        setLookedUpFilesByPath(new Map())
        setScopeKey(undefined)
        setDecisions([])
        setPagingState({ key: '', nextPath: null, snapshotId: undefined })
        setScopeState(options.initialScope)
      }
      pendingInitialPathRef.current =
        options?.initialPath !== undefined
          ? { path: options.initialPath, line: options.initialLine }
          : undefined
      setOpenOwnerKey(currentViewOwnerKey)
      if (!effectivelyDisconnected) {
        setRefreshNonce((n) => n + 1)
      }
      if (options?.initialPath) {
        openFile(options.initialPath, {
          line: options.initialLine,
          pin: false,
          transient: false,
        })
      }
    },
    [
      currentOwnerKey,
      currentViewOwnerKey,
      effectiveRefreshNonce,
      effectivelyDisconnected,
      enabled,
      freezeActiveSnapshot,
      hostKey,
      openFile,
      openOwnerKey,
      projectId,
      scheduleWarmExpirySweep,
      scope,
      sessionId,
      warmViewStore,
      workspaceGeneration,
      worktreeId,
    ],
  )

  // Temporarily disabling the workbench (e.g. native attention or quit confirmation modal) freezes
  // and clears active state so expired 120s dependency targetIds cannot remain resident, while
  // preserving return intent so dismissing the modal re-opens through L1 validation.
  const prevEnabledRef = useRef(enabled)
  useEffect(() => {
    const wasEnabled = prevEnabledRef.current
    prevEnabledRef.current = enabled
    if (wasEnabled && !enabled && openOwnerKey && openOwnerKey === currentViewOwnerKey) {
      suspendedReturnOwnerRef.current = openOwnerKey
      freezeActiveSnapshot()
      clearActiveViewProjection()
      return
    }
    if (
      !wasEnabled &&
      enabled &&
      !effectivelyDisconnected &&
      suspendedReturnOwnerRef.current &&
      suspendedReturnOwnerRef.current === currentViewOwnerKey
    ) {
      suspendedReturnOwnerRef.current = undefined
      openWorkbench()
    }
  }, [
    clearActiveViewProjection,
    currentViewOwnerKey,
    effectivelyDisconnected,
    enabled,
    freezeActiveSnapshot,
    openOwnerKey,
    openWorkbench,
  ])

  const closeWorkbench = useCallback(() => {
    suspendedReturnOwnerRef.current = undefined
    freezeActiveSnapshot()
    activationEpochRef.current += 1
    loadEpochRef.current += 1
    pagingEpochRef.current += 1
    navNonceRef.current += 1
    rejectOpIdRef.current += 1
    feedbackOpIdRef.current += 1
    setRejecting(false)
    setSendingFeedback(false)
    setPendingOverlapReject(undefined)
    clearActiveViewProjection()
  }, [clearActiveViewProjection, freezeActiveSnapshot])

  const setScope = useCallback(
    (nextScope: CodeReviewScope) => {
      if (effectivelyDisconnected || nextScope === scope) return
      loadEpochRef.current += 1
      pagingEpochRef.current += 1
      navNonceRef.current += 1
      setScopeState(nextScope)
      setScopeKey(undefined)
      setChangedFiles([])
      setLookedUpFilesByPath(new Map())
      setTotalChangedCount(0)
      setCompleteness('complete')
      setUnavailableReason(undefined)
      setDecisions([])
      setPagingState({ key: '', nextPath: null, snapshotId: undefined })
      setLoadMoreState({ key: '', loading: false })
      setPendingOverlapReject(undefined)
      if (nextScope === 'session') {
        setNoBaselineFallback(false)
        fallbackRefreshNonceRef.current = null
      }
      setRefreshNonce((n) => n + 1)
    },
    [effectivelyDisconnected, scope],
  )

  const refresh = useCallback(() => {
    if (effectivelyDisconnected) return
    if (projectId) {
      // Also mark physical workspace dirty so an unmounted narrow Explorer drawer refreshes on reopen.
      onWorkspaceMutatedRef.current?.(warmPhysicalWorkspaceKey(hostKey, projectId, worktreeId))
    }
    setRefreshNonce((n) => n + 1)
    setFilesRefreshNonce((n) => n + 1)
  }, [effectivelyDisconnected, hostKey, projectId, worktreeId])

  // Derive visibility from the active owner so stale overlap modals vanish synchronously on host/session switch.
  const visiblePendingOverlapReject =
    pendingOverlapReject && currentViewOwnerKey && openOwnerKey === currentViewOwnerKey
      ? pendingOverlapReject
      : undefined

  // Continuously notify external warm caches (L2 Explorer & L3 background overlays) whenever a
  // workspace mutates — even while Code Lens is closed — without calling setState inside an effect.
  useEffect(() => {
    if (!enabled || !currentOwnerKey || workspaceChangeToken === undefined) {
      return
    }
    const tokens = lastWorkspaceTokenByOwnerRef.current
    const prev = tokens.get(currentOwnerKey)
    tokens.delete(currentOwnerKey)
    tokens.set(currentOwnerKey, workspaceChangeToken)
    while (tokens.size > 16) {
      const oldest = tokens.keys().next().value
      if (oldest === undefined) break
      tokens.delete(oldest)
    }
    if (prev !== undefined && prev !== workspaceChangeToken && projectId) {
      onWorkspaceMutatedRef.current?.(warmPhysicalWorkspaceKey(hostKey, projectId, worktreeId))
    }
  }, [currentOwnerKey, enabled, hostKey, projectId, workspaceChangeToken, worktreeId])

  // Auto-refresh quietly on window focus / visibility restore (1.5s throttle, zero polling / zero fs.watch)
  // so edits made in external editors, terminals, or Git immediately appear when returning to Pact.
  useEffect(() => {
    if (!open || !enabled || !sessionId || effectivelyDisconnected) return undefined
    const triggerRefresh = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (rejectingRef.current || sendingFeedbackRef.current) return
      const now = Date.now()
      if (now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_THROTTLE_MS) return
      lastFocusRefreshAtRef.current = now
      setRefreshNonce((n) => n + 1)
    }
    window.addEventListener('focus', triggerRefresh)
    document.addEventListener('visibilitychange', triggerRefresh)
    return () => {
      lastFocusRefreshAtRef.current = 0
      window.removeEventListener('focus', triggerRefresh)
      document.removeEventListener('visibilitychange', triggerRefresh)
    }
  }, [effectivelyDisconnected, enabled, open, sessionId])

  // Load Page 1 of changed files + review decisions whenever open, sessionId, worktreeId, scope, or effectiveRefreshNonce changes.
  useEffect(() => {
    if (
      !open ||
      !enabled ||
      !sessionId ||
      isDirectoryProject ||
      effectivelyDisconnected ||
      loadedKeyRef.current === loadKey
    ) {
      return undefined
    }
    const epoch = ++loadEpochRef.current
    const startActivationEpoch = activationEpochRef.current
    const currentLoadKey = loadKey
    const startOwnerKey = currentOwnerKey
    const startHostKey = hostKey
    const requestedLookup = pendingInitialPathRef.current?.path ?? activePathRef.current
    const isCurrentLoad = () =>
      epoch === loadEpochRef.current &&
      activationEpochRef.current === startActivationEpoch &&
      ownerKeyRef.current === startOwnerKey &&
      hostKeyRef.current === startHostKey

    const load = async (): Promise<void> => {
      try {
        let collectedFiles: WorkspaceFileChange[] = []
        let totalCount = 0
        let nextCursor: string | null = null
        let resolvedKey: string | undefined
        let resolvedSnapshotId: string | undefined
        let resolvedCompleteness: CodeReviewDiffCompleteness = 'complete'
        let resolvedUnavailable: string | undefined
        let resolvedLookedUp: WorkspaceFileChange | null | undefined

        if (scope === 'session') {
          const res = await readSessionDiffPage1Coalesced(
            `session:${workspaceIdentity}:${effectiveRefreshNonce}:${requestedLookup ?? ''}`,
            sessionId,
            requestedLookup,
          )
          if (!isCurrentLoad()) return
          if (res && !res.ok) throw new Error(res.error.message)
          if (res?.value.baselineCheckpointId) {
            resolvedKey = `baseline:${res.value.baselineCheckpointId}`
            collectedFiles = res.value.files
            totalCount = res.value.fileCount
            nextCursor = res.value.nextPath
            resolvedSnapshotId = res.value.snapshotId
            resolvedCompleteness = deriveCompleteness(res.value)
            resolvedUnavailable = res.value.unavailableReason ?? undefined
            resolvedLookedUp = res.value.lookedUpFile
            setNoBaselineFallback(false)
            fallbackRefreshNonceRef.current = null
          } else {
            fallbackRefreshNonceRef.current = effectiveRefreshNonce
            setNoBaselineFallback(true)
            setScopeState('uncommitted')
            return
          }
        } else {
          const shouldReprobeBaseline =
            fallbackRefreshNonceRef.current !== null &&
            fallbackRefreshNonceRef.current !== effectiveRefreshNonce
          const [wtRes, baselineProbe] = await Promise.all([
            readWorkingTreeDiffPage1Coalesced(
              `uncommitted:${workspaceIdentity}:${effectiveRefreshNonce}:${requestedLookup ?? ''}`,
              sessionId,
              requestedLookup,
            ),
            shouldReprobeBaseline
              ? readSessionDiffPage1Coalesced(
                  `probe:${workspaceIdentity}:${effectiveRefreshNonce}`,
                  sessionId,
                )
              : Promise.resolve(undefined),
          ])
          if (!isCurrentLoad()) return
          if (wtRes && !wtRes.ok) throw new Error(wtRes.error.message)
          if (baselineProbe?.ok && baselineProbe.value.baselineCheckpointId) {
            setNoBaselineFallback(false)
            fallbackRefreshNonceRef.current = null
          }
          resolvedKey = `uncommitted:${wtRes?.value.headCommitOid ?? 'unborn'}`
          collectedFiles = wtRes?.value.files ?? []
          totalCount = wtRes?.value.fileCount ?? collectedFiles.length
          nextCursor = wtRes?.value.nextPath ?? null
          resolvedSnapshotId = wtRes?.value.snapshotId
          resolvedCompleteness = deriveCompleteness(wtRes?.value)
          resolvedUnavailable = wtRes?.value.unavailableReason ?? undefined
          resolvedLookedUp = wtRes?.value.lookedUpFile
        }

        if (!isCurrentLoad()) return
        setScopeKey(resolvedKey)
        setChangedFiles(collectedFiles)
        setLookedUpFilesByPath(() => {
          const next = new Map<string, WorkspaceFileChange>()
          if (resolvedLookedUp) next.set(resolvedLookedUp.path, resolvedLookedUp)
          return next
        })
        if (requestedLookup && resolvedLookedUp === null) {
          checkedLookupPathsRef.current = {
            key: currentLoadKey,
            paths: new Set([requestedLookup]),
          }
        }
        setCompleteness(resolvedCompleteness)
        setUnavailableReason(resolvedUnavailable)
        setTotalChangedCount(Math.max(totalCount, collectedFiles.length))
        setPagingState({
          key: currentLoadKey,
          nextPath: nextCursor,
          snapshotId: resolvedSnapshotId,
        })
        setLoadMoreState({ key: currentLoadKey, loading: false })

        if (resolvedKey && window.pact.listCodeReviewDecisions) {
          const requestedCommentsRev = commentsRevisionRef.current
          const decRes = await readDecisionsCoalesced(
            `${startHostKey}:${sessionId}:${resolvedKey}:${requestedCommentsRev}:${effectiveRefreshNonce}`,
            sessionId,
            resolvedKey,
          )
          if (!isCurrentLoad()) return
          if (decRes?.ok) {
            setDecisions(decRes.value.decisions)
            if (
              decRes.value.unqueuedDraftCounts &&
              startOwnerKey &&
              requestedCommentsRev === commentsRevisionRef.current
            ) {
              settledDraftCountsKeyRef.current = `${startOwnerKey}:${resolvedKey}:${requestedCommentsRev}:0`
              setUnqueuedDraftCountsState({
                ownerKey: startOwnerKey,
                commentsRevision: requestedCommentsRev,
                counts: decRes.value.unqueuedDraftCounts,
              })
            }
          } else {
            setDecisions([])
          }
        } else {
          setDecisions([])
        }

        const initialTarget = pendingInitialPathRef.current
        pendingInitialPathRef.current = undefined
        if (!initialTarget?.path && collectedFiles.length > 0) {
          setActivePath((current) => {
            if (current) return current
            const firstPath = collectedFiles[0]!.path
            setOpenTabs((prev) =>
              prev.some((tab) => tab.path === firstPath)
                ? prev
                : [...prev, { path: firstPath, pinned: false }],
            )
            setHistoryState({
              entries: [{ path: firstPath, nonce: ++navNonceRef.current }],
              index: 0,
            })
            return firstPath
          })
        }
        if (isCurrentLoad()) {
          setLoadedState({ key: currentLoadKey })
        }
      } catch (error) {
        if (!isCurrentLoad()) return
        setPagingState({ key: currentLoadKey, nextPath: null, snapshotId: undefined })
        setLoadedState({
          key: currentLoadKey,
          error: error instanceof Error ? error.message : t('code_review.error.load_failed'),
        })
      }
    }

    void load()
    return () => {
      loadEpochRef.current += 1
    }
  }, [
    currentOwnerKey,
    effectiveRefreshNonce,
    effectivelyDisconnected,
    enabled,
    hostKey,
    isDirectoryProject,
    loadKey,
    open,
    scope,
    sessionId,
    t,
    workspaceIdentity,
  ])

  // Re-sync authoritative unqueued draft counts whenever commentsRevision advances while open (B6),
  // including non-Git directory projects via a SQLite-only scope key without triggering any Git diff RPC.
  const effectiveDraftCountsScopeKey = isDirectoryProject ? 'uncommitted:unborn' : scopeKey
  const draftCountsRefreshKey = isDirectoryProject ? effectiveRefreshNonce : 0
  useEffect(() => {
    if (!open || !enabled || !sessionId || !currentOwnerKey) {
      settledDraftCountsKeyRef.current = ''
      return undefined
    }
    if (
      effectivelyDisconnected ||
      !effectiveDraftCountsScopeKey ||
      !window.pact.listCodeReviewDecisions
    ) {
      return undefined
    }
    const requestKey = `${currentOwnerKey}:${effectiveDraftCountsScopeKey}:${commentsRevision}:${draftCountsRefreshKey}`
    if (settledDraftCountsKeyRef.current === requestKey) {
      return undefined
    }
    const epoch = ++draftCountsEpochRef.current
    const startOwnerKey = currentOwnerKey
    const startHostKey = hostKey
    const targetRev = commentsRevision
    void (async () => {
      try {
        const res = await readDecisionsCoalesced(
          `${startHostKey}:${sessionId}:${effectiveDraftCountsScopeKey}:${targetRev}:${draftCountsRefreshKey}`,
          sessionId,
          effectiveDraftCountsScopeKey,
        )
        if (
          epoch !== draftCountsEpochRef.current ||
          ownerKeyRef.current !== startOwnerKey ||
          hostKeyRef.current !== startHostKey ||
          targetRev !== commentsRevisionRef.current
        ) {
          return
        }
        if (res?.ok && res.value.unqueuedDraftCounts) {
          settledDraftCountsKeyRef.current = requestKey
          setUnqueuedDraftCountsState({
            ownerKey: startOwnerKey,
            commentsRevision: targetRev,
            counts: res.value.unqueuedDraftCounts,
          })
        }
      } catch {
        // Ignore transient count sync failures; live draftComments remain available.
      }
    })()
    return () => {
      draftCountsEpochRef.current += 1
    }
  }, [
    commentsRevision,
    currentOwnerKey,
    draftCountsRefreshKey,
    effectiveDraftCountsScopeKey,
    effectivelyDisconnected,
    enabled,
    hostKey,
    open,
    sessionId,
  ])

  // On-demand single-path diff metadata lookup (B8): only when more changed pages exist or diff is truncated,
  // look up metadata for an off-page file without scanning unchanged single-page complete diffs against expired snapshots.
  useEffect(() => {
    if (
      !open ||
      !enabled ||
      !sessionId ||
      !activePath ||
      changedLoading ||
      changedError ||
      effectivelyDisconnected
    ) {
      return undefined
    }
    if (changedFiles.some((f) => f.path === activePath)) return undefined
    if (lookedUpFilesByPath.has(activePath)) return undefined
    if (!hasMoreChanged && completeness !== 'truncated') return undefined

    let checkedLookupPaths = checkedLookupPathsRef.current.paths
    if (checkedLookupPathsRef.current.key !== loadKey) {
      checkedLookupPaths = new Set<string>()
      checkedLookupPathsRef.current = { key: loadKey, paths: checkedLookupPaths }
    }
    if (checkedLookupPaths.has(activePath)) return undefined

    let cancelled = false
    const targetPath = activePath
    const snapId = activeSnapshotIdRef.current
    const currentLoadKey = loadKey
    const startOwnerKey = currentOwnerKey
    const startHostKey = hostKey
    const fetchLookup = (useSnapId: string | undefined) =>
      scope === 'uncommitted'
        ? window.pact.readWorkingTreeDiff?.({
            sessionId,
            ...(useSnapId ? { snapshotId: useSnapId } : {}),
            lookupPath: targetPath,
          })
        : window.pact.readSessionDiff?.({
            sessionId,
            target: 'working_tree',
            ...(useSnapId ? { snapshotId: useSnapId } : {}),
            lookupPath: targetPath,
          })
    void (async () => {
      try {
        let res = await fetchLookup(snapId)
        let retriedSnapshot = false
        // Expired snapshot CONFLICT -> retry once with fresh Page 1 + lookupPath and commit atomically.
        if (!cancelled && res && !res.ok && res.error.code === 'CONFLICT' && snapId) {
          retriedSnapshot = true
          res = await fetchLookup(undefined)
        }
        if (
          cancelled ||
          !res ||
          ownerKeyRef.current !== startOwnerKey ||
          hostKeyRef.current !== startHostKey ||
          loadKeyRef.current !== currentLoadKey
        ) {
          return
        }
        if (!res.ok) {
          if (retriedSnapshot) {
            pagingEpochRef.current += 1
            if (activeSnapshotIdRef.current === snapId) {
              activeSnapshotIdRef.current = undefined
            }
            setPagingState((prev) =>
              prev.key === currentLoadKey && prev.snapshotId === snapId
                ? { key: currentLoadKey, nextPath: null, snapshotId: undefined }
                : prev,
            )
          }
          return
        }
        if (retriedSnapshot) {
          let nextScopeKey: string
          if ('baselineCheckpointId' in res.value) {
            if (!res.value.baselineCheckpointId) {
              pagingEpochRef.current += 1
              fallbackRefreshNonceRef.current = effectiveRefreshNonce
              setNoBaselineFallback(true)
              setScopeState('uncommitted')
              return
            }
            nextScopeKey = `baseline:${res.value.baselineCheckpointId}`
          } else {
            nextScopeKey = `uncommitted:${res.value.headCommitOid ?? 'unborn'}`
          }
          const requestedCommentsRev = commentsRevisionRef.current
          const decRes = window.pact.listCodeReviewDecisions
            ? await readDecisionsCoalesced(
                `${startHostKey}:${sessionId}:${nextScopeKey}:${requestedCommentsRev}:${effectiveRefreshNonce}`,
                sessionId,
                nextScopeKey,
              )
            : undefined
          if (
            cancelled ||
            ownerKeyRef.current !== startOwnerKey ||
            hostKeyRef.current !== startHostKey ||
            loadKeyRef.current !== currentLoadKey
          ) {
            return
          }
          // Commit page, cursor, scopeKey, lookup cache, and decisions together after all awaits settle.
          pagingEpochRef.current += 1
          const nextSnapshotId = res.value.snapshotId
          activeSnapshotIdRef.current = nextSnapshotId
          setChangedFiles(res.value.files)
          setTotalChangedCount(Math.max(res.value.fileCount, res.value.files.length))
          setCompleteness(deriveCompleteness(res.value))
          setUnavailableReason(res.value.unavailableReason ?? undefined)
          setPagingState({
            key: currentLoadKey,
            nextPath: res.value.nextPath,
            snapshotId: nextSnapshotId,
          })
          setLoadMoreState({ key: currentLoadKey, loading: false })
          setLookedUpFilesByPath(() =>
            res.value.lookedUpFile
              ? new Map([[res.value.lookedUpFile.path, res.value.lookedUpFile]])
              : new Map(),
          )
          checkedLookupPathsRef.current = {
            key: currentLoadKey,
            paths: new Set([targetPath]),
          }
          setScopeKey(nextScopeKey)
          if (decRes?.ok) {
            setDecisions(decRes.value.decisions)
            if (
              decRes.value.unqueuedDraftCounts &&
              startOwnerKey &&
              requestedCommentsRev === commentsRevisionRef.current
            ) {
              settledDraftCountsKeyRef.current = `${startOwnerKey}:${nextScopeKey}:${requestedCommentsRev}:0`
              setUnqueuedDraftCountsState({
                ownerKey: startOwnerKey,
                commentsRevision: requestedCommentsRev,
                counts: decRes.value.unqueuedDraftCounts,
              })
            }
          } else {
            setDecisions([])
          }
          return
        }
        if (checkedLookupPathsRef.current.key === currentLoadKey) {
          const checked = checkedLookupPathsRef.current.paths
          checked.add(targetPath)
          while (checked.size > MAX_LOOKED_UP_FILES) {
            const oldest = checked.values().next().value
            if (oldest === undefined) break
            checked.delete(oldest)
          }
        }
        if (!res.value.lookedUpFile) return
        const found = res.value.lookedUpFile
        setLookedUpFilesByPath((prev) => {
          if (prev.get(found.path) === found) return prev
          const capped = capLookedUpMap(prev, found)
          if (checkedLookupPathsRef.current.key === currentLoadKey) {
            for (const evictedPath of capped.evicted) {
              checkedLookupPathsRef.current.paths.delete(evictedPath)
            }
          }
          return capped.map
        })
      } catch {
        // Non-fatal; file falls back to normal project file view if snapshot unavailable.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [
    activePath,
    changedError,
    changedFiles,
    changedLoading,
    completeness,
    currentOwnerKey,
    effectiveRefreshNonce,
    effectivelyDisconnected,
    enabled,
    hasMoreChanged,
    hostKey,
    loadKey,
    lookedUpFilesByPath,
    open,
    scope,
    sessionId,
  ])

  const loadMoreChangedInternal = useCallback(async (): Promise<
    readonly WorkspaceFileChange[] | undefined
  > => {
    if (
      !open ||
      !enabled ||
      !sessionId ||
      effectivelyDisconnected ||
      !nextChangedPath ||
      loadingMoreChanged ||
      changedFiles.length >= WORKSPACE_CHANGE_FILES
    ) {
      return undefined
    }
    const epoch = loadEpochRef.current
    const pagingEpoch = pagingEpochRef.current
    const currentLoadKey = loadKey
    const cursor = nextChangedPath
    const snapshotId = activeSnapshotId
    setLoadMoreState({ key: currentLoadKey, loading: true })
    try {
      const res =
        scope === 'uncommitted'
          ? await window.pact.readWorkingTreeDiff?.({
              sessionId,
              afterPath: cursor,
              ...(snapshotId ? { snapshotId } : {}),
            })
          : await window.pact.readSessionDiff?.({
              sessionId,
              target: 'working_tree',
              afterPath: cursor,
              ...(snapshotId ? { snapshotId } : {}),
            })
      if (epoch !== loadEpochRef.current || pagingEpoch !== pagingEpochRef.current) return undefined
      if (!res) {
        setLoadMoreState({ key: currentLoadKey, loading: false })
        return undefined
      }
      if (!res.ok) {
        if (res.error.code === 'CONFLICT' && snapshotId) {
          // Snapshot expired or invalidated: transparently reload Page 1.
          setLoadMoreState({ key: currentLoadKey, loading: false })
          setRefreshNonce((n) => n + 1)
          return undefined
        }
        setLoadMoreState({ key: currentLoadKey, loading: false, error: res.error.message })
        return undefined
      }
      const existingPaths = new Set(changedFiles.map((item) => item.path))
      const appended = res.value.files.filter((item) => !existingPaths.has(item.path))
      setChangedFiles((prev) => {
        const seen = new Set(prev.map((item) => item.path))
        const fresh = res.value.files.filter((item) => !seen.has(item.path))
        return [...prev, ...fresh]
      })
      setTotalChangedCount((prev) => Math.max(prev, res.value.fileCount))
      setCompleteness(deriveCompleteness(res.value))
      setUnavailableReason(res.value.unavailableReason ?? undefined)
      setPagingState({
        key: currentLoadKey,
        nextPath: res.value.nextPath === cursor ? null : res.value.nextPath,
        snapshotId: res.value.snapshotId ?? snapshotId,
      })
      setLoadMoreState({ key: currentLoadKey, loading: false })
      return appended
    } catch (error) {
      if (epoch !== loadEpochRef.current || pagingEpoch !== pagingEpochRef.current) return undefined
      setLoadMoreState({
        key: currentLoadKey,
        loading: false,
        error:
          error instanceof Error
            ? error.message
            : scope === 'uncommitted'
              ? t('changes.uncommitted.load_more_error')
              : t('changes.session.load_more_error'),
      })
      return undefined
    }
  }, [
    activeSnapshotId,
    changedFiles,
    effectivelyDisconnected,
    enabled,
    loadKey,
    loadingMoreChanged,
    nextChangedPath,
    open,
    scope,
    sessionId,
    t,
  ])

  const loadMoreChanged = useCallback(async (): Promise<void> => {
    await loadMoreChangedInternal()
  }, [loadMoreChangedInternal])

  const decisionsByFile = useMemo(() => {
    const map = new Map<string, Map<string, WorkspaceReviewDecision>>()
    for (const item of decisions) {
      let fileMap = map.get(item.filePath)
      if (!fileMap) {
        fileMap = new Map()
        map.set(item.filePath, fileMap)
      }
      fileMap.set(item.hunkKey, item)
    }
    return map
  }, [decisions])

  const isFileReviewedByDecisions = useCallback(
    (file: WorkspaceFileChange): boolean => {
      const fileMap = decisionsByFile.get(file.path)
      const fileMarker = fileMap?.get('__file__')
      if (!fileMarker || fileMarker.decision !== 'accepted') return false
      // Strict version match (B10): null never acts as a wildcard for recreated/changed files.
      if (fileMarker.baseHash !== file.before.hash || fileMarker.modifiedHash !== file.after.hash) {
        return false
      }
      if (fileMap) {
        for (const entry of fileMap.values()) {
          if (entry.hunkKey !== '__file__' && entry.decision === 'pending') return false
        }
      }
      return true
    },
    [decisionsByFile],
  )

  const reviewedFilePaths = useMemo(() => {
    const reviewed = new Set<string>()
    const allKnown = [...changedFiles, ...lookedUpFilesByPath.values()]
    for (const file of allKnown) {
      if (isFileReviewedByDecisions(file)) {
        reviewed.add(file.path)
      }
    }
    return reviewed
  }, [changedFiles, isFileReviewedByDecisions, lookedUpFilesByPath])

  const advanceAfterAccept = useCallback(
    async (acceptedPath: string): Promise<void> => {
      const startNavNonce = navNonceRef.current
      const startIdx = changedFiles.findIndex((file) => file.path === acceptedPath)
      const isCandidate = (file: WorkspaceFileChange): boolean =>
        file.path !== acceptedPath && !isFileReviewedByDecisions(file)

      // 1. Sequential forward search from current index.
      if (startIdx >= 0) {
        for (let i = startIdx + 1; i < changedFiles.length; i += 1) {
          const candidate = changedFiles[i]!
          if (isCandidate(candidate)) {
            openFile(candidate.path, { pin: false, transient: false })
            return
          }
        }
      }

      // 2. If more pages exist, load the next page and select its first unreviewed file if user hasn't navigated away.
      if (hasMoreChanged) {
        const appended = await loadMoreChangedInternal()
        if (navNonceRef.current !== startNavNonce) return
        const nextFromNewPage = appended?.find(isCandidate)
        if (nextFromNewPage) {
          openFile(nextFromNewPage.path, { pin: false, transient: false })
          return
        }
      }

      // 3. Wrap around to any earlier unreviewed file before `startIdx`.
      if (navNonceRef.current !== startNavNonce) return
      const wrapCandidate = changedFiles.find(isCandidate)
      if (wrapCandidate) {
        openFile(wrapCandidate.path, { pin: false, transient: false })
        return
      }

      // 4. Only claim all_reviewed when diff list is provably complete, loaded cleanly, and covers total count (B9).
      if (
        completeness === 'complete' &&
        !hasMoreChanged &&
        !changedError &&
        changedFiles.length >= totalChangedCount
      ) {
        onToast(t('code_review.toast.all_reviewed'))
      } else if (completeness === 'truncated') {
        onToast(
          t('code_review.toast.page_limit_reviewed', {
            count: Math.max(totalChangedCount, changedFiles.length),
          }),
        )
      }
    },
    [
      changedError,
      changedFiles,
      completeness,
      hasMoreChanged,
      isFileReviewedByDecisions,
      loadMoreChangedInternal,
      onToast,
      openFile,
      t,
      totalChangedCount,
    ],
  )

  const pinTab = useCallback((path: string, pinned?: boolean) => {
    setOpenTabs((prev) =>
      prev.map((tab) => {
        if (tab.path !== path) return tab
        const nextPinned = pinned ?? !tab.pinned
        return {
          ...tab,
          pinned: nextPinned,
          ...(nextPinned ? { transient: undefined } : {}),
        }
      }),
    )
  }, [])

  const closeTab = useCallback(
    (path: string) => {
      navNonceRef.current += 1
      setPendingOverlapReject((prev) => (prev?.request.path === path ? undefined : prev))
      setOpenTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.path === path)
        if (idx < 0) return prev
        const next = prev.filter((tab) => tab.path !== path)
        if (activePath === path) {
          const fallback = next[Math.min(idx, next.length - 1)]?.path
          setActivePath(fallback)
          setActiveLocation(undefined)
        }
        return next
      })
    },
    [activePath],
  )

  const closeOtherTabs = useCallback((path: string) => {
    navNonceRef.current += 1
    setPendingOverlapReject((prev) => (prev?.request.path === path ? prev : undefined))
    setOpenTabs((prev) => prev.filter((tab) => tab.path === path))
    setActivePath(path)
    setActiveLocation(undefined)
  }, [])

  const closeTabsToRight = useCallback(
    (path: string) => {
      navNonceRef.current += 1
      setOpenTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.path === path)
        if (idx < 0) return prev
        const next = prev.slice(0, idx + 1)
        if (activePath && !next.some((tab) => tab.path === activePath)) {
          setActivePath(path)
          setActiveLocation(undefined)
        }
        return next
      })
    },
    [activePath],
  )

  const recordNavigationOrigin = useCallback((origin: CodeReviewNavigationOriginInput) => {
    const line = Math.max(1, Math.trunc(origin.line))
    const column = origin.column !== undefined ? Math.max(1, Math.trunc(origin.column)) : undefined
    setHistoryState((prev) => {
      const sliced = prev.entries.slice(0, prev.index + 1)
      const current = sliced.at(-1)
      if (origin.kind === 'workspace') {
        const normalizedPath = origin.path?.replace(/^\/+/u, '')
        if (!normalizedPath) return prev
        if (current && current.kind !== 'dependency' && current.path === normalizedPath) {
          if (current.line === undefined || Math.abs(current.line - line) < 10) {
            const updated: CodeReviewNavigationEntry = {
              ...current,
              kind: 'workspace',
              line,
              ...(column !== undefined ? { column } : {}),
            }
            const entries = [...sliced.slice(0, -1), updated]
            const nextState = { entries, index: entries.length - 1 }
            historyStateRef.current = nextState
            return nextState
          }
          const appended: CodeReviewNavigationEntry = {
            kind: 'workspace',
            path: normalizedPath,
            line,
            ...(column !== undefined ? { column } : {}),
            nonce: ++navNonceRef.current,
          }
          const combined = [...sliced, appended]
          const trimmed =
            combined.length > MAX_HISTORY_ITEMS
              ? combined.slice(combined.length - MAX_HISTORY_ITEMS)
              : combined
          const nextState = { entries: trimmed, index: trimmed.length - 1 }
          historyStateRef.current = nextState
          return nextState
        }
        if (!current) {
          const seeded: CodeReviewNavigationEntry = {
            kind: 'workspace',
            path: normalizedPath,
            line,
            ...(column !== undefined ? { column } : {}),
            nonce: ++navNonceRef.current,
          }
          const nextState = { entries: [seeded], index: 0 }
          historyStateRef.current = nextState
          return nextState
        }
        return prev
      }
      if (origin.kind === 'dependency' && origin.tabId) {
        if (current && current.kind === 'dependency' && current.tabId === origin.tabId) {
          if (current.line === undefined || Math.abs(current.line - line) < 10) {
            const updated: CodeReviewNavigationEntry = {
              ...current,
              line,
              ...(column !== undefined ? { column } : {}),
            }
            const entries = [...sliced.slice(0, -1), updated]
            const nextState = { entries, index: entries.length - 1 }
            historyStateRef.current = nextState
            return nextState
          }
          const appended: CodeReviewNavigationEntry = {
            ...current,
            line,
            ...(column !== undefined ? { column } : {}),
            nonce: ++navNonceRef.current,
          }
          const combined = [...sliced, appended]
          const trimmed =
            combined.length > MAX_HISTORY_ITEMS
              ? combined.slice(combined.length - MAX_HISTORY_ITEMS)
              : combined
          const nextState = { entries: trimmed, index: trimmed.length - 1 }
          historyStateRef.current = nextState
          return nextState
        }
      }
      return prev
    })
  }, [])

  const pushNavigationEntry = useCallback((input: CodeReviewNavigationTargetInput) => {
    const nonce = ++navNonceRef.current
    setHistoryState((prev) => {
      const sliced = prev.entries.slice(0, prev.index + 1)
      const entry: CodeReviewNavigationEntry =
        input.kind === 'dependency'
          ? {
              kind: 'dependency',
              tabId: input.tabId,
              targetId: input.targetId,
              displayName: input.displayName,
              packageLabel: input.packageLabel,
              languageId: input.languageId,
              ...(input.line !== undefined ? { line: input.line } : {}),
              ...(input.column !== undefined ? { column: input.column } : {}),
              nonce,
            }
          : {
              kind: 'workspace',
              path: input.path.replace(/^\/+/u, ''),
              ...(input.line !== undefined ? { line: input.line } : {}),
              ...(input.column !== undefined ? { column: input.column } : {}),
              nonce,
            }
      const last = sliced.at(-1)
      const sameAsLast =
        last &&
        (entry.kind === 'dependency'
          ? last.kind === 'dependency' && last.tabId === entry.tabId && last.line === entry.line
          : last.kind !== 'dependency' && last.path === entry.path && last.line === entry.line)
      if (sameAsLast) {
        const nextState = { entries: sliced, index: sliced.length - 1 }
        historyStateRef.current = nextState
        return nextState
      }
      const combined = [...sliced, entry]
      const trimmed =
        combined.length > MAX_HISTORY_ITEMS
          ? combined.slice(combined.length - MAX_HISTORY_ITEMS)
          : combined
      const nextState = { entries: trimmed, index: trimmed.length - 1 }
      historyStateRef.current = nextState
      return nextState
    })
  }, [])

  const goBack = useCallback((): CodeReviewNavigationEntry | undefined => {
    const current = historyStateRef.current
    if (current.index <= 0) return undefined
    const nextIdx = current.index - 1
    const entry = current.entries[nextIdx]
    if (!entry) return undefined
    const nextState = { ...current, index: nextIdx }
    historyStateRef.current = nextState
    setHistoryState(nextState)
    if (entry.kind !== 'dependency') {
      openFile(entry.path, {
        line: entry.line,
        column: entry.column,
        pushHistory: false,
      })
    }
    return entry
  }, [openFile])

  const goForward = useCallback((): CodeReviewNavigationEntry | undefined => {
    const current = historyStateRef.current
    if (current.index < 0 || current.index >= current.entries.length - 1) return undefined
    const nextIdx = current.index + 1
    const entry = current.entries[nextIdx]
    if (!entry) return undefined
    const nextState = { ...current, index: nextIdx }
    historyStateRef.current = nextState
    setHistoryState(nextState)
    if (entry.kind !== 'dependency') {
      openFile(entry.path, {
        line: entry.line,
        column: entry.column,
        pushHistory: false,
      })
    }
    return entry
  }, [openFile])

  const setHunkDecision = useCallback(
    async (input: {
      filePath: string
      hunkKeys: readonly string[]
      decision: 'accepted' | 'rejected' | 'pending'
      baseHash: string | null
      modifiedHash: string | null
    }): Promise<boolean> => {
      if (effectivelyDisconnected) {
        onNotice(t('code_review.feedback.blocked_disconnected'))
        return false
      }
      if (!sessionId || !scopeKey || !currentOwnerKey || !window.pact.setCodeReviewDecision) {
        return false
      }
      const startHostKey = hostKey
      const startOwnerKey = currentOwnerKey
      const identityAtStart = activeIdentityRef.current
      const epochAtStart = loadEpochRef.current
      const res = await window.pact.setCodeReviewDecision({
        sessionId,
        scopeKey,
        filePath: input.filePath,
        hunkKeys: [...input.hunkKeys],
        decision: input.decision,
        baseHash: input.baseHash,
        modifiedHash: input.modifiedHash,
      })
      if (hostKeyRef.current !== startHostKey || ownerKeyRef.current !== startOwnerKey) {
        return false
      }
      if (!res.ok) {
        if (res.error.code === 'UNCERTAIN') {
          if (!remoteDisconnectedRef.current) setRefreshNonce((n) => n + 1)
          onNotice(res.error.message)
          return false
        }
        if (identityAtStart === activeIdentityRef.current) {
          onNotice(res.error.message)
        }
        return false
      }
      if (identityAtStart !== activeIdentityRef.current || epochAtStart !== loadEpochRef.current) {
        return false
      }
      setDecisions((prev) => [
        ...prev.filter((item) => item.filePath !== input.filePath),
        ...res.value.decisions,
      ])
      return true
    },
    [currentOwnerKey, effectivelyDisconnected, hostKey, onNotice, scopeKey, sessionId, t],
  )

  const rejectChange = async (request: WorkspaceHunkRejectInput): Promise<boolean> => {
    if (effectivelyDisconnected) {
      onNotice(t('code_review.feedback.blocked_disconnected'))
      return false
    }
    if (!currentOwnerKey || !window.pact.rejectWorkspaceHunk || rejecting) return false
    const startHostKey = hostKey
    const startProjectId = projectId
    const startWorktreeId = worktreeId
    const startOwnerKey = currentOwnerKey
    const identityAtStart = activeIdentityRef.current
    const epochAtStart = loadEpochRef.current
    const navNonceAtStart = navNonceRef.current
    const opId = ++rejectOpIdRef.current
    setRejecting(true)
    try {
      const res = await window.pact.rejectWorkspaceHunk(request)
      // Broadcast committed or uncertain disk mutation BEFORE UI-epoch guards so exiting Code Lens
      // while reject is in flight never drops L2/L3 physical-workspace invalidation.
      if (
        startProjectId &&
        ((res.ok && res.value.status === 'applied') || (!res.ok && res.error.code === 'UNCERTAIN'))
      ) {
        onWorkspaceMutatedRef.current?.(
          warmPhysicalWorkspaceKey(startHostKey, startProjectId, startWorktreeId),
        )
      }
      if (hostKeyRef.current !== startHostKey || ownerKeyRef.current !== startOwnerKey) {
        return false
      }
      if (!res.ok) {
        if (res.error.code === 'UNCERTAIN') {
          setPendingOverlapReject((prev) =>
            prev?.request.path === request.path ? undefined : prev,
          )
          if (!remoteDisconnectedRef.current) {
            setRefreshNonce((n) => n + 1)
            setFilesRefreshNonce((n) => n + 1)
            onRefreshConversation?.()
          }
          onNotice(res.error.message)
          return false
        }
        if (identityAtStart === activeIdentityRef.current) {
          onNotice(res.error.message)
        }
        return false
      }
      if (identityAtStart !== activeIdentityRef.current || epochAtStart !== loadEpochRef.current) {
        return false
      }
      if (res.value.status === 'confirm_comment_discard') {
        // Only display overlap confirmation modal if the user is still viewing the same navigation target.
        if (navNonceRef.current === navNonceAtStart) {
          setPendingOverlapReject({
            request,
            commentsRevision: res.value.commentsRevision,
            comments: res.value.overlappingComments,
          })
        }
        return false
      }
      setPendingOverlapReject(undefined)
      if (res.value.status === 'applied' && res.value.newLiveSha256 === null) {
        setOpenTabs((prev) => {
          const idx = prev.findIndex((tab) => tab.path === request.path)
          if (idx < 0) return prev
          const next = prev.filter((tab) => tab.path !== request.path)
          if (navNonceRef.current === navNonceAtStart) {
            setActivePath((current) =>
              current === request.path ? next[Math.min(idx, next.length - 1)]?.path : current,
            )
          }
          return next
        })
      }
      setRefreshNonce((n) => n + 1)
      setFilesRefreshNonce((n) => n + 1)
      return true
    } finally {
      if (rejectOpIdRef.current === opId) setRejecting(false)
    }
  }

  const confirmOverlapReject = async (): Promise<boolean> => {
    if (!visiblePendingOverlapReject) return false
    const withDiscard: WorkspaceHunkRejectInput = {
      ...visiblePendingOverlapReject.request,
      expectedCommentsRevision: visiblePendingOverlapReject.commentsRevision,
      discardOverlappingDraftCommentIds: visiblePendingOverlapReject.comments.map((c) => c.id),
    }
    return await rejectChange(withDiscard)
  }

  const cancelOverlapReject = useCallback((): void => {
    setPendingOverlapReject(undefined)
  }, [])

  const unqueuedDraftCounts =
    unqueuedDraftCountsState &&
    currentOwnerKey &&
    unqueuedDraftCountsState.ownerKey === currentOwnerKey &&
    unqueuedDraftCountsState.commentsRevision === commentsRevision
      ? unqueuedDraftCountsState.counts
      : undefined

  const sendReviewFeedback = async (input: {
    note: string
    route?: ConversationMessageRoute | undefined
  }): Promise<boolean> => {
    if (effectivelyDisconnected) {
      onNotice(t('code_review.feedback.blocked_disconnected'))
      return false
    }
    if (!sessionId || !currentOwnerKey || sendingFeedback) return false
    const trimmedNote = input.note.trim()
    const totalDrafts = unqueuedDraftCounts?.total ?? draftComments.length
    if (totalDrafts === 0 && trimmedNote.length === 0) return false
    const startOwnerKey = currentOwnerKey
    const startHostKey = hostKey
    const opId = ++feedbackOpIdRef.current
    setSendingFeedback(true)
    try {
      const res = await window.pact.sendConversationMessage({
        sessionId,
        clientMessageId: crypto.randomUUID(),
        content: trimmedNote,
        ...(input.route ? { route: input.route } : {}),
        commentIds: draftComments.map((c) => c.id),
        expectedCommentsRevision: commentsRevision,
        freezeDrafts: true,
      })
      if (hostKeyRef.current !== startHostKey || ownerKeyRef.current !== startOwnerKey) {
        return false
      }
      if (!res.ok) {
        if (res.error.code === 'UNCERTAIN') {
          if (!remoteDisconnectedRef.current) {
            setRefreshNonce((n) => n + 1)
            onRefreshConversation?.()
          }
        }
        onNotice(res.error.message)
        return false
      }
      onCacheConversationPatch?.(res.value)
      setUnqueuedDraftCountsState(undefined)
      onToast(t('code_review.feedback.sent_toast'))
      return true
    } finally {
      if (feedbackOpIdRef.current === opId) setSendingFeedback(false)
    }
  }

  return {
    open,
    scope,
    scopeKey: isDirectoryProject ? undefined : scopeKey,
    noBaselineFallback: isDirectoryProject ? false : noBaselineFallback,
    changedFiles: isDirectoryProject ? EMPTY_CHANGED_FILES : changedFiles,
    lookedUpFilesByPath,
    completeness: isDirectoryProject ? 'complete' : completeness,
    unavailableReason: isDirectoryProject ? undefined : unavailableReason,
    unqueuedDraftCounts,
    totalChangedCount: isDirectoryProject ? 0 : Math.max(totalChangedCount, changedFiles.length),
    hasMoreChanged,
    loadingMoreChanged,
    loadMoreChangedError,
    changedLoading,
    changedError,
    loadMoreChanged,
    advanceAfterAccept,
    decisionsByFile,
    reviewedFilePaths,
    activePath,
    activeLocation,
    openPaths: openTabs,
    canGoBack: historyState.index > 0,
    canGoForward: historyState.index >= 0 && historyState.index < historyState.entries.length - 1,
    refreshNonce: effectiveRefreshNonce,
    filesRefreshNonce: effectiveFilesRefreshNonce,
    evictWarmState,
    rejecting,
    sendingFeedback,
    remoteDisconnected: effectivelyDisconnected,
    pendingOverlapReject: visiblePendingOverlapReject,
    openWorkbench,
    closeWorkbench,
    setScope,
    refresh,
    openFile,
    pinTab,
    closeTab,
    closeOtherTabs,
    closeTabsToRight,
    recordNavigationOrigin,
    pushNavigationEntry,
    goBack,
    goForward,
    setHunkDecision,
    rejectChange,
    confirmOverlapReject,
    cancelOverlapReject,
    sendReviewFeedback,
  }
}

export * from './code-review-preview-cache'
