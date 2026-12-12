// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { DEFAULT_COLLABORATION_LIMITS, type DesktopBridge } from '@pact/contracts'

import { collaborationFixture, reportPage, markdownPage } from './collaboration.test-helper'
import { CollaborationActionBar, PlanRecoveryTakeoverCard } from './CollaborationActionBar'
import { CollaborationReview } from './CollaborationReview'
import { focusProjectionRange } from './message-selection'

afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('anchors a conclusion Comment to the immutable report summary rather than the current plan', async () => {
  const { props, task, planReference } = collaborationFixture()
  task.stage = 'plan_review'
  props.run.collaboration!.stage = 'plan_review'
  task.review = {
    runId: props.run.id,
    actor: 'claude',
    stage: 'plan_review',
    verdict: 'accepted',
    inputSequence: 0,
    planReference,
    document: planReference.document,
  }
  installRead(task)
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, 0, 80, 20),
  })
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [new DOMRect(0, 0, 80, 20)],
  })
  const onCreateReportComment = vi.fn<(selection: unknown) => void>()
  const { container } = render(
    <CollaborationReview {...props} onCreateReportComment={onCreateReportComment} />,
  )
  await screen.findByText('Cancellation ownership is settled.')
  const summary = container.querySelector<HTMLElement>('[data-pact-report-key="summary"]')!
  const content = summary.querySelector<HTMLElement>('[data-pact-message-content]')!
  expect(focusProjectionRange(content, 0, 12, { scroll: false, highlight: false })).toBe(true)
  fireEvent.keyUp(content)
  fireEvent.click(screen.getByRole('button', { name: 'Comment on selected text' }))
  expect(onCreateReportComment).toHaveBeenCalledWith(
    expect.objectContaining({
      messageId: props.run.userMessageId,
      quote: 'Cancellation',
      startOffset: 0,
      endOffset: 12,
      report: { runId: props.run.id, target: { type: 'summary' } },
    }),
  )
  expect(onCreateReportComment.mock.calls[0]?.[0]).not.toHaveProperty('plan')
})

it('reopens a historical conclusion for each distinct source navigation request', async () => {
  const { props, task, planReference } = collaborationFixture()
  task.stage = 'plan_review'
  props.run.collaboration!.stage = 'plan_review'
  task.review = {
    runId: props.run.id,
    actor: 'claude',
    stage: 'plan_review',
    verdict: 'accepted',
    inputSequence: 0,
    planReference,
    document: planReference.document,
  }
  const bridge = installRead(task, false, 'Recorded conclusion.')
  const onReportReady = vi.fn<() => undefined>()
  const navigation = {
    ...props,
    latestRunId: crypto.randomUUID(),
    revealReport: { runId: props.run.id, target: { type: 'summary' as const } },
    revealReportRequestId: 'first-request',
    onReportReady,
  }
  const view = render(<CollaborationReview {...navigation} />)
  await screen.findByText('Recorded conclusion.')
  view.rerender(<CollaborationReview {...navigation} revealReportRequestId="second-request" />)
  await screen.findByText('Recorded conclusion.')
  await waitFor(() => expect(onReportReady).toHaveBeenCalledTimes(2))
  expect(
    bridge.getConversation.mock.calls.filter(([request]) => request.scope === 'collaboration'),
  ).toHaveLength(1)
  expect(screen.queryByLabelText('Pact Proposal')).toBeNull()
})

