import type { RemoteEncryptedAppMessage } from '@pact/contracts'
import type { RemoteAeadChannel } from '@pact/remote-relay/crypto'

import {
  REMOTE_OUTBOUND_BUFFER_MAX_BYTES,
  REMOTE_REASSEMBLY_IDLE_TIMEOUT_MS,
} from '@pact/contracts'
import {
  CRYPTO_CHUNK_PAYLOAD_BYTES,
  encodeAndEncryptLogicalMessage,
} from '@pact/remote-relay/crypto'

const MAX_QUEUED_MESSAGES = 64
const MAX_QUEUED_BYTES = 16 * 1024 * 1024
const HOST_BUFFER_HIGH_WATER_BYTES = 512 * 1024
const IMMEDIATE_MULTI_FRAME_BURST = 2
const DEFAULT_MULTI_FRAME_PACING_MS = 350
const BACKPRESSURE_POLL_MS = 100
const MAX_BACKPRESSURE_STALL_MS = 30_000
const ACTIVE_CHUNK_STALL_MS = Math.max(1_000, REMOTE_REASSEMBLY_IDLE_TIMEOUT_MS - 1_000)

/**
 * Safely below Relay's per-room limit (`1 MiB/s` steady, `12 MiB` burst). Effective Host burst
 * dynamically scales with connected peer count (`min(10 MiB, max(7 MiB, 11 MiB - peers * 1 MiB))`)
 * so single-peer sessions retain full 10 MiB burst (preserving 9.5 MiB conversation original
 * images within 10 s) while multi-peer rooms always leave `1 MiB` per client below Relay's 12 MiB.
 */
export const HOST_ROOM_EGRESS_RATE_BYTES_PER_SEC = 920 * 1024
export const HOST_ROOM_EGRESS_BURST_BYTES = 10 * 1024 * 1024
const HOST_ROOM_SAFE_TOTAL_BURST_BYTES = 11 * 1024 * 1024
const CLIENT_UPLOAD_BURST_RESERVE_BYTES = 1 * 1024 * 1024
const HOST_ROOM_MIN_BURST_BYTES = 7 * 1024 * 1024

/** Cap inbound deficit so a simultaneous multi-client upload burst recovers within `ACTIVE_CHUNK_STALL_MS`. */
const MAX_INBOUND_DEFICIT_BYTES = 4 * 1024 * 1024

/** Conservative upper bound for `{"type":"relay.frame","peerId":"<41B>","payload":""}` + 14 B masked WS header. */
export const RELAY_FRAME_ENVELOPE_OVERHEAD_BYTES = 128
export const RELAY_WS_MASKED_FRAME_HEADER_BYTES = 14

type RoomGrantPriority = 'active-continuation' | 'new-message'

interface RoomWaiter {
  readonly cost: number
  readonly priority: RoomGrantPriority
  /** Returns actual wire bytes sent (> 0) to deduct from bucket, or `0` if deferred without sending. */
  readonly onGranted: () => number
  cancelled: boolean
}

export interface RoomBudgetReservation {
  readonly cancel: () => void
}

interface QueuedLogicalMessage {
  encoded: Buffer
  cancelKey?: string | undefined
  readonly rpcRequestId?: string | undefined
}

export interface RemoteHostRoomRateLimiterOptions {
  readonly rateBytesPerSec?: number | undefined
  readonly burstBytes?: number | undefined
  readonly getActivePeerCount?: (() => number) | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Room-wide bidirectional token bucket and fair FIFO scheduler scoped to the active Relay Host
 * WebSocket connection. Tracks both Host egress and observed Client→Host inbound frames against
 * Relay's shared room bucket, and prioritizes in-progress multi-frame continuations with
 * head-of-line reservation so smaller single-frame peers can never starve a partially-sent stream.
 */
export class RemoteHostRoomRateLimiter {
  private readonly rateBytesPerSec: number
  private readonly burstBytes: number
  private readonly getActivePeerCount: (() => number) | undefined
  private readonly now: () => number
  private tokens: number
  private lastRefillMs: number
  private readonly activeWaiters: RoomWaiter[] = []
  private readonly normalWaiters: RoomWaiter[] = []
  private refillTimer: ReturnType<typeof setTimeout> | undefined
  private draining = false

