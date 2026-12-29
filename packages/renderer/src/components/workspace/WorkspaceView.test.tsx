// @vitest-environment jsdom

import type { ComponentProps } from 'react'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type {
  AgentActivity,
  AgentRun,
  CollaborationSession,
  ConversationPage,
  DesktopBridge,
  Project,
  RoleDelegationSummary,
  RpcResult,
  SessionPage,
  SessionPageInput,
} from '@pact/contracts'

import { SESSION_CATALOG_PAGE_ITEMS, defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { SessionWorkspaceFlow } from './useSessionWorkspace'

import { CollaborationQuestionCard } from '../conversation/CollaborationQuestionCard'
import { useConversation, type DecisionAnswerDraft } from '../conversation/useConversation'
import { InputReplacement } from '../ui/InputReplacement'
import { useSessionWorkspace } from './useSessionWorkspace'
import { WorkspaceView } from './WorkspaceView'

type Props = Omit<ComponentProps<typeof WorkspaceView>, 'sessionWorkspace'>

function WorkspaceFixture(props: Props) {
  const workspace = useSessionWorkspace(false, props.projects, props.onRetry)
  return <WorkspaceView {...props} sessionWorkspace={workspace} />
}

vi.mock('./ProjectNavigation', () => ({ ProjectNavigation: () => <nav>Projects</nav> }))
vi.mock('./SessionHeader', () => ({ SessionHeader: () => <header>Session</header> }))
// Keep the real replacement surfaces and question card at WorkspaceView's visibility boundary.
// Conversation loading and backend projections are unrelated to switching settings pages.
vi.mock('../conversation/ConversationView', () => ({ ConversationView: ConversationFixture }))

const conversationHookCapture = {
  onRequestRestoreCheckpoint: undefined as ((checkpointId: string) => void) | undefined,
  onUndoWorkspaceChanges: undefined as ((changeSetId: string) => Promise<boolean>) | undefined,
  onSelectSpecialistRun: undefined as ((runId: string) => void) | undefined,
}

function ConversationFixture(props: {
  onRequestRestoreCheckpoint?: ((checkpointId: string) => void) | undefined
  onUndoWorkspaceChanges?: ((changeSetId: string) => Promise<boolean>) | undefined
  onSelectSpecialistRun?: ((runId: string) => void) | undefined
}) {
  useEffect(() => {
    conversationHookCapture.onRequestRestoreCheckpoint = props.onRequestRestoreCheckpoint
    conversationHookCapture.onUndoWorkspaceChanges = props.onUndoWorkspaceChanges
    conversationHookCapture.onSelectSpecialistRun = props.onSelectSpecialistRun
  }, [props.onRequestRestoreCheckpoint, props.onUndoWorkspaceChanges, props.onSelectSpecialistRun])
  const [decision] = useState(() => ({
    reference: {
      taskId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      decisionInputSequence: 1,
      expectedInputSequence: 1,
    },
    questions: [
      {
        id: 'q1',
        prompt: 'How should we proceed?',
        selection: 'single' as const,
        options: [
          { id: 'yes', label: 'Keep current scope' },
          { id: 'no', label: 'Split into stages' },
        ],
      },
    ],
  }))
  const [draft, setDraft] = useState<DecisionAnswerDraft>()
  return (
    <InputReplacement
      replacement={{
        key: decision.reference.taskId,
        // Active input panes explicitly reset visibility in production CSS.
        // Vitest stubs CSS, so retain that load-bearing declaration in this fixture.
        content: (
          <div style={{ visibility: 'visible' }}>
            <CollaborationQuestionCard
              actor="codex"
              disabled={false}
              decision={decision}
              draft={draft}
              onDraftChange={(value) => {
                setDraft(value)
                return true
              }}
              onSubmit={() => {}}
              canSubmit
            />
          </div>
        ),
      }}
    >
      <textarea aria-label="Message" defaultValue="Ordinary message draft" />
    </InputReplacement>
  )
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})
afterEach(() => {
  cleanup()
  conversationHookCapture.onRequestRestoreCheckpoint = undefined
  conversationHookCapture.onUndoWorkspaceChanges = undefined
  conversationHookCapture.onSelectSpecialistRun = undefined
  vi.unstubAllGlobals()
})

function fixture(): Props {
  const noop = vi.fn<() => void>()
  const succeeds = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const completes = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const projectId = crypto.randomUUID()
  const sessionId = crypto.randomUUID()
  const timestamp = '2026-10-23T00:00:00.000Z'
  return {
    projects: [
      {
        id: projectId,
        name: 'Project',
        directoryPath: '/project',
        kind: 'directory',
        createdAt: timestamp,
      },
    ],
    sessions: [
      {
        id: sessionId,
        projectId,
        title: 'Session',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        settings: {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInSessionAdvisorRole('claude')],
        },
        settingsRevision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ],
    selectedSessionId: sessionId,
    selectedProjectId: projectId,
    loading: false,
    sessionsLoading: false,
    adding: false,
    creatingSession: false,
    savingSessionSettings: false,
    settingsPage: null,
    agentActionsEnabled: true,
    settingsButtonRef: { current: null },
    creationLoading: false,
    sessionSettingsLoading: false,
    sessionSettingsOpen: false,
    projectFilePanelExpanded: false,
    conversationVisible: true,
    conversationHistory: {
      protectReading: noop,
      readingPositionLost: false,
      retryRead: noop,
      loadingPage: false,
      gapRecoveryPending: false,
      draftLimitExceeded: false,
      draftsLoading: false,
      draftError: false,
      retryDrafts: noop,
      retryComments: noop,
      oversizedActivities: {},
      loadOlder: completes,
      loadLatest: completes,
      recoverFromGap: completes,
      historyResyncToken: 0,
      ensureMessage: completes,
      loadActivities: completes,
      loadRunArtifacts: completes,
      closeRunArtifacts: noop,
      loadMoreActivityBody: vi.fn<Props['conversationHistory']['loadMoreActivityBody']>(),
    },
    conversationComposer: '',
    conversationLoading: false,
    sendingMessage: false,
    stoppingMessage: false,
    conversationComposerSkills: [],
    nativeInputDrafts: {},
    onForkSessionCreated: noop,
    onSaveSessionPermission: succeeds,
    onSaveSessionSpeed: succeeds,
    onAddProject: noop,
    onArchiveProject: noop,
    onRenameProject: vi.fn<Props['onRenameProject']>(),
    onRetry: noop,
    onRetrySessions: noop,
    onOpenSettings: noop,
    onBackToApp: noop,
    onStartSession: noop,
    onCancelSessionCreation: noop,
    onCreateSession: noop,
    onSelectSession: noop,
    onOpenSessionSettings: noop,
    onSessionSettingsOpenChange: noop,
    onRetrySessionSettings: noop,
    onSaveSessionSettings: noop,
    onArchiveSession: noop,
    onRenameSession: succeeds,
    onSendMessage: succeeds,
    onSaveCommentDraft: vi.fn<Props['onSaveCommentDraft']>(),
    onRemoveCommentDraft: succeeds,
    onOpenComment: noop,
    onNotice: noop,
    onConversationComposerChange: noop,
    onConversationComposerDocumentChange: noop,
    onOpenSkillDocument: noop,
    onRetrySkillDocument: noop,
    onConversationComposerSkillsChange: noop,
    onConversationComposerMentionChange: noop,
    onCreateFileComment: succeeds,
    onStopRun: succeeds,
    onUndoWorkspaceChanges: succeeds,
    onRespondNativeInput: succeeds,
    onNativeInputDraftChange: noop,
    onRespondNativePermission: succeeds,
    onOpenWorkspaceChanges: noop,
    onPrepareWorkspaceChanges: vi.fn<() => number>().mockReturnValue(1),
    onOpenProjectFile: noop,
    onProjectFilePanelExpandedChange: noop,
    onRetryProjectFile: noop,
  }
}

