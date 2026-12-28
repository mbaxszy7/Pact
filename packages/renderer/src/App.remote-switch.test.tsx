// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from 'react'

import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  CollaborationSession,
  ConversationPage,
  DesktopBridge,
  Project,
  RemoteControlStatus,
  RemoteHostCatalogSnapshot,
  RpcResult,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { ProjectNavigation } from './components/workspace/ProjectNavigation'
import type { SessionCatalogCache } from './components/workspace/session-catalog-cache'

import App from './App'
import { LocaleProvider } from './i18n/LocaleProvider'
import { createRendererQueryClient, sessionWorkspaceQueryKeys } from './query-client'

const REMOTE_HOST_A_ID = '0123456789abcdef0123456789abcdef'
const REMOTE_HOST_B_ID = 'abcdef0123456789abcdef0123456789'

interface DirectRemoteTarget {
  readonly hostId: string
  readonly projectId: string
  readonly sessionId: string
  readonly label: string
}

let extraDirectRemoteTargets: DirectRemoteTarget[] = []

vi.mock('./components/workspace/ProjectNavigation', () => ({
  ProjectNavigation: (props: ComponentProps<typeof ProjectNavigation>) => {
    const remoteCatalog = props.remoteControl?.remoteCatalog
    const remoteHosts = props.remoteControl?.status?.addedHosts ?? []
    return (
      <nav aria-label="Test Navigation">
        <output data-testid="nav-remote-active">
          {String(Boolean(props.remoteControl?.isRemoteActive))}
        </output>
        <output data-testid="nav-active-host-key">
          {props.remoteControl?.activeHostKey ?? 'local'}
        </output>
        <output data-testid="nav-selected-session">{props.selectedSessionId ?? 'none'}</output>
        <button type="button" onClick={() => props.onOpenSettings('appearance')}>
          Open Settings
        </button>
        {props.projects.map((project) => (
          <div key={project.id}>
            <button type="button" onClick={() => props.onStartSession(project.id)}>
              Start Local {project.name}
            </button>
          </div>
        ))}
        {props.sessions.map((session) => (
          <button
            key={session.id}
            type="button"
            data-selected={
              !props.remoteControl?.isRemoteActive && props.selectedSessionId === session.id
            }
            onClick={() => props.onSelectSession(session.id, { targetHostKey: 'local' })}
          >
            {session.title}
          </button>
        ))}
        {remoteHosts.map((host) => (
          <button
            key={host.hostId}
            type="button"
            onClick={() => void props.remoteControl?.toggleRemoteHost(host.hostId)}
          >
            Expand {host.name}
          </button>
        ))}
        {remoteCatalog?.projects.map((project) => (
          <button
            key={project.id}
            type="button"
            onClick={() => props.onStartRemoteSession?.(remoteCatalog.hostId, project.id)}
          >
            Start Remote {project.name}
          </button>
        ))}
        {remoteCatalog?.sessions.map((session) => (
          <div key={session.id}>
            <button
              type="button"
              data-selected={
                Boolean(props.remoteControl?.isRemoteActive) &&
                props.remoteControl?.activeHost?.hostId === remoteCatalog.hostId &&
                props.selectedSessionId === session.id
              }
              onClick={() =>
                props.onSelectRemoteSession?.(remoteCatalog.hostId, session.projectId, session.id)
              }
            >
              {session.title}
            </button>
            <button type="button" onClick={() => props.onSelectSession(session.id)}>
              Select Active {session.title}
            </button>
          </div>
        ))}
        {extraDirectRemoteTargets.map((target) => (
          <button
            key={`direct-${target.hostId}-${target.sessionId}`}
            type="button"
            onClick={() =>
              props.onSelectRemoteSession?.(target.hostId, target.projectId, target.sessionId)
            }
          >
            {target.label}
          </button>
        ))}
      </nav>
    )
  },
}))

vi.mock('./components/conversation/ConversationView', () => ({
  ConversationView: (props: {
    session: CollaborationSession
    visible?: boolean | undefined
    loading: boolean
    snapshot?:
      | { session: { id: string }; messages: Array<{ id: string; content: string }> }
      | undefined
    remoteConnectionNotice?: ReactNode | undefined
    agentActionsEnabled?: boolean | undefined
  }) => {
    const sessionId = props.session.id
    const visible = props.visible ?? true
    // Mirror real ConversationView mount-time hooks (useSessionUsage + useConversationPlanPreview)
    // so mounting ConversationView while hostSwitchPending=true is immediately caught as an R01 leak.
    useEffect(() => {
      void window.pact.getSessionUsage?.({ sessionId })
    }, [sessionId])
    useEffect(() => {
      if (!visible) return
      void window.pact.getConversation({
        scope: 'collaboration',
        sessionId,
        projection: 'current',
      })
    }, [sessionId, visible])
    return (
      <section data-testid="conversation-view" data-session-id={props.session.id}>
        <output data-testid="conversation-session-title">{props.session.title}</output>
        <output data-testid="conversation-loading">{String(props.loading)}</output>
        <output data-testid="conversation-actions-enabled">
          {String(Boolean(props.agentActionsEnabled))}
        </output>
        <div data-testid="conversation-messages">
          {props.snapshot?.messages.map((message) => (
            <p key={message.id}>{message.content}</p>
          ))}
        </div>
        {props.remoteConnectionNotice}
      </section>
    )
  },
}))

const NOW = '2026-12-24T10:00:00.000Z'
const clients: ReturnType<typeof createRendererQueryClient>[] = []

beforeEach(() => {
  extraDirectRemoteTargets = []
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })),
  )
})

