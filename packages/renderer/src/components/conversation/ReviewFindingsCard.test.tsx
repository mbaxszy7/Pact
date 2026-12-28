// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationPage,
  DesktopBridge,
  ReviewFindingsRepairDispatch,
  SettledReviewFinding,
} from '@pact/contracts'

import { type ComposerDocument } from './composer-document'
import {
  buildFindingsRefreshKey,
  validateReviewFixComposerDraft,
} from './conversation-view-helpers'

const doc = (text: string): ComposerDocument => ({ text, skills: [] })
import type { ProjectFileTarget } from './MessageMarkdown'

import {
  ActiveReviewDock,
  ReviewFindingsCard,
  type ReviewRepairSelection,
} from './ReviewFindingsCard'

type FindingsPage = Extract<ConversationPage, { scope: 'collaboration-findings' }>

function findingsPageFixture(overrides: Partial<FindingsPage> = {}): FindingsPage {
  const findings: FindingsPage['findings'] = [
    {
      id: 'f1',
      severity: 'critical',
      blocking: true,
      title: 'Missing URI decode guard',
      body: 'Throws on malformed cookie encoding.',
      recommendation: 'Wrap decodeURIComponent in try/catch.',
      locationStatus: 'unverified',
      location: { file: 'src/cookie-parser.ts', startLine: 5, endLine: 6 },
      changedAfterReview: false,
    },
    {
      id: 'f2',
      severity: 'medium',
      blocking: false,
      title: 'Stale shifted file anchor',
      body: 'File was edited after review.',
      locationStatus: 'unverified',
      location: { file: 'src/session.ts', startLine: 18, endLine: 22 },
      changedAfterReview: true,
    },
    {
      id: 'f3',
      severity: 'low',
      blocking: false,
      title: 'Out-of-repo invalid path',
      body: 'Cannot jump outside repository.',
      locationStatus: 'invalid_location',
      changedAfterReview: false,
    },
  ]
  return {
    scope: 'collaboration-findings',
    sessionId: '00000000-0000-4000-8000-000000000001',
    runId: '00000000-0000-4000-8000-000000000010',
    stage: 'code_review',
    verdict: 'changes_requested',
    currency: 'current',
    workspaceState: 'available',
    totalCount: findings.length,
    blockingCount: 1,
    truncated: false,
    droppedCount: 0,
    findings,
    ...overrides,
  }
}

let getConversationMock: ReturnType<typeof vi.fn<DesktopBridge['getConversation']>>

beforeEach(() => {
  getConversationMock = vi.fn<DesktopBridge['getConversation']>()
  vi.stubGlobal('pact', {
    getConversation: getConversationMock,
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('validateReviewFixComposerDraft & buildFindingsRefreshKey', () => {
  const baseInput = {
    targetActor: 'codex' as const,
    defaultRecipient: 'codex' as const,
    secondaryAgentId: 'claude' as const,
    staged: true,
    hasImages: false,
    hasReturnedOrSavedInput: false,
    hasUnsavedCommentEditor: false,
    hasDraftComments: false,
  }

  it('accepts plain notes, normalizes pure @targetActor to empty note, and rejects invalid prefixes, routes, attachments, or oversize notes', () => {
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc(''),
      }),
    ).toEqual({ ok: true, note: '', attachDraftComments: false })

    // Retired legacy @codex mention is rejected cleanly.
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('@codex   '),
        hasDraftComments: true,
      }).ok,
    ).toBe(false)

    // Plain user note passes cleanly.
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('  Keep backwards compatibility.  '),
      }),
    ).toEqual({ ok: true, note: 'Keep backwards compatibility.', attachDraftComments: false })

    // Whitespace-only input has no real content -> empty note.
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('   \n\t  '),
      }),
    ).toEqual({ ok: true, note: '', attachDraftComments: false })

    // Blocks /btw, Pact commands, @all, mismatched @claude, images, skills, unsaved comment editor, returned input, >32768 chars.
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('/btw quick question'),
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('/plan rewrite everything'),
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('@all fix together'),
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('@claude handle this'),
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('fix it'),
        hasImages: true,
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('fix it'),
        hasUnsavedCommentEditor: true,
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('fix it'),
        hasReturnedOrSavedInput: true,
      }).ok,
    ).toBe(false)
    expect(
      validateReviewFixComposerDraft({
        ...baseInput,
        document: doc('x'.repeat(32_769)),
      }).ok,
    ).toBe(false)
  })

  it('changes buildFindingsRefreshKey when latestRun, taskRevision, worktreeStatus, workspaceChanges, or restore dividers update', () => {
    const baseRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: '00000000-0000-4000-8000-000000000099',
      sessionId: '00000000-0000-4000-8000-000000000001',
      userMessageId: '00000000-0000-4000-8000-000000000098',
      agentId: 'codex',
      status: 'completed',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:01.000Z',
    }
    const key0 = buildFindingsRefreshKey({
      latestRun: baseRun,
      taskRevision: 2,
      worktreeStatus: 'ready',
      runs: [baseRun],
      messages: [],
    })
    const keyRunUpdated = buildFindingsRefreshKey({
      latestRun: { ...baseRun, updatedAt: '2026-12-01T00:00:05.000Z' },
      taskRevision: 2,
      worktreeStatus: 'ready',
      runs: [baseRun],
      messages: [],
    })
    const keyWorktreeRemoved = buildFindingsRefreshKey({
      latestRun: baseRun,
      taskRevision: 2,
      worktreeStatus: 'removed',
      runs: [baseRun],
      messages: [],
    })
    const keyWorkspaceChanged = buildFindingsRefreshKey({
      latestRun: baseRun,
      taskRevision: 2,
      worktreeStatus: 'ready',
      runs: [
        {
          ...baseRun,
          workspaceChanges: {
            id: baseRun.id,
            runId: baseRun.id,
            sessionId: baseRun.sessionId,
            projectId: '00000000-0000-4000-8000-000000000002',
            agentId: 'codex',
            state: 'ready',
            revision: 3,
            fileCount: 1,
            additions: 2,
            deletions: 0,
            undoUnavailableReason: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            finalizedAt: '2026-12-01T00:00:02.000Z',
          },
        },
      ],
      messages: [],
    })
    const keyRestored = buildFindingsRefreshKey({
      latestRun: baseRun,
      taskRevision: 2,
      worktreeStatus: 'ready',
      runs: [baseRun],
      messages: [
        { id: 'restore-divider-1', role: 'system', workspaceRestore: { appliedFileCount: 1 } },
      ],
    })

    expect(
      new Set([key0, keyRunUpdated, keyWorktreeRemoved, keyWorkspaceChanged, keyRestored]).size,
    ).toBe(5)
  })
})

