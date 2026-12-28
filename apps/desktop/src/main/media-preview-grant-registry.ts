import type { WebContents } from 'electron'

import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

import {
  PROJECT_IMAGE_INSPECT_HEADER_BYTES,
  PROJECT_IMAGE_STREAM_BYTES,
  REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
  REMOTE_PROJECT_IMAGE_STREAM_TTL_MS,
  type ProjectImageMimeType,
  type ProjectImageStreamGrantMeta,
  type RemoteProjectImageChunkResult,
  type RpcResult,
} from '@pact/contracts'
import {
  inspectRasterImageFromHandle,
  withinRasterDecodeBudget,
} from '@pact/shared/raster-image-header'

const MAX_GRANTS_PER_WINDOW = 256
const MAX_TOTAL_GRANTS = 512
const GRANT_TTL_MS = 10 * 60 * 1000
const MAX_CONCURRENT_STREAMS = 8
/** Speculative lookahead chunks allowed concurrently per remote host; every active stream retains 1 guaranteed demand read so multi-stream RTTs never starve behind a narrow host cap while staying well within Host's 4+16 slot capacity. */
const MAX_HOST_SPECULATIVE_PREFETCH_CHUNKS = 4
const REMOTE_PREFETCH_WINDOW_CHUNKS = 2
const STREAM_DEADLINE_MS = 10_000
const REMOTE_STREAM_IDLE_TIMEOUT_MS = 30_000
const REMOTE_STREAM_MIN_TOTAL_DEADLINE_MS = 30_000
const REMOTE_STREAM_MAX_TOTAL_DEADLINE_MS = 180_000
/**
 * Double-Base64 chunk/frame wire expansion (~16/9 + framing) against a conservative floor
 * throughput so legal 22–32 MiB remote images finish under room pacing while remaining bounded
 * well below `REMOTE_PROJECT_IMAGE_STREAM_TTL_MS` (5 min).
 */
const REMOTE_STREAM_WIRE_EXPANSION_FACTOR = 1.85
const REMOTE_STREAM_FLOOR_BYTES_PER_SEC = 450 * 1024
const STREAM_CHUNK_BYTES = 64 * 1024

export function computeRemoteStreamTotalDeadlineMs(byteLength: number): number {
  const estimatedWireBytes = Math.max(0, byteLength) * REMOTE_STREAM_WIRE_EXPANSION_FACTOR
  const transferBudgetMs = Math.ceil(
    (estimatedWireBytes / REMOTE_STREAM_FLOOR_BYTES_PER_SEC) * 1000,
  )
  return Math.min(
    REMOTE_STREAM_MAX_TOTAL_DEADLINE_MS,
    Math.max(REMOTE_STREAM_MIN_TOTAL_DEADLINE_MS, transferBudgetMs + 15_000),
  )
}
const MEDIA_TOKEN_RE = /^\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u

export interface RemoteMediaStreamGrantMeta {
  readonly hostId: string
  readonly streamId: string
  readonly byteLength: number
  readonly mimeType: ProjectImageMimeType
  readonly fetchChunk: (
    offset: number,
    length: number,
    signal: AbortSignal,
  ) => Promise<RpcResult<RemoteProjectImageChunkResult>>
}

type MediaPreviewGrant =
  | {
      readonly kind: 'local'
      readonly token: string
      readonly senderId: number
      readonly canonicalPath: string
      readonly device: string
      readonly inode: string
      readonly byteLength: number
      readonly mtimeNs: string
      readonly ctimeNs: string
      readonly mimeType: ProjectImageMimeType
      expiresAt: number
    }
  | {
      readonly kind: 'remote'
      readonly token: string
      readonly senderId: number
      readonly hostId: string
      readonly streamId: string
      readonly byteLength: number
      readonly mimeType: ProjectImageMimeType
      readonly fetchChunk: RemoteMediaStreamGrantMeta['fetchChunk']
      expiresAt: number
    }

export interface MediaPreviewMintGuard {
  readonly senderId: number
  readonly isValid: () => boolean
  readonly release: () => void
}

