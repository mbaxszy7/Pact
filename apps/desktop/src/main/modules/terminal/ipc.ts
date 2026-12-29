import { ipcMain, MessageChannelMain, type MessagePortMain } from 'electron'

import {
  IPC_CHANNELS,
  MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL,
  MAX_TOTAL_TERMINAL_SUBSCRIPTIONS,
  projectScriptDeleteInputSchema,
  projectScriptDeleteResultSchema,
  projectScriptPackageJsonPreviewInputSchema,
  projectScriptPackageJsonPreviewResultSchema,
  projectScriptReorderInputSchema,
  projectScriptRunInputSchema,
  projectScriptRunResultSchema,
  projectScriptSaveInputSchema,
  projectScriptSchema,
  projectScriptsListInputSchema,
  projectScriptsListResultSchema,
  remoteTerminalCapabilitiesSchema,
  rpcResultSchema,
  terminalClaimControlInputSchema,
  terminalClaimControlResultSchema,
  terminalCloseInputSchema,
  terminalCloseResultSchema,
  terminalCreateInputSchema,
  terminalLastExitNoticeResultSchema,
  terminalListInputSchema,
  terminalListResultSchema,
  terminalPortGrantSchema,
  terminalPortRevokedNoticeSchema,
  terminalReleaseProjectViewsInputSchema,
  terminalReleaseProjectViewsResultSchema,
  terminalRemoteViewInputSchema,
  terminalRemoteViewResultSchema,
  terminalResizeInputSchema,
  terminalResizeResultSchema,
  terminalSnapshotInputSchema,
  terminalSnapshotResultSchema,
  terminalStateEventSchema,
  terminalSubscribeInputSchema,
  terminalSubscribeResultSchema,
  terminalSummarySchema,
  terminalTailReadInputSchema,
  terminalTailReadResultSchema,
  terminalUnsubscribeInputSchema,
  terminalUnsubscribeResultSchema,
  terminalWriteInputSchema,
  terminalWriteResultSchema,
} from '@pact/contracts'

import type { RendererTrust } from '../../renderer-trust'
import type { UtilityProcessClient } from '../../utility-process/client'
import type { NativeLastExitNoticeStore } from '../native-last-exit-notice'
import type { WorkspaceRpcClient } from '../remote-client/workspace-rpc-client'

interface TerminalSubscriptionEntry {
  subscriptionId: string
  terminalId: string
  projectId: string
  webContentsId: number
  webContents: Electron.WebContents
}

interface PendingSubscriptionEntry {
  subscriptionId: string
  terminalId: string
  projectId: string
  webContentsId: number
  webContents: Electron.WebContents
  cancelled: boolean
  cancelRendererRetained: boolean
}

interface RevokedNavigationSubscription {
  subscriptionId: string
  terminalId: string
  projectId: string
}

interface DocumentLifecycleState {
  webContentsId: number
  webContents: Electron.WebContents
  navigating: boolean
  revokedDuringNavigation: RevokedNavigationSubscription[]
  dispose: () => void
}

export interface TerminalIpcOptions {
  readonly createChannel?: () => { port1: MessagePortMain; port2: MessagePortMain }
  readonly workspaceClient?: WorkspaceRpcClient | undefined
  readonly isRemoteActive?: (() => boolean) | undefined
}

const invalidRequest = (message: string) => ({
  ok: false as const,
  error: { code: 'VALIDATION' as const, message },
})

function closePortQuietly(port: MessagePortMain): void {
  try {
    port.close()
  } catch {
    // Ignore already-closed port.
  }
}

/**
 * Registers IPC handlers and Renderer event forwarders for integrated Terminal panes,
 * bound strictly to trusted, live subscribed Renderer frames.
 *
 * Control plane (`list`, `create`, `subscribe`, `unsubscribe`, `write`, `resize`, `close`,
 * `readSnapshot`, `state`) remains on named IPC with `RendererTrust`. High-frequency
 * `output` and `ack` traffic bypasses Main via a per-subscription Utility <-> Preload
 * `MessageChannelMain` brokered here only after Utility confirms attach, with zero Main
 * data listeners and immediate document-lifecycle revocation.
 */
