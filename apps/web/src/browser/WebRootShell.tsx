import type { ReactNode } from 'react'

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { LocalePreference, SupportedUiLocale } from '@pact/contracts'

import {
  createI18n,
  isLocaleCatalogLoaded,
  preloadLocaleCatalog,
  resolveLocale,
} from '@pact/i18n/renderer'

const LazyPactAppRoot = lazy(async () => {
  const mod = await import('@pact/renderer')
  return { default: mod.PactAppRoot }
})

import {
  fetchAuthSession,
  logoutAuthSession,
  touchAuthActivity,
  type WebAuthSessionState,
} from './auth-client.js'
import { forgetBrowserStorage } from './browser-storage-reset.js'
import { checkBrowserCapabilities, type BrowserCapabilities } from './capability-check.js'
import { WebMediaResourcePool } from './media-pool.js'
import { MobileTerminalQuickBar } from './MobileTerminalQuickBar.js'
import {
  PwaController,
  readOpaqueHostFromUrl,
  syncOpaqueHostInUrl,
  type PwaStateSnapshot,
} from './pwa-controller.js'
import { SignInView, WebCapabilityErrorView, WebTabTakeoverGate } from './SignInView.js'
import { createTabLockController, type TabLockController, type TabLockState } from './tab-lock.js'
import {
  createWebBridge,
  loadStoredLocalePreference,
  resolveEffectiveThemeFromStorage,
  saveStoredLocalePreference,
  type WebSessionBridgeApi,
} from './web-bridge.js'
import { WorkerTransportClient, type WorkerLike } from './worker-client.js'

const SESSION_POLL_INTERVAL_MS = 60_000
const ACTIVITY_TOUCH_MIN_INTERVAL_MS = 5 * 60_000
const LOGOUT_PENDING_KEY = 'pact-web:logout-pending'

function readLogoutPendingFlag(): boolean {
  try {
    return sessionStorage.getItem(LOGOUT_PENDING_KEY) === '1'
  } catch {
    return false
  }
}