it('reports a document-backed historical conclusion ready only after its projected text exists', async () => {
  const { props, task, planReference } = collaborationFixture()
  task.stage = 'plan_review'
  props.run.collaboration!.stage = 'plan_review'
  task.review = {
    runId: props.run.id,
    actor: 'claude',
    stage: 'plan_review',
    verdict: 'accepted',
    inputSequence: 0,
    planReference,
    document: planReference.document,
  }
  const source = { id: crypto.randomUUID(), sha256: 'c'.repeat(64), bytes: 100, chars: 100 }
  let finishDocument!: (response: Awaited<ReturnType<DesktopBridge['getConversation']>>) => void
  const documentRead = new Promise<Awaited<ReturnType<DesktopBridge['getConversation']>>>(
    (resolve) => {
      finishDocument = resolve
    },
  )
  const bridge = installRead(task, false)
  bridge.getConversation.mockImplementation(async (request) => {
    if (request.scope === 'collaboration-markdown') return documentRead
    if (request.scope !== 'collaboration') throw new Error(`Unexpected ${request.scope}`)
    return {
      ok: true,
      value: reportPage(task, {
        actionable: false,
        documents: [{ key: 'report', source }],
      }),
    }
  })
  const onReportReady = vi.fn<(host: HTMLElement) => undefined>()
  render(
    <CollaborationReview
      {...props}
      latestRunId={crypto.randomUUID()}
      revealReport={{ runId: props.run.id, target: { type: 'summary' } }}
      revealReportRequestId="document-request"
      onReportReady={onReportReady}
    />,
  )
  await waitFor(() => expect(bridge.getConversation).toHaveBeenCalledTimes(2))
  expect(onReportReady).not.toHaveBeenCalled()
  const text = 'Archived document conclusion.'
  await act(async () =>
    finishDocument({
      ok: true,
      value: {
        scope: 'collaboration-markdown',
        sessionId: task.sessionId,
        document: source,
        basis: 'markdown-visible-v2',
        visibleStart: 0,
        visibleEnd: text.length,
        offset: 0,
        previousOffset: null,
        nextOffset: null,
        tree: {
          type: 'root',
          children: [
            {
              type: 'element',
              tagName: 'p',
              children: [
                {
                  type: 'element',
                  tagName: 'span',
                  properties: {
                    'data-pact-projection-start': 0,
                    'data-pact-projection-end': text.length,
                  },
                  children: [{ type: 'text', value: text }],
                },
              ],
            },
          ],
        },
      },
    }),
  )
  await screen.findByText(text)
  await waitFor(() => expect(onReportReady).toHaveBeenCalledOnce())
  expect(
    onReportReady.mock.calls[0]?.[0].querySelector('[data-pact-message-content]')?.textContent,
  ).toContain(text)
})

function installRead(
  task: ReturnType<typeof collaborationFixture>['task'],
  actionable = true,
  text = 'Cancellation ownership is settled.',
) {
  const bridge = {
    onConversationChanged: () => () => {},
    getConversation: vi
      .fn<DesktopBridge['getConversation']>()
      .mockImplementation(async (request) => ({
        ok: true,
        value:
          request.scope === 'collaboration-markdown'
            ? markdownPage(task, text)
            : reportPage(task, { actionable }),
      })),
    actOnCollaboration: vi.fn<DesktopBridge['actOnCollaboration']>(),
  }
  vi.stubGlobal('pact', bridge)
  return bridge
}

it('opens the exact current plan in chat provenance without rendering live workflow actions in the message stream', async () => {
  const { props, task } = collaborationFixture()
  const bridge = installRead(task)
  bridge.getConversation.mockResolvedValue({
    ok: true,
    value: reportPage(task, { planSource: { runId: task.runId, messageId: task.taskMessageId } }),
  })
  const onOpenPlan = vi.fn<NonNullable<Parameters<typeof CollaborationReview>[0]['onOpenPlan']>>()
  render(<CollaborationReview {...props} onOpenPlan={onOpenPlan} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Open plan' }))
  expect(onOpenPlan).toHaveBeenCalledWith({
    runId: task.runId,
    messageId: task.taskMessageId,
    version: 2,
  })
  expect(screen.queryByLabelText('Pact Proposal')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Update plan' })).toBeNull()
  expect(bridge.actOnCollaboration).not.toHaveBeenCalled()
})

it('refreshes the same Run report projection after settings revision updates', async () => {
  const { props, task } = collaborationFixture()
  const bridge = installRead(task)
  const view = render(<CollaborationReview {...props} />)
  await screen.findByText('Plan v2')
  view.rerender(
    <CollaborationReview
      {...props}
      session={{
        ...props.session,
        settingsRevision: props.session.settingsRevision + 1,
      }}
    />,
  )
  await waitFor(() => expect(bridge.getConversation).toHaveBeenCalledTimes(2))
  expect(bridge.actOnCollaboration).not.toHaveBeenCalled()
})

it('offers Continue review at the plan review limit inside the docked CollaborationActionBar', async () => {
  const { props, task } = collaborationFixture()
  task.discussionRounds = DEFAULT_COLLABORATION_LIMITS.maxDiscussionRounds
  task.planInputSequence = task.inputSequence
  task.pauseReason = 'limit'
  task.notice = 'The Session discussion limit has been reached.'
  const bridge = installRead(task)
  bridge.actOnCollaboration.mockResolvedValue({
    ok: true,
    value: {
      version: 'conversation-patch-v1',
      sessionId: props.session.id,
      observation: { incarnation: crypto.randomUUID(), sequence: 2 },
      session: {
        id: props.session.id,
        title: props.session.title,
        titleSource: props.session.titleSource,
        status: 'discussing',
        activity: { state: 'agent_working', agentId: 'claude' },
        hasUnread: false,
        updatedAt: props.session.updatedAt,
      },
      messages: [],
      runs: [],
      activities: [],
      activityStates: [],
    },
  })
  const onRefresh = vi.fn<() => void>()
  render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['continue_plan_review']}
      disabled={false}
      onRefresh={onRefresh}
    />,
  )
  expect(
    screen.getByText(
      `Plan review limit reached (${DEFAULT_COLLABORATION_LIMITS.maxDiscussionRounds}/${DEFAULT_COLLABORATION_LIMITS.maxDiscussionRounds})`,
    ),
  ).toBeDefined()
  expect(screen.getByText(/guide Lead in chat or continue review\./)).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: 'Continue review' }))
  await waitFor(() =>
    expect(bridge.actOnCollaboration).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        taskId: task.id,
        revision: task.revision,
        action: 'continue_plan_review',
      }),
    ),
  )
  expect(onRefresh).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Continue collaboration' })).toBeNull()
})