afterEach(() => {
  cleanup()
  extraDirectRemoteTargets = []
  for (const client of clients.splice(0)) client.clear()
  vi.unstubAllGlobals()
})

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeSession(
  overrides: Partial<CollaborationSession> & { id: string; projectId: string; title: string },
): CollaborationSession {
  return {
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings: {
      lead: { agentId: 'claude', model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('codex')],
    },
    settingsRevision: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

interface PendingActivationRecord {
  readonly hostId: string | null
  readonly deferred: ReturnType<typeof createDeferred<RpcResult<RemoteControlStatus>>>
}

function createSwitchFixture(options?: {
  emptyLocalProjects?: boolean
  includeHostB?: boolean
  localQuickCreate?: boolean
  shareLocalRemoteSessionId?: boolean
  appearance?: {
    theme: 'light' | 'dark' | 'system'
    windowMaterial: 'solid' | 'translucent'
    materialOpacity: number
    textSize: 'small' | 'default' | 'large' | 'xl'
    conversationWidth: 'standard' | 'wide'
  }
}) {
  const localProjectId = crypto.randomUUID()
  const localSessionId = crypto.randomUUID()
  const localSideChatId = crypto.randomUUID()
  const remoteProjectId = crypto.randomUUID()
  const remoteSessionId = options?.shareLocalRemoteSessionId ? localSessionId : crypto.randomUUID()
  const remoteSession2Id = crypto.randomUUID()
  const remoteBProjectId = crypto.randomUUID()
  const remoteBSessionId = crypto.randomUUID()

  const localProjects: Project[] = options?.emptyLocalProjects
    ? []
    : [
        {
          id: localProjectId,
          name: 'Pact',
          directoryPath: '/tmp/pact',
          kind: 'git',
          createdAt: NOW,
          ...(options?.localQuickCreate ? { hasCustomSessionDefaults: true } : {}),
        },
      ]

  const localSessions: CollaborationSession[] = options?.emptyLocalProjects
    ? []
    : [
        makeSession({
          id: localSessionId,
          projectId: localProjectId,
          title: 'Local Work Session',
          worktree: {
            id: crypto.randomUUID(),
            branchName: 'feat/local-wt',
            baseRef: 'main',
            canonicalPath: '/tmp/pact-wt',
            status: 'active',
          },
        }),
      ]

  const localSideChat: CollaborationSession = makeSession({
    id: localSideChatId,
    projectId: localProjectId,
    parentSessionId: localSessionId,
    title: 'Local Side Chat',
  })

  const remoteProjects: Project[] = [
    {
      id: remoteProjectId,
      name: 'acme-dev-master/web-portal',
      directoryPath: '/remote/web-portal',
      kind: 'git',
      createdAt: NOW,
    },
  ]

  const remoteSessions: CollaborationSession[] = [
    makeSession({
      id: remoteSessionId,
      projectId: remoteProjectId,
      title: 'Pact batch context',
      worktree: {
        id: crypto.randomUUID(),
        branchName: 'feat/remote-wt',
        baseRef: 'main',
        canonicalPath: '/remote/web-portal-wt',
        status: 'active',
      },
    }),
    makeSession({
      id: remoteSession2Id,
      projectId: remoteProjectId,
      title: 'Pact second remote',
    }),
  ]

  const remoteBProjects: Project[] = [
    {
      id: remoteBProjectId,
      name: 'remote-b/monorepo',
      directoryPath: '/remote-b/monorepo',
      kind: 'git',
      createdAt: NOW,
    },
  ]

  const remoteBSessions: CollaborationSession[] = [
    makeSession({
      id: remoteBSessionId,
      projectId: remoteBProjectId,
      title: 'Remote B Session',
    }),
  ]

  if (options?.includeHostB) {
    extraDirectRemoteTargets = [
      {
        hostId: REMOTE_HOST_B_ID,
        projectId: remoteBProjectId,
        sessionId: remoteBSessionId,
        label: 'Direct Select Remote B Session',
      },
    ]
  }

  const makeStatus = (
    activeHost: RemoteControlStatus['activeHost'],
    hostConnState: 'disconnected' | 'connecting' | 'connected' = 'disconnected',
    hostBConnState: 'disconnected' | 'connecting' | 'connected' = 'disconnected',
  ): RemoteControlStatus => ({
    relayConfigured: true,
    hasRelayToken: true,
    relayConnected: true,
    hostEnabled: false,
    terminalAccess: 'readonly',
    hostDeviceId: 'fedcba9876543210fedcba9876543210',
    hostDeviceName: 'Local Mac',
    hostPlatform: 'darwin',
    authorizedClients: [],
    addedHosts: [
      {
        hostId: REMOTE_HOST_A_ID,
        name: 'Workstation-Win',
        platform: 'win32',
        ed25519PublicKey: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
        x25519PublicKey: 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
        pairedAt: NOW,
        connectionState: hostConnState,
      },
      ...(options?.includeHostB
        ? [
            {
              hostId: REMOTE_HOST_B_ID,
              name: 'Workstation-Aux',
              platform: 'linux' as const,
              ed25519PublicKey: 'EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
              x25519PublicKey: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
              pairedAt: NOW,
              connectionState: hostBConnState,
            },
          ]
        : []),
    ],
    activeHost,
    sidebarPeerOrder: [],
  })

  let currentStatus = makeStatus(
    {
      hostKey: 'local',
      kind: 'local',
      hostPlatform: 'darwin',
      connectionState: 'connected',
    },
    'disconnected',
    'disconnected',
  )

  const remoteStatusListeners = new Set<(status: RemoteControlStatus) => void>()
  const emitRemoteStatus = (next: RemoteControlStatus) => {
    currentStatus = next
    for (const listener of remoteStatusListeners) listener(next)
  }

  let nativeNavListener:
    | ((intent: import('@pact/contracts').NativeNavigationIntent) => void)
    | undefined
  const emitNativeNavigation = (intent: import('@pact/contracts').NativeNavigationIntent) => {
    nativeNavListener?.(intent)
  }

  const activationQueue: PendingActivationRecord[] = []
  let holdActivationsCount = 0

  const observedRpcs: Array<{
    method: string
    hostKey: string
    targetId?: string | undefined
    scope?: string | undefined
  }> = []

  const remoteCatalogA: RemoteHostCatalogSnapshot = {
    hostId: REMOTE_HOST_A_ID,
    hostName: 'Workstation-Win',
    hostPlatform: 'win32',
    connectionState: 'connected',
    projects: remoteProjects,
    sessions: remoteSessions,
    readyAgents: ['claude', 'codex'],
  }

  const remoteCatalogB: RemoteHostCatalogSnapshot = {
    hostId: REMOTE_HOST_B_ID,
    hostName: 'Workstation-Aux',
    hostPlatform: 'linux',
    connectionState: 'connected',
    projects: remoteBProjects,
    sessions: remoteBSessions,
    readyAgents: ['claude', 'codex'],
  }

  const resolveSessionForId = (sessionId: string): CollaborationSession =>
    remoteSessions.find((s) => s.id === sessionId) ??
    remoteBSessions.find((s) => s.id === sessionId) ??
    localSessions[0]!

  const bridge: Partial<DesktopBridge> = {
    getAppInfo: vi.fn<DesktopBridge['getAppInfo']>(async () => ({
      ok: true,
      value: { name: 'Pact', version: '0.4.0', platform: 'darwin', arch: 'arm64', packaged: false },
    })),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: {
        requested: { preference: 'en', revision: 1 },
        effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
      },
    })),
    getUpdateState: vi.fn<DesktopBridge['getUpdateState']>(async () => ({
      ok: true,
      value: {
        enabled: false,
        preferencesReady: true,
        currentVersion: '0.4.0',
        autoCheck: true,
        revision: 0,
        latest: null,
        checkedAt: null,
        retryAt: null,
        noticePending: false,
        checking: false,
        error: null,
        updateAvailable: false,
        stateVersion: 0,
        settingsRequest: 0,
      },
    })),
    onUpdateStateChanged: vi.fn<DesktopBridge['onUpdateStateChanged']>(() => () => undefined),
    getAppearanceSettings: vi.fn<DesktopBridge['getAppearanceSettings']>(async () => ({
      ok: true,
      value: {
        requested: {
          theme: options?.appearance?.theme ?? 'light',
          windowMaterial: options?.appearance?.windowMaterial ?? 'solid',
          materialOpacity: options?.appearance?.materialOpacity ?? 85,
          textSize: options?.appearance?.textSize ?? 'default',
          conversationWidth: options?.appearance?.conversationWidth ?? 'standard',
          revision: 1,
        },
        effective: {
          theme: options?.appearance?.theme === 'dark' ? 'dark' : 'light',
          windowMaterial: options?.appearance?.windowMaterial ?? 'solid',
          revision: 1,
        },
        projectionVersion: 1,
      },
    })),
    onAppearanceSettingsChanged: vi.fn<DesktopBridge['onAppearanceSettingsChanged']>(
      () => () => undefined,
    ),
    getRuntimePreparation: vi.fn<DesktopBridge['getRuntimePreparation']>(async () => ({
      ok: true,
      value: {
        firstUse: false,
        agents: [
          { agentId: 'claude', enabled: true, state: 'ready', checkedAt: NOW },
          { agentId: 'codex', enabled: true, state: 'ready', checkedAt: NOW },
        ],
      },
    })),
    onRuntimePreparationInvalidated: vi.fn<
      NonNullable<DesktopBridge['onRuntimePreparationInvalidated']>
    >(() => () => undefined),
    getNativeNavigation: vi.fn<DesktopBridge['getNativeNavigation']>(async () => ({
      ok: true,
      value: null,
    })),
    onNativeNavigationChanged: vi.fn<DesktopBridge['onNativeNavigationChanged']>((listener) => {
      nativeNavListener = listener
      return () => {
        if (nativeNavListener === listener) nativeNavListener = undefined
      }
    }),
    resolveNativeSession: vi.fn<DesktopBridge['resolveNativeSession']>(async ({ sessionId }) => {
      if (sessionId === localSideChatId) {
        const parent = localSessions[0]
        if (!parent) {
          return { ok: false, error: { code: 'CONTEXT_UNAVAILABLE', message: 'Not found' } }
        }
        return {
          ok: true,
          value: {
            kind: 'change',
            revision: 3,
            session: parent,
            resolvedSideChat: localSideChat,
          },
        }
      }
      const session = localSessions.find((s) => s.id === sessionId)
      if (!session) {
        return { ok: false, error: { code: 'CONTEXT_UNAVAILABLE', message: 'Not found' } }
      }
      return {
        ok: true,
        value: {
          kind: 'change',
          revision: 2,
          session,
        },
      }
    }),
    getSessionSettings: vi.fn<DesktopBridge['getSessionSettings']>(async (sessionId) => {
      observedRpcs.push({
        method: 'getSessionSettings',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: sessionId,
      })
      const session = sessionId === localSideChatId ? localSideChat : resolveSessionForId(sessionId)
      return {
        ok: true,
        value: {
          session,
          modelCatalogs: {
            claude: { agentId: 'claude', status: 'available', models: [], checkedAt: NOW },
            codex: { agentId: 'codex', status: 'available', models: [], checkedAt: NOW },
            agy: { agentId: 'agy', status: 'unavailable', models: [], checkedAt: NOW },
          },
        },
      }
    }),
    acknowledgeNativeNavigation: vi.fn<DesktopBridge['acknowledgeNativeNavigation']>(async () => ({
      ok: true,
      value: { acknowledged: true },
    })),
    getNativeQuitState: vi.fn<DesktopBridge['getNativeQuitState']>(async () => ({
      ok: true,
      value: null,
    })),
    onNativeQuitStateChanged: vi.fn<DesktopBridge['onNativeQuitStateChanged']>(
      () => () => undefined,
    ),
    onNativePresenceChanged: vi.fn<DesktopBridge['onNativePresenceChanged']>(() => () => undefined),
    recordNativeSessionOpened: vi.fn<DesktopBridge['recordNativeSessionOpened']>(async (input) => {
      observedRpcs.push({
        method: 'recordNativeSessionOpened',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: input.sessionId,
      })
      return { ok: true, value: { recorded: true } }
    }),
    getProjectCatalog: vi.fn<DesktopBridge['getProjectCatalog']>(async () => ({
      ok: true,
      value: { projects: localProjects },
    })),
    getSessionPage: vi.fn<DesktopBridge['getSessionPage']>(async ({ projectId, scope }) => ({
      ok: true,
      value: {
        kind: 'page',
        projectId,
        scope,
        groupRevision: 0,
        revision: 1,
        sessions: localSessions.filter((s) => s.projectId === projectId),
        hasGroups: false,
      },
    })),
    getRemoteControlStatus: vi.fn<NonNullable<DesktopBridge['getRemoteControlStatus']>>(
      async () => ({
        ok: true,
        value: currentStatus,
      }),
    ),
    onRemoteControlChanged: vi.fn<NonNullable<DesktopBridge['onRemoteControlChanged']>>(
      (listener) => {
        remoteStatusListeners.add(listener)
        return () => {
          remoteStatusListeners.delete(listener)
        }
      },
    ),
    onRemoteHostCatalogChanged: vi.fn<NonNullable<DesktopBridge['onRemoteHostCatalogChanged']>>(
      () => () => undefined,
    ),
    readRemoteHostCatalog: vi.fn<NonNullable<DesktopBridge['readRemoteHostCatalog']>>(
      async ({ deviceId }) => ({
        ok: true,
        value: deviceId === REMOTE_HOST_B_ID ? remoteCatalogB : remoteCatalogA,
      }),
    ),
    activateRemoteHost: vi.fn<NonNullable<DesktopBridge['activateRemoteHost']>>(
      async ({ hostId }) => {
        if (holdActivationsCount > 0) {
          holdActivationsCount -= 1
          const deferred = createDeferred<RpcResult<RemoteControlStatus>>()
          activationQueue.push({ hostId, deferred })
          return deferred.promise
        }
        const next =
          hostId === null
            ? makeStatus(
                {
                  hostKey: 'local',
                  kind: 'local',
                  hostPlatform: 'darwin',
                  connectionState: 'connected',
                },
                'disconnected',
                'disconnected',
              )
            : hostId === REMOTE_HOST_B_ID
              ? makeStatus(
                  {
                    hostKey: `remote:${REMOTE_HOST_B_ID}`,
                    kind: 'remote',
                    hostId: REMOTE_HOST_B_ID,
                    hostName: 'Workstation-Aux',
                    hostPlatform: 'linux',
                    connectionState: 'connected',
                  },
                  'disconnected',
                  'connected',
                )
              : makeStatus(
                  {
                    hostKey: `remote:${hostId}`,
                    kind: 'remote',
                    hostId,
                    hostName: 'Workstation-Win',
                    hostPlatform: 'win32',
                    connectionState: 'connected',
                  },
                  'connected',
                  'disconnected',
                )
        emitRemoteStatus(next)
        return { ok: true, value: next }
      },
    ),
    getSessionUsage: vi.fn<NonNullable<DesktopBridge['getSessionUsage']>>(async ({ sessionId }) => {
      observedRpcs.push({
        method: 'getSessionUsage',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: sessionId,
      })
      return { ok: true, value: { sessionId, roleContexts: [], roleTotals: [] } }
    }),
    getConversation: vi.fn<DesktopBridge['getConversation']>(
      async (input): Promise<RpcResult<ConversationPage>> => {
        observedRpcs.push({
          method: 'getConversation',
          hostKey: currentStatus.activeHost.hostKey,
          targetId: input.sessionId,
          scope: input.scope,
        })
        if (input.scope === 'drafts') {
          return {
            ok: true,
            value: {
              scope: 'drafts',
              sessionId: input.sessionId,
              observation: { incarnation: 'test-incarnation', sequence: 1 },
              commentsRevision: 0,
              comments: [],
              hasMore: false,
            },
          }
        }
        if (input.scope === 'collaboration') {
          return {
            ok: false,
            error: {
              code: 'CONTEXT_UNAVAILABLE',
              message: 'No collaboration projection in switch test',
            },
          }
        }
        const session = resolveSessionForId(input.sessionId)
        const content =
          input.sessionId === remoteSessionId
            ? 'Remote conversation hydrated cleanly'
            : input.sessionId === remoteBSessionId
              ? 'Remote B conversation hydrated cleanly'
              : 'Local conversation hydrated cleanly'
        return {
          ok: true,
          value: {
            scope: 'messages',
            sessionId: input.sessionId,
            observation: { incarnation: 'test-incarnation', sequence: 1 },
            header: {
              session: {
                id: session.id,
                title: session.title,
                titleSource: session.titleSource,
                status: session.status,
                activity: session.activity,
                hasUnread: session.hasUnread,
                updatedAt: session.updatedAt,
              },
              commentsRevision: 0,
            },
            messages: [
              {
                kind: 'complete',
                message: {
                  id: crypto.randomUUID(),
                  sessionId: input.sessionId,
                  role: 'user',
                  content,
                  contentRevision: 1,
                  state: 'complete',
                  sequence: 1,
                  createdAt: NOW,
                  updatedAt: NOW,
                },
                hasComments: false,
              },
            ],
            runs: [],
            hasOlder: false,
            hasNewer: false,
          },
        }
      },
    ),
    onConversationChanged: vi.fn<DesktopBridge['onConversationChanged']>(() => () => undefined),
    setConversationInterest: vi.fn<DesktopBridge['setConversationInterest']>(async (sessionIds) => {
      for (const id of sessionIds ?? []) {
        observedRpcs.push({
          method: 'setConversationInterest',
          hostKey: currentStatus.activeHost.hostKey,
          targetId: id,
        })
      }
      return { ok: true, value: { ready: true } }
    }),
    listSideChats: vi.fn<DesktopBridge['listSideChats']>(async ({ parentSessionId }) => {
      observedRpcs.push({
        method: 'listSideChats',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: parentSessionId,
      })
      return {
        ok: true,
        value: {
          parentSessionId,
          items: [],
          nextCursor: null,
          prevCursor: null,
          hasMoreOlder: false,
          hasMoreNewer: false,
          activeCount: 0,
          attentionCount: 0,
          unreadCount: 0,
        },
      }
    }),
    listTerminals: vi.fn<DesktopBridge['listTerminals']>(async ({ projectId }) => {
      observedRpcs.push({
        method: 'listTerminals',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: projectId,
      })
      return { ok: true, value: { projectId, terminals: [], activeTerminalId: null } }
    }),
    listProjectScripts: vi.fn<NonNullable<DesktopBridge['listProjectScripts']>>(
      async ({ projectId }) => {
        observedRpcs.push({
          method: 'listProjectScripts',
          hostKey: currentStatus.activeHost.hostKey,
          targetId: projectId,
        })
        return { ok: true, value: { projectId, scripts: [] } }
      },
    ),
    inspectWorktreeDelivery: vi.fn<NonNullable<DesktopBridge['inspectWorktreeDelivery']>>(
      async ({ sessionId }) => {
        observedRpcs.push({
          method: 'inspectWorktreeDelivery',
          hostKey: currentStatus.activeHost.hostKey,
          targetId: sessionId,
        })
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'not needed in switch test' },
        }
      },
    ),
    getRemoteTerminalCapabilities: vi.fn<
      NonNullable<DesktopBridge['getRemoteTerminalCapabilities']>
    >(async () => {
      observedRpcs.push({
        method: 'getRemoteTerminalCapabilities',
        hostKey: currentStatus.activeHost.hostKey,
      })
      return {
        ok: true,
        value: {
          version: 1,
          access: 'readonly',
          canView: true,
          canControl: false,
          canRunSavedScripts: false,
        },
      }
    }),
    listProjectWorktrees: vi.fn<NonNullable<DesktopBridge['listProjectWorktrees']>>(
      async ({ projectId }) => ({
        ok: true,
        value: {
          projectId,
          isGitRepo: true,
          currentBranch: 'main',
          detachedCommit: null,
          branches: ['main'],
          worktrees: [],
        },
      }),
    ),
    prepareSessionCreation: vi.fn<DesktopBridge['prepareSessionCreation']>(async (projectId) => {
      observedRpcs.push({
        method: 'prepareSessionCreation',
        hostKey: currentStatus.activeHost.hostKey,
        targetId: projectId,
      })
      return {
        ok: true,
        value: {
          defaultsSource: 'app',
          recommendedLeadAgentId: 'claude',
          current: {
            updatedAt: NOW,
            settings: {
              lead: { agentId: 'claude', model: null, effort: null, permissionMode: 'ask' },
              roles: [defaultBuiltInSessionAdvisorRole('codex')],
            },
          },
          modelCatalogs: {
            claude: { agentId: 'claude', status: 'available', models: [], checkedAt: NOW },
            codex: { agentId: 'codex', status: 'available', models: [], checkedAt: NOW },
            agy: { agentId: 'agy', status: 'unavailable', models: [], checkedAt: NOW },
          },
        },
      }
    }),
  }

  vi.stubGlobal('pact', bridge)
  const queryClient = createRendererQueryClient()
  clients.push(queryClient)

  return {
    localProjectId,
    localSessionId,
    localSideChatId,
    remoteProjectId,
    remoteSessionId,
    remoteSession2Id,
    remoteBProjectId,
    remoteBSessionId,
    bridge,
    queryClient,
    observedRpcs,
    makeStatus,
    emitRemoteStatus,
    emitNativeNavigation,
    holdNextActivations: (count = 1) => {
      holdActivationsCount = count
    },
    getActivationQueue: () => activationQueue,
    getPendingActivation: () => activationQueue.at(-1),
    renderApp: () =>
      render(
        <QueryClientProvider client={queryClient}>
          <LocaleProvider>
            <App />
          </LocaleProvider>
        </QueryClientProvider>,
      ),
  }
}

