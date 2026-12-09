export const MAX_CONCURRENT_SOURCE_READS = 1
export const MAX_QUEUED_SOURCE_READS = 3

export class SourceReadQueueFullError extends Error {
  constructor() {
    super(
      `Too many concurrent frozen source reads (${MAX_CONCURRENT_SOURCE_READS} active + ${MAX_QUEUED_SOURCE_READS} waiting max). Wait for an earlier read to finish.`,
    )
    this.name = 'SourceReadQueueFullError'
  }
}

export class SourceReadQueueAbortedError extends Error {
  constructor(message = 'This frozen source read was cancelled before execution.') {
    super(message)
    this.name = 'SourceReadQueueAbortedError'
  }
}

interface QueuedWaiter {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
  readonly cleanupAbort: () => void
}

/**
 * Bounded FIFO semaphore (`1 active + <= 3 waiting`, 4 total matching HTTP transport cap) for MCP
 * `read_collaboration_source` calls. Allows models issuing parallel read `tool_use` batches to
 * execute cleanly in FIFO order without spurious concurrency rejections while hard-capping
 * memory/waiters and cancelling on abort/dispose.
 */
export class BoundedSourceReadQueue {
  private active = 0
  private disposed = false
  private readonly waiters: QueuedWaiter[] = []

  constructor(
    private readonly maxConcurrent = MAX_CONCURRENT_SOURCE_READS,
    private readonly maxWaiting = MAX_QUEUED_SOURCE_READS,
  ) {}

  get activeCount(): number {
    return this.active
  }

  get waitingCount(): number {
    return this.waiters.length
  }

  async run<T>(task: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal)
    try {
      if (signal?.aborted) {
        throw new SourceReadQueueAbortedError()
      }
      return await task()
    } finally {
      release()
    }
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.disposed) {
      throw new SourceReadQueueAbortedError('This source read queue has been closed.')
    }
    if (signal?.aborted) {
      throw new SourceReadQueueAbortedError()
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1
      return this.createRelease()
    }
    if (this.waiters.length >= this.maxWaiting) {
      throw new SourceReadQueueFullError()
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) {
          this.waiters.splice(idx, 1)
          waiter.cleanupAbort()
          reject(new SourceReadQueueAbortedError())
        }
      }
      const waiter: QueuedWaiter = {
        resolve: () => {
          waiter.cleanupAbort()
          resolve()
        },
        reject: (error) => {
          waiter.cleanupAbort()
          reject(error)
        },
        cleanupAbort: () => {
          signal?.removeEventListener('abort', onAbort)
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
    const release = this.createRelease()
    if (this.disposed || signal?.aborted) {
      release()
      throw new SourceReadQueueAbortedError(
        this.disposed ? 'This source read queue has been closed.' : undefined,
      )
    }
    return release
  }

  dispose(reason = 'This source read queue has been closed.'): void {
    this.disposed = true
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const waiter of pending) {
      waiter.reject(new SourceReadQueueAbortedError(reason))
    }
  }

  private createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) {
        next.resolve()
        return
      }
      this.active = Math.max(0, this.active - 1)
    }
  }
}
