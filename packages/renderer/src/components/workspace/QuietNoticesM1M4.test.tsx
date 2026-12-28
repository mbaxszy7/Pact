import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
// @vitest-environment jsdom
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  CollaborationSession,
  ConversationMessage,
  DesktopBridge,
  DiagnosticStatus,
  LocaleSnapshot,
  LoopBreakerState,
  RemoteActiveHostContext,
  RuntimePreparation,
  SessionIssues,
  WorktreeDeliveryStatus,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole, LEAD_ROLE_ID } from '@pact/contracts'
import { createI18n } from '@pact/i18n'

import type { ConversationViewProjection } from '../conversation/conversation-window'
import type { ConversationHistoryControls } from '../conversation/useConversation'
import type { LocalTelemetryFlow } from '../local-telemetry/useLocalTelemetry'

import { deriveRuntimeRecoveryState, resolveComposerTargetAgents } from '../../app/session-issues'
import { useAppNotifications } from '../../app/useAppNotifications'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { formatLocalizedError } from '../../rpc-result'
import { LiveActivityBar } from '../conversation/AgentActivityList'
import { composerBridgeFixture } from '../conversation/composer.test-helper'
import { EditorialMessageItem } from '../conversation/EditorialMessageItem'
import { LoopBreakerBar } from '../conversation/LoopBreakerBar'
import { QueueMessageBar } from '../conversation/QueueMessageBar'
import { ReviewFindingsCard } from '../conversation/ReviewFindingsCard'
import { SessionWarningCard } from '../conversation/SessionWarningCard'
import { projectConversationTranscriptRows } from '../conversation/transcript-row-projection'
import { useSkillComposer } from '../conversation/useSkillComposer'
import { useWorktreeDelivery } from '../project-file/WorktreeDeliveryModals'
import { LocalTelemetrySettingsView } from '../settings/local-telemetry/LocalTelemetrySettingsView'
import { resetTerminalLastExitNoticeForTests, TerminalPanel } from '../terminal/TerminalPanel'
import { RemoteComposerConnectionNotice } from './RemoteWorkspaceBanner'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetTerminalLastExitNoticeForTests()
})

const now = '2026-12-26T10:00:00.000Z'

function stubLocalePact(
  locale: 'en' | 'zh-Hans',
  extra: Partial<DesktopBridge> = {},
): Partial<DesktopBridge> {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  const bridge: Partial<DesktopBridge> = {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    ...extra,
  }
  vi.stubGlobal('pact', bridge)
  return bridge
}

function makeSession(overrides: Partial<CollaborationSession> = {}): CollaborationSession {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    title: 'Quiet Notices Test',
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settingsRevision: 1,
    createdAt: now,
    updatedAt: now,
    settings: {
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        permissionMode: 'native',
        speed: 'native',
      },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    },
    ...overrides,
  }
}

function makeHistoryFixture(): ConversationHistoryControls {
  return {
    protectReading: vi.fn<ConversationHistoryControls['protectReading']>(),
    readingPositionLost: false,
    retryRead: vi.fn<ConversationHistoryControls['retryRead']>(),
    loadingPage: false,
    gapRecoveryPending: false,
    draftLimitExceeded: false,
    draftsLoading: false,
    draftError: false,
    retryDrafts: vi.fn<ConversationHistoryControls['retryDrafts']>(),
    retryComments: vi.fn<ConversationHistoryControls['retryComments']>(),
    oversizedActivities: {},
    loadOlder: vi.fn<ConversationHistoryControls['loadOlder']>(async () => undefined),
    loadLatest: vi.fn<ConversationHistoryControls['loadLatest']>(async () => undefined),
    recoverFromGap: vi.fn<ConversationHistoryControls['recoverFromGap']>(async () => undefined),
    historyResyncToken: 0,
    ensureMessage: vi.fn<ConversationHistoryControls['ensureMessage']>(async () => undefined),
    loadActivities: vi.fn<ConversationHistoryControls['loadActivities']>(async () => undefined),
    loadRunArtifacts: vi.fn<ConversationHistoryControls['loadRunArtifacts']>(async () => undefined),
    closeRunArtifacts: vi.fn<ConversationHistoryControls['closeRunArtifacts']>(),
    loadMoreActivityBody: vi.fn<ConversationHistoryControls['loadMoreActivityBody']>(),
  }
}

