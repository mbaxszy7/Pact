import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type ConversationPatch } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import { agentRuns, conversationMessages, roleDelegations } from '@pact/persistence/schema'

import {
  SessionNotificationProjector,
  type SessionNotificationObserveContext,
} from './session-notification-projector.js'

const BASE_TIME = '2026-11-16T10:00:00.000Z'
const MIGRATIONS_FOLDER = resolve(
  import.meta.dirname,
  '../../../../../packages/persistence/drizzle',
)

function makePatch(overrides: {
  sessionId?: string
  title?: string
  titlePlaceholderKind?: ConversationPatch['session']['titlePlaceholderKind']
  status?: ConversationPatch['session']['status']
  activity?: ConversationPatch['session']['activity']
  updatedAt?: string
  runs?: ConversationPatch['runs']
  latestRunId?: string
  messages?: ConversationPatch['messages']
  pendingNativeInteractions?: ConversationPatch['pendingNativeInteractions']
  collaborationNotification?: ConversationPatch['collaborationNotification']
  pendingRoutedContinuation?: boolean
  loopBreaker?: ConversationPatch['loopBreaker']
}): ConversationPatch {
  const sessionId = overrides.sessionId ?? randomUUID()
  return {
    version: 'conversation-patch-v1',
    sessionId,
    observation: { incarnation: randomUUID(), sequence: 1 },
    session: {
      id: sessionId,
      title: overrides.title ?? 'Auth fix',
      ...(overrides.titlePlaceholderKind
        ? { titlePlaceholderKind: overrides.titlePlaceholderKind }
        : {}),
      titleSource: 'local',
      status: overrides.status ?? 'idle',
      activity: overrides.activity ?? { state: 'idle' },
      hasUnread: false,
      updatedAt: overrides.updatedAt ?? BASE_TIME,
    },
    messages: overrides.messages ?? [],
    runs: overrides.runs ?? [],
    ...(overrides.latestRunId ? { latestRunId: overrides.latestRunId } : {}),
    activities: [],
    activityStates: [],
    ...(overrides.pendingNativeInteractions !== undefined
      ? { pendingNativeInteractions: overrides.pendingNativeInteractions }
      : {}),
    ...(overrides.collaborationNotification !== undefined
      ? { collaborationNotification: overrides.collaborationNotification }
      : {}),
    ...(overrides.pendingRoutedContinuation !== undefined
      ? { pendingRoutedContinuation: overrides.pendingRoutedContinuation }
      : {}),
    ...(overrides.loopBreaker !== undefined ? { loopBreaker: overrides.loopBreaker } : {}),
  }
}

function makeRun(
  sessionId: string,
  overrides: Partial<ConversationPatch['runs'][number]> = {},
): ConversationPatch['runs'][number] {
  return {
    id: overrides.id ?? randomUUID(),
    sessionId,
    contextMode: 'incremental_handoff' as const,
    userMessageId: overrides.userMessageId ?? randomUUID(),
    agentId: overrides.agentId ?? 'codex',
    status: overrides.status ?? 'running',
    attemptCount: overrides.attemptCount ?? 1,
    settingsRevision: overrides.settingsRevision ?? 1,
    model: null,
    effort: null,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  }
}