interface PendingSenderMint {
  readonly senderId: number
  invalidated: boolean
  released: boolean
}

interface TrackedSender {
  readonly sender: WebContents
  readonly tokens: Set<string>
  readonly pendingMints: Set<PendingSenderMint>
  readonly cleanup: () => void
}

interface ActiveMediaRequest {
  readonly kind: 'local' | 'remote'
  readonly senderId: number
  readonly hostId?: string | undefined
  readonly controller: AbortController
  readonly deadlineAt: number
  timer: ReturnType<typeof setTimeout> | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  handle: FileHandle | undefined
  streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  aborted: boolean
  settled: boolean
  openInFlight: boolean
  closeInFlight: boolean
  inFlightChunks: number
  cancel: (reason: string) => void
  finish: () => void
}

function matchesGrantIdentity(
  stat: BigIntStats,
  grant: Extract<MediaPreviewGrant, { kind: 'local' }>,
): boolean {
  return (
    stat.isFile() &&
    stat.dev.toString() === grant.device &&
    stat.ino.toString() === grant.inode &&
    stat.size > 0n &&
    stat.size <= BigInt(PROJECT_IMAGE_STREAM_BYTES)
  )
}

function matchesGrantVersion(
  stat: BigIntStats,
  grant: Extract<MediaPreviewGrant, { kind: 'local' }>,
): boolean {
  return (
    matchesGrantIdentity(stat, grant) &&
    stat.size === BigInt(grant.byteLength) &&
    stat.mtimeNs.toString() === grant.mtimeNs &&
    stat.ctimeNs.toString() === grant.ctimeNs
  )
}

function securityHeaders(mimeType: ProjectImageMimeType, contentLength: number): Headers {
  return new Headers({
    'Content-Type': mimeType,
    'Content-Length': String(contentLength),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, max-age=60, immutable',
  })
}

/**
 * Main-owned capability registry and bounded raw byte streamer for `pact-media://image/<token>`.
 *
 * - Grants are minted only from Utility-verified metadata and bound to the requesting `WebContents`.
 * - Every `GET`/`HEAD` re-opens the canonical path with `O_NOFOLLOW | O_NONBLOCK`, re-verifies
 *   `(dev, ino)` identity and leading raster magic/dimensions before streaming 64 KiB chunks.
 * - Destruction, crash, or top-level navigation of a window immediately revokes all of its grants.
 */
export class MediaPreviewGrantRegistry {
  private readonly grants = new Map<string, MediaPreviewGrant>()
  private readonly senders = new Map<number, TrackedSender>()
  private readonly activeRequests = new Set<ActiveMediaRequest>()
  private readonly remoteHostSpeculativePrefetches = new Map<string, number>()
  private activeStreams = 0
  private disposed = false

  private tryAcquireHostSpeculativePrefetch(hostId: string): (() => void) | undefined {
    if (this.disposed) return undefined
    const active = this.remoteHostSpeculativePrefetches.get(hostId) ?? 0
    if (active >= MAX_HOST_SPECULATIVE_PREFETCH_CHUNKS) return undefined
    this.remoteHostSpeculativePrefetches.set(hostId, active + 1)
    let released = false
    return (): void => {
      if (released) return
      released = true
      const current = this.remoteHostSpeculativePrefetches.get(hostId) ?? 0
      if (current <= 1) {
        this.remoteHostSpeculativePrefetches.delete(hostId)
      } else {
        this.remoteHostSpeculativePrefetches.set(hostId, current - 1)
      }
    }
  }

