// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { AgentRun, CollaborationSession, DesktopBridge, Project } from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { useSessionWorkspace } from '../workspace/useSessionWorkspace'
import { composerBridgeFixture } from './composer.test-helper'
import { ConversationView } from './ConversationView'
import { PermissionMenu } from './PermissionMenu'

type MenuProps = ComponentProps<typeof PermissionMenu>
const popoverDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidePopover')
beforeEach(() => {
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
  vi.stubGlobal('pact', composerBridgeFixture())
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<(this: HTMLElement) => void>(function (this: HTMLElement) {
      this.style.display = 'none'
    }),
  })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0),
  )
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (popoverDescriptor)
    Object.defineProperty(HTMLElement.prototype, 'hidePopover', popoverDescriptor)
  else Reflect.deleteProperty(HTMLElement.prototype, 'hidePopover')
})

function session(): CollaborationSession {
  const timestamp = new Date().toISOString()
  return {
    id: crypto.randomUUID(),
    projectId: crypto.randomUUID(),
    title: 'Permissions',
    titleSource: 'local',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('claude', { model: 'deepseek-flash' })],
    },
    settingsRevision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function menuProps(): MenuProps {
  return {
    session: session(),
    onSave: vi.fn<MenuProps['onSave']>().mockResolvedValue(true),
    onNotice: vi.fn<MenuProps['onNotice']>(),
  }
}

function openMenu(index = 0): HTMLElement {
  const buttons = screen.getAllByRole('button', {
    name: /^Session permissions for the next task:/u,
  })
  fireEvent.click(buttons[index]!)
  // jsdom has the UA hidden-popover style but not native activation behavior.
  const panels = screen.getAllByLabelText<HTMLDivElement>('Session permissions')
  const panel = panels[index]!
  fireEvent(panel, Object.assign(new Event('beforetoggle'), { newState: 'open' }))
  panel.style.display = 'block'
  return panel
}

it('saves independent Agent choices, including native inheritance and native Auto for Claude', async () => {
  const props = menuProps()
  render(
    <>
      <PermissionMenu {...props} agent="codex" />
      <PermissionMenu {...props} agent="claude" />
    </>,
  )
  const codex = within(openMenu(0))
  fireEvent.click(codex.getByRole('button', { name: /^Ask for approval/u }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenCalledWith({
      sessionId: props.session.id,
      agentId: 'codex',
      mode: 'ask',
      expectedRevision: 1,
      confirmedFullAccess: false,
    }),
  )
  const claude = within(openMenu(1))
  fireEvent.click(claude.getByRole('button', { name: /^Auto/u }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenLastCalledWith({
      sessionId: props.session.id,
      agentId: 'claude',
      mode: 'auto',
      expectedRevision: 1,
      confirmedFullAccess: false,
    }),
  )
  openMenu(1)
  fireEvent.click(claude.getByRole('button', { name: /^Native settings/u }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: 'claude', mode: 'native' }),
    ),
  )
  openMenu(1)
  fireEvent.click(claude.getByRole('button', { name: /^Full access/u }))
  expect(claude.getByText('Enable Full access for this session?')).toBeDefined()
  fireEvent.click(claude.getByRole('button', { name: 'Enable Full access' }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenLastCalledWith({
      sessionId: props.session.id,
      agentId: 'claude',
      mode: 'full',
      expectedRevision: 1,
      confirmedFullAccess: true,
    }),
  )
})

it('Full access requires confirmation, cancellation grants nothing, and duplicate confirmation saves once', async () => {
  const props = menuProps()
  let finish!: (saved: boolean) => void
  props.onSave = vi.fn<MenuProps['onSave']>(
    () =>
      new Promise((done) => {
        finish = done
      }),
  )
  render(<PermissionMenu {...props} />)
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: /^Full access/u }))
  expect(props.onSave).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(props.onSave).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: /^Full access/u }))
  fireEvent.click(screen.getByRole('button', { name: 'Enable Full access' }))
  fireEvent.click(screen.getByRole('button', { name: 'Saving…' }))
  expect(props.onSave).toHaveBeenCalledTimes(1)
  await act(async () => finish(true))
  expect(screen.queryByRole('button', { name: 'Enable Full access' })).toBeNull()
})