describe('M1 Quiet Notices regression guards', () => {
  it('RemoteComposerConnectionNotice enforces single 1.2s grace across intra-cycle oscillation and 0ms reveal on RPC-before-status race', () => {
    vi.useFakeTimers()
    const baseHost: RemoteActiveHostContext = {
      hostKey: 'remote:host-1',
      kind: 'remote',
      hostId: 'host-1',
      hostName: 'MacStudio',
      hostPlatform: 'darwin',
      connectionState: 'connecting',
      autoReconnecting: true,
    }
    const { rerender } = render(
      <RemoteComposerConnectionNotice activeHost={baseHost} immediateRevealToken={0} />,
    )
    expect(screen.queryByTestId('remote-composer-connection-notice')).toBeNull()

    // Intra-cycle oscillation at 700ms must NOT reset the 1.2s timer!
    act(() => {
      vi.advanceTimersByTime(700)
    })
    rerender(
      <RemoteComposerConnectionNotice
        activeHost={{ ...baseHost, connectionState: 'reconnecting', autoReconnecting: true }}
        immediateRevealToken={0}
      />,
    )
    expect(screen.queryByTestId('remote-composer-connection-notice')).toBeNull()
    act(() => {
      vi.advanceTimersByTime(550)
    })
    expect(screen.getByTestId('remote-composer-connection-notice').textContent).toContain(
      'Reconnecting to MacStudio',
    )

    // Reconnect resets grace for the next disconnect cycle.
    rerender(
      <RemoteComposerConnectionNotice
        activeHost={{ ...baseHost, connectionState: 'connected', autoReconnecting: false }}
        immediateRevealToken={0}
      />,
    )
    expect(screen.queryByTestId('remote-composer-connection-notice')).toBeNull()

    // RPC-before-status race: immediateRevealToken bumps while still connected -> reveals at 0ms when disconnect arrives!
    rerender(
      <RemoteComposerConnectionNotice
        activeHost={{ ...baseHost, connectionState: 'connected', autoReconnecting: false }}
        immediateRevealToken={1}
      />,
    )
    rerender(
      <RemoteComposerConnectionNotice
        activeHost={{ ...baseHost, connectionState: 'reconnecting', autoReconnecting: true }}
        immediateRevealToken={1}
      />,
    )
    expect(screen.getByTestId('remote-composer-connection-notice')).not.toBeNull()
  })

  it('formatLocalizedError preserves UNCERTAIN delivery uncertainty on invalid_response and bare UNCERTAIN without leaking raw RPC names or claiming auto-check', () => {
    const i18n = createI18n('en')
    const formatted = formatLocalizedError(
      {
        code: 'UNCERTAIN',
        remoteFailure: 'invalid_response',
        message: 'Remote host returned an invalid response for session-worktree.bind.request.',
      },
      i18n.tKey,
      'fallback',
    )
    expect(formatted).not.toContain('session-worktree.bind.request')
    expect(formatted).toMatch(/may have completed|check/iu)
    expect(formatted).not.toMatch(/Checking status/iu)

    const bareUncertain = formatLocalizedError(
      {
        code: 'UNCERTAIN',
        message: 'Remote host timed out for session.delete.confirm.request.',
      },
      i18n.tKey,
      'fallback',
    )
    expect(bareUncertain).not.toContain('session.delete.confirm.request')
    expect(bareUncertain).toMatch(/may have completed|check/iu)
  })

  it('SessionWarningCard surfaces UNCERTAIN connection_lost on recoverOccupiedNativeContext and prevents duplicate role prefix', async () => {
    const recover = vi.fn<NonNullable<DesktopBridge['recoverOccupiedNativeContext']>>(async () => ({
      ok: false as const,
      error: {
        code: 'UNCERTAIN' as const,
        remoteFailure: 'connection_lost' as const,
        message: 'Connection lost after dispatching recovery.',
      },
    }))
    stubLocalePact('en', { recoverOccupiedNativeContext: recover })
    const onRemoteBlocked = vi.fn<() => void>()
    const issues: SessionIssues = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      inputGate: 'open',
      agents: [
        {
          agentId: 'codex',
          roleId: 'role-reviewer',
          roleDisplayName: 'Reviewer',
          generation: 1,
          phase: 'notice',
          noticeTone: 'warn',
          title: 'Reviewer is busy in another window.',
          titleKey: 'conversation.notice.session_occupied',
          titleParams: { agent: 'Reviewer' },
          reason: '',
          inputDisposition: 'not_submitted',
          resultDisposition: 'unavailable',
          action: 'fork_continue',
        },
      ],
    }

    render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled onRemoteConnectionBlocked={onRemoteBlocked} />
      </LocaleProvider>,
    )

    // No duplicate "Reviewer · Reviewer is busy..." prefix when titleParams.agent matches displayAgentLabel.
    await waitFor(() =>
      expect(screen.getByText(/Reviewer is busy in another window/u)).toBeTruthy(),
    )
    expect(screen.queryByText(/Reviewer\s*·\s*Reviewer/u)).toBeNull()

    // Clicking the real recovery button (with no onRecoverOccupiedContext override) must call
    // window.pact.recoverOccupiedNativeContext, notify onRemoteConnectionBlocked, and surface
    // the UNCERTAIN error alert rather than swallowing delivery uncertainty!
    const recoverBtn = screen.getByRole('button', { name: /Fork & continue/u })
    fireEvent.click(recoverBtn)
    await waitFor(() => expect(recover).toHaveBeenCalledTimes(1))
    expect(onRemoteBlocked).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toMatch(/may have completed|connection|check/iu)
    })
  })

  it('ReviewFindingsCard does not stick on aria-busy when suppressed and rehydrates on recoveryGeneration bump', async () => {
    let calls = 0
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => {
      calls += 1
      if (calls === 1) {
        return {
          ok: false as const,
          error: {
            code: 'RUNTIME_UNAVAILABLE' as const,
            remoteFailure: 'connection_lost' as const,
            message: 'Connection lost.',
          },
        }
      }
      return {
        ok: true as const,
        value: {
          scope: 'collaboration-findings' as const,
          sessionId: '00000000-0000-4000-8000-000000000001',
          runId: '00000000-0000-4000-8000-000000000010',
          stage: 'code_review' as const,
          verdict: 'changes_requested' as const,
          currency: 'current' as const,
          workspaceState: 'available' as const,
          totalCount: 1,
          blockingCount: 1,
          truncated: false,
          droppedCount: 0,
          findings: [
            {
              id: 'f1',
              severity: 'critical' as const,
              blocking: true,
              title: 'Rehydrated finding',
              body: 'Recovered cleanly on reconnect.',
              locationStatus: 'unverified' as const,
              changedAfterReview: false,
            },
          ],
        },
      }
    })
    stubLocalePact('en', { getConversation })

    const { rerender } = render(
      <LocaleProvider>
        <ReviewFindingsCard
          sessionId="00000000-0000-4000-8000-000000000001"
          runId="00000000-0000-4000-8000-000000000010"
          taskId="00000000-0000-4000-8000-000000000020"
          taskRevision={1}
          stage="code_review"
          repairActor="codex"
          historical={false}
          canSelect
          refreshKey="r-1:0"
          expectedTotalCount={1}
          onSelectionChange={vi.fn<() => void>()}
          onOpenProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )

    // Suppressed connection_lost error must NOT leave the card stuck on aria-busy="true" or show raw error.
    await waitFor(() => expect(getConversation).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeNull())

    // Bumping recoveryGeneration updates refreshKey (`findingsRefreshKey:recoveryGeneration`) and rehydrates findings!
    rerender(
      <LocaleProvider>
        <ReviewFindingsCard
          sessionId="00000000-0000-4000-8000-000000000001"
          runId="00000000-0000-4000-8000-000000000010"
          taskId="00000000-0000-4000-8000-000000000020"
          taskRevision={1}
          stage="code_review"
          repairActor="codex"
          historical={false}
          canSelect
          refreshKey="r-1:1"
          expectedTotalCount={1}
          onSelectionChange={vi.fn<() => void>()}
          onOpenProjectFile={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('Rehydrated finding')).toBeTruthy())
  })

  it('useWorktreeDelivery holds last status offline, immediately invalidates actionsVerified when !remoteConnected, and deduplicates reconnect inspect', async () => {
    const status: WorktreeDeliveryStatus = {
      sessionId: '11111111-1111-4111-8111-111111111111',
      worktreeId: '22222222-2222-4222-8222-222222222222',
      branchName: 'feat/quiet',
      baseRef: 'dev',
      worktreePath: '/tmp/wt',
      worktreeStatus: 'active',
      dirtyFileCount: 1,
      modifiedCount: 1,
      addedCount: 0,
      deletedCount: 0,
      aheadCommitCount: 0,
      behindCommitCount: 0,
      worktreeHeadOid: 'a'.repeat(40),
      baseHeadOid: 'b'.repeat(40),
      mainCurrentBranch: 'dev',
      mainDetachedCommit: null,
      mainDirtyFileCount: 0,
      authorConfigured: true,
      authorName: 'Dev',
      authorEmail: 'dev@pact.local',
      mergeState: 'none',
      preMergeBaseOid: null,
      mergedCommitOid: null,
      mergedAt: null,
      canCommit: true,
      commitBlockReason: null,
      canSquashMerge: false,
      mergeBlockCode: 'nothing_to_merge',
      mergeBlockReason: 'No commits.',
      conflictPaths: [],
      canUndoMerge: false,
      undoBlockReason: null,
      defaultCommitMessage: 'Commit work',
    }
    const inspectWorktreeDelivery = vi
      .fn<NonNullable<DesktopBridge['inspectWorktreeDelivery']>>()
      .mockResolvedValue({ ok: true, value: status })
    stubLocalePact('en', { inspectWorktreeDelivery })

    const hook = renderHook(
      ({ remoteConnected, recoveryGeneration }) =>
        useWorktreeDelivery({
          sessionId: status.sessionId,
          hostKey: 'remote:host-1',
          worktreeId: status.worktreeId,
          workspaceGeneration: 1,
          recoveryGeneration,
          remoteConnected,
          enabled: true,
          refreshKey: 'k1',
        }),
      { initialProps: { remoteConnected: true, recoveryGeneration: 0 } },
    )

    await waitFor(() => expect(hook.result.current.actionsVerified).toBe(true))
    expect(hook.result.current.status?.branchName).toBe('feat/quiet')

    // Disconnect: holds status, immediately marks actionsVerified === false in the same render,
    // and calling refresh() while offline must NOT dispatch an inspect RPC!
    const beforeOfflineRefresh = inspectWorktreeDelivery.mock.calls.length
    hook.rerender({ remoteConnected: false, recoveryGeneration: 0 })
    expect(hook.result.current.status?.branchName).toBe('feat/quiet')
    expect(hook.result.current.actionsVerified).toBe(false)
    await act(async () => {
      await hook.result.current.refresh({ force: true })
    })
    expect(inspectWorktreeDelivery.mock.calls.length).toBe(beforeOfflineRefresh)

    // Reconnect: triggers exactly ONE re-inspect (never duplicate in-flight inspect).
    const beforeReconnect = inspectWorktreeDelivery.mock.calls.length
    hook.rerender({ remoteConnected: true, recoveryGeneration: 1 })
    await waitFor(() => expect(hook.result.current.actionsVerified).toBe(true))
    expect(inspectWorktreeDelivery.mock.calls.length - beforeReconnect).toBe(1)
  })
})