it('omits the generic restart reminder only for known settled work in CollaborationActionBar', () => {
  const { props, task } = collaborationFixture()
  const notice = 'Application restarted. Check the original execution, then continue collaboration.'
  task.pauseReason = 'restart'
  task.notice = notice
  installRead(task)
  const onRefresh = vi.fn<() => void>()
  const view = render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['resume']}
      disabled={false}
      onRefresh={onRefresh}
    />,
  )
  expect(screen.getByRole('button', { name: 'Update plan' })).toBeTruthy()
  expect(screen.queryByText(new RegExp(notice))).toBeNull()
  view.rerender(
    <CollaborationActionBar
      session={props.session}
      latestRun={{ ...props.run, nativeEffectsState: 'unknown' }}
      task={task}
      actionable
      availableActions={['resume']}
      disabled={false}
      onRefresh={onRefresh}
    />,
  )
  expect(screen.getByText(new RegExp(notice))).toBeTruthy()
})

it('keeps failed action receipts visible after refresh and sends the revision once', async () => {
  const { props, task } = collaborationFixture()
  const bridge = installRead(task)
  bridge.actOnCollaboration.mockResolvedValue({
    ok: false,
    error: { code: 'CONFLICT', message: 'The action receipt changed.' },
  })
  const onRefresh = vi.fn<() => void>()
  render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['resume']}
      disabled={false}
      onRefresh={onRefresh}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Update plan' }))
  await screen.findByRole('alert')
  expect(onRefresh).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: /^Try again$/ }))
  expect(onRefresh).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('alert').textContent).toContain('The action receipt changed.')
  expect(bridge.actOnCollaboration).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskId: task.id, revision: task.revision, action: 'resume' }),
  )
})

it('omits Pause while preserving the authorized next action and revision receipt', async () => {
  const { props, task } = collaborationFixture()
  const bridge = installRead(task)
  bridge.actOnCollaboration.mockResolvedValue({
    ok: false,
    error: { code: 'CONFLICT', message: 'Revision changed' },
  })
  render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['resume']}
      disabled={false}
      onRefresh={() => {}}
    />,
  )
  const resume = screen.getByRole('button', { name: 'Update plan' })
  expect(screen.queryByRole('button', { name: /Pause collaboration/i })).toBeNull()
  fireEvent.click(resume)
  await waitFor(() =>
    expect(bridge.actOnCollaboration).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId: task.id, revision: task.revision, action: 'resume' }),
    ),
  )
})