it('revoking Full access and enabling it again needs a fresh confirmation at the current revision', async () => {
  const props = menuProps()
  props.session.settings.lead.permissionMode = 'full'
  function Controlled() {
    const [current, setCurrent] = useState(props.session)
    return (
      <PermissionMenu
        {...props}
        session={current}
        onSave={async (input) => {
          await props.onSave(input)
          setCurrent({
            ...current,
            settingsRevision: current.settingsRevision + 1,
            settings: {
              ...current.settings,
              lead: {
                ...current.settings.lead,
                permissionMode: input.mode,
              },
            },
          })
          return true
        }}
      />
    )
  }
  render(<Controlled />)
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: /^Ask for approval/u }))
  await waitFor(() =>
    expect(
      screen.getByRole('button', {
        name: 'Session permissions for the next task: Ask for approval',
      }),
    ).toBeDefined(),
  )
  expect(props.onSave).toHaveBeenCalledWith(
    expect.objectContaining({ mode: 'ask', expectedRevision: 1, confirmedFullAccess: false }),
  )
  openMenu()
  fireEvent.click(screen.getByRole('button', { name: /^Full access/u }))
  expect(props.onSave).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Enable Full access' }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ mode: 'full', expectedRevision: 2, confirmedFullAccess: true }),
    ),
  )
})

it('shows next-task pending without answering the current native approval', async () => {
  const props = menuProps()
  props.session.settings.lead.permissionMode = 'full'
  const run: AgentRun = {
    contextMode: 'incremental_handoff',
    id: crypto.randomUUID(),
    sessionId: props.session.id,
    userMessageId: crypto.randomUUID(),
    agentId: 'codex',
    status: 'running',
    permissionMode: 'ask',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    createdAt: props.session.createdAt,
    updatedAt: props.session.updatedAt,
  }
  const respond = vi.fn<DesktopBridge['respondNativePermission']>()
  vi.stubGlobal('pact', { respondNativePermission: respond })
  render(<PermissionMenu {...props} run={run} busy />)
  openMenu()
  expect(screen.getByText('Pending · next task')).toBeDefined()
  fireEvent.click(screen.getByRole('button', { name: /^Auto/u }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'codex', mode: 'auto' }),
    ),
  )
  expect(respond).not.toHaveBeenCalled()
})

it('mounts the permission control after the Composer, outside its input surface', () => {
  const props = menuProps()
  const noop = vi.fn<() => void>()
  const complete = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const load = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  render(
    <ConversationView
      session={props.session}
      visible
      composer=""
      loading={false}
      sending={false}
      stopping={false}
      agentActionsEnabled
      onSaveSessionPermission={props.onSave}
      onNotice={props.onNotice}
      history={{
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
      }}
      onComposerChange={noop}
      onComposerMentionChange={noop}
      onSend={complete}
      onSaveCommentDraft={complete}
      onRemoveCommentDraft={complete}
      onStop={complete}
      onUndoWorkspaceChanges={complete}
      onRespondNativeInput={complete}
      nativeInputDrafts={{}}
      onNativeInputDraftChange={noop}
      onRespondNativePermission={complete}
      onOpenWorkspaceChanges={noop}
      onPrepareWorkspaceChanges={() => 1}
      onOpenProjectFile={noop}
      onOpenComment={noop}
    />,
  )
  const composer = screen.getByRole('combobox', { name: 'Message' })
  const permission = screen.getByRole('button', {
    name: 'Session permissions for the next task: Native settings',
  })
  expect(composer.compareDocumentPosition(permission) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  )
  expect(composer.parentElement?.contains(permission)).toBe(false)
})

