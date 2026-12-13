// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationMessage,
  DesktopBridge,
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RoleDelegationSummary,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { DelegationClarificationDock } from './DelegationClarificationDock'
import { ParallelFanoutCard, type ParallelFanoutEntry } from './ParallelFanoutCard'
import { SpecialistDetailPanel } from './SpecialistDetailPanel'
import { useScopedCleanBriefState } from './useConversationComposerController'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function makeRun(overrides: Partial<AgentRun> & { id: string }): AgentRun {
  const now = new Date().toISOString()
  return {
    sessionId: 'sess-1',
    userMessageId: 'msg-user-1',
    agentId: 'codex',
    roleId: 'builtin:advisor',
    roleSlug: 'advisor',
    roleDisplayName: 'Advisor',
    roleCapability: 'read_only',
    rolePersistence: 'ephemeral_cold',
    turnWriteAccess: 'read_only',
    contextMode: 'clean_brief',
    fanoutBatchId: 'batch-1',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    permissionMode: 'ask',
    model: 'gpt-5.3-codex',
    effort: 'high',
    speed: 'native',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeDelegation(
  overrides: Partial<RoleDelegationSummary> & { id: string },
): RoleDelegationSummary {
  const now = new Date().toISOString()
  return {
    sessionId: 'sess-1',
    rootUserMessageId: 'msg-user-1',
    parentRunId: 'run-lead-1',
    fanoutBatchId: 'batch-1',
    turnSequenceOrdinal: 1,
    targetRoleId: 'role-sec',
    targetRoleSlug: 'security',
    targetRoleDisplayName: 'Security',
    targetRoleRevision: 1,
    targetAgentId: 'claude',
    capability: 'read_only',
    turnWriteAccess: 'read_only',
    contextMode: 'clean_brief',
    status: 'awaiting_approval',
    goal: 'Audit replay window',
    doneCriteria: 'Return security findings',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('Phase 2 Parallel Fan-Out UI', () => {
  it('renders ParallelFanoutCard with independent per-row Stop only on active rows, row inspection, and Silent Lead Q&A', () => {
    const onSelect = vi.fn<(runId: string) => void>()
    const onStop = vi.fn<(runId: string) => void>()
    const entries: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-a', roleSlug: 'advisor', status: 'completed' }),
        delegation: makeDelegation({
          id: 'del-a',
          targetRoleSlug: 'advisor',
          status: 'completed',
          clarification: {
            status: 'answered',
            question: 'Keep dual-write?',
            answer: 'No, single table only.',
            resolvedBy: 'lead',
          },
        }),
      },
      {
        run: makeRun({
          id: 'run-p',
          agentId: 'agy',
          roleId: 'role-perf',
          roleSlug: 'perf',
          roleDisplayName: 'Perf',
          status: 'running',
        }),
      },
    ]

    const { container } = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-1"
          entries={entries}
          onSelectSpecialist={onSelect}
          onStopSpecialist={onStop}
        />
      </LocaleProvider>,
    )

    // Only running row has an independent Stop button
    expect(container.querySelector('[data-pact-fanout-stop="run-a"]')).toBeNull()
    const stopPerf = container.querySelector<HTMLButtonElement>('[data-pact-fanout-stop="run-p"]')
    expect(stopPerf).not.toBeNull()
    fireEvent.click(stopPerf!)
    expect(onStop).toHaveBeenCalledWith('run-p')

    // Clicking a specialist row opens right-pane inspection for that run
    const rowBtn = container.querySelector<HTMLButtonElement>(
      '[data-pact-fanout-row="run-a"] button',
    )
    expect(rowBtn).not.toBeNull()
    fireEvent.click(rowBtn!)
    expect(onSelect).toHaveBeenCalledWith('run-a')

    // Expanding Silent Lead Q&A reveals question & Lead's silent reply
    const qaToggle = container.querySelector<HTMLButtonElement>(
      '[data-pact-fanout-silent-qa-toggle]',
    )
    expect(qaToggle).not.toBeNull()
    fireEvent.click(qaToggle!)
    expect(container.textContent).toContain('Keep dual-write?')
    expect(container.textContent).toContain('No, single table only.')
  })

  it('submits DelegationClarificationDock recommended choice or custom text via answer_clarification', async () => {
    const onRespond = vi
      .fn<
        (
          delegationId: string,
          decision: RoleDelegationDecision,
          expectedApprovalKind?: RoleDelegationApprovalKind,
          answer?: string,
        ) => Promise<boolean>
      >()
      .mockResolvedValue(true)
    const delegation = makeDelegation({
      id: 'del-sec',
      clarification: {
        status: 'pending_user',
        question: 'Revoke entire token family immediately?',
        options: [
          { label: 'Revoke family now', recommended: true },
          { label: 'Keep 3s grace window' },
        ],
      },
    })

    const { getByText, getByPlaceholderText } = render(
      <LocaleProvider>
        <DelegationClarificationDock delegation={delegation} onRespond={onRespond} />
      </LocaleProvider>,
    )

    await act(async () => {
      fireEvent.click(getByText('Revoke family now'))
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith(
      'del-sec',
      'answer_clarification',
      undefined,
      'Revoke family now',
    )

    onRespond.mockClear()
    const input = getByPlaceholderText('Or enter another decision…')
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Allow 1s read-only grace' } })
      fireEvent.submit(input.closest('form')!)
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith(
      'del-sec',
      'answer_clarification',
      undefined,
      'Allow 1s read-only grace',
    )
  })

  it('preserves useScopedCleanBriefState when appending a second read-only @role and resets on unrelated role switch or session change', () => {
    const { result, rerender } = renderHook(
      ({ sid, key }: { sid: string; key: string | undefined }) =>
        useScopedCleanBriefState(sid, key),
      { initialProps: { sid: 's1', key: 'builtin:advisor' } },
    )

    act(() => result.current.enableFor('builtin:advisor'))
    expect(result.current.enabled).toBe(true)

    // Appending a second read-only role preserves clean_brief!
    rerender({ sid: 's1', key: 'builtin:advisor,role-sec' })
    expect(result.current.enabled).toBe(true)

    // Switching to an unrelated role resets clean_brief!
    rerender({ sid: 's1', key: 'role-perf' })
    expect(result.current.enabled).toBe(false)

    act(() => result.current.toggle())
    expect(result.current.enabled).toBe(true)

    // Switching session resets cleanly!
    rerender({ sid: 's2', key: 'role-perf' })
    expect(result.current.enabled).toBe(false)
  })

  it('renders 4-way fan-out actionable attention pills, honest outcome badges, Layer 3 dirty strip, and retry_resume recovery bar', async () => {
    const onFocusPending = vi.fn<(runId: string) => void>()
    const onRetryResume = vi
      .fn<(delegationId: string) => Promise<boolean>>()
      .mockResolvedValue(true)
    const now = new Date().toISOString()
    const makeMessage = (runId: string, content: string): ConversationMessage => ({
      id: `msg-${runId}`,
      sessionId: 'sess-1',
      runId,
      role: 'assistant',
      agentId: 'codex',
      content,
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: now,
      updatedAt: now,
    })

    const entries: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-triage', agentId: 'agy', roleSlug: 'triage', status: 'running' }),
        delegation: makeDelegation({
          id: 'del-triage',
          targetRoleSlug: 'triage',
          status: 'running',
          goal: 'Download koala trace zip',
        }),
      },
      {
        run: makeRun({ id: 'run-advisor', roleSlug: 'advisor', status: 'completed' }),
        delegation: makeDelegation({
          id: 'del-advisor',
          targetRoleSlug: 'advisor',
          status: 'awaiting_approval',
          goal: 'Check cookie-only startup order',
          clarification: {
            status: 'pending_user',
            question: 'Include popup handoff?',
          },
        }),
      },
      {
        run: makeRun({ id: 'run-perf', roleSlug: 'perf', status: 'completed' }),
        message: makeMessage(
          'run-perf',
          'No polling regression found.\n<pact_outcome status="verified"/>',
        ),
        delegation: makeDelegation({
          id: 'del-perf',
          targetRoleSlug: 'perf',
          status: 'completed',
          outcomeKind: 'done',
          goal: 'Check wait timeouts',
        }),
      },
      {
        run: makeRun({
          id: 'run-sec',
          agentId: 'claude',
          roleSlug: 'security',
          status: 'completed',
        }),
        message: makeMessage(
          'run-sec',
          'Missing staging credentials.\n<pact_outcome status="blocked" reason="no creds"/>',
        ),
        delegation: makeDelegation({
          id: 'del-sec',
          targetRoleSlug: 'security',
          status: 'completed',
          outcomeKind: 'blocked',
          repoModifiedPaths: ['docs/trace-cache.log'],
          repoModifiedCount: 2,
          resumeFailedAt: now,
          resumeFailureReason: 'Lead handoff timed out.',
          goal: 'Check staging callbacks',
        }),
      },
    ]

    const { container, getByText } = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-m5"
          entries={entries}
          pendingApprovalRunIds={new Set(['run-triage'])}
          liveStepByRunId={new Map([['run-triage', 'python jk.py download-trace']])}
          onFocusPendingForRun={onFocusPending}
          onRetryResume={onRetryResume}
        />
      </LocaleProvider>,
    )

    expect(container.textContent).not.toContain('<pact_outcome')
    expect(container.textContent).toContain('python jk.py download-trace')
    expect(container.textContent).toContain('Done')
    expect(container.textContent).not.toContain('Verified')
    expect(container.textContent).toContain('Blocked')
    expect(container.querySelector('[data-pact-fanout-row="run-perf"]')?.textContent).toContain(
      'Done',
    )
    expect(container.querySelector('[data-pact-fanout-row="run-sec"]')?.textContent).toContain(
      'Blocked',
    )
    expect(container.querySelector('[data-pact-readonly-dirty-strip]')?.textContent).toContain(
      'docs/trace-cache.log',
    )
    expect(container.querySelector('[data-pact-readonly-dirty-strip]')?.textContent).toContain(
      '+1 more',
    )

    fireEvent.click(getByText('Needs approval'))
    expect(onFocusPending).toHaveBeenCalledWith('run-triage')
    fireEvent.click(getByText('Needs decision'))
    expect(onFocusPending).toHaveBeenCalledWith('run-advisor')

    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-pact-retry-resume="del-sec"]',
    )
    expect(retryBtn).not.toBeNull()
    await act(async () => {
      fireEvent.click(retryBtn!)
      await Promise.resolve()
    })
    expect(onRetryResume).toHaveBeenCalledWith('del-sec')
  })

  it('loads full delegation brief on demand in SpecialistDetailPanel and strips <pact_outcome/> tags', async () => {
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'delegation-brief',
        sessionId: 'sess-1',
        delegationId: 'del-brief-1',
        brief: 'Full multi-line brief:\n1. Inspect trace #57\n2. Check console hub topic',
      },
    }))
    vi.stubGlobal('pact', { getConversation })

    const now = new Date().toISOString()
    const run = makeRun({ id: 'run-brief-1', roleSlug: 'triage', status: 'completed' })
    const message: ConversationMessage = {
      id: 'msg-brief-1',
      sessionId: 'sess-1',
      runId: run.id,
      role: 'assistant',
      agentId: 'codex',
      content:
        'Root cause confirmed in login redirect.\n<pact_outcome status="partial" reason="incomplete"/>',
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: now,
      updatedAt: now,
    }
    const delegation = makeDelegation({
      id: 'del-brief-1',
      targetRoleSlug: 'triage',
      status: 'completed',
      outcomeKind: 'partial',
      hasBrief: true,
      repoModifiedPaths: ['tmp/out.log'],
      repoModifiedCount: 1,
    })

    const { container } = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run}
          message={message}
          delegation={delegation}
          activities={[]}
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )

    expect(container.textContent).toContain('Root cause confirmed in login redirect.')
    expect(container.textContent).not.toContain('<pact_outcome')
    expect(container.textContent).toContain('Partial')
    expect(container.querySelector('[data-pact-readonly-dirty-strip]')?.textContent).toContain(
      'tmp/out.log',
    )

    const toggle = container.querySelector<HTMLButtonElement>('[data-pact-specialist-brief-toggle]')
    expect(toggle).not.toBeNull()
    await act(async () => {
      fireEvent.click(toggle!)
      await Promise.resolve()
    })
    expect(getConversation).toHaveBeenCalledWith({
      scope: 'delegation-brief',
      sessionId: 'sess-1',
      delegationId: 'del-brief-1',
    })
    expect(container.querySelector('[data-pact-specialist-brief-body]')?.textContent).toContain(
      'Inspect trace #57',
    )
    // Completed run with no activities shows accurate non-running copy rather than "Waiting for first tool call…"
    expect(container.textContent).toContain('No tool calls recorded.')
    expect(container.textContent).not.toContain('Waiting for first tool call')

    // Loading state distinguishes in-flight activity load cleanly
    cleanup()
    const loadingView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run}
          message={message}
          delegation={delegation}
          activities={[]}
          activitiesLoading
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(loadingView.container.textContent).toContain('Loading execution trace')

    // Neutral 'done' and missing/legacy outcomeKind both render neutral "Done" (never "Verified").
    cleanup()
    const legacyView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run}
          message={{ ...message, content: 'Legacy finished output without outcomeKind.' }}
          delegation={{ ...delegation, outcomeKind: undefined }}
          activities={[]}
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(legacyView.container.textContent).toContain('Done')
    expect(legacyView.container.textContent).not.toContain('Verified')

    cleanup()
    const doneView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run}
          message={{ ...message, content: 'Finished output with explicit done.' }}
          delegation={{ ...delegation, outcomeKind: 'done' }}
          activities={[]}
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(doneView.container.textContent).toContain('Done')
    expect(doneView.container.textContent).not.toContain('Verified')
  })

  it('renders 12-member FanoutBatchProjection with queued/skipped rows, running+queued submeta, and live Skip callback', async () => {
    const now = '2026-12-13T12:00:00.000Z'
    const onSkipQueued = vi.fn<(delegationId: string) => void>()
    const onStop = vi.fn<(runId: string) => void>()
    const entries: ParallelFanoutEntry[] = Array.from({ length: 12 }, (_, idx) => {
      const id = `del-${idx + 1}`
      if (idx < 2) {
        return {
          key: id,
          run: makeRun({ id: `run-${idx + 1}`, roleSlug: 'advisor', status: 'completed' }),
          member: {
            delegationId: id,
            ordinal: idx + 1,
            roleSlug: 'advisor',
            agentId: 'codex',
            status: 'completed',
            goal: `Completed check #${idx + 1}`,
            specialistRunId: `run-${idx + 1}`,
            outcomeKind: 'done',
            canSkip: false,
          },
        }
      }
      if (idx < 8) {
        return {
          key: id,
          run: makeRun({ id: `run-${idx + 1}`, roleSlug: 'perf', status: 'running' }),
          member: {
            delegationId: id,
            ordinal: idx + 1,
            roleSlug: 'perf',
            agentId: 'codex',
            status: 'running',
            goal: `Running check #${idx + 1}`,
            specialistRunId: `run-${idx + 1}`,
            canSkip: false,
          },
        }
      }
      if (idx === 8) {
        return {
          key: id,
          member: {
            delegationId: id,
            ordinal: idx + 1,
            roleSlug: 'security',
            agentId: 'claude',
            status: 'declined',
            goal: 'Already skipped check #9',
            skipped: true,
            canSkip: false,
          },
        }
      }
      return {
        key: id,
        member: {
          delegationId: id,
          ordinal: idx + 1,
          roleSlug: 'reviewer',
          agentId: 'agy',
          status: 'queued_on_turn',
          goal: `Queued check #${idx + 1}`,
          canSkip: true,
        },
      }
    })

    const { container } = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-12"
          entries={entries}
          onStopSpecialist={onStop}
          onSkipQueuedDelegation={onSkipQueued}
        />
      </LocaleProvider>,
    )

    expect(container.textContent).toContain('Parallel checks running (3/12 done)')
    expect(container.textContent).toContain('6 running · 3 queued')
    expect(container.querySelectorAll('[data-pact-fanout-stop]')).toHaveLength(6)
    expect(container.querySelectorAll('[data-pact-fanout-skip]')).toHaveLength(3)
    expect(container.textContent).toContain('Skipped before running')
    expect(container.textContent).toContain('Queued to run when a slot opens')

    const skipBtn = container.querySelector<HTMLButtonElement>('[data-pact-fanout-skip="del-10"]')
    expect(skipBtn).not.toBeNull()
    await act(async () => {
      fireEvent.click(skipBtn!)
      await Promise.resolve()
    })
    expect(onSkipQueued).toHaveBeenCalledWith('del-10')
    expect(now).toBeTruthy()
  })
})
