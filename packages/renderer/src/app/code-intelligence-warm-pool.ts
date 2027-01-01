import type {
  CodeIntelligenceChanged,
  CodeServerStatus,
  ConfigureCodeIntelligenceServerInput,
  CustomCodeServer,
  DesktopBridge,
  ReprobeCodeIntelligenceServerResult,
} from '@pact/contracts'

import {
  WARM_CACHE_TTL_MS,
  warmOwnerKey,
  warmPhysicalWorkspaceKey,
  type WarmEvictionFilter,
} from './code-review-warm-cache'
import {
  matchServerIdForPath,
  mergeCodeServerStatuses,
  type CodeIntelligenceController,
  type ConfigureCodeServerDraft,
  type SyncedCodeDocument,
} from './useCodeIntelligence'

export const MAX_WARM_CODE_INTELLIGENCE_LEASES = 4

const EMPTY_STATUSES: readonly CodeServerStatus[] = []
const EMPTY_CUSTOM_SERVERS: readonly CustomCodeServer[] = []
const MAX_RETRY_ATTACH_ON_STALE_LEASE = 1

export interface WarmLeaseDescriptor {
  readonly hostKey: string
  readonly projectId: string
  readonly sessionId: string
  readonly worktreeId?: string | undefined
  readonly workspaceIdentity: string
  readonly recoveryGeneration: number
}

interface WarmLeaseRecord {
  readonly key: string
  readonly hostKey: string
  readonly projectId: string
  readonly sessionId: string
  readonly worktreeId?: string | undefined
  readonly workspaceIdentity: string
  readonly recoveryGeneration: number
  readonly physicalWorkspaceKey: string
  token: number
  leaseId: string | undefined
  workspaceGeneration: string | undefined
  statuses: readonly CodeServerStatus[]
  customServers: readonly CustomCodeServer[]
  settingsRevision: number
  revisionReady: boolean
  loading: boolean
  reprobing: boolean
  reprobeInFlight: number
  activeForeground: boolean
  holdSync: boolean
  settingsDirty: boolean
  serverNeedsResync: boolean
  staleLeaseRetries: number
  attachInFlight: Promise<string | undefined> | undefined
  refreshInFlight: { promise: Promise<boolean>; dirty: boolean } | undefined
  pushWatchers: Set<Map<string, CodeServerStatus>>
  snapshotEpoch: number
  confirmedDocsKey: string
  inFlightSyncDocsKey: string | undefined
  desiredDocsKey: string
  desiredDocs: readonly SyncedCodeDocument[]
  hasDesiredDocs: boolean
  syncSeq: number
  lastUsedAt: number
  expiresAt: number
}

export interface WarmLeasePublicSnapshot {
  readonly leaseId: string | undefined
  readonly workspaceGeneration: string | undefined
  readonly statuses: readonly CodeServerStatus[]
  readonly customServers: readonly CustomCodeServer[]
  readonly settingsRevision: number
  readonly loading: boolean
  readonly reprobing: boolean
  readonly toastDismissEpoch: number
}

const EMPTY_SNAPSHOT: WarmLeasePublicSnapshot = {
  leaseId: undefined,
  workspaceGeneration: undefined,
  statuses: EMPTY_STATUSES,
  customServers: EMPTY_CUSTOM_SERVERS,
  settingsRevision: 0,
  loading: false,
  reprobing: false,
  toastDismissEpoch: 0,
}

function preserveNewerRuntimePushes(
  snapshot: readonly CodeServerStatus[],
  pushed: ReadonlyMap<string, CodeServerStatus>,
): readonly CodeServerStatus[] {
  if (pushed.size === 0) return snapshot
  const byId = new Map(snapshot.map((item) => [item.serverId, item]))
  const overlay: CodeServerStatus[] = []
  for (const item of pushed.values()) {
    const snap = byId.get(item.serverId)
    if (!snap || (snap.availability !== 'builtin' && snap.availability !== 'available')) continue
    overlay.push(item)
  }
  return overlay.length > 0 ? mergeCodeServerStatuses(snapshot, overlay) : snapshot
}

function documentsSignature(docs: readonly SyncedCodeDocument[]): string {
  if (docs.length === 0) return ''
  return docs
    .map((d) => `${d.relativePath}\0${d.expectedContentHash ?? ''}\0${d.sourceKind}`)
    .join('\n')
}

function dedupeDocuments(docs: readonly SyncedCodeDocument[]): SyncedCodeDocument[] {
  const deduped: SyncedCodeDocument[] = []
  const seen = new Set<string>()
  for (const doc of docs) {
    if (!doc.relativePath || seen.has(doc.relativePath)) continue
    seen.add(doc.relativePath)
    deduped.push(doc)
    if (deduped.length >= 16) break
  }
  return deduped
}

