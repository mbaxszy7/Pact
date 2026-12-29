// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CodeTrailSummary } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import {
  CodeReviewEntryContext,
  type CodeReviewEntryContextValue,
} from '../code-review/CodeReviewEntryContext'
import { CodeTrailCard } from './CodeTrailCard'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const sampleTrail: CodeTrailSummary = {
  trailId: '11111111-1111-4111-8111-111111111111',
  segmentOrdinal: 0,
  title: 'WebSocket Reconnect & Replay Trail',
  mode: 'explore',
  scope: 'files',
  steps: [
    {
      stepId: '22222222-2222-4222-8222-222222222221',
      title: 'Stage outbound frame',
      filePath: 'src/transport/ws-client.ts',
      viewMode: 'file',
      startLine: 11,
      endLine: 18,
    },
    {
      stepId: '22222222-2222-4222-8222-222222222222',
      title: 'Single-flight token refresh',
      filePath: 'src/auth/token-guard.ts',
      viewMode: 'file',
      startLine: 15,
      endLine: 20,
    },
    {
      stepId: '22222222-2222-4222-8222-222222222223',
      title: 'Replay unacked frames',
      filePath: 'src/transport/ws-client.ts',
      viewMode: 'file',
      startLine: 25,
      endLine: 32,
    },
  ],
}

function renderTrailCard(
  entryValue: CodeReviewEntryContextValue,
  runId: string,
  trail: CodeTrailSummary,
  sessionId?: string,
) {
  return render(
    <LocaleProvider>
      <CodeReviewEntryContext.Provider value={entryValue}>
        <CodeTrailCard sessionId={sessionId} runId={runId} trail={trail} />
      </CodeReviewEntryContext.Provider>
    </LocaleProvider>,
  )
}

