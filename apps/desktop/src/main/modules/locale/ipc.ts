import { ipcMain } from 'electron'

import {
  IPC_CHANNELS,
  localeGetInputSchema,
  localeSnapshotSchema,
  localeUpdateInputSchema,
  type LocaleSnapshot,
  type LocaleUpdateInput,
  type RpcResult,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { LocaleController } from './controller'

function validateLocaleOutput(result: RpcResult<LocaleSnapshot>): RpcResult<LocaleSnapshot> {
  if (!result.ok) return result
  return { ok: true, value: localeSnapshotSchema.parse(result.value) }
}

function invalidLocaleInput(message: string): RpcResult<LocaleSnapshot> {
  return {
    ok: false,
    error: {
      code: 'VALIDATION',
      message,
      messageKey: 'locale.error.invalid',
    },
  }
}

export interface LocaleIpcTrust {
  assertTrustedMainFrame: RendererTrust['assertTrustedMainFrame']
  trustedWindows(): Iterable<{ webContents: { send(channel: string, payload: unknown): void } }>
}

export function registerLocaleIpcHandlers(
  trust: LocaleIpcTrust,
  locale: LocaleController,
): () => void {
  ipcMain.handle(
    IPC_CHANNELS.localeGet,
    async (event, rawInput?: unknown): Promise<RpcResult<LocaleSnapshot>> => {
      trust.assertTrustedMainFrame(event)
      if (rawInput === undefined) {
        return validateLocaleOutput({ ok: true, value: locale.getSnapshot() })
      }
      const input = localeGetInputSchema.safeParse(rawInput)
      if (!input.success) return invalidLocaleInput('Language read request is invalid.')
      if (input.data.refresh === true) {
        return validateLocaleOutput(await locale.refresh())
      }
      return validateLocaleOutput({ ok: true, value: locale.getSnapshot() })
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.localeUpdate,
    async (event, rawInput: unknown): Promise<RpcResult<LocaleSnapshot>> => {
      trust.assertTrustedMainFrame(event)
      const input = localeUpdateInputSchema.safeParse(rawInput)
      if (!input.success) return invalidLocaleInput('Language update is invalid.')
      return validateLocaleOutput(await locale.update(input.data satisfies LocaleUpdateInput))
    },
  )

  const unsubscribeLocale = locale.subscribe((snapshot) => {
    const payload = localeSnapshotSchema.parse(snapshot)
    for (const window of trust.trustedWindows()) {
      window.webContents.send(IPC_CHANNELS.localeChanged, payload)
    }
  })

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.localeGet)
    ipcMain.removeHandler(IPC_CHANNELS.localeUpdate)
    unsubscribeLocale()
  }
}
