import { randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

import {
  PROJECT_IMAGE_STREAM_BYTES,
  REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
  REMOTE_PROJECT_IMAGE_MAX_GRANTS_PER_CONN,
  REMOTE_PROJECT_IMAGE_MAX_TOTAL_GRANTS,
  REMOTE_PROJECT_IMAGE_STREAM_TTL_MS,
  type ProjectImageStreamGrantMeta,
  type RemoteProjectImageChunkInput,
  type RemoteProjectImageChunkResult,
  type RpcResult,
} from '@pact/contracts'

const MAX_CONCURRENT_CHUNK_READS = 4
const MAX_QUEUED_CHUNK_WAITERS = 16
const CHUNK_READ_DEADLINE_MS = 5_000
const MAX_GRANT_LIFETIME_MS = 15 * 60 * 1000

interface QueuedChunkWaiter {
  readonly connOwnerKey: string
  readonly resolve: (outcome: 'granted' | 'timeout' | 'cancelled') => void
  readonly timer: ReturnType<typeof setTimeout>
  settled: boolean
}

interface RemoteImageStreamGrant {
  readonly streamId: string
  readonly connOwnerKey: string
  readonly meta: ProjectImageStreamGrantMeta
  readonly maxExpiresAt: number
  expiresAt: number
}

interface ActiveChunkOp {
  readonly connOwnerKey: string
  readonly controller: AbortController
  timer: ReturnType<typeof setTimeout> | undefined
  handle: FileHandle | undefined
  aborted: boolean
  settled: boolean
  openInFlight: boolean
  closeInFlight: boolean
  cancel: (reason: string) => void
  finish: () => void
}

function matchesGrantVersion(stat: BigIntStats, meta: ProjectImageStreamGrantMeta): boolean {
  return (
    stat.isFile() &&
    stat.dev.toString() === meta.device &&
    stat.ino.toString() === meta.inode &&
    stat.size === BigInt(meta.byteLength) &&
    stat.size > 0n &&
    stat.size <= BigInt(PROJECT_IMAGE_STREAM_BYTES) &&
    stat.mtimeNs.toString() === meta.mtimeNs &&
    stat.ctimeNs.toString() === meta.ctimeNs
  )
}

/**
 * Host-side bounded capability registry and chunk reader for remote 4–32 MiB project image
 * streaming (`project-image.chunk.request`). Grants are strictly bound to `connOwnerKey`,
 * verified on every chunk open/read against `(dev, ino, size, mtimeNs, ctimeNs)`, and revoked
 * immediately on peer disconnect or shutdown.
 */
export class RemoteProjectImageStreamHost {
  private readonly grants = new Map<string, RemoteImageStreamGrant>()
  private readonly grantsByConn = new Map<string, Set<string>>()
  private readonly activeOps = new Set<ActiveChunkOp>()
  private readonly waitQueue: QueuedChunkWaiter[] = []
  private activeReads = 0
  private disposed = false

  private acquireChunkReadSlot(
    connOwnerKey: string,
    deadlineAt: number,
  ): Promise<'granted' | 'timeout' | 'cancelled' | 'busy'> {
    if (this.disposed) return Promise.resolve('cancelled')
    if (this.activeReads < MAX_CONCURRENT_CHUNK_READS && this.waitQueue.length === 0) {
      this.activeReads += 1
      return Promise.resolve('granted')
    }
    if (this.waitQueue.length >= MAX_QUEUED_CHUNK_WAITERS) {
      return Promise.resolve('busy')
    }
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) return Promise.resolve('timeout')
    return new Promise<'granted' | 'timeout' | 'cancelled'>((resolve) => {
      const waiter: QueuedChunkWaiter = {
        connOwnerKey,
        settled: false,
        timer: setTimeout(() => {
          if (waiter.settled) return
          waiter.settled = true
          const idx = this.waitQueue.indexOf(waiter)
          if (idx >= 0) this.waitQueue.splice(idx, 1)
          resolve('timeout')
        }, remaining),
        resolve: (outcome) => {
          if (waiter.settled) return
          waiter.settled = true
          clearTimeout(waiter.timer)
          resolve(outcome)
        },
      }
      waiter.timer.unref?.()
      this.waitQueue.push(waiter)
    })
  }

  private drainWaitQueue(): void {
    while (!this.disposed && this.activeReads < MAX_CONCURRENT_CHUNK_READS) {
      const next = this.waitQueue.shift()
      if (!next) break
      if (next.settled) continue
      this.activeReads += 1
      next.resolve('granted')
    }
  }

  mint(connOwnerKey: string, meta: ProjectImageStreamGrantMeta): string | undefined {
    if (this.disposed || !connOwnerKey) return undefined
    if (meta.byteLength <= 0 || meta.byteLength > PROJECT_IMAGE_STREAM_BYTES) return undefined
    const now = Date.now()
    this.purgeExpired(now)

    // Evict BEFORE obtaining the final connSet so deleteGrant can never detach the set we mint into.
    const existingConnSet = this.grantsByConn.get(connOwnerKey)
    if (existingConnSet) {
      while (existingConnSet.size >= REMOTE_PROJECT_IMAGE_MAX_GRANTS_PER_CONN) {
        const oldestForConn = existingConnSet.values().next().value
        if (!oldestForConn) break
        this.deleteGrant(oldestForConn)
      }
    }
    while (this.grants.size >= REMOTE_PROJECT_IMAGE_MAX_TOTAL_GRANTS) {
      const oldestGlobal = this.grants.keys().next().value
      if (!oldestGlobal) break
      this.deleteGrant(oldestGlobal)
    }

    let connSet = this.grantsByConn.get(connOwnerKey)
    if (!connSet) {
      connSet = new Set()
      this.grantsByConn.set(connOwnerKey, connSet)
    }

    const streamId = randomUUID()
    const grant: RemoteImageStreamGrant = {
      streamId,
      connOwnerKey,
      meta,
      expiresAt: now + REMOTE_PROJECT_IMAGE_STREAM_TTL_MS,
      maxExpiresAt: now + MAX_GRANT_LIFETIME_MS,
    }
    this.grants.set(streamId, grant)
    connSet.add(streamId)
    return streamId
  }

  async readChunk(
    connOwnerKey: string,
    input: RemoteProjectImageChunkInput,
  ): Promise<RpcResult<RemoteProjectImageChunkResult>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote image streaming is closing.' },
      }
    }
    const now = Date.now()
    const grant = this.grants.get(input.streamId)
    if (!grant || grant.connOwnerKey !== connOwnerKey) {
      return {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Image stream handle is invalid or expired.' },
      }
    }
    if (grant.expiresAt <= now) {
      this.deleteGrant(input.streamId)
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Image stream handle has expired.' },
      }
    }
    if (input.offset >= grant.meta.byteLength) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Image chunk offset is outside the file length.' },
      }
    }
    const startedAt = Date.now()
    const deadlineAt = startedAt + CHUNK_READ_DEADLINE_MS
    const slotOutcome = await this.acquireChunkReadSlot(connOwnerKey, deadlineAt)
    if (slotOutcome !== 'granted') {
      return {
        ok: false,
        error: {
          code: slotOutcome === 'timeout' ? 'TIMEOUT' : 'RUNTIME_UNAVAILABLE',
          message:
            slotOutcome === 'timeout'
              ? 'Image chunk read timed out waiting for an available host slot.'
              : 'Remote image streaming is busy or closed.',
        },
      }
    }

    // Re-verify grant still exists and belongs to connOwnerKey after any queue wait.
    const postWaitNow = Date.now()
    const liveGrant = this.grants.get(input.streamId)
    if (
      this.disposed ||
      !liveGrant ||
      liveGrant.connOwnerKey !== connOwnerKey ||
      liveGrant.expiresAt <= postWaitNow
    ) {
      this.activeReads = Math.max(0, this.activeReads - 1)
      this.drainWaitQueue()
      if (liveGrant && liveGrant.expiresAt <= postWaitNow) {
        this.deleteGrant(input.streamId)
      }
      return {
        ok: false,
        error: { code: 'PERMISSION_DENIED', message: 'Image stream handle is invalid or expired.' },
      }
    }

    const remainingDeadlineMs = deadlineAt - postWaitNow
    if (remainingDeadlineMs <= 0) {
      this.activeReads = Math.max(0, this.activeReads - 1)
      this.drainWaitQueue()
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Image chunk read timed out.' },
      }
    }

    // Refresh LRU order and idle TTL up to maxExpiresAt
    liveGrant.expiresAt = Math.min(
      liveGrant.maxExpiresAt,
      postWaitNow + REMOTE_PROJECT_IMAGE_STREAM_TTL_MS,
    )
    this.grants.delete(input.streamId)
    this.grants.set(input.streamId, liveGrant)
    const connSet = this.grantsByConn.get(connOwnerKey)
    if (connSet) {
      connSet.delete(input.streamId)
      connSet.add(input.streamId)
    }

    const controller = new AbortController()
    const op: ActiveChunkOp = {
      connOwnerKey,
      controller,
      timer: undefined,
      handle: undefined,
      aborted: false,
      settled: false,
      openInFlight: false,
      closeInFlight: false,
      cancel: () => undefined,
      finish: () => undefined,
    }

    const releaseSlotOnce = (): void => {
      if (op.settled) return
      op.settled = true
      this.activeOps.delete(op)
      if (op.timer) {
        clearTimeout(op.timer)
        op.timer = undefined
      }
      this.activeReads = Math.max(0, this.activeReads - 1)
      this.drainWaitQueue()
    }

    const closeHandleAndRelease = (): void => {
      if (op.timer) {
        clearTimeout(op.timer)
        op.timer = undefined
      }
      const handleToClose = op.handle
      op.handle = undefined
      if (!handleToClose) {
        if (!op.openInFlight && !op.closeInFlight) releaseSlotOnce()
        return
      }
      op.closeInFlight = true
      void handleToClose
        .close()
        .catch(() => undefined)
        .finally(() => {
          op.closeInFlight = false
          if (!op.openInFlight) releaseSlotOnce()
        })
    }

    op.finish = (): void => {
      closeHandleAndRelease()
    }
    op.cancel = (reason: string): void => {
      if (op.aborted) return
      op.aborted = true
      controller.abort(new Error(reason))
      closeHandleAndRelease()
    }
    op.timer = setTimeout(() => {
      op.cancel('Remote image chunk read timed out.')
    }, remainingDeadlineMs)
    op.timer.unref?.()
    this.activeOps.add(op)

    const raceWithOp = <T>(promise: Promise<T>): Promise<T> => {
      if (op.aborted || this.disposed) {
        return Promise.reject(new Error('Remote image chunk read cancelled.'))
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(new Error('Remote image chunk read timed out.'))
        controller.signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          (value) => {
            controller.signal.removeEventListener('abort', onAbort)
            resolve(value)
            return undefined
          },
          (error: unknown) => {
            controller.signal.removeEventListener('abort', onAbort)
            reject(error instanceof Error ? error : new Error(String(error)))
            return undefined
          },
        )
      })
    }

    try {
      op.openInFlight = true
      const openPromise = open(
        liveGrant.meta.canonicalPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      // Retain physical concurrency slot until open() settles and any late handle closes.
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

      const handle = await raceWithOp(openPromise)
      if (op.aborted || this.disposed) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image chunk read timed out or was cancelled.' },
        }
      }
      op.handle = handle

      const beforeStat = await raceWithOp(handle.stat({ bigint: true }))
      if (op.aborted || this.disposed) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image chunk read timed out or was cancelled.' },
        }
      }
      if (!matchesGrantVersion(beforeStat, liveGrant.meta)) {
        this.deleteGrant(input.streamId)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This image changed on disk. Reload to view the latest version.',
          },
        }
      }

      const toRead = Math.min(
        input.length,
        REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
        liveGrant.meta.byteLength - input.offset,
      )
      const buf = Buffer.allocUnsafe(toRead)
      let bytesReadTotal = 0
      while (bytesReadTotal < toRead) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded loop completing exact <=256 KiB slice.
        const { bytesRead } = await raceWithOp(
          handle.read(buf, bytesReadTotal, toRead - bytesReadTotal, input.offset + bytesReadTotal),
        )
        if (op.aborted || this.disposed) {
          return {
            ok: false,
            error: { code: 'TIMEOUT', message: 'Image chunk read timed out or was cancelled.' },
          }
        }
        if (bytesRead <= 0) {
          this.deleteGrant(input.streamId)
          return {
            ok: false,
            error: {
              code: 'CONFLICT',
              message: 'This image changed on disk while streaming.',
            },
          }
        }
        bytesReadTotal += bytesRead
      }

      const afterStat = await raceWithOp(handle.stat({ bigint: true }))
      if (op.aborted || this.disposed) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image chunk read timed out or was cancelled.' },
        }
      }
      if (!matchesGrantVersion(afterStat, liveGrant.meta)) {
        this.deleteGrant(input.streamId)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'This image changed on disk while streaming.',
          },
        }
      }

      return {
        ok: true,
        value: {
          streamId: input.streamId,
          offset: input.offset,
          totalBytes: liveGrant.meta.byteLength,
          dataBase64: buf.subarray(0, bytesReadTotal).toString('base64'),
          eof: input.offset + bytesReadTotal >= liveGrant.meta.byteLength,
        },
      }
    } catch {
      if (op.aborted) {
        return {
          ok: false,
          error: { code: 'TIMEOUT', message: 'Image chunk read timed out or was cancelled.' },
        }
      }
      return {
        ok: false,
        error: { code: 'CONTEXT_UNAVAILABLE', message: 'Could not read image chunk from host.' },
      }
    } finally {
      op.finish()
    }
  }

  revokeForConnection(connOwnerKey: string): void {
    const connSet = this.grantsByConn.get(connOwnerKey)
    if (connSet) {
      this.grantsByConn.delete(connOwnerKey)
      for (const streamId of connSet) {
        this.grants.delete(streamId)
      }
      connSet.clear()
    }
    for (let i = this.waitQueue.length - 1; i >= 0; i -= 1) {
      const waiter = this.waitQueue[i]!
      if (waiter.connOwnerKey === connOwnerKey) {
        this.waitQueue.splice(i, 1)
        waiter.resolve('cancelled')
      }
    }
    for (const op of this.activeOps) {
      if (op.connOwnerKey === connOwnerKey) {
        op.cancel('Remote connection disconnected.')
      }
    }
  }

  dispose(): void {
    this.disposed = true
    const queued = this.waitQueue.splice(0)
    for (const waiter of queued) {
      waiter.resolve('cancelled')
    }
    for (const op of this.activeOps) {
      op.cancel('Remote image stream host disposed.')
    }
    this.grants.clear()
    this.grantsByConn.clear()
  }

  private purgeExpired(now: number): void {
    for (const [streamId, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.deleteGrant(streamId)
      }
    }
  }

  private deleteGrant(streamId: string): void {
    const existing = this.grants.get(streamId)
    if (!existing) return
    this.grants.delete(streamId)
    const connSet = this.grantsByConn.get(existing.connOwnerKey)
    if (connSet) {
      connSet.delete(streamId)
      if (connSet.size === 0) {
        this.grantsByConn.delete(existing.connOwnerKey)
      }
    }
  }
}
