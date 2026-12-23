// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { createRef, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  type AgentModelCatalog,
  type CollaborationSession,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type Project,
  type ProjectSessionDefaultsEditorState,
  type RuntimePreparation,
  type SessionGroup,
  type SessionGroupMutation,
} from '@pact/contracts'

import type { SettingsPage } from './SettingsNavigation'
import type { SessionWorkspaceFlow } from './useSessionWorkspace'

import { useSessionSettingsFlow } from '../../app/useSessionSettingsFlow'
import { projectCatalogQueryKeys, sessionWorkspaceQueryKeys } from '../../query-client'
import { ProjectDefaultsView } from './ProjectDefaultsView'
import { ProjectNavigation } from './ProjectNavigation'
import {
  acceptSessionCatalogChange,
  installNavigationPages,
  PINNED,
  scopeKey,
  sessionScope,
  UNGROUPED,
  type SessionCatalogCache,
} from './session-catalog-cache'
import { SessionCreationView } from './SessionCreationView'

afterEach(cleanup)

const projectId = '00000000-0000-4000-8000-000000000001'
const groupId = '00000000-0000-4000-8000-000000000099'

const project: Project = {
  id: projectId,
  name: 'Pact',
  directoryPath: '/workspace/Pact',
  kind: 'directory',
  createdAt: '2026-12-08T00:00:00.000Z',
  hasCustomSessionDefaults: true,
}

const sessionSettings: CollaborationSession['settings'] = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInSessionAdvisorRole('claude')],
}

const appDefaultsSettings: DefaultSessionSettings = {
  lead: {
    agentId: 'claude',
    model: null,
    effort: null,
    speed: 'native',
    capability: 'write',
    instructions: '',
  },
  roles: [defaultBuiltInAdvisorRole('codex')],
  permissionMode: 'ask',
}

const projectOverrideSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null, speed: 'native', capability: 'write' },
  roles: [defaultBuiltInAdvisorRole('claude')],
  permissionMode: 'auto',
}

const readyCatalog = (agentId: AgentModelCatalog['agentId']): AgentModelCatalog => ({
  agentId,
  status: 'available',
  models: [],
  checkedAt: '2026-12-08T00:00:00.000Z',
})

const modelCatalogs = {
  claude: readyCatalog('claude'),
  codex: readyCatalog('codex'),
  agy: readyCatalog('agy'),
}

const runtimePreparation: RuntimePreparation = {
  firstUse: false,
  agents: [
    { agentId: 'claude', state: 'ready', checkedAt: '2026-12-08T00:00:00.000Z' },
    { agentId: 'codex', state: 'ready', checkedAt: '2026-12-08T00:00:00.000Z' },
    { agentId: 'agy', state: 'ready', checkedAt: '2026-12-08T00:00:00.000Z' },
  ],
}

function makeSession(
  index: number,
  overrides: Partial<CollaborationSession> = {},
): CollaborationSession {
  const createdAt = new Date(Date.parse('2026-12-08T00:00:00.000Z') + index * 1000).toISOString()
  return {
    id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
    projectId,
    title: `Session ${index}`,
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: sessionSettings,
    settingsRevision: 1,
    createdAt,
    updatedAt: createdAt,
    ...overrides,
  }
}