  constructor(options?: RemoteHostRoomRateLimiterOptions) {
    this.rateBytesPerSec = options?.rateBytesPerSec ?? HOST_ROOM_EGRESS_RATE_BYTES_PER_SEC
    this.burstBytes = options?.burstBytes ?? HOST_ROOM_EGRESS_BURST_BYTES
    this.getActivePeerCount = options?.getActivePeerCount
    this.now = options?.now ?? (() => Date.now())
    this.tokens = this.effectiveBurstBytes()
    this.lastRefillMs = this.now()
  }

  reset(): void {
    this.tokens = this.effectiveBurstBytes()
    this.lastRefillMs = this.now()
    if (this.refillTimer) {
      clearTimeout(this.refillTimer)
      this.refillTimer = undefined
    }
    for (const waiter of this.activeWaiters.splice(0)) waiter.cancelled = true
    for (const waiter of this.normalWaiters.splice(0)) waiter.cancelled = true
  }

  /**
   * Charges Client→Host `relay.frame` bytes observed on the Host WebSocket so bidirectional room
   * traffic (e.g. concurrent image upload + image preview) shares the same Relay token budget.
   */
  recordInbound(wireBytes: number): void {
    this.refill()
    const cost = Math.max(0, wireBytes)
    if (cost === 0) return
    this.tokens = Math.max(-MAX_INBOUND_DEFICIT_BYTES, this.tokens - cost)
    this.scheduleNextWake()
  }

  canAcquireImmediately(wireBytes: number, priority: RoomGrantPriority = 'new-message'): boolean {
    this.refill()
    if (!this.hasQueueClearance(priority)) return false
    const cost = this.clampCost(wireBytes)
    return this.tokens >= cost
  }

  tryConsumeImmediate(
    wireBytes: number,
    priority: RoomGrantPriority = 'new-message',
  ): { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number } {
    this.refill()
    const cost = this.clampCost(wireBytes)
    if (this.hasQueueClearance(priority) && this.tokens >= cost) {
      this.tokens -= cost
      return { allowed: true }
    }
    return { allowed: false, retryAfterMs: this.computeWaitMs(cost) }
  }

  /**
   * Reserves the next FIFO turn in the room scheduler (`active-continuation` before `new-message`).
   * The head waiter holds strict head-of-line priority until enough tokens refill, preventing
   * smaller frames from jumping ahead and starving larger multi-frame chunks.
   */
  reserve(
    wireBytes: number,
    priority: RoomGrantPriority,
    onGranted: () => number,
  ): RoomBudgetReservation {
    const waiter: RoomWaiter = {
      cost: this.clampCost(wireBytes),
      priority,
      onGranted,
      cancelled: false,
    }
    const queue = priority === 'active-continuation' ? this.activeWaiters : this.normalWaiters
    queue.push(waiter)
    this.scheduleNextWake()
    return {
      cancel: () => {
        if (waiter.cancelled) return
        waiter.cancelled = true
        const idx = queue.indexOf(waiter)
        if (idx >= 0) queue.splice(idx, 1)
        this.scheduleNextWake()
      },
    }
  }

  peekWaitMs(wireBytes: number, priority: RoomGrantPriority = 'new-message'): number {
    this.refill()
    const cost = this.clampCost(wireBytes)
    if (this.hasQueueClearance(priority) && this.tokens >= cost) return 0
    return this.computeWaitMs(cost)
  }

  private hasQueueClearance(priority: RoomGrantPriority): boolean {
    if (priority === 'active-continuation') return this.activeWaiters.length === 0
    return this.activeWaiters.length === 0 && this.normalWaiters.length === 0
  }

  private effectiveBurstBytes(): number {
    if (!this.getActivePeerCount) return this.burstBytes
    const peers = Math.max(1, this.getActivePeerCount())
    const dynamicBurst = Math.max(
      HOST_ROOM_MIN_BURST_BYTES,
      HOST_ROOM_SAFE_TOTAL_BURST_BYTES - peers * CLIENT_UPLOAD_BURST_RESERVE_BYTES,
    )
    return Math.min(this.burstBytes, dynamicBurst)
  }

