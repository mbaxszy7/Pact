import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IPC_CHANNELS, type TerminalOutputEvent, type TerminalSummary } from '@pact/contracts'

import { LogicalIpcTrafficCollector } from '../shared/logical-ipc-traffic.js'
import {
  PreloadTerminalPortClient,
  type PreloadTerminalIpcLike,
  type PreloadTerminalMessagePort,
} from './terminal-port-client.js'

class FakePreloadPort implements PreloadTerminalMessagePort {
  private readonly messageListeners = new Set<(ev: MessageEvent) => void>()
  readonly posted: unknown[] = []
  started = false
  closed = false
  throwOnPost = false

  addEventListener(_type: 'message', listener: (ev: MessageEvent) => void): void {
    this.messageListeners.add(listener)
  }

  removeEventListener(_type: 'message', listener: (ev: MessageEvent) => void): void {
    this.messageListeners.delete(listener)
  }

  postMessage(message: unknown): void {
    if (this.throwOnPost) throw new Error('port closed')
    this.posted.push(message)
  }

  start(): void {
    this.started = true
  }

  close(): void {
    this.closed = true
  }

  deliver(data: unknown): void {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal MessageEvent test double.
    const event = { data } as MessageEvent
    for (const listener of Array.from(this.messageListeners)) {
      listener(event)
    }
  }
}

function makeSummary(terminalId: string, projectId: string): TerminalSummary {
  return {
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
    seq: 1,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
  }
}

function makeOutputEvent(
  terminalId: string,
  projectId: string,
  data = 'hello',
): TerminalOutputEvent {
  return {
    terminalId,
    projectId,
    seq: 1,
    previousSeq: 0,
    utf8Bytes: Buffer.byteLength(data, 'utf8'),
    data,
  }
}

