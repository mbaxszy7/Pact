// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  type AppError,
  type RemoteAddedHost,
  type RpcResult,
  type RuntimeAgentId,
  type RuntimePreparation,
} from '@pact/contracts'

import { useRuntimePreparationFlow } from '../../../app/useSessionSettingsFlow'
import { LocaleProvider, useI18n } from '../../../i18n/LocaleProvider'
import { ComposerRoleStrip } from '../../conversation/ComposerRoleStrip'
import {
  RuntimeInlineRecoveryBar,
  RuntimePreparationView,
} from '../../runtime-preparation/RuntimePreparationView'
import { RoleEditorForm } from '../session/RoleEditorForm'
import { AgentClisSettingsView } from './AgentClisSettingsView'

const checkedAt = '2026-12-13T08:00:00.000Z'

function makePreparation(overrides?: Partial<RuntimePreparation>): RuntimePreparation {
  return {
    firstUse: false,
    defaultConfiguredAgents: ['claude', 'codex'],
    agents: [
      {
        agentId: 'claude',
        state: 'ready',
        enabled: true,
        pathSource: 'auto',
        stale: false,
        checking: false,
        executablePath: '/opt/homebrew/bin/claude',
        version: '2.1.272 (Claude Code)',
        checkedAt,
      },
      {
        agentId: 'codex',
        state: 'authentication_required',
        enabled: true,
        pathSource: 'custom',
        stale: false,
        checking: false,
        executablePath: '/custom/bin/codex',
        version: 'codex-cli 0.159.2',
        detailCode: 'runtime.cli.detail.auth_required_codex',
        checkedAt,
      },
      {
        agentId: 'agy',
        state: 'cannot_verify',
        enabled: false,
        pathSource: 'auto',
        stale: false,
        checking: false,
        detailCode: 'runtime.cli.detail.disabled',
        checkedAt,
      },
    ],
    ...overrides,
  }
}

function makeRemoteHost(hostId: string, name: string): RemoteAddedHost {
  return {
    hostId,
    name,
    platform: 'darwin',
    ed25519PublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    x25519PublicKey: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    pairedAt: checkedAt,
    connectionState: 'connected',
  }
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: Number.POSITIVE_INFINITY,
      },
    },
  })
}

function requireElement(selector: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`Missing element: ${selector}`)
  return el
}

function LocaleSwitcherButton() {
  const { setPreference } = useI18n()
  return (
    <button type="button" onClick={() => void setPreference('zh-Hans')}>
      switch-zh
    </button>
  )
}

function noop(): void {}

function RuntimePreparationFlowHarness({ activeHostKey }: { activeHostKey: string }) {
  const flow = useRuntimePreparationFlow({
    settingsPage: null,
    activeHostKey,
    hostResolved: true,
    getFocusRelevantAgents: () => ['claude', 'codex'],
  })
  return (
    <div>
      <div data-testid="bootstrapped">{String(flow.workspaceBootstrapped)}</div>
      {flow.preparation?.firstUse ? (
        <RuntimePreparationView
          preparation={flow.preparation}
          loading={flow.loading}
          canReturnToWorkspace={false}
          onBack={noop}
          onRetry={noop}
          onContinue={noop}
          onChooseExecutable={noop}
        />
      ) : null}
    </div>
  )
}

function renderWithProviders(ui: React.ReactElement, queryClient = makeQueryClient()) {
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>{ui}</LocaleProvider>
      </QueryClientProvider>,
    ),
  }
}