describe('ReviewFindingsCard & ActiveReviewDock', () => {
  it('renders grouped findings, handles Modified/normal/Comment/invalid_location actions, and shares a single-flight cache with ActiveReviewDock', async () => {
    const page = findingsPageFixture()
    getConversationMock.mockResolvedValue({ ok: true, value: page })

    const openCalls: ProjectFileTarget[] = []
    const selectionCalls: Array<ReviewRepairSelection | undefined> = []
    const onFixAll = vi.fn<() => void>()
    const sharedKey = 'refresh-shared-1'

    render(
      <div>
        <ReviewFindingsCard
          sessionId={page.sessionId}
          runId={page.runId}
          taskId="00000000-0000-4000-8000-000000000020"
          taskRevision={4}
          stage="code_review"
          repairActor="codex"
          historical={false}
          canSelect
          refreshKey={sharedKey}
          expectedTotalCount={3}
          onSelectionChange={(next) => selectionCalls.push(next)}
          onOpenProjectFile={(target) => openCalls.push(target)}
        />
        <ActiveReviewDock
          sessionId={page.sessionId}
          reviewRunId={page.runId}
          taskId="00000000-0000-4000-8000-000000000020"
          taskRevision={4}
          stage="code_review"
          repairActor="codex"
          refreshKey={sharedKey}
          hasComposerDraft
          disabled={false}
          fixing={false}
          onSelectionChange={(next) => selectionCalls.push(next)}
          onFixAll={onFixAll}
          onOpenProjectFile={(target) => openCalls.push(target)}
        />
      </div>,
    )

    // Both ReviewFindingsCard and ActiveReviewDock share ONE single-flight getConversation request!
    const matches = await screen.findAllByText('Missing URI decode guard')
    expect(matches).toHaveLength(2)
    expect(getConversationMock).toHaveBeenCalledTimes(1)

    const card = document.querySelector<HTMLElement>(`[data-pact-review-findings="${page.runId}"]`)
    const dock = document.querySelector<HTMLElement>(
      `[data-pact-active-review-dock="${page.runId}"]`,
    )
    if (!card || !dock) throw new Error('Expected ReviewFindingsCard and ActiveReviewDock')

    // Fresh card shows Invalid file path hint & Modified badge; dock shows "No code changes yet" and secondary Fix all button.
    expect(within(card).getByText('Invalid file path · Jump unavailable')).toBeTruthy()
    expect(within(card).getByText('Modified')).toBeTruthy()
    expect(within(dock).getByText('No code changes yet')).toBeTruthy()

    // Normal anchor click passes lineStart/lineEnd + clampLineRange: true.
    fireEvent.click(within(card).getByRole('button', { name: /cookie-parser\.ts:5-6/u }))
    expect(openCalls.at(-1)).toEqual({
      path: 'src/cookie-parser.ts',
      lineStart: 5,
      lineEnd: 6,
      clampLineRange: true,
    })

    // Modified anchor click omits stale lineStart/lineEnd so Inspector opens live file without guessing shifted lines.
    fireEvent.click(within(card).getByRole('button', { name: /session\.ts:18-22/u }))
    expect(openCalls.at(-1)).toEqual({ path: 'src/session.ts' })

    // Comment button click passes autoComment WITHOUT lineStart/lineEnd (R3-F1).
    const commentButtons = within(card).getAllByRole('button', { name: 'Comment' })
    fireEvent.click(commentButtons[0]!)
    expect(openCalls.at(-1)).toEqual({
      path: 'src/cookie-parser.ts',
      autoComment: {
        findingId: 'f1',
        startLine: 5,
        endLine: 6,
        changedAfterReview: false,
      },
    })

    // Selecting a finding checkbox reports canonical findingIds.
    fireEvent.click(
      within(card).getByRole('checkbox', { name: /Select f1: Missing URI decode guard/u }),
    )
    expect(selectionCalls.at(-1)).toMatchObject({
      reviewRunId: page.runId,
      repairActor: 'codex',
      findingIds: ['f1'],
      totalCount: 3,
    })

    // Dock Fix all button triggers onFixAll cleanly.
    fireEvent.click(within(dock).getByRole('button', { name: 'Fix all · Codex' }))
    expect(onFixAll).toHaveBeenCalledTimes(1)
  })

  it('renders plan_review dock copy ("No plan update yet") and read-only historical Sent to fix / All sent to fix badges', async () => {
    const planPage = findingsPageFixture({
      runId: '00000000-0000-4000-8000-000000000011',
      stage: 'plan_review',
      findings: [
        {
          id: 'f1',
          severity: 'high',
          blocking: true,
          title: 'Missing rollback section',
          body: 'Add explicit rollback steps.',
          locationStatus: 'none',
          changedAfterReview: false,
        } satisfies SettledReviewFinding & { changedAfterReview: boolean },
      ],
      totalCount: 1,
      blockingCount: 1,
    })
    const subsetDispatch: ReviewFindingsRepairDispatch = {
      runId: '00000000-0000-4000-8000-000000000050',
      actor: 'codex',
      status: 'completed',
      scope: 'subset',
      selectedFindingIds: ['f1'],
    }
    const historicalPage = findingsPageFixture({
      runId: '00000000-0000-4000-8000-000000000012',
      currency: 'superseded_by_restore',
      repairDispatch: subsetDispatch,
    })
    getConversationMock.mockImplementation(async (input) => {
      if (input.scope === 'collaboration-findings' && input.runId === planPage.runId) {
        return { ok: true, value: planPage }
      }
      return { ok: true, value: historicalPage }
    })

    const { rerender } = render(
      <div>
        <ActiveReviewDock
          sessionId={planPage.sessionId}
          reviewRunId={planPage.runId}
          taskId="00000000-0000-4000-8000-000000000021"
          taskRevision={2}
          stage="plan_review"
          repairActor="codex"
          repairActorLabel="Lead"
          refreshKey="plan-dock-1"
          hasComposerDraft={false}
          disabled={false}
          fixing={false}
          onSelectionChange={() => undefined}
          onFixAll={() => undefined}
          onOpenProjectFile={() => undefined}
        />
        <ReviewFindingsCard
          sessionId={historicalPage.sessionId}
          runId={historicalPage.runId}
          taskId="00000000-0000-4000-8000-000000000022"
          taskRevision={5}
          stage="code_review"
          repairActor="codex"
          historical
          canSelect={false}
          refreshKey="hist-1"
          expectedTotalCount={3}
          onOpenProjectFile={() => undefined}
        />
      </div>,
    )

    await waitFor(() => expect(screen.getByText('No plan update yet')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Update plan · Lead' })).toBeTruthy()
    rerender(
      <div>
        <ActiveReviewDock
          sessionId={planPage.sessionId}
          reviewRunId={planPage.runId}
          taskId="00000000-0000-4000-8000-000000000021"
          taskRevision={2}
          stage="plan_review"
          repairActor="codex"
          refreshKey="plan-dock-1"
          hasComposerDraft={false}
          disabled={false}
          fixing={false}
          onSelectionChange={() => undefined}
          onFixAll={() => undefined}
          onOpenProjectFile={() => undefined}
        />
        <ReviewFindingsCard
          sessionId={historicalPage.sessionId}
          runId={historicalPage.runId}
          taskId="00000000-0000-4000-8000-000000000022"
          taskRevision={5}
          stage="code_review"
          repairActor="codex"
          historical
          canSelect={false}
          refreshKey="hist-1"
          expectedTotalCount={3}
          onOpenProjectFile={() => undefined}
        />
      </div>,
    )
    expect(screen.getByRole('button', { name: 'Update plan · Codex' })).toBeTruthy()
    expect(screen.getByText('1 of 3 sent to fix')).toBeTruthy()
    expect(
      screen.getByText('Superseded by checkpoint restore. Original findings remain readable.'),
    ).toBeTruthy()
    // Historical card starts collapsed; expanding reveals per-finding "Sent to fix" badge and zero checkboxes.
    const histCard = document.querySelector<HTMLElement>(
      `[data-pact-review-findings="${historicalPage.runId}"]`,
    )
    if (!histCard) throw new Error('Expected historical ReviewFindingsCard')
    fireEvent.click(within(histCard).getByRole('button', { expanded: false }))
    expect(within(histCard).getByText('Sent to fix')).toBeTruthy()
    expect(within(histCard).queryAllByRole('checkbox')).toHaveLength(0)
  })
})
