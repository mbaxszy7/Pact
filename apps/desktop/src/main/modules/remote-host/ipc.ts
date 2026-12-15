import { ipcMain } from 'electron'

import type { RemoteControlStatus, RemoteHostCatalogSnapshot, RpcResult } from '@pact/contracts'

import {
  IPC_CHANNELS,
  remoteControlActivateHostInputSchema,
  remoteControlDeviceIdInputSchema,
  remoteControlHostEnabledInputSchema,
  remoteControlPairWithHostInputSchema,
  remoteControlSasConfirmInputSchema,
  remoteControlSidebarOrderInputSchema,
  remoteControlStatusSchema,
  remoteControlTerminalAccessInputSchema,
  remoteHostCatalogEventSchema,
  remoteHostCatalogSnapshotSchema,
  remoteRelaySettingsInputSchema,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { ActiveHostRouter } from '../remote-client/active-host-router'
import type { RemoteHostService } from './remote-host-service'

function validateStatusOutput(
  result: RpcResult<RemoteControlStatus>,
): RpcResult<RemoteControlStatus> {
  if (!result.ok) return result
  return { ok: true, value: remoteControlStatusSchema.parse(result.value) }
}

function invalidInput(message: string): RpcResult<RemoteControlStatus> {
  return { ok: false, error: { code: 'VALIDATION', message } }
}

export function registerRemoteControlIpcHandlers(
  trust: RendererTrust,
  service: RemoteHostService,
  router?: ActiveHostRouter,
): () => void {
  ipcMain.handle(IPC_CHANNELS.remoteControlGetStatus, (event) => {
    trust.assertTrustedMainFrame(event)
    return validateStatusOutput({ ok: true, value: service.getStatus() })
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlSaveRelay, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteRelaySettingsInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return invalidInput(parsed.error.issues[0]?.message ?? 'Invalid relay server settings.')
    }
    return validateStatusOutput(await service.saveRelaySettings(parsed.data))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlClearRelay, (event) => {
    trust.assertTrustedMainFrame(event)
    return validateStatusOutput(service.clearRelaySettings())
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlSetHostEnabled, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlHostEnabledInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid host toggle input.')
    return validateStatusOutput(service.setHostEnabled(parsed.data.enabled))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlSetTerminalAccess, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlTerminalAccessInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid remote terminal access mode.')
    return validateStatusOutput(service.setTerminalAccess(parsed.data.access))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlStartPairing, async (event) => {
    trust.assertTrustedMainFrame(event)
    return validateStatusOutput(await service.startPairing())
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlCancelPairing, (event) => {
    trust.assertTrustedMainFrame(event)
    return validateStatusOutput(service.cancelPairing())
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlConfirmPairingSas, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlSasConfirmInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid security verification code.')
    return validateStatusOutput(service.confirmPairingSas(parsed.data.sasCode))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlDisconnectClient, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlDeviceIdInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid device ID.')
    return validateStatusOutput(service.disconnectClient(parsed.data.deviceId))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlRevokeClient, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlDeviceIdInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid device ID.')
    return validateStatusOutput(service.revokeClient(parsed.data.deviceId))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlPairWithHost, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlPairWithHostInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Enter a valid pairing code in XXXX-NNNNNN format.')
    return validateStatusOutput(service.pairWithHost(parsed.data.code))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlCancelClientPairing, (event) => {
    trust.assertTrustedMainFrame(event)
    return validateStatusOutput(service.cancelClientPairing())
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlDisconnectHost, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlDeviceIdInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid remote host ID.')
    return validateStatusOutput(await service.disconnectHost(parsed.data.deviceId))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlRemoveHost, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlDeviceIdInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid remote host ID.')
    return validateStatusOutput(await service.removeHost(parsed.data.deviceId))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlActivateHost, async (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlActivateHostInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid remote host target.')
    return validateStatusOutput(await service.activateHost(parsed.data.hostId))
  })

  ipcMain.handle(IPC_CHANNELS.remoteControlSetSidebarOrder, (event, rawInput: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = remoteControlSidebarOrderInputSchema.safeParse(rawInput)
    if (!parsed.success) return invalidInput('Invalid sidebar order list.')
    return validateStatusOutput(service.setSidebarPeerOrder(parsed.data.order))
  })

  ipcMain.handle(
    IPC_CHANNELS.remoteControlReadHostCatalog,
    async (event, rawInput: unknown): Promise<RpcResult<RemoteHostCatalogSnapshot>> => {
      trust.assertTrustedMainFrame(event)
      const parsed = remoteControlDeviceIdInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        return { ok: false, error: { code: 'VALIDATION', message: 'Invalid remote host ID.' } }
      }
      if (!router) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote router is unavailable.' },
        }
      }
      const res = await router.readRemoteHostCatalog(parsed.data.deviceId)
      if (!res.ok) return res
      return { ok: true, value: remoteHostCatalogSnapshotSchema.parse(res.value) }
    },
  )

  const unsubscribe = service.subscribe((status) => {
    const payload = remoteControlStatusSchema.parse(status)
    for (const window of trust.trustedWindows()) {
      window.webContents.send(IPC_CHANNELS.remoteControlChanged, payload)
    }
  })

  const unsubscribeHostCatalog =
    router?.subscribeRemoteHostCatalog((catalogEvent) => {
      const payload = remoteHostCatalogEventSchema.parse(catalogEvent)
      for (const window of trust.trustedWindows()) {
        window.webContents.send(IPC_CHANNELS.remoteHostCatalogChanged, payload)
      }
    }) ?? (() => undefined)

  return () => {
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlGetStatus)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlSaveRelay)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlClearRelay)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlSetHostEnabled)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlSetTerminalAccess)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlStartPairing)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlCancelPairing)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlConfirmPairingSas)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlDisconnectClient)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlRevokeClient)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlPairWithHost)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlCancelClientPairing)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlDisconnectHost)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlRemoveHost)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlActivateHost)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlSetSidebarOrder)
    ipcMain.removeHandler(IPC_CHANNELS.remoteControlReadHostCatalog)
    unsubscribe()
    unsubscribeHostCatalog()
  }
}
