import type { ImageReadPart } from '@pact/contracts'

import {
  IMAGE_IO_BYTES,
  imageMediaTypeSchema,
  REMOTE_CLIENT_IMAGE_CACHE_MAX_BYTES,
  REMOTE_CLIENT_IMAGE_CACHE_TTL_MS,
  REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES,
} from '@pact/contracts'

import { fromBase64, toBase64 } from '../crypto/bytes.js'

const MAX_CACHE_ITEMS = 256
const MAX_WAITERS_PER_IMAGE = 64

function decodeChunk(data: string): Uint8Array | undefined {
  try {
    return fromBase64(data)
  } catch {
    return undefined
  }
}

interface CachedImageEntry {
  readonly key: string
  readonly generation: number
  readonly imageId: string
  readonly totalBytes: number
  readonly mediaType: ImageReadPart['mediaType']
  readonly buffer: Uint8Array
  contiguousBytes: number
  done: boolean
  expiresAtMs: number
  waiters: Set<() => void>
}

function cacheKey(hostId: string, sessionId: string, imageId: string, variant: string): string {
  return `${hostId}:${sessionId}:${imageId}:${variant}`
}

/**
 * Bounded client RAM cache for Host-pushed 256 KiB streaming original image chunks.
 * Caps: <= 64 MiB per image, <= 128 MiB total (LRU eviction), 60s TTL with idle expiry reaper.
 *
 * Key invariants:
 * - Only `admitFirstPart` (validated offset-0 response on the current connection generation)
 *   may allocate a new cache entry.
 * - `admitPrefetchChunk` strictly advances an EXISTING entry in the current generation and
 *   ignores late chunks for missing/evicted entries (never re-allocating a Uint8Array).
 * - `clear()` bumps `generation` so in-flight responses from closed connections cannot repopulate.
 */
