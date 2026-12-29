import type { ConversationPatch, NormalizedAgentEvent } from '@pact/contracts'

import {
  CONVERSATION_STREAM_BATCH_BYTES,
  CONVERSATION_STREAM_BATCH_ITEMS,
  normalizedAgentEventSchema,
  conversationStreamDeltaKey,
} from '@pact/contracts'

type StreamDeltaEvent = Extract<
  NormalizedAgentEvent,
  { type: 'text.delta' | 'reasoning.summary.delta' }
>

export const DURABLE_STREAM_INTERVAL_MS = 250
export const VISIBLE_STREAM_INTERVAL_MS = 75

export interface StreamCommitClock {
  lastCommitAtMs: number | undefined
}

interface PendingDelta {
  event: StreamDeltaEvent
  bytes: number
  metadataBytes: number
}

class StreamBufferLimitError extends Error {}

/** One Run's committed-only stream, with independent checkpoint/publication clocks. */
export class AgentStreamBuffer {
  private readonly trailingHighSurrogate = new Map<string, StreamDeltaEvent>()
  private readonly pending = new Map<string, PendingDelta>()
  private readonly committed: { patch: ConversationPatch; bytes: number }[] = []
  private pendingBytes = 0
  private committedBytes = 0
  private durableTimer: ReturnType<typeof setTimeout> | undefined
  private visibleTimer: ReturnType<typeof setTimeout> | undefined
  private failed = false
  private closed = false
  private periodicCommits = 0
  private capacityCommits = 0
  private forcedCommits = 0
  private readonly commitClock: StreamCommitClock
  private readonly leadingEdge: boolean

  constructor(
    private readonly commit: (events: readonly StreamDeltaEvent[]) => ConversationPatch,
    private readonly publish: (patch: ConversationPatch) => void,
    private readonly onError: (error: unknown) => void,
    options?: { leadingEdge?: boolean; commitClock?: StreamCommitClock },
  ) {
    this.commitClock = options?.commitClock ?? { lastCommitAtMs: undefined }
    this.leadingEdge = options?.leadingEdge === true
  }

