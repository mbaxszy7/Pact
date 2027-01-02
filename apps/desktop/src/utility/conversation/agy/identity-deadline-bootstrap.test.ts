import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createRunStopAbortReason } from '@pact/agent-runtime'
import {
  AGY_STORAGE_MAX_OPERATION_DEADLINE_MS,
  agyStoragePortRequestMessageSchema,
  type AgyStorageCancelReason,
  type AgyStorageWorkerClosedEvent,
} from '@pact/contracts'

import type { AgyAdapterRuntime } from './adapter-runtime'

import { isRequestedStopCancellationError, NativeCapacityError } from '../agent-execution-error'
import {
  configureDefaultAgyStorageTransport,
  type AgyStorageJobPort,
  type AgyStorageTransport,
} from '../agy-storage-runner'
import { NativeForkFiles } from '../native-fork-files'
import {
  NATIVE_OWNER_WORKING_BYTES,
  nativeWorkingMemoryDiagnostics,
} from '../native-working-memory'
import { createAgyNativeStorageClient, type AgyCapableForkFiles } from './native-storage-client'
import { AgyRunMcpServer } from './peer-mcp-server'
import { AgySessionBootstrapper } from './session-bootstrap'
import { AGY_MCP_CORRELATION_WAIT_MS, AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS } from './types'

afterEach(() => {
  configureDefaultAgyStorageTransport(undefined)
  vi.useRealTimers()
})

function makeFakeBootstrapRuntime(
  appDataDirs: readonly string[],
  readTrajectoryIdentity: NonNullable<
    NonNullable<AgyAdapterRuntime['options']['storageClient']>['readTrajectoryIdentity']
  >,
): AgyAdapterRuntime {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal runtime slice for AgySessionBootstrapper unit tests.
  return {
    appDataDirs,
    disposed: false,
    options: {
      storageClient: {
        readTrajectoryIdentity,
      },
    },
  } as unknown as AgyAdapterRuntime
}

