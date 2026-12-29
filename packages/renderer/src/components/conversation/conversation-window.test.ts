import { describe, expect, it } from 'vitest'

import type {
  AgentActivity,
  AgentRun,
  AnchoredComment,
  ConversationMessage,
  ConversationPage,
  ConversationPatch,
  FanoutBatchProjection,
  RoleDelegationSummary,
} from '@pact/contracts'

import {
  CONVERSATION_WINDOW_MESSAGES,
  conversationPatchSchema,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'

import {
  activitySegmentKey,
  collectActiveProtectedSegmentKeys,
  conversationWindowEndOrder,
  mergeActivityPage,
  mergeConversationPatch,
  mergeMessagePage,
  mergeSentComments,
  nativeRecoveryTargets,
  pruneResidentActivityState,
  windowFromPage,
} from './conversation-window'
import { projectConversationTranscriptRows } from './transcript-row-projection'

describe('native rebuild projection', () => {
  it('retains an unbound candidate across cold pages and patches without inventing a binding', () => {
    const source = page([])
    const operation = {
      id: crypto.randomUUID(),
      oldGeneration: 1,
      stage: 'unconfirmed' as const,
      provisionalNativeSessionId: 'candidate',
    }
    source.header.rebuildOperations = [{ agentId: 'claude', operation }]
    const cold = windowFromPage(source)
    expect(cold.view.nativeContexts).toEqual([])
    expect(nativeRecoveryTargets(cold.view)).toEqual([
      {
        sessionId,
        agentId: 'claude',
        context: undefined,
        run: undefined,
        rebuildOperation: operation,
      },
    ])
    const newer = patch(2)
    newer.rebuildOperations = [
      { agentId: 'claude', operation: { ...operation, stage: 'creating' } },
    ]
    const merged = mergeConversationPatch(cold, newer).window
    expect(nativeRecoveryTargets(merged.view)[0]?.rebuildOperation?.stage).toBe('creating')
    const older = page([], { observationSequence: 1 })
    older.header.rebuildOperations = []
    expect(mergeMessagePage(merged, older, 'around').view.rebuildOperations).toEqual(
      newer.rebuildOperations,
    )
    const ended = patch(3)
    ended.rebuildOperations = [
      { agentId: 'claude', operation: { ...operation, stage: 'completed' } },
    ]
    expect(nativeRecoveryTargets(mergeConversationPatch(merged, ended).window.view)).toEqual([])
  })

  it('returns one Agent target and prefers the independently projected operation', () => {
    const source = page([])
    const operation = { id: crypto.randomUUID(), oldGeneration: 2, stage: 'unconfirmed' as const }
    source.header.nativeContexts = [
      {
        sessionId,
        agentId: 'claude',
        nativeSessionId: 'old',
        state: 'unavailable',
        continuationState: 'recovery_required',
        bindingGeneration: 2,
        updatedAt: timestamp,
      },
    ]
    source.header.rebuildOperations = [{ agentId: 'claude', operation }]
    expect(nativeRecoveryTargets(windowFromPage(source).view)).toHaveLength(1)
    expect(nativeRecoveryTargets(windowFromPage(source).view)[0]?.rebuildOperation).toEqual(
      operation,
    )
  })
})

it('projects no-body artifacts when the root ends before background recording, and retains recording failures without fake cards', () => {
  const user = message(0)
  const run: AgentRun = {
    contextMode: 'incremental_handoff',
    id: crypto.randomUUID(),
    sessionId,
    userMessageId: user.id,
    agentId: 'codex',
    status: 'running',
    dispatchPhase: 'accepted',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  run.workspaceChanges = {
    id: crypto.randomUUID(),
    runId: run.id,
    sessionId,
    projectId: crypto.randomUUID(),
    agentId: 'codex',
    state: 'recording',
    revision: 1,
    fileCount: 1,
    additions: 2,
    deletions: 1,
    undoUnavailableReason: null,
    createdAt: timestamp,
    finalizedAt: null,
  }
  const running = patch(2)
  running.runs = [run]
  const first = mergeConversationPatch(windowFromPage(page([user])), running).window
  expect(first.runArtifacts ?? []).toEqual([])
  const terminal = patch(3)
  terminal.runs = [{ ...run, status: 'completed', dispatchPhase: 'ended' }]
  const ended = mergeConversationPatch(first, terminal).window
  expect(ended.runArtifacts).toEqual([
    { userMessageId: user.id, agentId: 'codex', latestRunId: run.id, totalCount: 1 },
  ])
  const unavailable = patch(4)
  unavailable.runs = [
    {
      ...terminal.runs[0]!,
      workspaceChanges: undefined,
      workspaceRecordingUnavailableReason: 'The saved change recording is unavailable.',
    },
  ]
  const warning = mergeConversationPatch(ended, unavailable).window
  expect(warning.runArtifacts ?? []).toEqual([])
  expect(warning.view.runs).toEqual([])

  // Abandoned attempts without workspaceChanges must still remain visible artifacts.
  const abandoned = patch(5)
  abandoned.runs = [
    {
      ...terminal.runs[0]!,
      workspaceChanges: undefined,
      controlDisposition: 'abandoned',
    },
  ]
  const abandonedWindow = mergeConversationPatch(warning, abandoned).window
  expect(abandonedWindow.runArtifacts).toEqual([
    { userMessageId: user.id, agentId: 'codex', latestRunId: run.id, totalCount: 1 },
  ])

  // F4a: Expanded artifactHistory prunes earlier runs that turn non-artifact.
  const earlierRun: AgentRun = {
    ...terminal.runs[0]!,
    id: crypto.randomUUID(),
    createdAt: '2026-09-25T23:59:00.000Z',
    updatedAt: '2026-09-25T23:59:00.000Z',
  }
  const latestRun: AgentRun = {
    ...terminal.runs[0]!,
    id: crypto.randomUUID(),
    createdAt: '2026-09-26T00:01:00.000Z',
    updatedAt: '2026-09-26T00:01:00.000Z',
  }
  const withTwoArtifacts: typeof ended = {
    ...ended,
    view: {
      ...ended.view,
      observation: { incarnation, sequence: 10 },
      runs: [earlierRun, latestRun],
    },
    runArtifacts: [
      { userMessageId: user.id, agentId: 'codex', latestRunId: latestRun.id, totalCount: 2 },
    ],
    artifactHistory: {
      userMessageId: user.id,
      agentId: 'codex',
      runIds: [earlierRun.id],
    },
  }
  const demoteEarlier = patch(11)
  demoteEarlier.runs = [
    {
      ...earlierRun,
      workspaceChanges: undefined,
      workspaceRecordingUnavailableReason: 'Unavailable.',
    },
  ]
  const afterDemote = mergeConversationPatch(withTwoArtifacts, demoteEarlier).window
  expect(afterDemote.runArtifacts).toEqual([
    { userMessageId: user.id, agentId: 'codex', latestRunId: latestRun.id, totalCount: 1 },
  ])
  expect(afterDemote.artifactHistory).toBeUndefined()

  // F4b: Authoritative 'around' resync with empty runArtifacts clears stale groups and old workspaceChanges runs.
  const resyncPage: MessagePage = {
    ...page([user]),
    observation: { incarnation, sequence: 12 },
    runs: [],
    runArtifacts: [],
  }
  const resynced = mergeMessagePage(withTwoArtifacts, resyncPage, 'around')
  expect(resynced.runArtifacts).toEqual([])
  expect(resynced.artifactHistory).toBeUndefined()
  expect(resynced.view.runs).toEqual([])
})

type MessagePage = Extract<ConversationPage, { scope: 'messages' }>

const sessionId = crypto.randomUUID()
const incarnation = crypto.randomUUID()
const timestamp = '2026-09-26T00:00:00.000Z'

it('keeps pre-steer frozen segment visible alongside post-steer segment across settled transitions', () => {
  const user = message(0),
    frozen = message(1, 'Frozen response'),
    steerUser = message(2, 'Follow-up steer'),
    answer = message(3, 'Complete answer')
  const run: AgentRun = {
    contextMode: 'incremental_handoff',
    id: crypto.randomUUID(),
    sessionId,
    userMessageId: user.id,
    agentId: 'codex',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    nativeEffectsState: 'settled',
    steerSummary: {
      settled: true,
      lastInputMessageId: steerUser.id,
      lastInputSequence: 2,
      activeSegmentOrdinal: 1,
      hasActiveSegmentBody: true,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  frozen.runId = run.id
  frozen.segmentOrdinal = 0
  frozen.segmentFrozen = true
  answer.runId = run.id
  answer.segmentOrdinal = 1
  const initial = page([user, frozen, steerUser, answer])
  initial.runs = [run]
  const current = windowFromPage(initial)
  const update = patch(2)
  update.runs = [
    {
      ...run,
      nativeEffectsState: 'unknown',
      steerSummary: { ...run.steerSummary!, settled: false },
    },
  ]
  const changed = mergeConversationPatch(current, update)
  expect(changed.window.view.messages.map((item) => item.id)).toEqual([
    user.id,
    frozen.id,
    steerUser.id,
    answer.id,
  ])
  expect(changed.window.view.messages.find((item) => item.id === frozen.id)?.content).toBe(
    'Frozen response',
  )
  expect(changed.window.view.messages.find((item) => item.id === answer.id)?.content).toBe(
    'Complete answer',
  )
})

function message(sequence: number, content = `Message ${sequence}`): ConversationMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    role: sequence % 2 === 0 ? 'user' : 'assistant',
    content,
    contentRevision: 0,
    state: 'complete',
    sequence,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function page(
  messages: ConversationMessage[],
  options: {
    observationSequence?: number
    pageIncarnation?: string
    hasOlder?: boolean
    hasNewer?: boolean
  } = {},
): MessagePage {
  return {
    scope: 'messages',
    sessionId,
    observation: {
      incarnation: options.pageIncarnation ?? incarnation,
      sequence: options.observationSequence ?? 1,
    },
    header: {
      session: {
        id: sessionId,
        title: 'Conversation window fixture',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: timestamp,
      },
      commentsRevision: 0,
    },
    messages: messages.map((item) => ({
      kind: 'complete',
      message: item,
      hasComments: false,
    })),
    runs: [],
    hasOlder: options.hasOlder ?? false,
    hasNewer: options.hasNewer ?? false,
  }
}

function patch(
  sequence: number,
  messages: ConversationPatch['messages'] = [],
  patchIncarnation = incarnation,
  activities: ConversationPatch['activities'] = [],
): ConversationPatch {
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: { incarnation: patchIncarnation, sequence },
    session: {
      id: sessionId,
      title: 'Conversation window fixture',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      updatedAt: timestamp,
    },
    messages,
    runs: [],
    activities,
    activityStates: [],
  }
}

function withActivityRun(
  source: MessagePage,
  runId: string,
  status: AgentRun['status'] = 'running',
): MessagePage {
  const first = source.messages[0]!.message
  first.runId = runId
  source.runs = [
    {
      contextMode: 'incremental_handoff',
      id: runId,
      sessionId,
      userMessageId: first.id,
      agentId: 'codex',
      status,
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]
  source.header.latestRun = source.runs[0]
  return source
}

function messageChange(
  source: ConversationMessage,
  mode: ConversationPatch['messages'][number]['mode'],
  text?: string,
  previousRevision?: number,
): ConversationPatch['messages'][number] {
  const { content: _content, ...metadata } = source
  return {
    message: metadata,
    mode,
    ...(text === undefined ? {} : { text }),
    ...(previousRevision === undefined ? {} : { previousRevision }),
    hasComments: false,
  }
}

function sentComment(messageId: string): AnchoredComment {
  return {
    id: crypto.randomUUID(),
    sessionId,
    body: 'Review this text.',
    anchor: {
      type: 'message',
      messageId,
      contentHash: 'a'.repeat(64),
      textBasis: 'markdown-visible-v2',
      startOffset: 0,
      endOffset: 4,
      quote: 'text',
    },
    status: 'sent',
    position: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    sentWithMessageId: messageId,
  }
}

describe('Conversation resident window', () => {
  it('keeps the manual work log through another active Run and rejects foreign pages, then releases it on eviction', () => {
    const oldId = crypto.randomUUID(),
      nextId = crypto.randomUUID()
    const initialPage = withActivityRun(page([message(0)]), oldId, 'completed')
    const nextUser = message(1)
    nextUser.runId = nextId
    initialPage.messages.push({
      kind: 'complete',
      message: nextUser,
      workLogSummary: {
        segmentOrdinal: 0,
        toolSteps: 1,
        failedSteps: 0,
        interruptedSteps: 0,
        hasThinking: false,
        startedAt: timestamp,
      },
      hasComments: false,
    })
    const next: AgentRun = {
      ...initialPage.runs[0]!,
      id: nextId,
      userMessageId: nextUser.id,
      agentId: 'claude',
      status: 'running',
    }
    initialPage.runs.push(next)
    initialPage.header.latestRun = next
    const source = windowFromPage(initialPage)
    const oldKey = activitySegmentKey(oldId, 0)
    source.activitySegments = {
      [oldKey]: {
        key: oldKey,
        runId: oldId,
        segmentOrdinal: 0,
        manual: true,
        truncated: false,
        observation: source.view.observation,
        lastUsedAt: 1,
      },
    }
    const activity: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId,
      runId: oldId,
      agentId: 'codex',
      kind: 'tool',
      title: 'Frozen step',
      nativeId: 'frozen-step',
      detailRevision: 0,
      status: 'completed',
      sequence: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const opened = mergeActivityPage(source, {
      scope: 'activities',
      sessionId,
      runId: oldId,
      segmentOrdinal: 0,
      observation: { incarnation, sequence: 1 },
      activities: [{ kind: 'complete', activity }],
      truncated: false,
    })!
    const update = patch(2)
    update.runs = [next]
    update.latestRunId = nextId
    const retained = mergeConversationPatch(opened, update).window
    expect(retained.activitySegments[oldKey]).toMatchObject({ runId: oldId, manual: true })
    expect(retained.view.activities).toEqual([activity])
    expect(
      mergeActivityPage(retained, {
        scope: 'activities',
        sessionId,
        runId: nextId,
        segmentOrdinal: 0,
        observation: { incarnation: crypto.randomUUID(), sequence: 2 },
        activities: [],
        truncated: false,
      }),
    ).toBeUndefined()
    const around = withActivityRun(page([nextUser], { observationSequence: 3 }), nextId)
    const evicted = mergeMessagePage(retained, around, 'around')
    expect(evicted.activitySegments[oldKey]).toBeUndefined()
    expect(evicted.view.activities).toEqual([])
    expect(evicted.activityMeta).toEqual({})
    expect(
      mergeActivityPage(evicted, {
        scope: 'activities',
        sessionId,
        runId: oldId,
        segmentOrdinal: 0,
        observation: { incarnation, sequence: 1 },
        activities: [{ kind: 'complete', activity }],
        truncated: false,
      }),
    ).toBeUndefined()
  })
  it.each(['completed', 'failed', 'interrupted'] as const)(
    'keeps same-Run Work log across page replacement and settles %s metadata',
    (status) => {
      const runId = crypto.randomUUID(),
        activityId = crypto.randomUUID(),
        source = message(1)
      source.runId = runId
      const run: AgentRun = {
        contextMode: 'incremental_handoff',
        id: runId,
        sessionId,
        userMessageId: crypto.randomUUID(),
        agentId: 'codex',
        status: 'running',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      const initialPage = page([source])
      initialPage.header.latestRun = run
      initialPage.runs = [run]
      const activity: AgentActivity = {
        id: activityId,
        sessionId,
        runId,
        agentId: 'codex',
        nativeId: 'detail',
        kind: 'reasoning',
        title: 'Reasoning',
        status: 'running',
        sequence: 1,
        detailRevision: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      const initial = mergeActivityPage(windowFromPage(initialPage), {
        scope: 'activities',
        sessionId,
        runId,
        observation: { incarnation, sequence: 1 },
        truncated: false,
        activities: [
          { kind: 'oversized', activity, detailBytes: 140_000, preview: 'old', previewChars: 3 },
        ],
      })!
      const updated = page([source], { observationSequence: 2 })
      updated.header.latestRun = { ...run, status }
      updated.runs = [updated.header.latestRun]
      const next = mergeMessagePage(initial, updated, 'around')
      const expected = status === 'completed' ? 'completed' : 'failed'
      expect(next.view.activities).toHaveLength(1)
      expect(next.activitySegments[activitySegmentKey(runId, 0)]?.runId).toBe(runId)
      expect(next.view.activities[0]?.status).toBe(expected)
      expect(next.activityMeta[activityId]?.activity.status).toBe(expected)
      const reset = { ...updated, observation: { incarnation: crypto.randomUUID(), sequence: 1 } }
      expect(mergeMessagePage(initial, reset, 'around').view.activities).toEqual([])
      const unrelated = page([message(3)], { observationSequence: 2 })
      unrelated.header.latestRun = { ...run, id: crypto.randomUUID(), status: 'completed' }
      expect(mergeMessagePage(initial, unrelated, 'around').view.activities).toEqual([])
    },
  )
  it('keeps unseen new replies outside a historical reading window without empty rows', () => {
    const history = [message(0), message(1)]
    const current = windowFromPage(page(history, { hasNewer: true }))
    const next = message(3, 'New answer')
    next.replyToMessageId = history[0]!.id
    const merged = mergeConversationPatch(
      current,
      patch(2, [
        {
          message: next,
          mode: 'replace',
          text: next.content,
          hasComments: false,
        },
      ]),
    )
    expect(merged.window.view.messages).toEqual(history)
    expect(merged.window.messageMeta[next.id]).toBeUndefined()
    expect(merged.resyncMessages).toBe(false)
  })
  it('keeps a new interrupted partial reply introduced after an around-page was read', () => {
    const original = message(0, 'Question')
    const waiting = windowFromPage(page([original], { observationSequence: 2 }))
    const run: AgentRun = {
      contextMode: 'incremental_handoff',
      id: crypto.randomUUID(),
      sessionId,
      userMessageId: original.id,
      agentId: 'codex',
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const partial = { ...message(1, 'Partial reply'), runId: run.id, state: 'streaming' as const }
    const addedPatch = patch(3, [messageChange(partial, 'replace', partial.content)])
    addedPatch.runs = [run]
    const added = mergeConversationPatch(waiting, addedPatch).window
    const terminalPatch = patch(4, [messageChange({ ...partial, state: 'incomplete' }, 'metadata')])
    terminalPatch.runs = [
      { ...run, status: 'interrupted' },
      { ...run, id: crypto.randomUUID(), status: 'completed' },
    ]
    terminalPatch.latestRunId = terminalPatch.runs[1]!.id
    const stopped = mergeConversationPatch(added, terminalPatch).window
    const merged = mergeMessagePage(stopped, page([original], { observationSequence: 2 }), 'around')
    expect(merged.view.messages).toHaveLength(2)
    expect(merged.view.messages[1]).toMatchObject({ content: 'Partial reply', state: 'incomplete' })
    expect(merged.view.runs).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: run.id, status: 'interrupted' })]),
    )
  })
  it('recovers invalidated text from an in-flight page while preserving newer terminal metadata', () => {
    const source = message(0, 'Old body')
    const corrected = { ...source, content: 'Correct final body', contentRevision: 1 }
    const invalidated = mergeConversationPatch(
      windowFromPage(page([source])),
      patch(2, [messageChange(corrected, 'invalidate')]),
    ).window
    const terminal = mergeConversationPatch(
      invalidated,
      patch(3, [messageChange({ ...corrected, state: 'incomplete' }, 'metadata')]),
    ).window
    const recovered = mergeMessagePage(
      terminal,
      page([corrected], { observationSequence: 2 }),
      'around',
    )
    expect(recovered.view.messages[0]).toMatchObject({
      content: 'Correct final body',
      contentRevision: 1,
      state: 'incomplete',
    })
  })

  it.each(['append', 'advance'] as const)(
    'does not certify a stale page after an unapplied %s',
    (mode) => {
      const source = message(0, 'Old')
      const revisionOne = { ...source, content: 'Revision one', contentRevision: 1 }
      const invalid = mergeConversationPatch(
        windowFromPage(page([source])),
        patch(2, [messageChange(revisionOne, 'invalidate')]),
      ).window
      const newer = mergeConversationPatch(
        invalid,
        patch(3, [
          messageChange(
            { ...source, contentRevision: 2 },
            mode,
            mode === 'append' ? ' and two' : undefined,
            1,
          ),
        ]),
      ).window
      const stale = mergeMessagePage(
        newer,
        page([revisionOne], { observationSequence: 2 }),
        'around',
      )
      expect(stale.messageMeta[source.id]?.bodyResync).toBe(true)
      const fresh = mergeMessagePage(
        stale,
        page([{ ...source, content: 'Revision two', contentRevision: 2 }], {
          observationSequence: 3,
        }),
        'around',
      )
      expect(fresh.view.messages[0]?.content).toBe('Revision two')
      expect(fresh.messageMeta[source.id]?.bodyResync).toBeUndefined()
    },
  )

  it('recovers Activity detail from a late page without losing terminal metadata or newer steps', () => {
    const runId = crypto.randomUUID()
    const activity: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId,
      runId,
      agentId: 'codex',
      nativeId: 'invalid-detail',
      kind: 'reasoning',
      title: 'Reasoning',
      detailRevision: 0,
      status: 'running',
      sequence: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const initial = mergeActivityPage(windowFromPage(withActivityRun(page([message(0)]), runId)), {
      scope: 'activities',
      sessionId,
      observation: { incarnation, sequence: 1 },
      runId,
      activities: [{ kind: 'complete', activity: { ...activity, detail: 'Old' } }],
      truncated: false,
    })!
    const invalid = mergeConversationPatch(
      initial,
      patch(2, [], incarnation, [
        { activity: { ...activity, detailRevision: 1 }, mode: 'invalidate' },
      ]),
    ).window
    const terminal = mergeConversationPatch(
      invalid,
      patch(3, [], incarnation, [
        { activity: { ...activity, detailRevision: 1, status: 'completed' }, mode: 'metadata' },
      ]),
    ).window
    const corrected = mergeActivityPage(terminal, {
      scope: 'activities',
      sessionId,
      observation: { incarnation, sequence: 2 },
      runId,
      activities: [
        { kind: 'complete', activity: { ...activity, detailRevision: 1, detail: 'Final detail' } },
      ],
      truncated: false,
    })!
    expect(corrected.view.activities[0]).toMatchObject({
      detail: 'Final detail',
      detailRevision: 1,
      status: 'completed',
    })
    expect(corrected.activityBodyResync).toEqual({})
  })
  it('keeps at most 100 Messages while moving backward through history', () => {
    const recent = Array.from({ length: CONVERSATION_WINDOW_MESSAGES }, (_, index) =>
      message(index + 25),
    )
    const older = Array.from({ length: 25 }, (_, index) => message(index))
    const current = windowFromPage(
      page(recent, { observationSequence: 2, hasOlder: true, hasNewer: false }),
    )

    const merged = mergeMessagePage(
      current,
      page(older, { observationSequence: 3, hasNewer: true }),
      'older',
    )

    expect(merged.view.messages).toHaveLength(CONVERSATION_WINDOW_MESSAGES)
    expect(merged.view.messages[0]?.sequence).toBe(0)
    expect(merged.view.messages.at(-1)?.sequence).toBe(99)
    expect(merged.hasNewer).toBe(true)
  })

  it('does not let an older page overwrite a newer streamed Message', () => {
    const identity = crypto.randomUUID()
    const streamed = { ...message(7, 'new streamed text'), id: identity }
    const stale = { ...message(7, 'old persisted text'), id: identity }
    const current = windowFromPage(page([streamed], { observationSequence: 9 }))

    const merged = mergeMessagePage(current, page([stale], { observationSequence: 4 }), 'around')

    expect(merged.view.messages).toMatchObject([{ id: identity, content: 'new streamed text' }])
    expect(merged.view.observation.sequence).toBe(9)
  })

  it('rejects an older-history page from a replaced repository incarnation', () => {
    const current = windowFromPage(page([message(25)], { observationSequence: 2 }))
    const stalePage = page([message(0)], {
      pageIncarnation: crypto.randomUUID(),
      observationSequence: 1,
      hasOlder: false,
    })

    expect(mergeMessagePage(current, stalePage, 'older')).toBe(current)
  })

  it('applies ordered text Patches once and requests resync for gaps', () => {
    const initial = message(0, 'First')
    const current = windowFromPage(page([initial]))
    const appended = { ...initial, contentRevision: 1, updatedAt: timestamp }

    const applied = mergeConversationPatch(
      current,
      patch(2, [messageChange(appended, 'append', ' second', 0)]),
    )
    expect(applied.applied).toBe(true)
    expect(applied.window.view.messages[0]?.content).toBe('First second')

    const duplicate = mergeConversationPatch(
      applied.window,
      patch(2, [messageChange(appended, 'append', ' second', 0)]),
    )
    expect(duplicate.applied).toBe(false)
    expect(duplicate.resyncMessages).toBe(false)

    const gap = mergeConversationPatch(applied.window, patch(4))
    // Gap metadata is authoritative; only dependent body edits await resync.
    expect(gap.applied).toBe(true)
    expect(gap.window.view.messages[0]?.content).toBe('First second')
    expect(gap.window.view.observation.sequence).toBe(4)
    expect(gap.resyncMessages).toBe(true)
  })

  it('switches an inline Message to a bounded preview when accumulated appends cross the limit', () => {
    const initial = message(0, 'a'.repeat(120 * 1024))
    const current = windowFromPage(page([initial]))
    const nextMessage = { ...initial, contentRevision: 1, updatedAt: timestamp }
    const merged = mergeConversationPatch(
      current,
      patch(2, [messageChange(nextMessage, 'append', 'b'.repeat(16 * 1024), 0)]),
    )
    expect(merged.window.view.messages[0]?.content).toBe('')
    expect(merged.window.messageMeta[initial.id]?.oversized).toMatchObject({
      contentBytes: expect.any(Number),
      previewChars: 2_048,
    })
  })

  it('preserves the bounded preview when an oversized Message receives metadata updates', () => {
    const oversized = message(0, 'Preview only')
    const current = windowFromPage(page([oversized]))
    const metadataPatch = patch(2, [messageChange(oversized, 'metadata')])
    current.messageMeta[oversized.id] = {
      hasComments: false,
      oversized: {
        kind: 'oversized',
        message: (() => {
          const { content: _content, ...metadata } = oversized
          return metadata
        })(),
        contentBytes: 200_000,
        preview: 'Preview only',
        previewChars: 12,
        hasComments: false,
      },
    }
    current.view.messages[0] = { ...oversized, content: '' }
    const merged = mergeConversationPatch(current, metadataPatch)
    expect(merged.window.messageMeta[oversized.id]?.oversized).toMatchObject({
      preview: 'Preview only',
      contentBytes: 200_000,
    })
  })

  it('rebuilds the descriptor when an oversized Message is replaced by short text', () => {
    const oversized = message(0, 'Preview only')
    const current = windowFromPage(page([oversized]))
    current.view.messages[0] = { ...oversized, content: '' }
    current.messageMeta[oversized.id] = {
      hasComments: false,
      oversized: {
        kind: 'oversized',
        message: (() => {
          const { content: _content, ...metadata } = oversized
          return metadata
        })(),
        contentBytes: 200_000,
        preview: 'Preview only',
        previewChars: 12,
        hasComments: false,
      },
    }
    const merged = mergeConversationPatch(
      current,
      patch(2, [messageChange(oversized, 'replace', 'Short replacement')]),
    )
    expect(merged.window.view.messages[0]?.content).toBe('Short replacement')
    expect(merged.window.messageMeta[oversized.id]?.oversized).toBeUndefined()
  })

  it('keeps oversized Message and Work log descriptors bounded at initial projection', () => {
    const oversized = message(0, 'ignored')
    const oversizedPage = page([])
    oversizedPage.messages = [
      {
        kind: 'oversized',
        message: (() => {
          const { content: _content, ...metadata } = oversized
          return metadata
        })(),
        contentBytes: 200_000,
        preview: 'Message preview',
        previewChars: 16,
        hasComments: false,
      },
    ]
    const current = windowFromPage(oversizedPage)
    expect(current.view.messages[0]).toMatchObject({ id: oversized.id, content: '' })
    expect(current.messageMeta[oversized.id]?.oversized).toMatchObject({
      contentBytes: 200_000,
      preview: 'Message preview',
    })

    const runId = crypto.randomUUID()
    current.view.messages[0]!.runId = runId
    current.view.runs = withActivityRun(page([message(0)]), runId).runs
    const activity: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId,
      runId,
      agentId: 'codex',
      nativeId: 'oversized-detail',
      kind: 'reasoning',
      title: 'Reasoning',
      detailRevision: 1,
      status: 'completed',
      sequence: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const activityPage = {
      scope: 'activities' as const,
      sessionId,
      observation: { incarnation, sequence: 2 },
      runId,
      activities: [
        {
          kind: 'oversized' as const,
          activity,
          detailBytes: 200_000,
          preview: 'Detail preview',
          previewChars: 14,
        },
      ],
      truncated: false,
    }
    const withActivity = mergeActivityPage(current, activityPage)
    expect(withActivity?.activityMeta[activity.id]).toMatchObject({
      detailBytes: 200_000,
      preview: 'Detail preview',
    })

    const activityPatch = patch(3, [], incarnation, [
      {
        activity: { ...activity, detailRevision: 2 },
        mode: 'append',
        detail: 'x'.repeat(16 * 1024),
        previousRevision: 1,
      },
    ])
    const crossed = withActivity ? mergeConversationPatch(withActivity, activityPatch) : undefined
    expect(crossed?.window.activityMeta[activity.id]).toMatchObject({
      detailBytes: expect.any(Number),
      previewChars: 14,
    })
  })

  it('requests resync for a new repository incarnation or invalidated Message body', () => {
    const initial = message(0, 'First')
    const current = windowFromPage(page([initial]))
    expect(mergeConversationPatch(current, patch(2, [], crypto.randomUUID()))).toMatchObject({
      applied: false,
      resyncMessages: true,
    })
    expect(
      mergeConversationPatch(current, patch(2, [messageChange(initial, 'invalidate')])),
    ).toMatchObject({ applied: true, resyncMessages: true })
  })

  it('resynchronizes an inline body after advance, but keeps an existing bounded preview', () => {
    const source = message(0, 'Original body')
    const current = windowFromPage(page([source]))
    const change = {
      ...messageChange({ ...source, contentRevision: 1 }, 'advance', undefined, 0),
      contentBytes: 200_000,
    }
    const advanced = conversationPatchSchema.parse(patch(2, [change]))
    expect(mergeConversationPatch(current, advanced).resyncMessages).toBe(true)

    const oversizedPage = page([])
    const { content: _content, ...metadata } = source
    oversizedPage.messages = [
      {
        kind: 'oversized',
        message: metadata,
        contentBytes: 150_000,
        preview: 'Original body',
        previewChars: 13,
        hasComments: false,
      },
    ]
    const bounded = mergeConversationPatch(windowFromPage(oversizedPage), advanced)
    expect(bounded.resyncMessages).toBe(false)
    expect(bounded.window.messageMeta[source.id]?.oversized).toMatchObject({
      contentBytes: 200_000,
      preview: 'Original body',
      message: { contentRevision: 1 },
    })
    expect(
      mergeConversationPatch(bounded.window, conversationPatchSchema.parse(patch(3, [change])))
        .resyncMessages,
    ).toBe(true)
  })

  it('bounds cumulative Activity text through legal Patches and clears the descriptor on replacement', () => {
    const runId = crypto.randomUUID()
    const activity: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId,
      runId,
      agentId: 'codex',
      nativeId: 'growing-detail',
      kind: 'reasoning',
      title: 'Reasoning',
      detailRevision: 0,
      status: 'running',
      sequence: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    let current = mergeActivityPage(windowFromPage(withActivityRun(page([message(0)]), runId)), {
      scope: 'activities',
      sessionId,
      observation: { incarnation, sequence: 1 },
      runId,
      activities: [{ kind: 'complete', activity: { ...activity, detail: 'x'.repeat(120 * 1024) } }],
      truncated: false,
    })!
    const crossing = conversationPatchSchema.parse(
      patch(2, [], incarnation, [
        {
          activity: { ...activity, detailRevision: 1 },
          mode: 'append',
          previousRevision: 0,
          detail: 'x'.repeat(16 * 1024),
        },
      ]),
    )
    current = mergeConversationPatch(current, crossing).window
    expect(current.activityMeta[activity.id]).toMatchObject({
      detailBytes: 136 * 1024,
      previewChars: 2048,
    })
    expect(current.view.activities[0]?.detail).toHaveLength(2048)
    const advanced = mergeConversationPatch(
      current,
      conversationPatchSchema.parse(
        patch(3, [], incarnation, [
          {
            activity: { ...activity, detailRevision: 2 },
            mode: 'advance',
            previousRevision: 1,
            detailBytes: 200_000,
          },
        ]),
      ),
    )
    expect(advanced.resyncActivitySegments).toEqual([])
    expect(advanced.window.activityMeta[activity.id]?.activity.detailRevision).toBe(2)
    const replaced = mergeConversationPatch(
      advanced.window,
      conversationPatchSchema.parse(
        patch(4, [], incarnation, [
          {
            activity: { ...activity, detailRevision: 3 },
            mode: 'replace',
            detail: 'Short final detail',
          },
        ]),
      ),
    )
    expect(replaced.window.activityMeta[activity.id]).toBeUndefined()
    expect(replaced.window.view.activities[0]?.detail).toBe('Short final detail')
  })

  it('attaches sent Comments only to resident Messages and records empty loaded results', () => {
    const first = message(0)
    const second = message(1)
    const absentId = crypto.randomUUID()
    const current = windowFromPage(page([first, second]))
    const firstComment = sentComment(first.id)
    const absentComment = sentComment(absentId)

    const merged = mergeSentComments(
      current,
      [first.id, second.id, absentId],
      [firstComment, absentComment],
    )

    expect(merged.sentCommentsByMessage).toEqual({
      [first.id]: [firstComment],
      [second.id]: [],
    })
    expect(merged.loadedCommentMessageIds).toEqual({ [first.id]: true, [second.id]: true })
  })

  it('projects running activities of a user_stopped run as neutral interrupted instead of failed', () => {
    const user = message(0)
    const runId = crypto.randomUUID()
    const run: AgentRun = {
      contextMode: 'incremental_handoff',
      id: runId,
      sessionId,
      userMessageId: user.id,
      agentId: 'codex',
      status: 'running',
      dispatchPhase: 'accepted',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const activity: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId,
      runId,
      agentId: 'codex',
      nativeId: 'tool-running-on-stop',
      kind: 'tool',
      title: 'Running tests',
      detailRevision: 0,
      status: 'running',
      sequence: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const active = mergeActivityPage(windowFromPage(withActivityRun(page([user]), runId)), {
      scope: 'activities',
      sessionId,
      observation: { incarnation, sequence: 1 },
      runId,
      activities: [{ kind: 'complete', activity }],
      truncated: false,
    })!
    const stoppedPage = withActivityRun(
      page([user], { observationSequence: 2 }),
      runId,
      'interrupted',
    )
    const stoppedRun: AgentRun = {
      ...run,
      status: 'interrupted',
      failureKind: 'user_stopped',
      dispatchPhase: 'ended',
      nativeOutcome: 'interrupted',
    }
    stoppedPage.runs = [stoppedRun]
    stoppedPage.header.latestRun = stoppedRun
    const stopped = mergeMessagePage(active, stoppedPage, 'around')
    expect(stopped.view.activities[0]?.status).toBe('interrupted')
    const patched = mergeConversationPatch(active, {
      ...patch(2),
      activityStates: [{ runId, status: 'interrupted' }],
    }).window
    expect(patched.view.activities[0]?.status).toBe('interrupted')
  })

  it('clears loopBreaker when an authoritative new-incarnation page omits it, while keeping it for older same-incarnation pages', () => {
    const user = message(0)
    const initialPage = page([user], { observationSequence: 4 })
    initialPage.header.loopBreaker = {
      status: 'warning',
      autoPauseEnabled: true,
      reason: 'repeat_tool',
      repeatCount: 3,
      updatedAt: timestamp,
    }
    const current = windowFromPage(initialPage)
    expect(current.view.loopBreaker?.status).toBe('warning')

    const olderSameIncarnation = page([user], { observationSequence: 2 })
    expect(mergeMessagePage(current, olderSameIncarnation, 'around').view.loopBreaker).toEqual(
      initialPage.header.loopBreaker,
    )

    const restartedPage = page([user], {
      pageIncarnation: crypto.randomUUID(),
      observationSequence: 1,
    })
    expect(mergeMessagePage(current, restartedPage, 'around').view.loopBreaker).toBeUndefined()
  })

  it('protects all concurrent active fan-out segments from LRU eviction in pruneResidentActivityState', () => {
    const activeRuns = Array.from({ length: 4 }, (_, i) => ({
      id: crypto.randomUUID(),
      sessionId,
      userMessageId: crypto.randomUUID(),
      agentId: 'codex' as const,
      contextMode: 'clean_brief' as const,
      status: 'running' as const,
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      roleSlug: `spec-${i}`,
    }))
    const idleRunIds = Array.from({ length: 5 }, () => crypto.randomUUID())
    const retainedRunIds = new Set([...activeRuns.map((r) => r.id), ...idleRunIds])
    const activitySegments: Record<
      string,
      {
        key: string
        runId: string
        segmentOrdinal: number
        truncated: boolean
        observation: { incarnation: string; sequence: number }
        lastUsedAt: number
      }
    > = {}
    activeRuns.forEach((run, idx) => {
      const key = activitySegmentKey(run.id, 0)
      activitySegments[key] = {
        key,
        runId: run.id,
        segmentOrdinal: 0,
        truncated: false,
        observation: { incarnation, sequence: 1 },
        lastUsedAt: idx + 1,
      }
    })
    idleRunIds.forEach((runId, idx) => {
      const key = activitySegmentKey(runId, 0)
      activitySegments[key] = {
        key,
        runId,
        segmentOrdinal: 0,
        truncated: false,
        observation: { incarnation, sequence: 1 },
        lastUsedAt: 100 + idx,
      }
    })

    const protectedKeys = collectActiveProtectedSegmentKeys(activeRuns)
    const pruned = pruneResidentActivityState({
      activities: [],
      activityMeta: {},
      activityBodyResync: {},
      activitySegments,
      retainedRunIds,
      protectedSegmentKeys: protectedKeys,
    })
    expect(Object.keys(pruned.activitySegments)).toHaveLength(6)
    for (const run of activeRuns) {
      expect(pruned.activitySegments[activitySegmentKey(run.id, 0)]).toBeDefined()
    }
  })

  it('retains all concurrent active fan-out specialist runs across windowFromPage, incremental patches, activity deltas, gaps, and page resyncs', () => {
    const user = message(0)
    const leadRunId = crypto.randomUUID()
    const batchId = crypto.randomUUID()
    const run1Id = crypto.randomUUID()
    const run2Id = crypto.randomUUID()
    const run3Id = crypto.randomUUID()
    const run4Id = crypto.randomUUID()
    const del1Id = crypto.randomUUID()
    const del2Id = crypto.randomUUID()
    const del3Id = crypto.randomUUID()

    const makeSpecRun = (
      id: string,
      delegationId: string,
      status: 'running' | 'completed' = 'running',
    ): AgentRun => ({
      id,
      sessionId,
      userMessageId: user.id,
      agentId: 'codex',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      roleDisplayName: 'Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      delegationId,
      fanoutBatchId: batchId,
      status,
      attemptCount: 1,
      settingsRevision: 1,
      model: 'gpt-5.3-codex',
      effort: 'high',
      createdAt: timestamp,
      updatedAt: timestamp,
    })

    const makeDel = (
      id: string,
      specialistRunId: string,
      ordinal: number,
      status: 'running' | 'completed' = 'running',
    ) => ({
      id,
      sessionId,
      rootUserMessageId: user.id,
      parentRunId: leadRunId,
      fanoutBatchId: batchId,
      turnSequenceOrdinal: ordinal,
      targetRoleId: 'builtin:advisor',
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex' as const,
      capability: 'read_only' as const,
      turnWriteAccess: 'read_only' as const,
      contextMode: 'clean_brief' as const,
      status,
      goal: `Check target ${ordinal}`,
      doneCriteria: 'Report findings',
      specialistRunId,
      createdAt: timestamp,
      updatedAt: timestamp,
    })

    const run1 = makeSpecRun(run1Id, del1Id, 'running')
    const run2 = makeSpecRun(run2Id, del2Id, 'running')
    const del1 = makeDel(del1Id, run1Id, 1, 'running')
    const del2 = makeDel(del2Id, run2Id, 2, 'running')

    // 1. Initial page with 2 active fan-out runs (no assistant messages yet): windowFromPage + boundRunArtifacts keep BOTH.
    const initialPage = page([user], { observationSequence: 1 })
    initialPage.runs = [run1, run2]
    initialPage.header.latestRun = run2
    initialPage.header.delegations = [del1, del2]
    const initialWindow = windowFromPage(initialPage)
    expect(initialWindow.view.runs.map((r) => r.id).toSorted()).toEqual([run1Id, run2Id].toSorted())

    // 2. Patch 2 adds a 3rd specialist run (patch.runs only carries the new run): run1 and run2 MUST NOT be evicted!
    const run3 = makeSpecRun(run3Id, del3Id, 'running')
    const del3 = makeDel(del3Id, run3Id, 3, 'running')
    const afterThird = mergeConversationPatch(initialWindow, {
      ...patch(2),
      runs: [run3],
      latestRunId: run3Id,
      delegations: [del1, del2, del3],
    }).window
    expect(afterThird.view.runs.map((r) => r.id).toSorted()).toEqual(
      [run1Id, run2Id, run3Id].toSorted(),
    )

    // 3. Streaming activity delta for run1 is admitted because run1 was retained in view.runs.
    const act1Id = crypto.randomUUID()
    const afterAct1 = mergeConversationPatch(afterThird, {
      ...patch(3),
      runs: [],
      activities: [
        {
          mode: 'replace',
          activity: {
            id: act1Id,
            sessionId,
            runId: run1Id,
            agentId: 'codex',
            nativeId: 'call-1',
            kind: 'tool',
            toolName: 'read_file',
            title: 'Reading trace 1',
            status: 'running',
            sequence: 1,
            createdAt: timestamp,
            updatedAt: timestamp,
            detailRevision: 1,
          },
          detail: 'Reading trace 1',
          detailBytes: 15,
        },
      ],
    }).window
    expect(afterAct1.view.activities.some((a) => a.id === act1Id && a.runId === run1Id)).toBe(true)

    // 4. Even if run1 completes with no message while run2/run3 are still active, run1 remains in the batch.
    const run1Done = makeSpecRun(run1Id, del1Id, 'completed')
    const del1Done = makeDel(del1Id, run1Id, 1, 'completed')
    const afterRun1Done = mergeConversationPatch(afterAct1, {
      ...patch(4),
      runs: [run1Done],
      latestRunId: run3Id,
      delegations: [del1Done, del2, del3],
    }).window
    expect(afterRun1Done.view.runs.map((r) => r.id).toSorted()).toEqual(
      [run1Id, run2Id, run3Id].toSorted(),
    )

    // 5. A sequence gap carrying a 4th active run retains run4 immediately and triggers resyncMessages.
    const del4Id = crypto.randomUUID()
    const run4 = makeSpecRun(run4Id, del4Id, 'running')
    const del4 = makeDel(del4Id, run4Id, 4, 'running')
    const gapMerged = mergeConversationPatch(afterRun1Done, {
      ...patch(7),
      runs: [run4],
      latestRunId: run4Id,
      delegations: [del1Done, del2, del3, del4],
    })
    expect(gapMerged.resyncMessages).toBe(true)
    expect(gapMerged.window.view.runs.map((r) => r.id).toSorted()).toEqual(
      [run1Id, run2Id, run3Id, run4Id].toSorted(),
    )

    // 6. Resync page merge retains all 4 fan-out runs (and a stale older page does not evict newer live runs).
    const stalePage = page([user], { observationSequence: 5 })
    stalePage.runs = [run1Done, run2]
    stalePage.header.latestRun = run2
    stalePage.header.delegations = [del1Done, del2]
    const afterStaleResync = mergeMessagePage(gapMerged.window, stalePage, 'around')
    expect(afterStaleResync.view.runs.map((r) => r.id).toSorted()).toEqual(
      [run1Id, run2Id, run3Id, run4Id].toSorted(),
    )

    const freshPage = page([user], { observationSequence: 8 })
    freshPage.runs = [run1Done, run2, run3, run4]
    freshPage.header.latestRun = run4
    freshPage.header.delegations = [del1Done, del2, del3, del4]
    const afterFreshResync = mergeMessagePage(afterStaleResync, freshPage, 'around')
    expect(afterFreshResync.view.runs.map((r) => r.id).toSorted()).toEqual(
      [run1Id, run2Id, run3Id, run4Id].toSorted(),
    )
  })

  it('clears stale live fanoutBatch on authoritative null patch while preserving it on streamDeltaOnly (Astra R1 A4)', () => {
    const user = message(0)
    const parentRunId = crypto.randomUUID()
    const batchId = crypto.randomUUID()
    const liveBatch = {
      batchId,
      parentRunId,
      rootUserMessageId: user.id,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'codex' as const,
          status: 'queued_on_turn' as const,
          goal: 'Queued task 1',
          canSkip: true,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'security',
          agentId: 'claude' as const,
          status: 'queued_on_turn' as const,
          goal: 'Queued task 2',
          canSkip: true,
        },
      ],
    }
    const initialPage = page([user], { observationSequence: 1 })
    initialPage.header.fanoutBatch = liveBatch
    initialPage.fanoutBatches = [liveBatch]
    const w0 = windowFromPage(initialPage)
    expect(w0.view.fanoutBatches).toHaveLength(1)

    // streamDeltaOnly omits fanoutBatch (undefined): live batch MUST be preserved.
    const deltaPatch = patch(2)
    delete deltaPatch.fanoutBatch
    const wDelta = mergeConversationPatch(w0, deltaPatch).window
    expect(wDelta.view.fanoutBatches).toHaveLength(1)
    expect(wDelta.view.fanoutBatches?.[0]?.members[0]?.canSkip).toBe(true)

    // Authoritative non-delta patch with fanoutBatch: null MUST clear stale live batch.
    const clearPatch = { ...patch(3), fanoutBatch: null }
    const wCleared = mergeConversationPatch(wDelta, clearPatch).window
    expect(wCleared.view.fanoutBatches).toBeUndefined()

    // Authoritative terminal cancelled projection replaces live batch with canSkip=false.
    const cancelledBatch = {
      ...liveBatch,
      members: liveBatch.members.map((m) =>
        Object.assign({}, m, {
          status: 'cancelled' as const,
          canSkip: false,
        }),
      ),
    }
    const wCancelled = mergeConversationPatch(wDelta, {
      ...patch(3),
      fanoutBatch: cancelledBatch,
    }).window
    expect(wCancelled.view.fanoutBatches).toHaveLength(1)
    expect(
      wCancelled.view.fanoutBatches?.[0]?.members.every(
        (m) => m.status === 'cancelled' && !m.canSkip,
      ),
    ).toBe(true)

    // R2-3: Stale obs=1 page arriving after obs=3 patch MUST NOT overwrite cancelled state or
    // resurrect a cleared live batch, while still merging older settled historical batches.
    const historicalMsg = message(1)
    const historicalBatch = {
      batchId: crypto.randomUUID(),
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: historicalMsg.id,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'codex' as const,
          status: 'completed' as const,
          goal: 'Older completed',
          canSkip: false,
        },
      ],
    }
    const stalePage = page([historicalMsg, user], { observationSequence: 1 })
    stalePage.header.fanoutBatch = liveBatch
    stalePage.fanoutBatches = [liveBatch, historicalBatch]
    const wAfterStaleOnCancelled = mergeMessagePage(wCancelled, stalePage, 'older')
    const mergedCancelled = wAfterStaleOnCancelled.view.fanoutBatches?.find(
      (b) => b.batchId === liveBatch.batchId,
    )
    expect(mergedCancelled?.members.every((m) => m.status === 'cancelled' && !m.canSkip)).toBe(true)
    expect(
      wAfterStaleOnCancelled.view.fanoutBatches?.some((b) => b.batchId === historicalBatch.batchId),
    ).toBe(true)

    const wAfterStaleOnCleared = mergeMessagePage(wCleared, stalePage, 'around')
    expect(
      wAfterStaleOnCleared.view.fanoutBatches?.some((b) => b.batchId === liveBatch.batchId),
    ).toBe(false)
    expect(
      wAfterStaleOnCleared.view.fanoutBatches?.some((b) => b.batchId === historicalBatch.batchId),
    ).toBe(true)

    // Bucket A Advisory: retaining >12 batches never evicts the active live batch.
    let wCap = w0
    for (let p = 0; p < 5; p += 1) {
      const olderMsg = message(100 + p)
      const olderBatches = Array.from({ length: 3 }, (_, j) => ({
        batchId: crypto.randomUUID(),
        parentRunId: crypto.randomUUID(),
        rootUserMessageId: olderMsg.id,
        members: [
          {
            delegationId: crypto.randomUUID(),
            ordinal: j + 1,
            roleSlug: 'advisor',
            agentId: 'codex' as const,
            status: 'completed' as const,
            goal: `Hist ${p}-${j}`,
            canSkip: false,
          },
        ],
      }))
      const histPage = page([olderMsg], { observationSequence: 1 })
      histPage.fanoutBatches = olderBatches
      wCap = mergeMessagePage(wCap, histPage, 'older')
    }
    expect(wCap.view.fanoutBatches!.length).toBeLessThanOrEqual(12)
    expect(wCap.view.fanoutBatches!.some((b) => b.batchId === liveBatch.batchId)).toBe(true)
  })

  it('retains all 6 active fan-out sibling delegations across pageDelegations and 4-item patch updates, and prunes unstarted siblings after batch settles', () => {
    const user = message(0)
    const leadRunId = crypto.randomUUID()
    const batchId = crypto.randomUUID()

    const makeSibling = (
      ordinal: number,
      status: RoleDelegationSummary['status'],
      specialistRunId?: string,
    ): RoleDelegationSummary => ({
      id: `00000000-0000-4000-8000-00000000000${ordinal}`,
      sessionId,
      rootUserMessageId: user.id,
      parentRunId: leadRunId,
      fanoutBatchId: batchId,
      turnSequenceOrdinal: ordinal,
      targetRoleId: 'builtin:advisor',
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      status,
      goal: `Check sibling #${ordinal}`,
      doneCriteria: 'Done',
      ...(specialistRunId ? { specialistRunId } : {}),
      createdAt: timestamp,
      updatedAt: `2026-09-26T00:00:0${ordinal}.000Z`,
    })

    const initialDelegations = [
      makeSibling(1, 'queued_on_turn'),
      makeSibling(2, 'queued_on_turn'),
      makeSibling(3, 'queued_on_turn'),
      makeSibling(4, 'queued_on_turn'),
      makeSibling(5, 'queued_on_turn'),
      makeSibling(6, 'queued_on_turn'),
    ]

    const p0 = page([user], { observationSequence: 1 })
    p0.header.delegations = initialDelegations.slice(0, 4)
    p0.pageDelegations = initialDelegations.slice(4)

    const w0 = windowFromPage(p0)
    expect(w0.view.delegations?.map((d) => d.id).toSorted()).toEqual(
      initialDelegations.map((d) => d.id).toSorted(),
    )

    // Incremental patch only carries top 4 active delegations (e.g., #1-#4); siblings #5-#6 must remain retained while batch is active.
    const w1 = mergeConversationPatch(w0, {
      ...patch(2),
      delegations: initialDelegations.slice(0, 4),
    }).window
    expect(w1.view.delegations?.map((d) => d.id).toSorted()).toEqual(
      initialDelegations.map((d) => d.id).toSorted(),
    )

    // Once the batch settles (all terminal, zero active runs), unstarted siblings (`specialistRunId == null`) drop from resident delegations.
    const settledPatchDelegations = initialDelegations
      .slice(0, 4)
      .map((d) => Object.assign({}, d, { status: 'cancelled' as const }))
    const wSettled = mergeConversationPatch(w1, {
      ...patch(3),
      delegations: settledPatchDelegations,
    }).window
    const retainedIds = new Set((wSettled.view.delegations ?? []).map((d) => d.id))
    expect(retainedIds.has(initialDelegations[4]!.id)).toBe(false)
    expect(retainedIds.has(initialDelegations[5]!.id)).toBe(false)
  })

  it('evicts stale queued summary when member #5 moves to terminalPreStartDelegations, and evicts stale pending_user / old Run A when member #5 resumes Run B outside 4-item delegations (Astra R2 #1)', () => {
    const user = message(0)
    const leadRunId = crypto.randomUUID()
    const batchId = crypto.randomUUID()
    const runAId = crypto.randomUUID()
    const runBId = crypto.randomUUID()

    const makeSib = (
      ordinal: number,
      status: RoleDelegationSummary['status'],
      extra: Partial<RoleDelegationSummary> = {},
    ): RoleDelegationSummary => ({
      id: `00000000-0000-4000-8000-00000000010${ordinal}`,
      sessionId,
      rootUserMessageId: user.id,
      parentRunId: leadRunId,
      fanoutBatchId: batchId,
      turnSequenceOrdinal: ordinal,
      targetRoleId: 'builtin:advisor',
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      status,
      goal: `Task #${ordinal}`,
      doneCriteria: 'Done',
      createdAt: timestamp,
      updatedAt: `2026-09-26T00:01:0${ordinal}.000Z`,
      ...extra,
    })

    // 1. Initial load: 6 queued siblings; user skips #5 -> terminalPreStartDelegations has #5 declined while #1..#4 remain in delegations.
    const initial6 = Array.from({ length: 6 }, (_, i) => makeSib(i + 1, 'queued_on_turn'))
    const p0 = page([user], { observationSequence: 1 })
    p0.header.delegations = initial6.slice(0, 4)
    p0.pageDelegations = initial6.slice(4)
    const w0 = windowFromPage(p0)

    const del5Skipped: RoleDelegationSummary = {
      ...initial6[4]!,
      status: 'declined',
      declineCode: USER_SKIPPED_QUEUED_REASON,
      updatedAt: '2026-09-26T00:02:00.000Z',
    }
    const wSkipped = mergeConversationPatch(w0, {
      ...patch(2),
      delegations: [{ ...initial6[0]!, status: 'running' }, ...initial6.slice(1, 4)],
      terminalPreStartDelegations: [del5Skipped],
    }).window
    expect(wSkipped.view.delegations?.some((d) => d.id === del5Skipped.id)).toBe(false)
    expect(wSkipped.view.delegations?.some((d) => d.id === initial6[5]!.id)).toBe(true)
    expect(wSkipped.view.terminalPreStartDelegations?.some((d) => d.id === del5Skipped.id)).toBe(
      true,
    )

    // Subsequent patch carrying only #1..#4 MUST NOT resurrect #5 as queued!
    const wNextMember = mergeConversationPatch(wSkipped, {
      ...patch(3),
      delegations: [
        { ...initial6[0]!, status: 'completed' },
        { ...initial6[1]!, status: 'running' },
        ...initial6.slice(2, 4),
      ],
    }).window
    expect(wNextMember.view.delegations?.some((d) => d.id === del5Skipped.id)).toBe(false)
    expect(wNextMember.view.terminalPreStartDelegations?.some((d) => d.id === del5Skipped.id)).toBe(
      true,
    )

    // 2. Member #5 had pending_user on Run A, then is answered & falls out of 4-item patch.delegations when Run B starts.
    const del5Pending: RoleDelegationSummary = makeSib(5, 'awaiting_approval', {
      specialistRunId: runAId,
      clarification: { status: 'pending_user', question: 'Confirm scope?' },
      updatedAt: '2026-09-26T00:03:00.000Z',
    })
    const runA: AgentRun = {
      contextMode: 'clean_brief',
      id: runAId,
      sessionId,
      userMessageId: user.id,
      agentId: 'codex',
      roleId: 'builtin:advisor',
      delegationId: del5Pending.id,
      fanoutBatchId: batchId,
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-09-26T00:02:50.000Z',
      updatedAt: '2026-09-26T00:03:00.000Z',
    }
    const pClar = page([user], { observationSequence: 1 })
    pClar.header.delegations = [...initial6.slice(0, 3), del5Pending]
    pClar.pageDelegations = [initial6[3]!, initial6[5]!]
    pClar.runs = [runA]
    const wClar = windowFromPage(pClar)
    expect(
      wClar.view.delegations?.find((d) => d.id === del5Pending.id)?.clarification?.status,
    ).toBe('pending_user')

    // Patch 2: 0 priority-0 items left (all answered/running), only #1..#4 returned in patch.delegations + Run B started.
    const runB: AgentRun = {
      ...runA,
      id: runBId,
      status: 'running',
      createdAt: '2026-09-26T00:03:10.000Z',
      updatedAt: '2026-09-26T00:03:10.000Z',
    }
    const wAnsweredAndRelaunched = mergeConversationPatch(wClar, {
      ...patch(2),
      delegations: initial6
        .slice(0, 4)
        .map((d) => Object.assign({}, d, { status: 'running' as const })),
      runs: [runB],
    }).window
    const updatedDel5 = wAnsweredAndRelaunched.view.delegations?.find(
      (d) => d.id === del5Pending.id,
    )
    expect(updatedDel5?.clarification).toBeUndefined()
    expect(updatedDel5?.status).toBe('running')
    expect(updatedDel5?.specialistRunId).toBe(runBId)

    // 3. Astra R3 #2: Completed Run A after delegation was cancelled/failed MUST NOT revert terminal status
    //    back to `completed`, and answered (`approved` with cleared specialistRunId) MUST NOT re-bind old Run A.
    const del5CancelledAfterRunA: RoleDelegationSummary = {
      ...del5Pending,
      status: 'cancelled',
      declineCode: 'loop_breaker_paused',
      updatedAt: '2026-09-26T00:03:05.000Z',
    }
    const pCancelled = page([user], { observationSequence: 1 })
    pCancelled.header.delegations = initial6.slice(0, 4)
    pCancelled.pageDelegations = [del5CancelledAfterRunA]
    pCancelled.runs = [runA]
    const wCancelled = windowFromPage(pCancelled)
    expect(
      wCancelled.view.delegations?.find((d) => d.id === del5CancelledAfterRunA.id)?.status,
    ).toBe('cancelled')

    // Also via historical cache when runs-only delta arrives on Remote v1 (without fanoutBatch):
    const wCancelledAfterDelta = mergeConversationPatch(wCancelled, {
      ...patch(2),
      runs: [runA],
    }).window
    expect(
      wCancelledAfterDelta.view.delegations?.find((d) => d.id === del5CancelledAfterRunA.id)
        ?.status,
    ).toBe('cancelled')

    // Answered -> `approved` with specialistRunId cleared awaiting slot must NOT re-bind old Run A.
    const del5AnsweredAwaitingSlot: RoleDelegationSummary = makeSib(5, 'approved', {
      clarification: {
        status: 'answered',
        question: 'Confirm scope?',
        answer: 'Option A',
        resolvedBy: 'user',
      },
      updatedAt: '2026-09-26T00:03:05.000Z',
    })
    const pAnswered = page([user], { observationSequence: 1 })
    pAnswered.header.delegations = initial6.slice(0, 4)
    pAnswered.pageDelegations = [del5AnsweredAwaitingSlot]
    pAnswered.runs = [runA]
    const wAnswered = windowFromPage(pAnswered)
    const afterDeltaWhileWaiting = mergeConversationPatch(wAnswered, {
      ...patch(2),
      delegations: initial6.slice(0, 4),
    }).window
    const waitingEntry = afterDeltaWhileWaiting.view.delegations?.find(
      (d) => d.id === del5AnsweredAwaitingSlot.id,
    )
    expect(waitingEntry?.status).toBe('approved')
    expect(waitingEntry?.specialistRunId).toBeUndefined()
    expect(waitingEntry?.clarification?.status).toBe('answered')

    // 4. Astra R3 Adv #1: Single non-batch running delegation survives `runs`-only delta without losing goal.
    const singleDel: RoleDelegationSummary = {
      ...makeSib(1, 'running', { specialistRunId: runAId, goal: 'Inspect auth boundary' }),
      fanoutBatchId: undefined,
    }
    const pSingle = page([user], { observationSequence: 1 })
    pSingle.header.delegations = [singleDel]
    pSingle.runs = [
      { ...runA, delegationId: singleDel.id, fanoutBatchId: undefined, status: 'running' },
    ]
    const wSingle = windowFromPage(pSingle)
    const wSingleDelta = mergeConversationPatch(wSingle, {
      ...patch(2),
      runs: [{ ...runA, delegationId: singleDel.id, fanoutBatchId: undefined, status: 'running' }],
    }).window
    const singleAfter = wSingleDelta.view.delegations?.find((d) => d.id === singleDel.id)
    expect(singleAfter?.status).toBe('running')
    expect(singleAfter?.goal).toBe('Inspect auth boundary')
  })
})

