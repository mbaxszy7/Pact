import type { ConversationWindow } from './conversation-window'

export const DEFAULT_MAX_WARM_WINDOW_BYTES = 2 * 1024 * 1024
export const WARM_WINDOW_TTL_MS = 5 * 60 * 1000

export interface WarmWindowEntry {
  readonly window: ConversationWindow
  readonly bytes: number
  readonly cachedAt: number
}

function estimateValueBytes(value: unknown, limit: number, depth = 0): number {
  if (value === null || value === undefined) return 8
  if (typeof value === 'string') return value.length * 3 + 24
  if (typeof value === 'number' || typeof value === 'boolean') return 16
  if (depth >= 12) return 64
  if (Array.isArray(value)) {
    let bytes = 48
    for (const item of value) {
      bytes += estimateValueBytes(item, limit - bytes, depth + 1)
      if (bytes > limit) return bytes
    }
    return bytes
  }
  if (typeof value === 'object') {
    let bytes = 64
    for (const [key, entry] of Object.entries(value)) {
      bytes += key.length * 2 + 16 + estimateValueBytes(entry, limit - bytes, depth + 1)
      if (bytes > limit) return bytes
    }
    return bytes
  }
  return 16
}

export function composeWarmWindowKey(scopeKey: string | undefined, sessionId: string): string {
  return `${scopeKey ?? 'local'}\0${sessionId}`
}

export class WarmWindowCache {
  private readonly entries = new Map<string, WarmWindowEntry>()
  private totalBytes = 0

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly now: () => number,
  ) {}

  set(sessionId: string, window: ConversationWindow, cachedAt: number): void {
    if (this.maxEntries <= 0) return
    this.delete(sessionId)
    const bytes = estimateValueBytes(window, this.maxBytes)
    if (bytes > this.maxBytes) return
    const now = this.now()
    if (now - cachedAt > WARM_WINDOW_TTL_MS) return
    for (const [id, entry] of this.entries) {
      if (now - entry.cachedAt > WARM_WINDOW_TTL_MS) this.delete(id)
    }
    while (this.entries.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.delete(oldest)
    }
    this.entries.set(sessionId, { window, bytes, cachedAt })
    this.totalBytes += bytes
  }

  take(sessionId: string): WarmWindowEntry | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry) return undefined
    this.delete(sessionId)
    return this.now() - entry.cachedAt > WARM_WINDOW_TTL_MS ? undefined : entry
  }

  delete(sessionId: string): void {
    const existing = this.entries.get(sessionId)
    if (!existing) return
    this.entries.delete(sessionId)
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes)
  }

  deleteSessionInHostScope(scopeKey: string | undefined, sessionId: string): void {
    const parts = (scopeKey ?? 'local').split(':')
    const hostPrefix = parts[0] === 'remote' && parts.length >= 2 ? `remote:${parts[1]}` : parts[0]!
    const suffix = `\0${sessionId}`
    const childPrefix = `${hostPrefix}:`
    const exactKey = `${hostPrefix}${suffix}`
    for (const key of this.entries.keys()) {
      if (key === exactKey || (key.startsWith(childPrefix) && key.endsWith(suffix))) {
        this.delete(key)
      }
    }
  }

  evictScope(scopeKey: string): void {
    const exactPrefix = `${scopeKey}\0`
    const childPrefix = `${scopeKey}:`
    for (const key of this.entries.keys()) {
      if (key.startsWith(exactPrefix) || key.startsWith(childPrefix)) this.delete(key)
    }
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}
