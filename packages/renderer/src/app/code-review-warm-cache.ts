import type { ProjectDirectoryEntry } from '@pact/contracts'

import type { CodeReviewNavigationEntry, CodeReviewScope } from './useCodeReviewWorkbench'

export const WARM_CACHE_TTL_MS = 15 * 60_000

// L1 Workbench View State budgets
export const MAX_WARM_WORKBENCH_SESSIONS = 8
export const MAX_WARM_WORKBENCH_TOTAL_BYTES = 128 * 1024

// L2 Explorer Files Tree budgets
export const MAX_WARM_EXPLORER_SESSIONS = 6
export const MAX_WARM_EXPLORER_NODES_PER_SESSION = 48
export const MAX_WARM_EXPLORER_ENTRIES_PER_SESSION = 2_000
export const MAX_WARM_EXPLORER_TOTAL_ENTRIES = 8_000
export const MAX_WARM_EXPLORER_TOTAL_BYTES = 4 * 1024 * 1024
export const MAX_WARM_EXPLORER_EXPANDED_INTENTS = 128

export interface WarmWorkspaceIdentity {
  readonly hostKey: string
  readonly projectId: string
  readonly sessionId: string
  readonly worktreeId?: string | undefined
  readonly workspaceGeneration?: number | undefined
}

export interface WarmEvictionFilter {
  readonly hostKey?: string | undefined
  readonly projectId?: string | undefined
  readonly sessionId?: string | undefined
  readonly worktreeId?: string | undefined
}

export type WorkspaceOnlyNavigationEntry = Extract<
  CodeReviewNavigationEntry,
  { readonly kind?: 'workspace' | undefined }
>

export interface WarmWorkbenchTab {
  readonly path: string
  readonly pinned: boolean
  readonly transient?: boolean | undefined
}

export interface WarmWorkbenchLocation {
  readonly lineStart: number
  readonly column?: number | undefined
  readonly endColumn?: number | undefined
  readonly nonce: number
}

export interface WarmWorkbenchViewSnapshot {
  readonly key: string
  readonly identity: WarmWorkspaceIdentity
  readonly scope: CodeReviewScope
  readonly noBaselineFallback?: boolean | undefined
  readonly openTabs: readonly WarmWorkbenchTab[]
  readonly activePath?: string | undefined
  readonly activeLocation?: WarmWorkbenchLocation | undefined
  readonly history: {
    readonly entries: readonly WorkspaceOnlyNavigationEntry[]
    readonly index: number
  }
  readonly lastUsedAt: number
  readonly expiresAt: number
  readonly estimatedBytes: number
}

export interface FrozenDirNodeState {
  readonly entries: readonly ProjectDirectoryEntry[]
  readonly nextCursor: string | null
  readonly error?: string | undefined
  readonly loadedPages?: number | undefined
  readonly stale?: boolean | undefined
}

export type WarmExplorerRailTab = 'changed' | 'files' | 'search'

export interface WarmExplorerSnapshot {
  readonly key: string
  readonly physicalWorkspaceKey: string
  readonly identity: WarmWorkspaceIdentity
  readonly dirNodes: ReadonlyMap<string, FrozenDirNodeState>
  readonly expandedDirs: ReadonlySet<string>
  readonly railTab: WarmExplorerRailTab
  readonly userChoseTab: boolean
  readonly filesEverOpened: boolean
  readonly includeIgnored: boolean
  readonly filterQuery: string
  readonly resolvedScopeLabel?: string | undefined
  readonly scrollTop: number
  readonly lastScrolledTarget?: string | undefined
  readonly workspaceChangeDigest: string
  readonly validatedRecoveryGeneration: number
  readonly dirty: boolean
  readonly lastUsedAt: number
  readonly expiresAt: number
  readonly entryCount: number
  readonly estimatedBytes: number
}

export function warmOwnerKey(hostKey: string, sessionId: string): string {
  return `${hostKey}:${sessionId}`
}

export function warmPhysicalWorkspaceKey(
  hostKey: string,
  projectId: string,
  worktreeId?: string,
): string {
  return `${hostKey}:${projectId}:${worktreeId ?? ''}`
}

export function warmExplorerCacheKey(
  hostKey: string,
  projectId: string,
  sessionId: string,
  worktreeId?: string,
): string {
  return `${hostKey}:${projectId}:${sessionId}:${worktreeId ?? ''}`
}

