import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UtilityProcessStartOptions } from './utility-process/client'

const harness = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, { listener: Listener; once: boolean }[]>()
  const add = (event: string, listener: Listener, once: boolean): void => {
    const entries = listeners.get(event) ?? []
    entries.push({ listener, once })
    listeners.set(event, entries)
  }
  const app = {
    isPackaged: false,
    dock: undefined as { setIcon: (icon: unknown) => void } | undefined,
    getPreferredSystemLanguages: vi.fn<() => string[]>(() => ['en-US']),
    getPath: vi.fn<(name: string) => string>(() => '/tmp/pact-index-test-userdata'),
    setName: vi.fn<(name: string) => void>(),
    setAppUserModelId: vi.fn<(id: string) => void>(),
    requestSingleInstanceLock: vi.fn<(launch?: unknown) => boolean>(() => true),
    releaseSingleInstanceLock: vi.fn<() => void>(),
    whenReady: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    quit: vi.fn<() => void>(),
    exit: vi.fn<(code?: number) => void>(),
    on(event: string, listener: Listener) {
      add(event, listener, false)
      return app
    },
    once(event: string, listener: Listener) {
      add(event, listener, true)
      return app
    },
    emit(event: string, ...args: unknown[]): boolean {
      const entries = [...(listeners.get(event) ?? [])]
      for (const entry of entries) {
        if (entry.once)
          listeners.set(
            event,
            (listeners.get(event) ?? []).filter((item) => item !== entry),
          )
        entry.listener(...args)
      }
      return entries.length > 0
    },
    removeAllListeners(): void {
      listeners.clear()
    },
  }
  type StartCallbacks = Pick<UtilityProcessStartOptions, 'onExit' | 'onStartupFailed'>
  const dialog = {
    showMessageBox: vi.fn<() => Promise<{ response: number }>>(async () => ({ response: 0 })),
    showErrorBox: vi.fn<() => void>(),
  }
  const state = {
    requestQuit: Promise.withResolvers<boolean>(),
    shutdown: Promise.withResolvers<unknown>(),
    settlement: Promise.withResolvers<void>(),
    running: false,
    startOptions: undefined as StartCallbacks | undefined,
    databaseFile: ':memory:',
    diagnosticOptions: undefined as { exclusiveDirectory?: boolean } | undefined,
    localTelemetryEnabled: false,
  }
  const localTelemetry = {
    createMenuItems: vi.fn<() => unknown[]>(() => []),
    beginShutdown: vi.fn<() => void>(),
    waitForShutdown: vi.fn<() => Promise<void>>(async () => undefined),
    dispose: vi.fn<() => void>(),
  }
  const client = {
    start: vi.fn<(options: StartCallbacks) => void>((options) => {
      state.startOptions = options
    }),
    waitUntilReady: vi.fn<() => Promise<{ ok: true; value: { ready: true } }>>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    })),
    shutdown: vi.fn<() => Promise<unknown>>(() => state.shutdown.promise),
    settlement: vi.fn<() => Promise<void>>(() => state.settlement.promise),
    isRunning: vi.fn<() => boolean>(() => state.running),
    dispose: vi.fn<() => void>(),
  }
  const presence = {
    attachWindow: vi.fn<(...args: unknown[]) => void>(),
    show: vi.fn<() => void>(),
    start: vi.fn<() => void>(),
    requestQuit: vi.fn<() => Promise<boolean>>(() => state.requestQuit.promise),
    shutdownUnconfirmed: vi.fn<() => void>(),
    dispose: vi.fn<() => void>(),
    setLocale: vi.fn<(...args: unknown[]) => void>(),
    recoverStartup: vi.fn<() => Promise<boolean>>(async () => true),
  }
  const diagnostics = {
    identity: { appVersion: '0.1.0' },
    record: vi.fn<(event: unknown) => void>(),
    attachUtility: vi.fn<(child: unknown) => void>(),
    acceptUtility: vi.fn<() => boolean>(() => false),
    createMenuItem: vi.fn<() => void>(),
    close: vi.fn<() => Promise<void>>(async () => undefined),
  }
  const updates = {
    start: vi.fn<() => void>(),
    stop: vi.fn<() => void>(),
    dispose: vi.fn<() => void>(),
    openFromMenu: vi.fn<() => void>(),
  }
  const menu = {
    attachWindow: vi.fn<(...args: unknown[]) => void>(),
    setLocale: vi.fn<(...args: unknown[]) => void>(),
    dispose: vi.fn<() => void>(),
  }
  const appearance = {
    getWindowAppearance: vi.fn<() => object>(() => ({})),
    attachWindow: vi.fn<(...args: unknown[]) => void>(),
    refresh: vi.fn<() => Promise<{ ok: true; value: object }>>(async () => ({
      ok: true as const,
      value: {},
    })),
    dispose: vi.fn<() => void>(),
  }
  const locale = {
    getSnapshot: vi.fn<() => object>(() => ({
      requested: { preference: 'system', revision: 0 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 0 },
    })),
    getEffectiveLocale: vi.fn<() => 'en'>(() => 'en'),
    refresh: vi.fn<
      () => Promise<
        { ok: true; value: object } | { ok: false; error: { code: string; message: string } }
      >
    >(async () => ({
      ok: true as const,
      value: {},
    })),
    update: vi.fn<() => Promise<{ ok: true; value: object }>>(async () => ({
      ok: true as const,
      value: {},
    })),
    subscribe: vi.fn<() => () => void>(() => () => undefined),
    dispose: vi.fn<() => void>(),
  }
  return {
    app,
    dialog,
    state,
    client,
    presence,
    diagnostics,
    updates,
    menu,
    appearance,
    locale,
    localTelemetry,
  }
})

