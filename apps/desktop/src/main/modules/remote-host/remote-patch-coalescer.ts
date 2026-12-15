import type {
  ConversationPatch,
  RemoteEncryptedAppMessage,
  RoleDelegationSummary,
} from '@pact/contracts'

import { REMOTE_OUTBOUND_BUFFER_MAX_BYTES, REMOTE_PATCH_COALESCE_MS } from '@pact/contracts'

const MAX_BATCH_ITEMS = 64
const MAX_PENDING_BYTES = 256 * 1024
const MAX_DEGRADED_SESSIONS = 32
const MAX_DEGRADED_ACTIVITY_RUN_IDS = 4
const MAX_DEGRADED_RECEIVED_INPUT_IDS = 16
const MAX_WIRE_SYNC_SESSIONS = 32
const MAX_WIRE_SYNC_DELEGATIONS = 64
const WIRE_RESYNC_SIGNAL_TTL_MS = 15_000

interface PendingPatchItem {
  readonly patch: ConversationPatch
  readonly progress: boolean
  readonly bytes: number
}

interface DegradedResyncState {
  latestPatch: ConversationPatch
  readonly activityRunIds: Set<string>
  readonly receivedInputIds: Set<string>
}

export interface RemotePatchCoalescerOptions {
  readonly coalesceMs?: number | undefined
  readonly getBufferedBytes: () => number
  readonly onEmitMessage: (msg: RemoteEncryptedAppMessage) => boolean
}

function collectActivityRunIds(patch: ConversationPatch, out: Set<string>): void {
  const add = (runId: string): void => {
    out.delete(runId)
    out.add(runId)
    if (out.size > MAX_DEGRADED_ACTIVITY_RUN_IDS) {
      const oldest = out.values().next().value
      if (oldest) out.delete(oldest)
    }
  }
  for (const act of patch.activities) add(act.activity.runId)
  for (const state of patch.activityStates) add(state.runId)
  for (const runId of patch.resync?.activityRunIds ?? []) add(runId)
}

function collectReceivedInputIds(patch: ConversationPatch, out: Set<string>): void {
  const add = (id: string): void => {
    out.delete(id)
    out.add(id)
    if (out.size > MAX_DEGRADED_RECEIVED_INPUT_IDS) {
      const oldest = out.values().next().value
      if (oldest) out.delete(oldest)
    }
  }
  for (const id of patch.receivedInputIds ?? []) add(id)
  for (const change of patch.messages) {
    if (change.message.role === 'user') add(change.message.id)
  }
}

/**
 * Builds schema-compliant degraded resync message(s): `conversationPatchSchema` bounds
 * `receivedInputIds` to `<= 1` and `resync.activityRunIds` to `<= 4`. When multiple
 * user inputs settled while degraded, emits an ordered batch of single-receipt patches
 * with the final item carrying the `resync` marker.
 */
function buildDegradedResyncMessage(state: DegradedResyncState): RemoteEncryptedAppMessage {
  const base = state.latestPatch
  const activityRunIds = [...state.activityRunIds].slice(-MAX_DEGRADED_ACTIVITY_RUN_IDS)
  const receivedIds = [...state.receivedInputIds].slice(-MAX_DEGRADED_RECEIVED_INPUT_IDS)
  const makeBase = (inputId: string | undefined, includeResync: boolean): ConversationPatch => ({
    version: base.version,
    sessionId: base.sessionId,
    observation: base.observation,
    session: base.session,
    messages: [],
    runs: [],
    activities: [],
    activityStates: [],
    ...(inputId ? { receivedInputIds: [inputId] } : {}),
    ...(includeResync
      ? {
          resync: {
            messages: true,
            drafts: true,
            activityRunIds,
          },
        }
      : {}),
  })

  if (receivedIds.length <= 1) {
    return {
      kind: 'push.conversation_patch',
      patch: makeBase(receivedIds[0], true),
      progress: false,
    }
  }

  return {
    kind: 'push.conversation_patch_batch',
    items: receivedIds.map((inputId, index) => ({
      patch: makeBase(inputId, index === receivedIds.length - 1),
      progress: false,
    })),
  }
}

/**
 * Lossless bounded batch coalescer for Host-to-Client `ConversationPatch` pushes.
 *
 * Groups patches arriving within a 200ms window into a single ordered
 * `push.conversation_patch_batch` AEAD frame (preserving every `observation.sequence`,
 * `progress` flag, `sessionControlActions`, and `receivedInputIds` so Renderer NEVER
 * sees artificial sequence gaps or triggers spurious pagination reloads).
 *
 * Under outbound backpressure (>= 2 MiB socket buffer, checked before EVERY frame send)
 * or resident queue overflow (> 64 items or > 256 KiB), collapses affected sessions into
 * a bounded `degradedResyncBySession` map (<= 32 sessions) that preserves dropped
 * `activityRunIds` and `receivedInputIds` so open Work logs and background sends settle.
 */