  private clampCost(wireBytes: number): number {
    return Math.min(this.effectiveBurstBytes(), Math.max(1, wireBytes))
  }

  private computeWaitMs(cost: number): number {
    const deficit = Math.max(0, cost - this.tokens)
    if (deficit === 0) return 10
    return Math.max(10, Math.ceil((deficit / this.rateBytesPerSec) * 1000))
  }

  private peekHeadWaiter():
    | { readonly queue: RoomWaiter[]; readonly waiter: RoomWaiter }
    | undefined {
    while (this.activeWaiters.length > 0) {
      const head = this.activeWaiters[0]!
      if (head.cancelled) {
        this.activeWaiters.shift()
        continue
      }
      return { queue: this.activeWaiters, waiter: head }
    }
    while (this.normalWaiters.length > 0) {
      const head = this.normalWaiters[0]!
      if (head.cancelled) {
        this.normalWaiters.shift()
        continue
      }
      return { queue: this.normalWaiters, waiter: head }
    }
    return undefined
  }

  private scheduleNextWake(): void {
    if (this.draining) return
    if (this.refillTimer) {
      clearTimeout(this.refillTimer)
      this.refillTimer = undefined
    }
    const next = this.peekHeadWaiter()
    if (!next) return
    this.refill()
    const delayMs = this.tokens >= next.waiter.cost ? 0 : this.computeWaitMs(next.waiter.cost)
    this.refillTimer = setTimeout(() => {
      this.refillTimer = undefined
      this.drainWaiters()
    }, delayMs)
    this.refillTimer.unref?.()
  }

  private drainWaiters(): void {
    if (this.draining) return
    this.draining = true
    try {
      while (true) {
        this.refill()
        const next = this.peekHeadWaiter()
        if (!next) return
        if (this.tokens < next.waiter.cost) return
        next.queue.shift()
        next.waiter.cancelled = true
        const sentWireBytes = next.waiter.onGranted()
        if (sentWireBytes > 0) {
          this.tokens -= Math.min(this.effectiveBurstBytes(), sentWireBytes)
        }
      }
    } finally {
      this.draining = false
      this.scheduleNextWake()
    }
  }

  private refill(): void {
    const nowMs = this.now()
    const elapsedMs = Math.max(0, nowMs - this.lastRefillMs)
    const ceiling = this.effectiveBurstBytes()
    if (elapsedMs > 0) {
      this.tokens = Math.min(ceiling, this.tokens + (elapsedMs * this.rateBytesPerSec) / 1000)
      this.lastRefillMs = nowMs
    } else if (this.tokens > ceiling) {
      this.tokens = ceiling
    }
  }
}

function estimateFirstFrameWireBytes(encodedBytes: number): number {
  const payloadBytes = Math.min(encodedBytes, CRYPTO_CHUNK_PAYLOAD_BYTES) + 42
  return Math.ceil(payloadBytes / 3) * 4 + RELAY_FRAME_ENVELOPE_OVERHEAD_BYTES
}

function frameWireBytes(frameBase64: string): number {
  return frameBase64.length + RELAY_FRAME_ENVELOPE_OVERHEAD_BYTES
}

function buildCancelledRpcResponseBuffer(rpcRequestId: string): Buffer {
  const cancelledMsg: RemoteEncryptedAppMessage = {
    kind: 'rpc.response',
    requestId: rpcRequestId,
    ok: false,
    error: {
      code: 'TIMEOUT',
      message: 'File preview was cancelled.',
    },
  }
  return Buffer.from(JSON.stringify(cancelledMsg), 'utf8')
}

export function resolvePreviewCancelAction(
  method: string,
  payload: Record<string, unknown> | undefined,
): { readonly cancelKeyToAbort?: string; readonly responseCancelKey?: string } {
  const rawInput =
    payload && payload['input'] !== undefined && typeof payload['input'] === 'object'
      ? payload['input']
      : payload
  const rawId =
    rawInput && typeof rawInput === 'object' ? Reflect.get(rawInput, 'requestId') : undefined
  if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 64) return {}
  const key = `preview:${rawId}`
  if (method === 'project-preview.cancel.request') return { cancelKeyToAbort: key }
  if (method === 'project-file.read.request' || method === 'project-image.read.request') {
    return { responseCancelKey: key }
  }
  return {}
}

