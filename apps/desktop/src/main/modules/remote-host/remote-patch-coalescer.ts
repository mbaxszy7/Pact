import type { ConversationPatch, RemoteEncryptedAppMessage } from '@pact/contracts'

import { REMOTE_OUTBOUND_BUFFER_MAX_BYTES, REMOTE_PATCH_COALESCE_MS } from '@pact/contracts'

const MAX_BATCH_ITEMS = 64
const MAX_PENDING_BYTES = 256 * 1024
const MAX_DEGRADED_SESSIONS = 32
const MAX_DEGRADED_ACTIVITY_RUN_IDS = 4
const MAX_DEGRADED_RECEIVED_INPUT_IDS = 16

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
