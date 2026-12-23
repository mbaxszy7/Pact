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
  type CollaborationSession,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type Project,
  type SessionCatalogChange,
  type SessionCreateInput,
  type SessionCreationState,
  type SessionGroup,
} from '@pact/contracts'

import type { SessionWorkspaceFlow } from './useSessionWorkspace'

import { useSessionSettingsFlow } from '../../app/useSessionSettingsFlow'
import { LocaleProvider, useI18n } from '../../i18n/LocaleProvider'
import { projectCatalogQueryKeys } from '../../query-client'
import { localizeAppError } from '../runtime-preparation/runtime-cli-format'
import { ProjectNavigation } from './ProjectNavigation'
import { RemoteSidebarListItem, type RemoteSidebarNavRow } from './RemoteSidebarPeers'
import { installNavigationPages } from './session-catalog-cache'
import { SessionCreationView } from './SessionCreationView'
import { useSessionWorkspace } from './useSessionWorkspace'
import { ProjectReadyState } from './WorkspaceEmptyStates'

const projectAId = '11111111-1111-4111-8111-111111111111'
const projectBId = '22222222-2222-4222-8222-222222222222'
const groupAId = '33333333-3333-4333-8333-333333333333'
const groupBId = '44444444-4444-4444-8444-444444444444'

const noop = () => undefined
const noopMock = () => vi.fn<() => void>()

const customSettings: DefaultSessionSettings = {
  lead: {
    agentId: 'claude',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    speed: 'native',
    capability: 'write',
  },
  roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-6.2-astra', effort: 'high' })],
  permissionMode: 'ask',
}

