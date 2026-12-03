// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from 'react'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useSessionWorkspace } from '../workspace/useSessionWorkspace'
import { WorkspaceView } from '../workspace/WorkspaceView'

vi.mock('../workspace/ProjectNavigation', () => ({ ProjectNavigation: () => <nav>Projects</nav> }))
vi.mock('../workspace/SessionHeader', () => ({
  SessionHeader: ({ onToggleTerminal }: { onToggleTerminal?: () => void }) => (
    <header>
      <button type="button" onClick={onToggleTerminal}>
        Toggle terminal
      </button>
    </header>
  ),
}))
vi.mock('../conversation/ConversationView', () => ({
  ConversationView: ({
    session,
    visible,
    onPlanAvailable,
    onPlanPanelExpandedChange,
  }: {
    session: { id: string }
    visible: boolean
    onPlanAvailable?: (sessionId: string, taskId?: string) => void
    onPlanPanelExpandedChange?: (expanded: boolean) => void
  }) => (
    <div data-testid="mock-conversation" data-visible={String(visible)}>
      Conversation
      <button
        type="button"
        onClick={() => onPlanAvailable?.(session.id, `plan-task-${session.id}`)}
      >
        Emit plan available
      </button>
      <button type="button" onClick={() => onPlanAvailable?.(session.id, undefined)}>
        Emit no plan
      </button>
      <button type="button" onClick={() => onPlanAvailable?.(session.id, 'plan-task-new')}>
        Emit new plan
      </button>
      <button type="button" onClick={() => onPlanPanelExpandedChange?.(true)}>
        Expand plan panel
      </button>
    </div>
  ),
}))
vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: ({
    uiState,
    onToggleMaximize,
  }: {
    uiState: { open: boolean; maximized: boolean }
    onToggleMaximize: () => void
  }) => (
    <div
      data-testid="mock-terminal-panel"
      data-open={String(uiState.open)}
      data-maximized={String(uiState.maximized)}
    >
      <button type="button" onClick={onToggleMaximize}>
        Toggle terminal maximize
      </button>
    </div>
  ),
}))
vi.mock('../workspace/WorkspaceShell', () => ({
  WorkspaceShell: ({
    navigation,
    workspaceHeader,
    workspace,
    contextPanel,
    contextPanelOpen,
    contextPanelExpanded,
  }: {
    navigation?: ReactNode
    workspaceHeader?: ReactNode
    workspace?: ReactNode
    contextPanel?: ReactNode
    contextPanelOpen?: boolean
    contextPanelExpanded?: boolean
  }) => (
    <div
      data-testid="mock-workspace-shell"
      data-context-open={String(Boolean(contextPanelOpen))}
      data-context-expanded={String(Boolean(contextPanelExpanded))}
    >
      {navigation}
      {workspaceHeader}
      {workspace}
      {contextPanel}
    </div>
  ),
}))

type Props = Omit<ComponentProps<typeof WorkspaceView>, 'sessionWorkspace'>

function WorkspaceHarness(props: Props) {
  const workspace = useSessionWorkspace(false, props.projects, props.onRetry)
  return <WorkspaceView {...props} sessionWorkspace={workspace} />
}