export class RemoteImageCache {
  private readonly entries = new Map<string, CachedImageEntry>()
  private totalBytes = 0
  private generation = 0
  private readonly nowFn: () => number
  private sweepTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options?: { readonly now?: (() => number) | undefined }) {
    this.nowFn = options?.now ?? (() => Date.now())
  }

  getGeneration(): number {
    return this.generation
  }

  admitFirstPart(
    hostId: string,
    sessionId: string,
    variant: 'original' | 'thumbnail',
    part: ImageReadPart,
    expectedGeneration?: number,
  ): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) return
    if (
      part.offset !== 0 ||
      part.totalBytes <= 0 ||
      part.totalBytes > REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES ||
      part.totalBytes > REMOTE_CLIENT_IMAGE_CACHE_MAX_BYTES
    ) {
      return
    }
    this.sweepExpired()
    const bytes = decodeChunk(part.data)
    if (!bytes || bytes.byteLength > part.totalBytes) return

    const key = cacheKey(hostId, sessionId, part.imageId, variant)
    const existing = this.entries.get(key)
    if (existing) {
      if (
        existing.generation === this.generation &&
        existing.totalBytes === part.totalBytes &&
        existing.mediaType === part.mediaType &&
        existing.contiguousBytes >= bytes.byteLength &&
        bytes.every((byte, index) => existing.buffer[index] === byte)
      ) {
        this.touchHit(key, existing)
        return
      }
      this.evict(key, false)
    }
    while (
      (this.totalBytes + part.totalBytes > REMOTE_CLIENT_IMAGE_CACHE_MAX_BYTES ||
        this.entries.size >= MAX_CACHE_ITEMS) &&
      this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value
      if (!oldestKey) break
      this.evict(oldestKey, false)
    }

    const buffer = new Uint8Array(part.totalBytes)
    buffer.set(bytes)
    const entry: CachedImageEntry = {
      key,
      generation: this.generation,
      imageId: part.imageId,
      totalBytes: part.totalBytes,
      mediaType: part.mediaType,
      buffer,
      contiguousBytes: bytes.byteLength,
      done: !part.hasMore && bytes.byteLength >= part.totalBytes,
      expiresAtMs: this.nowFn() + REMOTE_CLIENT_IMAGE_CACHE_TTL_MS,
      waiters: new Set(),
    }
    this.entries.set(key, entry)
    this.totalBytes += part.totalBytes
    this.scheduleSweep()
  }

  admitPrefetchChunk(input: {
    readonly hostId: string
    readonly sessionId: string
    readonly imageId: string
    readonly variant: 'original' | 'thumbnail'
    readonly offset: number
    readonly totalBytes: number
    readonly mimeType: string
    readonly chunkBase64: string
    readonly done: boolean
  }): void {
    this.sweepExpired()
    if (input.totalBytes <= 0 || input.totalBytes > REMOTE_CLIENT_IMAGE_ITEM_MAX_BYTES) return
    const parsedMedia = imageMediaTypeSchema.safeParse(input.mimeType)
    if (!parsedMedia.success) return

    const key = cacheKey(input.hostId, input.sessionId, input.imageId, input.variant)
    const entry = this.entries.get(key)
    // Strictly advance an existing active entry; never allocate on late/unsolicited non-zero chunks.
    if (
      !entry ||
      entry.generation !== this.generation ||
      entry.totalBytes !== input.totalBytes ||
      entry.mediaType !== parsedMedia.data
    ) {
      return
    }

    const bytes = decodeChunk(input.chunkBase64)
    if (!bytes || input.offset < 0 || input.offset + bytes.byteLength > entry.totalBytes) return
    if (input.offset > entry.contiguousBytes) {
      // Gap in prefetch stream: do NOT refresh TTL or fabricate bytes.
      return
    }

    entry.buffer.set(bytes, input.offset)
    const end = input.offset + bytes.byteLength
    if (end > entry.contiguousBytes) {
      entry.contiguousBytes = end
    }
    if (input.done && entry.contiguousBytes >= entry.totalBytes) {
      entry.done = true
    }
    entry.expiresAtMs = this.nowFn() + REMOTE_CLIENT_IMAGE_CACHE_TTL_MS
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.scheduleSweep()

    for (const wake of Array.from(entry.waiters)) wake()
  }

  /**
   * Reads a 32 KiB slice from client cache, awaiting briefly if a contiguous prefetch stream
   * is actively filling the requested offset. If the prefetch stream stalls/was skipped by Host
   * (timeout before covering `targetEnd`), immediately evicts the incomplete entry so subsequent
   * slices fall back to direct RPC in 0ms without pinning RAM or renewing TTL.
   */
  async readSlice(input: {
    readonly hostId: string
    readonly sessionId: string
    readonly imageId: string
    readonly variant: 'original' | 'thumbnail'
    readonly offset: number
    readonly waitMs?: number | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<ImageReadPart | undefined> {
    if (input.signal?.aborted) return undefined
    this.sweepExpired()
    const key = cacheKey(input.hostId, input.sessionId, input.imageId, input.variant)
    const entry = this.entries.get(key)
    if (!entry || entry.generation !== this.generation) return undefined
    if (input.offset < 0 || input.offset > entry.totalBytes) {
      // Out-of-range offset must fall back to Host validation rather than faking EOF.
      return undefined
    }

    const targetEnd = Math.min(entry.totalBytes, input.offset + IMAGE_IO_BYTES)
    if (entry.contiguousBytes < targetEnd && !entry.done) {
      if (entry.waiters.size >= MAX_WAITERS_PER_IMAGE) return undefined
      const waitMs = Math.min(input.waitMs ?? 2_500, REMOTE_CLIENT_IMAGE_CACHE_TTL_MS)
      await new Promise<void>((resolve) => {
        const finish = (): void => {
          clearTimeout(timer)
          input.signal?.removeEventListener('abort', finish)
          entry.waiters.delete(wake)
          resolve()
        }
        const wake = (): void => {
          if (entry.contiguousBytes >= targetEnd || entry.done || this.entries.get(key) !== entry)
            finish()
        }
        const timer = setTimeout(finish, waitMs)
        input.signal?.addEventListener('abort', finish, { once: true })
        entry.waiters.add(wake)
      })
    }

    if (
      input.signal?.aborted ||
      this.entries.get(key) !== entry ||
      entry.generation !== this.generation
    )
      return undefined
    if (input.offset === entry.totalBytes) {
      this.touchHit(key, entry)
      return {
        imageId: entry.imageId,
        offset: input.offset,
        nextOffset: entry.totalBytes,
        totalBytes: entry.totalBytes,
        mediaType: entry.mediaType,
        data: '',
        hasMore: false,
      }
    }
    if (entry.contiguousBytes < targetEnd) {
      // Prefetch did not advance (e.g. Host skipped prefetch or aborted on backpressure):
      // evict immediately so Uint8Array is released and remaining slices take 0ms RPC fallback.
      this.evict(key)
      return undefined
    }

    this.touchHit(key, entry)
    const slice = entry.buffer.subarray(input.offset, targetEnd)
    return {
      imageId: entry.imageId,
      offset: input.offset,
      nextOffset: targetEnd,
      totalBytes: entry.totalBytes,
      mediaType: entry.mediaType,
      data: toBase64(slice),
      hasMore: targetEnd < entry.totalBytes,
    }
  }

  clear(): void {
    this.generation += 1
    if (this.sweepTimer !== undefined) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = undefined
    }
    for (const entry of this.entries.values()) {
      entry.done = true
      for (const wake of entry.waiters) wake()
      entry.waiters.clear()
    }
    this.entries.clear()
    this.totalBytes = 0
  }

  getStats(): { readonly items: number; readonly bytes: number } {
    this.sweepExpired()
    return { items: this.entries.size, bytes: this.totalBytes }
  }

  private touchHit(key: string, entry: CachedImageEntry): void {
    entry.expiresAtMs = this.nowFn() + REMOTE_CLIENT_IMAGE_CACHE_TTL_MS
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.scheduleSweep()
  }

  private sweepExpired(): void {
    const now = this.nowFn()
    let evicted = false
    for (const [key, entry] of Array.from(this.entries)) {
      if (entry.expiresAtMs <= now) {
        this.evict(key, false)
        evicted = true
      }
    }
    if (evicted || this.sweepTimer === undefined) {
      this.scheduleSweep()
    }
  }

  private scheduleSweep(): void {
    if (this.sweepTimer !== undefined) {
      clearTimeout(this.sweepTimer)
      this.sweepTimer = undefined
    }
    if (this.entries.size === 0) return
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of this.entries.values()) {
      if (entry.expiresAtMs < earliest) earliest = entry.expiresAtMs
    }
    const delayMs = Math.max(1, earliest - this.nowFn())
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined
      this.sweepExpired()
    }, delayMs)
  }

  private evict(key: string, reschedule = true): void {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes)
    entry.done = true
    for (const wake of entry.waiters) wake()
    entry.waiters.clear()
    if (reschedule) this.scheduleSweep()
  }
}
