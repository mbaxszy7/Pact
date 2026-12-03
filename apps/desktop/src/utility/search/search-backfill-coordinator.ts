import type { SearchRepository } from '@pact/persistence'

export interface SearchBackfillCoordinatorOptions {
  readonly searchRepository: SearchRepository
  readonly isClosing: () => boolean
  readonly maxRowsPerBatch?: number | undefined
  readonly maxBytesPerBatch?: number | undefined
  readonly onBatchError?: (() => void) | undefined
}

/**
 * Single-instance, crash-resumable background coordinator in Utility that advances
 * `SearchRepository.runBackfillBatch()` in short transactions after `runtime.ready.event`.
 * Yields via `setImmediate` between batches and stops immediately on shutdown/dispose.
 */
export class SearchBackfillCoordinator {
  private disposed = false
  private running = false
  private pendingTrigger = false
  private scheduledHandle: ReturnType<typeof setImmediate> | undefined

  constructor(private readonly options: SearchBackfillCoordinatorOptions) {}

  /** Starts or re-triggers background backfill (idempotent single-flight). */
  trigger(): void {
    if (this.disposed || this.options.isClosing()) return
    if (this.running) {
      this.pendingTrigger = true
      return
    }
    this.scheduleNextTick()
  }

  /** Synchronously cancels any scheduled tick and blocks further backfill batches. */
  dispose(): void {
    this.disposed = true
    this.pendingTrigger = false
    if (this.scheduledHandle !== undefined) {
      clearImmediate(this.scheduledHandle)
      this.scheduledHandle = undefined
    }
  }

  private scheduleNextTick(): void {
    if (this.disposed || this.options.isClosing() || this.scheduledHandle !== undefined) return
    this.scheduledHandle = setImmediate(() => {
      this.scheduledHandle = undefined
      this.runOneStep()
    })
  }

  private runOneStep(): void {
    if (this.disposed || this.options.isClosing()) return
    this.running = true
    try {
      const result = this.options.searchRepository.runBackfillBatch({
        maxRows: this.options.maxRowsPerBatch,
        maxBytes: this.options.maxBytesPerBatch,
      })
      if (this.disposed || this.options.isClosing()) return
      if (!result.done || this.pendingTrigger) {
        this.pendingTrigger = false
        if (this.options.searchRepository.hasPendingBackfill()) {
          this.scheduleNextTick()
        }
      }
    } catch {
      this.options.onBatchError?.()
      this.pendingTrigger = false
    } finally {
      this.running = false
    }
  }
}
