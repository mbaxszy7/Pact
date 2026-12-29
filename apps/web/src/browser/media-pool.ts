import type { ProjectImageMediaLease, ProjectImageMimeType } from '@pact/contracts'

export const MAX_WEB_MEDIA_POOL_BYTES = 48 * 1024 * 1024

interface MediaPoolEntry {
  readonly resourceId: string
  readonly blobUrl: string
  readonly byteLength: number
}

export interface MintedMediaLease {
  readonly blobUrl: string
  readonly mediaLease: ProjectImageMediaLease
}

/**
 * Bounded main-thread `Blob` + `URL.createObjectURL` lease pool for remote project images.
 * Enforces a hard resident byte cap (48 MiB covering active preview + embed LRU) and
 * deterministically calls `URL.revokeObjectURL` on lease release, eviction, host disconnect,
 * tab takeover yield, or session logout, notifying subscribers when a lease is pressure-evicted.
 */
export class WebMediaResourcePool {
  private readonly entries = new Map<string, MediaPoolEntry>()
  private readonly revokeListeners = new Set<(resourceId: string) => void>()
  private totalBytes = 0
  private readonly maxBytes: number
  private readonly createUrl: (blob: Blob) => string
  private readonly revokeUrl: (url: string) => void

  constructor(options?: {
    readonly maxBytes?: number
    readonly createObjectURL?: (blob: Blob) => string
    readonly revokeObjectURL?: (url: string) => void
  }) {
    this.maxBytes = options?.maxBytes ?? MAX_WEB_MEDIA_POOL_BYTES
    this.createUrl = options?.createObjectURL ?? ((blob) => URL.createObjectURL(blob))
    this.revokeUrl = options?.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url))
  }

  getResidentBytes(): number {
    return this.totalBytes
  }

  getLeaseCount(): number {
    return this.entries.size
  }

  /** Promotes an active lease to most-recently-used so eviction follows true LRU rather than FIFO. */
  touch(resourceId: string): boolean {
    const entry = this.entries.get(resourceId)
    if (!entry) return false
    this.entries.delete(resourceId)
    this.entries.set(resourceId, entry)
    return true
  }

  onLeaseRevoked(listener: (resourceId: string) => void): () => void {
    this.revokeListeners.add(listener)
    return () => {
      this.revokeListeners.delete(listener)
    }
  }

  private notifyRevoked(resourceId: string): void {
    for (const listener of this.revokeListeners) {
      try {
        listener(resourceId)
      } catch {
        // Ignore subscriber errors during lease revocation.
      }
    }
  }

  mint(buffer: ArrayBuffer, mimeType: ProjectImageMimeType): MintedMediaLease | undefined {
    const byteLength = buffer.byteLength
    if (byteLength > this.maxBytes) return undefined
    while (this.entries.size > 0 && this.totalBytes + byteLength > this.maxBytes) {
      const oldestId = this.entries.keys().next().value
      if (!oldestId) break
      this.release(oldestId, true)
    }
    const blob = new Blob([buffer], { type: mimeType })
    const blobUrl = this.createUrl(blob)
    const resourceId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `lease-${Date.now()}-${Math.random().toString(36).slice(2)}`
    this.entries.set(resourceId, { resourceId, blobUrl, byteLength })
    this.totalBytes += byteLength
    return {
      blobUrl,
      mediaLease: {
        kind: 'leased',
        resourceId,
        residentBytes: byteLength,
        connectionBound: true,
      },
    }
  }

  release(resourceId: string, notify = false): boolean {
    const entry = this.entries.get(resourceId)
    if (!entry) return false
    this.entries.delete(resourceId)
    this.totalBytes = Math.max(0, this.totalBytes - entry.byteLength)
    try {
      this.revokeUrl(entry.blobUrl)
    } catch {
      // Ignore already-revoked or test-stubbed object URL errors.
    }
    if (notify) this.notifyRevoked(resourceId)
    return true
  }

  revokeAll(): void {
    // Host disconnect / teardown invalidation is handled by `remote-media-invalidated`
    // (preserving auto-reload on reconnect), whereas `notifyRevoked` is reserved for
    // capacity pressure evictions inside `mint()`.
    for (const entry of this.entries.values()) {
      try {
        this.revokeUrl(entry.blobUrl)
      } catch {
        // Ignore errors during teardown.
      }
    }
    this.entries.clear()
    this.totalBytes = 0
  }
}
