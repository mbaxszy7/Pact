import type { ProjectFile, RpcResult } from '@pact/contracts'

const MAX_CONCURRENT_PREVIEW_READS = 3
const MAX_QUEUED_PREVIEW_READS = 16
const TRANSIENT_BUSY_RETRY_DELAYS_MS = [25, 60] as const

interface SlotWaiter {
  readonly wake: () => void
  readonly cancel: () => void
}

let activePreviewReadSlots = 0
const foregroundWaiters: SlotWaiter[] = []
const backgroundWaiters: SlotWaiter[] = []

function totalQueuedWaiters(): number {
  return foregroundWaiters.length + backgroundWaiters.length
}

/**
 * Shared Renderer-wide concurrency coordinator for `window.pact.readProjectFile` and
 * `window.pact.readProjectImage`. Unifies scheduling across `useWorkspacePanels`,
 * `useCodeReviewWorkbench`, and `WorkspaceImageEmbed` with strict foreground-over-background
 * FIFO priority and a global physical concurrency cap of 3.
 */
export function acquireSharedPreviewReadSlot(options?: {
  readonly onCancelled?: () => void
  readonly priority?: 'foreground' | 'background'
}): {
  readonly wait?: Promise<boolean>
  readonly cancelQueued: () => void
  readonly promoteToForeground: () => void
} {
  if (activePreviewReadSlots < MAX_CONCURRENT_PREVIEW_READS) {
    activePreviewReadSlots += 1
    return { cancelQueued: () => undefined, promoteToForeground: () => undefined }
  }
  const priority = options?.priority ?? 'background'
  if (totalQueuedWaiters() >= MAX_QUEUED_PREVIEW_READS) {
    if (priority === 'background') {
      options?.onCancelled?.()
      return {
        wait: Promise.resolve(false),
        cancelQueued: () => undefined,
        promoteToForeground: () => undefined,
      }
    }
    // Prefer evicting the tail of background waiters before touching foreground FIFO waiters.
    const evicted = backgroundWaiters.pop() ?? foregroundWaiters.shift()
    evicted?.cancel()
  }
  let targetQueue = priority === 'foreground' ? foregroundWaiters : backgroundWaiters
  let settled = false
  let waiter: SlotWaiter | undefined
  let resolveWait: ((acquired: boolean) => void) | undefined
  const removeFromQueue = (): void => {
    if (!waiter) return
    const idx = targetQueue.indexOf(waiter)
    if (idx >= 0) targetQueue.splice(idx, 1)
  }
  const wait = new Promise<boolean>((resolve) => {
    resolveWait = resolve
    waiter = {
      wake: () => {
        if (settled) return
        settled = true
        resolve(true)
      },
      cancel: () => {
        if (settled) return
        settled = true
        removeFromQueue()
        options?.onCancelled?.()
        resolve(false)
      },
    }
    targetQueue.push(waiter)
  })
  return {
    wait,
    cancelQueued: () => {
      if (settled) return
      settled = true
      removeFromQueue()
      options?.onCancelled?.()
      resolveWait?.(false)
    },
    promoteToForeground: () => {
      if (settled || !waiter || targetQueue === foregroundWaiters) return
      removeFromQueue()
      targetQueue = foregroundWaiters
      foregroundWaiters.push(waiter)
    },
  }
}

export function releaseSharedPreviewReadSlot(): void {
  const next = foregroundWaiters.shift() ?? backgroundWaiters.shift()
  if (next) {
    next.wake()
    return
  }
  activePreviewReadSlots = Math.max(0, activePreviewReadSlots - 1)
}

export function resetSharedPreviewReadSchedulerForTests(): void {
  activePreviewReadSlots = 0
  for (const waiter of foregroundWaiters.splice(0)) waiter.cancel()
  for (const waiter of backgroundWaiters.splice(0)) waiter.cancel()
  if (activeCodeReviewFileRead) {
    activeCodeReviewFileRead.cancelled = true
    activeCodeReviewFileRead.cancelWait?.()
    activeCodeReviewFileRead = null
  }
}

interface SharedInFlightFileRead {
  readonly key: string
  priority: 'foreground' | 'background'
  promise: Promise<RpcResult<ProjectFile> | undefined>
  consumers: number
  cancelled: boolean
  currentRequestId?: string | undefined
  cancelWait?: (() => void) | undefined
  promoteSlot?: (() => void) | undefined
}

let activeCodeReviewFileRead: SharedInFlightFileRead | null = null

function cancelFlight(flight: SharedInFlightFileRead): void {
  flight.cancelled = true
  flight.cancelWait?.()
  flight.cancelWait = undefined
  flight.promoteSlot = undefined
  if (flight.currentRequestId) {
    void window.pact?.cancelProjectPreviewRead?.(flight.currentRequestId)?.catch(() => undefined)
  }
}

function attachFlightConsumer(
  flight: SharedInFlightFileRead,
  priority: 'foreground' | 'background',
  onRegisterRelease: (release: () => void) => void,
): () => void {
  if (priority === 'foreground' && flight.priority !== 'foreground') {
    flight.priority = 'foreground'
    flight.promoteSlot?.()
  }
  let released = false
  const release = (): void => {
    if (released) return
    released = true
    flight.consumers = Math.max(0, flight.consumers - 1)
    if (flight.consumers === 0) {
      queueMicrotask(() => {
        if (flight.consumers === 0 && activeCodeReviewFileRead === flight) {
          cancelFlight(flight)
        }
      })
    }
  }
  onRegisterRelease(release)
  return release
}