function makePendingInteraction(
  requestId: string,
  agentId: 'codex' | 'claude' | 'agy' = 'codex',
): NonNullable<ConversationPatch['pendingNativeInteractions']>[number] {
  return {
    agentId,
    bindingGeneration: 1,
    request: {
      id: requestId,
      kind: 'approval',
      title: 'Approve command',
      detail: 'Run pnpm test',
      createdAt: BASE_TIME,
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('SessionNotificationProjector', () => {
  it('ignores progress patches and suppresses historical states on first observation except live native/Relay prompts', () => {
    const projector = new SessionNotificationProjector()
    const sessionA = randomUUID()
    const runA = randomUUID()

    // Progress patches never project notifications or establish baseline.
    expect(
      projector.observe(
        makePatch({
          sessionId: sessionA,
          status: 'completed',
          activity: { state: 'completed', agentId: 'codex' },
          runs: [
            makeRun(sessionA, {
              id: runA,
              status: 'completed',
              nativeEffectsState: 'settled',
              steerSummary: {
                settled: true,
                lastInputMessageId: randomUUID(),
                lastInputSequence: 1,
                activeSegmentOrdinal: 1,
                hasActiveSegmentBody: true,
              },
            }),
          ],
        }),
        true,
      ),
    ).toEqual([])

    // First non-progress observation records historical settled completion/failure/plan_ready silently.
    expect(
      projector.observe(
        makePatch({
          sessionId: sessionA,
          status: 'plan_ready',
          activity: { state: 'completed', agentId: 'codex' },
          runs: [
            makeRun(sessionA, {
              id: runA,
              status: 'completed',
              nativeEffectsState: 'settled',
              steerSummary: {
                settled: true,
                lastInputMessageId: randomUUID(),
                lastInputSequence: 1,
                activeSegmentOrdinal: 1,
                hasActiveSegmentBody: true,
              },
            }),
          ],
        }),
        false,
      ),
    ).toEqual([])

    // Live native interaction on first observation raises immediately.
    const sessionB = randomUUID()
    const requestId = randomUUID()
    const events = projector.observe(
      makePatch({
        sessionId: sessionB,
        status: 'waiting_for_user',
        activity: { state: 'waiting_for_user', agentId: 'claude' },
        pendingNativeInteractions: [makePendingInteraction(requestId, 'claude')],
      }),
      false,
    )
    expect(events).toHaveLength(1)
    expect(events.map((event) => ({ kind: event.kind, id: event.id }))).toEqual([
      { kind: 'raise', id: `native:${sessionB}:${requestId}` },
    ])
  })

  it('raises and revokes needs_input for native interactions, collaboration needs, and waiting_for_user/plan_ready', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const requestId = randomUUID()
    const taskId = randomUUID()
    const runId = randomUUID()

    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // 1. Native permission / question raise -> revoke (while activity stays agent_working)
    const nativeRaised = projector.observe(
      makePatch({
        sessionId,
        status: 'discussing',
        activity: { state: 'agent_working', agentId: 'codex' },
        pendingNativeInteractions: [makePendingInteraction(requestId, 'codex')],
      }),
      false,
    )
    expect(nativeRaised).toMatchObject([
      {
        kind: 'raise',
        id: `native:${sessionId}:${requestId}`,
        category: 'needs_input',
        priority: 3,
        agentId: 'codex',
      },
    ])

    const nativeRevoked = projector.observe(
      makePatch({
        sessionId,
        status: 'discussing',
        activity: { state: 'agent_working', agentId: 'codex' },
        pendingNativeInteractions: [],
      }),
      false,
    )
    expect(nativeRevoked).toEqual([
      { kind: 'revoke', id: `native:${sessionId}:${requestId}`, sessionId },
    ])

    // 2. Collaboration needs_user -> revoke
    const collabRaised = projector.observe(
      makePatch({
        sessionId,
        status: 'waiting_for_user',
        collaborationNotification: {
          taskId,
          revision: 3,
          runId,
          state: 'needs_user',
          agentId: 'claude',
        },
      }),
      false,
    )
    expect(collabRaised).toMatchObject([
      {
        kind: 'raise',
        id: `collab-needs:${taskId}:3`,
        category: 'needs_input',
        priority: 3,
        agentId: 'claude',
      },
    ])

    const collabRevoked = projector.observe(
      makePatch({
        sessionId,
        status: 'building',
        activity: { state: 'agent_working', agentId: 'claude' },
        collaborationNotification: {
          taskId,
          revision: 4,
          runId,
          state: 'working',
          agentId: 'claude',
        },
      }),
      false,
    )
    expect(collabRevoked).toEqual([{ kind: 'revoke', id: `collab-needs:${taskId}:3`, sessionId }])

    // 4. Plan ready / waiting_for_user status -> revoke
    const planRaised = projector.observe(
      makePatch({
        sessionId,
        status: 'plan_ready',
        updatedAt: '2026-11-16T10:01:00.000Z',
        activity: { state: 'waiting_for_user', agentId: 'codex' },
      }),
      false,
    )
    expect(planRaised).toMatchObject([
      {
        kind: 'raise',
        id: `needs:${sessionId}:2026-11-16T10:01:00.000Z`,
        category: 'needs_input',
        priority: 3,
      },
    ])

    const planRevoked = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        updatedAt: '2026-11-16T10:02:00.000Z',
        activity: { state: 'idle' },
      }),
      false,
    )
    expect(planRevoked).toEqual([
      { kind: 'revoke', id: `needs:${sessionId}:2026-11-16T10:01:00.000Z`, sessionId },
    ])
  })

  it('raises failure for failed and abnormal interrupted runs/activities while keeping user_stopped silent', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // Abnormal interrupted run (non-user_stopped) emits failure once.
    const interruptedRunId = randomUUID()
    const interruptedPatch = makePatch({
      sessionId,
      status: 'paused',
      activity: { state: 'interrupted', agentId: 'codex' },
      latestRunId: interruptedRunId,
      runs: [
        makeRun(sessionId, {
          id: interruptedRunId,
          agentId: 'codex',
          status: 'interrupted',
          failureKind: 'agent_process_crash',
        }),
      ],
    })
    expect(projector.observe(interruptedPatch, false)).toMatchObject([
      {
        kind: 'raise',
        id: `failure:${sessionId}:${interruptedRunId}`,
        category: 'failure',
        priority: 2,
        agentId: 'codex',
      },
    ])
    // Duplicate patch for same interrupted run does not re-emit.
    expect(projector.observe(interruptedPatch, false)).toEqual([])

    // Explicit failed run emits failure once.
    const failedRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'error', agentId: 'claude' },
          latestRunId: failedRunId,
          runs: [
            makeRun(sessionId, {
              id: failedRunId,
              agentId: 'claude',
              status: 'failed',
              failureKind: 'context_limit',
            }),
          ],
        }),
        false,
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `failure:${sessionId}:${failedRunId}`,
        category: 'failure',
        priority: 2,
        agentId: 'claude',
      },
    ])

    // Reset to idle, then user_stopped interrupted run MUST stay silent even across follow-up patches.
    expect(
      projector.observe(
        makePatch({ sessionId, status: 'idle', activity: { state: 'idle' } }),
        false,
      ),
    ).toEqual([])
    const stoppedRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'interrupted', agentId: 'codex' },
          latestRunId: stoppedRunId,
          runs: [
            makeRun(sessionId, {
              id: stoppedRunId,
              agentId: 'codex',
              status: 'interrupted',
              failureKind: 'user_stopped',
            }),
          ],
        }),
        false,
      ),
    ).toEqual([])
    // Follow-up patch referencing latestRunId === stoppedRunId with empty runs also stays silent.
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'interrupted', agentId: 'codex' },
          latestRunId: stoppedRunId,
          runs: [],
          updatedAt: '2026-11-16T10:05:00.000Z',
        }),
        false,
      ),
    ).toEqual([])

    // New run clears userStoppedRunId and empty-run abnormal activity fallback notifies once.
    const newRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: newRunId,
          runs: [],
        }),
        false,
      ),
    ).toEqual([])
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'interrupted', agentId: 'claude' },
          latestRunId: newRunId,
          runs: [],
          updatedAt: '2026-11-16T10:06:00.000Z',
        }),
        false,
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `failure:${sessionId}:${newRunId}`,
        category: 'failure',
        priority: 2,
        agentId: 'claude',
      },
    ])
  })

  it('deduplicates collaboration failure against run failure and waits for settled completion', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const taskId = randomUUID()
    const failRunId = randomUUID()
    const completeRunId = randomUUID()

    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // Collaboration failure emits failure:<sessionId>:<runId> once even when run patch follows.
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          collaborationNotification: {
            taskId,
            revision: 1,
            runId: failRunId,
            state: 'failure',
            agentId: 'codex',
          },
          runs: [makeRun(sessionId, { id: failRunId, status: 'failed' })],
        }),
        false,
      ),
    ).toMatchObject([
      { kind: 'raise', id: `failure:${sessionId}:${failRunId}`, category: 'failure' },
    ])
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          runs: [makeRun(sessionId, { id: failRunId, status: 'failed' })],
        }),
        false,
      ),
    ).toEqual([])

    // Unsettled completion (pending nativeEffects or unsettled outputSnapshots) waits until settled.
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'completed',
          activity: { state: 'completed', agentId: 'claude' },
          runs: [
            makeRun(sessionId, {
              id: completeRunId,
              agentId: 'claude',
              status: 'completed',
              nativeEffectsState: 'pending',
              steerSummary: {
                settled: false,
                lastInputMessageId: randomUUID(),
                lastInputSequence: 1,
                activeSegmentOrdinal: 1,
                hasActiveSegmentBody: true,
              },
            }),
          ],
        }),
        false,
      ),
    ).toEqual([])

    // Routed continuation holds off completion for the first agent's run;
    // the continued run emits completion once routed continuation clears.
    const routedRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          pendingRoutedContinuation: true,
          runs: [
            makeRun(sessionId, {
              id: routedRunId,
              agentId: 'codex',
              status: 'completed',
              nativeEffectsState: 'settled',
              steerSummary: {
                settled: true,
                lastInputMessageId: randomUUID(),
                lastInputSequence: 1,
                activeSegmentOrdinal: 1,
                hasActiveSegmentBody: true,
              },
            }),
          ],
        }),
        false,
      ),
    ).toEqual([])

    // Once settled and no routed continuation, the final run emits completed exactly once.
    const completedEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'completed',
        activity: { state: 'completed', agentId: 'claude' },
        pendingRoutedContinuation: false,
        runs: [
          makeRun(sessionId, {
            id: completeRunId,
            agentId: 'claude',
            status: 'completed',
            nativeEffectsState: 'settled',
            steerSummary: {
              settled: true,
              lastInputMessageId: randomUUID(),
              lastInputSequence: 1,
              activeSegmentOrdinal: 1,
              hasActiveSegmentBody: true,
            },
          }),
        ],
      }),
      false,
    )
    expect(completedEvents).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:${completeRunId}`,
        category: 'completed',
        priority: 1,
        agentId: 'claude',
      },
    ])

    // Collaboration complete deduplicates against matching run completion.
    const collabCompleteRun = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'completed',
          activity: { state: 'completed', agentId: 'codex' },
          collaborationNotification: {
            taskId,
            revision: 2,
            runId: collabCompleteRun,
            state: 'complete',
            agentId: 'codex',
          },
          runs: [
            makeRun(sessionId, {
              id: collabCompleteRun,
              agentId: 'codex',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `collab-completed:${taskId}:${collabCompleteRun}`,
        category: 'completed',
      },
    ])
  })

  it('bounds tracked sessions and clears state on dispose', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(BASE_TIME))
    const projector = new SessionNotificationProjector()

    const firstSessionId = randomUUID()
    projector.observe(makePatch({ sessionId: firstSessionId, status: 'completed' }), false)
    for (let index = 0; index < 260; index += 1) {
      vi.advanceTimersByTime(10)
      projector.observe(makePatch({ sessionId: randomUUID(), status: 'idle' }), false)
    }
    // First session was evicted due to 256-session cap, so re-observing treats it as fresh baseline.
    expect(
      projector.observe(
        makePatch({
          sessionId: firstSessionId,
          status: 'completed',
          activity: { state: 'completed', agentId: 'codex' },
        }),
        false,
      ),
    ).toEqual([])

    projector.dispose()
    // After dispose, observing a session treats it as a fresh baseline again.
    expect(
      projector.observe(
        makePatch({
          sessionId: firstSessionId,
          status: 'completed',
          activity: { state: 'completed', agentId: 'codex' },
        }),
        false,
      ),
    ).toEqual([])
  })

  it('projects Antigravity (agy) approval/question needs_user and completion transitions while suppressing initial historical subscription state', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const historicalRunId = randomUUID()

    // Initial subscription snapshot with historical completed agy run MUST NOT emit notification!
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'completed',
          activity: { state: 'completed', agentId: 'agy' },
          latestRunId: historicalRunId,
          runs: [makeRun(sessionId, { id: historicalRunId, agentId: 'agy', status: 'completed' })],
        }),
        false,
      ),
    ).toEqual([])

    const liveRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'building',
          activity: { state: 'agent_working', agentId: 'agy' },
          latestRunId: liveRunId,
          runs: [makeRun(sessionId, { id: liveRunId, agentId: 'agy', status: 'running' })],
        }),
        false,
      ),
    ).toEqual([])

    // Waiting for Antigravity permission/elicitation emits needs_input with agentId: 'agy'
    const waitingEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'waiting_for_user',
        updatedAt: '2026-11-19T12:00:00.000Z',
        activity: { state: 'waiting_for_user', agentId: 'agy' },
        latestRunId: liveRunId,
      }),
      false,
    )
    expect(waitingEvents).toMatchObject([
      {
        kind: 'raise',
        category: 'needs_input',
        agentId: 'agy',
      },
    ])

    // Completion revokes needs_user and raises completed for agy
    const doneEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'completed',
        updatedAt: '2026-11-19T12:01:00.000Z',
        activity: { state: 'completed', agentId: 'agy' },
        latestRunId: liveRunId,
        runs: [
          makeRun(sessionId, {
            id: liveRunId,
            agentId: 'agy',
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
        ],
      }),
      false,
    )
    expect(doneEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'revoke', sessionId }),
        expect.objectContaining({
          kind: 'raise',
          category: 'completed',
          agentId: 'agy',
        }),
      ]),
    )
  })

  it('deduplicates waiting_for_user session status while pendingNativeInteractions owns the live prompt', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const runId = randomUUID()
    const requestId = randomUUID()

    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'agy' },
          latestRunId: runId,
          runs: [makeRun(sessionId, { id: runId, agentId: 'agy', status: 'running' })],
          pendingNativeInteractions: [],
        }),
        false,
      ),
    ).toEqual([])

    const raised = projector.observe(
      makePatch({
        sessionId,
        status: 'waiting_for_user',
        updatedAt: '2026-12-06T06:11:24.707Z',
        activity: { state: 'waiting_for_user', agentId: 'agy' },
        latestRunId: runId,
        pendingNativeInteractions: [makePendingInteraction(requestId, 'agy')],
      }),
      false,
    )
    expect(raised).toHaveLength(1)
    expect(raised).toMatchObject([
      {
        kind: 'raise',
        id: `native:${sessionId}:${requestId}`,
        category: 'needs_input',
        agentId: 'agy',
      },
    ])

    const revoked = projector.observe(
      makePatch({
        sessionId,
        status: 'discussing',
        updatedAt: '2026-12-06T06:12:01.116Z',
        activity: { state: 'agent_working', agentId: 'agy' },
        latestRunId: runId,
        pendingNativeInteractions: [],
      }),
      false,
    )
    expect(revoked).toEqual([{ kind: 'revoke', id: `native:${sessionId}:${requestId}`, sessionId }])
  })

  it('forwards sessionTitlePlaceholderKind on both first-observation and subsequent live pendingNativeInteractions', () => {
    const projector = new SessionNotificationProjector()
    const firstSession = randomUUID()
    const firstRequest = randomUUID()

    const firstEvents = projector.observe(
      makePatch({
        sessionId: firstSession,
        title: 'New session',
        titlePlaceholderKind: 'session',
        status: 'waiting_for_user',
        activity: { state: 'waiting_for_user', agentId: 'codex' },
        pendingNativeInteractions: [makePendingInteraction(firstRequest, 'codex')],
      }),
      false,
    )
    expect(firstEvents).toMatchObject([
      {
        kind: 'raise',
        id: `native:${firstSession}:${firstRequest}`,
        sessionTitle: 'New session',
        sessionTitlePlaceholderKind: 'session',
      },
    ])

    const secondSession = randomUUID()
    const secondRequest = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId: secondSession,
          title: 'New session',
          titlePlaceholderKind: 'session',
        }),
        false,
      ),
    ).toEqual([])
    const liveEvents = projector.observe(
      makePatch({
        sessionId: secondSession,
        title: 'New session',
        titlePlaceholderKind: 'session',
        status: 'waiting_for_user',
        activity: { state: 'waiting_for_user', agentId: 'claude' },
        pendingNativeInteractions: [makePendingInteraction(secondRequest, 'claude')],
      }),
      false,
    )
    expect(liveEvents).toMatchObject([
      {
        kind: 'raise',
        id: `native:${secondSession}:${secondRequest}`,
        sessionTitle: 'New session',
        sessionTitlePlaceholderKind: 'session',
      },
    ])
  })

  it('[R01] suppresses pre-delegation Lead, delegated specialists, clarification, and incremental triage, emitting one completed notification at final synthesis', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const parentLeadRunId = randomUUID()
    const specRun1 = randomUUID()
    const specRun2 = randomUUID()
    const clarRunId = randomUUID()
    const triageRunId = randomUUID()
    const midSynthRunId = randomUUID()
    const finalSynthRunId = randomUUID()
    const delegation1 = randomUUID()
    const delegation2 = randomUUID()
    const batchId = randomUUID()

    // Baseline on initial send
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'codex' },
          latestRunId: parentLeadRunId,
          runs: [makeRun(sessionId, { id: parentLeadRunId, agentId: 'codex', status: 'running' })],
        }),
        false,
      ),
    ).toEqual([])

    // 1. Parent Lead finishes dispatching delegate_role while queued delegations exist -> silent & locked completed
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: parentLeadRunId,
          runs: [
            makeRun(sessionId, {
              id: parentLeadRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'ordinary',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        {
          hasExecutableDelegationWork: true,
          delegatedParentRunIds: new Set([parentLeadRunId]),
        },
      ),
    ).toEqual([])

    // 2. Specialist 1 finishes during async gap before specialist 2 starts -> silent
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: specRun1,
          runs: [
            makeRun(sessionId, {
              id: specRun1,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              delegationId: delegation1,
              fanoutBatchId: batchId,
              runPurpose: 'delegated_specialist',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true },
      ),
    ).toEqual([])

    // 3. Silent Lead clarification micro-turn & incremental triage run finish -> silent
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: clarRunId,
          runs: [
            makeRun(sessionId, {
              id: clarRunId,
              agentId: 'codex',
              roleId: 'lead',
              delegationId: delegation2,
              runPurpose: 'delegation_clarification',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true },
      ),
    ).toEqual([])

    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: triageRunId,
          runs: [
            makeRun(sessionId, {
              id: triageRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'incremental_triage',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true },
      ),
    ).toEqual([])

    // 4. Specialist 2 finishes (last specialist) before Lead synthesis starts -> silent
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: specRun2,
          runs: [
            makeRun(sessionId, {
              id: specRun2,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              delegationId: delegation2,
              fanoutBatchId: batchId,
              runPurpose: 'delegated_specialist',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true },
      ),
    ).toEqual([])

    // 5. Intermediate chained synthesis delegates another round -> silent & locked completed
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: midSynthRunId,
          runs: [
            makeRun(sessionId, {
              id: midSynthRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'delegation_synthesis',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        {
          hasExecutableDelegationWork: true,
          delegatedParentRunIds: new Set([midSynthRunId]),
        },
      ),
    ).toEqual([])

    // 6. Final Lead synthesis settles with zero remaining delegations -> emits EXACTLY 1 completed
    //    and NEVER replays old parentLeadRunId or midSynthRunId even if re-included in patch.runs!
    const finalEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        latestRunId: finalSynthRunId,
        runs: [
          makeRun(sessionId, {
            id: parentLeadRunId,
            agentId: 'codex',
            roleId: 'lead',
            runPurpose: 'ordinary',
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
          makeRun(sessionId, {
            id: midSynthRunId,
            agentId: 'codex',
            roleId: 'lead',
            runPurpose: 'delegation_synthesis',
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
          makeRun(sessionId, {
            id: finalSynthRunId,
            agentId: 'codex',
            roleId: 'lead',
            runPurpose: 'delegation_synthesis',
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
        ],
      }),
      false,
      {
        hasExecutableDelegationWork: false,
        delegatedParentRunIds: new Set([parentLeadRunId, midSynthRunId]),
      },
    )
    expect(finalEvents).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:${finalSynthRunId}`,
        category: 'completed',
        priority: 1,
        agentId: 'codex',
      },
    ])

    // 7. Lead turn that cancelled its own delegations mid-turn (delegatedParentRunIds empty) notifies normally
    const selfCancelledLeadRunId = randomUUID()
    const selfCancelledEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        latestRunId: selfCancelledLeadRunId,
        runs: [
          makeRun(sessionId, {
            id: selfCancelledLeadRunId,
            agentId: 'codex',
            roleId: 'lead',
            runPurpose: 'ordinary',
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
        ],
      }),
      false,
      { hasExecutableDelegationWork: false, delegatedParentRunIds: new Set() },
    )
    expect(selfCancelledEvents).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:${selfCancelledLeadRunId}`,
        category: 'completed',
      },
    ])
  })

  it('[R02] suppresses specialist failure and empty-runs error fallback while Lead auto-resumes', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const specRunId = randomUUID()
    const delegationId = randomUUID()

    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // Specialist failRun patch (even if executable work flag temporarily false) -> silent
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'error', agentId: 'claude' },
          latestRunId: specRunId,
          runs: [
            makeRun(sessionId, {
              id: specRunId,
              agentId: 'claude',
              delegationId,
              runPurpose: 'delegated_specialist',
              status: 'failed',
              failureKind: 'context_limit',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true, latestRunIsInternalSubRun: true },
      ),
    ).toEqual([])

    // Follow-up empty-runs metadataPatch / 64 KiB trimmed patch with activity: error -> still silent
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'error', agentId: 'claude' },
          latestRunId: specRunId,
          runs: [],
        }),
        false,
        { hasExecutableDelegationWork: false, latestRunIsInternalSubRun: true },
      ),
    ).toEqual([])
  })

  it('[R03] coalesces delegation awaiting_approval/pending_user into one needs_input, refreshes on reclassification, revokes on clear, and stays silent on first baseline', () => {
    const projector = new SessionNotificationProjector()
    const historicalSession = randomUUID()
    const delHist = randomUUID()

    // First observation of historical session with awaiting_approval stays silent (baseline only)
    expect(
      projector.observe(
        makePatch({ sessionId: historicalSession, status: 'idle', activity: { state: 'idle' } }),
        false,
        {
          awaitingUserPrompts: [
            { delegationId: delHist, promptKey: `${delHist}:p-hist`, agentId: 'claude' },
          ],
        },
      ),
    ).toEqual([])

    // Live session: 0 -> 1 raises once; 1 -> 4 overlapping siblings stay silent (no chime storm)
    const sessionId = randomUUID()
    const del1 = randomUUID()
    const del2 = randomUUID()
    const del3 = randomUUID()
    const del4 = randomUUID()
    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    const firstRaise = projector.observe(
      makePatch({ sessionId, status: 'idle', activity: { state: 'idle' } }),
      false,
      {
        awaitingUserPrompts: [{ delegationId: del1, promptKey: `${del1}:p1`, agentId: 'claude' }],
      },
    )
    expect(firstRaise).toMatchObject([
      {
        kind: 'raise',
        id: `delegation-needs:${del1}:p1`,
        category: 'needs_input',
        priority: 3,
        agentId: 'claude',
      },
    ])

    // 3 more siblings enter awaiting_approval while del1 is still pending -> zero duplicate raise!
    expect(
      projector.observe(
        makePatch({ sessionId, status: 'idle', activity: { state: 'idle' } }),
        false,
        {
          awaitingUserPrompts: [
            { delegationId: del1, promptKey: `${del1}:p1`, agentId: 'claude' },
            { delegationId: del2, promptKey: `${del2}:p2`, agentId: 'claude' },
            { delegationId: del3, promptKey: `${del3}:p3`, agentId: 'codex' },
            { delegationId: del4, promptKey: `${del4}:clar`, agentId: 'agy' },
          ],
        },
      ),
    ).toEqual([])

    // Reclassification replaces promptKey with a disjoint set (e.g. write_git -> write_non_git) -> revoke old + raise new
    const reclassified = projector.observe(
      makePatch({ sessionId, status: 'idle', activity: { state: 'idle' } }),
      false,
      {
        awaitingUserPrompts: [{ delegationId: del1, promptKey: `${del1}:p1-v2`, agentId: 'codex' }],
      },
    )
    expect(reclassified).toMatchObject([
      { kind: 'revoke', id: `delegation-needs:${del1}:p1`, sessionId },
      {
        kind: 'raise',
        id: `delegation-needs:${del1}:p1-v2`,
        category: 'needs_input',
        agentId: 'codex',
      },
    ])

    // Clearing all approvals revokes the active delegation needs_input
    expect(
      projector.observe(
        makePatch({ sessionId, status: 'discussing', activity: { state: 'agent_working' } }),
        false,
        { awaitingUserPrompts: [], hasExecutableDelegationWork: true },
      ),
    ).toEqual([{ kind: 'revoke', id: `delegation-needs:${del1}:p1-v2`, sessionId }])
  })

  it('[R04] handles resumeFailedAt failure, retry revoke + re-raise, loopBreaker needs_input, and dual-source deduplication', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const batchId = randomUUID()
    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // 1. resumeFailedAt parks -> raises failure once
    const fail1 = projector.observe(makePatch({ sessionId, status: 'idle' }), false, {
      resumeFailure: {
        key: `${batchId}:2026-11-16T10:01:00.000Z`,
        reason: 'prep_timeout',
        agentId: 'codex',
      },
    })
    expect(fail1).toMatchObject([
      {
        kind: 'raise',
        id: `delegation-failure:${batchId}:2026-11-16T10:01:00.000Z`,
        category: 'failure',
        priority: 2,
        agentId: 'codex',
      },
    ])

    // Retry clears resumeFailedAt -> revokes
    expect(
      projector.observe(
        makePatch({ sessionId, status: 'discussing', activity: { state: 'agent_working' } }),
        false,
        { resumeFailure: undefined },
      ),
    ).toEqual([
      {
        kind: 'revoke',
        id: `delegation-failure:${batchId}:2026-11-16T10:01:00.000Z`,
        sessionId,
      },
    ])

    // Second failure with newer timestamp -> raises again
    const fail2 = projector.observe(makePatch({ sessionId, status: 'idle' }), false, {
      resumeFailure: {
        key: `${batchId}:2026-11-16T10:03:00.000Z`,
        reason: 'handoff_failed',
        agentId: 'codex',
      },
    })
    expect(fail2).toMatchObject([
      {
        kind: 'raise',
        id: `delegation-failure:${batchId}:2026-11-16T10:03:00.000Z`,
        category: 'failure',
      },
    ])

    // Clear for deduplication checks
    projector.observe(makePatch({ sessionId }), false, { resumeFailure: undefined })

    // 2. LoopBreaker paused_for_user + resumeFailure(loop_breaker_paused) -> ONLY loopBreaker needs_input (no duplicate failure!)
    const breakerTs = '2026-11-16T10:05:00.000Z'
    const breakerRaised = projector.observe(
      makePatch({
        sessionId,
        status: 'paused',
        activity: { state: 'paused', agentId: 'claude' },
        loopBreaker: {
          status: 'paused_for_user',
          autoPauseEnabled: true,
          reason: 'repeat_error',
          updatedAt: breakerTs,
        },
      }),
      false,
      {
        resumeFailure: {
          key: `${batchId}:${breakerTs}`,
          reason: 'loop_breaker_paused',
          agentId: 'claude',
        },
        loopBreaker: {
          status: 'paused_for_user',
          autoPauseEnabled: true,
          reason: 'repeat_error',
          updatedAt: breakerTs,
        },
      },
    )
    expect(breakerRaised).toHaveLength(1)
    expect(breakerRaised).toMatchObject([
      {
        kind: 'raise',
        id: `loop-breaker:${sessionId}:${breakerTs}`,
        category: 'needs_input',
        priority: 3,
      },
    ])

    // Toggling Auto-pause while continuously paused_for_user updates updatedAt but MUST NOT revoke + re-raise.
    const breakerToggledTs = '2026-11-16T10:05:30.000Z'
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'paused',
          activity: { state: 'paused', agentId: 'claude' },
          loopBreaker: {
            status: 'paused_for_user',
            autoPauseEnabled: false,
            reason: 'repeat_error',
            updatedAt: breakerToggledTs,
          },
        }),
        false,
        {
          resumeFailure: {
            key: `${batchId}:${breakerTs}`,
            reason: 'loop_breaker_paused',
            agentId: 'claude',
          },
          loopBreaker: {
            status: 'paused_for_user',
            autoPauseEnabled: false,
            reason: 'repeat_error',
            updatedAt: breakerToggledTs,
          },
        },
      ),
    ).toEqual([])

    // Clearing loopBreaker revokes loop-breaker notification
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'claude' },
          loopBreaker: { status: 'healthy', autoPauseEnabled: true },
        }),
        false,
        {
          resumeFailure: undefined,
          loopBreaker: { status: 'healthy', autoPauseEnabled: true },
        },
      ),
    ).toEqual([{ kind: 'revoke', id: `loop-breaker:${sessionId}:${breakerTs}`, sessionId }])

    // 3. Collaboration failure + resumeFailure -> ONLY collaboration failure (no duplicate delegation-failure)
    const taskId = randomUUID()
    const planRunId = randomUUID()
    const collabFail = projector.observe(
      makePatch({
        sessionId,
        status: 'paused',
        collaborationNotification: {
          taskId,
          revision: 2,
          runId: planRunId,
          state: 'failure',
          agentId: 'codex',
        },
      }),
      false,
      {
        resumeFailure: {
          key: `${batchId}:2026-11-16T10:07:00.000Z`,
          reason: 'handoff_failed',
          agentId: 'codex',
        },
      },
    )
    expect(collabFail).toHaveLength(1)
    expect(collabFail).toMatchObject([
      { kind: 'raise', id: `failure:${sessionId}:${planRunId}`, category: 'failure' },
    ])
  })

  it('[R05 & R06] preserves direct single-@role notifications, aggregates direct multi-@role fan-out symmetrically, and keeps concurrent read-only Lead turns accurate', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    expect(projector.observe(makePatch({ sessionId }), false)).toEqual([])

    // 1. Direct single @advisor (no delegationId, no fanoutBatchId) notifies normally
    const directSingleRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: directSingleRunId,
          runs: [
            makeRun(sessionId, {
              id: directSingleRunId,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              runPurpose: 'ordinary',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:${directSingleRunId}`,
        category: 'completed',
        agentId: 'claude',
      },
    ])

    // 2. Direct multi-@role fan-out: queued sibling holds off premature completed, then all-complete emits 1 completed
    const batchOk = randomUUID()
    const r1 = randomUUID()
    const r2 = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'idle',
          activity: { state: 'idle' },
          latestRunId: r1,
          runs: [
            makeRun(sessionId, {
              id: r1,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              fanoutBatchId: batchOk,
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        {
          pendingDirectFanoutBatchIds: new Set([batchOk]),
          directFanoutBatches: new Map([
            [
              batchOk,
              {
                batchId: batchOk,
                hasUnsettledMember: false,
                hasAbnormalFailure: false,
                allUserStopped: false,
                hasUserStoppedMember: false,
                hasCompletedMember: true,
                agentId: 'claude',
              },
            ],
          ]),
        },
      ),
    ).toEqual([])

    const batchOkDone = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        latestRunId: r2,
        runs: [
          makeRun(sessionId, {
            id: r2,
            agentId: 'codex',
            roleId: 'role-2',
            fanoutBatchId: batchOk,
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
        ],
      }),
      false,
      {
        pendingDirectFanoutBatchIds: new Set(),
        directFanoutBatches: new Map([
          [
            batchOk,
            {
              batchId: batchOk,
              hasUnsettledMember: false,
              hasAbnormalFailure: false,
              allUserStopped: false,
              hasUserStoppedMember: false,
              hasCompletedMember: true,
              agentId: undefined,
            },
          ],
        ]),
      },
    )
    expect(batchOkDone).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:fanout:${batchOk}`,
        category: 'completed',
      },
    ])
    expect(batchOkDone[0]?.kind === 'raise' && batchOkDone[0].agentId).toBeUndefined()

    // 3. Direct multi-@role fan-out where sibling 1 fails first and sibling 2 completes last -> 1 failure (symmetric!)
    const batchFailFirst = randomUUID()
    const rf1 = randomUUID()
    const rf2 = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'codex' },
          latestRunId: rf1,
          runs: [
            makeRun(sessionId, {
              id: rf1,
              agentId: 'claude',
              fanoutBatchId: batchFailFirst,
              status: 'failed',
              failureKind: 'context_limit',
            }),
          ],
        }),
        false,
        {
          directFanoutBatches: new Map([
            [
              batchFailFirst,
              {
                batchId: batchFailFirst,
                hasUnsettledMember: true,
                hasAbnormalFailure: true,
                allUserStopped: false,
                hasUserStoppedMember: false,
                hasCompletedMember: false,
                agentId: undefined,
              },
            ],
          ]),
        },
      ),
    ).toEqual([])

    const batchFailDone = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        latestRunId: rf2,
        runs: [
          makeRun(sessionId, {
            id: rf2,
            agentId: 'codex',
            fanoutBatchId: batchFailFirst,
            status: 'completed',
            nativeEffectsState: 'settled',
          }),
        ],
      }),
      false,
      {
        directFanoutBatches: new Map([
          [
            batchFailFirst,
            {
              batchId: batchFailFirst,
              hasUnsettledMember: false,
              hasAbnormalFailure: true,
              allUserStopped: false,
              hasUserStoppedMember: false,
              hasCompletedMember: true,
              agentId: undefined,
            },
          ],
        ]),
      },
    )
    expect(batchFailDone).toMatchObject([
      {
        kind: 'raise',
        id: `failure:${sessionId}:fanout:${batchFailFirst}`,
        category: 'failure',
      },
    ])

    // 4. Empty-runs metadataPatch after pre-create target exit still emits settled batch notification once
    const batchPreCreateExit = randomUUID()
    const preExitEvents = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        latestRunId: randomUUID(),
        runs: [],
      }),
      false,
      {
        pendingDirectFanoutBatchIds: new Set(),
        directFanoutBatches: new Map([
          [
            batchPreCreateExit,
            {
              batchId: batchPreCreateExit,
              hasUnsettledMember: false,
              hasAbnormalFailure: false,
              allUserStopped: false,
              hasUserStoppedMember: false,
              hasCompletedMember: true,
              agentId: 'claude',
            },
          ],
        ]),
      },
    )
    expect(preExitEvents).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:fanout:${batchPreCreateExit}`,
        category: 'completed',
        agentId: 'claude',
      },
    ])

    // 5. [R06] Concurrent independent Lead turn while a background read-only specialist is running waits until settled,
    //    and once specialist clears via a realistic empty-runs metadataPatch, the deferred independent Lead turn emits completed!
    const independentLeadRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'claude' },
          latestRunId: independentLeadRunId,
          runs: [
            makeRun(sessionId, {
              id: independentLeadRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'ordinary',
              status: 'completed',
              nativeEffectsState: 'settled',
            }),
          ],
        }),
        false,
        { hasExecutableDelegationWork: true, delegatedParentRunIds: new Set() },
      ),
    ).toEqual([])
    const delayedLeadDone = projector.observe(
      makePatch({
        sessionId,
        status: 'idle',
        activity: { state: 'idle' },
        runs: [],
      }),
      false,
      { hasExecutableDelegationWork: false, delegatedParentRunIds: new Set() },
    )
    expect(delayedLeadDone).toMatchObject([
      {
        kind: 'raise',
        id: `completed:${sessionId}:${independentLeadRunId}`,
        category: 'completed',
        agentId: 'codex',
      },
    ])
  })

  it('[R07] forgetSession revokes delegation needs, delegation failure, loop breaker, and direct fan-out IDs', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const delId = randomUUID()
    const failBatchId = randomUUID()
    const directBatchId = randomUUID()
    const breakerTs = '2026-11-16T10:15:00.000Z'
    const failTs = '2026-11-16T10:16:00.000Z'

    projector.observe(makePatch({ sessionId }), false)
    // Raise direct fanout completed + delegation needs + loop breaker on session A
    projector.observe(
      makePatch({ sessionId, status: 'idle', activity: { state: 'idle' } }),
      false,
      {
        directFanoutBatches: new Map([
          [
            directBatchId,
            {
              batchId: directBatchId,
              hasUnsettledMember: false,
              hasAbnormalFailure: false,
              allUserStopped: false,
              hasUserStoppedMember: false,
              hasCompletedMember: true,
              agentId: 'codex',
            },
          ],
        ]),
      },
    )
    const context: SessionNotificationObserveContext = {
      awaitingUserPrompts: [{ delegationId: delId, promptKey: `${delId}:p1`, agentId: 'claude' }],
      loopBreaker: { status: 'paused_for_user', autoPauseEnabled: true, updatedAt: breakerTs },
    }
    projector.observe(makePatch({ sessionId, status: 'paused' }), false, context)

    const revokedIds = new Set(projector.forgetSession(sessionId).map((event) => event.id))
    expect(revokedIds.has(`delegation-needs:${delId}:p1`)).toBe(true)
    expect(revokedIds.has(`loop-breaker:${sessionId}:${breakerTs}`)).toBe(true)
    expect(revokedIds.has(`completed:${sessionId}:fanout:${directBatchId}`)).toBe(true)

    // Raise delegation failure on session B and verify forgetSession revokes it cleanly
    const failSessionId = randomUUID()
    projector.observe(makePatch({ sessionId: failSessionId }), false)
    projector.observe(
      makePatch({ sessionId: failSessionId, status: 'idle', activity: { state: 'idle' } }),
      false,
      {
        resumeFailure: {
          key: `${failBatchId}:${failTs}`,
          reason: 'handoff_failed',
          agentId: 'codex',
        },
      },
    )
    const failRevokedIds = new Set(projector.forgetSession(failSessionId).map((event) => event.id))
    expect(failRevokedIds.has(`delegation-failure:${failBatchId}:${failTs}`)).toBe(true)
  })

  it('[R08] readSessionNotificationFacts returns accurate SQLite facts and keeps hot queries index-backed with 300 historical delegations', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pact-notify-facts-'))
    const db = await PactDatabase.open({
      filePath: join(tempDir, 'pact.sqlite'),
      migrationsFolder: MIGRATIONS_FOLDER,
    })
    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const now = '2026-11-16T10:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Notification Facts Test',
        directoryPath: tempDir,
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Notify Facts', createdAt: now },
        {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )

      const userMsgId = randomUUID()
      const parentRunId = randomUUID()
      const directBatchId = randomUUID()
      const directRun1 = randomUUID()
      const directRun2 = randomUUID()
      const specRunId = randomUUID()

      db.drizzle.transaction((tx) => {
        tx.insert(conversationMessages)
          .values({
            id: userMsgId,
            sessionId,
            role: 'user',
            content: 'Investigate',
            state: 'complete',
            sequence: 1,
            createdAt: now,
            updatedAt: now,
          })
          .run()
        tx.insert(agentRuns)
          .values([
            {
              id: parentRunId,
              sessionId,
              userMessageId: userMsgId,
              agentId: 'codex',
              roleId: 'lead',
              roleCapability: 'write',
              rolePersistence: 'persistent',
              turnWriteAccess: 'write',
              contextMode: 'incremental_handoff',
              runPurpose: 'ordinary',
              status: 'completed',
              nativeEffectsState: 'settled',
              attemptCount: 1,
              settingsRevision: 1,
              createdAt: now,
              updatedAt: now,
            },
            {
              id: specRunId,
              sessionId,
              userMessageId: userMsgId,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              roleCapability: 'read_only',
              rolePersistence: 'ephemeral_cold',
              turnWriteAccess: 'read_only',
              contextMode: 'clean_brief',
              runPurpose: 'delegated_specialist',
              delegationId: randomUUID(),
              status: 'failed',
              failureKind: 'context_limit',
              nativeEffectsState: 'settled',
              attemptCount: 1,
              settingsRevision: 1,
              createdAt: now,
              updatedAt: now,
            },
            {
              id: directRun1,
              sessionId,
              userMessageId: userMsgId,
              agentId: 'claude',
              roleId: 'builtin:advisor',
              roleCapability: 'read_only',
              rolePersistence: 'ephemeral_cold',
              turnWriteAccess: 'read_only',
              contextMode: 'incremental_handoff',
              fanoutBatchId: directBatchId,
              runPurpose: 'ordinary',
              status: 'completed',
              nativeEffectsState: 'settled',
              attemptCount: 1,
              settingsRevision: 1,
              createdAt: now,
              updatedAt: now,
            },
            {
              id: directRun2,
              sessionId,
              userMessageId: userMsgId,
              agentId: 'codex',
              roleId: 'role-b',
              roleCapability: 'read_only',
              rolePersistence: 'ephemeral_cold',
              turnWriteAccess: 'read_only',
              contextMode: 'incremental_handoff',
              fanoutBatchId: directBatchId,
              runPurpose: 'ordinary',
              status: 'failed',
              failureKind: 'context_limit',
              nativeEffectsState: 'settled',
              attemptCount: 1,
              settingsRevision: 1,
              createdAt: now,
              updatedAt: now,
            },
          ])
          .run()

        // Seed 300 historical claimed completed delegations to verify index plans never scan history
        const historicalRows = Array.from({ length: 300 }, (_, i) => ({
          id: randomUUID(),
          sessionId,
          rootUserMessageId: userMsgId,
          parentRunId,
          nativeCallId: `hist-call-${i}`,
          turnSequenceOrdinal: i + 1,
          targetRoleId: 'builtin:advisor',
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'claude' as const,
          capability: 'read_only' as const,
          turnWriteAccess: 'read_only' as const,
          rolePersistence: 'ephemeral_cold' as const,
          contextMode: 'clean_brief' as const,
          goal: `Historical ${i}`,
          doneCriteria: 'Done',
          status: 'completed' as const,
          resumeClaimedAt: now,
          createdAt: now,
          updatedAt: now,
        }))
        tx.insert(roleDelegations).values(historicalRows).run()

        // Add 1 awaiting_approval prompt and 1 resumeFailedAt row
        const promptId = randomUUID()
        tx.insert(roleDelegations)
          .values([
            {
              id: randomUUID(),
              sessionId,
              rootUserMessageId: userMsgId,
              parentRunId,
              nativeCallId: 'live-approval',
              turnSequenceOrdinal: 301,
              targetRoleId: 'builtin:advisor',
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'ephemeral_cold',
              contextMode: 'clean_brief',
              goal: 'Check approval',
              doneCriteria: 'Done',
              status: 'awaiting_approval',
              approvalPromptJson: JSON.stringify({
                promptId,
                baseKind: 'read_only_ask',
                isGitRepo: false,
              }),
              createdAt: now,
              updatedAt: now,
            },
            {
              id: randomUUID(),
              sessionId,
              rootUserMessageId: userMsgId,
              parentRunId,
              nativeCallId: 'live-resume-fail',
              turnSequenceOrdinal: 302,
              targetRoleId: 'builtin:advisor',
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'ephemeral_cold',
              contextMode: 'clean_brief',
              goal: 'Resume failed',
              doneCriteria: 'Done',
              status: 'completed',
              resumeClaimedAt: now,
              resumeFailedAt: '2026-11-16T10:09:00.000Z',
              resumeFailureReason: 'prep_timeout',
              createdAt: now,
              updatedAt: now,
            },
            {
              id: randomUUID(),
              sessionId,
              rootUserMessageId: userMsgId,
              parentRunId,
              nativeCallId: 'cancelled-with-stale-resume-fail',
              turnSequenceOrdinal: 303,
              targetRoleId: 'builtin:advisor',
              targetRoleSlug: 'advisor',
              targetRoleDisplayName: 'Advisor',
              targetRoleRevision: 1,
              targetAgentId: 'claude',
              capability: 'read_only',
              turnWriteAccess: 'read_only',
              rolePersistence: 'ephemeral_cold',
              contextMode: 'clean_brief',
              goal: 'Cancelled row with residual resume_failed_at',
              doneCriteria: 'Done',
              status: 'cancelled',
              resumeClaimedAt: now,
              resumeFailedAt: '2026-11-16T10:12:00.000Z',
              resumeFailureReason: 'stale_cancelled_failure',
              createdAt: now,
              updatedAt: '2026-11-16T10:12:00.000Z',
            },
          ])
          .run()
      })

      const facts = db.conversationRepository.readSessionNotificationFacts(sessionId, {
        candidateParentRunIds: [parentRunId],
        checkLatestRunId: specRunId,
        directFanoutBatchIds: [directBatchId],
      })
      expect(facts.hasExecutableDelegationWork).toBe(false)
      expect(facts.awaitingUserPrompts).toHaveLength(1)
      expect(facts.awaitingUserPrompts[0]!.agentId).toBe('claude')
      // Query 3 excludes newer status='cancelled' rows with residual resume_failed_at
      expect(facts.resumeFailure).toMatchObject({
        reason: 'prep_timeout',
        agentId: 'codex',
      })
      expect(facts.delegatedParentRunIds.has(parentRunId)).toBe(true)
      expect(facts.latestRunIsInternalSubRun).toBe(true)
      expect(facts.directFanoutBatches.get(directBatchId)).toEqual({
        batchId: directBatchId,
        hasUnsettledMember: false,
        hasAbnormalFailure: true,
        allUserStopped: false,
        hasUserStoppedMember: false,
        hasCompletedMember: true,
        agentId: undefined,
      })

      // EXPLAIN QUERY PLAN assertions for all index-backed notification queries
      const explain = (query: ReturnType<typeof sql>) =>
        db.drizzle
          .all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`)
          .map((row) => row.detail)
          .join('\n')

      expect(
        explain(sql`
          SELECT id, approval_prompt_json, target_agent_id
          FROM role_delegations INDEXED BY role_delegations_session_status_created_idx
          WHERE session_id = ${sessionId} AND status = 'awaiting_approval' AND resume_claimed_at IS NULL
          ORDER BY created_at ASC, id ASC LIMIT 32
        `),
      ).toMatch(/USING INDEX role_delegations_session_status_created_idx/u)

      expect(
        explain(sql`
          SELECT 1 FROM role_delegations INDEXED BY role_delegations_executable_idx
          WHERE (
            status IN ('queued_on_turn', 'approved', 'running')
            OR (status IN ('completed', 'declined', 'failed') AND resume_claimed_at IS NULL)
          )
            AND session_id = ${sessionId}
            AND (
              (
                status IN ('queued_on_turn', 'approved', 'running')
                AND (
                  clarification_json IS NULL
                  OR coalesce(json_extract(clarification_json, '$.status'), '') <> 'pending_user'
                )
              )
              OR (
                status IN ('completed', 'declined', 'failed')
                AND resume_claimed_at IS NULL
                AND resume_failed_at IS NULL
              )
            )
          LIMIT 1
        `),
      ).toMatch(/USING INDEX role_delegations_executable_idx/u)

      expect(
        explain(sql`
          SELECT d.id FROM role_delegations d INDEXED BY role_delegations_session_resume_failed_idx
          LEFT JOIN agent_runs p ON p.id = d.parent_run_id
          WHERE d.session_id = ${sessionId}
            AND d.resume_failed_at IS NOT NULL
            AND d.resume_lead_run_id IS NULL
            AND d.status IN ('completed', 'declined', 'failed')
          ORDER BY d.updated_at DESC, d.id DESC LIMIT 1
        `),
      ).toMatch(/USING INDEX role_delegations_session_resume_failed_idx/u)

      expect(
        explain(sql`
          SELECT DISTINCT parent_run_id
          FROM role_delegations INDEXED BY role_delegations_session_parent_ordinal_idx
          WHERE session_id = ${sessionId} AND parent_run_id IN (${parentRunId}) AND status <> 'cancelled'
        `),
      ).toMatch(/USING INDEX role_delegations_session_parent_ordinal_idx/u)

      expect(
        explain(sql`
          SELECT DISTINCT lead_run_id
          FROM incremental_triages INDEXED BY triage_batch_attempt
          WHERE session_id = ${sessionId} AND lead_run_id IN (${parentRunId})
        `),
      ).toMatch(/USING INDEX triage_batch_attempt/u)

      expect(
        explain(sql`
          SELECT DISTINCT resume_lead_run_id
          FROM role_delegations INDEXED BY role_delegations_resume_ordinal_idx
          WHERE resume_lead_run_id IS NOT NULL
            AND resume_lead_run_id IN (${parentRunId})
            AND session_id = ${sessionId}
        `),
      ).toMatch(/USING INDEX role_delegations_resume_ordinal_idx/u)

      expect(
        explain(sql`
          SELECT agent_id, status FROM agent_runs INDEXED BY agent_runs_fanout_batch_idx
          WHERE session_id = ${sessionId}
            AND fanout_batch_id = ${directBatchId}
            AND fanout_batch_id IS NOT NULL
            AND delegation_id IS NULL
            AND run_purpose = 'ordinary'
            AND fork_source_run_id IS NULL
            AND control_disposition <> 'abandoned'
          LIMIT 32
        `),
      ).toMatch(/USING INDEX agent_runs_fanout_batch_idx/u)
    } finally {
      db.close()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('[Review F1-F4] prevents direct fan-out replay on later metadata patches, keeps user-stopped/aborted direct fan-out silent, deduplicates unstarted synthesis revert, and avoids loop_breaker_paused failure leaks', () => {
    const projector = new SessionNotificationProjector()

    // Finding 1: cold-start baselined direct fan-out batch never downgrades to 'running' or replays after temporary working/awaitingUser
    const histSession = randomUUID()
    const histBatch = randomUUID()
    const histRun = randomUUID()
    const histDirectMap = new Map([
      [
        histBatch,
        {
          batchId: histBatch,
          hasUnsettledMember: false,
          hasAbnormalFailure: false,
          allUserStopped: false,
          hasUserStoppedMember: false,
          hasCompletedMember: true,
          agentId: 'claude' as const,
        },
      ],
    ])
    expect(
      projector.observe(
        makePatch({ sessionId: histSession, status: 'idle', latestRunId: histRun, runs: [] }),
        false,
        { directFanoutBatches: histDirectMap },
      ),
    ).toEqual([])
    // Temporary awaitingUser/working metadataPatch while latestRunId still points to histRun
    expect(
      projector.observe(
        makePatch({
          sessionId: histSession,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'claude' },
          latestRunId: histRun,
          runs: [],
        }),
        false,
        { directFanoutBatches: histDirectMap },
      ),
    ).toEqual([])
    // Clearing working MUST NOT replay the baselined historical direct fan-out batch!
    expect(
      projector.observe(
        makePatch({ sessionId: histSession, status: 'idle', latestRunId: histRun, runs: [] }),
        false,
        { directFanoutBatches: histDirectMap },
      ),
    ).toEqual([])

    // Finding 2 (Path A & Path B): user Stop / cancelDirectFanout stays completely silent
    const stopSession = randomUUID()
    const abortedBatch = randomUUID()
    const mixedStopBatch = randomUUID()
    projector.observe(makePatch({ sessionId: stopSession }), false)
    // Path A: R1 completed, R2 uncreated, cancelDirectFanout aborted the batch
    expect(
      projector.observe(makePatch({ sessionId: stopSession, status: 'idle', runs: [] }), false, {
        abortedDirectFanoutBatchIds: new Set([abortedBatch]),
        directFanoutBatches: new Map([
          [
            abortedBatch,
            {
              batchId: abortedBatch,
              hasUnsettledMember: false,
              hasAbnormalFailure: false,
              allUserStopped: false,
              hasUserStoppedMember: false,
              hasCompletedMember: true,
              agentId: 'claude',
            },
          ],
        ]),
      }),
    ).toEqual([])
    // Path B: R1 completed + R2 user_stopped followed by idle metadataPatch -> silent
    expect(
      projector.observe(makePatch({ sessionId: stopSession, status: 'idle', runs: [] }), false, {
        directFanoutBatches: new Map([
          [
            mixedStopBatch,
            {
              batchId: mixedStopBatch,
              hasUnsettledMember: false,
              hasAbnormalFailure: false,
              allUserStopped: false,
              hasUserStoppedMember: true,
              hasCompletedMember: true,
              agentId: undefined,
            },
          ],
        ]),
      }),
    ).toEqual([])

    // Finding 3: Confirmed-unstarted delegation_synthesis failure awaiting revert emits ONLY delegation-failure once, and Retry revokes it cleanly
    const revertSession = randomUUID()
    const unstartedSynthRunId = randomUUID()
    const dispatchedSynthRunId = randomUUID()
    const revertBatchId = randomUUID()
    const revertTs = '2026-11-16T10:20:00.000Z'
    projector.observe(makePatch({ sessionId: revertSession }), false)
    // Patch 1: failRun before onRunSettled reverts unstarted resume_lead_run_id -> silent
    expect(
      projector.observe(
        makePatch({
          sessionId: revertSession,
          status: 'paused',
          activity: { state: 'error', agentId: 'codex' },
          latestRunId: unstartedSynthRunId,
          runs: [
            makeRun(revertSession, {
              id: unstartedSynthRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'delegation_synthesis',
              status: 'failed',
              dispatchPhase: 'not_sent',
              nativeEffectsState: 'not_dispatched',
              failureKind: 'runtime_incompatible',
            }),
          ],
        }),
        false,
        { pendingRevertResumeRunIds: new Set([unstartedSynthRunId]) },
      ),
    ).toEqual([])
    // Patch 2: revertUnstartedDelegationResumeLeadRun stamps resumeFailure -> single delegation-failure raise
    expect(
      projector.observe(
        makePatch({ sessionId: revertSession, status: 'paused', runs: [] }),
        false,
        {
          resumeFailure: {
            key: `${revertBatchId}:${revertTs}`,
            reason: 'dispatch_not_started',
            agentId: 'codex',
          },
        },
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `delegation-failure:${revertBatchId}:${revertTs}`,
        category: 'failure',
      },
    ])
    // Patch 3: Retry clears resumeFailure -> single matching revoke (zero leaked failure:<sid>:<runId>!)
    expect(
      projector.observe(
        makePatch({
          sessionId: revertSession,
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'codex' },
          runs: [],
        }),
        false,
        { resumeFailure: undefined },
      ),
    ).toEqual([
      {
        kind: 'revoke',
        id: `delegation-failure:${revertBatchId}:${revertTs}`,
        sessionId: revertSession,
      },
    ])
    // Dispatched delegation_synthesis failure (not in pendingRevertResumeRunIds) still emits failure normally
    expect(
      projector.observe(
        makePatch({
          sessionId: revertSession,
          status: 'paused',
          activity: { state: 'error', agentId: 'codex' },
          latestRunId: dispatchedSynthRunId,
          runs: [
            makeRun(revertSession, {
              id: dispatchedSynthRunId,
              agentId: 'codex',
              roleId: 'lead',
              runPurpose: 'delegation_synthesis',
              status: 'failed',
              dispatchPhase: 'ended',
              nativeEffectsState: 'settled',
              failureKind: 'context_limit',
            }),
          ],
        }),
        false,
        { pendingRevertResumeRunIds: new Set() },
      ),
    ).toMatchObject([
      {
        kind: 'raise',
        id: `failure:${revertSession}:${dispatchedSynthRunId}`,
        category: 'failure',
      },
    ])

    // Finding 4: loopBreaker dismiss with persisted loop_breaker_paused / legacy reason emits zero failure,
    // and collaborationFailure taking over revokes active delegationFailureId
    const f4Session = randomUUID()
    const f4Batch = randomUUID()
    const f4Ts = '2026-11-16T10:30:00.000Z'
    projector.observe(makePatch({ sessionId: f4Session }), false)
    // Pause via loopBreaker
    const lbRaised = projector.observe(
      makePatch({ sessionId: f4Session, status: 'paused' }),
      false,
      {
        loopBreaker: {
          status: 'paused_for_user',
          autoPauseEnabled: true,
          reason: 'repeat_delegation_failure',
          updatedAt: f4Ts,
        },
        resumeFailure: {
          key: `${f4Batch}:${f4Ts}`,
          reason: 'loop_breaker_paused',
          agentId: 'codex',
        },
      },
    )
    expect(lbRaised).toMatchObject([
      { kind: 'raise', id: `loop-breaker:${f4Session}:${f4Ts}`, category: 'needs_input' },
    ])
    // Dismiss loopBreaker while resume_failed_at (even with legacy message string) remains persisted -> ONLY revoke, zero failure!
    expect(
      projector.observe(makePatch({ sessionId: f4Session, status: 'idle' }), false, {
        loopBreaker: { status: 'healthy', autoPauseEnabled: true },
        resumeFailure: {
          key: `${f4Batch}:${f4Ts}`,
          reason: 'Loop breaker paused automatic Lead resumption.',
          agentId: 'codex',
        },
      }),
    ).toEqual([{ kind: 'revoke', id: `loop-breaker:${f4Session}:${f4Ts}`, sessionId: f4Session }])
    // Active delegationFailureId superseded by collaborationFailure -> old delegationFailureId revoked!
    const activeFailKey = `${f4Batch}:2026-11-16T10:35:00.000Z`
    expect(
      projector.observe(makePatch({ sessionId: f4Session, status: 'idle' }), false, {
        resumeFailure: { key: activeFailKey, reason: 'handoff_failed', agentId: 'codex' },
      }),
    ).toMatchObject([
      { kind: 'raise', id: `delegation-failure:${activeFailKey}`, category: 'failure' },
    ])
    const taskId = randomUUID()
    const collabRunId = randomUUID()
    expect(
      projector.observe(
        makePatch({
          sessionId: f4Session,
          status: 'paused',
          collaborationNotification: {
            taskId,
            revision: 5,
            runId: collabRunId,
            state: 'failure',
            agentId: 'codex',
          },
        }),
        false,
        {
          resumeFailure: { key: activeFailKey, reason: 'handoff_failed', agentId: 'codex' },
        },
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'raise',
        id: `failure:${f4Session}:${collabRunId}`,
        category: 'failure',
      }),
      { kind: 'revoke', id: `delegation-failure:${activeFailKey}`, sessionId: f4Session },
    ])
  })
})
