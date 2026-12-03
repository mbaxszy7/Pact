import { ipcMain } from 'electron'

import { IPC_CHANNELS, workspaceSearchInputSchema } from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

export function registerSearchIpcHandlers(
  trust: RendererTrust,
  utilityClient: Pick<UtilityProcessClient, 'searchWorkspace'>,
): () => void {
  ipcMain.handle(IPC_CHANNELS.workspaceSearch, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = workspaceSearchInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace search request.' },
      }
    }
    return utilityClient.searchWorkspace(parsed.data)
  })

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.workspaceSearch)
  }
}
