import type { LogicalIpcTrafficCollector } from '@pact/shared/logical-ipc-traffic'

import {
  IPC_CHANNELS,
  MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL,
  rpcResultSchema,
  terminalAckOutputInputSchema,
  terminalAckOutputResultSchema,
  terminalOutputEventSchema,
  terminalPortGrantSchema,
  terminalPortRevokedNoticeSchema,
  terminalReleaseProjectViewsInputSchema,
  terminalReleaseProjectViewsResultSchema,
  terminalSubscribeInputSchema,
  terminalSubscribeResultSchema,
  terminalUnsubscribeInputSchema,
  terminalUnsubscribeResultSchema,
  type RpcResult,
  type TerminalAckOutputInput,
  type TerminalAckOutputResult,
  type TerminalOutputEvent,
  type TerminalReleaseProjectViewsInput,
  type TerminalReleaseProjectViewsResult,
  type TerminalSubscribeInput,
  type TerminalSubscribeResult,
  type TerminalUnsubscribeInput,
  type TerminalUnsubscribeResult,
} from '@pact/contracts'

const MAX_PRELOAD_TERMINAL_SUBSCRIPTIONS = MAX_TERMINAL_SUBSCRIPTIONS_PER_TERMINAL
const REVOKED_SUBSCRIPTION_TTL_MS = 5_000
const MAX_REVOKED_SUBSCRIPTIONS = 64

export interface PreloadTerminalMessagePort {
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (ev: MessageEvent) => void): void
  postMessage(message: unknown): void
  start(): void
  close(): void
}

export interface PreloadTerminalIpcLike {
  on(
    channel: string,
    listener: (
      event: { ports?: readonly PreloadTerminalMessagePort[] },
      ...args: unknown[]
    ) => void,
  ): unknown
  removeListener(
    channel: string,
    listener: (
      event: { ports?: readonly PreloadTerminalMessagePort[] },
      ...args: unknown[]
    ) => void,
  ): unknown
}

export interface PreloadTerminalPortClientOptions {
  readonly ipcRenderer: PreloadTerminalIpcLike
  readonly invoke: (channel: string, ...args: unknown[]) => Promise<unknown>
  readonly fallbackOnTerminalOutput: (listener: (event: TerminalOutputEvent) => void) => () => void
  readonly bridgeTraffic?: LogicalIpcTrafficCollector | undefined
  readonly portTraffic?: LogicalIpcTrafficCollector | undefined
}

interface SubscriptionRecord {
  subscriptionId: string
  terminalId: string
  projectId?: string | undefined
  startReleaseEpoch: number
  state: 'pending' | 'active'
  port?: PreloadTerminalMessagePort | undefined
  onPortMessage?: ((ev: MessageEvent) => void) | undefined
}

interface OutputListenerRegistration {
  listener: (event: TerminalOutputEvent) => void
  cleanup: () => void
}

function closePortQuietly(
  port: PreloadTerminalMessagePort,
  onPortMessage?: (ev: MessageEvent) => void,
): void {
  if (onPortMessage) {
    try {
      port.removeEventListener('message', onPortMessage)
    } catch {
      // Ignore detached port.
    }
  }
  try {
    port.close()
  } catch {
    // Ignore already-closed port.
  }
}

/**
 * Private Preload owner for Utility <-> Preload terminal `MessagePort` endpoints.
 *
 * Raw `MessagePort` handles never leave this module closure and are never exposed on
 * `window.pact`. Grants require positive authorization against a current subscription
 * request in this document, output/ACK traffic is metered under its own directional
 * `'renderer-terminal-port'` owner (keeping Main bridge counters strictly zero on direct
 * data traffic), and all ports/listeners tear down deterministically on revoke or dispose.
 */
export class PreloadTerminalPortClient {
  private readonly subscriptions = new Map<string, SubscriptionRecord>()
  private readonly revokedSubscriptions = new Map<string, number>()
  private readonly projectReleaseEpochs = new Map<string, number>()
  private readonly outputListeners: OutputListenerRegistration[] = []
  private releaseEpoch = 0
  private controlListenersAttached = false
  private unloadListenerAttached = false
  private disposed = false

  constructor(private readonly options: PreloadTerminalPortClientOptions) {}

  private readonly handleWindowUnload = (): void => {
    this.unloadListenerAttached = false
    this.dispose()
  }

