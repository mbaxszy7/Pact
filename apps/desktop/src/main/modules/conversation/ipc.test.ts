import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IPC_CHANNELS, type ConversationPatch, type RpcResult } from '@pact/contracts'

import { createRendererTrust } from '../../renderer-trust'
import { createUtilityProcessClient, type UtilityProcessClient } from '../../utility-process/client'
import { registerConversationIpcHandlers } from './ipc'

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  windows: new Map<object, unknown>(),
}))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { fromWebContents: (sender: object) => harness.windows.get(sender) },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      harness.handlers.set(channel, handler),
    removeHandler: (channel: string) => harness.handlers.delete(channel),
  },
}))
const ready: RpcResult<{ ready: true }> = { ok: true, value: { ready: true } }
const timedOut: RpcResult<{ ready: true }> = {
  ok: false,
  error: { code: 'TIMEOUT', message: 'Interest propagation timed out.' },
}
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0).toReversed()) dispose()
  vi.restoreAllMocks()
  harness.handlers.clear()
  harness.windows.clear()
})
class Contents extends EventEmitter {
  nativeEvents = new EventEmitter()
  visible = true
  minimized = false
  mainFrame = { url: 'app://bundle/index.html' }
  destroyed = false
  getURL() {
    return this.mainFrame.url
  }
  isDestroyed() {
    return this.destroyed
  }
  send = vi.fn<(channel: string, ...args: unknown[]) => void>()
}
function fixture() {
  const trust = createRendererTrust({ isPackaged: true })
  const client = createUtilityProcessClient()
  const update = vi.spyOn(client, 'setConversationInterests').mockResolvedValue(ready)
  let publish: Parameters<UtilityProcessClient['subscribeConversation']>[0] | undefined
  vi.spyOn(client, 'subscribeConversation').mockImplementation((listener) => {
    publish = listener
    return () => {
      publish = undefined
    }
  })
  const dispose = registerConversationIpcHandlers(trust, client)
  disposers.push(dispose)
  const viewer = () => {
    const contents = new Contents(),
      windowEvents = contents.nativeEvents
    const window = {
      webContents: contents,
      isDestroyed: () => false,
      isVisible: () => contents.visible,
      isMinimized: () => contents.minimized,
      on: windowEvents.on.bind(windowEvents),
      removeListener: windowEvents.removeListener.bind(windowEvents),
      once: windowEvents.once.bind(windowEvents),
    }
    harness.windows.set(contents, window)
    disposers.push(trust.registerWindow(window))
    return contents
  }
  const select = (sender: Contents, sessionId: string | null, generation: number) => {
    const handler = harness.handlers.get(IPC_CHANNELS.conversationInterest)
    if (!handler) throw new Error('Interest handler missing')
    return handler({ sender, senderFrame: sender.mainFrame }, { sessionId, generation })
  }
  return {
    client,
    update,
    viewer,
    select,
    dispose,
    publish: (value: ConversationPatch, progress: boolean) => {
      if (!publish) throw new Error('Publisher missing')
      publish(value, progress)
    },
  }
}
function patch(sessionId: string): ConversationPatch {
  const timestamp = new Date().toISOString()
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: { incarnation: randomUUID(), sequence: 2 },
    session: {
      id: sessionId,
      title: 'Session',
      titleSource: 'local',
      status: 'discussing',
      activity: { state: 'agent_working', agentId: 'codex', attemptCount: 1 },
      hasUnread: false,
      updatedAt: timestamp,
    },
    messages: [
      {
        mode: 'replace',
        text: 'Transcript body',
        hasComments: false,
        message: {
          id: randomUUID(),
          sessionId,
          role: 'assistant',
          agentId: 'codex',
          sequence: 1,
          contentRevision: 0,
          state: 'streaming',
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      },
    ],
    runs: [],
    activities: [],
    activityStates: [],
  }
}
describe('Conversation interest IPC owner', () => {
  it('routes inactive fork status without copying transcript or private lineage receipts', async () => {
    const f = fixture(),
      sender = f.viewer(),
      child = randomUUID()
    await f.select(sender, randomUUID(), 1)
    const value = patch(child)
    value.forkBlocked = true
    value.forkOperation = {
      id: randomUUID(),
      sessionId: child,
      sourceSessionId: randomUUID(),
      sourceMessageId: randomUUID(),
      sourceSequence: 4,
      revision: 2,
      ready: false,
      sides: [
        {
          agentId: 'claude',
          state: 'ready',
          nativeSessionId: 'claude-child',
          canInitialize: false,
          canContinue: false,
        },
        {
          agentId: 'codex',
          state: 'unconfirmed',
          reason: 'Candidate needs confirmation',
          canInitialize: false,
          canContinue: false,
        },
      ],
    }
    // Broadcast to two non-interested windows shares one lazy background projection without transcript leakage.
    const secondSender = f.viewer()
    await f.select(secondSender, randomUUID(), 1)
    f.publish(value, false)
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.conversationChanged,
      expect.objectContaining({
        forkOperation: value.forkOperation,
        forkBlocked: true,
        messages: [],
        activities: [],
        runs: [],
      }),
    )
    expect(secondSender.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.conversationChanged,
      sender.send.mock.calls[0]![1],
    )
    const serialized = JSON.stringify(sender.send.mock.calls)
    expect(serialized).not.toContain('Transcript body')
  })
  it('validates named Fork commands behind trusted main-frame access and releases their handler', async () => {
    const f = fixture(),
      sender = f.viewer()
    const fork = vi
      .spyOn(f.client, 'forkSession')
      .mockResolvedValue({ ok: true, value: { kind: 'state', operation: null } })
    const invoke = harness.handlers.get(IPC_CHANNELS.sessionFork)!
    const input = { action: 'prepare', sourceSessionId: randomUUID(), messageId: randomUUID() }
    await expect(invoke({ sender, senderFrame: sender.mainFrame }, input)).resolves.toEqual({
      ok: true,
      value: { kind: 'state', operation: null },
    })
    expect(fork).toHaveBeenCalledExactlyOnceWith(input)
    for (const invalid of [
      { ...input, witness: {} },
      { ...input, action: 'rebuild' },
      { action: 'create', sourceSessionId: input.sourceSessionId },
      { action: 'check', sessionId: randomUUID(), operationId: randomUUID(), agentId: 'unknown' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Check each independent invalid envelope before disposal.
      await expect(
        invoke({ sender, senderFrame: sender.mainFrame }, invalid),
      ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    }
    expect(() => invoke({ sender, senderFrame: { url: sender.mainFrame.url } }, input)).toThrow(
      'Rejected IPC request from a non-main frame.',
    )
    const unregistered = new Contents()
    expect(() =>
      invoke({ sender: unregistered, senderFrame: unregistered.mainFrame }, input),
    ).toThrow('Rejected IPC request from an unregistered or inactive window.')
    expect(fork).toHaveBeenCalledOnce()
    f.dispose()
    expect(harness.handlers.has(IPC_CHANNELS.sessionFork)).toBe(false)
  })
  it.each(['hide', 'minimize'] as const)(
    'suppresses %s progress and restores the same interest',
    async (event) => {
      const f = fixture(),
        sender = f.viewer(),
        id = randomUUID()
      await f.select(sender, id, 1)
      sender.visible = event !== 'hide'
      sender.minimized = event === 'minimize'
      sender.nativeEvents.emit(event)
      await Promise.resolve()
      await Promise.resolve()
      expect(f.update).toHaveBeenLastCalledWith([], expect.any(Number))
      f.publish(patch(id), true)
      expect(sender.send).not.toHaveBeenCalled()
      sender.visible = true
      sender.minimized = false
      sender.nativeEvents.emit(event === 'hide' ? 'show' : 'restore')
      await Promise.resolve()
      await Promise.resolve()
      expect(f.update).toHaveBeenLastCalledWith([id], expect.any(Number))
      f.publish(patch(id), true)
      expect(sender.send).toHaveBeenCalledOnce()
      sender.emit('render-process-gone')
      for (const name of ['hide', 'show', 'minimize', 'restore'])
        expect(sender.nativeEvents.listenerCount(name)).toBe(0)
    },
  )
  it('returns interests and owned listeners to baseline across 100 document reloads', async () => {
    const f = fixture(),
      sender = f.viewer()
    for (let index = 0; index < 100; index++) {
      // oxlint-disable-next-line no-await-in-loop -- Each lifecycle is fully established before release.
      await f.select(sender, randomUUID(), 1)
      sender.emit('did-start-navigation', {}, 'app://bundle/index.html', false, true)
      // oxlint-disable-next-line no-await-in-loop -- Settle this release before the next document.
      await Promise.resolve()
      // oxlint-disable-next-line no-await-in-loop -- Drain the single propagation continuation.
      await Promise.resolve()
      expect(sender.eventNames()).toEqual([])
      expect(f.update).toHaveBeenLastCalledWith([], expect.any(Number))
    }
  })
  it('retains user message identity as a body-free late send ACK for uninterested documents', async () => {
    const f = fixture(),
      sender = f.viewer(),
      source = randomUUID()
    await f.select(sender, randomUUID(), 1)
    const value = patch(source)
    value.messages[0]!.message.role = 'user'
    delete value.messages[0]!.message.agentId
    f.publish(value, false)
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.conversationChanged,
      expect.objectContaining({
        messages: [
          expect.objectContaining({ mode: 'metadata', message: value.messages[0]!.message }),
        ],
      }),
    )
    expect(JSON.stringify(sender.send.mock.calls)).not.toContain('Transcript body')
  })
  it('serializes terminal clearing after an in-flight interest update', async () => {
    const f = fixture(),
      sender = f.viewer(),
      first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise)
    const update = f.select(sender, randomUUID(), 1)
    f.dispose()
    expect(f.update).toHaveBeenCalledTimes(1)
    first.resolve(ready)
    await update
    expect(f.update).toHaveBeenCalledTimes(2)
    expect(f.update).toHaveBeenLastCalledWith([], expect.any(Number))
  })
  it.each(['destroyed', 'render-process-gone', 'navigation'] as const)(
    'propagates release after the pending update fails during %s',
    async (event) => {
      const f = fixture(),
        sender = f.viewer(),
        id = randomUUID(),
        first = Promise.withResolvers<RpcResult<{ ready: true }>>()
      f.update.mockReturnValueOnce(first.promise)
      const pending = f.select(sender, id, 1)
      if (event === 'navigation')
        sender.emit('did-start-navigation', {}, 'app://bundle/index.html', false, true)
      else sender.emit(event)
      expect(f.update).toHaveBeenCalledTimes(1)
      first.resolve(timedOut)
      await expect(pending).resolves.toEqual(ready)
      expect(f.update.mock.calls.map(([ids]) => ids)).toEqual([[id], []])
      expect(sender.eventNames()).toEqual([])
    },
  )
  it('propagates only the latest replacement after an older update fails', async () => {
    const f = fixture(),
      sender = f.viewer(),
      a = randomUUID(),
      b = randomUUID(),
      first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise)
    const one = f.select(sender, a, 1),
      two = f.select(sender, b, 2)
    expect(f.update).toHaveBeenCalledTimes(1)
    first.resolve(timedOut)
    await expect(Promise.all([one, two])).resolves.toEqual([ready, ready])
    expect(f.update.mock.calls.map(([ids]) => ids)).toEqual([[a], [b]])
  })
  it('settles a failed latest update without retrying unchanged state', async () => {
    const f = fixture(),
      sender = f.viewer(),
      first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise).mockResolvedValueOnce(timedOut)
    const one = f.select(sender, randomUUID(), 1),
      two = f.select(sender, randomUUID(), 2)
    first.resolve(timedOut)
    await expect(Promise.all([one, two])).resolves.toEqual([timedOut, timedOut])
    expect(f.update).toHaveBeenCalledTimes(2)
  })
  it('keeps the original chain deadline when a newer interest follows a failure', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const f = fixture(),
      sender = f.viewer(),
      first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise)
    const one = f.select(sender, randomUUID(), 1),
      two = f.select(sender, randomUUID(), 2)
    now = 10_000
    first.resolve(timedOut)
    await expect(Promise.all([one, two])).resolves.toEqual([
      expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'TIMEOUT' }) }),
      expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'TIMEOUT' }) }),
    ])
    expect(f.update).toHaveBeenCalledTimes(1)
  })
  it('clears terminal interest after an in-flight update fails', async () => {
    const f = fixture(),
      sender = f.viewer(),
      id = randomUUID(),
      first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise)
    const pending = f.select(sender, id, 1)
    f.dispose()
    expect(f.update).toHaveBeenCalledTimes(1)
    first.resolve(timedOut)
    await expect(pending).resolves.toEqual(ready)
    expect(f.update.mock.calls.map(([ids]) => ids)).toEqual([[id], []])
  })
  it('routes progress only to interested documents and sends other documents header-only facts', async () => {
    const f = fixture(),
      a = f.viewer(),
      b = f.viewer(),
      aId = randomUUID(),
      bId = randomUUID()
    await f.select(a, aId, 1)
    await f.select(b, bId, 1)
    const value = patch(aId)
    f.publish(value, true)
    expect(a.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.conversationChanged, value)
    expect(b.send).not.toHaveBeenCalled()
    f.publish(value, false)
    expect(b.send).toHaveBeenCalledExactlyOnceWith(
      IPC_CHANNELS.conversationChanged,
      expect.objectContaining({ session: value.session, messages: [], activities: [], runs: [] }),
    )
  })
  it('coalesces rapid replacements behind one ACK and ignores an old cleanup generation', async () => {
    const f = fixture(),
      sender = f.viewer(),
      a = randomUUID(),
      b = randomUUID()
    const first = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.update.mockReturnValueOnce(first.promise)
    const one = f.select(sender, a, 1),
      two = f.select(sender, b, 2),
      stale = f.select(sender, null, 1)
    expect(f.update).toHaveBeenCalledTimes(1)
    first.resolve(ready)
    await Promise.all([one, two, stale])
    expect(f.update.mock.calls.map(([ids]) => ids)).toEqual([[a], [b]])
    f.publish(patch(a), true)
    expect(sender.send).not.toHaveBeenCalled()
    f.publish(patch(b), true)
    expect(sender.send).toHaveBeenCalledOnce()
  })
  it.each(['destroyed', 'render-process-gone', 'navigation'] as const)(
    'releases %s interest, listeners and permits a fresh document generation',
    async (event) => {
      const f = fixture(),
        sender = f.viewer()
      await f.select(sender, randomUUID(), 9)
      if (event === 'navigation')
        sender.emit('did-start-navigation', {}, 'app://bundle/index.html', false, true)
      else sender.emit(event)
      await Promise.resolve()
      await Promise.resolve()
      expect(f.update).toHaveBeenLastCalledWith([], expect.any(Number))
      expect(
        sender.listenerCount('destroyed') +
          sender.listenerCount('render-process-gone') +
          sender.listenerCount('did-start-navigation'),
      ).toBe(0)
      const next = randomUUID()
      await f.select(sender, next, 1)
      expect(f.update).toHaveBeenLastCalledWith([next], expect.any(Number))
    },
  )
  it('ignores subframe/in-place navigation and removes all interests on disposal', async () => {
    const f = fixture(),
      sender = f.viewer(),
      sessionId = randomUUID()
    await f.select(sender, sessionId, 1)
    sender.emit('did-start-navigation', {}, 'app://bundle/index.html', false, false)
    sender.emit('did-start-navigation', {}, 'app://bundle/index.html', true, true)
    expect(f.update).toHaveBeenCalledTimes(1)
    f.dispose()
    expect(f.update).toHaveBeenLastCalledWith([], expect.any(Number))
    expect(sender.eventNames()).toEqual([])
  })
  it('rejects invalid input and excessive document owners without expanding the interest set', async () => {
    const f = fixture()
    await expect(f.select(f.viewer(), 'bad-session', 1)).resolves.toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    // oxlint-disable-next-line no-await-in-loop -- Establish each acknowledged owner before testing capacity.
    for (let i = 0; i < 8; i++) await f.select(f.viewer(), randomUUID(), 1)
    const before = f.update.mock.calls.length
    await expect(f.select(f.viewer(), randomUUID(), 1)).resolves.toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    })
    expect(f.update.mock.calls.length).toBe(before)
  })

  it('allows two simultaneous active sessions per viewer for main + side chat and rejects three', async () => {
    const f = fixture(),
      sender = f.viewer(),
      mainId = randomUUID(),
      sideChatId = randomUUID(),
      thirdId = randomUUID()
    const interest = harness.handlers.get(IPC_CHANNELS.conversationInterest)!
    await expect(
      interest(
        { sender, senderFrame: sender.mainFrame },
        { sessionIds: [mainId, sideChatId], generation: 1 },
      ),
    ).resolves.toEqual(ready)
    expect(f.update).toHaveBeenLastCalledWith([mainId, sideChatId], expect.any(Number))
    expect(f.dispose.isSessionVisible(mainId)).toBe(true)
    expect(f.dispose.isSessionVisible(sideChatId)).toBe(true)
    const mainPatch = patch(mainId)
    const sidePatch = patch(sideChatId)
    f.publish(mainPatch, true)
    f.publish(sidePatch, true)
    expect(sender.send).toHaveBeenCalledTimes(2)

    await expect(
      interest(
        { sender, senderFrame: sender.mainFrame },
        { sessionIds: [mainId, sideChatId, thirdId], generation: 2 },
      ),
    ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
  })

  it('validates all 6 side-chat RPCs behind trusted main-frame access and releases their handlers on dispose', async () => {
    const f = fixture(),
      sender = f.viewer(),
      unregistered = new Contents(),
      parentSessionId = randomUUID(),
      sideChatId = randomUUID(),
      operationId = randomUUID(),
      now = new Date().toISOString()

    const createReceipt = {
      operationId,
      sideChat: {
        id: sideChatId,
        parentSessionId,
        projectId: randomUUID(),
        title: 'New side chat',
        origin: 'btw' as const,
        anchorQuotePreview: null,
        previewText: null,
        status: 'draft' as const,
        isRunning: false,
        needsAttention: false,
        hasUnread: false,
        createdAt: now,
        updatedAt: now,
      },
      cutoffId: randomUUID(),
      maxMessageSequence: 0,
    }
    const listPage = {
      parentSessionId,
      items: [createReceipt.sideChat],
      nextCursor: null,
      prevCursor: null,
      hasMoreOlder: false,
      hasMoreNewer: false,
      activeCount: 0,
      attentionCount: 0,
      unreadCount: 0,
    }

    const createSpy = vi
      .spyOn(f.client, 'createSideChat')
      .mockResolvedValue({ ok: true, value: createReceipt })
    const readCreateSpy = vi
      .spyOn(f.client, 'readCreateSideChatReceipt')
      .mockResolvedValue({ ok: true, value: createReceipt })
    const listSpy = vi
      .spyOn(f.client, 'listSideChats')
      .mockResolvedValue({ ok: true, value: listPage })
    const discardSpy = vi
      .spyOn(f.client, 'discardEmptySideChat')
      .mockResolvedValue({ ok: true, value: { discarded: true } })

    const cases = [
      {
        channel: IPC_CHANNELS.sideChatCreate,
        spy: createSpy,
        valid: { origin: 'btw', operationId, parentSessionId },
        invalid: [
          { origin: 'btw', operationId, parentSessionId, extra: true },
          {
            origin: 'selection',
            operationId,
            parentSessionId,
            messageId: randomUUID(),
            quote: 'hello',
            startOffset: 4,
            endOffset: 4,
          },
        ],
        expected: { ok: true, value: createReceipt },
      },
      {
        channel: IPC_CHANNELS.sideChatCreateReceipt,
        spy: readCreateSpy,
        valid: { operationId },
        invalid: [{ operationId: 'bad-id' }, { operationId, extra: 1 }],
        expected: { ok: true, value: createReceipt },
      },
      {
        channel: IPC_CHANNELS.sideChatList,
        spy: listSpy,
        valid: { parentSessionId },
        invalid: [{ parentSessionId: 'bad-id' }, { parentSessionId, limit: 6 }],
        expected: { ok: true, value: listPage },
      },
      {
        channel: IPC_CHANNELS.sideChatDiscardEmpty,
        spy: discardSpy,
        valid: { sideChatId },
        invalid: [{ sideChatId: 'bad-id' }, { sideChatId, force: true }],
        expected: { ok: true, value: { discarded: true } },
      },
    ] as const

    for (const entry of cases) {
      const handler = harness.handlers.get(entry.channel)
      if (!handler) throw new Error(`Missing IPC handler for ${entry.channel}`)
      // oxlint-disable-next-line no-await-in-loop -- Verify each channel independently before disposal.
      await expect(
        handler({ sender, senderFrame: sender.mainFrame }, entry.valid),
      ).resolves.toEqual(entry.expected)
      expect(entry.spy).toHaveBeenCalledTimes(1)
      for (const bad of entry.invalid) {
        // oxlint-disable-next-line no-await-in-loop -- Check each invalid payload sequentially.
        await expect(
          handler({ sender, senderFrame: sender.mainFrame }, bad),
        ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      }
      expect(() =>
        handler({ sender, senderFrame: { url: sender.mainFrame.url } }, entry.valid),
      ).toThrow('Rejected IPC request from a non-main frame.')
      expect(() =>
        handler({ sender: unregistered, senderFrame: unregistered.mainFrame }, entry.valid),
      ).toThrow('Rejected IPC request from an unregistered or inactive window.')
      expect(entry.spy).toHaveBeenCalledTimes(1)
    }

    f.dispose()
    for (const entry of cases) {
      expect(harness.handlers.has(entry.channel), `handler ${entry.channel} removed`).toBe(false)
    }
  })

  it('marks resync.messages when stripping sessionControlActions or queue for hidden/uninterested windows', async () => {
    const f = fixture(),
      sender = f.viewer(),
      sessionId = randomUUID()
    await f.select(sender, sessionId, 1)
    sender.visible = false
    sender.send.mockClear()

    const receiptPatch = {
      ...patch(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      sessionControlActions: [
        {
          id: randomUUID(),
          sourceSessionId: sessionId,
          sourceRunId: randomUUID(),
          sourceMessageId: null,
          kind: 'create_session' as const,
          status: 'completed' as const,
          targetProjectId: randomUUID(),
          targetProjectName: 'Project',
          targetSessionId: randomUUID(),
          targetSessionTitle: 'Child Session',
          crossProject: false,
          summary: {},
          hopDepth: 0,
          deliveredMessageId: null,
          createdAt: '2026-12-08T12:00:00.000Z',
        },
      ],
    }
    f.publish(receiptPatch, false)
    expect(sender.send).toHaveBeenCalledTimes(1)
    const sentReceipt = sender.send.mock.calls[0]![1]
    expect(sentReceipt).toBeTypeOf('object')
    expect(
      sentReceipt && typeof sentReceipt === 'object'
        ? Reflect.get(sentReceipt, 'sessionControlActions')
        : null,
    ).toBeUndefined()
    expect(
      sentReceipt && typeof sentReceipt === 'object' ? Reflect.get(sentReceipt, 'resync') : null,
    ).toEqual({
      messages: true,
      drafts: false,
      activityRunIds: [],
    })

    sender.send.mockClear()
    const queuePatch = {
      ...patch(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      queue: {
        enabled: false,
        revision: 2,
        input: {
          id: randomUUID(),
          revision: 2,
          recipient: 'claude' as const,
          preview: 'Incoming cross-session prompt',
          workflowCommand: false,
          state: 'paused' as const,
          pauseReasonCode: 'cross_session_permission' as const,
          imageCount: 0,
          commentCount: 0,
          skillCount: 0,
        },
      },
    }
    f.publish(queuePatch, false)
    expect(sender.send).toHaveBeenCalledTimes(1)
    const sentQueue = sender.send.mock.calls[0]![1]
    expect(sentQueue).toBeTypeOf('object')
    expect(
      sentQueue && typeof sentQueue === 'object' ? Reflect.get(sentQueue, 'queue') : null,
    ).toBeUndefined()
    expect(
      sentQueue && typeof sentQueue === 'object' ? Reflect.get(sentQueue, 'resync') : null,
    ).toEqual({
      messages: true,
      drafts: false,
      activityRunIds: [],
    })

    // Module C: hidden window stripping runs with leadHandoffProposal/leadHandoffState must also set resync.messages=true
    sender.send.mockClear()
    const handoffPatch = {
      ...patch(sessionId),
      messages: [],
      runs: [
        {
          id: randomUUID(),
          sessionId,
          contextMode: 'incremental_handoff' as const,
          userMessageId: randomUUID(),
          agentId: 'codex' as const,
          status: 'completed' as const,
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          createdAt: '2026-12-08T12:00:00.000Z',
          updatedAt: '2026-12-08T12:00:00.000Z',
          leadHandoffState: 'pending' as const,
          leadHandoffProposal: {
            id: randomUUID(),
            actionKind: 'create_session' as const,
            targetLabel: 'New Audit',
            draftInstruction: 'Check logs.',
            crossProject: false,
            createdAt: '2026-12-08T12:00:00.000Z',
          },
        },
      ],
      activities: [],
      activityStates: [],
    }
    f.publish(handoffPatch, false)
    expect(sender.send).toHaveBeenCalledTimes(1)
    const sentHandoff = sender.send.mock.calls[0]![1]
    expect(
      sentHandoff && typeof sentHandoff === 'object' ? Reflect.get(sentHandoff, 'resync') : null,
    ).toEqual({
      messages: true,
      drafts: false,
      activityRunIds: [],
    })

    // Hidden window stripping delegations or active specialist runs must also set resync.messages=true
    sender.send.mockClear()
    const delegationPatch = {
      ...patch(sessionId),
      messages: [],
      runs: [
        {
          id: randomUUID(),
          sessionId,
          contextMode: 'incremental_handoff' as const,
          userMessageId: randomUUID(),
          agentId: 'codex' as const,
          roleId: 'builtin:advisor',
          roleSlug: 'advisor',
          roleDisplayName: 'Advisor',
          roleCapability: 'read_only' as const,
          rolePersistence: 'ephemeral_cold' as const,
          turnWriteAccess: 'read_only' as const,
          status: 'running' as const,
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          createdAt: '2026-12-08T12:00:00.000Z',
          updatedAt: '2026-12-08T12:00:00.000Z',
        },
      ],
      delegations: [
        {
          id: randomUUID(),
          sessionId,
          rootUserMessageId: randomUUID(),
          parentRunId: randomUUID(),
          turnSequenceOrdinal: 1,
          targetRoleId: 'builtin:advisor',
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'codex' as const,
          capability: 'read_only' as const,
          turnWriteAccess: 'read_only' as const,
          status: 'running' as const,
          goal: 'Inspect traces',
          doneCriteria: 'Report causes',
          createdAt: '2026-12-08T12:00:00.000Z',
          updatedAt: '2026-12-08T12:00:00.000Z',
        },
      ],
      activities: [],
      activityStates: [],
    }
    f.publish(delegationPatch, false)
    expect(sender.send).toHaveBeenCalledTimes(1)
    const sentDelegation = sender.send.mock.calls[0]![1]
    expect(
      sentDelegation && typeof sentDelegation === 'object'
        ? Reflect.get(sentDelegation, 'delegations')
        : null,
    ).toBeUndefined()
    expect(
      sentDelegation && typeof sentDelegation === 'object'
        ? Reflect.get(sentDelegation, 'runs')
        : null,
    ).toEqual([])
    expect(
      sentDelegation && typeof sentDelegation === 'object'
        ? Reflect.get(sentDelegation, 'resync')
        : null,
    ).toEqual({
      messages: true,
      drafts: false,
      activityRunIds: [],
    })
  })

  it('validates conversationResolveLeadHandoff behind trusted main-frame access and releases it on dispose', async () => {
    const f = fixture(),
      sender = f.viewer(),
      unregistered = new Contents(),
      sessionId = randomUUID(),
      runId = randomUUID()
    const resolvedPatch = patch(sessionId)
    const resolveSpy = vi
      .spyOn(f.client, 'resolveLeadHandoffProposal')
      .mockResolvedValue({ ok: true, value: resolvedPatch })
    const handler = harness.handlers.get(IPC_CHANNELS.conversationResolveLeadHandoff)
    if (!handler) throw new Error('Missing IPC handler for conversationResolveLeadHandoff')

    await expect(
      handler({ sender, senderFrame: sender.mainFrame }, { sessionId, runId, state: 'dismissed' }),
    ).resolves.toEqual({ ok: true, value: resolvedPatch })
    expect(resolveSpy).toHaveBeenCalledTimes(1)

    for (const invalid of [
      { sessionId: 'bad', runId, state: 'dismissed' },
      { sessionId, runId, state: 'pending' },
      { sessionId, runId, state: 'handed_off' },
      { sessionId, runId, state: 'dismissed', extra: true },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- Validate each invalid payload independently.
      await expect(
        handler({ sender, senderFrame: sender.mainFrame }, invalid),
      ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    }
    expect(() =>
      handler(
        { sender, senderFrame: { url: sender.mainFrame.url } },
        { sessionId, runId, state: 'dismissed' },
      ),
    ).toThrow('Rejected IPC request from a non-main frame.')
    expect(() =>
      handler(
        { sender: unregistered, senderFrame: unregistered.mainFrame },
        { sessionId, runId, state: 'dismissed' },
      ),
    ).toThrow('Rejected IPC request from an unregistered or inactive window.')

    f.dispose()
    expect(harness.handlers.has(IPC_CHANNELS.conversationResolveLeadHandoff)).toBe(false)
  })

  it('deduplicates identical remote interests within the same connected epoch while resyncing across reconnects and avoiding redundant local Utility calls', async () => {
    const trust = createRendererTrust({ isPackaged: true })
    const remoteClient = createUtilityProcessClient()
    const localClient = createUtilityProcessClient()
    const remoteUpdate = vi.spyOn(remoteClient, 'setConversationInterests').mockResolvedValue(ready)
    const localUpdate = vi.spyOn(localClient, 'setConversationInterests').mockResolvedValue(ready)
    vi.spyOn(remoteClient, 'subscribeConversation').mockReturnValue(() => undefined)
    vi.spyOn(localClient, 'subscribeConversation').mockReturnValue(() => undefined)

    let remoteActive = true
    let remoteEpoch: string | undefined = 'host-a:1:1'
    const registration = registerConversationIpcHandlers(trust, remoteClient, () => 'en', {
      localUtilityClient: localClient,
      isRemoteActive: () => remoteActive,
      getRemoteSyncEpoch: () => remoteEpoch,
    })
    disposers.push(registration)

    const sender = new Contents()
    const window = {
      webContents: sender,
      isDestroyed: () => false,
      isVisible: () => sender.visible,
      isMinimized: () => sender.minimized,
      on: sender.nativeEvents.on.bind(sender.nativeEvents),
      removeListener: sender.nativeEvents.removeListener.bind(sender.nativeEvents),
      once: sender.nativeEvents.once.bind(sender.nativeEvents),
    }
    harness.windows.set(sender, window)
    disposers.push(trust.registerWindow(window))

    const interestHandler = harness.handlers.get(IPC_CHANNELS.conversationInterest)!
    const sessionA = randomUUID()
    const sessionB = randomUUID()

    // 1. Reconnect storm: first sync starts while reconnecting (epoch undefined), then transport connects
    // on host-a:1:1 and both resyncInterests() + Renderer duplicate generation join the in-flight sync.
    remoteEpoch = undefined
    const firstGate = Promise.withResolvers<RpcResult<{ ready: true }>>()
    remoteUpdate.mockReturnValueOnce(firstGate.promise)
    const firstCall = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: sessionA, generation: 1 },
    )
    expect(remoteUpdate).toHaveBeenCalledTimes(1)
    expect(localUpdate).toHaveBeenCalledTimes(1)
    expect(localUpdate).toHaveBeenLastCalledWith([], expect.any(Number))

    remoteEpoch = 'host-a:1:1'
    const resyncCall = registration.resyncInterests()
    const duplicateRendererCall = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: sessionA, generation: 2 },
    )
    firstGate.resolve(ready)
    await expect(Promise.all([firstCall, resyncCall, duplicateRendererCall])).resolves.toEqual([
      ready,
      ready,
      ready,
    ])
    // Must NOT fire a redundant 2nd remote RPC for the identical [sessionA] on the same connected epoch!
    expect(remoteUpdate).toHaveBeenCalledTimes(1)
    // Local Utility already synced [] and must NOT be called again until inbound peers or mode change.
    expect(localUpdate).toHaveBeenCalledTimes(1)

    // 2. Switching to sessionB on the same connected epoch MUST send to remote, without touching local Utility.
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: sessionB, generation: 3 },
      ),
    ).resolves.toEqual(ready)
    expect(remoteUpdate).toHaveBeenCalledTimes(2)
    expect(remoteUpdate).toHaveBeenLastCalledWith([sessionB], expect.any(Number))
    expect(localUpdate).toHaveBeenCalledTimes(1)

    // 3. Reconnect to a new transport epoch MUST re-send [sessionB] even though IDs didn't change.
    remoteEpoch = 'host-a:1:2'
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: sessionB, generation: 4 },
      ),
    ).resolves.toEqual(ready)
    expect(remoteUpdate).toHaveBeenCalledTimes(3)
    expect(localUpdate).toHaveBeenCalledTimes(1)

    // 4. Explicit resyncInterests() when idle MUST force a fresh remote sync without redundant local Utility calls.
    await expect(registration.resyncInterests()).resolves.toEqual(ready)
    expect(remoteUpdate).toHaveBeenCalledTimes(4)
    expect(localUpdate).toHaveBeenCalledTimes(1)

    // 5. Switching back to local mode clears remote epoch cache and routes to local Utility.
    remoteActive = false
    remoteEpoch = undefined
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: sessionA, generation: 5 },
      ),
    ).resolves.toEqual(ready)
    expect(remoteUpdate).toHaveBeenCalledTimes(4)
    expect(localUpdate).toHaveBeenCalledTimes(2)
    expect(localUpdate).toHaveBeenLastCalledWith([sessionA], expect.any(Number))
  })

  it('isolates inbound setRemoteInterests from outbound remote state and honors mid-flight resyncInterests on a fixed connected epoch', async () => {
    const trust = createRendererTrust({ isPackaged: true })
    const remoteClient = createUtilityProcessClient()
    const localClient = createUtilityProcessClient()
    const remoteUpdate = vi.spyOn(remoteClient, 'setConversationInterests').mockResolvedValue(ready)
    const localUpdate = vi.spyOn(localClient, 'setConversationInterests').mockResolvedValue(ready)
    vi.spyOn(remoteClient, 'subscribeConversation').mockReturnValue(() => undefined)
    vi.spyOn(localClient, 'subscribeConversation').mockReturnValue(() => undefined)

    const remoteEpoch = 'host-b:1:1'
    const registration = registerConversationIpcHandlers(trust, remoteClient, () => 'en', {
      localUtilityClient: localClient,
      isRemoteActive: () => true,
      getRemoteSyncEpoch: () => remoteEpoch,
    })
    disposers.push(registration)

    const sender = new Contents()
    const window = {
      webContents: sender,
      isDestroyed: () => false,
      isVisible: () => sender.visible,
      isMinimized: () => sender.minimized,
      on: sender.nativeEvents.on.bind(sender.nativeEvents),
      removeListener: sender.nativeEvents.removeListener.bind(sender.nativeEvents),
      once: sender.nativeEvents.once.bind(sender.nativeEvents),
    }
    harness.windows.set(sender, window)
    disposers.push(trust.registerWindow(window))

    const interestHandler = harness.handlers.get(IPC_CHANNELS.conversationInterest)!
    const outboundSession = randomUUID()
    const inboundSessionC = randomUUID()
    const inboundSessionD = randomUUID()

    // Establish outbound remote cache on host-b:1:1.
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: outboundSession, generation: 1 },
      ),
    ).resolves.toEqual(ready)
    expect(remoteUpdate).toHaveBeenCalledTimes(1)
    expect(localUpdate).toHaveBeenCalledTimes(1)

    // 1. Outbound remote is cached, but local Utility rejects inbound peer C -> setRemoteInterests MUST return failure (never cached remote ready!) and MUST NOT touch outbound remote.
    localUpdate.mockResolvedValueOnce(timedOut)
    await expect(registration.setRemoteInterests([inboundSessionC])).resolves.toEqual(timedOut)
    expect(remoteUpdate).toHaveBeenCalledTimes(1)
    expect(localUpdate).toHaveBeenCalledTimes(2)
    // Retrying the same inbound peer C succeeds and does NOT hit a false local cache.
    await expect(registration.setRemoteInterests([inboundSessionC])).resolves.toEqual(ready)
    expect(localUpdate).toHaveBeenCalledTimes(3)
    expect(localUpdate).toHaveBeenLastCalledWith([inboundSessionC], expect.any(Number))

    // 2. Outbound remote B fails / hangs, while inbound peer D subscribes locally -> inbound peer D MUST succeed independently!
    const outboundFail: RpcResult<{ ready: true }> = {
      ok: false,
      error: { code: 'RUNTIME_UNAVAILABLE', message: 'Host B disconnected.' },
    }
    remoteUpdate.mockResolvedValueOnce(outboundFail)
    const outboundRes = await interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: randomUUID(), generation: 2 },
    )
    expect(outboundRes).toEqual(outboundFail)
    await expect(registration.setRemoteInterests([inboundSessionD])).resolves.toEqual(ready)
    expect(localUpdate).toHaveBeenLastCalledWith([inboundSessionD], expect.any(Number))

    // 3. On a fixed connected epoch, resyncInterests() called while an already-sent remote RPC is in flight
    // MUST invalidate the cache boundary and force a follow-up remote send once the old RPC settles.
    const inFlightGate = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const callsBefore = remoteUpdate.mock.calls.length
    remoteUpdate.mockReturnValueOnce(inFlightGate.promise).mockResolvedValueOnce(ready)
    const pendingSelect = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: outboundSession, generation: 3 },
    )
    expect(remoteUpdate).toHaveBeenCalledTimes(callsBefore + 1)
    const forcedResync = registration.resyncInterests()
    inFlightGate.resolve(ready)
    await expect(Promise.all([pendingSelect, forcedResync])).resolves.toEqual([ready, ready])
    expect(remoteUpdate).toHaveBeenCalledTimes(callsBefore + 2)
  })

  it('delivers synchronous follow-up updates after cache hits and drops stale local window interests when switching into remoteMode mid-flight', async () => {
    const trust = createRendererTrust({ isPackaged: true })
    const remoteClient = createUtilityProcessClient()
    const localClient = createUtilityProcessClient()
    const remoteUpdate = vi.spyOn(remoteClient, 'setConversationInterests').mockResolvedValue(ready)
    const localUpdate = vi.spyOn(localClient, 'setConversationInterests').mockResolvedValue(ready)
    vi.spyOn(remoteClient, 'subscribeConversation').mockReturnValue(() => undefined)
    vi.spyOn(localClient, 'subscribeConversation').mockReturnValue(() => undefined)

    let remoteActive = true
    let remoteEpoch: string | undefined = 'host-b:1:1'
    const registration = registerConversationIpcHandlers(trust, remoteClient, () => 'en', {
      localUtilityClient: localClient,
      isRemoteActive: () => remoteActive,
      getRemoteSyncEpoch: () => remoteEpoch,
    })
    disposers.push(registration)

    const sender = new Contents()
    const window = {
      webContents: sender,
      isDestroyed: () => false,
      isVisible: () => sender.visible,
      isMinimized: () => sender.minimized,
      on: sender.nativeEvents.on.bind(sender.nativeEvents),
      removeListener: sender.nativeEvents.removeListener.bind(sender.nativeEvents),
      once: sender.nativeEvents.once.bind(sender.nativeEvents),
    }
    harness.windows.set(sender, window)
    disposers.push(trust.registerWindow(window))

    const interestHandler = harness.handlers.get(IPC_CHANNELS.conversationInterest)!
    const peerSession = randomUUID()
    const localWindowSession = randomUUID()
    const remoteSessionA = randomUUID()
    const remoteSessionB = randomUUID()

    // 1. Synchronous cache hit followed immediately by empty teardown (teardownAllPeers pattern)
    // MUST deliver [] to local Utility without losing the update to a stale finally slot.
    await expect(registration.setRemoteInterests([peerSession])).resolves.toEqual(ready)
    const localCallsBefore = localUpdate.mock.calls.length
    const cacheHitLocal = registration.setRemoteInterests([peerSession])
    const clearLocal = registration.setRemoteInterests([])
    await expect(Promise.all([cacheHitLocal, clearLocal])).resolves.toEqual([ready, ready])
    expect(localUpdate).toHaveBeenCalledTimes(localCallsBefore + 1)
    expect(localUpdate).toHaveBeenLastCalledWith([], expect.any(Number))

    // Symmetric check on remote cache hit followed synchronously by replacement ID.
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: remoteSessionA, generation: 1 },
      ),
    ).resolves.toEqual(ready)
    const remoteCallsBefore = remoteUpdate.mock.calls.length
    const cacheHitRemote = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: remoteSessionA, generation: 2 },
    )
    const replaceRemote = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: remoteSessionB, generation: 3 },
    )
    await expect(Promise.all([cacheHitRemote, replaceRemote])).resolves.toEqual([ready, ready])
    expect(remoteUpdate).toHaveBeenCalledTimes(remoteCallsBefore + 1)
    expect(remoteUpdate).toHaveBeenLastCalledWith([remoteSessionB], expect.any(Number))

    // 2. Local mode confirmed [P], local window starts sending [A, P] (in flight), then switches
    // to remoteMode before [A, P] settles -> local Utility MUST re-confirm [P] and drop A.
    remoteActive = false
    remoteEpoch = undefined
    await expect(
      interestHandler(
        { sender, senderFrame: sender.mainFrame },
        { sessionId: null, generation: 4 },
      ),
    ).resolves.toEqual(ready)
    await expect(registration.setRemoteInterests([peerSession])).resolves.toEqual(ready)
    expect(localUpdate).toHaveBeenLastCalledWith([peerSession], expect.any(Number))

    const inFlightLocalGate = Promise.withResolvers<RpcResult<{ ready: true }>>()
    localUpdate.mockReturnValueOnce(inFlightLocalGate.promise).mockResolvedValueOnce(ready)
    const localSelectA = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: localWindowSession, generation: 5 },
    )
    expect(localUpdate).toHaveBeenLastCalledWith(
      [localWindowSession, peerSession],
      expect.any(Number),
    )

    // Switch to already-connected remote host while [A, P] is still in flight.
    remoteActive = true
    remoteEpoch = 'host-b:2:1'
    const resyncPromise = registration.resyncInterests()
    const remoteWindowSelect = interestHandler(
      { sender, senderFrame: sender.mainFrame },
      { sessionId: remoteSessionA, generation: 6 },
    )
    inFlightLocalGate.resolve(ready)
    await expect(Promise.all([localSelectA, resyncPromise, remoteWindowSelect])).resolves.toEqual([
      ready,
      ready,
      ready,
    ])
    // Wait a microtask for background local sync to finish settling after [A, P] resolved.
    await Promise.resolve()
    await Promise.resolve()
    expect(localUpdate).toHaveBeenLastCalledWith([peerSession], expect.any(Number))
    expect(remoteUpdate).toHaveBeenLastCalledWith([remoteSessionA], expect.any(Number))
  })

  it('validates all 6 side-chat RPC inputs strictly at the Main IPC trust boundary', async () => {
    const f = fixture()
    const sender = f.viewer()
    const event = { sender, senderFrame: sender.mainFrame }
    const parentSessionId = randomUUID()
    const opId = randomUUID()
    const invoke = (channel: string, raw: unknown) => {
      const handler = harness.handlers.get(channel)
      if (!handler) throw new Error(`Missing handler for ${channel}`)
      return handler(event, raw)
    }

    await expect(
      invoke(IPC_CHANNELS.sideChatCreate, {
        origin: 'selection',
        operationId: opId,
        parentSessionId,
        messageId: randomUUID(),
        quote: 'quoted',
        startOffset: 5,
        endOffset: 5,
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    await expect(
      invoke(IPC_CHANNELS.sideChatCreateReceipt, { operationId: 'not-a-uuid' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    await expect(
      invoke(IPC_CHANNELS.sideChatList, { parentSessionId, direction: 'older', limit: 6 }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
    await expect(
      invoke(IPC_CHANNELS.sideChatDiscardEmpty, { sideChatId: 'not-a-uuid' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
  })

  it('deduplicates identical background header projections per window while preserving state transitions, ACKs, and critical invalidations', async () => {
    const f = fixture(),
      sender = f.viewer(),
      activeSessionId = randomUUID(),
      bgSessionId = randomUUID(),
      incarnation = randomUUID()
    await f.select(sender, activeSessionId, 1)
    sender.send.mockClear()

    const makeBgPatch = (
      sequence: number,
      overrides: Partial<ConversationPatch> = {},
      sessionOverrides: Partial<ConversationPatch['session']> = {},
    ): ConversationPatch => ({
      ...patch(bgSessionId),
      observation: { incarnation, sequence },
      session: {
        ...patch(bgSessionId).session,
        updatedAt: `2026-12-31T00:00:${String(sequence).padStart(2, '0')}.000Z`,
        ...sessionOverrides,
      },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      forkBlocked: true,
      ...overrides,
    })

    // 1. First background patch passes; second identical patch (only updatedAt/sequence changed) is suppressed.
    f.publish(makeBgPatch(1), false)
    f.publish(makeBgPatch(2), false)
    expect(sender.send).toHaveBeenCalledTimes(1)

    // 2. Real session header state change (hasUnread / activity / forkBlocked) passes through.
    f.publish(
      makeBgPatch(3, {}, { hasUnread: true, status: 'idle', activity: { state: 'idle' } }),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(2)
    f.publish(
      makeBgPatch(4, {}, { hasUnread: true, status: 'idle', activity: { state: 'idle' } }),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(2)
    f.publish(
      makeBgPatch(
        5,
        { forkBlocked: false },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(3)

    // 3. ACKs (receivedInputIds), context_limit runs, raw resync, and queue changes bypass dedup.
    f.publish(
      makeBgPatch(
        6,
        { forkBlocked: false, receivedInputIds: [randomUUID()] },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(4)

    f.publish(
      makeBgPatch(
        7,
        {
          forkBlocked: false,
          resync: { messages: true, drafts: false, activityRunIds: [] },
        },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(5)

    // 4. Direct interest switch & hide/show clear cache ONLY for the affected window (no intervening resync).
    const secondWindow = f.viewer()
    await f.select(secondWindow, activeSessionId, 1)
    f.publish(
      makeBgPatch(
        8,
        { forkBlocked: false },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(6)
    expect(secondWindow.send).toHaveBeenCalledTimes(1)
    // Duplicate is suppressed on both windows.
    f.publish(
      makeBgPatch(
        9,
        { forkBlocked: false },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(6)
    expect(secondWindow.send).toHaveBeenCalledTimes(1)
    // Switching interest on window 1 clears ONLY window 1's dedup cache; window 2 still suppresses.
    await f.select(sender, null, 2)
    f.publish(
      makeBgPatch(
        10,
        { forkBlocked: false },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(7)
    expect(secondWindow.send).toHaveBeenCalledTimes(1)
    // Hide/show on window 2 clears window 2's dedup cache without affecting window 1.
    secondWindow.visible = false
    secondWindow.nativeEvents.emit('hide')
    await Promise.resolve()
    secondWindow.visible = true
    secondWindow.nativeEvents.emit('show')
    await Promise.resolve()
    f.publish(
      makeBgPatch(
        11,
        { forkBlocked: false },
        { hasUnread: true, status: 'idle', activity: { state: 'idle' } },
      ),
      false,
    )
    expect(sender.send).toHaveBeenCalledTimes(7)
    expect(secondWindow.send).toHaveBeenCalledTimes(2)
  })
})
