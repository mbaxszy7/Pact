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
  removeDeletedSession,
  scopeKey,
  sessionScope,
  UNGROUPED,
  type SessionCatalogCache,
} from './session-catalog-cache'
import { SessionCreationView } from './SessionCreationView'
import { useSessionWorkspace } from './useSessionWorkspace'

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
    expect(screen.getByText('Ask for approval')).toBeTruthy()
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

describe('Sidebar error isolation and Load more cache/locate invariants (R01/R02/R03/R06)', () => {
  it('isolates settingsError from sessionWorkspace.error, routes transient failures to onNotice, and renders zero sidebar error blocks (R01/R02/R03)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const s1 = makeSession(1)
    const onNotice = vi.fn<(message: string) => void>()
    const retiringError =
      "Wait for the retiring role's background effects and turn status to settle before replacing it."
    const originalPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          sessions: [s1],
          hasGroups: false,
          hasPinned: false,
        },
      })),
      saveSessionSettings: vi.fn<() => Promise<unknown>>(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: retiringError },
      })),
      saveSessionPermission: vi.fn<() => Promise<unknown>>(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: 'Permission save failed.' },
      })),
      getSessionSettings: vi.fn<() => Promise<unknown>>(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: 'Settings load failed.' },
      })),
      renameSession: vi.fn<() => Promise<unknown>>(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: 'Rename failed.' },
      })),
      createSessionGroup: vi.fn<() => Promise<unknown>>(async () => ({
        ok: false as const,
        error: { code: 'CONFLICT' as const, message: 'Group create failed.' },
      })),
      getSessionGroups: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'groups' as const,
          projectId,
          revision: 0,
          groups: [],
        },
      })),
      onSessionCatalogChanged: vi.fn<() => () => void>(() => () => undefined),
    })

    try {
      const { result } = renderHook(
        () =>
          useSessionWorkspace(
            true,
            [project],
            vi.fn<() => void>(),
            undefined,
            undefined,
            undefined,
            onNotice,
          ),
        { wrapper },
      )

      await waitFor(() => expect(result.current.catalog?.sessions).toHaveLength(1))

      // 1. saveSettings failure populates ONLY settingsError, never sessionWorkspace.error.
      await act(async () => {
        await result.current.saveSettings(s1.id, appDefaultsSettings, 1)
      })
      expect(result.current.settingsError).toBe(retiringError)
      expect(result.current.error).toBeUndefined()

      // Closing Session settings clears settingsError immediately.
      act(() => {
        result.current.clearSettingsError?.()
      })
      expect(result.current.settingsError).toBeUndefined()

      // 2. Transient actions (savePermission, rename, createGroup) notify via toast without polluting error/settingsError.
      await act(async () => {
        await result.current.savePermission({
          sessionId: s1.id,
          agentId: 'codex',
          mode: 'auto',
          expectedRevision: 1,
          confirmedFullAccess: false,
        })
        await result.current.rename(s1.id, 'Updated')
        await result.current.createGroup({
          projectId,
          groupId,
          name: 'Work',
          color: 'blue',
        })
      })
      expect(onNotice).toHaveBeenCalledWith('Permission save failed.')
      expect(onNotice).toHaveBeenCalledWith('Rename failed.')
      expect(onNotice).toHaveBeenCalledWith('Group create failed.')
      expect(result.current.error).toBeUndefined()
      expect(result.current.settingsError).toBeUndefined()

      // 3. ProjectNavigation never renders a red sidebar footer alert or "Retry loading Sessions".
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
      try {
        render(
          <ProjectNavigation
            projects={[project]}
            sessions={[s1]}
            workspace={{ ...result.current, checkingWrite: true }}
            loading={false}
            adding={false}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={vi.fn<() => void>()}
            onArchiveProject={vi.fn<() => void>()}
            onRenameProject={vi.fn<
              () => Promise<{ ok: false; error: { code: 'VALIDATION'; message: string } }>
            >()}
            onOpenSettings={vi.fn<() => void>()}
            onStartSession={vi.fn<() => void>()}
            onSelectSession={vi.fn<() => void>()}
            onArchiveSession={vi.fn<() => void>()}
          />,
        )
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.queryByRole('button', { name: /Retry loading Sessions/iu })).toBeNull()
      } finally {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          value: originalMatchMedia,
        })
      }
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('preserves expanded >5 session window on locate and clears stale nextCursor on unseen 6->5 archive/delete (R06)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const sessions = Array.from({ length: 8 }, (_, idx) => makeSession(8 - idx))
    const locateSessionNavigation = vi.fn<() => Promise<unknown>>()
    const originalPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 10,
          groupRevision: 0,
          sessions: sessions.slice(0, 5),
          hasGroups: false,
          hasPinned: false,
          nextCursor: {
            projectId,
            scope: UNGROUPED,
            revision: 10,
            direction: 'older' as const,
            id: sessions[4]!.id,
            createdAt: sessions[4]!.createdAt,
          },
        },
      })),
      locateSessionNavigation,
      onSessionCatalogChanged: vi.fn<() => () => void>(() => () => undefined),
    })

    try {
      const { result } = renderHook(
        () => useSessionWorkspace(true, [project], vi.fn<() => void>()),
        { wrapper },
      )
      await waitFor(() => expect(result.current.catalog?.sessions).toHaveLength(5))

      // A. Unseen 6th session archived (revision 11 > 10) marks the 5-item first-page window refresh: true.
      const unseenSixth = sessions[5]!
      acceptSessionCatalogChange(queryClient, {
        kind: 'change',
        revision: 11,
        session: { ...unseenSixth, status: 'archived', archivedAt: '2026-12-08T01:00:00.000Z' },
      })
      const afterArchive = queryClient.getQueryData<SessionCatalogCache>(
        sessionWorkspaceQueryKeys.catalog,
      )
      expect(afterArchive?.navigation?.projects[projectId]?.windows.ungrouped?.refresh).toBe(true)

      // Reset clean 5-item window with nextCursor (revision 11) and test unseen 6th session permanently deleted (revision 12).
      const resetCache = installNavigationPages(undefined, [
        {
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 11,
            groupRevision: 0,
            sessions: sessions.slice(0, 5),
            hasGroups: false,
            hasPinned: false,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 11,
              direction: 'older',
              id: sessions[4]!.id,
              createdAt: sessions[4]!.createdAt,
            },
          },
        },
      ])
      queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, resetCache)
      removeDeletedSession(queryClient, {
        sessionId: unseenSixth.id,
        projectId,
        groupId: null,
        revision: 12,
      })
      const afterDelete = queryClient.getQueryData<SessionCatalogCache>(
        sessionWorkspaceQueryKeys.catalog,
      )
      expect(afterDelete?.navigation?.projects[projectId]?.windows.ungrouped?.refresh).toBe(true)

      // B. Expanded 7-item window (> 5): locate() on already-loaded session skips RPC & preserves all 7 items;
      // archiving an unseen 8th session must NOT collapse the 7-item expanded window.
      const expandedPage1 = installNavigationPages(undefined, [
        {
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 12,
            groupRevision: 0,
            sessions: sessions.slice(0, 5),
            hasGroups: false,
            hasPinned: false,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 12,
              direction: 'older',
              id: sessions[4]!.id,
              createdAt: sessions[4]!.createdAt,
            },
          },
        },
      ])
      const expanded7 = installNavigationPages(expandedPage1, [
        {
          direction: 'older',
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 12,
            groupRevision: 0,
            sessions: sessions.slice(5, 7),
            hasGroups: false,
            hasPinned: false,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 12,
              direction: 'older',
              id: sessions[6]!.id,
              createdAt: sessions[6]!.createdAt,
            },
          },
        },
      ])
      queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, expanded7)

      let located = false
      await act(async () => {
        located = await result.current.locate({ projectId, sessionId: sessions[1]!.id })
      })
      expect(located).toBe(true)
      expect(locateSessionNavigation).not.toHaveBeenCalled()
      const afterLocate = queryClient.getQueryData<SessionCatalogCache>(
        sessionWorkspaceQueryKeys.catalog,
      )
      expect(afterLocate?.navigation?.projects[projectId]?.windows.ungrouped?.ids).toHaveLength(7)

      // Archiving unseen 8th session does not mark >5 expanded window refresh: true.
      acceptSessionCatalogChange(queryClient, {
        kind: 'change',
        revision: 13,
        session: { ...sessions[7]!, status: 'archived', archivedAt: '2026-12-08T02:00:00.000Z' },
      })
      const afterUnseenArchiveOnExpanded = queryClient.getQueryData<SessionCatalogCache>(
        sessionWorkspaceQueryKeys.catalog,
      )
      expect(
        afterUnseenArchiveOnExpanded?.navigation?.projects[projectId]?.windows.ungrouped?.refresh,
      ).toBeUndefined()
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('bounds writeGroup UNCERTAIN readback without deadlock and surfaces Quick-Create UNCERTAIN in SessionCreationView (Finding 1a, 1c)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const projectWithDefaults: Project = { ...project, hasCustomSessionDefaults: true }
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [projectWithDefaults],
      revision: 1,
    })
    const onNotice = vi.fn<(message: string) => void>()
    const createSessionGroup = vi.fn<() => Promise<unknown>>()
    const getSessionGroup = vi.fn<() => Promise<unknown>>()
    const getSessionGroups = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true as const,
      value: { kind: 'groups' as const, projectId, revision: 1, groups: [] },
    }))
    const createSession = vi.fn<() => Promise<unknown>>()
    const getSessionCreationState = vi.fn<() => Promise<unknown>>()
    const prepareSessionCreation = vi.fn<() => Promise<unknown>>()
    const s1 = makeSession(1)
    const originalPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 1,
          sessions: [s1],
          hasGroups: false,
          hasPinned: false,
        },
      })),
      createSessionGroup,
      getSessionGroup,
      getSessionGroups,
      createSession,
      getSessionCreationState,
      prepareSessionCreation,
      onSessionCatalogChanged: vi.fn<() => () => void>(() => () => undefined),
    })

    try {
      const epochRef = { current: 0 }
      const beginUserSelection = () => {
        epochRef.current += 1
        return epochRef.current
      }
      const setSelectedSessionId = vi.fn<() => void>()
      const { result } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(
            true,
            [projectWithDefaults],
            vi.fn<() => void>(),
            undefined,
            undefined,
            undefined,
            onNotice,
          )
          const settingsFlow = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: vi.fn<() => void>(),
            recordSessionOpened: vi.fn<() => void>(),
            setSelectedProjectId: vi.fn<() => void>(),
            setSelectedSessionId,
            setSettingsPage: vi.fn<() => void>(),
            setNativeAttentionOpen: vi.fn<() => void>(),
            onPrepareCreation: vi.fn<() => void>(),
            onPrepareSessionSettings: vi.fn<() => void>(),
          })
          return { sessionWorkspace, sessionSettings: settingsFlow }
        },
        { wrapper },
      )
      await waitFor(() => expect(result.current.sessionWorkspace.catalog?.sessions).toHaveLength(1))

      // 1a. writeGroup UNCERTAIN with persistently failing reconcile releases write lock after bounded attempts.
      createSessionGroup.mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'UNCERTAIN' as const, message: 'Group write dropped.' },
      })
      getSessionGroup.mockResolvedValue({
        ok: false as const,
        error: { code: 'INTERNAL' as const, message: 'Still settling.' },
      })
      await act(async () => {
        const res = await result.current.sessionWorkspace.createGroup({
          projectId,
          groupId,
          name: 'Sprint',
          color: 'blue',
        })
        expect(res).toBeUndefined()
      })
      expect(getSessionGroup).toHaveBeenCalledTimes(3)
      expect(result.current.sessionWorkspace.isWriteBusy?.()).toBe(false)
      expect(result.current.sessionWorkspace.writingOrganization).toBe(false)
      expect(onNotice).toHaveBeenCalled()

      // Subsequent write succeeds cleanly (no permanent deadlock).
      createSessionGroup.mockResolvedValueOnce({
        ok: true as const,
        value: {
          kind: 'group-change' as const,
          revision: 2,
          group: {
            id: groupId,
            projectId,
            name: 'Sprint',
            color: 'blue' as const,
            position: 0,
            creationOrdinal: 1,
            collapsed: false,
            createdAt: '2026-12-08T00:00:00.000Z',
            updatedAt: '2026-12-08T00:00:00.000Z',
          },
        } satisfies SessionGroupMutation,
      })
      let createdGroup: SessionGroupMutation | undefined
      await act(async () => {
        createdGroup = await result.current.sessionWorkspace.createGroup({
          projectId,
          groupId,
          name: 'Sprint',
          color: 'blue',
        })
      })
      expect(createdGroup?.group?.id).toBe(groupId)

      // 1c. Quick-Create UNCERTAIN (pending then present on retry) opens SessionCreationView without calling prepareCreation.
      createSession.mockResolvedValueOnce({
        ok: false as const,
        error: { code: 'UNCERTAIN' as const, message: 'Create transport dropped.' },
      })
      getSessionCreationState
        .mockResolvedValueOnce({
          ok: true as const,
          value: { state: 'pending' as const, revision: 2, catalogRevision: 2 },
        })
        .mockResolvedValueOnce({
          ok: true as const,
          value: { state: 'absent' as const, revision: 2, catalogRevision: 2 },
        })
      let quickRun!: Promise<void>
      act(() => {
        quickRun = result.current.sessionSettings.startSessionCreation(projectId)
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectId)
      expect(prepareSessionCreation).not.toHaveBeenCalled()

      act(() => {
        result.current.sessionWorkspace.retry()
      })
      await act(async () => {
        await quickRun
      })
      expect(result.current.sessionWorkspace.checkingWrite).toBe(false)
      expect(result.current.sessionWorkspace.error).toBe('Create transport dropped.')
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectId)
      expect(prepareSessionCreation).not.toHaveBeenCalled()
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('converges stale-revision 7->6->5 overlap, concurrent loadGroups/multi-window drains, and local setSidebarHidden refresh (Finding 2)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const sessions = Array.from({ length: 7 }, (_, idx) => makeSession(7 - idx))
    const pinnedSession: CollaborationSession = {
      ...makeSession(20),
      pinnedAt: '2026-12-08T00:20:00.000Z',
    }
    let pushHandler: ((event: unknown) => void) | undefined
    let resolvePage1: ((value: unknown) => void) | undefined
    let resolveGroups: ((value: unknown) => void) | undefined
    const getSessionPage = vi.fn<(input: { scope: { kind: string } }) => Promise<unknown>>()
    const getSessionGroups = vi.fn<() => Promise<unknown>>()
    const resolveNativeSession = vi.fn<() => Promise<unknown>>()
    const setSessionSidebarHidden = vi.fn<() => Promise<unknown>>()
    const originalPact = Reflect.get(window, 'pact')

    // Initial startup load: 5 active sessions + nextCursor at rev 10.
    getSessionPage.mockResolvedValueOnce({
      ok: true as const,
      value: {
        kind: 'page' as const,
        projectId,
        scope: UNGROUPED,
        revision: 10,
        groupRevision: 0,
        sessions: sessions.slice(0, 5),
        hasGroups: false,
        hasPinned: false,
        nextCursor: {
          projectId,
          scope: UNGROUPED,
          revision: 10,
          direction: 'older' as const,
          id: sessions[4]!.id,
          createdAt: sessions[4]!.createdAt,
        },
      },
    })

    Reflect.set(window, 'pact', {
      getSessionPage,
      getSessionGroups,
      resolveNativeSession,
      setSessionSidebarHidden,
      onSessionCatalogChanged: vi.fn<(cb: (event: unknown) => void) => () => void>((cb) => {
        pushHandler = cb
        return () => {
          pushHandler = undefined
        }
      }),
    })

    try {
      const { result } = renderHook(
        () => useSessionWorkspace(true, [project], vi.fn<() => void>()),
        { wrapper },
      )
      await waitFor(() => expect(result.current.catalog?.sessions).toHaveLength(5))

      // 2a. 7->6 (rev 11) starts in-flight P1; while P1 is in flight, 6->5 (rev 12) arrives ->
      // P1 returning rev 11 must preserve refresh (refreshRevision=12) and immediately trigger P2 (rev 12, no nextCursor).
      getSessionPage
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePage1 = resolve
            }),
        )
        .mockResolvedValueOnce({
          ok: true as const,
          value: {
            kind: 'page' as const,
            projectId,
            scope: UNGROUPED,
            revision: 12,
            groupRevision: 0,
            sessions: sessions.slice(0, 5),
            hasGroups: false,
            hasPinned: false,
          },
        })

      act(() => {
        pushHandler?.({
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 11,
            session: {
              ...sessions[6]!,
              status: 'archived',
              archivedAt: '2026-12-08T01:00:00.000Z',
            },
          },
        })
      })
      await waitFor(() => expect(resolvePage1).toBeDefined())

      // 6->5 arrives while P1 is still in flight.
      act(() => {
        pushHandler?.({
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 12,
            session: {
              ...sessions[5]!,
              status: 'archived',
              archivedAt: '2026-12-08T01:01:00.000Z',
            },
          },
        })
      })

      await act(async () => {
        resolvePage1?.({
          ok: true as const,
          value: {
            kind: 'page' as const,
            projectId,
            scope: UNGROUPED,
            revision: 11,
            groupRevision: 0,
            sessions: sessions.slice(0, 5),
            hasGroups: false,
            hasPinned: false,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 11,
              direction: 'older' as const,
              id: sessions[4]!.id,
              createdAt: sessions[4]!.createdAt,
            },
          },
        })
      })

      await waitFor(() => {
        const win = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
          ?.navigation?.projects[projectId]?.windows.ungrouped
        expect(win?.revision).toBe(12)
        expect(win?.nextCursor).toBeUndefined()
        expect(win?.refresh).toBeUndefined()
      })

      // 2b. Concurrent loadGroups + multi-window [ungrouped, pinned] marked refresh serially drain without drops.
      const multiCache = installNavigationPages(undefined, [
        {
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 12,
            groupRevision: 1,
            sessions: sessions.slice(0, 5),
            hasGroups: true,
            hasPinned: true,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 12,
              direction: 'older',
              id: sessions[4]!.id,
              createdAt: sessions[4]!.createdAt,
            },
          },
        },
        {
          page: {
            kind: 'page',
            projectId,
            scope: PINNED,
            revision: 12,
            groupRevision: 1,
            sessions: [pinnedSession],
            hasGroups: true,
            hasPinned: true,
            nextCursor: {
              projectId,
              scope: PINNED,
              revision: 12,
              direction: 'older',
              id: pinnedSession.id,
              createdAt: pinnedSession.createdAt,
              pinnedAt: pinnedSession.pinnedAt,
            },
          },
        },
      ])
      queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, multiCache)
      getSessionGroups.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveGroups = resolve
          }),
      )
      getSessionPage.mockClear()
      getSessionPage.mockImplementation(async (input) => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: input.scope,
          revision: 13,
          groupRevision: 2,
          sessions: input.scope.kind === 'pinned' ? [pinnedSession] : sessions.slice(0, 5),
          hasGroups: true,
          hasPinned: true,
        },
      }))

      act(() => {
        pushHandler?.({
          kind: 'session-deleted',
          sessionId: sessions[5]!.id,
          projectId,
          groupId: null,
          revision: 13,
          groupRevision: 2,
        })
      })
      await waitFor(() => expect(resolveGroups).toBeDefined())
      await act(async () => {
        resolveGroups?.({
          ok: true as const,
          value: { kind: 'groups' as const, projectId, revision: 2, groups: [] },
        })
      })
      await waitFor(() => {
        const navProj = queryClient.getQueryData<SessionCatalogCache>(
          sessionWorkspaceQueryKeys.catalog,
        )?.navigation?.projects[projectId]
        expect(navProj?.windows.ungrouped?.revision).toBe(13)
        expect(navProj?.windows.ungrouped?.nextCursor).toBeUndefined()
        expect(navProj?.windows.pinned?.revision).toBe(13)
        expect(navProj?.windows.pinned?.nextCursor).toBeUndefined()
      })

      // 2c. Local setSidebarHidden(unseen6th, true) triggers refresh after releasing writePending.
      const beforeHide = installNavigationPages(undefined, [
        {
          page: {
            kind: 'page',
            projectId,
            scope: UNGROUPED,
            revision: 13,
            groupRevision: 2,
            sessions: sessions.slice(0, 5),
            hasGroups: false,
            hasPinned: false,
            nextCursor: {
              projectId,
              scope: UNGROUPED,
              revision: 13,
              direction: 'older',
              id: sessions[4]!.id,
              createdAt: sessions[4]!.createdAt,
            },
          },
        },
      ])
      queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, beforeHide)
      const hiddenTarget = sessions[5]!
      resolveNativeSession.mockResolvedValueOnce({
        ok: true as const,
        value: { kind: 'change' as const, revision: 13, groupRevision: 2, session: hiddenTarget },
      })
      setSessionSidebarHidden.mockResolvedValueOnce({
        ok: true as const,
        value: {
          kind: 'change' as const,
          revision: 14,
          groupRevision: 2,
          session: { ...hiddenTarget, sidebarHidden: true },
        },
      })
      getSessionPage.mockResolvedValueOnce({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 14,
          groupRevision: 2,
          sessions: sessions.slice(0, 5),
          hasGroups: false,
          hasPinned: false,
        },
      })
      await act(async () => {
        await result.current.setSidebarHidden(hiddenTarget.id, true)
      })
      await waitFor(() => {
        const win = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
          ?.navigation?.projects[projectId]?.windows.ungrouped
        expect(win?.revision).toBe(14)
        expect(win?.nextCursor).toBeUndefined()
      })
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('orders equal-createdAt ungrouped sessions by SQLite BINARY codepoint descending (Finding 3)', () => {
    const queryClient = new QueryClient()
    const ts = '2026-12-08T00:00:00.000Z'
    const makeSameTime = (id: string): CollaborationSession => ({
      ...makeSession(1),
      id,
      title: id,
      createdAt: ts,
      updatedAt: ts,
    })
    // UTF-16/BINARY descending order: 's_1' (95) > 's-2' (45) > 'a' (97? Wait: 's'=115 > 'a'=97 > 'A'=65)
    // Specifically: 's_1' (115,95) > 's-2' (115,45) > 'a' (97) > 'A' (65).
    const sUnderscore = makeSameTime('s_1')
    const sHyphen = makeSameTime('s-2')
    const sLower = makeSameTime('a')
    const sUpper = makeSameTime('A')

    const initial = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 5,
          groupRevision: 0,
          sessions: [sHyphen, sLower],
          hasGroups: false,
          hasPinned: false,
          nextCursor: {
            projectId,
            scope: UNGROUPED,
            revision: 5,
            direction: 'older',
            id: sLower.id,
            createdAt: ts,
          },
        },
      },
    ])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)

    // 's_1' sorts before 's-2' in BINARY ('_'=95 > '-'=45) -> inserted at index 0.
    acceptSessionCatalogChange(queryClient, { kind: 'change', revision: 6, session: sUnderscore })
    // 'A' (65) sorts after 'a' (97) in BINARY -> belongsAfterPage=true when nextCursor is present -> NOT prepended!
    acceptSessionCatalogChange(queryClient, { kind: 'change', revision: 7, session: sUpper })

    const ids = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
      ?.navigation?.projects[projectId]?.windows.ungrouped?.ids
    expect(ids).toEqual(['s_1', 's-2', 'a'])
  })

  it('drops stale loadSettings/saveSettings rejections after clearSettingsError, drawer close, or host switch (Finding 4)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const s1 = makeSession(1)
    let activeHostKey = 'local'
    let rejectSave: ((error: Error) => void) | undefined
    let rejectLoad: ((error: Error) => void) | undefined
    const originalPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          sessions: [s1],
          hasGroups: false,
          hasPinned: false,
        },
      })),
      saveSessionSettings: vi.fn<() => Promise<unknown>>(
        () =>
          new Promise((_resolve, reject) => {
            rejectSave = reject
          }),
      ),
      getSessionSettings: vi.fn<() => Promise<unknown>>(
        () =>
          new Promise((_resolve, reject) => {
            rejectLoad = reject
          }),
      ),
      onSessionCatalogChanged: vi.fn<() => () => void>(() => () => undefined),
    })

    try {
      const epochRef = { current: 0 }
      const { result, rerender } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(
            true,
            [project],
            vi.fn<() => void>(),
            undefined,
            {
              isRemoteActive: activeHostKey.startsWith('remote:'),
              activeHostKey,
              getActiveHostKey: () => activeHostKey,
              onRemoteSessionChange: vi.fn<() => void>(),
              onRemoteSessionDeleted: vi.fn<() => void>(),
            },
          )
          const settingsFlow = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection: () => ++epochRef.current,
            requestSessionLocation: vi.fn<() => void>(),
            recordSessionOpened: vi.fn<() => void>(),
            setSelectedProjectId: vi.fn<() => void>(),
            setSelectedSessionId: vi.fn<() => void>(),
            setSettingsPage: vi.fn<() => void>(),
            setNativeAttentionOpen: vi.fn<() => void>(),
            onPrepareCreation: vi.fn<() => void>(),
            onPrepareSessionSettings: vi.fn<() => void>(),
          })
          return { sessionWorkspace, sessionSettings: settingsFlow }
        },
        { wrapper },
      )
      await waitFor(() => expect(result.current.sessionWorkspace.catalog?.sessions).toHaveLength(1))

      // 4a. Closing Session settings while saveSettings is in flight invalidates epoch -> late rejection ignored.
      let savePromise!: Promise<unknown>
      act(() => {
        savePromise = result.current.sessionWorkspace.saveSettings(s1.id, {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        })
      })
      await waitFor(() => expect(rejectSave).toBeDefined())
      act(() => {
        result.current.sessionSettings.setSessionSettingsOpen(false)
      })
      await act(async () => {
        rejectSave?.(new Error('Late save failure after drawer closed'))
        await savePromise
      })
      expect(result.current.sessionWorkspace.settingsError).toBeUndefined()

      // 4b. Switching host while loadSettings is in flight ignores late rejection.
      let loadPromise!: Promise<unknown>
      act(() => {
        loadPromise = result.current.sessionWorkspace.loadSettings(s1.id)
      })
      await waitFor(() => expect(rejectLoad).toBeDefined())
      activeHostKey = 'remote:host-1'
      rerender()
      await act(async () => {
        rejectLoad?.(new Error('Late load failure after host switch'))
        await loadPromise
      })
      expect(result.current.sessionWorkspace.settingsError).toBeUndefined()
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('forwards lead and role pinnedSkills (add, clear to [], and omit when undefined) in saveSettings without leaking permissionMode (R01-R03)', async () => {
    const s1 = makeSession(1)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const capturedPayloads: Array<{
      sessionId: string
      settings: Record<string, unknown> & {
        lead: Record<string, unknown>
        roles: Array<Record<string, unknown>>
      }
    }> = []
    let revision = s1.settingsRevision

    const originalPact = Reflect.get(window, 'pact')
    Reflect.set(window, 'pact', {
      getSessionGroups: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: { projectId, revision: 0, groups: [] },
      })),
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true as const,
        value: {
          kind: 'page' as const,
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          sessions: [s1],
          hasGroups: false,
          hasPinned: false,
        },
      })),
      saveSessionSettings: vi.fn<
        (input: {
          sessionId: string
          settings: Record<string, unknown> & {
            lead: Record<string, unknown>
            roles: Array<Record<string, unknown>>
          }
        }) => Promise<unknown>
      >(async (input) => {
        capturedPayloads.push(input)
        revision += 1
        return {
          ok: true as const,
          value: {
            catalogChange: {
              kind: 'change' as const,
              revision,
              session: { ...s1, settingsRevision: revision },
            },
            modelCatalogs,
          },
        }
      }),
      onSessionCatalogChanged: vi.fn<() => () => void>(() => () => undefined),
    })

    try {
      const { result } = renderHook(
        () => useSessionWorkspace(true, [project], vi.fn<() => void>()),
        { wrapper },
      )
      await waitFor(() => expect(result.current.catalog?.sessions).toHaveLength(1))

      // 1. Adding pinnedSkills on both Lead and Custom Role must forward both arrays and strip permissionMode.
      const advisorWithPin = {
        ...defaultBuiltInAdvisorRole('claude'),
        pinnedSkills: [{ scope: 'project' as const, name: 'repo-rules' }],
      }
      await act(async () => {
        await result.current.saveSettings(s1.id, {
          lead: {
            agentId: 'codex',
            model: null,
            effort: null,
            pinnedSkills: [{ scope: 'global', name: 'colleague-reply-style' }],
          },
          roles: [advisorWithPin],
          permissionMode: 'full',
        })
      })
      expect(capturedPayloads).toHaveLength(1)
      expect(capturedPayloads[0]!.settings.lead.pinnedSkills).toEqual([
        { scope: 'global', name: 'colleague-reply-style' },
      ])
      expect('permissionMode' in capturedPayloads[0]!.settings).toBe(false)
      expect('permissionMode' in capturedPayloads[0]!.settings.lead).toBe(false)
      expect(capturedPayloads[0]!.settings.roles[0]?.pinnedSkills).toEqual([
        { scope: 'project', name: 'repo-rules' },
      ])

      // 2. Clearing pinnedSkills to explicit [] must forward [] (not omit) so persistence deletes pins.
      await act(async () => {
        await result.current.saveSettings(s1.id, {
          lead: {
            agentId: 'codex',
            model: null,
            effort: null,
            pinnedSkills: [],
          },
          roles: [{ ...defaultBuiltInAdvisorRole('claude'), pinnedSkills: [] }],
        })
      })
      expect(capturedPayloads).toHaveLength(2)
      expect(capturedPayloads[1]!.settings.lead.pinnedSkills).toEqual([])
      expect(capturedPayloads[1]!.settings.roles[0]?.pinnedSkills).toEqual([])

      // 3. Omitted (undefined) pinnedSkills must stay omitted to preserve untouched legacy payloads.
      await act(async () => {
        await result.current.saveSettings(s1.id, {
          lead: { agentId: 'codex', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('claude')],
        })
      })
      expect(capturedPayloads).toHaveLength(3)
      expect('pinnedSkills' in capturedPayloads[2]!.settings.lead).toBe(false)
      expect('pinnedSkills' in capturedPayloads[2]!.settings.roles[0]!).toBe(false)
    } finally {
      Reflect.set(window, 'pact', originalPact)
    }
  })
})
