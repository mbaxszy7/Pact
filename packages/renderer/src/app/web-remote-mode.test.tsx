// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge, RemoteControlStatus, RuntimePreparation } from '@pact/contracts'

import App from '../App'
import { buildSandboxedHtmlSrcdoc } from '../components/conversation/rich-media/html-sandbox'
import { HtmlSandboxEmbed } from '../components/conversation/rich-media/HtmlSandboxEmbed'
import {
  clearWorkspaceImageCache,
  getWorkspaceImageSchedulerStatsForTests,
  invalidateRemoteWorkspaceMediaCache,
  LocalImageLightbox,
  resetWorkspaceImageCacheForTests,
  subscribeSharedProjectImageRead,
} from '../components/conversation/rich-media/WorkspaceImageEmbed'
import { LocaleProvider } from '../i18n/LocaleProvider'
import { createRendererQueryClient } from '../query-client'
import {
  dehydrateStreamedImagePreviewPayloads,
  EMPTY_PREVIEW_WORKBENCH_STATE,
  estimatePreviewTabPayloadBytes,
  openFilePreviewTab,
  resolvePreviewTabRequest,
} from './preview-tabs'

const HOST_ID = 'a'.repeat(32)
const SESSION_ID = '11111111-1111-4111-8111-111111111111'

function createWebBridgeStub(overrides?: {
  readonly remoteStatus?: RemoteControlStatus
  readonly remotePreparation?: RuntimePreparation
  readonly releaseProjectImageLease?: (leaseId: string) => void
  readonly readProjectImage?: DesktopBridge['readProjectImage']
}) {
  const localCalls = {
    getRuntimePreparation: [] as unknown[],
    getProjectCatalog: 0,
    getUpdateState: 0,
    getNativeQuitState: 0,
    getProviderUsage: 0,
  }
  const status: RemoteControlStatus = overrides?.remoteStatus ?? {
    relayConfigured: false,
    hasRelayToken: false,
    relayConnected: false,
    hostEnabled: false,
    hostPlatform: 'linux',
    terminalAccess: 'readonly',
    authorizedClients: [],
    addedHosts: [],
    activeHost: {
      hostKey: 'none',
      kind: 'local',
      hostPlatform: 'linux',
      connectionState: 'disconnected',
    },
  }
  const bridge: Partial<DesktopBridge> = {
    getClientEnvironment: () => ({ kind: 'web' as const, hasLocalWorkspace: false as const }),
    getAppInfo: async () => ({
      ok: true as const,
      value: {
        name: 'Pact',
        version: '0.4.0',
        platform: 'darwin' as const,
        arch: 'arm64',
        packaged: false,
      },
    }),
    getLocaleSettings: async () => ({
      ok: true as const,
      value: {
        requested: { preference: 'en' as const, revision: 1 },
        effective: {
          locale: 'en' as const,
          systemLocale: 'en' as const,
          direction: 'ltr' as const,
          revision: 1,
        },
      },
    }),
    updateLocaleSettings: async () => ({
      ok: true as const,
      value: {
        requested: { preference: 'en' as const, revision: 1 },
        effective: {
          locale: 'en' as const,
          systemLocale: 'en' as const,
          direction: 'ltr' as const,
          revision: 1,
        },
      },
    }),
    onLocaleChanged: () => () => undefined,
    getAppearanceSettings: async () => ({
      ok: true as const,
      value: {
        requested: {
          theme: 'system' as const,
          windowMaterial: 'solid' as const,
          materialOpacity: 100,
          textSize: 'default' as const,
          conversationWidth: 'standard' as const,
          revision: 1,
        },
        effective: {
          theme: 'light' as const,
          windowMaterial: 'solid' as const,
          restartRequired: false,
          revision: 1,
        },
        projectionVersion: 1,
      },
    }),
    onAppearanceSettingsChanged: () => () => undefined,
    updateAppearanceSettings: async () => ({
      ok: false as const,
      error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'unused' },
    }),
    resetAppearanceSettings: async () => ({
      ok: false as const,
      error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'unused' },
    }),
    getRemoteControlStatus: async () => ({ ok: true as const, value: status }),
    onRemoteControlChanged: () => () => undefined,
    onRemoteHostCatalogChanged: () => () => undefined,
    onSessionCatalogChanged: () => () => undefined,
    onConversationChanged: () => () => undefined,
    onTerminalOutput: () => () => undefined,
    onTerminalState: () => () => undefined,
    onRuntimePreparationInvalidated: () => () => undefined,
    onSessionReminderChanged: () => () => undefined,
    onComposerEditCommand: () => () => undefined,
    onNativeNavigationChanged: () => () => undefined,
    getNativeNavigation: async () => ({ ok: true as const, value: null }),
    acknowledgeNativeNavigation: async () => ({
      ok: true as const,
      value: { acknowledged: true as const },
    }),
    getNativeQuitState: async () => {
      localCalls.getNativeQuitState += 1
      return { ok: true as const, value: null }
    },
    onNativeQuitStateChanged: () => () => undefined,
    getUpdateState: async () => {
      localCalls.getUpdateState += 1
      return { ok: false as const, error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'web' } }
    },
    onUpdateStateChanged: () => () => undefined,
    getProviderUsage: async () => {
      localCalls.getProviderUsage += 1
      return { ok: false as const, error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'web' } }
    },
    getProjectCatalog: async () => {
      localCalls.getProjectCatalog += 1
      return { ok: true as const, value: { projects: [] } }
    },
    getRuntimePreparation: async (input?: unknown) => {
      localCalls.getRuntimePreparation.push(input)
      if (overrides?.remotePreparation) {
        return { ok: true as const, value: overrides.remotePreparation }
      }
      return {
        ok: false as const,
        error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'none' },
      }
    },
    readRemoteHostCatalog: async () => ({
      ok: true as const,
      value: {
        hostId: HOST_ID,
        hostName: 'Mac Studio',
        hostPlatform: 'darwin' as const,
        connectionState: 'connected' as const,
        projects: [],
        sessions: [],
        groups: [],
        readyAgents: [],
      },
    }),
    ...(overrides?.releaseProjectImageLease
      ? { releaseProjectImageLease: overrides.releaseProjectImageLease }
      : {}),
    ...(overrides?.readProjectImage ? { readProjectImage: overrides.readProjectImage } : {}),
    webSession: {
      getAuthMode: () => 'password' as const,
      isTemporaryDevice: () => true,
      signOut: async () => undefined,
      forgetBrowser: async () => undefined,
      canInstallPwa: () => true,
      isPwaInstalled: () => false,
      isIosSafari: () => false,
      promptInstallPwa: async () => 'accepted' as const,
      notificationsSupported: () => true,
      getNotificationPermission: () => 'default' as const,
      isNotificationsEnabled: () => false,
      setNotificationsEnabled: async () => true,
    },
  }
  return { bridge, localCalls }
}

