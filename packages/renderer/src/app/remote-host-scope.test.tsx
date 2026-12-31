// @vitest-environment jsdom
import type { ReactNode } from 'react'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  DesktopBridge,
  RemoteControlStatus,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RuntimePreparation,
} from '@pact/contracts'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import {
  appearanceQueryKeys,
  conversationQueryKeys,
  createRendererQueryClient,
  defaultSessionSettingsQueryKeys,
  foundationQueryKeys,
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
} from '../query-client'
import {
  clearRendererHostCaches,
  clearTransientHostSwitchCaches,
  evictHostConversationQueries,
} from './remote-host-scope'
import { useRemoteControl } from './useRemoteControl'
import { useRuntimePreparationFlow } from './useSessionSettingsFlow'

const timestamp = '2026-12-11T06:00:00.000Z'

function makePreparation(firstUse = false): RuntimePreparation {
  return {
    firstUse,
    agents: [
      { agentId: 'claude', state: 'ready', checkedAt: timestamp },
      { agentId: 'codex', state: 'ready', checkedAt: timestamp },
      { agentId: 'agy', state: 'ready', checkedAt: timestamp },
    ],
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('remote host cache isolation and zero-flash switching', () => {
  it('preserves local sidebar, appearance, default session settings, appInfo, and exact local runtimePreparation while purging remote and host-bound queries', () => {
    const queryClient = createRendererQueryClient()
    const localPrep = makePreparation(false)
    const remotePrep = makePreparation(false)
    const appInfo = {
      name: 'Pact',
      version: '0.4.0',
      platform: 'darwin',
      arch: 'arm64',
      packaged: false,
    }
    const appearance = {
      requested: {
        theme: 'dark',
        windowMaterial: 'translucent',
        materialOpacity: 72,
        textSize: 'large',
        conversationWidth: 'wide',
        revision: 2,
      },
      effective: { theme: 'dark', windowMaterial: 'translucent', revision: 2 },
      projectionVersion: 2,
    }
    const defaultEditor = { current: { updatedAt: timestamp } }

    queryClient.setQueryData(projectCatalogQueryKeys.catalog, { projects: [] })
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, { sessions: [] })
    queryClient.setQueryData(appearanceQueryKeys.settings, appearance)
    queryClient.setQueryData(defaultSessionSettingsQueryKeys.editor, defaultEditor)
    queryClient.setQueryData(foundationQueryKeys.appInfo, appInfo)
    queryClient.setQueryData(foundationQueryKeys.runtimePreparation, localPrep)
    queryClient.setQueryData(
      [...foundationQueryKeys.runtimePreparation, 'remote:host-1'],
      remotePrep,
    )
    queryClient.setQueryData(conversationQueryKeys.session('sess-1'), { messages: [] })

    clearRendererHostCaches(queryClient)

    expect(queryClient.getQueryData(projectCatalogQueryKeys.catalog)).toEqual({ projects: [] })
    expect(queryClient.getQueryData(sessionWorkspaceQueryKeys.catalog)).toEqual({ sessions: [] })
    expect(queryClient.getQueryData(appearanceQueryKeys.settings)).toEqual(appearance)
    expect(queryClient.getQueryData(defaultSessionSettingsQueryKeys.editor)).toEqual(defaultEditor)
    expect(queryClient.getQueryData(foundationQueryKeys.appInfo)).toEqual(appInfo)
    expect(queryClient.getQueryData(foundationQueryKeys.runtimePreparation)).toEqual(localPrep)
    expect(
      queryClient.getQueryData([...foundationQueryKeys.runtimePreparation, 'remote:host-1']),
    ).toBeUndefined()
    expect(queryClient.getQueryData(conversationQueryKeys.session('sess-1'))).toBeUndefined()
  })

  it('keeps workspaceBootstrapped true while switching between local and remote hosts even while remote runtime preparation is pending', async () => {
    const queryClient = createRendererQueryClient()
    let resolveRemotePrep: ((value: { ok: true; value: RuntimePreparation }) => void) | undefined
    const getRuntimePreparation = vi
      .fn<DesktopBridge['getRuntimePreparation']>()
      .mockResolvedValueOnce({ ok: true, value: makePreparation(false) })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRemotePrep = resolve
          }),
      )

    vi.stubGlobal('pact', {
      getAppInfo: vi.fn<DesktopBridge['getAppInfo']>(async () => ({
        ok: true,
        value: {
          name: 'Pact',
          version: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          packaged: false,
        },
      })),
      getRuntimePreparation,
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result, rerender } = renderHook(
      ({ activeHostKey }: { activeHostKey: string }) =>
        useRuntimePreparationFlow({
          settingsPage: null,
          activeHostKey,
        }),
      {
        initialProps: { activeHostKey: 'local' },
        wrapper,
      },
    )

    await waitFor(() => expect(result.current.workspaceBootstrapped).toBe(true))

    // Switch to remote host and clear host caches: local bootstrap stays latched without flashing.
    act(() => {
      clearRendererHostCaches(queryClient)
    })
    rerender({ activeHostKey: 'remote:host-1' })

    expect(result.current.workspaceBootstrapped).toBe(true)
    expect(result.current.preparation).toBeUndefined()

    // Resolve remote runtime preparation, then switch back to local host with cached preparation immediately available.
    await act(async () => {
      resolveRemotePrep?.({ ok: true, value: makePreparation(false) })
    })
    await waitFor(() => expect(result.current.preparation).toBeDefined())

    act(() => {
      clearRendererHostCaches(queryClient)
    })
    rerender({ activeHostKey: 'local' })
    expect(result.current.workspaceBootstrapped).toBe(true)
    expect(result.current.preparation?.firstUse).toBe(false)
  })

  it('R4-2B-6: invalidates active remote runtimePreparation query when remote host pushes readiness invalidation', async () => {
    const queryClient = createRendererQueryClient()
    let invalidatedCb: ((event: { agentId?: 'claude' | 'codex' | 'agy' }) => void) | undefined
    const getRuntimePreparation = vi
      .fn<DesktopBridge['getRuntimePreparation']>()
      .mockResolvedValueOnce({ ok: true, value: makePreparation(false) })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          firstUse: false,
          agents: [
            { agentId: 'claude', state: 'authentication_required', checkedAt: timestamp },
            { agentId: 'codex', state: 'ready', checkedAt: timestamp },
            { agentId: 'agy', state: 'ready', checkedAt: timestamp },
          ],
        },
      })

    vi.stubGlobal('pact', {
      getAppInfo: vi.fn<DesktopBridge['getAppInfo']>(async () => ({
        ok: true,
        value: {
          name: 'Pact',
          version: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          packaged: false,
        },
      })),
      getRuntimePreparation,
      onRuntimePreparationInvalidated: vi.fn<
        NonNullable<DesktopBridge['onRuntimePreparationInvalidated']>
      >((cb) => {
        invalidatedCb = cb
        return () => {
          invalidatedCb = undefined
        }
      }),
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(
      () =>
        useRuntimePreparationFlow({
          settingsPage: null,
          activeHostKey: 'remote:host-1',
        }),
      { wrapper },
    )

    await waitFor(() =>
      expect(result.current.preparation?.agents.find((a) => a.agentId === 'claude')?.state).toBe(
        'ready',
      ),
    )
    expect(invalidatedCb).toBeDefined()

    act(() => {
      invalidatedCb?.({ agentId: 'claude' })
    })

    await waitFor(() =>
      expect(result.current.preparation?.agents.find((a) => a.agentId === 'claude')?.state).toBe(
        'authentication_required',
      ),
    )
    expect(getRuntimePreparation).toHaveBeenCalledTimes(2)
  })

  it('R5-2B-7: gates readiness reads until hostResolved is true and tags reads with expectedHostKey', async () => {
    const queryClient = createRendererQueryClient()
    const getRuntimePreparation = vi
      .fn<DesktopBridge['getRuntimePreparation']>()
      .mockResolvedValue({ ok: true, value: makePreparation(false) })
    vi.stubGlobal('pact', {
      getAppInfo: vi.fn<DesktopBridge['getAppInfo']>(async () => ({
        ok: true,
        value: {
          name: 'Pact',
          version: '0.4.0',
          platform: 'darwin',
          arch: 'arm64',
          packaged: false,
        },
      })),
      getRuntimePreparation,
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result, rerender } = renderHook(
      ({ hostKey, resolved }: { hostKey: string; resolved: boolean }) =>
        useRuntimePreparationFlow({
          settingsPage: null,
          activeHostKey: hostKey,
          hostResolved: resolved,
        }),
      { initialProps: { hostKey: 'local', resolved: false }, wrapper },
    )

    expect(result.current.loading).toBe(true)
    expect(getRuntimePreparation).not.toHaveBeenCalled()
    expect(queryClient.getQueryData(foundationQueryKeys.runtimePreparation)).toBeUndefined()

    // Initial remote control status resolves directly to remote:host-B.
    rerender({ hostKey: 'remote:host-B', resolved: true })
    await waitFor(() => expect(getRuntimePreparation).toHaveBeenCalledTimes(1))
    expect(getRuntimePreparation).toHaveBeenCalledWith({ expectedHostKey: 'remote:host-B' })
    expect(queryClient.getQueryData(foundationQueryKeys.runtimePreparation)).toBeUndefined()
  })

  it('clears Working status in remoteCatalog on live session-patch, patchRemoteSession, and catalog-push while isolating foreign hosts and side chats', async () => {
    const queryClient = createRendererQueryClient()
    const hostId = 'host-workstation-win'
    const projectId = '11111111-1111-4111-8111-111111111111'
    const sessionId = '22222222-2222-4222-8222-222222222222'
    const sideChatId = '33333333-3333-4333-8333-333333333333'
    const secondSessionId = '44444444-4444-4444-8444-444444444444'

    const makeRemoteSession = (
      id: string,
      overrides: Partial<CollaborationSession> = {},
    ): CollaborationSession => ({
      id,
      projectId,
      parentSessionId: null,
      title: 'Remote handoff session',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'agent_working', agentId: 'claude', attemptCount: 1 },
      hasUnread: false,
      settings: {
        lead: {
          agentId: 'claude',
          model: 'claude-opus-4-5',
          effort: 'high',
          permissionMode: 'full',
          speed: 'native',
          capability: 'write',
        },
        roles: [{ ...defaultBuiltInAdvisorRole('codex'), definitionRevision: 1 }],
      },
      settingsRevision: 1,
      createdAt: timestamp,
      updatedAt: '2026-12-12T06:00:00.000Z',
      ...overrides,
    })

    const initialCatalog: RemoteHostCatalogSnapshot = {
      hostId,
      hostName: 'Workstation-Win',
      hostPlatform: 'win32',
      connectionState: 'connected',
      projects: [
        {
          id: projectId,
          name: 'web-portal',
          directoryPath: 'C:\\repo\\web-portal',
          kind: 'git',
          createdAt: timestamp,
        },
      ],
      sessions: [makeRemoteSession(sessionId)],
    }

    const status: RemoteControlStatus = {
      relayConfigured: true,
      relayUrl: 'wss://relay.example.com/v1',
      hasRelayToken: true,
      relayConnected: true,
      hostEnabled: false,
      hostPlatform: 'darwin',
      authorizedClients: [],
      addedHosts: [
        {
          hostId,
          name: 'Workstation-Win',
          platform: 'win32',
          ed25519PublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          x25519PublicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
          pairedAt: timestamp,
          connectionState: 'connected',
        },
      ],
      activeHost: {
        hostKey: `remote:${hostId}`,
        kind: 'remote',
        hostId,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
    }

    let catalogEventCb: ((event: RemoteHostCatalogEvent) => void) | undefined
    vi.stubGlobal('pact', {
      getRemoteControlStatus: vi.fn<NonNullable<DesktopBridge['getRemoteControlStatus']>>(
        async () => ({ ok: true, value: status }),
      ),
      onRemoteControlChanged: vi.fn<NonNullable<DesktopBridge['onRemoteControlChanged']>>(
        () => () => undefined,
      ),
      onRemoteHostCatalogChanged: vi.fn<NonNullable<DesktopBridge['onRemoteHostCatalogChanged']>>(
        (cb) => {
          catalogEventCb = cb
          return () => {
            catalogEventCb = undefined
          }
        },
      ),
      readRemoteHostCatalog: vi.fn<NonNullable<DesktopBridge['readRemoteHostCatalog']>>(
        async () => ({ ok: true, value: initialCatalog }),
      ),
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useRemoteControl(), { wrapper })
    await waitFor(() => expect(result.current.hostResolved).toBe(true))

    await act(async () => {
      await result.current.refreshRemoteHostCatalog(hostId)
    })
    expect(result.current.remoteCatalog?.sessions[0]?.activity.state).toBe('agent_working')

    // Foreign host patch must be ignored.
    act(() => {
      catalogEventCb?.({
        kind: 'session-patch',
        hostId: 'foreign-host',
        session: {
          id: sessionId,
          title: 'Foreign',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          updatedAt: '2026-12-12T06:00:05.000Z',
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions[0]?.activity.state).toBe('agent_working')

    // Matching host session-patch clears Working -> idle immediately.
    act(() => {
      catalogEventCb?.({
        kind: 'session-patch',
        hostId,
        session: {
          id: sessionId,
          title: 'Remote handoff session',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: true,
          updatedAt: '2026-12-12T06:00:05.000Z',
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions[0]?.activity.state).toBe('idle')
    expect(result.current.remoteCatalog?.sessions[0]?.hasUnread).toBe(true)

    // Stale older updatedAt patch must NOT revert idle back to agent_working.
    act(() => {
      result.current.patchRemoteSession(hostId, {
        id: sessionId,
        title: 'Remote handoff session',
        titleSource: 'user',
        status: 'idle',
        activity: { state: 'agent_working', agentId: 'claude', attemptCount: 1 },
        hasUnread: false,
        updatedAt: '2026-12-12T06:00:01.000Z',
      })
    })
    expect(result.current.remoteCatalog?.sessions[0]?.activity.state).toBe('idle')

    // Side-chat session-change push must NOT leak into top-level sidebar sessions,
    // while main-session change & deletion keep remoteCatalog live.
    act(() => {
      catalogEventCb?.({
        kind: 'catalog-push',
        hostId,
        event: {
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 2,
            session: makeRemoteSession(sideChatId, { parentSessionId: sessionId }),
          },
        },
      })
      catalogEventCb?.({
        kind: 'catalog-push',
        hostId,
        event: {
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 3,
            session: makeRemoteSession(secondSessionId, {
              title: 'Created remotely',
              status: 'idle',
              activity: { state: 'idle' },
              updatedAt: '2026-12-12T06:00:06.000Z',
            }),
          },
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions.map((s) => s.id)).toEqual([
      secondSessionId,
      sessionId,
    ])

    act(() => {
      catalogEventCb?.({
        kind: 'catalog-push',
        hostId,
        event: {
          kind: 'session-deleted',
          sessionId: secondSessionId,
          projectId,
          revision: 4,
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions.map((s) => s.id)).toEqual([sessionId])

    // Archive removes session and records tombstone; subsequent restore push (`created: true`) clears tombstone and re-inserts it.
    act(() => {
      catalogEventCb?.({
        kind: 'catalog-push',
        hostId,
        event: {
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 5,
            session: makeRemoteSession(sessionId, {
              status: 'archived',
              archivedAt: '2026-12-12T06:01:00.000Z',
              updatedAt: '2026-12-12T06:01:00.000Z',
            }),
          },
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions.map((s) => s.id)).toEqual([])

    act(() => {
      catalogEventCb?.({
        kind: 'catalog-push',
        hostId,
        event: {
          kind: 'session-change',
          created: true,
          change: {
            kind: 'change',
            revision: 6,
            session: makeRemoteSession(sessionId, {
              status: 'idle',
              updatedAt: '2026-12-12T06:01:05.000Z',
            }),
          },
        },
      })
    })
    expect(result.current.remoteCatalog?.sessions.map((s) => s.id)).toEqual([sessionId])
  })

  it('R12: refreshes remoteCatalog once when a warm-standby host recovers from reconnecting or offline to connected without double-fetching initial expand', async () => {
    const queryClient = createRendererQueryClient()
    const hostId = 'b'.repeat(32)
    const projectId = '33333333-3333-4333-8333-333333333333'
    const sessionId = '44444444-4444-4444-8444-444444444444'
    let statusCb: ((status: RemoteControlStatus) => void) | undefined

    const makeStatus = (
      connectionState: 'connected' | 'reconnecting' | 'offline' | 'disconnected',
    ): RemoteControlStatus => ({
      relayConfigured: true,
      relayUrl: 'wss://relay.example.com/v1',
      hasRelayToken: false,
      relayConnected: true,
      hostEnabled: false,
      terminalAccess: 'readonly',
      hostDeviceId: 'a'.repeat(32),
      hostDeviceName: 'MacBook',
      hostPlatform: 'darwin',
      authorizedClients: [],
      addedHosts: [
        {
          hostId,
          name: 'Workstation-Win',
          platform: 'win32',
          ed25519PublicKey: 'A'.repeat(43),
          x25519PublicKey: 'B'.repeat(43),
          pairedAt: timestamp,
          connectionState,
        },
      ],
      activeHost: {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      sidebarPeerOrder: [],
    })

    const snapshot: RemoteHostCatalogSnapshot = {
      hostId,
      hostName: 'Workstation-Win',
      hostPlatform: 'win32',
      connectionState: 'connected',
      projects: [
        {
          id: projectId,
          name: 'RemoteRepo',
          directoryPath: 'C:\\Work\\RemoteRepo',
          kind: 'git',
          createdAt: timestamp,
        },
      ],
      sessions: [
        {
          id: sessionId,
          projectId,
          title: 'Standby Session',
          titleSource: 'user',
          status: 'idle',
          activity: { state: 'idle' },
          hasUnread: false,
          createdAt: timestamp,
          updatedAt: timestamp,
          settingsRevision: 1,
          settings: {
            lead: { agentId: 'claude', model: null, effort: null },
            roles: [
              {
                ...defaultBuiltInAdvisorRole('codex'),
                definitionRevision: 1,
              },
            ],
          },
        },
      ],
    }

    const readRemoteHostCatalog = vi.fn<NonNullable<DesktopBridge['readRemoteHostCatalog']>>(
      async () => ({ ok: true, value: snapshot }),
    )
    vi.stubGlobal('pact', {
      getRemoteControlStatus: vi.fn<NonNullable<DesktopBridge['getRemoteControlStatus']>>(
        async () => ({ ok: true, value: makeStatus('disconnected') }),
      ),
      onRemoteControlChanged: vi.fn<NonNullable<DesktopBridge['onRemoteControlChanged']>>((cb) => {
        statusCb = cb
        return () => {
          statusCb = undefined
        }
      }),
      onRemoteHostCatalogChanged: vi.fn<NonNullable<DesktopBridge['onRemoteHostCatalogChanged']>>(
        () => () => undefined,
      ),
      readRemoteHostCatalog,
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useRemoteControl(), { wrapper })
    await waitFor(() => expect(result.current.hostResolved).toBe(true))

    // Expanding triggers initial load; disconnected -> connected must NOT trigger a duplicate fetch.
    await act(async () => {
      await result.current.toggleRemoteHost(hostId)
    })
    expect(readRemoteHostCatalog).toHaveBeenCalledTimes(1)

    act(() => {
      statusCb?.(makeStatus('connected'))
    })
    expect(readRemoteHostCatalog).toHaveBeenCalledTimes(1)

    // Warm standby WAN drop (connected -> reconnecting -> connected) refreshes catalog once.
    act(() => {
      statusCb?.(makeStatus('reconnecting'))
    })
    act(() => {
      statusCb?.(makeStatus('connected'))
    })
    await waitFor(() => expect(readRemoteHostCatalog).toHaveBeenCalledTimes(2))

    // Offline recovery (offline -> connected) also refreshes catalog once.
    act(() => {
      statusCb?.(makeStatus('offline'))
    })
    act(() => {
      statusCb?.(makeStatus('connected'))
    })
    await waitFor(() => expect(readRemoteHostCatalog).toHaveBeenCalledTimes(3))
  })

  it('R03/R08: clearTransientHostSwitchCaches preserves host-keyed conversation queries across switches while evictHostConversationQueries removes only the target host', () => {
    const queryClient = createRendererQueryClient()
    const sharedSessionId = '55555555-5555-4555-8555-555555555555'

    queryClient.setQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-a'), {
      host: 'A',
    })
    queryClient.setQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-b'), {
      host: 'B',
    })
    queryClient.setQueryData(['workspace-changes', sharedSessionId], { dirty: true })

    clearTransientHostSwitchCaches(queryClient)

    // Both host-keyed conversation queries remain warm and isolated; transient workspace-changes was cleared.
    expect(
      queryClient.getQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-a')),
    ).toEqual({ host: 'A' })
    expect(
      queryClient.getQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-b')),
    ).toEqual({ host: 'B' })
    expect(queryClient.getQueryData(['workspace-changes', sharedSessionId])).toBeUndefined()

    // Evicting Host B purges ONLY Host B's conversation queries.
    queryClient.setQueryData(['conversation', 'remote:host-b:parent-1', sharedSessionId], {
      side: 'B',
    })
    queryClient.setQueryData(['conversation', 'remote:host-a:parent-1', sharedSessionId], {
      side: 'A',
    })
    evictHostConversationQueries(queryClient, 'remote:host-b')
    expect(
      queryClient.getQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-a')),
    ).toEqual({ host: 'A' })
    expect(
      queryClient.getQueryData(['conversation', 'remote:host-a:parent-1', sharedSessionId]),
    ).toEqual({ side: 'A' })
    expect(
      queryClient.getQueryData(conversationQueryKeys.session(sharedSessionId, 'remote:host-b')),
    ).toBeUndefined()
    expect(
      queryClient.getQueryData(['conversation', 'remote:host-b:parent-1', sharedSessionId]),
    ).toBeUndefined()
  })

  it('R02/R07: expands multiple remote hosts concurrently, persists to localStorage, skips error hosts on boot auto-expand, skips busy on warm activateHost, and separates disconnect vs remove invalidation', async () => {
    window.localStorage.removeItem('pact-web:expanded-hosts')
    const queryClient = createRendererQueryClient()
    const hostA = 'host-mac-mini'
    const hostB = 'host-workstation-win'
    const hostErr = 'host-broken'
    const projA = '11111111-1111-4111-8111-111111111111'
    const projB = '22222222-2222-4222-8222-222222222222'
    const makeHostEntry = (
      hostId: string,
      name: string,
      connectionState: 'connected' | 'disconnected' | 'error',
    ) => ({
      hostId,
      name,
      platform: 'darwin' as const,
      ed25519PublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      x25519PublicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      pairedAt: timestamp,
      connectionState,
    })

    let currentStatus: RemoteControlStatus = {
      relayConfigured: true,
      relayUrl: 'wss://relay.example.com/v1',
      hasRelayToken: true,
      relayConnected: true,
      hostEnabled: false,
      hostPlatform: 'darwin',
      authorizedClients: [],
      addedHosts: [
        makeHostEntry(hostA, 'Mac-mini', 'connected'),
        makeHostEntry(hostB, 'Workstation-Win', 'connected'),
        makeHostEntry(hostErr, 'Broken-Host', 'error'),
      ],
      activeHost: {
        hostKey: 'none',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      sidebarPeerOrder: [],
    }

    const catalogs: Record<string, RemoteHostCatalogSnapshot> = {
      [hostA]: {
        hostId: hostA,
        hostName: 'Mac-mini',
        hostPlatform: 'darwin',
        connectionState: 'connected',
        projects: [
          {
            id: projA,
            name: 'Pact',
            directoryPath: '/Users/alice/Pact',
            kind: 'git',
            createdAt: timestamp,
          },
        ],
        sessions: [],
      },
      [hostB]: {
        hostId: hostB,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
        projects: [
          {
            id: projB,
            name: 'web-portal',
            directoryPath: 'C:\\repo\\web-portal',
            kind: 'git',
            createdAt: timestamp,
          },
        ],
        sessions: [],
      },
    }

    const activateGate =
      Promise.withResolvers<Awaited<ReturnType<NonNullable<DesktopBridge['activateRemoteHost']>>>>()
    const onHostHardInvalidated =
      vi.fn<(hostKey: string, reason: 'disconnect' | 'remove' | 'clear_relay') => void>()

    vi.stubGlobal('pact', {
      getClientEnvironment: () => ({ kind: 'web' as const, hasLocalWorkspace: false }),
      getRemoteControlStatus: vi.fn<NonNullable<DesktopBridge['getRemoteControlStatus']>>(
        async () => ({ ok: true, value: currentStatus }),
      ),
      onRemoteControlChanged: vi.fn<NonNullable<DesktopBridge['onRemoteControlChanged']>>(
        () => () => undefined,
      ),
      onRemoteHostCatalogChanged: vi.fn<NonNullable<DesktopBridge['onRemoteHostCatalogChanged']>>(
        () => () => undefined,
      ),
      readRemoteHostCatalog: vi.fn<NonNullable<DesktopBridge['readRemoteHostCatalog']>>(
        async ({ deviceId }) => ({ ok: true, value: catalogs[deviceId]! }),
      ),
      activateRemoteHost: vi.fn<NonNullable<DesktopBridge['activateRemoteHost']>>(
        () => activateGate.promise,
      ),
      disconnectRemoteHost: vi.fn<NonNullable<DesktopBridge['disconnectRemoteHost']>>(
        async ({ deviceId }) => {
          currentStatus = {
            ...currentStatus,
            addedHosts: currentStatus.addedHosts.map((h) =>
              h.hostId === deviceId ? { ...h, connectionState: 'disconnected' } : h,
            ),
          }
          return { ok: true, value: currentStatus }
        },
      ),
      removeRemoteHost: vi.fn<NonNullable<DesktopBridge['removeRemoteHost']>>(
        async ({ deviceId }) => {
          currentStatus = {
            ...currentStatus,
            addedHosts: currentStatus.addedHosts.filter((h) => h.hostId !== deviceId),
          }
          return { ok: true, value: currentStatus }
        },
      ),
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useRemoteControl({ onHostHardInvalidated }), { wrapper })
    await waitFor(() => expect(result.current.hostResolved).toBe(true))

    // Web boot auto-expand expands both non-error hosts concurrently, skips the 'error' host,
    // fetches both catalogs, and persists expandedRemoteHostIds to localStorage.
    await waitFor(() => {
      expect(result.current.getRemoteCatalog(hostA)?.projects[0]?.name).toBe('Pact')
      expect(result.current.getRemoteCatalog(hostB)?.projects[0]?.name).toBe('web-portal')
    })
    expect(result.current.isRemoteHostExpanded(hostA)).toBe(true)
    expect(result.current.isRemoteHostExpanded(hostB)).toBe(true)
    expect(result.current.isRemoteHostExpanded(hostErr)).toBe(false)
    expect(JSON.parse(window.localStorage.getItem('pact-web:expanded-hosts') ?? '[]')).toEqual([
      hostA,
      hostB,
    ])

    // Warm activateHost to an already-connected host does NOT set global busy=true.
    let pendingActivation: Promise<boolean> | undefined
    act(() => {
      pendingActivation = result.current.activateHost(hostA)
    })
    expect(result.current.busy).toBe(false)
    currentStatus = {
      ...currentStatus,
      activeHost: {
        hostKey: `remote:${hostA}`,
        kind: 'remote',
        hostId: hostA,
        hostName: 'Mac-mini',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
    }
    await act(async () => {
      activateGate.resolve({ ok: true, value: currentStatus })
      await pendingActivation
    })

    // disconnectHost fires 'disconnect' invalidation while keeping the host expanded in sidebar.
    await act(async () => {
      await result.current.disconnectHost(hostB)
    })
    expect(onHostHardInvalidated).toHaveBeenCalledWith(`remote:${hostB}`, 'disconnect')
    expect(result.current.isRemoteHostExpanded(hostB)).toBe(true)

    // removeHost fires 'remove' invalidation and removes host from expandedRemoteHostIds.
    await act(async () => {
      await result.current.removeHost(hostB)
    })
    expect(onHostHardInvalidated).toHaveBeenCalledWith(`remote:${hostB}`, 'remove')
    expect(result.current.isRemoteHostExpanded(hostB)).toBe(false)
    expect(result.current.isRemoteHostExpanded(hostA)).toBe(true)
    window.localStorage.removeItem('pact-web:expanded-hosts')
  })

  it('S2-F3: Web first boot expands top 4 non-error hosts even when activeHost is already connected, respects manual collapse across status pushes, and skips boot fetch for mid-flight collapsed host', async () => {
    window.localStorage.removeItem('pact-web:expanded-hosts')
    const queryClient = createRendererQueryClient()
    const hostIds = ['host-1', 'host-2', 'host-3', 'host-4', 'host-5'] as const
    const makeHost = (id: string) => ({
      hostId: id,
      name: id,
      platform: 'darwin' as const,
      ed25519PublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      x25519PublicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      pairedAt: timestamp,
      connectionState: 'connected' as const,
    })
    const status: RemoteControlStatus = {
      relayConfigured: true,
      relayUrl: 'wss://relay.example.com/v1',
      hasRelayToken: true,
      relayConnected: true,
      hostEnabled: false,
      hostPlatform: 'darwin',
      authorizedClients: [],
      addedHosts: hostIds.map(makeHost),
      activeHost: {
        hostKey: 'remote:host-1',
        kind: 'remote',
        hostId: 'host-1',
        hostName: 'host-1',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      sidebarPeerOrder: [],
    }
    let statusCb: ((next: RemoteControlStatus) => void) | undefined
    const gates = new Map<
      string,
      ReturnType<
        typeof Promise.withResolvers<
          Awaited<ReturnType<NonNullable<DesktopBridge['readRemoteHostCatalog']>>>
        >
      >
    >()
    const fetchedHosts: string[] = []
    let activeFetches = 0
    let maxConcurrentFetches = 0

    vi.stubGlobal('pact', {
      getClientEnvironment: () => ({ kind: 'web' as const, hasLocalWorkspace: false }),
      getRemoteControlStatus: vi.fn<NonNullable<DesktopBridge['getRemoteControlStatus']>>(
        async () => ({ ok: true, value: status }),
      ),
      onRemoteControlChanged: vi.fn<NonNullable<DesktopBridge['onRemoteControlChanged']>>((cb) => {
        statusCb = cb
        return () => {
          statusCb = undefined
        }
      }),
      onRemoteHostCatalogChanged: vi.fn<NonNullable<DesktopBridge['onRemoteHostCatalogChanged']>>(
        () => () => undefined,
      ),
      readRemoteHostCatalog: vi.fn<NonNullable<DesktopBridge['readRemoteHostCatalog']>>(
        async ({ deviceId }) => {
          fetchedHosts.push(deviceId)
          activeFetches += 1
          maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches)
          const gate =
            Promise.withResolvers<
              Awaited<ReturnType<NonNullable<DesktopBridge['readRemoteHostCatalog']>>>
            >()
          gates.set(deviceId, gate)
          try {
            return await gate.promise
          } finally {
            activeFetches -= 1
          }
        },
      ),
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useRemoteControl(), { wrapper })
    await waitFor(() => expect(result.current.expandedRemoteHostIds).toEqual(hostIds.slice(0, 4)))

    // Active host-1 triggers its own initial fetch, and boot worker keeps concurrency bounded.
    await waitFor(() => expect(fetchedHosts.length).toBeGreaterThanOrEqual(2))

    // Collapse host-4 BEFORE its queued boot fetch starts, and manually collapse active host-1.
    await act(async () => {
      await result.current.toggleRemoteHost('host-4')
      await result.current.toggleRemoteHost('host-1')
    })

    // Resolve all in-flight catalog fetches.
    await act(async () => {
      for (const id of hostIds) {
        gates.get(id)?.resolve({
          ok: true,
          value: {
            hostId: id,
            hostName: id,
            hostPlatform: 'darwin',
            connectionState: 'connected',
            projects: [],
            sessions: [],
          },
        })
      }
      await Promise.resolve()
    })
    // Resolve any second wave (host-3) that started after host-1/host-2 finished.
    await waitFor(() => expect(gates.has('host-3')).toBe(true))
    await act(async () => {
      gates.get('host-3')?.resolve({
        ok: true,
        value: {
          hostId: 'host-3',
          hostName: 'host-3',
          hostPlatform: 'darwin',
          connectionState: 'connected',
          projects: [],
          sessions: [],
        },
      })
      await Promise.resolve()
    })

    // host-4 was collapsed before its turn -> never fetched; host-5 was beyond cap 4 -> never fetched.
    expect(fetchedHosts).not.toContain('host-4')
    expect(fetchedHosts).not.toContain('host-5')
    expect(maxConcurrentFetches).toBeLessThanOrEqual(3)

    // Subsequent onRemoteControlChanged push MUST NOT re-expand manually collapsed active host-1!
    act(() => {
      statusCb?.({ ...status })
    })
    expect(result.current.isRemoteHostExpanded('host-1')).toBe(false)
    expect(JSON.parse(window.localStorage.getItem('pact-web:expanded-hosts') ?? '[]')).toEqual([
      'host-2',
      'host-3',
    ])
    window.localStorage.removeItem('pact-web:expanded-hosts')
  })
})