function writeLogoutPendingFlag(pending: boolean): void {
  try {
    if (pending) sessionStorage.setItem(LOGOUT_PENDING_KEY, '1')
    else sessionStorage.removeItem(LOGOUT_PENDING_KEY)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function resolveLocaleFromPreference(pref: LocalePreference): SupportedUiLocale {
  const candidates =
    typeof navigator === 'undefined'
      ? []
      : Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
  return resolveLocale(pref, candidates).locale
}

export interface WebRootShellProps {
  readonly fetchImpl?: typeof fetch | undefined
  readonly workerFactory?: (() => WorkerLike) | undefined
  readonly capabilitiesOverride?: BrowserCapabilities | undefined
  readonly renderApp?: (() => ReactNode) | undefined
  readonly sessionPollIntervalMs?: number | undefined
}

export function WebRootShell(props: WebRootShellProps = {}) {
  const {
    fetchImpl = fetch,
    workerFactory,
    capabilitiesOverride,
    renderApp,
    sessionPollIntervalMs = SESSION_POLL_INTERVAL_MS,
  } = props

  const [capabilities, setCapabilities] = useState<BrowserCapabilities | null>(
    capabilitiesOverride ?? null,
  )
  const [session, setSession] = useState<WebAuthSessionState | null>(null)
  const [authChecked, setAuthChecked] = useState(false)
  const [tabLockState, setTabLockState] = useState<TabLockState>('acquiring')
  const [bridgeReady, setBridgeReady] = useState(false)
  const [workerFaulted, setWorkerFaulted] = useState(false)
  const [workerRetryNonce, setWorkerRetryNonce] = useState(0)
  const [pendingLogoutCsrf, setPendingLogoutCsrf] = useState<string | null>(null)
  const [logoutPendingBarrier, setLogoutPendingBarrier] = useState(() => readLogoutPendingFlag())
  const [forgetWarning, setForgetWarning] = useState(false)
  const [localePreference, setLocalePreference] = useState<LocalePreference>(() =>
    loadStoredLocalePreference(),
  )
  const [localeCatalogRev, setLocaleCatalogRev] = useState(0)
  const locale = useMemo(() => resolveLocaleFromPreference(localePreference), [localePreference])
  const localeRef = useRef<SupportedUiLocale>(locale)
  const signInLocaleSeqRef = useRef(0)

  useEffect(() => {
    if (isLocaleCatalogLoaded(locale)) return undefined
    let active = true
    void preloadLocaleCatalog(locale)
      .then(() => {
        if (active) setLocaleCatalogRev((rev) => rev + 1)
        return undefined
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [locale])

  const pwaController = useMemo(() => new PwaController(), [])
  const [pwaState, setPwaState] = useState<PwaStateSnapshot>(() => pwaController.getState())
  const tabLockRef = useRef<TabLockController | null>(null)
  const workerRef = useRef<WorkerTransportClient | null>(null)
  const mediaPoolRef = useRef<WebMediaResourcePool | null>(null)
  const sessionRef = useRef<WebAuthSessionState | null>(null)
  const logoutEpochRef = useRef(0)
  const lastActivitySentRef = useRef<number>(0)
  const streamingSessionsRef = useRef<Set<string>>(new Set())
  const attentionSessionsRef = useRef<Set<string>>(new Set())
  const lastActiveHostKeyRef = useRef<string>('none')

  const effectiveTemporaryDevice = Boolean(
    session &&
    (session.temporaryDevice ||
      (capabilities !== null && !capabilities.persistentCryptoKeySupported)),
  )

  useEffect(() => {
    localeRef.current = locale
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale
    }
  }, [locale])

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = resolveEffectiveThemeFromStorage()
    }
  }, [])

  useEffect(() => {
    sessionRef.current = session
  }, [session])

  // StrictMode-safe symmetric start/stop lifecycle for PwaController
  useEffect(() => {
    pwaController.start()
    const unsub = pwaController.subscribe(() => {
      setPwaState(pwaController.getState())
    })
    return () => {
      unsub()
      pwaController.stop()
    }
  }, [pwaController])

  const resetSessionIndicators = useCallback(() => {
    streamingSessionsRef.current.clear()
    attentionSessionsRef.current.clear()
    pwaController.setRunWakeLock(false)
    pwaController.updateAttentionBadge(0)
  }, [pwaController])

  const teardownActiveRuntime = useCallback(() => {
    setBridgeReady(false)
    workerRef.current?.dispose()
    workerRef.current = null
    mediaPoolRef.current?.revokeAll()
    mediaPoolRef.current = null
    resetSessionIndicators()
  }, [resetSessionIndicators])

  const teardownActiveRuntimeAsync = useCallback(async () => {
    setBridgeReady(false)
    const worker = workerRef.current
    workerRef.current = null
    if (worker) {
      await worker.disposeAsync()
    }
    mediaPoolRef.current?.revokeAll()
    mediaPoolRef.current = null
    resetSessionIndicators()
  }, [resetSessionIndicators])

  const handleForcedSignOut = useCallback(() => {
    logoutEpochRef.current += 1
    setWorkerFaulted(false)
    teardownActiveRuntime()
    tabLockRef.current?.dispose()
    tabLockRef.current = null
    setTabLockState('acquiring')
    setSession(null)
  }, [teardownActiveRuntime])

  // Boot session check FIRST so Temporary Mode skips IndexedDB capability probing completely.
  useEffect(() => {
    let cancelled = false
    const bootEpoch = logoutEpochRef.current
    void (async () => {
      const check = await fetchAuthSession(fetchImpl)
      if (cancelled) return
      const isTemporaryAuth = check.ok && check.session.temporaryDevice
      const caps =
        capabilitiesOverride ??
        (await checkBrowserCapabilities({ probeIndexedDb: !isTemporaryAuth }))
      if (cancelled) return
      setCapabilities(caps)
      if (!caps.secureContext || !caps.webCryptoSupported || !caps.workerSupported) {
        setAuthChecked(true)
        return
      }
      if (check.ok && logoutEpochRef.current === bootEpoch && !readLogoutPendingFlag()) {
        const effTemp = check.session.temporaryDevice || !caps.persistentCryptoKeySupported
        setTabLockState(effTemp ? 'active' : 'acquiring')
        setSession(check.session)
      } else {
        if (check.ok && readLogoutPendingFlag()) {
          setPendingLogoutCsrf(check.session.csrfToken)
          setLogoutPendingBarrier(true)
        }
        setTabLockState('acquiring')
        setSession(null)
      }
      setAuthChecked(true)
    })()
    return () => {
      cancelled = true
    }
  }, [capabilitiesOverride, fetchImpl])

  // Coordinate multi-tab lock when authenticated
  useEffect(() => {
    if (!session) {
      return undefined
    }
    const lockEnabled = !effectiveTemporaryDevice
    const controller = createTabLockController({
      enabled: lockEnabled,
      onStateChange: (next) => {
        setTabLockState(next)
        if (next !== 'active') {
          teardownActiveRuntime()
        }
      },
      onRemoteLogout: () => {
        handleForcedSignOut()
      },
    })
    tabLockRef.current = controller
    queueMicrotask(() => {
      if (tabLockRef.current === controller) {
        setTabLockState(controller.getState())
      }
    })
    return () => {
      controller.dispose()
      if (tabLockRef.current === controller) tabLockRef.current = null
    }
  }, [session, effectiveTemporaryDevice, teardownActiveRuntime, handleForcedSignOut])

  // Session liveness polling (60s GET /api/auth/session, never extends idle TTL) + throttled activity touch
  useEffect(() => {
    if (!session || session.authMode !== 'password') return undefined
    let active = true

    const pollTimer = window.setInterval(() => {
      void fetchAuthSession(fetchImpl).then((result) => {
        if (!active) return undefined
        if (!result.ok && (result.status === 401 || result.status === 403)) {
          tabLockRef.current?.broadcastLogout()
          handleForcedSignOut()
        }
        return undefined
      })
    }, sessionPollIntervalMs)

    const onUserActivity = () => {
      const current = sessionRef.current
      if (!current || current.authMode !== 'password') return
      const now = Date.now()
      if (now - lastActivitySentRef.current < ACTIVITY_TOUCH_MIN_INTERVAL_MS) return
      lastActivitySentRef.current = now
      void touchAuthActivity(current.csrfToken, fetchImpl).then((res) => {
        if (!active) return undefined
        if (res.unauthorized) {
          tabLockRef.current?.broadcastLogout()
          handleForcedSignOut()
        }
        return undefined
      })
    }

    window.addEventListener('pointerdown', onUserActivity, { passive: true })
    window.addEventListener('keydown', onUserActivity, { passive: true })
    return () => {
      active = false
      window.clearInterval(pollTimer)
      window.removeEventListener('pointerdown', onUserActivity)
      window.removeEventListener('keydown', onUserActivity)
    }
  }, [session, fetchImpl, sessionPollIntervalMs, handleForcedSignOut])

  // Mount Worker + WebMediaResourcePool + WebBridge when authenticated & tab lock is active
  useEffect(() => {
    if (!session || tabLockState !== 'active' || workerRetryNonce < 0) return undefined
    let cancelled = false
    const startEpoch = logoutEpochRef.current

    const mediaPool = new WebMediaResourcePool()
    const worker = new WorkerTransportClient({
      mediaPool,
      ...(workerFactory ? { workerFactory } : {}),
      onFault: () => {
        if (cancelled) return
        // Keep PactAppRoot mounted if already ready so ComposerResidencyStore drafts & UNCERTAIN IDs stay intact.
        setWorkerFaulted(true)
      },
    })
    mediaPoolRef.current = mediaPool
    workerRef.current = worker

    const performSignOut = async (forget: boolean) => {
      const current = sessionRef.current
      const opEpoch = ++logoutEpochRef.current
      writeLogoutPendingFlag(true)
      setLogoutPendingBarrier(true)
      tabLockRef.current?.broadcastLogout()
      await teardownActiveRuntimeAsync()
      if (forget) {
        pwaController.resetNotificationsState()
        const cleared = await forgetBrowserStorage()
        setForgetWarning(!cleared.ok)
      } else {
        setForgetWarning(false)
      }
      if (current && current.authMode === 'password') {
        const res = await logoutAuthSession(current.csrfToken, fetchImpl)
        if (logoutEpochRef.current === opEpoch) {
          if (res.revoked) {
            writeLogoutPendingFlag(false)
            setLogoutPendingBarrier(false)
            setPendingLogoutCsrf(null)
          } else {
            setPendingLogoutCsrf(current.csrfToken)
          }
        }
      } else if (current) {
        await logoutAuthSession(current.csrfToken, fetchImpl)
        if (logoutEpochRef.current === opEpoch) {
          writeLogoutPendingFlag(false)
          setLogoutPendingBarrier(false)
          setPendingLogoutCsrf(null)
        }
      }
      if (logoutEpochRef.current === opEpoch) {
        handleForcedSignOut()
      }
    }

    const webSessionApi: WebSessionBridgeApi = {
      getAuthMode: () => session.authMode,
      isTemporaryDevice: () => effectiveTemporaryDevice,
      signOut: () => performSignOut(false),
      forgetBrowser: () => performSignOut(true),
      canInstallPwa: () => pwaController.getState().canInstall,
      isPwaInstalled: () => pwaController.getState().isStandalone,
      isIosSafari: () => pwaController.getState().isIosSafari,
      promptInstallPwa: () => pwaController.promptInstall(),
      notificationsSupported: () => pwaController.getState().notificationsSupported,
      getNotificationPermission: () => pwaController.getState().notificationPermission,
      isNotificationsEnabled: () => pwaController.getState().notificationsEnabled,
      setNotificationsEnabled: (enabled) => pwaController.setNotificationsEnabled(enabled),
      onStateChanged: (listener) => pwaController.subscribe(listener),
    }

    const bridge = createWebBridge({
      worker,
      mediaPool,
      webSession: webSessionApi,
      isStandalonePwa: () => pwaController.getState().isStandalone,
      onLocaleUpdated: (snap) => {
        setLocalePreference(snap.requested.preference)
      },
    })

    Reflect.set(window, 'pact', bridge)

    const unsubRemote = worker.onRemoteControlChanged((status) => {
      const nextHostId =
        status.activeHost.kind === 'remote' ? (status.activeHost.hostId ?? null) : null
      const nextHostKey = nextHostId ? `remote:${nextHostId}` : 'none'
      if (
        nextHostKey !== lastActiveHostKeyRef.current ||
        status.activeHost.connectionState !== 'connected'
      ) {
        resetSessionIndicators()
        lastActiveHostKeyRef.current = nextHostKey
      }
      syncOpaqueHostInUrl(nextHostId)
    })

    const unsubConv = worker.onConversationChanged((patch) => {
      const state = patch.session.activity.state
      const isStreaming = state === 'agent_working' || state === 'recovering'
      if (isStreaming) {
        streamingSessionsRef.current.add(patch.session.id)
      } else {
        streamingSessionsRef.current.delete(patch.session.id)
      }
      pwaController.setRunWakeLock(streamingSessionsRef.current.size > 0)

      const needsAttention =
        patch.session.hasUnread || state === 'waiting_for_user' || state === 'error'
      const had = attentionSessionsRef.current.has(patch.session.id)
      if (needsAttention) {
        attentionSessionsRef.current.add(patch.session.id)
        if (!had) {
          pwaController.notifyHiddenAttention(localeRef.current)
        }
      } else {
        attentionSessionsRef.current.delete(patch.session.id)
      }
      pwaController.updateAttentionBadge(attentionSessionsRef.current.size)
    })

    const onVisibilityOrOnline = () => {
      if (document.visibilityState === 'visible') {
        worker.pokeReconnect()
      }
    }
    const onOnline = () => worker.pokeReconnect()
    document.addEventListener('visibilitychange', onVisibilityOrOnline)
    window.addEventListener('online', onOnline)

    void worker
      .init({
        temporaryDevice: effectiveTemporaryDevice,
        preferredActiveHostId: readOpaqueHostFromUrl(),
      })
      .then((res) => {
        if (cancelled || logoutEpochRef.current !== startEpoch) return undefined
        if (res.ok) {
          setWorkerFaulted(false)
          setBridgeReady(true)
        } else {
          setBridgeReady(false)
          setWorkerFaulted(true)
        }
        return undefined
      })

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibilityOrOnline)
      window.removeEventListener('online', onOnline)
      unsubRemote()
      unsubConv()
      teardownActiveRuntime()
      if (typeof window !== 'undefined' && 'pact' in window) {
        Reflect.deleteProperty(window, 'pact')
      }
    }
  }, [
    session,
    tabLockState,
    effectiveTemporaryDevice,
    workerFactory,
    workerRetryNonce,
    fetchImpl,
    pwaController,
    resetSessionIndicators,
    teardownActiveRuntime,
    teardownActiveRuntimeAsync,
    handleForcedSignOut,
  ])

  const handleChangeSignInLocale = (next: SupportedUiLocale) => {
    const seq = ++signInLocaleSeqRef.current
    saveStoredLocalePreference(next)
    if (isLocaleCatalogLoaded(next)) {
      setLocalePreference(next)
      return
    }
    void (async () => {
      try {
        await preloadLocaleCatalog(next)
        setLocaleCatalogRev((rev) => rev + 1)
      } catch {
        // Fall back to default catalog on preload error.
      }
      if (seq === signInLocaleSeqRef.current) {
        setLocalePreference(next)
      }
    })()
  }

  const handleRetryServerLogout = async () => {
    if (!pendingLogoutCsrf) return
    const res = await logoutAuthSession(pendingLogoutCsrf, fetchImpl)
    if (res.revoked) {
      writeLogoutPendingFlag(false)
      setLogoutPendingBarrier(false)
      setPendingLogoutCsrf(null)
    }
  }

  const handleRestartTransport = () => {
    const activeWorker = workerRef.current
    if (bridgeReady && activeWorker) {
      void activeWorker
        .restart({
          temporaryDevice: effectiveTemporaryDevice,
          preferredActiveHostId: readOpaqueHostFromUrl(),
        })
        .then((res) => {
          if (res.ok) setWorkerFaulted(false)
          return undefined
        })
      return
    }
    setWorkerFaulted(false)
    setWorkerRetryNonce((n) => n + 1)
  }

  void localeCatalogRev
  const { t } = createI18n(locale)

  if (!authChecked || !capabilities) {
    return (
      <output
        className="flex min-h-full w-full items-center justify-center bg-[var(--pact-canvas)] p-6 text-sm text-[var(--pact-text-secondary)]"
        aria-busy="true"
      >
        <div className="w-full max-w-sm space-y-4 rounded-2xl border border-[var(--pact-border)] bg-[var(--pact-surface-raised)] p-6">
          <div className="flex items-center gap-2.5">
            <span className="primary-action-spinner" aria-hidden="true" />
            <span>{t('web.loading.connecting')}</span>
          </div>
          <div className="pact-skeleton-shimmer h-5 w-40 rounded-md" />
          <div className="pact-skeleton-shimmer h-10 w-full rounded-lg" />
          <div className="pact-skeleton-shimmer h-10 w-full rounded-lg" />
        </div>
      </output>
    )
  }

  if (
    !capabilities.secureContext ||
    !capabilities.webCryptoSupported ||
    !capabilities.workerSupported
  ) {
    return <WebCapabilityErrorView locale={locale} secureContext={capabilities.secureContext} />
  }

  if (!session) {
    return (
      <div className="flex min-h-full w-full flex-col bg-[var(--pact-canvas)]">
        {pendingLogoutCsrf || logoutPendingBarrier ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-center gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
          >
            <span>{t('web.session.sign_out_pending')}</span>
            {pendingLogoutCsrf ? (
              <button
                type="button"
                onClick={() => void handleRetryServerLogout()}
                className="rounded-md bg-amber-500/20 px-2.5 py-1 font-medium text-amber-100 hover:bg-amber-500/30"
              >
                {t('web.session.sign_out_retry')}
              </button>
            ) : null}
          </div>
        ) : null}
        {forgetWarning ? (
          <div
            role="alert"
            className="border-b border-rose-500/30 bg-rose-500/10 px-4 py-2 text-center text-xs text-rose-200"
          >
            {t('web.session.forget_failed')}
          </div>
        ) : null}
        <div className="flex flex-1">
          <SignInView
            locale={locale}
            localePreference={localePreference}
            onChangeLocale={handleChangeSignInLocale}
            persistentCryptoKeySupported={capabilities.persistentCryptoKeySupported}
            onAuthenticated={(nextSession) => {
              logoutEpochRef.current += 1
              writeLogoutPendingFlag(false)
              setLogoutPendingBarrier(false)
              setPendingLogoutCsrf(null)
              setForgetWarning(false)
              setWorkerFaulted(false)
              lastActivitySentRef.current = Date.now()
              const effTemp =
                nextSession.temporaryDevice || !capabilities.persistentCryptoKeySupported
              setTabLockState(effTemp ? 'active' : 'acquiring')
              setSession(nextSession)
            }}
            fetchImpl={fetchImpl}
          />
        </div>
      </div>
    )
  }

  if (tabLockState === 'blocked') {
    return (
      <WebTabTakeoverGate
        locale={locale}
        onTakeOver={() => tabLockRef.current?.requestTakeover()}
      />
    )
  }

  if (workerFaulted && !bridgeReady) {
    return (
      <div className="flex min-h-full w-full items-center justify-center bg-[var(--pact-canvas)] p-6 text-[var(--pact-text-primary)]">
        <div className="w-full max-w-md rounded-2xl border border-[var(--pact-border)] bg-[var(--pact-surface)] p-6 shadow-xl">
          <h1 className="text-base font-semibold">{t('web.session.worker_error_title')}</h1>
          <button
            type="button"
            onClick={handleRestartTransport}
            className="mt-4 w-full rounded-lg bg-[var(--pact-surface-inverse)] px-4 py-2 text-sm font-medium text-[var(--pact-text-inverse)] hover:opacity-90"
          >
            {t('web.session.worker_error_retry')}
          </button>
        </div>
      </div>
    )
  }

  const workspaceLoadingSkeleton = (
    <output
      className="flex min-h-full w-full bg-[var(--pact-canvas)] text-[var(--pact-text-secondary)]"
      aria-busy="true"
    >
      <aside className="hidden w-64 shrink-0 flex-col gap-3 border-r border-[var(--pact-border)] p-4 sm:flex">
        <div className="pact-skeleton-shimmer h-8 w-full rounded-lg" />
        <div className="pact-skeleton-shimmer mt-2 h-4 w-24 rounded-md" />
        <div className="pact-skeleton-shimmer h-9 w-full rounded-lg" />
        <div className="pact-skeleton-shimmer h-9 w-5/6 rounded-lg" />
        <div className="pact-skeleton-shimmer h-9 w-4/5 rounded-lg" />
      </aside>
      <main className="flex min-w-0 flex-1 flex-col justify-between p-6">
        <div className="mx-auto w-full max-w-3xl space-y-5">
          <div className="flex items-center gap-2.5 text-sm">
            <span className="primary-action-spinner" aria-hidden="true" />
            <span>{t('web.loading.workspace')}</span>
          </div>
          <div className="pact-skeleton-shimmer h-16 w-2/3 rounded-2xl" />
          <div className="pact-skeleton-shimmer h-36 w-full rounded-2xl" />
          <div className="pact-skeleton-shimmer h-24 w-4/5 rounded-2xl" />
        </div>
        <div className="mx-auto mt-6 w-full max-w-3xl">
          <div className="pact-skeleton-shimmer h-20 w-full rounded-2xl" />
        </div>
      </main>
    </output>
  )

  return (
    <>
      {bridgeReady ? (
        renderApp ? (
          renderApp()
        ) : (
          <Suspense fallback={workspaceLoadingSkeleton}>
            <LazyPactAppRoot />
          </Suspense>
        )
      ) : (
        workspaceLoadingSkeleton
      )}

      {workerFaulted && bridgeReady ? (
        <div
          role="alert"
          className="pact-web-shell-overlay bottom-4 left-4 flex items-center gap-3 rounded-xl border border-amber-500/40 bg-[var(--pact-surface-raised)] px-4 py-2.5 text-xs text-[var(--pact-text-primary)] shadow-2xl"
        >
          <span>{t('web.session.worker_error_title')}</span>
          <button
            type="button"
            onClick={handleRestartTransport}
            className="rounded-lg bg-[var(--pact-surface-inverse)] px-2.5 py-1 font-medium text-[var(--pact-text-inverse)] hover:opacity-90"
          >
            {t('web.session.worker_error_retry')}
          </button>
        </div>
      ) : null}

      {pwaState.updateReady ? (
        <output className="pact-web-shell-overlay bottom-4 right-4 flex items-center gap-3 rounded-xl border border-[var(--pact-border-strong)] bg-[var(--pact-surface-raised)] px-4 py-2.5 text-xs text-[var(--pact-text-primary)] shadow-2xl">
          <span>{t('web.pwa.update_available')}</span>
          <button
            type="button"
            onClick={() => pwaController.applyPendingUpdate()}
            className="rounded-lg bg-[var(--pact-surface-inverse)] px-2.5 py-1 font-medium text-[var(--pact-text-inverse)] hover:opacity-90"
          >
            {t('web.pwa.reload')}
          </button>
          <button
            type="button"
            onClick={() => pwaController.dismissPendingUpdate()}
            className="rounded-lg px-2 py-1 text-[var(--pact-text-secondary)] hover:text-[var(--pact-text-primary)]"
          >
            {t('web.pwa.dismiss')}
          </button>
        </output>
      ) : null}

      <MobileTerminalQuickBar locale={locale} />
    </>
  )
}
