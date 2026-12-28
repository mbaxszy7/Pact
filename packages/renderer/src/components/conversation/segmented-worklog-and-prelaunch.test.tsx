// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  LEAD_ROLE_ID,
  USER_SKIPPED_QUEUED_REASON,
  type AgentActivity,
  type AgentRun,
  type ConversationMessage,
  type ConversationPage,
  type RoleDelegationSummary,
  type WorkLogSegmentSummary,
} from '@pact/contracts'

import type { ConversationHistoryControls } from './useConversation'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { AgentActivityList, LiveActivityBar } from './AgentActivityList'
import {
  MAX_RESIDENT_ACTIVITY_SEGMENTS,
  activitySegmentKey,
  mergeActivityPage,
  windowFromPage,
} from './conversation-window'
import { PreStartDelegationRow } from './PreStartDelegationRow'
import { useConversationTranscriptVirtualizer } from './useConversationTranscriptVirtualizer'

afterEach(() => {
  cleanup()
})

const now = '2026-12-10T16:00:00.000Z'
const later14s = '2026-12-10T16:00:14.000Z'

function makeActivity(overrides: Partial<AgentActivity> = {}): AgentActivity {
  return {
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    agentId: 'codex',
    nativeId: crypto.randomUUID(),
    kind: 'tool',
    toolName: 'read_file',
    title: 'Read src/index.ts',
    detailRevision: 0,
    status: 'completed',
    sequence: 0,
    segmentOrdinal: 0,
    createdAt: now,
    updatedAt: later14s,
    ...overrides,
  }
}