/**
 * Compact fixed-width 64-bit FNV-1a hex digest so cached Explorer snapshots never retain
 * unbounded raw `runsSig` strings across background sessions.
 */
export function hashWorkspaceChangeToken(token: string | undefined): string {
  if (!token) return ''
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < token.length; i += 1) {
    hash ^= BigInt(token.charCodeAt(i))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function estimateStringBytes(value: string | undefined | null): number {
  return value ? value.length * 2 + 16 : 0
}

function matchesEvictionFilter(
  identity: WarmWorkspaceIdentity,
  filter: WarmEvictionFilter,
): boolean {
  if (filter.hostKey !== undefined && identity.hostKey !== filter.hostKey) return false
  if (filter.projectId !== undefined && identity.projectId !== filter.projectId) return false
  if (filter.sessionId !== undefined && identity.sessionId !== filter.sessionId) return false
  if (filter.worktreeId !== undefined && (identity.worktreeId ?? '') !== filter.worktreeId) {
    return false
  }
  return (
    filter.hostKey !== undefined ||
    filter.projectId !== undefined ||
    filter.sessionId !== undefined ||
    filter.worktreeId !== undefined
  )
}

function sameWorkspaceIdentity(a: WarmWorkspaceIdentity, b: WarmWorkspaceIdentity): boolean {
  return (
    a.hostKey === b.hostKey &&
    a.projectId === b.projectId &&
    a.sessionId === b.sessionId &&
    (a.worktreeId ?? '') === (b.worktreeId ?? '') &&
    (a.workspaceGeneration ?? 0) === (b.workspaceGeneration ?? 0)
  )
}

export function stripDependencyNavigationHistory(history: {
  readonly entries: readonly CodeReviewNavigationEntry[]
  readonly index: number
}): {
  readonly entries: readonly WorkspaceOnlyNavigationEntry[]
  readonly index: number
} {
  const entries: WorkspaceOnlyNavigationEntry[] = []
  let mappedIndex = -1
  for (let i = 0; i < history.entries.length; i += 1) {
    const entry = history.entries[i]
    if (!entry || entry.kind === 'dependency') continue
    const nextIdx = entries.length
    entries.push({
      kind: 'workspace',
      path: entry.path,
      ...(entry.line !== undefined ? { line: entry.line } : {}),
      ...(entry.column !== undefined ? { column: entry.column } : {}),
      nonce: entry.nonce,
    })
    if (i <= history.index) mappedIndex = nextIdx
  }
  if (entries.length === 0) return { entries, index: -1 }
  if (mappedIndex < 0) mappedIndex = 0
  return { entries, index: Math.min(mappedIndex, entries.length - 1) }
}

export function estimateWorkbenchSnapshotBytes(
  snapshot: Omit<WarmWorkbenchViewSnapshot, 'estimatedBytes'>,
): number {
  let bytes =
    192 +
    estimateStringBytes(snapshot.key) +
    estimateStringBytes(snapshot.identity.hostKey) +
    estimateStringBytes(snapshot.identity.projectId) +
    estimateStringBytes(snapshot.identity.sessionId) +
    estimateStringBytes(snapshot.identity.worktreeId) +
    estimateStringBytes(snapshot.activePath)
  for (const tab of snapshot.openTabs) {
    bytes += 48 + estimateStringBytes(tab.path)
  }
  for (const entry of snapshot.history.entries) {
    bytes += 64 + estimateStringBytes(entry.path)
  }
  return bytes
}

export class WarmWorkbenchViewStore {
  private readonly entries = new Map<string, WarmWorkbenchViewSnapshot>()
  private totalBytes = 0

  constructor(
    private readonly maxSessions = MAX_WARM_WORKBENCH_SESSIONS,
    private readonly maxTotalBytes = MAX_WARM_WORKBENCH_TOTAL_BYTES,
    private readonly ttlMs = WARM_CACHE_TTL_MS,
  ) {}

  get size(): number {
    return this.entries.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  get(
    ownerKey: string,
    expectedIdentity: WarmWorkspaceIdentity,
    now = Date.now(),
  ): WarmWorkbenchViewSnapshot | undefined {
    this.pruneExpired(now)
    const found = this.entries.get(ownerKey)
    if (!found) return undefined
    if (found.expiresAt <= now || !sameWorkspaceIdentity(found.identity, expectedIdentity)) {
      this.deleteKey(ownerKey)
      return undefined
    }
    const refreshed: WarmWorkbenchViewSnapshot = {
      ...found,
      lastUsedAt: now,
      expiresAt: now + this.ttlMs,
    }
    this.entries.delete(ownerKey)
    this.entries.set(ownerKey, refreshed)
    return refreshed
  }

  set(
    input: {
      readonly identity: WarmWorkspaceIdentity
      readonly scope: CodeReviewScope
      readonly noBaselineFallback?: boolean | undefined
      readonly openTabs: readonly WarmWorkbenchTab[]
      readonly activePath?: string | undefined
      readonly activeLocation?: WarmWorkbenchLocation | undefined
      readonly history: {
        readonly entries: readonly CodeReviewNavigationEntry[]
        readonly index: number
      }
    },
    now = Date.now(),
  ): void {
    this.pruneExpired(now)
    const key = warmOwnerKey(input.identity.hostKey, input.identity.sessionId)
    let strippedHistory = stripDependencyNavigationHistory(input.history)
    let openTabs = input.openTabs.map((tab) => ({
      path: tab.path,
      pinned: tab.pinned,
      ...(tab.transient ? { transient: true } : {}),
    }))

    const buildRecord = (
      tabs: readonly WarmWorkbenchTab[],
      history: {
        readonly entries: readonly WorkspaceOnlyNavigationEntry[]
        readonly index: number
      },
    ): WarmWorkbenchViewSnapshot => {
      const base = {
        key,
        identity: { ...input.identity },
        scope: input.scope,
        ...(input.noBaselineFallback ? { noBaselineFallback: true } : {}),
        openTabs: tabs,
        ...(input.activePath !== undefined ? { activePath: input.activePath } : {}),
        ...(input.activeLocation !== undefined
          ? { activeLocation: { ...input.activeLocation } }
          : {}),
        history,
        lastUsedAt: now,
        expiresAt: now + this.ttlMs,
      }
      return {
        ...base,
        estimatedBytes: estimateWorkbenchSnapshotBytes(base),
      }
    }

    let record = buildRecord(openTabs, strippedHistory)
    // Degrade gracefully when a single snapshot exceeds total byte budget:
    // 1. drop oldest history entries first, preserving active path & tabs;
    // 2. if still over budget, drop non-active tabs;
    // 3. never truncate path strings.
    while (record.estimatedBytes > this.maxTotalBytes && strippedHistory.entries.length > 0) {
      const dropCount = Math.max(1, Math.ceil(strippedHistory.entries.length / 2))
      const nextEntries = strippedHistory.entries.slice(dropCount)
      const nextIndex =
        nextEntries.length === 0 ? -1 : Math.max(0, strippedHistory.index - dropCount)
      strippedHistory = { entries: nextEntries, index: nextIndex }
      record = buildRecord(openTabs, strippedHistory)
    }
    if (record.estimatedBytes > this.maxTotalBytes && openTabs.length > 1) {
      openTabs = input.activePath
        ? openTabs.filter((tab) => tab.path === input.activePath)
        : openTabs.slice(-1)
      record = buildRecord(openTabs, strippedHistory)
    }
    if (record.estimatedBytes > this.maxTotalBytes) {
      record = buildRecord([], { entries: [], index: -1 })
    }
    if (record.estimatedBytes > this.maxTotalBytes) {
      this.deleteKey(key)
      return
    }

    this.deleteKey(key)
    this.entries.set(key, record)
    this.totalBytes += record.estimatedBytes

    while (this.entries.size > this.maxSessions || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined || oldestKey === key) break
      this.deleteKey(oldestKey)
    }
  }

  evict(filter: WarmEvictionFilter): number {
    let removed = 0
    for (const [key, value] of this.entries) {
      if (matchesEvictionFilter(value.identity, filter)) {
        this.deleteKey(key)
        removed += 1
      }
    }
    return removed
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0
    for (const [key, value] of this.entries) {
      if (value.expiresAt <= now) {
        this.deleteKey(key)
        removed += 1
      }
    }
    return removed
  }

  nearestExpiry(): number | undefined {
    let earliest: number | undefined
    for (const value of this.entries.values()) {
      if (earliest === undefined || value.expiresAt < earliest) earliest = value.expiresAt
    }
    return earliest
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key)
    if (!existing) return
    this.entries.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - existing.estimatedBytes)
  }
}

