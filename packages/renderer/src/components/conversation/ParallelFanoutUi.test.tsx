// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationMessage,
  DesktopBridge,
  RoleDelegationSummary,
  SessionRoleDelegationRespondInput,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import {
  canStopSpecialistIndividually,
  hasActiveDelegatedReadOnlyWorkers,
  needsStandaloneSpecialistPlaceholderRow,
  resolveActiveConversationRun,
} from './conversation-view-helpers'
import { DelegationClarificationDock } from './DelegationClarificationDock'
import { DelegationProposalBar } from './DelegationProposalBar'
import { ParallelFanoutCard, type ParallelFanoutEntry } from './ParallelFanoutCard'
import { PreStartDelegationRow } from './PreStartDelegationRow'
import { SpecialistDetailPanel, useInspectedSpecialistState } from './SpecialistDetailPanel'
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
  it('keeps remote and compact role changes distinct from explicit and unknown stops', () => {
    const entries: ParallelFanoutEntry[] = Array.from({ length: 16 }, (_, index) => {
      const id = String(index)
      if (index < 6) return { run: makeRun({ id, status: 'running' }) }
      if (index === 6)
        return {
          member: {
            delegationId: id,
            ordinal: 7,
            roleSlug: 'advisor',
            agentId: 'claude',
            status: 'cancelled',
            terminationReason: 'role_definition_changed',
            canSkip: false,
          },
        }
      return {
        delegation: makeDelegation({
          id,
          status: 'cancelled',
          ...(index === 7
            ? { declineReason: 'unknown_reason' }
            : { declineCode: 'role_definition_changed' }),
        }),
      }
    })
    const view = render(<ParallelFanoutCard batchId="batch" entries={entries} />)
    expect(view.container.textContent).toContain('6 running · 10 cancelled')
    expect(view.getAllByText('Role settings changed')).toHaveLength(9)
    expect(view.getByText('Task cancelled')).toBeTruthy()
    expect(view.queryByText('Stopped individually')).toBeNull()
    view.rerender(
      <ParallelFanoutCard
        batchId="batch"
        entries={[
          entries[0]!,
          ...(['user_stopped_specialist', 'user_stopped_session', 'user_stopped'] as const).map(
            (declineCode) => ({
              delegation: makeDelegation({ id: declineCode, status: 'cancelled', declineCode }),
            }),
          ),
        ]}
      />,
    )
    expect(view.getAllByText('Stopped individually')).toHaveLength(1)
    expect(view.getByText('Session stopped by the user')).toBeTruthy()
    expect(view.container.textContent).toContain('1 running · 3 stopped')
  })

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
      .fn<(input: SessionRoleDelegationRespondInput) => Promise<boolean>>()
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

    vi.stubGlobal('pact', {
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'delegation-clarification',
          sessionId: delegation.sessionId,
          delegationId: delegation.id,
          clarification: delegation.clarification,
        },
      }),
    })
    const { findByText, getByPlaceholderText } = render(
      <LocaleProvider>
        <DelegationClarificationDock delegation={delegation} onRespond={onRespond} />
      </LocaleProvider>,
    )

    const choice = await findByText('Revoke family now')
    await act(async () => {
      fireEvent.click(choice)
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith({
      delegationId: 'del-sec',
      decision: 'answer_clarification',
      answer: { optionIndex: 0 },
    })

    onRespond.mockClear()
    const input = getByPlaceholderText('Or enter another decision…')
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Allow 1s read-only grace' } })
      fireEvent.submit(input.closest('form')!)
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith({
      delegationId: 'del-sec',
      decision: 'answer_clarification',
      answer: 'Allow 1s read-only grace',
    })

    // Only options with explicit `recommended: true` show the Recommended badge (never fabricate on index 0)
    cleanup()
    const secondOnlyDelegation = makeDelegation({
      id: 'del-sec-2',
      clarification: {
        status: 'pending_user',
        question: 'Which cutoff date should be used?',
        options: [
          { label: 'Quarter end Sept 30' },
          { label: 'Monthly snapshot Nov 30', recommended: true },
          { label: 'Dual appendix' },
        ],
      },
    })
    vi.stubGlobal('pact', {
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'delegation-clarification',
          sessionId: secondOnlyDelegation.sessionId,
          delegationId: secondOnlyDelegation.id,
          clarification: secondOnlyDelegation.clarification,
        },
      }),
    })
    const secondView = render(
      <LocaleProvider>
        <DelegationClarificationDock delegation={secondOnlyDelegation} onRespond={onRespond} />
      </LocaleProvider>,
    )
    await secondView.findByText('Monthly snapshot Nov 30')
    expect(secondView.getAllByText('Recommended')).toHaveLength(1)
    const optionButtons = secondView.container.querySelectorAll(
      '[data-pact-clarification-dock="del-sec-2"] > div button',
    )
    expect(optionButtons[0]?.textContent).not.toContain('Recommended')
    expect(optionButtons[1]?.textContent).toContain('Recommended')

    cleanup()
    const noneRecommendedDelegation = makeDelegation({
      id: 'del-sec-none',
      clarification: {
        status: 'pending_user',
        question: 'Pick a branch target:',
        options: [{ label: 'main' }, { label: 'dev' }],
      },
    })
    vi.stubGlobal('pact', {
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'delegation-clarification',
          sessionId: noneRecommendedDelegation.sessionId,
          delegationId: noneRecommendedDelegation.id,
          clarification: noneRecommendedDelegation.clarification,
        },
      }),
    })
    const noneView = render(
      <LocaleProvider>
        <DelegationClarificationDock delegation={noneRecommendedDelegation} onRespond={onRespond} />
      </LocaleProvider>,
    )
    await noneView.findByText('main')
    expect(noneView.queryByText('Recommended')).toBeNull()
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
    // M3: ReadOnlyRepoChangedStrip removed from ParallelFanoutCard (moved to collapsed disclosure in SpecialistDetailPanel).
    expect(container.querySelector('[data-pact-readonly-dirty-strip]')).toBeNull()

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
    // M3: read-only dirty files strip is collapsed by default inside SpecialistDetailPanel and expands on click.
    const dirtyStrip = container.querySelector('[data-pact-readonly-dirty-strip]')
    expect(dirtyStrip?.textContent).toContain('1 workspace file changed during read-only review')
    expect(dirtyStrip?.textContent).not.toContain('tmp/out.log')
    const dirtyToggle = container.querySelector<HTMLButtonElement>(
      '[data-pact-readonly-dirty-toggle]',
    )
    expect(dirtyToggle).not.toBeNull()
    fireEvent.click(dirtyToggle!)
    expect(dirtyStrip?.textContent).toContain('tmp/out.log')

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

    expect(container.textContent).toContain('Parallel checks')
    expect(container.textContent).toContain('3/12')
    expect(container.textContent).toContain('· 6 running · 3 queued · 2 done · 1 skipped')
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

  it('distinguishes all_failed, mixed_attention, all_stopped, and all_done settled card outcomes and default expansion', () => {
    const allFailed: ParallelFanoutEntry[] = [
      { run: makeRun({ id: 'run-f1', roleSlug: 'aide', status: 'failed' }) },
      { run: makeRun({ id: 'run-f2', roleSlug: 'aide', status: 'failed' }) },
    ]
    const failedView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-fail" entries={allFailed} />
      </LocaleProvider>,
    )
    const failedCard = failedView.container.querySelector('[data-pact-fanout-card="batch-fail"]')!
    expect(failedCard.getAttribute('data-pact-fanout-outcome')).toBe('all_failed')
    expect(failedCard.textContent).toContain('Parallel checks')
    expect(failedCard.textContent).toContain('2/2')
    expect(failedCard.textContent).toContain('@aide')
    expect(failedCard.textContent).toContain('· 2 failed')
    expect(failedCard.querySelector('[title="@aide"]')).not.toBeNull()
    expect(failedCard.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
      'true',
    )
    cleanup()

    const mixedAttention: ParallelFanoutEntry[] = [
      { run: makeRun({ id: 'run-m1', roleSlug: 'aide', status: 'completed' }) },
      { run: makeRun({ id: 'run-m2', roleSlug: 'aide', status: 'failed' }) },
    ]
    const mixedView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-mixed" entries={mixedAttention} />
      </LocaleProvider>,
    )
    const mixedCard = mixedView.container.querySelector('[data-pact-fanout-card="batch-mixed"]')!
    expect(mixedCard.getAttribute('data-pact-fanout-outcome')).toBe('mixed_attention')
    expect(mixedCard.textContent).toContain('2/2')
    expect(mixedCard.textContent).toContain('@aide')
    expect(mixedCard.textContent).toContain('· 1 done · 1 failed')
    expect(mixedCard.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
      'true',
    )
    cleanup()

    const allStopped: ParallelFanoutEntry[] = [
      {
        run: makeRun({
          id: 'run-s1',
          roleSlug: 'aide',
          status: 'interrupted',
          failureKind: 'user_stopped',
        }),
      },
      {
        member: {
          delegationId: 'del-skip',
          ordinal: 2,
          roleSlug: 'aide',
          agentId: 'codex',
          status: 'declined',
          goal: 'Skipped check',
          skipped: true,
          canSkip: false,
        },
      },
    ]
    const stoppedView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-stopped" entries={allStopped} />
      </LocaleProvider>,
    )
    const stoppedCard = stoppedView.container.querySelector(
      '[data-pact-fanout-card="batch-stopped"]',
    )!
    expect(stoppedCard.getAttribute('data-pact-fanout-outcome')).toBe('mixed_stopped')
    expect(stoppedCard.textContent).toContain('2/2')
    expect(stoppedCard.textContent).toContain('@aide')
    expect(stoppedCard.textContent).toContain('· 2 incomplete')
    expect(stoppedCard.querySelector('[title="1 stopped · 1 skipped"]')).not.toBeNull()
    expect(stoppedCard.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
      'false',
    )
    cleanup()

    const allDone: ParallelFanoutEntry[] = [
      { run: makeRun({ id: 'run-d1', roleSlug: 'aide', status: 'completed' }) },
    ]
    const doneView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-done" entries={allDone} />
      </LocaleProvider>,
    )
    const doneCard = doneView.container.querySelector('[data-pact-fanout-card="batch-done"]')!
    expect(doneCard.getAttribute('data-pact-fanout-outcome')).toBe('all_done')
    expect(doneCard.textContent).toContain('1/1')
    expect(doneCard.textContent).toContain('@aide')
    expect(doneCard.textContent).toContain('· Done')
    expect(doneCard.querySelector('[title="@aide"]')).not.toBeNull()
    expect(doneCard.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe(
      'false',
    )
    cleanup()

    // Authoritative delegation/member status takes precedence over a historical completed Run:
    // - completed clarification Run + cancelled delegation -> Stopped (mixed_stopped when paired with done)
    // - completed Run + failed delegation -> Failed
    // - historical Run + approved delegation (post-clarification requeue) -> Queued (still active)
    const donePlusCancelled: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-ok', roleSlug: 'advisor', status: 'completed' }),
        member: {
          delegationId: 'del-ok',
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'codex',
          status: 'completed',
          goal: 'Completed check',
          specialistRunId: 'run-ok',
          outcomeKind: 'done',
          canSkip: false,
        },
      },
      {
        run: makeRun({ id: 'run-hist-cancelled', roleSlug: 'security', status: 'completed' }),
        member: {
          delegationId: 'del-cancelled',
          ordinal: 2,
          roleSlug: 'security',
          agentId: 'claude',
          status: 'cancelled',
          goal: 'Cancelled after clarification',
          canSkip: false,
        },
      },
    ]
    const mixedStoppedView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-mixed-stopped" entries={donePlusCancelled} />
      </LocaleProvider>,
    )
    const mixedStoppedCard = mixedStoppedView.container.querySelector(
      '[data-pact-fanout-card="batch-mixed-stopped"]',
    )!
    expect(mixedStoppedCard.getAttribute('data-pact-fanout-outcome')).toBe('mixed_stopped')
    expect(mixedStoppedCard.textContent).toContain('2/2')
    expect(mixedStoppedCard.textContent).toContain('· 1 done · 1 cancelled')
    cleanup()

    const requeuedWithHistoricalRun: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-hist-approved', roleSlug: 'advisor', status: 'completed' }),
        member: {
          delegationId: 'del-approved',
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'codex',
          status: 'approved',
          goal: 'Resuming after clarification answer',
          canSkip: false,
        },
      },
    ]
    const requeuedView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-requeued" entries={requeuedWithHistoricalRun} />
      </LocaleProvider>,
    )
    const requeuedCard = requeuedView.container.querySelector(
      '[data-pact-fanout-card="batch-requeued"]',
    )!
    expect(requeuedCard.getAttribute('data-pact-fanout-state')).toBe('running')
    expect(requeuedCard.textContent).toContain('Queued')
  })

  it('strips malformed protocol tails in SpecialistDetailPanel (including oversized previews) and ParallelFanoutCard without trimming leading text', () => {
    const now = '2026-12-18T00:00:00.000Z'
    const run = makeRun({ id: 'run-proto-clean', roleSlug: 'advisor', status: 'completed' })
    const message: ConversationMessage = {
      id: 'msg-proto-clean',
      sessionId: 'sess-1',
      runId: run.id,
      role: 'assistant',
      agentId: 'codex',
      content: '',
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: now,
      updatedAt: now,
    }
    const previewText =
      '  Clean specialist findings.\n<pact_needs_lead>{"question":"need info"}</pact_needs_lead>\n```xml\n<pact_outcome status="done"/>\n```'
    const detailView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run}
          message={message}
          messageMeta={{
            hasComments: false,
            oversized: {
              kind: 'oversized',
              message,
              contentBytes: 256,
              preview: previewText,
              previewChars: previewText.length,
              hasComments: false,
            },
          }}
          delegation={makeDelegation({
            id: 'del-proto-clean',
            targetRoleSlug: 'advisor',
            status: 'completed',
            specialistRunId: run.id,
          })}
          activities={[]}
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(detailView.container.textContent).toContain('Clean specialist findings.')
    expect(detailView.container.textContent).not.toContain('pact_needs_lead')
    expect(detailView.container.textContent).not.toContain('pact_outcome')
    cleanup()

    const fanoutView = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-proto-clean"
          entries={[
            {
              run,
              message: {
                ...message,
                content:
                  'Brief clean summary.\n<pact_outcome status="completed">completed</pact_outcome>',
              },
            },
          ]}
        />
      </LocaleProvider>,
    )
    expect(fanoutView.container.textContent).not.toContain('<pact_outcome')
    expect(fanoutView.container.textContent).not.toContain('</pact_outcome>')
    cleanup()

    const writerRun = makeRun({
      id: 'run-writer-brief',
      roleId: 'role-coder',
      roleSlug: 'coder',
      roleDisplayName: 'Coder',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      contextMode: 'brief_on_demand',
      status: 'completed',
    })
    const writerView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={writerRun}
          message={{ ...message, runId: writerRun.id, content: 'Implemented unified policy.' }}
          delegation={makeDelegation({
            id: 'del-writer-brief',
            targetRoleId: 'role-coder',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Coder',
            capability: 'write',
            turnWriteAccess: 'write',
            contextMode: 'brief_on_demand',
            status: 'completed',
            specialistRunId: writerRun.id,
          })}
          activities={[]}
          onOpenProjectFile={vi.fn<() => void>()}
          onClose={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )
    expect(writerView.container.textContent).toContain('Implemented unified policy.')
    expect(writerView.container.textContent).not.toContain('No prior chat')
    expect(writerView.container.textContent).not.toContain('brief_on_demand')
  })

  it('locks DelegationProposalBar actions via authoritative approvalPrompt and expectedPromptId', async () => {
    const onRespond = vi
      .fn<(input: SessionRoleDelegationRespondInput) => Promise<boolean>>()
      .mockResolvedValue(true)

    // 1. Missing approvalPrompt renders nothing (zero fallback to write_git).
    const missing = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-missing-prompt',
            capability: 'write',
            turnWriteAccess: 'write',
            status: 'awaiting_approval',
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    expect(missing.container.querySelector('[data-pact-delegation-bar]')).toBeNull()
    cleanup()

    // 2. Pure unconfirmedPriorWrite renders neutral surface, Continue once + Decline ONLY.
    const pure = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-pure-unconfirmed',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Code Implementer',
            capability: 'write',
            turnWriteAccess: 'write',
            goal: 'Fix compile conflicts',
            status: 'awaiting_approval',
            approvalPrompt: {
              promptId: 'prompt-unconfirmed-1',
              unconfirmedPriorWrite: true,
            },
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    const pureBar = pure.container.querySelector(
      '[data-pact-delegation-bar="unconfirmed_prior_write"]',
    )
    expect(pureBar).not.toBeNull()
    expect(pureBar?.getAttribute('data-pact-delegation-unconfirmed-prior-write')).toBe('true')
    expect(pureBar?.getAttribute('data-pact-delegation-no-git-undo')).toBeNull()
    expect(pure.queryByRole('button', { name: /Allow @coder in session/i })).toBeNull()
    expect(pure.queryByRole('button', { name: /No limit in this session/i })).toBeNull()
    await act(async () => {
      fireEvent.click(pure.getByRole('button', { name: 'Continue once' }))
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith({
      delegationId: 'del-pure-unconfirmed',
      decision: 'allow_once',
      expectedPromptId: 'prompt-unconfirmed-1',
    })
    cleanup()
    onRespond.mockClear()

    // 3. Stacked limit_exceeded + unconfirmedPriorWrite locks out disable_limit_and_allow.
    const stackedLimit = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-limit-unconfirmed',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Code Implementer',
            capability: 'write',
            turnWriteAccess: 'write',
            goal: 'Finish tests',
            status: 'awaiting_approval',
            approvalPrompt: {
              promptId: 'prompt-limit-unconfirmed-2',
              baseKind: 'limit_exceeded',
              unconfirmedPriorWrite: true,
            },
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    expect(
      stackedLimit.container.querySelector('[data-pact-delegation-bar="limit_exceeded"]'),
    ).not.toBeNull()
    expect(stackedLimit.queryByRole('button', { name: 'No limit in this session' })).toBeNull()
    expect(stackedLimit.getByRole('button', { name: 'Continue once' })).toBeTruthy()
    await act(async () => {
      fireEvent.click(stackedLimit.getByRole('button', { name: 'Decline' }))
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith({
      delegationId: 'del-limit-unconfirmed',
      decision: 'decline',
      expectedPromptId: 'prompt-limit-unconfirmed-2',
    })
    cleanup()
    onRespond.mockClear()

    // 4. Stacked write_non_git + unconfirmedPriorWrite uses warning ochre + Allow once without Undo.
    const stackedNonGit = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-nongit-unconfirmed',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Code Implementer',
            capability: 'write',
            turnWriteAccess: 'write',
            goal: 'Patch config',
            status: 'awaiting_approval',
            approvalPrompt: {
              promptId: 'prompt-nongit-3',
              baseKind: 'write_non_git',
              noGitUndo: true,
              unconfirmedPriorWrite: true,
            },
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    const nonGitBar = stackedNonGit.container.querySelector(
      '[data-pact-delegation-bar="write_non_git"]',
    )
    expect(nonGitBar).not.toBeNull()
    expect(nonGitBar?.getAttribute('data-pact-delegation-no-git-undo')).toBe('true')
    expect(stackedNonGit.queryByRole('button', { name: /Allow @coder in session/i })).toBeNull()
    expect(stackedNonGit.getByRole('button', { name: 'Allow once without Undo' })).toBeTruthy()
    cleanup()

    // 5. Normal limit_exceeded without prior risk still allows disable_limit_and_allow.
    const normalLimit = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-limit-normal',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Code Implementer',
            capability: 'write',
            turnWriteAccess: 'write',
            goal: 'Seventh edit',
            status: 'awaiting_approval',
            approvalPrompt: {
              promptId: 'prompt-limit-4',
              baseKind: 'limit_exceeded',
            },
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    await act(async () => {
      fireEvent.click(normalLimit.getByRole('button', { name: 'No limit in this session' }))
      await Promise.resolve()
    })
    expect(onRespond).toHaveBeenCalledWith({
      delegationId: 'del-limit-normal',
      decision: 'disable_limit_and_allow',
      expectedPromptId: 'prompt-limit-4',
    })
    cleanup()

    // 6. zh-Hans locale renders localized unconfirmedPriorWrite headline and one-shot CTA.
    vi.stubGlobal('pact', {
      getLocaleSettings: async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      }),
      updateLocaleSettings: async () => ({ ok: true, value: undefined }),
      onLocaleChanged: () => () => undefined,
    })
    const zhView = render(
      <LocaleProvider>
        <DelegationProposalBar
          delegation={makeDelegation({
            id: 'del-zh-unconfirmed',
            targetRoleSlug: 'coder',
            targetRoleDisplayName: 'Code Implementer',
            capability: 'write',
            turnWriteAccess: 'write',
            goal: '修复编译冲突',
            status: 'awaiting_approval',
            approvalPrompt: {
              promptId: 'prompt-zh-5',
              unconfirmedPriorWrite: true,
            },
          })}
          onRespond={onRespond}
        />
      </LocaleProvider>,
    )
    expect(await zhView.findByText(/上一次编辑任务中断且状态未确认/)).toBeTruthy()
    expect(zhView.getByRole('button', { name: '仅允许本次' })).toBeTruthy()
    expect(zhView.queryByRole('button', { name: /本会话允许/ })).toBeNull()
  })

  it('decouples Lead busy state from active delegated read-only workers and preserves Lead Stop isolation', () => {
    const readonlyWorker = makeRun({
      id: 'run-worker-ro-1',
      status: 'running',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      delegationId: 'del-ro-1',
      fanoutBatchId: 'batch-ro-1',
    })
    const clarificationRun = makeRun({
      id: 'run-clarify-1',
      status: 'running',
      roleId: 'lead',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      delegationId: 'del-ro-1',
      fanoutBatchId: undefined,
    })
    const leadRun = makeRun({
      id: 'run-lead-active',
      status: 'running',
      roleId: 'lead',
      roleSlug: undefined,
      roleDisplayName: undefined,
      roleCapability: undefined,
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      delegationId: undefined,
      fanoutBatchId: undefined,
    })
    const writerWorker = makeRun({
      id: 'run-worker-write-1',
      status: 'running',
      roleId: 'role-coder',
      roleSlug: 'coder',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      delegationId: 'del-w-1',
      fanoutBatchId: undefined,
    })

    const baseSnapshot = {
      runs: [readonlyWorker, clarificationRun],
      delegations: [],
      nativeContexts: [],
    }

    // Read-only specialists and ephemeral clarification runs must NOT lock Lead's Composer.
    expect(resolveActiveConversationRun(baseSnapshot, readonlyWorker)).toBeUndefined()
    expect(hasActiveDelegatedReadOnlyWorkers(baseSnapshot)).toBe(true)

    // When Lead runs concurrently with read-only workers, Stop targets Lead only.
    const concurrentSnapshot = {
      runs: [readonlyWorker, leadRun],
      delegations: [],
      nativeContexts: [],
    }
    expect(resolveActiveConversationRun(concurrentSnapshot, readonlyWorker)?.id).toBe(
      'run-lead-active',
    )
    expect(hasActiveDelegatedReadOnlyWorkers(concurrentSnapshot)).toBe(true)

    // Delegated writable workers also keep Lead's Composer unlocked (writer-active read-only mode)
    // and expose individual Stop + standalone placeholder rows, whereas direct user @coder stays foreground.
    const writerSnapshot = {
      runs: [writerWorker],
      delegations: [],
      nativeContexts: [],
    }
    expect(resolveActiveConversationRun(writerSnapshot, writerWorker)).toBeUndefined()
    expect(hasActiveDelegatedReadOnlyWorkers(writerSnapshot)).toBe(false)
    expect(canStopSpecialistIndividually(writerWorker)).toBe(true)
    expect(needsStandaloneSpecialistPlaceholderRow(writerWorker, undefined)).toBe(true)

    const directWriterRun = makeRun({
      ...writerWorker,
      id: 'run-direct-write-1',
      delegationId: undefined,
    })
    expect(
      resolveActiveConversationRun({ runs: [directWriterRun], nativeContexts: [] }, directWriterRun)
        ?.id,
    ).toBe('run-direct-write-1')
    expect(canStopSpecialistIndividually(directWriterRun)).toBe(false)

    // Single non-fanout delegated read-only specialist exposes individual Stop & live placeholder row.
    const singleReadOnlyWorker = makeRun({
      id: 'run-single-ro-1',
      status: 'running',
      roleId: 'builtin:advisor',
      roleSlug: 'advisor',
      roleCapability: 'read_only',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      delegationId: 'del-single-ro-1',
      fanoutBatchId: undefined,
    })
    expect(canStopSpecialistIndividually(singleReadOnlyWorker)).toBe(true)
    expect(needsStandaloneSpecialistPlaceholderRow(singleReadOnlyWorker, undefined)).toBe(true)

    // Pre-text lead_cancelled single specialist keeps a visible placeholder row.
    const leadCancelledSingle = makeRun({
      ...singleReadOnlyWorker,
      id: 'run-single-cancelled',
      status: 'interrupted',
      failureKind: 'lead_cancelled',
    })
    expect(needsStandaloneSpecialistPlaceholderRow(leadCancelledSingle, undefined)).toBe(true)
  })

  it('renders localized Waiting to edit state with cancel_waiting_write action in PreStartDelegationRow and ParallelFanoutCard', async () => {
    const waitingDelegation = makeDelegation({
      id: 'del-wait-write-1',
      fanoutBatchId: undefined,
      targetRoleSlug: 'coder',
      targetRoleDisplayName: 'Coder',
      capability: 'write',
      turnWriteAccess: 'write',
      goal: 'Add jitter to OAuth token refresh',
      status: 'queued_on_turn',
      waitingForWriteLease: true,
    })
    const onCancelWaitingWrite = vi.fn<(delegationId: string) => Promise<boolean>>(async () => true)

    const enRow = render(
      <LocaleProvider>
        <PreStartDelegationRow
          delegation={waitingDelegation}
          onCancelWaitingWrite={onCancelWaitingWrite}
        />
      </LocaleProvider>,
    )
    expect(enRow.getByText('Waiting to edit')).toBeTruthy()
    await act(async () => {
      fireEvent.click(enRow.getByRole('button', { name: 'Cancel waiting @coder edit' }))
      await Promise.resolve()
    })
    expect(onCancelWaitingWrite).toHaveBeenCalledWith('del-wait-write-1')
    cleanup()

    const enFanout = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-wait-write"
          entries={[
            {
              delegation: { ...waitingDelegation, fanoutBatchId: 'batch-wait-write' },
              member: {
                delegationId: waitingDelegation.id,
                ordinal: 1,
                roleSlug: 'coder',
                roleId: waitingDelegation.targetRoleId,
                agentId: 'claude',
                status: 'queued_on_turn',
                goal: waitingDelegation.goal,
                canSkip: false,
                waitingForWriteLease: true,
              },
            },
          ]}
          onCancelWaitingWrite={onCancelWaitingWrite}
        />
      </LocaleProvider>,
    )
    expect(enFanout.getByText('Waiting to edit')).toBeTruthy()
    expect(enFanout.getByText('Waiting for current file edits to finish…')).toBeTruthy()
    cleanup()

    vi.stubGlobal('pact', {
      getLocaleSettings: async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      }),
      updateLocaleSettings: async () => ({ ok: true, value: undefined }),
      onLocaleChanged: () => () => undefined,
    })
    const zhRow = render(
      <LocaleProvider>
        <PreStartDelegationRow
          delegation={waitingDelegation}
          onCancelWaitingWrite={onCancelWaitingWrite}
        />
      </LocaleProvider>,
    )
    expect(await zhRow.findByText('等待写入')).toBeTruthy()
    expect(zhRow.getByRole('button', { name: '取消等待中的 @coder 修改' })).toBeTruthy()
    cleanup()

    // B8a defense-in-depth: SpecialistDetailPanel must never show ReadOnlyRepoChangedStrip for writable roles.
    const writableRun = makeRun({
      id: 'run-write-cancelled',
      roleId: 'role-coder',
      roleSlug: 'coder',
      roleCapability: 'write',
      rolePersistence: 'persistent',
      turnWriteAccess: 'write',
      status: 'interrupted',
      failureKind: 'lead_cancelled',
    })
    const writableDelegation = makeDelegation({
      id: 'del-write-cancelled',
      targetRoleId: 'role-coder',
      targetRoleSlug: 'coder',
      targetRoleDisplayName: 'Coder',
      capability: 'write',
      turnWriteAccess: 'write',
      status: 'cancelled',
      repoModifiedPaths: ['src/auth.ts'],
      repoModifiedCount: 1,
    })
    const detail = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={writableRun}
          delegation={writableDelegation}
          activities={[]}
          onOpenProjectFile={() => undefined}
          onClose={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(detail.container.querySelector('[data-pact-readonly-dirty-strip]')).toBeNull()
  })

  it('renders localized lead_cancelled status in ParallelFanoutCard and PreStartDelegationRow', async () => {
    const cancelledDelegation = makeDelegation({
      id: 'del-lead-cancelled',
      targetRoleSlug: 'security',
      targetRoleDisplayName: 'Security',
      goal: 'Audit legacy XML parser',
      status: 'cancelled',
      declineCode: 'lead_cancelled',
      declineReason: 'Scope narrowed to OAuth refresh',
      cancelledBy: 'lead',
      cancelReason: 'Scope narrowed to OAuth refresh',
    })
    const entries: ParallelFanoutEntry[] = [
      {
        delegation: cancelledDelegation,
        member: {
          delegationId: cancelledDelegation.id,
          ordinal: 1,
          roleSlug: 'security',
          roleId: cancelledDelegation.targetRoleId,
          agentId: 'claude',
          status: 'cancelled',
          goal: cancelledDelegation.goal,
          canSkip: false,
          cancelledBy: 'lead',
          cancelReason: 'Scope narrowed to OAuth refresh',
          terminationReason: 'lead_cancelled',
        },
      },
    ]

    const enCard = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-cancelled" entries={entries} />
      </LocaleProvider>,
    )
    fireEvent.click(enCard.getByRole('button', { name: 'Details' }))
    expect(enCard.getByText('Cancelled by Lead · Scope narrowed to OAuth refresh')).toBeTruthy()
    cleanup()

    const enPreStart = render(
      <LocaleProvider>
        <PreStartDelegationRow delegation={cancelledDelegation} />
      </LocaleProvider>,
    )
    fireEvent.click(enPreStart.getByRole('button'))
    expect(enPreStart.getByText('Cancelled by Lead · Scope narrowed to OAuth refresh')).toBeTruthy()
    cleanup()

    vi.stubGlobal('pact', {
      getLocaleSettings: async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      }),
      updateLocaleSettings: async () => ({ ok: true, value: undefined }),
      onLocaleChanged: () => () => undefined,
    })
    const zhCard = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-cancelled-zh" entries={entries} />
      </LocaleProvider>,
    )
    fireEvent.click(await zhCard.findByRole('button', { name: '展开明细' }))
    expect(
      await zhCard.findByText('主 Agent 已取消 · Scope narrowed to OAuth refresh'),
    ).toBeTruthy()
  })

  it('renders subtle 1-line incrementalTriage footer, triage_redundant reason, and excludes incremental_triage runs from foreground busy state', async () => {
    const triageRun = makeRun({
      id: 'run-triage-1',
      roleId: 'lead',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      runPurpose: 'incremental_triage',
      status: 'running',
      delegationId: undefined,
      fanoutBatchId: undefined,
    })
    expect(
      resolveActiveConversationRun({ runs: [triageRun], nativeContexts: [] }, triageRun),
    ).toBeUndefined()
    expect(needsStandaloneSpecialistPlaceholderRow(triageRun, undefined)).toBe(false)

    const redundantDelegation = makeDelegation({
      id: 'del-redundant-1',
      targetRoleSlug: 'docs',
      targetRoleDisplayName: 'Docs',
      goal: 'Duplicate auth check',
      status: 'cancelled',
      declineCode: 'triage_redundant',
      declineReason: 'triage_redundant',
    })
    const entries: ParallelFanoutEntry[] = [
      {
        delegation: redundantDelegation,
        member: {
          delegationId: redundantDelegation.id,
          ordinal: 1,
          roleSlug: 'docs',
          roleId: redundantDelegation.targetRoleId,
          agentId: 'claude',
          status: 'cancelled',
          goal: redundantDelegation.goal,
          canSkip: false,
          terminationReason: 'triage_redundant',
        },
      },
      {
        run: makeRun({ id: 'run-done-m5', roleSlug: 'advisor', status: 'completed' }),
      },
      {
        run: makeRun({ id: 'run-active-m5-1', roleSlug: 'perf', status: 'running' }),
      },
      {
        run: makeRun({ id: 'run-active-m5-2', roleSlug: 'security', status: 'running' }),
      },
    ]

    const enWaiting = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-m5"
          entries={entries}
          incrementalTriage={{
            phase: 'waiting',
            arrivedCount: 2,
            totalCount: 4,
            summary: 'Cache metrics look healthy',
          }}
        />
      </LocaleProvider>,
    )
    expect(enWaiting.getByText('Reviewed 2/4 — Cache metrics look healthy')).toBeTruthy()
    expect(enWaiting.getByText('Cancelled as redundant')).toBeTruthy()
    cleanup()

    const enEscalated = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-m5-esc"
          entries={entries}
          incrementalTriage={{
            phase: 'escalated',
            arrivedCount: 2,
            totalCount: 4,
            summary: 'Auth bypass found',
          }}
        />
      </LocaleProvider>,
    )
    expect(enEscalated.getByText('Early finding (2/4) — Auth bypass found')).toBeTruthy()
    cleanup()

    const enPreStart = render(
      <LocaleProvider>
        <PreStartDelegationRow delegation={redundantDelegation} />
      </LocaleProvider>,
    )
    fireEvent.click(enPreStart.getByRole('button'))
    expect(enPreStart.getByText('Cancelled as redundant')).toBeTruthy()
    cleanup()

    vi.stubGlobal('pact', {
      getLocaleSettings: async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: { locale: 'zh-Hans', systemLocale: 'zh-Hans', direction: 'ltr', revision: 1 },
        },
      }),
      updateLocaleSettings: async () => ({ ok: true, value: undefined }),
      onLocaleChanged: () => () => undefined,
    })
    const zhAnalyzing = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-m5-zh"
          entries={entries}
          incrementalTriage={{ phase: 'analyzing', arrivedCount: 1, totalCount: 3 }}
        />
      </LocaleProvider>,
    )
    expect(await zhAnalyzing.findByText('正在增量分析已返回的 1/3 份结果…')).toBeTruthy()
  })

  it('renders M6 Option A settled counter, 5-color progress bar, conclusionPreview, early-delivered footer, SpecialistDetailPanel reason strip, and pre-first-char crash placeholder retention', () => {
    const partialDel = makeDelegation({
      id: 'del-m6-partial',
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage',
      goal: 'Audit 16 modules',
      status: 'completed',
      outcomeKind: 'partial',
      outcomeReason: 'Checked 12/16 modules before budget limit',
    })
    const failedDel = makeDelegation({
      id: 'del-m6-failed',
      targetRoleSlug: 'security',
      targetRoleDisplayName: 'Security',
      goal: 'Inspect sandbox',
      status: 'failed',
      declineCode: 'quota_or_rate_limit',
      declineReason: 'HTTP 429 rate_limit_exceeded',
    })
    const entries: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-m6-done', roleSlug: 'advisor', status: 'completed' }),
        message: {
          id: 'msg-m6-done',
          sessionId: 'sess-1',
          runId: 'run-m6-done',
          role: 'assistant',
          content: "I'll start by reading files...\n\nFinal verdict.",
          contentRevision: 1,
          state: 'complete',
          sequence: 1,
          createdAt: '2026-06-01T12:00:00.000Z',
          updatedAt: '2026-06-01T12:00:01.000Z',
        },
        member: {
          delegationId: 'del-m6-done',
          ordinal: 1,
          roleSlug: 'advisor',
          agentId: 'claude',
          status: 'completed',
          goal: 'Review auth flow',
          specialistRunId: 'run-m6-done',
          outcomeKind: 'done',
          conclusionPreview: 'Verdict: auth flow is safe to ship.',
          canSkip: false,
        },
      },
      {
        run: makeRun({ id: 'run-m6-partial', roleSlug: 'triage', status: 'completed' }),
        delegation: partialDel,
        member: {
          delegationId: partialDel.id,
          ordinal: 2,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'completed',
          goal: partialDel.goal,
          specialistRunId: 'run-m6-partial',
          outcomeKind: 'partial',
          outcomeReason: partialDel.outcomeReason,
          canSkip: false,
        },
      },
      {
        run: makeRun({
          id: 'run-m6-failed',
          roleSlug: 'security',
          status: 'failed',
          failureKind: 'quota_or_rate_limit',
          failureMessage: 'HTTP 429 rate_limit_exceeded',
        }),
        delegation: failedDel,
      },
      {
        run: makeRun({
          id: 'run-m6-stopped',
          roleSlug: 'docs',
          status: 'interrupted',
          failureKind: 'user_stopped',
        }),
        delegation: makeDelegation({
          id: 'del-m6-stopped',
          status: 'cancelled',
          declineCode: 'user_stopped_specialist',
        }),
      },
      {
        run: makeRun({ id: 'run-m6-running', roleSlug: 'perf', status: 'running' }),
      },
    ]

    const cardView = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-m6" entries={entries} acceptedCount={1} />
      </LocaleProvider>,
    )
    expect(cardView.container.querySelector('[data-pact-fanout-counter]')?.textContent).toBe('4/5')
    expect(cardView.container.querySelector('[data-pact-fanout-segment="done"]')).not.toBeNull()
    expect(cardView.container.querySelector('[data-pact-fanout-segment="running"]')).not.toBeNull()
    expect(cardView.container.querySelector('[data-pact-fanout-segment="warning"]')).not.toBeNull()
    expect(cardView.container.querySelector('[data-pact-fanout-segment="failed"]')).not.toBeNull()
    expect(cardView.container.querySelector('[data-pact-fanout-segment="neutral"]')).not.toBeNull()
    expect(cardView.getByText('Verdict: auth flow is safe to ship.')).toBeTruthy()
    expect(cardView.getByText('Checked 12/16 modules before budget limit')).toBeTruthy()
    expect(cardView.getByText('Agent usage limit or rate limit reached.')).toBeTruthy()
    expect(cardView.getByText('Sent 1/5 results to Lead. 1 still running.')).toBeTruthy()
    cleanup()

    // SpecialistDetailPanel: failed empty-body run shows full-status badge, compact reason strip + diagnostic detail, and accurate empty-findings copy.
    const failedRun = makeRun({
      id: 'run-m6-failed-panel',
      roleSlug: 'security',
      status: 'failed',
      failureKind: 'quota_or_rate_limit',
      failureMessage: 'HTTP 429 rate_limit_exceeded',
      delegationId: failedDel.id,
    })
    const panelView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={failedRun}
          delegation={failedDel}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(
      panelView.container.querySelector('[data-pact-specialist-outcome="failed"]'),
    ).not.toBeNull()
    const strip = panelView.container.querySelector('[data-pact-specialist-reason-strip="failed"]')
    expect(strip?.textContent).toContain('Agent usage limit or rate limit reached.')
    expect(strip?.textContent).toContain('HTTP 429 rate_limit_exceeded')
    expect(
      panelView.container.querySelector('[data-pact-specialist-empty-findings]')?.textContent,
    ).toContain('ended before producing findings')
    cleanup()

    // Pre-first-char crash placeholder retention: failed/interrupted delegated worker stays visible while incremental_triage stays hidden.
    expect(needsStandaloneSpecialistPlaceholderRow(failedRun, failedDel)).toBe(true)
    expect(
      needsStandaloneSpecialistPlaceholderRow(
        makeRun({
          id: 'run-m6-stopped-single',
          roleSlug: 'perf',
          status: 'interrupted',
          failureKind: 'user_stopped',
          delegationId: 'del-m6-single-stop',
        }),
        undefined,
      ),
    ).toBe(true)

    // B1 parity: direct multi-@role lead_cancelled + execution_stopped classify identically in ParallelFanoutCard & SpecialistDetailPanel.
    const directCancelledRun = makeRun({
      id: 'run-b1-lead-cancel',
      roleSlug: 'docs',
      status: 'interrupted',
      failureKind: 'lead_cancelled',
    })
    const execStoppedDel = makeDelegation({
      id: 'del-b1-exec-stop',
      status: 'cancelled',
      declineCode: 'execution_stopped',
    })
    const parityView = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-b1-parity"
          entries={[{ run: directCancelledRun }, { delegation: execStoppedDel }]}
        />
      </LocaleProvider>,
    )
    fireEvent.click(parityView.getByRole('button', { name: 'Details' }))
    expect(parityView.container.querySelector('[data-pact-fanout-segment="failed"]')).toBeNull()
    expect(
      parityView.container.querySelector('[data-pact-fanout-segment="neutral"]'),
    ).not.toBeNull()
    expect(parityView.getByText('Cancelled')).toBeTruthy()
    expect(parityView.getByText('Stopped')).toBeTruthy()
    cleanup()

    // A2 fallback: SpecialistDetailPanel resolves partial/cancelReason from FanoutMemberProjection when delegation summary is absent.
    const memberFallbackView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={makeRun({ id: 'run-a2-panel', roleSlug: 'triage', status: 'completed' })}
          member={{
            delegationId: 'del-a2-member',
            ordinal: 1,
            roleSlug: 'triage',
            agentId: 'claude',
            status: 'completed',
            specialistRunId: 'run-a2-panel',
            outcomeKind: 'partial',
            outcomeReason: 'Member-only partial reason',
            canSkip: false,
          }}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(
      memberFallbackView.container.querySelector('[data-pact-specialist-outcome="partial"]'),
    ).not.toBeNull()
    expect(
      memberFallbackView.container.querySelector('[data-pact-specialist-reason-strip="partial"]')
        ?.textContent,
    ).toContain('Member-only partial reason')
    cleanup()

    // S3-CR1-F2: Hydrating/pending report shows loading or retry state, never false zero-output copy.
    const loadingFindingsView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={makeRun({
            id: 'run-hydrating-report',
            roleSlug: 'advisor',
            status: 'completed',
            responseMessageId: 'msg-pending-report',
          })}
          reportHydrationPending
          activitiesLoading
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(
      loadingFindingsView.container.querySelector('[data-pact-specialist-loading-findings]'),
    ).not.toBeNull()
    expect(
      loadingFindingsView.container.querySelector('[data-pact-specialist-empty-findings]'),
    ).toBeNull()
    cleanup()

    const onRetryReport = vi.fn<() => void>()
    const errorFindingsView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={makeRun({
            id: 'run-error-report',
            roleSlug: 'advisor',
            status: 'completed',
            responseMessageId: 'msg-error-report',
          })}
          reportHydrationPending
          activityError="Transient read error"
          onRetryReport={onRetryReport}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(
      errorFindingsView.container.querySelector('[data-pact-specialist-empty-findings]'),
    ).toBeNull()
    const retryButtons = errorFindingsView.getAllByRole('button', { name: 'Try again' })
    fireEvent.click(retryButtons[retryButtons.length - 1]!)
    expect(onRetryReport).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it('loads full untruncated Silent Lead Q&A lazily on expand in ParallelFanoutCard with zero IPC while collapsed (R04)', async () => {
    const fullQuestion =
      '我没有命令行，读不到四个构建的 trace。请指派能执行命令的角色把 trace 下载解压后重派，或确认先交回初判清单？'
    const fullAnswer =
      '不接受用替代证据定论：E2E 失败必须看实际 trace 才能区分产品回归与环境问题。请先交回初判与精确下载路径清单，我会安排下载后再重派。'
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'delegation-clarification',
        sessionId: 'sess-1',
        delegationId: 'del-silent-full',
        clarification: {
          status: 'answered',
          question: fullQuestion,
          answer: fullAnswer,
          resolvedBy: 'lead',
        },
      },
    }))
    vi.stubGlobal('pact', { getConversation })

    const entries: ParallelFanoutEntry[] = [
      {
        run: makeRun({ id: 'run-triage-2', roleSlug: 'triage', status: 'completed' }),
        delegation: makeDelegation({
          id: 'del-silent-full',
          targetRoleSlug: 'triage',
          status: 'completed',
          outcomeKind: 'partial',
          clarification: {
            status: 'answered',
            question: '我没有命令行，读不到四个构建的 trace…',
            answer: '不接受用替代证据定论：E2E 失败…',
            resolvedBy: 'lead',
          },
        }),
      },
    ]

    const { container } = render(
      <LocaleProvider>
        <ParallelFanoutCard batchId="batch-silent-full" entries={entries} />
      </LocaleProvider>,
    )

    // R04: Collapsed Silent Lead Q&A must NOT trigger any IPC.
    expect(getConversation).not.toHaveBeenCalled()

    const qaToggle = container.querySelector<HTMLButtonElement>(
      '[data-pact-fanout-silent-qa-toggle]',
    )
    expect(qaToggle).not.toBeNull()
    await act(async () => {
      fireEvent.click(qaToggle!)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(getConversation).toHaveBeenCalledTimes(1)
    expect(getConversation).toHaveBeenCalledWith({
      scope: 'delegation-clarification',
      sessionId: 'sess-1',
      delegationId: 'del-silent-full',
      includeResolved: true,
    })
    expect(container.textContent).toContain(fullQuestion)
    expect(container.textContent).toContain(fullAnswer)

    // Collapsing and re-expanding with the same status reuses cached full clarification (zero redundant IPC).
    await act(async () => {
      fireEvent.click(qaToggle!)
      fireEvent.click(qaToggle!)
      await Promise.resolve()
    })
    expect(getConversation).toHaveBeenCalledTimes(1)
    cleanup()
  })

  it('renders chronological full clarification history in SpecialistDetailPanel, guards row-switch races, transitions pending_lead -> answered, and keeps footer bound to current run (R04, R05, R07)', async () => {
    const now = '2026-12-24T04:05:00.000Z'
    const fullQuestion1 = '没有命令行读不到 trace，是否先交回初判清单？'
    const fullAnswer1 =
      '不接受替代证据定论：请先交回 15 个 case 的初判与待下载清单，我会安排下载后重派。'
    const fullQuestion2 = '请选择处理方案 A 或 B？'
    const fullAnswer2 = '选 A。请直接结束本轮并返回本地压缩包与缺失构建号清单。'

    let resolveDel1!: (value: Awaited<ReturnType<DesktopBridge['getConversation']>>) => void
    const del1Promise = new Promise<Awaited<ReturnType<DesktopBridge['getConversation']>>>(
      (resolve) => {
        resolveDel1 = resolve
      },
    )

    const getConversation = vi.fn<DesktopBridge['getConversation']>(async (input) => {
      if (input.scope === 'delegation-clarification' && input.delegationId === 'del-race-1') {
        return await del1Promise
      }
      if (input.scope === 'delegation-clarification' && input.delegationId === 'del-race-2') {
        return {
          ok: true,
          value: {
            scope: 'delegation-clarification',
            sessionId: 'sess-1',
            delegationId: 'del-race-2',
            clarification: {
              status: 'answered',
              question: fullQuestion2,
              answer: fullAnswer2,
              resolvedBy: 'lead',
            },
            priorSpecialistRunIds: ['run-prior-2'],
          },
        }
      }
      if (input.scope === 'activities' && input.runId === 'run-prior-2') {
        return {
          ok: true,
          value: {
            scope: 'activities',
            sessionId: 'sess-1',
            observation: { incarnation: '00000000-0000-4000-8000-000000000001', sequence: 1 },
            runId: 'run-prior-2',
            segmentOrdinal: 0,
            run: makeRun({
              id: 'run-prior-2',
              roleSlug: 'triage',
              status: 'completed',
              usage: { durationMs: 245_000 },
            }),
            responseMessage: {
              kind: 'complete',
              message: {
                id: 'msg-prior-2',
                sessionId: 'sess-1',
                runId: 'run-prior-2',
                role: 'assistant',
                agentId: 'claude',
                content:
                  'Run 1 preliminary findings before asking Lead.\n<pact_needs_lead>{"question":"ignored"}</pact_needs_lead>',
                contentRevision: 1,
                state: 'complete',
                sequence: 1,
                createdAt: now,
                updatedAt: now,
              },
              workLogSummary: {
                segmentOrdinal: 0,
                toolSteps: 1,
                failedSteps: 0,
                interruptedSteps: 0,
                hasThinking: false,
                startedAt: '2026-12-24T04:00:00.000Z',
                endedAt: '2026-12-24T04:04:05.000Z',
              },
              hasComments: false,
            },
            activities: [
              {
                kind: 'complete',
                activity: {
                  id: 'act-prior-2',
                  sessionId: 'sess-1',
                  runId: 'run-prior-2',
                  agentId: 'claude',
                  nativeId: 'n-1',
                  kind: 'tool',
                  toolName: 'read_file',
                  title: 'Read continuous-summary.json',
                  detail: 'Read continuous-summary.json',
                  detailRevision: 1,
                  status: 'completed',
                  segmentOrdinal: 0,
                  sequence: 1,
                  createdAt: '2026-12-24T04:00:00.000Z',
                  updatedAt: '2026-12-24T04:04:05.000Z',
                },
              },
              {
                kind: 'oversized',
                activity: {
                  id: 'act-prior-oversized',
                  sessionId: 'sess-1',
                  runId: 'run-prior-2',
                  agentId: 'claude',
                  nativeId: 'n-2',
                  kind: 'tool',
                  toolName: 'bash',
                  title: 'Inspect build log',
                  detailRevision: 1,
                  status: 'completed',
                  segmentOrdinal: 0,
                  sequence: 2,
                  createdAt: '2026-12-24T04:01:00.000Z',
                  updatedAt: '2026-12-24T04:04:05.000Z',
                },
                detailBytes: 48_000,
                preview: 'Oversized prior trace preview line...',
                previewChars: 37,
              },
            ],
            truncated: false,
          },
        }
      }
      if (input.scope === 'delegation-clarification' && input.delegationId === 'del-live') {
        return {
          ok: true,
          value: {
            scope: 'delegation-clarification',
            sessionId: 'sess-1',
            delegationId: 'del-live',
            clarification: {
              status: 'answered',
              question: fullQuestion1,
              answer: fullAnswer1,
              resolvedBy: 'lead',
            },
            priorSpecialistRunIds: [],
          },
        }
      }
      throw new Error(`Unexpected getConversation call: ${JSON.stringify(input)}`)
    })
    vi.stubGlobal('pact', { getConversation })

    // 1. R04: Ordinary specialist with NO clarification issues ZERO delegation-clarification calls.
    const ordinaryRun = makeRun({ id: 'run-plain', roleSlug: 'aide', status: 'completed' })
    const ordinaryView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={ordinaryRun}
          delegation={makeDelegation({
            id: 'del-plain',
            targetRoleSlug: 'aide',
            status: 'completed',
          })}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(getConversation).not.toHaveBeenCalled()
    expect(
      ordinaryView.container.querySelector('[data-pact-specialist-clarification-thread]'),
    ).toBeNull()
    cleanup()

    // 2. R05 + R07: Start slow request on row 1, switch to row 2 (member-only historical fallback!),
    //    then resolve row 1 late -> row 2 MUST show its own prior attempt + full Lead reply + Run 2 findings,
    //    NEVER leaking row 1, and Follow-up MUST stay bound to current run (run-curr-2).
    const onLoadMoreActivityBody = vi.fn<() => void>()
    const onFollowUp = vi.fn<(run: AgentRun) => void>()
    const run1 = makeRun({
      id: 'run-curr-1',
      delegationId: 'del-race-1',
      roleSlug: 'triage',
      status: 'completed',
      resumable: true,
    })
    const run2 = makeRun({
      id: 'run-curr-2',
      delegationId: 'del-race-2',
      roleSlug: 'triage',
      status: 'completed',
      resumable: true,
    })
    const msg2: ConversationMessage = {
      id: 'msg-curr-2',
      sessionId: 'sess-1',
      runId: 'run-curr-2',
      role: 'assistant',
      agentId: 'claude',
      content: 'Run 2 post-reply response.',
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: now,
      updatedAt: now,
    }

    const raceView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={run1}
          delegation={makeDelegation({
            id: 'del-race-1',
            targetRoleSlug: 'triage',
            specialistRunId: 'run-curr-1',
            status: 'completed',
            clarification: {
              status: 'answered',
              question: 'clipped q1…',
              answer: 'clipped a1…',
              resolvedBy: 'lead',
            },
          })}
          activities={[]}
          onFollowUpSpecialistRun={onFollowUp}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )

    // Switch immediately to row 2 with member-only clarificationStatus (no delegation summary in memory).
    await act(async () => {
      raceView.rerender(
        <LocaleProvider>
          <SpecialistDetailPanel
            run={run2}
            message={msg2}
            member={{
              delegationId: 'del-race-2',
              ordinal: 2,
              roleSlug: 'triage',
              agentId: 'claude',
              status: 'completed',
              specialistRunId: 'run-curr-2',
              canSkip: false,
              clarificationStatus: 'answered',
            }}
            activities={[]}
            onLoadMoreActivityBody={onLoadMoreActivityBody}
            onFollowUpSpecialistRun={onFollowUp}
            onClose={() => undefined}
            onOpenProjectFile={() => undefined}
          />
        </LocaleProvider>,
      )
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Resolve stale row 1 request AFTER row 2 settled.
    await act(async () => {
      resolveDel1({
        ok: true,
        value: {
          scope: 'delegation-clarification',
          sessionId: 'sess-1',
          delegationId: 'del-race-1',
          clarification: {
            status: 'answered',
            question: fullQuestion1,
            answer: fullAnswer1,
            resolvedBy: 'lead',
          },
          priorSpecialistRunIds: [],
        },
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(raceView.container.textContent).toContain(
      'Run 1 preliminary findings before asking Lead.',
    )
    expect(raceView.container.textContent).not.toContain('<pact_needs_lead')
    expect(raceView.container.textContent).toContain(fullQuestion2)
    expect(raceView.container.textContent).toContain(fullAnswer2)
    expect(raceView.container.textContent).toContain('Run 2 post-reply response.')
    expect(raceView.container.textContent).not.toContain(fullAnswer1)

    // Prior attempt activity list expands on demand to show Run #1's tool steps + oversized preview/Load more (F3).
    const priorToggle = raceView.container.querySelector<HTMLButtonElement>(
      '[data-pact-specialist-prior-attempt="run-prior-2"] button',
    )
    expect(priorToggle).not.toBeNull()
    fireEvent.click(priorToggle!)
    expect(raceView.container.textContent).toContain('Read continuous-summary.json')
    expect(raceView.container.textContent).toContain('Oversized prior trace preview line...')
    const loadMoreBtn = raceView.getByRole('button', { name: /Load more/i })
    fireEvent.click(loadMoreBtn)
    expect(onLoadMoreActivityBody).toHaveBeenCalledTimes(1)

    // R07: Follow-up footer binds strictly to current run (run-curr-2), never prior run-prior-2.
    const followUpBtn = raceView.container.querySelector<HTMLButtonElement>(
      '[data-pact-specialist-follow-up="run-curr-2"]',
    )
    expect(followUpBtn).not.toBeNull()
    fireEvent.click(followUpBtn!)
    expect(onFollowUp).toHaveBeenCalledWith(run2)
    cleanup()

    // 3. R05: Live transition pending_lead -> answered refetches and updates full Lead reply.
    const liveRun = makeRun({
      id: 'run-live-1',
      delegationId: 'del-live',
      roleSlug: 'triage',
      status: 'completed',
    })
    const liveView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={liveRun}
          delegation={makeDelegation({
            id: 'del-live',
            targetRoleSlug: 'triage',
            specialistRunId: 'run-live-1',
            status: 'running',
            clarification: { status: 'pending_lead', question: 'clipped…' },
          })}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      liveView.rerender(
        <LocaleProvider>
          <SpecialistDetailPanel
            run={{ ...liveRun, id: 'run-live-2' }}
            delegation={makeDelegation({
              id: 'del-live',
              targetRoleSlug: 'triage',
              specialistRunId: 'run-live-2',
              status: 'completed',
              clarification: {
                status: 'answered',
                question: 'clipped…',
                answer: 'clipped answer…',
                resolvedBy: 'lead',
              },
            })}
            activities={[]}
            onClose={() => undefined}
            onOpenProjectFile={() => undefined}
          />
        </LocaleProvider>,
      )
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(
      liveView.container.querySelector('[data-pact-specialist-clarification-answer]')?.textContent,
    ).toBe(fullAnswer1)
    cleanup()
  })

  it('guards F1 (approved pre-Run-#2 chronology & auto-advance on Run #2), F4a (navigation waits for prior attempts), and F4b (terminal stale pending_lead suppressed)', async () => {
    const now = '2026-12-24T04:10:00.000Z'

    // 1. F1a: Staying on Run #1 during status='approved' (specialistRunId=null, clarification answered)
    //    keeps Run #1 prose ABOVE question, shows queued notice BELOW reply (no duplicate prose),
    //    shows Queued header badge (not Done), and hides Follow-up even with member-only projection.
    const preRun1 = makeRun({
      id: 'run-pre-1',
      delegationId: 'del-gap',
      roleSlug: 'triage',
      status: 'completed',
      resumable: true,
    })
    const preMsg1: ConversationMessage = {
      id: 'msg-pre-1',
      sessionId: 'sess-1',
      runId: 'run-pre-1',
      role: 'assistant',
      agentId: 'claude',
      content:
        'Run 1 initial check before asking.\n<pact_needs_lead>{"question":"Q"}</pact_needs_lead>',
      contentRevision: 1,
      state: 'complete',
      sequence: 1,
      createdAt: now,
      updatedAt: now,
    }
    vi.stubGlobal('pact', {
      getConversation: vi.fn<DesktopBridge['getConversation']>(async () => ({
        ok: true,
        value: {
          scope: 'delegation-clarification',
          sessionId: 'sess-1',
          delegationId: 'del-gap',
          clarification: {
            status: 'answered',
            question: 'Full question from Run 1',
            answer: 'Lead silent answer while Run 2 is queued',
            resolvedBy: 'lead',
          },
          priorSpecialistRunIds: ['run-pre-1'],
        },
      })),
    })

    const gapView = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={preRun1}
          message={preMsg1}
          member={{
            delegationId: 'del-gap',
            ordinal: 1,
            roleSlug: 'triage',
            agentId: 'claude',
            status: 'approved',
            canSkip: false,
            clarificationStatus: 'answered',
          }}
          activities={[]}
          onFollowUpSpecialistRun={vi.fn<() => void>()}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const gapText = gapView.container.textContent ?? ''
    expect(gapText.indexOf('Run 1 initial check before asking.')).toBeGreaterThan(-1)
    expect(gapText.indexOf('Full question from Run 1')).toBeGreaterThan(
      gapText.indexOf('Run 1 initial check before asking.'),
    )
    expect(gapText.indexOf('Lead silent answer while Run 2 is queued')).toBeGreaterThan(
      gapText.indexOf('Full question from Run 1'),
    )
    expect(
      gapView.container.querySelector('[data-pact-specialist-clarification-requeued]'),
    ).not.toBeNull()
    expect(
      gapView.container.querySelector('[data-pact-specialist-outcome="queued"]'),
    ).not.toBeNull()
    expect(gapView.container.querySelector('[data-pact-specialist-follow-up]')).toBeNull()
    cleanup()

    // 2. F1b: useInspectedSpecialistState advances from run1Id to run2Id on the same delegationId
    //    and survives run1Id eviction from conversation.runs.
    const observedRunIds: (string | undefined)[] = []
    function HookHarness({ conversation }: { readonly conversation: ConversationViewProjection }) {
      const state = useInspectedSpecialistState(
        'sess-1',
        { sessionId: 'sess-1', runId: 'run-pre-1' },
        conversation,
        { window: undefined },
      )
      observedRunIds.push(state.run?.id)
      return <div data-observed-run={state.run?.id ?? 'none'} />
    }
    const baseConv: ConversationViewProjection = {
      sessionId: 'sess-1',
      session: {
        id: 'sess-1',
        title: 'Test session',
        titleSource: 'user',
        status: 'discussing',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: now,
      },
      observation: { incarnation: 'inc-1', sequence: 1 },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [preRun1],
      nativeContexts: [],
      delegations: [
        makeDelegation({
          id: 'del-gap',
          specialistRunId: 'run-pre-1',
          status: 'running',
        }),
      ],
      fanoutBatches: [],
    }
    const hookView = render(<HookHarness conversation={baseConv} />)
    expect(hookView.container.querySelector('[data-observed-run="run-pre-1"]')).not.toBeNull()

    const runPost2 = makeRun({
      id: 'run-post-2',
      delegationId: 'del-gap',
      roleSlug: 'triage',
      status: 'running',
    })
    // Run #1 evicted, Run #2 active on the same delegationId -> hook advances smoothly to run-post-2!
    hookView.rerender(
      <HookHarness
        conversation={{
          ...baseConv,
          runs: [runPost2],
          delegations: [
            makeDelegation({
              id: 'del-gap',
              specialistRunId: 'run-post-2',
              status: 'running',
            }),
          ],
        }}
      />,
    )
    expect(hookView.container.querySelector('[data-observed-run="run-post-2"]')).not.toBeNull()
    expect(observedRunIds.at(-1)).toBe('run-post-2')
    cleanup()

    // 3. F4a: Navigation waits until clarification + prior attempts finish hydrating before applying.
    let resolveNavClar!: (value: Awaited<ReturnType<DesktopBridge['getConversation']>>) => void
    const navClarPromise = new Promise<Awaited<ReturnType<DesktopBridge['getConversation']>>>(
      (resolve) => {
        resolveNavClar = resolve
      },
    )
    vi.stubGlobal('pact', {
      getConversation: vi.fn<DesktopBridge['getConversation']>(async () => await navClarPromise),
    })
    const onNavigationApplied = vi.fn<() => void>()
    const scrollIntoViewSpy = vi.fn<() => void>()
    const originalScrollIntoViewDesc = Object.getOwnPropertyDescriptor(
      Element.prototype,
      'scrollIntoView',
    )
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoViewSpy,
    })
    const rafOriginal = window.requestAnimationFrame
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }
    try {
      const navRun = makeRun({ id: 'run-nav-2', delegationId: 'del-nav', status: 'completed' })
      const navMsg: ConversationMessage = {
        id: 'msg-nav-2',
        sessionId: 'sess-1',
        runId: 'run-nav-2',
        role: 'assistant',
        agentId: 'claude',
        content: 'Final findings target quote.',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt: now,
        updatedAt: now,
      }
      render(
        <LocaleProvider>
          <SpecialistDetailPanel
            run={navRun}
            message={navMsg}
            delegation={makeDelegation({
              id: 'del-nav',
              specialistRunId: 'run-nav-2',
              status: 'completed',
              clarification: {
                status: 'answered',
                question: 'Q',
                answer: 'A',
                resolvedBy: 'lead',
              },
            })}
            navigation={{ messageId: 'msg-nav-2', startOffset: 0, endOffset: 0 }}
            onNavigationApplied={onNavigationApplied}
            activities={[]}
            onClose={() => undefined}
            onOpenProjectFile={() => undefined}
          />
        </LocaleProvider>,
      )
      await act(async () => {
        await Promise.resolve()
      })
      // Must NOT consume navigation before clarification hydration settles.
      expect(onNavigationApplied).not.toHaveBeenCalled()
      await act(async () => {
        resolveNavClar({
          ok: true,
          value: {
            scope: 'delegation-clarification',
            sessionId: 'sess-1',
            delegationId: 'del-nav',
            clarification: {
              status: 'answered',
              question: 'Q full',
              answer: 'A full',
              resolvedBy: 'lead',
            },
            priorSpecialistRunIds: [],
          },
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(onNavigationApplied).toHaveBeenCalledTimes(1)
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1)
    } finally {
      window.requestAnimationFrame = rafOriginal
      if (originalScrollIntoViewDesc) {
        Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoViewDesc)
      } else {
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
      }
    }
    cleanup()

    // 4. F4b: Terminal delegation with stale pending_lead renders zero pending Q&A UI and fires zero IPC.
    const staleGetConversation = vi.fn<DesktopBridge['getConversation']>()
    vi.stubGlobal('pact', { getConversation: staleGetConversation })
    const staleDelegation = makeDelegation({
      id: 'del-stale-terminal',
      targetRoleSlug: 'triage',
      specialistRunId: 'run-stale-1',
      status: 'cancelled',
      clarification: { status: 'pending_lead', question: 'Stale pending question' },
    })
    const staleCard = render(
      <LocaleProvider>
        <ParallelFanoutCard
          batchId="batch-stale"
          entries={[
            {
              run: makeRun({ id: 'run-stale-1', status: 'interrupted' }),
              delegation: staleDelegation,
            },
          ]}
        />
      </LocaleProvider>,
    )
    expect(staleCard.container.querySelector('[data-pact-fanout-silent-qa-toggle]')).toBeNull()
    cleanup()

    const staleDetail = render(
      <LocaleProvider>
        <SpecialistDetailPanel
          run={makeRun({
            id: 'run-stale-1',
            delegationId: 'del-stale-terminal',
            status: 'interrupted',
          })}
          delegation={staleDelegation}
          activities={[]}
          onClose={() => undefined}
          onOpenProjectFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(
      staleDetail.container.querySelector('[data-pact-specialist-clarification-thread]'),
    ).toBeNull()
    expect(staleGetConversation).not.toHaveBeenCalled()
    cleanup()
  })
})