describe('Modules 2–3 renderer regressions (Calm Work Log, Live Bar, LRU Segments, Pre-Launch Rows)', () => {
  it('renders single-entry collapsed LiveActivityBar with zero Peek/Hide pill and expands frameless thought prose on one click', () => {
    const runId = crypto.randomUUID()
    const activities: AgentActivity[] = [
      makeActivity({
        runId,
        kind: 'reasoning',
        title: 'Reasoning',
        detail: 'Checking refresh single-flight lock before running tests.',
        status: 'running',
        sequence: 0,
      }),
      makeActivity({
        runId,
        kind: 'tool',
        toolName: 'command',
        title: 'Running a command',
        detail: 'pnpm test:auth --watch=false',
        status: 'running',
        sequence: 1,
      }),
    ]
    const onToggle = vi.fn<(next: boolean) => void>()

    const { rerender } = render(
      <LocaleProvider>
        <LiveActivityBar
          activities={activities}
          agentId="codex"
          startedAt={now}
          expanded={false}
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )

    expect(screen.getByText('Running pnpm test:auth --watch=false')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Peek thought|Hide thought/iu })).toBeNull()
    expect(screen.queryByText(/Following steer/iu)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Running pnpm test:auth/iu }))
    expect(onToggle).toHaveBeenCalledWith(true)

    rerender(
      <LocaleProvider>
        <LiveActivityBar
          activities={activities}
          agentId="codex"
          startedAt={now}
          expanded
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )

    // Frameless editorial thought prose is visible directly without a second click
    expect(
      screen.getByText('Checking refresh single-flight lock before running tests.'),
    ).toBeTruthy()
  })

  it('R01/R02: LiveActivityBar preserves exact LoaderCircle SVG DOM identity across canExpand=false -> true transition', () => {
    const runId = crypto.randomUUID()
    const onToggle = vi.fn<(next: boolean) => void>()

    const { container, rerender } = render(
      <LocaleProvider>
        <LiveActivityBar
          activities={[]}
          fallbackLabel="Preparing…"
          agentId="claude"
          startedAt={now}
          expanded={false}
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )

    expect(container.querySelector('[data-pact-live-activity-toggle]')).toBeNull()
    expect(container.querySelector('output')?.textContent).toContain('Preparing…')
    const spinnerBefore = container.querySelector('svg.session-activity-spin')
    expect(spinnerBefore).not.toBeNull()

    rerender(
      <LocaleProvider>
        <LiveActivityBar
          activities={[
            makeActivity({
              runId,
              agentId: 'claude',
              kind: 'reasoning',
              title: 'Reasoning',
              detail: 'Inspecting git snapshot behavior.',
              status: 'running',
            }),
          ]}
          agentId="claude"
          startedAt={now}
          expanded={false}
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )

    expect(container.querySelector('[data-pact-live-activity-toggle]')).not.toBeNull()
    const spinnerAfter = container.querySelector('svg.session-activity-spin')
    expect(spinnerAfter).toBe(spinnerBefore)
  })

  it('R12: LiveActivityBar switches from completed tool to Thinking… or fallbackLabel/Working… without sticking on finished tools', () => {
    const runId = crypto.randomUUID()
    const onToggle = vi.fn<(next: boolean) => void>()

    // 1. Completed tool followed by reasoning -> shows Thinking…, NOT the completed tool title.
    const postToolThinking: AgentActivity[] = [
      makeActivity({
        runId,
        kind: 'tool',
        toolName: 'read_file',
        title: 'Read git-checkpoint-store.ts',
        status: 'completed',
        sequence: 0,
      }),
      makeActivity({
        runId,
        kind: 'reasoning',
        title: 'Reasoning',
        detail: 'Analyzing raw-byte snapshot path.',
        status: 'running',
        sequence: 1,
      }),
    ]
    const { rerender } = render(
      <LocaleProvider>
        <LiveActivityBar
          activities={postToolThinking}
          agentId="agy"
          startedAt={now}
          expanded={false}
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )
    expect(screen.getByText('Thinking…')).toBeTruthy()
    expect(screen.queryByText(/Read git-checkpoint-store\.ts/u)).toBeNull()

    // 2. Completed/failed tool with no newer activity -> falls back to fallbackLabel or Working… (never sticks on finished tool).
    const completedToolOnly: AgentActivity[] = [
      makeActivity({
        runId,
        kind: 'tool',
        toolName: 'run_command',
        title: 'Run pnpm test',
        detail: 'exit 1',
        status: 'failed',
        sequence: 0,
      }),
    ]
    rerender(
      <LocaleProvider>
        <LiveActivityBar
          activities={completedToolOnly}
          agentId="agy"
          startedAt={now}
          expanded={false}
          fallbackLabel="Preparing…"
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )
    expect(screen.getByText('Preparing…')).toBeTruthy()
    expect(screen.queryByText(/Run pnpm test/u)).toBeNull()

    // 3. Expanding still exposes the completed/failed tool step inside the work log.
    rerender(
      <LocaleProvider>
        <LiveActivityBar
          activities={completedToolOnly}
          agentId="agy"
          startedAt={now}
          expanded
          onToggleExpanded={onToggle}
        />
      </LocaleProvider>,
    )
    expect(screen.getByText('Working')).toBeTruthy()
    expect(screen.getByText(/Run pnpm test/u)).toBeTruthy()
  })

  it('groups consecutive tools, highlights failed steps inline with zero red header badge, and omits 0 steps on pure thinking', () => {
    const runId = crypto.randomUUID()
    const activities: AgentActivity[] = [
      makeActivity({ runId, toolName: 'read_file', title: 'Read a.ts', sequence: 0 }),
      makeActivity({ runId, toolName: 'read_file', title: 'Read b.ts', sequence: 1 }),
      makeActivity({ runId, toolName: 'grep_search', title: 'Search foo', sequence: 2 }),
      makeActivity({ runId, toolName: 'grep_search', title: 'Search bar', sequence: 3 }),
      makeActivity({
        runId,
        toolName: 'run_command',
        title: 'Run pnpm test',
        detail: 'FAIL assertion',
        status: 'failed',
        sequence: 4,
      }),
    ]
    const summary: WorkLogSegmentSummary = {
      segmentOrdinal: 0,
      toolSteps: 5,
      failedSteps: 1,
      interruptedSteps: 0,
      hasThinking: false,
      startedAt: now,
      endedAt: later14s,
    }

    const { rerender } = render(
      <LocaleProvider>
        <AgentActivityList
          activities={activities}
          summary={summary}
          segmentOrdinal={0}
          segmentOutcome="completed"
          active={false}
          agentId="codex"
          defaultExpanded
        />
      </LocaleProvider>,
    )

    const toggle = screen.getByRole('button', { name: /Worked for 14s · 5 steps/iu })
    expect(toggle.textContent).not.toMatch(/failed|recovered/iu)
    expect(screen.getByText('Read 2 files')).toBeTruthy()
    expect(screen.getByText('Ran 2 searches')).toBeTruthy()
    // M3: failed activity detail is collapsed by default and expands on click.
    expect(screen.queryByText('FAIL assertion')).toBeNull()
    const failedRowButton = screen.getByRole('button', { name: /Run pnpm test/iu })
    fireEvent.click(failedRowButton)
    expect(screen.getByText('FAIL assertion')).toBeTruthy()

    // Pure-thinking segment omits "0 steps"
    rerender(
      <LocaleProvider>
        <AgentActivityList
          activities={[
            makeActivity({ runId, kind: 'reasoning', title: 'Reasoning', detail: 'Only thinking' }),
          ]}
          summary={{
            segmentOrdinal: 1,
            toolSteps: 0,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: true,
            startedAt: now,
            endedAt: later14s,
          }}
          segmentOrdinal={1}
          segmentOutcome="completed"
          active={false}
          agentId="codex"
        />
      </LocaleProvider>,
    )
    const pureToggle = screen.getByRole('button', { name: /Continued for 14s/iu })
    expect(pureToggle.textContent).not.toMatch(/0 step/iu)
  })

  it('enforces resident segment LRU cap while protecting the active streaming segment', () => {
    const sessionId = crypto.randomUUID()
    const incarnation = crypto.randomUUID()
    const userId = crypto.randomUUID()
    const runs: AgentRun[] = Array.from(
      { length: MAX_RESIDENT_ACTIVITY_SEGMENTS + 1 },
      (_, index) => ({
        id: crypto.randomUUID(),
        sessionId,
        userMessageId: userId,
        agentId: 'codex',
        contextMode: 'incremental_handoff',
        status: index === 0 ? 'running' : 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt: now,
        updatedAt: now,
      }),
    )
    const initialPage: Extract<ConversationPage, { scope: 'messages' }> = {
      scope: 'messages',
      sessionId,
      observation: { incarnation, sequence: 1 },
      header: {
        session: {
          id: sessionId,
          title: 'LRU test',
          titleSource: 'local',
          status: 'discussing',
          activity: { state: 'agent_working', agentId: 'codex' },
          hasUnread: false,
          updatedAt: now,
        },
        latestRun: runs[0]!,
        commentsRevision: 0,
      },
      messages: runs.map((run, index) => ({
        kind: 'complete' as const,
        message: {
          id: index === 0 ? userId : crypto.randomUUID(),
          sessionId,
          runId: run.id,
          role: 'assistant' as const,
          agentId: 'codex' as const,
          content: `Reply ${index}`,
          contentRevision: 0,
          state: index === 0 ? ('streaming' as const) : ('complete' as const),
          sequence: index,
          createdAt: now,
          updatedAt: now,
        },
        hasComments: false,
      })),
      runs,
      hasOlder: false,
      hasNewer: false,
    }

    let win = windowFromPage(initialPage)
    for (let i = 0; i < runs.length; i += 1) {
      const r = runs[i]!
      win = mergeActivityPage(win, {
        scope: 'activities',
        sessionId,
        runId: r.id,
        segmentOrdinal: 0,
        observation: { incarnation, sequence: 1 },
        activities: [{ kind: 'complete', activity: makeActivity({ sessionId, runId: r.id }) }],
        truncated: false,
      })!
    }

    // Cap is MAX_RESIDENT_ACTIVITY_SEGMENTS resident segments, and active running run[0] must survive eviction!
    expect(Object.keys(win.activitySegments)).toHaveLength(MAX_RESIDENT_ACTIVITY_SEGMENTS)
    expect(win.activitySegments[activitySegmentKey(runs[0]!.id, 0)]).toBeDefined()
    expect(win.activitySegments[activitySegmentKey(runs[1]!.id, 0)]).toBeUndefined()
  })

  it('renders PreStartDelegationRow expand/collapse and orders multi-hop rows chronologically in the transcript virtualizer', () => {
    const sessionId = crypto.randomUUID()
    const rootUserId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const leadMsgId = crypto.randomUUID()
    const delegation: RoleDelegationSummary = {
      id: crypto.randomUUID(),
      sessionId,
      rootUserMessageId: rootUserId,
      parentRunId: leadRunId,
      turnSequenceOrdinal: 1,
      targetRoleId: crypto.randomUUID(),
      targetRoleSlug: 'advisor',
      targetRoleDisplayName: 'Advisor',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Audit CSP sandbox rules',
      doneCriteria: 'Report violations',
      status: 'failed',
      declineReason: 'Provider binary missing',
      createdAt: now,
      updatedAt: now,
    }

    render(
      <LocaleProvider>
        <PreStartDelegationRow delegation={delegation} />
      </LocaleProvider>,
    )
    expect(screen.getByText('@advisor')).toBeTruthy()
    expect(screen.getByText('Failed to start')).toBeTruthy()
    expect(screen.queryByText('Provider binary missing')).toBeNull()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('Provider binary missing')).toBeTruthy()

    const codeOnlyDelegation: RoleDelegationSummary = {
      ...delegation,
      id: crypto.randomUUID(),
      status: 'cancelled',
      declineCode: 'loop_breaker_paused',
      declineReason: undefined,
    }
    const { unmount: unmountCodeOnly } = render(
      <LocaleProvider>
        <PreStartDelegationRow delegation={codeOnlyDelegation} />
      </LocaleProvider>,
    )
    const buttons = screen.getAllByRole('button')
    fireEvent.click(buttons[buttons.length - 1]!)
    expect(
      screen.getByText(
        /Blocked from starting because repeated failures paused automatic delegation/i,
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/Lead resumption/i)).toBeNull()
    unmountCodeOnly()

    const messages: ConversationMessage[] = [
      {
        id: rootUserId,
        sessionId,
        role: 'user',
        content: 'Run advisor',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: leadMsgId,
        sessionId,
        runId: leadRunId,
        replyToMessageId: rootUserId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Lead response',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt: now,
        updatedAt: now,
      },
    ]
    const runs: AgentRun[] = [
      {
        contextMode: 'incremental_handoff',
        id: leadRunId,
        sessionId,
        userMessageId: rootUserId,
        agentId: 'codex',
        status: 'completed',
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        createdAt: now,
        updatedAt: now,
      },
    ]

    const historyStub: ConversationHistoryControls = {
      protectReading: vi.fn<(messageId: string | undefined) => void>(),
      readingPositionLost: false,
      retryRead: vi.fn<() => void>(),
      window: undefined,
      loadingPage: false,
      pageError: undefined,
      gapRecoveryPending: false,
      historyResyncToken: 0,
      loadingActivityKey: undefined,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<() => void>(),
      retryComments: vi.fn<() => void>(),
      activityError: undefined,
      oversizedActivities: {},
      expandedActivityBody: undefined,
      loadOlder: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      loadLatest: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      recoverFromGap: vi.fn<(messageId: string) => Promise<void>>(() => Promise.resolve()),
      ensureMessage: vi.fn<(messageId: string) => Promise<void>>(() => Promise.resolve()),
      loadActivities: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      loadRunArtifacts: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      closeRunArtifacts: vi.fn<() => void>(),
      loadMoreActivityBody: vi.fn<() => void>(),
    }
    const { result } = renderHook(() =>
      useConversationTranscriptVirtualizer({
        visible: true,
        loading: false,
        snapshot: {
          sessionId,
          observation: { incarnation: crypto.randomUUID(), sequence: 1 },
          session: {
            id: sessionId,
            title: 'Pre-launch test',
            titleSource: 'local',
            status: 'idle',
            activity: { state: 'idle' },
            hasUnread: false,
            updatedAt: now,
          },
          messages,
          runs,
          activities: [],
          nativeContexts: [],
          terminalPreStartDelegations: [delegation],
          commentsRevision: 0,
          draftComments: [],
        },
        history: historyStub,
        activeRun: undefined,
        activeRunHasMessage: false,
        runsById: new Map(runs.map((r) => [r.id, r])),
        activityOwnerMessageByRun: new Map(),
        queuedInputId: undefined,
        messageNavigation: undefined,
        dismissedNavigation: undefined,
        dismissCommentNavigation: () => undefined,
        isNavigationApplied: () => false,
        markNavigationApplied: () => undefined,
      }),
    )
    const keys = result.current.rows.map((row) => row.message?.id ?? row.key)
    expect(keys).toEqual([rootUserId, leadMsgId, `pre-start-delegation:${delegation.id}`])
  })

  it('synthesizes Remote Wire v1 0/6 and 6/6 fan-out groups when fanoutBatches is omitted, suppresses duplicate specialist rows, and restricts fallback canSkip conservatively', () => {
    const sessionId = crypto.randomUUID()
    const rootUserId = crypto.randomUUID()
    const leadRunId = crypto.randomUUID()
    const leadMsgId = crypto.randomUUID()
    const batchId = crypto.randomUUID()

    const messages: ConversationMessage[] = [
      {
        id: rootUserId,
        sessionId,
        role: 'user',
        content: 'Run 6 checks',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: leadMsgId,
        sessionId,
        runId: leadRunId,
        replyToMessageId: rootUserId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Dispatching 6 specialists.',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt: now,
        updatedAt: now,
      },
    ]

    const makeParentLead = (nativeEffectsState: AgentRun['nativeEffectsState']): AgentRun => ({
      contextMode: 'incremental_handoff',
      id: leadRunId,
      sessionId,
      userMessageId: rootUserId,
      agentId: 'codex',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      nativeEffectsState,
      model: null,
      effort: null,
      createdAt: now,
      updatedAt: now,
    })

    const makeDelegation = (
      ordinal: number,
      status: RoleDelegationSummary['status'],
      specialistRunId?: string,
    ): RoleDelegationSummary => ({
      id: `10000000-0000-4000-8000-00000000000${ordinal}`,
      sessionId,
      rootUserMessageId: rootUserId,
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
      goal: `Check #${ordinal}`,
      doneCriteria: 'Done',
      status,
      ...(specialistRunId ? { specialistRunId } : {}),
      createdAt: now,
      updatedAt: now,
    })

    const queuedDelegations = Array.from({ length: 6 }, (_, i) =>
      makeDelegation(i + 1, 'queued_on_turn'),
    )

    const historyStub: ConversationHistoryControls = {
      protectReading: vi.fn<(messageId: string | undefined) => void>(),
      readingPositionLost: false,
      retryRead: vi.fn<() => void>(),
      window: undefined,
      loadingPage: false,
      pageError: undefined,
      gapRecoveryPending: false,
      historyResyncToken: 0,
      loadingActivityKey: undefined,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: vi.fn<() => void>(),
      retryComments: vi.fn<() => void>(),
      activityError: undefined,
      oversizedActivities: {},
      expandedActivityBody: undefined,
      loadOlder: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      loadLatest: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      recoverFromGap: vi.fn<(messageId: string) => Promise<void>>(() => Promise.resolve()),
      ensureMessage: vi.fn<(messageId: string) => Promise<void>>(() => Promise.resolve()),
      loadActivities: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      loadRunArtifacts: vi.fn<() => Promise<void>>(() => Promise.resolve()),
      closeRunArtifacts: vi.fn<() => void>(),
      loadMoreActivityBody: vi.fn<() => void>(),
    }

    const baseSession = {
      id: sessionId,
      title: 'Remote Wire v1 test',
      titleSource: 'local' as const,
      status: 'idle' as const,
      activity: { state: 'idle' as const },
      hasUnread: false,
      updatedAt: now,
    }

    // 1. 0/6 queued with pending parent effects -> synthesized group with canSkip === false
    const pendingParent = makeParentLead('pending')
    const { result, rerender } = renderHook(
      ({
        runs,
        delegations,
        msgs,
        workflowRestartPaused,
      }: {
        runs: AgentRun[]
        delegations: RoleDelegationSummary[]
        msgs: ConversationMessage[]
        workflowRestartPaused: boolean
      }) =>
        useConversationTranscriptVirtualizer({
          visible: true,
          loading: false,
          workflowRestartPaused,
          snapshot: {
            sessionId,
            observation: { incarnation: crypto.randomUUID(), sequence: 1 },
            session: baseSession,
            messages: msgs,
            runs,
            activities: [],
            nativeContexts: [],
            delegations,
            fanoutBatches: undefined,
            commentsRevision: 0,
            draftComments: [],
          },
          history: historyStub,
          activeRun: undefined,
          activeRunHasMessage: false,
          runsById: new Map(runs.map((r) => [r.id, r])),
          activityOwnerMessageByRun: new Map(),
          queuedInputId: undefined,
          messageNavigation: undefined,
          dismissedNavigation: undefined,
          dismissCommentNavigation: () => undefined,
          isNavigationApplied: () => false,
          markNavigationApplied: () => undefined,
        }),
      {
        initialProps: {
          runs: [pendingParent],
          delegations: queuedDelegations,
          msgs: messages,
          workflowRestartPaused: false,
        },
      },
    )

    const fanout06Pending = result.current.rows.find((row) => row.key === `fanout:${batchId}`)
    expect(fanout06Pending?.fanout?.entries).toHaveLength(6)
    expect(fanout06Pending?.fanout?.entries.every((e) => e.member?.canSkip === false)).toBe(true)

    // 2. Settled parent + workflowRestartPaused: true -> still canSkip === false
    const settledParent = makeParentLead('settled')
    rerender({
      runs: [settledParent],
      delegations: queuedDelegations,
      msgs: messages,
      workflowRestartPaused: true,
    })
    expect(
      result.current.rows
        .find((row) => row.key === `fanout:${batchId}`)
        ?.fanout?.entries.every((e) => e.member?.canSkip === false),
    ).toBe(true)

    // 3. Settled parent + workflowRestartPaused: false -> all 6 queued members advertise canSkip === true
    rerender({
      runs: [settledParent],
      delegations: queuedDelegations,
      msgs: messages,
      workflowRestartPaused: false,
    })
    expect(
      result.current.rows
        .find((row) => row.key === `fanout:${batchId}`)
        ?.fanout?.entries.every((e) => e.member?.canSkip === true),
    ).toBe(true)

    // 4. 6/6 running/completed with only 4 delegations surviving in `snapshot.delegations` + 2 evicted specialist runs still in `snapshot.runs`:
    //    synthesizes all 6 members once and suppresses duplicate specialist reply rows.
    const specialistRuns: AgentRun[] = Array.from({ length: 6 }, (_, i) => ({
      id: `20000000-0000-4000-8000-00000000000${i + 1}`,
      sessionId,
      userMessageId: rootUserId,
      agentId: 'codex',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      roleDisplayName: 'Advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      delegationId: queuedDelegations[i]!.id,
      fanoutBatchId: batchId,
      status: i < 2 ? 'completed' : 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: `2026-12-10T16:00:0${i + 1}.000Z`,
      updatedAt: `2026-12-10T16:00:0${i + 1}.000Z`,
    }))
    const specMessages: ConversationMessage[] = [
      ...messages,
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: specialistRuns[0]!.id,
        replyToMessageId: rootUserId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Finding #1',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt: later14s,
        updatedAt: later14s,
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId: specialistRuns[1]!.id,
        replyToMessageId: rootUserId,
        role: 'assistant',
        agentId: 'codex',
        content: 'Finding #2',
        contentRevision: 0,
        state: 'complete',
        sequence: 4,
        createdAt: later14s,
        updatedAt: later14s,
      },
    ]
    const surviving4Delegations = queuedDelegations
      .slice(2)
      .map((d, idx) => makeDelegation(idx + 3, 'running', specialistRuns[idx + 2]!.id))
    rerender({
      runs: [settledParent, ...specialistRuns],
      delegations: surviving4Delegations,
      msgs: specMessages,
      workflowRestartPaused: false,
    })

    const finalFanoutRows = result.current.rows.filter((row) => row.key === `fanout:${batchId}`)
    expect(finalFanoutRows).toHaveLength(1)
    expect(finalFanoutRows[0]!.fanout?.entries).toHaveLength(6)
    expect(
      result.current.rows.filter(
        (row) => row.message?.role === 'assistant' && row.message.runId !== leadRunId,
      ),
    ).toHaveLength(0)

    // 5. Astra R2 #1 & #4: Silent Lead clarification micro-turn preserves sibling canSkip,
    //    skipped #5 in terminalPreStartDelegations beats stale queued summary, and answered #6
    //    re-launched on Run B targets Run B without stale pending_user.
    const run6AId = crypto.randomUUID()
    const run6BId = crypto.randomUUID()
    const silentClarRun: AgentRun = {
      contextMode: 'clean_brief',
      id: crypto.randomUUID(),
      sessionId,
      userMessageId: rootUserId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      delegationId: queuedDelegations[0]!.id,
      fanoutBatchId: batchId,
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-10T16:00:10.000Z',
      updatedAt: '2026-12-10T16:00:10.000Z',
    }
    const run6A: AgentRun = {
      ...specialistRuns[5]!,
      id: run6AId,
      status: 'completed',
      createdAt: '2026-12-10T16:00:05.000Z',
      updatedAt: '2026-12-10T16:00:06.000Z',
    }
    const run6B: AgentRun = {
      ...specialistRuns[5]!,
      id: run6BId,
      status: 'running',
      createdAt: '2026-12-10T16:00:20.000Z',
      updatedAt: '2026-12-10T16:00:20.000Z',
    }
    const staleDel5 = makeDelegation(5, 'queued_on_turn')
    const freshSkippedDel5: RoleDelegationSummary = {
      ...staleDel5,
      status: 'declined',
      declineCode: USER_SKIPPED_QUEUED_REASON,
      updatedAt: '2026-12-10T16:00:15.000Z',
    }
    const staleDel6 = {
      ...makeDelegation(6, 'awaiting_approval', run6AId),
      clarification: { status: 'pending_user' as const, question: 'Old question?' },
    }
    const { result: clarSkipResult, rerender: rerenderClarSkip } = renderHook(
      ({ extraRuns }: { extraRuns: AgentRun[] }) =>
        useConversationTranscriptVirtualizer({
          visible: true,
          loading: false,
          workflowRestartPaused: false,
          snapshot: {
            sessionId,
            observation: { incarnation: crypto.randomUUID(), sequence: 2 },
            session: baseSession,
            messages,
            runs: [settledParent, silentClarRun, run6A, run6B, ...extraRuns],
            activities: [],
            nativeContexts: [],
            delegations: [
              makeDelegation(1, 'queued_on_turn'),
              makeDelegation(2, 'queued_on_turn'),
              makeDelegation(3, 'queued_on_turn'),
              staleDel5,
              staleDel6,
            ],
            terminalPreStartDelegations: [freshSkippedDel5],
            fanoutBatches: undefined,
            commentsRevision: 0,
            draftComments: [],
          },
          history: historyStub,
          activeRun: undefined,
          activeRunHasMessage: false,
          runsById: new Map(
            [settledParent, silentClarRun, run6A, run6B, ...extraRuns].map((r) => [r.id, r]),
          ),
          activityOwnerMessageByRun: new Map(),
          queuedInputId: undefined,
          messageNavigation: undefined,
          dismissedNavigation: undefined,
          dismissCommentNavigation: () => undefined,
          isNavigationApplied: () => false,
          markNavigationApplied: () => undefined,
        }),
      { initialProps: { extraRuns: [] as AgentRun[] } },
    )

    const mixedRow = clarSkipResult.current.rows.find((row) => row.key === `fanout:${batchId}`)
    expect(mixedRow).toBeDefined()
    const entry1 = mixedRow!.fanout!.entries.find(
      (e) => e.member?.delegationId === queuedDelegations[0]!.id,
    )
    const entry5 = mixedRow!.fanout!.entries.find((e) => e.member?.delegationId === staleDel5.id)
    const entry6 = mixedRow!.fanout!.entries.find((e) => e.member?.delegationId === staleDel6.id)
    // Silent Lead clarification micro-turn MUST NOT disable sibling #1's canSkip
    expect(entry1?.member?.canSkip).toBe(true)
    // Skipped #5 in terminalPreStartDelegations beats stale queued summary and avoids duplicate row
    expect(entry5?.member?.skipped).toBe(true)
    expect(entry5?.member?.canSkip).toBe(false)
    expect(entry5?.delegation?.status).toBe('declined')
    expect(
      clarSkipResult.current.rows.some((r) => r.key === `pre-start-delegation:${staleDel5.id}`),
    ).toBe(false)
    // Re-launched #6 binds to newer Run B and clears stale pending_user clarification on effectiveDelegation
    expect(entry6?.run?.id).toBe(run6BId)
    expect(entry6?.member?.status).toBe('running')
    expect(entry6?.delegation?.clarification).toBeUndefined()

    // Genuine subsequent main Lead turn (delegationId: undefined) MUST disable sibling canSkip
    const genuineNextLead: AgentRun = {
      contextMode: 'incremental_handoff',
      id: crypto.randomUUID(),
      sessionId,
      userMessageId: rootUserId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      status: 'running',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-10T16:00:30.000Z',
      updatedAt: '2026-12-10T16:00:30.000Z',
    }
    rerenderClarSkip({ extraRuns: [genuineNextLead] })
    const entry1AfterLead = clarSkipResult.current.rows
      .find((row) => row.key === `fanout:${batchId}`)
      ?.fanout?.entries.find((e) => e.member?.delegationId === queuedDelegations[0]!.id)
    expect(entry1AfterLead?.member?.canSkip).toBe(false)

    // Astra R3 #2: Virtualizer keeps authoritative `cancelled` (not overwritten by completed Run A)
    // and keeps answered (`approved` without specialistRunId) awaiting slot unbound from old Run A.
    const delCancelledAfterRunA: RoleDelegationSummary = {
      ...makeDelegation(5, 'cancelled', run6AId),
      declineCode: 'loop_breaker_paused',
      clarification: { status: 'pending_user', question: 'Old question?' },
      updatedAt: '2026-12-10T16:00:08.000Z',
    }
    const delAnsweredWaitingSlot: RoleDelegationSummary = {
      ...makeDelegation(6, 'approved'),
      clarification: {
        status: 'answered',
        question: 'Old question?',
        answer: 'Proceed carefully',
        resolvedBy: 'user',
      },
      updatedAt: '2026-12-10T16:00:12.000Z',
    }
    const { result: r3Result } = renderHook(() =>
      useConversationTranscriptVirtualizer({
        visible: true,
        loading: false,
        workflowRestartPaused: false,
        snapshot: {
          sessionId,
          observation: { incarnation: crypto.randomUUID(), sequence: 3 },
          session: baseSession,
          messages,
          runs: [
            settledParent,
            run6A,
            {
              ...specialistRuns[4]!,
              id: run6AId,
              delegationId: delCancelledAfterRunA.id,
              status: 'completed',
            },
          ],
          activities: [],
          nativeContexts: [],
          delegations: [
            makeDelegation(1, 'queued_on_turn'),
            delCancelledAfterRunA,
            delAnsweredWaitingSlot,
          ],
          terminalPreStartDelegations: [],
          fanoutBatches: undefined,
          commentsRevision: 0,
          draftComments: [],
        },
        history: historyStub,
        activeRun: undefined,
        activeRunHasMessage: false,
        runsById: new Map([
          [settledParent.id, settledParent],
          [run6A.id, { ...run6A, status: 'completed' }],
        ]),
        activityOwnerMessageByRun: new Map(),
        queuedInputId: undefined,
        messageNavigation: undefined,
        dismissedNavigation: undefined,
        dismissCommentNavigation: () => undefined,
        isNavigationApplied: () => false,
        markNavigationApplied: () => undefined,
      }),
    )
    const r3Row = r3Result.current.rows.find((row) => row.key === `fanout:${batchId}`)
    const r3CancelledEntry = r3Row?.fanout?.entries.find(
      (e) => e.member?.delegationId === delCancelledAfterRunA.id,
    )
    const r3AnsweredEntry = r3Row?.fanout?.entries.find(
      (e) => e.member?.delegationId === delAnsweredWaitingSlot.id,
    )
    expect(r3CancelledEntry?.member?.status).toBe('cancelled')
    expect(r3CancelledEntry?.delegation?.status).toBe('cancelled')
    expect(r3AnsweredEntry?.member?.status).toBe('approved')
    expect(r3AnsweredEntry?.run).toBeUndefined()
    expect(r3AnsweredEntry?.delegation?.specialistRunId).toBeUndefined()
  })
})
