// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  SkillChangeProposalDetail,
  SkillChangeProposalSummary,
} from '@pact/contracts'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import { LocaleProvider, useI18n } from '../../i18n/LocaleProvider'
import { SkillProposalCard } from './SkillProposalCard'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const RUN_ID = '22222222-2222-4222-8222-222222222222'
const HASH_OLD = 'a'.repeat(64)
const HASH_NEW = 'b'.repeat(64)

function makeProposal(
  overrides: Partial<SkillChangeProposalSummary> = {},
): SkillChangeProposalSummary {
  return {
    id: 'proposal-1',
    sessionId: SESSION_ID,
    runId: RUN_ID,
    operation: 'update',
    scope: 'global',
    projectId: null,
    name: 'ui-audit',
    expectedHash: HASH_OLD,
    proposedHash: HASH_NEW,
    status: 'pending',
    failureReason: null,
    createdAt: '2026-12-27T00:00:00.000Z',
    expiresAt: '2026-12-27T00:30:00.000Z',
    resolvedAt: null,
    addedLines: 4,
    removedLines: 1,
    ...overrides,
  }
}

function SwitchToZhButton(): React.JSX.Element {
  const { setPreference } = useI18n()
  return (
    <button type="button" onClick={() => void setPreference('zh-Hans')}>
      switch-zh
    </button>
  )
}