describe('M2 Quiet Notices regression guards', () => {
  it('resolveComposerTargetAgents resolves @role mentions & command prefixes and deriveRuntimeRecoveryState computes exact authAgentIds intersection', () => {
    const session = makeSession()
    expect(
      resolveComposerTargetAgents(session, undefined, '@advisor review this change', []),
    ).toEqual(['claude'])

    const prep: RuntimePreparation = {
      firstUse: false,
      agents: [
        { agentId: 'codex', enabled: true, state: 'ready', checkedAt: now },
        { agentId: 'claude', enabled: true, state: 'authentication_required', checkedAt: now },
        { agentId: 'agy', enabled: false, state: 'missing', checkedAt: now },
      ],
    }

    // When only codex is relevant, showBar is false and claude auth is NOT suppressed.
    const leadOnly = deriveRuntimeRecoveryState({
      preparation: prep,
      relevantAgentIds: ['codex'],
      selectedSession: session,
      runs: [],
      archived: false,
      suppressedBySettings: false,
      remoteBlocked: false,
    })
    expect(leadOnly).toEqual({ showBar: false, authAgentIds: undefined })

    // When claude is targeted via @advisor, showBar is true and authAgentIds contains claude.
    const withAdvisor = deriveRuntimeRecoveryState({
      preparation: prep,
      relevantAgentIds: ['codex', 'claude'],
      selectedSession: session,
      runs: [],
      archived: false,
      suppressedBySettings: false,
      remoteBlocked: false,
    })
    expect(withAdvisor.showBar).toBe(true)
    expect(withAdvisor.authAgentIds?.has('claude')).toBe(true)
  })

  it('QueueMessageBar returns null when no queued entry exists (idle composer)', () => {
    stubLocalePact('en')
    const { container } = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={{ enabled: false, revision: 1, input: null }}
          pending={false}
          disabled={false}
          showSteer={false}
          canSteer={false}
          canResume={false}
          steerUnavailableReason=""
          onSteer={async () => true}
          onEdit={async () => true}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )
    expect(container.firstChild).toBeNull()
  })

  it('useSkillComposer routes discovery_unavailable to non-blocking hint instead of blocking warning and rehydrates on recoveryGeneration', async () => {
    const bridge = composerBridgeFixture()
    let calls = 0
    bridge.readSkillCatalog.mockImplementation(async (input) => {
      calls += 1
      if (calls <= 2) {
        return {
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Discovery unavailable' },
        }
      }
      return {
        ok: true as const,
        value: {
          agentId: input.agentId,
          generation: '4e02f5e7-0c7e-44c6-8da0-8a3c7f5cf342',
          checkedAt: now,
          skills: [
            {
              id: 'a'.repeat(64),
              agentId: input.agentId,
              name: 'recovered-skill',
              description: 'Recovered after reconnect',
              argumentHint: '',
              source: 'user' as const,
            },
          ],
          total: 1,
          nextOffset: null,
        },
      }
    })
    vi.stubGlobal('pact', bridge)

    const session = makeSession()
    const selection = {
      id: 'a'.repeat(64),
      agentId: 'codex' as const,
      name: 'recovered-skill',
      start: 0,
      end: 16,
    }
    const hook = renderHook(
      ({ recoveryGeneration }) =>
        useSkillComposer({
          session,
          text: '/recovered-skill run check',
          selections: [selection],
          disabled: false,
          recoveryGeneration,
        }),
      { initialProps: { recoveryGeneration: 0 } },
    )
    await waitFor(() => expect(hook.result.current.hint).toBeTruthy())
    expect(hook.result.current.warning).toBeUndefined()

    hook.rerender({ recoveryGeneration: 1 })
    await waitFor(() => expect(hook.result.current.hint).toBeUndefined())
    expect(hook.result.current.warning).toBeUndefined()
  })

  it('projects calm HistoricalRunOutcomeLine for all 5 zero-output terminal states while preserving negative guards', async () => {
    stubLocalePact('en')
    const session = makeSession()
    const mkUser = (id: string, sequence: number): ConversationMessage => ({
      id,
      sessionId: session.id,
      role: 'user',
      content: `Prompt ${sequence}`,
      contentRevision: 0,
      state: 'complete',
      sequence,
      createdAt: now,
      updatedAt: now,
    })
    const mkRun = (id: string, userMessageId: string, overrides: Partial<AgentRun>): AgentRun => ({
      id,
      sessionId: session.id,
      userMessageId,
      agentId: 'codex',
      roleId: LEAD_ROLE_ID,
      contextMode: 'incremental_handoff',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      dispatchPhase: 'ended',
      nativeOutcome: 'completed',
      nativeEffectsState: 'settled',
      createdAt: now,
      updatedAt: now,
      ...overrides,
    })

    const cases: Array<{ run: AgentRun; expectedOutcome: string }> = [
      {
        run: mkRun('run-stopped', 'u1', {
          status: 'interrupted',
          failureKind: 'user_stopped',
          nativeOutcome: 'interrupted',
        }),
        expectedOutcome: 'stopped',
      },
      {
        run: mkRun('run-context-limit', 'u2', {
          status: 'failed',
          failureKind: 'context_limit',
          nativeOutcome: 'failed',
        }),
        expectedOutcome: 'context_limit',
      },
      {
        run: mkRun('run-failed-after-stop', 'u3', {
          status: 'interrupted',
          failureKind: 'user_stopped',
          nativeOutcome: 'failed',
        }),
        expectedOutcome: 'reply_interrupted',
      },
      {
        run: mkRun('run-interrupted-pre', 'u4', {
          status: 'failed',
          dispatchPhase: 'possibly_sent',
          nativeOutcome: undefined,
        }),
        expectedOutcome: 'interrupted_before_completion',
      },
      {
        run: mkRun('run-unconfirmed-stop', 'u9', {
          status: 'interrupted',
          failureKind: 'user_stopped',
          dispatchPhase: 'accepted',
          nativeOutcome: undefined,
          nativeEffectsState: 'unknown',
        }),
        expectedOutcome: 'interrupted_before_completion',
      },
      {
        run: mkRun('run-empty-complete', 'u5', {
          status: 'completed',
          nativeOutcome: 'completed',
        }),
        expectedOutcome: 'no_visible_output',
      },
    ]

    // Negative cases that must NOT emit a zero-output placeholder row:
    const pendingBgRun = mkRun('run-pending-bg', 'u6', {
      status: 'completed',
      nativeEffectsState: 'pending',
    })
    const emptyWorklogRun = mkRun('run-empty-worklog', 'u7', {
      status: 'completed',
      nativeOutcome: 'completed',
    })
    const delegatingLeadRun = mkRun('run-delegating-lead', 'u8', {
      status: 'completed',
      nativeOutcome: 'completed',
    })
    const emptyWorklogMsg: ConversationMessage = {
      id: 'a7',
      sessionId: session.id,
      runId: emptyWorklogRun.id,
      role: 'assistant',
      agentId: 'codex',
      content: '',
      contentRevision: 0,
      state: 'complete',
      sequence: 9,
      createdAt: now,
      updatedAt: now,
    }

    const users = [
      mkUser('u1', 0),
      mkUser('u2', 1),
      mkUser('u3', 2),
      mkUser('u4', 3),
      mkUser('u5', 4),
      mkUser('u6', 5),
      mkUser('u7', 6),
      mkUser('u8', 7),
      mkUser('u9', 8),
    ]
    const allRuns = [...cases.map((c) => c.run), pendingBgRun, emptyWorklogRun, delegatingLeadRun]
    const snapshot: ConversationViewProjection = {
      observation: { incarnation: 'inc-1', sequence: 1 },
      sessionId: session.id,
      session: {
        id: session.id,
        title: session.title,
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: now,
      },
      messages: [...users, emptyWorklogMsg],
      draftComments: [],
      runs: allRuns,
      nativeContexts: [],
      activities: [],
      commentsRevision: 0,
      delegations: [
        {
          id: 'del-silent-lead',
          sessionId: session.id,
          rootUserMessageId: 'u8',
          parentRunId: delegatingLeadRun.id,
          turnSequenceOrdinal: 1,
          targetRoleId: 'builtin:advisor',
          targetRoleSlug: 'advisor',
          targetRoleDisplayName: 'Advisor',
          targetRoleRevision: 1,
          targetAgentId: 'claude',
          capability: 'read_only',
          turnWriteAccess: 'read_only',
          contextMode: 'clean_brief',
          status: 'completed',
          goal: 'Check status',
          doneCriteria: 'Return summary',
          createdAt: now,
          updatedAt: now,
        },
      ],
    }
    const runsById = new Map(allRuns.map((r) => [r.id, r]))
    const rows = projectConversationTranscriptRows({
      snapshot,
      messageMeta: {
        a7: {
          hasComments: false,
          workLogSummary: {
            segmentOrdinal: 0,
            toolSteps: 1,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: false,
            startedAt: now,
          },
        },
      },
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })

    // Pending background run must NOT produce a placeholder row!
    expect(rows.some((r) => !r.message && r.run?.id === pendingBgRun.id)).toBe(false)
    // Empty assistant carrying workLogSummary must be preserved (not dropped or duplicated)!
    expect(rows.some((r) => r.message?.id === 'a7')).toBe(true)
    expect(rows.some((r) => !r.message && r.run?.id === emptyWorklogRun.id)).toBe(false)
    // Zero-prose delegating Lead run must NEVER emit a no_visible_output placeholder row!
    expect(rows.some((r) => !r.message && r.run?.id === delegatingLeadRun.id)).toBe(false)

    // Render all 5 placeholder rows through EditorialMessageItem and verify exact data-pact-run-outcome values.
    const historyFixture = makeHistoryFixture()
    for (const c of cases) {
      const placeholderRow = rows.find((r) => !r.message && r.run?.id === c.run.id)
      expect(placeholderRow).toBeDefined()
      cleanup()
      const { container } = render(
        <LocaleProvider>
          <EditorialMessageItem
            row={placeholderRow!}
            rows={rows}
            session={session}
            history={historyFixture}
            isSideChat={false}
            runsById={runsById}
            activitiesBySegment={new Map()}
            activityOwnerMessageByRun={new Map()}
            recoveryLocked={false}
            inputTakeover={false}
            disabled={false}
            responseInProgress={false}
            feedbackDraft={false}
            loading={false}
            sending={false}
            stopping={false}
            canFork={false}
            onRegisterMessageElement={vi.fn<() => void>()}
            onBeginDetailRead={vi.fn<() => void>()}
            onCopyMessage={vi.fn<() => Promise<void>>(async () => undefined)}
            onRequestFork={vi.fn<() => void>()}
            onOpenProjectFile={vi.fn<() => void>()}
            onCreateMessageComment={vi.fn<() => void>()}
            onCreatePlanComment={vi.fn<() => void>()}
            onOpenComment={vi.fn<() => void>()}
            onOpenGallery={vi.fn<() => void>()}
            onOpenRecordedPlan={vi.fn<() => void>()}
            onReportReady={vi.fn<() => undefined>(() => undefined)}
            onViewSavedResponse={vi.fn<() => void>()}
            renderWorkspaceChanges={vi.fn<() => React.JSX.Element>(() => (
              <div />
            ))}
          />
        </LocaleProvider>,
      )
      const outcomeEl = container.querySelector('[data-pact-run-outcome]')
      expect(outcomeEl?.getAttribute('data-pact-run-outcome')).toBe(c.expectedOutcome)
    }
  })
})

