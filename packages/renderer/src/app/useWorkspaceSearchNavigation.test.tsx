// @vitest-environment jsdom

import type { Dispatch, SetStateAction } from 'react'

import { QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  ConversationPage,
  Project,
  RpcResult,
  SessionCatalogChange,
  SessionCatalogPage,
  WorkspaceSearchHit,
} from '@pact/contracts'

import {
  COLLABORATION_PROTOCOL,
  MESSAGE_ANCHOR_TEXT_BASIS,
  defaultBuiltInSessionAdvisorRole,
} from '@pact/contracts'

import { projectCatalogQueryKeys, sessionWorkspaceQueryKeys } from '../query-client'
import { useWorkspacePanels, type WorkspacePanelsFlow } from './useWorkspacePanels'
import { useWorkspaceSearchNavigation } from './useWorkspaceSearchNavigation'

function makeSession(overrides: Partial<CollaborationSession> = {}): CollaborationSession {
  return {
    id: crypto.randomUUID(),
    projectId: '00000000-0000-4000-8000-000000000001',
    title: 'Session',
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    },
    settingsRevision: 1,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T12:00:00.000Z',
    ...overrides,
  }
}

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const ROOT_A = '00000000-0000-4000-8000-000000000010'
const ROOT_B = '00000000-0000-4000-8000-000000000020'
const SIDE_B = '00000000-0000-4000-8000-000000000021'
const MSG_ID = '00000000-0000-4000-8000-000000000030'
const COMMENT_ID = '00000000-0000-4000-8000-000000000040'
const RUN_ID = '00000000-0000-4000-8000-000000000050'
const TASK_ID = '00000000-0000-4000-8000-000000000060'