function isPainted(element: HTMLElement): boolean {
  // A descendant can override inherited visibility. Checking every ancestor's
  // visibility would incorrectly treat the original leaking card as hidden.
  if (['hidden', 'collapse'].includes(getComputedStyle(element).visibility)) return false
  for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor)
    if (style.display === 'none' || style.opacity === '0') return false
  }
  return true
}

it('hides pending input on every settings page and preserves both drafts when returning', () => {
  const props = fixture()
  const client = new QueryClient()
  const view = render(<WorkspaceFixture {...props} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
  const reply = screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: 'Your answer or additional context',
  })
  const message = screen.getByLabelText<HTMLTextAreaElement>('Message')
  const replyPane = reply.closest<HTMLElement>('[style]')!
  const messagePane = message.closest<HTMLElement>('.input-replacement-pane')!
  fireEvent.change(reply, { target: { value: 'Unsent reply' } })
  expect(isPainted(replyPane)).toBe(true)
  for (const settingsPage of ['appearance', 'session-defaults', 'updates'] as const) {
    view.rerender(
      <WorkspaceFixture
        {...props}
        settingsPage={settingsPage}
        conversationVisible={false}
        settingsView={<h1>{settingsPage}</h1>}
      />,
    )
    expect(isPainted(screen.getByRole('heading', { name: settingsPage }))).toBe(true)
    expect(isPainted(replyPane)).toBe(false)
    expect(isPainted(messagePane)).toBe(false)
    expect(view.container.contains(reply)).toBe(true)
    view.rerender(<WorkspaceFixture {...props} />)
    expect(screen.getByRole('textbox', { name: 'Your answer or additional context' })).toBe(reply)
    expect(isPainted(replyPane)).toBe(true)
    expect(reply.value).toBe('Unsent reply')
    expect(message.value).toBe('Ordinary message draft')
  }
  expect(props.onSendMessage).not.toHaveBeenCalled()
})

it('renders Add project and preserves keyboard focus across ProjectNavigation virtual scroll', async () => {
  const rect = {
    top: 0,
    left: 0,
    right: 240,
    bottom: 200,
    width: 240,
    height: 200,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  }
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(240)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
      }
      observe(target: Element) {
        this.callback(
          [
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test ResizeObserver entry shape in jsdom.
            {
              target,
              contentRect: rect,
              borderBoxSize: [{ inlineSize: 240, blockSize: 200 }],
            } as unknown as ResizeObserverEntry,
          ],
          this,
        )
      }
      unobserve() {}
      disconnect() {}
    },
  )

  const { ProjectNavigation } =
    await vi.importActual<typeof import('./ProjectNavigation')>('./ProjectNavigation')
  const projects: Project[] = Array.from({ length: 60 }, (_, index) => ({
    id: crypto.randomUUID(),
    name: `Project ${String(index).padStart(2, '0')}`,
    directoryPath: `/tmp/project-${index}`,
    kind: 'directory',
    createdAt: new Date(Date.parse('2026-10-23T00:00:00.000Z') + index).toISOString(),
  }))
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled workspace stub for ProjectNavigation virtual scroll verification.
  const workspace = {
    catalog: {
      navigation: {
        projects: Object.fromEntries(
          projects.map((project) => [
            project.id,
            {
              hasGroups: false,
              revision: 0,
              windows: {
                ungrouped: {
                  kind: 'page' as const,
                  projectId: project.id,
                  scope: { kind: 'ungrouped' as const },
                  groupRevision: 0,
                  revision: 0,
                  ids: [],
                  hasGroups: false,
                  touched: 0,
                },
              },
            },
          ]),
        ),
      },
      sessions: [],
    },
    creating: false,
    writingOrganization: false,
    checkingWrite: false,
    setVisibleWindows: vi.fn<() => void>(),
    loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>().mockResolvedValue(true),
    loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>().mockResolvedValue(true),
  } as unknown as SessionWorkspaceFlow
  const base = fixture()
  render(
    <ProjectNavigation
      projects={projects}
      sessions={[]}
      workspace={workspace}
      loading={false}
      adding={false}
      navigationVisible={false}
      settingsButtonRef={base.settingsButtonRef}
      onAddProject={base.onAddProject}
      onArchiveProject={base.onArchiveProject}
      onRenameProject={base.onRenameProject}
      onOpenSettings={base.onOpenSettings}
      onStartSession={base.onStartSession}
      onSelectSession={base.onSelectSession}
      onArchiveSession={base.onArchiveSession}
    />,
  )

  try {
    expect(screen.getByRole('button', { name: /^Add project$/u })).toBeTruthy()
    const nav = screen.getByRole('navigation', { name: 'Projects and Sessions' })
    Object.defineProperty(nav, 'clientHeight', { value: 200, configurable: true })
    Object.defineProperty(nav, 'scrollHeight', { value: 2400, configurable: true })

    const firstProjectButton = screen.getByRole('button', {
      name: /^Collapse Project Project 00$/u,
    })
    firstProjectButton.focus()
    expect(nav.contains(document.activeElement)).toBe(true)

    nav.scrollTop = 1400
    fireEvent.scroll(nav)
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /^Collapse Project Project 00$/u })).toBeNull(),
    )
    expect(nav.contains(document.activeElement)).toBe(true)
  } finally {
    vi.restoreAllMocks()
  }
})