export class RemotePatchCoalescer {
  private readonly coalesceMs: number
  private readonly getBufferedBytes: () => number
  private readonly onEmitMessage: (msg: RemoteEncryptedAppMessage) => boolean
  private readonly pendingQueue: PendingPatchItem[] = []
  private pendingBytes = 0
  private readonly degradedResyncBySession = new Map<string, DegradedResyncState>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  constructor(options: RemotePatchCoalescerOptions) {
    this.coalesceMs = options.coalesceMs ?? REMOTE_PATCH_COALESCE_MS
    this.getBufferedBytes = options.getBufferedBytes
    this.onEmitMessage = options.onEmitMessage
  }

  enqueue(patch: ConversationPatch, progress: boolean): void {
    if (this.disposed) return

    if (
      this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES ||
      this.degradedResyncBySession.has(patch.sessionId)
    ) {
      this.latchDegradedResync(patch)
      this.scheduleFlush()
      return
    }

    const patchBytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
    if (
      this.pendingQueue.length >= MAX_BATCH_ITEMS ||
      this.pendingBytes + patchBytes > MAX_PENDING_BYTES
    ) {
      // Flush current batch first if link is clear; degrade only if still constrained.
      this.flushNow()
      if (
        this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES ||
        this.degradedResyncBySession.has(patch.sessionId) ||
        this.pendingQueue.length >= MAX_BATCH_ITEMS ||
        this.pendingBytes + patchBytes > MAX_PENDING_BYTES
      ) {
        this.latchDegradedResync(patch)
        this.scheduleFlush()
        return
      }
    }

    this.pendingQueue.push({ patch, progress, bytes: patchBytes })
    this.pendingBytes += patchBytes
    this.scheduleFlush()
  }

  flushNow(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.disposed) return

    if (this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
      this.degradeAllPending()
      this.scheduleFlush()
      return
    }

    // 1. Emit degraded resync frames first, checking socket watermark before EVERY send.
    for (const [sessionId, state] of Array.from(this.degradedResyncBySession)) {
      if (this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
        this.degradeAllPending()
        this.scheduleFlush()
        return
      }
      const resyncMsg = buildDegradedResyncMessage(state)
      const sent = this.onEmitMessage(resyncMsg)
      if (!sent) {
        this.scheduleFlush()
        return
      }
      this.degradedResyncBySession.delete(sessionId)
    }

    // 2. Emit pending ordered lossless batch in a single AEAD message.
    if (this.pendingQueue.length === 0) return
    if (this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES) {
      this.degradeAllPending()
      this.scheduleFlush()
      return
    }

    const batch = this.pendingQueue.splice(0, this.pendingQueue.length)
    this.pendingBytes = 0
    const msg: RemoteEncryptedAppMessage =
      batch.length === 1
        ? {
            kind: 'push.conversation_patch',
            patch: batch[0]!.patch,
            progress: batch[0]!.progress,
          }
        : {
            kind: 'push.conversation_patch_batch',
            items: batch.map((item) => ({ patch: item.patch, progress: item.progress })),
          }

    if (!this.onEmitMessage(msg)) {
      for (const item of batch) {
        this.latchDegradedResync(item.patch)
      }
      this.scheduleFlush()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.pendingQueue.length = 0
    this.pendingBytes = 0
    this.degradedResyncBySession.clear()
  }

  private degradeAllPending(): void {
    if (this.pendingQueue.length === 0) return
    const items = this.pendingQueue.splice(0, this.pendingQueue.length)
    this.pendingBytes = 0
    for (const item of items) {
      this.latchDegradedResync(item.patch)
    }
  }

  private latchDegradedResync(patch: ConversationPatch): void {
    // Drain any older queued items for the same session into this degraded state so stale deltas never replay.
    let remainingBytes = 0
    let writeIdx = 0
    for (let i = 0; i < this.pendingQueue.length; i += 1) {
      const item = this.pendingQueue[i]!
      if (item.patch.sessionId === patch.sessionId) {
        this.mergeIntoDegradedState(item.patch)
      } else {
        this.pendingQueue[writeIdx] = item
        writeIdx += 1
        remainingBytes += item.bytes
      }
    }
    this.pendingQueue.length = writeIdx
    this.pendingBytes = remainingBytes
    this.mergeIntoDegradedState(patch)
  }