describe('Phase 2 Antigravity identity deadline, fallback short-circuit, and MCP budget', () => {
  it('threads caller deadlineAt in NativeForkFiles.readAgyTrajectoryIdentity and uses the unified 10 s cap instead of 3 s', async () => {
    const capturedDeadlines: number[] = []
    const sessionId = randomUUID()
    const workerExits = new Map<
      string,
      PromiseWithResolvers<import('@pact/contracts').AgyStorageWorkerClosedEvent | undefined>
    >()
    const transport: AgyStorageTransport = {
      generation: randomUUID(),
      open: () => Promise.reject(new Error('single-op open unused')),
      openIdentityRequest: (req) => {
        capturedDeadlines.push(req.deadlineAt)
        let listener: ((msg: unknown) => void) | undefined
        let exited = workerExits.get(req.workerKey.workerId)
        if (!exited) {
          exited = Promise.withResolvers()
          workerExits.set(req.workerKey.workerId, exited)
        }
        const port: AgyStorageJobPort = {
          onMessage: (fn) => {
            listener = fn
          },
          postMessage: (msg) => {
            const type = Reflect.get(msg, 'type')
            if (type === 'request') {
              queueMicrotask(() => {
                listener?.({
                  type: 'result',
                  jobKey: req.jobKey,
                  action: 'read-agy-trajectory-identity',
                  reusable: true,
                  result: {
                    nativeSessionId: sessionId,
                    status: 'ok',
                    trajectoryId: 'traj-deadline-check',
                    stepCount: 1,
                  },
                })
              })
            } else if (type === 'result_ack') {
              queueMicrotask(() => {
                listener?.({
                  type: 'ready',
                  workerKey: req.workerKey,
                  jobKey: req.jobKey,
                })
              })
            }
          },
          close: () => undefined,
        }
        return {
          opened: Promise.resolve(port),
          workerExited: exited.promise,
          release: () => Promise.resolve(true),
          retire: () => exited.resolve(undefined),
          cancel: () => exited.resolve(undefined),
        }
      },
    }

    configureDefaultAgyStorageTransport(transport)
    const files = new NativeForkFiles()
    try {
      // 1. No caller deadlineAt -> unified 10 s cap (strictly > 3 s!).
      const beforeDefault = Date.now()
      const res1 = await files.readAgyTrajectoryIdentity(
        { cwd: '/tmp/workspace', storageRoot: '/tmp/agy', nativeSessionId: sessionId },
        new AbortController().signal,
      )
      const afterDefault = Date.now()
      expect(res1).toMatchObject({ status: 'ok', trajectoryId: 'traj-deadline-check' })
      expect(capturedDeadlines[0]).toBeGreaterThanOrEqual(
        beforeDefault + AGY_STORAGE_MAX_OPERATION_DEADLINE_MS - 50,
      )
      expect(capturedDeadlines[0]).toBeLessThanOrEqual(
        afterDefault + AGY_STORAGE_MAX_OPERATION_DEADLINE_MS + 50,
      )

      // 2. Tighter caller deadlineAt (+1_200 ms) is honored verbatim.
      const tightDeadline = Date.now() + 1_200
      await files.readAgyTrajectoryIdentity(
        {
          cwd: '/tmp/workspace',
          storageRoot: '/tmp/agy',
          nativeSessionId: sessionId,
          deadlineAt: tightDeadline,
        },
        new AbortController().signal,
      )
      expect(capturedDeadlines[1]).toBeLessThanOrEqual(tightDeadline)
      expect(capturedDeadlines[1]).toBeGreaterThanOrEqual(tightDeadline - 50)

      // 3. Excessive caller deadlineAt (+60_000 ms) is clamped to the unified 10 s ceiling.
      const beforeClamped = Date.now()
      await files.readAgyTrajectoryIdentity(
        {
          cwd: '/tmp/workspace',
          storageRoot: '/tmp/agy',
          nativeSessionId: sessionId,
          deadlineAt: beforeClamped + 60_000,
        },
        new AbortController().signal,
      )
      const afterClamped = Date.now()
      expect(capturedDeadlines[2]).toBeLessThanOrEqual(
        afterClamped + AGY_STORAGE_MAX_OPERATION_DEADLINE_MS + 50,
      )
    } finally {
      await files.dispose()
    }
  })

  it('forwards deadlineAt and removes redundant already-active retries in createAgyNativeStorageClient', async () => {
    let calls = 0
    let seenDeadline: number | undefined
    const capable: AgyCapableForkFiles = {
      execute: () => Promise.reject(new Error('unused')),
      prepareAgyBoundary: () => Promise.reject(new Error('unused')),
      exists: () => Promise.reject(new Error('unused')),
      forkAgy: () => Promise.reject(new Error('unused')),
      inspectAgyRun: () => Promise.reject(new Error('unused')),
      readAgyTrajectoryIdentity: async (input) => {
        calls += 1
        seenDeadline = input.deadlineAt
        if (calls === 1) {
          throw new Error('A native Fork file operation is already active.')
        }
        return {
          nativeSessionId: input.nativeSessionId,
          status: 'ok',
          trajectoryId: 'traj-unexpected-retry',
          stepCount: 0,
        }
      },
    }

    const client = createAgyNativeStorageClient(capable, '/tmp/default-agy')
    const deadlineAt = Date.now() + 8_000
    const res = await client.readTrajectoryIdentity!(
      {
        appDataDir: '/tmp/agy',
        cwd: '/tmp/workspace',
        nativeSessionId: randomUUID(),
        deadlineAt,
      },
      new AbortController().signal,
    )
    expect(calls).toBe(1)
    expect(seenDeadline).toBe(deadlineAt)
    expect(res).toEqual({
      status: 'timeout',
      reason: 'A native Fork file operation is already active.',
    })
  })

  it.each(['transient_churn', 'timeout', 'worker_error', 'invalid', 'budget_exceeded'] as const)(
    'short-circuits appDataDirs fallback immediately on %s without probing secondary directories',
    async (primaryStatus) => {
      const probedDirs: string[] = []
      const runtime = makeFakeBootstrapRuntime(
        ['/tmp/agy-primary', '/tmp/agy-fallback'],
        async ({ appDataDir }) => {
          probedDirs.push(appDataDir)
          if (appDataDir === '/tmp/agy-primary') {
            return { status: primaryStatus, reason: `primary-${primaryStatus}` }
          }
          return { status: 'ok', trajectoryId: 'traj-should-not-probe', stepCount: 1 }
        },
      )
      const bootstrapper = new AgySessionBootstrapper(runtime)
      const signal = new AbortController().signal
      const res = await bootstrapper.loadHostTrajectoryIdentity({
        resolvedSessionId: randomUUID(),
        cwd: '/tmp/workspace',
        observationSignal: signal,
        callerSignal: signal,
        loadSignal: signal,
        deadlineAt: Date.now() + AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS,
      })

      expect(probedDirs).toEqual(['/tmp/agy-primary'])
      expect(res).toEqual({ status: primaryStatus, reason: `primary-${primaryStatus}` })
    },
  )

  it('still falls back across appDataDirs on missing or no_storage_root and preserves missing over no_storage_root', async () => {
    const signal = new AbortController().signal

    // 1. no_storage_root in primary -> falls back to secondary and finds ok.
    const probedOk: string[] = []
    const okBoot = new AgySessionBootstrapper(
      makeFakeBootstrapRuntime(['/tmp/primary', '/tmp/secondary'], async ({ appDataDir }) => {
        probedOk.push(appDataDir)
        if (appDataDir === '/tmp/primary') return { status: 'no_storage_root' }
        return { status: 'ok', trajectoryId: 'traj-secondary', stepCount: 4 }
      }),
    )
    await expect(
      okBoot.loadHostTrajectoryIdentity({
        resolvedSessionId: randomUUID(),
        cwd: '/tmp/workspace',
        observationSignal: signal,
        callerSignal: signal,
        loadSignal: signal,
        deadlineAt: Date.now() + 8_000,
      }),
    ).resolves.toEqual({ status: 'ok', trajectoryId: 'traj-secondary', stepCount: 4 })
    expect(probedOk).toEqual(['/tmp/primary', '/tmp/secondary'])

    // 2. missing in primary + no_storage_root in secondary -> returns missing.
    const missBoot = new AgySessionBootstrapper(
      makeFakeBootstrapRuntime(['/tmp/primary', '/tmp/secondary'], async ({ appDataDir }) =>
        appDataDir === '/tmp/primary' ? { status: 'missing' } : { status: 'no_storage_root' },
      ),
    )
    await expect(
      missBoot.loadHostTrajectoryIdentity({
        resolvedSessionId: randomUUID(),
        cwd: '/tmp/workspace',
        observationSignal: signal,
        callerSignal: signal,
        loadSignal: signal,
        deadlineAt: Date.now() + 8_000,
      }),
    ).resolves.toEqual({ status: 'missing' })
  })

  it('bounds transient_churn retries under one shared deadlineAt in loadHostTrajectoryIdentityBeforePrompt', async () => {
    vi.useFakeTimers()
    expect(AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS).toBe(8_000)

    const seenDeadlines: Array<number | undefined> = []
    let attempt = 0
    const runtime = makeFakeBootstrapRuntime(['/tmp/primary'], async ({ deadlineAt }) => {
      attempt += 1
      seenDeadlines.push(deadlineAt)
      if (attempt < 3) return { status: 'transient_churn', reason: 'wal-busy' }
      return { status: 'ok', trajectoryId: 'traj-after-churn', stepCount: 2 }
    })
    const boot = new AgySessionBootstrapper(runtime)
    const signal = new AbortController().signal
    const sharedDeadlineAt = Date.now() + AGY_PRE_PROMPT_IDENTITY_DEADLINE_MS

    const pending = boot.loadHostTrajectoryIdentityBeforePrompt({
      resolvedSessionId: randomUUID(),
      cwd: '/tmp/workspace',
      observationSignal: signal,
      callerSignal: signal,
      loadSignal: signal,
      deadlineAt: sharedDeadlineAt,
    })
    // Backoff schedule: 25 ms after attempt 1, 50 ms after attempt 2 -> attempt 3 succeeds.
    await vi.advanceTimersByTimeAsync(25)
    await vi.advanceTimersByTimeAsync(50)
    await expect(pending).resolves.toEqual({
      status: 'ok',
      trajectoryId: 'traj-after-churn',
      stepCount: 2,
    })
    expect(seenDeadlines).toEqual([sharedDeadlineAt, sharedDeadlineAt, sharedDeadlineAt])

    // When deadlineAt is tighter than total backoff, stops at deadlineAt and returns timeout.
    let tightCalls = 0
    const tightBoot = new AgySessionBootstrapper(
      makeFakeBootstrapRuntime(['/tmp/primary'], async () => {
        tightCalls += 1
        return { status: 'transient_churn' }
      }),
    )
    const tightDeadlineAt = Date.now() + 40
    const tightPending = tightBoot.loadHostTrajectoryIdentityBeforePrompt({
      resolvedSessionId: randomUUID(),
      cwd: '/tmp/workspace',
      observationSignal: signal,
      callerSignal: signal,
      loadSignal: signal,
      deadlineAt: tightDeadlineAt,
    })
    await vi.advanceTimersByTimeAsync(40)
    await expect(tightPending).resolves.toMatchObject({ status: 'timeout' })
    expect(tightCalls).toBe(2) // Attempt 1 (t=0), sleep 25 ms, attempt 2 (t=25), clamped sleep 15 ms -> timeout at t=40.
  })

  it('bounds MCP lazy tryLoadHostTrajectoryId strictly by remaining AGY_MCP_CORRELATION_WAIT_MS (150 ms)', async () => {
    const observedBudgets: Array<number | undefined> = []
    const nativeSessionId = randomUUID()
    const runId = randomUUID()
    const server = new AgyRunMcpServer({
      runId,
      getNativeSessionId: () => nativeSessionId,
      getExecutorId: () => 'exec-mcp-budget',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      tryLoadHostTrajectoryId: async (remainingMs) => {
        observedBudgets.push(remainingMs)
        return { trajectoryId: 'traj-mcp-lazy', stepCount: 0 }
      },
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: true,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })

    const endpoint = await server.start()
    try {
      server.observeAcpToolCall({
        toolCallId: 'tc-budget-1',
        rawToolName: `mcp_${server.serverName}_publish_session_title`,
        status: 'in_progress',
        args: { title: 'Short title' },
      })
      const response: unknown = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'publish_session_title',
            arguments: { title: 'Short title' },
            _meta: {
              'antigravity.google/root_conversation_id': nativeSessionId,
              'antigravity.google/conversation_id': nativeSessionId,
              progressToken: 'traj-mcp-lazy:0',
            },
          },
        }),
      }).then((r) => r.json())

      expect(response).toMatchObject({ result: { content: expect.any(Array) } })
      const resObj: unknown =
        typeof response === 'object' && response !== null
          ? Reflect.get(response, 'result')
          : undefined
      expect(
        typeof resObj === 'object' && resObj !== null ? Reflect.get(resObj, 'isError') : undefined,
      ).not.toBe(true)
      expect(observedBudgets).toHaveLength(1)
      expect(observedBudgets[0]).toBeGreaterThan(0)
      expect(observedBudgets[0]).toBeLessThanOrEqual(AGY_MCP_CORRELATION_WAIT_MS)
    } finally {
      await server.close()
    }
  })

  it('bounds caller return at deadline when worker exit is withheld through NativeForkFiles and AgySessionBootstrapper while retaining physical memory, staging dir, and dispose waiter until exit', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const sessionId = randomUUID()
    let stagingDir: string | undefined
    const requestSent = Promise.withResolvers<void>()
    const retireReasons: AgyStorageCancelReason[] = []
    let currentExit: PromiseWithResolvers<AgyStorageWorkerClosedEvent | undefined> | undefined
    let currentWorkerKey: import('@pact/contracts').AgyStorageWorkerKey | undefined

    const transport: AgyStorageTransport = {
      generation: randomUUID(),
      open: () => Promise.reject(new Error('single-op open unused')),
      openIdentityRequest: (req) => {
        currentWorkerKey = req.workerKey
        currentExit = Promise.withResolvers<AgyStorageWorkerClosedEvent | undefined>()
        const port: AgyStorageJobPort = {
          onMessage: () => undefined,
          postMessage: (msg) => {
            const parsed = agyStoragePortRequestMessageSchema.safeParse(msg)
            if (parsed.success) {
              stagingDir = parsed.data.input.tempStagingDir
              requestSent.resolve()
            }
          },
          close: () => undefined,
        }
        return {
          opened: Promise.resolve(port),
          workerExited: currentExit.promise,
          release: () => Promise.resolve(true),
          retire: (reason) => {
            retireReasons.push(reason)
          },
          cancel: () => undefined,
        }
      },
    }

    configureDefaultAgyStorageTransport(transport)
    const files = new NativeForkFiles()
    const storageClient = createAgyNativeStorageClient(files, '/tmp/agy')
    const boot = new AgySessionBootstrapper(
      makeFakeBootstrapRuntime(['/tmp/agy'], (input, sig) =>
        storageClient.readTrajectoryIdentity!(input, sig),
      ),
    )

    const startedAt = Date.now()
    const deadlineAt = startedAt + 100
    const caller = new AbortController()
    const obs = new AbortController()
    const res = await boot.loadHostTrajectoryIdentityBeforePrompt({
      resolvedSessionId: sessionId,
      cwd: '/tmp/workspace',
      observationSignal: obs.signal,
      callerSignal: caller.signal,
      loadSignal: AbortSignal.any([caller.signal, obs.signal, AbortSignal.timeout(500)]),
      deadlineAt,
    })
    const elapsedMs = Date.now() - startedAt
    await requestSent.promise

    // 1. Caller finished right at deadline without waiting for withheld worker exit!
    expect(res.status).toBe('timeout')
    expect(elapsedMs).toBeLessThan(600)
    expect(retireReasons.length).toBeGreaterThanOrEqual(1)

    // 2. Physical resources (128 MiB reservation, staging dir, dispose waiter) remain held!
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )
    expect(stagingDir).toBeDefined()
    expect(existsSync(stagingDir!)).toBe(true)

    let disposed = false
    const disposePromise = files.dispose().then(() => {
      disposed = true
      return undefined
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(disposed).toBe(false)

    // 3. Releasing withheld worker exit completes cleanup & disposal exactly once!
    currentExit!.resolve({
      type: 'agy-storage.worker.closed.event',
      workerKey: currentWorkerKey!,
      exitCode: 0,
      signal: null,
      timedOut: true,
      cancelled: false,
    })
    await disposePromise
    expect(disposed).toBe(true)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    expect(existsSync(stagingDir!)).toBe(false)
  })

  it('rejects ok delivered just before expiry when ready is withheld without returning expired ok, retiring worker and releasing physical resources once on exit', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const sessionId = randomUUID()
    let stagingDir: string | undefined
    const retireReasons: AgyStorageCancelReason[] = []
    let currentExit: PromiseWithResolvers<AgyStorageWorkerClosedEvent | undefined> | undefined
    let currentWorkerKey: import('@pact/contracts').AgyStorageWorkerKey | undefined
    let resultAcked = false

    const transport: AgyStorageTransport = {
      generation: randomUUID(),
      open: () => Promise.reject(new Error('single-op open unused')),
      openIdentityRequest: (req) => {
        currentWorkerKey = req.workerKey
        currentExit = Promise.withResolvers<AgyStorageWorkerClosedEvent | undefined>()
        let listener: ((msg: unknown) => void) | undefined
        const port: AgyStorageJobPort = {
          onMessage: (fn) => {
            listener = fn
          },
          postMessage: (msg) => {
            const type = Reflect.get(msg, 'type')
            if (type === 'request') {
              const parsed = agyStoragePortRequestMessageSchema.parse(msg)
              stagingDir = parsed.input.tempStagingDir
              // Deliver a valid `ok` result before deadline, then deliberately withhold `ready`!
              setTimeout(() => {
                listener?.({
                  type: 'result',
                  jobKey: req.jobKey,
                  action: 'read-agy-trajectory-identity',
                  reusable: true,
                  result: {
                    nativeSessionId: sessionId,
                    status: 'ok',
                    trajectoryId: 'traj-must-not-escape-past-deadline',
                    stepCount: 3,
                  },
                })
              }, 20)
            } else if (type === 'result_ack') {
              resultAcked = true
            }
          },
          close: () => undefined,
        }
        return {
          opened: Promise.resolve(port),
          workerExited: currentExit.promise,
          release: () => Promise.resolve(true),
          retire: (reason) => {
            retireReasons.push(reason)
          },
          cancel: () => undefined,
        }
      },
    }

    configureDefaultAgyStorageTransport(transport)
    const files = new NativeForkFiles()
    const storageClient = createAgyNativeStorageClient(files, '/tmp/agy')
    const boot = new AgySessionBootstrapper(
      makeFakeBootstrapRuntime(['/tmp/agy'], (input, sig) =>
        storageClient.readTrajectoryIdentity!(input, sig),
      ),
    )

    const startedAt = Date.now()
    const deadlineAt = startedAt + 100
    const caller = new AbortController()
    const obs = new AbortController()
    const res = await boot.loadHostTrajectoryIdentityBeforePrompt({
      resolvedSessionId: sessionId,
      cwd: '/tmp/workspace',
      observationSignal: obs.signal,
      callerSignal: caller.signal,
      loadSignal: AbortSignal.any([caller.signal, obs.signal, AbortSignal.timeout(500)]),
      deadlineAt,
    })
    const elapsedMs = Date.now() - startedAt

    // Valid `ok` arrived and was ACKed, yet withheld `ready` timed out -> MUST return timeout, NOT ok!
    expect(resultAcked).toBe(true)
    expect(res.status).toBe('timeout')
    expect(elapsedMs).toBeLessThan(600)
    expect(retireReasons).toContain('timeout')

    // Physical resources stay owned until actual worker exit.
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
      memBefore + NATIVE_OWNER_WORKING_BYTES,
    )
    expect(existsSync(stagingDir!)).toBe(true)
    let disposed = false
    const disposeP = files.dispose().then(() => {
      disposed = true
      return undefined
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(disposed).toBe(false)

    currentExit!.resolve({
      type: 'agy-storage.worker.closed.event',
      workerKey: currentWorkerKey!,
      exitCode: 0,
      signal: null,
      timedOut: true,
      cancelled: false,
    })
    await disposeP
    expect(disposed).toBe(true)
    expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    expect(existsSync(stagingDir!)).toBe(false)
  })

  it('enforces the 150 ms MCP correlation ceiling in real elapsed time when tryLoadHostTrajectoryId stalls and prevents late trajectory pinning', async () => {
    const nativeSessionId = randomUUID()
    const runId = randomUUID()
    let lookupCalls = 0
    const lateLookupSettled = Promise.withResolvers<void>()
    const server = new AgyRunMcpServer({
      runId,
      getNativeSessionId: () => nativeSessionId,
      getExecutorId: () => 'exec-mcp-stall',
      getRootStepIdx: () => 0,
      hasZeroTurnStepBoundary: () => true,
      tryLoadHostTrajectoryId: async () => {
        lookupCalls += 1
        if (lookupCalls === 1) {
          // Deliberately ignore remainingMs and stall 450 ms (3x the 150 ms MCP deadline!).
          await new Promise((r) => setTimeout(r, 450))
          lateLookupSettled.resolve()
          return { trajectoryId: 'traj-late-pin', stepCount: 0 }
        }
        return undefined
      },
      bindingGeneration: 1,
      isRootCurrent: () => true,
      isSourceCurrent: () => true,
      workflow: undefined,
      authorization: undefined,
      requestSessionTitle: true,
      sourceGrant: undefined,
      sourceReader: undefined,
      isPlanRetentionCurrent: () => false,
    })

    const endpoint = await server.start()
    try {
      server.observeAcpToolCall({
        toolCallId: 'tc-stall-1',
        rawToolName: `mcp_${server.serverName}_publish_session_title`,
        status: 'in_progress',
        args: { title: 'Stalled lookup title' },
      })
      const startedAt = Date.now()
      const res1: unknown = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'publish_session_title',
            arguments: { title: 'Stalled lookup title' },
            _meta: {
              'antigravity.google/root_conversation_id': nativeSessionId,
              'antigravity.google/conversation_id': nativeSessionId,
              progressToken: 'traj-late-pin:0',
            },
          },
        }),
      }).then((r) => r.json())
      const elapsedMs = Date.now() - startedAt

      // Enforced 150 ms deadline in real elapsed time (far shorter than the 450 ms stalled lookup!).
      expect(elapsedMs).toBeLessThan(360)
      expect(res1).toMatchObject({ result: { isError: true } })

      // Wait for call #1's late promise to resolve, then verify it NEVER pinned 'traj-late-pin'!
      await lateLookupSettled.promise
      await new Promise((r) => setTimeout(r, 20))
      server.observeAcpToolCall({
        toolCallId: 'tc-stall-2',
        rawToolName: `mcp_${server.serverName}_publish_session_title`,
        status: 'in_progress',
        args: { title: 'Second call title' },
      })
      const res2: unknown = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'publish_session_title',
            arguments: { title: 'Second call title' },
            _meta: {
              'antigravity.google/root_conversation_id': nativeSessionId,
              'antigravity.google/conversation_id': nativeSessionId,
              progressToken: 'traj-late-pin:1',
            },
          },
        }),
      }).then((r) => r.json())

      expect(res2).toMatchObject({ result: { isError: true } })
      expect(lookupCalls).toBe(2)
    } finally {
      await server.close()
    }
  })

  it('preserves structured user_stop abort reason across queued, cold-opening, active-reading, and transient_churn backoff phases while keeping disposal and NativeCapacityError distinguishable', async () => {
    const memBefore = nativeWorkingMemoryDiagnostics().chargedBytes ?? 0
    const sessionId = randomUUID()

    // Phase 1 & 3: Active reading + Queued request behind it (with withheld exit on active worker).
    {
      let stagingDir: string | undefined
      const requestSent = Promise.withResolvers<void>()
      let currentExit: PromiseWithResolvers<AgyStorageWorkerClosedEvent | undefined> | undefined
      let currentWorkerKey: import('@pact/contracts').AgyStorageWorkerKey | undefined

      const transport: AgyStorageTransport = {
        generation: randomUUID(),
        open: () => Promise.reject(new Error('single-op open unused')),
        openIdentityRequest: (req) => {
          currentWorkerKey = req.workerKey
          currentExit = Promise.withResolvers<AgyStorageWorkerClosedEvent | undefined>()
          const port: AgyStorageJobPort = {
            onMessage: () => undefined,
            postMessage: (msg) => {
              const parsed = agyStoragePortRequestMessageSchema.safeParse(msg)
              if (parsed.success) {
                stagingDir = parsed.data.input.tempStagingDir
                requestSent.resolve()
              }
            },
            close: () => undefined,
          }
          return {
            opened: Promise.resolve(port),
            workerExited: currentExit.promise,
            release: () => Promise.resolve(true),
            retire: () => undefined,
            cancel: () => undefined,
          }
        },
      }
      configureDefaultAgyStorageTransport(transport)
      const files = new NativeForkFiles()
      const storageClient = createAgyNativeStorageClient(files, '/tmp/agy')
      const boot = new AgySessionBootstrapper(
        makeFakeBootstrapRuntime(['/tmp/agy'], (input, sig) =>
          storageClient.readTrajectoryIdentity!(input, sig),
        ),
      )

      const activeCaller = new AbortController()
      const activeObs = new AbortController()
      const activePromise = boot.loadHostTrajectoryIdentityBeforePrompt({
        resolvedSessionId: sessionId,
        cwd: '/tmp/workspace',
        observationSignal: activeObs.signal,
        callerSignal: activeCaller.signal,
        loadSignal: AbortSignal.any([activeCaller.signal, activeObs.signal]),
        deadlineAt: Date.now() + 8_000,
      })
      await requestSent.promise

      // Queue a second request behind the active reading request and abort it with user_stop.
      const queuedCaller = new AbortController()
      const queuedObs = new AbortController()
      const queuedPromise = boot.loadHostTrajectoryIdentityBeforePrompt({
        resolvedSessionId: randomUUID(),
        cwd: '/tmp/workspace',
        observationSignal: queuedObs.signal,
        callerSignal: queuedCaller.signal,
        loadSignal: AbortSignal.any([queuedCaller.signal, queuedObs.signal]),
        deadlineAt: Date.now() + 8_000,
      })
      const queuedStopReason = createRunStopAbortReason('user_stop')
      queuedCaller.abort(queuedStopReason)
      const queuedErr = await queuedPromise.catch((err: unknown) => err)
      expect(queuedErr).toBe(queuedStopReason)
      expect(isRequestedStopCancellationError(queuedErr, queuedCaller.signal, true)).toBe(true)

      // Now abort the active reading request with user_stop while workerExited is STILL withheld!
      const activeStopReason = createRunStopAbortReason('user_stop')
      activeCaller.abort(activeStopReason)
      const activeErr = await activePromise.catch((err: unknown) => err)
      expect(activeErr).toBe(activeStopReason)
      expect(isRequestedStopCancellationError(activeErr, activeCaller.signal, true)).toBe(true)

      // Memory & staging dir remain retained until confirmed exit, then clean up cleanly.
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
        memBefore + NATIVE_OWNER_WORKING_BYTES,
      )
      expect(existsSync(stagingDir!)).toBe(true)
      currentExit!.resolve({
        type: 'agy-storage.worker.closed.event',
        workerKey: currentWorkerKey!,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: true,
      })
      await files.dispose()
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
      expect(existsSync(stagingDir!)).toBe(false)
    }

    // Phase 2: Cold opening (opened promise pending, workerExited withheld).
    {
      const openStarted = Promise.withResolvers<void>()
      let currentExit: PromiseWithResolvers<AgyStorageWorkerClosedEvent | undefined> | undefined
      let currentWorkerKey: import('@pact/contracts').AgyStorageWorkerKey | undefined

      const transport: AgyStorageTransport = {
        generation: randomUUID(),
        open: () => Promise.reject(new Error('single-op open unused')),
        openIdentityRequest: (req) => {
          currentWorkerKey = req.workerKey
          currentExit = Promise.withResolvers<AgyStorageWorkerClosedEvent | undefined>()
          openStarted.resolve()
          return {
            opened: new Promise<AgyStorageJobPort>(() => undefined),
            workerExited: currentExit.promise,
            release: () => Promise.resolve(true),
            retire: () => undefined,
            cancel: () => undefined,
          }
        },
      }
      configureDefaultAgyStorageTransport(transport)
      const files = new NativeForkFiles()
      const storageClient = createAgyNativeStorageClient(files, '/tmp/agy')
      const boot = new AgySessionBootstrapper(
        makeFakeBootstrapRuntime(['/tmp/agy'], (input, sig) =>
          storageClient.readTrajectoryIdentity!(input, sig),
        ),
      )

      const caller = new AbortController()
      const obs = new AbortController()
      const pending = boot.loadHostTrajectoryIdentityBeforePrompt({
        resolvedSessionId: sessionId,
        cwd: '/tmp/workspace',
        observationSignal: obs.signal,
        callerSignal: caller.signal,
        loadSignal: AbortSignal.any([caller.signal, obs.signal]),
        deadlineAt: Date.now() + 8_000,
      })
      await openStarted.promise

      const stopReason = createRunStopAbortReason('user_stop')
      caller.abort(stopReason)
      const err = await pending.catch((e: unknown) => e)
      expect(err).toBe(stopReason)
      expect(isRequestedStopCancellationError(err, caller.signal, true)).toBe(true)
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(
        memBefore + NATIVE_OWNER_WORKING_BYTES,
      )

      currentExit!.resolve({
        type: 'agy-storage.worker.closed.event',
        workerKey: currentWorkerKey!,
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: true,
      })
      await files.dispose()
      expect(nativeWorkingMemoryDiagnostics().chargedBytes).toBe(memBefore)
    }

    // Phase 4: transient_churn backoff (delayAbortable) preserves structured user_stop reason.
    {
      vi.useFakeTimers()
      try {
        let attempts = 0
        const boot = new AgySessionBootstrapper(
          makeFakeBootstrapRuntime(['/tmp/agy'], async () => {
            attempts += 1
            return { status: 'transient_churn', reason: 'wal-busy' }
          }),
        )
        const caller = new AbortController()
        const obs = new AbortController()
        const pending = boot.loadHostTrajectoryIdentityBeforePrompt({
          resolvedSessionId: sessionId,
          cwd: '/tmp/workspace',
          observationSignal: obs.signal,
          callerSignal: caller.signal,
          loadSignal: AbortSignal.any([caller.signal, obs.signal]),
          deadlineAt: Date.now() + 8_000,
        })
        // Advance 10 ms into the 25 ms delayAbortable backoff so the abort listener is definitely armed.
        await vi.advanceTimersByTimeAsync(10)
        expect(attempts).toBe(1)
        const stopReason = createRunStopAbortReason('user_stop')
        caller.abort(stopReason)
        const err = await pending.catch((e: unknown) => e)
        expect(err).toBe(stopReason)
        expect(isRequestedStopCancellationError(err, caller.signal, true)).toBe(true)
        expect(attempts).toBe(1)
      } finally {
        vi.useRealTimers()
      }
    }

    // Distinguishability: disposal still throws 'Antigravity is shutting down.', and genuine
    // NativeCapacityError is never disguised as a user Stop even if callerSignal aborts.
    {
      const caller = new AbortController()
      const obs = new AbortController()
      const disposeBoot = new AgySessionBootstrapper(
        makeFakeBootstrapRuntime(['/tmp/agy'], async (_input, sig) => {
          await new Promise<void>((_res, rej) => {
            sig.addEventListener('abort', () => rej(sig.reason), { once: true })
          })
          return { status: 'missing' }
        }),
      )
      const disposePending = disposeBoot.loadHostTrajectoryIdentityBeforePrompt({
        resolvedSessionId: sessionId,
        cwd: '/tmp/workspace',
        observationSignal: obs.signal,
        callerSignal: caller.signal,
        loadSignal: AbortSignal.any([caller.signal, obs.signal]),
        deadlineAt: Date.now() + 8_000,
      })
      obs.abort(new Error('adapter disposed'))
      await expect(disposePending).rejects.toThrow(/Antigravity is shutting down/u)

      const capCaller = new AbortController()
      const capObs = new AbortController()
      const capBoot = new AgySessionBootstrapper(
        makeFakeBootstrapRuntime(['/tmp/agy'], async () => {
          capCaller.abort(createRunStopAbortReason('user_stop'))
          throw new NativeCapacityError('Antigravity identity queue is full.')
        }),
      )
      const capErr = await capBoot
        .loadHostTrajectoryIdentityBeforePrompt({
          resolvedSessionId: sessionId,
          cwd: '/tmp/workspace',
          observationSignal: capObs.signal,
          callerSignal: capCaller.signal,
          loadSignal: AbortSignal.any([capCaller.signal, capObs.signal]),
          deadlineAt: Date.now() + 8_000,
        })
        .catch((e: unknown) => e)
      expect(capErr).toBeInstanceOf(NativeCapacityError)
      expect(isRequestedStopCancellationError(capErr, capCaller.signal, true)).toBe(false)
    }
  })
})