it('rebases loadPage after CONFLICT on explicit older page to load five unseen sessions', async () => {
  const projectId = crypto.randomUUID()
  const project: Project = {
    id: projectId,
    name: 'Catalog scale',
    directoryPath: '/tmp/catalog-scale',
    kind: 'git',
    createdAt: '2026-10-23T00:00:00.000Z',
  }
  const baseSettings: CollaborationSession['settings'] = {
    lead: { agentId: 'codex', model: null, effort: null },
    roles: [defaultBuiltInSessionAdvisorRole('claude')],
  }
  const makeSession = (index: number): CollaborationSession => {
    const createdAt = new Date(Date.parse('2026-10-23T00:00:00.000Z') + index).toISOString()
    return {
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      projectId,
      title: `Session ${index}`,
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: baseSettings,
      settingsRevision: 1,
      createdAt,
      updatedAt: createdAt,
    }
  }
  const firstBatch = [990, 980, 970, 960, 950].map(makeSession)
  const secondBatch = [940, 930, 920, 910, 900].map(makeSession)
  const pageCursor = (last: CollaborationSession, revision: number): SessionPage['nextCursor'] => ({
    projectId,
    scope: { kind: 'ungrouped' },
    revision,
    direction: 'older',
    createdAt: last.createdAt,
    id: last.id,
  })
  const firstCursor = pageCursor(firstBatch.at(-1)!, 1)
  const rebasedCursor1 = pageCursor(firstBatch.at(-1)!, 2)
  const rebasedCursor2 = pageCursor(secondBatch.at(-1)!, 2)

  const getSessionPage = vi.fn<(input: SessionPageInput) => Promise<RpcResult<SessionPage>>>(
    async (input: SessionPageInput) => {
      if (!input.cursor && getSessionPage.mock.calls.length === 1) {
        return {
          ok: true as const,
          value: {
            kind: 'page' as const,
            projectId,
            scope: { kind: 'ungrouped' as const },
            groupRevision: 0,
            revision: 1,
            sessions: firstBatch,
            nextCursor: firstCursor,
            hasGroups: false,
          },
        }
      }
      if (input.cursor?.revision === 1) {
        return {
          ok: false as const,
          error: { code: 'CONFLICT' as const, message: 'Revision changed.' },
        }
      }
      if (!input.cursor) {
        return {
          ok: true as const,
          value: {
            kind: 'page' as const,
            projectId,
            scope: { kind: 'ungrouped' as const },
            groupRevision: 0,
            revision: 2,
            sessions: firstBatch,
            nextCursor: rebasedCursor1,
            hasGroups: false,
          },
        }
      }
      return {
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: { kind: 'ungrouped' as const },
          groupRevision: 0,
          revision: 2,
          sessions: secondBatch,
          nextCursor: rebasedCursor2,
          hasGroups: false,
        },
      }
    },
  )

  vi.stubGlobal('pact', { getSessionPage })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Harness() {
    const workspace = useSessionWorkspace(true, [project], () => {})
    const [loadedState, setLoadedState] = useState('idle')
    const ids = workspace.catalog?.navigation?.projects[projectId]?.windows.ungrouped?.ids ?? []
    return (
      <>
        <button
          type="button"
          onClick={() => {
            void workspace
              .loadPage({
                projectId,
                scope: { kind: 'ungrouped' },
                cursor: firstCursor,
              })
              .then((result) => setLoadedState(String(result)))
          }}
        >
          Load older
        </button>
        <output aria-label="Loaded state">{loadedState}</output>
        <output aria-label="Window ids">{JSON.stringify(ids)}</output>
      </>
    )
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  )

  await waitFor(() =>
    expect(JSON.parse(screen.getByLabelText('Window ids').textContent ?? '[]')).toEqual(
      firstBatch.map((item) => item.id),
    ),
  )

  fireEvent.click(screen.getByRole('button', { name: 'Load older' }))
  await waitFor(() => expect(screen.getByLabelText('Loaded state').textContent).toBe('true'))
  expect(getSessionPage).toHaveBeenCalledTimes(4)
  await waitFor(() =>
    expect(JSON.parse(screen.getByLabelText('Window ids').textContent ?? '[]')).toEqual(
      [...firstBatch, ...secondBatch].map((item) => item.id),
    ),
  )
  expect(secondBatch).toHaveLength(SESSION_CATALOG_PAGE_ITEMS)
})

