// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentActivity,
  AgentRun,
  BackgroundStopTarget,
  CollaborationSession,
  ConversationMessage,
  ConversationQueueState,
  DesktopBridge,
  LocaleSnapshot,
  SessionIssues,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { ConversationHistoryControls } from './useConversation'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { AgentActivityList } from './AgentActivityList'
import { EditorialMessageItem, type ConversationTranscriptRow } from './EditorialMessageItem'
import { QueueMessageBar } from './QueueMessageBar'
import { SessionWarningCard } from './SessionWarningCard'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const now = '2026-12-12T10:00:00.000Z'

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
  })
}

function makeSessionIssues(sessionId: string, agents: SessionIssues['agents']): SessionIssues {
  return {
    sessionId,
    inputGate: 'open',
    agents,
  }
}

function makeSessionFixture(sessionId: string): CollaborationSession {
  return {
    id: sessionId,
    projectId: crypto.randomUUID(),
    title: 'Self-healing UI test',
    titleSource: 'local',
    status: 'discussing',
    activity: { state: 'idle' },
    hasUnread: false,
    settingsRevision: 1,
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
    createdAt: now,
    updatedAt: now,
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

describe('Module 2 UI: Self-healing notices, carryover divider, background controls, and localized background activity', () => {
  it('Tab 1: renders neutral notice with dismiss × and reappears when a new runId arrives', async () => {
    stubLocale('en')
    const sessionId = crypto.randomUUID()
    const firstIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'codex',
        generation: 1,
        runId: 'run-1',
        phase: 'notice',
        noticeTone: 'neutral',
        title: 'Connection interrupted',
        titleKey: 'conversation.notice.interrupted_network',
        reason: '',
        inputDisposition: 'submitted',
        resultDisposition: 'incomplete',
        action: 'none',
      },
    ])
    const { rerender } = render(
      <LocaleProvider>
        <SessionWarningCard value={firstIssues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText(/Connection interrupted before a complete reply arrived/u),
      ).toBeTruthy(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(screen.queryByText(/Connection interrupted before a complete reply arrived/u)).toBeNull()

    // A new runId surfaces the notice again cleanly.
    const secondIssues = makeSessionIssues(sessionId, [
      { ...firstIssues.agents[0]!, runId: 'run-2' },
    ])
    rerender(
      <LocaleProvider>
        <SessionWarningCard value={secondIssues} enabled />
      </LocaleProvider>,
    )
    expect(screen.getByText(/Connection interrupted before a complete reply arrived/u)).toBeTruthy()
  })

  it('Tab 2: renders warn auth_expired notice with Check setup CTA in en & zh-Hans and invokes onOpenSetup', async () => {
    const sessionId = crypto.randomUUID()
    const onOpenSetup = vi.fn<() => void>()
    const issues = makeSessionIssues(sessionId, [
      {
        agentId: 'claude',
        generation: 1,
        runId: 'run-auth',
        phase: 'notice',
        noticeTone: 'warn',
        title: 'Claude sign-in expired',
        titleKey: 'conversation.notice.auth_expired',
        titleParams: { agent: 'Claude' },
        reason: '',
        inputDisposition: 'not_submitted',
        resultDisposition: 'unavailable',
        action: 'open_setup',
      },
    ])

    stubLocale('en')
    render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled onOpenSetup={onOpenSetup} />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText(/Claude sign-in expired/u)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Check setup' }))
    expect(onOpenSetup).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Dismiss notice' })).toBeTruthy()
    cleanup()

    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled onOpenSetup={onOpenSetup} />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText(/Claude 登录已失效/u)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '检查设置' }))
    expect(onOpenSetup).toHaveBeenCalledTimes(2)
    cleanup()

    // Carbon Finding #4 guard: when onOpenSetup is omitted (e.g. Remote Host active), never render a dead Check setup button.
    stubLocale('en')
    render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText(/Claude sign-in expired/u)).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Check setup' })).toBeNull()
  })

  it('Tab 3: hides dismiss × on context_carryover_pending notice and renders localized hairline context_carryover divider in en & zh-Hans', async () => {
    const sessionId = crypto.randomUUID()
    const pendingIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'codex',
        generation: 2,
        runId: 'run-missing',
        phase: 'notice',
        noticeTone: 'neutral',
        title: 'Previous conversation history is no longer available locally.',
        titleKey: 'conversation.notice.context_carryover_pending',
        reason: '',
        inputDisposition: 'not_submitted',
        resultDisposition: 'unavailable',
        action: 'none',
      },
    ])
    stubLocale('en')
    render(
      <LocaleProvider>
        <SessionWarningCard value={pendingIssues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText(/Previous conversation history is no longer available locally/u),
      ).toBeTruthy(),
    )
    expect(screen.queryByRole('button', { name: 'Dismiss notice' })).toBeNull()
    cleanup()

    const carryoverMessage: ConversationMessage = {
      id: crypto.randomUUID(),
      sessionId,
      role: 'system',
      systemKind: 'context_carryover',
      agentId: 'codex',
      content: '__pact_system:context_carryover__',
      contentRevision: 0,
      state: 'complete',
      sequence: 4,
      createdAt: now,
      updatedAt: now,
    }
    const row: ConversationTranscriptRow = {
      key: carryoverMessage.id,
      message: carryoverMessage,
      run: undefined,
    }
    const historyFixture = makeHistoryFixture()
    const baseItemProps = {
      row,
      rows: [row],
      session: makeSessionFixture(sessionId),
      history: historyFixture,
      isSideChat: false,
      runsById: new Map(),
      activitiesBySegment: new Map(),
      activityOwnerMessageByRun: new Map(),
      recoveryLocked: false,
      inputTakeover: false,
      disabled: false,
      responseInProgress: false,
      feedbackDraft: false,
      loading: false,
      sending: false,
      stopping: false,
      canFork: false,
      onRegisterMessageElement: vi.fn<(messageId: string, element: HTMLElement | null) => void>(),
      onBeginDetailRead: vi.fn<() => void>(),
      onCopyMessage: vi.fn<(messageId: string, content: string) => Promise<void>>(
        async () => undefined,
      ),
      onRequestFork: vi.fn<(messageId: string) => void>(),
      onOpenProjectFile: vi.fn<() => void>(),
      onCreateMessageComment: vi.fn<() => void>(),
      onCreatePlanComment: vi.fn<() => void>(),
      onOpenComment: vi.fn<() => void>(),
      onOpenGallery: vi.fn<() => void>(),
      onOpenRecordedPlan: vi.fn<() => void>(),
      onReportReady: vi.fn<() => undefined>(() => undefined),
      onViewSavedResponse: vi.fn<() => void>(),
      renderWorkspaceChanges: vi.fn<() => React.JSX.Element>(() => <div />),
    }

    stubLocale('en')
    const { container } = render(
      <LocaleProvider>
        <EditorialMessageItem {...baseItemProps} />
      </LocaleProvider>,
    )
    expect(container.querySelector('[data-pact-carryover-divider]')).not.toBeNull()
    await waitFor(() =>
      expect(
        screen.getByText('Previous session unavailable · continued with prior context'),
      ).toBeTruthy(),
    )
    cleanup()

    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <EditorialMessageItem {...baseItemProps} />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(screen.getByText('原会话已失效，已自动携带前文上下文继续')).toBeTruthy(),
    )
  })

  it('Tab 4: decouples independent Stop background from QueueMessageBar and renders localized copy', async () => {
    const sessionId = crypto.randomUUID()
    const target: BackgroundStopTarget = {
      runId: 'run-bg-1',
      bindingGeneration: 1,
      nativeSessionId: 'native-bg-1',
      executorId: 'exec-bg-1',
    }
    const onStopBackground = vi.fn<(value: BackgroundStopTarget) => Promise<boolean>>(
      async () => true,
    )
    const bgIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'claude',
        generation: 1,
        runId: target.runId,
        nativeSessionId: target.nativeSessionId,
        phase: 'background_working',
        title: 'Working in background',
        titleKey: 'conversation.issue.background_working.title',
        reason: '',
        inputDisposition: 'submitted',
        resultDisposition: 'complete',
        action: 'none',
        backgroundStop: target,
        backgroundStartedAt: now,
      },
    ])
    stubLocale('en')
    render(
      <LocaleProvider>
        <SessionWarningCard value={bgIssues} enabled onStopBackground={onStopBackground} />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('Working in background')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Stop background' }))
    expect(onStopBackground).toHaveBeenCalledWith(target)
    cleanup()

    // QueueMessageBar stays decoupled from background stop (no composite Stop & send now CTA).
    const queue: ConversationQueueState = {
      enabled: true,
      revision: 1,
      input: {
        id: 'queue-1',
        revision: 1,
        state: 'queued',
        recipient: 'claude',
        preview: 'Follow-up after background work',
        workflowCommand: false,
        commentCount: 0,
        imageCount: 0,
        skillCount: 0,
        terminalCount: 0,
      },
    }
    stubLocale('en')
    const { container } = render(
      <LocaleProvider>
        <QueueMessageBar
          queue={queue}
          pending={false}
          disabled={false}
          canSteer={false}
          showSteer={false}
          backgroundStatus="waiting"
          steerUnavailableReason=""
          onSteer={async () => false}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText('Queued · sends automatically after background work finishes'),
      ).toBeTruthy(),
    )
    expect(container.querySelector('[data-pact-stop-background-and-send]')).toBeNull()
    cleanup()

    // Paused queue entry renders localized reasonKey cleanly in zh-Hans.
    const pausedQueue: ConversationQueueState = {
      enabled: true,
      revision: 2,
      input: {
        ...queue.input!,
        state: 'paused',
        reason: 'Raw fallback text',
        reasonKey: 'conversation.queue.paused_background_stopped',
      },
    }
    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <QueueMessageBar
          queue={pausedQueue}
          pending={false}
          disabled={false}
          canSteer={false}
          showSteer={false}
          steerUnavailableReason=""
          onSteer={async () => false}
          onRemove={async () => true}
          onResume={async () => true}
          onSetEnabled={async () => true}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText('后台任务已停止。准备好后可继续发送，或编辑/移除此消息。'),
      ).toBeTruthy(),
    )
  })

  it('Carbon Advisory #2: localizes background_task work-log rows in both en and zh-Hans', async () => {
    const runId = crypto.randomUUID()
    const sessionId = crypto.randomUUID()
    const makeBgActivity = (
      id: string,
      status: AgentActivity['status'],
      rawTitle: string,
    ): AgentActivity => ({
      id,
      sessionId,
      runId,
      agentId: 'claude',
      nativeId: `background-task:${id}`,
      kind: 'tool',
      toolName: 'background_task',
      title: rawTitle,
      status,
      detail: 'Finished compiling workspace.',
      detailRevision: 0,
      sequence: 1,
      createdAt: now,
      updatedAt: now,
    })

    const activities: AgentActivity[] = [
      makeBgActivity('bg-1', 'completed', 'Background task completed'),
      makeBgActivity('bg-2', 'failed', 'Background task failed'),
      makeBgActivity('bg-3', 'interrupted', 'Background task stopped'),
    ]
    const summary = {
      segmentOrdinal: 0,
      toolSteps: 3,
      failedSteps: 1,
      interruptedSteps: 1,
      hasThinking: false,
      startedAt: now,
      endedAt: '2026-12-12T10:00:10.000Z',
    }

    stubLocale('en')
    render(
      <LocaleProvider>
        <AgentActivityList
          activities={activities}
          summary={summary}
          segmentOrdinal={0}
          segmentOutcome="completed"
          active={false}
          agentId="claude"
          defaultExpanded
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('Background task completed')).toBeTruthy())
    expect(screen.getByText('Background task failed')).toBeTruthy()
    expect(screen.getByText('Background task stopped')).toBeTruthy()
    cleanup()

    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <AgentActivityList
          activities={activities}
          summary={summary}
          segmentOrdinal={0}
          segmentOutcome="completed"
          active={false}
          agentId="claude"
          defaultExpanded
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.getByText('后台任务已完成')).toBeTruthy())
    expect(screen.getByText('后台任务失败')).toBeTruthy()
    expect(screen.getByText('后台任务已停止')).toBeTruthy()
  })

  it('prefers honest queued hint over direct-send hint when background task cannot accept immediate concurrent send', async () => {
    stubLocale('zh-Hans')
    const sessionId = crypto.randomUUID()
    const stopTarget: BackgroundStopTarget = {
      runId: crypto.randomUUID(),
      nativeSessionId: 'native-bg-1',
      bindingGeneration: 1,
      executorId: 'exec-1',
    }
    const issues = makeSessionIssues(sessionId, [
      {
        agentId: 'codex',
        generation: 1,
        runId: stopTarget.runId,
        phase: 'background_working',
        title: 'Working in background…',
        titleKey: 'conversation.issue.background_working.title',
        reason: 'Results will summarize when done; new messages will queue until it finishes.',
        reasonKey: 'conversation.background.strip_hint_queued',
        backgroundStop: stopTarget,
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
      },
    ])
    render(
      <LocaleProvider>
        <SessionWarningCard
          value={issues}
          enabled
          onStopBackground={vi.fn<() => Promise<boolean>>(async () => true)}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(screen.getByText(/完成后会自动汇总结果，新消息将在结束后发出/u)).toBeTruthy(),
    )
    expect(screen.queryByText(/你现在仍可直接发消息/u)).toBeNull()
  })

  it('renders pre-dispatch start_failed warn notice with inline sanitized reason in en & zh-Hans', async () => {
    const sessionId = crypto.randomUUID()
    const issues = makeSessionIssues(sessionId, [
      {
        agentId: 'codex',
        generation: 1,
        runId: 'run-start-failed',
        phase: 'notice',
        noticeTone: 'warn',
        title: 'Codex couldn’t start before sending. Your message wasn’t sent — try again.',
        titleKey: 'conversation.notice.start_failed',
        titleParams: { agent: 'Codex' },
        reason: 'Windows process ownership could not be confirmed.',
        inputDisposition: 'not_submitted',
        resultDisposition: 'unavailable',
        action: 'none',
      },
    ])

    stubLocale('en')
    const { container } = render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        screen.getByText(
          /Codex couldn’t start before sending\. Your message wasn’t sent — try again\./u,
        ),
      ).toBeTruthy(),
    )
    expect(screen.getByText(/· Windows process ownership could not be confirmed\./u)).toBeTruthy()
    expect(container.querySelector('[data-pact-session-notice="warn"]')).toBeTruthy()
    cleanup()

    stubLocale('zh-Hans')
    render(
      <LocaleProvider>
        <SessionWarningCard value={issues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(screen.getByText(/Codex 启动失败，消息未发出，请重试。/u)).toBeTruthy(),
    )
    expect(screen.getByText(/· Windows process ownership could not be confirmed\./u)).toBeTruthy()
  })

  it('projects trailing protocol tags out of EditorialMessageItem body and Copy while keeping prose and raw content intact', async () => {
    const sessionId = crypto.randomUUID()
    const rawContent =
      'Discussing `<pact_outcome>` in prose stays visible.\n\n<pact_outcome status="completed">completed</pact_outcome>'
    const message: ConversationMessage = {
      id: 'msg-proto-1',
      sessionId,
      runId: 'run-proto-1',
      role: 'assistant',
      agentId: 'codex',
      content: rawContent,
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }
    const row: ConversationTranscriptRow = {
      key: message.id,
      message,
      run: undefined,
    }
    const onCopyMessage = vi.fn<(messageId: string, content: string) => Promise<void>>(
      async () => undefined,
    )
    const historyFixture = makeHistoryFixture()

    stubLocale('en')
    const { container } = render(
      <LocaleProvider>
        <EditorialMessageItem
          row={row}
          rows={[row]}
          session={makeSessionFixture(sessionId)}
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
          onRegisterMessageElement={vi.fn<(id: string, el: HTMLElement | null) => void>()}
          onBeginDetailRead={vi.fn<() => void>()}
          onCopyMessage={onCopyMessage}
          onRequestFork={vi.fn<(id: string) => void>()}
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

    expect(container.textContent).toContain('Discussing <pact_outcome> in prose stays visible.')
    expect(container.textContent).not.toContain('status="completed"')
    expect(container.textContent).not.toContain('</pact_outcome>')
    expect(message.content).toBe(rawContent)

    const copyButton = await waitFor(() =>
      screen.getByRole('button', { name: 'Copy Lead message' }),
    )
    fireEvent.click(copyButton)
    expect(onCopyMessage).toHaveBeenCalledWith(
      'msg-proto-1',
      'Discussing `<pact_outcome>` in prose stays visible.',
    )
  })

  it('M3A: renders waiting write delegation & Stop tooltips, dismissible non-Lead carryover, continued_in_new_thread note, and generic Preparing status in en & zh-Hans', async () => {
    const sessionId = crypto.randomUUID()
    const stopTarget = {
      runId: crypto.randomUUID(),
      nativeSessionId: 'native-bg-m3a',
      bindingGeneration: 1,
      executorId: 'exec-m3a',
    }
    const issues = makeSessionIssues(sessionId, [
      {
        agentId: 'claude',
        generation: 1,
        runId: stopTarget.runId,
        phase: 'background_working',
        title: 'Working in background',
        titleKey: 'conversation.issue.background_working.title',
        reason: 'Waiting to start @coder; a new message cancels the waiting @coder.',
        reasonKey: 'conversation.background.strip_hint_waiting_write',
        reasonParams: { roles: '@coder' },
        waitingWriteRoleSlugs: ['coder'],
        backgroundStop: stopTarget,
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
      },
      {
        agentId: 'codex',
        roleId: 'role-coder',
        roleDisplayName: 'Code Implementer',
        generation: 1,
        phase: 'notice',
        noticeTone: 'neutral',
        title:
          'Previous conversation history is no longer available locally. Send again to continue with prior context.',
        titleKey: 'conversation.notice.context_carryover_pending',
        reason: '',
        inputDisposition: 'not_submitted',
        resultDisposition: 'unavailable',
        action: 'none',
      },
    ])

    stubLocale('zh-Hans')
    const { container } = render(
      <LocaleProvider>
        <SessionWarningCard
          value={issues}
          enabled
          onStopBackground={vi.fn<() => Promise<boolean>>(async () => true)}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(screen.getByText(/等待启动 @coder；发新消息将取消待启动的 @coder/u)).toBeTruthy(),
    )
    const stopBtn = container.querySelector<HTMLButtonElement>('[data-pact-stop-background]')
    expect(stopBtn?.getAttribute('title')).toBe('停止后台任务并取消等待中的 @coder')
    const dismissBtn = container.querySelector<HTMLButtonElement>('[data-pact-notice-dismiss]')
    expect(dismissBtn).not.toBeNull()
    fireEvent.click(dismissBtn!)
    expect(container.querySelector('[data-pact-session-notice="neutral"]')).toBeNull()
    cleanup()

    // Running read-only tooltip in English
    const roIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'claude',
        generation: 1,
        runId: stopTarget.runId,
        phase: 'background_working',
        title: 'Working in background',
        titleKey: 'conversation.issue.background_working.title',
        reason: '',
        runningReadOnlyRoleSlugs: ['advisor'],
        backgroundStop: stopTarget,
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
      },
    ])
    stubLocale('en')
    const roView = render(
      <LocaleProvider>
        <SessionWarningCard
          value={roIssues}
          enabled
          onStopBackground={vi.fn<() => Promise<boolean>>(async () => true)}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        roView.container
          .querySelector<HTMLButtonElement>('[data-pact-stop-background]')
          ?.getAttribute('title'),
      ).toBe('Stop background work only; running @advisor continues'),
    )
    cleanup()

    // Subtle continued_in_new_thread system note (zero warning card)
    const noteMsg: ConversationMessage = {
      id: 'msg-cont-1',
      sessionId,
      role: 'system',
      systemKind: 'continued_in_new_thread',
      content: 'pact:system:continued_in_new_thread',
      contentRevision: 0,
      state: 'complete',
      sequence: 2,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }
    const baseSession = makeSessionFixture(sessionId)
    const historyFixture = makeHistoryFixture()
    stubLocale('zh-Hans')
    const noteView = render(
      <LocaleProvider>
        <EditorialMessageItem
          row={{ key: noteMsg.id, message: noteMsg, run: undefined }}
          rows={[{ key: noteMsg.id, message: noteMsg, run: undefined }]}
          session={baseSession}
          history={historyFixture}
          runsById={new Map()}
          activitiesBySegment={new Map()}
          activityOwnerMessageByRun={new Map()}
          draftComments={[]}
          isSideChat={false}
          recoveryLocked={false}
          inputTakeover={false}
          disabled={false}
          responseInProgress={false}
          feedbackDraft={false}
          loading={false}
          sending={false}
          stopping={false}
          canFork={false}
          onRegisterMessageElement={vi.fn<(id: string, el: HTMLElement | null) => void>()}
          onBeginDetailRead={vi.fn<() => void>()}
          onCopyMessage={vi.fn<() => Promise<void>>(async () => undefined)}
          onRequestFork={vi.fn<(id: string) => void>()}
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
    await waitFor(() => expect(noteView.getByText('已自动在新线程继续')).toBeTruthy())
    expect(noteView.container.querySelector('[data-pact-continued-new-thread]')).not.toBeNull()
    expect(noteView.container.querySelector('[data-pact-session-notice]')).toBeNull()
    cleanup()

    // B4: Direct resumed ephemeral_cold run that failed with confirmed-unstarted native_session_occupied
    // renders the resend-in-fresh-thread bar (no recovery dead-end).
    const advisorRole = baseSession.settings.roles[0]!
    const occUserMsg: ConversationMessage = {
      id: 'msg-occ-user-1',
      sessionId,
      runId: 'run-occ-unstarted-1',
      role: 'user',
      content: '@advisor check diff',
      contentRevision: 0,
      state: 'complete',
      sequence: 3,
      createdAt: '2026-12-18T00:01:00.000Z',
      updatedAt: '2026-12-18T00:01:00.000Z',
    }
    const occUnstartedRun: AgentRun = {
      id: 'run-occ-unstarted-1',
      sessionId,
      userMessageId: occUserMsg.id,
      agentId: advisorRole.agentId,
      roleId: advisorRole.id,
      roleSlug: advisorRole.slug,
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      resumeFromRunId: 'run-prior-ro-1',
      status: 'failed',
      failureKind: 'native_session_occupied',
      dispatchPhase: 'rejected',
      nativeEffectsState: 'not_dispatched',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-18T00:01:00.000Z',
      updatedAt: '2026-12-18T00:01:01.000Z',
    }
    const onResendFreshThread = vi.fn<(run: AgentRun) => void>()
    stubLocale('en')
    const occView = render(
      <LocaleProvider>
        <EditorialMessageItem
          row={{ key: occUserMsg.id, message: occUserMsg, run: occUnstartedRun }}
          rows={[{ key: occUserMsg.id, message: occUserMsg, run: occUnstartedRun }]}
          session={baseSession}
          history={historyFixture}
          runsById={new Map([[occUnstartedRun.id, occUnstartedRun]])}
          activitiesBySegment={new Map()}
          activityOwnerMessageByRun={new Map()}
          isSideChat={false}
          recoveryLocked={false}
          inputTakeover={false}
          disabled={false}
          responseInProgress={false}
          feedbackDraft={false}
          loading={false}
          sending={false}
          stopping={false}
          canFork={false}
          onRegisterMessageElement={vi.fn<(id: string, el: HTMLElement | null) => void>()}
          onBeginDetailRead={vi.fn<() => void>()}
          onCopyMessage={vi.fn<() => Promise<void>>(async () => undefined)}
          onRequestFork={vi.fn<(id: string) => void>()}
          onOpenProjectFile={vi.fn<() => void>()}
          onCreateMessageComment={vi.fn<() => void>()}
          onCreatePlanComment={vi.fn<() => void>()}
          onOpenComment={vi.fn<() => void>()}
          onOpenGallery={vi.fn<() => void>()}
          onOpenRecordedPlan={vi.fn<() => void>()}
          onReportReady={vi.fn<() => undefined>(() => undefined)}
          onViewSavedResponse={vi.fn<() => void>()}
          onResendFreshThread={onResendFreshThread}
          renderWorkspaceChanges={vi.fn<() => React.JSX.Element>(() => (
            <div />
          ))}
        />
      </LocaleProvider>,
    )
    const resendBtn = await waitFor(() =>
      occView.container.querySelector<HTMLButtonElement>(
        `[data-pact-resend-fresh-thread="${occUnstartedRun.id}"]`,
      ),
    )
    expect(resendBtn).not.toBeNull()
    fireEvent.click(resendBtn!)
    expect(onResendFreshThread).toHaveBeenCalledWith(occUnstartedRun)
    cleanup()

    // A1: Combined waiting write + running read-only tooltip renders both scopes accurately.
    const dualIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'claude',
        generation: 1,
        runId: stopTarget.runId,
        phase: 'background_working',
        title: 'Working in background',
        titleKey: 'conversation.issue.background_working.title',
        reason: '',
        waitingWriteRoleSlugs: ['coder'],
        runningReadOnlyRoleSlugs: ['advisor'],
        backgroundStop: stopTarget,
        inputDisposition: 'submitted',
        resultDisposition: 'pending',
        action: 'none',
      },
    ])
    const dualView = render(
      <LocaleProvider>
        <SessionWarningCard
          value={dualIssues}
          enabled
          onStopBackground={vi.fn<() => Promise<boolean>>(async () => true)}
        />
      </LocaleProvider>,
    )
    await waitFor(() =>
      expect(
        dualView.container
          .querySelector<HTMLButtonElement>('[data-pact-stop-background]')
          ?.getAttribute('title'),
      ).toBe('Stop background work and cancel waiting @coder; running @advisor continues'),
    )
    cleanup()

    // Duplicate unconfirmed notice dedup: suppress passive interrupted_unconfirmed notice only for
    // roles covered by an active unconfirmedPriorWrite DelegationProposalBar, keeping other roles visible.
    const dedupIssues = makeSessionIssues(sessionId, [
      {
        agentId: 'codex',
        roleId: 'role-coder',
        roleDisplayName: 'Code Implementer',
        generation: 1,
        runId: 'run-coder-interrupted',
        phase: 'notice',
        noticeTone: 'neutral',
        title:
          'The previous run was interrupted before finishing and won’t be re-sent automatically. You can continue below.',
        titleKey: 'conversation.notice.interrupted_unconfirmed',
        reason: '',
        inputDisposition: 'possibly_submitted',
        resultDisposition: 'incomplete',
        action: 'none',
      },
      {
        agentId: 'claude',
        roleId: 'role-reviewer',
        roleDisplayName: 'Reviewer',
        generation: 1,
        runId: 'run-reviewer-interrupted',
        phase: 'notice',
        noticeTone: 'neutral',
        title:
          'The previous run was interrupted before finishing and won’t be re-sent automatically. You can continue below.',
        titleKey: 'conversation.notice.interrupted_unconfirmed',
        reason: '',
        inputDisposition: 'possibly_submitted',
        resultDisposition: 'incomplete',
        action: 'none',
      },
    ])
    const suppressedView = render(
      <LocaleProvider>
        <SessionWarningCard
          value={dedupIssues}
          enabled
          suppressedUnconfirmedRoleIds={new Set(['role-coder'])}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      const notices = suppressedView.container.querySelectorAll('[data-pact-session-notice]')
      expect(notices).toHaveLength(1)
      expect(notices[0]?.textContent).toContain('Reviewer')
      expect(suppressedView.container.textContent).not.toContain('Code Implementer')
    })
    suppressedView.rerender(
      <LocaleProvider>
        <SessionWarningCard value={dedupIssues} enabled />
      </LocaleProvider>,
    )
    await waitFor(() => {
      const notices = suppressedView.container.querySelectorAll('[data-pact-session-notice]')
      expect(notices).toHaveLength(2)
    })
  })
})