  private ensureTrackedSender(sender: WebContents): TrackedSender {
    const senderId = sender.id
    let tracked = this.senders.get(senderId)
    if (tracked) return tracked
    const revoke = (): void => {
      this.revokeForSender(senderId)
    }
    const onNavigate = (
      _event: unknown,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean,
    ): void => {
      if (isMainFrame && !isInPlace) revoke()
    }
    sender.once('destroyed', revoke)
    sender.on('render-process-gone', revoke)
    sender.on('did-start-navigation', onNavigate)
    tracked = {
      sender,
      tokens: new Set(),
      pendingMints: new Set(),
      cleanup: () => {
        if (!sender.isDestroyed()) {
          sender.removeListener('destroyed', revoke)
          sender.removeListener('render-process-gone', revoke)
          sender.removeListener('did-start-navigation', onNavigate)
        }
      },
    }
    this.senders.set(senderId, tracked)
    return tracked
  }

  private hasActiveRequestForSender(senderId: number): boolean {
    for (const op of this.activeRequests) {
      if (op.senderId === senderId) return true
    }
    return false
  }

  private cleanupSenderIfIdle(senderId: number): void {
    const tracked = this.senders.get(senderId)
    if (!tracked) return
    if (
      tracked.tokens.size === 0 &&
      tracked.pendingMints.size === 0 &&
      !this.hasActiveRequestForSender(senderId)
    ) {
      this.senders.delete(senderId)
      tracked.cleanup()
    }
  }

  /**
   * Captures sender lifecycle before an asynchronous IPC read so any main-frame navigation,
   * renderer crash, window close, or registry disposal during the `await` invalidates minting.
   */
  beginSenderMint(sender: WebContents): MediaPreviewMintGuard | undefined {
    if (this.disposed || sender.isDestroyed()) return undefined
    const senderId = sender.id
    const tracked = this.ensureTrackedSender(sender)
    const token: PendingSenderMint = {
      senderId,
      invalidated: false,
      released: false,
    }
    tracked.pendingMints.add(token)
    return {
      senderId,
      isValid: () => !this.disposed && !sender.isDestroyed() && !token.invalidated,
      release: () => {
        if (token.released) return
        token.released = true
        tracked.pendingMints.delete(token)
        this.cleanupSenderIfIdle(senderId)
      },
    }
  }

  private trackSenderAndEnforceCapacity(sender: WebContents, now: number): TrackedSender {
    const senderId = sender.id
    // Purge and evict BEFORE obtaining the final TrackedSender so deleteGrant can never
    // detach the TrackedSender object we are about to mint into.
    this.purgeExpired(now)
    const existingForSender = this.senders.get(senderId)
    if (existingForSender) {
      while (existingForSender.tokens.size >= MAX_GRANTS_PER_WINDOW) {
        const oldestForSender = existingForSender.tokens.values().next().value
        if (!oldestForSender) break
        this.deleteGrant(oldestForSender)
      }
    }
    while (this.grants.size >= MAX_TOTAL_GRANTS) {
      const oldestGlobal = this.grants.keys().next().value
      if (!oldestGlobal) break
      this.deleteGrant(oldestGlobal)
    }
    return this.ensureTrackedSender(sender)
  }

  mintGrant(
    sender: WebContents,
    meta: ProjectImageStreamGrantMeta,
    revision?: string,
    mintGuard?: MediaPreviewMintGuard,
  ): string | undefined {
    if (this.disposed || sender.isDestroyed()) return undefined
    if (mintGuard && (mintGuard.senderId !== sender.id || !mintGuard.isValid())) return undefined
    const now = Date.now()
    const tracked = this.trackSenderAndEnforceCapacity(sender, now)

    const token = randomUUID()
    const grant: MediaPreviewGrant = {
      kind: 'local',
      token,
      senderId: sender.id,
      canonicalPath: meta.canonicalPath,
      device: meta.device,
      inode: meta.inode,
      byteLength: meta.byteLength,
      mtimeNs: meta.mtimeNs,
      ctimeNs: meta.ctimeNs,
      mimeType: meta.mimeType,
      expiresAt: now + GRANT_TTL_MS,
    }
    this.grants.set(token, grant)
    tracked.tokens.add(token)

    const suffix = revision ? `?rev=${encodeURIComponent(revision)}` : ''
    return `pact-media://image/${token}${suffix}`
  }

