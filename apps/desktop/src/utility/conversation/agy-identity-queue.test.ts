import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRunStopAbortReason } from '@pact/agent-runtime'
import {
  AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES,
  AGY_STORAGE_IDENTITY_MAX_QUEUE_ITEMS,
  agyStorageOpenRequestSchema,
  agyStoragePortReadyMessageSchema,
  agyStoragePortRequestMessageSchema,
  agyStoragePortResultAckMessageSchema,
  agyStoragePortResultMessageSchema,
  agyStorageReleaseRequestSchema,
  agyStorageRetireRequestSchema,
  type AgyStorageJobKey,
  type AgyStorageOpenRequest,
  type AgyStorageWorkerKey,
  type AgyTrajectoryIdentityResultPayload,
} from '@pact/contracts'
import { logicalIpcMeasurement, LogicalIpcWorkerTraffic } from '@pact/shared/logical-ipc-traffic'

import { NativeCapacityError } from './agent-execution-error'
import { AgyIdentityQueue } from './agy-identity-queue'
import {
  AgyStorageRunner,
  ElectronParentPortAgyStorageTransport,
  NodeChildProcessAgyStorageTransport,
  type AgyStorageHandle,
  type AgyStorageTransport,
} from './agy-storage-runner'
import { NATIVE_OWNER_WORKING_BYTES, nativeWorkingMemoryDiagnostics } from './native-working-memory'

class FakeElectronPort {
  private readonly listeners = new Set<(event: { data: unknown }) => void>()
  readonly sent: unknown[] = []
  started = false
  closed = false

  on(_event: 'message', listener: (event: { data: unknown }) => void): this {
    this.listeners.add(listener)
    return this
  }

  removeListener(_event: 'message', listener: (event: { data: unknown }) => void): this {
    this.listeners.delete(listener)
    return this
  }

  postMessage(message: unknown): void {
    this.sent.push(message)
  }

  emitMessage(data: unknown): void {
    for (const listener of Array.from(this.listeners)) listener({ data })
  }

  start(): void {
    this.started = true
  }

  close(): void {
    this.closed = true
  }
}

function messageType(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const type = Reflect.get(message, 'type')
  return typeof type === 'string' ? type : undefined
}

function findLastOpenRequest(messages: readonly unknown[]): AgyStorageOpenRequest {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const parsed = agyStorageOpenRequestSchema.safeParse(messages[i])
    if (parsed.success) return parsed.data
  }
  throw new Error('Expected at least one agy-storage.open.request message.')
}

function createElectronHarness() {
  const postedToMain: unknown[] = []
  const transport = new ElectronParentPortAgyStorageTransport({
    postMessage(message: unknown) {
      postedToMain.push(message)
    },
  })
  const traffic = new LogicalIpcWorkerTraffic(['utility-native-fork'], randomUUID())
  const runner = new AgyStorageRunner({ transport, ipcTraffic: traffic })
  return { postedToMain, transport, traffic, runner }
}

function identityRequest(nativeSessionId = randomUUID(), storageRoot = '/tmp/agy-test') {
  return {
    action: 'read-agy-trajectory-identity' as const,
    cwd: '/tmp/workspace',
    storageRoot,
    nativeSessionId,
  }
}

