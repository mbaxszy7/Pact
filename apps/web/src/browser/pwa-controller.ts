import type { SupportedUiLocale } from '@pact/contracts'

import { createI18n } from '@pact/i18n/renderer'

const NOTIFICATIONS_PREF_KEY = 'pact-web:notifications-enabled'
const SHARE_INTAKE_KEY = 'pact-web:pending-share'

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

interface WakeLockSentinelLike {
  release(): Promise<void>
  readonly released?: boolean
  addEventListener?(type: 'release', listener: () => void, options?: { once?: boolean }): void
}

export interface PwaStateSnapshot {
  readonly isStandalone: boolean
  readonly canInstall: boolean
  readonly isIosSafari: boolean
  readonly updateReady: boolean
  readonly notificationsSupported: boolean
  readonly notificationPermission: 'default' | 'granted' | 'denied' | 'unsupported'
  readonly notificationsEnabled: boolean
}

export function detectStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const nav = navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(display-mode: standalone)').matches) return true
    if (window.matchMedia('(display-mode: window-controls-overlay)').matches) return true
  }
  return false
}

export function detectIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  const isIos = /iPhone|iPad|iPod/iu.test(ua)
  const isSafari = /Safari/iu.test(ua) && !/CriOS|FxiOS|EdgiOS/iu.test(ua)
  return isIos && isSafari
}

export function capturePendingShareFromUrl(): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const title = params.get('share_title')?.trim()
  const text = params.get('share_text')?.trim()
  const url = params.get('share_url')?.trim()
  if (!title && !text && !url) return
  params.delete('share_title')
  params.delete('share_text')
  params.delete('share_url')
  const nextQuery = params.toString()
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}`
  try {
    window.history.replaceState(null, '', nextUrl)
  } catch {
    // Ignore history API errors.
  }
}

export function readOpaqueHostFromUrl(): string | null {
  if (typeof window === 'undefined') return null
  const host = new URLSearchParams(window.location.search).get('host')
  return host && /^[a-f0-9]{32}$/u.test(host) ? host : null
}

export function syncOpaqueHostInUrl(hostId: string | null): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  const validHostId = hostId && /^[a-f0-9]{32}$/u.test(hostId) ? hostId : null
  if (params.get('host') === validHostId) return
  if (validHostId) {
    params.set('host', validHostId)
  } else {
    params.delete('host')
  }
  const nextQuery = params.toString()
  const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}`
  try {
    window.history.replaceState(null, '', nextUrl)
  } catch {
    // Ignore history errors.
  }
}

function syncVisualViewportHeight(): void {
  if (typeof window === 'undefined') return
  const height = window.visualViewport?.height ?? window.innerHeight
  if (height > 0) {
    document.documentElement.style.setProperty('--pact-visual-viewport-height', `${height}px`)
  }
}

export const SW_UPDATE_THROTTLE_MS = 5 * 60_000

export class PwaController {
  private deferredInstallPrompt: BeforeInstallPromptEvent | undefined
  private waitingWorker: ServiceWorker | undefined
  private approvedWorker: ServiceWorker | undefined
  private swRegistration: ServiceWorkerRegistration | undefined
  private lastSwUpdateCheckAt = 0
  private swUpdateInFlight = false
  private wakeLock: WakeLockSentinelLike | undefined
  private wakeLockDesired = false
  private wakeLockInFlight = false
  private wakeLockGen = 0
  private notificationsEnabled = false
  private active = false
  private lifecycleGen = 0
  private swRegistered = false
  private lastBadgeCount: number | undefined
  private readonly reloadPage: () => void
  private readonly now: () => number
  private readonly listeners = new Set<() => void>()
  private readonly cleanups: Array<() => void> = []
  private readonly candidateCleanups = new Map<ServiceWorker, () => void>()