it.each([
  { primary: 'codex', secondary: 'claude' },
  { primary: 'claude', secondary: 'codex' },
] as const)(
  'uses clean role-first action labels without CLI vendor suffixes when Lead is $primary',
  ({ primary, secondary }) => {
    const { props, task, planReference } = collaborationFixture()
    Object.assign(task, {
      owner: primary,
      reviewer: secondary,
      rolePolicy: 'split-stages-v1',
      stage: 'plan_review',
      actor: secondary,
      status: 'ready',
      automation: 'active',
      planInputSequence: 0,
      review: {
        runId: props.run.id,
        actor: secondary,
        stage: 'plan_review',
        verdict: 'accepted',
        inputSequence: 0,
        planReference,
        document: planReference.document,
      },
    })
    installRead(task)
    render(
      <CollaborationActionBar
        session={props.session}
        latestRun={props.run}
        task={task}
        actionable
        availableActions={['execute', 'fix']}
        disabled={false}
        onRefresh={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: 'Implement plan' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Update plan' })).toBeDefined()
    expect(screen.queryByRole('button', { name: /Codex|Claude Code/u })).toBeNull()
  },
)

it('ties the draft hint to the disabled advancing actions with aria-describedby', () => {
  const { props, task } = collaborationFixture()
  installRead(task)
  render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['fix', 'review_code']}
      disabled={false}
      feedbackDraft
      onRefresh={() => {}}
    />,
  )
  const hint = screen.getByText('Send or clear your draft before continuing this task.')
  expect(hint.id).not.toBe('')
  const fix = screen.getByRole('button', { name: /^Fix issues/ })
  const reviewCode = screen.getByRole('button', { name: /^Review code/ })
  for (const button of [fix, reviewCode]) {
    expect(button.getAttribute('aria-describedby')).toBe(hint.id)
    expect(button).toHaveProperty('disabled', true)
  }
})

it('renders historical legacy tasks without stageRoles where owner === reviewer without throwing', () => {
  const { props, task, planReference } = collaborationFixture()
  Object.assign(task, {
    owner: 'claude',
    reviewer: 'claude',
    stageRoles: undefined,
    stage: 'plan_review',
    actor: 'claude',
    status: 'ready',
    automation: 'active',
    planInputSequence: 0,
    review: {
      runId: props.run.id,
      actor: 'claude',
      stage: 'plan_review',
      verdict: 'accepted',
      inputSequence: 0,
      planReference,
      document: planReference.document,
    },
  })
  installRead(task)
  render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['execute']}
      disabled={false}
      onRefresh={() => {}}
    />,
  )
  expect(screen.getByRole('button', { name: 'Implement plan' })).toBeTruthy()
})

it('clears a stale actionError once a newer run starts', async () => {
  const { props, task } = collaborationFixture()
  task.stage = 'plan'
  task.actor = 'codex'
  task.nextStage = 'plan_review'
  const bridge = installRead(task)
  bridge.actOnCollaboration.mockResolvedValue({
    ok: false,
    error: { code: 'TIMEOUT', message: 'Pact background service request timed out.' },
  })
  const { rerender } = render(
    <CollaborationActionBar
      session={props.session}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['review_plan']}
      disabled={false}
      onRefresh={() => {}}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Review plan · Chief Advisor' }))
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.getByText('Pact background service request timed out.')).toBeTruthy()

  rerender(
    <CollaborationActionBar
      session={props.session}
      latestRun={{ ...props.run, id: 'run-newer-agy' }}
      task={task}
      actionable
      availableActions={['review_plan']}
      disabled={false}
      onRefresh={() => {}}
    />,
  )
  await waitFor(() => {
    expect(screen.queryByText('Pact background service request timed out.')).toBeNull()
  })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('embeds Restore saved plan directly inside PlanRecoveryTakeoverCard and reports recovery errors inline', async () => {
  const { props, task } = collaborationFixture()
  const bridge = installRead(task)
  bridge.actOnCollaboration.mockResolvedValue({
    ok: false,
    error: { code: 'INTERNAL', message: 'disk read failed' },
  })
  const onRefresh = vi.fn<() => void>()
  render(
    <PlanRecoveryTakeoverCard
      sessionId={props.session.id}
      task={task}
      latestRunId={props.run.id}
      planSync={{
        state: 'recovery_required',
        kind: 'plan',
        runId: props.run.id,
        retainedVersion: 2,
      }}
      actionable
      availableActions={['recover_plan']}
      disabled={false}
      onRefresh={onRefresh}
    />,
  )
  const restoreButton = screen.getByRole('button', { name: 'Restore saved plan' })
  fireEvent.click(restoreButton)
  await waitFor(() =>
    expect(bridge.actOnCollaboration).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: task.id,
        revision: task.revision,
        action: 'recover_plan',
      }),
    ),
  )
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.getByText('Couldn’t restore that version. Your saved plan is intact.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Restore saved plan' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
})

