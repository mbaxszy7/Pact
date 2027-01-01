import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  FolderOpen,
  FolderRoot,
  Search,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_QUERY_MAX_CHARS,
  type ProjectDirectoryEntry,
  type WorkspaceFileChange,
  type WorkspaceFileSearchHit,
  type WorkspaceTextSearchHit,
} from '@pact/contracts'

import {
  warmExplorerCacheKey,
  warmPhysicalWorkspaceKey,
  type FrozenDirNodeState,
  type WarmExplorerRailTab,
  type WarmExplorerSnapshot,
  type WarmExplorerTreeStore,
} from '../../app/code-review-warm-cache'
import { useI18n } from '../../i18n/LocaleProvider'
import { FILE_KIND_BADGE, splitFilePath } from '../project-file/workspace-changes-helpers'
import { ScrollArea } from '../ui/ScrollArea'

export interface CodeReviewExplorerRailProps {
  readonly hostKey?: string | undefined
  readonly sessionId: string
  readonly leaseId?: string | undefined
  readonly projectId: string
  readonly worktreeId?: string | undefined
  readonly workspaceGeneration?: number | undefined
  readonly workspaceChangeDigest?: string | undefined
  readonly recoveryGeneration?: number | undefined
  readonly warmExplorerStore?: WarmExplorerTreeStore | undefined
  readonly scopeRootLabel: string | undefined
  readonly changedFiles: readonly WorkspaceFileChange[]
  readonly totalChangedCount?: number | undefined
  readonly hasMoreChanged?: boolean | undefined
  readonly loadingMoreChanged?: boolean | undefined
  readonly loadMoreChangedError?: string | undefined
  readonly changedError?: string | undefined
  readonly changedLoading: boolean
  readonly refreshNonce?: number | undefined
  readonly reviewedFilePaths: ReadonlySet<string>
  readonly activePath: string | undefined
  readonly commentCountByPath: ReadonlyMap<string, number>
  readonly exploreOnly?: boolean | undefined
  readonly searchFocusNonce?: number | undefined
  readonly trailStepNumbersByPath?: ReadonlyMap<string, readonly number[]> | undefined
  readonly onSelectChangedFile: (path: string) => void
  readonly onSelectProjectFile: (
    path: string,
    pin: boolean,
    location?: {
      readonly line?: number | undefined
      readonly column?: number | undefined
      readonly endColumn?: number | undefined
    },
  ) => void
  readonly onLoadMoreChanged?: (() => void) | undefined
  readonly onRetryChanged?: (() => void) | undefined
}

interface DirNodeState {
  readonly entries: readonly ProjectDirectoryEntry[]
  readonly loading: boolean
  readonly nextCursor: string | null
  readonly error?: string | undefined
  readonly loadedPages?: number | undefined
  readonly stale?: boolean | undefined
  readonly version?: number | undefined
}

interface FetchDirectoryPagesResult {
  readonly entries: ProjectDirectoryEntry[] | undefined
  readonly nextCursor: string | null
  readonly scopeRootLabel: string | undefined
  readonly loadedPages: number
  readonly complete: boolean
  readonly notFound: boolean
  readonly error: string | undefined
}

