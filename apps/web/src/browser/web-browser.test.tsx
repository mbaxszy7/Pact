// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { REMOTE_MUTATION_METHODS, REMOTE_WORKSPACE_RPC_METHODS } from '@pact/remote-client'

import {
  openWebDeviceKeystore,
  unwrapRelayTokenForOrigin,
  wrapRelayTokenForOrigin,
} from './device-keystore.js'
import { WebMediaResourcePool } from './media-pool.js'
import { MobileTerminalQuickBar } from './MobileTerminalQuickBar.js'
import { PwaController, SW_UPDATE_THROTTLE_MS } from './pwa-controller.js'
import { classifyServiceWorkerRequest } from './sw-policy.js'
import { createWebBridge, isBlockedLocalhostUrl, type WebSessionBridgeApi } from './web-bridge.js'
import { WebRootShell } from './WebRootShell.js'
import { WorkerTransportClient, type WorkerLike } from './worker-client.js'
import {
  REMOTE_MUTATION_BRIDGE_METHODS,
  type WorkerInboundMessage,
  type WorkerOutboundMessage,
} from './worker-protocol.js'

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  if ('pact' in window) {
    Reflect.deleteProperty(window, 'pact')
  }
})

function createMockWorker(): {
  worker: WorkerLike
  posted: WorkerInboundMessage[]
  terminated: () => boolean
  emitMessage: (msg: WorkerOutboundMessage) => void
  emitError: () => void
} {
  const posted: WorkerInboundMessage[] = []
  let isTerminated = false
  const messageListeners: EventListener[] = []
  const errorListeners: EventListener[] = []
  const worker: WorkerLike = {
    addEventListener(type: string, listener: EventListener) {
      if (type === 'message') {
        messageListeners.push(listener)
      } else if (type === 'error') {
        errorListeners.push(listener)
      }
    },
    postMessage(message: unknown) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled test double message capture.
      posted.push(message as WorkerInboundMessage)
    },
    terminate() {
      isTerminated = true
    },
  }
  return {
    worker,
    posted,
    terminated: () => isTerminated,
    emitMessage(msg) {
      const event = new MessageEvent<WorkerOutboundMessage>('message', { data: msg })
      for (const listener of messageListeners) listener(event)
    },
    emitError() {
      const event = new ErrorEvent('error', { message: 'Worker crashed' })
      for (const listener of errorListeners) listener(event)
    },
  }
}

function createStubWebSession(): WebSessionBridgeApi {
  return {
    getAuthMode: () => 'password',
    isTemporaryDevice: () => false,
    signOut: async () => undefined,
    forgetBrowser: async () => undefined,
    canInstallPwa: () => false,
    isPwaInstalled: () => false,
    isIosSafari: () => false,
    promptInstallPwa: async () => 'unavailable',
    notificationsSupported: () => false,
    getNotificationPermission: () => 'unsupported',
    isNotificationsEnabled: () => false,
    setNotificationsEnabled: async () => false,
  }
}

describe('@pact/web Service Worker strict allowlist', () => {
  it('bypasses /api/*, /__pact_sandbox/*, /healthz, /sw.js, POST, Range, and cross-origin while caching App Shell', () => {
    const origin = 'https://pact.example.com'
    expect(
      classifyServiceWorkerRequest({
        method: 'GET',
        url: `${origin}/`,
        origin,
        hasRangeHeader: false,
      }),
    ).toBe('network-first')
    expect(
      classifyServiceWorkerRequest({
        method: 'GET',
        url: `${origin}/assets/index-abc123.js`,
        origin,
        hasRangeHeader: false,
      }),
    ).toBe('cache-first')
    expect(
      classifyServiceWorkerRequest({
        method: 'GET',
        url: `${origin}/icons/icon-192.png`,
        origin,
        hasRangeHeader: false,
      }),
    ).toBe('stale-while-revalidate')
    expect(
      classifyServiceWorkerRequest({
        method: 'GET',
        url: `${origin}/manifest.webmanifest`,
        origin,
        hasRangeHeader: false,
      }),
    ).toBe('stale-while-revalidate')

    // Strict physical bypasses
    const bypassed = [
      { method: 'GET', url: `${origin}/api/auth/session`, hasRangeHeader: false },
      { method: 'POST', url: `${origin}/api/auth/login`, hasRangeHeader: false },
      { method: 'GET', url: `${origin}/__pact_sandbox/frame`, hasRangeHeader: false },
      { method: 'GET', url: `${origin}/healthz`, hasRangeHeader: false },
      { method: 'GET', url: `${origin}/sw.js`, hasRangeHeader: false },
      { method: 'GET', url: `${origin}/assets/video.js`, hasRangeHeader: true },
      { method: 'GET', url: 'https://other.example.com/assets/x.js', hasRangeHeader: false },
    ]
    for (const req of bypassed) {
      expect(classifyServiceWorkerRequest({ ...req, origin })).toBe('bypass')
    }
  })
})