vi.mock('electron', () => ({
  app: harness.app,
  BrowserWindow: vi.fn<() => void>(),
  dialog: harness.dialog,
  nativeTheme: {},
  shell: {
    showItemInFolder: vi.fn<(path: string) => void>(),
    openExternal: vi.fn<() => Promise<void>>(),
  },
}))
vi.mock('@electron-toolkit/utils', () => ({
  optimizer: { watchWindowShortcuts: vi.fn<(window: unknown) => void>() },
}))
vi.mock('../../build/icon-mac.png?asset', () => ({ default: 'icon-mac.png' }))
vi.mock('./app-protocol', () => ({ registerAppProtocol: vi.fn<(dir: string) => void>() }))
vi.mock('./application-identity', () => ({
  resolveApplicationIdentity: () => ({ name: 'Pact Test', appId: 'dev.pact.test' }),
  resolveNativeApplicationIdentity: (identity: { name: string; appId: string }) => ({
    ...identity,
    appId: 'dev.pact.test.native',
  }),
}))
vi.mock('./product-identity', () => ({
  readProductIdentity: () => ({ productName: 'Pact Test' }),
}))
vi.mock('./modules', () => ({
  registerDesktopModules: vi.fn<() => () => void>(() => () => undefined),
}))
vi.mock('./modules/app-updates', () => ({
  ApplicationUpdates: function () {
    return harness.updates
  },
}))
vi.mock('./modules/appearance/controller', () => ({
  createAppearanceController: () => harness.appearance,
}))
vi.mock('./modules/locale/controller', () => ({
  createLocaleController: () => harness.locale,
}))
vi.mock('./modules/application-menu', () => ({
  ApplicationMenu: function () {
    return harness.menu
  },
}))
vi.mock('./modules/diagnostics', () => ({
  DiagnosticLogs: function (
    _dir: unknown,
    _trust: unknown,
    _utilityTraffic: unknown,
    _logTraffic: unknown,
    options?: { exclusiveDirectory?: boolean },
  ) {
    harness.state.diagnosticOptions = options
    return harness.diagnostics
  },
}))
vi.mock('./modules/local-telemetry/config', () => ({
  loadLocalTelemetryConfig: () =>
    harness.state.localTelemetryEnabled ? { enabled: true } : undefined,
}))
vi.mock('./modules/local-telemetry/controller', () => ({
  LocalTelemetryController: function () {
    return harness.localTelemetry
  },
}))
vi.mock('./modules/native-presence', () => ({
  developmentNativeInvocation: () => 'none',
  nativeLaunchData: () => undefined,
  NativePresence: function () {
    return harness.presence
  },
}))
vi.mock('./package-smoke', () => ({
  completePackagedSmoke: vi.fn<() => void>(),
  completePackagedProductionPathProbe: vi.fn<() => boolean>(() => false),
  configurePackageSmokeUserData: vi.fn<() => void>(),
  isPackageSmoke: vi.fn<() => boolean>(() => false),
  observePackagedPageLoad: vi.fn<() => void>(),
}))
vi.mock('./renderer-trust', () => ({ createRendererTrust: () => ({}) }))
vi.mock('./utility-process/client', () => ({
  createUtilityProcessClient: () => harness.client,
}))
vi.mock('./utility-process/runtime-paths', () => ({
  configureApplicationProfile: vi.fn<() => void>(),
  resolveRuntimePaths: () => ({
    databaseFile: harness.state.databaseFile,
    migrationsFolder: '/tmp/pact-index-test',
    workspaceStorageRoot: '/tmp/pact-index-test-ws',
  }),
}))
vi.mock('./window', () => ({ createMainWindow: vi.fn<() => object>(() => ({})) }))

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

