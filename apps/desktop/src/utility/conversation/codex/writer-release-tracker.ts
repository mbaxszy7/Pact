const MAX_TRACKED_RELEASE_THREADS = 64
const MAX_ENTRIES_PER_THREAD = 8
const MAX_TOTAL_TRACKED_ENTRIES = 128
const RELEASE_ENTRY_TTL_MS = 10_000
const RECENT_RELEASE_TTL_MS = 5_000
const RELEASE_WAIT_TIMEOUT_MS = 5_000

interface TrackedReleaseEntry {
  readonly promise: Promise<boolean>
  readonly expiresAt: number
}

export interface CodexWriterReleaseTrackerOptions {
  readonly releaseIdleHolder?: (
    threadId: string,
    excludeExecutorId: string,
    signal: AbortSignal,
  ) => Promise<boolean>
}

/**
 * Bounded per-Utility coordinator that eliminates Pact's own internal Codex writer-lock races:
 * - Tracks in-flight closing Codex connections by loaded `threadId` (<= 64 threads, <= 8 entries/thread,
 *   <= 128 total entries, 10 s TTL, with Promise-level deduplication).
 * - Preserves a short TTL record of confirmed physical releases so concurrent callers never miss
 *   a close that completes while scanning idle adapters.
 * - Can cooperatively unsubscribe an idle in-process Codex adapter that still holds `threadId`.
 * - Enforces a single unified 5 s deadline AND immediate `dispose()` wakeup across BOTH idle release
 *   and pending close waits.
 */
export class CodexWriterReleaseTracker {
  private readonly releases = new Map<string, Set<TrackedReleaseEntry>>()
  private readonly recentlyReleasedAt = new Map<string, number>()
  private readonly seenThreadsByPromise = new WeakMap<Promise<boolean | void>, Set<string>>()
  private readonly activeWaiterCancels = new Set<() => void>()
  private totalEntries = 0
  private disposed = false

  constructor(private readonly options: CodexWriterReleaseTrackerOptions = {}) {}

  /**
   * Registers a closing connection's release promise for `threadId`.
   * Resolves to `true` iff physical release succeeded; rejection or `false` marks release uncertain.
   */
  trackRelease(threadId: string, releasePromise: Promise<boolean | void>): void {
    if (this.disposed || !threadId) return
    let seenThreads = this.seenThreadsByPromise.get(releasePromise)
    if (seenThreads?.has(threadId)) return
    if (!seenThreads) {
      seenThreads = new Set()
      this.seenThreadsByPromise.set(releasePromise, seenThreads)
    }
    seenThreads.add(threadId)

    const now = Date.now()
    this.purgeExpired(now)

    let set = this.releases.get(threadId)
    if (!set) {
      while (this.releases.size >= MAX_TRACKED_RELEASE_THREADS) {
        const oldestKey = this.releases.keys().next().value
        if (!oldestKey) break
        this.deleteThreadBucket(oldestKey)
      }
      set = new Set()
      this.releases.set(threadId, set)
    } else {
      this.releases.delete(threadId)
      this.releases.set(threadId, set)
    }

    while (set.size >= MAX_ENTRIES_PER_THREAD) {
      const oldestEntry = set.values().next().value
      if (!oldestEntry) break
      set.delete(oldestEntry)
      this.totalEntries = Math.max(0, this.totalEntries - 1)
    }
    while (this.totalEntries >= MAX_TOTAL_TRACKED_ENTRIES) {
      const oldestThread = this.releases.keys().next().value
      if (!oldestThread) break
      const bucket = this.releases.get(oldestThread)
      const oldestEntry = bucket?.values().next().value
      if (!bucket || !oldestEntry) {
        this.releases.delete(oldestThread)
        continue
      }
      bucket.delete(oldestEntry)
      this.totalEntries = Math.max(0, this.totalEntries - 1)
      if (bucket.size === 0 && oldestThread !== threadId) {
        this.releases.delete(oldestThread)
      }
    }

    const settled: Promise<boolean> = releasePromise.then(
      (result) => result !== false,
      () => false,
    )
    const entry: TrackedReleaseEntry = {
      promise: settled,
      expiresAt: now + RELEASE_ENTRY_TTL_MS,
    }
    set.add(entry)
    this.totalEntries += 1
    void settled.then((succeeded) => {
      const current = this.releases.get(threadId)
      if (current?.delete(entry)) {
        this.totalEntries = Math.max(0, this.totalEntries - 1)
        if (current.size === 0) this.releases.delete(threadId)
      }
      if (succeeded && !this.disposed) {
        this.recordRecentRelease(threadId, Date.now())
      }
      return undefined
    })
  }

  /**
   * Attempts to clear any local Pact writer lock on `threadId` (either by unsubscribing an idle
   * sibling adapter or awaiting an in-flight connection close) within one unified 5 s deadline.
   * Returns `true` iff a local physical release was positively confirmed.
   */
  async waitForRelease(
    threadId: string,
    excludeExecutorId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.disposed || !threadId || signal.aborted) return false
    const startedAt = Date.now()
    const deadlineAt = startedAt + RELEASE_WAIT_TIMEOUT_MS
    this.purgeExpired(startedAt)