describe('@pact/web WebMediaResourcePool', () => {
  it('mints leased blob URLs, enforces maxBytes eviction, and deterministically revokes URLs', () => {
    const revoked: string[] = []
    let counter = 0
    const pool = new WebMediaResourcePool({
      maxBytes: 1000,
      createObjectURL: () => `blob:https://pact.example.com/mock-${++counter}`,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    })

    const first = pool.mint(new ArrayBuffer(600), 'image/png')
    expect(first?.blobUrl).toBe('blob:https://pact.example.com/mock-1')
    expect(first?.mediaLease).toMatchObject({
      kind: 'leased',
      residentBytes: 600,
      connectionBound: true,
    })
    expect(pool.getResidentBytes()).toBe(600)

    // Minting 600 more bytes exceeds 1000 cap -> evicts first lease
    const second = pool.mint(new ArrayBuffer(600), 'image/webp')
    expect(revoked).toEqual(['blob:https://pact.example.com/mock-1'])
    expect(pool.getResidentBytes()).toBe(600)
    expect(pool.getLeaseCount()).toBe(1)

    // Explicit release revokes second lease
    expect(pool.release(second?.mediaLease.resourceId ?? '')).toBe(true)
    expect(revoked).toEqual([
      'blob:https://pact.example.com/mock-1',
      'blob:https://pact.example.com/mock-2',
    ])
    expect(pool.getResidentBytes()).toBe(0)

    // revokeAll cleans remaining leases
    pool.mint(new ArrayBuffer(300), 'image/jpeg')
    pool.mint(new ArrayBuffer(300), 'image/jpeg')
    pool.revokeAll()
    expect(pool.getLeaseCount()).toBe(0)
    expect(pool.getResidentBytes()).toBe(0)
    expect(revoked).toHaveLength(4)
  })

  it('W6: promotes LRU entry on touch() so recently read media survives eviction', () => {
    const revoked: string[] = []
    let counter = 0
    const pool = new WebMediaResourcePool({
      maxBytes: 1000,
      createObjectURL: () => `blob:https://pact.example.com/lru-${++counter}`,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    })

    const first = pool.mint(new ArrayBuffer(450), 'image/png')!
    const second = pool.mint(new ArrayBuffer(450), 'image/png')!
    // Promote first so second becomes LRU
    expect(pool.touch(first.mediaLease.resourceId!)).toBe(true)
    expect(pool.touch('missing-id')).toBe(false)

    // Minting 450 bytes must evict second (not first)
    pool.mint(new ArrayBuffer(450), 'image/png')
    expect(revoked).toEqual([second.blobUrl])
    expect(pool.getLeaseCount()).toBe(2)
  })
})

describe('@pact/web device-keystore', () => {
  it('binds wrapped Relay Token ciphertext to relayOrigin AAD and keeps Temporary Mode strictly in memory', async () => {
    const wrapKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])
    const wrapped = await wrapRelayTokenForOrigin(
      wrapKey,
      'wss://relay.example.com/v1',
      'super-secret-relay-token',
    )
    expect(await unwrapRelayTokenForOrigin(wrapKey, 'wss://relay.example.com/v1', wrapped)).toBe(
      'super-secret-relay-token',
    )
    expect(
      await unwrapRelayTokenForOrigin(wrapKey, 'wss://evil-relay.example.com/v1', wrapped),
    ).toBeUndefined()
    expect(
      await unwrapRelayTokenForOrigin(wrapKey, 'wss://relay.example.com:8443/v1', wrapped),
    ).toBeUndefined()

    const tempStore = await openWebDeviceKeystore({ temporaryDevice: true })
    const snap = tempStore.getSnapshot()
    expect(snap.temporaryDevice).toBe(true)
    expect(snap.deviceName).toContain('[Temporary]')
    expect(snap.identity.deviceId).toMatch(/^[a-f0-9]{32}$/u)
    await tempStore.saveRelaySettings('wss://relay-a.example.com/v1', 'tok-a')
    expect(tempStore.getSnapshot().relayToken).toBe('tok-a')
    // Same-origin update with omitted token keeps token
    await tempStore.saveRelaySettings('wss://relay-a.example.com/v2')
    expect(tempStore.getSnapshot().relayToken).toBe('tok-a')
    // Cross-origin update with omitted token MUST clear token (F1)
    await tempStore.saveRelaySettings('wss://relay-b.example.com/v1')
    expect(tempStore.getSnapshot().relayToken).toBeUndefined()
    tempStore.close()
    expect(tempStore.getSnapshot().relayToken).toBeUndefined()
  })
})