describe('turn timeline historical merge guards', () => {
  it('retains active liveSupplementRuns metadata without admitting unrelated tail replies into a historical page', () => {
    const oldUser = message(2, 'Older prompt')
    const oldRunId = crypto.randomUUID()
    const tailUser = message(40, 'Latest prompt')
    const tailRunId = crypto.randomUUID()
    const inPageLiveReply: ConversationMessage = {
      ...message(3, 'Concurrent reply for historical turn'),
      runId: oldRunId,
      replyToMessageId: oldUser.id,
      agentId: 'codex',
    }
    const unrelatedTailReply: ConversationMessage = {
      ...message(41, 'Unrelated tail reply from active run'),
      runId: tailRunId,
      replyToMessageId: tailUser.id,
      agentId: 'codex',
    }
    const oldRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: oldRunId,
      sessionId,
      userMessageId: oldUser.id,
      agentId: 'codex',
      status: 'interrupted',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const activeTailRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: tailRunId,
      sessionId,
      userMessageId: tailUser.id,
      agentId: 'codex',
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    const latestInitial = page([tailUser], { observationSequence: 10, hasOlder: true })
    latestInitial.runs = [activeTailRun]
    latestInitial.header.latestRun = activeTailRun
    let current = windowFromPage(latestInitial)
    current = mergeConversationPatch(current, {
      ...patch(11, [
        {
          mode: 'replace',
          message: unrelatedTailReply,
          text: unrelatedTailReply.content,
          hasComments: false,
        },
        {
          mode: 'replace',
          message: inPageLiveReply,
          text: inPageLiveReply.content,
          hasComments: false,
        },
      ]),
      runs: [activeTailRun, oldRun],
    }).window

    const historicalPage = page([oldUser], {
      observationSequence: 10,
      hasOlder: false,
      hasNewer: true,
    })
    historicalPage.runs = [oldRun, activeTailRun]
    historicalPage.header.latestRun = activeTailRun

    const merged = mergeMessagePage(current, historicalPage, 'around')
    expect(merged.view.messages.map((item) => item.id)).toEqual([oldUser.id, inPageLiveReply.id])
    expect(merged.view.messages.some((item) => item.id === unrelatedTailReply.id)).toBe(false)
    expect(merged.view.runs.some((run) => run.id === activeTailRun.id)).toBe(true)
  })

  it('does not let an exiting historical Comment source or pre-page reply suppress the visible replacement reply', () => {
    const user = message(2, 'Prompt with retried reply')
    const runId = crypto.randomUUID()
    const oldSourceReply: ConversationMessage = {
      ...message(3, 'Old interrupted source reply'),
      runId,
      replyToMessageId: user.id,
      agentId: 'claude',
      state: 'incomplete',
    }
    const replacementReply: ConversationMessage = {
      ...message(4, 'Authoritative visible replacement reply'),
      runId,
      replyToMessageId: user.id,
      agentId: 'claude',
      state: 'complete',
    }

    const pinnedPage = page([user, oldSourceReply], {
      observationSequence: 10,
      hasNewer: true,
    })
    pinnedPage.sourceMessageId = oldSourceReply.id
    let current = windowFromPage(pinnedPage)
    // Unrelated metadata bump advances observation past the replacement page so keepCurrentValues=true.
    current = mergeConversationPatch(current, patch(12)).window

    const normalPage = page([user, replacementReply], {
      observationSequence: 11,
      hasNewer: true,
    })
    const exited = mergeMessagePage(current, normalPage, 'around')
    expect(exited.sourceMessageId).toBeUndefined()
    expect(exited.view.messages.map((item) => item.id)).toEqual([user.id, replacementReply.id])
  })

  it('clears stale outcomeReason/outcomeKind/outcomeCode on completed->running reopen (Stage 3 F2), preserves acceptedCount against stale pages, and keeps concurrent live batches on targeted patches (M6)', () => {
    const user = message(1, 'Run fanout')
    const parentRunId = crypto.randomUUID()
    const batchAId = crypto.randomUUID()
    const batchBId = crypto.randomUUID()
    const delA1 = crypto.randomUUID()
    const delA2 = crypto.randomUUID()
    const delB1 = crypto.randomUUID()
    const runOldId = crypto.randomUUID()
    const runNewId = crypto.randomUUID()

    const partialDelegation: RoleDelegationSummary = {
      id: delA1,
      sessionId,
      rootUserMessageId: user.id,
      parentRunId,
      fanoutBatchId: batchAId,
      turnSequenceOrdinal: 1,
      targetRoleId: 'role-triage',
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Audit module A',
      doneCriteria: 'Report findings',
      status: 'completed',
      specialistRunId: runOldId,
      outcomeKind: 'blocked',
      outcomeCode: 'brief_conflict',
      outcomeReason: 'Old stale blocked reason',
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const batchAInitial: FanoutBatchProjection = {
      batchId: batchAId,
      parentRunId,
      rootUserMessageId: user.id,
      acceptedCount: 1,
      members: [
        {
          delegationId: delA1,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'completed',
          specialistRunId: runOldId,
          outcomeKind: 'blocked',
          outcomeReason: 'Old stale blocked reason',
          canSkip: false,
        },
        {
          delegationId: delA2,
          ordinal: 2,
          roleSlug: 'advisor',
          agentId: 'claude',
          status: 'running',
          canSkip: false,
        },
      ],
    }

    const p0 = page([user], { observationSequence: 10 })
    p0.runs = [
      {
        id: runOldId,
        sessionId,
        userMessageId: user.id,
        agentId: 'claude',
        roleId: 'role-triage',
        roleSlug: 'triage',
        delegationId: delA1,
        fanoutBatchId: batchAId,
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        contextMode: 'clean_brief',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]
    p0.header.delegations = [partialDelegation]
    p0.header.fanoutBatch = batchAInitial
    p0.fanoutBatches = [batchAInitial]
    let w = windowFromPage(p0)
    expect(w.view.delegations?.find((d) => d.id === delA1)?.outcomeReason).toBe(
      'Old stale blocked reason',
    )

    // Stage 3 F2 hard gate: completed -> running reopen MUST leave zero stale outcomeKind, outcomeCode, or outcomeReason!
    const reopenedBatchA: FanoutBatchProjection = {
      ...batchAInitial,
      acceptedCount: 1,
      members: [
        {
          delegationId: delA1,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'running',
          specialistRunId: runNewId,
          canSkip: false,
        },
        batchAInitial.members[1]!,
      ],
    }
    w = mergeConversationPatch(w, {
      ...patch(11),
      fanoutBatch: reopenedBatchA,
    }).window
    const reopened = w.view.delegations?.find((d) => d.id === delA1)
    expect(reopened?.status).toBe('running')
    expect(reopened?.specialistRunId).toBe(runNewId)
    expect(reopened?.outcomeKind).toBeUndefined()
    expect(reopened?.outcomeCode).toBeUndefined()
    expect(reopened?.outcomeReason).toBeUndefined()

    // Concurrent live batch B arriving as targeted patch.fanoutBatch MUST NOT evict still-live batch A!
    const batchB: FanoutBatchProjection = {
      batchId: batchBId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: user.id,
      acceptedCount: 0,
      members: [
        {
          delegationId: delB1,
          ordinal: 1,
          roleSlug: 'security',
          agentId: 'codex',
          status: 'running',
          canSkip: false,
        },
      ],
    }
    w = mergeConversationPatch(w, {
      ...patch(12),
      fanoutBatch: batchB,
    }).window
    expect(w.view.fanoutBatches?.some((b) => b.batchId === batchAId)).toBe(true)
    expect(w.view.fanoutBatches?.some((b) => b.batchId === batchBId)).toBe(true)

    // Late older page with acceptedCount: 0 MUST NOT regress newer acceptedCount: 1 on batchA!
    const staleOlderPage = page([user], { observationSequence: 9 })
    staleOlderPage.fanoutBatches = [{ ...batchAInitial, acceptedCount: 0 }]
    const afterOlder = mergeMessagePage(w, staleOlderPage, 'older')
    expect(afterOlder.view.fanoutBatches?.find((b) => b.batchId === batchAId)?.acceptedCount).toBe(
      1,
    )

    // Explicit fanoutBatch: null still clears stale live batches.
    const cleared = mergeConversationPatch(w, { ...patch(13), fanoutBatch: null }).window
    expect(cleared.view.fanoutBatches).toBeUndefined()

    // B3: pre-first-char failed solo worker run + settled fan-out failed member specialistRunId survive mergeConversationPatch after Lead resumes.
    const soloFailRunId = crypto.randomUUID()
    const soloFailDelId = crypto.randomUUID()
    const leadResumeId = crypto.randomUUID()
    const soloFailRun: AgentRun = {
      id: soloFailRunId,
      sessionId,
      userMessageId: user.id,
      agentId: 'codex',
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: soloFailDelId,
      status: 'failed',
      failureKind: 'agent_process_crash',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'clean_brief',
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const leadResumeRun: AgentRun = {
      id: leadResumeId,
      sessionId,
      userMessageId: user.id,
      agentId: 'claude',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'incremental_handoff',
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const settledFailedBatch: FanoutBatchProjection = {
      batchId: batchAId,
      parentRunId,
      rootUserMessageId: user.id,
      acceptedCount: 1,
      members: [
        {
          delegationId: delA1,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'failed',
          specialistRunId: runOldId,
          terminationReason: 'quota_or_rate_limit',
          canSkip: false,
        },
      ],
    }
    const afterLeadResume = mergeConversationPatch(w, {
      ...patch(14),
      runs: [soloFailRun, leadResumeRun],
      fanoutBatch: settledFailedBatch,
    }).window
    expect(afterLeadResume.view.runs.some((r) => r.id === soloFailRunId)).toBe(true)
    expect(afterLeadResume.view.runs.some((r) => r.id === runOldId)).toBe(true)

    // Same-incarnation replacement page keeps resident zero-output terminal specialist run even when page.runs omits it,
    // and never resurrects a stale running snapshot whose member is now settled.
    const staleRunningId = crypto.randomUUID()
    const withStaleRunning = mergeConversationPatch(afterLeadResume, {
      ...patch(14.5),
      runs: [
        {
          ...soloFailRun,
          id: staleRunningId,
          status: 'running',
        },
      ],
    }).window
    const sameIncPage = page([user], { observationSequence: 15 })
    sameIncPage.header.latestRun = leadResumeRun
    sameIncPage.runs = [leadResumeRun]
    sameIncPage.fanoutBatches = [
      {
        ...settledFailedBatch,
        members: [
          ...settledFailedBatch.members,
          {
            delegationId: crypto.randomUUID(),
            ordinal: 2,
            roleSlug: 'stale',
            agentId: 'codex',
            status: 'completed',
            specialistRunId: staleRunningId,
            canSkip: false,
          },
        ],
      },
    ]
    const sameIncarnationPage = mergeMessagePage(withStaleRunning, sameIncPage, 'around')
    expect(sameIncarnationPage.view.runs.some((r) => r.id === soloFailRunId)).toBe(true)
    expect(sameIncarnationPage.view.runs.some((r) => r.id === runOldId)).toBe(true)
    expect(sameIncarnationPage.view.runs.some((r) => r.id === staleRunningId)).toBe(false)

    // Cross-incarnation replacement page must NOT carry over old run objects from the prior incarnation.
    const nextIncPage = page([user], { observationSequence: 1, pageIncarnation: 'inc-2' })
    nextIncPage.header.latestRun = leadResumeRun
    nextIncPage.runs = [leadResumeRun]
    nextIncPage.fanoutBatches = [settledFailedBatch]
    const nextIncarnationPage = mergeMessagePage(afterLeadResume, nextIncPage, 'around')
    expect(nextIncarnationPage.view.runs.some((r) => r.id === soloFailRunId)).toBe(false)
    expect(nextIncarnationPage.view.runs.some((r) => r.id === runOldId)).toBe(false)

    // mergeActivityPage hydrates an omitted zero-output specialist run & delegation for a resident fan-out batch,
    // while rejecting a non-resident run outside resident messages/batches.
    const omittedRunId = crypto.randomUUID()
    const omittedDelId = crypto.randomUUID()
    const basePageWithOmitted = page([user], { observationSequence: 16 })
    basePageWithOmitted.runs = [leadResumeRun]
    basePageWithOmitted.fanoutBatches = [
      {
        ...settledFailedBatch,
        members: [
          {
            delegationId: omittedDelId,
            ordinal: 1,
            roleSlug: 'audit',
            agentId: 'codex',
            status: 'failed',
            specialistRunId: omittedRunId,
            terminationReason: 'agent_process_crash',
            canSkip: false,
          },
        ],
      },
    ]
    const omittedWindow = windowFromPage(basePageWithOmitted)
    expect(omittedWindow.view.runs.some((r) => r.id === omittedRunId)).toBe(false)
    const hydrated = mergeActivityPage(omittedWindow, {
      scope: 'activities',
      sessionId,
      observation: omittedWindow.view.observation,
      runId: omittedRunId,
      segmentOrdinal: 0,
      activities: [],
      truncated: false,
      run: {
        ...soloFailRun,
        id: omittedRunId,
        delegationId: omittedDelId,
        fanoutBatchId: batchAId,
        failureMessage: 'Process exited early',
      },
    })
    expect(hydrated?.view.runs.find((r) => r.id === omittedRunId)?.failureMessage).toBe(
      'Process exited early',
    )
    const nonResidentRunId = crypto.randomUUID()
    expect(
      mergeActivityPage(omittedWindow, {
        scope: 'activities',
        sessionId,
        observation: omittedWindow.view.observation,
        runId: nonResidentRunId,
        segmentOrdinal: 0,
        activities: [],
        truncated: false,
        run: {
          ...soloFailRun,
          id: nonResidentRunId,
          userMessageId: crypto.randomUUID(),
          delegationId: crypto.randomUUID(),
        },
      }),
    ).toBeUndefined()
  })

  it('merges forward newer pages with <= 100 head eviction, live tail reconnection, and pinned sourceMessageId deferredAnswer', () => {
    const firstChunk = Array.from({ length: 80 }, (_, index) => message(index))
    const p0 = page(firstChunk, { observationSequence: 10, hasOlder: false, hasNewer: true })
    const w0 = windowFromPage(p0)
    expect(conversationWindowEndOrder(w0)).toEqual({
      sequence: 79,
      rank: 1,
      id: firstChunk[79]!.id,
    })

    // Sliding forward by 35 messages exceeds CONVERSATION_WINDOW_MESSAGES (100), evicting 15 from head.
    const nextChunk = Array.from({ length: 35 }, (_, index) => message(80 + index))
    const p1 = page(nextChunk, { observationSequence: 11, hasOlder: true, hasNewer: false })
    const w1 = mergeMessagePage(w0, p1, 'newer')
    expect(w1.view.messages).toHaveLength(CONVERSATION_WINDOW_MESSAGES)
    expect(w1.view.messages[0]?.sequence).toBe(15)
    expect(w1.view.messages.at(-1)?.sequence).toBe(114)
    expect(w1.hasOlder).toBe(true)
    expect(w1.hasNewer).toBe(false)

    // Pinned sourceMessageId blocking a newer reply in the same reply slot keeps hasNewer=true until evicted.
    const userMsg = message(200)
    const oldReply: ConversationMessage = {
      ...message(201),
      role: 'assistant',
      agentId: 'codex',
      replyToMessageId: userMsg.id,
      state: 'incomplete',
      content: 'Old pinned source',
    }
    const replacementReply: ConversationMessage = {
      ...message(202),
      role: 'assistant',
      agentId: 'codex',
      replyToMessageId: userMsg.id,
      state: 'incomplete',
      content: 'Newer replacement reply',
    }
    const pinnedPage = page([userMsg, oldReply], {
      observationSequence: 20,
      hasOlder: false,
      hasNewer: true,
    })
    pinnedPage.sourceMessageId = oldReply.id
    const wPinned = windowFromPage(pinnedPage)
    const newerWithReplacement = page([replacementReply], {
      observationSequence: 21,
      hasOlder: true,
      hasNewer: false,
    })
    const wDeferred = mergeMessagePage(wPinned, newerWithReplacement, 'newer')
    expect(wDeferred.sourceMessageId).toBe(oldReply.id)
    expect(wDeferred.view.messages.some((m) => m.id === oldReply.id)).toBe(true)
    expect(wDeferred.view.messages.some((m) => m.id === replacementReply.id)).toBe(false)
    expect(wDeferred.hasNewer).toBe(true)

    // Once head eviction pushes oldReply out of the 100-message window, sourceMessageId releases cleanly.
    const tailFill = Array.from({ length: 100 }, (_, i) => message(203 + i))
    const wReleased = mergeMessagePage(
      wDeferred,
      page(tailFill, { observationSequence: 22, hasOlder: true, hasNewer: false }),
      'newer',
    )
    expect(wReleased.sourceMessageId).toBeUndefined()
    expect(wReleased.hasOlder).toBe(true)
    expect(wReleased.hasNewer).toBe(false)
  })

  it('evicts settled historical fanoutBatches & terminalPreStartDelegations sharing rootUserMessageId when unanchored (eb4d6138), while retaining retryable resumeFailedAt batches', () => {
    const rootUser = message(0)
    const oldParentRunId = crypto.randomUUID()
    const oldSpecRunId = crypto.randomUUID()
    const latestLeadRunId = crypto.randomUUID()
    const settledBatchId = crypto.randomUUID()
    const retryableBatchId = crypto.randomUUID()
    const blockedRetryBatchId = crypto.randomUUID()

    const mkRun = (id: string, extras?: Partial<AgentRun>): AgentRun => ({
      id,
      sessionId,
      userMessageId: rootUser.id,
      agentId: 'claude',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      contextMode: 'incremental_handoff',
      createdAt: timestamp,
      updatedAt: timestamp,
      ...extras,
    })
    const oldParentRun = mkRun(oldParentRunId)
    const oldSpecRun = mkRun(oldSpecRunId, {
      roleId: 'role-audit',
      roleSlug: 'audit',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: settledBatchId,
      status: 'failed',
      failureKind: 'agent_process_crash',
    })
    const latestLeadRun = mkRun(latestLeadRunId, {
      workspaceChanges: {
        id: crypto.randomUUID(),
        runId: latestLeadRunId,
        sessionId,
        projectId: crypto.randomUUID(),
        agentId: 'claude',
        state: 'ready',
        revision: 1,
        fileCount: 1,
        additions: 1,
        deletions: 0,
        undoUnavailableReason: null,
        createdAt: timestamp,
        finalizedAt: timestamp,
      },
      dispatchPhase: 'ended',
    })

    const settledBatch: FanoutBatchProjection = {
      batchId: settledBatchId,
      parentRunId: oldParentRunId,
      rootUserMessageId: rootUser.id,
      members: [
        {
          delegationId: oldSpecRun.delegationId!,
          ordinal: 1,
          roleSlug: 'audit',
          agentId: 'claude',
          status: 'failed',
          specialistRunId: oldSpecRunId,
          canSkip: false,
        },
      ],
    }
    const retryableBatch: FanoutBatchProjection = {
      batchId: retryableBatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: rootUser.id,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'reviewer',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: timestamp,
          retryBlockedByBatch: false,
          canSkip: false,
        },
      ],
    }
    const blockedRetryBatch: FanoutBatchProjection = {
      batchId: blockedRetryBatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: rootUser.id,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'reviewer',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: timestamp,
          retryBlockedByBatch: true,
          canSkip: false,
        },
      ],
    }
    const preStartTerminal: RoleDelegationSummary = {
      id: crypto.randomUUID(),
      sessionId,
      rootUserMessageId: rootUser.id,
      parentRunId: oldParentRunId,
      targetRoleId: 'role-audit',
      targetRoleSlug: 'audit',
      targetRoleDisplayName: 'Audit',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Old pre-start declined',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'declined',
      turnSequenceOrdinal: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    // Window starts with rootUser + oldParent message so everything is initially anchored.
    const oldParentMsg: ConversationMessage = {
      ...message(1),
      role: 'assistant',
      agentId: 'claude',
      runId: oldParentRunId,
      replyToMessageId: rootUser.id,
    }
    const initPage = page([rootUser, oldParentMsg], {
      observationSequence: 1,
      hasOlder: false,
      hasNewer: true,
    })
    initPage.runs = [oldParentRun, oldSpecRun, latestLeadRun]
    initPage.header.latestRun = latestLeadRun
    initPage.fanoutBatches = [settledBatch, retryableBatch, blockedRetryBatch]
    initPage.terminalPreStartDelegations = [preStartTerminal]
    initPage.runArtifacts = [
      {
        userMessageId: rootUser.id,
        agentId: 'claude',
        latestRunId: latestLeadRunId,
        totalCount: 1,
      },
    ]
    const w0 = windowFromPage(initPage)
    expect(w0.view.fanoutBatches?.map((b) => b.batchId)).toEqual(
      expect.arrayContaining([settledBatchId, retryableBatchId, blockedRetryBatchId]),
    )
    expect(w0.view.terminalPreStartDelegations).toHaveLength(1)

    // Scroll forward via `newer` past 100 messages: rootUser and oldParentMsg are evicted,
    // while the newest Lead reply STILL shares replyToMessageId = rootUser.id & runArtifacts.
    const filler = Array.from({ length: 99 }, (_, i) => message(10 + i))
    const tailLeadMsg: ConversationMessage = {
      ...message(120),
      role: 'assistant',
      agentId: 'claude',
      runId: latestLeadRunId,
      replyToMessageId: rootUser.id,
    }
    const newerPage = page([...filler, tailLeadMsg], {
      observationSequence: 2,
      hasOlder: true,
      hasNewer: false,
    })
    newerPage.runs = [latestLeadRun]
    newerPage.header.latestRun = latestLeadRun
    const wNewer = mergeMessagePage(w0, newerPage, 'newer')
    expect(wNewer.view.messages.some((m) => m.id === rootUser.id)).toBe(false)
    expect(wNewer.view.fanoutBatches?.some((b) => b.batchId === settledBatchId)).toBe(false)
    expect(wNewer.view.fanoutBatches?.some((b) => b.batchId === blockedRetryBatchId)).toBe(false)
    // Retryable resumeFailedAt batch without retryBlockedByBatch stays retained as live!
    expect(wNewer.view.fanoutBatches?.some((b) => b.batchId === retryableBatchId)).toBe(true)
    expect(wNewer.view.terminalPreStartDelegations).toBeUndefined()
    expect(wNewer.view.runs.some((r) => r.id === oldSpecRunId)).toBe(false)

    // Same invariant holds across mergeConversationPatch at the live tail when new messages push rootUser out.
    let wPatched = windowFromPage({ ...initPage, hasNewer: false })
    wPatched = mergeConversationPatch(wPatched, {
      ...patch(2),
      messages: [...filler, tailLeadMsg].map((m) => ({
        mode: 'replace' as const,
        message: m,
        text: m.content,
        hasComments: false,
      })),
      runs: [latestLeadRun],
      latestRunId: latestLeadRunId,
    }).window
    expect(wPatched.view.messages.some((m) => m.id === rootUser.id)).toBe(false)
    expect(wPatched.view.fanoutBatches?.some((b) => b.batchId === settledBatchId)).toBe(false)
    expect(wPatched.view.fanoutBatches?.some((b) => b.batchId === blockedRetryBatchId)).toBe(false)
    expect(wPatched.view.fanoutBatches?.some((b) => b.batchId === retryableBatchId)).toBe(true)
    expect(wPatched.view.terminalPreStartDelegations).toBeUndefined()

    // Conversely, when rootUser is evicted but oldParentMsg remains in window, settledBatch
    // stays anchored via parentRunId and its zero-output failed specialistRunId stays inspectable.
    const parentAnchoredPage = page([oldParentMsg, tailLeadMsg], {
      observationSequence: 3,
      hasOlder: true,
      hasNewer: false,
    })
    parentAnchoredPage.runs = [oldParentRun, oldSpecRun, latestLeadRun]
    parentAnchoredPage.fanoutBatches = [settledBatch]
    const wParentAnchored = windowFromPage(parentAnchoredPage)
    expect(wParentAnchored.view.fanoutBatches?.some((b) => b.batchId === settledBatchId)).toBe(true)
    expect(wParentAnchored.view.runs.some((r) => r.id === oldSpecRunId)).toBe(true)
  })

  it('retains standalone zero-output failed specialist via parentRunId across Stage 2 -> Stage 3 until both rootUser and parentRunId leave the window (R17)', () => {
    const rootUser = message(0, 'Initial request')
    const oldParentRunId = crypto.randomUUID()
    const standaloneSpecRunId = crypto.randomUUID()
    const standaloneDelegationId = crypto.randomUUID()
    const latestLeadRunId = crypto.randomUUID()

    const oldParentRun: AgentRun = {
      id: oldParentRunId,
      sessionId,
      userMessageId: rootUser.id,
      agentId: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      contextMode: 'incremental_handoff',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const standaloneSpecRun: AgentRun = {
      id: standaloneSpecRunId,
      sessionId,
      userMessageId: rootUser.id,
      agentId: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      roleId: 'role-reviewer',
      roleSlug: 'reviewer',
      roleDisplayName: 'Reviewer',
      delegationId: standaloneDelegationId,
      runPurpose: 'delegated_specialist',
      contextMode: 'incremental_handoff',
      status: 'failed',
      attemptCount: 1,
      settingsRevision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const standaloneDelegation: RoleDelegationSummary = {
      id: standaloneDelegationId,
      sessionId,
      rootUserMessageId: rootUser.id,
      parentRunId: oldParentRunId,
      specialistRunId: standaloneSpecRunId,
      targetRoleId: 'role-reviewer',
      targetRoleSlug: 'reviewer',
      targetRoleDisplayName: 'Reviewer',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Check edge case',
      doneCriteria: 'Report findings',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      turnSequenceOrdinal: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const latestLeadRun: AgentRun = {
      id: latestLeadRunId,
      sessionId,
      userMessageId: rootUser.id,
      agentId: 'claude',
      model: 'claude-opus-4-6',
      effort: 'high',
      contextMode: 'incremental_handoff',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    const oldParentMsg: ConversationMessage = {
      ...message(1, 'Lead parent answer'),
      role: 'assistant',
      agentId: 'claude',
      runId: oldParentRunId,
      replyToMessageId: rootUser.id,
    }
    const middleMsg = message(2, 'Follow-up turn')
    const tailLeadMsg: ConversationMessage = {
      ...message(3, 'Latest Lead answer'),
      role: 'assistant',
      agentId: 'claude',
      runId: latestLeadRunId,
      replyToMessageId: middleMsg.id,
    }

    // 1. Direct cold windowFromPage where rootUser is outside the window but oldParentMsg is resident.
    const parentOnlyPage = page([oldParentMsg, middleMsg, tailLeadMsg], {
      observationSequence: 1,
      hasOlder: true,
      hasNewer: false,
    })
    parentOnlyPage.runs = [oldParentRun, standaloneSpecRun, latestLeadRun]
    parentOnlyPage.pageDelegations = [standaloneDelegation]
    const wCold = windowFromPage(parentOnlyPage)
    expect(wCold.view.runs.some((r) => r.id === standaloneSpecRunId)).toBe(true)
    expect(wCold.view.delegations?.some((d) => d.id === standaloneDelegationId)).toBe(true)

    const coldRows = projectConversationTranscriptRows({
      snapshot: wCold.view,
      messageMeta: wCold.messageMeta,
      sourceMessageId: wCold.sourceMessageId,
      runArtifacts: wCold.runArtifacts,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(wCold.view.runs.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: wCold.hasNewer,
    })
    const parentRowIdx = coldRows.findIndex((row) => row.message?.id === oldParentMsg.id)
    const specRowIdx = coldRows.findIndex((row) => row.run?.id === standaloneSpecRunId)
    expect(parentRowIdx).toBeGreaterThanOrEqual(0)
    expect(specRowIdx).toBe(parentRowIdx + 1)

    // 2. Sliding forward via mergeMessagePage('newer'): rootUser evicted, oldParentMsg still resident (99 newer msgs).
    const startPage = page([rootUser, oldParentMsg], {
      observationSequence: 1,
      hasOlder: false,
      hasNewer: true,
    })
    startPage.runs = [oldParentRun, standaloneSpecRun]
    startPage.pageDelegations = [standaloneDelegation]
    const wStart = windowFromPage(startPage)
    const ninetyNineFillers = Array.from({ length: 99 }, (_, i) => message(10 + i))
    const slideKeepParentPage = page(ninetyNineFillers, {
      observationSequence: 2,
      hasOlder: true,
      hasNewer: false,
    })
    slideKeepParentPage.runs = []
    const wKeepParent = mergeMessagePage(wStart, slideKeepParentPage, 'newer')
    expect(wKeepParent.view.messages.some((m) => m.id === rootUser.id)).toBe(false)
    expect(wKeepParent.view.messages.some((m) => m.id === oldParentMsg.id)).toBe(true)
    expect(wKeepParent.view.runs.some((r) => r.id === standaloneSpecRunId)).toBe(true)
    expect(wKeepParent.view.delegations?.some((d) => d.id === standaloneDelegationId)).toBe(true)

    // 3. Live patch adding 1 more message evicts oldParentMsg too -> both run and delegation are evicted.
    const evictParentPatch = mergeConversationPatch(wKeepParent, {
      ...patch(3),
      messages: [
        {
          mode: 'replace' as const,
          message: message(200, 'Pushes parent out'),
          text: 'Pushes parent out',
          hasComments: false,
        },
      ],
    }).window
    expect(evictParentPatch.view.messages.some((m) => m.id === oldParentMsg.id)).toBe(false)
    expect(evictParentPatch.view.runs.some((r) => r.id === standaloneSpecRunId)).toBe(false)
    expect(evictParentPatch.view.delegations?.some((d) => d.id === standaloneDelegationId)).toBe(
      false,
    )
    const evictedRows = projectConversationTranscriptRows({
      snapshot: evictParentPatch.view,
      messageMeta: evictParentPatch.messageMeta,
      sourceMessageId: evictParentPatch.sourceMessageId,
      runArtifacts: evictParentPatch.runArtifacts,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(evictParentPatch.view.runs.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: evictParentPatch.hasNewer,
    })
    expect(evictedRows.some((row) => row.run?.id === standaloneSpecRunId)).toBe(false)
  })

  it('W6: executes O(1) single-message streaming append fast path with exact parity and safe oversized/authoritative bailouts', () => {
    const user = message(1, 'Explain fast path')
    const streamBase = message(2, 'Hello ')
    const stream = {
      ...streamBase,
      role: 'assistant' as const,
      agentId: 'codex' as const,
      replyToMessageId: user.id,
      state: 'streaming' as const,
      contentRevision: 1,
    }
    const { content: _unusedContent, ...streamMeta } = stream
    const w0 = windowFromPage(page([user, stream], { observationSequence: 10 }))

    // Contiguous pure append keeps messageMeta reference intact and appends text directly.
    const p1: ConversationPatch = {
      ...patch(11),
      messages: [
        {
          mode: 'append',
          previousRevision: 1,
          text: 'world!',
          hasComments: false,
          message: { ...streamMeta, contentRevision: 2 },
        },
      ],
    }
    delete p1.fanoutBatch
    const m1 = mergeConversationPatch(w0, p1)
    expect(m1.applied).toBe(true)
    expect(m1.resyncMessages).toBe(false)
    expect(m1.window.view.messages[1]?.content).toBe('Hello world!')
    expect(m1.window.messageMeta).toBe(w0.messageMeta)

    // Completing the streaming assistant message updates latestCompleteAssistantSequence.
    const p2: ConversationPatch = {
      ...patch(12),
      messages: [
        {
          mode: 'append',
          previousRevision: 2,
          text: ' Done.',
          hasComments: false,
          message: { ...streamMeta, contentRevision: 3, state: 'complete' },
        },
      ],
    }
    delete p2.fanoutBatch
    const m2 = mergeConversationPatch(m1.window, p2)
    expect(m2.window.view.messages[1]?.content).toBe('Hello world! Done.')
    expect(m2.window.latestCompleteAssistantSequence).toBe(2)

    // Oversized append (length * 3 > CONVERSATION_MARKDOWN_BYTES) bails to full path & marks oversized.
    const hugeChunk = 'x'.repeat(300 * 1024)
    const p3: ConversationPatch = {
      ...patch(13),
      messages: [
        {
          mode: 'append',
          previousRevision: 3,
          text: hugeChunk,
          hasComments: false,
          message: { ...streamMeta, contentRevision: 4, state: 'complete' },
        },
      ],
    }
    delete p3.fanoutBatch
    const m3 = mergeConversationPatch(m2.window, p3)
    expect(m3.window.messageMeta[stream.id]?.oversized).toBeDefined()
    expect(m3.window.view.messages[1]?.content).toBe('')
  })

  it('W6 R1: updates retainedMessageIds and cleans displaced messageMeta when installReply swaps same-slot reply ID', () => {
    const user = message(1, 'Retry prompt')
    const oldReply = {
      ...message(2, 'Partial old reply'),
      role: 'assistant' as const,
      agentId: 'codex' as const,
      replyToMessageId: user.id,
      state: 'incomplete' as const,
      contentRevision: 1,
    }
    const w0 = windowFromPage(page([user, oldReply], { observationSequence: 10 }))
    expect(w0.messageMeta[oldReply.id]).toBeDefined()

    const newReplyBase = message(3, 'Fresh retry reply')
    const newReply = {
      ...newReplyBase,
      role: 'assistant' as const,
      agentId: 'codex' as const,
      replyToMessageId: user.id,
      state: 'complete' as const,
      contentRevision: 1,
    }
    const { content: _c, ...newReplyMeta } = newReply
    const swapPatch: ConversationPatch = {
      ...patch(11),
      messages: [
        {
          mode: 'replace',
          text: 'Fresh retry reply',
          hasComments: true,
          message: newReplyMeta,
        },
      ],
      comments: {
        revision: 1,
        removedIds: [],
        upserts: [
          {
            id: crypto.randomUUID(),
            sessionId,
            body: 'Check retry',
            anchor: {
              type: 'message',
              messageId: newReply.id,
              contentHash: 'a'.repeat(64),
              textBasis: 'markdown-visible-v2',
              startOffset: 0,
              endOffset: 5,
              quote: 'Fresh',
            },
            status: 'sent',
            position: 0,
            createdAt: timestamp,
            updatedAt: timestamp,
            sentWithMessageId: newReply.id,
          },
        ],
      },
    }
    delete swapPatch.fanoutBatch

    const merged = mergeConversationPatch(w0, swapPatch).window
    expect(merged.view.messages.map((m) => m.id)).toEqual([user.id, newReply.id])
    expect(merged.messageMeta[oldReply.id]).toBeUndefined()
    expect(merged.messageMeta[newReply.id]).toBeDefined()
    expect(merged.sentCommentsByMessage[newReply.id]).toHaveLength(1)
  })
})