describe('CodeTrailCard', () => {
  it('renders tag-free summary, Follow trail CTA, and opens exact step on row click', () => {
    const openCodeTrail = vi.fn<NonNullable<CodeReviewEntryContextValue['openCodeTrail']>>()
    const entryValue: CodeReviewEntryContextValue = {
      canOpenCodeReview: true,
      openCodeReview: vi.fn<CodeReviewEntryContextValue['openCodeReview']>(),
      openCodeTrail,
      lastTrailStepById: new Map(),
    }
    renderTrailCard(entryValue, 'run-1', sampleTrail)

    expect(screen.getByText('WebSocket Reconnect & Replay Trail')).toBeDefined()
    expect(screen.getByText(/3 steps · 2 files/u)).toBeDefined()
    const startBtn = screen.getByRole('button', { name: /Follow trail/u })
    fireEvent.click(startBtn)
    expect(openCodeTrail).toHaveBeenLastCalledWith({
      runId: 'run-1',
      trailId: sampleTrail.trailId,
    })

    const secondStepBtn = screen.getByRole('button', { name: /Single-flight token refresh/u })
    fireEvent.click(secondStepBtn)
    expect(openCodeTrail).toHaveBeenLastCalledWith({
      runId: 'run-1',
      trailId: sampleTrail.trailId,
      stepId: sampleTrail.steps[1]!.stepId,
      stepIndex: 1,
    })
  })

  it('switches primary CTA to Resume (k/N) when lastTrailStepById remembers step progress', () => {
    const openCodeTrail = vi.fn<NonNullable<CodeReviewEntryContextValue['openCodeTrail']>>()
    const entryValue: CodeReviewEntryContextValue = {
      canOpenCodeReview: true,
      openCodeReview: vi.fn<CodeReviewEntryContextValue['openCodeReview']>(),
      openCodeTrail,
      lastTrailStepById: new Map([[sampleTrail.trailId, 1]]),
    }
    renderTrailCard(entryValue, 'run-1', sampleTrail)

    const resumeBtn = screen.getByRole('button', { name: /Resume \(2\/3\)/u })
    fireEvent.click(resumeBtn)
    expect(openCodeTrail).toHaveBeenLastCalledWith({
      runId: 'run-1',
      trailId: sampleTrail.trailId,
      stepIndex: 1,
    })
  })

  it('Astra Finding 6: hides CTA and disables step buttons when CodeReviewEntryContext belongs to a different session', () => {
    const openCodeTrail = vi.fn<NonNullable<CodeReviewEntryContextValue['openCodeTrail']>>()
    const entryValue: CodeReviewEntryContextValue = {
      canOpenCodeReview: true,
      sessionId: 'main-session-id',
      openCodeReview: vi.fn<CodeReviewEntryContextValue['openCodeReview']>(),
      openCodeTrail,
      lastTrailStepById: new Map(),
    }
    const { container } = renderTrailCard(entryValue, 'run-1', sampleTrail, 'side-chat-session-id')

    expect(
      container.querySelector(`[data-pact-code-trail-start="${sampleTrail.trailId}"]`),
    ).toBeNull()
    const stepBtn = container.querySelector<HTMLButtonElement>(
      `[data-pact-code-trail-step-row="${sampleTrail.steps[0]!.stepId}"]`,
    )
    expect(stepBtn?.disabled).toBe(true)
  })

  it('keeps step title independent from long nested paths and preserves filename:line in two-tier rows (R01)', () => {
    const longStepId = '22222222-2222-4222-8222-222222222229'
    const rootStepId = '22222222-2222-4222-8222-222222222228'
    const longPath =
      'src/app/activity-feed/components/activity-timeline-details/main-activity-timeline.component.ts'
    const longTrail: CodeTrailSummary = {
      ...sampleTrail,
      steps: [
        {
          stepId: longStepId,
          title: '4. Wire standalone timeline dependencies',
          filePath: longPath,
          viewMode: 'file',
          startLine: 42,
          endLine: 55,
        },
        {
          stepId: rootStepId,
          title: 'Root manifest overview',
          filePath: 'README.md',
          viewMode: 'file',
          startLine: 1,
          endLine: 4,
        },
      ],
    }
    const entryValue: CodeReviewEntryContextValue = {
      canOpenCodeReview: true,
      openCodeReview: vi.fn<CodeReviewEntryContextValue['openCodeReview']>(),
      openCodeTrail: vi.fn<NonNullable<CodeReviewEntryContextValue['openCodeTrail']>>(),
      lastTrailStepById: new Map(),
    }
    const { container } = renderTrailCard(entryValue, 'run-1', longTrail)

    const longTitle = container.querySelector(`[data-pact-code-trail-step-title="${longStepId}"]`)
    const longPathEl = container.querySelector(`[data-pact-code-trail-step-path="${longStepId}"]`)
    expect(longTitle?.textContent).toBe('4. Wire standalone timeline dependencies')
    expect(longTitle?.getAttribute('title')).toBe('4. Wire standalone timeline dependencies')
    expect(longPathEl?.getAttribute('title')).toBe(`${longPath}:42`)
    expect(longPathEl?.textContent).toBe(`${longPath}:42`)
    const outerChildren = longPathEl?.querySelectorAll(':scope > span')
    expect(outerChildren).toHaveLength(2)
    expect(outerChildren?.[1]?.textContent).toBe(':42')
    const innerChildren = outerChildren?.[0]?.querySelectorAll(':scope > span')
    expect(innerChildren).toHaveLength(2)
    expect(innerChildren?.[0]?.textContent).toBe(
      'src/app/activity-feed/components/activity-timeline-details',
    )
    expect(innerChildren?.[1]?.textContent).toBe('/main-activity-timeline.component.ts')

    const rootPathEl = container.querySelector(`[data-pact-code-trail-step-path="${rootStepId}"]`)
    expect(rootPathEl?.textContent).toBe('README.md:1')
    expect(rootPathEl?.querySelectorAll(':scope > span')).toHaveLength(2)
    expect(rootPathEl?.querySelectorAll(':scope > span > span')).toHaveLength(1)
  })
})