  private mergeIntoDegradedState(patch: ConversationPatch): void {
    let state = this.degradedResyncBySession.get(patch.sessionId)
    if (!state) {
      if (this.degradedResyncBySession.size >= MAX_DEGRADED_SESSIONS) {
        const oldestKey = this.degradedResyncBySession.keys().next().value
        if (oldestKey) this.degradedResyncBySession.delete(oldestKey)
      }
      state = {
        latestPatch: patch,
        activityRunIds: new Set<string>(),
        receivedInputIds: new Set<string>(),
      }
      this.degradedResyncBySession.set(patch.sessionId, state)
    } else {
      state.latestPatch = patch
    }
    collectActivityRunIds(patch, state.activityRunIds)
    collectReceivedInputIds(patch, state.receivedInputIds)
  }

  private scheduleFlush(): void {
    if (this.timer || this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flushNow()
    }, this.coalesceMs)
    this.timer.unref()
  }
}

interface TrackedWireDelegation {
  readonly status: string
  readonly clarificationStatus: string | undefined
  readonly specialistRunId: string | undefined
  readonly nonNeutralOutcome: 'partial' | 'blocked' | undefined
}

interface SessionWireSyncState {
  readonly knownDelegations: Map<string, TrackedWireDelegation>
  readonly signaledTransitions: Map<string, number>
  lastObservation?:
    | {
        readonly incarnation: string
        readonly sequence: number
        readonly needsResync: boolean
      }
    | undefined
}

function toTrackedWireState(
  status: string,
  clarificationStatus: unknown,
  specialistRunId: unknown,
  outcomeKind: unknown,
): TrackedWireDelegation {
  return {
    status,
    clarificationStatus: typeof clarificationStatus === 'string' ? clarificationStatus : undefined,
    specialistRunId:
      typeof specialistRunId === 'string' && specialistRunId.length > 0
        ? specialistRunId
        : undefined,
    nonNeutralOutcome:
      outcomeKind === 'partial' || outcomeKind === 'blocked' ? outcomeKind : undefined,
  }
}

/**
 * Tracks per-peer delegation visibility on Remote Wire v1 (where `fanoutBatch`/`fanoutBatches`
 * are stripped and `patch.delegations` is capped at 4 items) and signals idempotent, bounded
 * `resync.messages` reloads per `(incarnation, sequence)` whenever an authoritative batch contains
 * uncovered members or masked state transitions.
 */
export class RemoteWireFanoutSyncTracker {
  private readonly now: () => number
  private readonly sessions = new Map<string, SessionWireSyncState>()

  constructor(options?: { readonly now?: (() => number) | undefined }) {
    this.now = options?.now ?? (() => Date.now())
  }

  recordMessagesPage(rawPage: unknown, isOlderHistoryPage: boolean): void {
    if (isOlderHistoryPage || !rawPage || typeof rawPage !== 'object') return
    if (Reflect.get(rawPage, 'scope') !== 'messages') return
    const sessionId = Reflect.get(rawPage, 'sessionId')
    if (typeof sessionId !== 'string' || !sessionId) return

    const state = this.touchSession(sessionId)
    const rawObs: unknown = Reflect.get(rawPage, 'observation')
    const obsIncarnation =
      rawObs && typeof rawObs === 'object' ? Reflect.get(rawObs, 'incarnation') : undefined
    if (
      typeof obsIncarnation === 'string' &&
      state.lastObservation &&
      state.lastObservation.incarnation !== obsIncarnation
    ) {
      state.knownDelegations.clear()
      state.signaledTransitions.clear()
      state.lastObservation = undefined
    }
    const rawHeader: unknown = Reflect.get(rawPage, 'header')
    const groups: unknown[] = [
      rawHeader && typeof rawHeader === 'object'
        ? Reflect.get(rawHeader, 'delegations')
        : undefined,
      Reflect.get(rawPage, 'pageDelegations'),
      Reflect.get(rawPage, 'terminalPreStartDelegations'),
    ]
    for (const group of groups) {
      if (!Array.isArray(group)) continue
      for (const entry of group) {
        if (!entry || typeof entry !== 'object') continue
        const id = Reflect.get(entry, 'id')
        const status = Reflect.get(entry, 'status')
        if (typeof id !== 'string' || typeof status !== 'string') continue
        const rawClar: unknown = Reflect.get(entry, 'clarification')
        const clarStatus =
          rawClar && typeof rawClar === 'object' ? Reflect.get(rawClar, 'status') : undefined
        this.recordKnown(
          state,
          id,
          toTrackedWireState(
            status,
            clarStatus,
            Reflect.get(entry, 'specialistRunId'),
            Reflect.get(entry, 'outcomeKind'),
          ),
        )
      }
    }
  }

