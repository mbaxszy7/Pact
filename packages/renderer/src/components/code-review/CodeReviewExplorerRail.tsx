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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_QUERY_MAX_CHARS,
  type ProjectDirectoryEntry,
  type WorkspaceFileChange,
  type WorkspaceFileSearchHit,
  type WorkspaceTextSearchHit,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { FILE_KIND_BADGE, splitFilePath } from '../project-file/workspace-changes-helpers'
import { ScrollArea } from '../ui/ScrollArea'

export interface CodeReviewExplorerRailProps {
  readonly sessionId: string
  readonly leaseId?: string | undefined
  readonly projectId: string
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
  sessionId,
  leaseId,
  projectId,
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
  const hasAnyChanged = Math.max(totalChangedCount ?? changedFiles.length, changedFiles.length) > 0
  const [railTab, setRailTab] = useState<'changed' | 'files' | 'search'>(() =>
    exploreOnly || (!changedLoading && !changedError && !hasAnyChanged) ? 'files' : 'changed',
  )
  const [userChoseTab, setUserChoseTab] = useState(false)
  const [selectedSearchHitKey, setSelectedSearchHitKey] = useState<string | undefined>(undefined)
  const [filesEverOpened, setFilesEverOpened] = useState(
    () => exploreOnly || (!changedLoading && !changedError && !hasAnyChanged),
  )
  const [handledSearchFocusNonce, setHandledSearchFocusNonce] = useState(searchFocusNonce)
  if (searchFocusNonce > 0 && searchFocusNonce !== handledSearchFocusNonce) {
    setHandledSearchFocusNonce(searchFocusNonce)
    setUserChoseTab(true)
    setRailTab('search')
  }
  const autoFilesTab =
    !userChoseTab && !changedLoading && !changedError && !hasAnyChanged && railTab === 'changed'
  const effectiveRailTab: 'changed' | 'files' | 'search' =
    (exploreOnly && railTab === 'changed') || autoFilesTab ? 'files' : railTab
  const effectiveFilesEverOpened = filesEverOpened || effectiveRailTab === 'files'
  const [filterQuery, setFilterQuery] = useState('')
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
  const [includeIgnored, setIncludeIgnored] = useState(false)
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set(['']))
  const [revealedTreeKey, setRevealedTreeKey] = useState<string | undefined>(undefined)
  const [dirNodes, setDirNodes] = useState<ReadonlyMap<string, DirNodeState>>(() => new Map())
  const expandedDirsRef = useRef(expandedDirs)
  const activePathRef = useRef(activePath)
  const inFlightDirsRef = useRef(new Set<string>())
  const failedAutoRevealDirsRef = useRef(new Set<string>())
  const [resolvedScopeLabel, setResolvedScopeLabel] = useState<string | undefined>(scopeRootLabel)
  const [searchState, setSearchState] = useState<
    { readonly key: string; readonly hits: readonly WorkspaceFileSearchHit[] } | undefined
  >(undefined)
  const searchSeqRef = useRef(0)
  const dirEpochRef = useRef(0)
  const lastRefreshNonceRef = useRef(refreshNonce)
  const mountedRef = useRef(true)
  const listViewportRef = useRef<HTMLDivElement>(null)
  const lastScrolledTargetRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    expandedDirsRef.current = expandedDirs
  }, [expandedDirs])

  useEffect(() => {
    activePathRef.current = activePath
  }, [activePath])

  const changedKindByPath = new Map(changedFiles.map((file) => [file.path, file.kind]))

  const loadDirectory = useCallback(
    async (relativePath: string, cursor?: string, append = false): Promise<void> => {
      const epoch = dirEpochRef.current
      const flightKey = `${epoch}:${relativePath}:${cursor ?? ''}`
      if (inFlightDirsRef.current.has(flightKey)) return
      inFlightDirsRef.current.add(flightKey)
      setDirNodes((prev) => {
        const current = prev.get(relativePath)
        const next = new Map(prev)
        next.set(relativePath, {
          entries: append ? (current?.entries ?? []) : [],
          loading: true,
          nextCursor: current?.nextCursor ?? null,
        })
        return next
      })
      try {
        const result = await window.pact.listProjectDirectory?.({
          sessionId,
          relativePath,
          includeIgnored,
          ...(cursor ? { cursor } : {}),
        })
        if (epoch !== dirEpochRef.current) return
        if (!result || !result.ok) {
          const message =
            result && !result.ok ? result.error.message : t('file.preview.unavailable')
          setDirNodes((prev) => {
            const current = prev.get(relativePath)
            const next = new Map(prev)
            next.set(relativePath, {
              entries: append ? (current?.entries ?? []) : [],
              loading: false,
              nextCursor: append ? (cursor ?? current?.nextCursor ?? null) : null,
              error: message,
            })
            return next
          })
          return
        }
        setResolvedScopeLabel(result.value.scopeRootLabel)
        setDirNodes((prev) => {
          const existing = append ? (prev.get(relativePath)?.entries ?? []) : []
          const seen = new Set(existing.map((e) => e.relativePath))
          const merged = [
            ...existing,
            ...result.value.entries.filter((entry) => !seen.has(entry.relativePath)),
          ]
          const next = new Map(prev)
          next.set(relativePath, {
            entries: merged,
            loading: false,
            nextCursor: result.value.nextCursor,
          })
          return pruneCollapsedDirNodes(next, expandedDirsRef.current)
        })
      } catch (error) {
        if (epoch !== dirEpochRef.current) return
        const message = error instanceof Error ? error.message : t('file.preview.unavailable')
        setDirNodes((prev) => {
          const current = prev.get(relativePath)
          const next = new Map(prev)
          next.set(relativePath, {
            entries: append ? (current?.entries ?? []) : [],
            loading: false,
            nextCursor: append ? (cursor ?? current?.nextCursor ?? null) : null,
            error: message,
          })
          return next
        })
      } finally {
        inFlightDirsRef.current.delete(flightKey)
      }
    },
    [includeIgnored, sessionId, t],
  )

  // Lazy-load root directory ONLY after the user switches to the Files tab (zero wasted worker spawn on Changed open).
  // Preserve user-expanded folders on background/manual refresh (prioritizing activePath ancestors) and merge without
  // overwriting concurrently fetched folders.
  useEffect(() => {
    if (!effectiveFilesEverOpened) return undefined
    let cancelled = false
    const isRefresh = lastRefreshNonceRef.current !== refreshNonce
    lastRefreshNonceRef.current = refreshNonce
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
    const overflowedExpanded = orderedNonRoot.slice(MAX_REFRESHED_EXPANDED_DIRS)
    const dirsToLoad = ['', ...keptNonRoot]
    for (const dir of dirsToLoad) inFlightDirsRef.current.add(`${epoch}:${dir}:`)
    void (async () => {
      try {
        const results: Array<{
          dir: string
          result:
            | Awaited<ReturnType<NonNullable<typeof window.pact.listProjectDirectory>>>
            | undefined
          error: string | undefined
        }> = []
        // Serialize directory reads (1 at a time) to respect Utility's bounded directory-worker concurrency cap.
        for (const dir of dirsToLoad) {
          if (cancelled || epoch !== dirEpochRef.current) break
          try {
            // oxlint-disable-next-line no-await-in-loop -- Deliberately serialized to stay within Utility's directory-worker concurrency budget.
            const result = await window.pact.listProjectDirectory?.({
              sessionId,
              relativePath: dir,
              includeIgnored,
            })
            results.push({ dir, result, error: undefined })
          } catch (error) {
            results.push({
              dir,
              result: undefined,
              error: error instanceof Error ? error.message : t('file.preview.unavailable'),
            })
          }
        }
        if (cancelled || epoch !== dirEpochRef.current) return
        const missingExpanded = new Set<string>(isRefresh ? overflowedExpanded : [])
        const refreshedEntries = new Map<string, DirNodeState>()
        let nextScopeLabel: string | undefined
        for (const item of results) {
          if (item.result?.ok) {
            if (item.dir === '') nextScopeLabel = item.result.value.scopeRootLabel
            refreshedEntries.set(item.dir, {
              entries: item.result.value.entries,
              loading: false,
              nextCursor: item.result.value.nextCursor,
            })
          } else {
            const message =
              item.result && !item.result.ok
                ? item.result.error.message
                : (item.error ?? t('file.preview.unavailable'))
            if (item.dir !== '' && isRefresh) {
              missingExpanded.add(item.dir)
            } else {
              refreshedEntries.set(item.dir, {
                entries: [],
                loading: false,
                nextCursor: null,
                error: message,
              })
            }
          }
        }
        if (nextScopeLabel !== undefined) setResolvedScopeLabel(nextScopeLabel)
        if (missingExpanded.size > 0) {
          setExpandedDirs((prev) => {
            const next = new Set(prev)
            for (const missing of missingExpanded) next.delete(missing)
            return next
          })
        }
        setDirNodes((prev) => {
          const merged = new Map<string, DirNodeState>()
          // Keep directories loaded concurrently in this same epoch (e.g. user expand or ancestor reveal),
          // while pruning stale/missing dirs on refresh.
          for (const [dir, node] of prev) {
            if (
              !missingExpanded.has(dir) &&
              (dir === '' || expandedDirsRef.current.has(dir)) &&
              !refreshedEntries.has(dir)
            ) {
              merged.set(dir, node)
            }
          }
          for (const [dir, node] of refreshedEntries) {
            merged.set(dir, node)
          }
          return pruneCollapsedDirNodes(merged, expandedDirsRef.current)
        })
      } catch (error) {
        if (cancelled || epoch !== dirEpochRef.current) return
        setDirNodes((prev) => {
          const next = new Map(prev)
          next.set('', {
            entries: [],
            loading: false,
            nextCursor: null,
            error: error instanceof Error ? error.message : t('file.preview.unavailable'),
          })
          return next
        })
      } finally {
        for (const dir of dirsToLoad) inFlightDirsRef.current.delete(`${epoch}:${dir}:`)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [effectiveFilesEverOpened, includeIgnored, refreshNonce, sessionId, t])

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
  const missingAncestorsList = autoRevealDirs.filter(
    (dir) => expandedDirs.has(dir) && !dirNodes.has(dir),
  )
  const missingAncestorsFetchKey =
    missingAncestorsList.length > 0
      ? `${sessionId}\0${includeIgnored ? '1' : '0'}\0${missingAncestorsList.join('\0')}`
      : ''
  useEffect(() => {
    if (!missingAncestorsFetchKey) return undefined
    const epoch = dirEpochRef.current
    const [fetchSessionId, fetchIgnoredFlag, ...missing] = missingAncestorsFetchKey.split('\0')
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
          dir: string
          result:
            | Awaited<ReturnType<NonNullable<typeof window.pact.listProjectDirectory>>>
            | undefined
        }> = []
        // Serialize ancestor fetches (1 at a time) so deep paths never exceed Utility's directory-worker cap.
        for (const dir of toFetch) {
          if (!mountedRef.current || epoch !== dirEpochRef.current) break
          try {
            // oxlint-disable-next-line no-await-in-loop -- Deliberately serialized to stay within Utility's directory-worker concurrency budget.
            const result = await window.pact.listProjectDirectory?.({
              sessionId: fetchSessionId,
              relativePath: dir,
              includeIgnored: fetchIncludeIgnored,
            })
            results.push({ dir, result })
          } catch {
            results.push({ dir, result: undefined })
          }
        }
        if (!mountedRef.current || epoch !== dirEpochRef.current) return
        for (const { dir, result } of results) {
          if (result && !result.ok && result.error.code !== 'WORKSPACE_BUSY') {
            failedAutoRevealDirsRef.current.add(`${epoch}:${dir}`)
          }
        }
        setDirNodes((prev) => {
          let changed = false
          const next = new Map(prev)
          for (const { dir, result } of results) {
            if (!result?.ok) continue
            next.set(dir, {
              entries: result.value.entries,
              loading: false,
              nextCursor: result.value.nextCursor,
            })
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
    if (willExpand && (!existing || (existing.error && existing.entries.length === 0))) {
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
                  setExpandedDirs(new Set(['']))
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

      <ScrollArea className="min-h-0 flex-1" viewportClassName="px-2 pb-2">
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
