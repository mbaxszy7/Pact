import type { UtilityProcess } from 'electron'

import { dirname, join } from 'node:path'

import {
  directoryFileOperationMessageSchema,
  RELAY_CREDENTIAL_TIMEOUT_MS,
  type RelayCredentialReceipt,
  type RelayCredentialReveal,
  type RelayCredentialRevealed,
  type RelayCredentialSave,
  type RelayCredentialStored,
  type RelayCredentialWrite,
  type RpcResult,
} from '@pact/contracts'

import type { LogicalIpcTrafficCollector } from '../../shared/logical-ipc-traffic'

import { RelayCredentialCrypto } from '../modules/settings/relay-credential-crypto'
import { AgyStorageOperations } from './agy-storage-operations'
import { DirectoryFileOperations } from './directory-file-operations'

const DIRECTORY_REQUEST_LIMIT = 20

/**
 * Owns Utility→Main reverse host channels:
 * - Bounded 20-slot directory file operations with per-child cancellation
 * - OS-backed Relay credential encryption/decryption bridge
 * - Antigravity local SQLite storage helper child bridge
 */
export class HostReverseChannels {
  private readonly directoryOperations: DirectoryFileOperations
  private readonly agyStorageOperations: AgyStorageOperations
  private readonly relayCrypto = new RelayCredentialCrypto()
  private readonly directoryRequests = new Map<
    string,
    { child: UtilityProcess; controller: AbortController }
  >()

  constructor(utilityScriptPath: string, isPackaged: boolean) {
    const utilityDir = dirname(utilityScriptPath)
    this.directoryOperations = new DirectoryFileOperations(
      join(utilityDir, 'workspace-directory-worker.js'),
    )
    this.agyStorageOperations = new AgyStorageOperations(join(utilityDir, 'agy-storage-child.js'), {
      isPackaged,
    })
  }

  configureDirectoryTraffic(collector: LogicalIpcTrafficCollector | undefined): void {
    this.directoryOperations.configureTraffic(collector)
  }

  configureAgyTraffic(collector: LogicalIpcTrafficCollector | undefined): void {
    this.agyStorageOperations.configureTraffic(collector)
  }

  receivePreDiagnostic(
    source: UtilityProcess,
    message: unknown,
    isActiveChild: () => boolean,
  ): boolean {
    if (this.relayCrypto.receive(source, message, isActiveChild)) return true
    if (this.agyStorageOperations.receive(source, message, isActiveChild)) return true
    return false
  }

  receiveDirectoryOperation(
    source: UtilityProcess,
    message: unknown,
    isCurrentChild: () => boolean,
    traffic: LogicalIpcTrafficCollector | undefined,
  ): boolean {
    const directory = directoryFileOperationMessageSchema.safeParse(message)
    if (!directory.success) return false
    traffic?.record('utility-main.control', 'business', message)
    if (!isCurrentChild()) return true

    if (directory.data.type === 'workspace.directory.cancel') {
      const pending = this.directoryRequests.get(directory.data.requestId)
      if (pending?.child === source) pending.controller.abort()
      return true
    }

    if (directory.data.type === 'workspace.directory.request') {
      const { requestId, input } = directory.data
      if (this.directoryRequests.has(requestId)) return true
      if (this.directoryRequests.size >= DIRECTORY_REQUEST_LIMIT) {
        try {
          const packet = directoryFileOperationMessageSchema.parse({
            type: 'workspace.directory.response',
            requestId,
            result: {
              ok: false,
              code: 'TOO_LARGE',
              message: 'The directory request capacity is full.',
            },
          })
          source.postMessage(packet)
          traffic?.record('main-utility.control', 'business', packet)
        } catch {
          traffic?.invalidate('transport_error')
          /* The requesting core has exited. */
        }
        return true
      }

      const controller = new AbortController()
      const pending = { child: source, controller }
      this.directoryRequests.set(requestId, pending)
      void this.directoryOperations
        .execute(input, controller.signal)
        .then((result) => {
          if (isCurrentChild()) {
            try {
              const packet = directoryFileOperationMessageSchema.parse({
                type: 'workspace.directory.response',
                requestId,
                result,
              })
              source.postMessage(packet)
              traffic?.record('main-utility.control', 'business', packet)
            } catch {
              traffic?.invalidate('transport_error')
              /* A departed core cannot receive a result; its request is never forwarded to a replacement. */
            }
          }
          return undefined
        })
        .finally(() => {
          if (this.directoryRequests.get(requestId) === pending) {
            this.directoryRequests.delete(requestId)
          }
        })
    }
    return true
  }

  saveRelayApiKey(
    input: RelayCredentialSave,
    context: {
      readonly source: UtilityProcess
      readonly isCurrent: () => boolean
      readonly write: (
        encrypted: RelayCredentialWrite,
      ) => Promise<RpcResult<RelayCredentialReceipt>>
    },
  ): Promise<RpcResult<RelayCredentialReceipt>> {
    return this.relayCrypto.save(input, {
      source: context.source,
      deadlineAt: Math.min(input.deadlineAt, Date.now() + RELAY_CREDENTIAL_TIMEOUT_MS),
      isCurrent: context.isCurrent,
      write: context.write,
    })
  }

  revealRelayApiKey(
    input: RelayCredentialReveal,
    context: {
      readonly source: UtilityProcess
      readonly isCurrent: () => boolean
      readonly read: (request: RelayCredentialReveal) => Promise<RpcResult<RelayCredentialStored>>
    },
  ): Promise<RpcResult<RelayCredentialRevealed>> {
    return this.relayCrypto.reveal(input, {
      source: context.source,
      isCurrent: context.isCurrent,
      read: context.read,
    })
  }

  cancelSource(source: UtilityProcess): void {
    for (const request of this.directoryRequests.values()) {
      if (request.child === source) request.controller.abort()
    }
    this.relayCrypto.cancelSource(source)
    this.agyStorageOperations.cancelSource(source)
  }

  reopenForStart(): void {
    this.relayCrypto.reopen()
    this.directoryOperations.reopen()
    this.agyStorageOperations.reopen()
  }

  disposeRelayCrypto(): void {
    this.relayCrypto.dispose()
  }

  relayCryptoSettlement(deadline?: number): Promise<boolean> {
    return this.relayCrypto.settlement(deadline)
  }

  async directorySettlement(deadline?: number): Promise<boolean> {
    const settled = this.directoryOperations.settlement().then(() => true)
    if (deadline === undefined) return settled
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, deadline - performance.now()))
    })
    try {
      return await Promise.race([settled, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  agyStorageSettlement(deadline?: number): Promise<boolean> {
    return this.agyStorageOperations.settlement(deadline)
  }

  disposeAll(): void {
    this.relayCrypto.dispose()
    for (const request of this.directoryRequests.values()) request.controller.abort()
    void this.directoryOperations.dispose().catch(() => undefined)
    void this.agyStorageOperations.dispose().catch(() => undefined)
  }

  async settlement(): Promise<void> {
    await Promise.all([
      this.relayCrypto.settlement(),
      this.directoryOperations.settlement(),
      this.agyStorageOperations.settlement().then(() => undefined),
    ])
  }
}
