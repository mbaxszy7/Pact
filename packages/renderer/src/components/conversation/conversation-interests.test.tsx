import type { ReactNode } from 'react'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  ConversationPage,
  ConversationPatch,
  DesktopBridge,
  RpcResult,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { SessionWorkspaceFlow } from '../workspace/useSessionWorkspace'

import { useSideChatFlow } from '../../app/useSideChatFlow'
import { conversationQueryKeys } from '../../query-client'
import { useActiveSessionInterest } from '../workspace/useSideChats'
import { INITIAL_SYNC_TIMEOUT_MS } from './conversation-draft-helpers'
import { useConversation } from './useConversation'

const randomUUID = (): string => crypto.randomUUID()
const noop = (): void => undefined
const timestamp = new Date().toISOString(),
  incarnation = randomUUID()
const disposers: Array<() => void> = []
afterEach(() => {
  cleanup()
  for (const dispose of disposers.splice(0).toReversed()) dispose()
})
function page(sessionId: string, sequence = 1): Extract<ConversationPage, { scope: 'messages' }> {
  return {
    scope: 'messages',
    sessionId,
    observation: { incarnation, sequence },
    header: {
      session: {
        id: sessionId,
        title: 'Session',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: timestamp,
      },
      commentsRevision: 0,
    },
    messages: [],
    runs: [],
    hasOlder: false,
    hasNewer: false,
  }
}
function replyPage(
  sessionId: string,
  runId: string,
  messageId: string,
  text = 'Stored answer',
  epoch = incarnation,
) {
  const value = page(sessionId)
  value.observation.incarnation = epoch
  value.header.latestRun = {
    contextMode: 'incremental_handoff',
    id: runId,
    sessionId,
    userMessageId: randomUUID(),
    agentId: 'codex',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  value.runs = [value.header.latestRun]
  value.messages = [
    {
      kind: 'complete',
      message: {
        id: messageId,
        sessionId,
        runId,
        role: 'assistant',
        agentId: 'codex',
        content: text,
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      hasComments: false,
    },
  ]
  return value
}
function fixture() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } })
  const listeners = new Set<(patch: ConversationPatch) => void>()
  const get = vi.fn<DesktopBridge['getConversation']>().mockImplementation(async (input) => {
    if (input.scope === 'messages') return { ok: true, value: page(input.sessionId) }
    if (input.scope === 'drafts')
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId: input.sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    return { ok: false, error: { code: 'VALIDATION', message: 'Unused fixture scope' } }
  })
  const interest = vi
    .fn<DesktopBridge['setConversationInterest']>()
    .mockResolvedValue({ ok: true, value: { ready: true } })
  const send = vi.fn<DesktopBridge['sendConversationMessage']>().mockResolvedValue({
    ok: false,
    error: { code: 'UNCERTAIN', message: 'Awaiting acknowledgement' },
  })
  const bridge = {
    getConversation: get,
    setConversationInterest: interest,
    sendConversationMessage: send,
    onConversationChanged: (listener: (patch: ConversationPatch) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const previous = Object.getOwnPropertyDescriptor(window, 'pact')
  Object.defineProperty(window, 'pact', { configurable: true, value: bridge })
  disposers.push(() => {
    client.clear()
    if (previous) Object.defineProperty(window, 'pact', previous)
    else Reflect.deleteProperty(window, 'pact')
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const notice = vi.fn<(message: string) => void>()
  return {
    client,
    get,
    interest,
    send,
    notice,
    wrapper,
    emit: (patch: ConversationPatch) => {
      for (const listener of listeners) listener(patch)
    },
  }
}
describe('Selected Session synchronization', () => {
  it('settles a silent initial read deadline and prevents a late ACK from dispatching', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const f = fixture(),
        id = randomUUID(),
        ack = Promise.withResolvers<RpcResult<{ ready: true }>>()
      f.interest.mockReturnValueOnce(ack.promise)
      const hook = renderHook(() => useConversation(id, f.notice), { wrapper: f.wrapper })
      await act(async () => {
        await Promise.resolve()
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(INITIAL_SYNC_TIMEOUT_MS)
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(hook.result.current.history.readError).toMatch(/timed out/)
      expect(hook.result.current.loading).toBe(false)
      await act(async () => ack.resolve({ ok: true, value: { ready: true } }))
      expect(f.get).not.toHaveBeenCalled()
      hook.unmount()
      await act(async () => vi.advanceTimersByTimeAsync(0))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
  it('falls back from an unavailable reading anchor once and retries only the read', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID()
    const original = f.get.getMockImplementation()
    if (!original) throw new Error('Reader missing')
    let phase: 'initial' | 'fail' | 'recovered' = 'initial'
    f.get.mockImplementation(async (input) => {
      if (input.scope !== 'messages') return original(input)
      if (phase === 'fail')
        return {
          ok: false,
          error: {
            code: input.aroundMessageId ? 'VALIDATION' : 'TIMEOUT',
            message: 'Read unavailable',
          },
        }
      return {
        ok: true,
        value: replyPage(
          id,
          runId,
          messageId,
          phase === 'initial' ? 'Stored answer' : 'Latest answer',
        ),
      }
    })
    const hook = renderHook(({ visible }) => useConversation(id, f.notice, visible), {
      initialProps: { visible: true },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    act(() => hook.result.current.history.protectReading(messageId))
    hook.rerender({ visible: false })
    phase = 'fail'
    const before = f.get.mock.calls.length
    hook.rerender({ visible: true })
    await waitFor(() =>
      expect(hook.result.current.history.readError).toBe('Reading messages timed out. Try again.'),
    )
    expect(
      f.get.mock.calls
        .slice(before)
        .filter(([input]) => input.scope === 'messages')
        .map(([input]) => (input.scope === 'messages' ? input.aroundMessageId : undefined)),
    ).toEqual([messageId, undefined])
    expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Stored answer')
    expect(hook.result.current.history.readingPositionLost).toBe(true)
    phase = 'recovered'
    act(() => hook.result.current.history.retryRead())
    await waitFor(() =>
      expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Latest answer'),
    )
    expect(hook.result.current.history.readError).toBeUndefined()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.notice).not.toHaveBeenCalled()
  })
  it('silently retries a single transient upstream TIMEOUT on messages read without latching readError, then surfaces persistent TIMEOUT', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID()
    const original = f.get.getMockImplementation()
    if (!original) throw new Error('Reader missing')
    let messageReadCount = 0
    let alwaysTimeout = false
    f.get.mockImplementation(async (input) => {
      if (input.scope !== 'messages') return original(input)
      messageReadCount += 1
      if (alwaysTimeout || messageReadCount === 1) {
        return {
          ok: false,
          error: {
            code: 'TIMEOUT',
            message: 'Pact background service request timed out.',
          },
        }
      }
      return {
        ok: true,
        value: replyPage(id, runId, messageId, 'Recovered remote transcript'),
      }
    })
    const hook = renderHook(({ visible }) => useConversation(id, f.notice, visible), {
      initialProps: { visible: true },
      wrapper: f.wrapper,
    })
    await waitFor(
      () =>
        expect(hook.result.current.snapshot?.messages[0]?.content).toBe(
          'Recovered remote transcript',
        ),
      { timeout: 5_000 },
    )
    expect(messageReadCount).toBe(2)
    expect(hook.result.current.history.readError).toBeUndefined()
    expect(f.send).not.toHaveBeenCalled()

    // Two consecutive TIMEOUTs surface readError honestly on a warm window refresh.
    alwaysTimeout = true
    hook.rerender({ visible: false })
    hook.rerender({ visible: true })
    await waitFor(
      () =>
        expect(hook.result.current.history.readError).toBe(
          'Reading messages timed out. Try again.',
        ),
      { timeout: 5_000 },
    )
    expect(messageReadCount).toBe(4)
  })
  it('installs a new incarnation and reloads same-revision drafts after resume', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID(),
      nextEpoch = randomUUID(),
      commentId = randomUUID()
    let epoch = incarnation
    const delayed = Promise.withResolvers<RpcResult<ConversationPage>>()
    let resume = false
    f.get.mockImplementation(async (input) => {
      if (input.scope === 'messages')
        return resume ? delayed.promise : { ok: true, value: replyPage(id, runId, messageId) }
      if (input.scope === 'drafts')
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: id,
            observation: { incarnation: epoch, sequence: 1 },
            commentsRevision: 0,
            hasMore: false,
            comments: [
              {
                id: commentId,
                sessionId: id,
                body: 'Saved draft',
                anchor: {
                  type: 'message',
                  messageId,
                  contentHash: 'a'.repeat(64),
                  textBasis: 'markdown-visible-v2',
                  startOffset: 0,
                  endOffset: 4,
                  quote: 'text',
                },
                status: 'draft',
                position: 0,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
            ],
          },
        }
      return { ok: false, error: { code: 'VALIDATION', message: 'Unused scope' } }
    })
    const hook = renderHook(({ visible }) => useConversation(id, f.notice, visible), {
      initialProps: { visible: true },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.snapshot?.draftComments).toHaveLength(1))
    act(() => hook.result.current.history.protectReading(messageId))
    hook.rerender({ visible: false })
    epoch = nextEpoch
    resume = true
    hook.rerender({ visible: true })
    await waitFor(() =>
      expect(f.get.mock.calls.filter(([input]) => input.scope === 'drafts')).toHaveLength(2),
    )
    await act(async () =>
      delayed.resolve({
        ok: true,
        value: replyPage(id, runId, messageId, 'New incarnation body', epoch),
      }),
    )
    await waitFor(() =>
      expect(hook.result.current.snapshot?.observation.incarnation).toBe(nextEpoch),
    )
    await waitFor(() => expect(hook.result.current.snapshot?.draftComments).toHaveLength(1))
    expect(hook.result.current.snapshot?.messages[0]?.content).toBe('New incarnation body')
    expect(hook.result.current.history.draftsLoading).toBe(false)
    expect(
      f.get.mock.calls.filter(([input]) => input.scope === 'drafts').length,
    ).toBeGreaterThanOrEqual(3)
  })
  it('settles a cancelled detail expansion and retains an already completed expansion', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID(),
      activityId = randomUUID()
    const original = f.get.getMockImplementation()
    if (!original) throw new Error('Reader missing')
    const pending = Promise.withResolvers<RpcResult<ConversationPage>>()
    const detail = 'old' + 'x'.repeat(139_997)
    let first = true
    const bodyPage = (offset: number): Extract<ConversationPage, { scope: 'activity-body' }> => ({
      scope: 'activity-body',
      sessionId: id,
      observation: { incarnation, sequence: 1 },
      activityId,
      detailRevision: 0,
      offset,
      text: detail.slice(offset, offset + 50_000),
      ...(offset + 50_000 < detail.length ? { nextOffset: offset + 50_000 } : {}),
    })
    f.get.mockImplementation(async (input) => {
      if (input.scope === 'messages') return { ok: true, value: replyPage(id, runId, messageId) }
      if (input.scope === 'activities')
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId: id,
            runId,
            observation: { incarnation, sequence: 1 },
            truncated: false,
            activities: [
              {
                kind: 'oversized',
                activity: {
                  id: activityId,
                  sessionId: id,
                  runId,
                  agentId: 'codex',
                  nativeId: 'detail',
                  kind: 'reasoning',
                  title: 'Reasoning',
                  status: 'completed',
                  sequence: 1,
                  detailRevision: 0,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                detailBytes: detail.length,
                preview: 'old',
                previewChars: 3,
              },
            ],
          },
        }
      if (input.scope === 'activity-body') {
        if (first) {
          first = false
          return pending.promise
        }
        return { ok: true, value: bodyPage(input.offset) }
      }
      return original(input)
    })
    const hook = renderHook(({ visible }) => useConversation(id, f.notice, visible), {
      initialProps: { visible: true },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    await act(async () => hook.result.current.history.loadActivities(runId))
    const source = {
      activityId,
      revision: 0,
      bodyBytes: detail.length,
      preview: 'old',
      previewChars: 3,
    }
    act(() => hook.result.current.history.loadMoreActivityBody(source))
    await waitFor(() =>
      expect(hook.result.current.history.expandedActivityBody?.loading).toBe(true),
    )
    hook.rerender({ visible: false })
    await waitFor(() => expect(hook.result.current.history.expandedActivityBody).toBeUndefined())
    hook.rerender({ visible: true })
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    await act(async () => pending.resolve({ ok: true, value: bodyPage(3) }))
    expect(hook.result.current.history.expandedActivityBody).toBeUndefined()
    act(() => hook.result.current.history.loadMoreActivityBody(source))
    await waitFor(() =>
      expect(hook.result.current.history.expandedActivityBody?.loading).toBe(false),
    )
    expect(hook.result.current.history.expandedActivityBody?.text).toBe(detail)
    hook.rerender({ visible: false })
    hook.rerender({ visible: true })
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    expect(hook.result.current.history.expandedActivityBody?.text).toBe(detail)
  })
  it('settles an interrupted gap only after the resumed page repairs its body', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID()
    const original = f.get.getMockImplementation()
    if (!original) throw new Error('Reader missing')
    const delayed = Promise.withResolvers<RpcResult<ConversationPage>>()
    let delaying = false,
      latest = false
    f.get.mockImplementation(async (input) => {
      if (input.scope === 'messages') {
        const resumed = replyPage(
          id,
          runId,
          messageId,
          latest ? 'Repaired answer' : 'Stored answer',
        )
        // A resumed read must be at or after the missed sequence to certify body recovery.
        if (latest) resumed.observation.sequence = 3
        return delaying
          ? delayed.promise
          : {
              ok: true,
              value: resumed,
            }
      }
      return original(input)
    })
    const hook = renderHook(({ visible }) => useConversation(id, f.notice, visible), {
      initialProps: { visible: true },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    const current = replyPage(id, runId, messageId)
    act(() =>
      f.emit({
        version: 'conversation-patch-v1',
        sessionId: id,
        observation: { incarnation, sequence: 3 },
        session: current.header.session,
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      }),
    )
    await waitFor(() => expect(hook.result.current.history.gapRecoveryPending).toBe(true))
    delaying = true
    let recovery: Promise<void> | undefined
    act(() => {
      recovery = hook.result.current.history.recoverFromGap(messageId)
    })
    hook.rerender({ visible: false })
    delaying = false
    latest = true
    hook.rerender({ visible: true })
    await waitFor(() =>
      expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Repaired answer'),
    )
    expect(hook.result.current.history.gapRecoveryPending).toBe(false)
    await act(async () => {
      delayed.resolve({ ok: true, value: current })
      await recovery
    })
    expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Repaired answer')
  })
  it('restores the latest body and durable Work log on return without sending again', async () => {
    const f = fixture(),
      a = randomUUID(),
      b = randomUUID(),
      runId = randomUUID()
    const initial = page(a)
    initial.header.latestRun = {
      contextMode: 'incremental_handoff',
      id: runId,
      sessionId: a,
      userMessageId: randomUUID(),
      agentId: 'codex',
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const messageId = randomUUID(),
      activityId = randomUUID()
    initial.messages = [
      {
        kind: 'complete',
        message: {
          id: messageId,
          sessionId: a,
          runId,
          role: 'assistant',
          agentId: 'codex',
          content: 'Already generated answer',
          contentRevision: 1,
          state: 'streaming',
          sequence: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        workLogSummary: {
          segmentOrdinal: 0,
          toolSteps: 1,
          failedSteps: 0,
          interruptedSteps: 0,
          hasThinking: false,
          startedAt: timestamp,
        },
        hasComments: false,
      },
    ]
    const original = f.get.getMockImplementation()
    if (!original) throw new Error('Fixture reader missing')
    let detail = 'Stored progress before switching'
    f.get.mockImplementation(async (input) => {
      if (input.scope === 'messages' && input.sessionId === a) return { ok: true, value: initial }
      if (input.scope === 'activities')
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId: a,
            runId,
            observation: initial.observation,
            truncated: false,
            activities: [
              {
                kind: 'complete',
                activity: {
                  id: activityId,
                  sessionId: a,
                  runId,
                  agentId: 'codex',
                  nativeId: 'reasoning-fixture',
                  kind: 'reasoning',
                  title: 'Reasoning',
                  detail,
                  detailRevision: 1,
                  status: 'running',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
              },
            ],
          },
        }
      return original(input)
    })
    const hook = renderHook(({ id }) => useConversation(id, f.notice), {
      initialProps: { id: a },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.snapshot?.activities[0]?.detail).toBe(detail))
    hook.rerender({ id: b })
    await waitFor(() => expect(hook.result.current.snapshot?.sessionId).toBe(b))
    detail = 'Progress continued while reading B'
    const reply = initial.messages[0]
    if (!reply || reply.kind !== 'complete') throw new Error('Fixture reply missing')
    reply.message.content = 'Latest generated answer'
    hook.rerender({ id: a })
    await waitFor(() => expect(hook.result.current.snapshot?.activities[0]?.detail).toBe(detail))
    expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Latest generated answer')
    expect(f.get.mock.calls.filter(([input]) => input.scope === 'activities')).toHaveLength(2)
    expect(f.send).not.toHaveBeenCalled()
    hook.rerender({ id: a })
    expect(f.get.mock.calls.filter(([input]) => input.scope === 'activities')).toHaveLength(2)
  })
  it.each(['items', 'bytes'] as const)(
    'requires bounded resync when initial buffering exceeds %s instead of applying incomplete history',
    async (budget) => {
      const f = fixture(),
        sessionId = randomUUID(),
        delayed = Promise.withResolvers<RpcResult<ConversationPage>>()
      f.get.mockImplementationOnce(() => delayed.promise)
      const hook = renderHook(() => useConversation(sessionId, f.notice), { wrapper: f.wrapper })
      await waitFor(() => expect(f.get).toHaveBeenCalledOnce())
      const snapshot = page(sessionId)
      await act(async () => {
        for (let index = 0; index < (budget === 'items' ? 65 : 64); index++)
          f.emit({
            version: 'conversation-patch-v1',
            sessionId,
            observation: { incarnation, sequence: index + 2 },
            session: snapshot.header.session,
            messages: [
              {
                mode: 'replace',
                text: budget === 'bytes' ? 'x'.repeat(16_000) : 'Small body',
                hasComments: false,
                message: {
                  id: crypto.randomUUID(),
                  sessionId,
                  role: 'assistant',
                  agentId: 'codex',
                  state: 'streaming',
                  contentRevision: 0,
                  sequence: index,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
              },
            ],
            runs: [],
            activities: [],
            activityStates: [],
          })
        delayed.resolve({ ok: true, value: snapshot })
      })
      await waitFor(() => expect(hook.result.current.history.gapRecoveryPending).toBe(true))
      expect(hook.result.current.snapshot?.messages).toEqual([])
    },
  )
  it('reestablishes A after A→B→A even when cached A remains indefinitely fresh', async () => {
    const f = fixture(),
      a = randomUUID(),
      b = randomUUID()
    f.client.setQueryData(conversationQueryKeys.session(a), page(a))
    const hook = renderHook(({ id }) => useConversation(id, f.notice), {
      initialProps: { id: a },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(f.interest.mock.calls.at(-1)?.[0]).toBe(a))
    // Full-suite worker contention can delay the mocked draft page beyond
    // Testing Library's 1s default; this is not a product request deadline.
    await waitFor(() => expect(hook.result.current.history.draftsLoading).toBe(false), {
      timeout: 3_000,
    })
    hook.rerender({ id: b })
    await waitFor(() => expect(hook.result.current.snapshot?.sessionId).toBe(b))
    expect(f.client.getQueryData(conversationQueryKeys.session(a))).toBeDefined()
    hook.rerender({ id: a })
    await waitFor(() => expect(f.interest.mock.calls.at(-1)?.[0]).toBe(a))
    await waitFor(() =>
      expect(
        f.get.mock.calls.filter(([input]) => input.scope === 'messages' && input.sessionId === a)
          .length,
      ).toBe(2),
    )
    expect(f.interest.mock.invocationCallOrder.at(-1)).toBeLessThan(
      f.get.mock.invocationCallOrder.at(-1)!,
    )
  })
  it('applies a Patch received before the initial page response instead of losing its final body', async () => {
    const f = fixture(),
      sessionId = randomUUID()
    const delayed = Promise.withResolvers<RpcResult<ConversationPage>>()
    f.get.mockImplementationOnce(() => delayed.promise)
    const hook = renderHook(() => useConversation(sessionId, f.notice), { wrapper: f.wrapper })
    await waitFor(() => expect(f.get).toHaveBeenCalledOnce())
    const snapshot = page(sessionId)
    const patch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 2 },
      session: snapshot.header.session,
      messages: [
        {
          mode: 'replace',
          text: 'Final body before page install',
          hasComments: false,
          message: {
            id: randomUUID(),
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            contentRevision: 0,
            state: 'complete',
            sequence: 1,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    }
    await act(async () => {
      f.emit(patch)
      delayed.resolve({ ok: true, value: snapshot })
    })
    await waitFor(() =>
      expect(hook.result.current.snapshot?.messages[0]?.content).toBe(
        'Final body before page install',
      ),
    )
    expect(hook.result.current.snapshot?.observation.sequence).toBe(2)
  })
  it('settles an uncertain A send from its body-free late ACK while B is selected', async () => {
    const f = fixture(),
      a = randomUUID(),
      b = randomUUID()
    const hook = renderHook(({ id }) => useConversation(id, f.notice), {
      initialProps: { id: a },
      wrapper: f.wrapper,
    })
    await waitFor(() => expect(hook.result.current.history.draftsLoading).toBe(false))
    await act(async () => hook.result.current.setComposer('Original message'))
    await act(async () => {
      await hook.result.current.send('Original message', [])
    })
    const input = f.send.mock.calls[0]![0]
    hook.rerender({ id: b })
    await waitFor(() => expect(hook.result.current.snapshot?.sessionId).toBe(b))
    await act(async () =>
      f.emit({
        version: 'conversation-patch-v1',
        sessionId: a,
        observation: { incarnation, sequence: 2 },
        session: page(a).header.session,
        messages: [
          {
            mode: 'metadata',
            hasComments: false,
            message: {
              id: input.clientMessageId,
              sessionId: a,
              role: 'user',
              contentRevision: 0,
              state: 'complete',
              sequence: 0,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          },
        ],
        runs: [],
        activities: [],
        activityStates: [],
      }),
    )
    hook.rerender({ id: a })
    await waitFor(() => expect(hook.result.current.history.draftsLoading).toBe(false))
    expect(hook.result.current.composer).toBe('')
    expect(hook.result.current.error).toBeUndefined()
    await act(async () => {
      await hook.result.current.send('Different content', [])
    })
    expect(f.send.mock.calls[1]?.[0].content).toBe('Different content')
  })

  it('preserves visible main session across [M, A] -> [M, B] switches, rejects stale sideChat requests, and reuses published ACKs', async () => {
    const f = fixture(),
      mainId = randomUUID(),
      sideA = randomUUID(),
      sideB = randomUUID()
    const ack1 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const ack2 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const ack3 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.interest
      .mockReturnValueOnce(ack1.promise)
      .mockReturnValueOnce(ack2.promise)
      .mockReturnValueOnce(ack3.promise)

    const hook = renderHook(
      ({ ids }: { ids: readonly (string | undefined)[] }) => useActiveSessionInterest(ids, true, 0),
      { initialProps: { ids: [mainId, sideA] as readonly (string | undefined)[] } },
    )
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith([mainId, sideA], 1))
    const stableEnsure = hook.result.current.ensureSessionInterest

    const mainWait = stableEnsure(mainId)
    const staleAWait = stableEnsure(sideA)

    // Switch sideChat from A to B while gen-1 is still pending: Main stays in slot 0!
    hook.rerender({ ids: [mainId, sideB] })
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith([mainId, sideB], 2))
    const sideBWait = stableEnsure(sideB)

    // Out-of-order ACK: gen-2 [M, B] completes BEFORE gen-1 [M, A]!
    await act(async () => {
      ack2.resolve({ ok: true, value: { ready: true } })
      await Promise.resolve()
    })
    await act(async () => {
      ack1.resolve({ ok: true, value: { ready: true } })
      await Promise.resolve()
    })

    expect(await mainWait).toBe(true)
    expect(await sideBWait).toBe(true)
    expect(await staleAWait).toBe(false)
    // A late stale request for sideA MUST return false without mutating interest or evicting Main.
    expect(await stableEnsure(sideA)).toBe(false)
    expect(f.interest).toHaveBeenCalledTimes(2)
    expect(
      f.interest.mock.calls.every(([target]) =>
        Array.isArray(target) ? target.includes(mainId) : target === mainId,
      ),
    ).toBe(true)

    // Closing sideChat drops back to [mainId] only.
    hook.rerender({ ids: [mainId, undefined] })
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith(mainId, 3))
    await act(async () => {
      ack3.resolve({ ok: true, value: { ready: true } })
      await Promise.resolve()
    })
    expect(await stableEnsure(sideB)).toBe(false)
    expect(await stableEnsure(mainId)).toBe(true)
    expect(hook.result.current.ensureSessionInterest).toBe(stableEnsure)
  })

  it('follows recovery resetGeneration bumps for still-selected main in any ACK order, rejects removed sideChat, and surfaces real failures', async () => {
    const f = fixture(),
      mainId = randomUUID(),
      sideA = randomUUID()
    const ack1 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const ack2 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    const ack3 = Promise.withResolvers<RpcResult<{ ready: true }>>()
    f.interest
      .mockReturnValueOnce(ack1.promise)
      .mockReturnValueOnce(ack2.promise)
      .mockReturnValueOnce(ack3.promise)

    const hook = renderHook(
      ({ ids, resetGen }: { ids: readonly (string | undefined)[]; resetGen: number }) =>
        useActiveSessionInterest(ids, true, resetGen),
      { initialProps: { ids: [mainId, sideA] as readonly (string | undefined)[], resetGen: 0 } },
    )
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith([mainId, sideA], 1))

    let mainReady: boolean | undefined
    const mainWait = hook.result.current.ensureSessionInterest(mainId).then((ok) => {
      mainReady = ok
      return ok
    })
    const sideWait = hook.result.current.ensureSessionInterest(sideA)

    // Utility recovery bumps resetGeneration 0 -> 1 while sideA closes.
    hook.rerender({ ids: [mainId, undefined], resetGen: 1 })
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith(mainId, 2))

    // Old gen-1 settles before new gen-2: mainWait MUST keep waiting for gen-2; removed sideA returns false.
    await act(async () => {
      ack1.resolve({ ok: true, value: { ready: true } })
      await Promise.resolve()
    })
    expect(mainReady).toBeUndefined()
    expect(await sideWait).toBe(false)

    await act(async () => {
      ack2.resolve({ ok: true, value: { ready: true } })
      await mainWait
    })
    expect(mainReady).toBe(true)

    // Next recovery gen-2 fails genuinely: ensureSessionInterest returns false without infinite retry.
    hook.rerender({ ids: [mainId, undefined], resetGen: 2 })
    await waitFor(() => expect(f.interest).toHaveBeenCalledWith(mainId, 3))
    const failedWait = hook.result.current.ensureSessionInterest(mainId)
    await act(async () => {
      ack3.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'Interest failed' } })
      await failedWait
    })
    expect(await failedWait).toBe(false)
    expect(hook.result.current.getInterestFailureCode(mainId)).toBe('TIMEOUT')
    expect(f.interest).toHaveBeenCalledTimes(3)
  })

  it('silently retries a single transient TIMEOUT or RUNTIME_UNAVAILABLE subscribe failure via getInterestFailureCode without retrying VALIDATION', async () => {
    const f = fixture(),
      id = randomUUID(),
      runId = randomUUID(),
      messageId = randomUUID()
    const originalGet = f.get.getMockImplementation()
    if (!originalGet) throw new Error('Reader missing')
    f.get.mockImplementation(async (input) => {
      if (input.scope === 'messages') {
        return { ok: true, value: replyPage(id, runId, messageId, 'Subscribed after retry') }
      }
      return originalGet(input)
    })

    // 1. Single transient RUNTIME_UNAVAILABLE (e.g. remote WS blip mid-subscribe) recovers on 1 bounded retry.
    let interestCalls = 0
    f.interest.mockImplementation(async () => {
      interestCalls += 1
      if (interestCalls === 1) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Remote host disconnected.' },
        }
      }
      return { ok: true, value: { ready: true } }
    })

    const hook = renderHook(
      ({ sessionId, resetGen }: { sessionId: string; resetGen: number }) => {
        const activeInterest = useActiveSessionInterest([sessionId], true, resetGen)
        return useConversation(sessionId, f.notice, true, f.notice, f.notice, {
          disableAutoInterest: true,
          ensureSessionInterest: activeInterest.ensureSessionInterest,
          getInterestFailureCode: activeInterest.getInterestFailureCode,
        })
      },
      { initialProps: { sessionId: id, resetGen: 0 }, wrapper: f.wrapper },
    )

    await waitFor(
      () =>
        expect(hook.result.current.snapshot?.messages[0]?.content).toBe('Subscribed after retry'),
      { timeout: 5_000 },
    )
    expect(interestCalls).toBe(2)
    expect(hook.result.current.history.readError).toBeUndefined()

    // 2. Non-retryable VALIDATION failure must NOT retry and must surface subscribe_failed immediately.
    const validationSessionId = randomUUID()
    let validationCalls = 0
    f.interest.mockImplementation(async () => {
      validationCalls += 1
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Too many active Conversation sessions.' },
      }
    })
    hook.rerender({ sessionId: validationSessionId, resetGen: 1 })
    await waitFor(() =>
      expect(hook.result.current.history.readError).toBe(
        'Could not subscribe to session updates. Try again.',
      ),
    )
    expect(validationCalls).toBe(1)

    // 3. Persistent TIMEOUT retries once (2 total attempts) and then honestly surfaces subscribe_failed.
    const persistentTimeoutId = randomUUID()
    let timeoutCalls = 0
    f.interest.mockImplementation(async () => {
      timeoutCalls += 1
      return {
        ok: false,
        error: { code: 'TIMEOUT', message: 'Session interest update timed out.' },
      }
    })
    hook.rerender({ sessionId: persistentTimeoutId, resetGen: 2 })
    await waitFor(
      () => {
        expect(timeoutCalls).toBe(2)
        expect(hook.result.current.history.readError).toBe(
          'Could not subscribe to session updates. Try again.',
        )
      },
      { timeout: 5_000 },
    )
  })

  it('binds @Main operationId & sourceDocument across retries, preserves newer revisions, clears new B after prep failure, and guards unmount', async () => {
    const f = fixture(),
      sideId = randomUUID(),
      parentId = randomUUID(),
      syncCalls: Array<Parameters<DesktopBridge['syncSideChatToMain']>[0]> = []
    const syncSideChatToMain = vi
      .fn<DesktopBridge['syncSideChatToMain']>()
      .mockImplementation(async (input) => {
        syncCalls.push(input)
        if (syncCalls.length === 1) {
          return { ok: false, error: { code: 'TIMEOUT', message: 'Timed out' } }
        }
        return {
          ok: true,
          value: {
            operationId: input.operationId,
            parentSessionId: parentId,
            cutoffId: randomUUID(),
            mainMessageId: randomUUID(),
            queuedOperationId: null,
            sideChatId: sideId,
            disposition: 'sent' as const,
          },
        }
      })
    const readSyncSideChatReceipt = vi
      .fn<DesktopBridge['readSyncSideChatReceipt']>()
      .mockResolvedValue({ ok: true, value: null })
    const writeConversationInput = vi
      .fn<DesktopBridge['writeConversationInput']>()
      .mockResolvedValue({ ok: false, error: { code: 'TIMEOUT', message: 'Upload failed' } })
    Object.assign(window.pact, {
      syncSideChatToMain,
      readSyncSideChatReceipt,
      writeConversationInput,
    })

    const hook = renderHook(() => useConversation(sideId, f.notice), { wrapper: f.wrapper })
    await waitFor(() => expect(hook.result.current.history.draftsLoading).toBe(false))
    await waitFor(() => expect(hook.result.current.snapshot?.sessionId).toBe(sideId))

    // 1) Dispatched @Main op A times out -> user edits A -> X -> A (revision changed, same IPC payload).
    act(() => {
      hook.result.current.setComposer('hello main')
    })
    await act(async () => {
      await hook.result.current.syncToMain!('hello main', [])
    })
    expect(syncCalls).toHaveLength(1)
    const firstOpId = syncCalls[0]!.operationId

    act(() => {
      hook.result.current.setComposer('temp edit')
    })
    act(() => {
      hook.result.current.setComposer('hello main')
    })
    await act(async () => {
      const receipt = await hook.result.current.syncToMain!('hello main', [])
      expect(receipt?.operationId).toBe(firstOpId)
    })
    // Reused original operationId (zero duplicate parent message ID) and preserved newer revision draft.
    expect(syncCalls).toHaveLength(2)
    expect(syncCalls[1]!.operationId).toBe(firstOpId)
    expect(hook.result.current.composer).toBe('hello main')

    // 2) Preparation failure (large upload fails BEFORE dispatch) -> user edits to B and sends B -> B clears cleanly!
    const largeText = 'L'.repeat(70 * 1024)
    act(() => {
      hook.result.current.setComposer(largeText)
    })
    await act(async () => {
      const failed = await hook.result.current.syncToMain!(largeText, [])
      expect(failed).toBeUndefined()
    })
    expect(syncCalls).toHaveLength(2)

    act(() => {
      hook.result.current.setComposer('fresh message B')
    })
    await act(async () => {
      const receiptB = await hook.result.current.syncToMain!('fresh message B', [])
      expect(receiptB?.disposition).toBe('sent')
    })
    expect(syncCalls).toHaveLength(3)
    expect(syncCalls[2]!.operationId).not.toBe(firstOpId)
    expect(hook.result.current.composer).toBe('')

    // 3) Unmounting while readSyncSideChatReceipt is in flight MUST NOT call syncSideChatToMain.
    syncSideChatToMain.mockResolvedValueOnce({
      ok: false,
      error: { code: 'TIMEOUT', message: 'Timed out' },
    })
    act(() => {
      hook.result.current.setComposer('unmount check')
    })
    await act(async () => {
      await hook.result.current.syncToMain!('unmount check', [])
    })
    const callsBeforeUnmount = syncSideChatToMain.mock.calls.length
    const receiptGate =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['readSyncSideChatReceipt']>>>()
    readSyncSideChatReceipt.mockReturnValueOnce(receiptGate.promise)
    const pendingRetry = hook.result.current.syncToMain!('unmount check', [])
    hook.unmount()
    receiptGate.resolve({ ok: true, value: null })
    expect(await pendingRetry).toBeUndefined()
    expect(syncSideChatToMain).toHaveBeenCalledTimes(callsBeforeUnmount)
  })

  it('targets previewBackToSideChatId when file preview is active for side chat A while activeSideChatId is side chat B', async () => {
    const f = fixture()
    const projectId = randomUUID()
    const mainId = randomUUID()
    const sideChatA = randomUUID()
    const sideChatB = randomUUID()
    const mainSession: CollaborationSession = {
      id: mainId,
      projectId,
      title: 'Main Session',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: { agentId: 'codex', model: null, effort: null, speed: 'native' },
        roles: [defaultBuiltInSessionAdvisorRole('claude')],
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    const listSideChats = vi.fn<DesktopBridge['listSideChats']>(async () => ({
      ok: true as const,
      value: {
        parentSessionId: mainId,
        items: [],
        nextCursor: null,
        prevCursor: null,
        hasMoreOlder: false,
        hasMoreNewer: false,
        activeCount: 0,
        attentionCount: 0,
        unreadCount: 0,
      },
    }))
    const getSessionSettings = vi.fn<DesktopBridge['getSessionSettings']>(async () => ({
      ok: false as const,
      error: { code: 'CONFLICT' as const, message: 'Settings not needed for preview routing test' },
    }))
    Object.assign(window.pact, {
      listSideChats,
      getSessionSettings,
      onNativePresenceChanged: () => () => undefined,
    })

    const selectedSessionIdRef = { current: mainId }
    const userSelectionEpochRef = { current: 1 }
    const inspectorNavigationEpochRef = { current: 1 }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal workspace stub for side-chat preview target routing test.
    const stubSessionWorkspace = {} as unknown as SessionWorkspaceFlow

    const { result, rerender } = renderHook(
      ({
        sideChatVisible,
        previewActive,
      }: {
        sideChatVisible: boolean
        previewActive: boolean
      }) => {
        const mainConversation = useConversation(mainId, f.notice, true)
        return useSideChatFlow({
          selectedSessionIdRef,
          selectedMainSession: mainSession,
          mainParentSessionId: mainId,
          sideChatVisible,
          previewActive,
          sideChatsListVisible: false,
          mainConversation,
          sessionSettingsOpen: false,
          ensureSessionInterest: async () => true,
          sideChatsOpen: true,
          setSideChatsOpen: noop,
          activeSideChatId: sideChatB,
          setActiveSideChatId: noop,
          previewBackToSideChatId: sideChatA,
          setPreviewBackToSideChatId: noop,
          sessionWorkspace: stubSessionWorkspace,
          userSelectionEpochRef,
          inspectorNavigationEpochRef,
          showWarning: f.notice,
          showError: noop,
          showToast: noop,
          onClearPanelsForSideChat: noop,
          onSelectParentSession: noop,
        })
      },
      {
        initialProps: { sideChatVisible: false, previewActive: true },
        wrapper: f.wrapper,
      },
    )

    // When file preview for A is visible (sideChatVisible=false, previewActive=true),
    // subscription & conversation projection must bind to A, not B.
    expect(result.current.subscribedSideChatId).toBe(sideChatA)
    await waitFor(() => expect(result.current.conversation.snapshot?.sessionId).toBe(sideChatA))

    // Switching back to the Side Chats tab (sideChatVisible=true) binds to activeSideChatId B.
    rerender({ sideChatVisible: true, previewActive: false })
    expect(result.current.subscribedSideChatId).toBe(sideChatB)
    await waitFor(() => expect(result.current.conversation.snapshot?.sessionId).toBe(sideChatB))
  })

  it('M1: ConversationCommentsSyncOwner stops retrying on remote connection_lost (no spin loop) and recovers cleanly on reconnect', async () => {
    const sid = randomUUID()
    const msgId = randomUUID()
    let failCommentSync = false
    let commentsRev = 1
    let patchListener: ((patch: ConversationPatch) => void) | undefined

    const initialPage = page(sid, 1)
    initialPage.header.commentsRevision = 1
    initialPage.messages = [
      {
        kind: 'complete',
        hasComments: true,
        message: {
          id: msgId,
          sessionId: sid,
          role: 'assistant',
          agentId: 'codex',
          content: 'Anchored reply',
          contentRevision: 0,
          state: 'complete',
          sequence: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      },
    ]

    const draftsCalls: number[] = []
    const commentsCalls: number[] = []
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async (input) => {
      if (input.scope === 'drafts') {
        draftsCalls.push(commentsRev)
        if (failCommentSync) {
          return {
            ok: false as const,
            error: {
              code: 'RUNTIME_UNAVAILABLE' as const,
              remoteFailure: 'connection_lost' as const,
              message: 'Remote host disconnected.',
            },
          }
        }
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation, sequence: commentsRev },
            commentsRevision: commentsRev,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope === 'comments') {
        commentsCalls.push(commentsRev)
        if (failCommentSync) {
          return {
            ok: false as const,
            error: {
              code: 'RUNTIME_UNAVAILABLE' as const,
              remoteFailure: 'connection_lost' as const,
              message: 'Remote host disconnected.',
            },
          }
        }
        return {
          ok: true,
          value: {
            scope: 'comments',
            sessionId: sid,
            observation: { incarnation, sequence: commentsRev },
            commentsRevision: commentsRev,
            comments: [],
            hasMore: false,
          },
        }
      }
      return { ok: true, value: initialPage }
    })
    const setConversationInterest = vi.fn<DesktopBridge['setConversationInterest']>(async () => ({
      ok: true as const,
      value: { ready: true as const },
    }))
    vi.stubGlobal('pact', {
      getConversation,
      setConversationInterest,
      onConversationChanged: vi.fn<DesktopBridge['onConversationChanged']>((listener) => {
        patchListener = listener
        return () => {
          patchListener = undefined
        }
      }),
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const hook = renderHook(
      ({ recoveryGeneration }) => {
        const interest = useActiveSessionInterest([sid], true, recoveryGeneration)
        const conv = useConversation(sid, noop, true, noop, noop, {
          disableAutoInterest: true,
          ensureSessionInterest: interest.ensureSessionInterest,
          getInterestFailureCode: interest.getInterestFailureCode,
          getInterestFailure: interest.getInterestFailure,
        })
        return { interest, conv }
      },
      { initialProps: { recoveryGeneration: 0 }, wrapper },
    )

    // 1. Healthy initial load populates visibleWindow and hydrates initial drafts/comments at rev 1.
    await waitFor(() => expect(hook.result.current.conv.history.window?.view.sessionId).toBe(sid))
    await waitFor(() => expect(draftsCalls.length).toBeGreaterThanOrEqual(1))
    await waitFor(() => expect(commentsCalls.length).toBeGreaterThanOrEqual(1))

    // 2. Simulate remote disconnect before rev 2 arrives; ConversationCommentsSyncOwner must attempt
    // sync, enter remoteConnectionPending, avoid flashing draftError/commentError, and stop spinning.
    failCommentSync = true
    commentsRev = 2
    const draftsBeforeDisconnect = draftsCalls.length
    const commentsBeforeDisconnect = commentsCalls.length
    act(() => {
      patchListener?.({
        version: 'conversation-patch-v1',
        sessionId: sid,
        observation: { incarnation, sequence: 2 },
        session: initialPage.header.session,
        resync: { messages: false, drafts: true, activityRunIds: [] },
        messages: [
          {
            mode: 'replace',
            text: 'Second anchored reply',
            hasComments: true,
            message: {
              id: randomUUID(),
              sessionId: sid,
              role: 'assistant',
              agentId: 'codex',
              contentRevision: 0,
              state: 'complete',
              sequence: 2,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          },
        ],
        runs: [],
        activities: [],
        activityStates: [],
        nativeContexts: [],
      })
    })
    await waitFor(() => expect(draftsCalls.length).toBeGreaterThan(draftsBeforeDisconnect))
    await waitFor(() => expect(commentsCalls.length).toBeGreaterThan(commentsBeforeDisconnect))
    const draftsAfterDisconnect = draftsCalls.length
    const commentsAfterDisconnect = commentsCalls.length
    await new Promise((r) => setTimeout(r, 80))
    expect(draftsCalls.length).toBe(draftsAfterDisconnect)
    expect(commentsCalls.length).toBe(commentsAfterDisconnect)
    expect(hook.result.current.conv.history.draftError).toBe(false)
    expect(hook.result.current.conv.history.window?.commentError).toBeUndefined()

    // 3. Reconnect recovery clears pending flags and cleanly rehydrates both drafts & comments!
    failCommentSync = false
    hook.rerender({ recoveryGeneration: 1 })
    act(() => hook.result.current.conv.history.recoverAfterRemoteReconnect?.())
    await waitFor(() => expect(draftsCalls.length).toBeGreaterThan(draftsAfterDisconnect))
    await waitFor(() => expect(commentsCalls.length).toBeGreaterThan(commentsAfterDisconnect))
    await waitFor(() => expect(hook.result.current.conv.history.draftsLoading).toBe(false))
    expect(hook.result.current.conv.history.draftError).toBe(false)
    expect(hook.result.current.conv.history.window?.commentError).toBeUndefined()
  })
})