  needsMessagesResyncForPatch(patch: ConversationPatch): boolean {
    const state = this.touchSession(patch.sessionId)
    const { incarnation, sequence } = patch.observation
    if (state.lastObservation) {
      if (state.lastObservation.incarnation !== incarnation) {
        state.knownDelegations.clear()
        state.signaledTransitions.clear()
        state.lastObservation = undefined
      } else if (state.lastObservation.sequence === sequence) {
        return state.lastObservation.needsResync
      }
    }

    const finish = (needsResync: boolean): boolean => {
      state.lastObservation = { incarnation, sequence, needsResync }
      return needsResync
    }

    const coveredIds = new Set<string>()
    for (const entry of patch.delegations ?? []) {
      coveredIds.add(entry.id)
      this.recordSummary(state, entry)
    }
    for (const entry of patch.terminalPreStartDelegations ?? []) {
      coveredIds.add(entry.id)
      this.recordSummary(state, entry)
    }

    if (patch.fanoutBatch === null) {
      state.signaledTransitions.clear()
      return finish(false)
    }
    if (!patch.fanoutBatch) return finish(false)

    const patchRunStatusByDelegation = new Map<string, string>()
    for (const run of patch.runs) {
      if (run.delegationId) patchRunStatusByDelegation.set(run.delegationId, run.status)
    }

    const nowMs = this.now()
    const keysToSignal: string[] = []
    for (const member of patch.fanoutBatch.members) {
      if (coveredIds.has(member.delegationId)) continue
      const known = state.knownDelegations.get(member.delegationId)
      const memberNonNeutral =
        member.outcomeKind === 'partial' || member.outcomeKind === 'blocked'
          ? member.outcomeKind
          : undefined
      const memberPending =
        member.status === 'awaiting_approval' || member.clarificationStatus === 'pending_user'
      const knownPending = Boolean(
        known &&
        (known.status === 'awaiting_approval' || known.clarificationStatus === 'pending_user'),
      )
      const runStatus = patchRunStatusByDelegation.get(member.delegationId)
      const needsSync =
        !known ||
        memberPending !== knownPending ||
        (memberPending &&
          (known.status !== member.status ||
            known.clarificationStatus !== member.clarificationStatus)) ||
        Boolean(
          known.specialistRunId &&
          !member.specialistRunId &&
          (member.status === 'approved' || member.status === 'queued_on_turn'),
        ) ||
        ((member.status === 'cancelled' ||
          member.status === 'declined' ||
          member.status === 'failed') &&
          (known.status !== member.status || runStatus === 'completed') &&
          runStatus !== 'failed' &&
          runStatus !== 'cancelled') ||
        (memberNonNeutral !== undefined && known.nonNeutralOutcome !== memberNonNeutral)
      if (!needsSync) continue

      const key = `${member.delegationId}:${member.status}:${member.clarificationStatus ?? ''}:${member.specialistRunId ?? ''}:${memberNonNeutral ?? ''}`
      const lastSignaled = state.signaledTransitions.get(key)
      if (lastSignaled !== undefined && nowMs - lastSignaled < WIRE_RESYNC_SIGNAL_TTL_MS) {
        continue
      }
      keysToSignal.push(key)
    }

    if (keysToSignal.length === 0) return finish(false)
    for (const key of keysToSignal) {
      this.recordSignal(state, key, nowMs)
    }
    return finish(true)
  }

  private recordSummary(state: SessionWireSyncState, entry: RoleDelegationSummary): void {
    this.recordKnown(
      state,
      entry.id,
      toTrackedWireState(
        entry.status,
        entry.clarification?.status,
        entry.specialistRunId,
        entry.outcomeKind,
      ),
    )
  }

  private recordKnown(
    state: SessionWireSyncState,
    id: string,
    tracked: TrackedWireDelegation,
  ): void {
    state.knownDelegations.delete(id)
    if (state.knownDelegations.size >= MAX_WIRE_SYNC_DELEGATIONS) {
      const oldest = state.knownDelegations.keys().next().value
      if (oldest !== undefined) state.knownDelegations.delete(oldest)
    }
    state.knownDelegations.set(id, tracked)
    const prefix = `${id}:`
    for (const key of state.signaledTransitions.keys()) {
      if (key.startsWith(prefix)) state.signaledTransitions.delete(key)
    }
  }

  private recordSignal(state: SessionWireSyncState, key: string, nowMs: number): void {
    state.signaledTransitions.delete(key)
    if (state.signaledTransitions.size >= MAX_WIRE_SYNC_DELEGATIONS) {
      const oldest = state.signaledTransitions.keys().next().value
      if (oldest !== undefined) state.signaledTransitions.delete(oldest)
    }
    state.signaledTransitions.set(key, nowMs)
  }

  private touchSession(sessionId: string): SessionWireSyncState {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      this.sessions.delete(sessionId)
      this.sessions.set(sessionId, existing)
      return existing
    }
    if (this.sessions.size >= MAX_WIRE_SYNC_SESSIONS) {
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }
    const created: SessionWireSyncState = {
      knownDelegations: new Map(),
      signaledTransitions: new Map(),
    }
    this.sessions.set(sessionId, created)
    return created
  }
}