describe('M5-2: session-catalog-cache pinned scope transitions', () => {
  it('routes pinned sessions to pinned scope, transitions windows on pin/unpin, and clears pin on archive', () => {
    const grouped = makeSession(1, { groupId })
    const ungrouped = makeSession(2)

    expect(scopeKey(PINNED)).toBe('pinned')
    expect(scopeKey(UNGROUPED)).toBe('ungrouped')
    expect(scopeKey({ kind: 'group', groupId })).toBe(groupId)
    expect(sessionScope(grouped)).toEqual({ kind: 'group', groupId })
    expect(sessionScope({ ...grouped, pinnedAt: '2026-12-08T01:00:00.000Z' })).toEqual(PINNED)

    const initial = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 1,
          hasGroups: true,
          hasPinned: false,
          sessions: [ungrouped],
        },
      },
      {
        page: {
          kind: 'page',
          projectId,
          scope: { kind: 'group', groupId },
          revision: 1,
          groupRevision: 1,
          hasGroups: true,
          hasPinned: false,
          sessions: [grouped],
        },
      },
    ])

    const queryClient = new QueryClient()
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)

    // Pin grouped session -> removed from group window, added to pinned state while retaining groupId
    const pinnedSession: CollaborationSession = {
      ...grouped,
      pinnedAt: '2026-12-08T02:00:00.000Z',
      updatedAt: '2026-12-08T02:00:00.000Z',
    }
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 2,
      groupRevision: 2,
      session: pinnedSession,
    })

    const afterPin = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(afterPin?.navigation?.projects[projectId]?.hasPinned).toBe(true)
    expect(afterPin?.navigation?.projects[projectId]?.windows[groupId]?.ids).toEqual([])
    expect(afterPin?.sessions.find((s) => s.id === grouped.id)?.groupId).toBe(groupId)
    expect(afterPin?.sessions.find((s) => s.id === grouped.id)?.pinnedAt).toBe(
      '2026-12-08T02:00:00.000Z',
    )

    // Install pinned window then unpin -> removed from pinned window, original group marked refresh
    const withPinnedWindow = installNavigationPages(afterPin, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: PINNED,
          revision: 2,
          groupRevision: 2,
          hasGroups: true,
          hasPinned: true,
          sessions: [pinnedSession],
        },
      },
    ])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, withPinnedWindow)

    const unpinnedSession: CollaborationSession = {
      ...grouped,
      updatedAt: '2026-12-08T03:00:00.000Z',
    }
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 3,
      groupRevision: 3,
      session: unpinnedSession,
    })

    const afterUnpin = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(afterUnpin?.navigation?.projects[projectId]?.hasPinned).toBe(false)
    expect(afterUnpin?.navigation?.projects[projectId]?.windows.pinned?.ids).toEqual([])
    expect(afterUnpin?.navigation?.projects[projectId]?.windows[groupId]?.refresh).toBe(true)
    expect(afterUnpin?.sessions.find((s) => s.id === grouped.id)?.pinnedAt).toBeUndefined()

    // Pin again then archive -> removes from pinned window and clears hasPinned
    const repinned = installNavigationPages(afterUnpin, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: PINNED,
          revision: 4,
          groupRevision: 4,
          hasGroups: true,
          hasPinned: true,
          sessions: [{ ...grouped, pinnedAt: '2026-12-08T04:00:00.000Z' }],
        },
      },
    ])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, repinned)
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 5,
      groupRevision: 5,
      session: { ...grouped, status: 'archived', updatedAt: '2026-12-08T05:00:00.000Z' },
    })
    const afterArchive = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(afterArchive?.navigation?.projects[projectId]?.hasPinned).toBe(false)
    expect(afterArchive?.navigation?.projects[projectId]?.windows.pinned?.ids).toEqual([])
  })

  it('F1: prepends optimistically pinned session to head of pinned window (DESC order)', () => {
    const olderPinned = makeSession(1, { pinnedAt: '2026-12-08T01:00:00.000Z' })
    const ungrouped = makeSession(2)
    const initial = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: PINNED,
          revision: 1,
          groupRevision: 1,
          hasGroups: false,
          hasPinned: true,
          sessions: [olderPinned],
        },
      },
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 1,
          hasGroups: false,
          hasPinned: true,
          sessions: [ungrouped],
        },
      },
    ])
    const queryClient = new QueryClient()
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)

    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 2,
      groupRevision: 2,
      session: {
        ...ungrouped,
        pinnedAt: '2026-12-08T02:00:00.000Z',
        updatedAt: '2026-12-08T02:00:00.000Z',
      },
    })

    const next = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
    expect(next?.navigation?.projects[projectId]?.windows.pinned?.ids).toEqual([
      ungrouped.id,
      olderPinned.id,
    ])
  })
})