  constructor(options?: { readonly reloadPage?: () => void; readonly now?: () => number }) {
    this.reloadPage = options?.reloadPage ?? (() => window.location.reload())
    this.now = options?.now ?? Date.now
    try {
      this.notificationsEnabled = localStorage.getItem(NOTIFICATIONS_PREF_KEY) === 'true'
    } catch {
      this.notificationsEnabled = false
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener()
  }

  private setWaitingWorker(worker: ServiceWorker | undefined): void {
    const next = worker && worker.state !== 'redundant' ? worker : undefined
    if (this.waitingWorker === next) return
    this.waitingWorker = next
    if (this.approvedWorker !== next) {
      this.approvedWorker = undefined
    }
    this.emit()
  }

  /**
   * Symmetric start/stop lifecycle so React `<StrictMode>` mount -> cleanup -> remount
   * never permanently disables PWA listeners, Wake Lock, or SW update notifications.
   */
  start(): void {
    if (this.active || typeof window === 'undefined') return
    this.active = true
    this.lifecycleGen += 1

    const onBeforeInstall = (event: Event) => {
      event.preventDefault()
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Chromium BeforeInstallPromptEvent payload.
      this.deferredInstallPrompt = event as BeforeInstallPromptEvent
      this.emit()
    }
    const onAppInstalled = () => {
      this.deferredInstallPrompt = undefined
      this.emit()
    }
    window.addEventListener('beforeinstallprompt', onBeforeInstall)
    window.addEventListener('appinstalled', onAppInstalled)
    this.cleanups.push(() => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall)
      window.removeEventListener('appinstalled', onAppInstalled)
    })

