import type { UtilityProcess } from 'electron'

import { dirname, join } from 'node:path'

import { directoryFileOperationMessageSchema } from '@pact/contracts'

import type { LogicalIpcTrafficCollector } from '../../shared/logical-ipc-traffic'

import { AgyStorageOperations } from './agy-storage-operations'
import { DirectoryFileOperations } from './directory-file-operations'

const DIRECTORY_REQUEST_LIMIT = 20

/**
 * Owns Utility→Main reverse host channels:
 * - Bounded 20-slot directory file operations with per-child cancellation
 * - Antigravity local SQLite storage helper child bridge
 */
export class HostReverseChannels {
  private readonly directoryOperations: DirectoryFileOperations
  private readonly agyStorageOperations: AgyStorageOperations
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

  cancelSource(source: UtilityProcess): void {
    for (const request of this.directoryRequests.values()) {
      if (request.child === source) request.controller.abort()
    }
    this.agyStorageOperations.cancelSource(source)
  }

  reopenForStart(): void {
    this.directoryOperations.reopen()
    this.agyStorageOperations.reopen()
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
    for (const request of this.directoryRequests.values()) request.controller.abort()
    void this.directoryOperations.dispose().catch(() => undefined)
    void this.agyStorageOperations.dispose().catch(() => undefined)
  }

  async settlement(): Promise<void> {
    await Promise.all([
      this.directoryOperations.settlement(),
      this.agyStorageOperations.settlement().then(() => undefined),
    ])
  }
}