it.each([true, false])(
  'reads back a lost permission reply without repeating the grant (readback succeeds: %s)',
  async (readbackSucceeds) => {
    const initial = session()
    const project: Project = {
      id: initial.projectId,
      name: 'Fixture',
      directoryPath: '/fixture',
      kind: 'git',
      createdAt: initial.createdAt,
    }
    let stored = initial
    const getSessionPage = vi.fn<DesktopBridge['getSessionPage']>(async () => ({
      ok: true,
      value: {
        kind: 'page',
        projectId: project.id,
        scope: { kind: 'ungrouped' },
        groupRevision: 0,
        revision: stored.settingsRevision,
        sessions: [stored],
        hasGroups: false,
      },
    }))
    const saveSessionPermission = vi.fn<DesktopBridge['saveSessionPermission']>(async () => {
      stored = {
        ...initial,
        settingsRevision: 2,
        settings: {
          ...initial.settings,
          lead: { ...initial.settings.lead, permissionMode: 'full' },
        },
      }
      throw new Error('Committed reply was lost')
    })
    const getSessionSettings = vi.fn<DesktopBridge['getSessionSettings']>(async () =>
      readbackSucceeds
        ? {
            ok: true,
            value: {
              session: { ...stored, status: 'paused', activity: { state: 'error' } },
              modelCatalogs: {
                codex: {
                  agentId: 'codex',
                  status: 'unavailable',
                  models: [],
                  checkedAt: initial.updatedAt,
                },
                claude: {
                  agentId: 'claude',
                  status: 'unavailable',
                  models: [],
                  checkedAt: initial.updatedAt,
                },
              },
            },
          }
        : { ok: false, error: { code: 'TIMEOUT', message: 'Readback unavailable' } },
    )
    const notice = vi.fn<MenuProps['onNotice']>()
    const onUtilityRecovered = vi.fn<() => void>()
    vi.stubGlobal('pact', { getSessionPage, saveSessionPermission, getSessionSettings })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const projects = [project]
    function Connected() {
      const owner = useSessionWorkspace(true, projects, onUtilityRecovered)
      const current = owner.catalog?.sessions[0]
      return current ? (
        <>
          <PermissionMenu
            session={current}
            onSave={(input) => owner.savePermission(input)}
            onNotice={notice}
          />
          <output aria-label="Session activity">
            {current.status}:{current.activity.state}
          </output>
        </>
      ) : null
    }
    render(
      <QueryClientProvider client={client}>
        <Connected />
      </QueryClientProvider>,
    )
    await screen.findByRole('button', {
      name: 'Session permissions for the next task: Native settings',
    })
    openMenu()
    fireEvent.click(screen.getByRole('button', { name: /^Full access/u }))
    fireEvent.click(screen.getByRole('button', { name: 'Enable Full access' }))
    await waitFor(() =>
      expect(notice).toHaveBeenCalledWith(
        'Permission change was not confirmed. Check the refreshed selection before trying again.',
      ),
    )
    expect(
      screen.getByRole('button', {
        name: readbackSucceeds
          ? 'Session permissions for the next task: Full access'
          : 'Session permissions for the next task: Native settings',
      }),
    ).toBeDefined()
    expect(getSessionPage).toHaveBeenCalledExactlyOnceWith({
      projectId: project.id,
      scope: { kind: 'ungrouped' },
    })
    expect(getSessionSettings).toHaveBeenCalledExactlyOnceWith(initial.id)
    expect(screen.getByLabelText('Session activity').textContent).toBe('idle:idle')
    expect(saveSessionPermission).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    if (readbackSucceeds) fireEvent.click(screen.getByRole('button', { name: /^Full access/u }))
    expect(saveSessionPermission).toHaveBeenCalledTimes(1)
    client.clear()
  },
)