  /**
   * Mints a WebContents-bound `pact-media://image/<token>` URL backed by encrypted remote chunk
   * streaming (`project-image.chunk.request`) so remote 4–32 MiB images stream cleanly with zero
   * local disk writes and immediate revocation on remote host disconnect/switch.
   */
  mintRemoteStreamGrant(
    sender: WebContents,
    meta: RemoteMediaStreamGrantMeta,
    revision?: string,
    mintGuard?: MediaPreviewMintGuard,
  ): string | undefined {
    if (
      this.disposed ||
      sender.isDestroyed() ||
      (mintGuard && (mintGuard.senderId !== sender.id || !mintGuard.isValid())) ||
      meta.byteLength <= 0 ||
      meta.byteLength > PROJECT_IMAGE_STREAM_BYTES
    ) {
      return undefined
    }
    const now = Date.now()
    const tracked = this.trackSenderAndEnforceCapacity(sender, now)

    const token = randomUUID()
    const grant: MediaPreviewGrant = {
      kind: 'remote',
      token,
      senderId: sender.id,
      hostId: meta.hostId,
      streamId: meta.streamId,
      byteLength: meta.byteLength,
      mimeType: meta.mimeType,
      fetchChunk: meta.fetchChunk,
      expiresAt: now + REMOTE_PROJECT_IMAGE_STREAM_TTL_MS,
    }
    this.grants.set(token, grant)
    tracked.tokens.add(token)

    const suffix = revision ? `?rev=${encodeURIComponent(revision)}` : ''
    return `pact-media://image/${token}${suffix}`
  }

  revokeAllRemote(hostId?: string): void {
    for (const [token, grant] of Array.from(this.grants)) {
      if (grant.kind === 'remote' && (!hostId || grant.hostId === hostId)) {
        this.deleteGrant(token)
      }
    }
    for (const op of this.activeRequests) {
      if (op.kind === 'remote' && (!hostId || op.hostId === hostId)) {
        op.cancel('Remote host disconnected or switched.')
      }
    }
  }

  revokeForSender(senderId: number): void {
    const tracked = this.senders.get(senderId)
    if (tracked) {
      this.senders.delete(senderId)
      tracked.cleanup()
      for (const pending of tracked.pendingMints) {
        pending.invalidated = true
      }
      tracked.pendingMints.clear()
      for (const token of tracked.tokens) {
        this.grants.delete(token)
      }
      tracked.tokens.clear()
    }
    for (const op of this.activeRequests) {
      if (op.senderId === senderId) {
        op.cancel('Media preview window navigated or closed.')
      }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const op of this.activeRequests) {
      op.cancel('Media preview registry disposed.')
    }
    for (const tracked of this.senders.values()) {
      for (const pending of tracked.pendingMints) {
        pending.invalidated = true
      }
      tracked.pendingMints.clear()
      tracked.cleanup()
    }
    this.senders.clear()
    this.grants.clear()
  }

