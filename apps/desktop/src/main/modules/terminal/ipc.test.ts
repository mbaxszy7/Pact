import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  IPC_CHANNELS,
  type TerminalOutputEvent,
  type TerminalPortRevokedEvent,
  type TerminalSummary,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client.js'
import type { NativeLastExitNoticeStore } from '../native-last-exit-notice.js'

import { createRendererTrust, type TrustedIpcEvent } from '../../renderer-trust.js'
import { registerTerminalIpcHandlers } from './ipc.js'

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: TrustedIpcEvent, input?: unknown) => unknown>(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: TrustedIpcEvent, input?: unknown) => unknown) =>
      harness.handlers.set(channel, listener),
    removeHandler: (channel: string) => harness.handlers.delete(channel),
  },
  MessageChannelMain: vi.fn<() => unknown>(),
}))

class FakePortMain extends EventEmitter {
  closed = false
  started = false
  readonly posted: unknown[] = []

  postMessage(message: unknown): void {
    this.posted.push(message)
  }

  start(): void {
    this.started = true
  }

  close(): void {
    this.closed = true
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

function createFixture(options?: {
  attachResult?: () => Promise<
    | { ok: true; value: { attached: true } }
    | { ok: false; error: { code: 'CONFLICT' | 'RUNTIME_UNAVAILABLE'; message: string } }
  >
}) {
  harness.handlers.clear()
  const trust = createRendererTrust({ isPackaged: true })
  const createdChannels: Array<{ port1: FakePortMain; port2: FakePortMain }> = []
  const trackedTerminals = new Map<string, TerminalSummary>()
  const outputListeners = new Set<(event: TerminalOutputEvent) => void>()
  const stateListeners = new Set<(event: unknown) => void>()
  const portRevokedListeners = new Set<(event: TerminalPortRevokedEvent) => void>()
  const exitListeners = new Set<() => void>()

  const attachTerminalSubscriptionPort = vi.fn<
    NonNullable<UtilityProcessClient['attachTerminalSubscriptionPort']>
  >(async (_input, port) => {
    if (options?.attachResult) {
      const outcome = await options.attachResult()
      if (!outcome.ok) port.close()
      return outcome
    }
    return { ok: true, value: { attached: true } }
  })
  const detachTerminalSubscriptionPort = vi.fn<
    NonNullable<UtilityProcessClient['detachTerminalSubscriptionPort']>
  >(() => true)
  const setTerminalVisibility = vi.fn<UtilityProcessClient['setTerminalVisibility']>(async () => ({
    ok: true,
    value: { updated: true },
  }))
  const releaseProjectTerminalViews = vi.fn<UtilityProcessClient['releaseProjectTerminalViews']>(
    async () => ({ ok: true, value: { released: true } }),
  )
  const writeTerminal = vi.fn<UtilityProcessClient['writeTerminal']>(async (input) => ({
    ok: true,
    value: { written: true, acceptedSeq: input.chunkSeq },
  }))

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test double implements the terminal surface of UtilityProcessClient.
  const utilityClient = {
    getTrackedTerminal: (terminalId: string) => trackedTerminals.get(terminalId),
    attachTerminalSubscriptionPort,
    detachTerminalSubscriptionPort,
    setTerminalVisibility,
    releaseProjectTerminalViews,
    writeTerminal,
    subscribeTerminalOutput: (listener: (event: TerminalOutputEvent) => void) => {
      outputListeners.add(listener)
      return () => outputListeners.delete(listener)
    },
    subscribeTerminalState: (listener: (event: unknown) => void) => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    subscribeTerminalPortRevoked: (listener: (event: TerminalPortRevokedEvent) => void) => {
      portRevokedListeners.add(listener)
      return () => portRevokedListeners.delete(listener)
    },
    subscribeUtilityExit: (listener: () => void) => {
      exitListeners.add(listener)
      return () => exitListeners.delete(listener)
    },
  } as unknown as UtilityProcessClient

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal store double.
  const lastExitNotice = {
    consume: vi.fn<() => Promise<null>>(async () => null),
  } as unknown as NativeLastExitNoticeStore

  const dispose = registerTerminalIpcHandlers(trust, utilityClient, lastExitNotice, {
    createChannel: () => {
      const pair = { port1: new FakePortMain(), port2: new FakePortMain() }
      createdChannels.push(pair)
      return pair
    },
  })

  let nextWebContentsId = 100
  const createTrustedEvent = (overrides?: { throwOnPostMessage?: boolean }) => {
    const id = ++nextWebContentsId
    let destroyed = false
    const postedGrants: Array<{ channel: string; payload: unknown; transfer: unknown[] }> = []
    const sentIpc: Array<{ channel: string; payload: unknown }> = []
    const mainFrame = {
      url: 'app://bundle/index.html',
      isDestroyed: () => destroyed,
      postMessage: vi.fn<(channel: string, payload: unknown, transfer?: unknown[]) => void>(
        (channel, payload, transfer) => {
          if (overrides?.throwOnPostMessage) throw new Error('frame detached')
          postedGrants.push({ channel, payload, transfer: transfer ?? [] })
        },
      ),
    }
    const sender = Object.assign(new EventEmitter(), {
      id,
      mainFrame,
      getURL: () => 'app://bundle/index.html',
      isDestroyed: () => destroyed,
      isCrashed: () => false,
      send: (channel: string, payload: unknown) => {
        sentIpc.push({ channel, payload })
      },
      destroy() {
        destroyed = true
      },
    })
    const hostWindow = Object.assign(new EventEmitter(), {
      webContents: sender,
      isDestroyed: () => destroyed,
    })
    trust.registerWindow(hostWindow)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal TrustedIpcEvent test double.
    const event = {
      sender,
      senderFrame: mainFrame,
    } as unknown as TrustedIpcEvent
    return { event, sender, mainFrame, postedGrants, sentIpc }
  }

  return {
    trust,
    dispose,
    createdChannels,
    trackedTerminals,
    outputListeners,
    stateListeners,
    portRevokedListeners,
    exitListeners,
    attachTerminalSubscriptionPort,
    detachTerminalSubscriptionPort,
    setTerminalVisibility,
    releaseProjectTerminalViews,
    writeTerminal,
    createTrustedEvent,
  }
}

afterEach(() => {
  harness.handlers.clear()
  vi.restoreAllMocks()
})

describe('registerTerminalIpcHandlers (MessagePort broker & revocation)', () => {
  it('brokers per-subscription MessageChannelMain after Utility confirms attach and keeps writeTerminal on IPC', async () => {
    const fx = createFixture()
    const terminalId = randomUUID()
    const projectId = randomUUID()
    const subscriptionId = randomUUID()
    fx.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))

    const { event, postedGrants, sentIpc } = fx.createTrustedEvent()
    const subscribe = harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!
    const result = await subscribe(event, { terminalId, subscriptionId })

    expect(result).toMatchObject({ ok: true, value: { subscribed: true } })
    expect(fx.createdChannels).toHaveLength(1)
    const { port1, port2 } = fx.createdChannels[0]!
    expect(port1.listenerCount('message')).toBe(0)
    expect(port2.listenerCount('message')).toBe(0)
    expect(fx.attachTerminalSubscriptionPort).toHaveBeenCalledWith(
      { subscriptionId, terminalId },
      port1,
    )
    expect(postedGrants).toEqual([
      {
        channel: IPC_CHANNELS.terminalPortGrant,
        payload: { subscriptionId, terminalId },
        transfer: [port2],
      },
    ])
    expect(fx.setTerminalVisibility).not.toHaveBeenCalled()
    for (const listener of fx.outputListeners) {
      listener({
        terminalId,
        projectId,
        seq: 2,
        previousSeq: 1,
        utf8Bytes: 4,
        data: 'test',
      })
    }
    expect(sentIpc).toHaveLength(0)

    const write = harness.handlers.get(IPC_CHANNELS.terminalWrite)!
    const writeRes = await write(event, {
      terminalId,
      streamId: randomUUID(),
      chunkSeq: 0,
      expectedEpoch: 1,
      data: 'ls\n',
    })
    expect(writeRes).toEqual({ ok: true, value: { written: true, acceptedSeq: 0 } })
    expect(fx.writeTerminal).toHaveBeenCalledTimes(1)

    fx.dispose()
    expect(fx.detachTerminalSubscriptionPort).toHaveBeenCalledWith({
      subscriptionId,
      terminalId,
      rendererRetained: false,
    })
  })

  it('blocks subscribes during in-flight cross-document navigation and emits resync when navigation aborts', async () => {
    const fx = createFixture()
    const terminalId = randomUUID()
    const projectId = randomUUID()
    fx.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))

    const { event, sender, sentIpc } = fx.createTrustedEvent()
    const subscribe = harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!

    const sub1 = randomUUID()
    await subscribe(event, { terminalId, subscriptionId: sub1 })

    // Sub-frame and same-document navigations must NOT revoke the subscription.
    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    sender.emit('did-start-navigation', {}, 'app://bundle/index.html#hash', true, true)
    expect(fx.detachTerminalSubscriptionPort).not.toHaveBeenCalled()

    // Cross-document main-frame navigation starts -> revokes immediately & rejects late subscribe before commit.
    sender.emit('did-start-navigation', {}, 'app://bundle/other.html', false, true)
    expect(fx.detachTerminalSubscriptionPort).toHaveBeenCalledWith({
      subscriptionId: sub1,
      terminalId,
      rendererRetained: false,
    })
    const blockedRes = await subscribe(event, { terminalId, subscriptionId: randomUUID() })
    expect(blockedRes).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    // Sub-frame load failure must NOT re-open navigation lock.
    sender.emit('did-fail-load', {}, -3, 'ABORTED', 'app://bundle/sub.html', false)
    const stillBlockedRes = await subscribe(event, { terminalId, subscriptionId: randomUUID() })
    expect(stillBlockedRes).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

    // Main-frame navigation aborts -> original document survives -> Main emits portRevoked + resync and re-allows subscribe.
    sender.emit('did-fail-load', {}, -3, 'ABORTED', 'app://bundle/other.html', true)
    expect(sentIpc).toContainEqual({
      channel: IPC_CHANNELS.terminalPortRevoked,
      payload: { subscriptionId: sub1, terminalId, reason: 'navigation_aborted' },
    })
    expect(sentIpc).toContainEqual({
      channel: IPC_CHANNELS.terminalState,
      payload: {
        kind: 'resync',
        terminalId,
        projectId,
        subscriptionId: sub1,
        reason: 'navigation_aborted',
      },
    })

    const recoveredSub = randomUUID()
    const recoveredRes = await subscribe(event, { terminalId, subscriptionId: recoveredSub })
    expect(recoveredRes).toMatchObject({ ok: true, value: { subscribed: true } })

    // Render process crash and destroy revoke and release listeners cleanly.
    sender.emit('render-process-gone')
    expect(fx.detachTerminalSubscriptionPort).toHaveBeenLastCalledWith({
      subscriptionId: recoveredSub,
      terminalId,
      rendererRetained: false,
    })
    sender.emit('destroyed')
    expect(sender.listenerCount('did-start-navigation')).toBe(0)
    expect(sender.listenerCount('did-fail-load')).toBe(0)

    fx.dispose()
  })

  it('rejects closing-terminal attach, blocks cross-window subscriptionId hijack, and rolls back navigation during pending attach', async () => {
    const terminalId = randomUUID()
    const projectId = randomUUID()

    // 1) Utility rejects closing terminal attach -> port2 closed, subscribe fails.
    const fxReject = createFixture({
      attachResult: async () => ({
        ok: false,
        error: { code: 'CONFLICT', message: 'Terminal session is unavailable or closing.' },
      }),
    })
    fxReject.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))
    const { event: e1, postedGrants: g1 } = fxReject.createTrustedEvent()
    const res1 = await harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!(e1, {
      terminalId,
      subscriptionId: randomUUID(),
    })
    expect(res1).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(g1).toHaveLength(0)
    expect(fxReject.createdChannels[0]!.port1.closed).toBe(true)
    expect(fxReject.createdChannels[0]!.port2.closed).toBe(true)
    fxReject.dispose()

    // 2) Navigation occurs while attach is awaiting Utility confirmation -> late OK is rolled back via detach.
    let resolveAttach!: (v: { ok: true; value: { attached: true } }) => void
    const fxPending = createFixture({
      attachResult: () =>
        new Promise((resolve) => {
          resolveAttach = resolve
        }),
    })
    fxPending.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))
    const { event: e2, sender: s2, postedGrants: g2 } = fxPending.createTrustedEvent()
    const subId = randomUUID()
    const pendingPromise = harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!(e2, {
      terminalId,
      subscriptionId: subId,
    })
    s2.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    resolveAttach({ ok: true, value: { attached: true } })
    const res2 = await pendingPromise
    expect(res2).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(g2).toHaveLength(0)
    expect(fxPending.createdChannels[0]!.port2.closed).toBe(true)
    expect(fxPending.detachTerminalSubscriptionPort).toHaveBeenCalledWith({
      subscriptionId: subId,
      terminalId,
      rendererRetained: false,
    })
    fxPending.dispose()

    // 3) Cross-window subscriptionId reuse returns CONFLICT without revoking Window A's subscription.
    const fxCross = createFixture()
    fxCross.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))
    const winA = fxCross.createTrustedEvent()
    const winB = fxCross.createTrustedEvent()
    const sharedId = randomUUID()
    await harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!(winA.event, {
      terminalId,
      subscriptionId: sharedId,
    })
    const conflictRes = await harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!(winB.event, {
      terminalId,
      subscriptionId: sharedId,
    })
    expect(conflictRes).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    expect(fxCross.detachTerminalSubscriptionPort).not.toHaveBeenCalled()
    fxCross.dispose()
  })

  it('propagates Utility stall eviction and Utility exit revocations to Preload and survives 100 rapid cycles', async () => {
    const fx = createFixture()
    const terminalId = randomUUID()
    const projectId = randomUUID()
    fx.trackedTerminals.set(terminalId, makeSummary(terminalId, projectId))
    const { event, sender, sentIpc } = fx.createTrustedEvent()
    const subscribe = harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!
    const unsubscribe = harness.handlers.get(IPC_CHANNELS.terminalUnsubscribe)!

    const stalledSub = randomUUID()
    await subscribe(event, { terminalId, subscriptionId: stalledSub })
    for (const listener of fx.portRevokedListeners) {
      listener({
        type: 'terminal.port.revoked.event',
        subscriptionId: stalledSub,
        terminalId,
        reason: 'stalled',
      })
    }
    expect(sentIpc).toContainEqual({
      channel: IPC_CHANNELS.terminalPortRevoked,
      payload: { subscriptionId: stalledSub, terminalId, reason: 'stalled' },
    })
    expect(sentIpc).toContainEqual({
      channel: IPC_CHANNELS.terminalState,
      payload: {
        kind: 'resync',
        terminalId,
        projectId,
        subscriptionId: stalledSub,
        reason: 'stalled',
      },
    })

    let cycleChain = Promise.resolve()
    for (let i = 0; i < 100; i += 1) {
      const subId = randomUUID()
      cycleChain = cycleChain.then(async () => {
        const res = await subscribe(event, { terminalId, subscriptionId: subId })
        expect(res).toMatchObject({ ok: true })
        await unsubscribe(event, { subscriptionId: subId })
        return undefined
      })
    }
    await cycleChain
    expect(fx.detachTerminalSubscriptionPort).toHaveBeenCalledTimes(100)

    // Utility exit notifies Preload without sending detach to dead child.
    const exitSub = randomUUID()
    await subscribe(event, { terminalId, subscriptionId: exitSub })
    fx.detachTerminalSubscriptionPort.mockClear()
    for (const listener of fx.exitListeners) listener()
    expect(fx.detachTerminalSubscriptionPort).not.toHaveBeenCalled()
    expect(sentIpc).toContainEqual({
      channel: IPC_CHANNELS.terminalPortRevoked,
      payload: { subscriptionId: exitSub, terminalId, reason: 'utility_exited' },
    })

    sender.emit('destroyed')
    expect(sender.listenerCount('did-start-navigation')).toBe(0)
    fx.dispose()
  })

  it('splits local vs remote terminal IPC cleanly, fails closed on remote writes/subscriptions, and suppresses local broadcasts while remote is active', async () => {
    harness.handlers.clear()
    const trust = createRendererTrust({ isPackaged: true })
    const projectId = randomUUID()
    const terminalId = randomUUID()
    const summary = makeSummary(terminalId, projectId)
    let remoteActive = true

    const outputListeners = new Set<(event: TerminalOutputEvent) => void>()
    const stateListeners = new Set<(event: unknown) => void>()
    const localList = vi.fn<UtilityProcessClient['listTerminals']>(async () => ({
      ok: true,
      value: { projectId, terminals: [summary], activeTerminalId: terminalId },
    }))
    const remoteList = vi.fn<UtilityProcessClient['listTerminals']>(async () => ({
      ok: true,
      value: { projectId, terminals: [{ ...summary, cwd: '.' }], activeTerminalId: terminalId },
    }))
    const remoteReadView = vi.fn<NonNullable<UtilityProcessClient['readRemoteTerminalView']>>(
      async () => ({
        ok: true,
        value: { kind: 'unchanged', terminal: { ...summary, cwd: '.' }, seq: 1 },
      }),
    )
    const remoteCaps = vi.fn<
      NonNullable<
        import('../remote-client/workspace-rpc-client.js').WorkspaceRpcClient['getRemoteTerminalCapabilities']
      >
    >(async () => ({
      ok: true as const,
      value: {
        version: 1 as const,
        access: 'readonly' as const,
        canView: true,
        canControl: false,
        canRunSavedScripts: false,
      },
    }))

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal test double for UtilityProcessClient.
    const utilityClient = {
      getTrackedTerminal: () => summary,
      listTerminals: localList,
      writeTerminal: vi.fn<UtilityProcessClient['writeTerminal']>(async () => ({
        ok: true,
        value: { written: true, acceptedSeq: 0 },
      })),
      subscribeTerminalOutput: (listener: (event: TerminalOutputEvent) => void) => {
        outputListeners.add(listener)
        return () => outputListeners.delete(listener)
      },
      subscribeTerminalState: (listener: (event: unknown) => void) => {
        stateListeners.add(listener)
        return () => stateListeners.delete(listener)
      },
      subscribeTerminalPortRevoked: () => () => undefined,
      subscribeUtilityExit: () => () => undefined,
    } as unknown as UtilityProcessClient

    const remoteCreate = vi.fn<() => Promise<{ ok: true; value: TerminalSummary }>>(async () => ({
      ok: true,
      value: { ...summary, cwd: '.' },
    }))
    const remoteClaim = vi.fn<
      () => Promise<{ ok: true; value: { claimed: boolean; terminal: TerminalSummary } }>
    >(async () => ({
      ok: true,
      value: { claimed: true, terminal: { ...summary, cwd: '.', controlRole: 'controller' } },
    }))
    const remoteWrite = vi.fn<
      () => Promise<{ ok: true; value: { written: true; acceptedSeq: number } }>
    >(async () => ({
      ok: true,
      value: { written: true, acceptedSeq: 0 },
    }))
    const remoteResize = vi.fn<() => Promise<{ ok: true; value: { resized: boolean } }>>(
      async () => ({ ok: true, value: { resized: true } }),
    )
    const remoteClose = vi.fn<
      () => Promise<{ ok: true; value: { terminalId: string; closed: boolean } }>
    >(async () => ({
      ok: true,
      value: { terminalId, closed: true },
    }))
    const remoteRunScript = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true,
      value: {
        script: {
          id: randomUUID(),
          projectId,
          name: 'Test',
          command: 'pnpm test',
          icon: 'test',
          sortOrder: 0,
          lastUsedAt: null,
          createdAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
        terminal: { ...summary, cwd: '.' },
        reusedTerminal: false,
      },
    }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal test double for WorkspaceRpcClient.
    const workspaceClient = {
      listTerminals: remoteList,
      readRemoteTerminalView: remoteReadView,
      getRemoteTerminalCapabilities: remoteCaps,
      createTerminal: remoteCreate,
      claimTerminalControl: remoteClaim,
      writeTerminal: remoteWrite,
      resizeTerminal: remoteResize,
      closeTerminal: remoteClose,
      runProjectScript: remoteRunScript,
    } as unknown as import('../remote-client/workspace-rpc-client.js').WorkspaceRpcClient

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal store double.
    const lastExitNotice = {
      consume: vi.fn<() => Promise<null>>(async () => null),
    } as unknown as NativeLastExitNoticeStore

    const dispose = registerTerminalIpcHandlers(trust, utilityClient, lastExitNotice, {
      workspaceClient,
      isRemoteActive: () => remoteActive,
    })

    const sentIpc: Array<{ channel: string; payload: unknown }> = []
    const sender = Object.assign(new EventEmitter(), {
      id: 999,
      mainFrame: { url: 'app://bundle/index.html', isDestroyed: () => false },
      getURL: () => 'app://bundle/index.html',
      isDestroyed: () => false,
      isCrashed: () => false,
      send: (channel: string, payload: unknown) => {
        sentIpc.push({ channel, payload })
      },
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal BrowserWindow test double.
    const fakeWindow = {
      webContents: sender,
      isDestroyed: () => false,
      once: () => undefined,
    } as unknown as Electron.BrowserWindow
    trust.registerWindow(fakeWindow)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal TrustedIpcEvent test double.
    const event = { sender, senderFrame: sender.mainFrame } as unknown as TrustedIpcEvent

    try {
      // Remote active: reads route to workspaceClient; mutations/subscriptions fail closed.
      const capsRes = await harness.handlers.get(IPC_CHANNELS.terminalRemoteCapabilities)!(event)
      expect(capsRes).toMatchObject({ ok: true, value: { access: 'readonly', canView: true } })

      const listRes = await harness.handlers.get(IPC_CHANNELS.terminalList)!(event, { projectId })
      expect(listRes).toMatchObject({ ok: true, value: { terminals: [{ cwd: '.' }] } })
      expect(remoteList).toHaveBeenCalledTimes(1)
      expect(localList).not.toHaveBeenCalled()

      const viewRes = await harness.handlers.get(IPC_CHANNELS.terminalReadRemoteView)!(event, {
        projectId,
        terminalId,
      })
      expect(viewRes).toMatchObject({ ok: true, value: { kind: 'unchanged' } })
      expect(remoteReadView).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalCreate)!(event, {
          projectId,
          requestId: randomUUID(),
        }),
      ).toMatchObject({ ok: true, value: { cwd: '.' } })
      expect(remoteCreate).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalClaimControl)!(event, { terminalId }),
      ).toMatchObject({ ok: true, value: { claimed: true } })
      expect(remoteClaim).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalWrite)!(event, {
          terminalId,
          streamId: randomUUID(),
          chunkSeq: 0,
          expectedEpoch: 1,
          data: 'ls\r',
        }),
      ).toMatchObject({ ok: true, value: { written: true, acceptedSeq: 0 } })
      expect(remoteWrite).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalResize)!(event, {
          terminalId,
          cols: 90,
          rows: 30,
        }),
      ).toMatchObject({ ok: true, value: { resized: true } })
      expect(remoteResize).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalClose)!(event, {
          terminalId,
          force: false,
        }),
      ).toMatchObject({ ok: true, value: { closed: true } })
      expect(remoteClose).toHaveBeenCalledTimes(1)

      expect(
        await harness.handlers.get(IPC_CHANNELS.projectScriptRun)!(event, {
          projectId,
          scriptId: randomUUID(),
          expectedUpdatedAt: '2026-12-10T00:00:00.000Z',
        }),
      ).toMatchObject({ ok: true, value: { reusedTerminal: false } })
      expect(remoteRunScript).toHaveBeenCalledTimes(1)

      // Local-only subscriptions and local pinned snapshot reads MUST fail closed while remote is active.
      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalSubscribe)!(event, {
          terminalId,
          subscriptionId: randomUUID(),
        }),
      ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })
      expect(
        await harness.handlers.get(IPC_CHANNELS.terminalReadSnapshot)!(event, {
          terminalId,
        }),
      ).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } })

      // Local utility broadcasts are suppressed while remote is active.
      for (const listener of stateListeners) {
        listener({ kind: 'upsert', terminal: summary })
      }
      expect(sentIpc).toHaveLength(0)

      // Switching back to local routes reads back to local utilityClient & resumes local state broadcasts.
      remoteActive = false
      const localListRes = await harness.handlers.get(IPC_CHANNELS.terminalList)!(event, {
        projectId,
      })
      expect(localListRes).toMatchObject({ ok: true })
      expect(localList).toHaveBeenCalledTimes(1)
      for (const listener of stateListeners) {
        listener({ kind: 'upsert', terminal: summary })
      }
      expect(sentIpc).toHaveLength(1)
    } finally {
      dispose()
    }
  })

  it('returns structured VALIDATION errors instead of throwing on invalid inputs across terminal handlers', async () => {
    const fx = createFixture()
    try {
      const { event } = fx.createTrustedEvent()
      const channels = [
        IPC_CHANNELS.terminalList,
        IPC_CHANNELS.terminalCreate,
        IPC_CHANNELS.terminalClose,
        IPC_CHANNELS.terminalResize,
        IPC_CHANNELS.terminalWrite,
        IPC_CHANNELS.terminalReadSnapshot,
        IPC_CHANNELS.terminalReadTail,
        IPC_CHANNELS.terminalClaimControl,
        IPC_CHANNELS.projectScriptsList,
        IPC_CHANNELS.projectScriptSave,
      ]
      for (const channel of channels) {
        const handler = harness.handlers.get(channel)
        expect(handler, `Missing handler for ${channel}`).toBeDefined()
        // oxlint-disable-next-line no-await-in-loop -- Check each IPC handler's validation contract independently.
        const result = await handler!(event, { invalid: true })
        expect(result, `Expected VALIDATION error for ${channel}`).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION' },
        })
      }
    } finally {
      fx.dispose()
    }
  })
})