  private readonly handlePortGrant = (
    event: { ports?: readonly PreloadTerminalMessagePort[] },
    rawGrant: unknown,
  ): void => {
    const ports = event.ports ?? []
    const closeAll = (): void => {
      for (const port of ports) closePortQuietly(port)
    }
    if (this.disposed) {
      closeAll()
      return
    }
    const parsedGrant = terminalPortGrantSchema.safeParse(rawGrant)
    if (!parsedGrant.success || ports.length !== 1 || !ports[0]) {
      closeAll()
      this.options.bridgeTraffic?.invalidate('unvalidated_message')
      return
    }
    // Record the Main -> Renderer control DTO (never the MessagePort handle itself).
    this.options.bridgeTraffic?.record('main-renderer.event', 'control', parsedGrant.data)

    const { subscriptionId, terminalId } = parsedGrant.data
    const port = ports[0]
    this.pruneRevokedSubscriptions()
    if (this.revokedSubscriptions.has(subscriptionId)) {
      closePortQuietly(port)
      return
    }

    // Positive authorization: only accept a grant matching an active/pending request in this document.
    const record = this.subscriptions.get(subscriptionId)
    if (!record || record.terminalId !== terminalId) {
      closePortQuietly(port)
      return
    }

    if (record.port) {
      closePortQuietly(record.port, record.onPortMessage)
      record.port = undefined
      record.onPortMessage = undefined
    }
    record.port = port
    if (record.state === 'active') {
      this.activateRecordPort(record)
    }
  }

  private activateRecordPort(record: SubscriptionRecord): void {
    const port = record.port
    if (!port || this.disposed || this.subscriptions.get(record.subscriptionId) !== record) return
    if (record.onPortMessage) return

    const onPortMessage = (messageEvent: MessageEvent): void => {
      if (this.disposed) return
      const liveRecord = this.subscriptions.get(record.subscriptionId)
      if (!liveRecord || liveRecord.port !== port || liveRecord.state !== 'active') return

      const parsedOutput = terminalOutputEventSchema.safeParse(messageEvent.data)
      if (!parsedOutput.success || parsedOutput.data.terminalId !== liveRecord.terminalId) {
        this.options.portTraffic?.invalidate('unvalidated_message')
        this.revokeSubscription(record.subscriptionId)
        return
      }
      // Browser-side MessagePort has no physical close receipt; never call beginTransport() here.
      this.options.portTraffic?.record(
        'utility-renderer.terminal-output',
        'business',
        parsedOutput.data,
      )
      // Freeze the listener list for this event so reentrant changes take effect on the next event.
      const snapshot = this.outputListeners.map((registration) => registration.listener)
      for (const listener of snapshot) {
        listener(parsedOutput.data)
      }
    }

    record.onPortMessage = onPortMessage
    port.addEventListener('message', onPortMessage)

    try {
      port.start()
    } catch {
      record.port = undefined
      record.onPortMessage = undefined
      closePortQuietly(port, onPortMessage)
      this.options.portTraffic?.invalidate('transport_error')
    }
  }

  private readonly handlePortRevoked = (
    _event: { ports?: readonly PreloadTerminalMessagePort[] },
    rawNotice: unknown,
  ): void => {
    if (this.disposed) return
    const parsed = terminalPortRevokedNoticeSchema.safeParse(rawNotice)
    if (!parsed.success) {
      this.options.bridgeTraffic?.invalidate('unvalidated_message')
      return
    }
    this.options.bridgeTraffic?.record('main-renderer.event', 'control', parsed.data)
    const record = this.subscriptions.get(parsed.data.subscriptionId)
    if (!record || record.terminalId === parsed.data.terminalId) {
      this.revokeSubscription(parsed.data.subscriptionId)
    }
  }

  onTerminalOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    this.ensureControlListeners()
    const unsubscribeFallback = this.options.fallbackOnTerminalOutput(listener)
    let cleaned = false
    const registration: OutputListenerRegistration = {
      listener,
      cleanup: () => {
        if (cleaned) return
        cleaned = true
        const idx = this.outputListeners.indexOf(registration)
        if (idx >= 0) this.outputListeners.splice(idx, 1)
        unsubscribeFallback()
        this.maybeDetachControlListeners()
      },
    }
    this.outputListeners.push(registration)
    return registration.cleanup
  }

  async subscribeTerminal(
    input: TerminalSubscribeInput,
  ): Promise<RpcResult<TerminalSubscribeResult>> {
    const parsed = terminalSubscribeInputSchema.parse(input)

    // Replacing a subscription for the same terminal in this document revokes the old record first.
    for (const [existingId, existing] of Array.from(this.subscriptions)) {
      if (existing.terminalId === parsed.terminalId || existingId === parsed.subscriptionId) {
        this.revokeSubscription(existingId)
      }
    }

    while (this.subscriptions.size >= MAX_PRELOAD_TERMINAL_SUBSCRIPTIONS) {
      const oldestKey = this.subscriptions.keys().next().value
      if (oldestKey === undefined) break
      this.revokeSubscription(oldestKey)
    }

    this.revokedSubscriptions.delete(parsed.subscriptionId)
    const record: SubscriptionRecord = {
      subscriptionId: parsed.subscriptionId,
      terminalId: parsed.terminalId,
      startReleaseEpoch: this.releaseEpoch,
      state: 'pending',
    }
    this.subscriptions.set(parsed.subscriptionId, record)
    this.ensureControlListeners()

    try {
      const raw = await this.options.invoke(IPC_CHANNELS.terminalSubscribe, parsed)
      const result = rpcResultSchema(terminalSubscribeResultSchema).parse(raw)
      const current = this.subscriptions.get(parsed.subscriptionId)
      if (!result.ok) {
        if (current === record) this.revokeSubscription(parsed.subscriptionId)
        return result
      }

      const projectId = result.value.terminal.projectId
      const releasedAfterStart =
        (this.projectReleaseEpochs.get(projectId) ?? 0) > record.startReleaseEpoch
      if (current !== record || releasedAfterStart || this.disposed) {
        if (current === record) this.revokeSubscription(parsed.subscriptionId)
        void this.options
          .invoke(IPC_CHANNELS.terminalUnsubscribe, { subscriptionId: parsed.subscriptionId })
          .catch(() => undefined)
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Terminal view was released while subscribing.',
          },
        }
      }

      record.projectId = projectId
      record.state = 'active'
      this.activateRecordPort(record)
      this.pruneIdleProjectReleaseEpochs()
      return result
    } catch (error) {
      if (this.subscriptions.get(parsed.subscriptionId) === record) {
        this.revokeSubscription(parsed.subscriptionId)
      }
      throw error
    }
  }

  async unsubscribeTerminal(
    input: TerminalUnsubscribeInput,
  ): Promise<RpcResult<TerminalUnsubscribeResult>> {
    const parsed = terminalUnsubscribeInputSchema.parse(input)
    this.revokeSubscription(parsed.subscriptionId)
    return rpcResultSchema(terminalUnsubscribeResultSchema).parse(
      await this.options.invoke(IPC_CHANNELS.terminalUnsubscribe, parsed),
    )
  }

  async ackTerminalOutput(
    input: TerminalAckOutputInput,
  ): Promise<RpcResult<TerminalAckOutputResult>> {
    const parsed = terminalAckOutputInputSchema.parse(input)
    const record = this.subscriptions.get(parsed.subscriptionId)
    if (record && record.terminalId === parsed.terminalId && record.port) {
      try {
        record.port.postMessage(parsed)
        this.options.portTraffic?.record('renderer-utility.terminal-ack', 'business', parsed)
        return { ok: true, value: { acknowledged: true } }
      } catch {
        this.options.portTraffic?.invalidate('transport_error')
        this.revokeSubscription(parsed.subscriptionId)
      }
    }
    return rpcResultSchema(terminalAckOutputResultSchema).parse(
      await this.options.invoke(IPC_CHANNELS.terminalAckOutput, parsed),
    )
  }

  async releaseProjectTerminalViews(
    input: TerminalReleaseProjectViewsInput,
  ): Promise<RpcResult<TerminalReleaseProjectViewsResult>> {
    const parsed = terminalReleaseProjectViewsInputSchema.parse(input)
    this.releaseEpoch += 1
    if (this.hasPendingSubscriptions()) {
      this.projectReleaseEpochs.set(parsed.projectId, this.releaseEpoch)
    }
    for (const [subId, record] of Array.from(this.subscriptions)) {
      if (record.projectId === parsed.projectId) {
        this.revokeSubscription(subId)
      }
    }
    this.pruneIdleProjectReleaseEpochs()
    return rpcResultSchema(terminalReleaseProjectViewsResultSchema).parse(
      await this.options.invoke(IPC_CHANNELS.terminalReleaseProjectViews, parsed),
    )
  }

  closePortsForTerminal(terminalId: string): void {
    for (const [subId, record] of Array.from(this.subscriptions)) {
      if (record.terminalId === terminalId) {
        this.revokeSubscription(subId)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const record of Array.from(this.subscriptions.values())) {
      if (record.port) closePortQuietly(record.port, record.onPortMessage)
      record.port = undefined
      record.onPortMessage = undefined
    }
    this.subscriptions.clear()
    this.revokedSubscriptions.clear()
    this.projectReleaseEpochs.clear()
    for (const registration of Array.from(this.outputListeners)) {
      registration.cleanup()
    }
    this.outputListeners.length = 0
    this.detachControlListeners()
    this.detachUnloadListener()
  }

  private ensureUnloadListener(): void {
    if (this.options.bridgeTraffic || this.unloadListenerAttached || this.disposed) return
    const add: unknown = Reflect.get(globalThis, 'addEventListener')
    if (typeof add !== 'function') return
    this.unloadListenerAttached = true
    Reflect.apply(add, globalThis, ['unload', this.handleWindowUnload, { once: true }])
  }

  private detachUnloadListener(): void {
    if (!this.unloadListenerAttached) return
    this.unloadListenerAttached = false
    const remove: unknown = Reflect.get(globalThis, 'removeEventListener')
    if (typeof remove === 'function') {
      Reflect.apply(remove, globalThis, ['unload', this.handleWindowUnload])
    }
  }

  private ensureControlListeners(): void {
    if (this.disposed || this.controlListenersAttached) return
    this.controlListenersAttached = true
    this.options.ipcRenderer.on(IPC_CHANNELS.terminalPortGrant, this.handlePortGrant)
    this.options.ipcRenderer.on(IPC_CHANNELS.terminalPortRevoked, this.handlePortRevoked)
    this.ensureUnloadListener()
  }

  private detachControlListeners(): void {
    if (!this.controlListenersAttached) return
    this.controlListenersAttached = false
    this.options.ipcRenderer.removeListener(IPC_CHANNELS.terminalPortGrant, this.handlePortGrant)
    this.options.ipcRenderer.removeListener(
      IPC_CHANNELS.terminalPortRevoked,
      this.handlePortRevoked,
    )
  }

  private maybeDetachControlListeners(): void {
    if (this.outputListeners.length === 0 && this.subscriptions.size === 0) {
      this.detachControlListeners()
      this.detachUnloadListener()
    }
  }

  private hasPendingSubscriptions(): boolean {
    for (const record of this.subscriptions.values()) {
      if (record.state === 'pending') return true
    }
    return false
  }

  private pruneIdleProjectReleaseEpochs(): void {
    if (!this.hasPendingSubscriptions()) {
      this.projectReleaseEpochs.clear()
    }
  }

  private revokeSubscription(subscriptionId: string): void {
    const record = this.subscriptions.get(subscriptionId)
    if (record) {
      this.subscriptions.delete(subscriptionId)
      if (record.port) {
        closePortQuietly(record.port, record.onPortMessage)
        record.port = undefined
        record.onPortMessage = undefined
      }
    }
    this.pruneIdleProjectReleaseEpochs()
    this.pruneRevokedSubscriptions()
    while (this.revokedSubscriptions.size >= MAX_REVOKED_SUBSCRIPTIONS) {
      const oldestKey = this.revokedSubscriptions.keys().next().value
      if (oldestKey === undefined) break
      this.revokedSubscriptions.delete(oldestKey)
    }
    this.revokedSubscriptions.set(subscriptionId, Date.now() + REVOKED_SUBSCRIPTION_TTL_MS)
    this.maybeDetachControlListeners()
  }

  private pruneRevokedSubscriptions(now = Date.now()): void {
    for (const [subId, expiresAt] of this.revokedSubscriptions) {
      if (expiresAt <= now) {
        this.revokedSubscriptions.delete(subId)
      }
    }
  }
}
