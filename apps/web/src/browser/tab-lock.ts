const LOCK_NAME = 'pact-web-active-transport'
const CHANNEL_NAME = 'pact-web-coord'

export type TabLockState = 'acquiring' | 'active' | 'blocked'

type CoordMessage =
  | { readonly type: 'PACT_TAKEOVER_REQUEST'; readonly requesterId: string }
  | { readonly type: 'PACT_LOCK_RELEASED'; readonly ownerId: string }
  | { readonly type: 'PACT_AUTH_LOGOUT'; readonly senderId: string }

export interface TabLockController {
  getState(): TabLockState
  requestTakeover(): void
  broadcastLogout(): void
  dispose(): void
}

function parseCoordMessage(data: unknown): CoordMessage | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const record = Object.fromEntries(Object.entries(data))
  if (record.type === 'PACT_TAKEOVER_REQUEST' && typeof record.requesterId === 'string') {
    return { type: 'PACT_TAKEOVER_REQUEST', requesterId: record.requesterId }
  }
  if (record.type === 'PACT_LOCK_RELEASED' && typeof record.ownerId === 'string') {
    return { type: 'PACT_LOCK_RELEASED', ownerId: record.ownerId }
  }
  if (record.type === 'PACT_AUTH_LOGOUT' && typeof record.senderId === 'string') {
    return { type: 'PACT_AUTH_LOGOUT', senderId: record.senderId }
  }
  return undefined
}

export function createTabLockController(options: {
  readonly enabled: boolean
  readonly onStateChange: (state: TabLockState) => void
  readonly onRemoteLogout: () => void
}): TabLockController {
  const tabId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`

  let state: TabLockState = options.enabled ? 'acquiring' : 'active'
  let disposed = false
  let releaseLockHold: (() => void) | undefined
  let wantsAcquire = options.enabled
  let acquireInFlight = false
  let takeoverAbort: AbortController | undefined

  const channel =
    typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : undefined

  const postCoord = (msg: CoordMessage): void => {
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes no targetOrigin.
      channel?.postMessage(msg)
    } catch {
      // Ignore closed channel errors.
    }
  }

  const setState = (next: TabLockState): void => {
    if (disposed || state === next) return
    state = next
    options.onStateChange(next)
  }

  const cancelPendingTakeover = (): void => {
    takeoverAbort?.abort()
    takeoverAbort = undefined
  }

  const releaseCurrentLock = (): void => {
    const release = releaseLockHold
    releaseLockHold = undefined
    if (release) {
      release()
    } else if (typeof navigator === 'undefined' || !navigator.locks) {
      postCoord({ type: 'PACT_LOCK_RELEASED', ownerId: tabId })
    }
  }

  const tryAcquire = async (waitForRelease = false): Promise<void> => {
    if (disposed || !options.enabled || !wantsAcquire || releaseLockHold || acquireInFlight) return
    if (typeof navigator === 'undefined' || !navigator.locks) {
      setState('active')
      return
    }
    acquireInFlight = true
    let held = false
    const controller = waitForRelease ? new AbortController() : undefined
    let waitTimer: ReturnType<typeof setTimeout> | undefined
    if (controller) {
      cancelPendingTakeover()
      takeoverAbort = controller
      waitTimer = setTimeout(() => controller.abort(), 3_000)
    }
    try {
      const requestOptions: LockOptions = controller
        ? { signal: controller.signal }
        : { ifAvailable: true }
      await navigator.locks.request(LOCK_NAME, requestOptions, async (lock) => {
        clearTimeout(waitTimer)
        if (takeoverAbort === controller) takeoverAbort = undefined
        if (!lock) {
          acquireInFlight = false
          setState('blocked')
          return
        }
        if (disposed || !wantsAcquire) {
          acquireInFlight = false
          return
        }
        held = true
        acquireInFlight = false
        setState('active')
        await new Promise<void>((resolveHold) => {
          releaseLockHold = resolveHold
        })
      })
    } catch {
      clearTimeout(waitTimer)
      if (takeoverAbort === controller) takeoverAbort = undefined
      acquireInFlight = false
      if (!disposed && wantsAcquire) {
        setState('blocked')
      }
    } finally {
      clearTimeout(waitTimer)
      acquireInFlight = false
      if (held) {
        releaseLockHold = undefined
        // Broadcast only after navigator.locks.request physically releases the lock.
        postCoord({ type: 'PACT_LOCK_RELEASED', ownerId: tabId })
      }
    }
  }

  if (channel) {
    channel.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (disposed) return
      const msg = parseCoordMessage(event.data)
      if (!msg) return
      if (msg.type === 'PACT_AUTH_LOGOUT' && msg.senderId !== tabId) {
        wantsAcquire = false
        cancelPendingTakeover()
        releaseCurrentLock()
        options.onRemoteLogout()
        return
      }
      if (!options.enabled) return
      if (msg.type === 'PACT_TAKEOVER_REQUEST' && msg.requesterId !== tabId) {
        if (state === 'active') {
          wantsAcquire = false
          cancelPendingTakeover()
          setState('blocked')
          releaseCurrentLock()
        }
        return
      }
      if (msg.type === 'PACT_LOCK_RELEASED' && msg.ownerId !== tabId && wantsAcquire) {
        void tryAcquire(false)
      }
    })
  }

  if (options.enabled) {
    void tryAcquire(false)
  }

  return {
    getState: () => state,
    requestTakeover() {
      if (disposed || !options.enabled) return
      wantsAcquire = true
      setState('acquiring')
      postCoord({ type: 'PACT_TAKEOVER_REQUEST', requesterId: tabId })
      void tryAcquire(true)
    },
    broadcastLogout() {
      postCoord({ type: 'PACT_AUTH_LOGOUT', senderId: tabId })
    },
    dispose() {
      disposed = true
      wantsAcquire = false
      cancelPendingTakeover()
      releaseCurrentLock()
      channel?.close()
    },
  }
}