describe('M4b SkillProposalCard & centered details/diff modal', () => {
  it('renders localized card in en & zh-Hans, opens centered details modal with diff, and confirms via resolveSkillChangeProposal', async () => {
    const proposal = makeProposal()
    const detail: SkillChangeProposalDetail = {
      proposal,
      currentContent: '---\nname: ui-audit\ndescription: Old.\n---\nLine A\nOld line\n',
      proposedContent: '---\nname: ui-audit\ndescription: New.\n---\nLine A\nNew line\nAdded\n',
      findings: [],
      hasSupportingFiles: true,
    }
    const readSkillChangeProposal = vi.fn<DesktopBridge['readSkillChangeProposal']>(async () => ({
      ok: true as const,
      value: detail,
    }))
    const resolveSkillChangeProposal = vi.fn<DesktopBridge['resolveSkillChangeProposal']>(
      async (input) => ({
        ok: true as const,
        value: {
          proposal: {
            ...proposal,
            status: input.decision === 'confirm' ? 'applied' : 'declined',
            resolvedAt: '2026-12-27T00:05:00.000Z',
          },
        },
      }),
    )
    vi.stubGlobal('pact', { readSkillChangeProposal, resolveSkillChangeProposal })

    render(
      <LocaleProvider>
        <SwitchToZhButton />
        <SkillProposalCard proposal={proposal} />
      </LocaleProvider>,
    )

    expect(screen.getByText('Update skill')).toBeTruthy()
    expect(screen.getByText('/ui-audit')).toBeTruthy()
    expect(screen.getByText('+4')).toBeTruthy()
    expect(screen.getByText('-1')).toBeTruthy()

    // Switch locale to zh-Hans and verify localized copy
    fireEvent.click(screen.getByRole('button', { name: 'switch-zh' }))
    expect(screen.getByText('更新技能')).toBeTruthy()

    // Open centered details modal
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
    await waitFor(() => expect(readSkillChangeProposal).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText(/references\/ 与 scripts\//u)).toBeTruthy()

    // Confirm from inside modal
    const confirmButtons = screen.getAllByRole('button', { name: '确认保存' })
    fireEvent.click(confirmButtons.at(-1)!)
    await waitFor(() => expect(resolveSkillChangeProposal).toHaveBeenCalledTimes(1))
    expect(resolveSkillChangeProposal).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      proposalId: 'proposal-1',
      decision: 'confirm',
    })
    await waitFor(() => expect(screen.getByText('已保存')).toBeTruthy())
  })

  it('disables project confirm when an active run holds the workspace, and hides actions on remote hosts', () => {
    const projProposal = makeProposal({
      id: 'proposal-proj',
      operation: 'create',
      scope: 'project',
      projectId: '33333333-3333-4333-8333-333333333333',
      expectedHash: null,
    })

    const { rerender } = render(
      <LocaleProvider>
        <SkillProposalCard proposal={projProposal} projectRunActive />
      </LocaleProvider>,
    )

    const confirmBtn = screen.getByRole('button', { name: 'Confirm & save' })
    expect(confirmBtn.hasAttribute('disabled')).toBe(true)
    expect(screen.getByText(/Wait for the active run to finish/u)).toBeTruthy()

    rerender(
      <WorkspaceHostKeyProvider hostKey="remote:0123456789abcdef0123456789abcdef">
        <LocaleProvider>
          <SkillProposalCard proposal={projProposal} />
        </LocaleProvider>
      </WorkspaceHostKeyProvider>,
    )

    expect(screen.queryByRole('button', { name: 'Confirm & save' })).toBeNull()
    expect(screen.getByText(/only be confirmed on the local host/u)).toBeTruthy()
  })

  it('fetches proposal details strictly once across rerenders/confirm clicks and reflects live terminal patch updates inside open modal (M4b Review Trigger #1)', async () => {
    const proposal = makeProposal({ id: 'proposal-race' })
    const detail: SkillChangeProposalDetail = {
      proposal,
      currentContent: '---\nname: ui-audit\ndescription: Old.\n---\nOld\n',
      proposedContent: '---\nname: ui-audit\ndescription: New.\n---\nNew\n',
      findings: [],
      hasSupportingFiles: false,
    }
    const readSkillChangeProposal = vi.fn<DesktopBridge['readSkillChangeProposal']>(async () => ({
      ok: true as const,
      value: detail,
    }))
    const deferredResolve =
      Promise.withResolvers<Awaited<ReturnType<DesktopBridge['resolveSkillChangeProposal']>>>()
    const resolveSkillChangeProposal = vi.fn<DesktopBridge['resolveSkillChangeProposal']>(
      () => deferredResolve.promise,
    )
    vi.stubGlobal('pact', { readSkillChangeProposal, resolveSkillChangeProposal })

    const { rerender } = render(
      <LocaleProvider>
        <SkillProposalCard proposal={proposal} />
      </LocaleProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    await waitFor(() => expect(readSkillChangeProposal).toHaveBeenCalledTimes(1))

    // Trigger rerenders and click Confirm inside modal -> MUST NOT refire readSkillChangeProposal!
    rerender(
      <LocaleProvider>
        <SkillProposalCard proposal={{ ...proposal }} />
      </LocaleProvider>,
    )
    const confirmButtons = screen.getAllByRole('button', { name: 'Confirm & save' })
    fireEvent.click(confirmButtons.at(-1)!)
    expect(readSkillChangeProposal).toHaveBeenCalledTimes(1)

    // External live patch transitions proposal to expired while modal is open -> buttons disappear
    rerender(
      <LocaleProvider>
        <SkillProposalCard
          proposal={{
            ...proposal,
            status: 'expired',
            resolvedAt: '2026-12-27T00:31:00.000Z',
          }}
        />
      </LocaleProvider>,
    )
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm & save' })).toBeNull())
    expect(readSkillChangeProposal).toHaveBeenCalledTimes(1)
    deferredResolve.resolve({
      ok: true,
      value: {
        proposal: { ...proposal, status: 'expired', resolvedAt: '2026-12-27T00:31:00.000Z' },
      },
    })
  })

  it('coalesces StrictMode double-mount reads to 1 IPC, locks Confirm on loadError, and recovers via Retry', async () => {
    const proposal = makeProposal({
      id: 'proposal-strict-retry',
      operation: 'create',
      expectedHash: null,
    })
    const detail: SkillChangeProposalDetail = {
      proposal,
      currentContent: null,
      proposedContent: '---\nname: ui-audit\ndescription: StrictMode.\n---\n# Strict Body\n',
      findings: [],
      hasSupportingFiles: false,
    }
    const readSkillChangeProposal = vi
      .fn<DesktopBridge['readSkillChangeProposal']>()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'WORKSPACE_BUSY', message: 'Temporary busy state.' },
      })
      .mockResolvedValueOnce({
        ok: true,
        value: detail,
      })
    const resolveSkillChangeProposal = vi.fn<DesktopBridge['resolveSkillChangeProposal']>()
    vi.stubGlobal('pact', { readSkillChangeProposal, resolveSkillChangeProposal })

    render(
      <StrictMode>
        <LocaleProvider>
          <SkillProposalCard proposal={proposal} />
        </LocaleProvider>
      </StrictMode>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'View details' }))
    await waitFor(() => expect(screen.getByText('Temporary busy state.')).toBeTruthy())
    expect(readSkillChangeProposal).toHaveBeenCalledTimes(1)

    // Confirm button inside modal MUST stay disabled while loadError is active
    const confirmButtons = screen.getAllByRole<HTMLButtonElement>('button', {
      name: 'Confirm & save',
    })
    expect(confirmButtons.at(-1)!.disabled).toBe(true)

    // Retry reloads and reveals SKILL.md content + enables Confirm
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByText(/# Strict Body/u)).toBeTruthy())
    expect(readSkillChangeProposal).toHaveBeenCalledTimes(2)
    expect(confirmButtons.at(-1)!.disabled).toBe(false)
  })
})
