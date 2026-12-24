// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CollaborationSession } from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { composerBridgeFixture } from './composer.test-helper'
import { ComposerIsland } from './ComposerIsland'

const noop = () => undefined
const noopMock = () => vi.fn<() => void>()
const asyncTrueMock = () => vi.fn<() => Promise<boolean>>(async () => true)
const asyncVoidMock = () => vi.fn<() => Promise<void>>(async () => undefined)

function makeSession(id = '11111111-1111-4111-8111-111111111111'): CollaborationSession {
  return {
    id,
    projectId: '22222222-2222-4222-8222-222222222222',
    title: 'Composer Feedback Session',
    titleSource: 'user',
    status: 'idle',
    hasUnread: false,
    activity: { state: 'idle' },
    settingsRevision: 1,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    settings: {
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
        permissionMode: 'ask',
      },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    },
  }
}

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr' as const, revision: 1 },
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped test bridge double.
  window.pact = {
    ...composerBridgeFixture(),
    getLocaleSettings: vi.fn<() => Promise<{ ok: true; value: typeof snapshot }>>(async () => ({
      ok: true as const,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<() => Promise<{ ok: true; value: typeof snapshot }>>(async () => ({
      ok: true as const,
      value: snapshot,
    })),
    onLocaleChanged: vi.fn<() => () => void>(() => noop),
  } as unknown as typeof window.pact
}

function makeComposerProps(
  overrides: Partial<React.ComponentProps<typeof ComposerIsland>> = {},
): React.ComponentProps<typeof ComposerIsland> {
  const session = overrides.session ?? makeSession()
  const onSubmit = vi.fn<() => Promise<void>>(async () => undefined)
  const base: React.ComponentProps<typeof ComposerIsland> = {
    session,
    visible: true,
    isSideChat: false,
    planPanelExpanded: false,
    nativePresentationSuspended: false,
    stoppingBackgroundInQueue: false,
    snapshot: undefined,
    history: {
      window: undefined,
      protectReading: noopMock(),
      readingPositionLost: false,
      readError: undefined,
      retryRead: noopMock(),
      loadingPage: false,
      gapRecoveryPending: false,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: noopMock(),
      retryComments: noopMock(),
      oversizedActivities: {},
      loadOlder: asyncVoidMock(),
      loadLatest: asyncVoidMock(),
      recoverFromGap: asyncVoidMock(),
      historyResyncToken: 0,
      ensureMessage: asyncVoidMock(),
      loadActivities: asyncVoidMock(),
      loadRunArtifacts: asyncVoidMock(),
      closeRunArtifacts: noopMock(),
      loadMoreActivityBody: noopMock(),
      queueActions: {
        pending: false,
        steer: asyncTrueMock(),
        remove: asyncTrueMock(),
        returnToComposer: asyncTrueMock(),
        restoreReturned: asyncTrueMock(),
        resume: asyncTrueMock(),
        setEnabled: vi.fn<(enabled: boolean) => Promise<boolean>>(async () => true),
      },
    },
    runsById: new Map(),
    respondingAgentId: 'claude',
    responseInProgress: false,
    continuationBlocked: false,
    agentActionsEnabled: true,
    effectiveMainSyncEnabled: false,
    composerDisabled: false,
    disabled: false,
    commonComposerBlocked: false,
    mainSyncComposerBlocked: false,
    recoveryLocked: false,
    sending: false,
    stopping: false,
    showStop: false,
    stopLabel: 'Stop',
    showSend: true,
    hasDraft: true,
    isBtwReady: false,
    btwSubmitting: false,
    isMainRoute: false,
    hasUnfinishedTask: false,
    hasReplacement: false,
    queueEnabled: true,
    canSteerQueuedInput: false,
    steerUnavailableReason: '',
    inputTakeover: false,
    decisionTakeover: false,
    decisionSource: undefined,
    decisionKey: undefined,
    decisionMessageId: undefined,
    decisionReply: undefined,
    decisionAnswersReady: false,
    inputGateState: 'open',
    incompleteCanAnswer: false,
    questionDisabled: false,
    planRecovery: undefined,
    nativeRequests: [],
    nativeQuestions: [],
    nativeInputDrafts: {},
    composer: 'Hello Pact',
    composerImages: [],
    choosingImages: false,
    composerMention: undefined,
    composerReturnedInputOperationId: undefined,
    editorValue: { text: 'Hello Pact', skills: [] },
    pactCommandHint: undefined,
    handoffArriveKey: undefined,
    lastMainSync: undefined,
    draftComments: [],
    commentEditorView: undefined,
    commentDraftsView: undefined,
    skillComposer: {
      query: undefined,
      options: [],
      pactOptions: [],
      visibleOptions: [],
      agents: [],
      pages: {},
      errors: {},
      loading: false,
      active: 0,
      revealActive: false,
      setActive: noopMock(),
      update: noopMock(),
      choose: vi.fn<() => undefined>(() => undefined),
      more: vi.fn<() => Promise<void>>(async () => undefined),
      canMore: () => false,
      canPrevious: () => false,
      rangeLabel: () => '',
      close: noopMock(),
      warning: undefined,
      checking: false,
      hasMore: false,
    },
    skillMenuOpen: false,
    activeSkillId: undefined,
    mentionQuery: undefined,
    filteredMentionOptions: [],
    mentionListOpen: false,
    mentionListId: 'mention-list',
    activeMentionIndex: 0,
    activeMentionId: undefined,
    sessionSettingsSaving: false,
    queueDockRef: createRef<HTMLDivElement>(),
    composerRef: createRef(),
    onStopBackground: asyncTrueMock(),
    onOpenSetup: noopMock(),
    onReturnQueueMessageToComposer: asyncTrueMock(),
    onRespondNativeInput: asyncTrueMock(),
    onNativeInputDraftChange: noopMock(),
    onSubmitAnswers: asyncVoidMock(),
    onRequestStop: asyncTrueMock(),
    onOpenProjectFile: noopMock(),
    onOpenSkillDocument: noopMock(),
    onNotice: noopMock(),
    onAddComposerImages: asyncVoidMock(),
    onChooseComposerImages: asyncVoidMock(),
    onRemoveComposerImage: noopMock(),
    onOpenImageGallery: noopMock(),
    onAcceptComposerDocument: vi.fn<() => boolean>(() => true),
    onCursorChanged: noopMock(),
    onUpdateComposer: noopMock(),
    onChooseSkill: noopMock(),
    onChooseMention: noopMock(),
    onChooseTerminalMention: noopMock(),
    onRemoveComposerTerminalAttachment: noopMock(),
    onFocusTerminal: noopMock(),
    onChooseFileMention: noopMock(),
    onTriggerMention: noopMock(),
    onDismissMentionMenu: noopMock(),
    onClearMentionQuery: noopMock(),
    onActiveMentionIndexChange: noopMock(),
    onSubmit,
    onOpenBtwSideChat: undefined,
    onSyncToMain: undefined,
    onViewMainMessage: undefined,
    onDismissMainSync: noopMock(),
    onSaveSessionPermission: undefined,
    onSaveSessionSpeed: undefined,
    onOpenSessionSettings: noopMock(),
    onInputHeightDelta: noopMock(),
  }
  return Object.assign(base, overrides)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Module 2 Frontend: Composer 150ms anti-flicker spinner & double-submit lock (R08)', () => {
  it('locks submit immediately at t=0 across click, Enter, and Cmd/Ctrl+Enter, delays spinner by 150ms, and prevents flicker on fast sends', () => {
    vi.useFakeTimers()
    const originalPact = window.pact
    try {
      stubLocale('en')
      const onSubmit = vi.fn<() => Promise<void>>(async () => undefined)
      const props = makeComposerProps({ sending: false, disabled: false, onSubmit })
      const view = render(
        <LocaleProvider>
          <ComposerIsland {...props} />
        </LocaleProvider>,
      )

      const sendButton = screen.getByRole('button', { name: 'Send message' })
      expect(sendButton.hasAttribute('disabled')).toBe(false)
      expect(sendButton.getAttribute('data-sending-spinner')).toBeNull()

      // Switch to sending=true (t=0): disabled immediately, aria-busy immediately, NO spinner yet!
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} sending disabled />
        </LocaleProvider>,
      )
      const sendingButton = screen.getByRole('button', { name: 'Sending…' })
      expect(sendingButton.hasAttribute('disabled')).toBe(true)
      expect(sendingButton.getAttribute('aria-busy')).toBe('true')
      expect(sendingButton.getAttribute('data-sending-spinner')).toBeNull()

      // Rapid duplicate triggers via click, Enter, and Cmd/Ctrl+Enter MUST all be ignored!
      fireEvent.click(sendingButton)
      const editor = screen.getByRole('combobox', { name: 'Message' })
      fireEvent.keyDown(editor, { key: 'Enter' })
      fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })
      expect(onSubmit).not.toHaveBeenCalled()

      // Fast warm send finishes at t=80ms (<150ms): spinner NEVER flickers!
      act(() => {
        vi.advanceTimersByTime(80)
      })
      expect(sendingButton.getAttribute('data-sending-spinner')).toBeNull()
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} sending={false} disabled={false} />
        </LocaleProvider>,
      )
      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(
        screen.getByRole('button', { name: 'Send message' }).getAttribute('data-sending-spinner'),
      ).toBeNull()

      // Slow send stays sending past 150ms: no spinner at 149ms, swaps in-place at 150ms!
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} sending disabled />
        </LocaleProvider>,
      )
      act(() => {
        vi.advanceTimersByTime(149)
      })
      expect(
        screen.getByRole('button', { name: 'Sending…' }).getAttribute('data-sending-spinner'),
      ).toBeNull()

      act(() => {
        vi.advanceTimersByTime(1)
      })
      const spinningBtn = screen.getByRole('button', { name: 'Sending…' })
      expect(spinningBtn.getAttribute('data-sending-spinner')).toBe('true')
      expect(spinningBtn.querySelector('svg')?.getAttribute('class')).toContain(
        'motion-reduce:animate-none',
      )
      // In-place icon swap only — no extra visible text injected inside the icon button!
      expect(spinningBtn.textContent).toBe('')

      // When isMainRoute is true (renders CornerUpLeft rather than spinner), data-sending-spinner MUST NOT be set.
      view.rerender(
        <LocaleProvider>
          <ComposerIsland
            {...props}
            isSideChat
            isMainRoute
            effectiveMainSyncEnabled
            sending
            disabled
          />
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'Send to main' }).getAttribute('data-sending-spinner'),
      ).toBeNull()

      // Switching session.id clears spinner immediately and restarts cleanly without timer leak!
      const session2 = makeSession('33333333-3333-4333-8333-333333333333')
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} session={session2} sending={false} disabled={false} />
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'Send message' }).getAttribute('data-sending-spinner'),
      ).toBeNull()

      // Unmount while sending cancels pending 150ms timer cleanly.
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} session={session2} sending disabled />
        </LocaleProvider>,
      )
      view.unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      cleanup()
      window.pact = originalPact
    }
  })

  it('keeps Queue/Stop unaffected while responseInProgress is active and localizes sending aria-label in zh-Hans', async () => {
    const originalPact = window.pact
    try {
      stubLocale('zh-Hans')
      const onRequestStop = asyncTrueMock()
      const onSubmit = vi.fn<() => Promise<void>>(async () => undefined)
      const props = makeComposerProps({
        responseInProgress: true,
        showStop: true,
        stopLabel: '停止',
        sending: false,
        disabled: false,
        queueEnabled: true,
        onRequestStop,
        onSubmit,
      })

      const view = render(
        <LocaleProvider>
          <ComposerIsland {...props} />
        </LocaleProvider>,
      )

      const sendWhileWorking = await screen.findByRole('button', { name: '发送消息' })
      expect(sendWhileWorking.hasAttribute('disabled')).toBe(false)
      fireEvent.click(sendWhileWorking)
      expect(onSubmit).toHaveBeenCalledTimes(1)

      const stopButton = screen.getByRole('button', { name: '停止' })
      expect(stopButton.hasAttribute('disabled')).toBe(false)
      fireEvent.click(stopButton)
      expect(onRequestStop).toHaveBeenCalledTimes(1)

      // While sending=true in zh-Hans, aria-label switches to localized 发送中…
      view.rerender(
        <LocaleProvider>
          <ComposerIsland {...props} sending disabled />
        </LocaleProvider>,
      )
      await waitFor(() =>
        expect(screen.getByRole('button', { name: '发送中…' }).hasAttribute('disabled')).toBe(true),
      )
      view.unmount()
    } finally {
      cleanup()
      window.pact = originalPact
    }
  })

  it('R11: projects same-key optimistic user row + Preparing… placeholder and deduplicates seamlessly when authoritative message arrives', async () => {
    const { projectConversationTranscriptRows } = await import('./transcript-row-projection.js')
    const clientMessageId = '55555555-5555-4555-8555-555555555555'
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const pending = {
      kind: 'message' as const,
      operationId: 'op-1',
      clientMessageId,
      content: 'Optimize baseline snapshot',
      composerSnapshot: 'Optimize baseline snapshot',
      sourceDocument: { text: 'Optimize baseline snapshot' },
      imageIds: [],
      commentIds: [],
      expectedCommentsRevision: 0,
      optimistic: {
        createdAt: '2026-12-24T00:00:00.000Z',
        targetAgentId: 'agy' as const,
        showAgentPlaceholder: true,
      },
    }

    // 1. Pre-ACK: appends same-key user row (`message:${clientMessageId}`) + preparing agent row.
    const preAckRows = projectConversationTranscriptRows({
      snapshot: undefined,
      messageMeta: undefined,
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
      optimisticSubmission: pending,
      leadAgentId: 'agy',
    })
    expect(preAckRows).toHaveLength(2)
    expect(preAckRows[0]?.key).toBe(`message:${clientMessageId}`)
    expect(preAckRows[0]?.optimistic).toBe(true)
    expect(preAckRows[0]?.message?.content).toBe('Optimize baseline snapshot')
    expect(preAckRows[1]?.key).toBe(`reply:${clientMessageId}:agy:optimistic`)
    expect(preAckRows[1]?.optimistic).toBe(true)
    expect(preAckRows[1]?.run?.preparing).toBe(true)

    // 2. When viewing older history (`hasNewerHistory: true`), optimistic rows are NOT projected.
    const historicalRows = projectConversationTranscriptRows({
      snapshot: undefined,
      messageMeta: undefined,
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: true,
      optimisticSubmission: pending,
      leadAgentId: 'agy',
    })
    expect(historicalRows).toHaveLength(0)

    // 3. Once authoritative message with the same clientMessageId lands, zero duplicate rows exist!
    const postAckRows = projectConversationTranscriptRows({
      snapshot: {
        sessionId,
        session: makeSession(sessionId),
        draftComments: [],
        commentsRevision: 0,
        messages: [
          {
            id: clientMessageId,
            sessionId,
            role: 'user',
            content: 'Optimize baseline snapshot',
            contentRevision: 0,
            state: 'complete',
            sequence: 1,
            createdAt: '2026-12-24T00:00:00.000Z',
            updatedAt: '2026-12-24T00:00:00.000Z',
          },
        ],
        runs: [],
        activities: [],
        nativeContexts: [],
        delegations: [],
        sessionControlActions: [],
        observation: { incarnation: '11111111-1111-4111-8111-111111111111', sequence: 1 },
      },
      messageMeta: undefined,
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
      optimisticSubmission: pending,
      leadAgentId: 'agy',
    })
    const matchingUserRows = postAckRows.filter((row) => row.message?.id === clientMessageId)
    expect(matchingUserRows).toHaveLength(1)
    expect(matchingUserRows[0]?.key).toBe(`message:${clientMessageId}`)
    expect(matchingUserRows[0]?.optimistic).toBeUndefined()
  })

  it('review-final F1: discards IME composition started during readOnly optimistic mask and restores draft without overwrite on send failure', async () => {
    stubLocale('en')
    const prevRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 0, 16),
    })
    try {
      const { ComposerEditor } = await import('./ComposerEditor')
      const onChange = vi.fn<() => boolean>(() => true)
      const editorRef = createRef<import('./ComposerEditor').ComposerEditorHandle>()
      const emptyMasked = { text: '', skills: [] }
      const restoredDraft = { text: 'Original unsent draft', skills: [] }

      const { container, rerender } = render(
        <LocaleProvider>
          <ComposerEditor
            value={emptyMasked}
            disabled={false}
            readOnly
            placeholder="Message..."
            onChange={onChange}
            onCursor={noop}
            onKeyDown={noop}
            onSkillOpen={noop}
            onNotice={noop}
            editorRef={editorRef}
            expanded={false}
          />
        </LocaleProvider>,
      )

      const host = container.querySelector<HTMLElement>('[contenteditable="true"]')!
      expect(host).toBeTruthy()
      host.focus()

      // User starts CJK/IME composition while readOnly mask is active during in-flight send.
      fireEvent.compositionStart(host)
      host.textContent = 'ni'
      fireEvent.input(host)

      // Send fails while composing -> readOnly clears and external value reverts to original draft.
      rerender(
        <LocaleProvider>
          <ComposerEditor
            value={restoredDraft}
            disabled={false}
            readOnly={false}
            placeholder="Message..."
            onChange={onChange}
            onCursor={noop}
            onKeyDown={noop}
            onSkillOpen={noop}
            onNotice={noop}
            editorRef={editorRef}
            expanded={false}
          />
        </LocaleProvider>,
      )

      // IME commits preedit -> MUST discard preedit and re-project restored draft without calling onChange!
      fireEvent.compositionEnd(host)
      expect(onChange).not.toHaveBeenCalled()
      expect(host.textContent).toBe('Original unsent draft')
      expect(editorRef.current?.document().text).toBe('Original unsent draft')
    } finally {
      if (prevRect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', prevRect)
      else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
    }
  })

  it('review-final F2: keeps returned-input Restore/Dismiss buttons and @/image buttons disabled while sending, and projects explicit agent route crest', async () => {
    stubLocale('en')
    const { projectConversationTranscriptRows } = await import('./transcript-row-projection')
    const sessionId = '11111111-1111-4111-8111-111111111111'
    const clientMessageId = '33333333-3333-4333-8333-333333333333'

    // 1. Explicit non-Lead agent route projects the targeted agent crest, not Lead.
    const rows = projectConversationTranscriptRows({
      snapshot: undefined,
      messageMeta: undefined,
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
      optimisticSubmission: {
        kind: 'message',
        sourceDocument: { text: 'Route directly to Codex', skills: [] },
        imageIds: [],
        composerRevision: 1,
        routeIntent: 'explicit',
        operationId: '44444444-4444-4444-8444-444444444444',
        content: 'Route directly to Codex',
        composerSnapshot: 'Route directly to Codex',
        commentIds: [],
        expectedCommentsRevision: 0,
        clientMessageId,
        route: { type: 'agent', agentId: 'codex' },
        optimistic: {
          createdAt: '2026-12-24T00:00:00.000Z',
          targetAgentId: 'codex',
          showAgentPlaceholder: true,
        },
      },
      leadAgentId: 'claude',
    })
    expect(rows).toHaveLength(2)
    expect(rows[1]?.run?.agentId).toBe('codex')

    // 2. While sending, Restore/Dismiss on returnedInput and @/image toolbar buttons stay disabled.
    const baseProps = makeComposerProps({
      sending: true,
      composer: '',
      editorValue: { text: '', skills: [] },
      onTriggerMention: noop,
      onChooseComposerImages: asyncVoidMock(),
    })
    render(
      <LocaleProvider>
        <ComposerIsland
          {...baseProps}
          history={{
            ...baseProps.history,
            window: {
              view: {
                sessionId,
                session: makeSession(sessionId),
                draftComments: [],
                commentsRevision: 0,
                messages: [],
                runs: [],
                activities: [],
                nativeContexts: [],
                delegations: [],
                sessionControlActions: [],
                observation: {
                  incarnation: '11111111-1111-4111-8111-111111111111',
                  sequence: 1,
                },
                rebuildInputRecovery: {
                  operationId: '55555555-5555-4555-8555-555555555555',
                  agentId: 'claude',
                  messageId: '66666666-6666-4666-8666-666666666666',
                  bindingGeneration: 1,
                  state: 'pending',
                  route: { type: 'agent', agentId: 'claude' },
                  commentIds: [],
                },
              },
              messageMeta: {},
              activityMeta: {},
              activityBodyResync: {},
              activitySegments: {},
              activitySegmentClock: 0,
              sentCommentsByMessage: {},
              loadedCommentMessageIds: {},
              hasOlder: false,
              hasNewer: false,
            },
          }}
        />
      </LocaleProvider>,
    )
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: /Restore to input/iu }).disabled,
    ).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Dismiss/iu }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Mention/iu }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Add images/iu }).disabled).toBe(
      true,
    )
  })
})