export interface RemotePeerFrameWriterOptions {
  readonly channel: RemoteAeadChannel
  readonly getBufferedBytes: () => number
  readonly isOpen: () => boolean
  readonly sendFrame: (frameBase64: string) => boolean
  readonly onProtocolFailure: () => void
  readonly roomRateLimiter?: RemoteHostRoomRateLimiter | undefined
  readonly multiFramePacingMs?: number | undefined
}

/**
 * Owns per-peer FIFO encrypted frame serialization, fair shared room rate pacing, and cancellable
 * unencrypted response queuing. Preserves strict AEAD sequence monotonicity: once a logical
 * message is encrypted, its frames are transmitted contiguously or the peer is closed cleanly.
 */
export class RemotePeerFrameWriter {
  private readonly channel: RemoteAeadChannel
  private readonly getBufferedBytes: () => number
  private readonly isOpen: () => boolean
  private readonly sendFrame: (frameBase64: string) => boolean
  private readonly onProtocolFailure: () => void
  private readonly roomRateLimiter: RemoteHostRoomRateLimiter
  private readonly multiFramePacingMs: number

  private nextStreamId = 1
  private activeFrames: Array<string | undefined> = []
  private activeFrameIndex = 0
  private activeStartedPartial = false
  private readonly queue: QueuedLogicalMessage[] = []
  /** Tracks only currently executing cancellable RPCs (`cancelKey -> cancelled`). Bounded by concurrent peer RPCs. */
  private readonly inFlightCancellable = new Map<string, boolean>()
  private queuedBytes = 0
  private drainTimer: ReturnType<typeof setTimeout> | undefined
  private stallTimer: ReturnType<typeof setTimeout> | undefined
  private roomReservation: RoomBudgetReservation | undefined
  private stallStartedAtMs: number | undefined
  private disposed = false

  constructor(options: RemotePeerFrameWriterOptions) {
    this.channel = options.channel
    this.getBufferedBytes = options.getBufferedBytes
    this.isOpen = options.isOpen
    this.sendFrame = options.sendFrame
    this.onProtocolFailure = options.onProtocolFailure
    this.roomRateLimiter = options.roomRateLimiter ?? new RemoteHostRoomRateLimiter()
    this.multiFramePacingMs = options.multiFramePacingMs ?? DEFAULT_MULTI_FRAME_PACING_MS
  }

  hasPendingWork(): boolean {
    return this.activeFrameIndex < this.activeFrames.length || this.queue.length > 0
  }

  /** Registers an in-flight cancellable preview RPC so cancellation during execution is scoped to this request only. */
  registerCancellable(cancelKey: string): void {
    if (!cancelKey || this.disposed) return
    if (this.inFlightCancellable.size >= MAX_QUEUED_MESSAGES) {
      const oldest = this.inFlightCancellable.keys().next().value
      if (oldest) this.inFlightCancellable.delete(oldest)
    }
    this.inFlightCancellable.set(cancelKey, false)
  }

  /** Cleans up an in-flight cancellable preview RPC when it settles without enqueuing a cancellable success payload. */
  finishCancellable(cancelKey: string): void {
    if (!cancelKey) return
    this.inFlightCancellable.delete(cancelKey)
  }

  /** Cancels every unencrypted queued and in-flight cancellable preview response without closing the AEAD stream. */
  cancelAllCancellable(): void {
    if (this.disposed) return
    const keys = new Set<string>(this.inFlightCancellable.keys())
    for (const entry of this.queue) {
      if (entry.cancelKey) keys.add(entry.cancelKey)
    }
    for (const key of keys) {
      this.cancelQueued(key)
    }
  }