it('wires onForkSessionStarted into CheckpointRestoreModal and refreshes Whole session diff after Undo (Critical #1 + Medium #5)', async () => {
  const showDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
  const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false
    },
  })

  try {
    const props = fixture()
    const session = props.sessions[0]!
    const checkpointId = crypto.randomUUID()
    const forkedSessionId = crypto.randomUUID()
    const targetMessageId = crypto.randomUUID()
    const changeSetId = crypto.randomUUID()
    const timestamp = '2026-11-30T00:00:00.000Z'

    const opening = { selectionEpoch: 7, openingId: 'opening-7' }
    const onForkSessionStarted = vi.fn<() => typeof opening>(() => opening)
    const onForkSessionCreated = vi.fn<Props['onForkSessionCreated']>()
    const onUndoWorkspaceChanges = vi.fn<Props['onUndoWorkspaceChanges']>(async () => true)
    const readSessionDiff = vi.fn<
      NonNullable<import('@pact/contracts').DesktopBridge['readSessionDiff']>
    >(async () => ({
      ok: true as const,
      value: {
        sessionId: session.id,
        baselineCheckpointId: checkpointId,
        headCheckpointId: checkpointId,
        fromCheckpointId: null,
        toCheckpointId: null,
        target: 'working_tree' as const,
        fileCount: 1,
        additions: 2,
        deletions: 1,
        files: [],
        nextPath: null,
        unavailableReason: null,
      },
    }))
    const forkChange = {
      kind: 'change' as const,
      revision: 2,
      session: { ...session, id: forkedSessionId, title: 'Forked session' },
    }
    const checkpoint = {
      id: checkpointId,
      sessionId: session.id,
      projectId: session.projectId,
      runId: crypto.randomUUID(),
      sequence: 2,
      kind: 'turn_settled' as const,
      refName: `refs/pact/checkpoints/${session.id}/2`,
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      headCommitOid: 'c'.repeat(40),
      pinned: false,
      sourceCheckpointId: null,
      createdAt: timestamp,
    }

    vi.stubGlobal('pact', {
      readSessionDiff,
      readWorkspaceChangeFile: vi.fn<
        import('@pact/contracts').DesktopBridge['readWorkspaceChangeFile']
      >(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: 'No preview' },
      })),
      readWorkspaceChanges: vi.fn<import('@pact/contracts').DesktopBridge['readWorkspaceChanges']>(
        async () => ({
          ok: false as const,
          error: { code: 'CONFLICT' as const, message: 'No list' },
        }),
      ),
      previewSessionCheckpointRestore: vi.fn<
        NonNullable<import('@pact/contracts').DesktopBridge['previewSessionCheckpointRestore']>
      >(async () => ({
        ok: true as const,
        value: {
          checkpoint,
          liveTreeOid: 'd'.repeat(40),
          alreadyMatches: false,
          fileCount: 1,
          modifiedCount: 1,
          restoredCount: 0,
          deletedCount: 0,
          files: [
            {
              path: 'src/a.ts',
              previousPath: null,
              action: 'modify' as const,
              additions: 2,
              deletions: 1,
            },
          ],
          truncated: false,
          nativeContextPolicy: 'workspace_files_only' as const,
          notice: 'Safety snapshot saved.',
          blockers: [],
          targetAnchor: {
            agentId: 'claude' as const,
            createdAt: timestamp,
            preview: 'Refactored lock',
            messageId: targetMessageId,
          },
          forkEligibility: {
            eligible: true,
            reason: null,
            targetMessageId,
            sourceRevision: 'rev-1',
            messageRevision: 1,
            settingsRevision: 1,
            fullAccessAgents: [],
          },
        },
      })),
      restoreAndForkSessionCheckpoint: vi.fn<
        NonNullable<import('@pact/contracts').DesktopBridge['restoreAndForkSessionCheckpoint']>
      >(async (input) => ({
        ok: true as const,
        value: {
          restoreResult: {
            restoredCheckpoint: checkpoint,
            protectiveCheckpoint: null,
            appliedFileCount: 1,
            nativeContextPolicy: 'workspace_files_only' as const,
            notice: 'Restored 1 file.',
          },
          fork: {
            status: 'created' as const,
            change: forkChange,
            operation: {
              id: input.operationId,
              sourceSessionId: session.id,
              sourceMessageId: targetMessageId,
              sourceSequence: 2,
              sessionId: forkedSessionId,
              revision: 1,
              ready: true,
              sides: [],
            },
          },
        },
      })),
      forkSession: vi.fn<import('@pact/contracts').DesktopBridge['forkSession']>(async () => ({
        ok: true as const,
        value: { kind: 'state' as const, operation: null },
      })),
      onConversationChanged: vi.fn<
        import('@pact/contracts').DesktopBridge['onConversationChanged']
      >(() => () => undefined),
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <WorkspaceFixture
          {...props}
          onForkSessionStarted={onForkSessionStarted}
          onForkSessionCreated={onForkSessionCreated}
          onUndoWorkspaceChanges={onUndoWorkspaceChanges}
          workspaceChangesPanel={{
            sessionId: session.id,
            changeSetId,
            path: 'src/a.ts',
            revision: 1,
          }}
        />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(readSessionDiff).toHaveBeenCalledTimes(1))

    // Succeeding onUndoWorkspaceChanges must bump sessionDiffRefreshToken and refetch Whole session count.
    await conversationHookCapture.onUndoWorkspaceChanges?.(changeSetId)
    await waitFor(() => expect(readSessionDiff).toHaveBeenCalledTimes(2))

    // Opening CheckpointRestoreModal via WorkspaceView and choosing Restore & fork must forward opening!
    fireEvent.click(document.body)
    await waitFor(() => expect(conversationHookCapture.onRequestRestoreCheckpoint).toBeDefined())
    conversationHookCapture.onRequestRestoreCheckpoint?.(checkpointId)

    await screen.findByText(/Refactored lock/u)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore & fork' }))

    await waitFor(() =>
      expect(onForkSessionCreated).toHaveBeenLastCalledWith(forkChange, true, opening),
    )
    expect(onForkSessionStarted).toHaveBeenCalledTimes(1)
  } finally {
    // Unmount CheckpointRestoreModal before restoring HTMLDialogElement.prototype.close,
    // otherwise afterEach cleanup() runs the dialog unmount effect after close() is deleted.
    cleanup()
    for (const [name, descriptor] of [
      ['showModal', showDescriptor],
      ['close', closeDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
    }
  }
})