async function fetchDirectoryPages(input: {
  readonly sessionId: string
  readonly relativePath: string
  readonly includeIgnored: boolean
  readonly targetPages: number
  readonly isCancelled: () => boolean
  readonly unavailableMessage: string
}): Promise<FetchDirectoryPagesResult> {
  const pagesWanted = Math.max(1, input.targetPages)
  let cursor: string | undefined
  let pageCount = 0
  const collected: ProjectDirectoryEntry[] = []
  const seenPaths = new Set<string>()
  let lastCursor: string | null = null
  let rootLabel: string | undefined
  let failedError: string | undefined
  let notFound = false

  try {
    while (pageCount < pagesWanted) {
      if (input.isCancelled()) {
        return {
          entries: undefined,
          nextCursor: null,
          scopeRootLabel: undefined,
          loadedPages: 1,
          complete: false,
          notFound: false,
          error: undefined,
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- Deliberately serialized to respect Utility's bounded directory-worker concurrency cap.
      const result = await window.pact.listProjectDirectory?.({
        sessionId: input.sessionId,
        relativePath: input.relativePath,
        includeIgnored: input.includeIgnored,
        ...(cursor ? { cursor } : {}),
      })
      if (!result) {
        failedError = input.unavailableMessage
        break
      }
      if (!result.ok) {
        notFound = result.error.code === 'NOT_FOUND'
        failedError = result.error.message
        break
      }
      pageCount += 1
      if (input.relativePath === '' && pageCount === 1) {
        rootLabel = result.value.scopeRootLabel
      }
      for (const entry of result.value.entries) {
        if (seenPaths.has(entry.relativePath)) continue
        seenPaths.add(entry.relativePath)
        collected.push(entry)
      }
      lastCursor = result.value.nextCursor
      if (!lastCursor) break
      cursor = lastCursor
    }
  } catch (error) {
    failedError = error instanceof Error ? error.message : input.unavailableMessage
  }

  const complete =
    !failedError && pageCount > 0 && (pageCount >= pagesWanted || lastCursor === null)
  return {
    entries: complete ? collected : undefined,
    nextCursor: complete ? lastCursor : null,
    scopeRootLabel: rootLabel,
    loadedPages: Math.max(1, pageCount),
    complete,
    notFound,
    error: failedError,
  }
}

function parentDirectoryOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/')
  return idx < 0 ? '' : relPath.slice(0, idx)
}

function directoryEntryEqual(a: ProjectDirectoryEntry, b: ProjectDirectoryEntry): boolean {
  return (
    a.relativePath === b.relativePath &&
    a.name === b.name &&
    a.kind === b.kind &&
    a.ignored === b.ignored &&
    a.size === b.size
  )
}

function dirNodeContentEqual(a: DirNodeState | undefined, b: DirNodeState): boolean {
  if (!a) return false
  if (
    a.loading !== b.loading ||
    a.nextCursor !== b.nextCursor ||
    a.error !== b.error ||
    Boolean(a.stale) !== Boolean(b.stale) ||
    (a.loadedPages ?? 1) !== (b.loadedPages ?? 1) ||
    (a.version ?? 0) !== (b.version ?? 0) ||
    a.entries.length !== b.entries.length
  ) {
    return false
  }
  for (let i = 0; i < a.entries.length; i += 1) {
    if (!directoryEntryEqual(a.entries[i]!, b.entries[i]!)) return false
  }
  return true
}

function dirNodeMapsEqual(
  a: ReadonlyMap<string, DirNodeState>,
  b: ReadonlyMap<string, DirNodeState>,
): boolean {
  if (a.size !== b.size) return false
  for (const [key, node] of a) {
    const other = b.get(key)
    if (!other || !dirNodeContentEqual(node, other)) return false
  }
  return true
}

function hydrateFrozenDirNodes(
  frozen: ReadonlyMap<string, FrozenDirNodeState>,
): Map<string, DirNodeState> {
  const hydrated = new Map<string, DirNodeState>()
  for (const [dir, node] of frozen) {
    hydrated.set(dir, {
      entries: node.entries,
      loading: false,
      nextCursor: node.nextCursor,
      ...(node.error !== undefined ? { error: node.error } : {}),
      loadedPages: node.loadedPages ?? Math.max(1, Math.ceil(node.entries.length / 500)),
      ...(node.stale ? { stale: true } : {}),
      version: 0,
    })
  }
  return hydrated
}

function toFrozenDirNodes(
  nodes: ReadonlyMap<string, DirNodeState>,
): Map<string, FrozenDirNodeState> {
  const frozen = new Map<string, FrozenDirNodeState>()
  for (const [dir, node] of nodes) {
    if (node.loading && node.entries.length === 0 && !node.error) continue
    frozen.set(dir, {
      entries: node.entries,
      nextCursor: node.nextCursor,
      ...(node.error !== undefined ? { error: node.error } : {}),
      ...(node.loadedPages !== undefined ? { loadedPages: node.loadedPages } : {}),
      ...(node.stale ? { stale: true } : {}),
    })
  }
  return frozen
}

export interface HighlightedSearchPreview {
  readonly before: string
  readonly match: string
  readonly after: string
}

const SEARCH_PREVIEW_PREFIX_LIMIT = 14
const SEARCH_PREVIEW_PREFIX_KEEP = 12
const RIPGREP_PREVIEW_BACKTRACK = 160

/**
 * Slices a `WorkspaceTextSearchHit.previewLine` into `[before, match, after]` segments using the
 * ripgrep 160-char slice window offset, trimming leading indentation and windowing long prefixes
 * so the highlighted match remains visible inside a narrow Explorer rail.
 */
export function buildHighlightedSearchPreview(
  previewLine: string,
  startCharacter: number,
  endCharacter: number,
  query: string,
  caseSensitive = false,
): HighlightedSearchPreview {
  const line = previewLine.replace(/[\r\n]+$/u, '')
  const matchLen = Math.max(0, endCharacter - startCharacter)
  let matchStart = Math.min(Math.max(0, startCharacter), RIPGREP_PREVIEW_BACKTRACK)
  let matchEnd = matchStart + matchLen

  const hasValidRange = matchLen > 0 && matchStart >= 0 && matchEnd <= line.length
  const sliceMatchesQuery =
    hasValidRange &&
    (!query ||
      (caseSensitive
        ? line.slice(matchStart, matchEnd) === query
        : line.slice(matchStart, matchEnd).toLowerCase() === query.toLowerCase()))

  if (!sliceMatchesQuery) {
    if (query) {
      const idx = caseSensitive
        ? line.indexOf(query)
        : line.toLowerCase().indexOf(query.toLowerCase())
      if (idx >= 0) {
        matchStart = idx
        matchEnd = idx + query.length
      } else if (!hasValidRange) {
        return { before: line.trim(), match: '', after: '' }
      }
    } else if (!hasValidRange) {
      return { before: line.trim(), match: '', after: '' }
    }
  }

  let before = line.slice(0, matchStart).replace(/^\s+/u, '')
  const match = line.slice(matchStart, matchEnd)
  const after = line.slice(matchEnd).trimEnd()
  if (before.length > SEARCH_PREVIEW_PREFIX_LIMIT) {
    before = `…${before.slice(-SEARCH_PREVIEW_PREFIX_KEEP).trimStart()}`
  }
  return { before, match, after }
}

const MAX_CACHED_DIR_ENTRIES = 4_000
const MAX_ANCESTOR_EXPAND_DEPTH = 32
const MAX_REFRESHED_EXPANDED_DIRS = 24

function ancestorDirectoriesOf(filePath: string): string[] {
  const parts = filePath.split('/').filter(Boolean)
  if (parts.length <= 1) return ['']
  const dirs = ['']
  const limit = Math.min(parts.length - 1, MAX_ANCESTOR_EXPAND_DEPTH)
  let prefix = ''
  for (let i = 0; i < limit; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]!}` : parts[i]!
    dirs.push(prefix)
  }
  return dirs
}

function pruneCollapsedDirNodes(
  map: Map<string, DirNodeState>,
  expandedDirs: ReadonlySet<string>,
): Map<string, DirNodeState> {
  let totalEntries = 0
  for (const node of map.values()) totalEntries += node.entries.length
  if (totalEntries <= MAX_CACHED_DIR_ENTRIES) return map
  for (const [key, node] of map) {
    if (key === '' || expandedDirs.has(key)) continue
    map.delete(key)
    totalEntries -= node.entries.length
    if (totalEntries <= MAX_CACHED_DIR_ENTRIES) break
  }
  return map
}

function compactDirectoryLabel(directory: string): string {
  if (!directory) return ''
  const clean = directory.endsWith('/') ? directory.slice(0, -1) : directory
  if (clean.length <= 32) return clean
  const parts = clean.split('/').filter(Boolean)
  if (parts.length <= 2) return clean
  return `${parts[0]}/…/${parts.slice(-2).join('/')}`
}

export function CodeReviewExplorerRail({
  hostKey = 'local',
  sessionId,
  leaseId,
  projectId,
  worktreeId,
  workspaceGeneration,
  workspaceChangeDigest = '',
  recoveryGeneration = 0,
  warmExplorerStore,
  scopeRootLabel,
  changedFiles,
  totalChangedCount,
  hasMoreChanged = false,
  loadingMoreChanged = false,
  loadMoreChangedError,
  changedError,
  changedLoading,
  refreshNonce = 0,
  reviewedFilePaths,
  activePath,
  commentCountByPath,
  exploreOnly = false,
  searchFocusNonce = 0,
  trailStepNumbersByPath,
  onSelectChangedFile,
  onSelectProjectFile,
  onLoadMoreChanged,
  onRetryChanged,
}: CodeReviewExplorerRailProps): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const explorerCacheKey = warmExplorerCacheKey(hostKey, projectId, sessionId, worktreeId)
  const physicalWorkspaceKey = warmPhysicalWorkspaceKey(hostKey, projectId, worktreeId)
  const [workspaceMutationTick, setWorkspaceMutationTick] = useState(0)
  const [initialCached] = useState<WarmExplorerSnapshot | null>(
    () =>
      warmExplorerStore?.get(explorerCacheKey, {
        identity: { hostKey, projectId, sessionId, worktreeId, workspaceGeneration },
        workspaceChangeDigest,
        recoveryGeneration,
      }) ?? null,
  )

  const hasAnyChanged = Math.max(totalChangedCount ?? changedFiles.length, changedFiles.length) > 0
  const [railTab, setRailTab] = useState<WarmExplorerRailTab>(() =>
    initialCached
      ? initialCached.railTab
      : exploreOnly || (!changedLoading && !changedError && !hasAnyChanged)
        ? 'files'
        : 'changed',
  )
  const [userChoseTab, setUserChoseTab] = useState(() => initialCached?.userChoseTab ?? false)
  const [selectedSearchHitKey, setSelectedSearchHitKey] = useState<string | undefined>(undefined)
  const [filesEverOpened, setFilesEverOpened] = useState(() =>
    initialCached
      ? initialCached.filesEverOpened
      : exploreOnly || (!changedLoading && !changedError && !hasAnyChanged),
  )
  const [handledSearchFocusNonce, setHandledSearchFocusNonce] = useState(searchFocusNonce)
  if (searchFocusNonce > 0 && searchFocusNonce !== handledSearchFocusNonce) {
    setHandledSearchFocusNonce(searchFocusNonce)
    setUserChoseTab(true)
    setRailTab('search')
  }
  const autoFilesTab =
    !userChoseTab && !changedLoading && !changedError && !hasAnyChanged && railTab === 'changed'
  if (autoFilesTab) {
    // Commit auto-selected Files tab into stable state so subsequent Diff refreshes (e.g. window focus)
    // setting `changedLoading = true` never flash back to the Changed loading placeholder.
    setRailTab('files')
    setFilesEverOpened(true)
  }
  const effectiveRailTab: WarmExplorerRailTab =
    (exploreOnly && railTab === 'changed') || autoFilesTab ? 'files' : railTab
  const effectiveFilesEverOpened = filesEverOpened || effectiveRailTab === 'files'
  const [filterQuery, setFilterQuery] = useState(() => initialCached?.filterQuery ?? '')
  const [textQuery, setTextQuery] = useState('')
  const [textCaseSensitive, setTextCaseSensitive] = useState(false)
  const [textWholeWord, setTextWholeWord] = useState(false)
  const [textSearchState, setTextSearchState] = useState<
    | {
        readonly key: string
        readonly hits: readonly WorkspaceTextSearchHit[]
        readonly truncated: boolean
        readonly error: boolean
      }
    | undefined
  >(undefined)
  const textSearchInputRef = useRef<HTMLInputElement>(null)
  const textSearchSeqRef = useRef(0)
  const textSearchOpRef = useRef<string | undefined>(undefined)

  // Cmd/Ctrl+Shift+F focuses the Explorer Search input
  useEffect(() => {
    if (searchFocusNonce <= 0) return undefined
    const frameId = window.requestAnimationFrame(() => {
      textSearchInputRef.current?.focus()
      textSearchInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [searchFocusNonce])

  const trimmedTextQuery = textQuery.trim()
  const textSearchKey = `${sessionId}:${trimmedTextQuery}:${textCaseSensitive ? '1' : '0'}:${textWholeWord ? '1' : '0'}`
  useEffect(() => {
    if (effectiveRailTab !== 'search' || !trimmedTextQuery) return undefined
    const seq = ++textSearchSeqRef.current
    const prevOp = textSearchOpRef.current
    if (prevOp) {
      void window.pact
        .cancelCodeIntelligenceRequest?.({ sessionId, leaseId, operationId: prevOp })
        .catch(() => undefined)
      textSearchOpRef.current = undefined
    }
    const timer = window.setTimeout(() => {
      const operationId = `rg-${Date.now().toString(36)}-${seq}`
      textSearchOpRef.current = operationId
      void (async () => {
        try {
          const res = await window.pact.searchWorkspaceText?.({
            sessionId,
            ...(leaseId ? { leaseId } : {}),
            operationId,
            query: trimmedTextQuery,
            caseSensitive: textCaseSensitive,
            wholeWord: textWholeWord,
          })
          if (seq !== textSearchSeqRef.current) return
          if (res?.ok) {
            setTextSearchState({
              key: textSearchKey,
              hits: res.value.hits,
              truncated: res.value.truncated,
              error: false,
            })
          } else {
            setTextSearchState({ key: textSearchKey, hits: [], truncated: false, error: true })
          }
        } catch {
          if (seq === textSearchSeqRef.current) {
            setTextSearchState({ key: textSearchKey, hits: [], truncated: false, error: true })
          }
        } finally {
          if (textSearchOpRef.current === operationId) textSearchOpRef.current = undefined
        }
      })()
    }, 180)
    return () => {
      window.clearTimeout(timer)
      const inFlight = textSearchOpRef.current
      if (inFlight) {
        void window.pact
          .cancelCodeIntelligenceRequest?.({ sessionId, leaseId, operationId: inFlight })
          .catch(() => undefined)
        textSearchOpRef.current = undefined
      }
    }
  }, [
    effectiveRailTab,
    leaseId,
    sessionId,
    textCaseSensitive,
    textSearchKey,
    textWholeWord,
    trimmedTextQuery,
  ])

  const groupedTextHits = useMemo(() => {
    if (textSearchState?.key !== textSearchKey) return []
    const groups = new Map<string, WorkspaceTextSearchHit[]>()
    for (const hit of textSearchState.hits) {
      const bucket = groups.get(hit.relativePath)
      if (bucket) bucket.push(hit)
      else groups.set(hit.relativePath, [hit])
    }
    return [...groups.entries()]
  }, [textSearchKey, textSearchState])
  const [includeIgnored, setIncludeIgnored] = useState(() => initialCached?.includeIgnored ?? false)
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() =>
    initialCached ? new Set(initialCached.expandedDirs) : new Set(['']),
  )
  const [revealedTreeKey, setRevealedTreeKey] = useState<string | undefined>(undefined)
  const [dirNodes, setDirNodes] = useState<ReadonlyMap<string, DirNodeState>>(() =>
    initialCached ? hydrateFrozenDirNodes(initialCached.dirNodes) : new Map(),
  )
  const expandedDirsRef = useRef(expandedDirs)
  const dirNodesRef = useRef(dirNodes)
  const activePathRef = useRef(activePath)
  const inFlightDirsRef = useRef(new Set<string>())
  const failedAutoRevealDirsRef = useRef(new Set<string>())
  const [resolvedScopeLabel, setResolvedScopeLabel] = useState<string | undefined>(
    () => initialCached?.resolvedScopeLabel ?? scopeRootLabel,
  )
  const [searchState, setSearchState] = useState<
    { readonly key: string; readonly hits: readonly WorkspaceFileSearchHit[] } | undefined
  >(undefined)
  const searchSeqRef = useRef(0)
  const dirEpochRef = useRef(0)
  const effectiveRefreshNonce = refreshNonce + workspaceMutationTick
  const lastRefreshNonceRef = useRef(effectiveRefreshNonce)
  const lastIncludeIgnoredRef = useRef(includeIgnored)
  const lastSessionIdRef = useRef(sessionId)
  const dirtyRef = useRef(Boolean(initialCached?.dirty))
  const mountedRef = useRef(true)
  const listViewportRef = useRef<HTMLDivElement>(null)
  const scrollViewportRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(initialCached?.scrollTop ?? 0)
  const lastScrolledTargetRef = useRef<string | undefined>(initialCached?.lastScrolledTarget)

  const latestCachePayloadRef = useRef<{
    readonly warmExplorerStore: WarmExplorerTreeStore | undefined
    readonly hostKey: string
    readonly projectId: string
    readonly sessionId: string
    readonly worktreeId: string | undefined
    readonly workspaceGeneration: number | undefined
    readonly workspaceChangeDigest: string
    readonly recoveryGeneration: number
    readonly dirNodes: ReadonlyMap<string, DirNodeState>
    readonly expandedDirs: ReadonlySet<string>
    readonly railTab: WarmExplorerRailTab
    readonly userChoseTab: boolean
    readonly filesEverOpened: boolean
    readonly includeIgnored: boolean
    readonly filterQuery: string
    readonly resolvedScopeLabel: string | undefined
    readonly activePath: string | undefined
  }>({
    warmExplorerStore,
    hostKey,
    projectId,
    sessionId,
    worktreeId,
    workspaceGeneration,
    workspaceChangeDigest,
    recoveryGeneration,
    dirNodes,
    expandedDirs,
    railTab: effectiveRailTab,
    userChoseTab,
    filesEverOpened: effectiveFilesEverOpened,
    includeIgnored,
    filterQuery,
    resolvedScopeLabel,
    activePath,
  })
  useLayoutEffect(() => {
    latestCachePayloadRef.current = {
      warmExplorerStore,
      hostKey,
      projectId,
      sessionId,
      worktreeId,
      workspaceGeneration,
      workspaceChangeDigest,
      recoveryGeneration,
      dirNodes,
      expandedDirs,
      railTab: effectiveRailTab,
      userChoseTab,
      filesEverOpened: effectiveFilesEverOpened,
      includeIgnored,
      filterQuery,
      resolvedScopeLabel,
      activePath,
    }
  }, [
    activePath,
    dirNodes,
    effectiveFilesEverOpened,
    effectiveRailTab,
    expandedDirs,
    filterQuery,
    hostKey,
    includeIgnored,
    projectId,
    recoveryGeneration,
    resolvedScopeLabel,
    sessionId,
    userChoseTab,
    warmExplorerStore,
    workspaceChangeDigest,
    workspaceGeneration,
    worktreeId,
  ])

  useLayoutEffect(() => {
    if (scrollTopRef.current > 0 && scrollViewportRef.current) {
      scrollViewportRef.current.scrollTop = scrollTopRef.current
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    const latestOnMount = latestCachePayloadRef.current
    const writerToken = latestOnMount.warmExplorerStore?.registerActiveWriter({
      hostKey: latestOnMount.hostKey,
      projectId: latestOnMount.projectId,
      sessionId: latestOnMount.sessionId,
      worktreeId: latestOnMount.worktreeId,
      workspaceGeneration: latestOnMount.workspaceGeneration,
    })
    const unsubscribeWorkspaceMutation =
      latestOnMount.warmExplorerStore?.subscribeWorkspaceMutation(physicalWorkspaceKey, () => {
        if (!mountedRef.current) return
        dirtyRef.current = true
        setWorkspaceMutationTick((tick) => tick + 1)
      })
    return () => {
      mountedRef.current = false
      unsubscribeWorkspaceMutation?.()
      const latest = latestCachePayloadRef.current
      if (!latest.warmExplorerStore) return
      latest.warmExplorerStore.freeze(
        {
          identity: {
            hostKey: latest.hostKey,
            projectId: latest.projectId,
            sessionId: latest.sessionId,
            worktreeId: latest.worktreeId,
            workspaceGeneration: latest.workspaceGeneration,
          },
          dirNodes: toFrozenDirNodes(latest.dirNodes),
          expandedDirs: latest.expandedDirs,
          railTab: latest.railTab,
          userChoseTab: latest.userChoseTab,
          filesEverOpened: latest.filesEverOpened,
          includeIgnored: latest.includeIgnored,
          filterQuery: latest.filterQuery,
          resolvedScopeLabel: latest.resolvedScopeLabel,
          scrollTop: scrollTopRef.current,
          lastScrolledTarget: lastScrolledTargetRef.current,
          workspaceChangeDigest: latest.workspaceChangeDigest,
          validatedRecoveryGeneration: latest.recoveryGeneration,
          dirty: dirtyRef.current,
          activePath: latest.activePath,
        },
        undefined,
        writerToken,
      )
      if (writerToken !== undefined) {
        latest.warmExplorerStore.unregisterActiveWriter(writerToken)
      }
    }
  }, [physicalWorkspaceKey])

  useEffect(() => {
    expandedDirsRef.current = expandedDirs
  }, [expandedDirs])

  useEffect(() => {
    dirNodesRef.current = dirNodes
  }, [dirNodes])

  useEffect(() => {
    activePathRef.current = activePath
  }, [activePath])

  const changedKindByPath = new Map(changedFiles.map((file) => [file.path, file.kind]))

  const loadDirectory = useCallback(
    async (relativePath: string, cursor?: string, append = false): Promise<void> => {
      const epoch = dirEpochRef.current
      if (append) {
        let activeCursor = cursor
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const flightKey = `${epoch}:${relativePath}:${activeCursor ?? 'append'}`
          if (inFlightDirsRef.current.has(flightKey)) return
          inFlightDirsRef.current.add(flightKey)
          const startNode = dirNodesRef.current.get(relativePath)
          const startVersion = startNode?.version ?? 0
          let nextRetryCursor: string | undefined
          setDirNodes((prev) => {
            const current = prev.get(relativePath)
            const nextNode: DirNodeState = {
              entries: current?.entries ?? [],
              loading: true,
              nextCursor: current?.nextCursor ?? null,
              ...(current?.loadedPages !== undefined ? { loadedPages: current.loadedPages } : {}),
              ...(current?.stale ? { stale: true } : {}),
              ...(current?.version !== undefined ? { version: current.version } : {}),
            }
            if (dirNodeContentEqual(current, nextNode)) return prev
            const next = new Map(prev)
            next.set(relativePath, nextNode)
            return next
          })
          try {
            // oxlint-disable-next-line no-await-in-loop -- Bounded 1-shot retry if SWR replaced prefix mid-append.
            const result = await window.pact.listProjectDirectory?.({
              sessionId,
              relativePath,
              includeIgnored,
              ...(activeCursor ? { cursor: activeCursor } : {}),
            })
            if (epoch !== dirEpochRef.current) return
            if (!result || !result.ok) {
              const message =
                result && !result.ok
                  ? result.error.message
                  : tRef.current('file.preview.unavailable')
              setDirNodes((prev) => {
                const current = prev.get(relativePath)
                const nextNode: DirNodeState = {
                  entries: current?.entries ?? [],
                  loading: false,
                  nextCursor: activeCursor ?? current?.nextCursor ?? null,
                  error: message,
                  ...(current?.loadedPages !== undefined
                    ? { loadedPages: current.loadedPages }
                    : {}),
                  ...(current?.stale ? { stale: true } : {}),
                  ...(current?.version !== undefined ? { version: current.version } : {}),
                }
                if (dirNodeContentEqual(current, nextNode)) return prev
                const next = new Map(prev)
                next.set(relativePath, nextNode)
                return next
              })
              return
            }
            setResolvedScopeLabel(result.value.scopeRootLabel)
            const latestBeforeAppend = dirNodesRef.current.get(relativePath)
            if (
              latestBeforeAppend &&
              ((latestBeforeAppend.version ?? 0) !== startVersion ||
                latestBeforeAppend.nextCursor !== (activeCursor ?? null))
            ) {
              if (latestBeforeAppend.nextCursor && attempt === 0) {
                nextRetryCursor = latestBeforeAppend.nextCursor
              }
              setDirNodes((prev) => {
                const current = prev.get(relativePath)
                if (!current || !current.loading) return prev
                const next = new Map(prev)
                next.set(relativePath, { ...current, loading: false })
                return next
              })
            } else {
              setDirNodes((prev) => {
                const current = prev.get(relativePath)
                if (
                  current &&
                  ((current.version ?? 0) !== startVersion ||
                    current.nextCursor !== (activeCursor ?? null))
                ) {
                  if (!current.loading) return prev
                  const next = new Map(prev)
                  next.set(relativePath, { ...current, loading: false })
                  return next
                }
                const existing = current?.entries ?? []
                const seen = new Set(existing.map((e) => e.relativePath))
                const merged = [
                  ...existing,
                  ...result.value.entries.filter((entry) => !seen.has(entry.relativePath)),
                ]
                const nextNode: DirNodeState = {
                  entries: merged,
                  loading: false,
                  nextCursor: result.value.nextCursor,
                  loadedPages: (current?.loadedPages ?? 1) + 1,
                  ...(current?.stale ? { stale: true } : {}),
                  version: (current?.version ?? 0) + 1,
                }
                if (dirNodeContentEqual(current, nextNode)) return prev
                const next = new Map(prev)
                next.set(relativePath, nextNode)
                return pruneCollapsedDirNodes(next, expandedDirsRef.current)
              })
              return
            }
          } catch (error) {
            if (epoch !== dirEpochRef.current) return
            const message =
              error instanceof Error ? error.message : tRef.current('file.preview.unavailable')
            setDirNodes((prev) => {
              const current = prev.get(relativePath)
              const nextNode: DirNodeState = {
                entries: current?.entries ?? [],
                loading: false,
                nextCursor: activeCursor ?? current?.nextCursor ?? null,
                error: message,
                ...(current?.loadedPages !== undefined ? { loadedPages: current.loadedPages } : {}),
                ...(current?.stale ? { stale: true } : {}),
                ...(current?.version !== undefined ? { version: current.version } : {}),
              }
              if (dirNodeContentEqual(current, nextNode)) return prev
              const next = new Map(prev)
              next.set(relativePath, nextNode)
              return next
            })
            return
          } finally {
            inFlightDirsRef.current.delete(flightKey)
          }
          if (!nextRetryCursor || epoch !== dirEpochRef.current || !mountedRef.current) return
          activeCursor = nextRetryCursor
        }
        return
      }

      const flightKey = `${epoch}:${relativePath}:`
      if (inFlightDirsRef.current.has(flightKey)) return
      inFlightDirsRef.current.add(flightKey)
      const startNode = dirNodesRef.current.get(relativePath)
      const targetPages = Math.max(1, startNode?.loadedPages ?? 1)

      setDirNodes((prev) => {
        const current = prev.get(relativePath)
        // Stale-while-revalidate: preserve existing entries & stale flag while reloading.
        const nextNode: DirNodeState = {
          entries: current?.entries ?? [],
          loading: true,
          nextCursor: current?.nextCursor ?? null,
          ...(current?.loadedPages !== undefined ? { loadedPages: current.loadedPages } : {}),
          ...(current?.stale ? { stale: true } : {}),
          ...(current?.version !== undefined ? { version: current.version } : {}),
        }
        if (dirNodeContentEqual(current, nextNode)) return prev
        const next = new Map(prev)
        next.set(relativePath, nextNode)
        return next
      })

      try {
        // Non-append (initial expand, Retry, or stale collapsed multi-page reopen): refresh full depth cleanly.
        const fetched = await fetchDirectoryPages({
          sessionId,
          relativePath,
          includeIgnored,
          targetPages,
          isCancelled: () => epoch !== dirEpochRef.current || !mountedRef.current,
          unavailableMessage: tRef.current('file.preview.unavailable'),
        })
        if (epoch !== dirEpochRef.current || !mountedRef.current) return
        if (!fetched.complete || !fetched.entries) {
          const message = fetched.error ?? tRef.current('file.preview.unavailable')
          setDirNodes((prev) => {
            const current = prev.get(relativePath)
            const nextNode: DirNodeState = {
              entries: current?.entries ?? [],
              loading: false,
              nextCursor: current?.nextCursor ?? null,
              error: message,
              ...(current?.loadedPages !== undefined ? { loadedPages: current.loadedPages } : {}),
              ...(current?.stale ? { stale: true } : {}),
              ...(current?.version !== undefined ? { version: current.version } : {}),
            }
            if (dirNodeContentEqual(current, nextNode)) return prev
            const next = new Map(prev)
            next.set(relativePath, nextNode)
            return next
          })
          return
        }
        if (relativePath === '' && fetched.scopeRootLabel !== undefined) {
          setResolvedScopeLabel(fetched.scopeRootLabel)
        }
        setDirNodes((prev) => {
          const current = prev.get(relativePath)
          const nextNode: DirNodeState = {
            entries: fetched.entries!,
            loading: false,
            nextCursor: fetched.nextCursor,
            loadedPages: fetched.loadedPages,
            stale: false,
            version: (current?.version ?? 0) + 1,
          }
          if (dirNodeContentEqual(current, nextNode)) return prev
          const next = new Map(prev)
          next.set(relativePath, nextNode)
          return pruneCollapsedDirNodes(next, expandedDirsRef.current)
        })
      } catch (error) {
        if (epoch !== dirEpochRef.current) return
        const message =
          error instanceof Error ? error.message : tRef.current('file.preview.unavailable')
        setDirNodes((prev) => {
          const current = prev.get(relativePath)
          const nextNode: DirNodeState = {
            entries: current?.entries ?? [],
            loading: false,
            nextCursor: current?.nextCursor ?? null,
            error: message,
            ...(current?.loadedPages !== undefined ? { loadedPages: current.loadedPages } : {}),
            ...(current?.stale ? { stale: true } : {}),
            ...(current?.version !== undefined ? { version: current.version } : {}),
          }
          if (dirNodeContentEqual(current, nextNode)) return prev
          const next = new Map(prev)
          next.set(relativePath, nextNode)
          return next
        })
      } finally {
        inFlightDirsRef.current.delete(flightKey)
      }
    },
    [includeIgnored, sessionId],
  )

  // Lazy-load root directory ONLY after switching to the Files tab; skip completely when hydrated
  // cleanly from the warm multi-session Explorer cache. Revalidate silently (stale-while-revalidate)
  // without wiping existing entries, collapsing >24 expanded folders, or dropping loaded pages.
  useEffect(() => {
    if (!effectiveFilesEverOpened) return undefined
    const isRefresh = lastRefreshNonceRef.current !== effectiveRefreshNonce
    const includeIgnoredChanged = lastIncludeIgnoredRef.current !== includeIgnored
    const sessionChanged = lastSessionIdRef.current !== sessionId
    const needsDirtyRevalidate = dirtyRef.current
    const hasHydratedRoot = dirNodesRef.current.has('')

    lastRefreshNonceRef.current = effectiveRefreshNonce
    lastIncludeIgnoredRef.current = includeIgnored
    lastSessionIdRef.current = sessionId

    if (
      !isRefresh &&
      !includeIgnoredChanged &&
      !sessionChanged &&
      !needsDirtyRevalidate &&
      hasHydratedRoot
    ) {
      return undefined
    }

    let cancelled = false
    const isRevalidation = isRefresh || needsDirtyRevalidate
    if (isRevalidation) {
      // Mark dirty synchronously before awaiting so cancellation or transient errors preserve revalidation intent on freeze.
      dirtyRef.current = true
    }
    const epoch = ++dirEpochRef.current
    inFlightDirsRef.current.clear()
    failedAutoRevealDirsRef.current.clear()
    const priorityAncestors = activePathRef.current
      ? ancestorDirectoriesOf(activePathRef.current).filter((dir) => dir !== '')
      : []
    const expandedNonRoot = [...expandedDirsRef.current].filter((dir) => dir !== '')
    const orderedNonRoot = [
      ...priorityAncestors.filter((dir) => expandedDirsRef.current.has(dir)),
      ...expandedNonRoot.filter((dir) => !priorityAncestors.includes(dir)),
    ]
    const keptNonRoot = orderedNonRoot.slice(0, MAX_REFRESHED_EXPANDED_DIRS)
    const dirsToLoad = ['', ...keptNonRoot]
    const startNodeVersions = new Map<string, number>()
    for (const dir of dirsToLoad) {
      inFlightDirsRef.current.add(`${epoch}:${dir}:`)
      startNodeVersions.set(dir, dirNodesRef.current.get(dir)?.version ?? 0)
    }
    void (async () => {
      try {
        const results: Array<{
          readonly dir: string
          readonly fetched: FetchDirectoryPagesResult
        }> = []
        // Serialize directory reads (1 at a time) to respect Utility's bounded directory-worker concurrency cap.
        for (const dir of dirsToLoad) {
          if (cancelled || epoch !== dirEpochRef.current) break
          const targetPages =
            isRevalidation && !includeIgnoredChanged
              ? Math.max(1, dirNodesRef.current.get(dir)?.loadedPages ?? 1)
              : 1
          // oxlint-disable-next-line no-await-in-loop -- Deliberately serialized to respect Utility's bounded directory-worker concurrency cap.
          const fetched = await fetchDirectoryPages({
            sessionId,
            relativePath: dir,
            includeIgnored,
            targetPages,
            isCancelled: () => cancelled || epoch !== dirEpochRef.current,
            unavailableMessage: tRef.current('file.preview.unavailable'),
          })
          results.push({ dir, fetched })
        }
        if (cancelled || epoch !== dirEpochRef.current) return

        const succeededEntries = new Map<string, DirNodeState>()
        let nextScopeLabel: string | undefined
        for (const { dir, fetched } of results) {
          if (fetched.complete && fetched.entries) {
            if (dir === '' && fetched.scopeRootLabel !== undefined) {
              nextScopeLabel = fetched.scopeRootLabel
            }
            succeededEntries.set(dir, {
              entries: fetched.entries,
              loading: false,
              nextCursor: fetched.nextCursor,
              loadedPages: fetched.loadedPages,
              stale: false,
            })
          }
        }

        // First compute authoritative deleted roots (via explicit `NOT_FOUND` OR complete non-paginated
        // parent listing lacking the child dir). Any descendant failure inside a confirmed deleted
        // subtree is discarded before transient-error accounting so multi-level removals converge in 1 pass.
        const isConfirmedRemovedByParent = (dirPath: string): boolean => {
          const parent = parentDirectoryOf(dirPath)
          const parentNode = succeededEntries.get(parent)
          if (!parentNode || parentNode.error || parentNode.nextCursor !== null) return false
          return !parentNode.entries.some(
            (entry) => entry.kind === 'directory' && entry.relativePath === dirPath,
          )
        }
        const confirmedDeletedRoots = new Set<string>()
        for (const { dir, fetched } of results) {
          if (succeededEntries.has(dir) || dir === '' || !isRevalidation) continue
          if (fetched.notFound || isConfirmedRemovedByParent(dir)) {
            confirmedDeletedRoots.add(dir)
          }
        }
        const isInDeletedSubtree = (dirPath: string): boolean => {
          if (!dirPath || confirmedDeletedRoots.size === 0) return false
          for (const deletedRoot of confirmedDeletedRoots) {
            if (dirPath === deletedRoot || dirPath.startsWith(`${deletedRoot}/`)) return true
          }
          return false
        }

        const missingExpanded = new Set<string>(confirmedDeletedRoots)
        if (confirmedDeletedRoots.size > 0) {
          for (const expanded of expandedDirsRef.current) {
            if (isInDeletedSubtree(expanded)) missingExpanded.add(expanded)
          }
        }

        const refreshedEntries = new Map<string, DirNodeState>()
        for (const [dir, node] of succeededEntries) {
          if (!isInDeletedSubtree(dir)) {
            refreshedEntries.set(dir, node)
          }
        }

        let anyTransientError = false
        for (const { dir, fetched } of results) {
          if (succeededEntries.has(dir) || isInDeletedSubtree(dir)) continue
          anyTransientError = true
          const prevNode = dirNodesRef.current.get(dir)
          if (prevNode && prevNode.entries.length > 0) {
            // Preserve existing multi-page prefix & stale flag intact on partial/transient failure.
            refreshedEntries.set(dir, {
              ...prevNode,
              loading: false,
              error: fetched.error ?? tRef.current('file.preview.unavailable'),
            })
          } else {
            refreshedEntries.set(dir, {
              entries: [],
              loading: false,
              nextCursor: null,
              error: fetched.error ?? tRef.current('file.preview.unavailable'),
              ...(prevNode?.stale ? { stale: true } : {}),
              ...(prevNode?.version !== undefined ? { version: prevNode.version } : {}),
            })
          }
        }

        if (!anyTransientError) dirtyRef.current = false
        if (nextScopeLabel !== undefined) setResolvedScopeLabel(nextScopeLabel)
        if (missingExpanded.size > 0) {
          setExpandedDirs((prev) => {
            let changed = false
            const next = new Set(prev)
            for (const missing of missingExpanded) {
              if (next.delete(missing)) changed = true
            }
            return changed ? next : prev
          })
        }
        const concurrentAppendDirs: string[] = []
        for (const dir of refreshedEntries.keys()) {
          const current = dirNodesRef.current.get(dir)
          if (current && (current.version ?? 0) !== (startNodeVersions.get(dir) ?? 0)) {
            concurrentAppendDirs.push(dir)
          }
        }
        setDirNodes((prev) => {
          const merged = new Map<string, DirNodeState>()
          // Preserve unrefreshed cached directories (collapsed or >24 expanded), clearing any
          // cancelled `loading: true` state and marking them stale on revalidation.
          for (const [dir, node] of prev) {
            if (isInDeletedSubtree(dir) || missingExpanded.has(dir) || refreshedEntries.has(dir)) {
              continue
            }
            const nextStale = isRevalidation ? true : node.stale
            merged.set(
              dir,
              node.loading || Boolean(node.stale) !== Boolean(nextStale)
                ? { ...node, loading: false, ...(nextStale ? { stale: true } : {}) }
                : node,
            )
          }
          for (const [dir, node] of refreshedEntries) {
            const existing = prev.get(dir)
            // If Load More committed while SWR was in flight, preserve the user's deeper page
            // count and mark stale so a single unified follow-up refresh reconciles the full prefix.
            if (existing && (existing.version ?? 0) !== (startNodeVersions.get(dir) ?? 0)) {
              merged.set(dir, { ...existing, stale: true })
              continue
            }
            const nextWithVersion: DirNodeState = {
              ...node,
              version: (existing?.version ?? 0) + (node.error ? 0 : 1),
            }
            merged.set(
              dir,
              dirNodeContentEqual(existing, nextWithVersion) && existing
                ? existing
                : nextWithVersion,
            )
          }
          const pruned = pruneCollapsedDirNodes(merged, expandedDirsRef.current)
          return dirNodeMapsEqual(prev, pruned) ? prev : pruned
        })
        for (const dir of concurrentAppendDirs) {
          if (cancelled || epoch !== dirEpochRef.current) break
          inFlightDirsRef.current.delete(`${epoch}:${dir}:`)
          // oxlint-disable-next-line no-await-in-loop -- Reconcile depth sequentially after concurrent Load More.
          await loadDirectory(dir)
        }
      } catch (error) {
        if (cancelled || epoch !== dirEpochRef.current) return
        setDirNodes((prev) => {
          const existing = prev.get('')
          const nextRoot: DirNodeState = {
            entries: existing?.entries ?? [],
            loading: false,
            nextCursor: existing?.nextCursor ?? null,
            error:
              error instanceof Error ? error.message : tRef.current('file.preview.unavailable'),
            ...(existing?.loadedPages !== undefined ? { loadedPages: existing.loadedPages } : {}),
            ...(existing?.stale ? { stale: true } : {}),
            ...(existing?.version !== undefined ? { version: existing.version } : {}),
          }
          if (dirNodeContentEqual(existing, nextRoot)) return prev
          const next = new Map(prev)
          next.set('', nextRoot)
          return next
        })
      } finally {
        for (const dir of dirsToLoad) inFlightDirsRef.current.delete(`${epoch}:${dir}:`)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [effectiveFilesEverOpened, effectiveRefreshNonce, includeIgnored, loadDirectory, sessionId])

  // Debounced filename filter via searchWorkspaceFiles when on Files tab.
  const trimmedFilter = filterQuery.trim().slice(0, WORKSPACE_SEARCH_QUERY_MAX_CHARS)
  const filteredChanged = trimmedFilter
    ? changedFiles.filter((file) => file.path.toLowerCase().includes(trimmedFilter.toLowerCase()))
    : changedFiles

  // Auto-expand ancestor directories on render when activePath, trail files, or includeIgnored changes while viewing the Files tree (R03).
  const trailPathsKey =
    trailStepNumbersByPath && trailStepNumbersByPath.size > 0
      ? [...trailStepNumbersByPath.keys()].join('\0')
      : ''
  const activeTreeRevealKey =
    effectiveRailTab === 'files' &&
    effectiveFilesEverOpened &&
    !trimmedFilter &&
    (activePath || trailPathsKey)
      ? `${effectiveRailTab}:${includeIgnored ? '1' : '0'}:${activePath ?? ''}:${trailPathsKey}`
      : undefined
  if (activeTreeRevealKey !== revealedTreeKey) {
    setRevealedTreeKey(activeTreeRevealKey)
    if (activeTreeRevealKey) {
      const seenTargets = new Set<string>([''])
      const addPathAncestors = (path: string) => {
        for (const dir of ancestorDirectoriesOf(path)) {
          if (!dir || seenTargets.has(dir)) continue
          seenTargets.add(dir)
          if (seenTargets.size >= MAX_REFRESHED_EXPANDED_DIRS + 1) break
        }
      }
      if (activePath) addPathAncestors(activePath)
      if (trailStepNumbersByPath) {
        for (const path of trailStepNumbersByPath.keys()) {
          if (seenTargets.size >= MAX_REFRESHED_EXPANDED_DIRS + 1) break
          addPathAncestors(path)
        }
      }
      const boundedTargets = [...seenTargets]
      if (boundedTargets.some((dir) => !expandedDirs.has(dir))) {
        const next = new Set(expandedDirs)
        for (const dir of boundedTargets) next.add(dir)
        setExpandedDirs(next)
      }
    }
  }

  // Auto-scroll active changed file to center whenever activePath changes or finishes loading into the list (R03).
  const activeInChangedList =
    effectiveRailTab === 'changed' &&
    Boolean(activePath) &&
    filteredChanged.some((file) => file.path === activePath)
  const changedListOrderKey = activeInChangedList
    ? `${filteredChanged.length}:${filteredChanged[0]?.path ?? ''}`
    : ''
  useEffect(() => {
    if (!activeInChangedList || !activePath) return
    const target = `changed:${activePath}:${changedListOrderKey}`
    if (lastScrolledTargetRef.current === target) return
    const activeButton = listViewportRef.current?.querySelector<HTMLElement>(
      `[data-pact-cr-changed-file="${CSS.escape(activePath)}"]`,
    )
    if (!activeButton) return
    lastScrolledTargetRef.current = target
    activeButton.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [activeInChangedList, activePath, changedListOrderKey])

  // Fetch any unloaded, currently expanded non-root ancestor directories needed to reveal activePath & trail files in the Files tree (R03).
  const activeTreeAncestorsKey =
    activeTreeRevealKey && activePath ? ancestorDirectoriesOf(activePath).join('\0') : ''
  const autoRevealDirs = useMemo(() => {
    if (!activeTreeRevealKey) return [] as string[]
    const ordered: string[] = []
    const seen = new Set<string>()
    const addPath = (path: string) => {
      for (const dir of ancestorDirectoriesOf(path)) {
        if (!dir || seen.has(dir)) continue
        seen.add(dir)
        ordered.push(dir)
      }
    }
    if (activePath) addPath(activePath)
    if (trailStepNumbersByPath) {
      for (const path of trailStepNumbersByPath.keys()) addPath(path)
    }
    return ordered.slice(0, MAX_REFRESHED_EXPANDED_DIRS)
  }, [activePath, activeTreeRevealKey, trailStepNumbersByPath])
  const missingAncestorsList = useMemo(() => {
    if (!effectiveFilesEverOpened || trimmedFilter) return [] as string[]
    const missing: string[] = []
    const seen = new Set<string>()
    for (const dir of autoRevealDirs) {
      if (expandedDirs.has(dir) && !dirNodes.has(dir) && !seen.has(dir)) {
        seen.add(dir)
        missing.push(dir)
      }
    }
    // Also lazily refill any expanded directories whose entries were trimmed by cross-session byte
    // budgets or marked stale past the 24-dir batch refresh cap.
    for (const dir of expandedDirs) {
      if (!dir || seen.has(dir)) continue
      const existing = dirNodes.get(dir)
      if (existing && !existing.stale) continue
      seen.add(dir)
      missing.push(dir)
      if (missing.length >= MAX_REFRESHED_EXPANDED_DIRS) break
    }
    return missing
  }, [autoRevealDirs, dirNodes, effectiveFilesEverOpened, expandedDirs, trimmedFilter])
  const missingAncestorsFetchKey =
    missingAncestorsList.length > 0
      ? `${sessionId}\0${includeIgnored ? '1' : '0'}\0${effectiveRefreshNonce}\0${missingAncestorsList.join('\0')}`
      : ''
  useEffect(() => {
    if (!missingAncestorsFetchKey) return undefined
    const epoch = dirEpochRef.current
    const [fetchSessionId, fetchIgnoredFlag, _refreshKey, ...missing] =
      missingAncestorsFetchKey.split('\0')
    if (!fetchSessionId) return undefined
    const fetchIncludeIgnored = fetchIgnoredFlag === '1'
    const toFetch = missing.filter(
      (dir) =>
        dir !== '' &&
        !inFlightDirsRef.current.has(`${epoch}:${dir}:`) &&
        !failedAutoRevealDirsRef.current.has(`${epoch}:${dir}`),
    )
    if (toFetch.length === 0) return undefined
    for (const dir of toFetch) inFlightDirsRef.current.add(`${epoch}:${dir}:`)
    void (async () => {
      try {
        const results: Array<{
          readonly dir: string
          readonly fetched: FetchDirectoryPagesResult
        }> = []
        // Serialize ancestor & overflow catch-up fetches (1 at a time) preserving existing loadedPages.
        for (const dir of toFetch) {
          if (!mountedRef.current || epoch !== dirEpochRef.current) break
          const targetPages = Math.max(1, dirNodesRef.current.get(dir)?.loadedPages ?? 1)
          // oxlint-disable-next-line no-await-in-loop -- Deliberately serialized to stay within Utility's directory-worker concurrency budget.
          const fetched = await fetchDirectoryPages({
            sessionId: fetchSessionId,
            relativePath: dir,
            includeIgnored: fetchIncludeIgnored,
            targetPages,
            isCancelled: () => !mountedRef.current || epoch !== dirEpochRef.current,
            unavailableMessage: tRef.current('file.preview.unavailable'),
          })
          results.push({ dir, fetched })
        }
        if (!mountedRef.current || epoch !== dirEpochRef.current) return
        for (const { dir, fetched } of results) {
          if (!fetched.complete) {
            failedAutoRevealDirsRef.current.add(`${epoch}:${dir}`)
          }
        }
        setDirNodes((prev) => {
          let changed = false
          const next = new Map(prev)
          for (const { dir, fetched } of results) {
            if (!fetched.complete || !fetched.entries) continue
            const existing = prev.get(dir)
            const nextNode: DirNodeState = {
              entries: fetched.entries,
              loading: false,
              nextCursor: fetched.nextCursor,
              loadedPages: fetched.loadedPages,
              stale: false,
              version: (existing?.version ?? 0) + 1,
            }
            if (dirNodeContentEqual(existing, nextNode)) continue
            next.set(dir, nextNode)
            changed = true
          }
          return changed ? pruneCollapsedDirNodes(next, expandedDirsRef.current) : prev
        })
      } finally {
        for (const dir of toFetch) inFlightDirsRef.current.delete(`${epoch}:${dir}:`)
      }
    })()
    return undefined
  }, [missingAncestorsFetchKey])

  // Auto-scroll active file to center once its ancestor chain is expanded and rendered in the Files tree (R03).
  const activeTreeAncestors = activeTreeAncestorsKey ? activeTreeAncestorsKey.split('\0') : []
  const activeTreeParentDir = activeTreeAncestors.at(-1)
  const activeInFilesTree = Boolean(
    activeTreeRevealKey &&
    activePath &&
    activeTreeParentDir !== undefined &&
    activeTreeAncestors.every((dir) => expandedDirs.has(dir)) &&
    dirNodes.get(activeTreeParentDir)?.entries.some((entry) => entry.relativePath === activePath),
  )
  useEffect(() => {
    if (!activeInFilesTree || !activePath) return
    const target = `files:${includeIgnored ? '1' : '0'}:${activePath}`
    if (lastScrolledTargetRef.current === target) return
    const activeTreeItem = listViewportRef.current?.querySelector<HTMLElement>(
      `[data-pact-cr-tree-item="${CSS.escape(activePath)}"]`,
    )
    if (!activeTreeItem) return
    lastScrolledTargetRef.current = target
    activeTreeItem.scrollIntoView?.({ block: 'center', inline: 'nearest' })
  }, [activeInFilesTree, activePath, includeIgnored])
  const searchKey = `${projectId}:${sessionId}:${trimmedFilter}`
  useEffect(() => {
    if (effectiveRailTab !== 'files' || !trimmedFilter) {
      return undefined
    }
    const seq = ++searchSeqRef.current
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await window.pact.searchWorkspaceFiles?.({
            projectId,
            activeSessionId: sessionId,
            query: trimmedFilter,
            limit: WORKSPACE_FILE_MENTION_MAX_RESULTS,
          })
          if (seq !== searchSeqRef.current) return
          setSearchState({ key: searchKey, hits: res?.ok ? res.value.hits : [] })
        } catch {
          if (seq === searchSeqRef.current) setSearchState({ key: searchKey, hits: [] })
        }
      })()
    }, 100)
    return () => window.clearTimeout(timer)
  }, [projectId, effectiveRailTab, searchKey, sessionId, trimmedFilter])

  const searchHits =
    effectiveRailTab === 'files' && trimmedFilter && searchState?.key === searchKey
      ? searchState.hits
      : []
  const searching = Boolean(
    effectiveRailTab === 'files' && trimmedFilter && searchState?.key !== searchKey,
  )

  const toggleDirectory = (relPath: string): void => {
    const willExpand = !expandedDirs.has(relPath)
    setExpandedDirs((prev) => {
      const next = new Set(prev)
      if (next.has(relPath)) {
        next.delete(relPath)
      } else {
        next.add(relPath)
      }
      return next
    })
    const existing = dirNodes.get(relPath)
    if (
      willExpand &&
      (!existing || existing.stale || (existing.error && existing.entries.length === 0))
    ) {
      void loadDirectory(relPath)
    }
  }

  const renderDirEntries = (relPath: string, depth: number): React.JSX.Element | null => {
    const node = dirNodes.get(relPath)
    if (!node) {
      return depth === 0 ? (
        <p className="px-3 py-4 text-center text-caption text-tertiary">
          {t('code_review.explorer.loading')}
        </p>
      ) : null
    }
    if (node.loading && node.entries.length === 0) {
      return (
        <p
          style={{ paddingLeft: `${12 + depth * 14}px` }}
          className="py-1 text-[11px] text-tertiary"
        >
          {t('code_review.explorer.loading')}
        </p>
      )
    }
    if (node.error && node.entries.length === 0) {
      return (
        <div
          style={{ paddingLeft: `${12 + depth * 14}px` }}
          className="flex items-center gap-2 py-1 text-[11px] text-status-danger-foreground"
        >
          <span className="min-w-0 flex-1 truncate">{node.error}</span>
          <button
            type="button"
            className="shrink-0 cursor-pointer font-medium text-primary underline hover:opacity-80"
            onClick={() => void loadDirectory(relPath)}
          >
            {t('common.retry')}
          </button>
        </div>
      )
    }
    if (node.entries.length === 0 && !node.nextCursor) {
      return depth === 0 ? (
        <p className="px-3 py-4 text-center text-caption text-tertiary">
          {t('code_review.explorer.empty_files')}
        </p>
      ) : null
    }
    return (
      <>
        {node.entries.map((entry) => {
          const isDir = entry.kind === 'directory'
          const isExpanded = isDir && expandedDirs.has(entry.relativePath)
          const isActive = !isDir && activePath === entry.relativePath
          const changeKind = !isDir ? changedKindByPath.get(entry.relativePath) : undefined
          const badge = changeKind ? FILE_KIND_BADGE[changeKind] : undefined
          const commentCount = !isDir ? (commentCountByPath.get(entry.relativePath) ?? 0) : 0

          return (
            <div key={entry.relativePath}>
              <button
                type="button"
                data-pact-cr-tree-item={entry.relativePath}
                data-kind={entry.kind}
                data-active={isActive ? 'true' : 'false'}
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                className={`flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg pr-2 text-left text-[12px] transition-colors ${
                  isActive
                    ? 'bg-accent-soft font-medium text-primary'
                    : 'text-primary hover:bg-row-hover'
                } ${entry.ignored ? 'opacity-55' : ''}`}
                onClick={() => {
                  if (isDir) {
                    toggleDirectory(entry.relativePath)
                  } else {
                    onSelectProjectFile(entry.relativePath, false)
                  }
                }}
                onDoubleClick={() => {
                  if (!isDir) onSelectProjectFile(entry.relativePath, true)
                }}
              >
                {isDir ? (
                  <>
                    {isExpanded ? (
                      <ChevronDown
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-tertiary"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <ChevronRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-tertiary"
                        strokeWidth={1.75}
                      />
                    )}
                    {isExpanded ? (
                      <FolderOpen
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-secondary"
                        strokeWidth={1.75}
                      />
                    ) : (
                      <Folder
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-secondary"
                        strokeWidth={1.75}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <span className="size-3.5 shrink-0" aria-hidden="true" />
                    <FileCode2
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                  </>
                )}
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {(() => {
                  const trailNums = !isDir
                    ? trailStepNumbersByPath?.get(entry.relativePath)
                    : undefined
                  if (!trailNums?.length) return null
                  return (
                    <span className="inline-flex shrink-0 items-center gap-0.5">
                      {trailNums.map((num) => (
                        <span
                          key={num}
                          data-pact-cr-trail-badge={`${entry.relativePath}:${num}`}
                          className="inline-grid size-4 place-items-center rounded-pill bg-accent-soft font-mono text-[10px] font-semibold text-focus"
                        >
                          {num}
                        </span>
                      ))}
                    </span>
                  )
                })()}
                {commentCount > 0 ? (
                  <span className="rounded-pill bg-accent-soft px-1.5 py-0.2 font-mono text-[10px] font-semibold text-primary">
                    {commentCount}
                  </span>
                ) : null}
                {badge ? (
                  <span
                    className={`inline-grid size-4 shrink-0 place-items-center rounded font-mono text-[9.5px] font-semibold ${badge.className}`}
                  >
                    {badge.code}
                  </span>
                ) : null}
              </button>
              {isDir && isExpanded ? renderDirEntries(entry.relativePath, depth + 1) : null}
            </div>
          )
        })}
        {node.error && node.entries.length > 0 ? (
          <p
            style={{ paddingLeft: `${12 + depth * 14}px` }}
            className="py-1 text-[11px] text-status-danger-foreground"
          >
            {node.error}
          </p>
        ) : null}
        {node.nextCursor ? (
          <button
            type="button"
            disabled={node.loading}
            style={{ paddingLeft: `${12 + depth * 14}px` }}
            className="mt-0.5 w-full cursor-pointer py-1 text-left text-[11px] font-medium text-secondary hover:text-primary disabled:opacity-50"
            onClick={() => void loadDirectory(relPath, node.nextCursor!, true)}
          >
            {node.loading ? t('code_review.explorer.loading') : t('code_review.explorer.load_more')}
          </button>
        ) : null}
      </>
    )
  }

  return (
    <aside
      data-pact-code-review-explorer
      className="flex h-full min-h-0 w-full flex-col bg-transparent"
    >
      {/* Frameless Warm Porcelain Atelier rail header: calm segmented switch + quiet search pill */}
      <div className="flex shrink-0 flex-col gap-2 px-2.5 pt-1 pb-2">
        <div className="flex items-center gap-0.5 rounded-xl bg-surface-muted/75 p-0.5">
          {!exploreOnly ? (
            <button
              type="button"
              data-pact-cr-rail-tab="changed"
              className={`h-7 flex-1 cursor-pointer rounded-[10px] text-[11.5px] font-medium tabular-nums transition-colors ${
                effectiveRailTab === 'changed'
                  ? 'bg-surface-raised text-primary shadow-xs'
                  : 'text-secondary hover:text-primary'
              }`}
              onClick={() => {
                setUserChoseTab(true)
                lastScrolledTargetRef.current = undefined
                setRailTab('changed')
              }}
            >
              {t('code_review.explorer.tab_changed', {
                count: Math.max(totalChangedCount ?? changedFiles.length, changedFiles.length),
              })}
            </button>
          ) : null}
          <button
            type="button"
            data-pact-cr-rail-tab="files"
            className={`h-7 flex-1 cursor-pointer rounded-[10px] text-[11.5px] font-medium transition-colors ${
              effectiveRailTab === 'files'
                ? 'bg-surface-raised text-primary shadow-xs'
                : 'text-secondary hover:text-primary'
            }`}
            onClick={() => {
              setUserChoseTab(true)
              lastScrolledTargetRef.current = undefined
              setRailTab('files')
              setFilesEverOpened(true)
            }}
          >
            {t('code_review.explorer.tab_files')}
          </button>
          <button
            type="button"
            data-pact-cr-rail-tab="search"
            className={`h-7 flex-1 cursor-pointer rounded-[10px] text-[11.5px] font-medium transition-colors ${
              effectiveRailTab === 'search'
                ? 'bg-surface-raised text-primary shadow-xs'
                : 'text-secondary hover:text-primary'
            }`}
            onClick={() => {
              setUserChoseTab(true)
              lastScrolledTargetRef.current = undefined
              setRailTab('search')
              window.requestAnimationFrame(() => textSearchInputRef.current?.focus())
            }}
          >
            {t('code_review.explorer.tab_search')}
          </button>
        </div>

        {effectiveRailTab === 'search' ? (
          <div className="flex h-8 items-center gap-1 rounded-xl border border-border/75 bg-surface/80 px-2 transition-colors focus-within:border-focus focus-within:bg-surface-raised">
            <Search
              aria-hidden="true"
              className="size-3.5 shrink-0 text-tertiary"
              strokeWidth={1.75}
            />
            <input
              ref={textSearchInputRef}
              type="text"
              value={textQuery}
              placeholder={t('code_review.explorer.search_placeholder')}
              data-pact-cr-text-search-input
              className="min-w-0 flex-1 bg-transparent text-[12px] text-primary outline-none placeholder:text-tertiary"
              onChange={(event) => setTextQuery(event.target.value)}
            />
            {textQuery ? (
              <button
                type="button"
                aria-label={t('code_review.explorer.filter_clear')}
                className="grid size-5 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
                onClick={() => setTextQuery('')}
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            ) : null}
            <button
              type="button"
              data-pact-cr-search-case
              aria-pressed={textCaseSensitive}
              title={t('code_review.explorer.search_case_sensitive')}
              aria-label={t('code_review.explorer.search_case_sensitive')}
              className={`grid h-5 min-w-5 cursor-pointer place-items-center rounded px-1 font-mono text-[10px] font-semibold transition-colors ${
                textCaseSensitive
                  ? 'bg-accent-soft text-primary'
                  : 'text-tertiary hover:bg-row-hover hover:text-primary'
              }`}
              onClick={() => setTextCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <button
              type="button"
              data-pact-cr-search-word
              aria-pressed={textWholeWord}
              title={t('code_review.explorer.search_whole_word')}
              aria-label={t('code_review.explorer.search_whole_word')}
              className={`grid h-5 min-w-5 cursor-pointer place-items-center rounded px-1 font-mono text-[10px] font-semibold transition-colors ${
                textWholeWord
                  ? 'bg-accent-soft text-primary'
                  : 'text-tertiary hover:bg-row-hover hover:text-primary'
              }`}
              onClick={() => setTextWholeWord((v) => !v)}
            >
              ab
            </button>
          </div>
        ) : (
          <div className="flex h-8 items-center gap-1.5 rounded-xl border border-border/75 bg-surface/80 px-2.5 transition-colors focus-within:border-focus focus-within:bg-surface-raised">
            <Search
              aria-hidden="true"
              className="size-3.5 shrink-0 text-tertiary"
              strokeWidth={1.75}
            />
            <input
              type="text"
              value={filterQuery}
              placeholder={t('code_review.explorer.filter_placeholder')}
              data-pact-cr-explorer-filter
              className="min-w-0 flex-1 bg-transparent text-[12px] text-primary outline-none placeholder:text-tertiary"
              onChange={(event) => {
                if (!event.target.value.trim()) lastScrolledTargetRef.current = undefined
                setFilterQuery(event.target.value)
              }}
            />
            {filterQuery ? (
              <button
                type="button"
                aria-label={t('code_review.explorer.filter_clear')}
                className="grid size-5 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
                onClick={() => {
                  lastScrolledTargetRef.current = undefined
                  setFilterQuery('')
                }}
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            ) : null}
            {effectiveRailTab === 'files' ? (
              <button
                type="button"
                title={t('code_review.explorer.show_ignored')}
                aria-label={t('code_review.explorer.show_ignored')}
                aria-pressed={includeIgnored}
                className={`grid size-5 cursor-pointer place-items-center rounded transition-colors ${
                  includeIgnored
                    ? 'bg-accent-soft text-primary'
                    : 'text-tertiary hover:bg-row-hover hover:text-primary'
                }`}
                onClick={() => {
                  dirEpochRef.current += 1
                  failedAutoRevealDirsRef.current.clear()
                  lastScrolledTargetRef.current = undefined
                  setIncludeIgnored((prev) => !prev)
                  setDirNodes(new Map())
                }}
              >
                {includeIgnored ? (
                  <Eye aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                ) : (
                  <EyeOff aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                )}
              </button>
            ) : null}
          </div>
        )}
      </div>

      <ScrollArea
        className="min-h-0 flex-1"
        viewportClassName="px-2 pb-2"
        viewportRef={scrollViewportRef}
        onScroll={(event) => {
          scrollTopRef.current = event.currentTarget.scrollTop
        }}
      >
        <div ref={listViewportRef}>
          {effectiveRailTab === 'search' ? (
            !trimmedTextQuery ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.search_empty')}
              </p>
            ) : textSearchState?.key !== textSearchKey ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.search_loading')}
              </p>
            ) : textSearchState.error ? (
              <p className="px-3 py-6 text-center text-caption text-status-danger-foreground">
                {t('code_review.explorer.search_failed')}
              </p>
            ) : groupedTextHits.length === 0 ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.search_no_results')}
              </p>
            ) : (
              <div className="space-y-2 py-1" data-pact-cr-text-search-results>
                {textSearchState.truncated ? (
                  <p className="rounded-lg bg-surface-muted px-2.5 py-1 text-[11px] text-secondary">
                    {t('code_review.explorer.search_truncated', {
                      count: textSearchState.hits.length,
                    })}
                  </p>
                ) : null}
                {groupedTextHits.map(([relPath, fileHits]) => {
                  const { name, directory } = splitFilePath(relPath)
                  return (
                    <div key={relPath} className="space-y-0.5">
                      <div className="flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium text-secondary">
                        <FileCode2
                          aria-hidden="true"
                          className="size-3 shrink-0"
                          strokeWidth={1.8}
                        />
                        <span className="truncate text-primary">{name}</span>
                        {directory ? (
                          <span className="truncate font-mono text-[10px] text-tertiary">
                            {compactDirectoryLabel(directory)}
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 rounded-pill bg-surface-muted px-1.5 font-mono text-[10px] text-tertiary">
                          {fileHits.length}
                        </span>
                      </div>
                      {fileHits.map((hit) => {
                        const line = hit.range.start.line + 1
                        const column = hit.range.start.character + 1
                        const endColumn = hit.range.end.character + 1
                        const hitKey = `${relPath}:${line}:${column}:${endColumn}`
                        const isActiveHit =
                          activePath === relPath && selectedSearchHitKey === hitKey
                        const seg = buildHighlightedSearchPreview(
                          hit.previewLine,
                          hit.range.start.character,
                          hit.range.end.character,
                          trimmedTextQuery,
                          textCaseSensitive,
                        )
                        return (
                          <button
                            key={hitKey}
                            type="button"
                            data-pact-cr-search-hit={`${relPath}:${line}`}
                            aria-current={isActiveHit ? 'location' : undefined}
                            onClick={() => {
                              setSelectedSearchHitKey(hitKey)
                              onSelectProjectFile(relPath, false, { line, column, endColumn })
                            }}
                            className={`flex w-full cursor-pointer items-baseline gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] transition-colors ${
                              isActiveHit
                                ? 'bg-row-selected text-primary'
                                : 'text-secondary hover:bg-row-hover hover:text-primary'
                            }`}
                          >
                            <span className="w-7 shrink-0 text-right text-[10.5px] tabular-nums text-tertiary">
                              {line}
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {seg.before}
                              {seg.match ? (
                                <mark
                                  data-pact-cr-search-highlight
                                  className="rounded-[3px] bg-focus/15 px-1 py-px font-semibold text-primary ring-1 ring-inset ring-focus/30 dark:bg-focus/25 dark:ring-focus/40"
                                >
                                  {seg.match}
                                </mark>
                              ) : null}
                              {seg.after}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            )
          ) : effectiveRailTab === 'changed' ? (
            changedLoading && changedFiles.length === 0 ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.loading')}
              </p>
            ) : changedError && changedFiles.length === 0 ? (
              <div
                role="alert"
                data-pact-cr-changed-error
                className="m-1.5 space-y-2 rounded-xl border border-border bg-surface-raised/90 p-3 text-center text-caption text-status-warning-foreground"
              >
                <p className="leading-relaxed">{changedError}</p>
                {onRetryChanged ? (
                  <button
                    type="button"
                    onClick={onRetryChanged}
                    className="pact-pressable inline-flex h-7 cursor-pointer items-center rounded-lg border border-border bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover"
                  >
                    {t('common.retry')}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="space-y-1">
                {changedError && changedFiles.length > 0 ? (
                  <div
                    role="alert"
                    data-pact-cr-refresh-failed-banner
                    className="mb-1.5 flex items-center gap-2 rounded-xl border border-border bg-surface-raised/90 px-2.5 py-1.5 text-[11px] text-status-warning-foreground"
                  >
                    <AlertTriangle
                      aria-hidden="true"
                      className="size-3.5 shrink-0"
                      strokeWidth={1.75}
                    />
                    <span className="min-w-0 flex-1 leading-snug">
                      {t('code_review.explorer.refresh_failed_banner')}
                    </span>
                    {onRetryChanged ? (
                      <button
                        type="button"
                        onClick={onRetryChanged}
                        className="pact-pressable shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 font-medium text-primary hover:bg-row-hover"
                      >
                        {t('common.retry')}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {filteredChanged.length === 0 ? (
                  <p className="px-3 py-6 text-center text-caption text-tertiary">
                    {trimmedFilter
                      ? t('code_review.explorer.empty_filter')
                      : t('code_review.explorer.empty_changed')}
                  </p>
                ) : (
                  <ul className="space-y-0.5">
                    {filteredChanged.map((file) => {
                      const badge = FILE_KIND_BADGE[file.kind]
                      const { name, directory } = splitFilePath(file.path)
                      const compactDir = compactDirectoryLabel(directory)
                      const isActive = activePath === file.path
                      const isReviewed = reviewedFilePaths.has(file.path)
                      const commentCount = commentCountByPath.get(file.path) ?? 0
                      const hasLineStats =
                        (file.additions !== null && file.additions > 0) ||
                        (file.deletions !== null && file.deletions > 0)
                      return (
                        <li key={file.path}>
                          <button
                            type="button"
                            data-pact-cr-changed-file={file.path}
                            data-active={isActive ? 'true' : 'false'}
                            data-reviewed={isReviewed ? 'true' : 'false'}
                            title={file.path}
                            className={`flex w-full cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-left text-caption transition-colors ${
                              isActive
                                ? 'bg-accent-soft text-primary'
                                : 'text-primary hover:bg-row-hover'
                            }`}
                            onClick={() => onSelectChangedFile(file.path)}
                          >
                            <span
                              className={`inline-grid size-4.5 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold ${badge.className}`}
                            >
                              {badge.code}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium text-primary">
                                {name}
                              </span>
                              {compactDir ? (
                                <span className="block truncate font-mono text-[10.5px] text-tertiary">
                                  {compactDir}
                                </span>
                              ) : null}
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5">
                              {hasLineStats ? (
                                <span
                                  data-pact-cr-file-stats={file.path}
                                  className="inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums"
                                >
                                  {file.additions !== null && file.additions > 0 ? (
                                    <span className="text-diff-added-foreground">
                                      +{file.additions}
                                    </span>
                                  ) : null}
                                  {file.deletions !== null && file.deletions > 0 ? (
                                    <span className="text-diff-removed-foreground">
                                      −{file.deletions}
                                    </span>
                                  ) : null}
                                </span>
                              ) : null}
                              {(() => {
                                const trailNums = trailStepNumbersByPath?.get(file.path)
                                if (!trailNums?.length) return null
                                return (
                                  <span className="inline-flex shrink-0 items-center gap-0.5">
                                    {trailNums.map((num) => (
                                      <span
                                        key={num}
                                        data-pact-cr-trail-badge={`${file.path}:${num}`}
                                        className="inline-grid size-4 place-items-center rounded-pill bg-accent-soft font-mono text-[10px] font-semibold text-focus"
                                      >
                                        {num}
                                      </span>
                                    ))}
                                  </span>
                                )
                              })()}
                              {commentCount > 0 ? (
                                <span className="rounded-pill bg-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold text-primary">
                                  {commentCount}
                                </span>
                              ) : null}
                              {isReviewed ? (
                                <CheckCircle2
                                  aria-hidden="true"
                                  className="size-3.5 text-diff-added-foreground"
                                  strokeWidth={2}
                                />
                              ) : null}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
                {loadMoreChangedError ? (
                  <div
                    role="alert"
                    className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-raised/90 px-2.5 py-1.5 text-caption text-status-warning-foreground"
                  >
                    <span className="min-w-0 flex-1 truncate">{loadMoreChangedError}</span>
                    {onLoadMoreChanged ? (
                      <button
                        type="button"
                        disabled={loadingMoreChanged}
                        onClick={onLoadMoreChanged}
                        className="pact-pressable shrink-0 cursor-pointer rounded-md px-2 py-0.5 font-medium text-primary hover:bg-row-hover disabled:opacity-50"
                      >
                        {t('common.retry')}
                      </button>
                    ) : null}
                  </div>
                ) : hasMoreChanged && onLoadMoreChanged ? (
                  <button
                    type="button"
                    data-pact-cr-load-more-changed
                    disabled={loadingMoreChanged}
                    onClick={onLoadMoreChanged}
                    className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                  >
                    {loadingMoreChanged ? t('changes.loading_more') : t('changes.load_more_files')}
                  </button>
                ) : null}
              </div>
            )
          ) : trimmedFilter ? (
            searching && searchHits.length === 0 ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.loading')}
              </p>
            ) : searchHits.length === 0 ? (
              <p className="px-3 py-6 text-center text-caption text-tertiary">
                {t('code_review.explorer.empty_filter')}
              </p>
            ) : (
              <ul className="space-y-0.5">
                {searchHits.map((hit) => {
                  const isActive = activePath === hit.path
                  return (
                    <li key={hit.path}>
                      <button
                        type="button"
                        data-pact-cr-filter-hit={hit.path}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-caption ${
                          isActive
                            ? 'bg-accent-soft text-primary'
                            : 'text-primary hover:bg-row-hover'
                        }`}
                        onClick={() => onSelectProjectFile(hit.path, false)}
                        onDoubleClick={() => onSelectProjectFile(hit.path, true)}
                      >
                        <FileCode2
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-secondary"
                          strokeWidth={1.75}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{hit.name}</span>
                          {hit.parentDir ? (
                            <span className="block truncate font-mono text-[10.5px] text-tertiary">
                              {compactDirectoryLabel(hit.parentDir)}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )
          ) : (
            <div className="space-y-0.5">
              {resolvedScopeLabel ? (
                <div
                  data-pact-cr-scope-root-label
                  className="mb-1 flex items-center gap-1.5 px-2 py-1 font-mono text-[11px] font-medium text-tertiary"
                  title={t('code_review.explorer.scope_root_badge', { name: resolvedScopeLabel })}
                >
                  <FolderRoot aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
                  <span className="truncate">{resolvedScopeLabel}</span>
                </div>
              ) : null}
              {renderDirEntries('', 0)}
            </div>
          )}
        </div>
      </ScrollArea>
    </aside>
  )
}
