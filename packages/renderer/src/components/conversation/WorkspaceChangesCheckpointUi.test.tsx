// @vitest-environment jsdom
import type { ComponentProps } from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationMessage,
  ConversationPage,
  DesktopBridge,
  SessionCheckpoint,
  WorkspaceChangeSet,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { composerBridgeFixture } from './composer.test-helper'
import { windowFromPage } from './conversation-window'
import { ConversationView } from './ConversationView'

type MessagePage = Extract<ConversationPage, { scope: 'messages' }>
type ListCheckpointsFn = NonNullable<DesktopBridge['listSessionCheckpoints']>

vi.mock('@tanstack/react-virtual', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-virtual')>()
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) =>
      actual.useVirtualizer({
        ...options,
        initialRect: { width: 900, height: 2400 },
        observeElementRect: (_instance, callback) => {
          callback({ width: 900, height: 2400 })
          return () => undefined
        },
        observeElementOffset: (_owner, callback) => {
          callback(0, false)
          return () => undefined
        },
        measureElement: () => 180,
        scrollToFn: () => undefined,
      }),
  }
})

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value: vi.fn<(this: HTMLElement) => void>(),
  })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0),
  )
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeSession(sessionId: string, projectId: string) {
  const timestamp = '2026-11-30T00:00:00.000Z'
  return {
    id: sessionId,
    projectId,
    title: 'Checkpoint UI Test Session',
    titleSource: 'local' as const,
    status: 'idle' as const,
    activity: { state: 'idle' as const },
    hasUnread: false,
    settings: {
      lead: { agentId: 'claude' as const, model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('codex' as const)],
    },
    settingsRevision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function makeChangeSet(
  sessionId: string,
  projectId: string,
  runId: string,
  overrides: Partial<WorkspaceChangeSet> = {},
): WorkspaceChangeSet {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    runId,
    sessionId,
    projectId,
    agentId: 'claude',
    state: 'ready',
    revision: 1,
    preCheckpointId: crypto.randomUUID(),
    postCheckpointId: crypto.randomUUID(),
    fileCount: 2,
    undoableFileCount: 2,
    additions: 12,
    deletions: 4,
    countsAvailable: true,
    undoUnavailableReason: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    finalizedAt: '2026-11-30T00:00:05.000Z',
    ...overrides,
  }
}

function makeRun(
  sessionId: string,
  userMessageId: string,
  workspaceChanges?: WorkspaceChangeSet,
  overrides: Partial<AgentRun> = {},
): AgentRun {
  const id = overrides.id ?? workspaceChanges?.runId ?? crypto.randomUUID()
  return {
    id,
    sessionId,
    userMessageId,
    agentId: 'claude',
    contextMode: 'incremental_handoff',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: 'claude-opus-4-6',
    effort: 'high',
    dispatchPhase: 'ended',
    nativeOutcome: 'completed',
    nativeEffectsState: 'settled',
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:05.000Z',
    ...(workspaceChanges ? { workspaceChanges } : {}),
    ...overrides,
  }
}

function makeCheckpoint(
  sessionId: string,
  projectId: string,
  sequence: number,
  kind: SessionCheckpoint['kind'],
  overrides: Partial<SessionCheckpoint> = {},
): SessionCheckpoint {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    sessionId,
    projectId,
    runId: overrides.runId ?? null,
    sequence,
    kind,
    refName: `refs/pact/checkpoints/${sessionId}/${sequence}`,
    commitOid: 'a'.repeat(40),
    treeOid: 'b'.repeat(40),
    headCommitOid: 'c'.repeat(40),
    pinned: false,
    sourceCheckpointId: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  }
}

function makeMessagePage(
  session: ReturnType<typeof makeSession>,
  messages: ConversationMessage[],
  runs: AgentRun[],
  options: { hasOlder?: boolean; hasNewer?: boolean; latestRun?: AgentRun | undefined } = {},
): MessagePage {
  return {
    scope: 'messages',
    sessionId: session.id,
    observation: { incarnation: crypto.randomUUID(), sequence: 1 },
    header: {
      session,
      commentsRevision: 0,
      sessionIssues: { sessionId: session.id, inputGate: 'open', agents: [] },
      ...(options.latestRun ? { latestRun: options.latestRun } : {}),
    },
    messages: messages.map((message) => ({
      kind: 'complete' as const,
      message,
      hasComments: false,
      bodyBytes: new TextEncoder().encode(message.content).byteLength,
      bodyChars: message.content.length,
    })),
    runs,
    runArtifacts: runs
      .filter((run) => Boolean(run.workspaceChanges))
      .map((run) => ({
        userMessageId: run.userMessageId,
        agentId: run.agentId,
        latestRunId: run.id,
        totalCount: 1,
      })),
    hasOlder: options.hasOlder ?? false,
    hasNewer: options.hasNewer ?? false,
  }
}