  private raceWithOp<T>(op: ActiveMediaRequest, promise: Promise<T>): Promise<T> {
    if (op.aborted || this.disposed) {
      return Promise.reject(new Error('Media request cancelled.'))
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(new Error('Media request timed out or cancelled.'))
      }
      op.controller.signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          op.controller.signal.removeEventListener('abort', onAbort)
          resolve(value)
          return undefined
        },
        (error: unknown) => {
          op.controller.signal.removeEventListener('abort', onAbort)
          reject(error instanceof Error ? error : new Error(String(error)))
          return undefined
        },
      )
    })
  }

  async handleProtocolRequest(request: Request): Promise<Response> {
    if (this.disposed) {
      return new Response('Service unavailable', { status: 503 })
    }
    const method = request.method.toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 })
    }

    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    if (url.protocol !== 'pact-media:' || url.hostname !== 'image') {
      return new Response('Not found', { status: 404 })
    }
    const tokenMatch = MEDIA_TOKEN_RE.exec(url.pathname)
    const token = tokenMatch?.[1]
    if (!token) {
      return new Response('Not found', { status: 404 })
    }

    const grant = this.grants.get(token)
    const now = Date.now()
    if (!grant) {
      return new Response('Not found', { status: 404 })
    }
    if (grant.expiresAt <= now) {
      this.deleteGrant(token)
      return new Response('Not found', { status: 404 })
    }
    // Refresh LRU order on active use.
    this.grants.delete(token)
    this.grants.set(token, grant)
    const trackedSender = this.senders.get(grant.senderId)
    if (trackedSender) {
      trackedSender.tokens.delete(token)
      trackedSender.tokens.add(token)
    }

    if (this.activeStreams >= MAX_CONCURRENT_STREAMS) {
      return new Response('Too many concurrent media streams', { status: 503 })
    }
    if (request.signal.aborted) {
      return new Response('Cancelled', { status: 499 })
    }

    this.activeStreams += 1
    const opController = new AbortController()
    const streamDeadlineMs =
      grant.kind === 'remote'
        ? computeRemoteStreamTotalDeadlineMs(grant.byteLength)
        : STREAM_DEADLINE_MS
    const op: ActiveMediaRequest = {
      kind: grant.kind,
      senderId: grant.senderId,
      ...(grant.kind === 'remote' ? { hostId: grant.hostId } : {}),
      controller: opController,
      deadlineAt: now + streamDeadlineMs,
      timer: undefined,
      idleTimer: undefined,
      handle: undefined,
      streamController: undefined,
      aborted: false,
      settled: false,
      openInFlight: false,
      closeInFlight: false,
      inFlightChunks: 0,
      cancel: () => undefined,
      finish: () => undefined,
    }

    const onRequestAbort = (): void => {
      op.cancel('Media request aborted by caller.')
    }

    const releaseSlotOnce = (): void => {
      if (op.settled) return
      op.settled = true
      this.activeRequests.delete(op)
      if (op.timer) {
        clearTimeout(op.timer)
        op.timer = undefined
      }
      if (op.idleTimer) {
        clearTimeout(op.idleTimer)
        op.idleTimer = undefined
      }
      request.signal.removeEventListener('abort', onRequestAbort)
      this.activeStreams = Math.max(0, this.activeStreams - 1)
      this.cleanupSenderIfIdle(op.senderId)
    }

    const closeHandleAndRelease = (): void => {
      if (op.timer) {
        clearTimeout(op.timer)
        op.timer = undefined
      }
      if (op.idleTimer) {
        clearTimeout(op.idleTimer)
        op.idleTimer = undefined
      }
      request.signal.removeEventListener('abort', onRequestAbort)
      const handleToClose = op.handle
      op.handle = undefined
      if (!handleToClose) {
        if (!op.openInFlight && !op.closeInFlight && op.inFlightChunks === 0) releaseSlotOnce()
        return
      }
      op.closeInFlight = true
      void handleToClose
        .close()
        .catch(() => undefined)
        .finally(() => {
          op.closeInFlight = false
          if (!op.openInFlight && op.inFlightChunks === 0) releaseSlotOnce()
        })
    }

    op.finish = (): void => {
      closeHandleAndRelease()
    }

    op.cancel = (reason: string): void => {
      if (op.aborted) return
      op.aborted = true
      opController.abort(new Error(reason))
      const sc = op.streamController
      op.streamController = undefined
      if (sc) {
        try {
          sc.error(new Error(reason))
        } catch {
          /* Stream controller may already be closed/errored. */
        }
      }
      closeHandleAndRelease()
    }

    op.timer = setTimeout(() => {
      op.cancel('Media stream timed out.')
    }, streamDeadlineMs)
    op.timer.unref?.()
    request.signal.addEventListener('abort', onRequestAbort, { once: true })
    this.activeRequests.add(op)

    let ownershipTransferredToStream = false
    try {
      if (grant.kind === 'remote') {
        const totalBytes = grant.byteLength
        const headers = securityHeaders(grant.mimeType, totalBytes)
        if (method === 'HEAD') {
          return new Response(null, { status: 200, headers })
        }

        const resetRemoteIdleWatchdog = (): void => {
          if (op.aborted || op.settled || this.disposed) return
          if (op.idleTimer) {
            clearTimeout(op.idleTimer)
          }
          op.idleTimer = setTimeout(() => {
            op.idleTimer = undefined
            op.cancel('Remote media stream stalled without progress.')
          }, REMOTE_STREAM_IDLE_TIMEOUT_MS)
          op.idleTimer.unref?.()
        }
        resetRemoteIdleWatchdog()

        let nextFetchOffset = 0
        let deliveredOffset = 0
        const prefetchWindow: Array<{
          readonly expectedOffset: number
          readonly expectedLength: number
          readonly promise: Promise<RpcResult<RemoteProjectImageChunkResult>>
        }> = []

        const fillPrefetchWindow = (): void => {
          while (
            !op.aborted &&
            !this.disposed &&
            prefetchWindow.length < REMOTE_PREFETCH_WINDOW_CHUNKS &&
            nextFetchOffset < totalBytes
          ) {
            // Slot 0 is this stream's guaranteed demand-driven read; slot 1 is speculative lookahead
            // gated by a shared per-host prefetch budget so multi-stream RTTs never starve.
            const isSpeculative = prefetchWindow.length > 0
            const releaseSpeculative = isSpeculative
              ? this.tryAcquireHostSpeculativePrefetch(grant.hostId)
              : undefined
            if (isSpeculative && !releaseSpeculative) {
              break
            }
            const offset = nextFetchOffset
            const length = Math.min(REMOTE_PROJECT_IMAGE_CHUNK_BYTES, totalBytes - offset)
            nextFetchOffset += length
            op.inFlightChunks += 1
            const promise = (async (): Promise<RpcResult<RemoteProjectImageChunkResult>> => {
              try {
                return await grant.fetchChunk(offset, length, opController.signal)
              } finally {
                releaseSpeculative?.()
              }
            })()
            // Retain physical slot until every dispatched chunk RPC settles without creating
            // an unhandled derived rejection promise.
            const onChunkSettled = (): void => {
              op.inFlightChunks = Math.max(0, op.inFlightChunks - 1)
              if (op.aborted || this.disposed) {
                if (!op.openInFlight && !op.closeInFlight && op.inFlightChunks === 0) {
                  releaseSlotOnce()
                }
              }
            }
            promise.then(onChunkSettled, onChunkSettled)
            prefetchWindow.push({ expectedOffset: offset, expectedLength: length, promise })
          }
        }

        const abortStreamWithError = (
          controller: ReadableStreamDefaultController<Uint8Array>,
          message: string,
        ): void => {
          prefetchWindow.length = 0
          op.streamController = undefined
          op.cancel(message)
          try {
            controller.error(new Error(message))
          } catch {
            /* Controller may already be errored by op.cancel(). */
          }
        }

        const body = new ReadableStream<Uint8Array>({
          start: (controller) => {
            op.streamController = controller
            if (op.aborted || this.disposed) {
              op.streamController = undefined
              controller.error(new Error('Remote media stream cancelled.'))
              op.finish()
            }
          },
          pull: async (controller) => {
            if (op.aborted || this.disposed) {
              op.streamController = undefined
              op.finish()
              return
            }
            if (deliveredOffset >= totalBytes) {
              op.streamController = undefined
              op.finish()
              controller.close()
              return
            }
            fillPrefetchWindow()
            const head = prefetchWindow.shift()
            if (!head) {
              op.streamController = undefined
              op.finish()
              controller.close()
              return
            }
            try {
              const res = await this.raceWithOp(op, head.promise)
              if (op.aborted || this.disposed) {
                prefetchWindow.length = 0
                op.streamController = undefined
                op.finish()
                return
              }
              if (!res.ok) {
                if (
                  res.error.code === 'CONFLICT' ||
                  res.error.code === 'PERMISSION_DENIED' ||
                  res.error.code === 'CONTEXT_UNAVAILABLE'
                ) {
                  this.deleteGrant(token)
                }
                abortStreamWithError(controller, res.error.message)
                return
              }
              const chunk = res.value
              if (
                chunk.streamId !== grant.streamId ||
                chunk.offset !== head.expectedOffset ||
                chunk.offset !== deliveredOffset ||
                chunk.totalBytes !== totalBytes
              ) {
                this.deleteGrant(token)
                abortStreamWithError(controller, 'Remote image chunk framing mismatch.')
                return
              }
              const bytes = Buffer.from(chunk.dataBase64, 'base64')
              if (bytes.length !== head.expectedLength) {
                this.deleteGrant(token)
                abortStreamWithError(controller, 'Remote image chunk payload size is invalid.')
                return
              }
              deliveredOffset += bytes.length
              if (chunk.eof && deliveredOffset < totalBytes) {
                this.deleteGrant(token)
                abortStreamWithError(
                  controller,
                  'Remote image truncated before expected Content-Length.',
                )
                return
              }
              if (deliveredOffset < totalBytes) {
                resetRemoteIdleWatchdog()
              }
              controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length))
              if (deliveredOffset >= totalBytes) {
                prefetchWindow.length = 0
                op.streamController = undefined
                op.finish()
                controller.close()
              }
            } catch (error) {
              abortStreamWithError(
                controller,
                error instanceof Error ? error.message : String(error),
              )
            }
          },
          cancel: () => {
            prefetchWindow.length = 0
            op.streamController = undefined
            op.cancel('Remote media stream cancelled by consumer.')
          },
        })

        ownershipTransferredToStream = true
        return new Response(body, { status: 200, headers })
      }
      op.openInFlight = true
      const openPromise = open(
        grant.canonicalPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      // Keep the physical concurrency slot occupied until open() settles (and any late handle closes).
      openPromise.then(
        (openedHandle) => {
          op.openInFlight = false
          if (op.aborted || this.disposed) {
            op.closeInFlight = true
            void openedHandle
              .close()
              .catch(() => undefined)
              .finally(() => {
                op.closeInFlight = false
                releaseSlotOnce()
              })
          }
          return undefined
        },
        () => {
          op.openInFlight = false
          if (op.aborted || this.disposed) {
            if (!op.closeInFlight) releaseSlotOnce()
          }
          return undefined
        },
      )
      const handle = await this.raceWithOp(op, openPromise)
      if (op.aborted || this.disposed) {
        return new Response('Cancelled', { status: 499 })
      }
      op.handle = handle

      const beforeStat = await this.raceWithOp(op, handle.stat({ bigint: true }))
      if (op.aborted || this.disposed) {
        return new Response('Cancelled', { status: 499 })
      }
      if (!matchesGrantIdentity(beforeStat, grant)) {
        this.deleteGrant(token)
        return new Response('Not found', { status: 404 })
      }
      if (!matchesGrantVersion(beforeStat, grant)) {
        this.deleteGrant(token)
        return new Response('Image version changed', { status: 409 })
      }

      const totalBytes = grant.byteLength
      const inspected = await this.raceWithOp(
        op,
        inspectRasterImageFromHandle(handle, totalBytes, {
          prefixBytes: PROJECT_IMAGE_INSPECT_HEADER_BYTES,
          chunkBytes: STREAM_CHUNK_BYTES,
          deadlineAt: op.deadlineAt,
          signal: opController.signal,
        }),
      )
      if (op.aborted || this.disposed || inspected.timedOut) {
        return new Response('Timed out', { status: 504 })
      }
      if (inspected.truncated) {
        this.deleteGrant(token)
        return new Response('Image version changed', { status: 409 })
      }
      const afterInspectStat = await this.raceWithOp(op, handle.stat({ bigint: true }))
      if (op.aborted || this.disposed) {
        return new Response('Cancelled', { status: 499 })
      }
      if (!matchesGrantVersion(afterInspectStat, grant)) {
        this.deleteGrant(token)
        return new Response('Image version changed', { status: 409 })
      }
      const parsed = inspected.header
      if (
        !parsed ||
        parsed.mimeType !== grant.mimeType ||
        !withinRasterDecodeBudget(totalBytes, parsed)
      ) {
        this.deleteGrant(token)
        return new Response('Unsupported media', { status: 415 })
      }

      const headers = securityHeaders(grant.mimeType, totalBytes)
      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers })
      }

      const prefixBuf = inspected.prefixBuffer
      const prefixLength = inspected.prefixLength
      let prefixOffset = 0
      let fileOffset = prefixLength

      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          op.streamController = controller
          if (op.aborted || this.disposed) {
            op.streamController = undefined
            controller.error(new Error('Media stream cancelled.'))
            op.finish()
          }
        },
        pull: async (controller) => {
          if (op.aborted || this.disposed) {
            op.streamController = undefined
            op.finish()
            return
          }
          if (prefixOffset < prefixLength) {
            const sliceLen = Math.min(STREAM_CHUNK_BYTES, prefixLength - prefixOffset)
            const chunkView = new Uint8Array(
              prefixBuf.buffer,
              prefixBuf.byteOffset + prefixOffset,
              sliceLen,
            )
            prefixOffset += sliceLen
            controller.enqueue(chunkView)
            if (prefixOffset >= prefixLength && fileOffset >= totalBytes) {
              op.streamController = undefined
              op.finish()
              controller.close()
            }
            return
          }
          const activeHandle = op.handle
          if (!activeHandle) {
            op.streamController = undefined
            controller.error(new Error('Media handle closed before stream completed.'))
            op.finish()
            return
          }
          try {
            const remaining = totalBytes - fileOffset
            if (remaining <= 0) {
              op.streamController = undefined
              op.finish()
              controller.close()
              return
            }
            const toRead = Math.min(STREAM_CHUNK_BYTES, remaining)
            const chunk = Buffer.allocUnsafe(toRead)
            const { bytesRead } = await this.raceWithOp(
              op,
              activeHandle.read(chunk, 0, toRead, fileOffset),
            )
            if (op.aborted || this.disposed) {
              op.streamController = undefined
              op.finish()
              return
            }
            if (!bytesRead) {
              this.deleteGrant(token)
              op.streamController = undefined
              op.finish()
              controller.error(new Error('Image truncated before expected Content-Length.'))
              return
            }
            fileOffset += bytesRead
            if (fileOffset >= totalBytes) {
              const finalStat = await this.raceWithOp(op, activeHandle.stat({ bigint: true }))
              if (op.aborted || this.disposed) {
                op.streamController = undefined
                op.finish()
                return
              }
              if (!matchesGrantVersion(finalStat, grant)) {
                this.deleteGrant(token)
                op.streamController = undefined
                op.finish()
                controller.error(new Error('Image changed while streaming.'))
                return
              }
              controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, bytesRead))
              op.streamController = undefined
              op.finish()
              controller.close()
              return
            }
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, bytesRead))
          } catch (error) {
            op.streamController = undefined
            op.finish()
            try {
              controller.error(error)
            } catch {
              /* Controller may already be errored by cancel(). */
            }
          }
        },
        cancel: () => {
          op.streamController = undefined
          op.cancel('Media stream cancelled by consumer.')
        },
      })

      ownershipTransferredToStream = true
      return new Response(body, { status: 200, headers })
    } catch {
      if (op.aborted) {
        return new Response('Timed out', { status: 504 })
      }
      return new Response('Not found', { status: 404 })
    } finally {
      if (!ownershipTransferredToStream) {
        op.finish()
      }
    }
  }

  private purgeExpired(now: number): void {
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.deleteGrant(token)
      }
    }
  }

  private deleteGrant(token: string): void {
    const existing = this.grants.get(token)
    if (!existing) return
    this.grants.delete(token)
    const tracked = this.senders.get(existing.senderId)
    if (tracked) {
      tracked.tokens.delete(token)
      this.cleanupSenderIfIdle(existing.senderId)
    }
  }
}