describe('M3 Quiet Notices regression guards', () => {
  it('folds mild LoopBreaker into LiveActivityBar with non-nested sibling dismiss button while keeping escalated in LoopBreakerBar', () => {
    stubLocalePact('en')
    const onIgnore = vi.fn<() => void>()
    const { container } = render(
      <LocaleProvider>
        <LiveActivityBar
          activities={[
            {
              id: '00000000-0000-4000-8000-000000000101',
              sessionId: '11111111-1111-4111-8111-111111111111',
              runId: '00000000-0000-4000-8000-000000000201',
              agentId: 'codex',
              nativeId: 'call-1',
              kind: 'tool',
              title: 'pnpm test',
              detailRevision: 0,
              status: 'running',
              sequence: 1,
              createdAt: now,
              updatedAt: now,
            },
          ]}
          agentId="codex"
          expanded={false}
          onToggleExpanded={vi.fn<() => void>()}
          mildLoopBreaker={{
            text: 'Codex is repeating the same error (3×).',
            onDismiss: onIgnore,
            disabled: false,
          }}
        />
      </LocaleProvider>,
    )

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-pact-live-activity-toggle]')
    const ignoreBtn = container.querySelector<HTMLButtonElement>('[data-pact-breaker-ignore]')
    expect(toggleBtn).not.toBeNull()
    expect(toggleBtn?.tagName).toBe('BUTTON')
    expect(ignoreBtn).not.toBeNull()
    expect(ignoreBtn?.tagName).toBe('BUTTON')
    // Accessibility invariant: sibling dismiss button must NEVER be nested inside the toggle <button>!
    expect(toggleBtn?.contains(ignoreBtn)).toBe(false)
    expect(ignoreBtn?.parentElement?.closest('button')).toBeNull()
    fireEvent.click(ignoreBtn!)
    expect(onIgnore).toHaveBeenCalledTimes(1)

    // Escalated state still renders full LoopBreakerBar above Composer.
    cleanup()
    const escalated: LoopBreakerState = {
      status: 'warning',
      autoPauseEnabled: false,
      escalated: true,
      reason: 'repeat_tool',
      toolName: 'pnpm test',
      repeatCount: 8,
    }
    render(
      <LocaleProvider>
        <LoopBreakerBar
          sessionId="11111111-1111-4111-8111-111111111111"
          state={escalated}
          responseInProgress
          stopping={false}
          onReturnFocus={vi.fn<() => void>()}
          onStop={vi.fn<() => Promise<boolean>>(async () => true)}
          onRespond={vi.fn<() => Promise<boolean>>(async () => true)}
        />
      </LocaleProvider>,
    )
    expect(
      document
        .querySelector('[data-pact-loop-breaker]')
        ?.getAttribute('data-pact-loop-breaker-tier'),
    ).toBe('escalated')
  })

  it('localizes worktree promotion failed notice while preserving raw Git diagnostic verbatim', async () => {
    stubLocalePact('zh-Hans')
    const session = makeSession()
    const historyFixture = makeHistoryFixture()
    const row = {
      key: 'msg-wt-fail',
      run: undefined,
      message: {
        id: 'msg-wt-fail',
        sessionId: session.id,
        role: 'system' as const,
        content:
          'Pact could not switch back to Main. fatal: worktree contains modified or untracked files',
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 1,
        createdAt: now,
        updatedAt: now,
      },
    }
    render(
      <LocaleProvider>
        <EditorialMessageItem
          row={row}
          rows={[row]}
          session={session}
          history={historyFixture}
          isSideChat={false}
          runsById={new Map()}
          activitiesBySegment={new Map()}
          activityOwnerMessageByRun={new Map()}
          recoveryLocked={false}
          inputTakeover={false}
          disabled={false}
          responseInProgress={false}
          feedbackDraft={false}
          loading={false}
          sending={false}
          stopping={false}
          canFork={false}
          onRegisterMessageElement={vi.fn<() => void>()}
          onBeginDetailRead={vi.fn<() => void>()}
          onCopyMessage={vi.fn<() => Promise<void>>(async () => undefined)}
          onRequestFork={vi.fn<() => void>()}
          onOpenProjectFile={vi.fn<() => void>()}
          onCreateMessageComment={vi.fn<() => void>()}
          onCreatePlanComment={vi.fn<() => void>()}
          onOpenComment={vi.fn<() => void>()}
          onOpenGallery={vi.fn<() => void>()}
          onOpenRecordedPlan={vi.fn<() => void>()}
          onReportReady={vi.fn<() => undefined>(() => undefined)}
          onViewSavedResponse={vi.fn<() => void>()}
          renderWorkspaceChanges={vi.fn<() => React.JSX.Element>(() => (
            <div />
          ))}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText(/fatal: worktree contains modified or untracked files/u),
      ).toBeTruthy(),
    )
    expect(screen.getByText(/未能切回主工作区/u)).toBeTruthy()
  })
})

