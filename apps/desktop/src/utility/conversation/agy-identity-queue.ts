import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES,
  AGY_STORAGE_IDENTITY_MAX_QUEUE_ITEMS,
  agyStorageChildToUtilityMessageSchema,
  agyStoragePortReadyMessageSchema,
  agyStoragePortRequestMessageSchema,
  agyStoragePortResultAckMessageSchema,
  ipcTrafficMeasurementSchema,
  runFailureKindSchema,
  type AgyStorageCancelReason,
  type AgyStorageOpenRequest,
  type AgyStorageRequestByAction,
  type AgyStorageWorkerKey,
  type AgyStorageWorkerClosedEvent,
  type AgyTrajectoryIdentityResultPayload,
} from '@pact/contracts'
import {
  logicalIpcMeasurement,
  type LogicalIpcTrafficCollector,
} from '@pact/shared/logical-ipc-traffic'

import type {
  AgyStorageControl,
  AgyStorageHandle,
  AgyStorageJobPort,
  AgyStorageTransport,
} from './agy-storage-runner'

import { AgentExecutionError, NativeCapacityError } from './agent-execution-error'
import {
  NativeWorkingMemory,
  NATIVE_OWNER_WORKING_BYTES,
  type NativeMemoryReservation,
} from './native-working-memory'

export type IdentityOpen = AgyStorageOpenRequest & { workerKey: AgyStorageWorkerKey }
export interface IdentityLease {
  readonly opened: Promise<AgyStorageJobPort>
  // Undefined is a confirmed pre-admission rejection, with no physical worker.
  readonly workerExited: Promise<AgyStorageWorkerClosedEvent | undefined>
  readonly pid?: number
  readonly stopping?: boolean
  release(): Promise<boolean>
  retire(reason: AgyStorageCancelReason): void
  cancel(reason: AgyStorageCancelReason): void
}

type Input = AgyStorageRequestByAction['read-agy-trajectory-identity']
type Result = AgyTrajectoryIdentityResultPayload

const POST_RESULT_EXIT_GRACE_MS = 2_000
const POST_EXIT_PORT_DRAIN_MS = 50

interface Request {
  input: Input
  control: AgyStorageControl
  transport: AgyStorageTransport
  traffic: LogicalIpcTrafficCollector | undefined
  bytes: number
  result: PromiseWithResolvers<Result>
  physical: PromiseWithResolvers<void>
  detach: () => void
  reservation?: NativeMemoryReservation | undefined
  exitGuard?: ReturnType<typeof setTimeout>
  reusing: boolean
  observed: boolean
  port?: AgyStorageJobPort
  state:
    | 'queued'
    | 'opening'
    | 'reading'
    | 'awaiting_ready'
    | 'releasing'
    | 'draining'
    | 'draining_exit'
    | 'stopping'
    | 'done'
}

interface Worker {
  key: AgyStorageWorkerKey
  dir: string
  transport: AgyStorageTransport
  lease: IdentityLease
  stopping: boolean
  traffic: LogicalIpcTrafficCollector | undefined
  settleTraffic: (() => void) | undefined
  drained: PromiseWithResolvers<void>
}

function cleanupDirectory(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* Best-effort cleanup after exit. */
  }
}

/** Serial owner of the identity queue, active reservation and worker-scoped staging. */
export class AgyIdentityQueue {
  private readonly queue: Request[] = []
  private bytes = 0
  private current: Request | undefined
  private worker: Worker | undefined
  private disposed = false

  constructor(
    private readonly abortError: () => Error,
    private readonly timeoutError: () => Error,
    private readonly observe: (signal: AbortSignal, physical: Promise<void>) => void,
  ) {}

  get active(): boolean {
    return Boolean(
      this.current || this.queue.length || this.worker?.stopping || this.worker?.lease.stopping,
    )
  }

