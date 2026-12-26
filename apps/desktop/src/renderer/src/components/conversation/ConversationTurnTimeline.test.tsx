// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  ConversationMessage,
  ConversationPage,
  ConversationTimelineTurn,
  DesktopBridge,
  LocaleSnapshot,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { ConversationViewProjection, ConversationWindow } from './conversation-window'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ConversationTurnTimeline } from './ConversationTurnTimeline'

const resizeObservers: MockResizeObserver[] = []

class MockResizeObserver implements ResizeObserver {
  private readonly callback: ResizeObserverCallback
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    resizeObservers.push(this)
  }
  fire(): void {
    this.callback([], this)
  }
  observe(): void {
    // Geometry updates are explicitly driven via triggerResize().
  }
  unobserve(): void {
    // No-op in jsdom fixture.
  }
  disconnect(): void {
    const idx = resizeObservers.indexOf(this)
    if (idx >= 0) resizeObservers.splice(idx, 1)
  }
}

function triggerResize(): void {
  for (const observer of resizeObservers.slice()) {
    observer.fire()
  }
}

const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  'scrollIntoView',
)

afterEach(() => {
  cleanup()
  resizeObservers.length = 0
  if (originalScrollIntoViewDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoViewDescriptor)
  } else {
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const timestamp = '2026-12-14T12:37:00.000Z'

function makeSession(id = crypto.randomUUID()): CollaborationSession {
  return {
    id,
    projectId: crypto.randomUUID(),
    title: 'Timeline Session',
    titleSource: 'local',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settingsRevision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
    settings: {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    },
  }
}

function makeSnapshot(
  session: CollaborationSession,
  incarnation: string,
  sequence: number,
  messages: readonly ConversationMessage[] = [],
): ConversationViewProjection {
  return {
    sessionId: session.id,
    observation: { incarnation, sequence },
    session,
    commentsRevision: 0,
    messages: [...messages],
    runs: [],
    activities: [],
    draftComments: [],
    nativeContexts: [],
  }
}

function setupEnvironment(options: {
  locale?: 'en' | 'zh-Hans'
  getConversation: DesktopBridge['getConversation']
  contentLeft?: number
}) {
  const locale = options.locale ?? 'en'
  const localeSnapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: localeSnapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: localeSnapshot,
    })),
    getConversation: options.getConversation,
  })

  const state = { contentLeft: options.contentLeft ?? 280 }
  const transcriptEl = document.createElement('section')
  const contentEl = document.createElement('div')
  const transcriptRef = createRef<HTMLElement | null>()
  const transcriptContentRef = createRef<HTMLElement | null>()
  transcriptRef.current = transcriptEl
  transcriptContentRef.current = contentEl

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (this === transcriptEl) return new DOMRect(200, 48, 980, 548)
      if (this === contentEl) return new DOMRect(state.contentLeft, 48, 820, 548)
      if (this.hasAttribute('data-pact-turn-timeline')) return new DOMRect(200, 48, 28, 744)
      if (this.hasAttribute('data-pact-timeline-dot')) return new DOMRect(200, 320, 28, 11)
      return new DOMRect(0, 0, 288, 132)
    },
  )
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute('data-pact-turn-timeline')) return 744
      return 286
    },
  )
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      if (this.hasAttribute('data-pact-turn-timeline-popover')) return 132
      return 11
    },
  )
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn<() => void>(),
  })

  return { state, transcriptRef, transcriptContentRef }
}

