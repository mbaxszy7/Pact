import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LocaleSettings, RpcResult } from '@pact/contracts'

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
): Pick<UtilityProcessClient, 'request'> {
  return {
    request: async (payload) => handler(payload),
  }
}

describe('LocaleController, IPC trust & Utility locale handler', () => {
  it('resolves strict OS primary language, respects PACT_TEST_SYSTEM_LOCALE only when unpackaged, and handles empty OS list', () => {
    const client = createFakeUtilityClient(async () =>
      localeResponse({ ok: true, value: { preference: 'system', revision: 0 } }),
    )

    const unpackaged = createLocaleController(client, {
      isPackaged: false,
      getPreferredSystemLanguages: () => ['en-US'],
      env: { PACT_TEST_SYSTEM_LOCALE: 'zh-CN' },
    })
    expect(unpackaged.getEffectiveLocale()).toBe('zh-Hans')
    expect(unpackaged.getSnapshot().effective.systemLocale).toBe('zh-Hans')
    unpackaged.dispose()

    const packagedEmpty = createLocaleController(client, {
      isPackaged: true,
      getPreferredSystemLanguages: () => [],
      env: { PACT_TEST_SYSTEM_LOCALE: 'zh-Hans' },
    })
    expect(packagedEmpty.getEffectiveLocale()).toBe('en')
    packagedEmpty.dispose()

    const secondaryZh = createLocaleController(client, {
      isPackaged: true,
      getPreferredSystemLanguages: () => ['en-US', 'zh-Hans-CN'],
      env: {},
    })
    expect(secondaryZh.getEffectiveLocale()).toBe('en')
    secondaryZh.dispose()
  })

  it('rejects untrusted frames BEFORE parsing input, updates last-write-wins, and broadcasts changes', async () => {
    let saved: LocaleSettings = { preference: 'system', revision: 0 }
    const client = createFakeUtilityClient(async (payload) => {
      if (payload.type === 'locale.get.request') {
        return localeResponse({ ok: true, value: saved })
      }
      if (payload.type === 'locale.update.request') {
        saved = { preference: payload.input.preference, revision: saved.revision + 1 }
        return localeResponse({ ok: true, value: saved })
      }
      throw new Error(`Unexpected payload: ${payload.type}`)
    })

    const controller = createLocaleController(client, {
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

    expect(() => getHandler({})).toThrow('Untrusted frame rejected')
    await expect(updateHandler({}, 'malformed')).rejects.toThrow('Untrusted frame rejected')

    trustShouldThrow = false

    expect(getHandler({})).toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'system', revision: 0 },
        effective: { locale: 'en' },
      },
    })

    await expect(updateHandler({}, { preference: 'zh-Hans' })).resolves.toMatchObject({
      ok: true,
      value: {
        requested: { preference: 'zh-Hans', revision: 1 },
        effective: { locale: 'zh-Hans', revision: 1 },
      },
    })
    expect(sentPayloads).toHaveLength(1)

    await expect(updateHandler({}, { preference: 'fr' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })

    disposeIpc()
    expect(ipcHarness.handlers.size).toBe(0)
    controller.dispose()
  })

  it('enforces the <= 16 Main listener cap and validates Utility handleLocaleRequest', () => {
    const client = createFakeUtilityClient(async () =>
      localeResponse({ ok: true, value: { preference: 'system', revision: 0 } }),
    )
    const controller = createLocaleController(client, {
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
      update: () => ({ preference: 'en' as const, revision: 4 }),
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
        input: { preference: 'en' },
      }),
    ).toEqual({ ok: true, value: { preference: 'en', revision: 4 } })
  })
})