function makeWorkspaceProps(): Props {
  const noop = vi.fn<() => void>()
  const succeeds = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const completes = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const projectId = crypto.randomUUID()
  const sessionId = crypto.randomUUID()
  const timestamp = '2026-12-03T00:00:00.000Z'
  return {
    projects: [
      {
        id: projectId,
        name: 'Pact',
        directoryPath: '/tmp/pact',
        kind: 'git',
        createdAt: timestamp,
      },
    ],
    sessions: [
      {
        id: sessionId,
        projectId,
        title: 'Main session',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        settings: {
          primaryAgentId: 'codex',
          secondaryAgentId: 'claude',
          agents: {
            claude: { model: null, effort: null },
            codex: { model: null, effort: null },
            agy: { model: null, effort: null },
          },
          maxDiscussionRounds: 3,
          maxReviewCycles: 3,
          maxRepairAttempts: 3,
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
    onSendMessage: vi.fn<Props['onSendMessage']>(),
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
    onCreateFileComment: vi.fn<Props['onCreateFileComment']>(),
    onStopRun: succeeds,
    onRebuildNativeContext: succeeds,
    onCheckNativeContext: succeeds,
    onAcceptPeerProposal: succeeds,
    onDismissPeerProposal: succeeds,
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

afterEach(cleanup)

describe('WorkspaceView global Cmd+K / Ctrl+K shortcut lifecycle', () => {
  it('opens search while .workspace-context-dialog is open, blocks on blocking modals, and resets when last project is removed', () => {
    const props = makeWorkspaceProps()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const drawer = document.createElement('dialog')
    const usagePopover = document.createElement('dialog')
    const blockingModal = document.createElement('dialog')
    try {
      const { rerender } = render(
        <QueryClientProvider client={client}>
          <WorkspaceHarness {...props} platform="darwin" />
        </QueryClientProvider>,
      )

      // Responsive <1100px ContextInspector drawer must NOT block Cmd+K
      drawer.className = 'workspace-context-dialog'
      drawer.setAttribute('open', '')
      document.body.appendChild(drawer)

      // Non-modal ProviderUsagePanel popover must NOT block Cmd+K
      usagePopover.setAttribute('open', '')
      usagePopover.setAttribute('data-provider-usage-popover', 'detailed')
      document.body.appendChild(usagePopover)

      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      expect(screen.getByTestId('workspace-search-dialog')).toBeTruthy()

      // Archiving the last project resets searchOpen so later adding a project does not auto-reopen
      rerender(
        <QueryClientProvider client={client}>
          <WorkspaceHarness
            {...props}
            platform="darwin"
            projects={[]}
            sessions={[]}
            selectedProjectId={undefined}
            selectedSessionId={undefined}
          />
        </QueryClientProvider>,
      )
      expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()

      rerender(
        <QueryClientProvider client={client}>
          <WorkspaceHarness {...props} platform="darwin" />
        </QueryClientProvider>,
      )
      expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()
      drawer.remove()

      // Still opens on non-macOS Ctrl+K while usage popover is open
      rerender(
        <QueryClientProvider client={client}>
          <WorkspaceHarness {...props} platform="linux" />
        </QueryClientProvider>,
      )
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.getByTestId('workspace-search-dialog')).toBeTruthy()
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()
      usagePopover.remove()

      // A true blocking modal <dialog open> suppresses Cmd+K
      rerender(
        <QueryClientProvider client={client}>
          <WorkspaceHarness {...props} platform="darwin" />
        </QueryClientProvider>,
      )
      blockingModal.setAttribute('open', '')
      document.body.appendChild(blockingModal)
      fireEvent.keyDown(window, { key: 'k', metaKey: true })
      expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()
    } finally {
      drawer.remove()
      usagePopover.remove()
      blockingModal.remove()
    }
  })

  it('respects defaultPrevented (e.g. focused macOS terminal Cmd+K clear) while allowing Cmd+Shift+K and Windows Ctrl+Shift+K', () => {
    const props = makeWorkspaceProps()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <WorkspaceHarness {...props} platform="darwin" />
      </QueryClientProvider>,
    )

    // Simulated focused terminal handling macOS Cmd+K (calls preventDefault) must NOT open search
    const prevented = new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true })
    prevented.preventDefault()
    window.dispatchEvent(prevented)
    expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()

    // macOS Cmd+Shift+K bubbles from focused terminal and opens search
    fireEvent.keyDown(window, { key: 'k', metaKey: true, shiftKey: true })
    expect(screen.getByTestId('workspace-search-dialog')).toBeTruthy()
    // Pressing Cmd+K again toggles search closed cleanly
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(screen.queryByTestId('workspace-search-dialog')).toBeNull()

    // Windows Ctrl+Shift+K opens search
    rerender(
      <QueryClientProvider client={client}>
        <WorkspaceHarness {...props} platform="win32" />
      </QueryClientProvider>,
    )
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('workspace-search-dialog')).toBeTruthy()
  })

  it('un-maximizes a maximized terminal on search hit selection and gates ConversationView visible while terminal is maximized', async () => {
    const props = makeWorkspaceProps()
    const onSelectSearchHit = vi.fn<NonNullable<Props['onSelectSearchHit']>>()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const originalPact = window.pact
    const terminalId = crypto.randomUUID()
    Object.defineProperty(window, 'pact', {
      configurable: true,
      writable: true,
      value: {
        ...originalPact,
        listTerminals: vi.fn<() => Promise<unknown>>(async () => ({
          ok: true,
          value: {
            terminals: [
              {
                id: terminalId,
                projectId: props.selectedProjectId,
                title: 'zsh',
                cwd: '/tmp/pact',
                target: 'main_directory',
                status: 'running',
                createdAt: '2026-12-03T00:00:00.000Z',
              },
            ],
          },
        })),
        onTerminalEvent: vi.fn<() => () => void>(() => () => undefined),
      },
    })

    try {
      const { container } = render(
        <QueryClientProvider client={client}>
          <WorkspaceHarness {...props} platform="darwin" onSelectSearchHit={onSelectSearchHit} />
        </QueryClientProvider>,
      )

      const sheetFrame = container.querySelector<HTMLElement>('.pact-center-sheet-frame')!
      expect(sheetFrame.hidden).toBe(false)
      expect(screen.getByTestId('mock-conversation').getAttribute('data-visible')).toBe('true')

      // Open and maximize terminal
      fireEvent.click(screen.getByRole('button', { name: 'Toggle terminal' }))
      const maxButton = await screen.findByRole('button', { name: 'Toggle terminal maximize' })
      fireEvent.click(maxButton)

      expect(sheetFrame.hidden).toBe(true)
      expect(screen.getByTestId('mock-conversation').getAttribute('data-visible')).toBe('false')
      expect(screen.getByTestId('mock-terminal-panel').getAttribute('data-maximized')).toBe('true')

      // Open search via Cmd+Shift+K and select the recent session hit
      fireEvent.keyDown(window, { key: 'k', metaKey: true, shiftKey: true })
      const dialog = screen.getByTestId('workspace-search-dialog')
      fireEvent.click(dialog.querySelector('[role="option"]')!)

      expect(onSelectSearchHit).toHaveBeenCalledTimes(1)
      expect(sheetFrame.hidden).toBe(false)
      expect(screen.getByTestId('mock-conversation').getAttribute('data-visible')).toBe('true')
      expect(screen.getByTestId('mock-terminal-panel').getAttribute('data-maximized')).toBe('false')
    } finally {
      Object.defineProperty(window, 'pact', {
        configurable: true,
        writable: true,
        value: originalPact,
      })
    }
  })

  it('suppresses auto-opening Plan drawer on cross-session main-canvas search hits and clears stale expanded Plan across A -> B -> A', () => {
    const props = makeWorkspaceProps()
    const sessionA = props.sessions[0]!
    const sessionB = {
      ...sessionA,
      id: crypto.randomUUID(),
      title: 'Session B (no plan)',
    }
    const twoSessionProps: Props = {
      ...props,
      sessions: [sessionA, sessionB],
      selectedSessionId: sessionB.id,
      overlayCloseToken: 0,
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { rerender, unmount } = render(
      <QueryClientProvider client={client}>
        <WorkspaceHarness {...twoSessionProps} platform="darwin" />
      </QueryClientProvider>,
    )

    // 1. Cross-session main-canvas search jump from Session B -> Session A (which has a saved Plan)
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const dialog = screen.getByTestId('workspace-search-dialog')
    const sessionAOption = [...dialog.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes(sessionA.title),
    )!
    fireEvent.click(sessionAOption)

    rerender(
      <QueryClientProvider client={client}>
        <WorkspaceHarness
          {...twoSessionProps}
          platform="darwin"
          selectedSessionId={sessionA.id}
          overlayCloseToken={1}
        />
      </QueryClientProvider>,
    )
    // Session A's ConversationView finishes projection: 'current' and emits onPlanAvailable
    fireEvent.click(screen.getByRole('button', { name: 'Emit plan available' }))
    expect(screen.getByTestId('mock-workspace-shell').getAttribute('data-context-open')).toBe(
      'false',
    )
    expect(screen.getByTestId('mock-workspace-shell').getAttribute('data-context-expanded')).toBe(
      'false',
    )
    unmount()

    // 2. Session A expands Plan -> switches to Session B (no plan) -> switches back to Session A via search
    const expandResetClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const secondView = render(
      <QueryClientProvider client={expandResetClient}>
        <WorkspaceHarness
          {...twoSessionProps}
          platform="darwin"
          selectedSessionId={sessionA.id}
          overlayCloseToken={0}
        />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Emit plan available' }))
    const secondShell = screen.getByTestId('mock-workspace-shell')
    expect(secondShell.getAttribute('data-context-open')).toBe('true')

    // Expand Plan panel on Session A
    fireEvent.click(screen.getByRole('button', { name: 'Expand plan panel' }))
    expect(secondShell.getAttribute('data-context-expanded')).toBe('true')

    // Switch to Session B (no plan), then return to Session A via search (overlayCloseToken bumped)
    secondView.rerender(
      <QueryClientProvider client={expandResetClient}>
        <WorkspaceHarness
          {...twoSessionProps}
          platform="darwin"
          selectedSessionId={sessionB.id}
          overlayCloseToken={0}
        />
      </QueryClientProvider>,
    )
    secondView.rerender(
      <QueryClientProvider client={expandResetClient}>
        <WorkspaceHarness
          {...twoSessionProps}
          platform="darwin"
          selectedSessionId={sessionA.id}
          overlayCloseToken={1}
        />
      </QueryClientProvider>,
    )
    expect(secondShell.getAttribute('data-context-expanded')).toBe('false')
    expect(secondShell.getAttribute('data-context-open')).toBe('false')
    secondView.unmount()

    // 3. Jumping via Cmd+K into a session with NO initial plan consumes suppression on onPlanAvailable(id, undefined),
    //    so a subsequent brand-new /plan task auto-opens cleanly
    const freshPlanClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const sessionC = { ...sessionA, id: crypto.randomUUID(), title: 'Session C (empty plan)' }
    const threeSessionProps: Props = {
      ...twoSessionProps,
      sessions: [sessionA, sessionB, sessionC],
      selectedSessionId: sessionB.id,
      overlayCloseToken: 0,
    }
    const thirdView = render(
      <QueryClientProvider client={freshPlanClient}>
        <WorkspaceHarness {...threeSessionProps} platform="darwin" />
      </QueryClientProvider>,
    )
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const thirdDialog = screen.getByTestId('workspace-search-dialog')
    const sessionCOption = [...thirdDialog.querySelectorAll('[role="option"]')].find((el) =>
      el.textContent?.includes(sessionC.title),
    )!
    fireEvent.click(sessionCOption)

    thirdView.rerender(
      <QueryClientProvider client={freshPlanClient}>
        <WorkspaceHarness
          {...threeSessionProps}
          platform="darwin"
          selectedSessionId={sessionC.id}
          overlayCloseToken={1}
        />
      </QueryClientProvider>,
    )
    const thirdShell = screen.getByTestId('mock-workspace-shell')
    fireEvent.click(screen.getByRole('button', { name: 'Emit no plan' }))
    expect(thirdShell.getAttribute('data-context-open')).toBe('false')

    // Now a brand-new /plan settles in Session C -> must auto-open
    fireEvent.click(screen.getByRole('button', { name: 'Emit new plan' }))
    expect(thirdShell.getAttribute('data-context-open')).toBe('true')

    // 4. Same-session main-canvas search jump on an already-settled session closes existing plan,
    //    and does NOT suppress a subsequent brand-new /plan task
    thirdView.rerender(
      <QueryClientProvider client={freshPlanClient}>
        <WorkspaceHarness
          {...threeSessionProps}
          platform="darwin"
          selectedSessionId={sessionC.id}
          overlayCloseToken={2}
        />
      </QueryClientProvider>,
    )
    expect(thirdShell.getAttribute('data-context-open')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Emit plan available' }))
    expect(thirdShell.getAttribute('data-context-open')).toBe('true')
  })
})