describe('@pact/web WorkerTransportClient & WebBridge', () => {
  it('settles in-flight mutations as UNCERTAIN and reads as RUNTIME_UNAVAILABLE on Worker crash, revoking blobs', async () => {
    const revoked: string[] = []
    const mediaPool = new WebMediaResourcePool({
      createObjectURL: () => 'blob:https://pact.example.com/leased-img',
      revokeObjectURL: (url) => revoked.push(url),
    })
    mediaPool.mint(new ArrayBuffer(128), 'image/png')

    const mock = createMockWorker()
    const client = new WorkerTransportClient({
      mediaPool,
      workerFactory: () => mock.worker,
    })

    const mutPromise = client.call('sendConversationMessage', { sessionId: 's1' })
    const readPromise = client.call('getProjectCatalog')
    mock.emitError()

    expect(await mutPromise).toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN' },
    })
    expect(await readPromise).toMatchObject({
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE' },
    })
    expect(revoked).toEqual(['blob:https://pact.example.com/leased-img'])
    expect(mock.terminated()).toBe(true)
  })

  it('blocks localhost OAuth URLs in openNativeInputURL while allowing HTTPS URLs and locking solid appearance', async () => {
    expect(isBlockedLocalhostUrl('http://127.0.0.1:4321/callback')).toBe(true)
    expect(isBlockedLocalhostUrl('http://localhost:8080/oauth')).toBe(true)
    expect(isBlockedLocalhostUrl('http://app.localhost:3000/callback')).toBe(true)
    expect(isBlockedLocalhostUrl('http://[::ffff:127.0.0.1]:8080/cb')).toBe(true)
    expect(isBlockedLocalhostUrl('https://auth.example.com/login')).toBe(false)

    // F8 parity: every state-mutating workspace RPC method in @pact/contracts is covered by REMOTE_MUTATION_BRIDGE_METHODS
    const uncoveredMutations = Object.entries(REMOTE_WORKSPACE_RPC_METHODS)
      .filter(([, mapping]) => REMOTE_MUTATION_METHODS.has(mapping.rpc))
      .map(([bridgeMethod]) => bridgeMethod)
      .filter((bridgeMethod) => !REMOTE_MUTATION_BRIDGE_METHODS.has(bridgeMethod))
    expect(uncoveredMutations).toEqual([])

    const mock = createMockWorker()
    const mediaPool = new WebMediaResourcePool({
      createObjectURL: () => 'blob:https://pact.example.com/x',
      revokeObjectURL: () => undefined,
    })
    const client = new WorkerTransportClient({
      mediaPool,
      workerFactory: () => mock.worker,
    })
    const openedUrls: string[] = []
    const bridge = createWebBridge({
      worker: client,
      mediaPool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
      openExternalWindow: (url) => {
        openedUrls.push(url)
        return true
      },
    })

    const localhostPromise = bridge.openNativeInputURL({
      operationId: '00000000-0000-4000-8000-000000000001',
      requestId: 'req-1',
    })
    const firstMsg = mock.posted[0]
    expect(firstMsg?.type).toBe('rpc')
    if (firstMsg?.type === 'rpc') {
      mock.emitMessage({
        type: 'reply',
        id: firstMsg.id,
        result: {
          ok: true,
          value: {
            kind: 'url',
            title: 'Sign in',
            message: 'Authorize',
            fields: [],
            url: 'http://127.0.0.1:4321/callback',
          },
        },
      })
    }
    const blockedRes = await localhostPromise
    expect(blockedRes).toMatchObject({
      ok: false,
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('http://127.0.0.1:4321/callback'),
      },
    })
    expect(openedUrls).toEqual([])

    const appUpdate = await bridge.updateAppearanceSettings({
      expectedRevision: 0,
      theme: 'light',
      textSize: 'xl',
      windowMaterial: 'translucent',
      materialOpacity: 60,
    })
    expect(appUpdate).toMatchObject({
      ok: true,
      value: {
        requested: { windowMaterial: 'solid', textSize: 'xl' },
        effective: { windowMaterial: 'solid', theme: 'light' },
      },
    })

    // F9 round-trip textSize: 'xl' across fresh createWebBridge instance
    const reloadedBridge = createWebBridge({
      worker: client,
      mediaPool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
    })
    expect(await reloadedBridge.getAppearanceSettings()).toMatchObject({
      ok: true,
      value: { requested: { textSize: 'xl', theme: 'light', windowMaterial: 'solid' } },
    })

    // F10: embedded credentials blocked & popup block returns error without confirming
    const credPromise = bridge.openNativeInputURL({
      operationId: '00000000-0000-4000-8000-000000000001',
      requestId: 'req-cred',
    })
    const credMsg = mock.posted.at(-1)
    if (credMsg?.type === 'rpc') {
      mock.emitMessage({
        type: 'reply',
        id: credMsg.id,
        result: {
          ok: true,
          value: {
            kind: 'url',
            title: 'Sign in',
            message: 'Auth',
            fields: [],
            url: 'https://user:pass@auth.example.com/login',
          },
        },
      })
    }
    expect(await credPromise).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

    const popupBlockedBridge = createWebBridge({
      worker: client,
      mediaPool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
      openExternalWindow: () => null,
    })
    const popupPromise = popupBlockedBridge.openNativeInputURL({
      operationId: '00000000-0000-4000-8000-000000000001',
      requestId: 'req-popup',
    })
    const popupMsg = mock.posted.at(-1)
    if (popupMsg?.type === 'rpc') {
      mock.emitMessage({
        type: 'reply',
        id: popupMsg.id,
        result: {
          ok: true,
          value: {
            kind: 'url',
            title: 'Sign in',
            message: 'Auth',
            fields: [],
            url: 'https://auth.example.com/login',
          },
        },
      })
    }
    expect(await popupPromise).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    client.dispose()
  })

  it('dispatches insertText InputEvent from MobileTerminalQuickBar and guards PwaController reload under StrictMode', async () => {
    // F4: MobileTerminalQuickBar sends inputType: 'insertText' with exact escape sequences
    Object.defineProperty(window, 'innerWidth', { value: 600, configurable: true })
    const host = document.createElement('div')
    host.className = 'xterm'
    const textarea = document.createElement('textarea')
    host.append(textarea)
    document.body.append(host)

    const received: Array<{ data: string | null; inputType: string }> = []
    textarea.addEventListener('input', (event) => {
      if (event instanceof InputEvent) {
        received.push({ data: event.data, inputType: event.inputType })
      }
    })

    render(<MobileTerminalQuickBar locale="en" />)
    textarea.focus()
    fireEvent.focusIn(textarea)
    const ctrlC = await screen.findByRole('button', { name: 'Ctrl+C' })
    fireEvent.click(ctrlC)
    expect(received).toEqual([{ data: '\x03', inputType: 'insertText' }])
    expect(textarea.value).toBe('')
    host.remove()

    // F2 + F3: PwaController survives start()->stop()->start() (StrictMode) and only reloads after explicit applyPendingUpdate()
    const reloadSpy = vi.fn<() => void>()
    const swListeners = new Map<string, EventListener[]>()
    const waitingSw = {
      state: 'installed',
      postMessage: vi.fn<(message: unknown) => void>(),
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }
    const mockSwContainer = {
      controller: null as object | null,
      register: vi.fn<() => Promise<unknown>>(async () => ({
        waiting: waitingSw,
        installing: null,
        addEventListener: vi.fn<() => void>(),
        removeEventListener: vi.fn<() => void>(),
      })),
      addEventListener: (type: string, fn: EventListener) => {
        const list = swListeners.get(type) ?? []
        list.push(fn)
        swListeners.set(type, list)
      },
      removeEventListener: (type: string, fn: EventListener) => {
        swListeners.set(
          type,
          (swListeners.get(type) ?? []).filter((entry) => entry !== fn),
        )
      },
    }
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(navigator, 'serviceWorker', {
      value: mockSwContainer,
      configurable: true,
    })

    const pwa = new PwaController({ reloadPage: reloadSpy })
    pwa.start()
    pwa.stop()
    pwa.start() // StrictMode remount
    await Promise.resolve()
    // First visit (controller was null) -> initial clients.claim() controllerchange MUST NOT reload
    for (const fn of swListeners.get('controllerchange') ?? []) fn(new Event('controllerchange'))
    expect(reloadSpy).not.toHaveBeenCalled()
    // Later update in the same long-lived first-visit session: explicit Reload click DOES reload once (Round 2 F2)
    pwa.applyPendingUpdate()
    expect(waitingSw.postMessage).toHaveBeenCalledWith({ type: 'PACT_SW_SKIP_WAITING' })
    mockSwContainer.controller = waitingSw
    for (const fn of swListeners.get('controllerchange') ?? []) fn(new Event('controllerchange'))
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    pwa.dispose()

    // Returning visit (controller present) -> cross-tab activation clears stale waitingWorker without reloading
    reloadSpy.mockClear()
    waitingSw.postMessage.mockClear()
    swListeners.clear()
    mockSwContainer.controller = {}
    const pwa2 = new PwaController({ reloadPage: reloadSpy })
    pwa2.start()
    await Promise.resolve()
    expect(pwa2.getState().updateReady).toBe(true)
    waitingSw.state = 'activated'
    mockSwContainer.controller = waitingSw
    for (const fn of swListeners.get('controllerchange') ?? []) fn(new Event('controllerchange'))
    expect(reloadSpy).not.toHaveBeenCalled()
    expect(pwa2.getState().updateReady).toBe(false)
    pwa2.dispose()

    // Fresh waiting update -> explicit Reload click + controllerchange reloads once
    reloadSpy.mockClear()
    waitingSw.postMessage.mockClear()
    waitingSw.state = 'installed'
    swListeners.clear()
    mockSwContainer.controller = {}
    const pwa3 = new PwaController({ reloadPage: reloadSpy })
    pwa3.start()
    await Promise.resolve()
    pwa3.applyPendingUpdate()
    expect(waitingSw.postMessage).toHaveBeenCalledWith({ type: 'PACT_SW_SKIP_WAITING' })
    mockSwContainer.controller = waitingSw
    for (const fn of swListeners.get('controllerchange') ?? []) fn(new Event('controllerchange'))
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    pwa3.dispose()
  })

  it('tracks initial installing SW and runs 5-minute throttled single-flight update() on foreground resume (R07)', async () => {
    const swListeners = new Map<string, EventListener[]>()
    const installingListeners: EventListener[] = []
    const installingSw = {
      state: 'installing',
      postMessage: vi.fn<(message: unknown) => void>(),
      addEventListener: (type: string, fn: EventListener) => {
        if (type === 'statechange') installingListeners.push(fn)
      },
      removeEventListener: (type: string, fn: EventListener) => {
        const idx = installingListeners.indexOf(fn)
        if (idx >= 0) installingListeners.splice(idx, 1)
      },
    }
    let resolveUpdate: (() => void) | undefined
    const updateSpy = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          resolveUpdate = resolve
        }),
    )
    const mockRegistration = {
      waiting: null as typeof installingSw | null,
      installing: installingSw,
      update: updateSpy,
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }
    const mockSwContainer = {
      controller: {} as object | null,
      register: vi.fn<() => Promise<unknown>>(async () => mockRegistration),
      addEventListener: (type: string, fn: EventListener) => {
        const list = swListeners.get(type) ?? []
        list.push(fn)
        swListeners.set(type, list)
      },
      removeEventListener: (type: string, fn: EventListener) => {
        swListeners.set(
          type,
          (swListeners.get(type) ?? []).filter((entry) => entry !== fn),
        )
      },
    }
    const origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    let visibilityState: DocumentVisibilityState = 'visible'
    Object.defineProperty(document, 'visibilityState', {
      get: () => visibilityState,
      configurable: true,
    })
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(navigator, 'serviceWorker', {
      value: mockSwContainer,
      configurable: true,
    })

    try {
      let nowMs = 1_000_000
      const pwa = new PwaController({ now: () => nowMs })
      pwa.start()
      await Promise.resolve()

      // Initial registration.installing worker transitions to installed -> surfaces updateReady.
      expect(pwa.getState().updateReady).toBe(false)
      installingSw.state = 'installed'
      mockRegistration.waiting = installingSw
      for (const fn of installingListeners) fn(new Event('statechange'))
      expect(pwa.getState().updateReady).toBe(true)

      // Within 5-minute throttle window after initial registration -> visibilitychange does NOT call update().
      nowMs += SW_UPDATE_THROTTLE_MS - 1_000
      visibilityState = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      visibilityState = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      expect(updateSpy).not.toHaveBeenCalled()

      // Past 5-minute window -> calls update() once, and deduplicates concurrent foreground triggers while in-flight.
      nowMs += 1_000
      document.dispatchEvent(new Event('visibilitychange'))
      expect(updateSpy).toHaveBeenCalledTimes(1)
      nowMs += SW_UPDATE_THROTTLE_MS
      document.dispatchEvent(new Event('visibilitychange'))
      expect(updateSpy).toHaveBeenCalledTimes(1)

      // Settle in-flight update() -> next foreground resume after throttle triggers again.
      resolveUpdate?.()
      await Promise.resolve()
      await Promise.resolve()
      nowMs += SW_UPDATE_THROTTLE_MS
      document.dispatchEvent(new Event('visibilitychange'))
      expect(updateSpy).toHaveBeenCalledTimes(2)
      resolveUpdate?.()
      await Promise.resolve()
      await Promise.resolve()

      // After stop(), visibilitychange listeners are cleaned up and no further update() calls occur.
      pwa.stop()
      nowMs += SW_UPDATE_THROTTLE_MS * 2
      document.dispatchEvent(new Event('visibilitychange'))
      expect(updateSpy).toHaveBeenCalledTimes(2)
    } finally {
      if (origVisibility) {
        Object.defineProperty(document, 'visibilityState', origVisibility)
      } else {
        Reflect.deleteProperty(document, 'visibilityState')
      }
    }
  })

  it('enforces zh-TW->en fallback, appearance expectedRevision conflict, pre-delivery RUNTIME_UNAVAILABLE, and Pact-only cache cleanup', async () => {
    // zh-TW/zh-Hant must fall back to 'en' per @pact/i18n contract (not startsWith('zh'))
    const origLang = Object.getOwnPropertyDescriptor(navigator, 'language')
    const origLangs = Object.getOwnPropertyDescriptor(navigator, 'languages')
    try {
      Object.defineProperty(navigator, 'language', { value: 'zh-TW', configurable: true })
      Object.defineProperty(navigator, 'languages', { value: ['zh-TW'], configurable: true })
      const mock = createMockWorker()
      const pool = new WebMediaResourcePool({
        maxBytes: 1024,
        createObjectURL: () => 'blob:test',
        revokeObjectURL: () => undefined,
      })
      const client = new WorkerTransportClient({
        mediaPool: pool,
        workerFactory: () => mock.worker,
      })
      const bridge = createWebBridge({
        worker: client,
        mediaPool: pool,
        webSession: createStubWebSession(),
        isStandalonePwa: () => false,
      })
      const localeSnap = await bridge.getLocaleSettings()
      expect(localeSnap).toMatchObject({ ok: true, value: { effective: { locale: 'en' } } })

      // Appearance expectedRevision conflict check
      localStorage.removeItem('pact-web:appearance')
      const first = await bridge.updateAppearanceSettings({ theme: 'light', expectedRevision: 0 })
      expect(first).toMatchObject({ ok: true, value: { requested: { revision: 1 } } })
      const stale = await bridge.updateAppearanceSettings({ theme: 'dark', expectedRevision: 0 })
      expect(stale).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

      // Oversized image > pool maxBytes returns undefined without evicting existing leases
      const small = pool.mint(new ArrayBuffer(512), 'image/png')
      expect(small).toBeDefined()
      expect(pool.mint(new ArrayBuffer(2048), 'image/png')).toBeUndefined()
      expect(pool.getLeaseCount()).toBe(1)

      // After worker terminates, NEW mutation calls settle deterministically as RUNTIME_UNAVAILABLE (not UNCERTAIN)
      client.dispose()
      const afterDispose = await bridge.stopConversation({
        sessionId: '00000000-0000-4000-8000-000000000001',
      })
      expect(afterDispose).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
    } finally {
      if (origLang) Object.defineProperty(navigator, 'language', origLang)
      if (origLangs) Object.defineProperty(navigator, 'languages', origLangs)
    }

    // Pact-only Cache Storage cleanup in forgetBrowserStorage
    const deleted: string[] = []
    const origCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        keys: async () => ['pact-web-app-shell-abc123', 'other-app-cache-v1'],
        delete: async (name: string) => {
          deleted.push(name)
          return true
        },
      },
    })
    try {
      const { forgetBrowserStorage } = await import('./device-keystore.js')
      await forgetBrowserStorage()
      expect(deleted).toEqual(['pact-web-app-shell-abc123'])
    } finally {
      if (origCaches) Object.defineProperty(globalThis, 'caches', origCaches)
      else Reflect.deleteProperty(globalThis, 'caches')
    }
  })

  it('forwards dev Worktree, Universal Skills read/preview, and all 7 Code Lens / Code Trail RPCs while blocking local-only Skills mutations', async () => {
    const mock = createMockWorker()
    const pool = new WebMediaResourcePool({
      createObjectURL: () => 'blob:test',
      revokeObjectURL: () => undefined,
    })
    const client = new WorkerTransportClient({
      mediaPool: pool,
      workerFactory: () => mock.worker,
    })
    const bridge = createWebBridge({
      worker: client,
      mediaPool: pool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
    })

    const sessionId = '00000000-0000-4000-8000-000000000001'
    const projectId = '00000000-0000-4000-8000-000000000002'
    const trailId = '00000000-0000-4000-8000-000000000003'
    const scopeKey = 'baseline:00000000-0000-4000-8000-000000000004'
    const hash = 'a'.repeat(64)

    const forwardedCalls: Array<{ method: string; promise: Promise<unknown> }> = [
      {
        method: 'inspectMainForWorktreePromotion',
        promise: bridge.inspectMainForWorktreePromotion!({
          sessionId,
          target: { mode: 'new' },
        }),
      },
      {
        method: 'inspectWorktreeForExit',
        promise: bridge.inspectWorktreeForExit!({ sessionId }),
      },
      {
        method: 'listUniversalSkills',
        promise: bridge.listUniversalSkills({ scope: 'project', projectId }),
      },
      {
        method: 'readUniversalSkillPreview',
        promise: bridge.readUniversalSkillPreview({
          scope: 'project',
          projectId,
          name: 'demo-skill',
          activeFile: 'SKILL.md',
          requestId: '00000000-0000-4000-8000-000000000005',
        }),
      },
      {
        method: 'readSkillChangeProposal',
        promise: bridge.readSkillChangeProposal({
          sessionId,
          proposalId: trailId,
        }),
      },
      {
        method: 'resolveSkillChangeProposal',
        promise: bridge.resolveSkillChangeProposal({
          sessionId,
          proposalId: trailId,
          decision: 'decline',
        }),
      },
      {
        method: 'listProjectDirectory',
        promise: bridge.listProjectDirectory!({ sessionId, relativePath: '' }),
      },
      {
        method: 'readCodeTrail',
        promise: bridge.readCodeTrail!({ sessionId, trailId }),
      },
      {
        method: 'listCodeReviewDecisions',
        promise: bridge.listCodeReviewDecisions!({ sessionId, scopeKey }),
      },
      {
        method: 'setCodeReviewDecision',
        promise: bridge.setCodeReviewDecision!({
          sessionId,
          scopeKey,
          filePath: 'src/app.ts',
          hunkKeys: ['__file__'],
          decision: 'accepted',
          baseHash: hash,
          modifiedHash: hash,
        }),
      },
      {
        method: 'clearCodeReviewDecisions',
        promise: bridge.clearCodeReviewDecisions!({
          sessionId,
          scopeKey,
          filePath: 'src/app.ts',
        }),
      },
      {
        method: 'rejectWorkspaceHunk',
        promise: bridge.rejectWorkspaceHunk!({
          sessionId,
          scope: 'session',
          scopeKey,
          path: 'src/app.ts',
          wholeFile: true,
          origStartLine: 1,
          origLineCount: 0,
          modStartLine: 1,
          modLineCount: 0,
          expectedBeforeSha256: hash,
          expectedLiveSha256: hash,
        }),
      },
      {
        method: 'attachCodeIntelligence',
        promise: bridge.attachCodeIntelligence({ sessionId }),
      },
      {
        method: 'searchWorkspaceText',
        promise: bridge.searchWorkspaceText({
          sessionId,
          operationId: 'op-web-1',
          query: 'App',
        }),
      },
    ]

    expect(mock.posted.map((msg) => (msg.type === 'rpc' ? msg.method : msg.type))).toEqual(
      forwardedCalls.map((c) => c.method),
    )

    // Reply ok to reads & verify crash-time mutation semantics: crash mid-flight settles mutations as UNCERTAIN
    for (const msg of mock.posted) {
      if (msg.type === 'rpc' && !REMOTE_MUTATION_BRIDGE_METHODS.has(msg.method)) {
        mock.emitMessage({ type: 'reply', id: msg.id, result: { ok: true, value: {} } })
      }
    }
    mock.emitError()

    for (const call of forwardedCalls) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded assertion over 11 forwarded calls.
      const res = await call.promise
      expect(res).toMatchObject(
        REMOTE_MUTATION_BRIDGE_METHODS.has(call.method)
          ? { ok: false, error: { code: 'UNCERTAIN' } }
          : { ok: true },
      )
    }

    // All 10 local-only Universal Skills management/import methods must fail deterministically with PERMISSION_DENIED
    const blockedSkillsResults = await Promise.all([
      bridge.setUniversalSkillEnabled({ scope: 'global', name: 's', enabled: false }),
      bridge.approveUniversalSkill({
        scope: 'project',
        projectId,
        name: 's',
        expectedContentHash: hash,
      }),
      bridge.deleteUniversalSkill({ scope: 'global', name: 's' }),
      bridge.createBlankUniversalSkill({
        scope: 'global',
        name: 's',
        description: 'd',
        body: '# Skill',
      }),
      bridge.inspectRemoteSkillUrl({
        targetScope: 'global',
        url: 'https://example.com/skill',
      }),
      bridge.pickAndInspectLocalSkillDirectory({ targetScope: 'global' }),
      bridge.readSkillImportReviewFile({ reviewId: trailId, relativePath: 'SKILL.md' }),
      bridge.installReviewedSkill({ targetScope: 'global', reviewId: trailId }),
      bridge.discardSkillImportReview({ reviewId: trailId }),
      bridge.openGlobalSkillsFolder(),
    ])
    expect(blockedSkillsResults).toHaveLength(10)
    for (const blocked of blockedSkillsResults) {
      expect(blocked).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    }
    client.dispose()
  })

  it('explicitly settles resolveSkillChangeProposal as UNCERTAIN and readSkillChangeProposal as RUNTIME_UNAVAILABLE on Worker crash', async () => {
    const mock = createMockWorker()
    const pool = new WebMediaResourcePool({
      createObjectURL: () => 'blob:https://pact.local/1',
      revokeObjectURL: () => undefined,
    })
    const client = new WorkerTransportClient({
      mediaPool: pool,
      workerFactory: () => mock.worker,
    })
    const bridge = createWebBridge({
      worker: client,
      mediaPool: pool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
    })
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const proposalId = '22222222-2222-4222-8222-222222222222'

    const readPromise = bridge.readSkillChangeProposal({ sessionId, proposalId })
    const resolvePromise = bridge.resolveSkillChangeProposal({
      sessionId,
      proposalId,
      decision: 'confirm',
    })
    expect(mock.posted.map((msg) => (msg.type === 'rpc' ? msg.method : msg.type))).toEqual([
      'readSkillChangeProposal',
      'resolveSkillChangeProposal',
    ])

    mock.emitError()

    expect(await readPromise).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
    expect(await resolvePromise).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    client.dispose()
  })
})