describe('App remote ↔ local session switching', () => {
  it('R01 + R05 (F1 + F5): switches Local → Remote cleanly without Start with a project, cross-host ConversationView RPC leaks, or local retainSelected pollution', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    // Hold activateRemoteHost pending to simulate cold Relay + E2EE reconnect window.
    f.observedRpcs.length = 0
    f.holdNextActivations(1)
    fireEvent.click(remoteBtn)

    // Before Main pushes connectingStatus (the ~1ms IPC transit window): Renderer stays stably on
    // Local Work Session (zero empty-state flash, zero blank placeholder unmount, zero cross-host RPCs).
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Local Work Session')
    expect(localBtn.getAttribute('data-selected')).toBe('true')
    expect(remoteBtn.getAttribute('data-selected')).toBe('false')

    await act(async () => {
      await Promise.resolve()
    })
    const leakedToLocal = f.observedRpcs.filter(
      (rpc) =>
        rpc.hostKey === 'local' &&
        (rpc.targetId === f.remoteSessionId || rpc.targetId === f.remoteProjectId),
    )
    expect(leakedToLocal).toEqual([])

    // Main pushes connecting context -> Renderer atomically commits Remote session + connecting notice
    // in the same batch as activeHostKey (zero Start with a project, zero cross-host RPC leaks).
    const connectingStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connecting',
      },
      'connecting',
    )
    act(() => {
      f.emitRemoteStatus(connectingStatus)
    })

    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Pact batch context')
    // M1: transient auto-connecting grace window suppresses flash at 0ms and reveals after 1.2s.
    expect(screen.queryByTestId('remote-composer-connection-notice')).toBeNull()
    await waitFor(
      () => {
        expect(screen.getByTestId('remote-composer-connection-notice').textContent).toContain(
          'Connecting to Workstation-Win…',
        )
      },
      { timeout: 3_000 },
    )
    expect(remoteBtn.getAttribute('data-selected')).toBe('true')
    expect(localBtn.getAttribute('data-selected')).toBe('false')

    // F5: local session workspace catalog navigation.selectedId must NEVER store remoteSessionId.
    const localCatalogCache = f.queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(localCatalogCache?.navigation?.selectedId).not.toBe(f.remoteSessionId)

    // Handshake finishes -> Main emits connected & resolves activateRemoteHost.
    const connectedStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(connectedStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: connectedStatus })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )
    expect(screen.queryByTestId('remote-composer-connection-notice')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    expect(
      f.observedRpcs.some(
        (rpc) =>
          rpc.method === 'getSessionUsage' &&
          rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
          rpc.targetId === f.remoteSessionId,
      ),
    ).toBe(true)
    expect(
      f.observedRpcs.some(
        (rpc) =>
          rpc.method === 'getConversation' &&
          rpc.scope === 'collaboration' &&
          rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
          rpc.targetId === f.remoteSessionId,
      ),
    ).toBe(true)
    expect(
      f.observedRpcs.filter(
        (rpc) => rpc.method === 'recordNativeSessionOpened' && rpc.targetId === f.remoteSessionId,
      ),
    ).toEqual([])
    expect(
      f.queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)?.navigation
        ?.selectedId,
    ).not.toBe(f.remoteSessionId)
  })

  it('R01 (F1): switches Remote → Local cleanly without Start with a project flash or cross-host RPC leaks while activateHost(null) is pending', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })
    fireEvent.click(remoteBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    f.observedRpcs.length = 0
    f.holdNextActivations(1)
    fireEvent.click(localBtn)

    // Before Main confirms local switch: Remote session remains stably mounted with zero empty-state
    // flash and zero local-session RPC leaks to remote:A.
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Pact batch context')
    expect(remoteBtn.getAttribute('data-selected')).toBe('true')
    expect(localBtn.getAttribute('data-selected')).toBe('false')

    await act(async () => {
      await Promise.resolve()
    })
    const leakedToRemote = f.observedRpcs.filter(
      (rpc) =>
        rpc.method !== 'recordNativeSessionOpened' &&
        rpc.hostKey.startsWith('remote:') &&
        (rpc.targetId === f.localSessionId || rpc.targetId === f.localProjectId),
    )
    expect(leakedToRemote).toEqual([])

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: localStatus })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R02 + R01 (F2 Path A): preempting pending Local → Remote A with Local B survives Main FIFO connecting(remote:A) push with zero leak and zero selection wipe', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    // Hold BOTH IPC #1 activateHost(A) and IPC #2 activateHost(null).
    f.observedRpcs.length = 0
    f.holdNextActivations(2)
    fireEvent.click(remoteBtn)
    fireEvent.click(localBtn)

    const [ipc1RemoteA, ipc2Local] = f.getActivationQueue()
    expect(ipc1RemoteA?.hostId).toBe(REMOTE_HOST_A_ID)
    expect(ipc2Local?.hostId).toBeNull()

    // Simulate Main FIFO processing IPC #1 first: pushes connecting(remote:A) while IPC #2 is still in flight.
    const connectingRemoteA = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connecting',
      },
      'connecting',
    )
    await act(async () => {
      f.emitRemoteStatus(connectingRemoteA)
      await Promise.resolve()
    })

    // Superseded intermediate connecting(remote:A) must NOT leak localSessionId to remote:A
    // and must NOT flash Start with a project while waiting for IPC #2 local switch.
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    const leakedLocalToRemoteA = f.observedRpcs.filter(
      (rpc) =>
        rpc.method !== 'recordNativeSessionOpened' &&
        rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
        (rpc.targetId === f.localSessionId || rpc.targetId === f.localProjectId),
    )
    expect(leakedLocalToRemoteA).toEqual([])

    // IPC #1 resolves superseded, then IPC #2 pushes local and resolves.
    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      ipc1RemoteA?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Superseded' },
      })
      f.emitRemoteStatus(localStatus)
      ipc2Local?.deferred.resolve({ ok: true, value: localStatus })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R02 + F4 (F2 Path B): preempting pending Local → Remote A with Remote B survives Main FIFO connecting(remote:A) without wiping Remote B or rendering Host A project', async () => {
    const f = createSwitchFixture({ includeHostB: true })
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    // Load Host A's catalog so remoteCatalog belongs to Host A when switching to Host B.
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteABtn = await screen.findByRole('button', { name: 'Pact batch context' })
    const remoteBDirectBtn = screen.getByRole('button', { name: 'Direct Select Remote B Session' })

    f.observedRpcs.length = 0
    f.holdNextActivations(2)
    fireEvent.click(remoteABtn)
    fireEvent.click(remoteBDirectBtn)

    const [ipc1RemoteA, ipc2RemoteB] = f.getActivationQueue()
    expect(ipc1RemoteA?.hostId).toBe(REMOTE_HOST_A_ID)
    expect(ipc2RemoteB?.hostId).toBe(REMOTE_HOST_B_ID)

    // While targeting Remote B with Host A's stale catalog still in memory, Host A's project
    // must NEVER render as active for Host B, and Start with a project must NEVER appear.
    expect(screen.queryByRole('heading', { name: /acme-dev-master\/web-portal/u })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()

    // Main FIFO pushes stale connecting(remote:A) first.
    const connectingRemoteA = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connecting',
      },
      'connecting',
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(connectingRemoteA)
      await Promise.resolve()
    })

    // Superseded intermediate connecting(remote:A) must NOT leak Remote B IDs to Host A
    // and must NOT flash Start with a project.
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    const leakedBToA = f.observedRpcs.filter(
      (rpc) =>
        rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
        (rpc.targetId === f.remoteBSessionId || rpc.targetId === f.remoteBProjectId),
    )
    expect(leakedBToA).toEqual([])

    // Main switches to Remote B while Host B catalog is NOT loaded yet (also verifies F4 isPendingTarget).
    const connectingRemoteB = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_B_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_B_ID,
        hostName: 'Workstation-Aux',
        hostPlatform: 'linux',
        connectionState: 'connecting',
      },
      'disconnected',
      'connecting',
    )
    await act(async () => {
      ipc1RemoteA?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Superseded' },
      })
      f.emitRemoteStatus(connectingRemoteB)
      await Promise.resolve()
    })

    // Remote B selection committed atomically on connecting(remote:B) even before Host B catalog loads,
    // and Host A's stale project is NEVER rendered as active for Host B.
    expect(screen.getByTestId('nav-selected-session').textContent).toBe(f.remoteBSessionId)
    expect(screen.queryByRole('heading', { name: /acme-dev-master\/web-portal/u })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()

    // Expand Host B catalog and finish activation -> Remote B session hydrates cleanly.
    const connectedRemoteB = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_B_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_B_ID,
        hostName: 'Workstation-Aux',
        hostPlatform: 'linux',
        connectionState: 'connected',
      },
      'disconnected',
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(connectedRemoteB)
      ipc2RemoteB?.deferred.resolve({ ok: true, value: connectedRemoteB })
    })
    // F3: Even after Host B transitions to connected BEFORE Host B catalog loads,
    // WorkspaceContent MUST NEVER flash local Start with a project.
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Aux' }))

    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote B conversation hydrated cleanly',
      ),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R03: failed Local → Remote activation rolls back cleanly to prior Local session', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    f.holdNextActivations(1)
    fireEvent.click(remoteBtn)
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Local Work Session')

    await act(async () => {
      f.getPendingActivation()?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Host unavailable' },
      })
    })

    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Local Work Session')
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('F3-1: Remote A → Local (pending) → startRemoteSession(A) clears pendingHostSwitch without deadlock and starts creation', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })
    fireEvent.click(remoteBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    const startRemoteBtn = screen.getByRole('button', {
      name: 'Start Remote acme-dev-master/web-portal',
    })

    // Hold both IPC #1 activateHost(null) and IPC #2 activateHost(A).
    f.observedRpcs.length = 0
    f.holdNextActivations(2)
    fireEvent.click(localBtn)
    fireEvent.click(startRemoteBtn)

    const [ipc1Local, ipc2RemoteA] = f.getActivationQueue()
    expect(ipc1Local?.hostId).toBeNull()
    expect(ipc2RemoteA?.hostId).toBe(REMOTE_HOST_A_ID)

    // Main FIFO briefly pushes local for IPC #1, then resolves IPC #2 back to Remote A.
    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    const connectedRemoteA = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      ipc1Local?.deferred.resolve({ ok: true, value: localStatus })
      await Promise.resolve()
    })
    await act(async () => {
      f.emitRemoteStatus(connectedRemoteA)
      ipc2RemoteA?.deferred.resolve({ ok: true, value: connectedRemoteA })
    })

    // No deadlock: prepareSessionCreation ran against remote:A and Start with a project never showed.
    await waitFor(() =>
      expect(
        f.observedRpcs.some(
          (rpc) =>
            rpc.method === 'prepareSessionCreation' &&
            rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
            rpc.targetId === f.remoteProjectId,
        ),
      ).toBe(true),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('F3-2: Remote → Local (+) activation failure rolls back cleanly to prior Remote session', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })
    fireEvent.click(remoteBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    const startLocalBtn = screen.getByRole('button', { name: 'Start Local Pact' })
    f.holdNextActivations(1)
    fireEvent.click(startLocalBtn)

    await act(async () => {
      f.getPendingActivation()?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Failed to switch to local' },
      })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-session-title').textContent).toBe(
        'Pact batch context',
      ),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('F3-3: Remote → Local session click rolls back without deadlock when activateHost(null) returns false', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })
    fireEvent.click(remoteBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    f.holdNextActivations(1)
    fireEvent.click(localBtn)
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Pact batch context')

    await act(async () => {
      f.getPendingActivation()?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Cannot return to local' },
      })
    })

    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Pact batch context')
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R04: clicking + on a remote project from local stays on remote Ready/Creation state without Start with a project flash', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const startRemoteBtn = await screen.findByRole('button', {
      name: 'Start Remote acme-dev-master/web-portal',
    })

    f.holdNextActivations(1)
    fireEvent.click(startRemoteBtn)

    // Before Main pushes connecting(remote:A), stays cleanly on Local Work Session (zero empty flash).
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()

    const connectingStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connecting',
      },
      'connecting',
    )
    act(() => {
      f.emitRemoteStatus(connectingStatus)
    })
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
    expect(screen.getByRole('heading', { name: /acme-dev-master\/web-portal/u })).toBeTruthy()

    const connectedStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(connectedStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: connectedStatus })
    })

    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R04 (Advisory #3): clicking + on a local project from remote switches cleanly without Start with a project flash', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })
    fireEvent.click(remoteBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    const startLocalBtn = screen.getByRole('button', { name: 'Start Local Pact' })
    f.observedRpcs.length = 0
    f.holdNextActivations(1)
    fireEvent.click(startLocalBtn)

    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: localStatus })
    })

    await waitFor(() =>
      expect(
        f.observedRpcs.some(
          (rpc) =>
            rpc.method === 'prepareSessionCreation' &&
            rpc.hostKey === 'local' &&
            rpc.targetId === f.localProjectId,
        ),
      ).toBe(true),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R2-F1 Path A & B: opening Settings during pending activateHost never leaks pendingHostSwitch on failure or subsequent disconnect', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    // Path A: open Settings while activateHost('A') is pending, then activation fails ->
    // closing Settings must NOT strand workspace on host-switch-pending-view and must restore Local session.
    f.holdNextActivations(1)
    fireEvent.click(remoteBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))

    await act(async () => {
      f.getPendingActivation()?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Handshake failed' },
      })
    })

    fireEvent.click(screen.getByRole('button', { name: /Back to app/iu }))
    expect(screen.getByTestId('conversation-session-title').textContent).toBe('Local Work Session')

    // Path B: open Settings during connecting(remote:A), activation succeeds, close Settings,
    // then remote disconnects back to local -> clearRemoteSelectionOnExit runs cleanly (no ghost remote view).
    f.holdNextActivations(1)
    fireEvent.click(screen.getByRole('button', { name: 'Pact batch context' }))
    const connectingStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connecting',
      },
      'connecting',
    )
    act(() => {
      f.emitRemoteStatus(connectingStatus)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))

    const connectedStatus = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(connectedStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: connectedStatus })
    })

    fireEvent.click(screen.getByRole('button', { name: /Back to app/iu }))
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    // Remote disconnects -> Main returns activeHostKey to local.
    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    act(() => {
      f.emitRemoteStatus(localStatus)
    })

    expect(screen.getByTestId('nav-selected-session').textContent).toBe('none')
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R07–R09: Local ↔ Remote switches preserve translucent material, dark theme, text size, and width with ZERO <html> root attribute mutations', async () => {
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-material')
    document.documentElement.removeAttribute('data-text-size')
    document.documentElement.removeAttribute('data-conversation-width')
    document.documentElement.removeAttribute('style')

    const f = createSwitchFixture({
      appearance: {
        theme: 'dark',
        windowMaterial: 'translucent',
        materialOpacity: 72,
        textSize: 'large',
        conversationWidth: 'wide',
      },
    })
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe('dark')
      expect(document.documentElement.dataset.material).toBe('translucent')
      expect(document.documentElement.dataset.textSize).toBe('large')
      expect(document.documentElement.dataset.conversationWidth).toBe('wide')
    })

    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    const rootMutations: string[] = []
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        rootMutations.push(
          `${rec.attributeName ?? ''}=${document.documentElement.getAttribute(rec.attributeName ?? '') ?? ''}`,
        )
      }
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-material',
        'data-theme',
        'data-text-size',
        'data-conversation-width',
        'style',
      ],
    })

    try {
      fireEvent.click(remoteBtn)
      await waitFor(() =>
        expect(screen.getByTestId('conversation-messages').textContent).toContain(
          'Remote conversation hydrated cleanly',
        ),
      )
      fireEvent.click(localBtn)
      await waitFor(() =>
        expect(screen.getByTestId('conversation-messages').textContent).toContain(
          'Local conversation hydrated cleanly',
        ),
      )
      fireEvent.click(remoteBtn)
      await waitFor(() =>
        expect(screen.getByTestId('conversation-messages').textContent).toContain(
          'Remote conversation hydrated cleanly',
        ),
      )
      fireEvent.click(localBtn)
      await waitFor(() =>
        expect(screen.getByTestId('conversation-messages').textContent).toContain(
          'Local conversation hydrated cleanly',
        ),
      )
    } finally {
      observer.disconnect()
    }

    expect(rootMutations).toEqual([])
    expect(document.documentElement.dataset.material).toBe('translucent')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.dataset.textSize).toBe('large')
    expect(document.documentElement.dataset.conversationWidth).toBe('wide')
    expect(f.bridge.getAppearanceSettings).toHaveBeenCalledTimes(1)
  })

  it('R2-F1 native:true: same-epoch native local open during pending remote switch is never rolled back by stale remote failure', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(localBtn)
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    const remoteBtn = await screen.findByRole('button', { name: 'Pact batch context' })

    f.holdNextActivations(2)
    fireEvent.click(remoteBtn)
    await act(async () => {
      f.emitNativeNavigation({
        kind: 'session',
        navigationId: crypto.randomUUID(),
        sessionId: f.localSessionId,
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    const [ipc1Remote, ipc2Local] = f.getActivationQueue()
    expect(ipc1Remote?.hostId).toBe(REMOTE_HOST_A_ID)
    expect(ipc2Local?.hostId).toBeNull()

    // Stale remote activation fails with same userSelectionEpochRef -> switchId prevents clobbering native open.
    await act(async () => {
      ipc1Remote?.deferred.resolve({
        ok: false,
        error: { code: 'CONFLICT', message: 'Superseded' },
      })
    })
    expect(screen.getByTestId('nav-selected-session').textContent).toBe(f.localSessionId)

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      ipc2Local?.deferred.resolve({ ok: true, value: localStatus })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Local conversation hydrated cleanly',
      ),
    )
  })

  it('Review F1: opening Settings while native:true Remote → Local activation is pending keeps Settings open without hijacking', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    f.holdNextActivations(1)
    await act(async () => {
      f.emitNativeNavigation({
        kind: 'session',
        navigationId: crypto.randomUUID(),
        sessionId: f.localSessionId,
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // User opens Settings before activateHost(null) resolves -> must cancel pending native hijack.
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))
    expect(screen.getByRole('button', { name: /Back to app/iu })).toBeTruthy()

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: localStatus })
    })

    expect(screen.getByRole('button', { name: /Back to app/iu })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Back to app/iu }))
    expect(screen.getByTestId('nav-selected-session').textContent).toBe('none')
  })

  it('Review F2: native notification for local Side Chat from Remote A defers applyResolvedSideChat until local host commits (zero cross-host getSessionSettings)', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    f.observedRpcs.length = 0
    f.holdNextActivations(1)
    await act(async () => {
      f.emitNativeNavigation({
        kind: 'session',
        navigationId: crypto.randomUUID(),
        sessionId: f.localSideChatId,
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    // While still on remote:A, local sideChatId MUST NOT leak to remote:A via getSessionSettings.
    const leakedSideChatSettings = f.observedRpcs.filter(
      (rpc) =>
        rpc.method === 'getSessionSettings' &&
        rpc.hostKey === `remote:${REMOTE_HOST_A_ID}` &&
        rpc.targetId === f.localSideChatId,
    )
    expect(leakedSideChatSettings).toEqual([])

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      f.getPendingActivation()?.deferred.resolve({ ok: true, value: localStatus })
    })

    await waitFor(() =>
      expect(
        screen.getAllByTestId('conversation-session-title').map((node) => node.textContent),
      ).toEqual(expect.arrayContaining(['Local Work Session', 'Local Side Chat'])),
    )
    await waitFor(() =>
      expect(
        f.observedRpcs.some(
          (rpc) =>
            rpc.method === 'getConversation' &&
            rpc.hostKey === 'local' &&
            rpc.targetId === f.localSideChatId,
        ),
      ).toBe(true),
    )
  })

  it('Review F4: same-host remote selectSession preempts an in-flight Remote → Local activation so stale local push never wipes remote selection', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    const localBtn = await screen.findByRole('button', { name: 'Local Work Session' })
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('conversation-messages').textContent).toContain(
        'Remote conversation hydrated cleanly',
      ),
    )

    const selectActiveRemote2Btn = screen.getByRole('button', {
      name: 'Select Active Pact second remote',
    })

    // Click Local (hold IPC #1 activateHost(null)), then preempt with same-host remote selectSession.
    f.holdNextActivations(2)
    fireEvent.click(localBtn)
    fireEvent.click(selectActiveRemote2Btn)

    const [ipc1Local, ipc2RemoteA] = f.getActivationQueue()
    expect(ipc1Local?.hostId).toBeNull()
    expect(ipc2RemoteA?.hostId).toBe(REMOTE_HOST_A_ID)

    const localStatus = f.makeStatus(
      {
        hostKey: 'local',
        kind: 'local',
        hostPlatform: 'darwin',
        connectionState: 'connected',
      },
      'disconnected',
    )
    const connectedRemoteA = f.makeStatus(
      {
        hostKey: `remote:${REMOTE_HOST_A_ID}`,
        kind: 'remote',
        hostId: REMOTE_HOST_A_ID,
        hostName: 'Workstation-Win',
        hostPlatform: 'win32',
        connectionState: 'connected',
      },
      'connected',
    )
    await act(async () => {
      f.emitRemoteStatus(localStatus)
      ipc1Local?.deferred.resolve({ ok: true, value: localStatus })
      await Promise.resolve()
    })
    await act(async () => {
      f.emitRemoteStatus(connectedRemoteA)
      ipc2RemoteA?.deferred.resolve({ ok: true, value: connectedRemoteA })
    })

    await waitFor(() =>
      expect(screen.getByTestId('conversation-session-title').textContent).toBe(
        'Pact second remote',
      ),
    )
    expect(screen.queryByRole('heading', { name: 'Start with a project' })).toBeNull()
  })

  it('R06: genuine empty local workspace with zero projects still renders Start with a project', async () => {
    const f = createSwitchFixture({ emptyLocalProjects: true })
    f.renderApp()

    expect(await screen.findByRole('heading', { name: 'Start with a project' })).toBeTruthy()
  })

  it('S2-F6: clicking a Local sidebar session that shares the exact same UUID as the active Remote session switches back to Local', async () => {
    const f = createSwitchFixture({ shareLocalRemoteSessionId: true })
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('nav-active-host-key').textContent).toBe(
        `remote:${REMOTE_HOST_A_ID}`,
      ),
    )

    // Click the Local sidebar row whose UUID equals the active Remote session UUID.
    fireEvent.click(screen.getByRole('button', { name: 'Local Work Session' }))
    await waitFor(() => expect(screen.getByTestId('nav-active-host-key').textContent).toBe('local'))
    expect(f.bridge.activateRemoteHost).toHaveBeenLastCalledWith({ hostId: null })
  })

  it('R04 (F4): reconnecting active remote host A(connected -> disconnected -> connected) triggers readRemoteHostCatalog exactly once', async () => {
    const f = createSwitchFixture()
    f.renderApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('conversation-session-title').textContent).toBe(
        'Pact batch context',
      ),
    )

    const readMock = vi.mocked(f.bridge.readRemoteHostCatalog!)
    readMock.mockClear()

    // Drop active host A -> disconnected, then reconnect -> connected
    await act(async () => {
      f.emitRemoteStatus(
        f.makeStatus(
          {
            hostKey: `remote:${REMOTE_HOST_A_ID}`,
            kind: 'remote',
            hostId: REMOTE_HOST_A_ID,
            hostName: 'Workstation-Win',
            hostPlatform: 'win32',
            connectionState: 'disconnected',
          },
          'disconnected',
        ),
      )
      await Promise.resolve()
    })
    await act(async () => {
      f.emitRemoteStatus(
        f.makeStatus(
          {
            hostKey: `remote:${REMOTE_HOST_A_ID}`,
            kind: 'remote',
            hostId: REMOTE_HOST_A_ID,
            hostName: 'Workstation-Win',
            hostPlatform: 'win32',
            connectionState: 'connected',
          },
          'connected',
        ),
      )
      await Promise.resolve()
    })

    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(readMock).toHaveBeenCalledWith({ deviceId: REMOTE_HOST_A_ID })
  })

  it('R02 (F2): switching A(S_A) -> B(S_B) with synchronous Host B catalog refresh retains S_B and never retains a colliding S_A from Host A', async () => {
    const f = createSwitchFixture({ includeHostB: true })
    const readMock = vi.mocked(f.bridge.readRemoteHostCatalog!)
    const origRead = readMock.getMockImplementation()!
    const origA = await origRead({ deviceId: REMOTE_HOST_A_ID })
    const origB = await origRead({ deviceId: REMOTE_HOST_B_ID })
    if (!origA.ok || !origB.ok) throw new Error('expected remote catalogs')
    const catalogA = origA.value
    const catalogB = origB.value
    const hostBSessionB = catalogB.sessions[0]!
    const collidingSessionId = catalogA.sessions[0]!.id
    const collidingOnHostB: CollaborationSession = {
      ...hostBSessionB,
      id: collidingSessionId,
      title: 'Colliding UUID On Host B',
    }
    let bReadCount = 0
    readMock.mockImplementation(async ({ deviceId }) => {
      if (deviceId === REMOTE_HOST_B_ID) {
        bReadCount += 1
        // First read includes both S_B and colliding S_A; second read omits both (simulating pagination).
        if (bReadCount === 1) {
          return {
            ok: true,
            value: {
              ...catalogB,
              sessions: [hostBSessionB, collidingOnHostB],
            },
          }
        }
        return {
          ok: true,
          value: {
            ...catalogB,
            sessions: [],
          },
        }
      }
      return { ok: true, value: catalogA }
    })

    f.renderApp()

    // Select S_A on Host A first
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Workstation-Win' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Pact batch context' }))
    await waitFor(() =>
      expect(screen.getByTestId('nav-active-host-key').textContent).toBe(
        `remote:${REMOTE_HOST_A_ID}`,
      ),
    )

    // Load Host B catalog once so both S_B and colliding S_A exist in Host B's previous snapshot
    fireEvent.click(screen.getByRole('button', { name: 'Expand Workstation-Aux' }))
    await waitFor(() => expect(bReadCount).toBe(1))

    // Directly switch A(S_A) -> B(S_B); simulate immediate Host B reconnect refresh returning empty page
    fireEvent.click(screen.getByRole('button', { name: 'Direct Select Remote B Session' }))
    await waitFor(() =>
      expect(screen.getByTestId('nav-active-host-key').textContent).toBe(
        `remote:${REMOTE_HOST_B_ID}`,
      ),
    )
    await act(async () => {
      f.emitRemoteStatus(
        f.makeStatus(
          {
            hostKey: `remote:${REMOTE_HOST_B_ID}`,
            kind: 'remote',
            hostId: REMOTE_HOST_B_ID,
            hostName: 'Workstation-Aux',
            hostPlatform: 'linux',
            connectionState: 'disconnected',
          },
          'disconnected',
          'disconnected',
        ),
      )
      await Promise.resolve()
    })
    await act(async () => {
      f.emitRemoteStatus(
        f.makeStatus(
          {
            hostKey: `remote:${REMOTE_HOST_B_ID}`,
            kind: 'remote',
            hostId: REMOTE_HOST_B_ID,
            hostName: 'Workstation-Aux',
            hostPlatform: 'linux',
            connectionState: 'connected',
          },
          'disconnected',
          'connected',
        ),
      )
      await Promise.resolve()
    })

    await waitFor(() => expect(bReadCount).toBeGreaterThanOrEqual(2))
    await waitFor(() => {
      expect(screen.getByTestId('nav-selected-session').textContent).toBe(hostBSessionB.id)
      expect(screen.getByTestId('conversation-session-title').textContent).toBe('Remote B Session')
    })
    expect(screen.queryByText('Colliding UUID On Host B')).toBeNull()
  })
})