it('keeps PermissionMenu interactive with honest notices on all-read-only main sessions, supports Full confirmation, hides it on Side Chats, and reads turnWriteAccess for active runs', async () => {
  const props = menuProps()
  props.session.settings.lead.capability = 'read_only'
  const { rerender } = render(<PermissionMenu {...props} />)

  const panel = openMenu()
  expect(panel.querySelector('[data-pact-permission-all-readonly-notice]')?.textContent).toContain(
    'All roles are read-only',
  )
  const infoButton = within(panel).getByRole('button', { name: 'Permission details' })
  const tooltip = panel.querySelector('[data-pact-permission-info-tooltip]')
  expect(tooltip).not.toBeNull()
  expect(panel.querySelector('[data-pact-permission-all-readonly-detail]')?.textContent).toContain(
    'All roles are read-only. Changing permissions does not enable direct file-editing tools.',
  )
  expect(panel.querySelector('[data-pact-permission-readonly-disclaimer]')?.textContent).toContain(
    'Read-only roles cannot use direct file-editing tools. Commands, Skills, and external tools may still change files under the selected permissions.',
  )
  // Pressing Escape on the info icon dismisses the tooltip without closing the popover,
  // and focusing/hovering restores it.
  fireEvent.keyDown(infoButton, { key: 'Escape' })
  expect(panel.querySelector('[data-pact-permission-info-tooltip]')).toBeNull()
  fireEvent.focus(infoButton)
  expect(panel.querySelector('[data-pact-permission-info-tooltip]')).not.toBeNull()
  fireEvent.keyDown(infoButton, { key: 'Escape' })
  expect(panel.querySelector('[data-pact-permission-info-tooltip]')).toBeNull()
  fireEvent.mouseEnter(infoButton.parentElement!)
  expect(panel.querySelector('[data-pact-permission-info-tooltip]')).not.toBeNull()

  fireEvent.click(within(panel).getByRole('button', { name: /^Full access/u }))
  expect(within(panel).getByText('Enable Full access for this session?')).toBeDefined()
  fireEvent.click(within(panel).getByRole('button', { name: 'Enable Full access' }))
  await waitFor(() =>
    expect(props.onSave).toHaveBeenCalledWith({
      sessionId: props.session.id,
      agentId: 'codex',
      mode: 'full',
      expectedRevision: 1,
      confirmedFullAccess: true,
    }),
  )

  // An ordinary non-workflow read-only run MUST NOT claim planning/review blocks all changes
  // (avoiding contradiction with readonly_disclaimer right beneath it); only frozen planning/review
  // collaboration stages show current_task_ro.
  const writeSession = session()
  writeSession.settings.lead.capability = 'write'
  const runningOrdinaryReadOnly: AgentRun = {
    contextMode: 'clean_brief',
    id: crypto.randomUUID(),
    sessionId: writeSession.id,
    userMessageId: crypto.randomUUID(),
    agentId: 'codex',
    roleId: 'lead',
    roleSlug: 'lead',
    roleDisplayName: 'Lead',
    roleCapability: 'read_only',
    rolePersistence: 'persistent',
    turnWriteAccess: 'read_only',
    status: 'running',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    createdAt: writeSession.createdAt,
    updatedAt: writeSession.updatedAt,
  }
  rerender(<PermissionMenu {...props} session={writeSession} run={runningOrdinaryReadOnly} />)
  const ordinaryPanel = openMenu()
  expect(ordinaryPanel.querySelector('[data-pact-permission-all-readonly-notice]')).toBeNull()
  expect(
    ordinaryPanel.querySelector('[data-pact-permission-readonly-disclaimer]')?.textContent,
  ).toContain('Read-only roles cannot use direct file-editing tools.')
  expect(ordinaryPanel.textContent).not.toMatch(/Project changes are blocked/iu)

  const runningPlanWorkflow: AgentRun = {
    ...runningOrdinaryReadOnly,
    collaboration: {
      taskId: crypto.randomUUID(),
      kind: 'plan',
      stage: 'plan',
    },
  }
  rerender(<PermissionMenu {...props} session={writeSession} run={runningPlanWorkflow} />)
  const workflowPanel = openMenu()
  expect(workflowPanel.textContent).toMatch(/Project changes are blocked/iu)

  // Side Chat still hides PermissionMenu completely inside ConversationView/ComposerIsland.
  cleanup()
  const sideChatSession: CollaborationSession = {
    ...props.session,
    parentSessionId: crypto.randomUUID(),
  }
  const noop = vi.fn<() => void>()
  const complete = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const load = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  render(
    <ConversationView
      session={sideChatSession}
      visible
      composer=""
      loading={false}
      sending={false}
      stopping={false}
      agentActionsEnabled
      onSaveSessionPermission={props.onSave}
      onNotice={props.onNotice}
      history={{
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
      }}
      onComposerChange={noop}
      onComposerMentionChange={noop}
      onSend={complete}
      onSaveCommentDraft={complete}
      onRemoveCommentDraft={complete}
      onStop={complete}
      onUndoWorkspaceChanges={complete}
      onRespondNativeInput={complete}
      nativeInputDrafts={{}}
      onNativeInputDraftChange={noop}
      onRespondNativePermission={complete}
      onOpenWorkspaceChanges={noop}
      onPrepareWorkspaceChanges={() => 1}
      onOpenProjectFile={noop}
      onOpenComment={noop}
    />,
  )
  expect(
    screen.queryByRole('button', { name: /^Session permissions for the next task:/u }),
  ).toBeNull()
})

