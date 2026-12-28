// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  LocaleSnapshot,
  RemoteControlStatus,
  RemoteHostCatalogSnapshot,
  RpcResult,
  SessionControlActionSummary,
  SupportedUiLocale,
} from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'
import type { SessionWorkspaceFlow } from './useSessionWorkspace'
import type { WorkspaceViewProps } from './WorkspaceView'

import { useRemoteControl } from '../../app/useRemoteControl'
import { LocaleProvider } from '../../i18n/LocaleProvider'
import { SessionControlReceiptList } from '../conversation/SessionControlReceiptRow'
import { MemoizedWorkspaceContent } from './WorkspaceContent'

const HOST_ID = '11111111111111111111111111111111'
const HOST_NAME = 'Studio-Mac-mini'

function setLocaleBridge(locale: SupportedUiLocale): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  const bridge: Partial<DesktopBridge> = {
    getClientEnvironment: () => ({
      kind: 'web',
      hasLocalWorkspace: false,
      isStandalonePwa: false,
    }),
    getLocaleSettings: async () => ({ ok: true, value: snapshot }),
    updateLocaleSettings: async () => ({ ok: true, value: snapshot }),
    onLocaleChanged: () => () => undefined,
  }
  Reflect.set(window, 'pact', bridge)
}

function makeRemoteControl(overrides: Partial<RemoteControlFlow>): RemoteControlFlow {
  const hostId = overrides.activeHost?.hostId ?? HOST_ID
  const defaultCatalogState = {
    [hostId]: {
      snapshot: overrides.remoteCatalog,
      loading: Boolean(overrides.remoteCatalogLoading),
      error: overrides.remoteCatalogError,
    },
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal remote control projection fixture for WorkspaceContent state tests.
  return {
    isRemoteActive: true,
    activeHostKey: `remote:${HOST_ID}`,
    activeHost: {
      hostKey: `remote:${HOST_ID}`,
      kind: 'remote',
      hostId: HOST_ID,
      hostName: HOST_NAME,
      hostPlatform: 'darwin',
      connectionState: 'connected',
    },
    remoteCatalog: undefined,
    remoteCatalogLoading: false,
    remoteCatalogError: undefined,
    catalogStateByHostId: defaultCatalogState,
    refreshRemoteHostCatalog: vi.fn<RemoteControlFlow['refreshRemoteHostCatalog']>(
      async () => undefined,
    ),
    reconnectHost: vi.fn<RemoteControlFlow['reconnectHost']>(async () => undefined),
    ...overrides,
  } as unknown as RemoteControlFlow
}

function makeWorkspaceProps(remoteControl: RemoteControlFlow): WorkspaceViewProps {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal workspace projection fixture for WorkspaceContent empty/error/loading tests.
  const sessionWorkspace = {
    catalog: undefined,
    loading: false,
    creating: false,
    savingSettings: false,
  } as unknown as SessionWorkspaceFlow

  const partial: Partial<WorkspaceViewProps> = {
    projects: [],
    sessions: [],
    sessionWorkspace,
    loading: false,
    sessionsLoading: false,
    adding: false,
    creatingSession: false,
    savingSessionSettings: false,
    onAddProject: () => undefined,
    onStartSession: () => undefined,
    onOpenSettings: () => undefined,
    onRetry: () => undefined,
    onRetrySessions: () => undefined,
    settingsButtonRef: createRef<HTMLButtonElement>(),
    remoteControl,
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only empty/error/loading WorkspaceContent branches execute in this suite.
  return partial as WorkspaceViewProps
}

function renderContent(remoteControl: RemoteControlFlow, locale: SupportedUiLocale = 'en') {
  setLocaleBridge(locale)
  const props = makeWorkspaceProps(remoteControl)
  return render(
    <LocaleProvider>
      <MemoizedWorkspaceContent
        props={props}
        selectedSession={undefined}
        creatingProject={undefined}
        activeProject={undefined}
        isChangesActive={false}
        terminalMaximized={false}
        onRegisterShowCurrentPlan={() => undefined}
        onRegisterCanAttachTerminal={() => undefined}
        onRequestRestoreCheckpoint={() => undefined}
        onUndoWorkspaceChanges={async () => false}
        planPane={{
          host: null,
          available: false,
          open: false,
          expanded: false,
          onExpandedChange: () => undefined,
          onAvailable: () => undefined,
          onOpen: () => undefined,
          onClose: () => undefined,
          restoreFocusRef: createRef<HTMLButtonElement>(),
        }}
        onArchiveAndCleanWorktree={() => undefined}
      />
    </LocaleProvider>,
  )
}

describe('WorkspaceContent remote catalog convergence (R3)', () => {
  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(window, 'pact')
  })

  it('exits infinite loading when remoteCatalogError is set and wires Retry to refreshRemoteHostCatalog (en + zh-Hans)', async () => {
    const refreshRemoteHostCatalog = vi.fn<RemoteControlFlow['refreshRemoteHostCatalog']>(
      async () => undefined,
    )
    renderContent(
      makeRemoteControl({
        remoteCatalog: undefined,
        remoteCatalogLoading: false,
        remoteCatalogError: 'Remote host returned an unexpected response.',
        refreshRemoteHostCatalog,
      }),
      'en',
    )

    expect(screen.queryByText('Loading projects')).toBeNull()
    const notice = screen.getByTestId('remote-catalog-error-notice')
    expect(notice.textContent).toContain(`Unable to reach ${HOST_NAME}.`)
    fireEvent.click(screen.getByTestId('remote-catalog-retry-button'))
    expect(refreshRemoteHostCatalog).toHaveBeenCalledTimes(1)
    expect(refreshRemoteHostCatalog).toHaveBeenCalledWith(HOST_ID)

    cleanup()
    const refreshZh = vi.fn<RemoteControlFlow['refreshRemoteHostCatalog']>(async () => undefined)
    renderContent(
      makeRemoteControl({
        remoteCatalog: undefined,
        remoteCatalogLoading: false,
        remoteCatalogError: 'Remote host returned an unexpected response.',
        refreshRemoteHostCatalog: refreshZh,
      }),
      'zh-Hans',
    )
    await waitFor(() => {
      expect(screen.getByTestId('remote-catalog-error-notice').textContent).toContain(
        `暂时无法连接 ${HOST_NAME}。`,
      )
    })
    expect(screen.queryByText('正在加载项目')).toBeNull()
    fireEvent.click(screen.getByTestId('remote-catalog-retry-button'))
    expect(refreshZh).toHaveBeenCalledWith(HOST_ID)
  })

  it('renders localized empty state when connected remote host has zero projects', async () => {
    const emptyCatalog = {
      hostId: HOST_ID,
      hostName: HOST_NAME,
      hostPlatform: 'darwin' as const,
      connectionState: 'connected' as const,
      projects: [],
      sessions: [],
    }
    renderContent(
      makeRemoteControl({
        remoteCatalog: emptyCatalog,
        remoteCatalogLoading: false,
        remoteCatalogError: undefined,
      }),
      'en',
    )

    expect(screen.queryByText('Loading projects')).toBeNull()
    expect(screen.getByTestId('remote-catalog-empty-notice').textContent).toContain(
      'No projects on this computer yet.',
    )

    cleanup()
    renderContent(
      makeRemoteControl({
        remoteCatalog: emptyCatalog,
        remoteCatalogLoading: false,
        remoteCatalogError: undefined,
      }),
      'zh-Hans',
    )
    await waitFor(() => {
      expect(screen.getByTestId('remote-catalog-empty-notice').textContent).toContain(
        '这台电脑还没有项目。',
      )
    })
  })

  it('renders RemoteComposerConnectionNotice with reconnect button when remote host is disconnected', () => {
    const reconnectHost = vi.fn<RemoteControlFlow['reconnectHost']>(async () => undefined)
    renderContent(
      makeRemoteControl({
        activeHost: {
          hostKey: `remote:${HOST_ID}`,
          kind: 'remote',
          hostId: HOST_ID,
          hostName: HOST_NAME,
          hostPlatform: 'darwin',
          connectionState: 'disconnected',
        },
        remoteCatalog: undefined,
        remoteCatalogLoading: false,
        remoteCatalogError: undefined,
        reconnectHost,
      }),
      'en',
    )

    expect(screen.queryByText('Loading projects')).toBeNull()
    expect(screen.getByTestId('remote-composer-connection-notice')).toBeTruthy()
    fireEvent.click(screen.getByTestId('remote-composer-reconnect-button'))
    expect(reconnectHost).toHaveBeenCalledWith(HOST_ID)
  })

  it('shows Loading projects without flashing empty state while connected host has not fetched catalog yet', () => {
    renderContent(
      makeRemoteControl({
        remoteCatalog: undefined,
        remoteCatalogLoading: false,
        remoteCatalogError: undefined,
      }),
      'en',
    )

    expect(screen.getByText('Loading projects')).toBeTruthy()
    expect(screen.queryByTestId('remote-catalog-empty-notice')).toBeNull()
    expect(screen.queryByTestId('remote-catalog-error-notice')).toBeNull()
  })

  it('useRemoteControl integration: normalizes empty catalog error, ignores 30s latencyMs pong heartbeats, and isolates errors across host switches', async () => {
    const hostA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const hostB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    let statusListener: ((status: RemoteControlStatus) => void) | undefined

    const makeStatus = (
      activeHostId: string,
      activeHostName: string,
      latencyMs: number,
    ): RemoteControlStatus => ({
      relayConfigured: true,
      relayUrl: 'wss://relay.example.test/v1',
      hasRelayToken: true,
      relayConnected: true,
      hostEnabled: false,
      hostPlatform: 'darwin',
      authorizedClients: [],
      addedHosts: [
        {
          hostId: hostA,
          name: 'Mac-Host-A',
          platform: 'darwin',
          ed25519PublicKey: 'A'.repeat(43),
          x25519PublicKey: 'B'.repeat(43),
          pairedAt: '2026-12-26T12:00:00.000Z',
          connectionState: 'connected',
          latencyMs,
        },
        {
          hostId: hostB,
          name: 'Win-Host-B',
          platform: 'win32',
          ed25519PublicKey: 'C'.repeat(43),
          x25519PublicKey: 'D'.repeat(43),
          pairedAt: '2026-12-26T12:00:00.000Z',
          connectionState: 'connected',
          latencyMs,
        },
      ],
      activeHost: {
        hostKey: `remote:${activeHostId}`,
        kind: 'remote',
        hostId: activeHostId,
        hostName: activeHostName,
        hostPlatform: activeHostId === hostA ? 'darwin' : 'win32',
        connectionState: 'connected',
        latencyMs,
      },
    })

    const readRemoteHostCatalog = vi.fn<
      (input: { deviceId: string }) => Promise<RpcResult<RemoteHostCatalogSnapshot>>
    >(async ({ deviceId }) => {
      if (deviceId === hostA) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: '' },
        }
      }
      return {
        ok: true,
        value: {
          hostId: hostB,
          hostName: 'Win-Host-B',
          hostPlatform: 'win32',
          connectionState: 'connected',
          projects: [],
          sessions: [],
        },
      }
    })

    const enSnapshot: LocaleSnapshot = {
      requested: { preference: 'en', revision: 1 },
      effective: { locale: 'en', systemLocale: 'en', direction: 'ltr', revision: 1 },
    }
    const bridge: Partial<DesktopBridge> = {
      getClientEnvironment: () => ({
        kind: 'web',
        hasLocalWorkspace: false,
        isStandalonePwa: false,
      }),
      getLocaleSettings: async () => ({ ok: true, value: enSnapshot }),
      updateLocaleSettings: async () => ({ ok: true, value: enSnapshot }),
      onLocaleChanged: () => () => undefined,
      getRemoteControlStatus: async () => ({
        ok: true,
        value: makeStatus(hostA, 'Mac-Host-A', 20),
      }),
      onRemoteControlChanged: (listener) => {
        statusListener = listener
        return () => {
          statusListener = undefined
        }
      },
      onRemoteHostCatalogChanged: () => () => undefined,
      readRemoteHostCatalog,
    }
    Reflect.set(window, 'pact', bridge)

    function LiveHarness(): React.JSX.Element {
      const remoteControl = useRemoteControl()
      const props = makeWorkspaceProps(remoteControl)
      return (
        <MemoizedWorkspaceContent
          props={props}
          selectedSession={undefined}
          creatingProject={undefined}
          activeProject={undefined}
          isChangesActive={false}
          terminalMaximized={false}
          onRegisterShowCurrentPlan={() => undefined}
          onRegisterCanAttachTerminal={() => undefined}
          onRequestRestoreCheckpoint={() => undefined}
          onUndoWorkspaceChanges={async () => false}
          planPane={{
            host: null,
            available: false,
            open: false,
            expanded: false,
            onExpandedChange: () => undefined,
            onAvailable: () => undefined,
            onOpen: () => undefined,
            onClose: () => undefined,
            restoreFocusRef: createRef<HTMLButtonElement>(),
          }}
          onArchiveAndCleanWorktree={() => undefined}
        />
      )
    }

    const queryClient = new QueryClient()
    render(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>
          <LiveHarness />
        </LocaleProvider>
      </QueryClientProvider>,
    )

    // Empty error message still settles to error notice (never deadlocks in Loading projects);
    // Web boot concurrently hydrates both connected hosts (1 call each).
    await waitFor(() => {
      expect(screen.getByTestId('remote-catalog-error-notice').textContent).toContain(
        'Unable to reach Mac-Host-A.',
      )
      expect(readRemoteHostCatalog).toHaveBeenCalledWith({ deviceId: hostA })
      expect(readRemoteHostCatalog).toHaveBeenCalledWith({ deviceId: hostB })
    })
    expect(screen.queryByText('Loading projects')).toBeNull()
    expect(readRemoteHostCatalog).toHaveBeenCalledTimes(2)

    // Simulated 30s session.pong heartbeats updating latencyMs MUST NOT re-trigger catalog fetch
    act(() => {
      statusListener?.(makeStatus(hostA, 'Mac-Host-A', 35))
      statusListener?.(makeStatus(hostA, 'Mac-Host-A', 48))
      statusListener?.(makeStatus(hostA, 'Mac-Host-A', 61))
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(readRemoteHostCatalog).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('remote-catalog-error-notice').textContent).toContain(
      'Unable to reach Mac-Host-A.',
    )

    // Switching from failed Host A to already-warm Host B clears Host A error immediately without re-fetching
    act(() => {
      statusListener?.(makeStatus(hostB, 'Win-Host-B', 25))
    })
    expect(screen.queryByTestId('remote-catalog-error-notice')).toBeNull()
    await waitFor(() => {
      expect(screen.getByTestId('remote-catalog-empty-notice').textContent).toContain(
        'No projects on this computer yet.',
      )
    })
    expect(readRemoteHostCatalog).toHaveBeenCalledTimes(2)
    queryClient.clear()
  })

  it('renders dev enter_worktree receipt cleanly in en and zh-Hans without falling back to send_session_message', async () => {
    const enterWorktreeAction: SessionControlActionSummary = {
      id: '44444444-4444-4444-8444-444444444444',
      sourceSessionId: '33333333-3333-4333-8333-333333333333',
      sourceRunId: '77777777-7777-4777-8777-777777777777',
      sourceMessageId: null,
      kind: 'enter_worktree',
      status: 'completed',
      targetProjectId: '22222222-2222-4222-8222-222222222222',
      targetProjectName: 'Pact',
      targetSessionId: null,
      targetSessionTitle: 'pact/promote-from-main',
      crossProject: false,
      summary: {
        worktreeAttached: true,
        worktreeBranch: 'pact/promote-from-main',
        worktreeId: '55555555-5555-4555-8555-555555555555',
        worktreeBaseRef: 'dev',
        copiedDirtyFileCount: 2,
        promotionSource: 'user',
      },
      hopDepth: 0,
      deliveredMessageId: null,
      createdAt: '2026-12-26T12:00:00.000Z',
    }
    const onOpenSession = vi.fn<(sessionId: string, projectId?: string) => void>()

    setLocaleBridge('en')
    const { container } = render(
      <LocaleProvider>
        <SessionControlReceiptList actions={[enterWorktreeAction]} onOpenSession={onOpenSession} />
      </LocaleProvider>,
    )
    expect(container.textContent).toContain('Switched to worktree')
    expect(container.textContent).toContain('pact/promote-from-main')
    expect(container.textContent).toContain('from dev')
    expect(container.textContent).toContain('2 changes carried over')
    expect(container.textContent).not.toContain('Sent to')

    fireEvent.click(screen.getByRole('button', { name: /Switched to worktree/iu }))
    expect(container.textContent).toContain('Base: dev')
    expect(container.textContent).toContain('Conversation context carries over automatically.')
    expect(onOpenSession).not.toHaveBeenCalled()

    cleanup()
    setLocaleBridge('zh-Hans')
    const { container: zhContainer } = render(
      <LocaleProvider>
        <SessionControlReceiptList actions={[enterWorktreeAction]} onOpenSession={onOpenSession} />
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(zhContainer.textContent).toContain('已切入 Worktree')
    })
    expect(zhContainer.textContent).toContain('pact/promote-from-main')
    expect(zhContainer.textContent).toContain('基于 dev')
    expect(zhContainer.textContent).toContain('已带入 2 处改动')
    expect(zhContainer.textContent).not.toContain('已发送给')

    fireEvent.click(screen.getByRole('button', { name: /已切入 Worktree/iu }))
    expect(zhContainer.textContent).toContain('基准：dev')
    expect(zhContainer.textContent).toContain('当前对话上下文自动延续。')
    expect(onOpenSession).not.toHaveBeenCalled()
  })
})