describe('M5-2: ProjectNavigation F1/F2 guards', () => {
  it('renders newer pinned cursor row when pinned window has previousCursor and avoids duplicate rows when moving a pinned session between groups', async () => {
    const pinnedSession = makeSession(1, { pinnedAt: '2026-12-08T01:00:00.000Z' })
    const group: SessionGroup = {
      id: groupId,
      projectId,
      name: 'Core',
      color: 'blue',
      creationOrdinal: 1,
      position: 0,
      collapsed: false,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    }
    const catalog = installNavigationPages(
      undefined,
      [
        {
          page: {
            kind: 'page',
            projectId,
            scope: PINNED,
            revision: 1,
            groupRevision: 1,
            hasGroups: true,
            hasPinned: true,
            sessions: [pinnedSession],
            previousCursor: {
              projectId,
              scope: PINNED,
              revision: 1,
              createdAt: pinnedSession.createdAt,
              pinnedAt: pinnedSession.pinnedAt,
              id: pinnedSession.id,
              direction: 'newer',
            },
          },
        },
        {
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 1,
            groupRevision: 1,
            hasGroups: true,
            hasPinned: true,
            sessions: [],
          },
        },
        {
          page: {
            kind: 'page',
            projectId,
            scope: { kind: 'group', groupId },
            revision: 1,
            groupRevision: 1,
            hasGroups: true,
            hasPinned: true,
            sessions: [],
          },
        },
      ],
      { kind: 'groups', projectId, revision: 1, groups: [group] },
    )

    let resolveSetGroup: ((value: SessionGroupMutation | undefined) => void) | undefined
    const setGroup = vi.fn<SessionWorkspaceFlow['setGroup']>(
      () =>
        new Promise<SessionGroupMutation | undefined>((resolve) => {
          resolveSetGroup = resolve
        }),
    )
    const browseGroups = vi.fn<SessionWorkspaceFlow['browseGroups']>(async () => ({
      kind: 'groups',
      projectId,
      revision: 1,
      groups: [group],
    }))
    const workspace: SessionWorkspaceFlow = {
      catalog,
      loading: false,
      creating: false,
      writingOrganization: false,
      checkingWrite: false,
      savingSettings: false,
      renamingSessionId: undefined,
      archivingSessionId: undefined,
      restoringSessionId: undefined,
      pinningSessionId: undefined,
      error: undefined,
      retry: vi.fn<() => void>(),
      setVisibleWindows: vi.fn<SessionWorkspaceFlow['setVisibleWindows']>(),
      retainSelected: vi.fn<SessionWorkspaceFlow['retainSelected']>(),
      loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>(async () => true),
      loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>(async () => true),
      browseGroups,
      locate: vi.fn<SessionWorkspaceFlow['locate']>(async () => true),
      createGroup: vi.fn<SessionWorkspaceFlow['createGroup']>(async () => undefined),
      updateGroup: vi.fn<SessionWorkspaceFlow['updateGroup']>(async () => undefined),
      moveGroup: vi.fn<SessionWorkspaceFlow['moveGroup']>(async () => undefined),
      dissolveGroup: vi.fn<SessionWorkspaceFlow['dissolveGroup']>(async () => undefined),
      setGroup,
      prepareCreation: vi.fn<SessionWorkspaceFlow['prepareCreation']>(async () => undefined),
      create: vi.fn<SessionWorkspaceFlow['create']>(async () => undefined),
      createWithProjectDefaults: vi.fn<SessionWorkspaceFlow['createWithProjectDefaults']>(
        async () => ({ ok: false, reason: 'error' }),
      ),
      setPinned: vi.fn<SessionWorkspaceFlow['setPinned']>(async () => undefined),
      rename: vi.fn<SessionWorkspaceFlow['rename']>(async () => true),
      archive: vi.fn<SessionWorkspaceFlow['archive']>(async () => true),
      restore: vi.fn<SessionWorkspaceFlow['restore']>(async () => undefined),
      bindWorktree: vi.fn<SessionWorkspaceFlow['bindWorktree']>(async () => undefined),
      recreateWorktree: vi.fn<SessionWorkspaceFlow['recreateWorktree']>(async () => undefined),
      setSidebarHidden: vi.fn<SessionWorkspaceFlow['setSidebarHidden']>(async () => pinnedSession),
      loadSettings: vi.fn<SessionWorkspaceFlow['loadSettings']>(async () => undefined),
      saveSettings: vi.fn<SessionWorkspaceFlow['saveSettings']>(async () => undefined),
      savePermission: vi.fn<SessionWorkspaceFlow['savePermission']>(async () => true),
      saveSpeed: vi.fn<SessionWorkspaceFlow['saveSpeed']>(async () => true),
    }

    // Make virtualizer & reduced-motion query work cleanly in jsdom
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn<(query: string) => MediaQueryList>(() => ({
        matches: true,
        media: '',
        onchange: null,
        addListener: vi.fn<() => void>(),
        removeListener: vi.fn<() => void>(),
        addEventListener: vi.fn<() => void>(),
        removeEventListener: vi.fn<() => void>(),
        dispatchEvent: vi.fn<() => boolean>(() => false),
      })),
    })
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 240,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    )
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 600,
    })
    try {
      const { container } = render(
        <ProjectNavigation
          projects={[project]}
          sessions={[pinnedSession]}
          workspace={workspace}
          loading={false}
          adding={false}
          settingsButtonRef={createRef<HTMLButtonElement>()}
          onAddProject={vi.fn<() => void>()}
          onArchiveProject={vi.fn<() => void>()}
          onRenameProject={vi.fn<
            () => Promise<{ ok: false; error: { code: 'VALIDATION'; message: string } }>
          >()}
          onOpenSettings={vi.fn<() => void>()}
          onRetrySessions={vi.fn<() => void>()}
          onStartSession={vi.fn<() => void>()}
          onSelectSession={vi.fn<() => void>()}
          onArchiveSession={vi.fn<() => void>()}
        />,
      )

      // F1: previousCursor on pinned window renders Load newer Sessions button
      expect(screen.getByRole('button', { name: 'Load newer Sessions' })).toBeTruthy()

      // F2: moving a pinned session to a group must never render a duplicate session row while pending
      fireEvent.click(screen.getByRole('button', { name: 'Session Session 1 actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Move to group' }))
      const groupItem = await screen.findByRole('menuitem', { name: 'Core' })
      fireEvent.click(groupItem)

      await waitFor(() => expect(setGroup).toHaveBeenCalledTimes(1))
      expect(container.querySelectorAll(`[data-session-menu="${pinnedSession.id}"]`)).toHaveLength(
        1,
      )
      resolveSetGroup?.(undefined)
    } finally {
      rectSpy.mockRestore()
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      })
      if (originalOffsetHeight) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
      }
    }
  })
})

