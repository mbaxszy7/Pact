import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { realpath } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProjectCatalogRepository } from '@pact/persistence'

import {
  MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
  TERMINAL_FLOW_HIGH_WATERMARK_BYTES,
  TERMINAL_FLOW_LOW_WATERMARK_BYTES,
  type TerminalOutputEvent,
  type TerminalPortAttachResponse,
  type TerminalPortRevokedEvent,
  type TerminalSummary,
} from '@pact/contracts'

import { TerminalManager, type TerminalDirectPortLike } from './terminal-manager.js'

interface FakeWorkerHandle {
  readonly posted: unknown[]
  terminated: boolean
  postMessage(packet: { id: number; type: string }): void
  emit(event: string, ...args: unknown[]): boolean
}

const workerHarness = vi.hoisted(() => ({
  latestWorker: undefined as FakeWorkerHandle | undefined,
  getLatestWorker(): FakeWorkerHandle | undefined {
    return this.latestWorker
  },
}))

vi.mock('node:worker_threads', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  class FakeWorker extends Emitter {
    readonly posted: unknown[] = []
    terminated = false

    constructor() {
      super()
      workerHarness.latestWorker = this
    }

    postMessage(packet: { id: number; type: string }): void {
      this.posted.push(packet)
      queueMicrotask(() => {
        this.emit('message', { type: 'reply', id: packet.id, ok: true, value: { updated: true } })
      })
    }

    async terminate(): Promise<number> {
      this.terminated = true
      this.emit('exit', 0)
      return 0
    }
  }
  return { Worker: FakeWorker }
})

class FakeUtilityPort extends EventEmitter implements TerminalDirectPortLike {
  readonly posted: unknown[] = []
  started = false
  closed = false
  throwOnPost = false

  postMessage(message: unknown): void {
    if (this.throwOnPost) throw new Error('port dead')
    this.posted.push(message)
  }

  start(): void {
    this.started = true
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }

  deliverMessage(data: unknown): void {
    this.emit('message', { data })
  }
}

