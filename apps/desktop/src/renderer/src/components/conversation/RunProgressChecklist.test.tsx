// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationPage,
  ConversationPatch,
  DesktopBridge,
  LocaleSnapshot,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { mergeConversationPatch, windowFromPage } from './conversation-window'
import { ArchivedRunProgressSteps, RunProgressChecklistDock } from './RunProgressChecklist'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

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

function makeLeadRun(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    sessionId: '00000000-0000-4000-8000-000000000001',
    userMessageId: '00000000-0000-4000-8000-000000000002',
    agentId: 'agy',
    roleId: 'lead',
    contextMode: 'incremental_handoff',
    status: 'running',
    dispatchPhase: 'accepted',
    attemptCount: 1,
    settingsRevision: 1,
    model: 'gemini-4-neon-xhigh',
    effort: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    progressSteps: [
      { title: 'Inspect contracts', status: 'completed' },
      { title: 'Implement dock', status: 'in_progress' },
      { title: 'Verify build', status: 'pending' },
    ],
    ...overrides,
  }
}

describe('RunProgressChecklistDock & ArchivedRunProgressSteps', () => {
  it('defaults expanded, toggles on click, auto-yields to priority siblings, and renders static dots when recovering', async () => {
    stubLocale('zh-Hans')
    const run = makeLeadRun()
    const { rerender, container } = render(
      <LocaleProvider>
        <RunProgressChecklistDock run={run} hasPrioritySibling={false} />
      </LocaleProvider>,
    )

    const dock = await waitFor(() =>
      container.querySelector('[data-pact-progress-checklist="dock"]'),
    )
    expect(dock?.getAttribute('data-expanded')).toBe('true')
    expect(dock?.getAttribute('data-yielded')).toBe('false')
    expect(container.querySelector('.pact-iris-dots')?.getAttribute('data-animated')).toBe('true')
    expect(screen.getByText('1/3')).toBeTruthy()

    // Manual collapse
    fireEvent.click(container.querySelector('[data-pact-progress-toggle]')!)
    expect(dock?.getAttribute('data-expanded')).toBe('false')

    // Priority sibling appears -> yielded slim strip collapsed by default, still peekable on click
    rerender(
      <LocaleProvider>
        <RunProgressChecklistDock run={run} hasPrioritySibling={true} />
      </LocaleProvider>,
    )
    expect(dock?.getAttribute('data-yielded')).toBe('true')
    expect(dock?.getAttribute('data-expanded')).toBe('false')
    fireEvent.click(container.querySelector('[data-pact-progress-toggle]')!)
    expect(dock?.getAttribute('data-expanded')).toBe('true')

    // Priority sibling clears -> returns cleanly to expanded state
    rerender(
      <LocaleProvider>
        <RunProgressChecklistDock run={run} hasPrioritySibling={false} />
      </LocaleProvider>,
    )
    expect(dock?.getAttribute('data-yielded')).toBe('false')
    expect(dock?.getAttribute('data-expanded')).toBe('true')

    // Recovering status renders static (non-animated) dots
    rerender(
      <LocaleProvider>
        <RunProgressChecklistDock
          run={{ ...run, status: 'recovering' }}
          hasPrioritySibling={false}
        />
      </LocaleProvider>,
    )
    expect(container.querySelector('.pact-iris-dots')?.getAttribute('data-animated')).toBe('false')

    // Delegated or non-Lead runs never render in the dock
    rerender(
      <LocaleProvider>
        <RunProgressChecklistDock
          run={{ ...run, delegationId: '00000000-0000-4000-8000-000000000099' }}
          hasPrioritySibling={false}
        />
      </LocaleProvider>,
    )
    expect(container.querySelector('[data-pact-progress-checklist="dock"]')).toBeNull()
  })

  it('treats completed+skipped as settled (never pulsing or interrupted) and renders residual in_progress statically in archived mode', async () => {
    stubLocale('en')
    const settledRun = makeLeadRun({
      progressSteps: [
        { title: 'Step A', status: 'completed' },
        { title: 'Step B', status: 'skipped' },
      ],
    })
    const { container } = render(
      <LocaleProvider>
        <RunProgressChecklistDock run={settledRun} hasPrioritySibling={false} />
        <ArchivedRunProgressSteps
          steps={[
            { title: 'Done step', status: 'completed' },
            { title: 'Interrupted step', status: 'in_progress' },
          ]}
          agentId="agy"
        />
      </LocaleProvider>,
    )

    // Dock shows static checkmark (no pulsing Iris dots) when completed+skipped === total
    await waitFor(() => expect(screen.getByText('All steps completed')).toBeTruthy())
    expect(
      container.querySelector('[data-pact-progress-checklist="dock"] .pact-iris-dots'),
    ).toBeNull()

    // Standalone archived 0-activity block expands locally with zero animated dots
    const archivedToggle = container.querySelector(
      '[data-pact-progress-checklist="archived"] [data-pact-progress-toggle]',
    )!
    expect(archivedToggle.textContent).toContain('Progress steps · 1/2')
    fireEvent.click(archivedToggle)
    expect(
      container.querySelector(
        '[data-pact-progress-checklist="archived"] [data-pact-progress-step="in_progress"]',
      ),
    ).toBeTruthy()
    expect(
      container.querySelector('[data-pact-progress-checklist="archived"] .pact-iris-dots'),
    ).toBeNull()
  })
})

describe('conversation-window progressSteps gap vs 64 KiB strip semantics', () => {
  const sessionId = '00000000-0000-4000-8000-000000000001'
  const incarnation = '00000000-0000-4000-8000-000000000002'
  const run = makeLeadRun()

  function makeBasePage(): Extract<ConversationPage, { scope: 'messages' }> {
    return {
      scope: 'messages',
      sessionId,
      observation: { incarnation, sequence: 1 },
      header: {
        session: {
          id: sessionId,
          title: 'Progress test',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        commentsRevision: 0,
        nativeContexts: [],
        rebuildOperations: [],
        latestRun: run,
      },
      messages: [],
      runs: [run],
      hasOlder: false,
      hasNewer: false,
    }
  }

  function makePatch(
    sequence: number,
    nextRun: AgentRun,
    resync?: ConversationPatch['resync'],
  ): ConversationPatch {
    return {
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation, sequence },
      session: {
        id: sessionId,
        title: 'Progress test',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      messages: [],
      runs: [nextRun],
      latestRunId: nextRun.id,
      activities: [],
      activityStates: [],
      ...(resync ? { resync } : {}),
    }
  }

  it('clears cached progressSteps on a sequence gap when the server sends authoritative progressSteps: undefined, while preserving them only on progressStepsOmitted', () => {
    const initial = windowFromPage(makeBasePage())
    expect(initial.view.runs[0]?.progressSteps).toHaveLength(3)

    // 1. Server stripped progressSteps due to 64 KiB budget -> preserves cached steps temporarily
    const strippedRun: AgentRun = { ...run }
    delete strippedRun.progressSteps
    const afterStrip = mergeConversationPatch(
      initial,
      makePatch(2, strippedRun, {
        messages: true,
        drafts: false,
        activityRunIds: [],
        progressStepsOmitted: true,
      }),
    ).window
    expect(afterStrip.view.runs[0]?.progressSteps).toHaveLength(3)

    // 2. Sequence gap (seq 2 -> seq 5) with incoming.resync undefined and authoritative progressSteps: undefined -> clears immediately!
    const afterGapClear = mergeConversationPatch(afterStrip, makePatch(5, strippedRun)).window
    expect(afterGapClear.view.runs[0]?.progressSteps).toBeUndefined()
  })
})
