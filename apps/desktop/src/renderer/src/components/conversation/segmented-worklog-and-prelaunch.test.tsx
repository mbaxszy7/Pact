// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentActivity,
  AgentRun,
  ConversationMessage,
  ConversationPage,
  RoleDelegationSummary,
  WorkLogSegmentSummary,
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
})