function ancestorDirsOfPath(filePath: string | undefined): Set<string> {
  const dirs = new Set<string>([''])
  if (!filePath) return dirs
  const parts = filePath.split('/').filter(Boolean)
  let prefix = ''
  for (let i = 0; i < Math.min(parts.length - 1, 32); i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]!}` : parts[i]!
    dirs.add(prefix)
  }
  return dirs
}

function estimateDirNodeBytes(dir: string, node: FrozenDirNodeState): number {
  let bytes =
    96 +
    estimateStringBytes(dir) +
    estimateStringBytes(node.nextCursor) +
    estimateStringBytes(node.error)
  for (const entry of node.entries) {
    bytes += 80 + estimateStringBytes(entry.name) + estimateStringBytes(entry.relativePath)
  }
  return bytes
}

export function estimateExplorerSnapshotBytes(
  snapshot: Omit<WarmExplorerSnapshot, 'entryCount' | 'estimatedBytes'>,
): { readonly entryCount: number; readonly estimatedBytes: number } {
  let entryCount = 0
  let bytes =
    256 +
    estimateStringBytes(snapshot.key) +
    estimateStringBytes(snapshot.physicalWorkspaceKey) +
    estimateStringBytes(snapshot.identity.hostKey) +
    estimateStringBytes(snapshot.identity.projectId) +
    estimateStringBytes(snapshot.identity.sessionId) +
    estimateStringBytes(snapshot.identity.worktreeId) +
    estimateStringBytes(snapshot.filterQuery) +
    estimateStringBytes(snapshot.resolvedScopeLabel) +
    estimateStringBytes(snapshot.lastScrolledTarget) +
    estimateStringBytes(snapshot.workspaceChangeDigest)

  for (const dir of snapshot.expandedDirs) {
    bytes += 24 + estimateStringBytes(dir)
  }
  for (const [dir, node] of snapshot.dirNodes) {
    entryCount += node.entries.length
    bytes += estimateDirNodeBytes(dir, node)
  }
  return { entryCount, estimatedBytes: bytes }
}

function trimDirNodesToBudget(
  dirNodes: ReadonlyMap<string, FrozenDirNodeState>,
  expandedDirs: ReadonlySet<string>,
  activePath: string | undefined,
  maxNodes: number,
  maxEntries: number,
  maxBytes: number,
): Map<string, FrozenDirNodeState> {
  const priorityAncestors = ancestorDirsOfPath(activePath)
  const rank = (dir: string): number => {
    if (dir === '') return 0
    if (priorityAncestors.has(dir)) return 1
    if (expandedDirs.has(dir)) return 2
    return 3
  }
  const ordered = [...dirNodes.entries()].toSorted(([a], [b]) => rank(a) - rank(b))
  const kept = new Map<string, FrozenDirNodeState>()
  let entries = 0
  let bytes = 0
  for (const [dir, node] of ordered) {
    const nodeEntries = node.entries.length
    const nodeBytes = estimateDirNodeBytes(dir, node)
    if (
      kept.size >= maxNodes ||
      (kept.size > 0 && (entries + nodeEntries > maxEntries || bytes + nodeBytes > maxBytes))
    ) {
      continue
    }
    if (kept.size === 0 && (nodeEntries > maxEntries || nodeBytes > maxBytes)) {
      // Even root alone cannot exceed total hard byte/entry budget.
      continue
    }
    kept.set(dir, node)
    entries += nodeEntries
    bytes += nodeBytes
  }
  return kept
}

function capExpandedDirs(
  expandedDirs: ReadonlySet<string>,
  activePath: string | undefined,
  maxIntents = MAX_WARM_EXPLORER_EXPANDED_INTENTS,
): Set<string> {
  if (expandedDirs.size <= maxIntents) return new Set(expandedDirs)
  const priorityAncestors = ancestorDirsOfPath(activePath)
  const next = new Set<string>([''])
  for (const dir of priorityAncestors) {
    if (expandedDirs.has(dir)) next.add(dir)
  }
  for (const dir of expandedDirs) {
    if (next.size >= maxIntents) break
    next.add(dir)
  }
  return next
}

export class WarmExplorerTreeStore {
  private readonly entries = new Map<string, WarmExplorerSnapshot>()
  private readonly activeWriters = new Map<symbol, WarmWorkspaceIdentity>()
  private readonly workspaceMutationListeners = new Map<string, Set<() => void>>()
  private totalEntries = 0
  private totalBytes = 0

  constructor(
    private readonly maxSessions = MAX_WARM_EXPLORER_SESSIONS,
    private readonly maxNodesPerSession = MAX_WARM_EXPLORER_NODES_PER_SESSION,
    private readonly maxEntriesPerSession = MAX_WARM_EXPLORER_ENTRIES_PER_SESSION,
    private readonly maxTotalEntries = MAX_WARM_EXPLORER_TOTAL_ENTRIES,
    private readonly maxTotalBytes = MAX_WARM_EXPLORER_TOTAL_BYTES,
    private readonly ttlMs = WARM_CACHE_TTL_MS,
  ) {}

  registerActiveWriter(identity: WarmWorkspaceIdentity): symbol {
    const token = Symbol('warm-explorer-writer')
    this.activeWriters.set(token, { ...identity })
    return token
  }

  unregisterActiveWriter(token: symbol): void {
    this.activeWriters.delete(token)
  }

  subscribeWorkspaceMutation(physicalWorkspaceKey: string, listener: () => void): () => void {
    let listeners = this.workspaceMutationListeners.get(physicalWorkspaceKey)
    if (!listeners) {
      listeners = new Set()
      this.workspaceMutationListeners.set(physicalWorkspaceKey, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.workspaceMutationListeners.get(physicalWorkspaceKey)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.workspaceMutationListeners.delete(physicalWorkspaceKey)
      }
    }
  }

  get size(): number {
    return this.entries.size
  }

  get entriesCount(): number {
    return this.totalEntries
  }

  get bytes(): number {
    return this.totalBytes
  }

  get(
    key: string,
    expected: {
      readonly identity: WarmWorkspaceIdentity
      readonly workspaceChangeDigest: string
      readonly recoveryGeneration: number
    },
    now = Date.now(),
  ): WarmExplorerSnapshot | undefined {
    this.pruneExpired(now)
    const found = this.entries.get(key)
    if (!found) return undefined
    if (found.expiresAt <= now || !sameWorkspaceIdentity(found.identity, expected.identity)) {
      this.deleteKey(key)
      return undefined
    }
    const digestChanged = Boolean(
      found.workspaceChangeDigest &&
      expected.workspaceChangeDigest &&
      found.workspaceChangeDigest !== expected.workspaceChangeDigest,
    )
    const mutatedWhileAway =
      found.dirty ||
      digestChanged ||
      found.validatedRecoveryGeneration !== expected.recoveryGeneration
    const refreshed: WarmExplorerSnapshot = {
      ...found,
      dirty: mutatedWhileAway,
      lastUsedAt: now,
      expiresAt: now + this.ttlMs,
    }
    this.entries.delete(key)
    this.entries.set(key, refreshed)
    return refreshed
  }

  freeze(
    input: {
      readonly identity: WarmWorkspaceIdentity
      readonly dirNodes: ReadonlyMap<string, FrozenDirNodeState>
      readonly expandedDirs: ReadonlySet<string>
      readonly railTab: WarmExplorerRailTab
      readonly userChoseTab: boolean
      readonly filesEverOpened: boolean
      readonly includeIgnored: boolean
      readonly filterQuery: string
      readonly resolvedScopeLabel?: string | undefined
      readonly scrollTop: number
      readonly lastScrolledTarget?: string | undefined
      readonly workspaceChangeDigest: string
      readonly validatedRecoveryGeneration: number
      readonly dirty: boolean
      readonly activePath?: string | undefined
    },
    now = Date.now(),
    writerToken?: symbol,
  ): void {
    if (writerToken !== undefined && !this.activeWriters.has(writerToken)) {
      return
    }
    this.pruneExpired(now)
    const key = warmExplorerCacheKey(
      input.identity.hostKey,
      input.identity.projectId,
      input.identity.sessionId,
      input.identity.worktreeId,
    )
    const physicalWorkspaceKey = warmPhysicalWorkspaceKey(
      input.identity.hostKey,
      input.identity.projectId,
      input.identity.worktreeId,
    )
    const cappedExpanded = capExpandedDirs(input.expandedDirs, input.activePath)
    // Trim frozen nodes per session without ever erasing user expansion intents (`expandedDirs`).
    const trimmedNodes = trimDirNodesToBudget(
      input.dirNodes,
      cappedExpanded,
      input.activePath,
      this.maxNodesPerSession,
      this.maxEntriesPerSession,
      Math.floor(this.maxTotalBytes * 0.65),
    )

    const base = {
      key,
      physicalWorkspaceKey,
      identity: { ...input.identity },
      dirNodes: trimmedNodes,
      expandedDirs: cappedExpanded,
      railTab: input.railTab,
      userChoseTab: input.userChoseTab,
      filesEverOpened: input.filesEverOpened,
      includeIgnored: input.includeIgnored,
      filterQuery: input.filterQuery,
      ...(input.resolvedScopeLabel !== undefined
        ? { resolvedScopeLabel: input.resolvedScopeLabel }
        : {}),
      scrollTop: Math.max(0, Math.round(input.scrollTop)),
      ...(input.lastScrolledTarget !== undefined
        ? { lastScrolledTarget: input.lastScrolledTarget }
        : {}),
      workspaceChangeDigest: input.workspaceChangeDigest,
      validatedRecoveryGeneration: input.validatedRecoveryGeneration,
      dirty: input.dirty,
      lastUsedAt: now,
      expiresAt: now + this.ttlMs,
    }
    const measured = estimateExplorerSnapshotBytes(base)
    if (measured.estimatedBytes > this.maxTotalBytes) {
      // Degenerate single record > global byte budget -> drop cached dirNodes but keep minimal intent if it fits.
      const minimalBase = { ...base, dirNodes: new Map<string, FrozenDirNodeState>() }
      const minimalMeasured = estimateExplorerSnapshotBytes(minimalBase)
      if (minimalMeasured.estimatedBytes > this.maxTotalBytes) {
        this.deleteKey(key)
        return
      }
      this.insertBounded(key, { ...minimalBase, ...minimalMeasured })
      return
    }
    this.insertBounded(key, { ...base, ...measured })
  }

  markWorkspaceDirty(physicalWorkspaceKey: string): void {
    for (const [key, value] of this.entries) {
      if (value.physicalWorkspaceKey === physicalWorkspaceKey && !value.dirty) {
        this.entries.set(key, { ...value, dirty: true })
      }
    }
    const listeners = this.workspaceMutationListeners.get(physicalWorkspaceKey)
    if (listeners) {
      for (const listener of listeners) {
        listener()
      }
    }
  }

  evict(filter: WarmEvictionFilter): number {
    let removed = 0
    for (const [key, value] of this.entries) {
      if (matchesEvictionFilter(value.identity, filter)) {
        this.deleteKey(key)
        removed += 1
      }
    }
    // Targeted revocation: revoke ONLY matching active writers so deleting session B or another
    // remote host never blocks unrelated mounted session A from freezing its latest state.
    for (const [token, identity] of this.activeWriters) {
      if (matchesEvictionFilter(identity, filter)) {
        this.activeWriters.delete(token)
      }
    }
    return removed
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0
    for (const [key, value] of this.entries) {
      if (value.expiresAt <= now) {
        this.deleteKey(key)
        removed += 1
      }
    }
    return removed
  }

  clear(): void {
    this.activeWriters.clear()
    this.entries.clear()
    this.totalEntries = 0
    this.totalBytes = 0
  }

  private insertBounded(key: string, record: WarmExplorerSnapshot): void {
    this.deleteKey(key)
    this.entries.set(key, record)
    this.totalEntries += record.entryCount
    this.totalBytes += record.estimatedBytes

    // First trim non-root cached dirNodes from the oldest background sessions, then evict LRU sessions.
    while (
      this.entries.size > this.maxSessions ||
      this.totalEntries > this.maxTotalEntries ||
      this.totalBytes > this.maxTotalBytes
    ) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined || oldestKey === key) break
      if (this.entries.size <= this.maxSessions) {
        const oldest = this.entries.get(oldestKey)
        if (oldest && oldest.dirNodes.size > 1) {
          const reducedNodes = new Map<string, FrozenDirNodeState>()
          const rootNode = oldest.dirNodes.get('')
          if (rootNode) reducedNodes.set('', rootNode)
          if (reducedNodes.size < oldest.dirNodes.size) {
            const nextBase = { ...oldest, dirNodes: reducedNodes }
            const measured = estimateExplorerSnapshotBytes(nextBase)
            const reduced: WarmExplorerSnapshot = { ...nextBase, ...measured }
            this.totalEntries += reduced.entryCount - oldest.entryCount
            this.totalBytes += reduced.estimatedBytes - oldest.estimatedBytes
            this.entries.set(oldestKey, reduced)
            continue
          }
        }
      }
      this.deleteKey(oldestKey)
    }
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key)
    if (!existing) return
    this.entries.delete(key)
    this.totalEntries = Math.max(0, this.totalEntries - existing.entryCount)
    this.totalBytes = Math.max(0, this.totalBytes - existing.estimatedBytes)
  }
}
