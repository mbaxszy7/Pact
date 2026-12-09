// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RoleDelegationSummary,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { DelegationClarificationDock } from './DelegationClarificationDock'
import { ParallelFanoutCard, type ParallelFanoutEntry } from './ParallelFanoutCard'
import { useScopedCleanBriefState } from './useConversationComposerController'

afterEach(() => {
  cleanup()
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
})
