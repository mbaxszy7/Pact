import { describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationGetInput,
  ConversationPage,
  ConversationPatch,
  RpcResult,
} from '@pact/contracts'

import { CONVERSATION_WINDOW_MESSAGES, defaultBuiltInSessionAdvisorRole } from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import { formatLocalizedError } from '../../rpc-result'
import { INITIAL_SYNC_TIMEOUT_MS, uploadLargeConversationInput } from './conversation-draft-helpers'
import {
  ConversationProjectionController,
  type ConversationReadTransport,
} from './conversation-projection-controller'

const timestamp = new Date().toISOString()

function createSession(sessionId: string) {
  return {
    id: sessionId,
    title: 'Session',
    titleSource: 'local' as const,
    status: 'idle' as const,
    activity: { state: 'idle' as const },
    hasUnread: false,
    updatedAt: timestamp,
  }
}

function createRun(
  sessionId: string,
  runId: string,
  userMessageId: string,
  status: AgentRun['status'],
): AgentRun {
  return {
    contextMode: 'incremental_handoff',
    id: runId,
    sessionId,
    userMessageId,
    agentId: 'codex',
    status,
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function createMessagePage(
  sessionId: string,
  incarnation: string,
  sequence: number,
  options?: {
    messages?: Extract<ConversationPage, { scope: 'messages' }>['messages']
    runs?: AgentRun[]
    latestRun?: AgentRun
    hasOlder?: boolean
    hasNewer?: boolean
    sourceMessageId?: string
  },
): Extract<ConversationPage, { scope: 'messages' }> {
  return {
    scope: 'messages',
    sessionId,
    observation: { incarnation, sequence },
    header: {
      session: createSession(sessionId),
      commentsRevision: 0,
      ...(options?.latestRun ? { latestRun: options.latestRun } : {}),
    },
    messages: options?.messages ?? [],
    runs: options?.runs ?? [],
    hasOlder: options?.hasOlder ?? false,
    hasNewer: options?.hasNewer ?? false,
    ...(options?.sourceMessageId ? { sourceMessageId: options.sourceMessageId } : {}),
  }
}

function createHarness() {
  const listeners = new Set<(patch: ConversationPatch) => void>()
  const getConversation = vi.fn<ConversationReadTransport['getConversation']>()
  const setConversationInterest = vi
    .fn<ConversationReadTransport['setConversationInterest']>()
    .mockResolvedValue({ ok: true, value: { ready: true } })
  const transport: ConversationReadTransport = {
    getConversation,
    setConversationInterest,
    onConversationChanged: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const onNotice = vi.fn<(message: string) => void>()
  const onErrorNotice = vi.fn<(message: string) => void>()
  const emit = (patch: ConversationPatch): void => {
    for (const listener of listeners) listener(patch)
  }
  return { transport, getConversation, setConversationInterest, onNotice, onErrorNotice, emit }
}

describe('ConversationProjectionController (pure TS state machine)', () => {
  it('replays early patches received during initial read and flags gap recovery on buffer overflow', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const deferred = Promise.withResolvers<RpcResult<ConversationPage>>()

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') return deferred.promise
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()

    const loading = controller.loadInitial()
    await vi.waitFor(() => expect(h.getConversation).toHaveBeenCalledTimes(1))

    // Patch seq=2 arrives BEFORE initial page seq=1 resolves.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 2 },
      session: createSession(sessionId),
      messages: [
        {
          mode: 'replace',
          text: 'Early patch final body',
          hasComments: false,
          message: {
            id: msgId,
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
    })

    deferred.resolve({ ok: true, value: createMessagePage(sessionId, incarnation, 1) })
    await loading

    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe(
      'Early patch final body',
    )
    expect(controller.getSnapshot().gapRecoveryPending).toBe(false)
    controller.dispose()
  })

  it('applies authoritative Run headers immediately on sequence gap while marking bodies for resync', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const userMsgId = crypto.randomUUID()
    const assistantMsgId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const runningRun = createRun(sessionId, runId, userMsgId, 'running')
    const completedRun = createRun(sessionId, runId, userMsgId, 'completed')

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            latestRun: runningRun,
            runs: [runningRun],
            messages: [
              {
                kind: 'complete',
                message: {
                  id: assistantMsgId,
                  sessionId,
                  runId,
                  role: 'assistant',
                  agentId: 'codex',
                  content: 'Partial stream',
                  contentRevision: 0,
                  state: 'streaming',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (input.scope === 'activities') {
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId,
            runId,
            observation: { incarnation, sequence: 1 },
            activities: [],
            truncated: false,
          },
        }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()
    expect(controller.getSnapshot().window?.view.runs[0]?.status).toBe('running')

    // Sequence gap (1 -> 5): Run completed header MUST apply immediately instead of staying stuck in Working.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 5 },
      session: createSession(sessionId),
      latestRunId: runId,
      runs: [completedRun],
      messages: [
        {
          mode: 'append',
          previousRevision: 0,
          text: ' missed chunk',
          hasComments: false,
          message: {
            id: assistantMsgId,
            sessionId,
            runId,
            role: 'assistant',
            agentId: 'codex',
            contentRevision: 2,
            state: 'complete',
            sequence: 1,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      ],
      activities: [],
      activityStates: [],
    })

    const snap = controller.getSnapshot()
    expect(snap.window?.view.runs.find((r) => r.id === runId)?.status).toBe('completed')
    expect(snap.window?.bodyResyncObservation).toBe(5)
    expect(snap.window?.messageMeta[assistantMsgId]?.bodyResync).toBe(true)
    expect(snap.window?.view.messages[0]?.content).toBe('Partial stream')
    expect(snap.gapRecoveryPending).toBe(true)
    expect(snap.historyResyncToken).toBe(1)
    controller.dispose()
  })

  it('distinguishes ordinary reading anchor fallback from historicalSource Comment jump and enforces 3-attempt CONFLICT cap', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const missingCommentTarget = crypto.randomUUID()

    let mode: 'initial' | 'missing_ordinary' | 'missing_comment' | 'conflict_loop' = 'initial'
    const messageCalls: Extract<ConversationGetInput, { scope: 'messages' }>[] = []

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope !== 'messages') {
        return { ok: false, error: { code: 'VALIDATION', message: 'Unused' } }
      }
      messageCalls.push(input)
      if (mode === 'initial') {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: msgId,
                  sessionId,
                  role: 'user',
                  content: 'Anchor',
                  contentRevision: 0,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (mode === 'missing_comment') {
        return { ok: false, error: { code: 'VALIDATION', message: 'Comment source unavailable' } }
      }
      if (mode === 'missing_ordinary') {
        if (input.aroundMessageId) {
          return { ok: false, error: { code: 'VALIDATION', message: 'Anchor removed' } }
        }
        return { ok: true, value: createMessagePage(sessionId, incarnation, 2) }
      }
      // conflict_loop: every unfenced around page still carries a concurrent resync trigger.
      if (input.incarnation) {
        return { ok: false, error: { code: 'CONFLICT', message: 'Incarnation changed' } }
      }
      h.emit({
        version: 'conversation-patch-v1',
        sessionId,
        observation: { incarnation, sequence: 10 + messageCalls.length },
        session: createSession(sessionId),
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
        resync: { messages: true, drafts: false, activityRunIds: [] },
      })
      return { ok: true, value: createMessagePage(sessionId, incarnation, 3) }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    // 1) Comment jump (historicalSource = true) MUST NOT silently fall back to latest.
    mode = 'missing_comment'
    messageCalls.length = 0
    await controller.ensureMessage(missingCommentTarget)
    expect(messageCalls).toHaveLength(1)
    expect(messageCalls[0]?.aroundMessageId).toBe(missingCommentTarget)
    expect(messageCalls[0]?.includeHistoricalSource).toBe(true)
    expect(controller.getSnapshot().pageError).toBe('Comment source unavailable')
    expect(controller.getSnapshot().readingPositionLost).toBe(false)

    // 2) Ordinary reading recovery (historicalSource = false) falls back once to latest.
    mode = 'missing_ordinary'
    messageCalls.length = 0
    await controller.loadHistory('around', missingCommentTarget, false)
    expect(messageCalls.map((call) => call.aroundMessageId)).toEqual([
      missingCommentTarget,
      undefined,
    ])
    expect(controller.getSnapshot().readingPositionLost).toBe(true)
    expect(controller.getSnapshot().pageError).toBeUndefined()

    // 3) Continuous invalidation under CONFLICT terminates after exactly 3 attempts.
    mode = 'conflict_loop'
    messageCalls.length = 0
    await controller.loadHistory('latest')
    // Each of the 3 attempts issues 1 fenced (CONFLICT) + 1 unfenced recovery read = 6 calls max.
    expect(messageCalls).toHaveLength(6)
    expect(controller.getSnapshot().pageError).toBe('Conversation is changing. Try again.')
    controller.dispose()
  })

  it('passes explicit sessionId to ensureSessionInterest before reading and resets cleanly on session switch', async () => {
    const h = createHarness()
    const mainId = crypto.randomUUID()
    const sideChatId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const interestCalls: string[] = []
    const callOrder: string[] = []

    const ensureSessionInterest = vi.fn<(id: string) => Promise<boolean>>(async (id) => {
      interestCalls.push(id)
      callOrder.push(`interest:${id}`)
      return true
    })
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        callOrder.push(`read:${input.sessionId}`)
        return { ok: true, value: createMessagePage(input.sessionId, incarnation, 1) }
      }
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
    })

    const controller = new ConversationProjectionController({
      sessionId: mainId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      ensureSessionInterest,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    controller.selectSession(sideChatId)
    expect(controller.getSnapshot().window).toBeUndefined()
    await controller.loadInitial()

    expect(interestCalls).toEqual([mainId, sideChatId])
    expect(callOrder).toEqual([
      `interest:${mainId}`,
      `read:${mainId}`,
      `interest:${sideChatId}`,
      `read:${sideChatId}`,
    ])
    expect(h.setConversationInterest).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('rejects a stale incarnation A initial page after CONFLICT recovery installs incarnation B', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    const msgA = crypto.randomUUID()
    const msgB = crypto.randomUUID()
    const onWindowCommitted = vi.fn<() => void>()

    let phase: 'boot' | 'stale_refresh' | 'conflict_recovery' = 'boot'
    const staleDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation: phase === 'conflict_recovery' ? incB : incA, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (phase === 'boot') {
        return {
          ok: true,
          value: createMessagePage(sessionId, incA, 1, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: msgA,
                  sessionId,
                  role: 'assistant',
                  agentId: 'codex',
                  content: 'Incarnation A body',
                  contentRevision: 0,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (phase === 'stale_refresh') return staleDeferred.promise
      if (input.scope === 'messages' && input.incarnation) {
        return { ok: false, error: { code: 'CONFLICT', message: 'Incarnation changed' } }
      }
      return {
        ok: true,
        value: createMessagePage(sessionId, incB, 1, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: msgB,
                sessionId,
                role: 'assistant',
                agentId: 'codex',
                content: 'Incarnation B body',
                contentRevision: 0,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        }),
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      onWindowCommitted,
      transport: h.transport,
    })
    await controller.loadInitial()
    expect(controller.getSnapshot().window?.view.observation.incarnation).toBe(incA)

    // Start an initial refresh while on incA, resolve it with incA, then recover to incB BEFORE applying the stale page.
    phase = 'stale_refresh'
    const refreshPromise = controller.executeInitialRead()
    staleDeferred.resolve({ ok: true, value: createMessagePage(sessionId, incA, 2) })
    const stalePageA = await refreshPromise

    phase = 'conflict_recovery'
    await controller.loadHistory('latest')
    expect(controller.getSnapshot().window?.view.observation.incarnation).toBe(incB)
    const commitsAfterB = onWindowCommitted.mock.calls.length

    // Late installation of incA page MUST be dropped without rolling back incB or firing onWindowCommitted.
    controller.applyInitialPage(stalePageA, Date.now() + 10)
    expect(controller.getSnapshot().window?.view.observation.incarnation).toBe(incB)
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe('Incarnation B body')
    expect(onWindowCommitted).toHaveBeenCalledTimes(commitsAfterB)
    controller.dispose()
  })

  it('keeps pinned historicalSource Comment targets during initial resume failure without falling back to latest', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const sourceMsgId = crypto.randomUUID()
    let failResume = false
    const messageCalls: Extract<ConversationGetInput, { scope: 'messages' }>[] = []

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope !== 'messages') {
        return { ok: false, error: { code: 'VALIDATION', message: 'Unused' } }
      }
      messageCalls.push(input)
      if (failResume) {
        return { ok: false, error: { code: 'TIMEOUT', message: 'Temporary read timeout' } }
      }
      return {
        ok: true,
        value: {
          ...createMessagePage(sessionId, incarnation, 1, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: sourceMsgId,
                  sessionId,
                  role: 'assistant',
                  agentId: 'codex',
                  content: 'Pinned Comment source',
                  contentRevision: 0,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
          sourceMessageId: sourceMsgId,
        },
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    await controller.loadInitial()
    await controller.ensureMessage(sourceMsgId)
    controller.protectReading(sourceMsgId)

    failResume = true
    messageCalls.length = 0
    await expect(controller.executeInitialRead()).rejects.toThrow('Temporary read timeout')
    // Must NOT fall back to latest without aroundMessageId.
    expect(messageCalls).toHaveLength(1)
    expect(messageCalls[0]?.aroundMessageId).toBe(sourceMsgId)
    expect(messageCalls[0]?.includeHistoricalSource).toBe(true)
    expect(controller.getSnapshot().readingPositionLost).toBe(false)
    controller.dispose()
  })

  it('reloads sent comments after around window replacement, handles draft deadline errors, caps early patches at 1 MiB, does not reset gap budget, marks read on preview->detail, and settles timers on dispose', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const commentId = crypto.randomUUID()

    let nowMs = 1_000_000
    let commentReads = 0
    let draftShouldTimeout = false
    const markSessionRead = vi
      .fn<NonNullable<ConversationReadTransport['markSessionRead']>>()
      .mockResolvedValue({
        ok: true,
        value: {
          kind: 'change',
          revision: 1,
          session: {
            ...createSession(sessionId),
            projectId: crypto.randomUUID(),
            settingsRevision: 1,
            createdAt: timestamp,
            settings: {
              lead: { agentId: 'codex', model: null, effort: null },
              roles: [defaultBuiltInSessionAdvisorRole('claude')],
            },
          },
        },
      })

    const transport: ConversationReadTransport = {
      ...h.transport,
      markSessionRead,
    }

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        if (draftShouldTimeout) nowMs += 15_000
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope === 'comments') {
        commentReads += 1
        return {
          ok: true,
          value: {
            scope: 'comments',
            sessionId,
            observation: { incarnation, sequence: 1 },
            comments: [
              {
                id: commentId,
                sessionId,
                status: 'sent',
                sentWithMessageId: msgId,
                position: 1,
                body: 'Anchored note',
                anchor: {
                  type: 'message' as const,
                  messageId: msgId,
                  contentHash: 'a'.repeat(64),
                  textBasis: 'markdown-visible-v2' as const,
                  quote: 'Anchor',
                  startOffset: 0,
                  endOffset: 6,
                },
                createdAt: timestamp,
                updatedAt: timestamp,
              },
            ],
            hasMore: false,
          },
        }
      }
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 1, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: msgId,
                sessionId,
                role: 'assistant',
                agentId: 'codex',
                content: 'Anchor reply',
                contentRevision: 0,
                state: 'complete',
                sequence: 7,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: true,
            },
          ],
        }),
      }
    })

    // 1) Start in preview mode (visible: false, projectionActive: true) -> zero markSessionRead.
    const controller = new ConversationProjectionController({
      sessionId,
      visible: false,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport,
      now: () => nowMs,
    })
    controller.startListening()

    // Early-patch 1 MiB cumulative budget: 2 x ~40 KiB (~80 KiB) stays buffered without overflow,
    // while 28 x ~40 KiB (~1.1 MiB) crosses the 1 MiB cap and triggers overflow resync.
    const delayed = Promise.withResolvers<RpcResult<ConversationPage>>()
    h.getConversation.mockImplementationOnce(() => delayed.promise)
    const initial = controller.loadInitial()
    await vi.waitFor(() => expect(h.getConversation).toHaveBeenCalledTimes(1))
    const makeBigPatch = (seq: number): ConversationPatch => ({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: seq },
      session: createSession(sessionId),
      messages: [
        {
          mode: 'replace',
          text: 'a'.repeat(16_000),
          hasComments: false,
          message: {
            id: crypto.randomUUID(),
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            contentRevision: 0,
            state: 'streaming',
            sequence: seq,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
        {
          mode: 'replace',
          text: 'b'.repeat(16_000),
          hasComments: false,
          message: {
            id: crypto.randomUUID(),
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            contentRevision: 0,
            state: 'streaming',
            sequence: seq + 10,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
        {
          mode: 'replace',
          text: 'c'.repeat(8_000),
          hasComments: false,
          message: {
            id: crypto.randomUUID(),
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            contentRevision: 0,
            state: 'streaming',
            sequence: seq + 20,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })
    for (let seq = 2; seq <= 29; seq += 1) {
      h.emit(makeBigPatch(seq))
    }
    delayed.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 1, {
        messages: [
          {
            kind: 'complete',
            message: {
              id: msgId,
              sessionId,
              role: 'assistant',
              agentId: 'codex',
              content: 'Anchor reply',
              contentRevision: 0,
              state: 'complete',
              sequence: 7,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            hasComments: true,
          },
        ],
      }),
    })
    await initial
    expect(controller.getSnapshot().gapRecoveryPending).toBe(true)
    expect(markSessionRead).not.toHaveBeenCalled()

    // 2) Entering visible detail marks sequence 7 read ONCE and loads sent comments.
    controller.setVisibility(true, true)
    await vi.waitFor(() => expect(markSessionRead).toHaveBeenCalledTimes(1))
    expect(markSessionRead).toHaveBeenCalledWith({ sessionId, throughSequence: 7 })
    await vi.waitFor(() => expect(commentReads).toBe(1))
    expect(controller.getSnapshot().window?.loadedCommentMessageIds[msgId]).toBe(true)

    // 3) Window replacement via recoverLatest clears loaded comments and MUST reload them cleanly.
    await controller.recoverLatest()
    await vi.waitFor(() => expect(commentReads).toBe(2))
    expect(controller.getSnapshot().window?.loadedCommentMessageIds[msgId]).toBe(true)
    expect(controller.getSnapshot().loadingCommentsFor).toBeUndefined()

    // 4) Draft read crossing 10s deadline surfaces actionable draftError instead of hanging silently.
    draftShouldTimeout = true
    controller.retryDrafts()
    await vi.waitFor(() => expect(controller.getSnapshot().draftError).toBe(true))
    draftShouldTimeout = false

    // 5) Gap recovery exhaustion does NOT bump historyResyncToken during active or exhausted recovery.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 10 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    const tokenBeforeExhaust = controller.getSnapshot().historyResyncToken
    let resyncSeq = 11
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        h.emit({
          version: 'conversation-patch-v1',
          sessionId,
          observation: { incarnation, sequence: resyncSeq++ },
          session: createSession(sessionId),
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
          resync: { messages: true, drafts: false, activityRunIds: [] },
        })
        return { ok: true, value: createMessagePage(sessionId, incarnation, 1) }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })
    await controller.recoverFromGap(msgId)
    expect(controller.getSnapshot().pageError).toBe('Conversation is changing. Try again.')
    expect(controller.getSnapshot().historyResyncToken).toBe(tokenBeforeExhaust)

    // 6) dispose() cancels an in-flight initial read without external AbortSignal and clears snapshot.
    const stuckAck = Promise.withResolvers<RpcResult<{ ready: true }>>()
    h.setConversationInterest.mockReturnValueOnce(stuckAck.promise)
    const pendingInitial = controller.loadInitial()
    controller.dispose()
    await expect(pendingInitial).rejects.toThrow('Conversation read cancelled.')
    expect(controller.getSnapshot().window).toBeUndefined()
    expect(controller.getWindow()).toBeUndefined()
  })

  it('keeps draftsReadyRevision uncertified on single upsert before baseline loads and displays comments on retryComments', async () => {
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const h = createHarness()
    const draftsGate = Promise.withResolvers<RpcResult<ConversationPage>>()
    let commentAttempts = 0
    const sentCommentId = crypto.randomUUID()
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        const base = createMessagePage(sessionId, incarnation, 2, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: msgId,
                sessionId,
                role: 'user',
                content: 'with comment',
                contentRevision: 1,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: true,
            },
          ],
        })
        return {
          ok: true,
          value: {
            ...base,
            header: {
              ...base.header,
              commentsRevision: 1,
            },
          },
        }
      }
      if (input.scope === 'drafts') {
        if (input.expectedRevision === 1) return await draftsGate.promise
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 3 },
            commentsRevision: 2,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope === 'comments') {
        commentAttempts += 1
        if (commentAttempts === 1) {
          return { ok: false, error: { code: 'TIMEOUT', message: 'Comments timed out' } }
        }
        return {
          ok: true,
          value: {
            scope: 'comments',
            sessionId,
            observation: { incarnation, sequence: 3 },
            comments: [
              {
                id: sentCommentId,
                sessionId,
                body: 'Recovered comment',
                position: 1,
                status: 'sent',
                sentWithMessageId: msgId,
                anchor: {
                  type: 'message',
                  messageId: msgId,
                  contentHash: 'a'.repeat(64),
                  textBasis: 'markdown-visible-v2',
                  quote: 'with',
                  startOffset: 0,
                  endOffset: 4,
                },
                createdAt: timestamp,
                updatedAt: timestamp,
              },
            ],
            hasMore: false,
          },
        }
      }
      return { ok: false, error: { code: 'VALIDATION', message: 'unexpected scope' } }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()
    expect(controller.getSnapshot().draftsReadyRevision).toBeUndefined()

    // Single upsert patch bumps commentsRevision to 2 BEFORE baseline revision 1 finished loading.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 3 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      comments: {
        revision: 2,
        upserts: [
          {
            id: crypto.randomUUID(),
            sessionId,
            body: 'B only',
            position: 2,
            status: 'draft',
            anchor: {
              type: 'message',
              messageId: msgId,
              contentHash: 'a'.repeat(64),
              textBasis: 'markdown-visible-v2',
              quote: 'with',
              startOffset: 0,
              endOffset: 4,
            },
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        ],
        removedIds: [],
      },
    })
    // Baseline was never loaded, so draftsReadyRevision MUST NOT jump to 2 immediately;
    // it only certifies once the authoritative drafts fetch for revision 2 completes.
    await vi.waitFor(() => expect(controller.getSnapshot().draftsReadyRevision).toBe(2))
    draftsGate.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'cancelled rev 1' } })

    // First sent-comment batch failed; clicking retryComments MUST increment token BEFORE reading
    // so the retried read is not self-cancelled and displays the returned comment in one read.
    await vi.waitFor(() =>
      expect(controller.getSnapshot().window?.commentError).toBe('Comments timed out'),
    )
    controller.retryComments()
    await vi.waitFor(() =>
      expect(controller.getSnapshot().window?.sentCommentsByMessage[msgId]).toHaveLength(1),
    )
    expect(commentAttempts).toBe(2)
    expect(controller.getSnapshot().window?.commentError).toBeUndefined()
    controller.dispose()
  })

  it('expires early-patch buffer after INITIAL_SYNC_TIMEOUT_MS on applyInitialPage, prevents 4th gap attempt across Steer view cut, avoids duplicate catalog replay, and auto-selects latest merged run', async () => {
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const runAId = crypto.randomUUID()
    const runBId = crypto.randomUUID()
    const triggerMsgId = crypto.randomUUID()
    let clock = 10_000
    const h = createHarness()
    const catalogPatches = vi.fn<(session: ConversationPatch['session']) => void>()
    const markSessionRead = vi.fn<NonNullable<ConversationReadTransport['markSessionRead']>>(
      async () => ({
        ok: true,
        value: {
          kind: 'change',
          revision: 1,
          session: {
            ...createSession(sessionId),
            hasUnread: false,
            projectId: crypto.randomUUID(),
            settingsRevision: 1,
            createdAt: timestamp,
            settings: {
              lead: { agentId: 'codex', model: null, effort: null },
              roles: [defaultBuiltInSessionAdvisorRole('claude')],
            },
          },
        },
      }),
    )
    const activityLoads: string[] = []
    h.transport.markSessionRead = markSessionRead

    // Part A: early complete patch + markSessionRead settles BEFORE applyInitialPage;
    // buffered patch also advances latestRun from Run A to Run B.
    const initialGate = Promise.withResolvers<RpcResult<ConversationPage>>()
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') return await initialGate.promise
      if (input.scope === 'activities') {
        activityLoads.push(input.runId)
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId,
            runId: input.runId,
            observation: { incarnation, sequence: 3 },
            activities: [],
            truncated: false,
          },
        }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 3 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      onCatalogSessionPatch: catalogPatches,
      transport: h.transport,
      now: () => clock,
    })
    controller.startListening()

    const initialPromise = controller.executeInitialRead()
    await vi.waitFor(() => expect(h.getConversation).toHaveBeenCalledTimes(1))

    // Early patch arrives while initial page is in flight: complete assistant seq 3 + new running Run B.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 3 },
      session: { ...createSession(sessionId), hasUnread: true },
      messages: [
        {
          mode: 'replace',
          text: 'done',
          message: {
            id: crypto.randomUUID(),
            sessionId,
            role: 'assistant',
            agentId: 'codex',
            runId: runBId,
            contentRevision: 1,
            state: 'complete',
            sequence: 3,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          hasComments: false,
        },
      ],
      runs: [createRun(sessionId, runBId, triggerMsgId, 'running')],
      latestRunId: runBId,
      activities: [],
      activityStates: [],
    })
    // Wait for markSessionRead from the early patch to confirm hasUnread=false.
    await vi.waitFor(() => expect(markSessionRead).toHaveBeenCalledTimes(1))
    expect(catalogPatches).toHaveBeenCalledTimes(1)

    // Initial page header still pointed to older Run A; applyInitialPage replays buffered patch
    // without re-firing catalogPatches and auto-selects Run B from the final merged window.
    const basePageA = createMessagePage(sessionId, incarnation, 2, {
      latestRun: createRun(sessionId, runAId, triggerMsgId, 'running'),
    })
    const pageA: Extract<ConversationPage, { scope: 'messages' }> = {
      ...basePageA,
      header: {
        ...basePageA.header,
        latestCompleteAssistantSequence: 2,
      },
    }
    initialGate.resolve({ ok: true, value: pageA })
    const resolvedPage = await initialPromise
    controller.applyInitialPage(resolvedPage, clock)

    // External catalog patch was NOT replayed a second time, and window reconciled hasUnread=false.
    expect(catalogPatches).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().window?.view.session.hasUnread).toBe(false)
    await vi.waitFor(() => expect(activityLoads).toEqual([runBId]))

    // Part B: 3rd gap-recovery attempt interrupted by first Steer cut MUST NOT launch a 4th attempt.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 10 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    let messageReads = 0
    let seq = 11
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        messageReads += 1
        if (messageReads < 3) {
          h.emit({
            version: 'conversation-patch-v1',
            sessionId,
            observation: { incarnation, sequence: seq++ },
            session: createSession(sessionId),
            messages: [],
            runs: [],
            activities: [],
            activityStates: [],
            resync: { messages: true, drafts: false, activityRunIds: [] },
          })
        } else {
          // On attempt 3, inject a live unsettled Steer cut that bumps snapshotViewGeneration.
          h.emit({
            version: 'conversation-patch-v1',
            sessionId,
            observation: { incarnation, sequence: seq++ },
            session: createSession(sessionId),
            messages: [],
            runs: [
              {
                ...createRun(sessionId, crypto.randomUUID(), triggerMsgId, 'running'),
                steerSummary: {
                  settled: false,
                  lastInputMessageId: crypto.randomUUID(),
                  lastInputSequence: 12,
                  activeSegmentOrdinal: 1,
                  hasActiveSegmentBody: false,
                },
              },
            ],
            activities: [],
            activityStates: [],
          })
        }
        return { ok: true, value: createMessagePage(sessionId, incarnation, 1) }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })
    await controller.recoverFromGap(crypto.randomUUID())
    await vi.waitFor(() =>
      expect(controller.getSnapshot().pageError).toBe('Conversation is changing. Try again.'),
    )
    expect(messageReads).toBe(3)

    // Part C: delaying applyInitialPage beyond INITIAL_SYNC_TIMEOUT_MS discards expired early buffer and triggers resync.
    const session2 = crypto.randomUUID()
    const inc2 = crypto.randomUUID()
    controller.selectSession(session2)
    h.getConversation.mockResolvedValueOnce({
      ok: true,
      value: createMessagePage(session2, inc2, 1),
    })
    const latePage = await controller.executeInitialRead()
    const bufferedMsgId = crypto.randomUUID()
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: session2,
      observation: { incarnation: inc2, sequence: 2 },
      session: createSession(session2),
      messages: [
        {
          mode: 'replace',
          text: 'expired early patch',
          message: {
            id: bufferedMsgId,
            sessionId: session2,
            role: 'assistant',
            contentRevision: 1,
            state: 'complete',
            sequence: 2,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          hasComments: false,
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })
    clock += INITIAL_SYNC_TIMEOUT_MS + 1_000
    controller.applyInitialPage(latePage, clock)
    expect(controller.getSnapshot().gapRecoveryPending).toBe(true)
    expect(controller.getSnapshot().window?.view.messages.some((m) => m.id === bufferedMsgId)).toBe(
      false,
    )
    controller.dispose()
  })

  it('preserves existing run workspaceChanges when a resync patch omits workspaceChanges and handles aborted large upload teardown safely', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const userMsgId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const projectId = crypto.randomUUID()
    const workspaceChanges = {
      id: crypto.randomUUID(),
      runId,
      sessionId,
      projectId,
      agentId: 'codex' as const,
      state: 'ready' as const,
      revision: 1,
      preCheckpointId: crypto.randomUUID(),
      postCheckpointId: crypto.randomUUID(),
      fileCount: 3,
      undoableFileCount: 3,
      additions: 12,
      deletions: 4,
      countsAvailable: true,
      undoUnavailableReason: null,
      effectsUncertain: false,
      createdAt: timestamp,
      finalizedAt: timestamp,
    }
    const runWithChanges: AgentRun = {
      ...createRun(sessionId, runId, userMsgId, 'completed'),
      workspaceChanges,
    }

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            latestRun: runWithChanges,
            runs: [runWithChanges],
          }),
        }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId,
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    // Emit a resync patch whose run summary stripped workspaceChanges due to 64 KiB budget pressure.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 2 },
      session: createSession(sessionId),
      messages: [],
      runs: [createRun(sessionId, runId, userMsgId, 'completed')],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })

    expect(controller.getSnapshot().window?.view.runs[0]?.workspaceChanges).toEqual(
      workspaceChanges,
    )
    controller.dispose()

    // Regression: a send patch carrying comments.revision = N+1 AND resync.drafts = true MUST
    // commit the new commentsRevision before syncing drafts, avoiding a stale expectedRevision=N CONFLICT.
    const sendDraftsHarness = createHarness()
    const sendSessionId = crypto.randomUUID()
    const sendIncarnation = crypto.randomUUID()
    const draftReadRevisions: Array<number | undefined> = []
    sendDraftsHarness.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: createMessagePage(sendSessionId, sendIncarnation, 1),
        }
      }
      if (input.scope === 'drafts') {
        draftReadRevisions.push(input.expectedRevision)
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sendSessionId,
            observation: { incarnation: sendIncarnation, sequence: 2 },
            commentsRevision: input.expectedRevision ?? 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      throw new Error(`Unexpected scope ${input.scope}`)
    })
    const sendController = new ConversationProjectionController({
      sessionId: sendSessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: sendDraftsHarness.onNotice,
      onErrorNotice: sendDraftsHarness.onErrorNotice,
      transport: sendDraftsHarness.transport,
    })
    sendController.startListening()
    await sendController.loadInitial()
    await vi.waitFor(() => expect(sendController.getSnapshot().draftsReadyRevision).toBe(0))
    draftReadRevisions.length = 0

    sendDraftsHarness.emit({
      version: 'conversation-patch-v1',
      sessionId: sendSessionId,
      observation: { incarnation: sendIncarnation, sequence: 2 },
      session: createSession(sendSessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      comments: { revision: 1, upserts: [], removedIds: [] },
      resync: { messages: false, drafts: true, activityRunIds: [] },
    })

    await vi.waitFor(() => expect(sendController.getSnapshot().draftsReadyRevision).toBe(1))
    expect(draftReadRevisions).toEqual([1])
    sendController.dispose()

    // Aborting uploadLargeConversationInput after window.pact is torn down must reject cleanly with cancel error.
    const beginGate =
      Promise.withResolvers<RpcResult<import('@pact/contracts').ConversationInputState>>()
    const previousWindow = (globalThis as { window?: unknown }).window
    const timerHandle = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      pact: {
        writeConversationInput: vi.fn<
          () => Promise<RpcResult<import('@pact/contracts').ConversationInputState>>
        >(() => beginGate.promise),
      },
    }
    ;(globalThis as { window?: unknown }).window = timerHandle
    try {
      const abortController = new AbortController()
      const uploadPromise = uploadLargeConversationInput({
        sessionId,
        clientMessageId: crypto.randomUUID(),
        content: 'X'.repeat(100),
        controller: abortController,
        cancelErrorMessage: 'Upload cancelled.',
        startErrorMessage: 'Start failed.',
        appendErrorMessage: 'Append failed.',
        sealErrorMessage: 'Seal failed.',
        cancelledCheckErrorMessage: 'Cancelled check.',
      })
      abortController.abort()
      // Tear down window.pact before the late begin ACK resolves.
      ;(timerHandle as { pact?: unknown }).pact = undefined
      beginGate.resolve({
        ok: true,
        value: {
          inputId: crypto.randomUUID(),
          offset: 0,
          sealed: false,
          bytes: 0,
          chars: 0,
        },
      })
      await expect(uploadPromise).rejects.toThrow('Upload cancelled.')
      await Promise.resolve()
    } finally {
      ;(globalThis as { window?: unknown }).window = previousWindow
    }
  })

  it('restores warm-cached windows instantaneously on re-entry, refreshes in background, and honors eviction', async () => {
    const h = createHarness()
    const sideA = crypto.randomUUID()
    const sideB = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    let readCountA = 0
    const refreshGate = Promise.withResolvers<RpcResult<ConversationPage>>()

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: input.sessionId,
            observation: { incarnation: input.sessionId === sideA ? incA : incB, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.sessionId === sideA) {
        readCountA += 1
        if (readCountA === 1) {
          return {
            ok: true,
            value: createMessagePage(sideA, incA, 1, {
              messages: [
                {
                  kind: 'complete',
                  message: {
                    id: crypto.randomUUID(),
                    sessionId: sideA,
                    role: 'assistant',
                    agentId: 'claude',
                    content: 'Initial Side Chat A reply',
                    contentRevision: 0,
                    state: 'complete',
                    sequence: 1,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  },
                  hasComments: false,
                },
              ],
            }),
          }
        }
        return refreshGate.promise
      }
      return {
        ok: true,
        value: createMessagePage(sideB, incB, 1),
      }
    })

    const controller = new ConversationProjectionController({
      sessionId: sideA,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      maxWarmWindows: 4,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })

    await controller.loadInitial()
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe(
      'Initial Side Chat A reply',
    )

    // Switch away to Side B -> stashes Side A in warm LRU cache.
    controller.selectSession(sideB)
    await controller.loadInitial()
    expect(controller.getSnapshot().window?.view.sessionId).toBe(sideB)

    // Switch back to Side A -> restores warm window immediately (0ms) with readPending=false.
    controller.selectSession(sideA)
    expect(controller.getSnapshot().window?.view.sessionId).toBe(sideA)
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe(
      'Initial Side Chat A reply',
    )
    expect(controller.getSnapshot().readPending).toBe(false)

    // Background refresh keeps the warm window visible until the authoritative page arrives.
    const refreshPromise = controller.loadInitial()
    expect(controller.getSnapshot().readPending).toBe(false)
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe(
      'Initial Side Chat A reply',
    )
    refreshGate.resolve({
      ok: true,
      value: createMessagePage(sideA, incA, 2, {
        messages: [
          {
            kind: 'complete',
            message: {
              id: crypto.randomUUID(),
              sessionId: sideA,
              role: 'assistant',
              agentId: 'claude',
              content: 'Updated Side Chat A reply',
              contentRevision: 0,
              state: 'complete',
              sequence: 2,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            hasComments: false,
          },
        ],
      }),
    })
    await refreshPromise
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe(
      'Updated Side Chat A reply',
    )

    // Explicit eviction BEFORE selectSession(undefined) must NOT re-stash the evicted session.
    controller.evictWarmWindows({ sessionId: sideA })
    controller.selectSession(undefined)
    controller.selectSession(sideA)
    expect(controller.getSnapshot().window).toBeUndefined()
    expect(controller.getSnapshot().readPending).toBe(true)
    controller.dispose()
  })

  it('preserves live patches across warm refresh failures, invalidates warm entries on non-current patches, enforces full byte budget, and attaches messageKey on subscribe/timeout errors', async () => {
    const sideA = crypto.randomUUID()
    const sideB = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    const msgA1 = crypto.randomUUID()
    const msgA2 = crypto.randomUUID()
    const h = createHarness()
    let failNextReadA = false
    const refreshGate = Promise.withResolvers<RpcResult<ConversationPage>>()
    let readCountA = 0
    const markSessionRead = vi.fn<
      (input: { sessionId: string; throughSequence: number }) => Promise<RpcResult<never>>
    >(async () => ({ ok: false, error: { code: 'INTERNAL', message: 'ignored' } }))
    h.transport.markSessionRead = markSessionRead

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: input.sessionId,
            observation: { incarnation: input.sessionId === sideA ? incA : incB, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.sessionId === sideA) {
        readCountA += 1
        if (readCountA === 1) {
          return {
            ok: true,
            value: createMessagePage(sideA, incA, 1, {
              messages: [
                {
                  kind: 'complete',
                  message: {
                    id: msgA1,
                    sessionId: sideA,
                    role: 'assistant',
                    agentId: 'claude',
                    content: 'Warm message 1',
                    contentRevision: 0,
                    state: 'complete',
                    sequence: 1,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  },
                  hasComments: false,
                },
              ],
            }),
          }
        }
        if (failNextReadA) return refreshGate.promise
        return { ok: true, value: createMessagePage(sideA, incA, 2) }
      }
      return { ok: true, value: createMessagePage(sideB, incB, 1) }
    })

    const controller = new ConversationProjectionController({
      sessionId: sideA,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      maxWarmWindows: 4,
      maxWarmWindowBytes: 64 * 1024,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()
    controller.selectSession(sideB)
    await controller.loadInitial()

    // 1. Warm re-entry into A while refresh is in flight; contiguous live patch seq 2 arrives and
    // refresh FAILS -> live message 2 must remain visible (never dropped!).
    failNextReadA = true
    controller.selectSession(sideA)
    expect(controller.getSnapshot().warmRefreshPending).toBe(true)
    const failingRefresh = controller.executeInitialRead()
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 2 },
      session: createSession(sideA),
      messages: [
        {
          mode: 'replace',
          text: 'Live reply during warm refresh',
          message: {
            id: msgA2,
            sessionId: sideA,
            role: 'assistant',
            agentId: 'claude',
            contentRevision: 1,
            state: 'complete',
            sequence: 2,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          hasComments: false,
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(controller.getSnapshot().window?.view.messages.map((m) => m.content)).toContain(
      'Live reply during warm refresh',
    )
    refreshGate.resolve({ ok: false, error: { code: 'TIMEOUT', message: 'refresh failed' } })
    await expect(failingRefresh).rejects.toThrow('refresh failed')
    expect(controller.getSnapshot().warmRefreshPending).toBe(false)
    expect(controller.getSnapshot().window?.view.messages.map((m) => m.content)).toContain(
      'Live reply during warm refresh',
    )

    // 2. Non-current session patch evicts its warm cache entry so returning starts fresh.
    controller.selectSession(sideB)
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 3 },
      session: { ...createSession(sideA), title: 'Updated in background' },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    controller.selectSession(sideA)
    expect(controller.getSnapshot().window).toBeUndefined()
    expect(controller.getSnapshot().readPending).toBe(true)

    // 3. Oversized draft comment quote exceeds 64 KiB byte cap and is excluded from warm cache.
    const hugeQuote = '中'.repeat(14_000)
    controller.selectSession(sideB)
    controller.applyInitialPage(createMessagePage(sideB, incB, 2), Date.now())
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideB,
      observation: { incarnation: incB, sequence: 3 },
      session: createSession(sideB),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      comments: {
        revision: 1,
        removedIds: [],
        upserts: [1, 2, 3].map((idx) => ({
          id: crypto.randomUUID(),
          sessionId: sideB,
          body: `note ${idx}`,
          status: 'draft',
          position: idx,
          anchor: {
            type: 'message',
            messageId: msgA1,
            contentHash: 'a'.repeat(64),
            textBasis: 'markdown-visible-v2',
            quote: hugeQuote,
            startOffset: 0,
            endOffset: 10,
          },
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
      },
    })
    expect(controller.getSnapshot().window?.view.draftComments).toHaveLength(3)
    controller.selectSession(undefined)
    controller.selectSession(sideB)
    expect(controller.getSnapshot().window).toBeUndefined()
    controller.dispose()

    // 4. Subscribe failure surfaces structured RpcError with messageKey.
    const failingSubscribe = new ConversationProjectionController({
      sessionId: sideA,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      ensureSessionInterest: async () => false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    await expect(failingSubscribe.executeInitialRead()).rejects.toMatchObject({
      messageKey: 'conversation.error.subscribe_failed',
    })
    failingSubscribe.dispose()
  })

  it('prevents stale warm refresh from resurrecting removed messages, avoids premature read marks on gap patches, and invalidates hidden-selected warm caches', async () => {
    const sideA = crypto.randomUUID()
    const sideB = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const msg1 = crypto.randomUUID()
    const msgGap = crypto.randomUUID()
    let messageReadStep = 0
    const h = createHarness()
    const markSessionRead = vi.fn<
      (input: { sessionId: string; throughSequence: number }) => Promise<RpcResult<never>>
    >(async () => ({ ok: false, error: { code: 'INTERNAL', message: 'ignored' } }))
    h.transport.markSessionRead = markSessionRead
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: input.sessionId,
            observation: { incarnation: incA, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (messageReadStep === 1) {
        messageReadStep = 2
        return {
          ok: true,
          value: createMessagePage(sideA, incA, 1, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: msg1,
                  sessionId: sideA,
                  role: 'user',
                  content: 'Message to withdraw',
                  contentRevision: 0,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (messageReadStep === 2) {
        return { ok: true, value: createMessagePage(sideA, incA, 2, { messages: [] }) }
      }
      if (messageReadStep === 3) {
        const base = createMessagePage(sideA, incA, 12, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: msgGap,
                sessionId: sideA,
                role: 'assistant',
                agentId: 'claude',
                content: 'Recovered gap reply',
                contentRevision: 1,
                state: 'complete',
                sequence: 12,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        })
        return {
          ok: true,
          value: {
            ...base,
            header: { ...base.header, latestCompleteAssistantSequence: 12 },
          },
        }
      }
      return {
        ok: true,
        value: createMessagePage(sideA, incA, 1, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: msg1,
                sessionId: sideA,
                role: 'user',
                content: 'Message to withdraw',
                contentRevision: 0,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        }),
      }
    })

    const controller = new ConversationProjectionController({
      sessionId: sideA,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      maxWarmWindows: 4,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()
    expect(controller.getSnapshot().window?.view.messages).toHaveLength(1)

    // 1. Live removal patch seq 2 deletes msg1; older page seq 1 arriving via applyInitialPage OR
    // loadLatest must NOT resurrect msg1.
    const olderPage = createMessagePage(sideA, incA, 1, {
      messages: [
        {
          kind: 'complete',
          message: {
            id: msg1,
            sessionId: sideA,
            role: 'user',
            content: 'Message to withdraw',
            contentRevision: 0,
            state: 'complete',
            sequence: 1,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          hasComments: false,
        },
      ],
    })
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 2 },
      session: createSession(sideA),
      messages: [],
      removedMessageIds: [msg1],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(controller.getSnapshot().window?.view.messages).toHaveLength(0)
    controller.applyInitialPage(olderPage, Date.now() + 10)
    expect(controller.getSnapshot().window?.view.messages).toHaveLength(0)
    expect(controller.getSnapshot().gapRecoveryPending).toBe(true)
    messageReadStep = 1
    await controller.loadLatest()
    expect(controller.getSnapshot().window?.view.messages).toHaveLength(0)
    expect(controller.getSnapshot().gapRecoveryPending).toBe(false)

    // 2. Gap patch seq 12 over seq 2 carries a complete assistant message that cannot be applied to
    // visible messages -> markSessionRead must NOT fire until recoverLatest() completes.
    markSessionRead.mockClear()
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 12 },
      session: createSession(sideA),
      messages: [
        {
          mode: 'replace',
          text: 'Unrendered gap reply',
          message: {
            id: msgGap,
            sessionId: sideA,
            role: 'assistant',
            agentId: 'claude',
            contentRevision: 1,
            state: 'complete',
            sequence: 12,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
          hasComments: false,
        },
      ],
      runs: [createRun(sideA, crypto.randomUUID(), msg1, 'completed')],
      activities: [],
      activityStates: [],
    })
    expect(markSessionRead).not.toHaveBeenCalled()
    messageReadStep = 3
    await controller.recoverLatest()
    expect(markSessionRead).toHaveBeenCalledWith({ sessionId: sideA, throughSequence: 12 })
    expect(controller.getSnapshot().warmUnverified).toBe(false)

    // 3. Hidden-but-selected Side Chat receiving a patch invalidates warm stashing on leave,
    // and re-syncing clears hidden staleness so a subsequent leave caches normally again.
    controller.setVisibility(false, false)
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 13 },
      session: { ...createSession(sideA), title: 'Renamed while hidden' },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    controller.selectSession(sideB)
    controller.selectSession(sideA)
    expect(controller.getSnapshot().window).toBeUndefined()
    expect(controller.getSnapshot().readPending).toBe(true)
    controller.setVisibility(true, true)
    await controller.loadInitial()
    controller.setVisibility(false, false)
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sideA,
      observation: { incarnation: incA, sequence: 14 },
      session: { ...createSession(sideA), title: 'Renamed again while hidden' },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    controller.setVisibility(true, true)
    await controller.loadInitial()
    controller.selectSession(sideB)
    controller.selectSession(sideA)
    expect(controller.getSnapshot().window?.view.sessionId).toBe(sideA)
    controller.dispose()

    // 4. Shared formatLocalizedError maps keyless Main TIMEOUT/INTERNAL codes to zh-Hans/en copy
    // while prioritizing messageKey and preserving remote schema mismatch / verbatim diagnostics.
    const zh = createI18n('zh-Hans')
    expect(
      formatLocalizedError(
        { code: 'TIMEOUT', message: 'Pact background service request timed out.' },
        zh.tKey,
        zh.t('conversation.error.load_failed'),
        {
          codeFallbacks: {
            TIMEOUT: zh.t('conversation.error.read_timeout'),
            INTERNAL: zh.t('conversation.error.load_failed'),
          },
        },
      ),
    ).toBe('读取消息超时，请重试。')
    expect(
      formatLocalizedError(
        {
          code: 'RUNTIME_UNAVAILABLE',
          message: 'Remote host returned an invalid response for conversation.get.request',
        },
        zh.tKey,
        zh.t('conversation.error.load_failed'),
        {
          codeFallbacks: {
            TIMEOUT: zh.t('conversation.error.read_timeout'),
            INTERNAL: zh.t('conversation.error.load_failed'),
          },
        },
      ),
    ).toBe('Remote host returned an invalid response for conversation.get.request')
    expect(
      formatLocalizedError(
        { code: 'VALIDATION', message: 'git exited 128: bad revision' },
        zh.tKey,
        zh.t('conversation.error.load_failed'),
        {
          codeFallbacks: {
            TIMEOUT: zh.t('conversation.error.read_timeout'),
          },
        },
      ),
    ).toBe('git exited 128: bad revision')
  })

  it('isolates activePageRead vs queued navigation across latest/resident/around/older interleavings', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const residentId = crypto.randomUUID()
    const nonResidentId = crypto.randomUUID()
    const latestId = crypto.randomUUID()

    const makeMsg = (id: string, sequence: number, content: string) => ({
      kind: 'complete' as const,
      message: {
        id,
        sessionId,
        role: 'user' as const,
        content,
        contentRevision: 1,
        state: 'complete' as const,
        sequence,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      hasComments: false,
    })

    const delayedLatest1 = Promise.withResolvers<RpcResult<ConversationPage>>()
    const delayedLatest2 = Promise.withResolvers<RpcResult<ConversationPage>>()
    const delayedLatest3 = Promise.withResolvers<RpcResult<ConversationPage>>()
    const delayedOlder = Promise.withResolvers<RpcResult<ConversationPage>>()
    let callCount = 0

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      callCount += 1
      if (callCount === 1) {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            messages: [makeMsg(residentId, 5, 'Resident historical turn')],
            hasNewer: true,
          }),
        }
      }
      if (callCount === 2) return delayedLatest1.promise
      if (callCount === 3) return delayedLatest2.promise
      if (callCount === 4) return delayedLatest3.promise
      if (callCount === 5) return delayedOlder.promise
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 5, {
          messages: [makeMsg(latestId, 120, 'Fresh latest tail')],
          hasOlder: true,
          hasNewer: false,
        }),
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    // 1. Delayed loadLatest() cancelled by resident ensureMessage -> late latest must NOT overwrite resident.
    const latest1 = controller.loadLatest()
    await vi.waitFor(() => expect(callCount).toBe(2))
    await controller.ensureMessage(residentId, { historicalSource: false })
    delayedLatest1.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 2, {
        messages: [makeMsg(latestId, 100, 'Late latest')],
      }),
    })
    await latest1
    expect(controller.getSnapshot().window?.view.messages.map((m) => m.id)).toEqual([residentId])

    // 2. Delayed loadLatest() -> non-resident ensureMessage -> cancelNavigation -> loadLatest MUST NOT reuse stale latest.
    const latest2 = controller.loadLatest()
    await vi.waitFor(() => expect(callCount).toBe(3))
    void controller.ensureMessage(nonResidentId, { historicalSource: false })
    controller.cancelNavigation({ clearReading: true })
    void controller.loadLatest()
    delayedLatest2.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 3, {
        messages: [makeMsg(residentId, 5, 'Discarded superseded latest')],
        hasNewer: true,
      }),
    })
    await latest2
    await vi.waitFor(() => expect(callCount).toBe(4))
    const full100 = Array.from({ length: CONVERSATION_WINDOW_MESSAGES }, (_, idx) =>
      makeMsg(
        idx === CONVERSATION_WINDOW_MESSAGES - 1 ? latestId : crypto.randomUUID(),
        20 + idx,
        `M${idx}`,
      ),
    )
    delayedLatest3.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 4, {
        messages: full100,
        hasOlder: true,
        hasNewer: false,
      }),
    })
    await vi.waitFor(() =>
      expect(controller.getSnapshot().window?.view.messages.at(-1)?.id).toBe(latestId),
    )
    expect(controller.getSnapshot().window?.hasNewer).toBe(false)

    // 3. Full 100-message window loadOlder() interrupted by loadLatest() must NOT trim newest message.
    const olderRun = controller.loadOlder()
    await vi.waitFor(() => expect(callCount).toBe(5))
    void controller.loadLatest()
    delayedOlder.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 4, {
        messages: [makeMsg(crypto.randomUUID(), 1, 'Much older page')],
        hasOlder: false,
        hasNewer: true,
      }),
    })
    await olderRun
    await vi.waitFor(() => expect(callCount).toBe(6))
    await vi.waitFor(() => expect(controller.getSnapshot().loadingPage).toBe(false))
    expect(controller.getSnapshot().window?.hasNewer).toBe(false)
    expect(controller.getSnapshot().window?.view.messages.at(-1)?.id).toBe(latestId)
    controller.dispose()
  })

  it('preserves pure recoverFromGap on cancelNavigation while cancelling explicit around during a gap and re-arming resync', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const anchorId = crypto.randomUUID()
    const clickedId = crypto.randomUUID()
    const makeMsg = (id: string, sequence: number, content: string) => ({
      kind: 'complete' as const,
      message: {
        id,
        sessionId,
        role: 'user' as const,
        content,
        contentRevision: 1,
        state: 'complete' as const,
        sequence,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      hasComments: false,
    })

    const gapRead = Promise.withResolvers<RpcResult<ConversationPage>>()
    const explicitDuringGap = Promise.withResolvers<RpcResult<ConversationPage>>()
    let messageCalls = 0
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      messageCalls += 1
      if (messageCalls === 1) {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            messages: [makeMsg(anchorId, 10, 'Original anchor')],
            hasNewer: true,
          }),
        }
      }
      if (messageCalls === 2) return gapRead.promise
      return explicitDuringGap.promise
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    // Gap patch #1 -> pure recoverFromGap(anchorId) must survive cancelNavigation().
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 5 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    const recovering = controller.recoverFromGap(anchorId)
    await vi.waitFor(() => expect(messageCalls).toBe(2))
    controller.cancelNavigation()
    gapRead.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 5, {
        messages: [makeMsg(anchorId, 10, 'Recovered anchor')],
        hasNewer: true,
      }),
    })
    await recovering
    expect(controller.getSnapshot().gapRecoveryPending).toBe(false)
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe('Recovered anchor')

    // Gap patch #2 -> explicit ensureMessage during gap IS cancelled by cancelNavigation() and re-arms historyResyncToken.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 9 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    const tokenBeforeCancel = controller.getSnapshot().historyResyncToken
    const explicitJump = controller.ensureMessage(clickedId, { historicalSource: false })
    await vi.waitFor(() => expect(messageCalls).toBe(3))
    controller.cancelNavigation()
    expect(controller.getSnapshot().historyResyncToken).toBe(tokenBeforeCancel + 1)
    explicitDuringGap.resolve({
      ok: true,
      value: createMessagePage(sessionId, incarnation, 9, {
        messages: [makeMsg(clickedId, 2, 'Cancelled clicked target')],
        hasNewer: true,
      }),
    })
    await explicitJump
    // Cancelled explicit page must not commit and no anchorless latest may auto-dispatch.
    expect(messageCalls).toBe(3)
    expect(controller.getSnapshot().gapRecoveryPending).toBe(true)
    expect(controller.getSnapshot().window?.view.messages[0]?.id).toBe(anchorId)
    controller.dispose()
  })

  it('surfaces localized target_unavailable on missing timeline target and manages removedMessageSequences across gaps and pages', async () => {
    const h = createHarness()
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const keptId = crypto.randomUUID()
    const retractedId = crypto.randomUUID()
    const sourceId = crypto.randomUUID()
    const missingId = crypto.randomUUID()
    const makeMsg = (id: string, sequence: number, content: string) => ({
      kind: 'complete' as const,
      message: {
        id,
        sessionId,
        role: 'assistant' as const,
        content,
        contentRevision: 1,
        state: 'complete' as const,
        sequence,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      hasComments: false,
    })

    let messageCalls = 0
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      messageCalls += 1
      if (messageCalls === 1) {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            messages: [makeMsg(keptId, 1, 'Kept'), makeMsg(retractedId, 2, 'Temp M2')],
          }),
        }
      }
      if (input.aroundMessageId === missingId) {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 1, {
            messages: [makeMsg(keptId, 1, 'Target gone')],
          }),
        }
      }
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 10, {
          messages: [
            makeMsg(keptId, 1, 'Fresh kept'),
            makeMsg(sourceId, 3, 'Pinned deleted source'),
          ],
          sourceMessageId: sourceId,
        }),
      }
    })

    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    controller.startListening()
    await controller.loadInitial()

    // 1. Missing exact timeline target fails cleanly with conversation.timeline.target_unavailable.
    await controller.ensureMessage(missingId, { historicalSource: false })
    expect(controller.getSnapshot().pageErrorKey).toBe('conversation.timeline.target_unavailable')
    expect(controller.getSnapshot().window?.view.messages.map((m) => m.id)).toEqual([
      keptId,
      retractedId,
    ])

    // 2. Gap patch carrying removedMessageIds records retraction even though gap protection preserves bodyResync resident bodies.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 5 },
      session: createSession(sessionId),
      messages: [],
      removedMessageIds: [retractedId, sourceId],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(controller.getSnapshot().removedMessageSequences.get(retractedId)).toBe(5)
    expect(controller.getSnapshot().removedMessageSequences.get(sourceId)).toBe(5)
    expect(controller.getSnapshot().removedMessagesVersion).toBe(1)

    // 3. Another gap patch containing retractedId in patch.messages must NOT un-retract it.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 8 },
      session: createSession(sessionId),
      messages: [
        {
          mode: 'replace',
          message: makeMsg(retractedId, 2, 'Stale gap').message,
          text: 'Stale gap',
          hasComments: false,
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(controller.getSnapshot().removedMessageSequences.get(retractedId)).toBe(5)

    // 4. Fresh page at seq 10 containing pinned sourceId must NOT un-retract page.sourceMessageId.
    await controller.loadLatest()
    expect(controller.getSnapshot().removedMessageSequences.get(sourceId)).toBe(5)
    controller.dispose()
  })

  it('recovers gap-recovery on Attempt 1 when returned page observation supersedes a concurrent same-incarnation streaming append, while still rejecting stale pages and incarnation mismatches', async () => {
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const assistantMsgId = crypto.randomUUID()
    const h = createHarness()
    let messageReads = 0

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 1 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      messageReads += 1
      if (messageReads === 1) {
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 49, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: assistantMsgId,
                  sessionId,
                  role: 'assistant',
                  content: 'Hello',
                  contentRevision: 10,
                  state: 'streaming',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (messageReads === 2) {
        // While Attempt 1 is in flight across WAN RTT, a normal streaming append hits bodyResync
        // and bumps resyncGeneration at seq 51; the remote page returns authoritative state at seq 52.
        h.emit({
          version: 'conversation-patch-v1',
          sessionId,
          observation: { incarnation, sequence: 51 },
          session: createSession(sessionId),
          messages: [
            {
              mode: 'append',
              previousRevision: 10,
              text: ' world',
              message: {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                contentRevision: 11,
                state: 'streaming',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
          runs: [],
          activities: [],
          activityStates: [],
        })
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 52, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: assistantMsgId,
                  sessionId,
                  role: 'assistant',
                  content: 'Hello world!',
                  contentRevision: 12,
                  state: 'streaming',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      // Adversarial check: an incarnation-mismatch patch arriving mid-flight MUST prevent resyncCovered.
      h.emit({
        version: 'conversation-patch-v1',
        sessionId,
        observation: { incarnation: crypto.randomUUID(), sequence: 1 },
        session: createSession(sessionId),
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      })
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 60, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                content: 'Hello world! Still old incarnation',
                contentRevision: 13,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        }),
      }
    })

    const markReadCalls: Array<{ sessionId: string; sequence: number | undefined }> = []
    const controller = new ConversationProjectionController({
      sessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: {
        ...h.transport,
        markSessionRead: async (input) => {
          markReadCalls.push({ sessionId: input.sessionId, sequence: input.throughSequence })
          return (
            h.transport.markSessionRead?.(input) ?? {
              ok: false,
              error: { code: 'INTERNAL', message: 'ignored' },
            }
          )
        },
      },
    })
    controller.startListening()
    await controller.loadInitial()
    expect(messageReads).toBe(1)

    // 1. Trigger resync at seq 50 -> marks active streaming message bodyResync=true.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 50 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    expect(controller.getSnapshot().gapRecoveryPending).toBe(true)

    // 2. Attempt 1 returns page at seq 52 (>= concurrent seq 51) -> recovers in 1 read without error!
    await controller.recoverLatest()
    expect(messageReads).toBe(2)
    expect(controller.getSnapshot().pageError).toBeUndefined()
    expect(controller.getSnapshot().gapRecoveryPending).toBe(false)
    expect(controller.getSnapshot().window?.view.messages[0]?.content).toBe('Hello world!')

    // 3. Degraded resync at seq 53 + metadata patch advancing resident to seq 54 + late page at seq 53
    // MUST NOT falsely recover (mergeMessagePage keeps existing 'streaming' state when resident.seq > page.seq)
    // and MUST NOT markSelectedRead early; next attempt returning page at seq 54 recovers cleanly.
    markReadCalls.length = 0
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 53 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    let degradedAttempt = 0
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 54 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      degradedAttempt += 1
      if (degradedAttempt === 1) {
        // Metadata-only patch pushes resident observation to 54 before late page at 53 arrives.
        h.emit({
          version: 'conversation-patch-v1',
          sessionId,
          observation: { incarnation, sequence: 54 },
          session: createSession(sessionId),
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
        })
        return {
          ok: true,
          value: createMessagePage(sessionId, incarnation, 53, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: assistantMsgId,
                  sessionId,
                  role: 'assistant',
                  content: 'Hello world! Final',
                  contentRevision: 13,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 54, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                content: 'Hello world! Final',
                contentRevision: 13,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        }),
      }
    })
    await controller.recoverLatest()
    expect(degradedAttempt).toBe(2)
    expect(controller.getSnapshot().gapRecoveryPending).toBe(false)
    expect(controller.getSnapshot().pageError).toBeUndefined()
    expect(controller.getSnapshot().window?.view.messages[0]?.state).toBe('complete')
    expect(markReadCalls).toHaveLength(1)

    // 4. Incarnation mismatch mid-flight must NOT falsely recover even though old-incarnation seq 60 >= 55.
    let mismatchReads = 0
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId,
            observation: { incarnation, sequence: 60 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      mismatchReads += 1
      h.emit({
        version: 'conversation-patch-v1',
        sessionId,
        observation: { incarnation: crypto.randomUUID(), sequence: 1 },
        session: createSession(sessionId),
        messages: [],
        runs: [],
        activities: [],
        activityStates: [],
      })
      return {
        ok: true,
        value: createMessagePage(sessionId, incarnation, 60, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: assistantMsgId,
                sessionId,
                role: 'assistant',
                content: 'Hello world! Still old incarnation',
                contentRevision: 14,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        }),
      }
    })
    h.emit({
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence: 55 },
      session: createSession(sessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    await controller.recoverLatest()
    expect(mismatchReads).toBe(3)
    expect(controller.getSnapshot().pageError).toBe('Conversation is changing. Try again.')

    // 5. Reconnect initial-page refresh (loadInitial / applyInitialPage) returning a stale page
    // at seq 53 behind a resident advanced to seq 54 after a degraded resync MUST NOT clear
    // gapRecoveryPending or advance markSelectedRead until a covering page arrives.
    const reconnectSessionId = crypto.randomUUID()
    const reconnectInc = crypto.randomUUID()
    const reconnectMsgId = crypto.randomUUID()
    const reconnectMarkRead: Array<{ sessionId: string; sequence: number }> = []
    const rh = createHarness()
    let reconnectReadPhase: 'initial' | 'stale53' | 'covering54' = 'initial'
    rh.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: reconnectSessionId,
            observation: { incarnation: reconnectInc, sequence: 54 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (reconnectReadPhase === 'initial') {
        return {
          ok: true,
          value: createMessagePage(reconnectSessionId, reconnectInc, 50, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: reconnectMsgId,
                  sessionId: reconnectSessionId,
                  role: 'assistant',
                  content: 'Streaming',
                  contentRevision: 1,
                  state: 'streaming',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      if (reconnectReadPhase === 'stale53') {
        // Metadata-only patch advances resident to 54 while stale reconnect page at 53 is in flight.
        rh.emit({
          version: 'conversation-patch-v1',
          sessionId: reconnectSessionId,
          observation: { incarnation: reconnectInc, sequence: 54 },
          session: createSession(reconnectSessionId),
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
        })
        return {
          ok: true,
          value: {
            ...createMessagePage(reconnectSessionId, reconnectInc, 53, {
              messages: [
                {
                  kind: 'complete',
                  message: {
                    id: reconnectMsgId,
                    sessionId: reconnectSessionId,
                    role: 'assistant',
                    content: 'Final text',
                    contentRevision: 2,
                    state: 'complete',
                    sequence: 1,
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  },
                  hasComments: false,
                },
              ],
            }),
            header: {
              session: createSession(reconnectSessionId),
              commentsRevision: 0,
              latestCompleteAssistantSequence: 1,
            },
          },
        }
      }
      return {
        ok: true,
        value: {
          ...createMessagePage(reconnectSessionId, reconnectInc, 54, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: reconnectMsgId,
                  sessionId: reconnectSessionId,
                  role: 'assistant',
                  content: 'Final text',
                  contentRevision: 2,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
          header: {
            session: createSession(reconnectSessionId),
            commentsRevision: 0,
            latestCompleteAssistantSequence: 1,
          },
        },
      }
    })
    const reconnectController = new ConversationProjectionController({
      sessionId: reconnectSessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: rh.onNotice,
      onErrorNotice: rh.onErrorNotice,
      transport: {
        ...rh.transport,
        markSessionRead: async (input) => {
          reconnectMarkRead.push({ sessionId: input.sessionId, sequence: input.throughSequence })
          return { ok: false, error: { code: 'INTERNAL', message: 'ignored' } }
        },
      },
    })
    reconnectController.startListening()
    await reconnectController.loadInitial()
    expect(reconnectMarkRead).toHaveLength(0)

    rh.emit({
      version: 'conversation-patch-v1',
      sessionId: reconnectSessionId,
      observation: { incarnation: reconnectInc, sequence: 53 },
      session: createSession(reconnectSessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    expect(reconnectController.getSnapshot().gapRecoveryPending).toBe(true)

    reconnectReadPhase = 'stale53'
    await reconnectController.loadInitial()
    expect(reconnectController.getSnapshot().gapRecoveryPending).toBe(true)
    expect(reconnectController.getSnapshot().warmUnverified).toBe(true)
    expect(reconnectController.getSnapshot().window?.view.messages[0]?.state).toBe('streaming')
    expect(reconnectMarkRead).toHaveLength(0)

    reconnectReadPhase = 'covering54'
    await reconnectController.recoverLatest()
    expect(reconnectController.getSnapshot().gapRecoveryPending).toBe(false)
    expect(reconnectController.getSnapshot().window?.view.messages[0]?.state).toBe('complete')
    expect(reconnectMarkRead).toEqual([{ sessionId: reconnectSessionId, sequence: 1 }])

    // 6. Concurrent stale initial refresh during an active automatic gap recovery MUST NOT reset
    // the 3-attempt recovery budget or emit an extra historyResyncToken, while explicit retry still recovers.
    const budgetSessionId = crypto.randomUUID()
    const budgetInc = crypto.randomUUID()
    const budgetMsgId = crypto.randomUUID()
    const bh = createHarness()
    const attempt1Gate = Promise.withResolvers<RpcResult<ConversationPage>>()
    let budgetReads = 0
    let budgetMode: 'initial' | 'stale_loop' | 'explicit_recover' = 'initial'
    const makeBudgetPage = (seq: number, state: 'streaming' | 'complete') =>
      createMessagePage(budgetSessionId, budgetInc, seq, {
        messages: [
          {
            kind: 'complete',
            message: {
              id: budgetMsgId,
              sessionId: budgetSessionId,
              role: 'assistant',
              content: state === 'complete' ? 'Recovered explicitly' : 'Streaming',
              contentRevision: state === 'complete' ? 3 : 1,
              state,
              sequence: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
            hasComments: false,
          },
        ],
      })
    bh.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: budgetSessionId,
            observation: { incarnation: budgetInc, sequence: 54 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (budgetMode === 'initial') return { ok: true, value: makeBudgetPage(50, 'streaming') }
      if (budgetMode === 'stale_loop') {
        budgetReads += 1
        if (budgetReads === 1) return attempt1Gate.promise
        return { ok: true, value: makeBudgetPage(53, 'complete') }
      }
      return { ok: true, value: makeBudgetPage(54, 'complete') }
    })
    const budgetController = new ConversationProjectionController({
      sessionId: budgetSessionId,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: bh.onNotice,
      onErrorNotice: bh.onErrorNotice,
      transport: bh.transport,
    })
    budgetController.startListening()
    await budgetController.loadInitial()

    bh.emit({
      version: 'conversation-patch-v1',
      sessionId: budgetSessionId,
      observation: { incarnation: budgetInc, sequence: 53 },
      session: createSession(budgetSessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
      resync: { messages: true, drafts: false, activityRunIds: [] },
    })
    bh.emit({
      version: 'conversation-patch-v1',
      sessionId: budgetSessionId,
      observation: { incarnation: budgetInc, sequence: 54 },
      session: createSession(budgetSessionId),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    const tokenBeforeRecovery = budgetController.getSnapshot().historyResyncToken
    budgetMode = 'stale_loop'
    const activeRecovery = budgetController.recoverLatest()
    // Deliver a concurrent stale initial-refresh page while recoverLatest is in flight.
    budgetController.applyInitialPage(makeBudgetPage(53, 'complete'), Date.now())
    expect(budgetController.getSnapshot().historyResyncToken).toBe(tokenBeforeRecovery)
    attempt1Gate.resolve({ ok: true, value: makeBudgetPage(53, 'complete') })
    await activeRecovery
    expect(budgetReads).toBe(3)
    expect(budgetController.getSnapshot().historyResyncToken).toBe(tokenBeforeRecovery)
    expect(budgetController.getSnapshot().pageError).toBe('Conversation is changing. Try again.')

    // Even another stale refresh after exhaustion must NOT schedule a 4th automatic token.
    budgetController.applyInitialPage(makeBudgetPage(53, 'complete'), Date.now())
    expect(budgetController.getSnapshot().historyResyncToken).toBe(tokenBeforeRecovery)

    // Explicit user retry still resets exhaustion and recovers on covering page.
    budgetMode = 'explicit_recover'
    await budgetController.recoverLatest()
    expect(budgetController.getSnapshot().gapRecoveryPending).toBe(false)
    expect(budgetController.getSnapshot().pageError).toBeUndefined()
    expect(budgetController.getSnapshot().window?.view.messages[0]?.state).toBe('complete')

    budgetController.dispose()
    reconnectController.dispose()
    controller.dispose()
  })

  it('preserves unhydrated fan-out hydration across queued activity reads, patches, 6-segment saturation, retries, and close cancellation', async () => {
    const sid = crypto.randomUUID()
    const inc = crypto.randomUUID()
    const rootUserId = crypto.randomUUID()
    const batchId = crypto.randomUUID()
    const activeRunIds = Array.from({ length: 6 }, () => crypto.randomUUID())
    const runBId = crypto.randomUUID()
    const delBId = crypto.randomUUID()
    const msgBId = crypto.randomUUID()
    const runCId = crypto.randomUUID()
    const delCId = crypto.randomUUID()
    const runDId = crypto.randomUUID()
    const delDId = crypto.randomUUID()
    const h = createHarness()

    const gateA = Promise.withResolvers<RpcResult<ConversationPage>>()
    const gateB = Promise.withResolvers<RpcResult<ConversationPage>>()
    const gateD = Promise.withResolvers<RpcResult<ConversationPage>>()
    let cAttempts = 0
    const requestedActivityRunIds: string[] = []

    const makeActiveRun = (id: string) => ({
      id,
      sessionId: sid,
      userMessageId: rootUserId,
      agentId: 'codex' as const,
      contextMode: 'clean_brief' as const,
      status: 'running' as const,
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    })

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc, sequence: 10 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: {
            scope: 'messages',
            sessionId: sid,
            observation: { incarnation: inc, sequence: 10 },
            header: {
              session: createSession(sid),
              commentsRevision: 0,
              nativeContexts: [],
              latestRun: makeActiveRun(activeRunIds[0]!),
            },
            messages: [
              {
                kind: 'complete',
                message: {
                  id: rootUserId,
                  sessionId: sid,
                  role: 'user',
                  state: 'complete',
                  sequence: 1,
                  content: 'Run parallel checks',
                  contentRevision: 1,
                  createdAt: '2026-12-22T00:00:00.000Z',
                  updatedAt: '2026-12-22T00:00:00.000Z',
                },
                hasComments: false,
              },
            ],
            runs: activeRunIds.map(makeActiveRun),
            fanoutBatches: [
              {
                batchId,
                parentRunId: activeRunIds[0]!,
                rootUserMessageId: rootUserId,
                totalCount: 3,
                completedCount: 3,
                runningCount: 0,
                queuedCount: 0,
                failedCount: 0,
                cancelledCount: 0,
                members: [
                  {
                    delegationId: delBId,
                    ordinal: 1,
                    roleSlug: 'advisor',
                    agentId: 'codex',
                    status: 'completed',
                    specialistRunId: runBId,
                    outcomeKind: 'done',
                    conclusionPreview: 'Full report ready',
                    canSkip: false,
                  },
                  {
                    delegationId: delCId,
                    ordinal: 2,
                    roleSlug: 'audit',
                    agentId: 'codex',
                    status: 'failed',
                    specialistRunId: runCId,
                    terminationReason: 'agent_process_crash',
                    canSkip: false,
                  },
                  {
                    delegationId: delDId,
                    ordinal: 3,
                    roleSlug: 'reviewer',
                    agentId: 'codex',
                    status: 'completed',
                    specialistRunId: runDId,
                    outcomeKind: 'done',
                    canSkip: false,
                  },
                ],
              },
            ],
            hasOlder: false,
            hasNewer: false,
          },
        }
      }
      if (input.scope === 'activities') {
        requestedActivityRunIds.push(input.runId)
        if (input.runId === activeRunIds[0]) return gateA.promise
        if (input.runId === runBId) return gateB.promise
        if (input.runId === runDId) return gateD.promise
        if (input.runId === runCId) {
          cAttempts += 1
          if (cAttempts === 1) {
            return { ok: false, error: { code: 'INTERNAL', message: 'Transient read error' } }
          }
          return {
            ok: true,
            value: {
              scope: 'activities',
              sessionId: sid,
              observation: { incarnation: inc, sequence: 11 },
              runId: runCId,
              segmentOrdinal: 0,
              activities: [],
              truncated: false,
              run: {
                ...makeActiveRun(runCId),
                status: 'failed',
                delegationId: delCId,
                fanoutBatchId: batchId,
                failureMessage: 'Recovered failure message',
              },
            },
          }
        }
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId: sid,
            observation: { incarnation: inc, sequence: 10 },
            runId: input.runId,
            segmentOrdinal: 0,
            activities: [],
            truncated: false,
          },
        }
      }
      throw new Error(`Unexpected scope ${input.scope}`)
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sid,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()
    await ctrl.loadInitial()

    // Saturate all 6 resident activity segments with active runs while activeRunIds[0] is in flight.
    for (const id of activeRunIds) {
      ctrl.setActivityReading(id, false, 0, true)
    }
    const loadA = ctrl.loadActivities(activeRunIds[0]!, 0, true)
    // Click unhydrated completed member B while A is in flight and 6 active segments are full.
    const loadB = ctrl.loadActivities(runBId, 0, false)
    // Deliver a normal conversation patch while B is queued.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sid,
      observation: { incarnation: inc, sequence: 11 },
      session: createSession(sid),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    // Release A -> B must be drained and actually fire its activities RPC.
    gateA.resolve({
      ok: true,
      value: {
        scope: 'activities',
        sessionId: sid,
        observation: { incarnation: inc, sequence: 11 },
        runId: activeRunIds[0]!,
        segmentOrdinal: 0,
        activities: [],
        truncated: false,
      },
    })
    await loadA
    await loadB
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(requestedActivityRunIds).toContain(runBId)

    gateB.resolve({
      ok: true,
      value: {
        scope: 'activities',
        sessionId: sid,
        observation: { incarnation: inc, sequence: 11 },
        runId: runBId,
        segmentOrdinal: 0,
        activities: [],
        truncated: false,
        run: {
          ...makeActiveRun(runBId),
          status: 'completed',
          delegationId: delBId,
          fanoutBatchId: batchId,
          responseMessageId: msgBId,
        },
        responseMessage: {
          kind: 'complete',
          message: {
            id: msgBId,
            sessionId: sid,
            role: 'assistant',
            runId: runBId,
            replyToMessageId: rootUserId,
            agentId: 'codex',
            state: 'complete',
            sequence: 2,
            content: 'Hydrated specialist report body.',
            contentRevision: 1,
            createdAt: '2026-12-22T00:00:01.000Z',
            updatedAt: '2026-12-22T00:00:01.000Z',
          },
          hasComments: false,
        },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const afterB = ctrl.getSnapshot().window!
    expect(afterB.view.runs.some((r) => r.id === runBId)).toBe(true)
    expect(afterB.hydratedRunMessages?.[runBId]?.message.content).toBe(
      'Hydrated specialist report body.',
    )
    expect(Object.keys(afterB.activitySegments).length).toBeLessThanOrEqual(6)

    // First failure for C records activityError, and re-selecting C retries and hydrates it.
    await ctrl.loadActivities(runCId, 0, false)
    expect(ctrl.getSnapshot().activityError?.runId).toBe(runCId)
    await ctrl.loadActivities(runCId, 0, false)
    expect(ctrl.getSnapshot().activityError).toBeUndefined()
    expect(ctrl.getSnapshot().window?.view.runs.find((r) => r.id === runCId)?.failureMessage).toBe(
      'Recovered failure message',
    )

    // Closing inspector before D resolves cancels D's hydration so late response does not commit.
    const loadD = ctrl.loadActivities(runDId, 0, false)
    ctrl.setActivityReading(runDId, false, 0)
    gateD.resolve({
      ok: true,
      value: {
        scope: 'activities',
        sessionId: sid,
        observation: { incarnation: inc, sequence: 11 },
        runId: runDId,
        segmentOrdinal: 0,
        activities: [],
        truncated: false,
        run: {
          ...makeActiveRun(runDId),
          status: 'completed',
          delegationId: delDId,
          fanoutBatchId: batchId,
        },
      },
    })
    await loadD
    expect(ctrl.getSnapshot().window?.view.runs.some((r) => r.id === runDId)).toBe(false)

    // 2. Round 2 consistency invariants:
    // (a) Hydrated batch member A survives a normal patch even when batch.rootUserMessageId is NOT resident
    //     (only sibling B's assistant reply is resident).
    // (b) Streaming hydratedRunMessages is invalidated when a complete/higher-revision patch arrives.
    const sid2 = crypto.randomUUID()
    const inc2 = crypto.randomUUID()
    const absentRootId = crypto.randomUUID()
    const sibBRunId = crypto.randomUUID()
    const sibBMsgId = crypto.randomUUID()
    const memARunId = crypto.randomUUID()
    const memADelId = crypto.randomUUID()
    const memAMsgId = crypto.randomUUID()
    const batch2Id = crypto.randomUUID()
    const h2 = createHarness()
    const mkRun2 = (id: string, status: 'running' | 'completed' = 'completed') => ({
      id,
      sessionId: sid2,
      userMessageId: absentRootId,
      agentId: 'codex' as const,
      contextMode: 'clean_brief' as const,
      status,
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    })
    h2.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid2,
            observation: { incarnation: inc2, sequence: 10 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: {
            scope: 'messages',
            sessionId: sid2,
            observation: { incarnation: inc2, sequence: 10 },
            header: {
              session: createSession(sid2),
              commentsRevision: 0,
              nativeContexts: [],
              latestRun: mkRun2(sibBRunId),
            },
            messages: [
              {
                kind: 'complete',
                message: {
                  id: sibBMsgId,
                  sessionId: sid2,
                  role: 'assistant',
                  runId: sibBRunId,
                  replyToMessageId: absentRootId,
                  agentId: 'codex',
                  state: 'complete',
                  sequence: 5,
                  content: 'Sibling B report',
                  contentRevision: 1,
                  createdAt: '2026-12-22T00:00:05.000Z',
                  updatedAt: '2026-12-22T00:00:05.000Z',
                },
                hasComments: false,
              },
            ],
            runs: [mkRun2(sibBRunId)],
            fanoutBatches: [
              {
                batchId: batch2Id,
                parentRunId: sibBRunId,
                rootUserMessageId: absentRootId,
                totalCount: 2,
                completedCount: 2,
                runningCount: 0,
                queuedCount: 0,
                failedCount: 0,
                cancelledCount: 0,
                members: [
                  {
                    delegationId: memADelId,
                    ordinal: 1,
                    roleSlug: 'advisor',
                    agentId: 'codex',
                    status: 'completed',
                    specialistRunId: memARunId,
                    outcomeKind: 'done',
                    canSkip: false,
                  },
                  {
                    delegationId: crypto.randomUUID(),
                    ordinal: 2,
                    roleSlug: 'audit',
                    agentId: 'codex',
                    status: 'completed',
                    specialistRunId: sibBRunId,
                    outcomeKind: 'done',
                    canSkip: false,
                  },
                ],
              },
            ],
            hasOlder: true,
            hasNewer: false,
          },
        }
      }
      if (input.scope === 'activities') {
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId: sid2,
            observation: { incarnation: inc2, sequence: 10 },
            runId: memARunId,
            segmentOrdinal: 0,
            activities: [],
            truncated: false,
            run: {
              ...mkRun2(memARunId, 'running'),
              delegationId: memADelId,
              fanoutBatchId: batch2Id,
              responseMessageId: memAMsgId,
            },
            responseMessage: {
              kind: 'complete',
              message: {
                id: memAMsgId,
                sessionId: sid2,
                role: 'assistant',
                runId: memARunId,
                replyToMessageId: absentRootId,
                agentId: 'codex',
                state: 'streaming',
                sequence: 4,
                content: 'Partial stream',
                contentRevision: 1,
                createdAt: '2026-12-22T00:00:04.000Z',
                updatedAt: '2026-12-22T00:00:04.000Z',
              },
              hasComments: false,
            },
          },
        }
      }
      throw new Error(`Unexpected scope ${input.scope}`)
    })
    const ctrl2 = new ConversationProjectionController({
      sessionId: sid2,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h2.onNotice,
      onErrorNotice: h2.onErrorNotice,
      transport: h2.transport,
    })
    ctrl2.startListening()
    await ctrl2.loadInitial()
    await ctrl2.loadActivities(memARunId, 0, false)
    expect(ctrl2.getSnapshot().window?.view.runs.some((r) => r.id === memARunId)).toBe(true)
    expect(ctrl2.getSnapshot().window?.hydratedRunMessages?.[memARunId]?.message.content).toBe(
      'Partial stream',
    )
    // Normal patch with runs=[], messages=[] must retain hydrated member A even though rootUserMessageId is absent.
    h2.emit({
      version: 'conversation-patch-v1',
      sessionId: sid2,
      observation: { incarnation: inc2, sequence: 11 },
      session: createSession(sid2),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(ctrl2.getSnapshot().window?.view.runs.some((r) => r.id === memARunId)).toBe(true)
    // Run completing invalidates the stale streaming hydratedRunMessages entry.
    h2.emit({
      version: 'conversation-patch-v1',
      sessionId: sid2,
      observation: { incarnation: inc2, sequence: 12 },
      session: createSession(sid2),
      messages: [],
      runs: [
        {
          ...mkRun2(memARunId, 'completed'),
          delegationId: memADelId,
          fanoutBatchId: batch2Id,
          responseMessageId: memAMsgId,
        },
      ],
      activities: [],
      activityStates: [],
    })
    expect(ctrl2.getSnapshot().window?.hydratedRunMessages?.[memARunId]).toBeUndefined()
    ctrl2.dispose()
    ctrl.dispose()
  })

  it('supports loadNewer forward pagination, skippedNewerPatch retry, CONFLICT bottom-anchor, Remote VALIDATION silent fallback, and directional reversal queue', async () => {
    const h = createHarness()
    const markSessionRead = vi.fn<NonNullable<ConversationReadTransport['markSessionRead']>>()
    h.transport.markSessionRead = markSessionRead
    const sid = crypto.randomUUID()
    const inc1 = 'inc-1'
    const inc2 = 'inc-2'
    const mkMsg = (seq: number, role: 'user' | 'assistant' = 'user') => ({
      kind: 'complete' as const,
      message: {
        id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
        sessionId: sid,
        role,
        ...(role === 'assistant' ? { agentId: 'codex' as const } : {}),
        state: 'complete' as const,
        sequence: seq,
        content: `Msg ${seq}`,
        contentRevision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      hasComments: false,
    })

    // 1. Initial mid-history window [200..209], hasOlder=true, hasNewer=true.
    let newerCalls = 0
    let seenAfterDisplay: unknown
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc1, sequence: 10 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (!input.beforeDisplay && !input.afterDisplay && !input.aroundMessageId) {
        return {
          ok: true,
          value: createMessagePage(sid, inc1, 10, {
            messages: Array.from({ length: 10 }, (_, i) => mkMsg(200 + i)),
            hasOlder: true,
            hasNewer: true,
          }),
        }
      }
      if (input.afterDisplay) {
        newerCalls += 1
        seenAfterDisplay = input.afterDisplay
        // First newer call returns stale obs=10 while skippedNewerPatch is at obs=11 -> must retry!
        if (newerCalls === 1) {
          return {
            ok: true,
            value: createMessagePage(sid, inc1, 10, {
              messages: [mkMsg(210, 'assistant'), mkMsg(211, 'assistant')],
              hasOlder: true,
              hasNewer: false,
            }),
          }
        }
        return {
          ok: true,
          value: {
            ...createMessagePage(sid, inc1, 11, {
              messages: [mkMsg(210, 'assistant'), mkMsg(211, 'assistant')],
              hasOlder: true,
              hasNewer: false,
            }),
            header: {
              session: createSession(sid),
              commentsRevision: 0,
              latestCompleteAssistantSequence: 211,
            },
          },
        }
      }
      throw new Error(`Unexpected input: ${JSON.stringify(input)}`)
    })
    markSessionRead.mockResolvedValue({
      ok: true,
      value: {
        kind: 'change',
        revision: 1,
        session: {
          ...createSession(sid),
          projectId: crypto.randomUUID(),
          createdAt: timestamp,
          settings: {
            lead: {
              agentId: 'codex',
              model: null,
              effort: null,
            },
            roles: [],
          },
          settingsRevision: 1,
        },
      },
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sid,
      visible: true,
      projectionActive: true,
      disableAutoInterest: true,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.hasNewer).toBe(true)

    // Emit consecutive live patch obs=11 for seq=211 while hasNewer=true -> sets skippedNewerPatch floor at obs=11.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sid,
      observation: { incarnation: inc1, sequence: 11 },
      session: createSession(sid),
      messages: [
        {
          mode: 'replace',
          text: 'Msg 211',
          message: mkMsg(211, 'assistant').message,
          hasComments: false,
        },
      ],
      runs: [],
      activities: [],
      activityStates: [],
    })

    // loadNewer() should pass afterDisplay for seq=209, retry stale obs=10, apply obs=11, reconnect tail, and markSessionRead(211).
    await ctrl.loadNewer()
    expect(seenAfterDisplay).toEqual({
      sequence: 209,
      rank: 1,
      id: mkMsg(209).message.id,
    })
    expect(newerCalls).toBe(2)
    expect(ctrl.getSnapshot().window?.hasNewer).toBe(false)
    expect(ctrl.getSnapshot().window?.view.messages.at(-1)?.sequence).toBe(211)
    expect(markSessionRead).toHaveBeenCalledWith({ sessionId: sid, throughSequence: 211 })

    // 2. CONFLICT during loadNewer with concurrent inc2 patch (!recovered) must keep Attempt 2
    // as `around` at the saved bottom anchor (never reverting to `afterDisplay`) and clear gapRecoveryPending.
    const olderDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const conflictAroundIds: string[] = []
    let newerAfterConflictCalls = 0
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc2, sequence: 2 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.beforeDisplay) {
        return olderDeferred.promise
      }
      if (input.afterDisplay) {
        newerAfterConflictCalls += 1
        return {
          ok: false,
          error: { code: 'CONFLICT', message: 'Incarnation changed' },
        }
      }
      if (input.aroundMessageId) {
        conflictAroundIds.push(input.aroundMessageId)
        if (conflictAroundIds.length === 1) {
          // Concurrent inc2 patch arrives while Attempt 1's around RPC is in flight -> triggers !recovered.
          h.emit({
            version: 'conversation-patch-v1',
            sessionId: sid,
            observation: { incarnation: inc2, sequence: 1 },
            session: createSession(sid),
            messages: [],
            runs: [],
            activities: [],
            activityStates: [],
          })
          return {
            ok: true,
            value: createMessagePage(sid, inc2, 1, {
              messages: [mkMsg(204, 'user'), mkMsg(205, 'assistant')],
              hasOlder: true,
              hasNewer: true,
            }),
          }
        }
        return {
          ok: true,
          value: createMessagePage(sid, inc2, 2, {
            messages: [mkMsg(204, 'user'), mkMsg(205, 'assistant')],
            hasOlder: true,
            hasNewer: true,
          }),
        }
      }
      throw new Error(`Unexpected input: ${JSON.stringify(input)}`)
    })

    // Reversal cancel-back: older in flight -> loadNewer queues reversal -> loadOlder cancels reversal;
    // then re-queue loadNewer so reversal drains automatically after older finishes!
    const olderPromise = ctrl.loadOlder()
    void ctrl.loadNewer()
    void ctrl.loadOlder()
    void ctrl.loadNewer()
    olderDeferred.resolve({
      ok: true,
      value: createMessagePage(sid, inc1, 12, {
        messages: Array.from({ length: 95 }, (_, i) => mkMsg(105 + i)),
        hasOlder: true,
        hasNewer: true,
      }),
    })
    await olderPromise
    await vi.waitFor(() => {
      expect(conflictAroundIds).toHaveLength(2)
    })
    expect(newerAfterConflictCalls).toBe(1)
    expect(conflictAroundIds).toEqual([mkMsg(204).message.id, mkMsg(204).message.id])
    expect(ctrl.getSnapshot().window?.view.observation.incarnation).toBe(inc2)
    expect(ctrl.getSnapshot().gapRecoveryPending).toBe(false)

    // 3. Remote Wire v1 VALIDATION fallback: latches per sessionId:incarnation, sets NO pageError, skips repeat calls.
    let validationCalls = 0
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope === 'messages' && input.afterDisplay) {
        validationCalls += 1
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'Unknown key afterDisplay' },
        }
      }
      throw new Error(`Unexpected input: ${JSON.stringify(input)}`)
    })
    await ctrl.loadNewer()
    expect(validationCalls).toBe(1)
    expect(ctrl.getSnapshot().pageError).toBeUndefined()
    // Subsequent loadNewer in the same sessionId:incarnation is a clean no-op without extra RPCs.
    await ctrl.loadNewer()
    expect(validationCalls).toBe(1)
    expect(ctrl.getSnapshot().pageError).toBeUndefined()

    // 4. F2 regression: recoverFromGap(missingId) hitting CONFLICT -> missing target fallbackToLatest ->
    // concurrent inc3 patch (!recovered) must retry latest (no aroundMessageId) on Attempt 2.
    const inc3 = 'inc-3'
    const missingId = crypto.randomUUID()
    const latestAfterFallbackCalls: Array<string | undefined> = []
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope !== 'messages') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc3, sequence: 2 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.incarnation === inc2 && input.aroundMessageId === missingId) {
        return { ok: false, error: { code: 'CONFLICT', message: 'Incarnation changed' } }
      }
      if (!input.incarnation && input.aroundMessageId === missingId) {
        return { ok: false, error: { code: 'CONFLICT', message: 'Anchor missing in inc3' } }
      }
      latestAfterFallbackCalls.push(input.aroundMessageId)
      if (latestAfterFallbackCalls.length === 1) {
        h.emit({
          version: 'conversation-patch-v1',
          sessionId: sid,
          observation: { incarnation: inc3, sequence: 1 },
          session: createSession(sid),
          messages: [],
          runs: [],
          activities: [],
          activityStates: [],
        })
        return {
          ok: true,
          value: createMessagePage(sid, inc3, 1, {
            messages: [mkMsg(210, 'assistant')],
            hasOlder: true,
            hasNewer: false,
          }),
        }
      }
      return {
        ok: true,
        value: createMessagePage(sid, inc3, 2, {
          messages: [mkMsg(210, 'assistant')],
          hasOlder: true,
          hasNewer: false,
        }),
      }
    })
    await ctrl.recoverFromGap(missingId)
    expect(latestAfterFallbackCalls).toEqual([undefined, undefined])
    expect(ctrl.getSnapshot().pageError).toBeUndefined()
    expect(ctrl.getSnapshot().gapRecoveryPending).toBe(false)

    ctrl.dispose()
  })

  it('Stage 2 (Record C / R10): target-scoped cancelNavigation cancels matching explicit around reads, discards late responses, clears queued around reads, and preserves reading protection unless clearReading is set', async () => {
    const h = createHarness()
    const sid = crypto.randomUUID()
    const inc = 'inc-stage2'
    const mk = (seq: number, id = crypto.randomUUID()) => ({
      kind: 'complete' as const,
      hasComments: false,
      message: {
        id,
        sessionId: sid,
        role: 'user' as const,
        content: `Msg ${seq}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence: seq,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    })
    const m10 = mk(10)
    const m11 = mk(11)
    const m12 = mk(12)
    const m1 = mk(1)
    const m2 = mk(2)
    const m3 = mk(3)

    let aroundDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const olderDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const aroundCalls: string[] = []
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc, sequence: 12 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope !== 'messages') throw new Error(`Unexpected scope ${input.scope}`)
      if (input.aroundMessageId) {
        aroundCalls.push(input.aroundMessageId)
        return aroundDeferred.promise
      }
      if (input.beforeDisplay) {
        return olderDeferred.promise
      }
      return {
        ok: true,
        value: createMessagePage(sid, inc, 12, {
          messages: [m10, m11, m12],
          hasOlder: true,
          hasNewer: false,
        }),
      }
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sid,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.view.messages.map((m) => m.id)).toEqual([
      m10.message.id,
      m11.message.id,
      m12.message.id,
    ])

    // 1. Mismatched targetMessageId or expectedGeneration must NOT cancel m1's around read
    // and must expose explicitAroundTargetId === m1 while in flight.
    ctrl.protectReading(m11.message.id)
    const aroundM1 = ctrl.ensureMessage(m1.message.id, { historicalSource: false })
    await vi.waitFor(() => expect(aroundCalls).toEqual([m1.message.id]))
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m1.message.id)
    ctrl.cancelNavigation({ targetMessageId: m2.message.id, clearReading: true })
    ctrl.cancelNavigation({
      targetMessageId: m1.message.id,
      expectedGeneration: 9999,
      clearReading: true,
    })
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m1.message.id)
    aroundDeferred.resolve({
      ok: true,
      value: createMessagePage(sid, inc, 12, {
        messages: [m1, m11, m12],
        hasOlder: false,
        hasNewer: true,
      }),
    })
    await aroundM1
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    expect(ctrl.getSnapshot().window?.view.messages.map((m) => m.id)).toEqual([
      m1.message.id,
      m11.message.id,
      m12.message.id,
    ])

    // 2. Matching targetMessageId cancels m3 without clearing reading protection, clears explicitAroundTargetId immediately, and discards late response.
    aroundDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const aroundM3 = ctrl.ensureMessage(m3.message.id, { historicalSource: false })
    await vi.waitFor(() => expect(aroundCalls).toEqual([m1.message.id, m3.message.id]))
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m3.message.id)
    ctrl.cancelNavigation({ targetMessageId: m3.message.id })
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    aroundDeferred.resolve({
      ok: true,
      value: createMessagePage(sid, inc, 12, {
        messages: [m3],
        hasOlder: false,
        hasNewer: true,
      }),
    })
    await aroundM3
    expect(ctrl.getSnapshot().window?.view.messages.map((m) => m.id)).toEqual([
      m1.message.id,
      m11.message.id,
      m12.message.id,
    ])

    // 3. Queued explicit around navigation behind an in-flight older page exposes explicitAroundTargetId and is cancelled by matching targetMessageId.
    const olderPromise = ctrl.loadOlder()
    const queuedAroundPromise = ctrl.ensureMessage(m2.message.id, { historicalSource: false })
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m2.message.id)
    ctrl.cancelNavigation({ targetMessageId: m2.message.id })
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    olderDeferred.resolve({
      ok: true,
      value: createMessagePage(sid, inc, 12, {
        messages: [m1, m11, m12],
        hasOlder: true,
        hasNewer: false,
      }),
    })
    await Promise.all([olderPromise, queuedAroundPromise])
    expect(aroundCalls).toEqual([m1.message.id, m3.message.id])

    ctrl.dispose()
  })

  it('immediately publishes explicitAroundTargetId clears on resident ensureMessage/loadLatest and exposes failedExplicitAroundTargetId when warm-verified around fails', async () => {
    const sid = crypto.randomUUID()
    const inc = crypto.randomUUID()
    const mk = (seq: number) => ({
      kind: 'complete' as const,
      message: {
        id: crypto.randomUUID(),
        sessionId: sid,
        role: seq % 2 === 1 ? ('user' as const) : ('assistant' as const),
        agentId: seq % 2 === 1 ? undefined : ('claude' as const),
        state: 'complete' as const,
        sequence: seq,
        content: `Warm around msg ${seq}`,
        contentRevision: 1,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
      hasComments: false,
    })
    const m1 = mk(1)
    const m2 = mk(2)
    const m3 = mk(3)
    const m4 = mk(4)
    const h = createHarness()

    let aroundDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    let latestDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    let initialMode: 'base' | 'hang' = 'base'
    const hangInitial = Promise.withResolvers<RpcResult<ConversationPage>>()
    h.getConversation.mockImplementation(async (input) => {
      if (input.scope === 'drafts') {
        return {
          ok: true,
          value: {
            scope: 'drafts',
            sessionId: sid,
            observation: { incarnation: inc, sequence: 3 },
            commentsRevision: 0,
            comments: [],
            hasMore: false,
          },
        }
      }
      if (input.scope !== 'messages') throw new Error(`Unexpected scope ${input.scope}`)
      if (input.aroundMessageId) return aroundDeferred.promise
      if (initialMode === 'hang') return hangInitial.promise
      return {
        ok: true,
        value: createMessagePage(sid, inc, 3, {
          messages: [m1, m2, m3],
          hasOlder: true,
          hasNewer: false,
        }),
      }
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sid,
      visible: true,
      projectionActive: true,
      maxWarmWindows: 4,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()
    await ctrl.loadInitial()

    // Stash warm window and re-enter so warmWindowVerified becomes false while m1/m2/m3 stay resident.
    ctrl.selectSession(crypto.randomUUID())
    initialMode = 'hang'
    ctrl.selectSession(sid)
    expect(ctrl.getSnapshot().warmUnverified).toBe(true)

    // 1. Start explicit around(m2) on unverified warm window -> explicitAroundTargetId === m2.
    const aroundFail = ctrl.ensureMessage(m2.message.id, { historicalSource: false })
    await vi.waitFor(() => expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m2.message.id))

    // Live patch verifies the window while around(m2) is still in flight.
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sid,
      observation: { incarnation: inc, sequence: 4 },
      session: createSession(sid),
      messages: [{ mode: 'replace', message: m4.message, hasComments: false }],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(ctrl.getSnapshot().warmUnverified).toBe(false)
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m2.message.id)

    // around(m2) fails -> explicitAroundTargetId clears AND failedExplicitAroundTargetId === m2 with pageError.
    aroundDeferred.resolve({ ok: false, error: { code: 'INTERNAL', message: 'Around failed' } })
    await aroundFail
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    expect(ctrl.getSnapshot().failedExplicitAroundTargetId).toBe(m2.message.id)
    expect(ctrl.getSnapshot().pageError).toBe('Around failed')

    // Re-clicking resident verified m2 clears failedExplicitAroundTargetId and pageError synchronously.
    const snapshots: Array<ReturnType<typeof ctrl.getSnapshot>> = []
    const unsub = ctrl.subscribe(() => snapshots.push(ctrl.getSnapshot()))
    await ctrl.ensureMessage(m2.message.id, { historicalSource: false })
    expect(ctrl.getSnapshot().failedExplicitAroundTargetId).toBeUndefined()
    expect(ctrl.getSnapshot().pageError).toBeUndefined()
    expect(snapshots.length).toBeGreaterThanOrEqual(1)

    // 2. While a new explicit around(m2) is in flight and warm window gets verified, re-clicking resident m2
    // must immediately emit explicitAroundTargetId === undefined BEFORE the superseded physical IPC returns.
    ctrl.selectSession(crypto.randomUUID())
    ctrl.selectSession(sid)
    expect(ctrl.getSnapshot().warmUnverified).toBe(true)
    aroundDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const supersededAround = ctrl.ensureMessage(m2.message.id, { historicalSource: false })
    await vi.waitFor(() => expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(m2.message.id))
    h.emit({
      version: 'conversation-patch-v1',
      sessionId: sid,
      observation: { incarnation: inc, sequence: 5 },
      session: createSession(sid),
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    })
    expect(ctrl.getSnapshot().warmUnverified).toBe(false)
    snapshots.length = 0
    await ctrl.ensureMessage(m2.message.id, { historicalSource: false })
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    expect(snapshots.some((snap) => snap.explicitAroundTargetId === undefined)).toBe(true)

    // 3. loadLatest() while an explicit around is in flight immediately emits explicitAroundTargetId === undefined.
    aroundDeferred.resolve({ ok: false, error: { code: 'INTERNAL', message: 'Late stale error' } })
    await supersededAround
    expect(ctrl.getSnapshot().pageError).toBeUndefined()
    expect(ctrl.getSnapshot().failedExplicitAroundTargetId).toBeUndefined()

    aroundDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    latestDeferred = Promise.withResolvers<RpcResult<ConversationPage>>()
    const nonResidentId = crypto.randomUUID()
    const aroundNonResident = ctrl.ensureMessage(nonResidentId, { historicalSource: false })
    await vi.waitFor(() => expect(ctrl.getSnapshot().explicitAroundTargetId).toBe(nonResidentId))
    snapshots.length = 0
    const latestPromise = ctrl.loadLatest()
    expect(ctrl.getSnapshot().explicitAroundTargetId).toBeUndefined()
    expect(snapshots.some((snap) => snap.explicitAroundTargetId === undefined)).toBe(true)

    aroundDeferred.resolve({
      ok: false,
      error: { code: 'INTERNAL', message: 'Superseded by latest' },
    })
    latestDeferred.resolve({
      ok: true,
      value: createMessagePage(sid, inc, 5, {
        messages: [m1, m2, m3, m4],
        hasOlder: false,
        hasNewer: false,
      }),
    })
    await Promise.all([aroundNonResident, latestPromise])
    expect(ctrl.getSnapshot().pageError).toBeUndefined()
    unsub()
    ctrl.dispose()
  })

  it('R03/R08: keys WarmWindowCache by (scopeKey, sessionId) for instant cross-host restore, isolates identical UUIDs, and evicts per-scope without disturbing other hosts', async () => {
    const h = createHarness()
    const sharedSessionId = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    const msgAId = crypto.randomUUID()
    const msgBId = crypto.randomUUID()
    let activeHost: 'A' | 'B' = 'A'

    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      const inc = activeHost === 'A' ? incA : incB
      if (input.scope === 'messages') {
        return {
          ok: true,
          value: createMessagePage(sharedSessionId, inc, 1, {
            messages: [
              {
                kind: 'complete',
                message: {
                  id: activeHost === 'A' ? msgAId : msgBId,
                  sessionId: sharedSessionId,
                  role: 'assistant',
                  agentId: 'codex',
                  content: activeHost === 'A' ? 'Host A transcript' : 'Host B transcript',
                  contentRevision: 0,
                  state: 'complete',
                  sequence: 1,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                },
                hasComments: false,
              },
            ],
          }),
        }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId: sharedSessionId,
          observation: { incarnation: inc, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sharedSessionId,
      scopeKey: 'remote:host-a',
      visible: true,
      projectionActive: true,
      maxWarmWindows: 12,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()

    // Hydrate Host A session.
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host A transcript')

    // Switch to Host B with the exact same sessionId UUID -> cold miss (no bleed from Host A).
    activeHost = 'B'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-b' })
    expect(ctrl.getSnapshot().window).toBeUndefined()
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(false)
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host B transcript')

    // Switch back to Host A -> synchronous 0ms warm hit with Host A's transcript!
    activeHost = 'A'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-a' })
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(true)
    expect(ctrl.getSnapshot().readPending).toBe(false)
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host A transcript')
    await ctrl.loadInitial()

    // Switch back to Host B -> synchronous 0ms warm hit with Host B's transcript!
    activeHost = 'B'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-b' })
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(true)
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host B transcript')
    await ctrl.loadInitial()

    // Evict ONLY Host B -> Host A remains warm while Host B requires a cold reload.
    activeHost = 'A'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-a' })
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host A transcript')
    await ctrl.loadInitial()

    ctrl.evictWarmWindows({ scopeKey: 'remote:host-b' })
    activeHost = 'B'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-b' })
    expect(ctrl.getSnapshot().window).toBeUndefined()
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(false)

    // Host A is still stashed and warm!
    activeHost = 'A'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-a' })
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(true)
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host A transcript')

    ctrl.dispose()
  })

  it('S2-F2/F4: drops stale cross-host markSessionRead replies and evicts only target host on project-scoped evictWarmWindows', async () => {
    const h = createHarness()
    const sharedSessionId = crypto.randomUUID()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    const msgAId = crypto.randomUUID()
    const msgBId = crypto.randomUUID()
    let activeHost: 'A' | 'B' = 'A'
    const markReadGateA =
      Promise.withResolvers<RpcResult<import('@pact/contracts').SessionCatalogChange>>()
    const markReadGateB =
      Promise.withResolvers<RpcResult<import('@pact/contracts').SessionCatalogChange>>()
    const onCatalogSessionReadA =
      vi.fn<(change: import('@pact/contracts').SessionCatalogChange) => void>()
    const onCatalogSessionReadB =
      vi.fn<(change: import('@pact/contracts').SessionCatalogChange) => void>()
    const markSessionRead = vi
      .fn<NonNullable<ConversationReadTransport['markSessionRead']>>()
      .mockReturnValueOnce(markReadGateA.promise)
      .mockReturnValueOnce(markReadGateB.promise)
    h.transport.markSessionRead = markSessionRead
    h.getConversation.mockImplementation(async (input: ConversationGetInput) => {
      const inc = activeHost === 'A' ? incA : incB
      if (input.scope === 'messages') {
        const page = createMessagePage(sharedSessionId, inc, 1, {
          messages: [
            {
              kind: 'complete',
              message: {
                id: activeHost === 'A' ? msgAId : msgBId,
                sessionId: sharedSessionId,
                role: 'assistant',
                agentId: 'codex',
                content: activeHost === 'A' ? 'Host A body' : 'Host B body',
                contentRevision: 0,
                state: 'complete',
                sequence: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
              },
              hasComments: false,
            },
          ],
        })
        page.header.session.hasUnread = true
        return { ok: true, value: page }
      }
      return {
        ok: true,
        value: {
          scope: 'drafts',
          sessionId: sharedSessionId,
          observation: { incarnation: inc, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    })

    const ctrl = new ConversationProjectionController({
      sessionId: sharedSessionId,
      scopeKey: 'remote:host-a',
      visible: true,
      projectionActive: true,
      maxWarmWindows: 12,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      onCatalogSessionRead: onCatalogSessionReadA,
      transport: h.transport,
    })
    ctrl.startListening()

    // Load Host A (triggers in-flight markSessionRead on Host A).
    await ctrl.loadInitial()
    expect(markSessionRead).toHaveBeenCalledTimes(1)

    // Switch to Host B with identical session UUID and rebind callback to Host B.
    activeHost = 'B'
    ctrl.updateCallbacks({
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      onCatalogSessionRead: onCatalogSessionReadB,
      disableAutoInterest: false,
    })
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-b' })
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.view.session.hasUnread).toBe(true)

    // Stale Host A markSessionRead resolves -> MUST NOT invoke Host B callback or clear Host B's hasUnread!
    markReadGateA.resolve({
      ok: true,
      value: {
        kind: 'change',
        session: {
          id: sharedSessionId,
          projectId: crypto.randomUUID(),
          title: 'Session',
          titleSource: 'local',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          settings: {
            lead: { agentId: 'codex', model: null, effort: null },
            roles: [defaultBuiltInSessionAdvisorRole('claude')],
          },
          settingsRevision: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        revision: 1,
      },
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(onCatalogSessionReadB).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().window?.view.session.hasUnread).toBe(true)

    // Project-scoped evictWarmWindows for Host B preserves Host A's warm window!
    ctrl.evictWarmWindows({ projectId: 'proj-b', scopeKey: 'remote:host-b' })
    activeHost = 'A'
    ctrl.selectSession(sharedSessionId, { scopeKey: 'remote:host-a' })
    expect(ctrl.getSnapshot().warmRefreshPending).toBe(true)
    expect(ctrl.getSnapshot().window?.view.messages[0]?.content).toBe('Host A body')
    ctrl.dispose()
  })

  it('M3: loadActivities silently recovers on a single incarnation shift and never retries unexpected pages', async () => {
    const h = createHarness()
    const sid = crypto.randomUUID()
    const inc1 = crypto.randomUUID()
    const inc2 = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const msgId = crypto.randomUUID()
    const run = createRun(sid, runId, crypto.randomUUID(), 'completed')
    const initialPage = createMessagePage(sid, inc1, 2, {
      runs: [run],
      latestRun: run,
      messages: [
        {
          kind: 'complete',
          message: {
            id: msgId,
            sessionId: sid,
            runId,
            role: 'assistant',
            agentId: 'codex',
            content: '',
            contentRevision: 0,
            state: 'complete',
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
      ],
    })

    h.getConversation.mockResolvedValueOnce({ ok: true, value: initialPage })
    const ctrl = new ConversationProjectionController({
      sessionId: sid,
      visible: true,
      projectionActive: true,
      disableAutoInterest: false,
      onNotice: h.onNotice,
      onErrorNotice: h.onErrorNotice,
      transport: h.transport,
    })
    ctrl.startListening()
    await ctrl.loadInitial()
    expect(ctrl.getSnapshot().window?.view.sessionId).toBe(sid)

    // Attempt 1 returns shifted incarnation inc2 (fails merge), Attempt 2 returns matching inc1 -> silent recovery!
    h.getConversation.mockResolvedValueOnce({
      ok: true,
      value: {
        scope: 'activities',
        sessionId: sid,
        runId,
        observation: { incarnation: inc2, sequence: 1 },
        activities: [],
        truncated: false,
      },
    })
    h.getConversation.mockResolvedValueOnce({
      ok: true,
      value: {
        scope: 'activities',
        sessionId: sid,
        runId,
        observation: { incarnation: inc1, sequence: 2 },
        activities: [],
        truncated: false,
      },
    })

    const callsBefore = h.getConversation.mock.calls.length
    await ctrl.loadActivities(runId)
    expect(h.getConversation.mock.calls.length - callsBefore).toBe(2)
    expect(ctrl.getSnapshot().activityError).toBeUndefined()

    // Unexpected page scope must NOT trigger a retry (single call, localized error key).
    h.getConversation.mockResolvedValueOnce({ ok: true, value: initialPage })
    const callsBeforeUnexpected = h.getConversation.mock.calls.length
    await ctrl.loadActivities(runId)
    expect(h.getConversation.mock.calls.length - callsBeforeUnexpected).toBe(1)
    expect(ctrl.getSnapshot().activityError).toMatchObject({
      runId,
      messageKey: 'conversation.work_log.unexpected_page',
    })
    ctrl.dispose()
  })

  it('W6: coalesces pure streaming append bursts via leading+trailing rAF and flushes synchronously on terminal complete patch', async () => {
    const h = createHarness()
    const sid = crypto.randomUUID()
    const inc = crypto.randomUUID()
    const userMsg = {
      id: crypto.randomUUID(),
      sessionId: sid,
      role: 'user' as const,
      content: 'Stream please',
      contentRevision: 1,
      state: 'complete' as const,
      sequence: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const streamMsgMeta = {
      id: crypto.randomUUID(),
      sessionId: sid,
      role: 'assistant' as const,
      agentId: 'codex' as const,
      replyToMessageId: userMsg.id,
      contentRevision: 1,
      state: 'streaming' as const,
      sequence: 2,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const streamMsg = {
      ...streamMsgMeta,
      content: 'A',
    }
    const initPage: Extract<ConversationPage, { scope: 'messages' }> = createMessagePage(
      sid,
      inc,
      2,
      {
        messages: [
          { kind: 'complete', message: userMsg, hasComments: false },
          { kind: 'complete', message: streamMsg, hasComments: false },
        ],
      },
    )
    h.getConversation.mockResolvedValue({ ok: true, value: initPage })

    const rafQueue: Array<() => void> = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(() => cb(16))
      return rafQueue.length
    }
    globalThis.cancelAnimationFrame = vi.fn<(id: number) => void>()

    try {
      const ctrl = new ConversationProjectionController({
        sessionId: sid,
        visible: true,
        projectionActive: true,
        disableAutoInterest: false,
        onNotice: h.onNotice,
        onErrorNotice: h.onErrorNotice,
        transport: h.transport,
      })
      ctrl.startListening()
      await ctrl.loadInitial()

      let emits = 0
      const unsub = ctrl.subscribe(() => {
        emits += 1
      })

      const makeStreamPatch = (seq: number, prevRev: number, text: string, complete = false) => ({
        version: 'conversation-patch-v1' as const,
        sessionId: sid,
        observation: { incarnation: inc, sequence: seq },
        session: createSession(sid),
        messages: [
          {
            mode: 'append' as const,
            previousRevision: prevRev,
            text,
            hasComments: false,
            message: {
              ...streamMsgMeta,
              contentRevision: prevRev + 1,
              state: complete ? ('complete' as const) : ('streaming' as const),
            },
          },
        ],
        runs: [],
        activities: [],
        activityStates: [],
      })

      // 4 rapid streaming deltas: leading emit (1) + coalesced into 1 pending rAF.
      h.emit(makeStreamPatch(3, 1, 'B'))
      h.emit(makeStreamPatch(4, 2, 'C'))
      h.emit(makeStreamPatch(5, 3, 'D'))
      h.emit(makeStreamPatch(6, 4, 'E'))
      expect(emits).toBe(1)
      expect(rafQueue).toHaveLength(1)

      // Trailing rAF flush delivers coalesced ABCDE in 1 extra emit (2 total instead of 4).
      rafQueue.shift()!()
      expect(emits).toBe(2)
      expect(ctrl.getSnapshot().window?.view.messages[1]?.content).toBe('ABCDE')

      // Burst followed by terminal complete patch flushes synchronously without waiting for rAF.
      h.emit(makeStreamPatch(7, 5, 'F'))
      h.emit(makeStreamPatch(8, 6, 'G', true))
      expect(ctrl.getSnapshot().window?.view.messages[1]?.content).toBe('ABCDEFG')
      expect(ctrl.getSnapshot().window?.view.messages[1]?.state).toBe('complete')

      unsub()
      ctrl.dispose()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })
})
