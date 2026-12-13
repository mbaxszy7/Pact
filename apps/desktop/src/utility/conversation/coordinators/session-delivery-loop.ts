/**
 * Per-session serialized delivery loop modeled on Orca `StructuredAgentSessionDeliveryLoop`.
 *
 * Guarantees at most one in-flight dispatch evaluation per `sessionId`; concurrent wakes
 * coalesce into a single follow-up pass after the current step settles, deriving every
 * next action strictly from authoritative SQLite + live runtime ownership state.
 */
export class SessionDeliveryLoop {
  private readonly active = new Map<string, Promise<void>>()
  private readonly dirty = new Set<string>()
  private disposed = false

  constructor(
    private readonly step: (sessionId: string) => Promise<void>,
    private readonly isDisposed: () => boolean,
  ) {}

  wake(sessionId: string): Promise<void> {
    if (this.disposed || this.isDisposed()) return Promise.resolve()
    const existing = this.active.get(sessionId)
    if (existing) {
      this.dirty.add(sessionId)
      return existing
    }
    const deferred = Promise.withResolvers<void>()
    this.active.set(sessionId, deferred.promise)
    void this.drain(sessionId).finally(() => {
      if (this.active.get(sessionId) === deferred.promise) {
        this.active.delete(sessionId)
      }
      const needsFollowUp = this.dirty.delete(sessionId)
      deferred.resolve()
      if (needsFollowUp && !this.disposed && !this.isDisposed()) {
        setImmediate(() => {
          void this.wake(sessionId)
        })
      }
    })
    return deferred.promise
  }

  private async drain(sessionId: string): Promise<void> {
    let passes = 0
    for (;;) {
      this.dirty.delete(sessionId)
      if (this.disposed || this.isDisposed()) return
      try {
        // oxlint-disable-next-line no-await-in-loop -- Strictly serialized per-session dispatch loop.
        await this.step(sessionId)
      } catch {
        // Step handler owns any durable pause/error projection; never leak unhandled rejections.
        this.dirty.delete(sessionId)
        return
      }
      passes += 1
      if (!this.dirty.has(sessionId) || passes >= 8) return
    }
  }

  dispose(): void {
    this.disposed = true
    this.dirty.clear()
  }
}