it('preserves effectiveDefaultPermissionMode from getSessionSettings across saveSettings and guards host switches without extra renderer probes', async () => {
  const baseSession = session()
  const fullSession: CollaborationSession = {
    ...baseSession,
    settings: {
      ...baseSession.settings,
      lead: { ...baseSession.settings.lead, agentId: 'claude', permissionMode: 'full' },
    },
  }
  const project = {
    id: fullSession.projectId,
    name: 'Pact',
    directoryPath: '/workspace/pact',
    kind: 'git' as const,
    createdAt: fullSession.createdAt,
  }
  const modelCatalogs = {
    claude: {
      agentId: 'claude' as const,
      status: 'available' as const,
      models: [],
      checkedAt: fullSession.updatedAt,
    },
    codex: {
      agentId: 'codex' as const,
      status: 'available' as const,
      models: [],
      checkedAt: fullSession.updatedAt,
    },
  }
  const getSessionPage = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    ok: true,
    value: {
      projectId: project.id,
      scope: { kind: 'ungrouped' },
      sessions: [fullSession],
      hasMore: false,
      total: 1,
      revision: 1,
    },
  })
  const getSessionSettings = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    ok: true,
    value: {
      session: fullSession,
      modelCatalogs,
      effectiveDefaultPermissionMode: 'full',
    },
  })
  const getProjectSessionDefaultsEditorState = vi.fn<() => Promise<unknown>>()
  const savedSession = { ...fullSession, settingsRevision: fullSession.settingsRevision + 1 }
  const saveSessionSettings = vi.fn<() => Promise<unknown>>().mockResolvedValue({
    ok: true,
    value: {
      catalogChange: {
        kind: 'updated',
        revision: 2,
        session: savedSession,
        targetScope: { kind: 'ungrouped' },
      },
      modelCatalogs,
    },
  })
  vi.stubGlobal('pact', {
    getSessionPage,
    getSessionSettings,
    getProjectSessionDefaultsEditorState,
    saveSessionSettings,
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const workspaceRef: { current: ReturnType<typeof useSessionWorkspace> | undefined } = {
    current: undefined,
  }
  const projects = [project]
  function Harness({ activeHostKey }: { readonly activeHostKey: string }) {
    const owner = useSessionWorkspace(true, projects, () => {}, undefined, {
      isRemoteActive: activeHostKey.startsWith('remote:'),
      activeHostKey,
      onRemoteSessionChange: () => {},
      onRemoteSessionDeleted: () => {},
    })
    return (
      <button
        type="button"
        onClick={() => {
          workspaceRef.current = owner
        }}
      >
        Capture
      </button>
    )
  }
  const { rerender } = render(
    <QueryClientProvider client={client}>
      <Harness activeHostKey="remote:host-1" />
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Capture' }))
  const remoteLoaded = await workspaceRef.current!.loadSettings(fullSession.id)
  expect(remoteLoaded?.effectiveDefaultPermissionMode).toBe('full')
  expect(getProjectSessionDefaultsEditorState).toHaveBeenCalledTimes(0)

  const saved = await workspaceRef.current!.saveSettings(fullSession.id, {
    lead: fullSession.settings.lead,
    roles: fullSession.settings.roles,
  })
  expect(saved?.effectiveDefaultPermissionMode).toBe('full')

  // Host switch mid-flight discards stale settings and prevents stale cache writes.
  let resolveSlowSettings!: (value: unknown) => void
  getSessionSettings.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveSlowSettings = resolve
      }),
  )
  const pendingLoad = workspaceRef.current!.loadSettings(fullSession.id)
  rerender(
    <QueryClientProvider client={client}>
      <Harness activeHostKey="remote:host-2" />
    </QueryClientProvider>,
  )
  resolveSlowSettings({
    ok: true,
    value: { session: fullSession, modelCatalogs, effectiveDefaultPermissionMode: 'full' },
  })
  const staleResult = await pendingLoad
  expect(staleResult).toBeUndefined()
  expect(getProjectSessionDefaultsEditorState).toHaveBeenCalledTimes(0)
  client.clear()
})