describe('M5-2: ProjectDefaultsView & SessionCreationView', () => {
  it('ProjectDefaultsView switches between Follow App defaults and Custom, enforces full-access confirmation, and resets', () => {
    const onSave =
      vi.fn<
        (
          settings: DefaultSessionSettings,
          options?: { confirmedFullAccess?: boolean | undefined },
        ) => void
      >()
    const onReset = vi.fn<() => void>()
    const onOpenAppDefaults = vi.fn<() => void>()
    const noop = vi.fn<() => void>()

    const inheritState: ProjectSessionDefaultsEditorState = {
      projectId,
      mode: 'inherit',
      modelCatalogs,
      appDefaults: {
        settings: appDefaultsSettings,
        updatedAt: '2026-12-08T00:00:00.000Z',
      },
      effective: {
        settings: appDefaultsSettings,
        updatedAt: '2026-12-08T00:00:00.000Z',
      },
    }

    const { rerender } = render(
      <ProjectDefaultsView
        project={project}
        editorState={inheritState}
        runtimePreparation={runtimePreparation}
        loading={false}
        saving={false}
        resetting={false}
        onBack={noop}
        onRetry={noop}
        onOpenAppDefaults={onOpenAppDefaults}
        onSave={onSave}
        onReset={onReset}
      />,
    )

    // In inherit mode: shows active App defaults summary + Edit App defaults button
    expect(screen.getByText('Active defaults (from App defaults)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Edit App defaults' }))
    expect(onOpenAppDefaults).toHaveBeenCalledTimes(1)

    // Switch to Custom for this project and pick Full access -> Save blocked until confirmed
    fireEvent.click(screen.getByRole('button', { name: /Custom for this project/u }))
    const permissionSelect = screen.getByLabelText('Default permission for new sessions')
    fireEvent.change(permissionSelect, { target: { value: 'full' } })

    const saveButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' })
    expect(saveButton.disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm Full access for new sessions' }))
    expect(saveButton.disabled).toBe(false)
    fireEvent.click(saveButton)
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'full' }), {
      confirmedFullAccess: true,
    })

    // Render in saved custom mode -> Reset to App defaults button triggers onReset
    const customState: ProjectSessionDefaultsEditorState = {
      ...inheritState,
      mode: 'custom',
      projectOverride: {
        settings: projectOverrideSettings,
        updatedAt: '2026-12-08T01:00:00.000Z',
      },
      effective: {
        settings: projectOverrideSettings,
        updatedAt: '2026-12-08T01:00:00.000Z',
      },
    }
    rerender(
      <ProjectDefaultsView
        key="custom"
        project={project}
        editorState={customState}
        runtimePreparation={runtimePreparation}
        loading={false}
        saving={false}
        resetting={false}
        onBack={noop}
        onRetry={noop}
        onOpenAppDefaults={onOpenAppDefaults}
        onSave={onSave}
        onReset={onReset}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Reset to App defaults' }))
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it('SessionCreationView displays project defaults source and forwards saveAsProjectDefaults with full-access confirmation', () => {
    const onCreate = vi.fn<(...args: unknown[]) => void>()
    const onOpenProjectDefaults = vi.fn<() => void>()
    const noop = vi.fn<() => void>()

    const editorState: DefaultSessionSettingsEditorState = {
      current: {
        settings: projectOverrideSettings,
        updatedAt: '2026-12-08T01:00:00.000Z',
      },
      defaultsSource: 'project',
      modelCatalogs,
    }

    render(
      <SessionCreationView
        project={project}
        editorState={editorState}
        runtimePreparation={runtimePreparation}
        loading={false}
        creating={false}
        onCancel={noop}
        onRetry={noop}
        onCreate={onCreate}
        onOpenAppDefaults={noop}
        onOpenProjectDefaults={onOpenProjectDefaults}
      />,
    )

    expect(screen.getByText('Use project defaults')).toBeTruthy()
    expect(screen.getByText('Project defaults')).toBeTruthy()
    expect(screen.getByText('Auto')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Edit project defaults' }))
    expect(onOpenProjectDefaults).toHaveBeenCalledTimes(1)

    // Switch to custom -> select full access + saveAsProjectDefaults -> must confirm full access
    fireEvent.click(screen.getByRole('button', { name: /Customize this Session/u }))
    fireEvent.change(screen.getByLabelText('Default permission for new sessions'), {
      target: { value: 'full' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Also save as “Pact” defaults' }))

    const createButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Create Session' })
    expect(createButton.disabled).toBe(true)

    fireEvent.click(screen.getByRole('checkbox', { name: 'Confirm Full access for new sessions' }))
    expect(createButton.disabled).toBe(false)
    fireEvent.click(createButton)

    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'full' }),
      undefined,
      { saveAsProjectDefaults: true, confirmedFullAccess: true },
    )
  })

  it('F3: adopts refreshed editorState after defaults/custom round-trip and allows unchecking inherited full-access confirmation', () => {
    const onCreate = vi.fn<(...args: unknown[]) => void>()
    const noop = vi.fn<() => void>()

    const fullBaselineState: DefaultSessionSettingsEditorState = {
      current: {
        settings: { ...projectOverrideSettings, permissionMode: 'full' },
        updatedAt: '2026-12-08T01:00:00.000Z',
      },
      defaultsSource: 'project',
      modelCatalogs,
    }

    const { rerender } = render(
      <SessionCreationView
        project={project}
        editorState={fullBaselineState}
        runtimePreparation={runtimePreparation}
        loading={false}
        creating={false}
        onCancel={noop}
        onRetry={noop}
        onCreate={onCreate}
        onOpenAppDefaults={noop}
      />,
    )

    // Enter custom mode with inherited 'full' permission: checkbox starts checked, unchecking disables Create Session
    fireEvent.click(screen.getByRole('button', { name: /Customize this Session/u }))
    const confirmCheckbox = screen.getByRole<HTMLInputElement>('checkbox', {
      name: 'Confirm Full access for new sessions',
    })
    const createButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Create Session' })
    expect(confirmCheckbox.checked).toBe(true)
    expect(createButton.disabled).toBe(false)

    fireEvent.click(confirmCheckbox)
    expect(confirmCheckbox.checked).toBe(false)
    expect(createButton.disabled).toBe(true)

    // Switch back to defaults and receive updated editorState prop -> reflects fresh App/Project defaults
    fireEvent.click(screen.getByRole('button', { name: /Use project defaults/u }))
    const updatedState: DefaultSessionSettingsEditorState = {
      current: {
        settings: appDefaultsSettings,
        updatedAt: '2026-12-08T02:00:00.000Z',
      },
      defaultsSource: 'app',
      modelCatalogs,
    }
    rerender(
      <SessionCreationView
        project={project}
        editorState={updatedState}
        runtimePreparation={runtimePreparation}
        loading={false}
        creating={false}
        onCancel={noop}
        onRetry={noop}
        onCreate={onCreate}
        onOpenAppDefaults={noop}
      />,
    )

    expect(screen.getByText('Use App defaults')).toBeTruthy()
    expect(screen.getByText('Ask')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create Session' }))
    expect(onCreate).toHaveBeenCalledWith(appDefaultsSettings)
  })

  it('quick-creates directly when project has custom defaults, falls back to form on failure, and honors forceForm', async () => {
    const customProject: Project = { ...project, hasCustomSessionDefaults: true }
    const createdSession = makeSession(1, { groupId })
    const queryClient = new QueryClient()
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [customProject],
    })

    const prepareCreation = vi.fn<SessionWorkspaceFlow['prepareCreation']>(async () => ({
      current: { settings: projectOverrideSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
      defaultsSource: 'project',
      modelCatalogs,
    }))
    const create = vi.fn<SessionWorkspaceFlow['create']>(async () => createdSession)
    const createWithProjectDefaults = vi.fn<SessionWorkspaceFlow['createWithProjectDefaults']>(
      async () => ({ ok: true, session: createdSession }),
    )
    const retainSelected = vi.fn<SessionWorkspaceFlow['retainSelected']>()
    const workspaceStub: SessionWorkspaceFlow = {
      catalog: undefined,
      loading: false,
      creating: false,
      writingOrganization: false,
      checkingWrite: false,
      savingSettings: false,
      renamingSessionId: undefined,
      archivingSessionId: undefined,
      restoringSessionId: undefined,
      pinningSessionId: undefined,
      error: undefined,
      retry: vi.fn<() => void>(),
      setVisibleWindows: vi.fn<SessionWorkspaceFlow['setVisibleWindows']>(),
      retainSelected,
      loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>(async () => true),
      loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>(async () => true),
      browseGroups: vi.fn<SessionWorkspaceFlow['browseGroups']>(async () => ({
        kind: 'groups',
        projectId,
        revision: 0,
        groups: [],
      })),
      locate: vi.fn<SessionWorkspaceFlow['locate']>(async () => true),
      createGroup: vi.fn<SessionWorkspaceFlow['createGroup']>(async () => undefined),
      updateGroup: vi.fn<SessionWorkspaceFlow['updateGroup']>(async () => undefined),
      moveGroup: vi.fn<SessionWorkspaceFlow['moveGroup']>(async () => undefined),
      dissolveGroup: vi.fn<SessionWorkspaceFlow['dissolveGroup']>(async () => undefined),
      setGroup: vi.fn<SessionWorkspaceFlow['setGroup']>(async () => undefined),
      prepareCreation,
      create,
      createWithProjectDefaults,
      setPinned: vi.fn<SessionWorkspaceFlow['setPinned']>(async () => undefined),
      rename: vi.fn<SessionWorkspaceFlow['rename']>(async () => true),
      archive: vi.fn<SessionWorkspaceFlow['archive']>(async () => true),
      restore: vi.fn<SessionWorkspaceFlow['restore']>(async () => undefined),
      bindWorktree: vi.fn<SessionWorkspaceFlow['bindWorktree']>(async () => undefined),
      recreateWorktree: vi.fn<SessionWorkspaceFlow['recreateWorktree']>(async () => undefined),
      setSidebarHidden: vi.fn<SessionWorkspaceFlow['setSidebarHidden']>(async () => createdSession),
      loadSettings: vi.fn<SessionWorkspaceFlow['loadSettings']>(async () => undefined),
      saveSettings: vi.fn<SessionWorkspaceFlow['saveSettings']>(async () => undefined),
      savePermission: vi.fn<SessionWorkspaceFlow['savePermission']>(async () => true),
      saveSpeed: vi.fn<SessionWorkspaceFlow['saveSpeed']>(async () => true),
    }

    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }
    const setSelectedProjectId = vi.fn<(value: React.SetStateAction<string | undefined>) => void>()
    const setSelectedSessionId = vi.fn<(value: React.SetStateAction<string | undefined>) => void>()
    const setSettingsPage = vi.fn<(value: React.SetStateAction<SettingsPage>) => void>()
    const setNativeAttentionOpen = vi.fn<(value: React.SetStateAction<boolean>) => void>()
    const requestSessionLocation = vi.fn<(projectId: string, sessionId: string) => void>()
    const recordSessionOpened = vi.fn<(sessionId: string, openingId: string) => void>()
    const onPrepareCreation = vi.fn<() => void>()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () =>
        useSessionSettingsFlow({
          sessionWorkspace: workspaceStub,
          userSelectionEpochRef: epochRef,
          beginUserSelection,
          requestSessionLocation,
          recordSessionOpened,
          setSelectedProjectId,
          setSelectedSessionId,
          setSettingsPage,
          setNativeAttentionOpen,
          onPrepareCreation,
          onPrepareSessionSettings: vi.fn<() => void>(),
        }),
      { wrapper },
    )

    // 1. Direct one-click create skips SessionCreationView & prepareCreation and passes groupId through
    await act(async () => {
      await result.current.startSessionCreation(projectId, groupId)
    })
    expect(result.current.creatingProjectId).toBeUndefined()
    expect(prepareCreation).not.toHaveBeenCalled()
    expect(createWithProjectDefaults).toHaveBeenCalledWith(
      projectId,
      groupId,
      expect.objectContaining({ targetHostKey: 'local' }),
    )
    expect(setSelectedSessionId).toHaveBeenCalledWith(createdSession.id)

    // 2. If direct create fails (e.g. CLI unavailable), falls back cleanly to SessionCreationView form
    createWithProjectDefaults.mockResolvedValueOnce({
      ok: false,
      reason: 'error',
      error: new Error('Lead CLI unavailable'),
    })
    await act(async () => {
      await result.current.startSessionCreation(projectId, groupId)
    })
    expect(result.current.creatingProjectId).toBe(projectId)
    expect(result.current.creatingGroupId).toBe(groupId)
    expect(prepareCreation).toHaveBeenCalledWith(
      projectId,
      undefined,
      expect.objectContaining({ preserveActionError: true }),
    )
    expect(result.current.creationEditorState?.defaultsSource).toBe('project')

    // 3. forceForm: true opens SessionCreationView without auto-creating
    createWithProjectDefaults.mockClear()
    create.mockClear()
    await act(async () => {
      await result.current.startSessionCreation(projectId, undefined, { forceForm: true })
    })
    expect(createWithProjectDefaults).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(result.current.creatingProjectId).toBe(projectId)
  })

  it('toggles Project collapse on title click and triggers rename/archive/pin from menus and right-click', async () => {
    const alphaProject: Project = {
      id: projectId,
      name: 'Alpha Repo',
      directoryPath: '/tmp/alpha-repo',
      kind: 'git',
      createdAt: '2026-12-08T00:00:00.000Z',
    }
    const session = makeSession(1)
    const catalog = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          hasGroups: false,
          hasPinned: false,
          sessions: [session],
        },
      },
    ])
    const setPinned = vi.fn<SessionWorkspaceFlow['setPinned']>(async () => undefined)
    const onArchiveProject = vi.fn<(id: string) => void>()
    const onRenameProject = vi.fn<
      (
        id: string,
        name: string,
      ) => Promise<{ ok: true; value: { projectId: string; name: string } }>
    >(async (id, name) => ({ ok: true, value: { projectId: id, name } }))
    const workspace: SessionWorkspaceFlow = {
      catalog,
      loading: false,
      creating: false,
      writingOrganization: false,
      checkingWrite: false,
      savingSettings: false,
      renamingSessionId: undefined,
      archivingSessionId: undefined,
      restoringSessionId: undefined,
      pinningSessionId: undefined,
      error: undefined,
      retry: vi.fn<() => void>(),
      setVisibleWindows: vi.fn<SessionWorkspaceFlow['setVisibleWindows']>(),
      retainSelected: vi.fn<SessionWorkspaceFlow['retainSelected']>(),
      loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>(async () => true),
      loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>(async () => true),
      browseGroups: vi.fn<SessionWorkspaceFlow['browseGroups']>(async () => ({
        kind: 'groups',
        projectId,
        revision: 0,
        groups: [],
      })),
      locate: vi.fn<SessionWorkspaceFlow['locate']>(async () => true),
      createGroup: vi.fn<SessionWorkspaceFlow['createGroup']>(async () => undefined),
      updateGroup: vi.fn<SessionWorkspaceFlow['updateGroup']>(async () => undefined),
      moveGroup: vi.fn<SessionWorkspaceFlow['moveGroup']>(async () => undefined),
      dissolveGroup: vi.fn<SessionWorkspaceFlow['dissolveGroup']>(async () => undefined),
      setGroup: vi.fn<SessionWorkspaceFlow['setGroup']>(async () => undefined),
      prepareCreation: vi.fn<SessionWorkspaceFlow['prepareCreation']>(async () => undefined),
      create: vi.fn<SessionWorkspaceFlow['create']>(async () => undefined),
      createWithProjectDefaults: vi.fn<SessionWorkspaceFlow['createWithProjectDefaults']>(
        async () => ({ ok: false, reason: 'error' }),
      ),
      setPinned,
      rename: vi.fn<SessionWorkspaceFlow['rename']>(async () => true),
      archive: vi.fn<SessionWorkspaceFlow['archive']>(async () => true),
      restore: vi.fn<SessionWorkspaceFlow['restore']>(async () => undefined),
      bindWorktree: vi.fn<SessionWorkspaceFlow['bindWorktree']>(async () => undefined),
      recreateWorktree: vi.fn<SessionWorkspaceFlow['recreateWorktree']>(async () => undefined),
      setSidebarHidden: vi.fn<SessionWorkspaceFlow['setSidebarHidden']>(async () => session),
      loadSettings: vi.fn<SessionWorkspaceFlow['loadSettings']>(async () => undefined),
      saveSettings: vi.fn<SessionWorkspaceFlow['saveSettings']>(async () => undefined),
      savePermission: vi.fn<SessionWorkspaceFlow['savePermission']>(async () => true),
      saveSpeed: vi.fn<SessionWorkspaceFlow['saveSpeed']>(async () => true),
    }

    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn<(query: string) => MediaQueryList>(() => ({
        matches: true,
        media: '',
        onchange: null,
        addListener: vi.fn<() => void>(),
        removeListener: vi.fn<() => void>(),
        addEventListener: vi.fn<() => void>(),
        removeEventListener: vi.fn<() => void>(),
        dispatchEvent: vi.fn<() => boolean>(() => false),
      })),
    })
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 240,
      height: 600,
      top: 0,
      left: 0,
      bottom: 600,
      right: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetHeight',
    )
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      value: 600,
    })

    try {
      render(
        <ProjectNavigation
          projects={[alphaProject]}
          sessions={[session]}
          workspace={workspace}
          loading={false}
          adding={false}
          settingsButtonRef={{ current: null }}
          onAddProject={vi.fn<() => void>()}
          onArchiveProject={onArchiveProject}
          onRenameProject={onRenameProject}
          onOpenSettings={vi.fn<() => void>()}
          onRetrySessions={vi.fn<() => void>()}
          onStartSession={vi.fn<() => void>()}
          onSelectSession={vi.fn<() => void>()}
          onArchiveSession={vi.fn<() => void>()}
        />,
      )

      // Clicking project title toggles collapse instead of opening inline rename.
      const projectBtn = screen.getByRole('button', { name: 'Collapse Project Alpha Repo' })
      expect(projectBtn.getAttribute('title')).toBe('/tmp/alpha-repo')
      expect(screen.queryByRole('button', { name: 'Rename Project Alpha Repo' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Archive Project Alpha Repo' })).toBeNull()
      fireEvent.click(projectBtn)
      expect(screen.getByRole('button', { name: 'Expand Project Alpha Repo' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Expand Project Alpha Repo' }))

      // Session hover tray has only Archive + More (Pin moved into menu).
      expect(screen.queryByRole('button', { name: `Pin Session ${session.title}` })).toBeNull()
      const sessionBtn = screen.getByRole('button', { name: session.title })
      fireEvent.contextMenu(sessionBtn, { clientX: 80, clientY: 120 })
      const pinMenuItem = screen.getByRole('menuitem', { name: 'Pin' })
      fireEvent.click(pinMenuItem)
      expect(setPinned).toHaveBeenCalledWith(session.id, true)

      // Right-clicking Project row opens menu with Rename Project and Archive Project.
      fireEvent.contextMenu(screen.getByRole('button', { name: 'Collapse Project Alpha Repo' }), {
        clientX: 64,
        clientY: 48,
      })
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Project' }))
      const renameInput = screen.getByRole('textbox', { name: 'Project name' })
      expect(renameInput).toHaveProperty('value', 'Alpha Repo')
      fireEvent.keyDown(renameInput, { key: 'Escape' })
      expect(screen.queryByRole('textbox', { name: 'Project name' })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Project Alpha Repo actions' }))
      fireEvent.click(screen.getByRole('menuitem', { name: 'Archive Project' }))
      expect(onArchiveProject).toHaveBeenCalledWith(projectId)
    } finally {
      rectSpy.mockRestore()
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia })
      if (originalOffsetHeight) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
      }
    }
  })
})
