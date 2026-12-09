import { randomUUID } from 'node:crypto'

import {
  DIAGNOSTIC_LOG_READ_CONCURRENCY,
  DIAGNOSTIC_LOG_READ_TIMEOUT_MS,
  diagnosticLogReadInputSchema,
  diagnosticLogReadMessageSchema,
  type DiagnosticLogReadInput,
  type DiagnosticLogReadResult,
} from '@pact/contracts'

const CANCEL_GRACE_MS = 1_500

interface PendingDiagnosticLogRequest {
  readonly resolve: (result: DiagnosticLogReadResult) => void
  timer: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal | undefined
  abort?: (() => void) | undefined
  cancelling: boolean
}

export type DiagnosticLogReaderFn = (
  input: DiagnosticLogReadInput,
  signal?: AbortSignal,
) => Promise<DiagnosticLogReadResult>

/**
 * Utility-side reverse-channel client requesting bounded tail reads of Main's
 * 10-slot diagnostic JSONL logs without touching disk or `log-worker.ts`.
 */
export class UtilityDiagnosticLogClient {
  private readonly pending = new Map<string, PendingDiagnosticLogRequest>()
  private disposed = false
  private readonly receive = (event: Electron.MessageEvent): void => {
    const parsed = diagnosticLogReadMessageSchema.safeParse(event.data)
    if (!parsed.success || parsed.data.type !== 'diagnostics.readRecentLogs.response') return
    this.settle(parsed.data.requestId, parsed.data.result)
  }

  constructor(private readonly parentPort: Electron.ParentPort) {
    parentPort.on('message', this.receive)
  }

  readRecentLogs(
    input: DiagnosticLogReadInput,
    signal?: AbortSignal,
  ): Promise<DiagnosticLogReadResult> {
    if (this.disposed || signal?.aborted) {
      return Promise.resolve({
        ok: false,
        code: 'CANCELLED',
        message: 'Diagnostic log read was cancelled before dispatch.',
      })
    }
    const parsed = diagnosticLogReadInputSchema.safeParse(input)
    if (!parsed.success) {
      return Promise.resolve({
        ok: false,
        code: 'IO',
        message: 'Diagnostic log read parameters are invalid.',
      })
    }
    const timeoutMs = Math.max(
      0,
      Math.min(DIAGNOSTIC_LOG_READ_TIMEOUT_MS, parsed.data.deadlineAt - Date.now()),
    )
    if (timeoutMs === 0) {
      return Promise.resolve({
        ok: false,
        code: 'TIMEOUT',
        message: 'Diagnostic log read timed out.',
      })
    }
    if (this.pending.size >= DIAGNOSTIC_LOG_READ_CONCURRENCY) {
      return Promise.resolve({
        ok: false,
        code: 'BUSY',
        message: 'Diagnostic log reader capacity is full.',
      })
    }

    const requestId = randomUUID()
    const message = {
      type: 'diagnostics.readRecentLogs.request' as const,
      requestId,
      input: parsed.data,
    }

    return new Promise((resolve) => {
      const request: PendingDiagnosticLogRequest = {
        resolve,
        timer: setTimeout(() => this.cancel(requestId, 'TIMEOUT'), timeoutMs),
        signal,
        cancelling: false,
      }
      this.pending.set(requestId, request)
      if (signal) {
        request.abort = () => this.cancel(requestId, 'CANCELLED')
        signal.addEventListener('abort', request.abort, { once: true })
      }
      try {
        this.parentPort.postMessage(message)
      } catch {
        this.settle(requestId, {
          ok: false,
          code: 'UNAVAILABLE',
          message: 'Main could not receive the diagnostic log read request.',
        })
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const requestId of Array.from(this.pending.keys())) {
      this.postCancel(requestId)
      this.settle(requestId, {
        ok: false,
        code: 'CANCELLED',
        message: 'Diagnostic log client is shutting down.',
      })
    }
    this.parentPort.removeListener('message', this.receive)
  }

  private cancel(requestId: string, code: 'TIMEOUT' | 'CANCELLED'): void {
    const request = this.pending.get(requestId)
    if (!request || request.cancelling) return
    request.cancelling = true
    clearTimeout(request.timer)
    this.postCancel(requestId)
    request.timer = setTimeout(() => {
      this.settle(requestId, {
        ok: false,
        code,
        message:
          code === 'TIMEOUT'
            ? 'Diagnostic log read timed out.'
            : 'Diagnostic log read was cancelled.',
      })
    }, CANCEL_GRACE_MS)
  }

  private postCancel(requestId: string): void {
    try {
      this.parentPort.postMessage({ type: 'diagnostics.readRecentLogs.cancel', requestId })
    } catch {
      // Main process already exited; local timer settles cleanly.
    }
  }

  private settle(requestId: string, result: DiagnosticLogReadResult): void {
    const request = this.pending.get(requestId)
    if (!request) return
    this.pending.delete(requestId)
    clearTimeout(request.timer)
    if (request.abort) request.signal?.removeEventListener('abort', request.abort)
    request.resolve(result)
  }
}
