import { ipcMain } from 'electron'

import {
  IPC_CHANNELS,
  keybindingsSettingsSchema,
  keybindingsSettingsUpdateSchema,
  type KeybindingsSettings,
  type RpcResult,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

export function registerKeybindingsIpcHandlers(
  trust: RendererTrust,
  utilityClient: Pick<UtilityProcessClient, 'getKeybindingsSettings' | 'updateKeybindingsSettings'>,
): () => void {
  ipcMain.handle(
    IPC_CHANNELS.keybindingsGet,
    async (event): Promise<RpcResult<KeybindingsSettings>> => {
      trust.assertTrustedMainFrame(event)
      const result = await utilityClient.getKeybindingsSettings()
      return result.ok ? { ok: true, value: keybindingsSettingsSchema.parse(result.value) } : result
    },
  )

  ipcMain.handle(
    IPC_CHANNELS.keybindingsUpdate,
    async (event, raw: unknown): Promise<RpcResult<KeybindingsSettings>> => {
      trust.assertTrustedMainFrame(event)
      const input = keybindingsSettingsUpdateSchema.safeParse(raw)
      if (!input.success) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid keyboard shortcut settings.' },
        }
      }
      const result = await utilityClient.updateKeybindingsSettings(input.data)
      if (!result.ok) return result

      const value = keybindingsSettingsSchema.parse(result.value)
      for (const window of trust.trustedWindows()) {
        try {
          window.webContents.send(IPC_CHANNELS.keybindingsChanged, value)
        } catch {
          // A closing window cannot undo a committed update or block other subscribers.
        }
      }
      return { ok: true, value }
    },
  )

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.keybindingsGet)
    ipcMain.removeHandler(IPC_CHANNELS.keybindingsUpdate)
  }
}