it('disables Implement plan and code-review Fix issues under Read-only Lead with zero writers, keeps Update plan enabled, and enables once a writable role exists', () => {
  const { props, task, planReference } = collaborationFixture()
  const onOpenSessionSettings = vi.fn<() => void>()
  const readOnlySession = {
    ...props.session,
    settings: {
      ...props.session.settings,
      lead: { ...props.session.settings.lead, capability: 'read_only' as const },
    },
  }
  Object.assign(task, {
    openMode: false,
    stage: 'plan_review',
    actor: 'claude',
    status: 'waiting',
    automation: 'active',
    planInputSequence: 0,
    review: {
      runId: props.run.id,
      actor: 'claude',
      stage: 'plan_review',
      verdict: 'accepted',
      inputSequence: 0,
      planReference,
      document: planReference.document,
    },
  })
  installRead(task)
  const { container, rerender } = render(
    <CollaborationActionBar
      session={readOnlySession}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['execute']}
      disabled={false}
      onRefresh={() => {}}
      onOpenSessionSettings={onOpenSessionSettings}
    />,
  )

  const implButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Implement plan' })
  expect(implButton.disabled).toBe(true)
  expect(container.querySelector('[data-pact-zero-writer-notice]')).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Session settings' }))
  expect(onOpenSessionSettings).toHaveBeenCalledTimes(1)

  // Plan-review changes_requested -> Update plan (`fix`) remains enabled with zero writers!
  const planChangesTask = {
    ...task,
    openMode: true,
    review: {
      ...task.review!,
      stage: 'plan_review' as const,
      verdict: 'changes_requested' as const,
    },
  }
  rerender(
    <CollaborationActionBar
      session={readOnlySession}
      latestRun={props.run}
      task={planChangesTask}
      actionable
      availableActions={['fix']}
      disabled={false}
      onRefresh={() => {}}
      onOpenSessionSettings={onOpenSessionSettings}
    />,
  )
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Update plan' }).disabled).toBe(
    false,
  )
  expect(container.querySelector('[data-pact-zero-writer-notice]')).toBeNull()

  // Code-review changes_requested -> Fix issues (`fix`) is disabled with zero writers!
  const codeChangesTask = {
    ...task,
    openMode: true,
    stage: 'code_review' as const,
    review: {
      ...task.review!,
      stage: 'code_review' as const,
      verdict: 'changes_requested' as const,
    },
  }
  rerender(
    <CollaborationActionBar
      session={readOnlySession}
      latestRun={props.run}
      task={codeChangesTask}
      actionable
      availableActions={['fix']}
      disabled={false}
      onRefresh={() => {}}
      onOpenSessionSettings={onOpenSessionSettings}
    />,
  )
  expect(screen.getByRole<HTMLButtonElement>('button', { name: /^Fix issues/u }).disabled).toBe(
    true,
  )
  expect(container.querySelector('[data-pact-zero-writer-notice]')).not.toBeNull()

  // Adding a writable @coder enables Implement plan and clears the zero-writer notice!
  const sessionWithCoder = {
    ...readOnlySession,
    settings: {
      ...readOnlySession.settings,
      roles: [
        ...readOnlySession.settings.roles,
        {
          id: crypto.randomUUID(),
          slug: 'coder',
          isBuiltin: false,
          displayName: 'Coder',
          specialty: 'Code implementation',
          capability: 'write' as const,
          writeScope: ['*'],
          agentId: 'codex' as const,
          model: null,
          effort: null,
          speed: 'native' as const,
          instructions: '',
          position: 1,
          definitionRevision: 1,
          retiredAt: null,
        },
      ],
    },
  }
  rerender(
    <CollaborationActionBar
      session={sessionWithCoder}
      latestRun={props.run}
      task={task}
      actionable
      availableActions={['execute']}
      disabled={false}
      onRefresh={() => {}}
      onOpenSessionSettings={onOpenSessionSettings}
    />,
  )
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Implement plan' }).disabled).toBe(
    false,
  )
  expect(container.querySelector('[data-pact-zero-writer-notice]')).toBeNull()
})