it('uses viewport-safe flip-block anchor positioning and max-height clamping on the PermissionMenu info tooltip', () => {
  render(<PermissionMenu {...menuProps()} />)
  const infoButton = screen.getByRole('button', { name: 'Permission details', hidden: true })
  const tooltip = document.querySelector<HTMLElement>('[data-pact-permission-info-tooltip]')
  expect(tooltip).toBeTruthy()
  expect(infoButton.style.getPropertyValue('anchor-name')).toMatch(/^--permissions-.*-info$/u)
  expect(tooltip?.style.getPropertyValue('position-anchor')).toBe(
    infoButton.style.getPropertyValue('anchor-name'),
  )
  expect(tooltip?.style.getPropertyValue('position-try-fallbacks')).toContain('flip-block')
  const card = tooltip?.firstElementChild instanceof HTMLElement ? tooltip.firstElementChild : null
  expect(card?.style.getPropertyValue('max-height')).toContain('50dvh')
  expect(tooltip?.className).toContain('fixed')
  expect(card?.className).toContain('overflow-y-auto')
  expect(infoButton.parentElement?.parentElement?.className).toContain('shrink-0')
})

it('shows Antigravity read-only Auto detail inside existing Info tooltip only in Auto mode with an AGY read-only role and adds zero extra composer buttons (R18)', () => {
  const base = session()
  base.settings.lead = { agentId: 'claude', model: null, effort: null, permissionMode: 'auto' }
  base.settings.roles = [defaultBuiltInSessionAdvisorRole('agy', { model: null })]

  const { rerender } = render(
    <PermissionMenu
      session={base}
      onSave={vi.fn<MenuProps['onSave']>().mockResolvedValue(true)}
      onNotice={vi.fn<MenuProps['onNotice']>()}
    />,
  )

  // Zero extra buttons beside the single permission trigger outside the popover.
  expect(
    screen.getAllByRole('button', { name: /^Session permissions for the next task:/u }),
  ).toHaveLength(1)

  const autoPanel = openMenu()
  const agyDetail = autoPanel.querySelector('[data-pact-permission-agy-readonly-auto-detail]')
  expect(agyDetail?.textContent).toContain(
    'Antigravity read-only roles stay read-only in Auto: verified inspection commands may run automatically; other commands still ask.',
  )

  // Switching to Ask hides the AGY Auto tooltip line.
  const askSession: CollaborationSession = {
    ...base,
    settings: {
      ...base.settings,
      lead: { ...base.settings.lead, permissionMode: 'ask' },
    },
  }
  rerender(
    <PermissionMenu
      session={askSession}
      onSave={vi.fn<MenuProps['onSave']>().mockResolvedValue(true)}
      onNotice={vi.fn<MenuProps['onNotice']>()}
    />,
  )
  expect(openMenu().querySelector('[data-pact-permission-agy-readonly-auto-detail]')).toBeNull()

  // Switching the read-only role from AGY to Codex also hides it even in Auto mode.
  const codexSession: CollaborationSession = {
    ...base,
    settings: {
      ...base.settings,
      roles: [defaultBuiltInSessionAdvisorRole('codex', { model: null })],
    },
  }
  rerender(
    <PermissionMenu
      session={codexSession}
      onSave={vi.fn<MenuProps['onSave']>().mockResolvedValue(true)}
      onNotice={vi.fn<MenuProps['onNotice']>()}
    />,
  )
  expect(openMenu().querySelector('[data-pact-permission-agy-readonly-auto-detail]')).toBeNull()

  // A read-only AGY Lead in Auto mode shows it even when custom roles are non-AGY.
  const agyReadOnlyLeadSession: CollaborationSession = {
    ...codexSession,
    settings: {
      ...codexSession.settings,
      lead: {
        agentId: 'agy',
        model: null,
        effort: null,
        capability: 'read_only',
        permissionMode: 'auto',
      },
    },
  }
  rerender(
    <PermissionMenu
      session={agyReadOnlyLeadSession}
      onSave={vi.fn<MenuProps['onSave']>().mockResolvedValue(true)}
      onNotice={vi.fn<MenuProps['onNotice']>()}
    />,
  )
  expect(openMenu().querySelector('[data-pact-permission-agy-readonly-auto-detail]')).not.toBeNull()
})