it('inspects parallel fan-out specialists with real useConversation without crashing on update depth and releases reading state on switch and close', async () => {
  const props = fixture()
  const session = props.sessions[0]!
  const timestamp = '2026-12-12T06:30:00.000Z'
  const incarnation = crypto.randomUUID()
  const userMessageId = crypto.randomUUID()
  const leadRunId = crypto.randomUUID()
  const batchId = crypto.randomUUID()
  const triageRunAId = crypto.randomUUID()
  const triageRunBId = crypto.randomUUID()
  const delegationAId = crypto.randomUUID()
  const delegationBId = crypto.randomUUID()
  const targetRoleId = crypto.randomUUID()

  const specialistRunA: AgentRun = {
    contextMode: 'clean_brief',
    id: triageRunAId,
    sessionId: session.id,
    userMessageId,
    agentId: 'agy',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    roleId: targetRoleId,
    roleSlug: 'triage',
    roleDisplayName: 'Triage specialist',
    delegationId: delegationAId,
    fanoutBatchId: batchId,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  const specialistRunB: AgentRun = {
    contextMode: 'clean_brief',
    id: triageRunBId,
    sessionId: session.id,
    userMessageId,
    agentId: 'agy',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    roleId: targetRoleId,
    roleSlug: 'triage',
    roleDisplayName: 'Triage specialist',
    delegationId: delegationBId,
    fanoutBatchId: batchId,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  const delegations: RoleDelegationSummary[] = [
    {
      id: delegationAId,
      sessionId: session.id,
      rootUserMessageId: userMessageId,
      parentRunId: leadRunId,
      turnSequenceOrdinal: 1,
      targetRoleId,
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage specialist',
      targetRoleRevision: 1,
      targetAgentId: 'agy',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Triage build group A',
      doneCriteria: 'Report per-build verdicts.',
      status: 'completed',
      specialistRunId: triageRunAId,
      fanoutBatchId: batchId,
      outcomeKind: 'partial',
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    {
      id: delegationBId,
      sessionId: session.id,
      rootUserMessageId: userMessageId,
      parentRunId: leadRunId,
      turnSequenceOrdinal: 2,
      targetRoleId,
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage specialist',
      targetRoleRevision: 1,
      targetAgentId: 'agy',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      goal: 'Triage build group B',
      doneCriteria: 'Report per-build verdicts.',
      status: 'completed',
      specialistRunId: triageRunBId,
      fanoutBatchId: batchId,
      outcomeKind: 'partial',
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]

  const activitiesByRun = new Map<string, AgentActivity[]>([
    [
      triageRunAId,
      [
        {
          id: crypto.randomUUID(),
          sessionId: session.id,
          runId: triageRunAId,
          agentId: 'agy',
          nativeId: 'tool-a-1',
          kind: 'tool',
          toolName: 'read_file',
          title: 'Inspect build A trace',
          status: 'completed',
          sequence: 1,
          detailRevision: 0,
          segmentOrdinal: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    ],
    [
      triageRunBId,
      [
        {
          id: crypto.randomUUID(),
          sessionId: session.id,
          runId: triageRunBId,
          agentId: 'agy',
          nativeId: 'tool-b-1',
          kind: 'tool',
          toolName: 'read_file',
          title: 'Inspect build B trace',
          status: 'completed',
          sequence: 1,
          detailRevision: 0,
          segmentOrdinal: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    ],
  ])

  const messagesPage: ConversationPage = {
    scope: 'messages',
    sessionId: session.id,
    observation: { incarnation, sequence: 1 },
    header: {
      session: {
        id: session.id,
        title: session.title,
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: timestamp,
      },
      commentsRevision: 0,
      delegations,
    },
    messages: [
      {
        kind: 'complete',
        message: {
          id: userMessageId,
          sessionId: session.id,
          role: 'user',
          content: 'Check failed builds',
          contentRevision: 1,
          state: 'complete',
          sequence: 1,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        hasComments: false,
      },
      {
        kind: 'complete',
        message: {
          id: crypto.randomUUID(),
          sessionId: session.id,
          role: 'assistant',
          agentId: 'agy',
          runId: triageRunAId,
          content: 'Findings for build group A',
          contentRevision: 1,
          state: 'complete',
          sequence: 2,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        hasComments: false,
      },
      {
        kind: 'complete',
        message: {
          id: crypto.randomUUID(),
          sessionId: session.id,
          role: 'assistant',
          agentId: 'agy',
          runId: triageRunBId,
          content: 'Findings for build group B',
          contentRevision: 1,
          state: 'complete',
          sequence: 3,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
        hasComments: false,
      },
    ],
    runs: [specialistRunA, specialistRunB],
    hasOlder: false,
    hasNewer: false,
  }

  let activeIncarnation = incarnation
  const makeMessagesPage = (): ConversationPage => ({
    ...messagesPage,
    observation: { incarnation: activeIncarnation, sequence: 1 },
  })

  const getConversation = vi.fn<DesktopBridge['getConversation']>(async (input) => {
    if (input.scope === 'activities') {
      const items = activitiesByRun.get(input.runId) ?? []
      return {
        ok: true as const,
        value: {
          scope: 'activities' as const,
          sessionId: session.id,
          runId: input.runId,
          segmentOrdinal: input.segmentOrdinal ?? 0,
          observation: { incarnation: activeIncarnation, sequence: 1 },
          activities: items.map((activity) => ({ kind: 'complete' as const, activity })),
          truncated: false,
        },
      }
    }
    if (input.scope === 'drafts') {
      return {
        ok: true as const,
        value: {
          scope: 'drafts' as const,
          sessionId: session.id,
          observation: { incarnation: activeIncarnation, sequence: 1 },
          commentsRevision: 0,
          comments: [],
          hasMore: false,
        },
      }
    }
    return { ok: true as const, value: makeMessagesPage() }
  })

  vi.stubGlobal('pact', {
    getConversation,
    setConversationInterest: vi
      .fn<DesktopBridge['setConversationInterest']>()
      .mockResolvedValue({ ok: true as const, value: { ready: true } }),
    markSessionRead: vi.fn<DesktopBridge['markSessionRead']>().mockResolvedValue({
      ok: true as const,
      value: { kind: 'change' as const, revision: 1, session },
    }),
    onConversationChanged: vi.fn<DesktopBridge['onConversationChanged']>(() => () => undefined),
  })

  const segmentCapture = { current: {} as Record<string, unknown> }
  const snapshotReady = { current: false }
  const retryReadCapture = { current: undefined as (() => void) | undefined }
  function LiveConversationWorkspace({
    visible = true,
    mountWorkspace = true,
  }: {
    visible?: boolean
    mountWorkspace?: boolean
  }) {
    const conversation = useConversation(session.id, () => undefined, visible)
    const activitySegments = conversation.history.window?.activitySegments
    const hasSnapshot = Boolean(conversation.snapshot)
    const retryRead = conversation.history.retryRead
    useEffect(() => {
      segmentCapture.current = activitySegments ?? {}
      snapshotReady.current = hasSnapshot
      retryReadCapture.current = retryRead
    }, [activitySegments, hasSnapshot, retryRead])
    if (!mountWorkspace) return <div data-testid="runtime-setup-placeholder" />
    return (
      <WorkspaceFixture
        {...props}
        conversationVisible={visible}
        conversation={conversation.snapshot}
        conversationHistory={conversation.history}
      />
    )
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <LiveConversationWorkspace />
      </QueryClientProvider>
    </StrictMode>,
  )

  await waitFor(() => {
    expect(conversationHookCapture.onSelectSpecialistRun).toBeDefined()
    expect(snapshotReady.current).toBe(true)
  })

  const activityCallsFor = (runId: string) =>
    getConversation.mock.calls.filter(
      ([call]) => call.scope === 'activities' && call.runId === runId,
    ).length

  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(triageRunAId)
  })

  await screen.findByText('Findings for build group A')
  await screen.findByText('Inspect build A trace')
  expect(
    view.container.querySelector(`[data-pact-specialist-panel="${triageRunAId}"]`),
  ).toBeTruthy()
  await waitFor(() => expect(segmentCapture.current[`${triageRunAId}:0`]).toBeDefined())
  // StrictMode runs setup->cleanup->setup once, so activity fetches stay strictly bounded (<= 2).
  expect(activityCallsFor(triageRunAId)).toBeLessThanOrEqual(2)

  // Utility recovery / incarnation change while the panel is open must re-fetch activities cleanly.
  const callsBeforeRecovery = activityCallsFor(triageRunAId)
  activeIncarnation = crypto.randomUUID()
  act(() => {
    retryReadCapture.current?.()
  })
  await waitFor(() => expect(activityCallsFor(triageRunAId)).toBeGreaterThan(callsBeforeRecovery))
  await screen.findByText('Inspect build A trace')
  await waitFor(() => expect(segmentCapture.current[`${triageRunAId}:0`]).toBeDefined())

  // Switching specialists releases the previous reading lease and loads the next specialist.
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(triageRunBId)
  })

  await screen.findByText('Findings for build group B')
  await screen.findByText('Inspect build B trace')
  await waitFor(() => {
    expect(segmentCapture.current[`${triageRunAId}:0`]).toBeUndefined()
    expect(segmentCapture.current[`${triageRunBId}:0`]).toBeDefined()
  })
  expect(activityCallsFor(triageRunBId)).toBeLessThanOrEqual(2)

  // Closing the specialist detail pane releases its reading lease cleanly.
  fireEvent.click(screen.getByRole('button', { name: 'Close specialist details' }))
  await waitFor(() =>
    expect(
      view.container.querySelector(`[data-pact-specialist-panel="${triageRunBId}"]`),
    ).toBeNull(),
  )
  await waitFor(() => expect(segmentCapture.current[`${triageRunBId}:0`]).toBeUndefined())

  // Same-frame WorkspaceView unmount with visible=false (e.g. openRuntimeSetup) must still release the lease.
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(triageRunBId)
  })
  await waitFor(() => expect(segmentCapture.current[`${triageRunBId}:0`]).toBeDefined())
  view.rerender(
    <StrictMode>
      <QueryClientProvider client={client}>
        <LiveConversationWorkspace visible={false} mountWorkspace={false} />
      </QueryClientProvider>
    </StrictMode>,
  )
  await waitFor(() => expect(segmentCapture.current[`${triageRunBId}:0`]).toBeUndefined())
})

it('does not re-run specialist activity loading when a caller passes unstable history callback identities', async () => {
  const props = fixture()
  const session = props.sessions[0]!
  const timestamp = '2026-12-12T06:30:00.000Z'
  const incarnation = crypto.randomUUID()
  const specialistRunId = crypto.randomUUID()
  const loadCalls: string[] = []
  const releaseCalls: string[] = []

  const specialistRun: AgentRun = {
    contextMode: 'incremental_handoff',
    id: specialistRunId,
    sessionId: session.id,
    userMessageId: crypto.randomUUID(),
    agentId: 'agy',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    roleSlug: 'triage',
    roleDisplayName: 'Triage specialist',
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  function UnstableCallbacksHarness() {
    const [, setTick] = useState(0)
    return (
      <WorkspaceFixture
        {...props}
        conversation={{
          sessionId: session.id,
          session: {
            id: session.id,
            title: session.title,
            titleSource: 'local',
            status: 'idle',
            activity: { state: 'idle' },
            hasUnread: false,
            updatedAt: timestamp,
          },
          observation: { incarnation, sequence: 1 },
          commentsRevision: 0,
          messages: [],
          draftComments: [],
          nativeContexts: [],
          activities: [],
          runs: [specialistRun],
        }}
        conversationHistory={{
          ...props.conversationHistory,
          loadActivities: (runId) => {
            loadCalls.push(runId)
            setTick((value) => value + 1)
            return Promise.resolve()
          },
          setActivityReading: (runId, reading) => {
            if (!reading) {
              releaseCalls.push(runId)
              setTick((value) => value + 1)
            }
          },
        }}
      />
    )
  }

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <UnstableCallbacksHarness />
    </QueryClientProvider>,
  )

  await waitFor(() => expect(conversationHookCapture.onSelectSpecialistRun).toBeDefined())
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })

  await waitFor(() => expect(loadCalls).toEqual([specialistRunId]))
  expect(releaseCalls).toEqual([])

  fireEvent.click(screen.getByRole('button', { name: 'Close specialist details' }))
  await waitFor(() => expect(releaseCalls).toEqual([specialistRunId]))
  expect(loadCalls).toEqual([specialistRunId])
})

it('clears inspected specialist on session switch and search jump, and isolates specialist pane crashes with immediate activity lease release', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const props = fixture()
  const sessionA = props.sessions[0]!
  const sessionB: CollaborationSession = {
    ...sessionA,
    id: crypto.randomUUID(),
    title: 'Second Session',
  }
  const timestamp = '2026-12-12T10:30:00.000Z'
  const incarnation = crypto.randomUUID()
  const specialistRunId = crypto.randomUUID()
  const loadCalls: string[] = []
  const releaseCalls: string[] = []

  const specialistRun: AgentRun = {
    contextMode: 'incremental_handoff',
    id: specialistRunId,
    sessionId: sessionA.id,
    userMessageId: crypto.randomUUID(),
    agentId: 'codex',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    roleSlug: 'advisor',
    roleDisplayName: 'Chief Advisor',
    createdAt: timestamp,
    updatedAt: timestamp,
  }

  const makeConversation = (sid: string, options?: { throwOnMessageContent?: boolean }) => {
    const message: {
      id: string
      sessionId: string
      runId: string
      role: 'assistant'
      agentId: 'codex'
      content: string
      contentRevision: number
      state: 'complete'
      sequence: number
      createdAt: string
      updatedAt: string
    } = {
      id: crypto.randomUUID(),
      sessionId: sid,
      runId: specialistRunId,
      role: 'assistant',
      agentId: 'codex',
      content: 'Specialist report content',
      contentRevision: 1,
      state: 'complete',
      sequence: 2,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    if (options?.throwOnMessageContent) {
      Object.defineProperty(message, 'content', {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error('Simulated specialist pane render crash')
        },
      })
    }
    return {
      sessionId: sid,
      session: {
        id: sid,
        title: sid === sessionA.id ? sessionA.title : sessionB.title,
        titleSource: 'local' as const,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        updatedAt: timestamp,
      },
      observation: { incarnation, sequence: 1 },
      commentsRevision: 0,
      messages: sid === sessionA.id ? [message] : [],
      draftComments: [],
      nativeContexts: [],
      activities: [],
      runs: sid === sessionA.id ? [specialistRun] : [],
    }
  }

  const history = {
    ...props.conversationHistory,
    loadActivities: (runId: string) => {
      loadCalls.push(runId)
      return Promise.resolve()
    },
    setActivityReading: (runId: string, reading: boolean) => {
      if (!reading) releaseCalls.push(runId)
    },
  }

  const onInspectorNavigate = vi.fn<() => void>()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const renderWith = (overrides: Partial<Props> = {}) => (
    <QueryClientProvider client={client}>
      <WorkspaceFixture
        {...props}
        sessions={[sessionA, sessionB]}
        selectedSessionId={sessionA.id}
        conversation={makeConversation(sessionA.id)}
        conversationHistory={history}
        onInspectorNavigate={onInspectorNavigate}
        {...overrides}
      />
    </QueryClientProvider>
  )

  const view = render(renderWith())
  await waitFor(() => expect(conversationHookCapture.onSelectSpecialistRun).toBeDefined())

  // 1. Open specialist panel on Session A, switch to Session B, then return to Session A:
  //    selecting a specialist advances inspectorNavigationEpoch (fencing stale async searches)
  //    and session switch clears inspectedSpecialist (never pops back open on return).
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })
  await screen.findByText('Specialist report content')
  expect(onInspectorNavigate).toHaveBeenCalledTimes(1)
  expect(
    view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
  ).not.toBeNull()

  view.rerender(
    renderWith({
      selectedSessionId: sessionB.id,
      conversation: makeConversation(sessionB.id),
    }),
  )
  await waitFor(() =>
    expect(
      view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
    ).toBeNull(),
  )
  view.rerender(
    renderWith({
      selectedSessionId: sessionA.id,
      conversation: makeConversation(sessionA.id),
    }),
  )
  expect(
    view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
  ).toBeNull()

  // 2. Global search jump (`overlayCloseToken` or independent `inspectionResetToken` increment)
  //    closes the open specialist panel and releases its activity lease immediately.
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })
  await screen.findByText('Specialist report content')
  view.rerender(renderWith({ overlayCloseToken: 1 }))
  await waitFor(() =>
    expect(
      view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
    ).toBeNull(),
  )

  releaseCalls.length = 0
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })
  await screen.findByText('Specialist report content')
  view.rerender(renderWith({ overlayCloseToken: 1, inspectionResetToken: 1 }))
  await waitFor(() =>
    expect(
      view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
    ).toBeNull(),
  )
  await waitFor(() => expect(releaseCalls).toContain(specialistRunId))

  // 3. Switching from specialist tab to a healthy file tab releases the activity reading lease immediately.
  releaseCalls.length = 0
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })
  await screen.findByText('Specialist report content')
  view.rerender(
    renderWith({
      overlayCloseToken: 1,
      sideChatsOpen: true,
      sideChatNavigationToken: 1,
      sideChatsPanel: <div data-testid="healthy-sidechats-pane">Healthy Side Chats</div>,
    }),
  )
  await screen.findByTestId('healthy-sidechats-pane')
  await waitFor(() => expect(releaseCalls).toContain(specialistRunId))

  // 4. Crashing inside an already-open SpecialistDetailPanel isolates inside the specialist pane's
  //    PanelErrorBoundary, immediately releases setActivityReading(runId, false), AND still allows
  //    switching to another healthy inspector tab!
  releaseCalls.length = 0
  view.rerender(
    renderWith({
      overlayCloseToken: 2,
      conversation: makeConversation(sessionA.id),
    }),
  )
  act(() => {
    conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
  })
  await screen.findByText('Specialist report content')
  expect(releaseCalls).toEqual([])

  view.rerender(
    renderWith({
      overlayCloseToken: 2,
      conversation: makeConversation(sessionA.id, { throwOnMessageContent: true }),
    }),
  )
  await waitFor(() =>
    expect(view.container.querySelector('[data-pact-panel-recovery]')).not.toBeNull(),
  )
  await waitFor(() => expect(releaseCalls).toContain(specialistRunId))
  expect(view.container.textContent).not.toContain('Simulated specialist pane render crash')
  // Switching to healthy Side Chats tab while specialist pane stays crashed renders cleanly!
  view.rerender(
    renderWith({
      overlayCloseToken: 2,
      conversation: makeConversation(sessionA.id, { throwOnMessageContent: true }),
      sideChatsOpen: true,
      sideChatNavigationToken: 2,
      sideChatsPanel: <div data-testid="healthy-after-crash">Recovered Side Chats Tab</div>,
    }),
  )
  await screen.findByTestId('healthy-after-crash')

  // 5. Same-kind, same-default-title rich previews with distinct content do not share PanelErrorBoundary failure state.
  const crashingPreviewA = {
    kind: 'svg' as const,
    code: '<svg><text>A</text></svg>',
    get sourcePath(): string | undefined {
      const stack = new Error('probe').stack ?? ''
      // Throw only when rendered inside RichPreviewInspectorPanel (inside PanelErrorBoundary),
      // never during WorkspaceView's fileResetKey calculation.
      if (stack.includes('RichPreviewInspectorPanel') && !stack.includes('richPreviewPayloadKey')) {
        throw new Error('Simulated rich preview A crash')
      }
      return undefined
    },
  }
  view.rerender(
    renderWith({
      overlayCloseToken: 2,
      fileNavigationToken: 1,
      richPreviewPanel: crashingPreviewA,
    }),
  )
  await waitFor(() =>
    expect(
      view.container.querySelector('[data-inspector-pane="file"] [data-pact-panel-recovery]'),
    ).not.toBeNull(),
  )
  view.rerender(
    renderWith({
      overlayCloseToken: 2,
      fileNavigationToken: 2,
      richPreviewPanel: { kind: 'svg', code: '<svg><text>Healthy Preview B</text></svg>' },
    }),
  )
  await waitFor(() =>
    expect(view.container.querySelector('[data-pact-rich-preview-panel="svg"]')).not.toBeNull(),
  )
  expect(
    view.container.querySelector('[data-inspector-pane="file"] [data-pact-panel-recovery]'),
  ).toBeNull()
})

