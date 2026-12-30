import type {
  ConversationImage,
  ConversationPatch,
  RemoteControlStatus,
  RemoteHostCatalogEvent,
  RpcResult,
  CodeIntelligenceChanged,
  RuntimePreparationInvalidatedEvent,
  SessionCatalogPushEvent,
} from '@pact/contracts'

import type { WebMediaResourcePool } from './media-pool.js'
import type {
  BrowserImageUploadItem,
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from './worker-protocol.js'

import { REMOTE_MUTATION_BRIDGE_METHODS } from './worker-protocol.js'

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void
  terminate(): void
  addEventListener(type: string, listener: EventListener): void
}

interface PendingRequest {
  readonly isMutation: boolean
  readonly resolve: (result: RpcResult<unknown>) => void
}

type WorkerRequestPayload =
  | {
      readonly type: 'init'
      readonly temporaryDevice: boolean
      readonly deviceName?: string | undefined
      readonly preferredActiveHostId?: string | null | undefined
    }
  | {
      readonly type: 'rpc'
      readonly method: string
      readonly args: readonly unknown[]
    }
  | {
      readonly type: 'upload-images'
      readonly sessionId: string
      readonly expectedHostId: string
      readonly expectedConfigRevision: number
      readonly expectedConnectionEpoch: string
      readonly files: readonly BrowserImageUploadItem[]
    }

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export class WorkerTransportClient {
  private worker: WorkerLike | undefined
  private nextId = 1
  private disposed = false
  private faulted = false
  private disposeAckResolve: (() => void) | undefined
  private readonly pending = new Map<number, PendingRequest>()
  private readonly workerFactory: () => WorkerLike
  private readonly mediaPool: WebMediaResourcePool
  private readonly onFaultCallback: ((reason: string) => void) | undefined
  private readonly remoteControlListeners = new Set<(status: RemoteControlStatus) => void>()
  private readonly remoteHostCatalogListeners = new Set<(event: RemoteHostCatalogEvent) => void>()
  private readonly conversationListeners = new Set<(patch: ConversationPatch) => void>()
  private readonly sessionCatalogListeners = new Set<(event: SessionCatalogPushEvent) => void>()
  private readonly codeListeners = new Set<(event: CodeIntelligenceChanged) => void>()
  private readonly prepInvalidatedListeners = new Set<
    (event: RuntimePreparationInvalidatedEvent) => void
  >()

  constructor(options: {
    readonly mediaPool: WebMediaResourcePool
    readonly workerFactory?: () => WorkerLike
    readonly onFault?: (reason: string) => void
  }) {
    this.mediaPool = options.mediaPool
    this.onFaultCallback = options.onFault
    this.workerFactory =
      options.workerFactory ??
      (() =>
        new Worker(new URL('./transport-worker.ts', import.meta.url), {
          type: 'module',
        }))
    this.attachWorker(this.workerFactory())
  }

  private attachWorker(worker: WorkerLike): void {
    this.worker = worker
    worker.addEventListener('message', (event) => {
      if (this.worker !== worker || this.faulted) return
      if (!(event instanceof MessageEvent)) return
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Dedicated worker outbound protocol message.
      const msg = event.data as WorkerOutboundMessage
      if (this.disposed && msg.type !== 'disposed') return
      this.handleMessage(msg)
    })
    worker.addEventListener('error', () => {
      if (this.worker !== worker) return
      this.handleWorkerFault('Browser transport worker terminated unexpectedly.', true)
    })
    worker.addEventListener('messageerror', () => {
      if (this.worker !== worker) return
      this.handleWorkerFault('Browser transport worker message channel failed.', true)
    })
  }

  restart(options: {
    readonly temporaryDevice: boolean
    readonly deviceName?: string | undefined
    readonly preferredActiveHostId?: string | null | undefined
  }): Promise<RpcResult<{ status: RemoteControlStatus }>> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Browser transport session closed.' },
      })
    }
    this.handleWorkerFault('Restarting browser transport worker.', false)
    this.faulted = false
    this.attachWorker(this.workerFactory())
    return this.init(options)
  }

  private handleWorkerFault(reason: string, unexpected: boolean): void {
    if (unexpected) this.faulted = true
    this.mediaPool.revokeAll()
    const inflight = [...this.pending.values()]
    this.pending.clear()
    for (const entry of inflight) {
      entry.resolve({
        ok: false,
        error: {
          code: entry.isMutation ? 'UNCERTAIN' : 'RUNTIME_UNAVAILABLE',
          message: reason,
        },
      })
    }
    const current = this.worker
    this.worker = undefined
    try {
      current?.terminate()
    } catch {
      // Ignore already-terminated worker.
    }
    if (unexpected && !this.disposed) {
      this.onFaultCallback?.(reason)
    }
  }

  private handleMessage(msg: WorkerOutboundMessage): void {
    if (msg.type === 'disposed') {
      const resolve = this.disposeAckResolve
      this.disposeAckResolve = undefined
      resolve?.()
      return
    }
    if (msg.type === 'remote-media-invalidated') {
      this.mediaPool.revokeAll()
      return
    }
    if (msg.type === 'remote-control-changed') {
      for (const listener of this.remoteControlListeners) listener(msg.status)
      return
    }
    if (msg.type === 'remote-host-catalog-changed') {
      for (const listener of this.remoteHostCatalogListeners) listener(msg.event)
      return
    }
    if (msg.type === 'conversation-changed') {
      for (const listener of this.conversationListeners) listener(msg.patch)
      return
    }
    if (msg.type === 'session-catalog-changed') {
      for (const listener of this.sessionCatalogListeners) listener(msg.event)
      return
    }
    if (msg.type === 'code-intelligence.changed') {
      for (const listener of this.codeListeners) listener(msg.event)
      return
    }
    if (msg.type === 'runtime-preparation-invalidated') {
      for (const listener of this.prepInvalidatedListeners) listener(msg.event)
      return
    }
    const pending = this.pending.get(msg.id)
    if (!pending) return
    this.pending.delete(msg.id)

    if (msg.imageBytes && msg.imageMimeType && msg.result.ok && isObjectRecord(msg.result.value)) {
      try {
        const leased = this.mediaPool.mint(msg.imageBytes, msg.imageMimeType)
        if (!leased) {
          pending.resolve({
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'Image exceeds browser media memory pool budget.',
            },
          })
          return
        }
        pending.resolve({
          ok: true,
          value: {
            ...msg.result.value,
            mediaUrl: leased.blobUrl,
            mediaLease: leased.mediaLease,
          },
        })
      } catch (error) {
        pending.resolve({
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message:
              error instanceof Error ? error.message : 'Failed to allocate browser media URL.',
          },
        })
      }
      return
    }

    pending.resolve(msg.result)
  }

  private sendRequest<T>(
    message: WorkerRequestPayload,
    isMutation: boolean,
    transfer?: Transferable[],
  ): Promise<RpcResult<T>> {
    // Pre-delivery failure (worker not running or synchronous postMessage throw) definitely
    // did NOT reach the worker/host, so settle deterministically as RUNTIME_UNAVAILABLE.
    if (this.disposed || this.faulted || !this.worker) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Browser transport worker is not running.',
        },
      })
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<RpcResult<T>>((resolve) => {
      this.pending.set(id, {
        isMutation,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Correlated RPC reply narrowed by caller method.
        resolve: resolve as (result: RpcResult<unknown>) => void,
      })
      const payload = { ...message, id }
      try {
        if (transfer && transfer.length > 0) {
          this.worker!.postMessage(payload, transfer)
        } else {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin.
          this.worker!.postMessage(payload)
        }
      } catch {
        this.pending.delete(id)
        resolve({
          ok: false,
          error: {
            code: 'RUNTIME_UNAVAILABLE',
            message: 'Failed to deliver request to browser transport worker.',
          },
        })
      }
    })
  }

  init(options: {
    readonly temporaryDevice: boolean
    readonly deviceName?: string | undefined
    readonly preferredActiveHostId?: string | null | undefined
  }): Promise<RpcResult<{ status: RemoteControlStatus }>> {
    return this.sendRequest(
      {
        type: 'init',
        temporaryDevice: options.temporaryDevice,
        ...(options.deviceName ? { deviceName: options.deviceName } : {}),
        ...(options.preferredActiveHostId !== undefined
          ? { preferredActiveHostId: options.preferredActiveHostId }
          : {}),
      },
      false,
    )
  }

  call<T>(method: string, ...args: unknown[]): Promise<RpcResult<T>> {
    return this.sendRequest(
      { type: 'rpc', method, args },
      REMOTE_MUTATION_BRIDGE_METHODS.has(method),
    )
  }

  uploadBrowserImages(
    sessionId: string,
    expectedHostId: string,
    expectedConfigRevision: number,
    expectedConnectionEpoch: string,
    files: readonly BrowserImageUploadItem[],
  ): Promise<RpcResult<ConversationImage[]>> {
    const transfer = files.map((file) => file.bytes)
    return this.sendRequest(
      {
        type: 'upload-images',
        sessionId,
        expectedHostId,
        expectedConfigRevision,
        expectedConnectionEpoch,
        files,
      },
      true,
      transfer,
    )
  }

  pokeReconnect(): void {
    if (this.disposed || this.faulted || !this.worker) return
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin.
      this.worker.postMessage({ type: 'poke-reconnect' } satisfies WorkerInboundMessage)
    } catch {
      // Ignore postMessage errors if worker already closed.
    }
  }

  onRemoteControlChanged(listener: (status: RemoteControlStatus) => void): () => void {
    this.remoteControlListeners.add(listener)
    return () => {
      this.remoteControlListeners.delete(listener)
    }
  }

  onRemoteHostCatalogChanged(listener: (event: RemoteHostCatalogEvent) => void): () => void {
    this.remoteHostCatalogListeners.add(listener)
    return () => {
      this.remoteHostCatalogListeners.delete(listener)
    }
  }

  onConversationChanged(listener: (patch: ConversationPatch) => void): () => void {
    this.conversationListeners.add(listener)
    return () => {
      this.conversationListeners.delete(listener)
    }
  }

  onSessionCatalogChanged(listener: (event: SessionCatalogPushEvent) => void): () => void {
    this.sessionCatalogListeners.add(listener)
    return () => {
      this.sessionCatalogListeners.delete(listener)
    }
  }

  onCodeIntelligenceChanged(listener: (event: CodeIntelligenceChanged) => void) {
    this.codeListeners.add(listener)
    return () => {
      this.codeListeners.delete(listener)
    }
  }
  onRuntimePreparationInvalidated(
    listener: (event: RuntimePreparationInvalidatedEvent) => void,
  ): () => void {
    this.prepInvalidatedListeners.add(listener)
    return () => {
      this.prepInvalidatedListeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try {
      this.worker?.postMessage({ type: 'dispose' } satisfies WorkerInboundMessage)
    } catch {
      // Ignore dispose message errors.
    }
    this.handleWorkerFault('Browser transport session closed.', false)
    this.remoteControlListeners.clear()
    this.remoteHostCatalogListeners.clear()
    this.conversationListeners.clear()
    this.sessionCatalogListeners.clear()
    this.codeListeners.clear()
    this.prepInvalidatedListeners.clear()
  }

  /**
   * Gracefully asks the Worker to close IndexedDB & WebSocket handles before terminating
   * (bounded at 250ms), preventing `indexedDB.deleteDatabase` `onblocked` races on Forget Browser.
   */
  async disposeAsync(timeoutMs = 250): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const currentWorker = this.worker
    if (currentWorker && !this.faulted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.disposeAckResolve = undefined
          resolve()
        }, timeoutMs)
        this.disposeAckResolve = () => {
          clearTimeout(timer)
          resolve()
        }
        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Worker.postMessage takes no targetOrigin.
          currentWorker.postMessage({ type: 'dispose' } satisfies WorkerInboundMessage)
        } catch {
          clearTimeout(timer)
          this.disposeAckResolve = undefined
          resolve()
        }
      })
    }
    this.handleWorkerFault('Browser transport session closed.', false)
    this.remoteControlListeners.clear()
    this.remoteHostCatalogListeners.clear()
    this.conversationListeners.clear()
    this.sessionCatalogListeners.clear()
    this.codeListeners.clear()
    this.prepInvalidatedListeners.clear()
  }
}
