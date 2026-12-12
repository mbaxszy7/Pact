import type { AgyAcpConnection, AgyIngress, AgyOrderedSessionStream } from '../agy-acp-connection'

import { AgentExecutionError } from '../agent-execution-error'

export class AgyPermissionFrameSync {
  private projectedPermissionSeq = 0
  private streamClosed = false
  private readonly waiters = new Set<() => void>()

  constructor(
    private readonly host: {
      readonly getLatestEnqueuedSeq: () => number
      readonly hasStagedPreBindNotifications: () => boolean
      readonly isDisposed: () => boolean
    },
  ) {}

  readonly isCurrent = (): boolean => {
    if (this.projectedPermissionSeq < this.host.getLatestEnqueuedSeq()) return false
    if (this.host.hasStagedPreBindNotifications()) return false
    return true
  }

  readonly notifyWaiters = (): void => {
    if (this.waiters.size === 0) return
    for (const wake of Array.from(this.waiters)) {
      wake()
    }
  }

  readonly advanceSeq = (seq: number): void => {
    if (seq > this.projectedPermissionSeq) {
      this.projectedPermissionSeq = seq
    }
  }

  readonly markOrderedIngressProcessed = (seq: number | undefined): void => {
    if (seq !== undefined && seq > this.projectedPermissionSeq) {
      this.projectedPermissionSeq = seq
      this.notifyWaiters()
    }
  }

  readonly markStreamClosed = (): void => {
    this.streamClosed = true
    this.notifyWaiters()
  }

  readonly waitForCurrent = (waitSignal: AbortSignal, timeoutMs: number): Promise<boolean> => {
    if (this.isCurrent()) return Promise.resolve(true)
    if (waitSignal.aborted || this.streamClosed || this.host.isDisposed()) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waitSignal.removeEventListener('abort', onAbort)
        this.waiters.delete(check)
        resolve(ok)
      }
      const check = (): void => {
        if (this.isCurrent()) {
          finish(true)
        } else if (waitSignal.aborted || this.streamClosed || this.host.isDisposed()) {
          finish(false)
        }
      }
      const onAbort = (): void => finish(false)
      const timer = setTimeout(() => finish(this.isCurrent()), Math.max(1, timeoutMs))
      waitSignal.addEventListener('abort', onAbort, { once: true })
      this.waiters.add(check)
      check()
    })
  }
}

export class AgyPrePromptIngressDrainer {
  private streamEnd: Extract<AgyIngress, { kind: 'end' }> | undefined
  private drainAbort: AbortController | undefined
  private drainTask: Promise<void> | undefined

  constructor(
    private readonly host: {
      readonly connection: AgyAcpConnection
      readonly sessionStream: AgyOrderedSessionStream | undefined
      readonly resolvedSessionId: string
      readonly onServerRequest: (item: Extract<AgyIngress, { kind: 'server_request' }>) => void
      readonly onNotification: (message: object, sessionId: string) => void
      readonly onIngressProcessed: (seq: number) => void
      readonly onBeforeCloseError: () => void
    },
  ) {}

  start(): void {
    const activePrePromptStream = this.host.sessionStream
    if (!activePrePromptStream) return
    const drainAbort = new AbortController()
    this.drainAbort = drainAbort
    this.drainTask = (async () => {
      while (!drainAbort.signal.aborted && !this.streamEnd) {
        this.drainBuffered()
        if (drainAbort.signal.aborted || this.streamEnd) break
        let nextItem: AgyIngress
        try {
          // oxlint-disable-next-line no-await-in-loop -- Drain trailing session/load replay continuously across pre-prompt setup.
          nextItem = await activePrePromptStream.nextIngress(undefined, drainAbort.signal)
        } catch (err) {
          if (drainAbort.signal.aborted) break
          this.streamEnd ??= {
            kind: 'end',
            seq: 0,
            cause: 'transport',
            incomplete: true,
            detail: err instanceof Error ? err.message : String(err),
          }
          break
        }
        this.handleItem(nextItem)
      }
    })()
  }

  readonly stop = async (drainRemaining = true): Promise<void> => {
    const abort = this.drainAbort
    const task = this.drainTask
    this.drainAbort = undefined
    this.drainTask = undefined
    abort?.abort()
    if (task) {
      await task.catch(() => undefined)
    }
    if (drainRemaining) {
      this.drainBuffered()
    }
  }

  async throwIfClosed(): Promise<void> {
    if (!this.streamEnd && this.host.connection.isOpen) return
    await this.stop(false)
    this.host.onBeforeCloseError()
    if (this.host.connection.closeReason instanceof AgentExecutionError) {
      throw this.host.connection.closeReason
    }
    throw new AgentExecutionError(
      this.streamEnd?.cause === 'deadline' ? 'transient_transport' : 'agent_process_crash',
      this.streamEnd?.detail ??
        this.host.connection.closeReason?.message ??
        'Antigravity ACP connection closed before prompt dispatch.',
      this.streamEnd?.cause === 'deadline',
    )
  }

  private handleItem(item: AgyIngress): boolean {
    if (item.kind === 'end') {
      this.streamEnd ??= item
      return false
    }
    if (item.kind === 'server_request') {
      this.host.onServerRequest(item)
      return true
    }
    if (item.kind === 'reply') {
      this.host.onIngressProcessed(item.seq)
      return true
    }
    if (item.kind === 'notification') {
      this.host.onNotification(item.message, this.host.resolvedSessionId)
      this.host.onIngressProcessed(item.seq)
    }
    return true
  }

  private drainBuffered(): void {
    const stream = this.host.sessionStream
    if (!stream || this.streamEnd) return
    while (true) {
      const item = stream.shift()
      if (!item) break
      if (!this.handleItem(item)) break
    }
  }
}