function makeConversationProps(
  session: ReturnType<typeof makeSession>,
  page: MessagePage,
  overrides: {
    onRequestRestoreCheckpoint?: (
      checkpointId: string,
      options?: { fromForkedDivider?: boolean },
    ) => void
    onNotice?: (message: string) => void
  } = {},
): ComponentProps<typeof ConversationView> {
  const win = windowFromPage(page)
  const noop = vi.fn<() => void>()
  const load = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const complete = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  return {
    session,
    snapshot: win.view,
    visible: true,
    composer: '',
    loading: false,
    sending: false,
    stopping: false,
    agentActionsEnabled: true,
    history: {
      window: win,
      protectReading: noop,
      readingPositionLost: false,
      loadingPage: false,
      gapRecoveryPending: false,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: noop,
      retryComments: noop,
      retryRead: noop,
      oversizedActivities: {},
      loadOlder: load,
      loadLatest: load,
      recoverFromGap: load,
      historyResyncToken: 0,
      ensureMessage: load,
      loadActivities: load,
      loadRunArtifacts: load,
      closeRunArtifacts: noop,
      loadMoreActivityBody: noop,
    },
    onComposerChange: noop,
    onComposerMentionChange: noop,
    onSend: complete,
    onSaveCommentDraft: complete,
    onRemoveCommentDraft: complete,
    onOpenComment: noop,
    onNotice: overrides.onNotice ?? noop,
    onStop: complete,
    onRespondNativePermission: complete,
    onRespondNativeInput: complete,
    nativeInputDrafts: {},
    onNativeInputDraftChange: noop,
    onUndoWorkspaceChanges: complete,
    onUndoWorkspaceFile: complete,
    onRequestRestoreCheckpoint: overrides.onRequestRestoreCheckpoint,
    onOpenWorkspaceChanges: noop,
    onPrepareWorkspaceChanges: () => 1,
    onOpenProjectFile: noop,
    onOpenSkillDocument: noop,
    onOpenSessionSettings: noop,
    onForkSessionCreated: noop,
    onForkSessionStarted: () => ({ selectionEpoch: 1, openingId: 'o1' }),
  }
}