function createHarness(withTraffic = false) {
  const emitter = new EventEmitter()
  const handlers = new Map<string, Set<unknown>>()
  const ipcRenderer: PreloadTerminalIpcLike = {
    on(channel, listener) {
      const set = handlers.get(channel) ?? new Set()
      set.add(listener)
      handlers.set(channel, set)
      emitter.on(channel, listener)
    },
    removeListener(channel, listener) {
      handlers.get(channel)?.delete(listener)
      emitter.removeListener(channel, listener)
    },
  }
  const fallbackListeners = new Set<(event: TerminalOutputEvent) => void>()
  const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>()
  const epoch = '00000000-0000-4000-8000-000000000001'
  const bridgeTraffic = withTraffic
    ? new LogicalIpcTrafficCollector('renderer-bridge', epoch)
    : undefined
  const portTraffic = withTraffic
    ? new LogicalIpcTrafficCollector('renderer-terminal-port', epoch)
    : undefined

  const client = new PreloadTerminalPortClient({
    ipcRenderer,
    invoke,
    fallbackOnTerminalOutput: (listener) => {
      fallbackListeners.add(listener)
      return () => {
        fallbackListeners.delete(listener)
      }
    },
    bridgeTraffic,
    portTraffic,
  })

  const emitGrant = (payload: unknown, ports: readonly FakePreloadPort[]) => {
    emitter.emit(IPC_CHANNELS.terminalPortGrant, { ports }, payload)
  }

  const emitRevoked = (payload: unknown) => {
    emitter.emit(IPC_CHANNELS.terminalPortRevoked, {}, payload)
  }

  return {
    client,
    emitter,
    handlers,
    invoke,
    bridgeTraffic,
    portTraffic,
    emitGrant,
    emitRevoked,
    fallbackListeners,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PreloadTerminalPortClient', () => {
  it('registers zero eager IPC listeners, delivers direct frames/ACKs, and detaches cleanly when idle', async () => {
    const { client, handlers, invoke, emitGrant } = createHarness(false)
    expect(handlers.size).toBe(0)

    const terminalId = randomUUID()
    const projectId = randomUUID()
    const subscriptionId = randomUUID()
    const port = new FakePreloadPort()

    invoke.mockImplementation(async (channel) => {
      if (channel === IPC_CHANNELS.terminalSubscribe) {
        emitGrant({ subscriptionId, terminalId }, [port])
        return {
          ok: true,
          value: { subscribed: true, terminal: makeSummary(terminalId, projectId) },
        }
      }
      if (channel === IPC_CHANNELS.terminalUnsubscribe) {
        return { ok: true, value: { unsubscribed: true } }
      }
      throw new Error(`Unexpected channel ${channel}`)
    })

    const received: TerminalOutputEvent[] = []
    const unsubOutput = client.onTerminalOutput((evt) => received.push(evt))
    expect(handlers.get(IPC_CHANNELS.terminalPortGrant)?.size).toBe(1)
    expect(handlers.get(IPC_CHANNELS.terminalPortRevoked)?.size).toBe(1)

    const sub = await client.subscribeTerminal({ terminalId, subscriptionId })
    expect(sub.ok).toBe(true)
    expect(port.started).toBe(true)

    const evt = makeOutputEvent(terminalId, projectId, 'direct-frame')
    port.deliver(evt)
    expect(received).toEqual([evt])

    const ack = await client.ackTerminalOutput({
      subscriptionId,
      terminalId,
      ackedSeq: 1,
      ackedBytes: evt.utf8Bytes,
    })
    expect(ack).toEqual({ ok: true, value: { acknowledged: true } })
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(port.posted).toEqual([
      { subscriptionId, terminalId, ackedSeq: 1, ackedBytes: evt.utf8Bytes },
    ])

    await client.unsubscribeTerminal({ subscriptionId })
    expect(port.closed).toBe(true)
    unsubOutput()
    expect(handlers.get(IPC_CHANNELS.terminalPortGrant)?.size).toBe(0)
    expect(handlers.get(IPC_CHANNELS.terminalPortRevoked)?.size).toBe(0)
  })

  it('records directional traffic cleanly: control grant on renderer-bridge and direct output/ACK on renderer-terminal-port', async () => {
    const { client, invoke, bridgeTraffic, portTraffic, emitGrant, emitRevoked } =
      createHarness(true)
    const terminalId = randomUUID()
    const projectId = randomUUID()
    const subscriptionId = randomUUID()
    const port = new FakePreloadPort()

    invoke.mockImplementation(async () => {
      emitGrant({ subscriptionId, terminalId }, [port])
      return { ok: true, value: { subscribed: true, terminal: makeSummary(terminalId, projectId) } }
    })

    await client.subscribeTerminal({ terminalId, subscriptionId })
    const evt = makeOutputEvent(terminalId, projectId, 'payload')
    port.deliver(evt)
    await client.ackTerminalOutput({
      subscriptionId,
      terminalId,
      ackedSeq: 1,
      ackedBytes: evt.utf8Bytes,
    })
    emitRevoked({ subscriptionId, terminalId, reason: 'stalled' })
    expect(port.closed).toBe(true)

    const bridgeSnap = bridgeTraffic!.snapshot()
    expect(bridgeSnap.complete).toBe(true)
    expect(bridgeSnap.activeTransports).toBe(0)
    // Main bridge records ONLY the 2 control events (grant + revoked) and ZERO business output/ACK bytes!
    expect(
      bridgeSnap.counters.find((row) => row.category === 'main-renderer.event')?.control.messages,
    ).toBe(2)
    expect(
      bridgeSnap.counters.find((row) => row.category === 'main-renderer.event')?.business.messages,
    ).toBe(0)
    expect(
      bridgeSnap.counters.find((row) => row.category === 'renderer-main.send')?.business.messages,
    ).toBe(0)

    const portSnap = portTraffic!.snapshot()
    expect(portSnap.complete).toBe(true)
    expect(portSnap.activeTransports).toBe(0)
    expect(
      portSnap.counters.find((row) => row.category === 'utility-renderer.terminal-output')?.business
        .messages,
    ).toBe(1)
    expect(
      portSnap.counters.find((row) => row.category === 'renderer-utility.terminal-ack')?.business
        .messages,
    ).toBe(1)
    client.dispose()
  })

  it('rejects unsolicited grants, handles in-flight releaseProjectTerminalViews race, and keeps frozen EventEmitter snapshot dispatch', async () => {
    const { client, invoke, emitGrant, fallbackListeners } = createHarness(false)
    const terminalId = randomUUID()
    const projectId = randomUUID()

    // Unsolicited grant (no matching active/pending subscription) is immediately closed and delivers 0 frames.
    const received: TerminalOutputEvent[] = []
    client.onTerminalOutput((evt) => received.push(evt))
    const unsolicitedPort = new FakePreloadPort()
    emitGrant({ subscriptionId: randomUUID(), terminalId }, [unsolicitedPort])
    expect(unsolicitedPort.closed).toBe(true)
    unsolicitedPort.deliver(makeOutputEvent(terminalId, projectId, 'unsolicited'))
    expect(received).toHaveLength(0)

    // Interleave releaseProjectTerminalViews while subscribeTerminal is still in-flight (projectId unknown yet!).
    let resolveSub!: (value: unknown) => void
    const subId = randomUUID()
    const inFlightPort = new FakePreloadPort()
    invoke.mockImplementation((channel) => {
      if (channel === IPC_CHANNELS.terminalSubscribe) {
        return new Promise((resolve) => {
          resolveSub = resolve
        })
      }
      if (channel === IPC_CHANNELS.terminalReleaseProjectViews) {
        return Promise.resolve({ ok: true, value: { released: true } })
      }
      return Promise.resolve({ ok: true, value: { unsubscribed: true } })
    })

    const subPromise = client.subscribeTerminal({ terminalId, subscriptionId: subId })
    emitGrant({ subscriptionId: subId, terminalId }, [inFlightPort])
    // Port stays buffered/unstarted while subscribe is still pending so released projects receive 0 frames!
    expect(inFlightPort.started).toBe(false)
    await client.releaseProjectTerminalViews({ projectId })
    resolveSub({
      ok: true,
      value: { subscribed: true, terminal: makeSummary(terminalId, projectId) },
    })
    const subOutcome = await subPromise
    expect(subOutcome.ok).toBe(false)
    expect(inFlightPort.closed).toBe(true)
    expect(inFlightPort.started).toBe(false)

    // Reentrant removal during dispatch honors EventEmitter snapshot semantics; dispose cleans fallback listeners.
    const sub2 = randomUUID()
    const port2 = new FakePreloadPort()
    invoke.mockImplementationOnce(async () => {
      emitGrant({ subscriptionId: sub2, terminalId }, [port2])
      return { ok: true, value: { subscribed: true, terminal: makeSummary(terminalId, projectId) } }
    })
    await client.subscribeTerminal({ terminalId, subscriptionId: sub2 })

    const secondCalls = vi.fn<() => void>()
    let unsubSecond: (() => void) | undefined
    client.onTerminalOutput(() => {
      unsubSecond?.()
    })
    unsubSecond = client.onTerminalOutput(secondCalls)

    port2.deliver(makeOutputEvent(terminalId, projectId, 'snap-1'))
    expect(secondCalls).toHaveBeenCalledTimes(1)
    port2.deliver(makeOutputEvent(terminalId, projectId, 'snap-2'))
    expect(secondCalls).toHaveBeenCalledTimes(1)

    expect(fallbackListeners.size).toBeGreaterThan(0)
    client.dispose()
    expect(fallbackListeners.size).toBe(0)
  })

  it('replaces same-terminal metadata cleanly and falls back to IPC ack when no port is held', async () => {
    const { client, invoke, emitGrant } = createHarness(false)
    const terminalId = randomUUID()
    const projectId = randomUUID()
    const ports: FakePreloadPort[] = []
    let chain = Promise.resolve()
    for (let i = 0; i < 12; i += 1) {
      const subId = randomUUID()
      const p = new FakePreloadPort()
      ports.push(p)
      chain = chain.then(async () => {
        invoke.mockImplementationOnce(async () => {
          emitGrant({ subscriptionId: subId, terminalId }, [p])
          return {
            ok: true,
            value: { subscribed: true, terminal: makeSummary(terminalId, projectId) },
          }
        })
        await client.subscribeTerminal({ terminalId, subscriptionId: subId })
        return undefined
      })
    }
    await chain
    expect(ports.slice(0, 11).every((p) => p.closed)).toBe(true)
    expect(ports[11]!.closed).toBe(false)

    invoke.mockResolvedValueOnce({ ok: true, value: { acknowledged: true } })
    const fallbackAck = await client.ackTerminalOutput({
      subscriptionId: randomUUID(),
      terminalId: randomUUID(),
      ackedSeq: 3,
      ackedBytes: 512,
    })
    expect(fallbackAck).toEqual({ ok: true, value: { acknowledged: true } })
    client.dispose()
  })
})
