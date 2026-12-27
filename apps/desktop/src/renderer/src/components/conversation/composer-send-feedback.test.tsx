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
      universalOptions: [],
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

  it.each(['claude', 'codex', 'agy'] as const)(
    'R01/R02/R03 (%s): keeps Turn 2+ AgentRun continuously active across started.patch, pre-session.started phases, and streaming, while releasing on ended/recovery_required',
    async (agentId) => {
      const [{ resolveActiveConversationRun }, { projectConversationTranscriptRows }] =
        await Promise.all([
          import('./conversation-view-helpers.js'),
          import('./transcript-row-projection.js'),
        ])
      const sessionId = '11111111-1111-4111-8111-111111111111'
      const u1Id = '22222222-2222-4222-8222-222222222221'
      const a1Id = '22222222-2222-4222-8222-222222222222'
      const run1Id = '33333333-3333-4333-8333-333333333331'
      const u2Id = '22222222-2222-4222-8222-222222222223'
      const a2Id = '22222222-2222-4222-8222-222222222224'
      const run2Id = '33333333-3333-4333-8333-333333333332'
      const now1 = '2026-12-24T00:00:00.000Z'
      const now2 = '2026-12-24T00:01:00.000Z'
      const session: CollaborationSession = {
        ...makeSession(sessionId),
        settings: {
          lead: {
            agentId,
            model: null,
            effort: null,
            speed: 'native',
            capability: 'write',
            permissionMode: 'ask',
          },
          roles: [defaultBuiltInSessionAdvisorRole(agentId === 'codex' ? 'claude' : 'codex')],
        },
      }
      const u1 = {
        id: u1Id,
        sessionId,
        role: 'user' as const,
        content: `Turn 1 for ${agentId}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 0,
        createdAt: now1,
        updatedAt: now1,
      }
      const a1 = {
        id: a1Id,
        sessionId,
        runId: run1Id,
        replyToMessageId: u1Id,
        role: 'assistant' as const,
        agentId,
        roleId: 'builtin:lead',
        content: `Turn 1 reply from ${agentId}`,
        contentRevision: 1,
        state: 'complete' as const,
        sequence: 1,
        createdAt: now1,
        updatedAt: now1,
      }
      const run1 = {
        id: run1Id,
        sessionId,
        userMessageId: u1Id,
        agentId,
        roleId: 'builtin:lead',
        rolePersistence: 'persistent' as const,
        contextMode: 'incremental_handoff' as const,
        status: 'completed' as const,
        dispatchPhase: 'ended' as const,
        nativeOutcome: 'completed' as const,
        attemptCount: 1,
        settingsRevision: 1,
        model: null,
        effort: null,
        nativeSessionId: `native-${agentId}-1`,
        bindingGeneration: 1,
        createdAt: now1,
        updatedAt: now1,
      }
      const turn1ReadyContext = {
        sessionId,
        agentId,
        roleId: 'builtin:lead',
        nativeSessionId: `native-${agentId}-1`,
        bindingGeneration: 1,
        lastRunId: run1Id,
        state: 'active' as const,
        continuationState: 'ready' as const,
        updatedAt: now1,
      }
      const makeSnapshot = (overrides: {
        messages: import('@pact/contracts').ConversationMessage[]
        runs: import('@pact/contracts').AgentRun[]
        nativeContexts: import('@pact/contracts').NativeAgentContext[]
      }): import('./conversation-window').ConversationViewProjection => ({
        sessionId,
        session,
        draftComments: [],
        commentsRevision: 0,
        activities: [],
        delegations: [],
        sessionControlActions: [],
        observation: { incarnation: sessionId, sequence: 1 },
        ...overrides,
      })

      // 1. After Turn 1 settles, no foreground run is active.
      const settledTurn1 = makeSnapshot({
        messages: [u1, a1],
        runs: [run1],
        nativeContexts: [turn1ReadyContext],
      })
      expect(resolveActiveConversationRun(settledTurn1, run1)).toBeUndefined()
      expect(
        projectConversationTranscriptRows({
          snapshot: settledTurn1,
          messageMeta: undefined,
          sourceMessageId: undefined,
          runArtifacts: undefined,
          activeRun: undefined,
          activeRunHasMessage: false,
          runsById: new Map([[run1.id, run1]]),
          isSideChat: false,
          workflowRestartPaused: false,
          hasNewerHistory: false,
        }),
      ).toHaveLength(2)

      // 2. Turn 2 started.patch arrives (~20ms) while nativeContexts STILL holds Turn 1's ready cursor.
      const u2 = {
        id: u2Id,
        sessionId,
        role: 'user' as const,
        content: `Turn 2 for ${agentId}`,
        contentRevision: 0,
        state: 'complete' as const,
        sequence: 2,
        createdAt: now2,
        updatedAt: now2,
      }
      const run2Starting = {
        ...run1,
        id: run2Id,
        userMessageId: u2Id,
        status: 'starting' as const,
        preparing: true as const,
        dispatchPhase: undefined,
        nativeOutcome: undefined,
        nativeSessionId: undefined,
        createdAt: now2,
        updatedAt: now2,
      }
      const expectedReplyKey = `reply:${u2Id}:${agentId}:${run2Id}`

      // Verify Turn 2 across started.patch, pre-session.started updates (model resolved / early turn.started),
      // session.started, turn.started, and streaming text.delta with ZERO missing frames and same React key.
      const preSessionPhases: Array<{
        label: string
        run: import('@pact/contracts').AgentRun
        context: import('@pact/contracts').NativeAgentContext
      }> = [
        { label: 'started.patch', run: run2Starting, context: turn1ReadyContext },
        {
          label: 'pre-session model resolved',
          run: { ...run2Starting, model: 'test-model' },
          context: turn1ReadyContext,
        },
        {
          label: 'pre-session early turn.started',
          run: {
            ...run2Starting,
            status: 'running',
            dispatchPhase: 'accepted',
            preparing: undefined,
          },
          context: turn1ReadyContext,
        },
        {
          label: 'session.started',
          run: { ...run2Starting, status: 'running', nativeSessionId: `native-${agentId}-1` },
          context: { ...turn1ReadyContext, lastRunId: run2Id, continuationState: 'responding' },
        },
        {
          label: 'turn.started',
          run: {
            ...run2Starting,
            status: 'running',
            dispatchPhase: 'accepted',
            preparing: undefined,
            nativeSessionId: `native-${agentId}-1`,
          },
          context: { ...turn1ReadyContext, lastRunId: run2Id, continuationState: 'responding' },
        },
      ]

      for (const phase of preSessionPhases) {
        const snap = makeSnapshot({
          messages: [u1, a1, u2],
          runs: [run1, phase.run],
          nativeContexts: [phase.context],
        })
        const active = resolveActiveConversationRun(snap, phase.run)
        expect(active?.id, `activeRun missing during ${phase.label}`).toBe(run2Id)
        const rows = projectConversationTranscriptRows({
          snapshot: snap,
          messageMeta: undefined,
          sourceMessageId: undefined,
          runArtifacts: undefined,
          activeRun: active,
          activeRunHasMessage: false,
          runsById: new Map([
            [run1.id, run1],
            [phase.run.id, phase.run],
          ]),
          isSideChat: false,
          workflowRestartPaused: false,
          hasNewerHistory: false,
        })
        expect(rows, `row count mismatch during ${phase.label}`).toHaveLength(4)
        expect(rows[3]?.key).toBe(expectedReplyKey)
        expect(rows[3]?.run?.id).toBe(run2Id)
      }

      // 3. First non-empty streaming delta keeps the exact same React key (zero remount!).
      const a2Streaming = {
        id: a2Id,
        sessionId,
        runId: run2Id,
        replyToMessageId: u2Id,
        role: 'assistant' as const,
        agentId,
        roleId: 'builtin:lead',
        content: `Turn 2 streaming from ${agentId}`,
        contentRevision: 1,
        state: 'streaming' as const,
        sequence: 3,
        createdAt: now2,
        updatedAt: now2,
      }
      const run2Streaming = {
        ...run2Starting,
        status: 'running' as const,
        dispatchPhase: 'accepted' as const,
        preparing: undefined,
        nativeSessionId: `native-${agentId}-1`,
      }
      const streamingSnap = makeSnapshot({
        messages: [u1, a1, u2, a2Streaming],
        runs: [run1, run2Streaming],
        nativeContexts: [
          { ...turn1ReadyContext, lastRunId: run2Id, continuationState: 'responding' },
        ],
      })
      const streamingActive = resolveActiveConversationRun(streamingSnap, run2Streaming)
      expect(streamingActive?.id).toBe(run2Id)
      const streamingRows = projectConversationTranscriptRows({
        snapshot: streamingSnap,
        messageMeta: undefined,
        sourceMessageId: undefined,
        runArtifacts: undefined,
        activeRun: streamingActive,
        activeRunHasMessage: true,
        runsById: new Map<string, import('@pact/contracts').AgentRun>([
          [run1.id, run1],
          [run2Streaming.id, run2Streaming],
        ]),
        isSideChat: false,
        workflowRestartPaused: false,
        hasNewerHistory: false,
      })
      expect(streamingRows).toHaveLength(4)
      expect(streamingRows[3]?.key).toBe(expectedReplyKey)
      expect(streamingRows[3]?.message?.id).toBe(a2Id)

      // 4. R02: Once run2's own root ends (background recording continues), activeRun releases to undefined.
      const run2BackgroundRecording = {
        ...run2Streaming,
        dispatchPhase: 'ended' as const,
        nativeOutcome: 'completed' as const,
      }
      expect(
        resolveActiveConversationRun(
          makeSnapshot({
            messages: [u1, a1, u2, a2Streaming],
            runs: [run1, run2BackgroundRecording],
            nativeContexts: [
              { ...turn1ReadyContext, lastRunId: run2Id, continuationState: 'ready' },
            ],
          }),
          run2BackgroundRecording,
        ),
      ).toBeUndefined()

      // 5. R03: Mid-run recovery_required on run2's own cursor also releases activeRun to undefined.
      expect(
        resolveActiveConversationRun(
          makeSnapshot({
            messages: [u1, a1, u2],
            runs: [run1, run2Streaming],
            nativeContexts: [
              { ...turn1ReadyContext, lastRunId: run2Id, continuationState: 'recovery_required' },
            ],
          }),
          run2Streaming,
        ),
      ).toBeUndefined()
    },
  )
})