export function registerTerminalIpcHandlers(
  trust: RendererTrust,
  utilityClient: UtilityProcessClient,
  lastExitNotice: NativeLastExitNoticeStore,
  options?: TerminalIpcOptions,
): () => void {
  const createChannel = options?.createChannel ?? (() => new MessageChannelMain())
  const isRemoteActive = (): boolean => Boolean(options?.isRemoteActive?.())
  const remoteClient = (): WorkspaceRpcClient | undefined => options?.workspaceClient
  const remoteForbidden = {
    ok: false as const,
    error: {
      code: 'PERMISSION_DENIED' as const,
      message: 'This action is only available on the local computer.',
    },
  }
  const bySubscriptionId = new Map<string, TerminalSubscriptionEntry>()
  const pendingSubscribes = new Map<string, PendingSubscriptionEntry>()
  const subscriptionIdsByTerminal = new Map<string, Set<string>>()
  const subscriptionIdsByWebContents = new Map<number, Set<string>>()
  const documentStates = new Map<number, DocumentLifecycleState>()

  const isWebContentsTrusted = (webContents: Electron.WebContents): boolean => {
    if (webContents.isDestroyed() || webContents.isCrashed()) return false
    for (const window of trust.trustedWindows()) {
      if (window.webContents === webContents) return true
    }
    return false
  }

  const sendPortRevokedNotice = (
    webContents: Electron.WebContents,
    notice: {
      subscriptionId: string
      terminalId: string
      reason: 'stalled' | 'worker_fault' | 'navigation_aborted' | 'utility_exited' | 'closed'
    },
  ): void => {
    if (!isWebContentsTrusted(webContents)) return
    try {
      webContents.send(
        IPC_CHANNELS.terminalPortRevoked,
        terminalPortRevokedNoticeSchema.parse(notice),
      )
    } catch {
      // Ignore late sends to closing frames.
    }
  }

  const sendResyncStateEvent = (
    webContents: Electron.WebContents,
    payload: {
      terminalId: string
      projectId: string
      subscriptionId?: string
      reason: 'stalled' | 'worker_fault' | 'navigation_aborted'
    },
  ): void => {
    if (!isWebContentsTrusted(webContents)) return
    try {
      webContents.send(
        IPC_CHANNELS.terminalState,
        terminalStateEventSchema.parse({ kind: 'resync', ...payload }),
      )
    } catch {
      // Ignore late sends to closing frames.
    }
  }

  const countTotalForTerminal = (terminalId: string): number => {
    let count = subscriptionIdsByTerminal.get(terminalId)?.size ?? 0
    // All unsettled pending transfers consume capacity until Utility settles them.
    for (const pending of pendingSubscribes.values()) {
      if (pending.terminalId === terminalId) count += 1
    }
    return count
  }

  const countTotalSubscriptions = (): number => bySubscriptionId.size + pendingSubscribes.size

  const cancelPendingFor = (
    predicate: (entry: PendingSubscriptionEntry) => boolean,
    rendererRetained = false,
  ): void => {
    for (const pending of pendingSubscribes.values()) {
      if (predicate(pending)) {
        pending.cancelled = true
        if (!rendererRetained) pending.cancelRendererRetained = false
      }
    }
  }

  const removeSubscription = (
    subscriptionId: string,
    removeOptions?: {
      rendererRetained?: boolean
      skipUtilityDetach?: boolean
    },
  ): void => {
    const entry = bySubscriptionId.get(subscriptionId)
    if (!entry) return
    bySubscriptionId.delete(subscriptionId)

    const terminalSet = subscriptionIdsByTerminal.get(entry.terminalId)
    if (terminalSet) {
      terminalSet.delete(subscriptionId)
      if (terminalSet.size === 0) subscriptionIdsByTerminal.delete(entry.terminalId)
    }

    const wcSet = subscriptionIdsByWebContents.get(entry.webContentsId)
    if (wcSet) {
      wcSet.delete(subscriptionId)
      if (wcSet.size === 0) {
        subscriptionIdsByWebContents.delete(entry.webContentsId)
      }
    }

    if (!removeOptions?.skipUtilityDetach) {
      utilityClient.detachTerminalSubscriptionPort?.({
        subscriptionId,
        terminalId: entry.terminalId,
        ...(removeOptions?.rendererRetained !== undefined
          ? { rendererRetained: removeOptions.rendererRetained }
          : {}),
      })
    }
  }

  const removeAllForWebContents = (
    webContentsId: number,
    rendererRetained = false,
    recordForNavigationAbort?: RevokedNavigationSubscription[],
  ): void => {
    for (const pending of pendingSubscribes.values()) {
      if (pending.webContentsId === webContentsId && !pending.cancelled) {
        pending.cancelled = true
        recordForNavigationAbort?.push({
          subscriptionId: pending.subscriptionId,
          terminalId: pending.terminalId,
          projectId: pending.projectId,
        })
      }
    }
    const subIds = [...(subscriptionIdsByWebContents.get(webContentsId) ?? [])]
    for (const subId of subIds) {
      const existing = bySubscriptionId.get(subId)
      if (existing) {
        recordForNavigationAbort?.push({
          subscriptionId: existing.subscriptionId,
          terminalId: existing.terminalId,
          projectId: existing.projectId,
        })
      }
      removeSubscription(subId, { rendererRetained })
    }
  }

  const ensureDocumentLifecycle = (webContents: Electron.WebContents): DocumentLifecycleState => {
    const webContentsId = webContents.id
    const existing = documentStates.get(webContentsId)
    if (existing) return existing

    const state: DocumentLifecycleState = {
      webContentsId,
      webContents,
      navigating: false,
      revokedDuringNavigation: [],
      dispose: () => undefined,
    }

    const onStartNavigation = (
      details: { isMainFrame?: boolean; isSameDocument?: boolean } | undefined,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ): void => {
      const mainFrame =
        typeof isMainFrame === 'boolean' ? isMainFrame : details?.isMainFrame === true
      const sameDocument =
        typeof isInPlace === 'boolean' ? isInPlace : details?.isSameDocument === true
      if (mainFrame && !sameDocument) {
        state.navigating = true
        removeAllForWebContents(webContentsId, false, state.revokedDuringNavigation)
      }
    }

    const onNavigate = (): void => {
      state.navigating = false
      state.revokedDuringNavigation.length = 0
      removeAllForWebContents(webContentsId, false)
    }

    const onNavigationSettledWithoutCommit = (): void => {
      if (!state.navigating) return
      state.navigating = false
      const revoked = state.revokedDuringNavigation.splice(0)
      if (!isWebContentsTrusted(webContents)) return
      for (const item of revoked) {
        sendPortRevokedNotice(webContents, {
          subscriptionId: item.subscriptionId,
          terminalId: item.terminalId,
          reason: 'navigation_aborted',
        })
        sendResyncStateEvent(webContents, {
          terminalId: item.terminalId,
          projectId: item.projectId,
          subscriptionId: item.subscriptionId,
          reason: 'navigation_aborted',
        })
      }
    }

    const onFailLoad = (
      _event: unknown,
      _errorCode?: number,
      _errorDescription?: string,
      _validatedURL?: string,
      isMainFrame?: boolean,
    ): void => {
      if (isMainFrame === false) return
      onNavigationSettledWithoutCommit()
    }

    const onGone = (): void => {
      state.navigating = false
      state.revokedDuringNavigation.length = 0
      removeAllForWebContents(webContentsId, false)
    }

    const onDestroyed = (): void => {
      state.navigating = false
      state.revokedDuringNavigation.length = 0
      removeAllForWebContents(webContentsId, false)
      state.dispose()
      documentStates.delete(webContentsId)
    }

    webContents.on('did-start-navigation', onStartNavigation)
    webContents.on('did-navigate', onNavigate)
    webContents.on('did-fail-load', onFailLoad)
    webContents.on('did-stop-loading', onNavigationSettledWithoutCommit)
    webContents.on('render-process-gone', onGone)
    webContents.once('destroyed', onDestroyed)

    state.dispose = () => {
      webContents.removeListener('did-start-navigation', onStartNavigation)
      webContents.removeListener('did-navigate', onNavigate)
      webContents.removeListener('did-fail-load', onFailLoad)
      webContents.removeListener('did-stop-loading', onNavigationSettledWithoutCommit)
      webContents.removeListener('render-process-gone', onGone)
      webContents.removeListener('destroyed', onDestroyed)
    }

    documentStates.set(webContentsId, state)
    return state
  }

  ipcMain.handle(IPC_CHANNELS.terminalList, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalListInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Choose a valid Project to list terminals.')
    const input = parsed.data
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target) {
      return rpcResultSchema(terminalListResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote terminal listing is unavailable.' },
      })
    }
    return rpcResultSchema(terminalListResultSchema).parse(await target.listTerminals(input))
  })

  ipcMain.handle(IPC_CHANNELS.terminalRemoteCapabilities, async (event) => {
    trust.assertTrustedMainFrame(event)
    if (!isRemoteActive()) {
      return rpcResultSchema(remoteTerminalCapabilitiesSchema).parse({
        ok: true,
        value: {
          version: 1,
          access: 'interactive',
          canView: true,
          canControl: true,
          canRunSavedScripts: true,
        },
      })
    }
    const target = remoteClient()
    if (!target?.getRemoteTerminalCapabilities) {
      return rpcResultSchema(remoteTerminalCapabilitiesSchema).parse({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Remote terminal capabilities are unavailable.',
        },
      })
    }
    return rpcResultSchema(remoteTerminalCapabilitiesSchema).parse(
      await target.getRemoteTerminalCapabilities(),
    )
  })

  ipcMain.handle(IPC_CHANNELS.terminalReadRemoteView, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalRemoteViewInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid remote terminal view request.' },
      }
    }
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target?.readRemoteTerminalView) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote terminal view is unavailable.' },
      }
    }
    return rpcResultSchema(terminalRemoteViewResultSchema).parse(
      await target.readRemoteTerminalView(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.terminalCreate, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalCreateInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Choose a valid Project and terminal settings.')
    const input = parsed.data
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target) {
      return rpcResultSchema(terminalSummarySchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal creation is unavailable.' },
      })
    }
    return rpcResultSchema(terminalSummarySchema).parse(await target.createTerminal(input))
  })

  ipcMain.handle(IPC_CHANNELS.terminalClaimControl, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalClaimControlInputSchema.safeParse(raw)
    if (!parsed.success) {
      return rpcResultSchema(terminalClaimControlResultSchema).parse({
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid terminal to claim control.' },
      })
    }
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target?.claimTerminalControl) {
      return rpcResultSchema(terminalClaimControlResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal control claim is unavailable.' },
      })
    }
    return rpcResultSchema(terminalClaimControlResultSchema).parse(
      await target.claimTerminalControl(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.terminalSubscribe, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse(remoteForbidden)
    }
    const parsed = terminalSubscribeInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Invalid terminal subscription.')
    const input = parsed.data
    const summary = utilityClient.getTrackedTerminal?.(input.terminalId)
    if (!summary) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session was not found.' },
      })
    }
    if (event.sender.isDestroyed() || event.sender.isCrashed()) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Renderer frame is no longer available.' },
      })
    }

    const webContentsId = event.sender.id
    const docState = ensureDocumentLifecycle(event.sender)
    if (docState.navigating) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'CONFLICT', message: 'Renderer frame is navigating; retry once ready.' },
      })
    }

    // Never allow a caller to hijack another window's subscriptionId or collide with an unsettled attach.
    const existingById = bySubscriptionId.get(input.subscriptionId)
    if (existingById && existingById.webContentsId !== webContentsId) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal subscription ID is already in use.' },
      })
    }
    if (pendingSubscribes.has(input.subscriptionId)) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal subscription ID is already in use.' },
      })
    }

    const existingForWc = [...(subscriptionIdsByWebContents.get(webContentsId) ?? [])]
    for (const existingId of existingForWc) {
      const existing = bySubscriptionId.get(existingId)
      if (
        existing &&
        existing.terminalId === input.terminalId &&
        existingId !== input.subscriptionId
      ) {
        removeSubscription(existingId, { rendererRetained: true })
      }
    }
    cancelPendingFor(
      (pending) =>
        pending.webContentsId === webContentsId && pending.terminalId === input.terminalId,
      true,
    )
    if (existingById) {
      removeSubscription(input.subscriptionId, {
        rendererRetained: true,
      })
    }

    if (
      countTotalForTerminal(input.terminalId) >= MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL ||
      countTotalSubscriptions() >= MAX_TOTAL_TERMINAL_SUBSCRIPTIONS
    ) {
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'AGENT_CAPACITY', message: 'Too many active terminal subscriptions.' },
      })
    }

    const senderFrame = event.senderFrame
    const canUseDirectPort =
      typeof utilityClient.attachTerminalSubscriptionPort === 'function' &&
      senderFrame !== null &&
      senderFrame !== undefined &&
      !senderFrame.isDestroyed?.() &&
      typeof senderFrame.postMessage === 'function'

    if (!canUseDirectPort)
      return {
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Terminal output requires a live MessagePort.',
        },
      }
    const pending: PendingSubscriptionEntry = {
      subscriptionId: input.subscriptionId,
      terminalId: input.terminalId,
      projectId: summary.projectId,
      webContentsId,
      webContents: event.sender,
      cancelled: false,
      cancelRendererRetained: true,
    }
    pendingSubscribes.set(input.subscriptionId, pending)

    const { port1, port2 } = createChannel()
    const attachRes = await utilityClient.attachTerminalSubscriptionPort!(
      { subscriptionId: input.subscriptionId, terminalId: input.terminalId },
      port1,
    )
    if (pendingSubscribes.get(input.subscriptionId) === pending) {
      pendingSubscribes.delete(input.subscriptionId)
    }

    if (!attachRes.ok) {
      closePortQuietly(port2)
      return rpcResultSchema(terminalSubscribeResultSchema).parse(attachRes)
    }

    const stillValid =
      !pending.cancelled &&
      !docState.navigating &&
      !event.sender.isDestroyed() &&
      !event.sender.isCrashed() &&
      isWebContentsTrusted(event.sender) &&
      event.sender.mainFrame === senderFrame &&
      !senderFrame.isDestroyed?.()

    if (!stillValid) {
      closePortQuietly(port2)
      const retainOnRollback =
        pending.cancelled && pending.cancelRendererRetained && !docState.navigating
      utilityClient.detachTerminalSubscriptionPort?.({
        subscriptionId: input.subscriptionId,
        terminalId: input.terminalId,
        rendererRetained: retainOnRollback,
      })
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: {
          code: docState.navigating ? 'CONFLICT' : 'RUNTIME_UNAVAILABLE',
          message: docState.navigating
            ? 'Renderer frame navigated before subscription completed.'
            : 'Renderer frame is no longer available.',
        },
      })
    }

    const entry: TerminalSubscriptionEntry = {
      subscriptionId: input.subscriptionId,
      terminalId: input.terminalId,
      projectId: summary.projectId,
      webContentsId,
      webContents: event.sender,
    }
    bySubscriptionId.set(input.subscriptionId, entry)
    let terminalSet = subscriptionIdsByTerminal.get(input.terminalId)
    if (!terminalSet) {
      terminalSet = new Set<string>()
      subscriptionIdsByTerminal.set(input.terminalId, terminalSet)
    }
    terminalSet.add(input.subscriptionId)
    let wcSet = subscriptionIdsByWebContents.get(webContentsId)
    if (!wcSet) {
      wcSet = new Set<string>()
      subscriptionIdsByWebContents.set(webContentsId, wcSet)
    }
    wcSet.add(input.subscriptionId)

    try {
      senderFrame.postMessage(
        IPC_CHANNELS.terminalPortGrant,
        terminalPortGrantSchema.parse({
          subscriptionId: input.subscriptionId,
          terminalId: input.terminalId,
        }),
        [port2],
      )
    } catch {
      closePortQuietly(port2)
      removeSubscription(input.subscriptionId, { rendererRetained: false })
      return rpcResultSchema(terminalSubscribeResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Renderer frame is no longer available.' },
      })
    }

    const latest = utilityClient.getTrackedTerminal?.(input.terminalId) ?? summary
    return rpcResultSchema(terminalSubscribeResultSchema).parse({
      ok: true,
      value: { subscribed: true, terminal: latest },
    })
  })

  ipcMain.handle(IPC_CHANNELS.terminalUnsubscribe, (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalUnsubscribeInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Invalid terminal subscription.')
    const input = parsed.data
    cancelPendingFor(
      (pending) =>
        pending.subscriptionId === input.subscriptionId &&
        pending.webContentsId === event.sender.id,
      true,
    )
    const entry = bySubscriptionId.get(input.subscriptionId)
    if (entry && entry.webContentsId === event.sender.id) {
      removeSubscription(input.subscriptionId, {
        rendererRetained: true,
      })
    }
    return rpcResultSchema(terminalUnsubscribeResultSchema).parse({
      ok: true,
      value: { unsubscribed: true },
    })
  })

  ipcMain.handle(IPC_CHANNELS.terminalReleaseProjectViews, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalReleaseProjectViewsInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Choose a valid Project to release terminal views.')
    const input = parsed.data
    if (isRemoteActive()) {
      return rpcResultSchema(terminalReleaseProjectViewsResultSchema).parse({
        ok: true,
        value: { released: true },
      })
    }
    const webContentsId = event.sender.id
    cancelPendingFor(
      (pending) => pending.webContentsId === webContentsId && pending.projectId === input.projectId,
    )
    const subIds = [...(subscriptionIdsByWebContents.get(webContentsId) ?? [])]
    for (const subId of subIds) {
      const sub = bySubscriptionId.get(subId)
      if (sub && sub.projectId === input.projectId) {
        removeSubscription(subId, { rendererRetained: false })
      }
    }
    return rpcResultSchema(terminalReleaseProjectViewsResultSchema).parse(
      await utilityClient.releaseProjectTerminalViews(input.projectId),
    )
  })

  ipcMain.handle(IPC_CHANNELS.terminalWrite, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalWriteInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Invalid terminal input.')
    const input = parsed.data
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target) {
      return rpcResultSchema(terminalWriteResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal input is unavailable.' },
      })
    }
    return rpcResultSchema(terminalWriteResultSchema).parse(await target.writeTerminal(input))
  })

  ipcMain.handle(IPC_CHANNELS.terminalResize, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalResizeInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Invalid terminal dimensions.')
    const input = parsed.data
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target) {
      return rpcResultSchema(terminalResizeResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal resize is unavailable.' },
      })
    }
    return rpcResultSchema(terminalResizeResultSchema).parse(await target.resizeTerminal(input))
  })

  ipcMain.handle(IPC_CHANNELS.terminalClose, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalCloseInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Choose a valid terminal to close.')
    const input = parsed.data
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target) {
      return rpcResultSchema(terminalCloseResultSchema).parse({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal close is unavailable.' },
      })
    }
    return rpcResultSchema(terminalCloseResultSchema).parse(await target.closeTerminal(input))
  })

  ipcMain.handle(IPC_CHANNELS.terminalReadSnapshot, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) return remoteForbidden
    const parsed = terminalSnapshotInputSchema.safeParse(raw)
    if (!parsed.success) return invalidRequest('Invalid terminal snapshot request.')
    const input = parsed.data
    return rpcResultSchema(terminalSnapshotResultSchema).parse(
      await utilityClient.readTerminalSnapshot(input),
    )
  })

  ipcMain.handle(IPC_CHANNELS.terminalLastExitNotice, async (event) => {
    trust.assertTrustedMainFrame(event)
    const notice = await lastExitNotice.consume()
    return rpcResultSchema(terminalLastExitNoticeResultSchema).parse({
      ok: true,
      value: notice,
    })
  })

  ipcMain.handle(IPC_CHANNELS.terminalReadTail, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = terminalTailReadInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid terminal tail request.' },
      }
    }
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target?.readTerminalTail) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Terminal tail reading is unavailable.' },
      }
    }
    return rpcResultSchema(terminalTailReadResultSchema).parse(
      await target.readTerminalTail(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptsList, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = projectScriptsListInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid Project to list scripts.' },
      }
    }
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target?.listProjectScripts) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptsListResultSchema).parse(
      await target.listProjectScripts(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptSave, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) return rpcResultSchema(projectScriptSchema).parse(remoteForbidden)
    const parsed = projectScriptSaveInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: parsed.error.issues[0]?.message ?? 'Enter a valid script name and command.',
        },
      }
    }
    if (!utilityClient.saveProjectScript) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptSchema).parse(
      await utilityClient.saveProjectScript(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptDelete, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) {
      return rpcResultSchema(projectScriptDeleteResultSchema).parse(remoteForbidden)
    }
    const parsed = projectScriptDeleteInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid script to delete.' },
      }
    }
    if (!utilityClient.deleteProjectScript) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptDeleteResultSchema).parse(
      await utilityClient.deleteProjectScript(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptReorder, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) {
      return rpcResultSchema(projectScriptsListResultSchema).parse(remoteForbidden)
    }
    const parsed = projectScriptReorderInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid script ordering.' },
      }
    }
    if (!utilityClient.reorderProjectScripts) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptsListResultSchema).parse(
      await utilityClient.reorderProjectScripts(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptsPreviewPackageJson, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    if (isRemoteActive()) {
      return rpcResultSchema(projectScriptPackageJsonPreviewResultSchema).parse(remoteForbidden)
    }
    const parsed = projectScriptPackageJsonPreviewInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid Project to inspect package.json.' },
      }
    }
    if (!utilityClient.previewPackageJsonScripts) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptPackageJsonPreviewResultSchema).parse(
      await utilityClient.previewPackageJsonScripts(parsed.data),
    )
  })

  ipcMain.handle(IPC_CHANNELS.projectScriptRun, async (event, raw: unknown) => {
    trust.assertTrustedMainFrame(event)
    const parsed = projectScriptRunInputSchema.safeParse(raw)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid saved script to run.' },
      }
    }
    const target = isRemoteActive() ? remoteClient() : utilityClient
    if (!target?.runProjectScript) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project scripts are unavailable.' },
      }
    }
    return rpcResultSchema(projectScriptRunResultSchema).parse(
      await target.runProjectScript(parsed.data),
    )
  })

  const unsubscribeState = utilityClient.subscribeTerminalState((payload) => {
    if (payload.kind === 'removed') {
      cancelPendingFor((pending) => pending.terminalId === payload.terminalId)
      const subIds = [...(subscriptionIdsByTerminal.get(payload.terminalId) ?? [])]
      for (const subId of subIds) {
        removeSubscription(subId, { skipUtilityDetach: true })
      }
    }
    if (isRemoteActive()) return
    for (const window of trust.trustedWindows()) {
      if (!window.webContents.isCrashed?.()) {
        window.webContents.send(IPC_CHANNELS.terminalState, payload)
      }
    }
  })

  const unsubscribePortRevoked =
    utilityClient.subscribeTerminalPortRevoked?.((event) => {
      cancelPendingFor((pending) => pending.subscriptionId === event.subscriptionId)
      const entry = bySubscriptionId.get(event.subscriptionId)
      if (!entry) return
      removeSubscription(event.subscriptionId, {
        skipUtilityDetach: true,
      })
      sendPortRevokedNotice(entry.webContents, {
        subscriptionId: event.subscriptionId,
        terminalId: event.terminalId,
        reason: event.reason,
      })
      if (event.reason === 'stalled') {
        sendResyncStateEvent(entry.webContents, {
          terminalId: event.terminalId,
          projectId: entry.projectId,
          subscriptionId: event.subscriptionId,
          reason: 'stalled',
        })
      }
    }) ?? (() => undefined)

  const unsubscribeUtilityExit =
    utilityClient.subscribeUtilityExit?.(() => {
      for (const pending of pendingSubscribes.values()) {
        pending.cancelled = true
      }
      for (const [subId, entry] of Array.from(bySubscriptionId)) {
        removeSubscription(subId, { skipUtilityDetach: true })
        sendPortRevokedNotice(entry.webContents, {
          subscriptionId: subId,
          terminalId: entry.terminalId,
          reason: 'utility_exited',
        })
      }
    }) ?? (() => undefined)

  return () => {
    unsubscribeState()
    unsubscribePortRevoked()
    unsubscribeUtilityExit()
    for (const pending of pendingSubscribes.values()) {
      pending.cancelled = true
    }
    pendingSubscribes.clear()
    for (const subId of Array.from(bySubscriptionId.keys())) {
      removeSubscription(subId, { rendererRetained: false })
    }
    for (const docState of documentStates.values()) {
      docState.dispose()
    }
    documentStates.clear()
    bySubscriptionId.clear()
    subscriptionIdsByTerminal.clear()
    subscriptionIdsByWebContents.clear()
    ipcMain.removeHandler(IPC_CHANNELS.terminalList)
    ipcMain.removeHandler(IPC_CHANNELS.terminalCreate)
    ipcMain.removeHandler(IPC_CHANNELS.terminalClaimControl)
    ipcMain.removeHandler(IPC_CHANNELS.terminalSubscribe)
    ipcMain.removeHandler(IPC_CHANNELS.terminalUnsubscribe)
    ipcMain.removeHandler(IPC_CHANNELS.terminalReleaseProjectViews)
    ipcMain.removeHandler(IPC_CHANNELS.terminalWrite)
    ipcMain.removeHandler(IPC_CHANNELS.terminalResize)
    ipcMain.removeHandler(IPC_CHANNELS.terminalClose)
    ipcMain.removeHandler(IPC_CHANNELS.terminalReadSnapshot)
    ipcMain.removeHandler(IPC_CHANNELS.terminalReadRemoteView)
    ipcMain.removeHandler(IPC_CHANNELS.terminalRemoteCapabilities)
    ipcMain.removeHandler(IPC_CHANNELS.terminalLastExitNotice)
    ipcMain.removeHandler(IPC_CHANNELS.terminalReadTail)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptsList)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptSave)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptDelete)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptReorder)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptsPreviewPackageJson)
    ipcMain.removeHandler(IPC_CHANNELS.projectScriptRun)
  }
}