describe('ConversationTurnTimeline', () => {
  it('fetches once on structural key, skips extra RPCs during streaming/scroll, invalidates across incarnation changes, and degrades quietly on VALIDATION', async () => {
    const session = makeSession()
    const incA = crypto.randomUUID()
    const incB = crypto.randomUUID()
    const u1 = crypto.randomUUID()
    const m1 = crypto.randomUUID()
    const u2 = crypto.randomUUID()
    const m2 = crypto.randomUUID()

    const turnsA: ConversationTimelineTurn[] = [
      {
        userMessageId: u1,
        sequence: 1,
        createdAt: timestamp,
        promptPreview: 'First prompt',
        promptKind: 'text',
        replyMessageId: m1,
        replyPreview: 'First reply',
        replyState: 'complete',
      },
      {
        userMessageId: u2,
        sequence: 3,
        createdAt: timestamp,
        promptPreview: 'Second prompt',
        promptKind: 'text',
        replyMessageId: m2,
        replyPreview: 'Initial stream',
        replyState: 'streaming',
      },
    ]

    let callIndex = 0
    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => {
      callIndex += 1
      if (callIndex === 1) {
        return {
          ok: true,
          value: {
            scope: 'timeline',
            sessionId: session.id,
            observation: { incarnation: incA, sequence: 4 },
            turns: turnsA,
            hasOlderTurns: false,
          } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
        }
      }
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Unsupported scope: timeline' },
      }
    })

    const env = setupEnvironment({ locale: 'en', getConversation })
    const userMsg1: ConversationMessage = {
      id: u1,
      sessionId: session.id,
      role: 'user',
      content: 'First prompt',
      contentRevision: 1,
      state: 'complete',
      sequence: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const userMsg2: ConversationMessage = {
      id: u2,
      sessionId: session.id,
      role: 'user',
      content: 'Second prompt',
      contentRevision: 1,
      state: 'complete',
      sequence: 3,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const streamMsg2: ConversationMessage = {
      id: m2,
      sessionId: session.id,
      role: 'assistant',
      agentId: 'claude',
      replyToMessageId: u2,
      content: 'Streaming token 1',
      contentRevision: 2,
      state: 'streaming',
      sequence: 4,
      createdAt: timestamp,
      updatedAt: timestamp,
    }

    const baseProps = {
      session,
      visible: true,
      snapshot: makeSnapshot(session, incA, 4, [userMsg1, userMsg2, streamMsg2]),
      latestRun: undefined,
      latestCompleteAssistantSequence: 2,
      hasNewerHistory: false,
      activeAnchor: { atLatestTail: true },
      transcriptRef: env.transcriptRef,
      transcriptContentRef: env.transcriptContentRef,
      onJumpToTurn: vi.fn<(id: string) => void>(),
    }

    const view = render(
      <LocaleProvider>
        <ConversationTurnTimeline {...baseProps} />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-pact-timeline-dot]')).toHaveLength(2)
    })
    expect(getConversation).toHaveBeenCalledTimes(1)

    // Live streaming delta + active anchor scroll change must NOT trigger another timeline RPC.
    view.rerender(
      <LocaleProvider>
        <ConversationTurnTimeline
          {...baseProps}
          snapshot={makeSnapshot(session, incA, 5, [
            userMsg1,
            userMsg2,
            { ...streamMsg2, content: 'Streaming token 1 + live update', contentRevision: 3 },
          ])}
          activeAnchor={{ atLatestTail: false, userMessageId: u1, sequence: 1 }}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(
        view.container.querySelector('[data-pact-timeline-dot="1"]')?.getAttribute('data-active'),
      ).toBe('true')
    })
    expect(getConversation).toHaveBeenCalledTimes(1)

    // Focus dot #2 to verify live streaming overlay text without re-fetching.
    fireEvent.focus(view.container.querySelector('[data-pact-timeline-dot="2"]')!)
    expect(screen.getByText('Streaming token 1 + live update')).toBeDefined()

    // Incarnation switch invalidates stale cache immediately and degrades quietly on VALIDATION.
    view.rerender(
      <LocaleProvider>
        <ConversationTurnTimeline
          {...baseProps}
          snapshot={makeSnapshot(session, incB, 1, [userMsg1, userMsg2])}
        />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(getConversation).toHaveBeenCalledTimes(2)
      expect(view.container.querySelector('[data-pact-turn-timeline]')).toBeNull()
    })

    // Re-rendering with same unsupported session:incarnation must NOT re-query.
    view.rerender(
      <LocaleProvider>
        <ConversationTurnTimeline
          {...baseProps}
          snapshot={makeSnapshot(session, incB, 2, [userMsg1, userMsg2])}
          latestCompleteAssistantSequence={9}
        />
      </LocaleProvider>,
    )
    expect(getConversation).toHaveBeenCalledTimes(2)
  })

  it('filters retracted Steer M2 and bodyResync gap residents while preserving non-resident persisted replies', async () => {
    const session = makeSession()
    const inc = crypto.randomUUID()
    const u1 = crypto.randomUUID()
    const nonResidentReplyId = crypto.randomUUID()
    const u2 = crypto.randomUUID()
    const retractedM2Id = crypto.randomUUID()
    const retractedTailUserId = crypto.randomUUID()

    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'timeline',
        sessionId: session.id,
        observation: { incarnation: inc, sequence: 15 },
        turns: [
          {
            userMessageId: u1,
            sequence: 1,
            createdAt: timestamp,
            promptPreview: 'Old turn with non-resident reply',
            promptKind: 'text',
            replyMessageId: nonResidentReplyId,
            replyPreview: 'Persisted non-resident answer',
            replyState: 'complete',
          },
          {
            userMessageId: u2,
            sequence: 10,
            createdAt: timestamp,
            promptPreview: 'Turn whose temporary M2 was retracted',
            promptKind: 'text',
            replyState: 'none',
          },
        ],
        hasOlderTurns: false,
      } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
    }))

    const env = setupEnvironment({ locale: 'en', getConversation })
    const staleM2: ConversationMessage = {
      id: retractedM2Id,
      sessionId: session.id,
      role: 'assistant',
      agentId: 'claude',
      replyToMessageId: u2,
      content: 'Stale retracted M2 body',
      contentRevision: 1,
      state: 'complete',
      sequence: 11,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const staleTailUser: ConversationMessage = {
      id: retractedTailUserId,
      sessionId: session.id,
      role: 'user',
      content: 'Retracted rebuild tail prompt',
      contentRevision: 1,
      state: 'complete',
      sequence: 14,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    const messageMeta: ConversationWindow['messageMeta'] = {
      [retractedM2Id]: { hasComments: false, bodyResync: true },
      [retractedTailUserId]: { hasComments: false, bodyResync: true },
    }
    const removedMessageSequences = new Map<string, number>([
      [retractedM2Id, 15],
      [retractedTailUserId, 15],
    ])

    const view = render(
      <LocaleProvider>
        <ConversationTurnTimeline
          session={session}
          visible
          snapshot={makeSnapshot(session, inc, 15, [staleM2, staleTailUser])}
          latestRun={undefined}
          latestCompleteAssistantSequence={2}
          messageMeta={messageMeta}
          removedMessageSequences={removedMessageSequences}
          removedMessagesVersion={1}
          hasNewerHistory={false}
          activeAnchor={{ atLatestTail: true }}
          transcriptRef={env.transcriptRef}
          transcriptContentRef={env.transcriptContentRef}
          onJumpToTurn={vi.fn<(id: string) => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-pact-timeline-dot]')).toHaveLength(2)
    })

    // Turn 1 keeps its non-resident persisted reply preview.
    fireEvent.focus(view.container.querySelector('[data-pact-timeline-dot="1"]')!)
    expect(screen.getByText('Persisted non-resident answer')).toBeDefined()

    // Turn 2 must NOT pick up stale retracted M2, and retractedTailUserId must NOT be appended as Turn 3.
    fireEvent.focus(view.container.querySelector('[data-pact-timeline-dot="2"]')!)
    expect(screen.queryByText('Stale retracted M2 body')).toBeNull()
    expect(screen.queryByText('Retracted rebuild tail prompt')).toBeNull()
  })

  it('cancels pending 75ms first-hover timer on narrow hide, supports roving keyboard navigation + Escape, and triggers localized jump', async () => {
    const session = makeSession()
    const inc = crypto.randomUUID()
    const u1 = crypto.randomUUID()
    const u2 = crypto.randomUUID()
    const u3 = crypto.randomUUID()

    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'timeline',
        sessionId: session.id,
        observation: { incarnation: inc, sequence: 6 },
        turns: [
          {
            userMessageId: u1,
            sequence: 1,
            createdAt: timestamp,
            promptPreview: '第一轮提问',
            promptKind: 'text',
            replyPreview: '第一轮回复',
            replyState: 'complete',
          },
          {
            userMessageId: u2,
            sequence: 3,
            createdAt: timestamp,
            promptPreview: '第二轮提问',
            promptKind: 'text',
            replyPreview: '第二轮回复',
            replyState: 'complete',
          },
          {
            userMessageId: u3,
            sequence: 5,
            createdAt: timestamp,
            promptPreview: '第三轮提问',
            promptKind: 'text',
            replyPreview: '第三轮回复',
            replyState: 'complete',
          },
        ],
        hasOlderTurns: false,
      } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
    }))

    const env = setupEnvironment({ locale: 'zh-Hans', getConversation })
    const onJumpToTurn = vi.fn<(id: string) => void>()

    const view = render(
      <LocaleProvider>
        <ConversationTurnTimeline
          session={session}
          visible
          snapshot={makeSnapshot(session, inc, 6, [
            {
              id: u1,
              sessionId: session.id,
              role: 'user',
              content: '第一轮提问',
              contentRevision: 1,
              state: 'complete',
              sequence: 1,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          ])}
          latestRun={undefined}
          latestCompleteAssistantSequence={6}
          hasNewerHistory={false}
          activeAnchor={{ atLatestTail: true }}
          transcriptRef={env.transcriptRef}
          transcriptContentRef={env.transcriptContentRef}
          onJumpToTurn={onJumpToTurn}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-pact-timeline-dot]')).toHaveLength(3)
    })

    // 1. Arm 75ms first-hover timer then narrow window before 75ms -> timer must be cancelled and stay closed after widening.
    vi.useFakeTimers()
    const dot1 = view.container.querySelector<HTMLButtonElement>('[data-pact-timeline-dot="1"]')!
    fireEvent.pointerEnter(dot1)
    act(() => {
      vi.advanceTimersByTime(40)
    })
    env.state.contentLeft = 210
    act(() => {
      triggerResize()
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    const popover = view.container.querySelector('[data-pact-turn-timeline-popover]')!
    expect(
      view.container.querySelector('[data-pact-turn-timeline]')?.getAttribute('data-fits'),
    ).toBe('false')
    expect(popover.getAttribute('data-open')).toBe('false')

    env.state.contentLeft = 280
    act(() => {
      triggerResize()
    })
    expect(
      view.container.querySelector('[data-pact-turn-timeline]')?.getAttribute('data-fits'),
    ).toBe('true')
    expect(popover.getAttribute('data-open')).toBe('false')
    vi.useRealTimers()

    // 2. Keyboard focus opens popover with zh-Hans counter, Arrow/Home/End move focus, Escape closes, click jumps.
    const dot3 = view.container.querySelector<HTMLButtonElement>('[data-pact-timeline-dot="3"]')!
    act(() => {
      dot3.focus()
    })
    expect(popover.getAttribute('data-open')).toBe('true')
    expect(screen.getByText('3 / 3')).toBeDefined()

    fireEvent.keyDown(dot3, { key: 'Home' })
    expect(document.activeElement).toBe(
      view.container.querySelector('[data-pact-timeline-dot="1"]'),
    )
    expect(screen.getByText('1 / 3')).toBeDefined()

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    const dot2 = view.container.querySelector<HTMLButtonElement>('[data-pact-timeline-dot="2"]')!
    expect(document.activeElement).toBe(dot2)
    expect(screen.getByText('2 / 3')).toBeDefined()

    fireEvent.keyDown(dot2, { key: 'Escape' })
    expect(popover.getAttribute('data-open')).toBe('false')

    fireEvent.click(dot2)
    expect(onJumpToTurn).toHaveBeenCalledWith(u2)
    expect(popover.getAttribute('data-open')).toBe('false')
  })

  it('projects trailing protocol tags out of cached assistant previews and ignores silent clarification micro-turns', async () => {
    const session = makeSession()
    const inc = crypto.randomUUID()
    const u1 = crypto.randomUUID()
    const a1 = crypto.randomUUID()
    const silentClarification = crypto.randomUUID()
    const u2 = crypto.randomUUID()
    const a2 = crypto.randomUUID()

    const getConversation = vi.fn<DesktopBridge['getConversation']>(async () => ({
      ok: true,
      value: {
        scope: 'timeline',
        sessionId: session.id,
        observation: { incarnation: inc, sequence: 5 },
        turns: [
          {
            userMessageId: u1,
            sequence: 1,
            createdAt: timestamp,
            promptPreview: 'Verify projection',
            promptKind: 'text',
            replyMessageId: a1,
            replyPreview: 'Initial timeline reply',
            replyState: 'complete',
          },
          {
            userMessageId: u2,
            sequence: 4,
            createdAt: timestamp,
            promptPreview: 'Second turn',
            promptKind: 'text',
            replyMessageId: a2,
            replyPreview: 'Second reply',
            replyState: 'complete',
          },
        ],
        hasOlderTurns: false,
      } satisfies Extract<ConversationPage, { scope: 'timeline' }>,
    }))

    const env = setupEnvironment({ locale: 'en', getConversation })
    const snapshot = makeSnapshot(session, inc, 5, [
      {
        id: u1,
        sessionId: session.id,
        role: 'user',
        content: 'Verify projection',
        contentRevision: 1,
        state: 'complete',
        sequence: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: a1,
        sessionId: session.id,
        role: 'assistant',
        replyToMessageId: u1,
        content: 'Projected assistant reply.\n<pact_outcome status="done"/>',
        contentRevision: 1,
        state: 'complete',
        sequence: 2,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: silentClarification,
        sessionId: session.id,
        role: 'assistant',
        roleId: 'lead',
        delegationId: '00000000-0000-4000-8000-000000000099',
        replyToMessageId: u1,
        content:
          'Internal single-delegation clarification note\n<pact_lead_clarification>{"decision":"answer"}</pact_lead_clarification>',
        contentRevision: 1,
        state: 'complete',
        sequence: 3,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: u2,
        sessionId: session.id,
        role: 'user',
        content: 'Second turn',
        contentRevision: 1,
        state: 'complete',
        sequence: 4,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      {
        id: a2,
        sessionId: session.id,
        role: 'assistant',
        replyToMessageId: u2,
        content: 'Second reply',
        contentRevision: 1,
        state: 'complete',
        sequence: 5,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ])

    const view = render(
      <LocaleProvider>
        <ConversationTurnTimeline
          session={session}
          visible
          snapshot={snapshot}
          latestRun={undefined}
          latestCompleteAssistantSequence={5}
          hasNewerHistory={false}
          activeAnchor={{ atLatestTail: true }}
          transcriptRef={env.transcriptRef}
          transcriptContentRef={env.transcriptContentRef}
          onJumpToTurn={vi.fn<(id: string) => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelectorAll('[data-pact-timeline-dot]')).toHaveLength(2)
    })

    const dot1 = view.container.querySelector<HTMLButtonElement>('[data-pact-timeline-dot="1"]')!
    act(() => {
      dot1.focus()
    })
    const popover = view.container.querySelector('[data-pact-turn-timeline-popover]')!
    expect(popover.textContent).toContain('Projected assistant reply.')
    expect(popover.textContent).not.toContain('pact_outcome')
    expect(popover.textContent).not.toContain('pact_lead_clarification')
    expect(popover.textContent).not.toContain('Internal single-delegation clarification note')
  })
})