  push(event: StreamDeltaEvent): void {
    if (this.closed || this.failed) return
    if (!normalizedAgentEventSchema.safeParse(event).success) {
      if (!this.flush()) return
      this.fail(new Error('The Agent supplied invalid Delta metadata.'))
      return
    }
    const key = conversationStreamDeltaKey(event)
    const tail = this.trailingHighSurrogate.get(key)
    if (tail && !event.text) return
    let text = tail ? tail.text + event.text : event.text
    if (tail) this.trailingHighSurrogate.delete(key)
    const last = text.charCodeAt(text.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) {
      if (this.trailingHighSurrogate.size >= CONVERSATION_STREAM_BATCH_ITEMS) {
        if (this.flush()) this.fail(new StreamBufferLimitError('Too many incomplete Agent Deltas.'))
        return
      }
      this.trailingHighSurrogate.set(key, { ...event, text: text.slice(-1) })
      text = text.slice(0, -1)
      if (!text) return
    }
    // Large Native facts cross the existing stream budget as ordered small segments.
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + 8192)
      if (
        end < text.length &&
        text.charCodeAt(end - 1) >= 0xd800 &&
        text.charCodeAt(end - 1) <= 0xdbff &&
        text.charCodeAt(end) >= 0xdc00 &&
        text.charCodeAt(end) <= 0xdfff
      )
        end -= 1
      this.pushPart({ ...event, text: text.slice(offset, end) })
      if (this.closed || this.failed) return
      offset = end
    }
    if (!text.length) this.pushPart(event)
  }

  private pushPart(event: StreamDeltaEvent, flushing = false): void {
    const key = conversationStreamDeltaKey(event)
    const metadataBytes = Buffer.byteLength(JSON.stringify({ ...event, text: '' }), 'utf8')
    const textBytes = Buffer.byteLength(JSON.stringify(event.text), 'utf8') - 2
    const bytes = metadataBytes + textBytes
    if (bytes + 2 > CONVERSATION_STREAM_BATCH_BYTES) {
      if (!this.flush()) return
      this.fail(new StreamBufferLimitError('Agent Delta exceeds the bounded stream buffer.'))
      return
    }
    const previous = this.pending.get(key)
    const nextBytes =
      (previous?.bytes ?? 0) + textBytes + metadataBytes - (previous?.metadataBytes ?? 0)
    // JSON array framing costs one comma per existing key plus two brackets.
    if (
      (!previous && this.pending.size === CONVERSATION_STREAM_BATCH_ITEMS) ||
      this.pendingBytes -
        (previous?.bytes ?? 0) +
        nextBytes +
        this.pending.size +
        (previous ? 1 : 2) >
        CONVERSATION_STREAM_BATCH_BYTES
    ) {
      if (!this.checkpoint('capacity')) return
    }
    const current = this.pending.get(key)
    const combinedBytes =
      (current?.bytes ?? 0) + textBytes + metadataBytes - (current?.metadataBytes ?? 0)
    this.pendingBytes += combinedBytes - (current?.bytes ?? 0)
    this.pending.set(key, {
      event: current ? { ...event, text: current.event.text + event.text } : event,
      bytes: combinedBytes,
      metadataBytes,
    })
    const remaining = this.leadingEdge ? this.remainingCooldown() : 0
    if (!flushing && this.leadingEdge && event.text.length > 0 && remaining <= 0) {
      // checkpoint also cancels any trailing timer armed by an empty Delta.
      if (this.checkpoint('periodic')) this.publishPending()
      return
    }
    if (this.durableTimer === undefined) {
      this.scheduleCheckpoint(remaining > 0 ? remaining : DURABLE_STREAM_INTERVAL_MS)
    }
  }

  private remainingCooldown(): number {
    const last = this.commitClock.lastCommitAtMs
    return last === undefined ? 0 : DURABLE_STREAM_INTERVAL_MS - (performance.now() - last)
  }

  private scheduleCheckpoint(delayMs: number): void {
    this.durableTimer = setTimeout(
      () => {
        this.durableTimer = undefined
        // A timer can wake early, or the other lane may have committed while we waited.
        const remaining = this.remainingCooldown()
        if (remaining > 0) {
          this.scheduleCheckpoint(remaining)
          return
        }
        this.checkpoint('periodic')
      },
      Math.max(1, Math.ceil(delayMs)),
    )
  }

  flush(): boolean {
    if (!this.checkpoint('forced')) return false
    this.publishPending()
    return !this.failed
  }

  peekNextCommittedSequence(): number | undefined {
    return this.committed[0]?.patch.observation.sequence
  }

  publishNextCommitted(): boolean {
    const entry = this.committed.shift()
    if (!entry) return false
    this.committedBytes -= entry.bytes
    if (this.committed.length === 0) {
      clearTimeout(this.visibleTimer)
      this.visibleTimer = undefined
    }
    try {
      this.publish(entry.patch)
    } catch (error) {
      this.fail(error)
      return false
    }
    return true
  }

  publishPending(): void {
    clearTimeout(this.visibleTimer)
    this.visibleTimer = undefined
    while (this.committed.length) {
      if (!this.publishNextCommitted()) return
    }
  }

  dispose(): boolean {
    if (this.closed) return !this.failed
    // Ordinary flushes can fall between the two halves of a surrogate pair.
    for (const [key, event] of this.trailingHighSurrogate) {
      this.trailingHighSurrogate.delete(key)
      this.pushPart(event, true)
      if (this.failed) break
    }
    const flushed = this.flush()
    this.discard()
    return flushed
  }

  /** Close a failed output lane without committing after its frozen prefix. */
  discard(): void {
    this.closed = true
    this.trailingHighSurrogate.clear()
    this.clearDurableTimer()
    clearTimeout(this.visibleTimer)
    this.visibleTimer = undefined
    this.pending.clear()
    this.pendingBytes = 0
    this.committed.length = 0
    this.committedBytes = 0
  }

  diagnostics() {
    return {
      pendingItems: this.pending.size,
      pendingBytes: this.pending.size ? this.pendingBytes + this.pending.size + 1 : 0,
      publicationItems: this.committed.length,
      publicationBytes: this.committedBytes,
      timers: Number(this.durableTimer !== undefined) + Number(this.visibleTimer !== undefined),
      periodicCommits: this.periodicCommits,
      capacityCommits: this.capacityCommits,
      forcedCommits: this.forcedCommits,
    }
  }

  private checkpoint(reason: 'periodic' | 'capacity' | 'forced'): boolean {
    this.clearDurableTimer()
    if (this.failed) return false
    if (this.pending.size === 0) return true
    try {
      const patch = this.commit([...this.pending.values()].map((entry) => entry.event))
      // The callback returns only after its real transaction has committed.
      this.commitClock.lastCommitAtMs = performance.now()
      const bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8')
      this.pending.clear()
      this.pendingBytes = 0
      if (reason === 'periodic') this.periodicCommits += 1
      else if (reason === 'capacity') this.capacityCommits += 1
      else this.forcedCommits += 1
      if (
        this.committed.length === CONVERSATION_STREAM_BATCH_ITEMS ||
        this.committedBytes + bytes > CONVERSATION_STREAM_BATCH_BYTES
      )
        this.publishPending()
      if (this.failed) return false
      this.committed.push({ patch, bytes })
      this.committedBytes += bytes
      this.visibleTimer ??= setTimeout(() => this.publishPending(), VISIBLE_STREAM_INTERVAL_MS)
      return true
    } catch (error) {
      this.fail(error)
      return false
    }
  }

  private fail(error: unknown): void {
    if (this.failed) return
    this.failed = true
    this.trailingHighSurrogate.clear()
    this.clearDurableTimer()
    clearTimeout(this.visibleTimer)
    this.visibleTimer = undefined
    this.onError(error)
  }

  private clearDurableTimer(): void {
    clearTimeout(this.durableTimer)
    this.durableTimer = undefined
  }
}
