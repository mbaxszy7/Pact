import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LocaleSettings, LocaleSnapshot, RpcResult } from '@pact/contracts'

import { IPC_CHANNELS } from '@pact/contracts'

import type {
  UtilityProcessClient,
  UtilityRequestPayload,
  UtilityTransportResult,
} from '../../utility-process/client.js'
import type { LocaleIpcTrust } from './ipc.js'

const ipcHarness = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  return {
    handlers,
    ipcMain: {
      handle: vi.fn<
        (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => void
      >((channel, handler) => {
        handlers.set(channel, handler)
      }),
      removeHandler: vi.fn<(channel: string) => void>((channel) => {
        handlers.delete(channel)
      }),
    },
  }
})

vi.mock('electron', () => ({
  ipcMain: ipcHarness.ipcMain,
}))

import { handleLocaleRequest } from '../../../utility/locale/handler.js'
import { createLocaleController, MAX_LOCALE_LISTENERS } from './controller.js'
import { registerLocaleIpcHandlers } from './ipc.js'

afterEach(() => {
  ipcHarness.handlers.clear()
  vi.clearAllMocks()
})

function localeResponse(result: RpcResult<LocaleSettings>): UtilityTransportResult {
  return {
    kind: 'response',
    response: {
      type: 'locale.response',
      requestId: randomUUID(),
      result,
    },
  }
}

function createFakeUtilityClient(
  handler: (payload: UtilityRequestPayload) => Promise<UtilityTransportResult>,
) {
  const exitListeners = new Set<() => void>()
  const recoveredListeners = new Set<() => void>()
  const client: Pick<
    UtilityProcessClient,
    'request' | 'subscribeUtilityExit' | 'subscribeUtilityRecovered'
  > = {
    request: async (payload) => handler(payload),
    subscribeUtilityExit: (listener) => {
      exitListeners.add(listener)
      return () => {
        exitListeners.delete(listener)
      }
    },
    subscribeUtilityRecovered: (listener) => {
      recoveredListeners.add(listener)
      return () => {
        recoveredListeners.delete(listener)
      }
    },
  }
  return {
    client,
    emitExit: () => {
      for (const listener of Array.from(exitListeners)) listener()
    },
    emitRecovered: () => {
      for (const listener of Array.from(recoveredListeners)) listener()
    },
    exitListenerCount: () => exitListeners.size,
    recoveredListenerCount: () => recoveredListeners.size,
  }
}