  /**
   * Cancels an unencrypted queued preview response by replacing its multi-megabyte payload with a
   * tiny terminal `TIMEOUT` RPC response (immediately reclaiming queued bytes while allowing older
   * clients without local `AbortSignal` to settle and free Renderer slots). If the RPC is still
   * executing in Utility, marks its active in-flight registration as cancelled.
   */
  cancelQueued(cancelKey: string): boolean {
    if (!cancelKey || this.disposed) return false
    let replaced = false
    let replacedHead = false
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const entry = this.queue[i]!
      if (entry.cancelKey === cancelKey) {
        entry.cancelKey = undefined
        if (entry.rpcRequestId) {
          const tinyResponse = buildCancelledRpcResponseBuffer(entry.rpcRequestId)
          this.queuedBytes = Math.max(
            0,
            this.queuedBytes - entry.encoded.length + tinyResponse.length,
          )
          entry.encoded = tinyResponse
        } else {
          this.queue.splice(i, 1)
          this.queuedBytes = Math.max(0, this.queuedBytes - entry.encoded.length)
        }
        if (i === 0) replacedHead = true
        replaced = true
      }
    }
    if (replaced) {
      this.inFlightCancellable.delete(cancelKey)
      if (!this.hasPendingWork()) {
        this.clearSchedulingState()
      } else if (
        replacedHead &&
        this.activeFrameIndex >= this.activeFrames.length &&
        this.roomReservation
      ) {
        // Re-reserve with the much smaller cancelled RPC response byte estimate immediately.
        this.roomReservation.cancel()
        this.roomReservation = undefined
        this.reserveNextFrame()
      }
      return true
    }
    if (this.inFlightCancellable.has(cancelKey)) {
      this.inFlightCancellable.set(cancelKey, true)
      return true
    }
    return false
  }

  enqueue(
    msg: RemoteEncryptedAppMessage,
    options?: { readonly isDroppablePush?: boolean; readonly cancelKey?: string | undefined },
  ): boolean {
    if (this.disposed || !this.isOpen()) return false
    const rpcRequestId = msg.kind === 'rpc.response' ? msg.requestId : undefined
    let effectiveMsg = msg
    let effectiveCancelKey = options?.cancelKey
    if (effectiveCancelKey && this.inFlightCancellable.has(effectiveCancelKey)) {
      const wasCancelled = this.inFlightCancellable.get(effectiveCancelKey) === true
      this.inFlightCancellable.delete(effectiveCancelKey)
      if (wasCancelled) {
        effectiveCancelKey = undefined
        if (!rpcRequestId) return true
        effectiveMsg = {
          kind: 'rpc.response',
          requestId: rpcRequestId,
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: 'File preview was cancelled.',
          },
        }
      }
    }

    const isDroppablePush = options?.isDroppablePush === true
    if (
      isDroppablePush &&
      (this.hasPendingWork() || this.getBufferedBytes() >= REMOTE_OUTBOUND_BUFFER_MAX_BYTES)
    ) {
      return false
    }

    let encoded: Buffer
    try {
      encoded = Buffer.from(JSON.stringify(effectiveMsg), 'utf8')
    } catch {
      this.failProtocol()
      return false
    }

    const firstFrameEstimate = estimateFirstFrameWireBytes(encoded.length)
    const immediateReady = this.roomRateLimiter.canAcquireImmediately(
      firstFrameEstimate,
      'new-message',
    )

    if (isDroppablePush && !immediateReady) {
      return false
    }

    if (
      !this.hasPendingWork() &&
      this.getBufferedBytes() < REMOTE_OUTBOUND_BUFFER_MAX_BYTES &&
      immediateReady
    ) {
      const frames = this.encryptMessage(encoded)
      if (!frames) return false
      const immediateCap = Math.min(frames.length, IMMEDIATE_MULTI_FRAME_BURST)
      let sentCount = 0
      for (let i = 0; i < immediateCap; i += 1) {
        const frameB64 = frames[i]!
        const priority: RoomGrantPriority = sentCount > 0 ? 'active-continuation' : 'new-message'
        const budget = this.roomRateLimiter.tryConsumeImmediate(frameWireBytes(frameB64), priority)
        if (!budget.allowed) {
          break
        }
        if (!this.sendFrame(frameB64)) {
          this.failProtocol()
          return false
        }
        sentCount += 1
      }
      if (sentCount < frames.length) {
        this.activeFrames = frames.slice(sentCount)
        this.activeFrameIndex = 0
        this.activeStartedPartial = sentCount > 0
        this.clearStallTracking()
        if (sentCount > 0 && this.multiFramePacingMs > 0) {
          this.scheduleDrain(this.multiFramePacingMs)
        } else {
          this.reserveNextFrame()
        }
      }
      return true
    }

    if (
      this.queue.length >= MAX_QUEUED_MESSAGES ||
      this.queuedBytes + encoded.length > MAX_QUEUED_BYTES
    ) {
      this.failProtocol()
      return false
    }
    this.queue.push({
      encoded,
      ...(effectiveCancelKey ? { cancelKey: effectiveCancelKey } : {}),
      ...(rpcRequestId ? { rpcRequestId } : {}),
    })
    this.queuedBytes += encoded.length
    if (!this.drainTimer && !this.roomReservation) {
      if (this.getBufferedBytes() >= HOST_BUFFER_HIGH_WATER_BYTES) {
        this.handleBackpressureStall()
      } else {
        this.reserveNextFrame()
      }
    }
    return true
  }

  dispose(): void {
    this.disposed = true
    this.clearSchedulingState()
    this.activeFrames = []
    this.activeFrameIndex = 0
    this.activeStartedPartial = false
    this.queue.length = 0
    this.inFlightCancellable.clear()
    this.queuedBytes = 0
  }

  private clearStallTracking(): void {
    this.stallStartedAtMs = undefined
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = undefined
    }
  }

  private clearSchedulingState(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer)
      this.drainTimer = undefined
    }
    if (this.roomReservation) {
      this.roomReservation.cancel()
      this.roomReservation = undefined
    }
    this.clearStallTracking()
  }

  private encryptMessage(encoded: Buffer): string[] | undefined {
    try {
      const streamId = this.nextStreamId
      this.nextStreamId = (this.nextStreamId + 1) >>> 0 || 1
      return encodeAndEncryptLogicalMessage(this.channel, encoded, streamId).map((frame) =>
        frame.toString('base64'),
      )
    } catch {
      this.failProtocol()
      return undefined
    }
  }

  private currentStallLimitMs(): number {
    return this.activeFrameIndex < this.activeFrames.length && this.activeStartedPartial
      ? ACTIVE_CHUNK_STALL_MS
      : MAX_BACKPRESSURE_STALL_MS
  }

  private armStallDeadline(): boolean {
    const now = Date.now()
    this.stallStartedAtMs ??= now
    const remainingMs = this.currentStallLimitMs() - (now - this.stallStartedAtMs)
    if (remainingMs <= 0) {
      this.failProtocol()
      return false
    }
    if (!this.stallTimer) {
      this.stallTimer = setTimeout(() => {
        this.stallTimer = undefined
        if (!this.disposed && this.hasPendingWork()) {
          this.failProtocol()
        }
      }, remainingMs)
      this.stallTimer.unref?.()
    }
    return true
  }

  private scheduleDrain(delayMs: number): void {
    if (this.disposed || this.drainTimer) return
    this.drainTimer = setTimeout(
      () => {
        this.drainTimer = undefined
        this.drain()
      },
      Math.max(0, delayMs),
    )
    this.drainTimer.unref?.()
  }

  private handleBackpressureStall(): void {
    if (!this.armStallDeadline()) return
    this.scheduleDrain(BACKPRESSURE_POLL_MS)
  }

  private reserveNextFrame(): void {
    if (this.disposed || this.roomReservation || this.drainTimer) return
    if (!this.isOpen()) {
      this.failProtocol()
      return
    }
    if (this.getBufferedBytes() >= HOST_BUFFER_HIGH_WATER_BYTES) {
      this.handleBackpressureStall()
      return
    }

    let wireBytes: number
    let priority: RoomGrantPriority
    if (this.activeFrameIndex < this.activeFrames.length) {
      const frameB64 = this.activeFrames[this.activeFrameIndex]!
      wireBytes = frameWireBytes(frameB64)
      priority = this.activeStartedPartial ? 'active-continuation' : 'new-message'
    } else if (this.queue.length > 0) {
      const next = this.queue[0]!
      wireBytes = estimateFirstFrameWireBytes(next.encoded.length)
      priority = 'new-message'
    } else {
      this.clearStallTracking()
      return
    }

    if (!this.armStallDeadline()) return
    this.roomReservation = this.roomRateLimiter.reserve(wireBytes, priority, () => {
      this.roomReservation = undefined
      return this.sendOneGrantedFrame()
    })
  }

  private sendOneGrantedFrame(): number {
    if (this.disposed) return 0
    if (!this.isOpen()) {
      this.failProtocol()
      return 0
    }
    if (this.getBufferedBytes() >= HOST_BUFFER_HIGH_WATER_BYTES) {
      this.handleBackpressureStall()
      return 0
    }

    if (this.activeFrameIndex < this.activeFrames.length) {
      const frameB64 = this.activeFrames[this.activeFrameIndex]!
      this.clearStallTracking()
      this.activeFrames[this.activeFrameIndex] = undefined
      this.activeFrameIndex += 1
      if (!this.sendFrame(frameB64)) {
        this.failProtocol()
        return 0
      }
      this.activeStartedPartial = true
      const sentWireBytes = frameWireBytes(frameB64)
      if (this.activeFrameIndex < this.activeFrames.length) {
        if (this.multiFramePacingMs > 0) {
          this.scheduleDrain(this.multiFramePacingMs)
        } else {
          this.reserveNextFrame()
        }
        return sentWireBytes
      }
      this.activeFrames = []
      this.activeFrameIndex = 0
      this.activeStartedPartial = false
      if (this.queue.length > 0) {
        this.reserveNextFrame()
      }
      return sentWireBytes
    }

    if (this.queue.length === 0) {
      this.clearStallTracking()
      return 0
    }
    const next = this.queue.shift()!
    this.queuedBytes = Math.max(0, this.queuedBytes - next.encoded.length)
    const frames = this.encryptMessage(next.encoded)
    if (!frames) return 0
    const firstFrameB64 = frames[0]!
    this.clearStallTracking()
    if (!this.sendFrame(firstFrameB64)) {
      this.failProtocol()
      return 0
    }
    const sentWireBytes = frameWireBytes(firstFrameB64)
    if (frames.length > 1) {
      this.activeFrames = frames.slice(1)
      this.activeFrameIndex = 0
      this.activeStartedPartial = true
      if (this.multiFramePacingMs > 0) {
        this.scheduleDrain(this.multiFramePacingMs)
      } else {
        this.reserveNextFrame()
      }
      return sentWireBytes
    }
    if (this.queue.length > 0) {
      this.reserveNextFrame()
    }
    return sentWireBytes
  }

  private drain(): void {
    if (this.disposed) return
    if (!this.isOpen()) {
      this.failProtocol()
      return
    }
    if (this.getBufferedBytes() >= HOST_BUFFER_HIGH_WATER_BYTES) {
      this.handleBackpressureStall()
      return
    }
    if (!this.hasPendingWork()) {
      this.clearStallTracking()
      return
    }

    // Attempt immediate send if no higher/equal-priority room waiter is ahead; otherwise join FIFO queue.
    if (this.activeFrameIndex < this.activeFrames.length) {
      const frameB64 = this.activeFrames[this.activeFrameIndex]!
      const priority: RoomGrantPriority = this.activeStartedPartial
        ? 'active-continuation'
        : 'new-message'
      const budget = this.roomRateLimiter.tryConsumeImmediate(frameWireBytes(frameB64), priority)
      if (!budget.allowed) {
        this.reserveNextFrame()
        return
      }
      this.clearStallTracking()
      this.activeFrames[this.activeFrameIndex] = undefined
      this.activeFrameIndex += 1
      if (!this.sendFrame(frameB64)) {
        this.failProtocol()
        return
      }
      this.activeStartedPartial = true
      if (this.activeFrameIndex < this.activeFrames.length) {
        if (this.multiFramePacingMs > 0) {
          this.scheduleDrain(this.multiFramePacingMs)
        } else {
          this.reserveNextFrame()
        }
        return
      }
      this.activeFrames = []
      this.activeFrameIndex = 0
      this.activeStartedPartial = false
    }

    if (this.queue.length > 0 && !this.disposed) {
      this.reserveNextFrame()
    }
  }

  private failProtocol(): void {
    if (this.disposed) return
    this.dispose()
    this.onProtocolFailure()
  }
}