describe('@pact/web WebRootShell auth gate, bilingual UI & 401 teardown', () => {
  it('supports bilingual sign-in, 429 rate-limit feedback, app mount, and instant 401 teardown', async () => {
    let sessionAuthorized = false
    let loginAttempt = 0
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === '/api/auth/session') {
        if (!sessionAuthorized) {
          return new Response(JSON.stringify({ authenticated: false, authMode: 'password' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: 'password',
            csrfToken: 'csrf-tok-123',
            temporaryDevice: true,
            expiresAt: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url === '/api/auth/login') {
        loginAttempt += 1
        if (loginAttempt === 1) {
          return new Response(
            JSON.stringify({ ok: false, code: 'RATE_LIMITED', retryAfterSeconds: 45 }),
            { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '45' } },
          )
        }
        sessionAuthorized = true
        return new Response(
          JSON.stringify({
            authenticated: true,
            authMode: 'password',
            csrfToken: 'csrf-tok-123',
            temporaryDevice: true,
            expiresAt: Date.now() + 3600_000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const mockWorker = createMockWorker()
    render(
      <WebRootShell
        fetchImpl={mockFetch}
        capabilitiesOverride={{
          secureContext: true,
          webCryptoSupported: true,
          workerSupported: true,
          persistentCryptoKeySupported: true,
        }}
        workerFactory={() => {
          queueMicrotask(() => {
            const initMsg = mockWorker.posted.find((m) => m.type === 'init')
            if (initMsg && initMsg.type === 'init') {
              mockWorker.emitMessage({
                type: 'reply',
                id: initMsg.id,
                result: { ok: true, value: { status: {} } },
              })
            }
          })
          return mockWorker.worker
        }}
        sessionPollIntervalMs={80}
        renderApp={() => <div data-testid="mounted-pact-app">Mounted Pact Web</div>}
      />,
    )

    // English sign-in screen appears
    expect(await screen.findByText('Sign in to Pact Web')).toBeTruthy()

    // Switch language to zh-Hans & verify documentElement.lang sync (F9)
    const langSelect = screen.getByLabelText('Language')
    fireEvent.change(langSelect, { target: { value: 'zh-Hans' } })
    expect(await screen.findByText('登录 Pact Web')).toBeTruthy()
    expect(document.documentElement.lang).toBe('zh-Hans')

    // First submit triggers 429 rate-limit alert
    const pwInput = screen.getByLabelText('访问密码')
    fireEvent.change(pwInput, { target: { value: 'wrong-pass' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect((await screen.findByRole('alert')).textContent).toContain('45')

    // Re-render fresh shell for valid login + 401 teardown check
    cleanup()
    loginAttempt = 1
    const mockWorker2 = createMockWorker()
    render(
      <StrictMode>
        <WebRootShell
          fetchImpl={mockFetch}
          capabilitiesOverride={{
            secureContext: true,
            webCryptoSupported: true,
            workerSupported: true,
            persistentCryptoKeySupported: true,
          }}
          workerFactory={() => {
            queueMicrotask(() => {
              const initMsg = mockWorker2.posted.find((m) => m.type === 'init')
              if (initMsg && initMsg.type === 'init') {
                mockWorker2.emitMessage({
                  type: 'reply',
                  id: initMsg.id,
                  result: { ok: true, value: { status: {} } },
                })
              }
            })
            return mockWorker2.worker
          }}
          sessionPollIntervalMs={80}
          renderApp={() => <div data-testid="mounted-pact-app">Mounted Pact Web</div>}
        />
      </StrictMode>,
    )

    const pwInput2 = await screen.findByLabelText('访问密码')
    fireEvent.change(pwInput2, { target: { value: 'good-pass' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    expect(await screen.findByTestId('mounted-pact-app')).toBeTruthy()
    expect(window.pact?.getClientEnvironment?.()).toMatchObject({
      kind: 'web',
      hasLocalWorkspace: false,
    })

    // Expire server session -> next 80ms poll gets 401 -> tears down worker & returns to SignInView
    sessionAuthorized = false
    await waitFor(
      () => {
        expect(screen.getByText('登录 Pact Web')).toBeTruthy()
        expect(mockWorker2.terminated()).toBe(true)
        expect(window.pact).toBeUndefined()
      },
      { timeout: 1500 },
    )
  })
})

describe('@pact/web WebBridge browser-local keybindings settings', () => {
  it('persists keybindings in localStorage with revision CAS, fail-closed formatVersion > 1 guard, and cross-tab storage sync', async () => {
    const mockWorker = createMockWorker()
    const mediaPool = new WebMediaResourcePool({
      createObjectURL: () => 'blob:https://pact.example.com/kb',
      revokeObjectURL: () => undefined,
    })
    const workerClient = new WorkerTransportClient({
      mediaPool,
      workerFactory: () => mockWorker.worker,
    })
    const bridge = createWebBridge({
      worker: workerClient,
      mediaPool,
      webSession: createStubWebSession(),
      isStandalonePwa: () => false,
    })

    try {
      const initial = await bridge.getKeybindingsSettings!()
      expect(initial).toEqual({
        ok: true,
        value: {
          revision: 0,
          terminalShortcutPolicy: 'pact-first',
          overrides: {},
        },
      })

      const updated = await bridge.updateKeybindingsSettings!({
        expectedRevision: 0,
        terminalShortcutPolicy: 'terminal-first',
        overrides: { 'search.toggle': 'Mod+Alt+K' },
      })
      expect(updated).toEqual({
        ok: true,
        value: {
          revision: 1,
          terminalShortcutPolicy: 'terminal-first',
          overrides: { 'search.toggle': 'Mod+Alt+K' },
        },
      })

      // Stale expectedRevision returns CONFLICT.
      const conflict = await bridge.updateKeybindingsSettings!({
        expectedRevision: 0,
        terminalShortcutPolicy: 'pact-first',
      })
      expect(conflict).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      })

      // Invalid chords, Shift-only digit ranges, and invalid policy fail validation without corrupting localStorage.
      const badResults = await Promise.all(
        ['Control', 'Mod+', 'Bogus+K', 'Mod+1..9'].map((badChord) =>
          bridge.updateKeybindingsSettings!({
            expectedRevision: 1,
            overrides: { 'search.toggle': badChord },
          }),
        ),
      )
      for (const badRes of badResults) {
        expect(badRes).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      }
      const badRange = await bridge.updateKeybindingsSettings!({
        expectedRevision: 1,
        overrides: { 'session.selectByIndex': 'Shift+1..9' },
      })
      expect(badRange).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(await bridge.getKeybindingsSettings!()).toMatchObject({
        ok: true,
        value: { revision: 1, overrides: { 'search.toggle': 'Mod+Alt+K' } },
      })

      // Cross-tab StorageEvent notifies active subscribers cleanly.
      const received: unknown[] = []
      const unsub = bridge.onKeybindingsSettingsChanged!((next) => {
        received.push(next)
      })
      const nextRaw = JSON.stringify({
        formatVersion: 1,
        revision: 2,
        terminalShortcutPolicy: 'pact-first',
        overrides: { 'navigation.toggleSidebar': null },
      })
      localStorage.setItem('pact-web:keybindings', nextRaw)
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'pact-web:keybindings',
          newValue: nextRaw,
        }),
      )
      expect(received).toEqual([
        {
          revision: 2,
          terminalShortcutPolicy: 'pact-first',
          overrides: { 'navigation.toggleSidebar': null },
        },
      ])
      unsub()

      // Future formatVersion > 1 fails closed on write without overwriting localStorage.
      const futureRaw = JSON.stringify({ formatVersion: 2, revision: 9, future: true })
      localStorage.setItem('pact-web:keybindings', futureRaw)
      const unsupported = await bridge.updateKeybindingsSettings!({
        expectedRevision: 0,
        overrides: {},
      })
      expect(unsupported).toMatchObject({
        ok: false,
        error: { code: 'PERMISSION_DENIED' },
      })
      expect(localStorage.getItem('pact-web:keybindings')).toBe(futureRaw)

      // Oversized localStorage payload (> MAX_KEYBINDINGS_WEB_STORAGE_BYTES) also fails closed without clobbering storage.
      const oversizedRaw = JSON.stringify({
        formatVersion: 2,
        revision: 99,
        blob: 'x'.repeat(35_000),
      })
      localStorage.setItem('pact-web:keybindings', oversizedRaw)
      const oversizedWrite = await bridge.updateKeybindingsSettings!({
        expectedRevision: 0,
        overrides: {},
      })
      expect(oversizedWrite).toMatchObject({
        ok: false,
        error: { code: 'PERMISSION_DENIED' },
      })
      expect(localStorage.getItem('pact-web:keybindings')).toBe(oversizedRaw)
    } finally {
      workerClient.dispose()
      mediaPool.revokeAll()
    }
  })
})