function createCodeReviewFlight(input: {
  readonly readKey: string
  readonly sessionId: string
  readonly path: string
  readonly priority: 'foreground' | 'background'
}): SharedInFlightFileRead {
  const flight: SharedInFlightFileRead = {
    key: input.readKey,
    priority: input.priority,
    promise: Promise.resolve(undefined),
    consumers: 1,
    cancelled: false,
  }
  // Claim active ownership BEFORE running the async body so synchronous throws from
  // `window.pact.readProjectFile` still see `activeCodeReviewFileRead === flight` in `finally`.
  activeCodeReviewFileRead = flight

  flight.promise = (async (): Promise<RpcResult<ProjectFile> | undefined> => {
    try {
      for (let attempt = 0; attempt <= TRANSIENT_BUSY_RETRY_DELAYS_MS.length; attempt += 1) {
        if (flight.cancelled) return undefined

        const slot = acquireSharedPreviewReadSlot({ priority: flight.priority })
        let acquired = slot.wait === undefined
        if (slot.wait) {
          flight.cancelWait = slot.cancelQueued
          flight.promoteSlot = slot.promoteToForeground
          // oxlint-disable-next-line no-await-in-loop -- Coordinated single-flight slot acquisition.
          acquired = await slot.wait
          if (flight.cancelWait === slot.cancelQueued) flight.cancelWait = undefined
          if (flight.promoteSlot === slot.promoteToForeground) flight.promoteSlot = undefined
          if (!acquired || flight.cancelled || flight.consumers === 0) {
            if (acquired) releaseSharedPreviewReadSlot()
            return undefined
          }
        }

        let result: RpcResult<ProjectFile> | undefined
        try {
          const pactBridge = window.pact
          if (!pactBridge?.readProjectFile || flight.cancelled || flight.consumers === 0)
            return undefined
          const requestId = crypto.randomUUID()
          flight.currentRequestId = requestId
          // oxlint-disable-next-line no-await-in-loop -- Single physical Bridge read for this flight attempt.
          result = await pactBridge.readProjectFile({
            sessionId: input.sessionId,
            path: input.path,
            allowBinaryFallback: true,
            requestId,
          })
        } finally {
          flight.currentRequestId = undefined
          releaseSharedPreviewReadSlot()
        }

        if (!result || flight.cancelled) return undefined
        if (
          !result.ok &&
          result.error.code === 'RUNTIME_UNAVAILABLE' &&
          attempt < TRANSIENT_BUSY_RETRY_DELAYS_MS.length
        ) {
          const delayMs = TRANSIENT_BUSY_RETRY_DELAYS_MS[attempt]!
          // oxlint-disable-next-line no-await-in-loop -- Bounded abortable retry for transient Utility busy response.
          await new Promise<void>((resolve) => {
            const finish = (): void => {
              clearTimeout(timer)
              if (flight.cancelWait === finish) flight.cancelWait = undefined
              resolve()
            }
            const timer = setTimeout(finish, delayMs)
            flight.cancelWait = finish
          })
          if (flight.cancelled) return undefined
          continue
        }
        return result
      }
      return undefined
    } finally {
      flight.cancelWait = undefined
      flight.promoteSlot = undefined
      if (activeCodeReviewFileRead === flight) activeCodeReviewFileRead = null
    }
  })()

  return flight
}

/**
 * Single-flight serialized file reader for Code Review workbench views coordinated through the
 * shared Renderer preview slot scheduler with bounded abortable retry for transient Utility busy
 * states. Logical ownership (`activeCodeReviewFileRead`) is claimed synchronously before any slot
 * wait so concurrent queued callers never double-dispatch or bypass single-flight serialization,
 * and all same-key consumers share the full retry lifecycle.
 */
export async function readProjectFileShared(input: {
  readonly hostKey: string
  readonly sessionId: string
  readonly path: string
  readonly priority: 'foreground' | 'background'
  readonly isCancelled: () => boolean
  readonly onRegisterRelease: (release: () => void) => void
}): Promise<RpcResult<ProjectFile> | undefined> {
  const { hostKey, sessionId, path, priority, isCancelled, onRegisterRelease } = input
  if (!window.pact?.readProjectFile) return undefined
  const readKey = `${hostKey}\0${sessionId}\0${path}`

  for (let step = 0; step < 16; step += 1) {
    if (isCancelled()) return undefined

    const existing = activeCodeReviewFileRead
    if (existing && existing.key === readKey && !existing.cancelled) {
      existing.consumers += 1
      const release = attachFlightConsumer(existing, priority, onRegisterRelease)
      try {
        // oxlint-disable-next-line no-await-in-loop -- Piggyback on matching in-flight logical read including retries.
        const res = await existing.promise
        return isCancelled() ? undefined : res
      } finally {
        release()
      }
    }

    if (existing) {
      if (priority === 'foreground') cancelFlight(existing)
      // Register a cancellable waiter so this caller exits promptly if cancelled while waiting for
      // a different-key physical read to finish.
      let wakeCancel: (() => void) | undefined
      const cancelWaitPromise = new Promise<void>((resolve) => {
        wakeCancel = resolve
      })
      onRegisterRelease(() => wakeCancel?.())
      // oxlint-disable-next-line no-await-in-loop -- Wait for active read to settle or caller cancellation.
      await Promise.race([existing.promise.catch(() => undefined), cancelWaitPromise])
      if (isCancelled()) return undefined
      continue
    }

    const flight = createCodeReviewFlight({ readKey, sessionId, path, priority })
    const release = attachFlightConsumer(flight, priority, onRegisterRelease)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Await owned single-flight logical read.
      const res = await flight.promise
      return isCancelled() ? undefined : res
    } finally {
      release()
    }
  }
  return undefined
}