describe('useWorkspaceSearchNavigation & useWorkspacePanels search seams', () => {
  const originalPact = window.pact

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: originalPact,
    })
  })

  function setupNavigation(options?: {
    selectedSessionId?: string | undefined
    catalogSessions?: CollaborationSession[]
    residentMessages?: Array<{ id: string; runId?: string; role: string }>
    resolveNativeSession?: (input: {
      sessionId: string
    }) => Promise<RpcResult<SessionCatalogChange>>
    getConversation?: (input: unknown) => Promise<RpcResult<ConversationPage>>
    getSessionCatalog?: (projectId: string) => Promise<RpcResult<SessionCatalogPage>>
  }) {
    const queryClient = new QueryClient()
    const project: Project = {
      id: PROJECT_ID,
      name: 'Pact',
      directoryPath: '/tmp/pact',
      kind: 'git',
      createdAt: '2026-12-03T00:00:00.000Z',
    }
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, { projects: [project], revision: 1 })
    const initialSessions = options?.catalogSessions ?? [
      makeSession({ id: ROOT_A, title: 'Root A' }),
    ]
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, {
      sessions: initialSessions,
      projectPages: { [PROJECT_ID]: { revision: 1 } },
    })

    const resolveNativeSessionMock = vi.fn<
      (input: { sessionId: string }) => Promise<RpcResult<SessionCatalogChange>>
    >(
      options?.resolveNativeSession ??
        (async () => ({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Missing mock' },
        })),
    )
    const getConversationMock = vi.fn<(input: unknown) => Promise<RpcResult<ConversationPage>>>(
      options?.getConversation ??
        (async () => ({
          ok: false as const,
          error: { code: 'VALIDATION' as const, message: 'Missing mock' },
        })),
    )
    const getSessionCatalogMock = vi.fn<
      (projectId: string) => Promise<RpcResult<SessionCatalogPage>>
    >(
      options?.getSessionCatalog ??
        (async (projectId) => ({
          ok: true,
          value: { kind: 'page' as const, projectId, revision: 1, sessions: [] },
        })),
    )
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveNativeSession: resolveNativeSessionMock,
        getConversation: getConversationMock,
        getSessionCatalog: getSessionCatalogMock,
      },
    })

    const selectedSessionIdRef = { current: options?.selectedSessionId }
    if (options?.selectedSessionId === undefined && !('selectedSessionId' in (options ?? {}))) {
      selectedSessionIdRef.current = ROOT_A
    }
    const userSelectionEpochRef = { current: 1 }
    const inspectorNavigationEpochRef = { current: 1 }
    const beginUserSelection = vi.fn<() => number>(() => {
      userSelectionEpochRef.current += 1
      return userSelectionEpochRef.current
    })
    const bumpInspectorNavigationEpoch = vi.fn<() => void>(() => {
      inspectorNavigationEpochRef.current += 1
    })
    const selectSession = vi.fn<
      (
        sessionId: string,
        opts?: {
          projectId?: string
          native?: boolean
          sidebarHidden?: boolean | undefined
          skipOpenedRecord?: boolean
        },
      ) => void
    >((sessionId) => {
      selectedSessionIdRef.current = sessionId
    })
    const panels = {
      clearContextPanels: vi.fn<WorkspacePanelsFlow['clearContextPanels']>(),
      clearInspectionTargets: vi.fn<WorkspacePanelsFlow['clearInspectionTargets']>(),
      dismissInspectorForMainFocus: vi.fn<WorkspacePanelsFlow['dismissInspectorForMainFocus']>(),
      setMessageNavigation: vi.fn<WorkspacePanelsFlow['setMessageNavigation']>(),
      navigateMainMessageTarget: vi.fn<WorkspacePanelsFlow['navigateMainMessageTarget']>(),
      openCommentById: vi.fn<WorkspacePanelsFlow['openCommentById']>(),
      openProjectFile: vi.fn<WorkspacePanelsFlow['openProjectFile']>(),
      openSideChatProjectFile: vi.fn<WorkspacePanelsFlow['openSideChatProjectFile']>(),
    }
    const clearSessionSettingsState = vi.fn<() => void>()
    const setPreviewBackToSideChatId = vi.fn<(id: string | undefined) => void>()
    const applyResolvedSideChat = vi.fn<(session: CollaborationSession) => void>()
    const showWarning = vi.fn<(message: string) => void>()
    const showToast = vi.fn<(message: string) => void>()

    const { result } = renderHook(() =>
      useWorkspaceSearchNavigation({
        queryClient,
        selectedSessionId: selectedSessionIdRef.current,
        selectedSessionIdRef,
        catalogSessions: initialSessions,
        residentMessages: options?.residentMessages,
        userSelectionEpochRef,
        inspectorNavigationEpochRef,
        beginUserSelection,
        bumpInspectorNavigationEpoch,
        selectSession,
        panels,
        clearSessionSettingsState,
        setPreviewBackToSideChatId,
        applyResolvedSideChat,
        showWarning,
        showToast,
      }),
    )

    return {
      handleSelect: result.current,
      beginUserSelection,
      userSelectionEpochRef,
      inspectorNavigationEpochRef,
      selectSession,
      bumpInspectorNavigationEpoch,
      panels,
      clearSessionSettingsState,
      setPreviewBackToSideChatId,
      applyResolvedSideChat,
      showWarning,
      showToast,
      resolveNativeSessionMock,
      getConversationMock,
      getSessionCatalogMock,
      selectedSessionIdRef,
    }
  }

  it('routes main-session message hits through navigateMainMessageTarget with MESSAGE_ANCHOR_TEXT_BASIS', () => {
    const ctx = setupNavigation({ selectedSessionId: ROOT_A })
    const hit: WorkspaceSearchHit = {
      id: `message:${MSG_ID}`,
      kind: 'message',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      messageId: MSG_ID,
      title: 'Root A',
      snippet: 'Matched message',
    }
    ctx.handleSelect(hit)
    expect(ctx.panels.navigateMainMessageTarget).toHaveBeenCalledWith(
      ROOT_A,
      {
        messageId: MSG_ID,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      },
      expect.objectContaining({ expectSessionSwitch: false, dismissPanels: true }),
    )
  })

  it('resolves uncached page-2 parent sessions and sidebarHidden root sessions authoritatively via resolveNativeSession', async () => {
    const parentB = makeSession({ id: ROOT_B, title: 'Page 2 Parent', sidebarHidden: true })
    const sideChatB = makeSession({
      id: SIDE_B,
      parentSessionId: ROOT_B,
      title: 'Side Chat on Page 2 Parent',
    })
    const ctx = setupNavigation({
      selectedSessionId: ROOT_A,
      catalogSessions: [makeSession({ id: ROOT_A, title: 'Root A' })],
      resolveNativeSession: async ({ sessionId }) => ({
        ok: true,
        value: {
          kind: 'change' as const,
          session: parentB,
          revision: 2,
          ...(sessionId === SIDE_B ? { resolvedSideChat: sideChatB } : {}),
        },
      }),
    })

    // 1. Side chat hit whose parent is NOT in catalogSessions cache
    ctx.handleSelect({
      id: `message:${MSG_ID}`,
      kind: 'message',
      projectId: PROJECT_ID,
      sessionId: SIDE_B,
      parentSessionId: ROOT_B,
      messageId: MSG_ID,
      title: sideChatB.title,
      snippet: 'Side chat msg',
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(ctx.resolveNativeSessionMock).toHaveBeenCalledWith({ sessionId: SIDE_B })
    expect(ctx.selectSession).toHaveBeenCalledWith(ROOT_B, {
      projectId: PROJECT_ID,
      native: true,
      sidebarHidden: true,
      skipOpenedRecord: true,
    })
    expect(ctx.applyResolvedSideChat).toHaveBeenCalledWith(sideChatB)
    expect(ctx.panels.setMessageNavigation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SIDE_B,
        messageId: MSG_ID,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      }),
    )

    // 2. Same-parent Side Chat hit clears conflicting File/Changes/Settings previews
    ctx.selectSession.mockClear()
    ctx.handleSelect({
      id: `session:${SIDE_B}`,
      kind: 'session',
      projectId: PROJECT_ID,
      sessionId: SIDE_B,
      parentSessionId: ROOT_B,
      title: sideChatB.title,
      snippet: '',
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(ctx.selectSession).not.toHaveBeenCalled()
    expect(ctx.panels.clearContextPanels).toHaveBeenCalledWith({ clearMessageNavigation: true })
    expect(ctx.clearSessionSettingsState).toHaveBeenCalled()
    expect(ctx.setPreviewBackToSideChatId).toHaveBeenCalledWith(undefined)
    expect(ctx.applyResolvedSideChat).toHaveBeenCalledWith(sideChatB)
  })

  it('opens historical plans by hit.runId via collaboration plan projection and opens review findings without filePath by messageId', async () => {
    const planDoc = {
      id: '00000000-0000-4000-8000-000000000070',
      sha256: 'a'.repeat(64),
      bytes: 42,
      chars: 42,
    }
    const ctx = setupNavigation({
      selectedSessionId: ROOT_A,
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: ROOT_A,
          view: {
            task: {
              protocol: COLLABORATION_PROTOCOL,
              id: TASK_ID,
              sessionId: ROOT_A,
              kind: 'plan',
              revision: 3,
              owner: 'codex',
              reviewer: 'claude',
              task: 'Old task',
              taskMessageId: MSG_ID,
              stage: 'plan',
              actor: 'codex',
              status: 'complete',
              automation: 'paused',
              runId: RUN_ID,
              inputSequence: 1,
              handledInputSequence: 1,
              planVersion: 2,
              planReference: {
                version: 2,
                sourceRunId: RUN_ID,
                sourceMessageId: MSG_ID,
                document: planDoc,
              },
              discussionRounds: 0,
              reviewCycles: 0,
              repairAttempts: 0,
            },
            planSource: { runId: RUN_ID, messageId: MSG_ID },
            reportAvailable: false,
            accepted: true,
            actionable: false,
            availableActions: [],
            documents: [{ key: 'plan', source: planDoc }],
          },
        },
      }),
    })

    // Historical plan hit
    ctx.handleSelect({
      id: `plan:${RUN_ID}`,
      kind: 'plan',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      title: 'Historical Plan',
      snippet: '# Historical Plan',
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(ctx.getConversationMock).toHaveBeenCalledWith({
      scope: 'collaboration',
      projection: 'plan',
      sessionId: ROOT_A,
      runId: RUN_ID,
    })
    expect(ctx.panels.setMessageNavigation).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: ROOT_A,
        messageId: MSG_ID,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
        plan: { runId: RUN_ID, version: 2 },
      }),
    )

    // Review finding without filePath routes to reply messageId
    ctx.handleSelect({
      id: `review_finding:${RUN_ID}`,
      kind: 'review_finding',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      messageId: MSG_ID,
      title: 'Plan review gap',
      snippet: 'Missing rollback step',
    })
    expect(ctx.panels.navigateMainMessageTarget).toHaveBeenCalledWith(
      ROOT_A,
      {
        messageId: MSG_ID,
        startOffset: 0,
        endOffset: 0,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      },
      expect.objectContaining({ expectSessionSwitch: false, dismissPanels: true }),
    )
  })

  it('routes comment hits via openCommentById and verifies cutoff_message & <1100px narrow overlay closure in useWorkspacePanels', async () => {
    const resolveCommentSourceMock = vi.fn<
      (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
    >(async () => ({
      ok: true,
      value: {
        status: 'resolved',
        anchor: {
          type: 'cutoff_message',
          sourceSessionId: ROOT_A,
          messageId: MSG_ID,
          startOffset: 0,
          endOffset: 5,
          textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
          quote: 'hello',
        },
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveCommentSource: resolveCommentSourceMock,
      },
    })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 900 })

    const setSideChatsOpen = vi.fn<Dispatch<SetStateAction<boolean>>>()
    const setSessionSettingsOpen = vi.fn<Dispatch<SetStateAction<boolean>>>()
    const setPreviewBackToSideChatId = vi.fn<Dispatch<SetStateAction<string | undefined>>>()
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() =>
      useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef: { current: ROOT_A },
        activeSideChatId: SIDE_B,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen,
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen,
        setActiveSideChatId: vi.fn<PanelsInput['setActiveSideChatId']>(),
        setPreviewBackToSideChatId,
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      }),
    )

    act(() => {
      result.current.openCommentById(SIDE_B, COMMENT_ID, { expectedParentSessionId: ROOT_A })
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Narrow <1100px drawer must close immediately and bump overlayCloseToken
    expect(setSideChatsOpen).toHaveBeenCalledWith(false)
    expect(result.current.overlayCloseToken).toBe(1)
    expect(result.current.messageNavigation).toBeUndefined()

    act(() => {
      vi.advanceTimersByTime(160)
    })
    // Routes to parent main session ROOT_A (not SIDE_B!) with MESSAGE_ANCHOR_TEXT_BASIS
    expect(result.current.messageNavigation).toEqual(
      expect.objectContaining({
        sessionId: ROOT_A,
        messageId: MSG_ID,
        textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      }),
    )
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
  })

  it('respects .workspace-context-dialog vs blocking modal <dialog> for global Cmd+K shortcut selector', () => {
    render(
      <div>
        <dialog open className="workspace-context-dialog">
          Inspector drawer
        </dialog>
      </div>,
    )
    expect(document.querySelector('dialog[open]:not(.workspace-context-dialog)')).toBeNull()

    const blockingModal = document.createElement('dialog')
    blockingModal.setAttribute('open', '')
    document.body.appendChild(blockingModal)
    expect(document.querySelector('dialog[open]:not(.workspace-context-dialog)')).toBe(
      blockingModal,
    )
    blockingModal.remove()
    expect(screen.getByText('Inspector drawer')).toBeTruthy()
  })

  it('falls back to getSessionCatalog for file hits when sidebar catalog is empty and cancels in-flight async hits on newer file selections', async () => {
    const collapsedSession = makeSession({
      id: ROOT_B,
      title: 'Collapsed Group Session',
      sidebarHidden: true,
    })
    const emptyCtx = setupNavigation({
      selectedSessionId: undefined,
      catalogSessions: [],
      getSessionCatalog: async (projectId) => ({
        ok: true,
        value: { kind: 'page' as const, projectId, revision: 2, sessions: [collapsedSession] },
      }),
      resolveNativeSession: async () => ({
        ok: true,
        value: { kind: 'change' as const, session: collapsedSession, revision: 2 },
      }),
    })

    emptyCtx.handleSelect({
      id: 'file:src/main.ts',
      kind: 'file',
      projectId: PROJECT_ID,
      filePath: 'src/main.ts',
      title: 'main.ts',
      subtitle: 'src',
      snippet: 'src/main.ts',
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(emptyCtx.getSessionCatalogMock).toHaveBeenCalledWith(PROJECT_ID)
    expect(emptyCtx.resolveNativeSessionMock).toHaveBeenCalledWith({ sessionId: ROOT_B })
    expect(emptyCtx.selectSession).toHaveBeenCalledWith(ROOT_B, {
      projectId: PROJECT_ID,
      native: true,
      sidebarHidden: true,
    })
    expect(emptyCtx.panels.openProjectFile).toHaveBeenCalledWith({ path: 'src/main.ts' }, ROOT_B)
    expect(emptyCtx.showToast).not.toHaveBeenCalled()

    // Race cancellation: pending resolveNativeSession for H1 must be discarded after same-session file hit H2
    let resolvePending!: (value: RpcResult<SessionCatalogChange>) => void
    let markResolveCalled!: () => void
    const resolveCalled = new Promise<void>((resolve) => {
      markResolveCalled = resolve
    })
    const raceCtx = setupNavigation({
      selectedSessionId: ROOT_A,
      resolveNativeSession: () => {
        markResolveCalled()
        return new Promise((resolve) => {
          resolvePending = resolve
        })
      },
    })
    raceCtx.handleSelect({
      id: `session:${ROOT_B}`,
      kind: 'session',
      projectId: PROJECT_ID,
      sessionId: ROOT_B,
      title: 'Uncached Session',
      snippet: '',
    })
    await act(async () => {
      await resolveCalled
    })
    expect(raceCtx.resolveNativeSessionMock).toHaveBeenCalledTimes(1)
    expect(raceCtx.resolveNativeSessionMock).toHaveBeenCalledWith({ sessionId: ROOT_B })
    raceCtx.handleSelect({
      id: 'file:src/app.ts',
      kind: 'file',
      projectId: PROJECT_ID,
      filePath: 'src/app.ts',
      title: 'app.ts',
      subtitle: 'src',
      snippet: 'src/app.ts',
    })
    expect(raceCtx.panels.openProjectFile).toHaveBeenCalledWith({ path: 'src/app.ts' }, ROOT_A)

    await act(async () => {
      resolvePending({
        ok: true,
        value: { kind: 'change' as const, session: collapsedSession, revision: 3 },
      })
      await Promise.resolve()
    })
    expect(raceCtx.selectSession).not.toHaveBeenCalled()
  })

  it('rejects plan hits whose resolved planSource.runId does not match hit.runId and uses findLast for resident review replies', async () => {
    const olderRunId = crypto.randomUUID()
    const planDoc = {
      id: '00000000-0000-4000-8000-000000000071',
      sha256: 'b'.repeat(64),
      bytes: 20,
      chars: 20,
    }
    const ctx = setupNavigation({
      selectedSessionId: ROOT_A,
      residentMessages: [
        { id: 'early-preamble', runId: RUN_ID, role: 'assistant' },
        { id: 'canonical-review', runId: RUN_ID, role: 'assistant' },
      ],
      getConversation: async () => ({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: ROOT_A,
          view: {
            task: {
              protocol: COLLABORATION_PROTOCOL,
              id: TASK_ID,
              sessionId: ROOT_A,
              kind: 'plan',
              revision: 2,
              owner: 'codex',
              reviewer: 'claude',
              task: 'Plan task',
              taskMessageId: MSG_ID,
              stage: 'plan',
              actor: 'codex',
              status: 'complete',
              automation: 'paused',
              runId: olderRunId,
              inputSequence: 1,
              handledInputSequence: 1,
              planVersion: 1,
              planReference: {
                version: 1,
                sourceRunId: olderRunId,
                sourceMessageId: MSG_ID,
                document: planDoc,
              },
              discussionRounds: 0,
              reviewCycles: 0,
              repairAttempts: 0,
            },
            planSource: { runId: olderRunId, messageId: MSG_ID },
            reportAvailable: false,
            accepted: false,
            actionable: false,
            availableActions: [],
            documents: [{ key: 'plan', source: planDoc }],
          },
        },
      }),
    })

    // Mismatched planSource.runId (unsettled revision) shows toast and does NOT open stale plan
    ctx.handleSelect({
      id: `plan:${RUN_ID}`,
      kind: 'plan',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      title: 'Unsettled Plan v2',
      snippet: '# Draft',
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(ctx.showToast).toHaveBeenCalledWith('This plan is no longer available.')
    expect(ctx.panels.setMessageNavigation).not.toHaveBeenCalled()

    // Review finding without filePath/messageId picks canonical last assistant message via findLast
    ctx.handleSelect({
      id: `review_finding:${RUN_ID}`,
      kind: 'review_finding',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      title: 'Final finding',
      snippet: 'Summary issue',
    })
    expect(ctx.panels.navigateMainMessageTarget).toHaveBeenCalledWith(
      ROOT_A,
      expect.objectContaining({ messageId: 'canonical-review' }),
      expect.objectContaining({ expectSessionSwitch: false, dismissPanels: true }),
    )
  })

  it('dismisses inspector panels and <1100px drawer on same-session root session/worktree hits and main-session report comments', async () => {
    const navCtx = setupNavigation({ selectedSessionId: ROOT_A })
    navCtx.handleSelect({
      id: `session:${ROOT_A}`,
      kind: 'session',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      title: 'Root A',
      snippet: '',
    })
    expect(navCtx.bumpInspectorNavigationEpoch).toHaveBeenCalledTimes(1)
    expect(navCtx.clearSessionSettingsState).toHaveBeenCalledTimes(1)
    expect(navCtx.panels.dismissInspectorForMainFocus).toHaveBeenCalledWith({
      clearMessageNavigation: true,
    })

    navCtx.handleSelect({
      id: 'worktree:wt-a',
      kind: 'worktree',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      worktreeId: 'wt-a',
      title: 'feat/main-focus',
      snippet: '',
    })
    expect(navCtx.panels.dismissInspectorForMainFocus).toHaveBeenCalledTimes(2)

    // Verify real useWorkspacePanels dismissInspectorForMainFocus & report-anchored openCommentById at <1100px
    const reportAnchor = { runId: RUN_ID, target: { type: 'summary' as const } }
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveCommentSource: vi.fn<
          (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
        >(async () => ({
          ok: true,
          value: {
            status: 'resolved',
            anchor: {
              type: 'message',
              messageId: MSG_ID,
              startOffset: 0,
              endOffset: 12,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              quote: 'Report line',
              report: reportAnchor,
            },
          },
        })),
      },
    })
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 900 })
    const setSideChatsOpen = vi.fn<Dispatch<SetStateAction<boolean>>>()
    const setActiveSideChatId = vi.fn<Dispatch<SetStateAction<string | undefined>>>()
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() =>
      useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef: { current: ROOT_A },
        activeSideChatId: SIDE_B,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen,
        setActiveSideChatId,
        setPreviewBackToSideChatId: vi.fn<PanelsInput['setPreviewBackToSideChatId']>(),
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      }),
    )

    act(() => {
      result.current.dismissInspectorForMainFocus({ clearMessageNavigation: true })
    })
    expect(setSideChatsOpen).toHaveBeenCalledWith(false)
    expect(setActiveSideChatId).toHaveBeenCalledWith(undefined)
    expect(result.current.overlayCloseToken).toBe(1)

    setSideChatsOpen.mockClear()
    act(() => {
      result.current.openCommentById(ROOT_A, COMMENT_ID, { expectedParentSessionId: ROOT_A })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(setSideChatsOpen).toHaveBeenCalledWith(false)
    expect(result.current.overlayCloseToken).toBe(2)

    act(() => {
      vi.advanceTimersByTime(160)
    })
    expect(result.current.messageNavigation).toEqual(
      expect.objectContaining({
        sessionId: ROOT_A,
        messageId: MSG_ID,
        report: reportAnchor,
      }),
    )
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
  })

  it('dismisses expanded panels & plan overlay on >=1100px desktop main-canvas jumps while preserving viewSyncedMainMessage side-by-side', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    const reportAnchor = { runId: RUN_ID, target: { type: 'summary' as const } }
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveCommentSource: vi.fn<
          (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
        >(async () => ({
          ok: true,
          value: {
            status: 'resolved',
            anchor: {
              type: 'message',
              messageId: MSG_ID,
              startOffset: 0,
              endOffset: 10,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              quote: 'Report text',
              report: reportAnchor,
            },
          },
        })),
      },
    })

    const setSideChatsOpen = vi.fn<Dispatch<SetStateAction<boolean>>>()
    const setActiveSideChatId = vi.fn<Dispatch<SetStateAction<string | undefined>>>()
    const maybeDiscardEmptySideChat = vi.fn<(id: string) => boolean>(() => false)
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() =>
      useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef: { current: ROOT_A },
        activeSideChatId: SIDE_B,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: ROOT_A,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen,
        setActiveSideChatId,
        setPreviewBackToSideChatId: vi.fn<PanelsInput['setPreviewBackToSideChatId']>(),
        maybeDiscardEmptySideChat,
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      }),
    )

    // Expand file/changes panel first
    act(() => {
      result.current.setProjectFilePanelExpanded(true)
    })
    expect(result.current.projectFilePanelExpanded).toBe(true)

    // 1. Root session/worktree hit at 1440px closes & un-expands Plan + File + SideChat
    act(() => {
      result.current.dismissInspectorForMainFocus({ clearMessageNavigation: true })
    })
    expect(result.current.overlayCloseToken).toBe(1)
    expect(result.current.projectFilePanelExpanded).toBe(false)
    expect(maybeDiscardEmptySideChat).toHaveBeenCalledWith(SIDE_B)
    expect(setSideChatsOpen).toHaveBeenCalledWith(false)
    expect(setActiveSideChatId).toHaveBeenCalledWith(undefined)

    // 2. Main-session message / review_finding hit with dismissPanels: true closes expanded inspector on 1440px
    act(() => {
      result.current.setProjectFilePanelExpanded(true)
      result.current.navigateMainMessageTarget(
        ROOT_A,
        { messageId: MSG_ID, startOffset: 0, endOffset: 0, textBasis: MESSAGE_ANCHOR_TEXT_BASIS },
        { expectSessionSwitch: false, dismissPanels: true },
      )
    })
    expect(result.current.overlayCloseToken).toBe(2)
    expect(result.current.projectFilePanelExpanded).toBe(false)
    expect(result.current.messageNavigation?.messageId).toBe(MSG_ID)

    // 3. Main-session report comment closes inspector & reveals #workspace-center on 1440px
    act(() => {
      result.current.openCommentById(ROOT_A, COMMENT_ID, {
        expectedParentSessionId: ROOT_A,
        dismissPanels: true,
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.overlayCloseToken).toBe(3)
    expect(result.current.messageNavigation?.report).toEqual(reportAnchor)

    // 4. viewSyncedMainMessage on 1440px preserves side-by-side Side Chat without closing it
    setSideChatsOpen.mockClear()
    act(() => {
      result.current.viewSyncedMainMessage({
        operationId: crypto.randomUUID(),
        sideChatId: SIDE_B,
        parentSessionId: ROOT_A,
        cutoffId: crypto.randomUUID(),
        mainMessageId: MSG_ID,
        queuedOperationId: null,
        disposition: 'sent',
      })
    })
    expect(setSideChatsOpen).not.toHaveBeenCalled()
    expect(result.current.overlayCloseToken).toBe(3)
  })

  it('fences stale comment resolution and cancels stale <1100px 160ms timers across sequential search hits', async () => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Pact',
          directoryPath: '/tmp/pact',
          kind: 'git',
          createdAt: '2026-12-03T00:00:00.000Z',
        },
      ],
      revision: 1,
    })
    const initialSessions = [makeSession({ id: ROOT_A, title: 'Root A' })]
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, {
      sessions: initialSessions,
      projectPages: { [PROJECT_ID]: { revision: 1 } },
    })

    let resolveStaleComment!: (value: RpcResult<unknown>) => void
    const planDoc = {
      id: '00000000-0000-4000-8000-000000000079',
      sha256: 'c'.repeat(64),
      bytes: 16,
      chars: 16,
    }
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveCommentSource: vi.fn<
          (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
        >(
          () =>
            new Promise((resolve) => {
              resolveStaleComment = resolve
            }),
        ),
        getConversation: vi.fn<(input: unknown) => Promise<RpcResult<ConversationPage>>>(
          async () => ({
            ok: true,
            value: {
              scope: 'collaboration',
              sessionId: ROOT_A,
              view: {
                task: {
                  protocol: COLLABORATION_PROTOCOL,
                  id: TASK_ID,
                  sessionId: ROOT_A,
                  kind: 'plan',
                  revision: 1,
                  owner: 'codex',
                  reviewer: 'claude',
                  task: 'Plan',
                  taskMessageId: MSG_ID,
                  stage: 'plan',
                  actor: 'codex',
                  status: 'complete',
                  automation: 'paused',
                  runId: RUN_ID,
                  inputSequence: 1,
                  handledInputSequence: 1,
                  planVersion: 1,
                  planReference: {
                    version: 1,
                    sourceRunId: RUN_ID,
                    sourceMessageId: MSG_ID,
                    document: planDoc,
                  },
                  discussionRounds: 0,
                  reviewCycles: 0,
                  repairAttempts: 0,
                },
                planSource: { runId: RUN_ID, messageId: MSG_ID },
                reportAvailable: false,
                accepted: true,
                actionable: false,
                availableActions: [],
                documents: [{ key: 'plan', source: planDoc }],
              },
            },
          }),
        ),
      },
    })

    const selectedSessionIdRef = { current: ROOT_A as string | undefined }
    const userSelectionEpochRef = { current: 1 }
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() => {
      const panels = useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef,
        activeSideChatId: undefined,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen: vi.fn<PanelsInput['setSideChatsOpen']>(),
        setActiveSideChatId: vi.fn<PanelsInput['setActiveSideChatId']>(),
        setPreviewBackToSideChatId: vi.fn<PanelsInput['setPreviewBackToSideChatId']>(),
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      })
      const handleSelect = useWorkspaceSearchNavigation({
        queryClient,
        selectedSessionId: ROOT_A,
        selectedSessionIdRef,
        catalogSessions: initialSessions,
        userSelectionEpochRef,
        beginUserSelection: () => {
          userSelectionEpochRef.current += 1
          return userSelectionEpochRef.current
        },
        bumpInspectorNavigationEpoch: vi.fn<() => void>(),
        selectSession: vi.fn<(id: string) => void>(),
        panels,
        clearSessionSettingsState: vi.fn<() => void>(),
        setPreviewBackToSideChatId: vi.fn<(id: string | undefined) => void>(),
        applyResolvedSideChat: vi.fn<(s: CollaborationSession) => void>(),
        showWarning: vi.fn<(m: string) => void>(),
        showToast: vi.fn<(m: string) => void>(),
      })
      return { panels, handleSelect }
    })

    // Case A (1440px): comment #1 pending -> message #2 selected -> comment #1 resolves late and is ignored
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    const newerMessageId = crypto.randomUUID()
    act(() => {
      result.current.handleSelect({
        id: `comment:${COMMENT_ID}`,
        kind: 'comment',
        projectId: PROJECT_ID,
        sessionId: ROOT_A,
        title: 'Stale comment',
        snippet: 'old',
      })
      result.current.handleSelect({
        id: `message:${newerMessageId}`,
        kind: 'message',
        projectId: PROJECT_ID,
        sessionId: ROOT_A,
        messageId: newerMessageId,
        title: 'Newer message',
        snippet: 'fresh',
      })
    })
    expect(result.current.panels.messageNavigation?.messageId).toBe(newerMessageId)

    await act(async () => {
      resolveStaleComment({
        ok: true,
        value: {
          status: 'resolved',
          anchor: {
            type: 'message',
            messageId: MSG_ID,
            startOffset: 0,
            endOffset: 5,
            textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
            quote: 'stale',
          },
        },
      })
      await Promise.resolve()
    })
    expect(result.current.panels.messageNavigation?.messageId).toBe(newerMessageId)

    // Case B (<1100px): message #1 arms 160ms timer -> at 50ms plan #2 arrives -> 160ms timer never overwrites plan #2
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 900 })
    const oldTimerMsgId = crypto.randomUUID()
    act(() => {
      result.current.handleSelect({
        id: `message:${oldTimerMsgId}`,
        kind: 'message',
        projectId: PROJECT_ID,
        sessionId: ROOT_A,
        messageId: oldTimerMsgId,
        title: 'Old message',
        snippet: 'timer',
      })
    })
    act(() => {
      vi.advanceTimersByTime(50)
    })
    act(() => {
      result.current.handleSelect({
        id: `plan:${RUN_ID}`,
        kind: 'plan',
        projectId: PROJECT_ID,
        sessionId: ROOT_A,
        runId: RUN_ID,
        title: 'Plan v1',
        snippet: '# Plan',
      })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(result.current.panels.messageNavigation?.plan?.runId).toBe(RUN_ID)

    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(result.current.panels.messageNavigation?.plan?.runId).toBe(RUN_ID)
    expect(result.current.panels.messageNavigation?.messageId).toBe(MSG_ID)
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
  })

  it('passes clampLineRange: true on review_finding file hits and advances beginUserSelection on same-session fast paths', async () => {
    const ctx = setupNavigation({ selectedSessionId: ROOT_A })
    const initialEpoch = ctx.userSelectionEpochRef.current

    ctx.handleSelect({
      id: `review_finding:${RUN_ID}`,
      kind: 'review_finding',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      filePath: 'src/search.ts',
      line: 44,
      title: 'Bounded walk',
      snippet: 'src/search.ts',
    })
    expect(ctx.panels.openProjectFile).toHaveBeenCalledWith(
      { path: 'src/search.ts', lineStart: 44, lineEnd: 44, clampLineRange: true },
      ROOT_A,
    )
    expect(ctx.beginUserSelection).toHaveBeenCalledTimes(1)
    expect(ctx.userSelectionEpochRef.current).toBe(initialEpoch + 1)

    // Same-session message hit advances userSelectionEpochRef
    ctx.handleSelect({
      id: `message:${MSG_ID}`,
      kind: 'message',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      messageId: MSG_ID,
      title: 'Root A',
      snippet: 'msg',
    })
    expect(ctx.beginUserSelection).toHaveBeenCalledTimes(2)
    expect(ctx.userSelectionEpochRef.current).toBe(initialEpoch + 2)

    // Same-session file hit advances userSelectionEpochRef
    ctx.handleSelect({
      id: 'file:src/app.ts',
      kind: 'file',
      projectId: PROJECT_ID,
      filePath: 'src/app.ts',
      title: 'app.ts',
      subtitle: 'src',
      snippet: 'src/app.ts',
    })
    expect(ctx.beginUserSelection).toHaveBeenCalledTimes(3)
    expect(ctx.userSelectionEpochRef.current).toBe(initialEpoch + 3)

    // Same-session plan hit advances userSelectionEpochRef
    ctx.handleSelect({
      id: `plan:${RUN_ID}`,
      kind: 'plan',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      title: 'Plan v1',
      snippet: '# Plan',
    })
    expect(ctx.beginUserSelection).toHaveBeenCalledTimes(4)
    expect(ctx.userSelectionEpochRef.current).toBe(initialEpoch + 4)
    await act(async () => {
      await Promise.resolve()
    })
  })

  it('resolves forked cutoff_message comments via resolveNativeSession (switching parent or warning if archived) and clears stale previewBackToSideChatId', async () => {
    const ROOT_FORK = '00000000-0000-4000-8000-000000000099'
    const SIDE_OTHER = '00000000-0000-4000-8000-000000000098'
    const rootA = makeSession({ id: ROOT_A, title: 'Original Root A' })
    const rootFork = makeSession({ id: ROOT_FORK, title: 'Forked Session' })
    const sideChatB = makeSession({
      id: SIDE_B,
      parentSessionId: ROOT_A,
      title: 'Source Side Chat B',
    })

    const queryClient = new QueryClient()
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [
        {
          id: PROJECT_ID,
          name: 'Pact',
          directoryPath: '/tmp/pact',
          kind: 'git',
          createdAt: '2026-12-03T00:00:00.000Z',
        },
      ],
      revision: 1,
    })
    const initialSessions = [rootA, rootFork]
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, {
      sessions: initialSessions,
      projectPages: { [PROJECT_ID]: { revision: 1 } },
    })

    let sideChatArchived = false
    const resolveNativeSessionMock = vi.fn<
      (input: { sessionId: string }) => Promise<RpcResult<SessionCatalogChange>>
    >(async () => ({
      ok: true,
      value: {
        kind: 'change' as const,
        session: rootA,
        resolvedSideChat: sideChatArchived
          ? { ...sideChatB, status: 'archived' as const }
          : sideChatB,
        revision: 2,
      },
    }))
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveNativeSession: resolveNativeSessionMock,
        resolveCommentSource: vi.fn<
          (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
        >(async () => ({
          ok: true,
          value: {
            status: 'resolved',
            anchor: {
              type: 'cutoff_message',
              sourceSessionId: SIDE_B,
              messageId: MSG_ID,
              startOffset: 0,
              endOffset: 8,
              textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
              quote: 'Side msg',
            },
          },
        })),
      },
    })

    const selectedSessionIdRef = { current: ROOT_FORK as string | undefined }
    const userSelectionEpochRef = { current: 1 }
    const selectSession = vi.fn<(id: string, opts?: unknown) => void>((id) => {
      selectedSessionIdRef.current = id
    })
    const applyResolvedSideChat = vi.fn<(session: CollaborationSession) => void>()
    const setPreviewBackToSideChatId = vi.fn<Dispatch<SetStateAction<string | undefined>>>()
    const showWarning = vi.fn<(msg: string) => void>()
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() => {
      const panels = useWorkspacePanels({
        selectedSessionId: selectedSessionIdRef.current,
        selectedSessionIdRef,
        activeSideChatId: undefined,
        previewBackToSideChatId: SIDE_OTHER,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen: vi.fn<PanelsInput['setSideChatsOpen']>(),
        setActiveSideChatId: vi.fn<PanelsInput['setActiveSideChatId']>(),
        setPreviewBackToSideChatId,
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      })
      const handleSelect = useWorkspaceSearchNavigation({
        queryClient,
        selectedSessionId: selectedSessionIdRef.current,
        selectedSessionIdRef,
        catalogSessions: initialSessions,
        userSelectionEpochRef,
        beginUserSelection: () => {
          userSelectionEpochRef.current += 1
          return userSelectionEpochRef.current
        },
        bumpInspectorNavigationEpoch: vi.fn<() => void>(),
        selectSession,
        panels,
        clearSessionSettingsState: vi.fn<() => void>(),
        setPreviewBackToSideChatId: (id) => setPreviewBackToSideChatId(id),
        applyResolvedSideChat,
        showWarning,
        showToast: vi.fn<(m: string) => void>(),
      })
      return { panels, handleSelect }
    })

    // 1. Forked comment with cutoff_message -> SIDE_B (parent ROOT_A) switches to ROOT_A, opens SIDE_B, clears previewBackToSideChatId, navigates to MSG_ID
    act(() => {
      result.current.handleSelect({
        id: `comment:${COMMENT_ID}`,
        kind: 'comment',
        projectId: PROJECT_ID,
        sessionId: ROOT_FORK,
        title: 'Forked @Main comment',
        snippet: 'Side msg',
      })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(setPreviewBackToSideChatId).toHaveBeenCalledWith(undefined)
    expect(resolveNativeSessionMock).toHaveBeenCalledWith({ sessionId: SIDE_B })
    expect(selectSession).toHaveBeenCalledWith(
      ROOT_A,
      expect.objectContaining({ native: true, skipOpenedRecord: true }),
    )
    expect(applyResolvedSideChat).toHaveBeenCalledWith(sideChatB)
    expect(result.current.panels.messageNavigation).toEqual(
      expect.objectContaining({ sessionId: SIDE_B, messageId: MSG_ID }),
    )

    // 2. Archived source side chat shows warning and does NOT open a blank panel or overwrite navigation
    sideChatArchived = true
    selectedSessionIdRef.current = ROOT_FORK
    selectSession.mockClear()
    applyResolvedSideChat.mockClear()
    act(() => {
      result.current.panels.setMessageNavigation(undefined)
      result.current.handleSelect({
        id: `comment:${COMMENT_ID}`,
        kind: 'comment',
        projectId: PROJECT_ID,
        sessionId: ROOT_FORK,
        title: 'Archived @Main comment',
        snippet: 'Side msg',
      })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(showWarning).toHaveBeenCalledWith('The source side chat is no longer available.')
    expect(selectSession).not.toHaveBeenCalled()
    expect(applyResolvedSideChat).not.toHaveBeenCalled()
    expect(result.current.panels.messageNavigation).toBeUndefined()
  })

  it('clears residual DOM selection on message jumps, fences in-flight search hits via inspectorNavigationEpochRef, and avoids dangling previewBackToSideChatId on failed file comment reads', async () => {
    // 1. Residual non-collapsed DOM text selection is cleared before same-session message jump
    const textHost = document.createElement('p')
    textHost.textContent = 'Residual highlighted text in message'
    document.body.appendChild(textHost)
    const range = document.createRange()
    range.setStart(textHost.firstChild!, 0)
    range.setEnd(textHost.firstChild!, 8)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    expect(window.getSelection()?.isCollapsed).toBe(false)

    let resolvePlan!: (value: RpcResult<ConversationPage>) => void
    const navCtx = setupNavigation({
      selectedSessionId: ROOT_A,
      getConversation: () =>
        new Promise((resolve) => {
          resolvePlan = resolve
        }),
    })
    try {
      navCtx.handleSelect({
        id: `message:${MSG_ID}`,
        kind: 'message',
        projectId: PROJECT_ID,
        sessionId: ROOT_A,
        messageId: MSG_ID,
        title: 'Root A',
        snippet: 'jump target',
      })
      expect(window.getSelection()?.rangeCount).toBe(0)
    } finally {
      textHost.remove()
    }

    // 2. Bumping inspectorNavigationEpochRef while a plan search hit is awaiting IPC discards late result
    navCtx.panels.dismissInspectorForMainFocus.mockClear()
    navCtx.panels.setMessageNavigation.mockClear()
    navCtx.handleSelect({
      id: `plan:${RUN_ID}`,
      kind: 'plan',
      projectId: PROJECT_ID,
      sessionId: ROOT_A,
      runId: RUN_ID,
      title: 'Plan v1',
      snippet: '# Plan',
    })
    // User manually opens Side Chats / Plan / File while IPC is in flight
    navCtx.inspectorNavigationEpochRef.current += 1
    const planDoc = {
      id: '00000000-0000-4000-8000-000000000088',
      sha256: 'd'.repeat(64),
      bytes: 12,
      chars: 12,
    }
    await act(async () => {
      resolvePlan({
        ok: true,
        value: {
          scope: 'collaboration',
          sessionId: ROOT_A,
          view: {
            task: {
              protocol: COLLABORATION_PROTOCOL,
              id: TASK_ID,
              sessionId: ROOT_A,
              kind: 'plan',
              revision: 1,
              owner: 'codex',
              reviewer: 'claude',
              task: 'Plan',
              taskMessageId: MSG_ID,
              stage: 'plan',
              actor: 'codex',
              status: 'complete',
              automation: 'paused',
              runId: RUN_ID,
              inputSequence: 1,
              handledInputSequence: 1,
              planVersion: 1,
              planReference: {
                version: 1,
                sourceRunId: RUN_ID,
                sourceMessageId: MSG_ID,
                document: planDoc,
              },
              discussionRounds: 0,
              reviewCycles: 0,
              repairAttempts: 0,
            },
            planSource: { runId: RUN_ID, messageId: MSG_ID },
            reportAvailable: false,
            accepted: true,
            actionable: false,
            availableActions: [],
            documents: [{ key: 'plan', source: planDoc }],
          },
        },
      })
      await Promise.resolve()
    })
    expect(navCtx.panels.dismissInspectorForMainFocus).not.toHaveBeenCalled()
    expect(navCtx.panels.setMessageNavigation).not.toHaveBeenCalled()

    // 3. Side Chat file comment read failure does NOT leave dangling previewBackToSideChatId,
    //    and <1100px 160ms timer respects inspectorNavigationEpochRef
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        resolveCommentSource: vi.fn<
          (sessionId: string, commentId: string) => Promise<RpcResult<unknown>>
        >(async () => ({
          ok: true,
          value: {
            status: 'resolved',
            anchor: {
              type: 'file',
              path: 'src/deleted.ts',
              contentHash: 'e'.repeat(64),
              startLine: 1,
              startColumn: 1,
              endLine: 2,
              endColumn: 5,
              quote: 'gone',
            },
          },
        })),
        readProjectFile: vi.fn<() => Promise<RpcResult<unknown>>>(async () => ({
          ok: false,
          error: { code: 'VALIDATION', message: 'File removed' },
        })),
      },
    })
    const setPreviewBackToSideChatId = vi.fn<Dispatch<SetStateAction<string | undefined>>>()
    const showToast = vi.fn<(msg: string, tone?: unknown) => void>()
    const panelInspectorEpochRef = { current: 1 }
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() =>
      useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef: { current: ROOT_A },
        activeSideChatId: SIDE_B,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        inspectorNavigationEpochRef: panelInspectorEpochRef,
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen: vi.fn<PanelsInput['setSideChatsOpen']>(),
        setActiveSideChatId: vi.fn<PanelsInput['setActiveSideChatId']>(),
        setPreviewBackToSideChatId,
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast,
      }),
    )

    act(() => {
      result.current.openCommentById(SIDE_B, COMMENT_ID, { expectedParentSessionId: ROOT_A })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(showToast).toHaveBeenCalledWith('Comment source is unavailable.', 'error')
    expect(setPreviewBackToSideChatId).not.toHaveBeenCalledWith(SIDE_B)

    // <1100px 160ms timer aborted when inspectorNavigationEpochRef advances during drawer close
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 900 })
    act(() => {
      result.current.navigateMainMessageTarget(
        ROOT_A,
        { messageId: MSG_ID, startOffset: 0, endOffset: 0, textBasis: MESSAGE_ANCHOR_TEXT_BASIS },
        { dismissPanels: true },
      )
    })
    panelInspectorEpochRef.current += 1
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(result.current.messageNavigation).toBeUndefined()
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
  })

  it('clears specialist/worktree inspection targets on same-session file, plan, and Side Chat search hits without closing plan overlay on plan hits', async () => {
    // 1. Same-session file search hit invokes clearInspectionTargets before opening project file.
    const navFile = setupNavigation({ selectedSessionId: ROOT_A })
    act(() => {
      navFile.handleSelect({
        id: 'file:src/app.ts',
        kind: 'file',
        title: 'src/app.ts',
        snippet: 'src/app.ts',
        projectId: PROJECT_ID,
        filePath: 'src/app.ts',
      })
    })
    expect(navFile.panels.clearInspectionTargets).toHaveBeenCalledTimes(1)
    expect(navFile.panels.openProjectFile).toHaveBeenCalledWith({ path: 'src/app.ts' }, ROOT_A)

    // 2. Same-parent Side Chat search hit invokes clearInspectionTargets alongside clearContextPanels.
    const rootSession = makeSession({ id: ROOT_A, title: 'Root A' })
    const sideSession = makeSession({ id: SIDE_B, parentSessionId: ROOT_A, title: 'Side B' })
    const navSide = setupNavigation({
      selectedSessionId: ROOT_A,
      catalogSessions: [rootSession],
      resolveNativeSession: async () => ({
        ok: true,
        value: { kind: 'change', revision: 2, session: rootSession, resolvedSideChat: sideSession },
      }),
    })
    act(() => {
      navSide.handleSelect({
        id: `session:${SIDE_B}`,
        kind: 'session',
        title: 'Side B',
        snippet: 'Side B',
        projectId: PROJECT_ID,
        sessionId: SIDE_B,
        parentSessionId: ROOT_A,
      })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(navSide.panels.clearInspectionTargets).toHaveBeenCalledTimes(1)

    // 3. Same-session plan hit calls dismissInspectorForMainFocus({ closePlanOverlay: false }):
    //    useWorkspacePanels MUST bump inspectionResetToken while leaving overlayCloseToken unchanged.
    type PanelsInput = Parameters<typeof useWorkspacePanels>[0]
    const { result } = renderHook(() =>
      useWorkspacePanels({
        selectedSessionId: ROOT_A,
        selectedSessionIdRef: { current: ROOT_A },
        activeSideChatId: undefined,
        previewBackToSideChatId: undefined,
        workspaceChangesPanel: undefined,
        setWorkspaceChangesPanel: vi.fn<PanelsInput['setWorkspaceChangesPanel']>(),
        projectFileSessionId: undefined,
        setProjectFileSessionId: vi.fn<PanelsInput['setProjectFileSessionId']>(),
        inspectorNavigationEpochRef: { current: 1 },
        onInspectorNavigate: vi.fn<() => void>(),
        conversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['conversation']['saveCommentDraft']>(),
        },
        sideChatConversation: {
          snapshot: undefined,
          saveCommentDraft: vi.fn<PanelsInput['sideChatConversation']['saveCommentDraft']>(),
        },
        setSessionSettingsOpen: vi.fn<PanelsInput['setSessionSettingsOpen']>(),
        setSessionSettingsEditorState: vi.fn<PanelsInput['setSessionSettingsEditorState']>(),
        setSideChatsOpen: vi.fn<PanelsInput['setSideChatsOpen']>(),
        setActiveSideChatId: vi.fn<PanelsInput['setActiveSideChatId']>(),
        setPreviewBackToSideChatId: vi.fn<PanelsInput['setPreviewBackToSideChatId']>(),
        maybeDiscardEmptySideChat: vi.fn<PanelsInput['maybeDiscardEmptySideChat']>(() => false),
        openSideChatDetail: vi.fn<PanelsInput['openSideChatDetail']>(),
        showToast: vi.fn<PanelsInput['showToast']>(),
      }),
    )
    const initialOverlayToken = result.current.overlayCloseToken
    const initialInspectionToken = result.current.inspectionResetToken
    act(() => {
      result.current.dismissInspectorForMainFocus({
        clearMessageNavigation: false,
        closePlanOverlay: false,
      })
    })
    expect(result.current.overlayCloseToken).toBe(initialOverlayToken)
    expect(result.current.inspectionResetToken).toBe(initialInspectionToken + 1)
  })
})