    // Snapshot in-flight releases BEFORE awaiting releaseIdleHolder so a close finishing during
    // the scan is never missed.
    const pendingSet = new Set<Promise<boolean>>()
    const initialEntries = this.releases.get(threadId)
    if (initialEntries) {
      for (const entry of initialEntries) pendingSet.add(entry.promise)
    }

    let releasedLocally = false
    const boundedController = new AbortController()
    const abortWithTimeout = (): void => {
      if (!boundedController.signal.aborted) {
        boundedController.abort(new Error('Codex local writer release wait timed out.'))
      }
    }
    const onParentAbort = (): void => boundedController.abort(signal.reason)
    const onDispose = (): void => {
      if (!boundedController.signal.aborted) {
        boundedController.abort(new Error('Codex writer release tracker disposed.'))
      }
    }
    signal.addEventListener('abort', onParentAbort, { once: true })
    this.activeWaiterCancels.add(onDispose)

    // Anchor the single cancellation timer strictly to `deadlineAt` so `boundedController.signal`
    // always fires BEFORE any timeout return (never leaving releaseIdleHolder without an abort).
    const initialRemainingMs = deadlineAt - Date.now()
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    if (initialRemainingMs <= 0) {
      abortWithTimeout()
    } else {
      deadlineTimer = setTimeout(abortWithTimeout, initialRemainingMs)
      deadlineTimer.unref?.()
    }

    const raceWithBoundedSignal = <T>(promise: Promise<T>, fallbackOnAbort: T): Promise<T> => {
      if (Date.now() >= deadlineAt) {
        abortWithTimeout()
      }
      if (boundedController.signal.aborted || this.disposed) {
        return Promise.resolve(fallbackOnAbort)
      }
      return new Promise<T>((resolveRace) => {
        let done = false
        const finish = (value: T): void => {
          if (done) return
          done = true
          boundedController.signal.removeEventListener('abort', onAbort)
          resolveRace(value)
        }
        const onAbort = (): void => finish(fallbackOnAbort)
        boundedController.signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          (value) => finish(value),
          () => finish(fallbackOnAbort),
        )
      })
    }

    try {
      if (this.options.releaseIdleHolder) {
        let idlePromise: Promise<boolean> | undefined
        try {
          idlePromise = this.options.releaseIdleHolder(
            threadId,
            excludeExecutorId,
            boundedController.signal,
          )
        } catch {
          idlePromise = undefined
        }
        if (idlePromise) {
          // Track physical idle release under the bounded registry so even if the caller times out,
          // physical completion remains observable and never causes unhandled rejections.
          this.trackRelease(threadId, idlePromise)
          const unsubscribed = await raceWithBoundedSignal(idlePromise, false)
          if (unsubscribed) releasedLocally = true
        }
      }

      if (signal.aborted || boundedController.signal.aborted || this.disposed) return false

      const afterScanNow = Date.now()
      this.purgeExpired(afterScanNow)
      const currentEntries = this.releases.get(threadId)
      if (currentEntries) {
        for (const entry of currentEntries) pendingSet.add(entry.promise)
      }

      const recentAt = this.recentlyReleasedAt.get(threadId)
      if (recentAt !== undefined && recentAt >= startedAt) {
        releasedLocally = true
      }

      if (pendingSet.size === 0) return releasedLocally
      const remainingMs = deadlineAt - Date.now()
      if (remainingMs <= 0) {
        abortWithTimeout()
        return releasedLocally
      }

      const pending = [...pendingSet]
      const closeConfirmed = await raceWithBoundedSignal(
        Promise.all(pending).then((outcomes) => outcomes.some(Boolean)),
        false,
      )
      return closeConfirmed || releasedLocally
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
      signal.removeEventListener('abort', onParentAbort)
      this.activeWaiterCancels.delete(onDispose)
    }
  }

  dispose(): void {
    this.disposed = true
    const cancels = [...this.activeWaiterCancels]
    this.activeWaiterCancels.clear()
    for (const cancel of cancels) cancel()
    this.releases.clear()
    this.recentlyReleasedAt.clear()
    this.totalEntries = 0
  }

  private deleteThreadBucket(threadId: string): void {
    const bucket = this.releases.get(threadId)
    if (!bucket) return
    this.totalEntries = Math.max(0, this.totalEntries - bucket.size)
    this.releases.delete(threadId)
  }

  private recordRecentRelease(threadId: string, now: number): void {
    if (this.recentlyReleasedAt.has(threadId)) {
      this.recentlyReleasedAt.delete(threadId)
    } else {
      while (this.recentlyReleasedAt.size >= MAX_TRACKED_RELEASE_THREADS) {
        const oldest = this.recentlyReleasedAt.keys().next().value
        if (!oldest) break
        this.recentlyReleasedAt.delete(oldest)
      }
    }
    this.recentlyReleasedAt.set(threadId, now)
  }

  private purgeExpired(now: number): void {
    for (const [threadId, entries] of this.releases) {
      for (const entry of entries) {
        if (entry.expiresAt <= now) {
          entries.delete(entry)
          this.totalEntries = Math.max(0, this.totalEntries - 1)
        }
      }
      if (entries.size === 0) this.releases.delete(threadId)
    }
    for (const [threadId, recordedAt] of this.recentlyReleasedAt) {
      if (recordedAt + RECENT_RELEASE_TTL_MS <= now) {
        this.recentlyReleasedAt.delete(threadId)
      }
    }
  }
}