    syncVisualViewportHeight()
    window.visualViewport?.addEventListener('resize', syncVisualViewportHeight)
    window.addEventListener('resize', syncVisualViewportHeight)
    this.cleanups.push(() => {
      window.visualViewport?.removeEventListener('resize', syncVisualViewportHeight)
      window.removeEventListener('resize', syncVisualViewportHeight)
    })

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (this.wakeLockDesired) {
          void this.acquireWakeLock()
        }
        this.maybeCheckForSwUpdate()
      } else if (document.visibilityState === 'hidden') {
        void this.releaseWakeLock()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    this.cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibility)
    })

    if (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      window.isSecureContext
    ) {
      let reloaded = false
      const onControllerChange = () => {
        const controller = navigator.serviceWorker.controller
        const approved = this.approvedWorker
        const shouldReload = !reloaded && approved !== undefined && controller === approved
        // Always reconcile stale waiting worker state even when another tab drove activation.
        this.approvedWorker = undefined
        if (
          this.waitingWorker &&
          (this.waitingWorker === controller ||
            this.waitingWorker.state === 'activated' ||
            this.waitingWorker.state === 'activating' ||
            this.waitingWorker.state === 'redundant')
        ) {
          this.setWaitingWorker(undefined)
        }
        if (!shouldReload) return
        reloaded = true
        this.reloadPage()
      }
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)
      this.cleanups.push(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
      })
    }

    this.registerServiceWorker()
  }

  stop(): void {
    if (!this.active) return
    this.active = false
    this.lifecycleGen += 1
    this.swRegistered = false
    this.swRegistration = undefined
    this.lastSwUpdateCheckAt = 0
    this.swUpdateInFlight = false
    this.approvedWorker = undefined
    this.waitingWorker = undefined
    this.wakeLockDesired = false
    this.wakeLockGen += 1
    void this.releaseWakeLock()
    this.updateAttentionBadge(0)
    this.lastBadgeCount = undefined
    for (const cleanup of this.candidateCleanups.values()) cleanup()
    this.candidateCleanups.clear()
    for (const cleanup of this.cleanups.splice(0)) cleanup()
  }

  registerServiceWorker(): void {
    if (
      !this.active ||
      this.swRegistered ||
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      typeof window === 'undefined' ||
      !window.isSecureContext
    ) {
      return
    }
    this.swRegistered = true
    const myGen = this.lifecycleGen
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        if (!this.active || this.lifecycleGen !== myGen) {
          return undefined
        }
        this.swRegistration = registration
        this.lastSwUpdateCheckAt = this.now()
        const trackCandidate = (worker: ServiceWorker) => {
          if (this.candidateCleanups.has(worker)) return
          const onState = () => {
            if (!this.active || this.lifecycleGen !== myGen) return
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              this.setWaitingWorker(registration.waiting ?? worker)
            } else if (worker.state === 'redundant') {
              const cleanup = this.candidateCleanups.get(worker)
              if (cleanup) {
                this.candidateCleanups.delete(worker)
                cleanup()
              }
              if (this.waitingWorker === worker || this.approvedWorker === worker) {
                this.setWaitingWorker(undefined)
              }
            }
          }
          worker.addEventListener('statechange', onState)
          this.candidateCleanups.set(worker, () =>
            worker.removeEventListener('statechange', onState),
          )
        }
        if (registration.waiting) {
          this.setWaitingWorker(registration.waiting)
          trackCandidate(registration.waiting)
        }
        if (registration.installing) {
          trackCandidate(registration.installing)
        }
        const onUpdateFound = () => {
          if (!this.active || this.lifecycleGen !== myGen) return
          const installing = registration.installing
          if (installing) trackCandidate(installing)
        }
        registration.addEventListener('updatefound', onUpdateFound)
        this.cleanups.push(() => registration.removeEventListener('updatefound', onUpdateFound))
        return undefined
      })
      .catch(() => {
        if (this.lifecycleGen === myGen) {
          this.swRegistered = false
        }
      })
  }

  private maybeCheckForSwUpdate(): void {
    if (
      !this.active ||
      !this.swRegistration ||
      typeof this.swRegistration.update !== 'function' ||
      this.swUpdateInFlight
    ) {
      return
    }
    const currentNow = this.now()
    if (
      this.lastSwUpdateCheckAt > 0 &&
      currentNow >= this.lastSwUpdateCheckAt &&
      currentNow - this.lastSwUpdateCheckAt < SW_UPDATE_THROTTLE_MS
    ) {
      return
    }
    const myGen = this.lifecycleGen
    this.lastSwUpdateCheckAt = currentNow
    this.swUpdateInFlight = true
    let updateResult: Promise<unknown>
    try {
      updateResult = Promise.resolve(this.swRegistration.update())
    } catch {
      this.swUpdateInFlight = false
      return
    }
    void updateResult
      .catch(() => undefined)
      .finally(() => {
        if (this.lifecycleGen === myGen) {
          this.swUpdateInFlight = false
        }
      })
  }

  applyPendingUpdate(): void {
    const target = this.waitingWorker
    if (!target || target.state === 'redundant' || target.state === 'activated') {
      this.setWaitingWorker(undefined)
      return
    }
    this.approvedWorker = target
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- ServiceWorker.postMessage takes no targetOrigin.
    target.postMessage({ type: 'PACT_SW_SKIP_WAITING' })
  }

  dismissPendingUpdate(): void {
    this.approvedWorker = undefined
    this.setWaitingWorker(undefined)
  }

  resetNotificationsState(): void {
    this.notificationsEnabled = false
    try {
      sessionStorage.removeItem(SHARE_INTAKE_KEY)
    } catch {
      // Ignore storage errors.
    }
    this.emit()
  }

  getState(): PwaStateSnapshot {
    const notificationsSupported = typeof Notification === 'function'
    const notificationPermission = notificationsSupported ? Notification.permission : 'unsupported'
    return {
      isStandalone: detectStandalonePwa(),
      canInstall: Boolean(this.deferredInstallPrompt),
      isIosSafari: detectIosSafari(),
      updateReady: Boolean(this.waitingWorker),
      notificationsSupported,
      notificationPermission,
      notificationsEnabled: this.notificationsEnabled && notificationPermission === 'granted',
    }
  }

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    const promptEvent = this.deferredInstallPrompt
    if (!promptEvent) return 'unavailable'
    await promptEvent.prompt()
    const choice = await promptEvent.userChoice
    this.deferredInstallPrompt = undefined
    this.emit()
    return choice.outcome
  }

  async setNotificationsEnabled(enabled: boolean): Promise<boolean> {
    if (typeof Notification !== 'function') return false
    if (!enabled) {
      this.notificationsEnabled = false
      try {
        localStorage.setItem(NOTIFICATIONS_PREF_KEY, 'false')
      } catch {
        // Ignore storage errors.
      }
      this.emit()
      return false
    }
    const permission =
      Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
    const granted = permission === 'granted'
    this.notificationsEnabled = granted
    try {
      localStorage.setItem(NOTIFICATIONS_PREF_KEY, granted ? 'true' : 'false')
    } catch {
      // Ignore storage errors.
    }
    this.emit()
    return granted
  }

  updateAttentionBadge(count: number): void {
    if (typeof navigator === 'undefined') return
    const normalized = count > 0 ? Math.floor(count) : 0
    if (this.lastBadgeCount === normalized) return
    this.lastBadgeCount = normalized
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>
      clearAppBadge?: () => Promise<void>
    }
    if (normalized > 0 && typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge(normalized).catch(() => undefined)
    } else if (normalized === 0 && typeof nav.clearAppBadge === 'function') {
      void nav.clearAppBadge().catch(() => undefined)
    }
  }

  notifyHiddenAttention(locale: SupportedUiLocale): void {
    if (
      typeof document === 'undefined' ||
      document.visibilityState !== 'hidden' ||
      typeof Notification !== 'function' ||
      !this.notificationsEnabled ||
      Notification.permission !== 'granted'
    ) {
      return
    }
    const { t } = createI18n(locale)
    try {
      const notification = new Notification(t('web.notification.attention_title'), {
        body: t('web.notification.attention_body'),
        icon: '/icons/icon-192.png',
        tag: 'pact-web-attention',
      })
      notification.addEventListener('click', () => {
        window.focus()
        notification.close()
      })
    } catch {
      // Ignore browser notification restrictions.
    }
  }

  setRunWakeLock(active: boolean): void {
    this.wakeLockDesired = active
    if (active && typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void this.acquireWakeLock()
    } else if (!active) {
      this.wakeLockGen += 1
      void this.releaseWakeLock()
    }
  }

  private async acquireWakeLock(): Promise<void> {
    if (!this.active || !this.wakeLockDesired || this.wakeLock || this.wakeLockInFlight) return
    const nav = navigator as Navigator & {
      wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> }
    }
    if (!nav.wakeLock) return
    this.wakeLockInFlight = true
    const gen = this.wakeLockGen
    try {
      const sentinel = await nav.wakeLock.request('screen')
      if (
        gen !== this.wakeLockGen ||
        !this.active ||
        !this.wakeLockDesired ||
        (typeof document !== 'undefined' && document.visibilityState !== 'visible')
      ) {
        await sentinel.release().catch(() => undefined)
        return
      }
      this.wakeLock = sentinel
      sentinel.addEventListener?.(
        'release',
        () => {
          if (this.wakeLock === sentinel) {
            this.wakeLock = undefined
          }
        },
        { once: true },
      )
    } catch {
      // Wake lock may be denied on battery-saver or unsupported browsers.
    } finally {
      this.wakeLockInFlight = false
      if (
        gen !== this.wakeLockGen &&
        this.active &&
        this.wakeLockDesired &&
        !this.wakeLock &&
        (typeof document === 'undefined' || document.visibilityState === 'visible')
      ) {
        void this.acquireWakeLock()
      }
    }
  }

  private async releaseWakeLock(): Promise<void> {
    this.wakeLockGen += 1
    const sentinel = this.wakeLock
    this.wakeLock = undefined
    if (sentinel) {
      await sentinel.release().catch(() => undefined)
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  dispose(): void {
    this.stop()
    this.listeners.clear()
  }
}