/**
 * Bounded multi-session / multi-project warm Code Intelligence lease pool for the active host.
 *
 * Architecture invariants:
 * - Zero DOM, zero Monaco models; isolated from `App.tsx` renders.
 * - Single shared `window.pact.onCodeIntelligenceChanged` subscription while pool is non-empty.
 * - Single nearest-expiry `setTimeout` while any background lease exists (`0` timers when idle).
 * - Respects Main `ActiveHostRouter` host-switch revocation contract: switching `activeHostKey`
 *   locally drops previous-host handles without sending misrouted cross-host release RPCs.
 * - Prevents stale overlay contamination across sibling sessions sharing the same physical
 *   workspace (`hostKey + projectId + worktreeId`).
 */
export class CodeIntelligenceWarmPool {
  private readonly records = new Map<string, WarmLeaseRecord>()
  private readonly snapshots = new Map<string, WarmLeasePublicSnapshot>()
  private readonly listeners = new Set<() => void>()
  private readonly dismissedToasts = new Set<string>()
  private toastDismissEpoch = 0
  private emptySnapshot: WarmLeasePublicSnapshot = EMPTY_SNAPSHOT
  private activeHostKey = 'local'
  private hostConnectionGen = 1
  private unsubscribeChanged: (() => void) | undefined
  private expiryTimer: number | undefined
  private readonly releaseRetryTimers = new Set<number>()
  private nextToken = 1
  private disposed = false

  constructor(
    private readonly maxLeases = MAX_WARM_CODE_INTELLIGENCE_LEASES,
    private readonly ttlMs = WARM_CACHE_TTL_MS,
  ) {}

  get size(): number {
    return this.records.size
  }

  get hasActiveSubscription(): boolean {
    return Boolean(this.unsubscribeChanged)
  }

