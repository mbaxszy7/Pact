import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'

import * as code from '@pact/contracts'
import { IPC_CHANNELS } from '@pact/contracts/channels'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'

const denied = {
  ok: false,
  error: { code: 'PERMISSION_DENIED', message: 'Server controls require the local host.' },
} as const
const stale = {
  ok: false,
  error: { code: 'CONFLICT', message: 'The workspace or window changed.' },
} as const

export function registerCodeIntelligenceIpc(
  trust: RendererTrust,
  client: UtilityProcessClient,
  local: UtilityProcessClient,
  remote: () => boolean,
  epoch: () => number,
  connection: () => string | undefined,
) {
  const channels: string[] = []
  const owners = new Map<number, Entry>()
  function track(sender: WebContents) {
    const id = sender.id
    const caller = { ownerKey: 'local', connectionId: String(id), remoteRestricted: false }
    const leases = new Set<string>()
    const generation = epoch()
    const navigate = (
      details: Electron.WebContentsDidStartNavigationEventParams,
      _url: string,
      inPlace: boolean,
      mainFrame: boolean,
    ) => {
      if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) release()
    }
    const release = () => {
      if (owners.get(id) !== entry) return
      owners.delete(id)
      sender.off('destroyed', release)
      sender.off('render-process-gone', release)
      sender.off('did-start-navigation', navigate)
      void local.releaseCodeIntelligenceOwner?.(caller).catch(() => undefined)
      // A remote connection can outlive the document. Release just this window's leases.
      if (remote() && entry.connectionId !== undefined && entry.connectionId === connection())
        for (const leaseId of leases)
          void client.releaseCodeIntelligence?.({ leaseId }, caller).catch(() => undefined)
      leases.clear()
    }
    const entry = { caller, leases, release, generation, connectionId: connection() }
    owners.set(id, entry)
    sender.once('destroyed', release)
    sender.once('render-process-gone', release)
    sender.on('did-start-navigation', navigate)
    return entry
  }
  type Entry = {
    caller: code.CodeIntelligenceOwner
    leases: Set<string>
    release: () => void
    generation: number
    connectionId: string | undefined
  }
  function bind<T>(
    channel: string,
    schema: { safeParse(raw: unknown): { success: true; data: T } | { success: false } },
    run: (input: T, owner: Entry, sender: WebContents) => Promise<unknown> | undefined,
  ) {
    channels.push(channel)
    ipcMain.handle(channel, async (event, raw: unknown) => {
      trust.assertTrustedMainFrame(event)
      const parsed = schema.safeParse(raw)
      if (!parsed.success)
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid code intelligence input.' },
        }
      const sender = event.sender
      const id = sender.id
      const existing = owners.get(id)
      if (existing && existing.generation !== epoch()) existing.release()
      const owner = owners.get(id) ?? track(sender)
      const conn = connection()
      if (owner.connectionId !== conn) {
        owner.leases.clear()
        owner.connectionId = conn
      }
      // Remote windows share a peer connection, but never a document's grants.
      if (
        remote() &&
        typeof parsed.data === 'object' &&
        parsed.data &&
        'leaseId' in parsed.data &&
        typeof parsed.data.leaseId === 'string' &&
        !owner.leases.has(parsed.data.leaseId)
      )
        return stale
      const result = await run(parsed.data, owner, sender)
      if (owners.get(id) !== owner || owner.generation !== epoch()) return stale
      return (
        result ?? {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Code intelligence unavailable.' },
        }
      )
    })
  }
  bind(
    IPC_CHANNELS.attachCodeIntelligence,
    code.attachCodeIntelligenceInputSchema,
    async (input, owner, sender) => {
      const wasRemote = remote()
      if (wasRemote && connection() === undefined) return stale
      const result = await client.attachCodeIntelligence?.(input, owner.caller)
      const conn = connection()
      if (wasRemote && result?.ok) {
        const leaseId = result.value.leaseId
        if (
          owner.generation !== epoch() ||
          sender.isDestroyed() ||
          owners.get(sender.id) !== owner
        ) {
          if (remote() && conn !== undefined)
            void client.releaseCodeIntelligence?.({ leaseId }, owner.caller).catch(() => undefined)
          return stale
        }
        if (!remote() || conn === undefined) return stale
        if (owner.connectionId !== conn) owner.leases.clear()
        owner.connectionId = conn
        owner.leases.add(leaseId)
      }
      return result
    },
  )
  bind(
    IPC_CHANNELS.releaseCodeIntelligence,
    code.releaseCodeIntelligenceInputSchema,
    async (input, owner) => {
      const result = await client.releaseCodeIntelligence?.(input, owner.caller)
      if (result?.ok) owner.leases.delete(input.leaseId)
      return result
    },
  )
  bind(
    IPC_CHANNELS.selectCodeIntelligenceExecutable,
    code.selectCodeIntelligenceExecutableInputSchema,
    async (_input, _owner, sender) => {
      if (remote()) return denied
      const win = BrowserWindow.fromWebContents(sender)
      if (!win) return stale
      // Use the platform-localized open-file dialog.
      const { canceled, filePaths } = await dialog.showOpenDialog(win, { properties: ['openFile'] })
      return { ok: true, value: { path: canceled ? null : (filePaths[0] ?? null) } }
    },
  )
  bind(
    IPC_CHANNELS.getCodeIntelligenceStatus,
    code.getCodeIntelligenceStatusInputSchema,
    (input, owner) => client.getCodeIntelligenceStatus?.(input, owner.caller),
  )
  bind(
    IPC_CHANNELS.reprobeCodeIntelligenceServer,
    code.reprobeCodeIntelligenceServerInputSchema,
    async (input, owner) => {
      if (remote() && (input.refreshPath || input.restart || input.testHandshake)) return denied
      return client.reprobeCodeIntelligenceServer?.(input, owner.caller)
    },
  )
  bind(
    IPC_CHANNELS.configureCodeIntelligenceServer,
    code.configureCodeIntelligenceServerInputSchema,
    (input, owner) =>
      remote()
        ? Promise.resolve(denied)
        : client.configureCodeIntelligenceServer?.(input, owner.caller),
  )
  bind(
    IPC_CHANNELS.syncCodeIntelligenceDocuments,
    code.syncCodeIntelligenceDocumentsInputSchema,
    (input, owner) => client.syncCodeIntelligenceDocuments?.(input, owner.caller),
  )
  bind(IPC_CHANNELS.queryCodeLocations, code.queryCodeLocationsInputSchema, (input, owner) =>
    client.queryCodeLocations?.(input, owner.caller),
  )
  bind(IPC_CHANNELS.readCodeHover, code.readCodeHoverInputSchema, (input, owner) =>
    client.readCodeHover?.(input, owner.caller),
  )
  bind(IPC_CHANNELS.readCodeSymbols, code.readCodeSymbolsInputSchema, (input, owner) =>
    client.readCodeSymbols?.(input, owner.caller),
  )
  bind(IPC_CHANNELS.searchWorkspaceText, code.searchWorkspaceTextInputSchema, (input, owner) =>
    client.searchWorkspaceText?.(input, owner.caller),
  )
  bind(IPC_CHANNELS.readCodeTarget, code.readCodeTargetInputSchema, (input, owner) =>
    client.readCodeTarget?.(input, owner.caller),
  )
  bind(
    IPC_CHANNELS.cancelCodeIntelligenceRequest,
    code.cancelCodeIntelligenceRequestInputSchema,
    (input, owner) => client.cancelCodeIntelligenceRequest?.(input, owner.caller),
  )

  const unsubscribe = client.subscribeCodeIntelligenceChanged?.((event) => {
    for (const win of trust.trustedWindows())
      win.webContents.send(IPC_CHANNELS.codeIntelligenceChanged, event)
  })
  function reset() {
    for (const entry of owners.values()) entry.release()
  }
  return {
    reset,
    dispose: () => {
      for (const channel of channels) ipcMain.removeHandler(channel)
      unsubscribe?.()
      reset()
    },
  }
}