it('renders Undo-only WorkspaceChangesCard in SpecialistDetailPanel, navigates to WorkspaceChangesPanel with Back to @role, and clears return origin on tab switch', async () => {
  const props = fixture()
  const sessionA = props.sessions[0]!
  const timestamp = '2026-12-15T06:00:00.000Z'
  const incarnation = crypto.randomUUID()
  const specialistRunId = crypto.randomUUID()
  const changeSetId = crypto.randomUUID()
  const onOpenWorkspaceChanges = vi.fn<Props['onOpenWorkspaceChanges']>()

  const specialistChangeSet = {
    id: changeSetId,
    sessionId: sessionA.id,
    projectId: sessionA.projectId,
    runId: specialistRunId,
    agentId: 'claude' as const,
    state: 'ready' as const,
    fileCount: 2,
    undoableFileCount: 2,
    additions: 12,
    deletions: 3,
    revision: 1,
    undoUnavailableReason: null,
    createdAt: timestamp,
    finalizedAt: timestamp,
  }
  const specialistFiles = [
    {
      path: 'src/app.ts',
      kind: 'modified' as const,
      additions: 10,
      deletions: 2,
      state: 'ready' as const,
    },
    {
      path: 'src/util.ts',
      kind: 'added' as const,
      additions: 2,
      deletions: 1,
      state: 'ready' as const,
    },
  ]
  const previousPact: unknown = Reflect.get(window, 'pact')
  Reflect.set(window, 'pact', {
    ...(previousPact && typeof previousPact === 'object' ? previousPact : {}),
    readWorkspaceChanges: vi.fn<() => Promise<unknown>>().mockResolvedValue({
      ok: true,
      value: {
        changeSet: specialistChangeSet,
        files: specialistFiles,
        nextPath: null,
      },
    }),
    readWorkspaceChangeFile: vi.fn<() => Promise<unknown>>().mockResolvedValue({
      ok: true,
      value: {
        changeSetId,
        path: 'src/app.ts',
        side: 'after',
        state: 'ready',
        text: 'export const ok = true\n',
        truncated: false,
      },
    }),
    listSessionCheckpoints: vi.fn<() => Promise<unknown>>().mockResolvedValue({
      ok: true,
      value: { checkpoints: [] },
    }),
  })

  try {
    const specialistRun: AgentRun = {
      contextMode: 'incremental_handoff',
      id: specialistRunId,
      sessionId: sessionA.id,
      userMessageId: crypto.randomUUID(),
      agentId: 'claude',
      status: 'completed',
      dispatchPhase: 'ended',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      roleSlug: 'coder',
      roleDisplayName: 'Coder',
      createdAt: timestamp,
      updatedAt: timestamp,
      workspaceChanges: specialistChangeSet,
    }

    const conversation = {
      sessionId: sessionA.id,
      session: {
        id: sessionA.id,
        title: sessionA.title,
        titleSource: 'local' as const,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        updatedAt: timestamp,
      },
      observation: { incarnation, sequence: 1 },
      commentsRevision: 0,
      messages: [
        {
          id: crypto.randomUUID(),
          sessionId: sessionA.id,
          runId: specialistRunId,
          role: 'assistant' as const,
          agentId: 'claude' as const,
          content: 'Applied edits to src/app.ts and src/util.ts.',
          contentRevision: 1,
          state: 'complete' as const,
          sequence: 2,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      draftComments: [],
      nativeContexts: [],
      activities: [],
      runs: [specialistRun],
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const renderWith = (overrides: Partial<Props> = {}) => (
      <QueryClientProvider client={client}>
        <WorkspaceFixture
          {...props}
          conversation={conversation}
          onOpenWorkspaceChanges={onOpenWorkspaceChanges}
          {...overrides}
        />
      </QueryClientProvider>
    )

    const view = render(renderWith())
    await waitFor(() => expect(conversationHookCapture.onSelectSpecialistRun).toBeDefined())

    // 1. Open @coder SpecialistDetailPanel -> WorkspaceChangesCard is Undo-only (no Restore button).
    act(() => {
      conversationHookCapture.onSelectSpecialistRun?.(specialistRunId)
    })
    const specialistPanel = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>(
        `[data-pact-specialist-panel="${specialistRunId}"]`,
      )
      expect(el).not.toBeNull()
      return el!
    })
    expect(specialistPanel.textContent).toContain('Undo')
    expect(specialistPanel.textContent).not.toContain('Restore')

    // 2. Click "View changes" -> loads change-set files, fires onOpenWorkspaceChanges, and shows "Back to @coder" in WorkspaceChangesPanel.
    const viewChangesBtn = Array.from(specialistPanel.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('View changes'),
    )!
    expect(viewChangesBtn).toBeTruthy()
    fireEvent.click(viewChangesBtn)
    await waitFor(() =>
      expect(onOpenWorkspaceChanges).toHaveBeenCalledWith(changeSetId, 'src/app.ts', 1, 1),
    )

    view.rerender(
      renderWith({
        workspaceChangesPanel: {
          sessionId: sessionA.id,
          changeSetId,
          path: 'src/app.ts',
          revision: 1,
        },
        changesNavigationToken: 1,
      }),
    )
    const backToCoderBtn = await screen.findByRole('button', { name: /Back to @coder/iu })
    expect(backToCoderBtn).toBeTruthy()

    // 3. Clicking "Back to @coder" returns directly to SpecialistDetailPanel.
    fireEvent.click(backToCoderBtn)
    await waitFor(() =>
      expect(
        view.container.querySelector(`[data-pact-specialist-panel="${specialistRunId}"]`),
      ).not.toBeNull(),
    )

    // 4. Switching away to Side Chats clears stale specialist return origin when reopening changes.
    view.rerender(
      renderWith({
        workspaceChangesPanel: {
          sessionId: sessionA.id,
          changeSetId,
          path: 'src/app.ts',
          revision: 1,
        },
        changesNavigationToken: 2,
        sideChatsOpen: true,
        sideChatNavigationToken: 1,
        sideChatsPanel: <div data-testid="sidechats-reset-pane">Side Chats</div>,
      }),
    )
    await screen.findByTestId('sidechats-reset-pane')
    view.rerender(
      renderWith({
        workspaceChangesPanel: {
          sessionId: sessionA.id,
          changeSetId,
          path: 'src/app.ts',
          revision: 1,
        },
        changesNavigationToken: 3,
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Back to @coder/iu })).toBeNull(),
    )
  } finally {
    Reflect.set(window, 'pact', previousPact)
  }
})

it('routes SessionCreationView Retry to onRetrySessions when checkingWrite is true (Finding 1b)', () => {
  const base = fixture()
  const onStartSession = vi.fn<Props['onStartSession']>()
  const onRetrySessions = vi.fn<Props['onRetrySessions']>()
  const client = new QueryClient()
  function CheckingWriteFixture() {
    const workspace = useSessionWorkspace(false, base.projects, base.onRetry)
    return (
      <WorkspaceView
        {...base}
        creatingProjectId={base.projects[0]!.id}
        selectedSessionId={undefined}
        sessionError="The save result is pending. Check the saved state before another change."
        sessionWorkspace={{ ...workspace, checkingWrite: true }}
        onStartSession={onStartSession}
        onRetrySessions={onRetrySessions}
      />
    )
  }
  render(<CheckingWriteFixture />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })

  fireEvent.click(screen.getByRole('button', { name: /^Try again$/iu }))
  expect(onRetrySessions).toHaveBeenCalledTimes(1)
  expect(onStartSession).not.toHaveBeenCalled()
})