describe('AgentClisSettingsView & useRuntimePreparationFlow', () => {
  const originalPact: unknown = Reflect.get(window, 'pact')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    if (originalPact === undefined) {
      Reflect.deleteProperty(window, 'pact')
    } else {
      Reflect.set(window, 'pact', originalPact)
    }
  })

  it('renders ready, custom-path auth-required, and collapsed disabled cards and wires actions in en and zh-Hans', async () => {
    const onCheckAllLocal = vi.fn<() => Promise<void>>(async () => {})
    const onCheckOneLocal = vi.fn<(agentId: RuntimeAgentId) => Promise<void>>(async () => {})
    const onSetAgentEnabled = vi.fn<(agentId: RuntimeAgentId, enabled: boolean) => Promise<void>>(
      async () => {},
    )
    const onChooseExecutable = vi.fn<(agentId: RuntimeAgentId) => Promise<void>>(async () => {})
    const onResetExecutablePath = vi.fn<(agentId: RuntimeAgentId) => Promise<void>>(async () => {})
    const onClearActionError = vi.fn<() => void>()
    const onRetryLocalHydration = vi.fn<() => Promise<void>>(async () => {})
    const guardrailError: AppError = {
      code: 'VALIDATION',
      message: 'Fallback message',
      messageKey: 'runtime.cli.error.cannot_disable_default_lead',
      messageParams: { agent: 'Claude Code' },
    }

    renderWithProviders(
      <>
        <LocaleSwitcherButton />
        <AgentClisSettingsView
          localPreparation={makePreparation()}
          addedHosts={[]}
          checkingAgents={new Set()}
          refreshingAll={false}
          actionError={guardrailError}
          onClearActionError={onClearActionError}
          onRetryLocalHydration={onRetryLocalHydration}
          onCheckAllLocal={onCheckAllLocal}
          onCheckOneLocal={onCheckOneLocal}
          onSetAgentEnabled={onSetAgentEnabled}
          onChooseExecutable={onChooseExecutable}
          onResetExecutablePath={onResetExecutablePath}
        />
      </>,
    )

    const claudeCard = requireElement('[data-pact-cli-card="claude"]')
    expect(within(claudeCard).getByText('v2.1.272')).toBeTruthy()
    expect(within(claudeCard).getByText('Ready')).toBeTruthy()
    expect(within(claudeCard).getByText('Auto-detected')).toBeTruthy()
    expect(within(claudeCard).queryByText('Use auto-detected')).toBeNull()

    const codexCard = requireElement('[data-pact-cli-card="codex"]')
    expect(within(codexCard).getByText('v0.159.2')).toBeTruthy()
    expect(within(codexCard).getByText('Sign-in required')).toBeTruthy()
    expect(within(codexCard).getByText('Custom path')).toBeTruthy()
    expect(within(codexCard).getByText('codex login')).toBeTruthy()

    const agyCard = requireElement('[data-pact-cli-card="agy"]')
    expect(agyCard.dataset.enabled).toBe('false')
    expect(within(agyCard).getByText('Disabled')).toBeTruthy()
    expect(within(agyCard).queryByText('Executable')).toBeNull()
    expect(agyCard.querySelector('[data-pact-cli-refresh="agy"]')).toBeNull()

    // Localized guardrail error + dismiss
    const errorBanner = requireElement('[data-pact-agent-clis-error]')
    expect(errorBanner.textContent).toContain('Claude Code')
    expect(errorBanner.textContent).toContain('default Lead Agent')
    fireEvent.click(within(errorBanner).getByRole('button', { name: 'Dismiss error' }))
    expect(onClearActionError).toHaveBeenCalledTimes(1)

    // Action callbacks
    fireEvent.click(screen.getByRole('button', { name: 'Check all again' }))
    expect(onCheckAllLocal).toHaveBeenCalledTimes(1)
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Check Codex again' }))
    expect(onCheckOneLocal).toHaveBeenCalledWith('codex')
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Choose path…' }))
    expect(onChooseExecutable).toHaveBeenCalledWith('codex')
    fireEvent.click(within(codexCard).getByRole('button', { name: 'Use auto-detected' }))
    expect(onResetExecutablePath).toHaveBeenCalledWith('codex')
    fireEvent.click(within(agyCard).getByRole('switch', { name: 'Enable Antigravity' }))
    expect(onSetAgentEnabled).toHaveBeenCalledWith('agy', true)

    // Switch locale to zh-Hans and verify localized error & labels
    fireEvent.click(screen.getByRole('button', { name: 'switch-zh' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '全部重新检测' })).toBeTruthy()
    })
    expect(document.querySelector('[data-pact-agent-clis-error]')?.textContent).toContain(
      '默认主 Agent',
    )
  })

  it('prevents fake cards on load error and isolates superseded remote refresh errors across host switches', async () => {
    let resolveHostARefresh!: (value: RpcResult<RuntimePreparation>) => void
    const getRuntimePreparation = vi.fn<
      (options?: {
        targetHostKey?: string
        forceRefresh?: boolean
      }) => Promise<RpcResult<RuntimePreparation>>
    >((options) => {
      if (options?.targetHostKey === 'remote:host-a' && options.forceRefresh) {
        return new Promise<RpcResult<RuntimePreparation>>((resolve) => {
          resolveHostARefresh = resolve
        })
      }
      if (options?.targetHostKey === 'remote:host-a') {
        return Promise.resolve({
          ok: true as const,
          value: makePreparation({
            agents: [
              {
                agentId: 'claude',
                state: 'ready',
                enabled: true,
                pathSource: 'auto',
                version: '2.1.272',
                checkedAt,
              },
              {
                agentId: 'codex',
                state: 'ready',
                enabled: true,
                pathSource: 'auto',
                version: '0.159.2',
                checkedAt,
              },
              {
                agentId: 'agy',
                state: 'cannot_verify',
                enabled: false,
                pathSource: 'auto',
                detailCode: 'runtime.cli.detail.disabled',
                checkedAt,
              },
            ],
          }),
        })
      }
      return Promise.resolve({
        ok: false as const,
        error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Host B offline' },
      })
    })
    Reflect.set(window, 'pact', { getRuntimePreparation })

    const onRetryLocalHydration = vi.fn<() => Promise<void>>(async () => {})
    const noopAsync = vi.fn<() => Promise<void>>(async () => {})
    renderWithProviders(
      <AgentClisSettingsView
        localPreparation={undefined}
        localLoadError="Local bridge failed"
        addedHosts={[makeRemoteHost('host-a', 'Mac Studio'), makeRemoteHost('host-b', 'Linux Box')]}
        checkingAgents={new Set()}
        refreshingAll={false}
        onClearActionError={noop}
        onRetryLocalHydration={onRetryLocalHydration}
        onCheckAllLocal={noopAsync}
        onCheckOneLocal={noopAsync}
        onSetAgentEnabled={noopAsync}
        onChooseExecutable={noopAsync}
        onResetExecutablePath={noopAsync}
      />,
    )

    // Local load error shows Try again and ZERO fake CLI cards.
    expect(document.querySelector('[data-pact-agent-clis-load-error]')).toBeTruthy()
    expect(document.querySelectorAll('[data-pact-cli-card]')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetryLocalHydration).toHaveBeenCalledTimes(1)

    // Switch to Host A (read-only remote view).
    fireEvent.click(screen.getByRole('tab', { name: 'Remote · Mac Studio' }))
    await waitFor(() => {
      expect(screen.getAllByText('Managed on remote device').length).toBeGreaterThan(0)
    })
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Choose path…' })).toBeNull()

    // Start a slow refresh on Host A, then immediately switch to Host B before Host A fails.
    fireEvent.click(screen.getByRole('button', { name: 'Check all again' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Remote · Linux Box' }))

    await waitFor(() => {
      expect(document.querySelector('[data-pact-agent-clis-load-error]')?.textContent).toContain(
        'Could not load Agent CLIs from Linux Box.',
      )
    })
    expect(document.querySelectorAll('[data-pact-cli-card]')).toHaveLength(0)

    // Resolve superseded Host A refresh with error — must NOT leak onto Host B!
    await act(async () => {
      resolveHostARefresh({
        ok: false,
        error: { code: 'INTERNAL', message: 'Host A stale error' },
      })
    })
    expect(document.querySelector('[data-pact-agent-clis-error]')).toBeNull()
  })

  it('cold-starts via cachedOnly, preserves focus scopeAgents without queryFn clobbering, and streams first-use unlock', async () => {
    let invalidationListener: (() => void) | undefined
    let firstUseCall = 0
    let resolveFirstUseLive!: (value: RpcResult<RuntimePreparation>) => void

    const getRuntimePreparation = vi.fn<
      (options?: {
        cachedOnly?: boolean
        scopeAgents?: RuntimeAgentId[]
        expectedHostKey?: string
        targetHostKey?: string
      }) => Promise<RpcResult<RuntimePreparation>>
    >((options) => {
      if (options?.expectedHostKey === 'remote:host-a') {
        return Promise.resolve({ ok: true as const, value: makePreparation() })
      }
      if (firstUseCall === 0 && options?.cachedOnly) {
        firstUseCall = 1
        return Promise.resolve({
          ok: true as const,
          value: makePreparation({
            firstUse: true,
            agents: [
              {
                agentId: 'claude',
                state: 'cannot_verify',
                enabled: true,
                stale: true,
                checking: true,
                checkedAt,
              },
              {
                agentId: 'codex',
                state: 'cannot_verify',
                enabled: true,
                stale: true,
                checking: true,
                checkedAt,
              },
              {
                agentId: 'agy',
                state: 'cannot_verify',
                enabled: true,
                stale: true,
                checking: true,
                checkedAt,
              },
            ],
          }),
        })
      }
      if (firstUseCall === 1 && !options?.cachedOnly && !options?.scopeAgents) {
        firstUseCall = 2
        return new Promise<RpcResult<RuntimePreparation>>((resolve) => {
          resolveFirstUseLive = resolve
        })
      }
      if (firstUseCall === 2 && options?.cachedOnly) {
        return Promise.resolve({
          ok: true as const,
          value: makePreparation({
            firstUse: true,
            agents: [
              {
                agentId: 'claude',
                state: 'ready',
                enabled: true,
                stale: false,
                checking: false,
                executablePath: '/bin/claude',
                version: '2.1.272 (Claude Code)',
                checkedAt,
              },
              {
                agentId: 'codex',
                state: 'cannot_verify',
                enabled: true,
                stale: true,
                checking: true,
                checkedAt,
              },
              {
                agentId: 'agy',
                state: 'cannot_verify',
                enabled: true,
                stale: true,
                checking: true,
                checkedAt,
              },
            ],
          }),
        })
      }
      return Promise.resolve({ ok: true as const, value: makePreparation({ firstUse: false }) })
    })

    Reflect.set(window, 'pact', {
      getAppInfo: vi.fn<() => Promise<RpcResult<unknown>>>(async () => ({
        ok: true,
        value: { name: 'Pact', version: '0.1.0', platform: 'darwin' },
      })),
      getRuntimePreparation,
      onRuntimePreparationInvalidated: vi.fn<(listener: () => void) => () => void>((listener) => {
        invalidationListener = listener
        return () => {
          invalidationListener = undefined
        }
      }),
    })

    const queryClient = makeQueryClient()
    const { rerender } = renderWithProviders(
      <RuntimePreparationFlowHarness activeHostKey="local" />,
      queryClient,
    )

    // Initial cold start reads cachedOnly:true, then launches 1 background live probe.
    await waitFor(() => {
      expect(getRuntimePreparation).toHaveBeenCalledWith({
        cachedOnly: true,
        expectedHostKey: 'local',
      })
      expect(getRuntimePreparation).toHaveBeenCalledWith({ expectedHostKey: 'local' })
    })
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()

    // Mid-probe invalidation streams Claude=ready and unlocks Continue while Codex/Agy still check!
    await act(async () => {
      invalidationListener?.()
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    })
    expect(screen.getByText(/Claude Code is ready/i)).toBeTruthy()

    // Finish live probe as returning user, then fire window focus -> must send scopeAgents!
    await act(async () => {
      resolveFirstUseLive({ ok: true, value: makePreparation({ firstUse: false }) })
    })
    await waitFor(() => {
      expect(screen.getByTestId('bootstrapped').textContent).toBe('true')
    })

    getRuntimePreparation.mockClear()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await waitFor(() => {
      expect(getRuntimePreparation).toHaveBeenCalledWith({
        scopeAgents: ['claude', 'codex'],
        expectedHostKey: 'local',
      })
    })

    // Switching to remote host and returning to local triggers a clean local resync.
    rerender(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>
          <RuntimePreparationFlowHarness activeHostKey="remote:host-a" />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(getRuntimePreparation).toHaveBeenCalledWith({ expectedHostKey: 'remote:host-a' })
    })
    getRuntimePreparation.mockClear()
    rerender(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>
          <RuntimePreparationFlowHarness activeHostKey="local" />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => {
      expect(getRuntimePreparation).toHaveBeenCalledWith({
        cachedOnly: true,
        expectedHostKey: 'local',
      })
    })
  })

  it('renders RuntimeInlineRecoveryBar cleanly for disabled-only and mixed hard-failed + disabled sessions', () => {
    const onReview = vi.fn<() => void>()
    const onRetry = vi.fn<() => void>()
    const { rerender, queryClient } = renderWithProviders(
      <RuntimeInlineRecoveryBar
        preparation={makePreparation({
          agents: [
            {
              agentId: 'claude',
              state: 'cannot_verify',
              enabled: false,
              detailCode: 'runtime.cli.detail.disabled',
              checkedAt,
            },
          ],
        })}
        relevantAgentIds={['claude']}
        onReview={onReview}
        onRetry={onRetry}
      />,
    )
    expect(screen.getByText(/Claude Code is disabled/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open Agent CLIs' }))
    expect(onReview).toHaveBeenCalledTimes(1)

    // Mixed state: Claude hard-failed (auth required) + Codex disabled -> shows BOTH Retry + Review setup + both messages.
    rerender(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>
          <RuntimeInlineRecoveryBar
            preparation={makePreparation({
              agents: [
                {
                  agentId: 'claude',
                  state: 'authentication_required',
                  enabled: true,
                  checkedAt,
                },
                {
                  agentId: 'codex',
                  state: 'cannot_verify',
                  enabled: false,
                  detailCode: 'runtime.cli.detail.disabled',
                  checkedAt,
                },
              ],
            })}
            relevantAgentIds={['claude', 'codex']}
            onReview={onReview}
            onRetry={onRetry}
          />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByText(/Claude Code needs sign-in/i)).toBeTruthy()
    expect(screen.getByText(/Codex is disabled/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Review setup' }))
    expect(onReview).toHaveBeenCalledTimes(2)

    // Remote read-only disabled recovery bar shows remote guidance without local action buttons.
    rerender(
      <QueryClientProvider client={queryClient}>
        <LocaleProvider>
          <RuntimeInlineRecoveryBar
            preparation={makePreparation({
              agents: [
                {
                  agentId: 'codex',
                  state: 'cannot_verify',
                  enabled: false,
                  detailCode: 'runtime.cli.detail.disabled',
                  checkedAt,
                },
              ],
            })}
            relevantAgentIds={['codex']}
            includeHardFailed={false}
            readOnlyRemote
          />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByText(/Codex is disabled on the remote computer/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open Agent CLIs' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('Astra renderer regressions: merges concurrent remote card refreshes, dynamically localizes remote errors, gates stale recheck Continue, and blocks disabled role insertion & new-role submission', async () => {
    // 1. Concurrent inactive-remote single-card refreshes (slow Agy + fast Codex) both merge cleanly,
    //    local locks never disable remote cards, and remote offline error updates when switching to zh-Hans.
    let resolveAgy!: (value: RpcResult<RuntimePreparation>) => void
    let resolveCodex!: (value: RpcResult<RuntimePreparation>) => void
    let failNextRefresh = false
    const getRuntimePreparation = vi.fn<
      (options?: {
        targetHostKey?: string
        forceRefresh?: boolean
        agentIds?: RuntimeAgentId[]
      }) => Promise<RpcResult<RuntimePreparation>>
    >((options) => {
      if (options?.forceRefresh && failNextRefresh) {
        return Promise.resolve({
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: 'Remote host is not connected.' },
        })
      }
      if (options?.agentIds?.[0] === 'agy') {
        return new Promise<RpcResult<RuntimePreparation>>((resolve) => {
          resolveAgy = resolve
        })
      }
      if (options?.agentIds?.[0] === 'codex') {
        return new Promise<RpcResult<RuntimePreparation>>((resolve) => {
          resolveCodex = resolve
        })
      }
      return Promise.resolve({
        ok: true as const,
        value: makePreparation({
          agents: [
            { agentId: 'claude', state: 'ready', enabled: true, version: '2.1.272', checkedAt },
            {
              agentId: 'codex',
              state: 'authentication_required',
              enabled: true,
              version: '0.159.1',
              checkedAt,
            },
            {
              agentId: 'agy',
              state: 'cannot_verify',
              enabled: true,
              version: '1.5.13',
              checkedAt,
            },
          ],
        }),
      })
    })
    Reflect.set(window, 'pact', { getRuntimePreparation })

    const noopAsync = vi.fn<() => Promise<void>>(async () => {})
    const onRetryLocalHydration = vi.fn<() => Promise<void>>(async () => {})
    const activeRemoteView = renderWithProviders(
      <AgentClisSettingsView
        localPreparation={makePreparation()}
        activeHostKey="remote:host-r"
        activeRemotePreparation={makePreparation()}
        addedHosts={[makeRemoteHost('host-r', 'Build Mac')]}
        checkingAgents={new Set()}
        refreshingAll={false}
        onClearActionError={noop}
        onRetryLocalHydration={onRetryLocalHydration}
        onCheckAllLocal={noopAsync}
        onCheckOneLocal={noopAsync}
        onSetAgentEnabled={noopAsync}
        onChooseExecutable={noopAsync}
        onResetExecutablePath={noopAsync}
      />,
    )
    // Switching from active Remote tab back to This computer must trigger a fresh 0ms local cached read.
    fireEvent.click(screen.getByRole('tab', { name: 'This computer' }))
    expect(onRetryLocalHydration).toHaveBeenCalledTimes(1)
    activeRemoteView.unmount()

    renderWithProviders(
      <>
        <LocaleSwitcherButton />
        <AgentClisSettingsView
          localPreparation={makePreparation()}
          choosingAgent="codex"
          resettingAgent="agy"
          addedHosts={[makeRemoteHost('host-r', 'Build Mac')]}
          checkingAgents={new Set()}
          refreshingAll={false}
          onClearActionError={noop}
          onRetryLocalHydration={noopAsync}
          onCheckAllLocal={noopAsync}
          onCheckOneLocal={noopAsync}
          onSetAgentEnabled={noopAsync}
          onChooseExecutable={noopAsync}
          onResetExecutablePath={noopAsync}
        />
      </>,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Remote · Build Mac' }))
    await waitFor(() => {
      expect(document.querySelector('[data-pact-cli-refresh="codex"]')).toBeTruthy()
    })
    // Local choosingAgent/resettingAgent must NOT disable remote card refresh buttons.
    const codexRefresh = document.querySelector<HTMLButtonElement>(
      '[data-pact-cli-refresh="codex"]',
    )
    const agyRefresh = document.querySelector<HTMLButtonElement>('[data-pact-cli-refresh="agy"]')
    if (!codexRefresh || !agyRefresh) throw new Error('Missing remote refresh buttons')
    expect(codexRefresh.disabled).toBe(false)
    expect(agyRefresh.disabled).toBe(false)

    // Launch slow Agy refresh first, then fast Codex refresh; Codex finishes first with Agy still checking!
    fireEvent.click(agyRefresh)
    fireEvent.click(codexRefresh)
    await act(async () => {
      resolveCodex({
        ok: true,
        value: makePreparation({
          agents: [
            { agentId: 'claude', state: 'ready', enabled: true, version: '2.1.272', checkedAt },
            { agentId: 'codex', state: 'ready', enabled: true, version: '0.159.2', checkedAt },
            {
              agentId: 'agy',
              state: 'cannot_verify',
              enabled: true,
              checking: true,
              version: '1.5.13',
              checkedAt,
            },
          ],
        }),
      })
    })
    await waitFor(() => {
      expect(requireElement('[data-pact-cli-card="codex"]').dataset.state).toBe('ready')
    })

    // Slow Agy finishes AFTER Codex — MUST merge into cached preparation instead of being dropped!
    await act(async () => {
      resolveAgy({
        ok: true,
        value: makePreparation({
          agents: [
            { agentId: 'claude', state: 'ready', enabled: true, version: '2.1.272', checkedAt },
            {
              agentId: 'codex',
              state: 'authentication_required',
              enabled: true,
              version: '0.159.1',
              checkedAt,
            },
            { agentId: 'agy', state: 'ready', enabled: true, version: '1.5.14', checkedAt },
          ],
        }),
      })
    })
    await waitFor(() => {
      expect(requireElement('[data-pact-cli-card="agy"]').dataset.state).toBe('ready')
    })
    // Codex MUST stay ready (not clobbered by Agy's stale snapshot of Codex)!
    expect(requireElement('[data-pact-cli-card="codex"]').dataset.state).toBe('ready')

    // Trigger remote disconnected error, then switch locale to zh-Hans -> error updates live!
    failNextRefresh = true
    fireEvent.click(screen.getByRole('button', { name: 'Check all again' }))
    await waitFor(() => {
      expect(requireElement('[data-pact-agent-clis-error]').textContent).toContain(
        'Remote computer is disconnected',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: 'switch-zh' }))
    await waitFor(() => {
      expect(requireElement('[data-pact-agent-clis-error]').textContent).toContain('远程电脑已断开')
    })
    cleanup()

    // 2. Onboarding explicitRecheck gates Continue on pre-recheck Ready, then unlocks as soon as
    //    any fresh Ready CLI arrives with checkedAt >= recheckSinceIso.
    const recheckSince = '2026-12-13T09:00:00.000Z'
    const oldCheckedAt = '2026-12-13T08:00:00.000Z'
    const newCheckedAt = '2026-12-13T09:00:01.000Z'
    const onboarding = renderWithProviders(
      <RuntimePreparationView
        preparation={makePreparation({
          firstUse: true,
          agents: [
            { agentId: 'claude', state: 'ready', enabled: true, checkedAt: oldCheckedAt },
            { agentId: 'codex', state: 'missing', enabled: true, checkedAt: oldCheckedAt },
            { agentId: 'agy', state: 'missing', enabled: true, checkedAt: oldCheckedAt },
          ],
        })}
        loading={false}
        explicitRecheck
        recheckSinceIso={recheckSince}
        canReturnToWorkspace={false}
        onBack={noop}
        onRetry={noop}
        onContinue={noop}
        onChooseExecutable={noop}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Continue' })).toBeNull()
    onboarding.rerender(
      <QueryClientProvider client={onboarding.queryClient}>
        <LocaleProvider>
          <RuntimePreparationView
            preparation={makePreparation({
              firstUse: true,
              agents: [
                { agentId: 'claude', state: 'ready', enabled: true, checkedAt: newCheckedAt },
                { agentId: 'codex', state: 'missing', enabled: true, checkedAt: oldCheckedAt },
                { agentId: 'agy', state: 'missing', enabled: true, checkedAt: oldCheckedAt },
              ],
            })}
            loading={false}
            explicitRecheck
            recheckSinceIso={recheckSince}
            canReturnToWorkspace={false}
            onBack={noop}
            onRetry={noop}
            onContinue={noop}
            onChooseExecutable={noop}
          />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy()
    cleanup()

    // 3. ComposerRoleStrip renders disabled role as non-clickable (does NOT insert @advisor).
    const onInsertRoleMention = vi.fn<(slug: string) => void>()
    const disabledAdvisorRole = defaultBuiltInSessionAdvisorRole('codex')
    renderWithProviders(
      <ComposerRoleStrip
        sessionId="sess-1"
        settings={{
          lead: { agentId: 'claude', model: null, effort: null, speed: 'native' },
          roles: [disabledAdvisorRole],
        }}
        runtimePreparation={makePreparation({
          agents: [
            { agentId: 'claude', state: 'ready', enabled: true, checkedAt },
            { agentId: 'codex', state: 'cannot_verify', enabled: false, checkedAt },
            { agentId: 'agy', state: 'ready', enabled: true, checkedAt },
          ],
        })}
        onInsertRoleMention={onInsertRoleMention}
      />,
    )
    const disabledRow = requireElement(`[data-pact-role-roster-row="${disabledAdvisorRole.id}"]`)
    expect(disabledRow.tagName).toBe('DIV')
    fireEvent.click(disabledRow)
    expect(onInsertRoleMention).not.toHaveBeenCalled()
    cleanup()

    // 4. RoleEditorForm blocks saving a NEW role whose draft CLI became disabled mid-edit.
    const onSaveRole = vi.fn<(role: unknown) => void>()
    const newRoleProps = {
      idPrefix: 'test',
      scope: 'session' as const,
      role: null,
      defaultAgentId: 'codex' as const,
      allActiveRoles: [defaultBuiltInAdvisorRole('claude')],
      modelCatalogs: {
        claude: { agentId: 'claude' as const, status: 'available' as const, models: [], checkedAt },
        codex: { agentId: 'codex' as const, status: 'available' as const, models: [], checkedAt },
      },
      disabled: false,
      refreshing: false,
      onSave: onSaveRole,
      onCancel: noop,
    }
    const roleForm = renderWithProviders(
      <RoleEditorForm
        {...newRoleProps}
        agentAvailability={{
          claude: { available: true, disabled: false },
          codex: { available: true, disabled: false },
          agy: { available: true, disabled: false },
        }}
      />,
    )
    fireEvent.change(screen.getByPlaceholderText('Security Auditor'), {
      target: { value: 'Sec' },
    })
    fireEvent.change(screen.getByPlaceholderText('security'), { target: { value: 'sec' } })
    fireEvent.change(screen.getByPlaceholderText('When Lead should consult this role'), {
      target: { value: 'Audit code' },
    })
    // Now remote host disables codex before submit!
    roleForm.rerender(
      <QueryClientProvider client={roleForm.queryClient}>
        <LocaleProvider>
          <RoleEditorForm
            {...newRoleProps}
            agentAvailability={{
              claude: { available: true, disabled: false },
              codex: { available: false, disabled: true, reason: 'Disabled' },
              agy: { available: true, disabled: false },
            }}
          />
        </LocaleProvider>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
    expect(onSaveRole).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('Codex')
  })
})