function installWebBridge(bridge: Partial<DesktopBridge>): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  Object.defineProperty(window, 'pact', {
    value: bridge,
    configurable: true,
    writable: true,
  })
}

describe('Stage 3b web pure-remote mode, leased media & sandbox pushdown', () => {
  afterEach(() => {
    cleanup()
    resetWorkspaceImageCacheForTests()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('serves HtmlSandboxEmbed via /__pact_sandbox/frame on web without invoking parent DOMParser', async () => {
    const { bridge } = createWebBridgeStub()
    installWebBridge(bridge)
    const domParserSpy = vi.spyOn(window, 'DOMParser')

    const { container } = render(
      <LocaleProvider>
        <HtmlSandboxEmbed html="<p>Untrusted</p>" fullHeight />
      </LocaleProvider>,
    )
    const iframe = container.querySelector('iframe')!
    expect(iframe.getAttribute('src')).toBe('/__pact_sandbox/frame')
    expect(domParserSpy).not.toHaveBeenCalled()

    const posted: unknown[] = []
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => {
      posted.push(msg)
    })
    window.dispatchEvent(
      new MessageEvent('message', {
        source: iframe.contentWindow,
        data: { type: 'pact-sandbox-ready' },
      }),
    )
    const renderMsg = posted.find(
      (m) => typeof m === 'object' && m !== null && Reflect.get(m, 'type') === 'pact-render',
    )
    expect(renderMsg).toMatchObject({
      type: 'pact-render',
      rawHtml: '<p>Untrusted</p>',
      fullHeight: true,
    })
    expect(domParserSpy).not.toHaveBeenCalled()
  })

  it('bills leased blob ProjectImage real bytes against 16 MiB embed LRU and releases leases on eviction & disconnect', async () => {
    const released: string[] = []
    let counter = 0
    const { bridge } = createWebBridgeStub({
      releaseProjectImageLease: (id) => released.push(id),
      readProjectImage: async ({ sessionId, path }) => {
        counter += 1
        return {
          ok: true,
          value: {
            sessionId,
            relativePath: path,
            absolutePath: `/repo/${path}`,
            mimeType: 'image/png',
            byteLength: 9 * 1024 * 1024,
            mediaUrl: `blob:https://pact.example/11111111-1111-4111-8111-11111111111${counter}`,
            mediaLease: {
              kind: 'leased' as const,
              resourceId: `lease-${counter}`,
              residentBytes: 9 * 1024 * 1024,
              connectionBound: true,
            },
            width: 1000,
            height: 1000,
          },
        }
      },
    })
    installWebBridge(bridge)

    const sub1 = subscribeSharedProjectImageRead('k1', SESSION_ID, 'a.png', false)
    expect(sub1.status).toBe('subscribed')
    if (sub1.status !== 'subscribed') return
    const res1 = await sub1.promise
    expect(res1.ok).toBe(true)
    expect(getWorkspaceImageSchedulerStatsForTests().cacheBytes).toBe(9 * 1024 * 1024)

    // Second 9 MiB blob image exceeds 16 MiB embed LRU -> evicts lease-1 deterministically
    const sub2 = subscribeSharedProjectImageRead('k2', SESSION_ID, 'b.png', false)
    expect(sub2.status).toBe('subscribed')
    if (sub2.status !== 'subscribed') return
    const res2 = await sub2.promise
    expect(res2.ok).toBe(true)
    expect(released).toEqual(['lease-1'])
    expect(getWorkspaceImageSchedulerStatsForTests().cacheBytes).toBe(9 * 1024 * 1024)

    // Disconnect purges connection-bound blob entry and releases lease-2
    invalidateRemoteWorkspaceMediaCache('disconnected')
    expect(released).toEqual(['lease-1', 'lease-2'])
    expect(getWorkspaceImageSchedulerStatsForTests().cacheEntries).toBe(0)
  })

  it('boots pure-remote web workspace with zero local RPCs, onboarding card, web-only settings, and remote firstUse notice', async () => {
    const { bridge, localCalls } = createWebBridgeStub()
    installWebBridge(bridge)
    const qc = createRendererQueryClient()

    render(
      <LocaleProvider>
        <QueryClientProvider client={qc}>
          <App />
        </QueryClientProvider>
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(document.querySelector('[data-pact-web-onboarding]')).not.toBeNull()
    })
    expect(localCalls.getRuntimePreparation).toHaveLength(0)
    expect(localCalls.getProjectCatalog).toBe(0)
    expect(localCalls.getUpdateState).toBe(0)
    expect(localCalls.getNativeQuitState).toBe(0)
    expect(localCalls.getProviderUsage).toBe(0)

    // Open Settings via Web onboarding button -> only Remote control & Appearance visible, Host card hidden, Web Session card visible
    fireEvent.click(screen.getByRole('button', { name: /Configure relay/iu }))
    await waitFor(() => {
      expect(document.querySelector('[data-pact-web-session-card]')).not.toBeNull()
    })
    expect(screen.queryByRole('button', { name: /Agent CLIs/iu })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Skills$/iu })).toBeNull()
    expect(screen.queryByRole('button', { name: /About & updates/iu })).toBeNull()
    expect(screen.queryByLabelText(/Allow remote connections to this computer/iu)).toBeNull()

    // Switch to Appearance -> Window background / material card is hidden on Web,
    // Restore defaults is disabled for default web settings, and document material is solid.
    fireEvent.click(screen.getByRole('button', { name: /Appearance/iu }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Restore defaults/iu })).not.toBeNull()
    })
    expect(screen.queryByText(/Window background/iu)).toBeNull()
    expect(screen.getByRole('button', { name: /Restore defaults/iu })).toHaveProperty(
      'disabled',
      true,
    )
    expect(document.documentElement.dataset.material).toBe('solid')

    cleanup()

    // F1: buildSandboxedHtmlSrcdoc strips <noscript> mXSS payload cleanly
    const sanitizedSrcdoc = buildSandboxedHtmlSrcdoc(
      '<!doctype html><html><body><noscript><p title="</noscript><meta http-equiv=refresh content=\'0;url=https://evil.example\'>"></p></noscript><p>Ok</p></body></html>',
      { theme: 'light', token: 'test-nonce-1', fullHeight: false },
    )
    expect(sanitizedSrcdoc).toContain('<p>Ok</p>')
    expect(sanitizedSrcdoc).not.toContain('<noscript')
    expect(sanitizedSrcdoc).not.toContain('evil.example')

    // F2: in-flight read invalidated mid-request still releases returned lease; Lightbox pins lease until closed
    const releasedF2: string[] = []
    let resolveDelayed!: (
      value: Awaited<ReturnType<NonNullable<DesktopBridge['readProjectImage']>>>,
    ) => void
    const delayedStub = createWebBridgeStub({
      releaseProjectImageLease: (id) => releasedF2.push(id),
      readProjectImage: () =>
        new Promise((resolve) => {
          resolveDelayed = resolve
        }),
    })
    installWebBridge(delayedStub.bridge)
    const inflightSub = subscribeSharedProjectImageRead('k-inflight', SESSION_ID, 'late.png', false)
    expect(inflightSub.status).toBe('subscribed')
    clearWorkspaceImageCache()
    resolveDelayed({
      ok: true,
      value: {
        sessionId: SESSION_ID,
        relativePath: 'late.png',
        mimeType: 'image/png',
        byteLength: 1024,
        mediaUrl: 'blob:https://pact.example/11111111-1111-4111-8111-111111111199',
        mediaLease: {
          kind: 'leased',
          resourceId: 'lease-inflight-abandoned',
          residentBytes: 1024,
          connectionBound: true,
        },
      },
    })
    if (inflightSub.status === 'subscribed') await inflightSub.promise
    expect(releasedF2).toContain('lease-inflight-abandoned')

    // Lightbox pin protects lease across cache eviction and releases deterministically on unmount
    const lightboxReleased: string[] = []
    const lbStub = createWebBridgeStub({
      releaseProjectImageLease: (id) => lightboxReleased.push(id),
      readProjectImage: async ({ sessionId, path }) => ({
        ok: true,
        value: {
          sessionId,
          relativePath: path,
          mimeType: 'image/png',
          byteLength: 9 * 1024 * 1024,
          mediaUrl: `blob:https://pact.example/22222222-2222-4222-8222-22222222222${path.startsWith('a') ? '1' : '2'}`,
          mediaLease: {
            kind: 'leased',
            resourceId: path.startsWith('a') ? 'lease-lb-1' : 'lease-lb-2',
            residentBytes: 9 * 1024 * 1024,
            connectionBound: true,
          },
        },
      }),
    })
    installWebBridge(lbStub.bridge)
    const lbSub1 = subscribeSharedProjectImageRead('lb-1', SESSION_ID, 'a.png', false)
    if (lbSub1.status === 'subscribed') await lbSub1.promise
    const lbRender = render(
      <LocaleProvider>
        <LocalImageLightbox
          image={{
            id: 'lb-1@1',
            name: 'a.png',
            path: 'a.png',
            src: 'blob:https://pact.example/22222222-2222-4222-8222-222222222221',
            mediaLeaseId: 'lease-lb-1',
            residentBytes: 9 * 1024 * 1024,
          }}
          onClose={() => undefined}
        />
      </LocaleProvider>,
    )
    // Evicting lb-1 from 16 MiB cache MUST NOT release pinned lease-lb-1 while Lightbox is open
    const lbSub2 = subscribeSharedProjectImageRead('lb-2', SESSION_ID, 'b.png', false)
    if (lbSub2.status === 'subscribed') await lbSub2.promise
    expect(lightboxReleased).not.toContain('lease-lb-1')
    lbRender.unmount()
    expect(lightboxReleased).toContain('lease-lb-1')

    // F3: preview-tabs.ts bills getProjectImageResidentBytes and dehydrates connection-bound blob tabs
    const opened1 = openFilePreviewTab(EMPTY_PREVIEW_WORKBENCH_STATE, {
      sessionId: SESSION_ID,
      kind: 'image',
      target: { path: 'big1.png' },
      requestId: 1,
      pin: true,
    })
    const resolved1 = resolvePreviewTabRequest(opened1.state, SESSION_ID, opened1.tabId, 1, {
      image: {
        sessionId: SESSION_ID,
        relativePath: 'big1.png',
        mimeType: 'image/png',
        byteLength: 10 * 1024 * 1024,
        mediaUrl: 'blob:https://pact.example/33333333-3333-4333-8333-333333333331',
        mediaLease: {
          kind: 'leased',
          resourceId: 'lease-tab-1',
          residentBytes: 10 * 1024 * 1024,
          connectionBound: true,
        },
      },
      displayedSessionId: SESSION_ID,
    })
    const tab1 = resolved1.tabsBySession[SESSION_ID]?.[0]
    expect(tab1).toBeDefined()
    expect(estimatePreviewTabPayloadBytes(tab1!)).toBe(10 * 1024 * 1024)
    const dehydrated = dehydrateStreamedImagePreviewPayloads(resolved1, `remote:${HOST_ID}`)
    expect(dehydrated.tabsBySession[SESSION_ID]?.[0]?.image).toBeUndefined()
    expect(dehydrated.tabsBySession[SESSION_ID]?.[0]?.pendingRemoteReconnect).toBe(true)

    cleanup()

    // F4 + F6: connected remote Host auto-fetches catalog, shows firstUse notice, and shows sidebar search trigger
    let catalogReads = 0
    const firstUseStub = createWebBridgeStub({
      remoteStatus: {
        relayConfigured: true,
        hasRelayToken: true,
        relayConnected: true,
        relayUrl: 'wss://relay.example.com/v1',
        hostEnabled: false,
        hostPlatform: 'linux',
        terminalAccess: 'readonly',
        authorizedClients: [],
        addedHosts: [
          {
            hostId: HOST_ID,
            name: 'Mac Studio',
            platform: 'darwin',
            ed25519PublicKey: 'A'.repeat(43),
            x25519PublicKey: 'B'.repeat(43),
            pairedAt: '2026-01-01T00:00:00.000Z',
            connectionState: 'connected',
          },
        ],
        activeHost: {
          hostKey: `remote:${HOST_ID}`,
          kind: 'remote',
          hostId: HOST_ID,
          hostName: 'Mac Studio',
          hostPlatform: 'darwin',
          connectionState: 'connected',
        },
      },
      remotePreparation: {
        firstUse: true,
        agents: [],
        defaultConfiguredAgents: [],
      },
    })
    firstUseStub.bridge.readRemoteHostCatalog = async () => {
      catalogReads += 1
      return {
        ok: true as const,
        value: {
          hostId: HOST_ID,
          hostName: 'Mac Studio',
          hostPlatform: 'darwin' as const,
          connectionState: 'connected' as const,
          projects: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              name: 'Remote Repo',
              directoryPath: '/repo',
              kind: 'git' as const,
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          sessions: [],
          groups: [],
          readyAgents: [],
        },
      }
    }
    installWebBridge(firstUseStub.bridge)
    const qc2 = createRendererQueryClient()
    render(
      <LocaleProvider>
        <QueryClientProvider client={qc2}>
          <App />
        </QueryClientProvider>
      </LocaleProvider>,
    )
    await waitFor(() => {
      expect(document.querySelector('[data-pact-web-remote-first-use]')).not.toBeNull()
      expect(catalogReads).toBeGreaterThanOrEqual(1)
      expect(screen.queryByTestId('sidebar-search-trigger')).not.toBeNull()
    })
    expect(screen.getByText(/Mac Studio/u)).not.toBeNull()
  })
})