const modelCatalogs: DefaultSessionSettingsEditorState['modelCatalogs'] = {
  claude: {
    agentId: 'claude',
    status: 'available',
    models: [
      {
        id: 'claude-sonnet-4-5',
        displayName: 'Claude Sonnet 4.5',
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
    checkedAt: '2026-12-08T01:00:00.000Z',
  },
  codex: {
    agentId: 'codex',
    status: 'available',
    models: [
      {
        id: 'gpt-6.2-astra',
        displayName: 'GPT-6.2 Astra',
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'high',
      },
    ],
    checkedAt: '2026-12-08T01:00:00.000Z',
  },
  agy: {
    agentId: 'agy',
    status: 'unavailable',
    models: [],
    checkedAt: '2026-12-08T01:00:00.000Z',
  },
}

function makeProject(id: string, name: string, hasCustomSessionDefaults = true): Project {
  return {
    id,
    name,
    directoryPath: `/tmp/${name.toLowerCase()}`,
    kind: 'git',
    createdAt: '2026-12-08T00:00:00.000Z',
    ...(hasCustomSessionDefaults ? { hasCustomSessionDefaults: true as const } : {}),
  }
}

function makeSession(id: string, projectId: string, groupId?: string | null): CollaborationSession {
  return {
    id,
    projectId,
    title: 'New session',
    titleSource: 'placeholder',
    status: 'idle',
    createdAt: '2026-12-08T01:00:00.000Z',
    updatedAt: '2026-12-08T01:00:00.000Z',
    settingsRevision: 1,
    settings: {
      lead: {
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        speed: 'native',
        capability: 'write',
        permissionMode: 'ask',
      },
      roles: [
        defaultBuiltInSessionAdvisorRole('codex', { model: 'gpt-6.2-astra', effort: 'high' }),
      ],
    },
    activity: { state: 'idle' },
    hasUnread: false,
    ...(groupId !== undefined ? { groupId } : {}),
  }
}

function stubVirtualizerEnvironment(): () => void {
  const original = window.matchMedia
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn<(query: string) => MediaQueryList>(() => ({
      matches: true,
      media: '',
      onchange: null,
      addListener: noopMock(),
      removeListener: noopMock(),
      addEventListener: noopMock(),
      removeEventListener: noopMock(),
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
  return () => {
    rectSpy.mockRestore()
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight)
    } else {
      delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight
    }
    Object.defineProperty(window, 'matchMedia', { configurable: true, value: original })
  }
}

function stubLocaleBridge(locale: 'en' | 'zh-Hans'): void {
  const snapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr' as const, revision: 1 },
  }
  const existing = window.pact as Partial<typeof window.pact> | undefined
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped locale bridge double for test.
  window.pact = {
    ...existing,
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Module 1 Frontend: Quick-Create, Remote Compat, Error Preservation & UI Feedback (R02, R04, R05, R12)', () => {
  it('R02/R12: Remote legacy protocol reject falls back silently, real business VALIDATION preserves error, and UNCERTAIN reconciles via same sessionId without resending', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const remoteProject = makeProject(projectAId, 'RemoteApp', true)
    const createSessionMock = vi.fn<(input: SessionCreateInput) => Promise<unknown>>()
    const prepareCreationMock = vi.fn<() => Promise<unknown>>()
    const getCreationStateMock = vi.fn<() => Promise<unknown>>()

    const originalPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped bridge double for hook test.
    window.pact = {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: {
          kind: 'page',
          projectId: projectAId,
          scope: { kind: 'ungrouped' },
          groupRevision: 2,
          revision: 1,
          sessions: [],
          hasGroups: true,
        },
      })),
      getSessionGroups: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { kind: 'groups', projectId: projectAId, revision: 2, groups: [] },
      })),
      createSession: createSessionMock,
      prepareSessionCreation: prepareCreationMock,
      getSessionCreationState: getCreationStateMock,
      onSessionCatalogChanged: () => noop,
    } as unknown as typeof window.pact

    let activeHostKey = 'remote:host-1'
    let liveActiveHostKey = activeHostKey
    const getActiveHostKey = (): string => liveActiveHostKey
    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }
    const onRemoteGroupReveal =
      vi.fn<(hostId: string, projectId: string, groupId: string) => void>()
    const onRemoteProjectDefaultsReset = vi.fn<(hostId: string, projectId: string) => void>()
    const setSelectedSessionId = vi.fn<(v: React.SetStateAction<string | undefined>) => void>()

    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </LocaleProvider>
    )

    try {
      const { result, rerender } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(false, [], noopMock(), undefined, {
            isRemoteActive: activeHostKey.startsWith('remote:'),
            activeHostKey,
            getActiveHostKey,
            onRemoteSessionChange: noopMock(),
            onRemoteCatalogChange: noopMock(),
            onRemoteSessionDeleted: noopMock(),
            getRemoteGroupRevision: () => 2,
            onRefreshRemoteCatalog: vi.fn<() => Promise<undefined>>(async () => undefined),
          })
          const sessionSettings = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: noopMock(),
            recordSessionOpened: noopMock(),
            setSelectedProjectId: noopMock(),
            setSelectedSessionId,
            setSettingsPage: noopMock(),
            setNativeAttentionOpen: noopMock(),
            onPrepareCreation: noopMock(),
            onPrepareSessionSettings: noopMock(),
            remoteContext: {
              activeHostKey,
              getActiveHostKey,
              isRemoteActive: activeHostKey.startsWith('remote:'),
              remoteProjects: [remoteProject],
              onRemoteSessionCreated: noopMock(),
              onRemoteGroupReveal,
              onRemoteProjectDefaultsReset,
            },
          })
          return { sessionWorkspace, sessionSettings }
        },
        { wrapper },
      )

      // Case 1: Upgraded Remote Host succeeds in 1 RPC and auto-expands collapsed group (R05).
      const createdInGroup = makeSession(
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        projectAId,
        groupAId,
      )
      createSessionMock.mockResolvedValueOnce({
        ok: true,
        value: {
          kind: 'change',
          revision: 5,
          groupRevision: 2,
          session: createdInGroup,
        } satisfies SessionCatalogChange,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(prepareCreationMock).not.toHaveBeenCalled()
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(createSessionMock.mock.calls[0]?.[0]).toMatchObject({
        projectId: projectAId,
        groupId: groupAId,
        expectedGroupRevision: 2,
        useProjectDefaults: true,
        targetHostKey: 'remote:host-1',
      })
      expect(onRemoteGroupReveal).toHaveBeenCalledWith('host-1', projectAId, groupAId)
      expect(result.current.sessionWorkspace.error).toBeUndefined()

      // Case 2: Legacy Remote Host rejects with exact protocol VALIDATION -> silent 2-step fallback.
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      onRemoteGroupReveal.mockClear()
      const legacyCreated = makeSession(
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        projectAId,
        groupAId,
      )
      createSessionMock
        .mockResolvedValueOnce({
          ok: false,
          error: { code: 'VALIDATION', message: 'Invalid create session input.' },
        })
        .mockResolvedValueOnce({
          ok: true,
          value: {
            kind: 'change',
            revision: 6,
            groupRevision: 2,
            session: legacyCreated,
          } satisfies SessionCatalogChange,
        })
      prepareCreationMock.mockResolvedValueOnce({
        ok: true,
        value: {
          current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
          defaultsSource: 'project',
          modelCatalogs,
        },
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(prepareCreationMock).toHaveBeenCalledTimes(1)
      expect(createSessionMock).toHaveBeenCalledTimes(2)
      expect(createSessionMock.mock.calls[1]?.[0]).toMatchObject({
        settings: customSettings,
        targetHostKey: 'remote:host-1',
      })
      expect(result.current.sessionWorkspace.error).toBeUndefined()
      expect(result.current.sessionSettings.creatingProjectId).toBeUndefined()

      // Case 3: Upgraded Remote Host returns real business VALIDATION -> preserves error in form, does NOT auto-retry createSession.
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'VALIDATION', message: 'Claude CLI is disabled on this device.' },
      })
      prepareCreationMock.mockResolvedValueOnce({
        ok: true,
        value: {
          current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
          defaultsSource: 'project',
          modelCatalogs,
        },
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(prepareCreationMock).toHaveBeenCalledTimes(1)
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectAId)
      expect(result.current.sessionSettings.creatingGroupId).toBe(groupAId)
      expect(result.current.sessionWorkspace.error).toBe('Claude CLI is disabled on this device.')

      // Case 4 (R12): UNCERTAIN -> readback pending then present with SAME sessionId, ZERO second createSession!
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      getCreationStateMock.mockClear()
      let capturedSessionId = ''
      createSessionMock.mockImplementationOnce(async (input) => {
        capturedSessionId = input.sessionId
        return {
          ok: false,
          error: { code: 'UNCERTAIN', message: 'Connection dropped before reply.' },
        }
      })
      getCreationStateMock
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'pending',
            revision: 2,
            catalogRevision: 7,
          } satisfies SessionCreationState,
        })
        .mockImplementationOnce(async () => ({
          ok: true,
          value: {
            state: 'present',
            revision: 2,
            catalogRevision: 7,
            groupId: groupAId,
            session: makeSession(capturedSessionId, projectAId, groupAId),
          } satisfies SessionCreationState,
        }))

      let uncertainPromise!: Promise<void>
      act(() => {
        uncertainPromise = result.current.sessionSettings.startSessionCreation(
          projectAId,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: remoteProject },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(prepareCreationMock).not.toHaveBeenCalled()

      // User triggers "Check saved state" -> present -> reconciled idempotently!
      act(() => {
        result.current.sessionWorkspace.retry()
      })
      await act(async () => {
        await uncertainPromise
      })
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(setSelectedSessionId).toHaveBeenCalledWith(capturedSessionId)
      expect(result.current.sessionWorkspace.checkingWrite).toBe(false)

      // Case 5 (R12): UNCERTAIN -> readback absent -> NEVER auto-resends a 2nd sessionId!
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      getCreationStateMock.mockClear()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Timed out waiting for host.' },
      })
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: { state: 'absent', revision: 2, catalogRevision: 7 } satisfies SessionCreationState,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(prepareCreationMock).not.toHaveBeenCalled()
      expect(result.current.sessionWorkspace.error).toBe('Timed out waiting for host.')

      // Case 6 (R05): Remote collapsed group does NOT auto-expand if user navigated away (selectionEpoch changed).
      onRemoteGroupReveal.mockClear()
      const delayedCreate = deferred<{ ok: true; value: SessionCatalogChange }>()
      createSessionMock.mockReturnValueOnce(delayedCreate.promise)
      let inFlight!: Promise<void>
      act(() => {
        inFlight = result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      act(() => {
        beginUserSelection()
      })
      await act(async () => {
        delayedCreate.resolve({
          ok: true,
          value: {
            kind: 'change',
            revision: 8,
            groupRevision: 2,
            session: makeSession('cccccccc-cccc-4ccc-8ccc-cccccccccccc', projectAId, groupAId),
          },
        })
        await inFlight
      })
      expect(onRemoteGroupReveal).not.toHaveBeenCalled()

      // Case 7 (R12): Switching host while UNCERTAIN readback is pending cancels cleanly without cross-host readback or stale error.
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      getCreationStateMock.mockClear()
      act(() => {
        result.current.sessionSettings.clearCreationState()
      })
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Lost transport.' },
      })
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: { state: 'pending', revision: 2, catalogRevision: 8 } satisfies SessionCreationState,
      })
      let hostSwitchPromise!: Promise<void>
      act(() => {
        hostSwitchPromise = result.current.sessionSettings.startSessionCreation(
          projectAId,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: remoteProject },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      act(() => {
        result.current.sessionWorkspace.retry()
      })
      await act(async () => {
        await hostSwitchPromise
      })
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(getCreationStateMock).toHaveBeenCalledTimes(1)
      expect(prepareCreationMock).not.toHaveBeenCalled()
      expect(result.current.sessionWorkspace.error).toBeUndefined()
      expect(result.current.sessionSettings.creatingProjectId).toBeUndefined()

      // Case 8 (Blocker 2): Switching host during CONFLICT pending readback (even without epoch bump) NEVER opens cross-host form or sets switched_host error!
      // Returning to remote:host-1 first reconciles Case 7's unconfirmed sessionId as absent before issuing Case 8's createSession.
      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      getCreationStateMock.mockClear()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
        },
      })
      getCreationStateMock
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'absent',
            revision: 2,
            catalogRevision: 8,
          } satisfies SessionCreationState,
        })
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'pending',
            revision: 2,
            catalogRevision: 8,
          } satisfies SessionCreationState,
        })
      let conflictHostSwitchPromise!: Promise<void>
      act(() => {
        conflictHostSwitchPromise = result.current.sessionSettings.startSessionCreation(
          projectAId,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: remoteProject },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      await act(async () => {
        await conflictHostSwitchPromise
      })
      expect(prepareCreationMock).not.toHaveBeenCalled()
      expect(result.current.sessionWorkspace.error).toBeUndefined()
      expect(result.current.sessionSettings.creatingProjectId).toBeUndefined()

      // Case 9 (Advisory 1): Remote CONFLICT fallback where prepareCreation returns defaultsSource: 'app' reconciles stale hasCustomSessionDefaults!
      // Returning to remote:host-1 first verifies Case 8's interrupted sessionId as absent, then handles Case 9's CONFLICT -> absent -> prepareCreation.
      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      createSessionMock.mockClear()
      prepareCreationMock.mockClear()
      getCreationStateMock.mockClear()
      onRemoteProjectDefaultsReset.mockClear()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
        },
      })
      getCreationStateMock
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'absent',
            revision: 2,
            catalogRevision: 8,
          } satisfies SessionCreationState,
        })
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'absent',
            revision: 2,
            catalogRevision: 8,
          } satisfies SessionCreationState,
        })
      prepareCreationMock.mockResolvedValueOnce({
        ok: true,
        value: {
          current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
          defaultsSource: 'app',
          modelCatalogs,
        },
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(onRemoteProjectDefaultsReset).toHaveBeenCalledWith('host-1', projectAId)

      // Case 10 (Round 2 Blocker): Cross-host activation updates liveActiveHostKey synchronously BEFORE React commits activeHostKey render!
      // Starting form creation on 'local' immediately after liveActiveHostKey flips (while rendered activeHostKey is still 'remote:host-1')
      // must NOT get stuck in creationLoading or misclassify as host_switched.
      const localProject = makeProject(projectBId, 'LocalBeforeRender', false)
      queryClient.setQueryData(projectCatalogQueryKeys.catalog, { projects: [localProject] })
      prepareCreationMock.mockClear()
      prepareCreationMock.mockResolvedValueOnce({
        ok: true,
        value: {
          current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
          defaultsSource: 'app',
          modelCatalogs,
        },
      })
      liveActiveHostKey = 'local'
      // Deliberately DO NOT call rerender() yet — rendered activeHostKey prop is still 'remote:host-1'!
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectBId, undefined, {
          targetHostKey: 'local',
          targetProject: localProject,
        })
      })
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectBId)
      expect(result.current.sessionSettings.creationLoading).toBe(false)
      expect(result.current.sessionSettings.creationEditorState?.defaultsSource).toBe('app')
    } finally {
      window.pact = originalPact
    }
  })

  it('R04: fallback preserves original quick-create error even if prepareCreation fails, and stale epoch never mutates a newer page', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const projectA = makeProject(projectAId, 'Alpha', true)
    const projectB = makeProject(projectBId, 'Beta', false)
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [projectA, projectB],
    })

    const createSessionMock = vi.fn<() => Promise<unknown>>()
    const prepareCreationMock = vi.fn<() => Promise<unknown>>()
    const originalPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped bridge double for R04 test.
    window.pact = {
      getSessionPage: vi.fn<() => Promise<unknown>>(),
      getSessionGroups: vi.fn<() => Promise<unknown>>(),
      createSession: createSessionMock,
      prepareSessionCreation: prepareCreationMock,
      getSessionCreationState: vi.fn<() => Promise<unknown>>(),
      onSessionCatalogChanged: () => noop,
    } as unknown as typeof window.pact

    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }

    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </LocaleProvider>
    )

    try {
      const { result } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(false, [projectA, projectB], noopMock())
          const sessionSettings = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: noopMock(),
            recordSessionOpened: noopMock(),
            setSelectedProjectId: noopMock(),
            setSelectedSessionId: noopMock(),
            setSettingsPage: noopMock(),
            setNativeAttentionOpen: noopMock(),
            onPrepareCreation: noopMock(),
            onPrepareSessionSettings: noopMock(),
          })
          return { sessionWorkspace, sessionSettings }
        },
        { wrapper },
      )

      // 1. Quick-create fails with VALIDATION, then prepareCreation ALSO fails -> original error stays preserved!
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'VALIDATION', message: 'Lead CLI is not ready on this device.' },
      })
      prepareCreationMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'INTERNAL', message: 'Catalog probe timed out.' },
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId)
      })
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectAId)
      expect(result.current.sessionWorkspace.error).toBe('Lead CLI is not ready on this device.')

      // 2. Stale epoch prepareCreation failure must NOT clear creationLoading or overwrite error on a newer page!
      const stalePrepare = deferred<unknown>()
      const freshPrepare = deferred<unknown>()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'VALIDATION', message: 'Stale error from project A.' },
      })
      prepareCreationMock
        .mockReturnValueOnce(stalePrepare.promise)
        .mockReturnValueOnce(freshPrepare.promise)

      let staleRun!: Promise<void>
      act(() => {
        staleRun = result.current.sessionSettings.startSessionCreation(projectAId)
      })
      await waitFor(() => {
        expect(result.current.sessionSettings.creatingProjectId).toBe(projectAId)
        expect(result.current.sessionSettings.creationLoading).toBe(true)
      })

      // User starts creating in Project B (new epoch, clears actionError, sets creationLoading = true):
      let freshRun!: Promise<void>
      act(() => {
        freshRun = result.current.sessionSettings.startSessionCreation(projectBId)
      })
      await waitFor(() => expect(result.current.sessionSettings.creatingProjectId).toBe(projectBId))
      expect(result.current.sessionSettings.creationLoading).toBe(true)
      expect(result.current.sessionWorkspace.error).toBeUndefined()

      // Stale epoch A's prepareCreation rejects now -> must NOT affect Project B!
      await act(async () => {
        stalePrepare.reject(new Error('Late failure from stale epoch A'))
        await staleRun
      })
      expect(result.current.sessionSettings.creatingProjectId).toBe(projectBId)
      expect(result.current.sessionSettings.creationLoading).toBe(true)
      expect(result.current.sessionWorkspace.error).toBeUndefined()

      // Finish fresh epoch B cleanly.
      await act(async () => {
        freshPrepare.resolve({
          ok: true,
          value: {
            current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
            defaultsSource: 'app',
            modelCatalogs,
          },
        })
        await freshRun
      })
      expect(result.current.sessionSettings.creationLoading).toBe(false)
      expect(result.current.sessionSettings.creationEditorState?.defaultsSource).toBe('app')

      // 3. acquireRemoteCreationAdmission release is idempotent and does not clear a newer admission.
      let admission1: ReturnType<
        typeof result.current.sessionSettings.acquireRemoteCreationAdmission
      >
      act(() => {
        admission1 = result.current.sessionSettings.acquireRemoteCreationAdmission(
          { projectId: projectAId, groupId: groupAId, hostKey: 'remote:host-1' },
          true,
        )
      })
      expect(admission1).toBeDefined()
      expect(result.current.sessionSettings.quickCreating).toEqual({
        projectId: projectAId,
        groupId: groupAId,
        hostKey: 'remote:host-1',
      })
      expect(
        result.current.sessionSettings.acquireRemoteCreationAdmission(
          { projectId: projectBId, hostKey: 'local' },
          true,
        ),
      ).toBeUndefined()
      act(() => {
        admission1!.release()
      })
      expect(result.current.sessionSettings.quickCreating).toBeUndefined()
      let admission2: ReturnType<
        typeof result.current.sessionSettings.acquireRemoteCreationAdmission
      >
      act(() => {
        admission2 = result.current.sessionSettings.acquireRemoteCreationAdmission(
          { projectId: projectBId, hostKey: 'local' },
          true,
        )
      })
      expect(admission2).toBeDefined()
      act(() => {
        admission1!.release()
      })
      expect(result.current.sessionSettings.quickCreating).toEqual({
        projectId: projectBId,
        hostKey: 'local',
      })
      act(() => {
        admission2!.release()
      })
    } finally {
      window.pact = originalPact
    }
  })

  it('R05: isolates Project + spinner, Group inline spinner, Empty CTA busy lock, and SessionCreationView group pill + bilingual loading caption', async () => {
    const restoreMedia = stubVirtualizerEnvironment()
    const originalPact = window.pact
    try {
      const projectA = makeProject(projectAId, 'Alpha', true)
      const projectB = makeProject(projectBId, 'Beta', true)
      const groupA: SessionGroup = {
        id: groupAId,
        projectId: projectAId,
        name: 'UI Polish',
        color: 'cyan',
        position: 0,
        collapsed: false,
        creationOrdinal: 1,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      }
      const groupB: SessionGroup = {
        id: groupBId,
        projectId: projectAId,
        name: 'Backend',
        color: 'blue',
        position: 1,
        collapsed: false,
        creationOrdinal: 2,
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      }
      const catalog = installNavigationPages(
        undefined,
        [
          {
            page: {
              kind: 'page',
              projectId: projectAId,
              scope: { kind: 'ungrouped' },
              groupRevision: 1,
              revision: 1,
              sessions: [],
              hasGroups: true,
            },
          },
          {
            page: {
              kind: 'page',
              projectId: projectBId,
              scope: { kind: 'ungrouped' },
              groupRevision: 0,
              revision: 1,
              sessions: [],
              hasGroups: false,
            },
          },
        ],
        {
          kind: 'groups',
          projectId: projectAId,
          revision: 1,
          groups: [groupA, groupB],
        },
      )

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
        retry: noopMock(),
        setVisibleWindows: vi.fn<SessionWorkspaceFlow['setVisibleWindows']>(),
        retainSelected: vi.fn<SessionWorkspaceFlow['retainSelected']>(),
        loadPage: vi.fn<SessionWorkspaceFlow['loadPage']>(async () => true),
        loadGroups: vi.fn<SessionWorkspaceFlow['loadGroups']>(async () => true),
        browseGroups: vi.fn<SessionWorkspaceFlow['browseGroups']>(async () => ({
          kind: 'groups',
          projectId: projectAId,
          revision: 1,
          groups: [groupA, groupB],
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
        setPinned: vi.fn<SessionWorkspaceFlow['setPinned']>(async () => undefined),
        rename: vi.fn<SessionWorkspaceFlow['rename']>(async () => true),
        archive: vi.fn<SessionWorkspaceFlow['archive']>(async () => true),
        restore: vi.fn<SessionWorkspaceFlow['restore']>(async () => undefined),
        bindWorktree: vi.fn<SessionWorkspaceFlow['bindWorktree']>(async () => undefined),
        recreateWorktree: vi.fn<SessionWorkspaceFlow['recreateWorktree']>(async () => undefined),
        setSidebarHidden: vi.fn<SessionWorkspaceFlow['setSidebarHidden']>(async () =>
          makeSession('s1', projectAId),
        ),
        loadSettings: vi.fn<SessionWorkspaceFlow['loadSettings']>(async () => undefined),
        saveSettings: vi.fn<SessionWorkspaceFlow['saveSettings']>(async () => undefined),
        savePermission: vi.fn<SessionWorkspaceFlow['savePermission']>(async () => true),
        saveSpeed: vi.fn<SessionWorkspaceFlow['saveSpeed']>(async () => true),
      }

      const renameProject = vi.fn<
        (
          id: string,
          name: string,
        ) => Promise<{ ok: true; value: { projectId: string; name: string } }>
      >(async (id, name) => ({ ok: true as const, value: { projectId: id, name } }))

      // 1. Group quick-create shows inline spinner ONLY on target group; Project + does NOT spin!
      stubLocaleBridge('en')
      const { rerender } = render(
        <LocaleProvider>
          <ProjectNavigation
            projects={[projectA, projectB]}
            sessions={[]}
            workspace={workspace}
            loading={false}
            adding={false}
            quickCreating={{ projectId: projectAId, groupId: groupAId, hostKey: 'local' }}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={noopMock()}
            onArchiveProject={noopMock()}
            onRenameProject={renameProject}
            onOpenSettings={noopMock()}
            onRetrySessions={noopMock()}
            onStartSession={noopMock()}
            onSelectSession={noopMock()}
            onArchiveSession={noopMock()}
          />
        </LocaleProvider>,
      )

      const alphaPlus = screen.getByRole('button', { name: 'New Session in Alpha' })
      expect(alphaPlus.getAttribute('data-busy')).toBeNull()
      expect(alphaPlus.hasAttribute('disabled')).toBe(true)
      const groupARow = document.querySelector(`[data-group-menu="${groupAId}"]`)
      const groupBRow = document.querySelector(`[data-group-menu="${groupBId}"]`)
      expect(groupARow?.getAttribute('data-creating')).toBe('true')
      expect(groupARow?.getAttribute('aria-busy')).toBe('true')
      expect(groupARow?.querySelector('[data-testid="group-creating-indicator"]')).not.toBeNull()
      expect(groupARow?.querySelector('output')?.textContent).toBe('Creating Session in UI Polish')
      expect(groupBRow?.getAttribute('data-creating')).toBeNull()

      // 2. Project-level quick-create forces Alpha + visible (data-creating) without bleeding to remote/Beta or groups.
      rerender(
        <LocaleProvider>
          <ProjectNavigation
            projects={[projectA, projectB]}
            sessions={[]}
            workspace={workspace}
            loading={false}
            adding={false}
            quickCreating={{ projectId: projectAId, hostKey: 'local' }}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={noopMock()}
            onArchiveProject={noopMock()}
            onRenameProject={renameProject}
            onOpenSettings={noopMock()}
            onRetrySessions={noopMock()}
            onStartSession={noopMock()}
            onSelectSession={noopMock()}
            onArchiveSession={noopMock()}
          />
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).getAttribute('data-busy'),
      ).toBe('true')
      expect(
        screen.getByRole('button', { name: 'New Session in Beta' }).getAttribute('data-busy'),
      ).toBeNull()
      expect(
        document
          .querySelector(`[data-project-menu="${projectAId}"] .pact-nav-project-header`)
          ?.getAttribute('data-creating'),
      ).toBe('true')
      expect(document.querySelector('[data-testid="group-creating-indicator"]')).toBeNull()

      // 3. Remote host quickCreating MUST NOT spin local Project A!
      rerender(
        <LocaleProvider>
          <ProjectNavigation
            projects={[projectA, projectB]}
            sessions={[]}
            workspace={workspace}
            loading={false}
            adding={false}
            quickCreating={{ projectId: projectAId, hostKey: 'remote:host-1' }}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={noopMock()}
            onArchiveProject={noopMock()}
            onRenameProject={renameProject}
            onOpenSettings={noopMock()}
            onRetrySessions={noopMock()}
            onStartSession={noopMock()}
            onSelectSession={noopMock()}
            onArchiveSession={noopMock()}
          />
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).getAttribute('data-busy'),
      ).toBeNull()

      cleanup()

      // 4. ProjectReadyState empty CTA busy lock + unlocks cleanly in en & zh-Hans.
      const onReadyCreate = noopMock()
      stubLocaleBridge('en')
      render(
        <LocaleProvider>
          <ProjectReadyState
            project={projectA}
            creating
            onCreate={onReadyCreate}
            onRetry={noopMock()}
          />
        </LocaleProvider>,
      )
      const busyCta = screen.getByRole('button', { name: 'Creating…' })
      expect(busyCta.hasAttribute('disabled')).toBe(true)
      expect(busyCta.getAttribute('aria-busy')).toBe('true')
      fireEvent.click(busyCta)
      expect(onReadyCreate).not.toHaveBeenCalled()

      cleanup()
      stubLocaleBridge('zh-Hans')
      render(
        <LocaleProvider>
          <ProjectReadyState
            project={projectA}
            creating={false}
            onCreate={onReadyCreate}
            onRetry={noopMock()}
          />
        </LocaleProvider>,
      )
      const idleCta = await screen.findByRole('button', { name: '新建会话' })
      expect(idleCta.hasAttribute('disabled')).toBe(false)
      fireEvent.click(idleCta)
      expect(onReadyCreate).toHaveBeenCalledTimes(1)

      cleanup()

      // 5. SessionCreationView displays target group pill + cold-cache loading caption in en & zh-Hans.
      stubLocaleBridge('en')
      render(
        <LocaleProvider>
          <SessionCreationView
            project={projectA}
            targetGroup={{ name: 'UI Polish', color: 'cyan' }}
            loading
            creating={false}
            error="Lead CLI is not ready."
            onCancel={noopMock()}
            onRetry={noopMock()}
            onCreate={noopMock()}
            onOpenAppDefaults={noopMock()}
          />
        </LocaleProvider>,
      )
      expect(screen.getByTestId('session-create-target-group').textContent).toContain(
        'Group: UI Polish',
      )
      expect(screen.getByText('Preparing available models…')).toBeTruthy()
      expect(screen.getByRole('alert').textContent).toContain('Lead CLI is not ready.')

      cleanup()
      stubLocaleBridge('zh-Hans')
      render(
        <LocaleProvider>
          <SessionCreationView
            project={projectA}
            targetGroup={{ name: 'UI Polish', color: 'cyan' }}
            loading
            creating={false}
            error="Lead CLI is not ready."
            onCancel={noopMock()}
            onRetry={noopMock()}
            onCreate={noopMock()}
            onOpenAppDefaults={noopMock()}
          />
        </LocaleProvider>,
      )
      await waitFor(() =>
        expect(screen.getByTestId('session-create-target-group').textContent).toContain(
          '目标分组：UI Polish',
        ),
      )
      expect(screen.getByText('正在准备可用模型…')).toBeTruthy()

      // 6. RemoteSidebarListItem isolates remote project + / remote group spinner across host keys!
      cleanup()
      stubLocaleBridge('en')
      const remoteHost = {
        hostId: 'host-1',
        name: 'Mac Studio',
        platform: 'darwin' as const,
        ed25519PublicKey: 'a'.repeat(64),
        x25519PublicKey: 'b'.repeat(64),
        pairedAt: '2026-12-08T00:00:00.000Z',
        connectionState: 'connected' as const,
      }
      const remoteProjectRow: RemoteSidebarNavRow = {
        key: `remote-project:host-1:${projectAId}`,
        kind: 'remote-project',
        host: remoteHost,
        project: projectA,
        collapsed: false,
      }
      const remoteGroupRow: RemoteSidebarNavRow = {
        key: `remote-group:host-1:${groupAId}`,
        kind: 'remote-group',
        host: remoteHost,
        project: projectA,
        group: groupA,
        collapsed: false,
        isFirst: true,
        isLast: true,
      }
      const peerDrag = {
        enabled: false,
        dropTargetKey: undefined,
        dropPlacement: undefined,
        bindDrag: () => ({
          draggable: false,
          onDragStart: noop,
          onDragOver: noop,
          onDrop: noop,
          onDragEnd: noop,
        }),
      }
      const remoteView = render(
        <LocaleProvider>
          <ul>
            <RemoteSidebarListItem
              row={remoteProjectRow}
              attributes={{ 'data-nav-index': 0, 'data-nav-key': remoteProjectRow.key }}
              remoteControl={undefined}
              selectedSessionId={undefined}
              quickCreating={{ projectId: projectAId, groupId: groupAId, hostKey: 'remote:host-1' }}
              peerDrag={peerDrag}
              onStartRemoteSession={noopMock()}
            />
            <RemoteSidebarListItem
              row={remoteGroupRow}
              attributes={{ 'data-nav-index': 1, 'data-nav-key': remoteGroupRow.key }}
              remoteControl={undefined}
              selectedSessionId={undefined}
              quickCreating={{ projectId: projectAId, groupId: groupAId, hostKey: 'remote:host-1' }}
              peerDrag={peerDrag}
              onStartRemoteSession={noopMock()}
            />
          </ul>
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).getAttribute('data-busy'),
      ).toBeNull()
      expect(document.querySelector('[data-testid="group-creating-indicator"]')).not.toBeNull()
      expect(document.querySelector('output')?.textContent).toBe('Creating Session in UI Polish')

      // Project-level quick-create on remote:host-1 sets data-creating on remote project header, while remote:host-2 does NOT!
      remoteView.rerender(
        <LocaleProvider>
          <ul>
            <RemoteSidebarListItem
              row={remoteProjectRow}
              attributes={{ 'data-nav-index': 0, 'data-nav-key': remoteProjectRow.key }}
              remoteControl={undefined}
              selectedSessionId={undefined}
              quickCreating={{ projectId: projectAId, hostKey: 'remote:host-1' }}
              peerDrag={peerDrag}
              onStartRemoteSession={noopMock()}
            />
          </ul>
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).getAttribute('data-busy'),
      ).toBe('true')
      expect(
        document.querySelector('.pact-nav-project-header')?.getAttribute('data-creating'),
      ).toBe('true')

      remoteView.rerender(
        <LocaleProvider>
          <ul>
            <RemoteSidebarListItem
              row={remoteProjectRow}
              attributes={{ 'data-nav-index': 0, 'data-nav-key': remoteProjectRow.key }}
              remoteControl={undefined}
              selectedSessionId={undefined}
              quickCreating={{ projectId: projectAId, hostKey: 'remote:host-2' }}
              peerDrag={peerDrag}
              onStartRemoteSession={noopMock()}
            />
          </ul>
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).getAttribute('data-busy'),
      ).toBeNull()
    } finally {
      window.pact = originalPact
      restoreMedia()
    }
  })

  it('Astra Finding 2: active host switch cancels pending readback without calling retry(), prevents leak to new host, and re-verifies original sessionId on return (including UNCERTAIN settled after host switch)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const remoteProject = makeProject(projectAId, 'RemoteApp', true)
    const createSessionMock = vi.fn<(input: SessionCreateInput) => Promise<unknown>>()
    const getCreationStateMock =
      vi.fn<
        (input: {
          projectId: string
          sessionId: string
          targetHostKey?: string
        }) => Promise<unknown>
      >()
    const originalPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped bridge double for Astra Finding 2 test.
    window.pact = {
      getSessionPage: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: {
          kind: 'page',
          projectId: projectAId,
          scope: { kind: 'ungrouped' },
          groupRevision: 2,
          revision: 1,
          sessions: [],
          hasGroups: true,
        },
      })),
      getSessionGroups: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { kind: 'groups', projectId: projectAId, revision: 2, groups: [] },
      })),
      createSession: createSessionMock,
      prepareSessionCreation: vi.fn<() => Promise<unknown>>(),
      getSessionCreationState: getCreationStateMock,
      onSessionCatalogChanged: () => noop,
    } as unknown as typeof window.pact

    let activeHostKey = 'remote:host-1'
    let liveActiveHostKey = activeHostKey
    const getActiveHostKey = (): string => liveActiveHostKey
    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }
    const setSelectedSessionId = vi.fn<(v: React.SetStateAction<string | undefined>) => void>()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </LocaleProvider>
    )

    try {
      const { result, rerender } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(false, [], noopMock(), undefined, {
            isRemoteActive: activeHostKey.startsWith('remote:'),
            activeHostKey,
            getActiveHostKey,
            onRemoteSessionChange: noopMock(),
            onRemoteCatalogChange: noopMock(),
            onRemoteSessionDeleted: noopMock(),
            getRemoteGroupRevision: () => 2,
          })
          const sessionSettings = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: noopMock(),
            recordSessionOpened: noopMock(),
            setSelectedProjectId: noopMock(),
            setSelectedSessionId,
            setSettingsPage: noopMock(),
            setNativeAttentionOpen: noopMock(),
            onPrepareCreation: noopMock(),
            onPrepareSessionSettings: noopMock(),
            remoteContext: {
              activeHostKey,
              getActiveHostKey,
              isRemoteActive: activeHostKey.startsWith('remote:'),
              remoteProjects: [remoteProject],
              onRemoteSessionCreated: noopMock(),
            },
          })
          return { sessionWorkspace, sessionSettings }
        },
        { wrapper },
      )

      // 1. In-flight getSessionCreationState canceled actively when activeHostKey switches WITHOUT calling retry().
      let firstSessionId = ''
      createSessionMock.mockImplementationOnce(async (input) => {
        firstSessionId = input.sessionId
        return {
          ok: false,
          error: { code: 'UNCERTAIN', message: 'Transport dropped during create.' },
        }
      })
      const pendingReadback = deferred<unknown>()
      getCreationStateMock.mockReturnValueOnce(pendingReadback.promise)

      let firstCreatePromise!: Promise<void>
      act(() => {
        firstCreatePromise = result.current.sessionSettings.startSessionCreation(
          projectAId,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: remoteProject },
        )
      })
      await waitFor(() => expect(getCreationStateMock).toHaveBeenCalledTimes(1))

      // Switch host BEFORE readback settles — do NOT call retry()!
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()

      // Stale readback now resolves with pending -> must NOT leak checkingWrite/error/write-lock onto local!
      await act(async () => {
        pendingReadback.resolve({
          ok: true,
          value: {
            state: 'pending',
            revision: 2,
            catalogRevision: 9,
          } satisfies SessionCreationState,
        })
        await firstCreatePromise
      })
      expect(result.current.sessionWorkspace.checkingWrite).toBe(false)
      expect(result.current.sessionWorkspace.creating).toBe(false)
      expect(result.current.sessionWorkspace.isWriteBusy?.()).toBe(false)
      expect(result.current.sessionWorkspace.error).toBeUndefined()

      // Switch back to remote:host-1 and start quick-create -> MUST check original firstSessionId BEFORE any new createSession!
      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      setSelectedSessionId.mockClear()
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'present',
          revision: 2,
          catalogRevision: 10,
          groupId: groupAId,
          session: makeSession(firstSessionId, projectAId, groupAId),
        } satisfies SessionCreationState,
      })

      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(getCreationStateMock).toHaveBeenCalledTimes(1)
      expect(getCreationStateMock.mock.calls[0]?.[0]).toMatchObject({
        projectId: projectAId,
        sessionId: firstSessionId,
        targetHostKey: 'remote:host-1',
      })
      expect(setSelectedSessionId).toHaveBeenCalledWith(firstSessionId)

      // 2. Host switches BEFORE createSession resolves with UNCERTAIN -> returning still verifies that sessionId first!
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      setSelectedSessionId.mockClear()
      let secondSessionId = ''
      const delayedUncertainCreate = deferred<unknown>()
      createSessionMock.mockImplementationOnce((input) => {
        secondSessionId = input.sessionId
        return delayedUncertainCreate.promise
      })

      let secondCreatePromise!: Promise<void>
      act(() => {
        secondCreatePromise = result.current.sessionSettings.startSessionCreation(
          projectAId,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: remoteProject },
        )
      })
      await waitFor(() => expect(createSessionMock).toHaveBeenCalledTimes(1))

      // Switch host BEFORE createSession returns UNCERTAIN!
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      await act(async () => {
        delayedUncertainCreate.resolve({
          ok: false,
          error: { code: 'UNCERTAIN', message: 'Timed out after host switch.' },
        })
        await secondCreatePromise
      })
      expect(result.current.sessionWorkspace.error).toBeUndefined()
      expect(result.current.sessionWorkspace.isWriteBusy?.()).toBe(false)

      // Return to remote:host-1 -> MUST check secondSessionId via getSessionCreationState first!
      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      createSessionMock.mockClear()
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'present',
          revision: 2,
          catalogRevision: 11,
          groupId: groupAId,
          session: makeSession(secondSessionId, projectAId, groupAId),
        } satisfies SessionCreationState,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectAId, groupAId, {
          targetHostKey: 'remote:host-1',
          targetProject: remoteProject,
        })
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(getCreationStateMock).toHaveBeenCalledTimes(1)
      expect(getCreationStateMock.mock.calls[0]?.[0]).toMatchObject({
        projectId: projectAId,
        sessionId: secondSessionId,
        targetHostKey: 'remote:host-1',
      })
      expect(setSelectedSessionId).toHaveBeenCalledWith(secondSessionId)
    } finally {
      window.pact = originalPact
    }
  })

  it('Astra Finding 4 & Advisory 2: busy check prevents epoch hijack during explicit create, workspace.creating disables sidebar +, cancel/openCreationForm reset creationLoading, and zh-Hans localizes defaults errors', async () => {
    const restoreMedia = stubVirtualizerEnvironment()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const projectA = makeProject(projectAId, 'Alpha', true)
    const projectB = makeProject(projectBId, 'Beta', true)
    queryClient.setQueryData(projectCatalogQueryKeys.catalog, {
      projects: [projectA, projectB],
    })

    const createSessionMock = vi.fn<(input: SessionCreateInput) => Promise<unknown>>()
    const prepareCreationMock = vi.fn<() => Promise<unknown>>()
    const originalPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped bridge double for Finding 4 & Advisory 2 test.
    window.pact = {
      getSessionPage: vi.fn<() => Promise<unknown>>(),
      getSessionGroups: vi.fn<() => Promise<unknown>>(),
      createSession: createSessionMock,
      prepareSessionCreation: prepareCreationMock,
      getSessionCreationState: vi.fn<() => Promise<unknown>>(),
      onSessionCatalogChanged: () => noop,
    } as unknown as typeof window.pact

    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }
    const setSelectedSessionId = vi.fn<(v: React.SetStateAction<string | undefined>) => void>()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </LocaleProvider>
    )

    try {
      const { result } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(false, [projectA, projectB], noopMock())
          const sessionSettings = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: noopMock(),
            recordSessionOpened: noopMock(),
            setSelectedProjectId: noopMock(),
            setSelectedSessionId,
            setSettingsPage: noopMock(),
            setNativeAttentionOpen: noopMock(),
            onPrepareCreation: noopMock(),
            onPrepareSessionSettings: noopMock(),
          })
          return { sessionWorkspace, sessionSettings }
        },
        { wrapper },
      )

      // 1. Start explicit createSession for Project A and hold it in flight.
      const createdA = makeSession('dddddddd-dddd-4ddd-8ddd-dddddddddddd', projectAId)
      const delayedCreateA = deferred<unknown>()
      createSessionMock.mockReturnValueOnce(delayedCreateA.promise)

      let createAPromise!: Promise<void>
      act(() => {
        createAPromise = result.current.sessionSettings.createSession(projectAId, customSettings)
      })
      await waitFor(() => expect(result.current.sessionWorkspace.creating).toBe(true))
      const epochAfterStartA = epochRef.current

      // Attempt to trigger Project B quick-create and remote admission while explicit create A is busy ->
      // MUST return immediately WITHOUT advancing userSelectionEpochRef!
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(projectBId)
      })
      const blockedAdmission = result.current.sessionSettings.acquireRemoteCreationAdmission(
        { projectId: projectBId, hostKey: 'remote:host-1' },
        true,
      )
      expect(blockedAdmission).toBeUndefined()
      expect(epochRef.current).toBe(epochAfterStartA)
      expect(createSessionMock).toHaveBeenCalledTimes(1)

      // Finish Project A create -> because epoch was NOT hijacked, Project A IS selected cleanly!
      await act(async () => {
        delayedCreateA.resolve({
          ok: true,
          value: {
            kind: 'change',
            revision: 3,
            groupRevision: 0,
            session: createdA,
          } satisfies SessionCatalogChange,
        })
        await createAPromise
      })
      expect(setSelectedSessionId).toHaveBeenCalledWith(createdA.id)
      expect(result.current.sessionSettings.creatingProjectId).toBeUndefined()

      // 2. Canceling a loading creation form resets creationLoading immediately to false.
      const pendingPrepare = deferred<unknown>()
      prepareCreationMock.mockReturnValueOnce(pendingPrepare.promise)
      let loadingFormPromise!: Promise<void>
      act(() => {
        loadingFormPromise = result.current.sessionSettings.startSessionCreation(
          projectBId,
          undefined,
          { forceForm: true },
        )
      })
      await waitFor(() => expect(result.current.sessionSettings.creationLoading).toBe(true))
      act(() => {
        result.current.sessionSettings.cancelSessionCreation()
      })
      expect(result.current.sessionSettings.creationLoading).toBe(false)
      expect(result.current.sessionSettings.creatingProjectId).toBeUndefined()
      await act(async () => {
        pendingPrepare.resolve({
          ok: true,
          value: {
            current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
            defaultsSource: 'app',
            modelCatalogs,
          },
        })
        await loadingFormPromise
      })
      expect(result.current.sessionSettings.creationLoading).toBe(false)

      // 3. ProjectNavigation disables Project + when workspace.creating is true (even if quickCreating is undefined).
      stubLocaleBridge('en')
      const busyWorkspace: SessionWorkspaceFlow = {
        ...result.current.sessionWorkspace,
        creating: true,
      }
      render(
        <LocaleProvider>
          <ProjectNavigation
            projects={[projectA]}
            sessions={[]}
            workspace={busyWorkspace}
            loading={false}
            adding={false}
            settingsButtonRef={createRef<HTMLButtonElement>()}
            onAddProject={noopMock()}
            onArchiveProject={noopMock()}
            onRenameProject={vi.fn<
              (
                id: string,
                name: string,
              ) => Promise<{ ok: true; value: { projectId: string; name: string } }>
            >(async (id, name) => ({ ok: true as const, value: { projectId: id, name } }))}
            onOpenSettings={noopMock()}
            onRetrySessions={noopMock()}
            onStartSession={noopMock()}
            onSelectSession={noopMock()}
            onArchiveSession={noopMock()}
          />
        </LocaleProvider>,
      )
      expect(
        screen.getByRole('button', { name: 'New Session in Alpha' }).hasAttribute('disabled'),
      ).toBe(true)
      cleanup()

      // 4. Advisory 2: zh-Hans localizes both project defaults errors via messageKey and remote message-only fallback.
      stubLocaleBridge('zh-Hans')
      const i18nHook = renderHook(() => useI18n(), { wrapper })
      await waitFor(() => expect(i18nHook.result.current.locale).toBe('zh-Hans'))
      const { t, tKey } = i18nHook.result.current

      const inactiveByKey = localizeAppError(
        {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
          messageKey: 'session_create.error.project_defaults_inactive',
        },
        tKey,
        t,
      )
      const inactiveRemoteFallback = localizeAppError(
        {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
        },
        tKey,
        t,
      )
      expect(inactiveByKey).toBe(t('session_create.error.project_defaults_inactive'))
      expect(inactiveRemoteFallback).toBe(t('session_create.error.project_defaults_inactive'))
      expect(inactiveByKey).not.toBe('Project custom session defaults are no longer active.')

      const validationByKey = localizeAppError(
        {
          code: 'INTERNAL',
          message: 'Project session defaults could not be validated.',
          messageKey: 'session_create.error.project_defaults_validation_failed',
        },
        tKey,
        t,
      )
      const validationRemoteFallback = localizeAppError(
        {
          code: 'INTERNAL',
          message: 'Project session defaults could not be validated.',
        },
        tKey,
        t,
      )
      expect(validationByKey).toBe(t('session_create.error.project_defaults_validation_failed'))
      expect(validationRemoteFallback).toBe(
        t('session_create.error.project_defaults_validation_failed'),
      )
      expect(validationByKey).not.toBe('Project session defaults could not be validated.')
    } finally {
      window.pact = originalPact
      restoreMedia()
    }
  })

  it('Astra Round 2 Findings 1 & 2: separates prior unconfirmed recovery from different creation intent, blocks stale absent auto-create after cancel, syncs recovered saveAsProjectDefaults, and preserves all 8 unconfirmed slots under capacity', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const remoteProjects: Project[] = Array.from({ length: 9 }, (_, index) =>
      makeProject(
        `11111111-1111-4111-8111-00000000000${index + 1}`,
        `RemoteProj-${index + 1}`,
        true,
      ),
    )
    const primaryProject = remoteProjects[0]!
    const createSessionMock = vi.fn<(input: SessionCreateInput) => Promise<unknown>>()
    const prepareCreationMock = vi.fn<() => Promise<unknown>>(async () => ({
      ok: true,
      value: {
        current: { settings: customSettings, updatedAt: '2026-12-08T01:00:00.000Z' },
        defaultsSource: 'project',
        modelCatalogs,
      },
    }))
    const getCreationStateMock =
      vi.fn<
        (input: {
          projectId: string
          sessionId: string
          targetHostKey?: string
        }) => Promise<unknown>
      >()
    const onRemoteCatalogChange =
      vi.fn<
        (
          change: SessionCatalogChange,
          targetHostId?: string,
          options?: { readonly allowInsert?: boolean | undefined },
        ) => void
      >()
    const onRemoteProjectDefaultsSaved = vi.fn<(hostId: string, projectId: string) => void>()

    const originalPact = window.pact
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Scoped bridge double for Astra Round 2 test.
    window.pact = {
      getSessionPage: vi.fn<() => Promise<unknown>>(),
      getSessionGroups: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { kind: 'groups', projectId: primaryProject.id, revision: 2, groups: [] },
      })),
      createSession: createSessionMock,
      prepareSessionCreation: prepareCreationMock,
      getSessionCreationState: getCreationStateMock,
      onSessionCatalogChanged: () => noop,
    } as unknown as typeof window.pact

    let activeHostKey = 'remote:host-1'
    let liveActiveHostKey = activeHostKey
    const getActiveHostKey = (): string => liveActiveHostKey
    let epoch = 0
    const epochRef = { current: 0 }
    const beginUserSelection = (): number => {
      epoch += 1
      epochRef.current = epoch
      return epoch
    }
    const setSelectedSessionId = vi.fn<(v: React.SetStateAction<string | undefined>) => void>()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <LocaleProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </LocaleProvider>
    )

    try {
      const { result, rerender } = renderHook(
        () => {
          const sessionWorkspace = useSessionWorkspace(false, [], noopMock(), undefined, {
            isRemoteActive: activeHostKey.startsWith('remote:'),
            activeHostKey,
            getActiveHostKey,
            onRemoteSessionChange: noopMock(),
            onRemoteCatalogChange,
            onRemoteSessionDeleted: noopMock(),
            onRemoteProjectDefaultsSaved,
            getRemoteGroupRevision: () => 2,
          })
          const sessionSettings = useSessionSettingsFlow({
            sessionWorkspace,
            userSelectionEpochRef: epochRef,
            beginUserSelection,
            requestSessionLocation: noopMock(),
            recordSessionOpened: noopMock(),
            setSelectedProjectId: noopMock(),
            setSelectedSessionId,
            setSettingsPage: noopMock(),
            setNativeAttentionOpen: noopMock(),
            onPrepareCreation: noopMock(),
            onPrepareSessionSettings: noopMock(),
            remoteContext: {
              activeHostKey,
              getActiveHostKey,
              isRemoteActive: activeHostKey.startsWith('remote:'),
              remoteProjects,
              onRemoteSessionCreated: noopMock(),
            },
          })
          return { sessionWorkspace, sessionSettings }
        },
        { wrapper },
      )

      // 1a. G1 quick-create UNCERTAIN + host switch -> return & quick-create in G2 ->
      // recovers G1 into sidebar, MUST NOT select G1 as G2's result, shows localized notice, zero duplicate createSession!
      let g1SessionId = ''
      createSessionMock.mockImplementationOnce(async (input) => {
        g1SessionId = input.sessionId
        return { ok: false, error: { code: 'UNCERTAIN', message: 'Lost reply in G1.' } }
      })
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: { state: 'pending', revision: 2, catalogRevision: 3 } satisfies SessionCreationState,
      })
      let g1Promise!: Promise<void>
      act(() => {
        g1Promise = result.current.sessionSettings.startSessionCreation(
          primaryProject.id,
          groupAId,
          { targetHostKey: 'remote:host-1', targetProject: primaryProject },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      await act(async () => {
        await g1Promise
      })

      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      setSelectedSessionId.mockClear()
      onRemoteCatalogChange.mockClear()
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'present',
          revision: 2,
          catalogRevision: 4,
          groupId: groupAId,
          session: makeSession(g1SessionId, primaryProject.id, groupAId),
        } satisfies SessionCreationState,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(primaryProject.id, groupBId, {
          targetHostKey: 'remote:host-1',
          targetProject: primaryProject,
        })
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(onRemoteCatalogChange).toHaveBeenCalledTimes(1)
      expect(setSelectedSessionId).not.toHaveBeenCalledWith(g1SessionId)
      expect(result.current.sessionWorkspace.error).toContain('previous unconfirmed Session')

      // 1b. Prior explicit create with saveAsProjectDefaults: true becomes UNCERTAIN + host switch ->
      // return, open custom form with different permission & isolated Worktree, submit ->
      // recovers old session, syncs onRemoteProjectDefaultsSaved, keeps custom form open with notice!
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      setSelectedSessionId.mockClear()
      onRemoteProjectDefaultsSaved.mockClear()
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(primaryProject.id, undefined, {
          forceForm: true,
          targetHostKey: 'remote:host-1',
          targetProject: primaryProject,
        })
      })
      let priorDefaultsSessionId = ''
      createSessionMock.mockImplementationOnce(async (input) => {
        priorDefaultsSessionId = input.sessionId
        return { ok: false, error: { code: 'UNCERTAIN', message: 'Dropped during form save.' } }
      })
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: { state: 'pending', revision: 2, catalogRevision: 5 } satisfies SessionCreationState,
      })
      let priorFormPromise!: Promise<void>
      act(() => {
        priorFormPromise = result.current.sessionSettings.createSession(
          primaryProject.id,
          customSettings,
          undefined,
          { saveAsProjectDefaults: true, targetHostKey: 'remote:host-1' },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      await act(async () => {
        await priorFormPromise
      })

      // Return and open Custom Form with Full permission + new worktree + saveAsProjectDefaults
      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(primaryProject.id, undefined, {
          forceForm: true,
          targetHostKey: 'remote:host-1',
          targetProject: primaryProject,
        })
      })
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      setSelectedSessionId.mockClear()
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'present',
          revision: 2,
          catalogRevision: 6,
          groupId: null,
          session: makeSession(priorDefaultsSessionId, primaryProject.id),
        } satisfies SessionCreationState,
      })
      await act(async () => {
        await result.current.sessionSettings.createSession(
          primaryProject.id,
          { ...customSettings, permissionMode: 'full' },
          { mode: 'new', baseRef: 'HEAD' },
          {
            confirmedFullAccess: true,
            saveAsProjectDefaults: true,
            targetHostKey: 'remote:host-1',
          },
        )
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(onRemoteProjectDefaultsSaved).toHaveBeenCalledWith('host-1', primaryProject.id)
      expect(result.current.sessionSettings.creatingProjectId).toBe(primaryProject.id)
      expect(setSelectedSessionId).not.toHaveBeenCalledWith(priorDefaultsSessionId)
      expect(result.current.sessionWorkspace.error).toContain('previous unconfirmed Session')

      // 1c. Reverse path: old record pending during explicit submit -> user cancels form ->
      // manual retry() returns absent -> ZERO new createSession RPC!
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      createSessionMock.mockResolvedValueOnce({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Pending before cancel.' },
      })
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: { state: 'pending', revision: 2, catalogRevision: 7 } satisfies SessionCreationState,
      })
      let seedPending!: Promise<void>
      act(() => {
        seedPending = result.current.sessionSettings.createSession(
          primaryProject.id,
          customSettings,
          undefined,
          { targetHostKey: 'remote:host-1' },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      activeHostKey = 'local'
      liveActiveHostKey = 'local'
      rerender()
      await act(async () => {
        await seedPending
      })

      activeHostKey = 'remote:host-1'
      liveActiveHostKey = 'remote:host-1'
      rerender()
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(primaryProject.id, undefined, {
          forceForm: true,
          targetHostKey: 'remote:host-1',
          targetProject: primaryProject,
        })
      })
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      getCreationStateMock
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'pending',
            revision: 2,
            catalogRevision: 7,
          } satisfies SessionCreationState,
        })
        .mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'absent',
            revision: 2,
            catalogRevision: 7,
          } satisfies SessionCreationState,
        })
      let canceledSubmit!: Promise<void>
      act(() => {
        canceledSubmit = result.current.sessionSettings.createSession(
          primaryProject.id,
          customSettings,
          undefined,
          { targetHostKey: 'remote:host-1' },
        )
      })
      await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
      // Cancel form while readback is pending, THEN check saved state -> absent!
      act(() => {
        result.current.sessionSettings.cancelSessionCreation()
      })
      act(() => {
        result.current.sessionWorkspace.retry()
      })
      await act(async () => {
        await canceledSubmit
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(result.current.sessionWorkspace.checkingWrite).toBe(false)
      expect(result.current.sessionWorkspace.error).toBeUndefined()

      // 2. Capacity bound (8 unconfirmed records): 9th project MUST fail BEFORE createSession without evicting any of the 8;
      // confirming 1st project releases capacity so 9th project succeeds!
      const recordedSessionIds: string[] = []
      for (let i = 0; i < 8; i += 1) {
        const proj = remoteProjects[i]!
        createSessionMock.mockImplementationOnce(async (input) => {
          recordedSessionIds.push(input.sessionId)
          return { ok: false, error: { code: 'UNCERTAIN', message: `Drop ${i}` } }
        })
        getCreationStateMock.mockResolvedValueOnce({
          ok: true,
          value: {
            state: 'pending',
            revision: 2,
            catalogRevision: 10 + i,
          } satisfies SessionCreationState,
        })
        let p!: Promise<void>
        act(() => {
          p = result.current.sessionSettings.startSessionCreation(proj.id, undefined, {
            targetHostKey: 'remote:host-1',
            targetProject: proj,
          })
        })
        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential fill of 8 unconfirmed slots.
        await waitFor(() => expect(result.current.sessionWorkspace.checkingWrite).toBe(true))
        activeHostKey = 'local'
        liveActiveHostKey = 'local'
        rerender()
        // oxlint-disable-next-line eslint/no-await-in-loop -- Settle canceled readback before next project.
        await act(async () => {
          await p
        })
        activeHostKey = 'remote:host-1'
        liveActiveHostKey = 'remote:host-1'
        rerender()
      }
      expect(recordedSessionIds).toHaveLength(8)

      // 9th project must be rejected BEFORE sending createSession!
      const ninthProject = remoteProjects[8]!
      createSessionMock.mockClear()
      getCreationStateMock.mockClear()
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(ninthProject.id, undefined, {
          targetHostKey: 'remote:host-1',
          targetProject: ninthProject,
        })
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(result.current.sessionWorkspace.error).toContain('Too many unconfirmed')

      // Confirm 1st project (proving slot 0 was NOT evicted!) -> present -> releases 1 slot!
      getCreationStateMock.mockResolvedValueOnce({
        ok: true,
        value: {
          state: 'present',
          revision: 2,
          catalogRevision: 20,
          groupId: null,
          session: makeSession(recordedSessionIds[0]!, primaryProject.id),
        } satisfies SessionCreationState,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(primaryProject.id, undefined, {
          targetHostKey: 'remote:host-1',
          targetProject: primaryProject,
        })
      })
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(getCreationStateMock.mock.calls[0]?.[0]).toMatchObject({
        projectId: primaryProject.id,
        sessionId: recordedSessionIds[0],
      })

      // Now 9th project succeeds cleanly!
      const ninthSession = makeSession('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', ninthProject.id)
      createSessionMock.mockResolvedValueOnce({
        ok: true,
        value: {
          kind: 'change',
          revision: 21,
          groupRevision: 0,
          session: ninthSession,
        } satisfies SessionCatalogChange,
      })
      await act(async () => {
        await result.current.sessionSettings.startSessionCreation(ninthProject.id, undefined, {
          targetHostKey: 'remote:host-1',
          targetProject: ninthProject,
        })
      })
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(setSelectedSessionId).toHaveBeenCalledWith(ninthSession.id)
    } finally {
      window.pact = originalPact
    }
  })
})