  start(
    input: Input,
    control: AgyStorageControl,
    transport: AgyStorageTransport,
    traffic: LogicalIpcTrafficCollector | undefined,
  ): AgyStorageHandle<Result> {
    if (this.disposed) {
      return {
        result: Promise.reject(this.abortError()),
        physical: Promise.resolve(),
        cancel: () => undefined,
      }
    }
    if (control.signal.aborted) {
      return {
        result: Promise.reject(
          control.signal.reason !== undefined ? control.signal.reason : this.abortError(),
        ),
        physical: Promise.resolve(),
        cancel: () => undefined,
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(input))
    // Keep the FIFO head's place until the warm lease actually opens.
    const opening =
      this.current?.state === 'opening' && this.current.reusing ? this.current : undefined
    if (
      this.queue.length + (opening ? 1 : 0) >= AGY_STORAGE_IDENTITY_MAX_QUEUE_ITEMS ||
      this.bytes + (opening?.bytes ?? 0) + bytes > AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES
    ) {
      return {
        result: Promise.reject(new NativeCapacityError('Antigravity identity queue is full.')),
        physical: Promise.resolve(),
        cancel: () => undefined,
      }
    }
    const abort = () => this.cancel(request, 'aborted')
    const timer = setTimeout(
      () => this.cancel(request, 'timeout'),
      Math.max(0, control.deadlineAt - Date.now()),
    )
    const request: Request = {
      input,
      control,
      transport,
      traffic,
      bytes,
      state: 'queued',
      reusing: false,
      observed: false,
      result: Promise.withResolvers<Result>(),
      physical: Promise.withResolvers<void>(),
      detach: () => {
        clearTimeout(timer)
        control.signal.removeEventListener('abort', abort)
      },
    }
    control.signal.addEventListener('abort', abort, { once: true })
    this.queue.push(request)
    this.bytes += bytes
    this.pump()
    return {
      result: request.result.promise,
      physical: request.physical.promise,
      cancel: (reason = 'aborted') => this.cancel(request, reason),
    }
  }

  private cancelError(request: Request, reason: AgyStorageCancelReason): unknown {
    if (reason === 'timeout') return this.timeoutError()
    const { signal } = request.control
    if (reason === 'aborted' && signal.aborted && signal.reason !== undefined) return signal.reason
    return this.abortError()
  }

  private cancel(request: Request, reason: AgyStorageCancelReason, error?: unknown): void {
    if (request.state === 'done' || request.state === 'stopping') return
    request.result.reject(error ?? this.cancelError(request, reason))
    if (request.state === 'draining_exit') return this.finish(request)
    if (request.state === 'queued') {
      this.queue.splice(this.queue.indexOf(request), 1)
      this.bytes -= request.bytes
      this.finish(request)
      return
    }
    request.state = 'stopping'
    const worker = this.worker
    if (!worker) {
      this.finish(request)
      return
    }
    worker.stopping = true
    worker.lease.cancel(reason)
    // A release response can cross cancellation after Main has already gone idle.
    worker.lease.retire(reason)
  }

  private finish(request: Request): void {
    if (request.state === 'done') return
    request.state = 'done'
    clearTimeout(request.exitGuard)
    request.detach()
    request.port?.close()
    request.reservation?.release()
    if (this.current === request) this.current = undefined
    request.physical.resolve()
    this.pump()
  }

  private requeueWarmOpen(request: Request, worker: Worker): boolean {
    if (
      this.current !== request ||
      request.state !== 'opening' ||
      !request.reusing ||
      this.disposed ||
      request.control.signal.aborted ||
      Date.now() >= request.control.deadlineAt
    )
      return false

    // No request bytes reached the child. Retain the original timer, signal and physical receipt.
    request.reservation?.release()
    request.reservation = undefined
    this.current = undefined
    request.state = 'queued'
    this.queue.unshift(request)
    this.bytes += request.bytes
    worker.stopping = true
    if (this.worker === worker) worker.lease.retire('generation_changed')
    else this.pump()
    return true
  }

  private track(worker: Worker): void {
    // Exactly one continuation per PID, regardless of the number of successful leases.
    void worker.lease.workerExited.then((event) => {
      if (this.worker !== worker) return undefined
      this.worker = undefined
      cleanupDirectory(worker.dir)
      // Some startup failures report a real child only at the exit boundary.
      if (event && !worker.settleTraffic) worker.settleTraffic = worker.traffic?.beginTransport()
      worker.settleTraffic?.()
      worker.drained.resolve()
      const request = this.current
      if (request) {
        // An idle exit can arrive ahead of the rejected reuse-only open.
        if (event && !event.jobKey && this.requeueWarmOpen(request, worker)) return undefined
        if (
          request.state === 'reading' &&
          request.port &&
          event &&
          !event.timedOut &&
          !event.cancelled
        ) {
          // Main can report exit before the terminal packet reaches the dedicated job port.
          request.state = 'draining_exit'
          request.exitGuard = setTimeout(() => {
            if (request.state !== 'draining_exit') return
            request.result.reject(new Error('Antigravity identity worker ended without a result.'))
            this.finish(request)
          }, POST_EXIT_PORT_DRAIN_MS)
          request.exitGuard.unref()
          return undefined
        }
        request.result.reject(
          event?.timedOut
            ? this.timeoutError()
            : event?.cancelled
              ? this.cancelError(request, 'aborted')
              : new Error('Antigravity identity worker ended without a result.'),
        )
        this.finish(request)
      } else this.pump()
      return undefined
    })
  }

  private pump(): void {
    if (this.disposed || this.current || this.worker?.stopping || this.worker?.lease.stopping)
      return
    const request = this.queue[0]
    if (!request) return
    const { control, input, transport, traffic } = request
    const previous = this.worker
    const reusing = Boolean(previous)
    if (previous && previous.transport !== transport) {
      previous.stopping = true
      previous.lease.retire('generation_changed')
      return
    }
    this.queue.shift()
    this.bytes -= request.bytes
    this.current = request
    request.state = 'opening'
    request.reusing = reusing
    let leaseStarted = false
    let dir = previous?.dir
    try {
      if (control.signal.aborted) throw this.cancelError(request, 'aborted')
      if (Date.now() >= control.deadlineAt) throw this.timeoutError()
      request.reservation = new NativeWorkingMemory().reserve(NATIVE_OWNER_WORKING_BYTES)
      const workerKey = previous?.key ?? {
        version: 1 as const,
        generation: transport.generation,
        workerId: randomUUID(),
      }
      if (!dir) {
        dir = mkdtempSync(join(tmpdir(), 'pact-agy-stage-'))
        chmodSync(dir, 0o700)
      }
      const jobKey = {
        version: 1 as const,
        generation: transport.generation,
        requestId: randomUUID(),
      }
      const wire = agyStoragePortRequestMessageSchema.parse({
        type: 'request',
        jobKey,
        deadlineAt: control.deadlineAt,
        input: { ...input, tempStagingDir: dir },
        ...(traffic ? { measure: true } : {}),
      })
      const lease = transport.openIdentityRequest!({
        type: 'agy-storage.open.request',
        jobKey,
        workerKey,
        action: input.action,
        deadlineAt: control.deadlineAt,
        workingBytes: NATIVE_OWNER_WORKING_BYTES,
      })
      const worker: Worker = previous ?? {
        key: workerKey,
        dir,
        transport,
        lease,
        stopping: false,
        traffic,
        settleTraffic: undefined,
        drained: Promise.withResolvers<void>(),
      }
      leaseStarted = true
      worker.lease = lease
      this.worker = worker
      if (!previous) this.track(worker)
      void lease.opened.then(
        (port) => {
          if (this.worker === worker) worker.settleTraffic ??= worker.traffic?.beginTransport()
          if (this.worker !== worker || request.state !== 'opening') {
            port.close()
            return undefined
          }
          request.port = port
          request.state = 'reading'
          try {
            port.onMessage((raw) => this.receive(request, worker, jobKey.requestId, raw))
            if (Date.now() >= control.deadlineAt) {
              this.cancel(request, 'timeout')
              return undefined
            }
            const measurement = traffic ? logicalIpcMeasurement(wire) : undefined
            port.postMessage(wire)
            if (measurement)
              traffic?.recordMeasurement('utility-native-fork.init', 'business', measurement)
          } catch (error) {
            traffic?.invalidate('transport_error')
            this.cancel(request, 'protocol_error', error)
          }
          return undefined
        },
        (error: unknown) => {
          if (this.worker !== worker || request.state !== 'opening') return
          const code = error instanceof Error ? Reflect.get(error, 'code') : undefined
          if (code === 'TIMEOUT') return this.cancel(request, 'timeout')
          if (code === 'CANCELLED') return this.cancel(request, 'aborted')
          if (code === 'DISPOSED') return this.cancel(request, 'disposed')
          if (
            reusing &&
            error instanceof Error &&
            !Reflect.get(error, 'admitted') &&
            (code === 'GENERATION_MISMATCH' ||
              code === 'CAPACITY_EXCEEDED' ||
              code === 'WORKER_EXITED') &&
            this.requeueWarmOpen(request, worker)
          )
            return
          this.cancel(request, 'protocol_error', error)
        },
      )
      if (!previous && lease.pid !== undefined) worker.settleTraffic = traffic?.beginTransport()
      if (!request.observed) {
        request.observed = true
        this.observe(control.signal, request.physical.promise)
      }
    } catch (error) {
      if (leaseStarted) {
        this.cancel(request, 'protocol_error', error)
        return
      }
      if (!previous && dir) cleanupDirectory(dir)
      request.result.reject(error)
      this.finish(request)
    }
  }

  private receive(request: Request, worker: Worker, id: string, raw: unknown): void {
    if (request !== this.current || request.state === 'stopping') return
    const drainingExit = request.state === 'draining_exit'
    if (!drainingExit && this.worker !== worker) return
    const { traffic, port } = request
    const invalid = (): void => {
      traffic?.invalidate('unvalidated_message')
      this.cancel(
        request,
        'protocol_error',
        new Error('Invalid Antigravity identity worker response.'),
      )
    }
    if (!port || !raw || typeof raw !== 'object') return invalid()
    if (request.state === 'awaiting_ready') {
      const ready = agyStoragePortReadyMessageSchema.safeParse(raw)
      if (
        !ready.success ||
        ready.data.jobKey.requestId !== id ||
        ready.data.jobKey.generation !== worker.key.generation ||
        ready.data.workerKey.workerId !== worker.key.workerId ||
        ready.data.workerKey.generation !== worker.key.generation
      )
        return invalid()
      traffic?.record('native-fork-utility.reply', 'control', ready.data)
      request.state = 'releasing'
      void worker.lease.release().then(
        (ok) => {
          if (request.state !== 'releasing') return undefined
          if (!ok) this.cancel(request, 'protocol_error')
          else this.finish(request)
          return undefined
        },
        (error: unknown) => this.cancel(request, 'protocol_error', error),
      )
      return
    }
    if (request.state !== 'reading' && !drainingExit) return invalid()
    if (traffic) {
      const measurement = ipcTrafficMeasurementSchema.safeParse(Reflect.get(raw, 'ipcMeasurement'))
      if (measurement.success)
        traffic.recordMeasurement('native-fork-utility.reply', 'business', measurement.data)
      else traffic.invalidate('unvalidated_message')
    }
    const parsed = agyStorageChildToUtilityMessageSchema.safeParse(
      Object.fromEntries(Object.entries(raw).filter(([key]) => key !== 'ipcMeasurement')),
    )
    if (
      !parsed.success ||
      parsed.data.jobKey.requestId !== id ||
      parsed.data.jobKey.generation !== worker.key.generation
    )
      return invalid()
    if (Date.now() >= request.control.deadlineAt) return this.cancel(request, 'timeout')
    const msg = parsed.data
    if (msg.type === 'error') {
      request.result.reject(
        Object.assign(
          new AgentExecutionError(
            runFailureKindSchema.safeParse(msg.errorKind).data ?? 'protocol_error',
            msg.message,
            false,
          ),
          { code: msg.code },
        ),
      )
    } else if (
      msg.type === 'result' &&
      msg.action === 'read-agy-trajectory-identity' &&
      msg.result.nativeSessionId === request.input.nativeSessionId
    ) {
      request.result.resolve(msg.result)
    } else return invalid()
    if (drainingExit) return this.finish(request)
    const reusable =
      msg.type === 'result' &&
      msg.reusable === true &&
      msg.result.status !== 'invalid' &&
      msg.result.status !== 'budget_exceeded'
    request.state = reusable ? 'awaiting_ready' : 'draining'
    try {
      const ack = agyStoragePortResultAckMessageSchema.parse({
        type: 'result_ack',
        jobKey: msg.jobKey,
      })
      port.postMessage(ack)
      traffic?.record('utility-native-fork.control', 'control', ack)
    } catch (error) {
      traffic?.invalidate('transport_error')
      this.cancel(request, 'protocol_error', error)
      return
    }
    if (!reusable) {
      worker.stopping = true
      const remaining = Math.max(0, request.control.deadlineAt - Date.now())
      request.exitGuard = setTimeout(
        () => {
          if (request.state === 'draining') worker.lease.retire('aborted')
        },
        Math.min(POST_RESULT_EXIT_GRACE_MS, remaining),
      )
      request.exitGuard.unref()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    while (this.queue.length) this.cancel(this.queue[0]!, 'disposed')
    if (this.current) this.cancel(this.current, 'disposed')
    const worker = this.worker
    if (worker) {
      worker.stopping = true
      worker.lease.retire('disposed')
      await worker.drained.promise
    }
  }
}