describe('Workspace checkpoint UI invariants (High #3, Medium #6, hairline divider)', () => {
  it('paginates listSessionCheckpoints past 64 items for recovery banner and guards session switch (High #3)', async () => {
    const projectId = crypto.randomUUID()
    const sessionA = makeSession(crypto.randomUUID(), projectId)
    const sessionB = makeSession(crypto.randomUUID(), projectId)
    const userMsgId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const recoveryChangeSet = makeChangeSet(sessionA.id, projectId, runId, {
      state: 'recovery_required',
    })
    const run = makeRun(sessionA.id, userMsgId, recoveryChangeSet)

    const pageA = makeMessagePage(
      sessionA,
      [
        {
          id: userMsgId,
          sessionId: sessionA.id,
          role: 'user',
          content: 'Apply fix',
          contentRevision: 0,
          state: 'complete',
          sequence: 0,
          createdAt: '2026-11-30T00:00:00.000Z',
          updatedAt: '2026-11-30T00:00:00.000Z',
        },
        {
          id: crypto.randomUUID(),
          sessionId: sessionA.id,
          runId,
          role: 'assistant',
          agentId: 'claude',
          content: 'Edited files.',
          contentRevision: 0,
          state: 'complete',
          sequence: 1,
          createdAt: '2026-11-30T00:00:05.000Z',
          updatedAt: '2026-11-30T00:00:05.000Z',
        },
      ],
      [run],
      { latestRun: run },
    )

    const oldProtective = makeCheckpoint(sessionA.id, projectId, 5, 'protective_restore')
    const newestProtective = makeCheckpoint(sessionA.id, projectId, 66, 'protective_restore')
    const listSessionCheckpoints = vi.fn<ListCheckpointsFn>(async (input) => {
      if (!input.afterSequence) {
        return {
          ok: true,
          value: {
            sessionId: input.sessionId,
            gitSupported: true,
            unavailableReason: null,
            checkpoints: [
              makeCheckpoint(input.sessionId, projectId, 1, 'task_baseline'),
              oldProtective,
            ],
            nextSequence: 64,
          },
        }
      }
      return {
        ok: true,
        value: {
          sessionId: input.sessionId,
          gitSupported: true,
          unavailableReason: null,
          checkpoints: [newestProtective],
          nextSequence: null,
        },
      }
    })

    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      listSessionCheckpoints,
    })

    const onRequestRestoreCheckpoint = vi.fn<(checkpointId: string) => void>()
    const onNotice = vi.fn<(message: string) => void>()
    render(
      <ConversationView
        {...makeConversationProps(sessionA, pageA, { onRequestRestoreCheckpoint, onNotice })}
      />,
    )

    const banner = await screen.findByText('Workspace changes need recovery')
    expect(banner).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Restore snapshot' }))

    await waitFor(() =>
      expect(onRequestRestoreCheckpoint).toHaveBeenCalledWith(newestProtective.id),
    )
    expect(listSessionCheckpoints).toHaveBeenCalledTimes(2)
    expect(listSessionCheckpoints).toHaveBeenNthCalledWith(2, {
      sessionId: sessionA.id,
      afterSequence: 64,
    })

    // Switching sessions mid-flight must NOT trigger stale restore modal or toast.
    cleanup()
    const deferred = Promise.withResolvers<Awaited<ReturnType<ListCheckpointsFn>>>()
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      listSessionCheckpoints: vi.fn<ListCheckpointsFn>(() => deferred.promise),
    })
    onRequestRestoreCheckpoint.mockClear()
    onNotice.mockClear()

    const pageB = makeMessagePage(sessionB, [], [])
    const view = render(
      <ConversationView
        {...makeConversationProps(sessionA, pageA, { onRequestRestoreCheckpoint, onNotice })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Restore snapshot' }))

    view.rerender(
      <ConversationView
        {...makeConversationProps(sessionB, pageB, { onRequestRestoreCheckpoint, onNotice })}
      />,
    )

    await act(async () => {
      deferred.resolve({
        ok: true,
        value: {
          sessionId: sessionA.id,
          gitSupported: true,
          unavailableReason: null,
          checkpoints: [newestProtective],
          nextSequence: null,
        },
      })
    })
    expect(onRequestRestoreCheckpoint).not.toHaveBeenCalled()
    expect(onNotice).not.toHaveBeenCalled()
  })

  it('shows Restore on all older-page cards when scrolled up (hasNewer: true) and latestRun has no file edits (Medium #6)', async () => {
    const projectId = crypto.randomUUID()
    const session = makeSession(crypto.randomUUID(), projectId)
    const user1Id = crypto.randomUUID()
    const user2Id = crypto.randomUUID()
    const run1Id = crypto.randomUUID()
    const run2Id = crypto.randomUUID()
    const run10Id = crypto.randomUUID()
    const run11Id = crypto.randomUUID()

    const cs1 = makeChangeSet(session.id, projectId, run1Id, {
      postCheckpointId: crypto.randomUUID(),
      finalizedAt: '2026-11-30T00:01:00.000Z',
    })
    const cs2 = makeChangeSet(session.id, projectId, run2Id, {
      postCheckpointId: crypto.randomUUID(),
      finalizedAt: '2026-11-30T00:02:00.000Z',
    })
    const run1 = makeRun(session.id, user1Id, cs1, {
      id: run1Id,
      createdAt: '2026-11-30T00:01:00.000Z',
    })
    const run2 = makeRun(session.id, user2Id, cs2, {
      id: run2Id,
      createdAt: '2026-11-30T00:02:00.000Z',
    })
    // Run #11 is a plain Q&A latestRun with NO workspaceChanges; Run #10 (with changes) is off-window.
    const latestRunTextOnly = makeRun(session.id, crypto.randomUUID(), undefined, {
      id: run11Id,
      createdAt: '2026-11-30T00:11:00.000Z',
    })

    const messages: ConversationMessage[] = [
      {
        id: user1Id,
        sessionId: session.id,
        role: 'user',
        content: 'First edit',
        contentRevision: 0,
        state: 'complete',
        sequence: 0,
        createdAt: '2026-11-30T00:01:00.000Z',
        updatedAt: '2026-11-30T00:01:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        sessionId: session.id,
        runId: run1Id,
        role: 'assistant',
        agentId: 'claude',
        content: 'Done 1.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: '2026-11-30T00:01:05.000Z',
        updatedAt: '2026-11-30T00:01:05.000Z',
      },
      {
        id: user2Id,
        sessionId: session.id,
        role: 'user',
        content: 'Second edit',
        contentRevision: 0,
        state: 'complete',
        sequence: 2,
        createdAt: '2026-11-30T00:02:00.000Z',
        updatedAt: '2026-11-30T00:02:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        sessionId: session.id,
        runId: run2Id,
        role: 'assistant',
        agentId: 'claude',
        content: 'Done 2.',
        contentRevision: 0,
        state: 'complete',
        sequence: 3,
        createdAt: '2026-11-30T00:02:05.000Z',
        updatedAt: '2026-11-30T00:02:05.000Z',
      },
    ]

    const listSessionCheckpoints = vi.fn<ListCheckpointsFn>(async () => ({
      ok: true,
      value: {
        sessionId: session.id,
        gitSupported: true,
        unavailableReason: null,
        checkpoints: [
          makeCheckpoint(session.id, projectId, 1, 'turn_settled', {
            id: cs1.postCheckpointId!,
            runId: run1Id,
          }),
          makeCheckpoint(session.id, projectId, 2, 'turn_settled', {
            id: cs2.postCheckpointId!,
            runId: run2Id,
          }),
          makeCheckpoint(session.id, projectId, 10, 'turn_settled', {
            runId: run10Id,
          }),
        ],
        nextSequence: null,
      },
    }))
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      listSessionCheckpoints,
    })

    const olderPage = makeMessagePage(session, messages, [run2, run1], {
      hasNewer: true,
      latestRun: latestRunTextOnly,
    })

    render(
      <ConversationView
        {...makeConversationProps(session, olderPage, {
          onRequestRestoreCheckpoint: vi.fn<() => void>(),
        })}
      />,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(2))

    // Tail view (`hasNewer: false`) omits Restore on the latest card (run2) while keeping it on run1.
    cleanup()
    const tailPage = makeMessagePage(session, messages, [run2, run1], {
      hasNewer: false,
      latestRun: run2,
    })
    render(
      <ConversationView
        {...makeConversationProps(session, tailPage, {
          onRequestRestoreCheckpoint: vi.fn<() => void>(),
        })}
      />,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(1))
  })

  it('renders minimal hairline restore divider with Undo restore when forkedSessionId is present', async () => {
    const projectId = crypto.randomUUID()
    const session = makeSession(crypto.randomUUID(), projectId)
    const protectiveId = crypto.randomUUID()
    const targetId = crypto.randomUUID()
    const forkedSessionId = crypto.randomUUID()

    const page = makeMessagePage(
      session,
      [
        {
          id: crypto.randomUUID(),
          sessionId: session.id,
          role: 'system',
          content: 'Restored 3 files',
          contentRevision: 0,
          state: 'complete',
          sequence: 0,
          workspaceRestore: {
            targetCheckpointId: targetId,
            protectiveCheckpointId: protectiveId,
            protectiveCheckpointAvailable: true,
            appliedFileCount: 3,
            forkedSessionId,
          },
          createdAt: '2026-11-30T00:00:00.000Z',
          updatedAt: '2026-11-30T00:00:00.000Z',
        },
      ],
      [],
    )

    vi.stubGlobal('pact', composerBridgeFixture())
    const onRequestRestoreCheckpoint =
      vi.fn<(checkpointId: string, options?: { fromForkedDivider?: boolean }) => void>()
    render(
      <ConversationView
        {...makeConversationProps(session, page, { onRequestRestoreCheckpoint })}
      />,
    )

    const undoButton = await screen.findByRole('button', { name: 'Undo restore' })
    if (!(undoButton instanceof HTMLButtonElement)) {
      throw new Error('Expected Undo restore button element')
    }
    await waitFor(() => expect(undoButton.disabled).toBe(false))
    fireEvent.click(undoButton)
    expect(onRequestRestoreCheckpoint).toHaveBeenCalledWith(protectiveId, {
      fromForkedDivider: true,
    })
  })

  it('disables Undo and hides Restore on earlier-workspace change cards using numeric workspaceGeneration', async () => {
    const sessionId = crypto.randomUUID()
    const projectId = crypto.randomUUID()
    const session = { ...makeSession(sessionId, projectId), workspaceGeneration: 1 }
    const userMsgId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const oldChangeSet = makeChangeSet(sessionId, projectId, runId, {
      workspaceGeneration: 0,
      undoableFileCount: 0,
      undoUnavailableReason: 'Changes from an earlier workspace are read-only.',
    })
    const run = makeRun(sessionId, userMsgId, oldChangeSet, { id: runId })
    const messages: ConversationMessage[] = [
      {
        id: userMsgId,
        sessionId,
        role: 'user',
        content: 'Edit on Main before promotion',
        contentRevision: 0,
        state: 'complete',
        sequence: 0,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId,
        replyToMessageId: userMsgId,
        role: 'assistant',
        agentId: 'claude',
        content: 'Done on Main.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: '2026-11-30T00:00:05.000Z',
        updatedAt: '2026-11-30T00:00:05.000Z',
      },
    ]
    const page = makeMessagePage(session, messages, [run], { latestRun: run })
    vi.stubGlobal('pact', composerBridgeFixture())
    const onRequestRestoreCheckpoint = vi.fn<() => void>()
    render(
      <ConversationView
        {...makeConversationProps(session, page, { onRequestRestoreCheckpoint })}
      />,
    )

    const undoButton = await screen.findByRole('button', { name: 'Undo' })
    if (!(undoButton instanceof HTMLButtonElement)) {
      throw new Error('Expected Undo button element')
    }
    expect(undoButton.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
    expect(screen.getByText('Changes from an earlier workspace are read-only.')).toBeTruthy()
  })

  it('renders localized cross-HEAD Undo unavailable tooltip in both en and zh-Hans (R14)', async () => {
    const sessionId = crypto.randomUUID()
    const projectId = crypto.randomUUID()
    const session = makeSession(sessionId, projectId)
    const userMsgId = crypto.randomUUID()
    const runId = crypto.randomUUID()
    const crossHeadSet = makeChangeSet(sessionId, projectId, runId, {
      state: 'mixed',
      fileCount: 2,
      undoableFileCount: 0,
      undoUnavailableCode: 'snapshot_unavailable',
      undoUnavailableReason: 'Git HEAD changed during this round; automatic Undo is unavailable.',
    })
    const run = makeRun(sessionId, userMsgId, crossHeadSet, { id: runId })
    const messages: ConversationMessage[] = [
      {
        id: userMsgId,
        sessionId,
        role: 'user',
        content: 'Checkout feature branch and migrate 2 files',
        contentRevision: 0,
        state: 'complete',
        sequence: 0,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        sessionId,
        runId,
        replyToMessageId: userMsgId,
        role: 'assistant',
        agentId: 'claude',
        content: 'Migrated 2 files.',
        contentRevision: 0,
        state: 'complete',
        sequence: 1,
        createdAt: '2026-11-30T00:00:05.000Z',
        updatedAt: '2026-11-30T00:00:05.000Z',
      },
    ]
    const page = makeMessagePage(session, messages, [run], { latestRun: run })

    // 1. English (verified through full ConversationView)
    vi.stubGlobal('pact', composerBridgeFixture())
    const { unmount } = render(<ConversationView {...makeConversationProps(session, page)} />)
    const enUndo = await screen.findByRole('button', { name: 'Undo' })
    expect(enUndo.hasAttribute('disabled')).toBe(true)
    expect(
      screen.getByText('Git HEAD changed during this reply; automatic Undo is unavailable.'),
    ).toBeTruthy()
    unmount()

    // 2. Simplified Chinese (zh-Hans)
    const { LocaleProvider } = await import('../../i18n/LocaleProvider')
    const { WorkspaceChangesCard } = await import('./WorkspaceChangesCard')
    vi.stubGlobal('pact', {
      ...composerBridgeFixture(),
      getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
        ok: true,
        value: {
          requested: { preference: 'zh-Hans', revision: 1 },
          effective: {
            locale: 'zh-Hans',
            systemLocale: 'zh-Hans',
            direction: 'ltr',
            revision: 1,
          },
        },
      })),
      updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(),
      onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    })
    render(
      <LocaleProvider>
        <WorkspaceChangesCard
          changeSet={crossHeadSet}
          disabled={false}
          undoing={false}
          onUndo={() => undefined}
          onView={() => undefined}
          onShowFiles={() => undefined}
          onOpenFile={() => undefined}
        />
      </LocaleProvider>,
    )
    expect(await screen.findByText('此轮回复期间 Git 基准已变化，无法自动撤销。')).toBeTruthy()
    const zhUndo = screen.getByRole('button', { name: /撤销/u })
    expect(zhUndo.hasAttribute('disabled')).toBe(true)
  })
})