describe('M4 Quiet Notices regression guards', () => {
  it('useAppNotifications exposes diagnosticsUnavailable without triggering a startup AppToast, and LocalTelemetrySettingsView renders calm row', async () => {
    let listener: ((status: DiagnosticStatus) => void) | undefined
    stubLocalePact('en', {
      getDiagnosticStatus: vi.fn<NonNullable<DesktopBridge['getDiagnosticStatus']>>(async () => ({
        state: 'unavailable',
        dropped: 0,
        debugUntil: 0,
      })),
      onDiagnosticStatusChanged: vi.fn<NonNullable<DesktopBridge['onDiagnosticStatusChanged']>>(
        (cb) => {
          listener = cb
          return () => {
            listener = undefined
          }
        },
      ),
    })

    const hook = renderHook(() => useAppNotifications(), {
      wrapper: ({ children }) => <LocaleProvider>{children}</LocaleProvider>,
    })

    await waitFor(() => expect(hook.result.current.diagnosticsUnavailable).toBe(true))
    // Must NEVER fire a startup toast!
    expect(hook.result.current.toast).toBeUndefined()
    expect(listener).toBeDefined()

    const mockTelemetry: LocalTelemetryFlow = {
      enabled: true,
      status: null,
      stateSnapshot: {
        enabled: true,
        analysisEnabled: false,
        outputDir: '/tmp/reports',
        shortcut: 'CmdOrCtrl+Shift+D',
        entries: [],
        activeCount: 0,
        queuedCount: 0,
      },
      activeCount: 0,
      queuedCount: 0,
      prompt: null,
      includeWindowScreenshot: true,
      category: 'stability',
      setCategory: vi.fn<() => void>(),
      note: '',
      setNote: vi.fn<() => void>(),
      extraImages: [],
      saving: false,
      savingMode: null,
      errorCode: null,
      toast: null,
      addExtraFiles: vi.fn<() => Promise<void>>(async () => undefined),
      removeWindowScreenshot: vi.fn<() => void>(),
      removeExtraImage: vi.fn<() => void>(),
      cancel: vi.fn<() => void>(),
      submit: vi.fn<() => Promise<void>>(async () => undefined),
      dismissToast: vi.fn<() => void>(),
      revealPath: vi.fn<() => void>(),
      triggerCapture: vi.fn<() => void>(),
      openSnapshotsFolder: vi.fn<() => void>(),
      refreshState: vi.fn<() => Promise<void>>(async () => undefined),
    }

    const { rerender } = render(
      <LocaleProvider>
        <LocalTelemetrySettingsView telemetry={mockTelemetry} diagnosticsUnavailable={false} />
      </LocaleProvider>,
    )
    expect(document.querySelector('[data-pact-diagnostics-unavailable-row]')).toBeNull()

    rerender(
      <LocaleProvider>
        <LocalTelemetrySettingsView telemetry={mockTelemetry} diagnosticsUnavailable />
      </LocaleProvider>,
    )
    const row = document.querySelector('[data-pact-diagnostics-unavailable-row]')
    expect(row?.tagName).toBe('OUTPUT')
    expect(row?.textContent).toContain('Local diagnostic logs unavailable')
  })

  it('TerminalPanel consumes terminal last-exit notice once on first local open (StrictMode-safe) and skips on remoteScopeKey', async () => {
    const consumeTerminalLastExitNotice = vi
      .fn<NonNullable<DesktopBridge['consumeTerminalLastExitNotice']>>()
      .mockResolvedValue({
        ok: true as const,
        value: {
          version: 1 as const,
          reason: 'worker_cleanup_failed' as const,
          unconfirmedCount: 2,
          createdAt: now,
        },
      })
    stubLocalePact('en', { consumeTerminalLastExitNotice })

    const baseProps = {
      projectId: 'proj-1',
      active: true,
      workspaceContainerRef: { current: null },
      terminals: [],
      uiState: { open: true, maximized: false, height: 248 },
      busy: false,
      onSelectTab: vi.fn<() => void>(),
      onCreateTab: vi.fn<() => void>(),
      onRequestCloseTab: vi.fn<() => void>(),
      onConfirmCloseTab: vi.fn<() => void>(),
      onCancelCloseTab: vi.fn<() => void>(),
      onToggleMaximize: vi.fn<() => void>(),
      onCollapse: vi.fn<() => void>(),
      onHeightChange: vi.fn<() => void>(),
      onInputError: vi.fn<() => void>(),
    }

    // Remote terminal panel must NEVER consume local last-exit notice!
    render(
      <LocaleProvider>
        <TerminalPanel {...baseProps} remoteScopeKey="remote:host-1" />
      </LocaleProvider>,
    )
    expect(consumeTerminalLastExitNotice).not.toHaveBeenCalled()
    cleanup()

    // Local TerminalPanel wrapped in React <StrictMode> makes ONE IPC call and renders the dismissible strip!
    render(
      <StrictMode>
        <LocaleProvider>
          <TerminalPanel {...baseProps} />
        </LocaleProvider>
      </StrictMode>,
    )

    await waitFor(() =>
      expect(document.querySelector('[data-pact-terminal-last-exit-strip]')).not.toBeNull(),
    )
    expect(consumeTerminalLastExitNotice).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-pact-terminal-last-exit-strip]')?.textContent).toContain(
      '2 background terminal sessions',
    )

    // Dismissing hides the strip cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(document.querySelector('[data-pact-terminal-last-exit-strip]')).toBeNull()
  })
})