describe('LocaleController, IPC trust & Utility locale handler', () => {
  it('resolves strict OS primary language, respects PACT_TEST_SYSTEM_LOCALE only when unpackaged, and handles empty OS list', () => {
    const fake = createFakeUtilityClient(async () =>
      localeResponse({ ok: true, value: { preference: 'system', revision: 0 } }),
    )

    // Unpackaged honours PACT_TEST_SYSTEM_LOCALE.
    const unpackaged = createLocaleController(fake.client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
      env: { PACT_TEST_SYSTEM_LOCALE: 'zh-CN' },
    })
    expect(unpackaged.getEffectiveLocale()).toBe('zh-Hans')
    expect(unpackaged.getSnapshot().effective.systemLocale).toBe('zh-Hans')
    unpackaged.dispose()

    // Packaged strictly ignores PACT_TEST_SYSTEM_LOCALE and falls back to 'en' on empty preferred list.
    const packagedEmpty = createLocaleController(fake.client, {
      isPackaged: true,
      getPreferredSystemLanguages: () => [],
      env: { PACT_TEST_SYSTEM_LOCALE: 'zh-Hans' },
    })
    expect(packagedEmpty.getEffectiveLocale()).toBe('en')
    expect(packagedEmpty.getSnapshot().effective.systemLocale).toBe('en')
    packagedEmpty.dispose()

    // Secondary Chinese in OS list still resolves to 'en'.
    const secondaryZh = createLocaleController(fake.client, {
      isPackaged: true,
      getPreferredSystemLanguages: () => ['en-US', 'zh-Hans-CN'],
      env: {},
    })
    expect(secondaryZh.getEffectiveLocale()).toBe('en')
    secondaryZh.dispose()
  })

  it('rejects untrusted frames BEFORE parsing input, returns cached snapshot by default, and coalesces refresh reads', async () => {
    let getCalls = 0
    let resolveRead: ((result: UtilityTransportResult) => void) | undefined
    const fake = createFakeUtilityClient(async (payload) => {
      if (payload.type === 'locale.get.request') {
        getCalls += 1
        return new Promise<UtilityTransportResult>((resolve) => {
          resolveRead = resolve
        })
      }
      return localeResponse({ ok: true, value: { preference: 'zh-Hans', revision: 1 } })
    })

    const controller = createLocaleController(fake.client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
    })

    const sentPayloads: unknown[] = []
    const trustedWindow = {
      webContents: {
        send: (_channel: string, payload: unknown) => {
          sentPayloads.push(payload)
        },
      },
    }
    let trustShouldThrow = true
    const trust: LocaleIpcTrust = {
      assertTrustedMainFrame: () => {
        if (trustShouldThrow) throw new Error('Untrusted frame rejected')
      },
      trustedWindows: () => [trustedWindow],
    }

    const disposeIpc = registerLocaleIpcHandlers(trust, controller)

    const getHandler = ipcHarness.handlers.get(IPC_CHANNELS.localeGet)!
    const updateHandler = ipcHarness.handlers.get(IPC_CHANNELS.localeUpdate)!

    // Untrusted frame must fail BEFORE schema parsing even on malformed payload.
    await expect(getHandler({}, { invalid: true })).rejects.toThrow('Untrusted frame rejected')
    await expect(updateHandler({}, 'malformed')).rejects.toThrow('Untrusted frame rejected')
    expect(getCalls).toBe(0)

    trustShouldThrow = false

    // Default localeGet returns cached snapshot immediately without hitting Utility.
    const cached = await getHandler({})
    expect(cached).toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'system', revision: 0 },
        effective: { locale: 'en' },
        reconciliationRequired: false,
      },
    })
    expect(getCalls).toBe(0)

    // Parallel refresh: true calls share a single in-flight readback.
    const refreshA = getHandler({}, { refresh: true })
    const refreshB = getHandler({}, { refresh: true })
    expect(getCalls).toBe(1)
    resolveRead?.(localeResponse({ ok: true, value: { preference: 'zh-Hans', revision: 2 } }))
    const [resA, resB] = await Promise.all([refreshA, refreshB])
    expect(resA).toEqual(resB)
    expect(resA).toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'zh-Hans', revision: 2 },
        effective: { locale: 'zh-Hans', revision: 2 },
        reconciliationRequired: false,
      },
    })
    expect(sentPayloads).toHaveLength(1)

    // Invalid input from trusted frame returns structured VALIDATION error.
    await expect(
      updateHandler({}, { expectedRevision: -1, preference: 'fr' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', messageKey: 'locale.error.invalid' },
    })

    disposeIpc()
    expect(ipcHarness.handlers.size).toBe(0)
    controller.dispose()
    expect(fake.exitListenerCount()).toBe(0)
    expect(fake.recoveredListenerCount()).toBe(0)
  })

  it('locks writes on startup timeout, Utility exit, and UNCERTAIN reply until zero-write readback reconciles', async () => {
    let saved: LocaleSettings = { preference: 'zh-Hans', revision: 1 }
    let reads = 0
    let writes = 0
    let failNextRead = true
    let uncertainNextWrite = false

    const fake = createFakeUtilityClient(async (payload) => {
      if (payload.type === 'locale.get.request') {
        reads += 1
        if (failNextRead) {
          failNextRead = false
          return {
            kind: 'unknown-delivery',
            error: { code: 'TIMEOUT', message: 'Startup locale read timed out.' },
          }
        }
        return localeResponse({ ok: true, value: saved })
      }
      if (payload.type !== 'locale.update.request') {
        throw new Error(`Unexpected payload type: ${payload.type}`)
      }
      writes += 1
      if (uncertainNextWrite) {
        uncertainNextWrite = false
        return {
          kind: 'unknown-delivery',
          error: { code: 'TIMEOUT', message: 'Lost reply.' },
        }
      }
      saved = { preference: payload.input.preference, revision: saved.revision + 1 }
      return localeResponse({ ok: true, value: saved })
    })

    const controller = createLocaleController(fake.client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
    })
    const published: LocaleSnapshot[] = []
    controller.subscribe((snapshot) => published.push(snapshot))

    // Startup read timeout marks reconciliationRequired=true and blocks blind writes.
    await expect(controller.refresh()).resolves.toMatchObject({
      ok: false,
      error: { code: 'TIMEOUT' },
    })
    expect(controller.getSnapshot().reconciliationRequired).toBe(true)
    await expect(
      controller.update({ expectedRevision: 0, preference: 'zh-Hans' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN', messageKey: 'locale.error.uncertain' },
    })
    expect(writes).toBe(0)

    // Zero-write readback reconciles confirmed zh-Hans and unlocks writes.
    await expect(controller.refresh()).resolves.toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'zh-Hans', revision: 1 },
        effective: { locale: 'zh-Hans', revision: 1 },
        reconciliationRequired: false,
      },
    })

    // Lost-reply UNCERTAIN locks writes until reconciled.
    uncertainNextWrite = true
    await expect(
      controller.update({ expectedRevision: 1, preference: 'en' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN', messageKey: 'locale.error.uncertain' },
    })
    expect(controller.getSnapshot().reconciliationRequired).toBe(true)
    expect(controller.getEffectiveLocale()).toBe('zh-Hans')
    await expect(
      controller.update({ expectedRevision: 1, preference: 'en' }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'UNCERTAIN' },
    })
    expect(writes).toBe(1)

    // Utility exit keeps cached zh-Hans intact with writes locked; recovery triggers 1 readback to unlock.
    fake.emitExit()
    expect(controller.getEffectiveLocale()).toBe('zh-Hans')
    expect(controller.getSnapshot().reconciliationRequired).toBe(true)
    const readsBeforeRecovery = reads
    fake.emitRecovered()
    await vi.waitFor(() => expect(controller.getSnapshot().reconciliationRequired).toBe(false))
    expect(reads).toBe(readsBeforeRecovery + 1)

    // Subsequent update succeeds.
    await expect(
      controller.update({ expectedRevision: 1, preference: 'en' }),
    ).resolves.toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'en', revision: 2 },
        effective: { locale: 'en', revision: 2 },
        reconciliationRequired: false,
      },
    })
    expect(published.at(-1)?.effective.locale).toBe('en')
    controller.dispose()
  })

  it('enforces the <= 16 Main listener cap and validates Utility handleLocaleRequest CAS conflicts', () => {
    const fake = createFakeUtilityClient(async () =>
      localeResponse({ ok: true, value: { preference: 'system', revision: 0 } }),
    )
    const controller = createLocaleController(fake.client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
    })

    const unsubs: (() => void)[] = []
    for (let i = 0; i < MAX_LOCALE_LISTENERS; i += 1) {
      unsubs.push(controller.subscribe(() => undefined))
    }
    expect(() => controller.subscribe(() => undefined)).toThrow(/listener limit/iu)
    unsubs.pop()?.()
    expect(() => controller.subscribe(() => undefined)).not.toThrow()
    controller.dispose()

    const mockRepo = {
      get: () => ({ preference: 'zh-Hans' as const, revision: 3 }),
      update: () => ({ status: 'conflict' as const, currentRevision: 3 }),
    }
    expect(
      handleLocaleRequest(mockRepo, {
        type: 'locale.get.request',
        requestId: randomUUID(),
      }),
    ).toEqual({ ok: true, value: { preference: 'zh-Hans', revision: 3 } })
    expect(
      handleLocaleRequest(mockRepo, {
        type: 'locale.update.request',
        requestId: randomUUID(),
        input: { expectedRevision: 2, preference: 'en' },
      }),
    ).toEqual({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'Language settings changed elsewhere (revision 3). Try again.',
        messageKey: 'locale.error.conflict',
        messageParams: { revision: '3' },
      },
    })
  })
})