function makeMeasuredResult(
  jobKey: AgyStorageJobKey,
  nativeSessionId: string,
  overrides: {
    status?: 'ok' | 'missing' | 'invalid' | 'budget_exceeded'
    stepCount?: number
    reusable?: boolean
  } = {},
) {
  const status = overrides.status ?? 'ok'
  const base =
    status === 'ok'
      ? {
          type: 'result' as const,
          jobKey,
          action: 'read-agy-trajectory-identity' as const,
          ...(overrides.reusable !== undefined ? { reusable: overrides.reusable } : {}),
          result: {
            nativeSessionId,
            status: 'ok' as const,
            trajectoryId: `traj-${nativeSessionId.slice(0, 8)}`,
            stepCount: overrides.stepCount ?? 2,
          },
        }
      : {
          type: 'result' as const,
          jobKey,
          action: 'read-agy-trajectory-identity' as const,
          ...(overrides.reusable !== undefined ? { reusable: overrides.reusable } : {}),
          result: {
            nativeSessionId,
            status,
          },
        }
  const validated = agyStoragePortResultMessageSchema.parse(base)
  return { ...validated, ipcMeasurement: logicalIpcMeasurement(validated) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('AgyIdentityQueue and ElectronParentPortAgyStorageTransport reusable lifecycle', () => {
  it('reuses a single worker across sequential requests via result -> result_ack -> ready -> release handshake, releases active memory immediately when idle, and cleans staging dir only after worker.closed.event', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, traffic, runner } = createElectronHarness()

    const sid1 = randomUUID()
    const sid2 = randomUUID()
    const handle1 = runner.start(identityRequest(sid1), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })

    // 1. Cold open posts open.request with workerKey and without reuseOnly, holding 128 MiB.
    expect(postedToMain).toHaveLength(1)
    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    expect(open1.workerKey).toBeDefined()
    expect(open1.reuseOnly).toBeUndefined()
    const workerKey = open1.workerKey!
    expect(runner.active).toBe(true)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )

    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))
    const wire1 = agyStoragePortRequestMessageSchema.parse(port1.sent[0])
    const stagingDir = wire1.input.tempStagingDir!
    expect(existsSync(stagingDir)).toBe(true)

    // Child sends reusable result -> Utility resolves result, sends result_ack, waits for ready before release.request!
    port1.emitMessage(makeMeasuredResult(open1.jobKey, sid1, { reusable: true, stepCount: 4 }))
    await expect(handle1.result).resolves.toMatchObject({ status: 'ok', stepCount: 4 })
    expect(agyStoragePortResultAckMessageSchema.parse(port1.sent[1])).toEqual({
      type: 'result_ack',
      jobKey: open1.jobKey,
    })
    // Release MUST NOT be sent before child confirms ready!
    expect(postedToMain).toHaveLength(1)

    // Child sends ready -> Utility posts release.request; physical & memory stay held until release.response(ok: true).
    port1.emitMessage(
      agyStoragePortReadyMessageSchema.parse({
        type: 'ready',
        workerKey,
        jobKey: open1.jobKey,
      }),
    )
    expect(postedToMain).toHaveLength(2)
    expect(agyStorageReleaseRequestSchema.parse(postedToMain[1])).toEqual({
      type: 'agy-storage.release.request',
      workerKey,
      jobKey: open1.jobKey,
    })
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )

    transport.consume({
      type: 'agy-storage.release.response',
      workerKey,
      jobKey: open1.jobKey,
      ok: true,
    })
    await handle1.physical
    expect(port1.closed).toBe(true)
    expect(runner.active).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    // Staging directory stays alive across clean idle until physical exit!
    expect(existsSync(stagingDir)).toBe(true)

    // 2. Second request reuses same workerKey with reuseOnly: true and same stagingDir!
    const handle2 = runner.start(identityRequest(sid2), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    expect(postedToMain).toHaveLength(3)
    const open2 = agyStorageOpenRequestSchema.parse(postedToMain[2])
    expect(open2.workerKey).toEqual(workerKey)
    expect(open2.reuseOnly).toBe(true)

    const port2 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open2.jobKey }, [
      port2,
    ])
    await vi.waitFor(() => expect(port2.sent).toHaveLength(1))
    const wire2 = agyStoragePortRequestMessageSchema.parse(port2.sent[0])
    expect(wire2.input.tempStagingDir).toBe(stagingDir)

    port2.emitMessage(makeMeasuredResult(open2.jobKey, sid2, { reusable: true, stepCount: 9 }))
    await expect(handle2.result).resolves.toMatchObject({ status: 'ok', stepCount: 9 })
    port2.emitMessage({ type: 'ready', workerKey, jobKey: open2.jobKey })
    transport.consume({
      type: 'agy-storage.release.response',
      workerKey,
      jobKey: open2.jobKey,
      ok: true,
    })
    await handle2.physical
    expect(runner.active).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    // 3. Dispose retires idle worker, waits for worker.closed.event, cleans stagingDir, settles 1 transport.
    let disposed = false
    const disposePromise = runner.dispose().then(() => {
      disposed = true
      return undefined
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    expect(agyStorageRetireRequestSchema.parse(postedToMain.at(-1))).toEqual({
      type: 'agy-storage.retire.request',
      workerKey,
      reason: 'disposed',
    })
    expect(existsSync(stagingDir)).toBe(true)

    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await disposePromise
    expect(disposed).toBe(true)
    expect(existsSync(stagingDir)).toBe(false)

    // Further requests after dispose reject immediately.
    const rejectedAfterDispose = runner.start(identityRequest(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    await expect(rejectedAfterDispose.result).rejects.toThrow(/cancel/iu)

    const snap = traffic.snapshots()[0]
    expect(snap?.complete).toBe(true)
    expect(snap?.startedTransports).toBe(1)
    expect(snap?.settledTransports).toBe(1)
  })

  it.each(['open-reject-first', 'worker-closed-first'] as const)(
    'transparently requeues a warm open at the FIFO head without failing the caller when Main idle TTL expires (%s)',
    async (order) => {
      const { postedToMain, transport, runner } = createElectronHarness()
      const observedPhysical: Promise<void>[] = []
      runner.addPhysicalOperationObserver((_sig, physical) => {
        observedPhysical.push(physical)
      })

      // Warm up worker #1 and return it to IDLE.
      const sid1 = randomUUID()
      const h1 = runner.start(identityRequest(sid1), {
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000,
      })
      const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
      const workerKey1 = open1.workerKey!
      const port1 = new FakeElectronPort()
      transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
        port1,
      ])
      await vi.waitFor(() => expect(port1.sent).toHaveLength(1))
      const dir1 = agyStoragePortRequestMessageSchema.parse(port1.sent[0]).input.tempStagingDir!
      port1.emitMessage(makeMeasuredResult(open1.jobKey, sid1, { reusable: true }))
      await h1.result
      port1.emitMessage({ type: 'ready', workerKey: workerKey1, jobKey: open1.jobKey })
      transport.consume({
        type: 'agy-storage.release.response',
        workerKey: workerKey1,
        jobKey: open1.jobKey,
        ok: true,
      })
      await h1.physical
      expect(observedPhysical).toHaveLength(1)

      // Start warm request #2 AND queue request #3 behind it to verify FIFO head preservation!
      const sid2 = randomUUID()
      const sid3 = randomUUID()
      const h2 = runner.start(identityRequest(sid2), {
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000,
      })
      const h3 = runner.start(identityRequest(sid3), {
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 10_000,
      })
      const warmOpen2 = agyStorageOpenRequestSchema.parse(postedToMain[2])
      expect(warmOpen2.reuseOnly).toBe(true)
      expect(warmOpen2.workerKey).toEqual(workerKey1)
      expect(observedPhysical).toHaveLength(2)

      // Deliver idle-expiry race in both possible IPC orders.
      const rejectOpen = {
        type: 'agy-storage.open.response' as const,
        ok: false as const,
        jobKey: warmOpen2.jobKey,
        code: 'GENERATION_MISMATCH' as const,
        message: 'Antigravity identity worker already exited.',
      }
      const idleClosed = {
        type: 'agy-storage.worker.closed.event' as const,
        workerKey: workerKey1,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
      }
      if (order === 'open-reject-first') {
        transport.consume(rejectOpen)
        await Promise.resolve()
        transport.consume(idleClosed)
      } else {
        transport.consume(idleClosed)
        await Promise.resolve()
        transport.consume(rejectOpen)
      }

      // Queue must clean old dir1 and transparently issue a cold open for request #2 (BEFORE #3!) on worker #2.
      await vi.waitFor(() => {
        const opens = postedToMain
          .map((m) => agyStorageOpenRequestSchema.safeParse(m))
          .filter((r) => r.success)
        expect(opens.length).toBeGreaterThanOrEqual(3)
      })
      expect(existsSync(dir1)).toBe(false)
      // Same request #2 must NOT duplicate physical observer registration!
      expect(observedPhysical).toHaveLength(2)

      const coldOpen2 = findLastOpenRequest(postedToMain)
      expect(coldOpen2.reuseOnly).toBeUndefined()
      expect(coldOpen2.workerKey!.workerId).not.toBe(workerKey1.workerId)

      const port2 = new FakeElectronPort()
      transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: coldOpen2.jobKey }, [
        port2,
      ])
      await vi.waitFor(() => expect(port2.sent).toHaveLength(1))
      const wire2 = agyStoragePortRequestMessageSchema.parse(port2.sent[0])
      expect(wire2.input.nativeSessionId).toBe(sid2) // FIFO head preserved over sid3!

      port2.emitMessage(
        makeMeasuredResult(coldOpen2.jobKey, sid2, { reusable: true, stepCount: 5 }),
      )
      await expect(h2.result).resolves.toMatchObject({
        nativeSessionId: sid2,
        status: 'ok',
        stepCount: 5,
      })
      port2.emitMessage({
        type: 'ready',
        workerKey: coldOpen2.workerKey!,
        jobKey: coldOpen2.jobKey,
      })
      transport.consume({
        type: 'agy-storage.release.response',
        workerKey: coldOpen2.workerKey!,
        jobKey: coldOpen2.jobKey,
        ok: true,
      })
      await h2.physical

      // Now queued request #3 runs on worker #2!
      const warmOpen3 = findLastOpenRequest(postedToMain)
      expect(warmOpen3.workerKey).toEqual(coldOpen2.workerKey)
      expect(warmOpen3.reuseOnly).toBe(true)

      const port3 = new FakeElectronPort()
      transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: warmOpen3.jobKey }, [
        port3,
      ])
      await vi.waitFor(() => expect(port3.sent).toHaveLength(1))
      expect(agyStoragePortRequestMessageSchema.parse(port3.sent[0]).input.nativeSessionId).toBe(
        sid3,
      )
      port3.emitMessage(
        makeMeasuredResult(warmOpen3.jobKey, sid3, { reusable: true, stepCount: 7 }),
      )
      await expect(h3.result).resolves.toMatchObject({
        nativeSessionId: sid3,
        status: 'ok',
        stepCount: 7,
      })
      port3.emitMessage({
        type: 'ready',
        workerKey: coldOpen2.workerKey!,
        jobKey: warmOpen3.jobKey,
      })
      transport.consume({
        type: 'agy-storage.release.response',
        workerKey: coldOpen2.workerKey!,
        jobKey: warmOpen3.jobKey,
        ok: true,
      })
      await h3.physical

      const disposeP = runner.dispose()
      transport.consume({
        type: 'agy-storage.worker.closed.event',
        workerKey: coldOpen2.workerKey!,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: true,
      })
      await disposeP
    },
  )

  it('enforces 16-item and 1 MiB queue limits, isolates queued abort from active worker, and recovers queued work after active abort', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, runner } = createElectronHarness()

    const activeAbort = new AbortController()
    const activeSid = randomUUID()
    const activeHandle = runner.start(identityRequest(activeSid), {
      signal: activeAbort.signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey1 = open1.workerKey!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))

    // Enqueue 16 items (full queue capacity).
    const queuedControllers: AbortController[] = []
    const queuedHandles: Array<AgyStorageHandle<AgyTrajectoryIdentityResultPayload>> = []
    const queuedSids: string[] = []
    for (let i = 0; i < AGY_STORAGE_IDENTITY_MAX_QUEUE_ITEMS; i += 1) {
      const ac = new AbortController()
      const sid = randomUUID()
      queuedControllers.push(ac)
      queuedSids.push(sid)
      queuedHandles.push(
        runner.start<'read-agy-trajectory-identity'>(identityRequest(sid), {
          signal: ac.signal,
          deadlineAt: Date.now() + 10_000,
        }),
      )
    }

    // 17th queued item is rejected immediately with NativeCapacityError.
    const overflow = runner.start(identityRequest(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    await expect(overflow.result).rejects.toBeInstanceOf(NativeCapacityError)
    await overflow.physical

    // Aborting a queued item rejects ONLY that item with its original AbortError/reason
    // and frees a slot WITHOUT disturbing active worker!
    const queuedStopReason = createRunStopAbortReason('user_stop')
    queuedControllers[0]!.abort(queuedStopReason)
    await expect(queuedHandles[0]!.result).rejects.toBe(queuedStopReason)
    await queuedHandles[0]!.physical
    expect(postedToMain).toHaveLength(1) // No cancel/retire sent for active worker!

    // Cancel remaining queued items except index 1 (default AbortError preserved).
    for (let i = 2; i < queuedControllers.length; i += 1) queuedControllers[i]!.abort()
    await Promise.all(
      queuedHandles
        .slice(2)
        .map((handle) => expect(handle.result).rejects.toMatchObject({ name: 'AbortError' })),
    )
    expect(AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES).toBe(1024 * 1024)

    // Aborting the ACTIVE request preserves structured Stop reason, kills worker #1,
    // retains memory until worker.closed.event, then automatically pumps queuedHandles[1] onto worker #2!
    const activeStopReason = createRunStopAbortReason('user_stop')
    activeAbort.abort(activeStopReason)
    await expect(activeHandle.result).rejects.toBe(activeStopReason)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )
    expect(postedToMain.some((m) => messageType(m) === 'agy-storage.retire.request')).toBe(true)

    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey1,
      jobKey: open1.jobKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await activeHandle.physical

    // Queued item #1 is pumped onto a fresh worker #2!
    const opens = postedToMain
      .map((m) => agyStorageOpenRequestSchema.safeParse(m))
      .filter((r): r is { success: true; data: AgyStorageOpenRequest } => r.success)
      .map((r) => r.data)
    expect(opens).toHaveLength(2)
    const open2 = opens[1]!
    expect(open2.workerKey!.workerId).not.toBe(workerKey1.workerId)
    expect(open2.reuseOnly).toBeUndefined()

    const port2 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open2.jobKey }, [
      port2,
    ])
    await vi.waitFor(() => expect(port2.sent).toHaveLength(1))
    expect(agyStoragePortRequestMessageSchema.parse(port2.sent[0]).input.nativeSessionId).toBe(
      queuedSids[1],
    )
    port2.emitMessage(makeMeasuredResult(open2.jobKey, queuedSids[1]!, { reusable: true }))
    await expect(queuedHandles[1]!.result).resolves.toMatchObject({
      nativeSessionId: queuedSids[1],
      status: 'ok',
    })
    port2.emitMessage({ type: 'ready', workerKey: open2.workerKey!, jobKey: open2.jobKey })
    transport.consume({
      type: 'agy-storage.release.response',
      workerKey: open2.workerKey!,
      jobKey: open2.jobKey,
      ok: true,
    })
    await queuedHandles[1]!.physical

    const disposeP = runner.dispose()
    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: open2.workerKey!,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await disposeP
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
  })

  it('guards hung non-reusable draining workers with a 2s retire timer and preserves exit waiting for startup errors carrying workerKey', async () => {
    vi.useFakeTimers()
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, runner } = createElectronHarness()

    // 1. Non-reusable result (status: 'invalid' or reusable: false) enters draining, sends result_ack,
    //    never sends release.request, holds memory until exit, and retires after 2_000 ms if hung!
    const sid1 = randomUUID()
    const h1 = runner.start(identityRequest(sid1), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey1: AgyStorageWorkerKey = open1.workerKey!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))
    const dir1 = agyStoragePortRequestMessageSchema.parse(port1.sent[0]).input.tempStagingDir!

    port1.emitMessage(
      makeMeasuredResult(open1.jobKey, sid1, { status: 'invalid', reusable: false }),
    )
    await expect(h1.result).resolves.toEqual({ nativeSessionId: sid1, status: 'invalid' })
    expect(postedToMain).toHaveLength(1) // No release.request!
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )

    await vi.advanceTimersByTimeAsync(1_999)
    expect(postedToMain).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(agyStorageRetireRequestSchema.parse(postedToMain[1])).toEqual({
      type: 'agy-storage.retire.request',
      workerKey: workerKey1,
      reason: 'aborted',
    })
    expect(existsSync(dir1)).toBe(true)

    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey1,
      jobKey: open1.jobKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await h1.physical
    expect(existsSync(dir1)).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    // 2. Startup TIMEOUT carrying workerKey maps to deadline error AND holds physical + stagingDir until worker.closed.event.
    const sid2 = randomUUID()
    const h2 = runner.start(identityRequest(sid2), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open2 = agyStorageOpenRequestSchema.parse(postedToMain[2])
    const workerKey2 = open2.workerKey!
    let h2PhysicalSettled = false
    void h2.physical.then(() => {
      h2PhysicalSettled = true
      return undefined
    })

    transport.consume({
      type: 'agy-storage.open.response',
      ok: false,
      jobKey: open2.jobKey,
      workerKey: workerKey2,
      code: 'TIMEOUT',
      message: 'Antigravity storage child timed out before startup.',
    })
    await expect(h2.result).rejects.toThrow(/deadline/iu)
    await Promise.resolve()
    expect(h2PhysicalSettled).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )

    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey2,
      jobKey: open2.jobKey,
      exitCode: 1,
      signal: null,
      timedOut: true,
      cancelled: false,
    })
    await h2.physical
    expect(h2PhysicalSettled).toBe(true)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    // 3. Pre-admission rejection (no workerKey) settles physical immediately without waiting for worker.closed.event.
    const h3 = runner.start(identityRequest(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open3 = agyStorageOpenRequestSchema.parse(postedToMain.at(-1))
    transport.consume({
      type: 'agy-storage.open.response',
      ok: false,
      jobKey: open3.jobKey,
      code: 'CAPACITY_EXCEEDED',
      message: 'Worker capacity full.',
    })
    await expect(h3.result).rejects.toThrow(/Worker capacity full/iu)
    await h3.physical
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    await runner.dispose()
  })

  it('reserves one queue slot while warm opening so requeue never exceeds 16 items, and retires on invalid ready ack', async () => {
    const { postedToMain, transport, runner } = createElectronHarness()

    // Warm up worker #1 -> IDLE.
    const sid0 = randomUUID()
    const h0 = runner.start(identityRequest(sid0), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open0 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey0 = open0.workerKey!
    const port0 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open0.jobKey }, [
      port0,
    ])
    await vi.waitFor(() => expect(port0.sent).toHaveLength(1))
    port0.emitMessage(makeMeasuredResult(open0.jobKey, sid0, { reusable: true }))
    await h0.result
    port0.emitMessage({ type: 'ready', workerKey: workerKey0, jobKey: open0.jobKey })
    transport.consume({
      type: 'agy-storage.release.response',
      workerKey: workerKey0,
      jobKey: open0.jobKey,
      ok: true,
    })
    await h0.physical

    // Start warm request #1 (stays in state 'opening' because open.response has not arrived yet).
    const warmSid = randomUUID()
    const warmHandle = runner.start(identityRequest(warmSid), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const warmOpen = agyStorageOpenRequestSchema.parse(postedToMain[2])
    expect(warmOpen.reuseOnly).toBe(true)

    // Exactly 15 items can be queued while warm head is opening; the 16th MUST hit NativeCapacityError!
    const queued: Array<{
      ac: AbortController
      h: AgyStorageHandle<AgyTrajectoryIdentityResultPayload>
    }> = []
    for (let i = 0; i < AGY_STORAGE_IDENTITY_MAX_QUEUE_ITEMS - 1; i += 1) {
      const ac = new AbortController()
      queued.push({
        ac,
        h: runner.start<'read-agy-trajectory-identity'>(identityRequest(), {
          signal: ac.signal,
          deadlineAt: Date.now() + 10_000,
        }),
      })
    }
    const overflow = runner.start(identityRequest(), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    await expect(overflow.result).rejects.toBeInstanceOf(NativeCapacityError)

    for (const item of queued) item.ac.abort()
    await Promise.all(
      queued.map((item) => expect(item.h.result).rejects.toMatchObject({ name: 'AbortError' })),
    )

    // Complete warm open, emit reusable result, then send a MISMATCHED ready ack -> MUST retire worker, never send release!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: warmOpen.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))
    port1.emitMessage(makeMeasuredResult(warmOpen.jobKey, warmSid, { reusable: true }))
    await expect(warmHandle.result).resolves.toMatchObject({
      nativeSessionId: warmSid,
      status: 'ok',
    })

    const mainCountBeforeBadReady = postedToMain.length
    port1.emitMessage({
      type: 'ready',
      workerKey: { ...workerKey0, workerId: randomUUID() },
      jobKey: warmOpen.jobKey,
    })
    expect(
      postedToMain
        .slice(mainCountBeforeBadReady)
        .some((m) => messageType(m) === 'agy-storage.release.request'),
    ).toBe(false)
    expect(
      postedToMain
        .slice(mainCountBeforeBadReady)
        .some((m) => messageType(m) === 'agy-storage.retire.request'),
    ).toBe(true)

    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey0,
      jobKey: warmOpen.jobKey,
      exitCode: 1,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await warmHandle.physical
    await runner.dispose()
  })

  it('holds 128 MiB working memory and physical receipt through confirmed exit when warm open ok:true omits its MessagePort, even if cancelled', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, runner } = createElectronHarness()

    // Warm worker #1 -> IDLE.
    const sid1 = randomUUID()
    const h1 = runner.start(identityRequest(sid1), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey1 = open1.workerKey!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))
    const dir1 = agyStoragePortRequestMessageSchema.parse(port1.sent[0]).input.tempStagingDir!
    port1.emitMessage(makeMeasuredResult(open1.jobKey, sid1, { reusable: true }))
    await h1.result
    port1.emitMessage({ type: 'ready', workerKey: workerKey1, jobKey: open1.jobKey })
    transport.consume({
      type: 'agy-storage.release.response',
      workerKey: workerKey1,
      jobKey: open1.jobKey,
      ok: true,
    })
    await h1.physical
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    // Warm open #2 receives ok:true WITHOUT a transferred port -> MUST NOT requeue or release memory early!
    const ac2 = new AbortController()
    const h2 = runner.start(identityRequest(), {
      signal: ac2.signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open2 = findLastOpenRequest(postedToMain)
    expect(open2.reuseOnly).toBe(true)

    let h2PhysicalSettled = false
    void h2.physical.then(() => {
      h2PhysicalSettled = true
      return undefined
    })

    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open2.jobKey }, [])
    await expect(h2.result).rejects.toThrow(/port unavailable/iu)

    // Even after caller cancels before exit, memory, staging dir, and physical receipt MUST remain held!
    ac2.abort()
    await Promise.resolve()
    expect(h2PhysicalSettled).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )
    expect(existsSync(dir1)).toBe(true)
    expect(postedToMain.some((m) => messageType(m) === 'agy-storage.retire.request')).toBe(true)
    // No second open was emitted while worker #1 is still stopping!
    expect(postedToMain.filter((m) => messageType(m) === 'agy-storage.open.request')).toHaveLength(
      2,
    )

    // Only once Main confirms physical exit do memory, staging dir, and physical receipt release.
    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey1,
      jobKey: open2.jobKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: true,
    })
    await h2.physical
    expect(h2PhysicalSettled).toBe(true)
    expect(existsSync(dir1)).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    await runner.dispose()
  })

  it('recovers a valid terminal result within the 50 ms drain window when worker.closed.event precedes the port message, never reuses the exited worker, and rejects after 50 ms if absent', async () => {
    vi.useFakeTimers()
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, traffic, runner } = createElectronHarness()

    const sid1 = randomUUID()
    const sid2 = randomUUID()
    const h1 = runner.start(identityRequest(sid1), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const h2 = runner.start(identityRequest(sid2), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })

    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey1 = open1.workerKey!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))

    let h1PhysicalSettled = false
    void h1.physical.then(() => {
      h1PhysicalSettled = true
      return undefined
    })

    // Uncancelled, non-timeout worker exit arrives BEFORE port1 delivers the terminal result!
    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey1,
      jobKey: open1.jobKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
    })
    await Promise.resolve()

    // Request #1 remains in 50 ms drain holding memory & physical; request #2 has not started yet.
    expect(h1PhysicalSettled).toBe(false)
    expect(port1.closed).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )
    expect(postedToMain.filter((m) => messageType(m) === 'agy-storage.open.request')).toHaveLength(
      1,
    )

    // 20 ms later, the already-posted terminal result arrives on port1 -> recovered cleanly!
    await vi.advanceTimersByTimeAsync(20)
    port1.emitMessage(makeMeasuredResult(open1.jobKey, sid1, { reusable: true, stepCount: 11 }))
    await expect(h1.result).resolves.toMatchObject({
      nativeSessionId: sid1,
      status: 'ok',
      stepCount: 11,
    })
    await h1.physical
    expect(h1PhysicalSettled).toBe(true)
    expect(port1.closed).toBe(true)
    // No result_ack or release.request sent to already-exited worker!
    expect(port1.sent).toHaveLength(1)
    expect(postedToMain.some((m) => messageType(m) === 'agy-storage.release.request')).toBe(false)

    // Queued request #2 MUST cold-spawn a brand-new worker (never reusing workerKey1)!
    const open2 = findLastOpenRequest(postedToMain)
    expect(open2.reuseOnly).toBeUndefined()
    expect(open2.workerKey!.workerId).not.toBe(workerKey1.workerId)

    // Now test the 50 ms drain timeout when NO result arrives after uncancelled exit.
    const port2 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open2.jobKey }, [
      port2,
    ])
    await vi.waitFor(() => expect(port2.sent).toHaveLength(1))

    let h2Settled = false
    const h2Outcome = h2.result.then(
      () => {
        h2Settled = true
        return 'resolved'
      },
      (err: unknown) => {
        h2Settled = true
        return err instanceof Error ? err.message : String(err)
      },
    )
    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: open2.workerKey!,
      jobKey: open2.jobKey,
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
    })
    await vi.advanceTimersByTimeAsync(49)
    expect(h2Settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await h2Outcome).toMatch(/ended without a result/iu)
    await h2.physical
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    const snap = traffic.snapshots()[0]
    expect(snap?.startedTransports).toBe(2)
    expect(snap?.settledTransports).toBe(2)
    await runner.dispose()
  })

  it('rejects keyless identity opens on built-in Electron and Node transports and enforces the 1 MiB queued byte cap with capacity recovery', async () => {
    // 1. Built-in transports reject single-op open() for read-agy-trajectory-identity.
    const electronTransport = new ElectronParentPortAgyStorageTransport({ postMessage: () => {} })
    const nodeTransport = new NodeChildProcessAgyStorageTransport()
    await Promise.all(
      [electronTransport, nodeTransport].map((transport) =>
        expect(
          transport.open({
            type: 'agy-storage.open.request',
            jobKey: { version: 1, generation: transport.generation, requestId: randomUUID() },
            action: 'read-agy-trajectory-identity',
            deadlineAt: Date.now() + 10_000,
            workingBytes: NATIVE_OWNER_WORKING_BYTES,
          }),
        ).rejects.toThrow(/exclusive lease/iu),
      ),
    )

    // 2. Aggregate queued byte cap (> 1 MiB) rejects overflow and recovers exact byte budget on cancel.
    const opened = Promise.withResolvers<import('./agy-storage-runner').AgyStorageJobPort>()
    const exited = Promise.withResolvers<
      import('@pact/contracts').AgyStorageWorkerClosedEvent | undefined
    >()
    const stubTransport: AgyStorageTransport = {
      generation: randomUUID(),
      open: () => Promise.reject(new Error('unused')),
      openIdentityRequest: () => ({
        opened: opened.promise,
        workerExited: exited.promise,
        release: () => Promise.resolve(false),
        retire: () => undefined,
        cancel: () => undefined,
      }),
    }
    const queue = new AgyIdentityQueue(
      () => new Error('aborted'),
      () => new Error('timeout'),
      () => undefined,
    )
    const activeHandle = queue.start(
      identityRequest(),
      { signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 },
      stubTransport,
      undefined,
    )
    const chunkPayload = `/${'x'.repeat(300_000)}`
    const ac1 = new AbortController()
    const q1 = queue.start(
      { ...identityRequest(), cwd: chunkPayload, storageRoot: chunkPayload },
      { signal: ac1.signal, deadlineAt: Date.now() + 10_000 },
      stubTransport,
      undefined,
    )
    // Second ~600 KB queued item exceeds AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES (1 MiB) -> NativeCapacityError!
    const qOverflow = queue.start(
      { ...identityRequest(), cwd: chunkPayload, storageRoot: chunkPayload },
      { signal: new AbortController().signal, deadlineAt: Date.now() + 10_000 },
      stubTransport,
      undefined,
    )
    await expect(qOverflow.result).rejects.toBeInstanceOf(NativeCapacityError)

    // Cancelling q1 frees its ~600 KB byte budget so a replacement ~600 KB queued item is admitted!
    ac1.abort()
    await expect(q1.result).rejects.toThrow(/aborted/iu)
    const ac2 = new AbortController()
    const q2 = queue.start(
      { ...identityRequest(), cwd: chunkPayload, storageRoot: chunkPayload },
      { signal: ac2.signal, deadlineAt: Date.now() + 10_000 },
      stubTransport,
      undefined,
    )
    ac2.abort()
    await expect(q2.result).rejects.toThrow(/aborted/iu)

    const disposeP = queue.dispose()
    await expect(activeHandle.result).rejects.toThrow(/aborted/iu)
    exited.resolve(undefined)
    await disposeP
    expect(AGY_STORAGE_IDENTITY_MAX_QUEUE_BYTES).toBe(1024 * 1024)
  })

  it('preserves an unmeasured schema-valid terminal error during the 50 ms exit drain when traffic observation is enabled', async () => {
    vi.useFakeTimers()
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const { postedToMain, transport, traffic, runner } = createElectronHarness()

    const sid1 = randomUUID()
    const h1 = runner.start(identityRequest(sid1), {
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 10_000,
    })
    const open1 = agyStorageOpenRequestSchema.parse(postedToMain[0])
    const workerKey1 = open1.workerKey!
    const port1 = new FakeElectronPort()
    transport.consume({ type: 'agy-storage.open.response', ok: true, jobKey: open1.jobKey }, [
      port1,
    ])
    await vi.waitFor(() => expect(port1.sent).toHaveLength(1))

    // Exit arrives first (e.g. child exited after posting unmeasured INVALID_REQUEST error).
    transport.consume({
      type: 'agy-storage.worker.closed.event',
      workerKey: workerKey1,
      jobKey: open1.jobKey,
      exitCode: 1,
      signal: null,
      timedOut: false,
      cancelled: false,
    })
    await vi.advanceTimersByTimeAsync(10)

    // Unmeasured terminal error (no ipcMeasurement) arrives within 50 ms drain window.
    port1.emitMessage({
      type: 'error',
      jobKey: open1.jobKey,
      message: 'Invalid or mismatched Antigravity isolated storage request.',
      code: 'INVALID_REQUEST',
    })

    const err = await h1.result.catch((reason: unknown) => reason)
    expect(err).toBeInstanceOf(Error)
    if (!(err instanceof Error)) throw new Error('Expected terminal error.')
    expect(err.message).toBe('Invalid or mismatched Antigravity isolated storage request.')
    expect(Reflect.get(err, 'code')).toBe('INVALID_REQUEST')
    await h1.physical

    expect(port1.closed).toBe(true)
    expect(port1.sent).toHaveLength(1) // No result_ack sent to exited worker.
    expect(postedToMain.some((m) => messageType(m) === 'agy-storage.release.request')).toBe(false)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)

    const snap = traffic.snapshots()[0]
    expect(snap?.complete).toBe(false)
    expect(snap?.issues).toContain('unvalidated_message')
    expect(snap?.startedTransports).toBe(1)
    expect(snap?.settledTransports).toBe(1)
    await runner.dispose()
  })
})
