import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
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
}) {
  workerHarness.latestWorker = undefined
  const outputEvents: TerminalOutputEvent[] = []
  const stateEvents: unknown[] = []
  const portControlMessages: Array<TerminalPortAttachResponse | TerminalPortRevokedEvent> = []
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal repository stub for direct-port tests.
  const projectCatalog = {
    find: vi.fn<() => undefined>(() => undefined),
  } as unknown as ProjectCatalogRepository
  const manager = new TerminalManager({
    projectCatalog,
    directSubscriptionStallMs: options?.directSubscriptionStallMs ?? 50,
    onOutputEvent: (evt) => outputEvents.push(evt),
    onStateEvent: (evt) => stateEvents.push(evt),
    onPortControlMessage: (msg) => portControlMessages.push(msg),
    isQuitSealed: () => false,
  })

  const terminalId = randomUUID()
  const projectId = randomUUID()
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
})