async function createTerminalManagerHarness(options?: {
  directSubscriptionStallMs?: number
  delayedShutdown?: () => Promise<void>
  projectDirectoryPath?: string
}) {
  workerHarness.latestWorker = undefined
  const outputEvents: TerminalOutputEvent[] = []
  const stateEvents: unknown[] = []
  const portControlMessages: Array<TerminalPortAttachResponse | TerminalPortRevokedEvent> = []
  const terminalId = randomUUID()
  const projectId = randomUUID()
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal repository stub for direct-port tests.
  const projectCatalog = {
    find: vi.fn<
      (
        id: string,
      ) =>
        | { id: string; name: string; directoryPath: string; kind: 'git'; createdAt: string }
        | undefined
    >((id) =>
      options?.projectDirectoryPath && id === projectId
        ? {
            id: projectId,
            name: 'Repo',
            directoryPath: options.projectDirectoryPath,
            kind: 'git',
            createdAt: '2026-12-10T00:00:00.000Z',
          }
        : undefined,
    ),
  } as unknown as ProjectCatalogRepository
  const manager = new TerminalManager({
    projectCatalog,
    directSubscriptionStallMs: options?.directSubscriptionStallMs ?? 50,
    onOutputEvent: (evt) => outputEvents.push(evt),
    onStateEvent: (evt) => stateEvents.push(evt),
    onPortControlMessage: (msg) => portControlMessages.push(msg),
    isQuitSealed: () => false,
  })

  const pauseOutput = vi.fn<() => void>()
  const resumeOutput = vi.fn<() => void>()
  const shutdown = vi.fn<
    () => Promise<{ exitCode: number; signal: null; cleanupConfirmed: boolean }>
  >(async () => {
    if (options?.delayedShutdown) await options.delayedShutdown()
    return {
      exitCode: 0,
      signal: null,
      cleanupConfirmed: true,
    }
  })
  const summary: TerminalSummary = {
    id: terminalId,
    projectId,
    index: 1,
    title: 'Terminal 1',
    shell: 'zsh',
    cwd: '/repo',
    state: 'running',
    hasActiveChild: false,
    childCount: 0,
    foregroundCommand: null,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    seq: 0,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
  }

  const ensureWorkerRaw: unknown = Reflect.get(manager, 'ensureWorker')
  if (typeof ensureWorkerRaw !== 'function') throw new Error('Expected ensureWorker method')
  await Promise.resolve(Reflect.apply(ensureWorkerRaw, manager, []))
  const worker = workerHarness.getLatestWorker()
  if (!worker) throw new Error('Expected FakeWorker to be created by TerminalManager.ensureWorker')

  const terminalsMapRaw: unknown = Reflect.get(manager, 'terminals')
  if (!(terminalsMapRaw instanceof Map)) throw new Error('Expected terminals Map')
  const terminalsMap = terminalsMapRaw
  const entry = {
    summary,
    helper: {
      pauseOutput,
      resumeOutput,
      shutdown,
      writeInput: vi.fn<() => boolean>(() => true),
      resize: vi.fn<() => void>(),
      requestActivityPing: vi.fn<() => void>(),
    },
    visible: false,
    legacyVisible: false,
    legacyBackpressurePaused: false,
    explicitRetained: true,
    rendererRetained: true,
    rendererBackpressurePaused: false,
    lastWorkerVisible: false,
    lastWorkerRetained: true,
    directSubscriptions: new Map(),
    pendingOutputQueue: [],
    queuedOutputBytes: 0,
    inFlightFeedCount: 0,
    inFlightFeedBytes: 0,
    inFlightFeeds: [],
    enqueuedOutputSeq: 0,
    ackedOutputSeq: 0,
    outputFeedGapDetected: false,
    pendingTailWaiters: [],
    outputBufferDegraded: false,
    interactiveTouched: false,
    cwdPotentiallyChanged: false,
    scriptDispatchInFlight: false,
    scriptDispatchCooldownUntilMs: 0,
    inputStreams: new Map(),
    workerCreated: true,
    workerFaulted: false,
    memoryExceeded: false,
  }
  terminalsMap.set(terminalId, entry)

  const emitWorkerChunk = (seq: number, data: string) => {
    const utf8Bytes = Buffer.byteLength(data, 'utf8')
    worker.emit('message', {
      type: 'output',
      chunks: [
        {
          terminalId,
          projectId,
          seq,
          previousSeq: seq - 1,
          utf8Bytes,
          data,
          inputModes: { bracketedPaste: false, applicationCursor: false },
        },
      ],
    })
  }

  return {
    manager,
    worker,
    terminalId,
    projectId,
    entry,
    outputEvents,
    stateEvents,
    portControlMessages,
    pauseOutput,
    resumeOutput,
    emitWorkerChunk,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('TerminalManager direct MessagePort data plane & backpressure', () => {
  it('confirms attach via control response, enforces watermarks, and closes ports before PTY teardown on dispose', async () => {
    let releasePtyShutdown!: () => void
    const fx = await createTerminalManagerHarness({
      delayedShutdown: () =>
        new Promise((resolve) => {
          releasePtyShutdown = resolve
        }),
    })
    const subId = randomUUID()
    const requestId = randomUUID()
    const port = new FakeUtilityPort()

    const consumed = fx.manager.consumeParentPortMessage(
      { type: 'terminal.port.attach', requestId, subscriptionId: subId, terminalId: fx.terminalId },
      [port],
    )
    expect(consumed).toBe(true)
    expect(fx.portControlMessages).toContainEqual({
      type: 'terminal.port.attach.response',
      requestId,
      ok: true,
    })

    const chunk32k = 'x'.repeat(MAX_TERMINAL_OUTPUT_CHUNK_BYTES)
    const chunksNeeded = Math.ceil(
      TERMINAL_FLOW_HIGH_WATERMARK_BYTES / MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
    )
    for (let i = 1; i <= chunksNeeded; i += 1) {
      fx.emitWorkerChunk(i, chunk32k)
    }
    expect(fx.outputEvents).toHaveLength(0)
    expect(port.posted).toHaveLength(chunksNeeded)
    expect(fx.pauseOutput).toHaveBeenCalled()

    // ACK enough bytes to drop to low watermark -> resumes PTY!
    fx.resumeOutput.mockClear()
    const ackBytes =
      chunksNeeded * MAX_TERMINAL_OUTPUT_CHUNK_BYTES - TERMINAL_FLOW_LOW_WATERMARK_BYTES
    port.deliverMessage({
      subscriptionId: subId,
      terminalId: fx.terminalId,
      ackedSeq: chunksNeeded,
      ackedBytes: ackBytes,
    })
    expect(fx.resumeOutput).toHaveBeenCalled()

    // dispose() closes data ports and resumes stdout IMMEDIATELY before PTY shutdown completes
    // so paused backpressure can never block FRAME_EXIT.
    fx.resumeOutput.mockClear()
    const disposePromise = fx.manager.dispose()
    expect(port.closed).toBe(true)
    expect(fx.resumeOutput).toHaveBeenCalled()
    releasePtyShutdown()
    await disposePromise
  })

  it('evicts a permanently stalled open subscriber after deadline so healthy subscribers and PTY resume', async () => {
    vi.useFakeTimers()
    const fx = await createTerminalManagerHarness({ directSubscriptionStallMs: 100 })
    const slowSubId = randomUUID()
    const fastSubId = randomUUID()
    const slowPort = new FakeUtilityPort()
    const fastPort = new FakeUtilityPort()

    expect(
      fx.manager.attachSubscriptionPort(
        { subscriptionId: slowSubId, terminalId: fx.terminalId },
        slowPort,
      ),
    ).toBe(true)
    expect(
      fx.manager.attachSubscriptionPort(
        { subscriptionId: fastSubId, terminalId: fx.terminalId },
        fastPort,
      ),
    ).toBe(true)

    const chunk32k = 'a'.repeat(MAX_TERMINAL_OUTPUT_CHUNK_BYTES)
    const chunksNeeded = Math.ceil(
      TERMINAL_FLOW_HIGH_WATERMARK_BYTES / MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
    )
    for (let i = 1; i <= chunksNeeded; i += 1) {
      fx.emitWorkerChunk(i, chunk32k)
      fastPort.deliverMessage({
        subscriptionId: fastSubId,
        terminalId: fx.terminalId,
        ackedSeq: i,
        ackedBytes: MAX_TERMINAL_OUTPUT_CHUNK_BYTES,
      })
    }

    expect(fx.pauseOutput).toHaveBeenCalled()
    fx.resumeOutput.mockClear()

    // Slow port stays OPEN without ACKing -> stall timer evicts ONLY slowSubId and resumes PTY!
    vi.advanceTimersByTime(101)
    expect(slowPort.closed).toBe(true)
    expect(fastPort.closed).toBe(false)
    expect(fx.resumeOutput).toHaveBeenCalled()
    expect(fx.portControlMessages).toContainEqual({
      type: 'terminal.port.revoked.event',
      subscriptionId: slowSubId,
      terminalId: fx.terminalId,
      reason: 'stalled',
    })

    await fx.manager.dispose()
  })

  it('survives worker error+exit, revokes old generation ports once, and rejects over-limit/stale ACKs', async () => {
    const fx = await createTerminalManagerHarness()
    const subId = randomUUID()
    const port = new FakeUtilityPort()

    fx.manager.attachSubscriptionPort({ subscriptionId: subId, terminalId: fx.terminalId }, port)
    fx.emitWorkerChunk(1, 'hello')

    // Worker emits error followed by exit -> Utility survives (no uncaught error), closes old port, bumps inputEpoch!
    fx.worker.emit('error', new Error('worker crashed'))
    fx.worker.emit('exit', 1)

    expect(port.closed).toBe(true)
    expect(fx.portControlMessages).toContainEqual({
      type: 'terminal.port.revoked.event',
      subscriptionId: subId,
      terminalId: fx.terminalId,
      reason: 'worker_fault',
    })
    expect(fx.entry.summary.inputEpoch).toBe(2)
    expect(fx.entry.summary.seq).toBe(0)

    // Over-ACK exceeding emitted bytes fails closed.
    const sub2 = randomUUID()
    const port2 = new FakeUtilityPort()
    fx.manager.attachSubscriptionPort({ subscriptionId: sub2, terminalId: fx.terminalId }, port2)
    fx.emitWorkerChunk(1, 'abcd')
    port2.deliverMessage({
      subscriptionId: sub2,
      terminalId: fx.terminalId,
      ackedSeq: 1,
      ackedBytes: 999,
    })
    expect(port2.closed).toBe(true)

    await fx.manager.dispose()
  })

  it('settles rendererRetained order-independently and preserves active views during cross-window project release', async () => {
    const fx = await createTerminalManagerHarness()
    const subA = randomUUID()
    const portA = new FakeUtilityPort()
    fx.manager.attachSubscriptionPort({ subscriptionId: subA, terminalId: fx.terminalId }, portA)

    // Peer close arrives BEFORE Main's detach(rendererRetained: false) -> final rendererRetained must still be false.
    portA.close()
    expect(fx.entry.rendererRetained).toBe(true)
    fx.manager.detachSubscriptionPort({
      subscriptionId: subA,
      terminalId: fx.terminalId,
      rendererRetained: false,
    })
    expect(fx.entry.rendererRetained).toBe(false)

    // Active Window B subscription stays retained even if Window A sends setVisibility(false, false).
    const subB = randomUUID()
    const portB = new FakeUtilityPort()
    fx.manager.attachSubscriptionPort({ subscriptionId: subB, terminalId: fx.terminalId }, portB)
    await fx.manager.setVisibility({
      terminalId: fx.terminalId,
      visible: false,
      rendererRetained: false,
    })
    expect(fx.entry.visible).toBe(true)
    expect(fx.entry.rendererRetained).toBe(true)

    await fx.manager.dispose()
  })

  it('keeps readRemoteView strictly pure-observer, checks projectId, and resets cursors on inputEpoch mismatch', async () => {
    const fx = await createTerminalManagerHarness()
    const beforeSummary = { ...fx.entry.summary }
    const beforeVisible = fx.entry.visible
    const beforeRetained = fx.entry.rendererRetained
    const origPostMessage = fx.worker.postMessage.bind(fx.worker)
    let lastRemotePacket: unknown
    fx.worker.postMessage = (packet: { id: number; type: string }) => {
      if (packet.type === 'remote-view') {
        lastRemotePacket = packet
        queueMicrotask(() => {
          fx.worker.emit('message', {
            type: 'reply',
            id: packet.id,
            ok: true,
            value: {
              kind: 'unchanged',
              seq: 9,
              cols: 120,
              rows: 40,
              inputModes: { bracketedPaste: true, applicationCursor: false },
            },
          })
        })
        return
      }
      origPostMessage(packet)
    }

    // Wrong projectId is rejected cleanly before touching worker.
    const wrongProject = await fx.manager.readRemoteView({
      projectId: randomUUID(),
      terminalId: fx.terminalId,
    })
    expect(wrongProject).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    expect(lastRemotePacket).toBeUndefined()

    // Mismatched expectedInputEpoch strips fromSeq/snapshotVersion/offset so worker returns full snapshot.
    const mismatchRes = await fx.manager.readRemoteView({
      projectId: fx.projectId,
      terminalId: fx.terminalId,
      expectedInputEpoch: fx.entry.summary.inputEpoch + 5,
      fromSeq: 3,
      snapshotVersion: 3,
      offset: 100,
      expectedCols: 80,
      expectedRows: 24,
    })
    expect(mismatchRes.ok).toBe(true)
    expect(lastRemotePacket).toEqual({
      id: expect.any(Number),
      type: 'remote-view',
      terminalId: fx.terminalId,
    })

    // Pure observer invariant: entry.summary, visibility, and backpressure are completely untouched.
    expect(fx.entry.summary).toEqual(beforeSummary)
    expect(fx.entry.visible).toBe(beforeVisible)
    expect(fx.entry.rendererRetained).toBe(beforeRetained)

    // Matching expectedInputEpoch forwards cursor fields cleanly.
    const matchRes = await fx.manager.readRemoteView({
      projectId: fx.projectId,
      terminalId: fx.terminalId,
      expectedInputEpoch: fx.entry.summary.inputEpoch,
      fromSeq: 4,
      expectedCols: 80,
      expectedRows: 24,
    })
    expect(matchRes.ok).toBe(true)
    expect(lastRemotePacket).toMatchObject({
      type: 'remote-view',
      terminalId: fx.terminalId,
      fromSeq: 4,
      expectedCols: 80,
      expectedRows: 24,
    })

    await fx.manager.dispose()
  })

  it('requires explicit claimControl before local write when remote holds control and aborts remote script start on revocation', async () => {
    const projectDir = await realpath(process.cwd())
    const fx = await createTerminalManagerHarness({ projectDirectoryPath: projectDir })
    const remoteOwner = randomUUID()
    const writeSpy = vi.spyOn(fx.entry.helper, 'writeInput').mockReturnValue(true)

    const claimed = fx.manager.claimControl({ terminalId: fx.terminalId }, remoteOwner)
    expect(claimed).toMatchObject({
      ok: true,
      value: { claimed: true, terminal: { controlRole: 'controller' } },
    })

    // Local write MUST NOT implicitly steal control back from remote peer.
    const staleLocalWrite = fx.manager.write({
      terminalId: fx.terminalId,
      streamId: randomUUID(),
      chunkSeq: 0,
      expectedEpoch: fx.entry.summary.inputEpoch,
      data: 'stale-local\r',
    })
    expect(staleLocalWrite).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(writeSpy).not.toHaveBeenCalled()

    // Explicit local claimControl restores local controller ownership so local writes succeed.
    expect(fx.manager.claimControl({ terminalId: fx.terminalId })).toMatchObject({
      ok: true,
      value: { claimed: true },
    })
    expect(
      fx.manager.write({
        terminalId: fx.terminalId,
        streamId: randomUUID(),
        chunkSeq: 0,
        expectedEpoch: fx.entry.summary.inputEpoch,
        data: 'echo ok\r',
      }),
    ).toMatchObject({ ok: true, value: { written: true, acceptedSeq: 0 } })
    expect(writeSpy).toHaveBeenCalledTimes(1)

    // Remote script start revoked while awaiting realpath/createForScript MUST abort with PERMISSION_DENIED without writing.
    writeSpy.mockClear()
    const scriptPromise = fx.manager.runScriptCommand({
      projectId: fx.projectId,
      title: 'Test',
      ownerKey: remoteOwner,
      resolveCommand: () => ({ ok: true, value: 'pnpm test' }),
    })
    fx.manager.releaseRemoteControl({ ownerKey: remoteOwner })
    const scriptRes = await scriptPromise
    expect(scriptRes).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
    expect(writeSpy).not.toHaveBeenCalled()

    // claimControl rejects taking over a terminal while scriptDispatchInFlight is true.
    fx.entry.scriptDispatchInFlight = true
    expect(fx.manager.claimControl({ terminalId: fx.terminalId }, remoteOwner)).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' },
    })
    fx.entry.scriptDispatchInFlight = false

    // resize returns UNCERTAIN (not INTERNAL) when worker sync fails after PTY helper.resize already ran.
    const origPostMessage = fx.worker.postMessage.bind(fx.worker)
    fx.worker.postMessage = (packet: { id: number; type: string }) => {
      if (packet.type === 'resize') {
        queueMicrotask(() => {
          fx.worker.emit('message', {
            type: 'reply',
            id: packet.id,
            ok: false,
            error: 'worker resize failed',
          })
        })
        return
      }
      origPostMessage(packet)
    }
    const resizeRes = await fx.manager.resize({ terminalId: fx.terminalId, cols: 110, rows: 32 })
    expect(resizeRes).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })

    // If a terminal is closed while worker resize is in flight and resize rejects later,
    // no upsert state event may resurrect the removed terminal.
    let rejectPendingResize!: () => void
    fx.worker.postMessage = (packet: { id: number; type: string }) => {
      if (packet.type === 'resize') {
        rejectPendingResize = () => {
          fx.worker.emit('message', {
            type: 'reply',
            id: packet.id,
            ok: false,
            error: 'worker terminated after close',
          })
        }
        return
      }
      origPostMessage(packet)
    }
    const pendingResize = fx.manager.resize({ terminalId: fx.terminalId, cols: 95, rows: 28 })
    await fx.manager.close({ terminalId: fx.terminalId, force: true })
    const eventCountAfterClose = fx.stateEvents.length
    rejectPendingResize()
    const resizeAfterClose = await pendingResize
    expect(resizeAfterClose).toMatchObject({ ok: false, error: { code: 'UNCERTAIN' } })
    expect(fx.stateEvents.slice(eventCountAfterClose)).toHaveLength(0)

    await fx.manager.dispose()
  })

  it('awaits workerReadyPromise in readSnapshot and readRemoteView before querying worker during startup', async () => {
    const fx = await createTerminalManagerHarness()
    let resolveReady!: () => void
    const workerReadyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    fx.entry.workerCreated = false
    Reflect.set(fx.entry, 'workerReadyPromise', workerReadyPromise)

    const origPostMessage = fx.worker.postMessage.bind(fx.worker)
    fx.worker.postMessage = (packet: { id: number; type: string }) => {
      if (packet.type === 'snapshot' || packet.type === 'remote-view') {
        fx.worker.posted.push(packet)
        queueMicrotask(() => {
          if (!fx.entry.workerCreated) {
            fx.worker.emit('message', {
              type: 'reply',
              id: packet.id,
              ok: false,
              error: 'Terminal instance not found.',
            })
            return
          }
          fx.worker.emit('message', {
            type: 'reply',
            id: packet.id,
            ok: true,
            value:
              packet.type === 'snapshot'
                ? {
                    kind: 'delta',
                    fromSeq: 0,
                    toSeq: 0,
                    chunks: [],
                    inputModes: { bracketedPaste: false, applicationCursor: false },
                  }
                : {
                    kind: 'unchanged',
                    seq: 0,
                    cols: 80,
                    rows: 24,
                    inputModes: { bracketedPaste: false, applicationCursor: false },
                  },
          })
        })
        return
      }
      origPostMessage(packet)
    }

    const postedBefore = fx.worker.posted.length
    const snapPromise = fx.manager.readSnapshot({ terminalId: fx.terminalId, fromSeq: 0 })
    const remotePromise = fx.manager.readRemoteView({
      projectId: fx.projectId,
      terminalId: fx.terminalId,
      fromSeq: 0,
    })

    // Neither call may hit the worker before workerCreated is true.
    await Promise.resolve()
    await Promise.resolve()
    expect(fx.worker.posted.slice(postedBefore)).toHaveLength(0)

    fx.entry.workerCreated = true
    resolveReady()

    const [snapRes, remoteRes] = await Promise.all([snapPromise, remotePromise])
    expect(snapRes).toMatchObject({ ok: true, value: { kind: 'delta', fromSeq: 0, toSeq: 0 } })
    expect(remoteRes).toMatchObject({ ok: true, value: { kind: 'unchanged', seq: 0 } })

    // If startup aborts before workerCreated becomes true, early snapshot/remote reads
    // unblock cleanly with CONTEXT_UNAVAILABLE without messaging the worker.
    let resolveAborted!: () => void
    fx.entry.workerCreated = false
    Reflect.set(
      fx.entry,
      'workerReadyPromise',
      new Promise<void>((resolve) => {
        resolveAborted = resolve
      }),
    )
    const postedBeforeAbort = fx.worker.posted.length
    const abortSnapPromise = fx.manager.readSnapshot({ terminalId: fx.terminalId, fromSeq: 0 })
    const abortRemotePromise = fx.manager.readRemoteView({
      projectId: fx.projectId,
      terminalId: fx.terminalId,
    })
    resolveAborted()
    const [abortSnap, abortRemote] = await Promise.all([abortSnapPromise, abortRemotePromise])
    expect(abortSnap).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    expect(abortRemote).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    expect(fx.worker.posted.slice(postedBeforeAbort)).toHaveLength(0)

    await fx.manager.dispose()
  })

  it('create() assigns workerReadyPromise before synchronous starting upsert so early readSnapshot returns CONTEXT_UNAVAILABLE on startup failure instead of worker INTERNAL error', async () => {
    const projectId = randomUUID()
    const missingDir = `/nonexistent-pact-terminal-test-${randomUUID()}`
    let earlySnapshotPromise: ReturnType<TerminalManager['readSnapshot']> | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal repository stub for startup-barrier test.
    const projectCatalog = {
      find: (id: string) =>
        id === projectId
          ? {
              id: projectId,
              name: 'MissingRepo',
              directoryPath: missingDir,
              kind: 'git' as const,
              createdAt: '2026-12-10T00:00:00.000Z',
            }
          : undefined,
    } as unknown as ProjectCatalogRepository

    const manager = new TerminalManager({
      projectCatalog,
      onOutputEvent: () => undefined,
      onStateEvent: (evt) => {
        if (evt.kind === 'upsert' && evt.terminal.state === 'starting' && !earlySnapshotPromise) {
          earlySnapshotPromise = manager.readSnapshot({
            terminalId: evt.terminal.id,
            fromSeq: 0,
          })
        }
      },
      isQuitSealed: () => false,
    })

    const createRes = await manager.create({ projectId, requestId: randomUUID() })
    expect(createRes.ok).toBe(false)
    expect(earlySnapshotPromise).toBeDefined()
    const earlySnap = await earlySnapshotPromise
    expect(earlySnap).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    await manager.dispose()
  })

  it('rejects awaiting readSnapshot/readRemoteView with CONTEXT_UNAVAILABLE when admission fails while worker create is in flight (finding-3)', async () => {
    const validDir = await realpath(process.cwd())
    const projectId = randomUUID()
    let quitSealed = false
    let releaseWorkerCreate!: () => void
    let startedTerminalId: string | undefined
    let earlySnapPromise: ReturnType<TerminalManager['readSnapshot']> | undefined
    let earlyRemotePromise: ReturnType<TerminalManager['readRemoteView']> | undefined
    const workerPackets: Array<{ id: number; type: string }> = []

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal repository stub for admission-race test.
    const projectCatalog = {
      find: (id: string) =>
        id === projectId
          ? {
              id: projectId,
              name: 'Repo',
              directoryPath: validDir,
              kind: 'git' as const,
              createdAt: '2026-12-10T00:00:00.000Z',
            }
          : undefined,
    } as unknown as ProjectCatalogRepository

    const manager = new TerminalManager({
      projectCatalog,
      onOutputEvent: () => undefined,
      onStateEvent: (evt) => {
        if (evt.kind === 'upsert' && evt.terminal.state === 'starting' && !startedTerminalId) {
          startedTerminalId = evt.terminal.id
          earlySnapPromise = manager.readSnapshot({ terminalId: evt.terminal.id, fromSeq: 0 })
          earlyRemotePromise = manager.readRemoteView({
            projectId,
            terminalId: evt.terminal.id,
            fromSeq: 0,
          })
        }
      },
      isQuitSealed: () => quitSealed,
    })

    // Pre-initialize FakeWorker so we can pause its 'create' reply right before checkStillAdmitted().
    const ensureWorkerRaw: unknown = Reflect.get(manager, 'ensureWorker')
    if (typeof ensureWorkerRaw !== 'function') throw new Error('Expected ensureWorker method')
    await Promise.resolve(Reflect.apply(ensureWorkerRaw, manager, []))
    const worker = workerHarness.getLatestWorker()
    if (!worker) throw new Error('Expected FakeWorker')

    const origPostMessage = worker.postMessage.bind(worker)
    worker.postMessage = (packet: { id: number; type: string }) => {
      workerPackets.push(packet)
      if (packet.type === 'create') {
        releaseWorkerCreate = () => {
          worker.emit('message', {
            type: 'reply',
            id: packet.id,
            ok: true,
            value: { seq: 0, inputModes: { bracketedPaste: false, applicationCursor: false } },
          })
        }
        return
      }
      origPostMessage(packet)
    }

    const createPromise = manager.create({ projectId, requestId: randomUUID() })
    await vi.waitFor(() => {
      expect(workerPackets.some((p) => p.type === 'create')).toBe(true)
    })

    // Seal quit while worker 'create' is in flight so checkStillAdmitted() throws right after create returns.
    quitSealed = true
    releaseWorkerCreate()

    const createRes = await createPromise
    expect(createRes.ok).toBe(false)
    expect(earlySnapPromise).toBeDefined()
    expect(earlyRemotePromise).toBeDefined()
    const [earlySnap, earlyRemote] = await Promise.all([earlySnapPromise!, earlyRemotePromise!])
    expect(earlySnap).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    expect(earlyRemote).toMatchObject({ ok: false, error: { code: 'CONTEXT_UNAVAILABLE' } })
    expect(
      workerPackets.filter((p) => p.type === 'snapshot' || p.type === 'remote-view'),
    ).toHaveLength(0)

    await manager.dispose()
  })
})