async function boot(): Promise<void> {
  vi.resetModules()
  await import('./index.js')
  await vi.waitFor(() => {
    expect(harness.client.start).toHaveBeenCalledOnce()
    expect(harness.presence.start).toHaveBeenCalledOnce()
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  harness.app.isPackaged = false
  harness.app.removeAllListeners()
  harness.state.requestQuit = Promise.withResolvers<boolean>()
  harness.state.shutdown = Promise.withResolvers<unknown>()
  harness.state.settlement = Promise.withResolvers<void>()
  harness.state.running = false
  harness.state.startOptions = undefined
  harness.state.databaseFile = ':memory:'
  harness.state.diagnosticOptions = undefined
  harness.state.localTelemetryEnabled = false
})

afterEach(() => {
  harness.app.removeAllListeners()
})

describe('Main startup failure dialog', () => {
  it.each([
    ['missing-migration-history', 'This version of Pact can’t open your existing data.'],
    ['invalid-migration-history', 'This version of Pact can’t open your existing data.'],
    ['divergent-migration-history', 'This version of Pact can’t open your existing data.'],
    [
      'newer-migration-history',
      'This version of Pact can’t open your existing data. Try opening it with a newer version of Pact.',
    ],
  ])('shows the appropriate recovery message for %s', async (reason, message) => {
    await boot()
    harness.state.startOptions?.onStartupFailed?.({
      type: 'runtime.startup-failed.event',
      failureId: '00000000-0000-4000-8000-000000000000',
      stage: 'persistence',
      code: 'DATABASE_INCOMPATIBLE',
      reason,
      dataFilePath: ':memory:',
    })

    expect(harness.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message,
        detail: 'Your data is safe. Pact will quit without changing or clearing it.',
        buttons: ['Quit'],
      }),
    )
    await vi.waitFor(() => expect(harness.app.quit).toHaveBeenCalledOnce())
  })
})