  get hasScheduledExpiryTimer(): boolean {
    return this.expiryTimer !== undefined
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot(key: string): WarmLeasePublicSnapshot {
    return this.snapshots.get(key) ?? this.emptySnapshot
  }

  /**
   * Called whenever `activeHostKey` switches (`Local <-> Remote` or `Remote A <-> Remote B`).
   * Main `ActiveHostRouter.onWorkspaceSwitched` already revokes previous-host leases on switch,
   * so we drop non-matching host records locally without sending misrouted release RPCs.
   */
  syncActiveHost(hostKey: string): void {
    if (this.activeHostKey === hostKey) return
    this.activeHostKey = hostKey
    this.hostConnectionGen += 1
    this.clearReleaseRetryTimers()
    let changed = false
    for (const [key, record] of this.records) {
      if (record.hostKey !== hostKey) {
        this.dropRecordLocally(key, record)
        changed = true
      }
    }
    if (changed) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
  }

  /**
   * Local Utility restart: drop only local records created before `beforeRecoveryGeneration`
   * (or all local records if omitted) so bottom-up child `useEffect` re-attaches for the new
   * generation are never destroyed by the parent's recovery effect.
   */
  invalidateLocalUtility(beforeRecoveryGeneration?: number): void {
    if (this.activeHostKey === 'local') {
      this.hostConnectionGen += 1
      this.clearReleaseRetryTimers()
    }
    let changed = false
    for (const [key, record] of this.records) {
      if (
        record.hostKey === 'local' &&
        (beforeRecoveryGeneration === undefined ||
          record.recoveryGeneration < beforeRecoveryGeneration)
      ) {
        this.dropRecordLocally(key, record)
        changed = true
      }
    }
    if (changed) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
  }

  /**
   * Remote host disconnect/reconnect/removal: drop records for `hostKey` locally without sending
   * release RPCs on a torn-down connection. When `beforeRecoveryGeneration` is provided (reconnect),
   * preserve foreground records already attached for the new recovery generation.
   */
  invalidateHostConnection(hostKey: string, beforeRecoveryGeneration?: number): void {
    if (this.activeHostKey === hostKey) {
      this.hostConnectionGen += 1
      this.clearReleaseRetryTimers()
    }
    let changed = false
    for (const [key, record] of this.records) {
      if (
        record.hostKey === hostKey &&
        (beforeRecoveryGeneration === undefined ||
          record.recoveryGeneration < beforeRecoveryGeneration)
      ) {
        this.dropRecordLocally(key, record)
        changed = true
      }
    }
    if (beforeRecoveryGeneration === undefined) {
      this.clearDismissedToastsForHost(hostKey)
      this.reconcileSubscriptionAndTimer()
    }
    if (changed) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
  }

  /**
   * Releases background warm leases on a mutated physical workspace so an old in-memory LSP
   * overlay can never shadow freshly modified files on disk for sibling or returning sessions.
   */
  invalidateBackgroundWorkspace(physicalWorkspaceKey: string, exceptKey?: string): void {
    let changed = false
    for (const [key, record] of this.records) {
      if (
        record.physicalWorkspaceKey === physicalWorkspaceKey &&
        !record.activeForeground &&
        key !== exceptKey
      ) {
        this.releaseAndDelete(key, record)
        changed = true
      }
    }
    if (changed) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
  }

  evict(filter: WarmEvictionFilter): number {
    let removed = 0
    for (const [key, record] of this.records) {
      if (filter.hostKey !== undefined && record.hostKey !== filter.hostKey) continue
      if (filter.projectId !== undefined && record.projectId !== filter.projectId) continue
      if (filter.sessionId !== undefined && record.sessionId !== filter.sessionId) continue
      if (filter.worktreeId !== undefined && (record.worktreeId ?? '') !== filter.worktreeId) {
        continue
      }
      if (
        filter.hostKey === undefined &&
        filter.projectId === undefined &&
        filter.sessionId === undefined &&
        filter.worktreeId === undefined
      ) {
        continue
      }
      this.releaseAndDelete(key, record)
      this.clearDismissedToastsForSession(record.hostKey, record.sessionId)
      removed += 1
    }
    if (filter.sessionId !== undefined) {
      this.clearDismissedToastsForSession(filter.hostKey, filter.sessionId)
    } else if (filter.hostKey !== undefined && filter.projectId === undefined) {
      this.clearDismissedToastsForHost(filter.hostKey)
    }
    if (removed > 0) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
    return removed
  }

  pruneExpired(now = Date.now()): number {
    let removed = 0
    for (const [key, record] of this.records) {
      if (!record.activeForeground && record.expiresAt <= now) {
        this.releaseAndDelete(key, record)
        removed += 1
      }
    }
    if (removed > 0) {
      this.reconcileSubscriptionAndTimer()
      this.emitChange()
    }
    return removed
  }

  activateForeground(descriptor: WarmLeaseDescriptor, now = Date.now()): string {
    this.syncActiveHost(descriptor.hostKey)
    this.pruneExpired(now)

    const key = warmOwnerKey(descriptor.hostKey, descriptor.sessionId)
    const physicalWorkspaceKey = warmPhysicalWorkspaceKey(
      descriptor.hostKey,
      descriptor.projectId,
      descriptor.worktreeId,
    )

    // Ensure no sibling background session on the same physical workspace retains a stale overlay.
    this.invalidateBackgroundWorkspace(physicalWorkspaceKey, key)

    const existing = this.records.get(key)
    const identityMatches =
      existing &&
      existing.hostKey === descriptor.hostKey &&
      existing.projectId === descriptor.projectId &&
      (existing.worktreeId ?? '') === (descriptor.worktreeId ?? '') &&
      existing.workspaceIdentity === descriptor.workspaceIdentity &&
      existing.recoveryGeneration === descriptor.recoveryGeneration

    if (existing && identityMatches) {
      const wasBackground = !existing.activeForeground
      // Promote to MRU and activate foreground at 0ms using warm lease & cached statuses.
      this.records.delete(key)
      existing.activeForeground = true
      existing.lastUsedAt = now
      existing.expiresAt = Number.POSITIVE_INFINITY
      if (wasBackground) {
        // Treat every background -> foreground return as one bounded single-flight sync check:
        // unchanged hashes are a zero-LSP-notification no-op in backend `commitDocument()`, while
        // servers evicted by 3-slot LRU (even if a push was missed) re-acquire transparently.
        existing.serverNeedsResync = true
        existing.staleLeaseRetries = 0
      }
      this.records.set(key, existing)
      this.publishSnapshot(existing)
      this.reconcileSubscriptionAndTimer()
      if (!existing.leaseId && !existing.attachInFlight) {
        void this.ensureAttached(existing)
      } else if (existing.settingsDirty && existing.leaseId) {
        existing.settingsDirty = false
        void this.refreshStatus(existing, existing.token)
      }
      return key
    }

    if (existing) {
      this.releaseAndDelete(key, existing)
    }

    // Evict oldest background lease when hitting capacity cap.
    this.evictToCapacity(this.maxLeases - 1, key)

    const record: WarmLeaseRecord = {
      key,
      hostKey: descriptor.hostKey,
      projectId: descriptor.projectId,
      sessionId: descriptor.sessionId,
      worktreeId: descriptor.worktreeId,
      workspaceIdentity: descriptor.workspaceIdentity,
      recoveryGeneration: descriptor.recoveryGeneration,
      physicalWorkspaceKey,
      token: ++this.nextToken,
      leaseId: undefined,
      workspaceGeneration: undefined,
      statuses: EMPTY_STATUSES,
      customServers: EMPTY_CUSTOM_SERVERS,
      settingsRevision: 0,
      revisionReady: false,
      loading: true,
      reprobing: false,
      reprobeInFlight: 0,
      activeForeground: true,
      holdSync: false,
      settingsDirty: false,
      serverNeedsResync: false,
      staleLeaseRetries: 0,
      attachInFlight: undefined,
      refreshInFlight: undefined,
      pushWatchers: new Set(),
      snapshotEpoch: 0,
      confirmedDocsKey: '',
      inFlightSyncDocsKey: undefined,
      desiredDocsKey: '',
      desiredDocs: [],
      hasDesiredDocs: false,
      syncSeq: 0,
      lastUsedAt: now,
      expiresAt: Number.POSITIVE_INFINITY,
    }
    this.records.set(key, record)
    this.publishSnapshot(record)
    this.reconcileSubscriptionAndTimer()
    void this.ensureAttached(record)
    return key
  }

  deactivateToBackground(key: string, now = Date.now()): void {
    const record = this.records.get(key)
    if (!record) return
    if (!record.activeForeground) return
    record.activeForeground = false
    record.lastUsedAt = now
    record.expiresAt = now + this.ttlMs
    // Keep MRU ordering intact so recently visited background leases survive LRU eviction longest.
    this.records.delete(key)
    this.records.set(key, record)
    this.reconcileSubscriptionAndTimer()
  }

  /**
   * Keeps the pool's foreground sync intent and `holdSync` state updated even before a lease ID
   * arrives, ensuring forced replays (settings/reprobe/CONFLICT recovery) obey `holdSync`.
   */
  setForegroundSyncIntent(
    key: string,
    documents: readonly SyncedCodeDocument[],
    holdSync: boolean,
  ): void {
    const record = this.records.get(key)
    if (!record || record.hostKey !== this.activeHostKey) return
    record.holdSync = holdSync
    if (!holdSync) {
      const deduped = dedupeDocuments(documents)
      record.desiredDocs = deduped
      record.desiredDocsKey = documentsSignature(deduped)
      record.hasDesiredDocs = true
    }
  }

  /**
   * Synchronizes foreground documents against the warm lease.
   * Respects `holdSync` (hidden, loading/verifying active file, or viewing dependency tab) so
   * `didClose` is NEVER sent prematurely during `Back to Chat -> Code Lens` transitions.
   */
  async syncForegroundDocuments(
    key: string,
    documents: readonly SyncedCodeDocument[],
    options: { readonly force?: boolean | undefined } = {},
  ): Promise<void> {
    const record = this.records.get(key)
    if (
      !record ||
      !record.activeForeground ||
      record.holdSync ||
      record.hostKey !== this.activeHostKey
    ) {
      return
    }
    const deduped = dedupeDocuments(documents)
    const nextSig = documentsSignature(deduped)
    // Always record latest foreground intent BEFORE deduplicating so A -> slow B -> A or
    // empty -> slow A -> empty never drops a newer foreground intent while an older sync is in flight.
    record.desiredDocs = deduped
    record.desiredDocsKey = nextSig
    record.hasDesiredDocs = true

    const leaseId = record.leaseId
    if (!leaseId) return

    if (
      !options.force &&
      !record.serverNeedsResync &&
      record.inFlightSyncDocsKey === undefined &&
      nextSig === record.confirmedDocsKey
    ) {
      return
    }
    const startToken = record.token
    const syncSeq = ++record.syncSeq
    record.inFlightSyncDocsKey = nextSig
    record.serverNeedsResync = false
    record.lastUsedAt = Date.now()

    try {
      const res = await window.pact.syncCodeIntelligenceDocuments?.({
        sessionId: record.sessionId,
        leaseId,
        documents: deduped,
      })
      if (
        this.disposed ||
        this.records.get(key) !== record ||
        record.token !== startToken ||
        record.syncSeq !== syncSeq
      ) {
        return
      }
      record.inFlightSyncDocsKey = undefined
      if (res?.ok) {
        record.staleLeaseRetries = 0
        const hasRetryableUnsupported = res.value.unsupported.some(
          (u) => u.reason === 'server_unavailable' || u.reason === 'content_stale',
        )
        if (hasRetryableUnsupported) {
          // Do not mark `confirmedDocsKey` when Utility rejected a document as `content_stale` or
          // `server_unavailable`; once the file stabilizes with the same hash, re-sync must run.
          record.serverNeedsResync = true
        } else {
          record.confirmedDocsKey = nextSig
        }
        return
      }
      // Unified stale/revoked lease handling across sync & status RPCs.
      const isStaleLease =
        res !== undefined &&
        !res.ok &&
        (res.error.code === 'CONFLICT' ||
          /invalid lease|workspace changed|window changed/iu.test(res.error.message))
      if (isStaleLease) {
        await this.handleInvalidatedLease(record, leaseId, startToken)
      } else {
        record.serverNeedsResync = true
      }
    } catch {
      if (
        this.records.get(key) === record &&
        record.token === startToken &&
        record.syncSeq === syncSeq
      ) {
        record.inFlightSyncDocsKey = undefined
        record.serverNeedsResync = true
      }
    }
  }

  async reprobe(
    key: string,
    options?: {
      readonly serverId?: string | undefined
      readonly refreshPath?: boolean | undefined
      readonly restart?: boolean | undefined
      readonly testHandshake?: boolean | undefined
    },
  ): Promise<ReprobeCodeIntelligenceServerResult | undefined> {
    const record = this.records.get(key)
    if (!record || record.hostKey !== this.activeHostKey) return undefined
    const startToken = record.token
    const startRevision = record.settingsRevision
    const pushed = new Map<string, CodeServerStatus>()
    record.pushWatchers.add(pushed)
    record.reprobeInFlight += 1
    record.reprobing = true
    this.publishSnapshot(record)
    try {
      const res = await window.pact.reprobeCodeIntelligenceServer?.({
        sessionId: record.sessionId,
        ...(options?.serverId ? { serverId: options.serverId } : {}),
        ...(options?.refreshPath ? { refreshPath: true } : {}),
        ...(options?.restart ? { restart: true } : {}),
        ...(options?.testHandshake ? { testHandshake: true } : {}),
      })
      if (res?.ok && this.records.get(key) === record && record.token === startToken) {
        if (record.settingsRevision === startRevision) {
          record.snapshotEpoch += 1
          record.statuses = preserveNewerRuntimePushes(res.value.statuses, pushed)
          this.publishSnapshot(record)
        }
        if (options?.restart || options?.refreshPath) {
          record.serverNeedsResync = true
          this.replayDesiredForegroundSync(record)
        }
        return res.value
      }
      return undefined
    } finally {
      record.pushWatchers.delete(pushed)
      record.reprobeInFlight = Math.max(0, record.reprobeInFlight - 1)
      record.reprobing = record.reprobeInFlight > 0
      if (this.records.get(key) === record) {
        this.publishSnapshot(record)
      }
    }
  }

  async configure(
    key: string,
    input: ConfigureCodeServerDraft,
  ): Promise<{ ok: boolean; message?: string | undefined }> {
    const record = this.records.get(key)
    if (!record || record.hostKey !== this.activeHostKey) return { ok: false }
    const startToken = record.token
    if (!record.revisionReady) {
      await this.refreshStatus(record, startToken)
      if (this.records.get(key) !== record || record.token !== startToken) return { ok: false }
    }
    const payload: ConfigureCodeIntelligenceServerInput = {
      ...input,
      expectedRevision: record.settingsRevision,
    }
    const res = await window.pact.configureCodeIntelligenceServer?.(payload)
    if (this.records.get(key) !== record || record.token !== startToken) return { ok: false }
    if (res?.ok) {
      if (res.value.revision >= record.settingsRevision) {
        record.revisionReady = true
        record.settingsRevision = res.value.revision
        this.publishSnapshot(record)
      }
      await this.refreshStatus(record, startToken)
      if (this.records.get(key) === record && record.token === startToken) {
        record.serverNeedsResync = true
        this.replayDesiredForegroundSync(record)
      }
      return { ok: true }
    }
    await this.refreshStatus(record, startToken)
    return {
      ok: false,
      message: res && !res.ok ? res.error.message : undefined,
    }
  }

  isToastDismissed(hostKey: string, sessionId: string, serverId: string): boolean {
    return this.dismissedToasts.has(`${hostKey}:${sessionId}:${serverId}`)
  }

  dismissToast(hostKey: string, sessionId: string, serverId: string): void {
    const toastKey = `${hostKey}:${sessionId}:${serverId}`
    if (this.dismissedToasts.has(toastKey)) return
    this.dismissedToasts.add(toastKey)
    if (this.dismissedToasts.size > 256) {
      const oldest = this.dismissedToasts.values().next().value
      if (oldest !== undefined) this.dismissedToasts.delete(oldest)
    }
    this.toastDismissEpoch += 1
    this.emptySnapshot = { ...this.emptySnapshot, toastDismissEpoch: this.toastDismissEpoch }
    for (const record of this.records.values()) {
      if (record.hostKey === hostKey && record.sessionId === sessionId) {
        this.publishSnapshot(record, false)
      }
    }
    this.emitChange()
  }

  private clearDismissedToastsForSession(hostKey: string | undefined, sessionId: string): void {
    const prefix = hostKey !== undefined ? `${hostKey}:${sessionId}:` : undefined
    const suffix = `:${sessionId}:`
    for (const key of this.dismissedToasts) {
      if (prefix ? key.startsWith(prefix) : key.includes(suffix)) {
        this.dismissedToasts.delete(key)
      }
    }
  }

  private clearDismissedToastsForHost(hostKey: string): void {
    const prefix = `${hostKey}:`
    for (const key of this.dismissedToasts) {
      if (key.startsWith(prefix)) this.dismissedToasts.delete(key)
    }
  }

  createController(
    key: string,
    hostKey: string,
    projectId: string,
    sessionId: string,
    snapshot: WarmLeasePublicSnapshot,
  ): CodeIntelligenceController {
    return {
      leaseId: snapshot.leaseId,
      projectId,
      workspaceGeneration: snapshot.workspaceGeneration,
      statuses: snapshot.statuses,
      customServers: snapshot.customServers,
      settingsRevision: snapshot.settingsRevision,
      loading: snapshot.loading,
      reprobing: snapshot.reprobing,
      reprobe: (options) => this.reprobe(key, options),
      configure: (input) => this.configure(key, input),
      serverForPath: (relativePath) => {
        const id = matchServerIdForPath(relativePath, snapshot.customServers, snapshot.statuses)
        if (!id) return undefined
        return snapshot.statuses.find((s) => s.serverId === id)
      },
      isToastDismissed: (serverId) => this.isToastDismissed(hostKey, sessionId, serverId),
      dismissToast: (serverId) => this.dismissToast(hostKey, sessionId, serverId),
    }
  }

  dispose(): void {
    this.disposed = true
    this.hostConnectionGen += 1
    this.clearReleaseRetryTimers()
    for (const [key, record] of this.records) {
      this.releaseAndDelete(key, record)
    }
    this.dismissedToasts.clear()
    this.reconcileSubscriptionAndTimer()
    this.listeners.clear()
  }

  private clearReleaseRetryTimers(): void {
    for (const timer of this.releaseRetryTimers) window.clearTimeout(timer)
    this.releaseRetryTimers.clear()
  }

  private replayDesiredForegroundSync(record: WarmLeaseRecord): void {
    if (
      this.disposed ||
      this.records.get(record.key) !== record ||
      record.hostKey !== this.activeHostKey ||
      !record.activeForeground ||
      record.holdSync ||
      !record.leaseId ||
      !record.hasDesiredDocs
    ) {
      return
    }
    void this.syncForegroundDocuments(record.key, record.desiredDocs, { force: true })
  }

  /**
   * Unified lease-invalidation transition shared by `syncForegroundDocuments` and `refreshStatus`.
   * Always retires the dead lease generation unconditionally (even when retry budget is exhausted
   * or the record has already moved to background); only auto-reattaches once while foreground.
   */
  private async handleInvalidatedLease(
    record: WarmLeaseRecord,
    expectedLeaseId: string | undefined,
    expectedToken: number,
  ): Promise<void> {
    if (
      this.disposed ||
      this.records.get(record.key) !== record ||
      record.token !== expectedToken ||
      record.leaseId !== expectedLeaseId
    ) {
      return
    }
    record.token += 1
    const recoveryToken = record.token
    record.leaseId = undefined
    record.attachInFlight = undefined
    record.refreshInFlight = undefined
    record.confirmedDocsKey = ''
    record.inFlightSyncDocsKey = undefined
    record.serverNeedsResync = true
    this.publishSnapshot(record)

    if (
      record.hostKey !== this.activeHostKey ||
      !record.activeForeground ||
      record.staleLeaseRetries >= MAX_RETRY_ATTACH_ON_STALE_LEASE
    ) {
      return
    }
    record.staleLeaseRetries += 1
    const reattached = await this.ensureAttached(record)
    if (
      reattached &&
      !this.disposed &&
      this.records.get(record.key) === record &&
      record.token === recoveryToken
    ) {
      this.replayDesiredForegroundSync(record)
    }
  }

  private async ensureAttached(record: WarmLeaseRecord): Promise<string | undefined> {
    if (record.attachInFlight) return record.attachInFlight
    const startToken = record.token
    record.loading = true
    this.publishSnapshot(record)
    let task: Promise<string | undefined> | undefined
    task = (async (): Promise<string | undefined> => {
      try {
        const attachRes = await window.pact.attachCodeIntelligence?.({
          sessionId: record.sessionId,
        })
        if (
          this.disposed ||
          this.records.get(record.key) !== record ||
          record.token !== startToken ||
          record.hostKey !== this.activeHostKey
        ) {
          if (attachRes?.ok && record.hostKey === this.activeHostKey) {
            this.sendReleaseWithBoundedRetry(attachRes.value.leaseId, record.hostKey)
          }
          return undefined
        }
        if (!attachRes?.ok) return undefined
        record.leaseId = attachRes.value.leaseId
        record.workspaceGeneration = attachRes.value.workspaceGeneration
        if (attachRes.value.statuses.length > 0) {
          record.statuses = mergeCodeServerStatuses(record.statuses, attachRes.value.statuses)
        }
        // Detach `attachInFlight` once `leaseId` is published so a concurrent CONFLICT during
        // `refreshStatus` starts a fresh attach instead of awaiting this already-settled promise.
        if (record.attachInFlight === task) {
          record.attachInFlight = undefined
        }
        this.publishSnapshot(record)
        await this.refreshStatus(record, startToken)
        return record.leaseId
      } finally {
        if (record.attachInFlight === task) {
          record.attachInFlight = undefined
        }
        if (
          !this.disposed &&
          this.records.get(record.key) === record &&
          record.token === startToken
        ) {
          record.loading = false
          this.publishSnapshot(record)
        }
      }
    })()
    record.attachInFlight = task
    return task
  }

  private async refreshStatus(record: WarmLeaseRecord, expectedToken: number): Promise<boolean> {
    if (
      this.disposed ||
      this.records.get(record.key) !== record ||
      record.token !== expectedToken ||
      record.hostKey !== this.activeHostKey
    ) {
      return false
    }
    if (record.refreshInFlight) {
      record.refreshInFlight.dirty = true
      return record.refreshInFlight.promise
    }
    const flight: { promise: Promise<boolean>; dirty: boolean } = {
      promise: Promise.resolve(false),
      dirty: false,
    }
    const runPass = async (pass: number): Promise<boolean> => {
      flight.dirty = false
      const pushed = new Map<string, CodeServerStatus>()
      const startEpoch = record.snapshotEpoch
      const requestLeaseId = record.leaseId
      record.pushWatchers.add(pushed)
      let res:
        | Awaited<ReturnType<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>>
        | undefined
      try {
        res = await window.pact
          .getCodeIntelligenceStatus?.({
            sessionId: record.sessionId,
            leaseId: requestLeaseId,
          })
          .catch(() => undefined)
      } finally {
        record.pushWatchers.delete(pushed)
      }
      if (
        this.disposed ||
        this.records.get(record.key) !== record ||
        record.token !== expectedToken ||
        record.hostKey !== this.activeHostKey
      ) {
        return false
      }
      let updated = false
      if (res && !res.ok && res.error.code === 'CONFLICT') {
        void this.handleInvalidatedLease(record, requestLeaseId, expectedToken)
        return false
      }
      if (res?.ok && res.value.settingsRevision >= record.settingsRevision) {
        if (record.snapshotEpoch !== startEpoch) {
          flight.dirty = true
        } else {
          record.snapshotEpoch += 1
          record.workspaceGeneration = res.value.workspaceGeneration
          record.revisionReady = true
          record.settingsRevision = res.value.settingsRevision
          record.statuses = preserveNewerRuntimePushes(res.value.statuses, pushed)
          record.customServers = res.value.customServers
          this.publishSnapshot(record)
          updated = true
        }
      }
      if (
        flight.dirty &&
        pass < 8 &&
        !this.disposed &&
        this.records.get(record.key) === record &&
        record.token === expectedToken
      ) {
        return (await runPass(pass + 1)) || updated
      }
      return updated
    }
    flight.promise = runPass(0)
    record.refreshInFlight = flight
    try {
      return await flight.promise
    } finally {
      if (record.refreshInFlight === flight) {
        record.refreshInFlight = undefined
      }
    }
  }

  private readonly handleChangedEvent = (event: CodeIntelligenceChanged): void => {
    let anyChanged = false
    for (const record of this.records.values()) {
      if (record.hostKey !== this.activeHostKey) continue
      if (event.sessionId && event.sessionId !== record.sessionId) continue
      if (event.projectId && event.projectId !== record.projectId) continue
      if (event.workspaceGeneration) {
        if (
          !record.workspaceGeneration ||
          event.workspaceGeneration !== record.workspaceGeneration
        ) {
          continue
        }
      }
      if (event.statuses && event.statuses.length > 0) {
        for (const watcher of record.pushWatchers) {
          for (const item of event.statuses) watcher.set(item.serverId, item)
        }
        for (const item of event.statuses) {
          // If backend evicted or restarted a server while warm, force foreground re-sync on return.
          if ((item.phase === 'idle' && !item.serverGeneration) || item.phase === 'failed') {
            record.serverNeedsResync = true
          }
        }
        record.statuses = mergeCodeServerStatuses(record.statuses, event.statuses)
        this.publishSnapshot(record, false)
        anyChanged = true
      }
      if (
        event.settingsRevision !== undefined &&
        event.settingsRevision >= record.settingsRevision
      ) {
        record.revisionReady = true
        record.settingsRevision = event.settingsRevision
        record.serverNeedsResync = true
        this.publishSnapshot(record, false)
        anyChanged = true
        if (record.activeForeground) {
          record.settingsDirty = false
          const token = record.token
          void this.refreshStatus(record, token).then((ok) => {
            if (
              ok &&
              !this.disposed &&
              this.records.get(record.key) === record &&
              record.token === token
            ) {
              this.replayDesiredForegroundSync(record)
            }
            return undefined
          })
        } else {
          // Passive background lease: mark dirty instead of triggering background status RPCs.
          record.settingsDirty = true
        }
      }
    }
    if (anyChanged) this.emitChange()
  }

  private evictToCapacity(targetSize: number, protectedKey?: string): void {
    while (this.records.size > targetSize) {
      let victimKey: string | undefined
      let victimRecord: WarmLeaseRecord | undefined
      for (const [k, rec] of this.records) {
        if (k === protectedKey || rec.activeForeground) continue
        victimKey = k
        victimRecord = rec
        break
      }
      if (!victimKey || !victimRecord) break
      this.releaseAndDelete(victimKey, victimRecord)
    }
  }

  private releaseAndDelete(key: string, record: WarmLeaseRecord): void {
    const toRelease = record.leaseId
    const hostKey = record.hostKey
    const sameHost = hostKey === this.activeHostKey
    this.dropRecordLocally(key, record)
    if (toRelease && sameHost) {
      this.sendReleaseWithBoundedRetry(toRelease, hostKey)
    }
  }

  private sendReleaseWithBoundedRetry(
    leaseId: string,
    hostKey: string,
    attempt = 0,
    expectedHostConnGen = this.hostConnectionGen,
  ): void {
    const pending = window.pact.releaseCodeIntelligence?.({ leaseId })
    if (pending === undefined) return
    void pending
      .then((res) => {
        if (
          attempt === 0 &&
          !this.disposed &&
          this.activeHostKey === hostKey &&
          this.hostConnectionGen === expectedHostConnGen &&
          res &&
          !res.ok &&
          res.error.code === 'RUNTIME_UNAVAILABLE'
        ) {
          const timer = window.setTimeout(() => {
            this.releaseRetryTimers.delete(timer)
            if (
              !this.disposed &&
              this.activeHostKey === hostKey &&
              this.hostConnectionGen === expectedHostConnGen
            ) {
              this.sendReleaseWithBoundedRetry(leaseId, hostKey, 1, expectedHostConnGen)
            }
          }, 1_000)
          this.releaseRetryTimers.add(timer)
        }
        return undefined
      })
      .catch(() => undefined)
  }

  private dropRecordLocally(key: string, record: WarmLeaseRecord): void {
    record.token += 1
    record.leaseId = undefined
    record.workspaceGeneration = undefined
    record.refreshInFlight = undefined
    record.attachInFlight = undefined
    record.pushWatchers.clear()
    this.records.delete(key)
    this.snapshots.delete(key)
  }

  private publishSnapshot(record: WarmLeaseRecord, notify = true): void {
    this.snapshots.set(record.key, {
      leaseId: record.leaseId,
      workspaceGeneration: record.workspaceGeneration,
      statuses: record.statuses,
      customServers: record.customServers,
      settingsRevision: record.settingsRevision,
      loading: record.loading,
      reprobing: record.reprobing,
      toastDismissEpoch: this.toastDismissEpoch,
    })
    if (notify) this.emitChange()
  }

  private emitChange(): void {
    for (const listener of this.listeners) listener()
  }

  private reconcileSubscriptionAndTimer(): void {
    if (this.disposed || this.records.size === 0) {
      this.unsubscribeChanged?.()
      this.unsubscribeChanged = undefined
    } else if (!this.unsubscribeChanged) {
      this.unsubscribeChanged = window.pact.onCodeIntelligenceChanged?.(this.handleChangedEvent)
    }

    if (this.expiryTimer !== undefined) {
      window.clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
    if (this.disposed) return

    let earliest: number | undefined
    for (const record of this.records.values()) {
      if (record.activeForeground) continue
      if (earliest === undefined || record.expiresAt < earliest) {
        earliest = record.expiresAt
      }
    }
    if (earliest !== undefined) {
      const delay = Math.max(0, earliest - Date.now())
      this.expiryTimer = window.setTimeout(() => {
        this.expiryTimer = undefined
        this.pruneExpired(Date.now())
        // Always re-arm for remaining background leases even if clock skew caused 0 prunes.
        this.reconcileSubscriptionAndTimer()
      }, delay)
    }
  }
}