describe('Main quit composition', () => {
  it('fences final quit on the physical settlement across onExit and repeated quit routes', async () => {
    await boot()
    const { app, client, presence, diagnostics, updates, state } = harness
    const first = { preventDefault: vi.fn<() => void>() }
    app.emit('before-quit', first)
    expect(first.preventDefault).toHaveBeenCalledOnce()
    state.requestQuit.resolve(true)
    await vi.waitFor(() => expect(client.shutdown).toHaveBeenCalledOnce())
    expect(updates.stop).toHaveBeenCalledOnce()
    state.running = false
    state.startOptions?.onExit?.()
    expect(client.settlement).toHaveBeenCalledOnce()
    await flush()
    expect(diagnostics.close).not.toHaveBeenCalled()
    expect(presence.dispose).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    state.shutdown.resolve({
      ok: false,
      error: { code: 'UNCERTAIN', message: 'Utility exit unconfirmed.' },
    })
    const second = { preventDefault: vi.fn<() => void>() }
    app.emit('before-quit', second)
    state.startOptions?.onExit?.()
    await flush()
    expect(second.preventDefault).toHaveBeenCalledOnce()
    expect(client.settlement).toHaveBeenCalledOnce()
    expect(diagnostics.close).not.toHaveBeenCalled()
    expect(presence.dispose).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    state.settlement.resolve()
    await vi.waitFor(() => expect(diagnostics.close).toHaveBeenCalledOnce())
    expect(presence.dispose).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
    expect(diagnostics.close.mock.invocationCallOrder[0]!).toBeLessThan(
      presence.dispose.mock.invocationCallOrder[0]!,
    )
    expect(presence.dispose.mock.invocationCallOrder[0]!).toBeLessThan(
      app.quit.mock.invocationCallOrder[0]!,
    )
    const third = { preventDefault: vi.fn<() => void>() }
    app.emit('before-quit', third)
    expect(third.preventDefault).not.toHaveBeenCalled()
  })

  it('fences final quit when shutdown completes with the child no longer running', async () => {
    await boot()
    const { app, client, presence, diagnostics, state } = harness
    app.emit('before-quit', { preventDefault: vi.fn<() => void>() })
    state.requestQuit.resolve(true)
    await vi.waitFor(() => expect(client.shutdown).toHaveBeenCalledOnce())
    state.running = false
    state.shutdown.resolve({ ok: true, value: { flushed: true } })
    await flush()
    expect(client.settlement).toHaveBeenCalledOnce()
    expect(diagnostics.close).not.toHaveBeenCalled()
    expect(presence.dispose).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    state.settlement.resolve()
    await vi.waitFor(() => expect(diagnostics.close).toHaveBeenCalledOnce())
    expect(presence.dispose).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('reports an unconfirmed shutdown and still fences the later onExit route', async () => {
    await boot()
    const { app, client, presence, diagnostics, state } = harness
    app.emit('before-quit', { preventDefault: vi.fn<() => void>() })
    state.requestQuit.resolve(true)
    await vi.waitFor(() => expect(client.shutdown).toHaveBeenCalledOnce())
    state.running = true
    state.shutdown.resolve({
      ok: false,
      error: { code: 'UNCERTAIN', message: 'Utility exit unconfirmed.' },
    })
    await vi.waitFor(() => expect(presence.shutdownUnconfirmed).toHaveBeenCalledOnce())
    expect(diagnostics.close).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    state.running = false
    state.startOptions?.onExit?.()
    expect(client.settlement).toHaveBeenCalledOnce()
    await flush()
    expect(diagnostics.close).not.toHaveBeenCalled()
    state.settlement.resolve()
    await vi.waitFor(() => expect(diagnostics.close).toHaveBeenCalledOnce())
    expect(presence.dispose).toHaveBeenCalledOnce()
    expect(app.quit).toHaveBeenCalledOnce()
  })

  it('runs no shutdown when the quit request is not accepted, and stops local telemetry immediately once quit is accepted', async () => {
    harness.state.localTelemetryEnabled = true
    await boot()
    const { app, client, presence, diagnostics, localTelemetry, state } = harness
    const event = { preventDefault: vi.fn<() => void>() }
    app.emit('before-quit', event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
    state.requestQuit.resolve(false)
    await flush()
    await flush()
    expect(client.shutdown).not.toHaveBeenCalled()
    expect(localTelemetry.beginShutdown).not.toHaveBeenCalled()
    expect(presence.shutdownUnconfirmed).not.toHaveBeenCalled()
    expect(diagnostics.close).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()

    // Now accept quit and confirm beginShutdown fires immediately even if Utility shutdown stays unconfirmed.
    state.requestQuit = Promise.withResolvers<boolean>()
    app.emit('before-quit', { preventDefault: vi.fn<() => void>() })
    state.requestQuit.resolve(true)
    await vi.waitFor(() => expect(localTelemetry.beginShutdown).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(client.shutdown).toHaveBeenCalledOnce())
    state.running = true
    state.shutdown.resolve({
      ok: false,
      error: { code: 'UNCERTAIN', message: 'Utility exit unconfirmed.' },
    })
    await vi.waitFor(() => expect(presence.shutdownUnconfirmed).toHaveBeenCalledOnce())
  })
})

describe('Main diagnostic directory exclusivity', () => {
  it.each([
    {
      name: 'disables exclusiveDirectory for :memory: databases',
      databaseFile: ':memory:',
      isPackaged: false,
      nodeEnv: 'test',
      e2eRoot: undefined,
      expected: false,
    },
    {
      name: 'disables exclusiveDirectory for unpackaged NODE_ENV=test profiles',
      databaseFile: '/tmp/pact-index-test/pact.sqlite',
      isPackaged: false,
      nodeEnv: 'test',
      e2eRoot: undefined,
      expected: false,
    },
    {
      name: 'enables exclusiveDirectory for packaged single-instance profiles',
      databaseFile: '/tmp/pact-index-test/pact.sqlite',
      isPackaged: true,
      nodeEnv: 'test',
      e2eRoot: undefined,
      expected: true,
    },
    {
      name: 'disables exclusiveDirectory when PACT_E2E_ROOT is set',
      databaseFile: '/tmp/pact-index-test/pact.sqlite',
      isPackaged: true,
      nodeEnv: 'production',
      e2eRoot: '/tmp/pact-e2e',
      expected: false,
    },
    {
      name: 'enables exclusiveDirectory for non-test development profiles',
      databaseFile: '/tmp/pact-index-test/pact.sqlite',
      isPackaged: false,
      nodeEnv: 'development',
      e2eRoot: undefined,
      expected: true,
    },
  ])('$name', async ({ databaseFile, isPackaged, nodeEnv, e2eRoot, expected }) => {
    const previousNodeEnv = process.env.NODE_ENV
    const previousE2eRoot = process.env.PACT_E2E_ROOT
    try {
      if (e2eRoot === undefined) delete process.env.PACT_E2E_ROOT
      else process.env.PACT_E2E_ROOT = e2eRoot
      process.env.NODE_ENV = nodeEnv
      harness.app.isPackaged = isPackaged
      harness.state.databaseFile = databaseFile
      await boot()
      expect(harness.state.diagnosticOptions).toEqual({ exclusiveDirectory: expected })
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = previousNodeEnv
      if (previousE2eRoot === undefined) delete process.env.PACT_E2E_ROOT
      else process.env.PACT_E2E_ROOT = previousE2eRoot
    }
  })
})
