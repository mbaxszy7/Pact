// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  DesktopBridge,
  LocaleSnapshot,
  Project,
  ProviderUsageExtraUsage,
  ProviderUsageProvider,
  ProviderUsageSnapshot,
  RemoteActiveHostContext,
  RpcResult,
  SupportedUiLocale,
} from '@pact/contracts'

import type { SessionWorkspaceFlow } from './useSessionWorkspace'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { ProjectNavigation } from './ProjectNavigation'
import { ProviderUsagePanel } from './ProviderUsagePanel'
import { isUsageSnapshotStale, useProviderUsage } from './useProviderUsage'

function UsageStatusHarness() {
  const state = useProviderUsage(true)
  return (
    <div>
      <output aria-label="Codex status">{state.snapshots.codex.status}</output>
      <output aria-label="Codex 5h">{state.snapshots.codex.fiveHour?.usedPercent ?? 'none'}</output>
    </div>
  )
}

function UsageRefreshHarness() {
  const state = useProviderUsage(true)
  return (
    <div>
      <button type="button" onClick={() => state.refresh('codex')}>
        Refresh
      </button>
      <output aria-label="Status">{state.snapshots.codex.status}</output>
      <output aria-label="Percent">{state.snapshots.codex.fiveHour?.usedPercent ?? 'none'}</output>
    </div>
  )
}

function makeSnapshot(
  provider: ProviderUsageProvider,
  overrides: Partial<ProviderUsageSnapshot> = {},
): ProviderUsageSnapshot {
  return {
    provider,
    revision: 1,
    status: 'idle',
    fiveHour: null,
    sevenDay: null,
    checkedAt: null,
    cooldownUntil: null,
    identityConfirmed: false,
    ...overrides,
  }
}

function setupUsageBridge(
  initial: Record<ProviderUsageProvider, ProviderUsageSnapshot>,
  refreshImpl?: (
    provider: ProviderUsageProvider,
    requestId: string,
  ) => Promise<RpcResult<ProviderUsageSnapshot>>,
) {
  const current = { ...initial }
  const getProviderUsage = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => ({
    ok: true,
    value: current[provider],
  }))
  const refreshProviderUsage = vi.fn<DesktopBridge['refreshProviderUsage']>(
    async ({ provider, requestId }) => {
      if (refreshImpl) {
        const res = await refreshImpl(provider, requestId)
        if (res.ok) current[provider] = res.value
        return res
      }
      return { ok: true, value: current[provider] }
    },
  )
  const cancelProviderUsage = vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
    ok: true,
    value: { cancelled: true, settled: true },
  }))
  vi.stubGlobal('pact', {
    getProviderUsage,
    refreshProviderUsage,
    cancelProviderUsage,
  })
  return { current, getProviderUsage, refreshProviderUsage, cancelProviderUsage }
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: vi.fn<() => void>(),
    removeEventListener: vi.fn<() => void>(),
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const usageTestNow = Date.parse('2026-12-15T12:00:00.000Z')
const uncappedExtraUsage: ProviderUsageExtraUsage = {
  enabled: true,
  usedMinor: 5310,
  limitMinor: null,
  usedPercent: null,
  currency: 'USD',
  decimalPlaces: 2,
}

function setupClaudeUsageBridge(
  claude: Partial<ProviderUsageSnapshot>,
  refreshImpl?: Parameters<typeof setupUsageBridge>[1],
) {
  vi.useFakeTimers()
  vi.setSystemTime(usageTestNow)
  return setupUsageBridge(
    {
      claude: makeSnapshot('claude', {
        status: 'partial',
        checkedAt: new Date(usageTestNow).toISOString(),
        identityConfirmed: true,
        extraUsage: uncappedExtraUsage,
        ...claude,
      }),
      codex: makeSnapshot('codex', { status: 'not_applicable' }),
      agy: makeSnapshot('agy', { status: 'not_applicable' }),
    },
    refreshImpl,
  )
}

function stubUsageLocale(locale: SupportedUiLocale): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: 'en', direction: 'ltr', revision: 1 },
  }
  const bridge: Pick<
    DesktopBridge,
    'getLocaleSettings' | 'updateLocaleSettings' | 'onLocaleChanged'
  > = {
    getLocaleSettings: async () => ({ ok: true, value: snapshot }),
    updateLocaleSettings: async () => ({ ok: true, value: snapshot }),
    onLocaleChanged: () => () => undefined,
  }
  vi.stubGlobal('pact', { ...window.pact, ...bridge })
}

function claudeUsageSection(dialog: HTMLElement): HTMLElement {
  const section = dialog.querySelector<HTMLElement>('[data-provider-usage="claude"]')
  if (!section) throw new Error('Missing Claude Code usage section')
  return section
}

describe.each([
  {
    locale: 'en',
    triggerLabel: 'Usage',
    poolLabels: ['All models', 'Fable', 'Model', 'Model 2'],
    extraLabel: 'Extra usage',
    uncappedText: '$53.10 used',
    cappedText: '$53.10 / $100.00',
    unknownUsedText: '— / $100.00',
    cappedRemaining: '47% left',
    warningRemaining: '20% left',
    limitReached: 'Limit reached',
    limitReachedAccessible: 'Claude Code extra usage: limit reached',
  },
  {
    locale: 'zh-Hans',
    triggerLabel: '用量',
    poolLabels: ['全部模型', 'Fable', '模型', '模型 2'],
    extraLabel: '额外用量',
    uncappedText: '已用 US$53.10',
    cappedText: 'US$53.10 / US$100.00',
    unknownUsedText: '— / US$100.00',
    cappedRemaining: '剩余 47%',
    warningRemaining: '剩余 20%',
    limitReached: '已达上限',
    limitReachedAccessible: 'Claude Code 额外用量：已达上限',
  },
] as const)('Claude usage popovers in $locale', (copy) => {
  async function visitPopovers(assertView: (section: HTMLElement, trigger: HTMLElement) => void) {
    const originalLang = document.documentElement.lang
    const originalDir = document.documentElement.dir
    stubUsageLocale(copy.locale)
    const view = render(
      <LocaleProvider>
        <ProviderUsagePanel visible />
      </LocaleProvider>,
    )
    try {
      await act(() => Promise.resolve())
      const trigger = screen.getByRole('button', { name: copy.triggerLabel })

      fireEvent.mouseEnter(trigger)
      act(() => {
        vi.advanceTimersByTime(75)
      })
      const compact = screen.getByRole('dialog', { name: copy.triggerLabel })
      expect(compact.getAttribute('data-provider-usage-popover')).toBe('compact')
      assertView(claudeUsageSection(compact), trigger)

      fireEvent.click(trigger)
      const detailed = screen.getByRole('dialog', { name: copy.triggerLabel })
      expect(detailed.getAttribute('data-provider-usage-popover')).toBe('detailed')
      assertView(claudeUsageSection(detailed), trigger)
    } finally {
      view.unmount()
      document.documentElement.lang = originalLang
      document.documentElement.dir = originalDir
    }
  }

  it('shows localized Claude pools and uncapped spend without an extra bar or a badge dot', async () => {
    const window = { usedPercent: 37, resetsAt: '2026-12-21T12:00:00.000Z' }
    setupClaudeUsageBridge({
      sevenDay: window,
      pools: [
        {
          id: 'all-models',
          label: 'All models',
          category: 'primary',
          fiveHour: null,
          sevenDay: window,
        },
        { id: 'fable', label: 'Fable', category: 'model', fiveHour: null, sevenDay: window },
        { id: 'model', label: 'Model', category: 'model', fiveHour: null, sevenDay: window },
        { id: 'model-2', label: 'Model 2', category: 'model', fiveHour: null, sevenDay: window },
      ],
    })

    await visitPopovers((section, trigger) => {
      for (const label of copy.poolLabels) expect(within(section).getByText(label)).toBeTruthy()
      expect(within(section).getByText(copy.extraLabel)).toBeTruthy()
      expect(within(section).getByText(copy.uncappedText)).toBeTruthy()
      expect(section.querySelectorAll('div[aria-hidden="true"]')).toHaveLength(4)
      expect(trigger.querySelector('.bg-status-warning, .bg-status-danger')).toBeNull()
    })
  })

  it('shows only an Extra Usage section when no quota windows exist', async () => {
    setupClaudeUsageBridge({})

    await visitPopovers((section, trigger) => {
      expect(within(section).getByText(copy.uncappedText)).toBeTruthy()
      expect(section.children).toHaveLength(2) // Provider header and spend, with no empty quota wrapper.
      expect(section.querySelector('div[aria-hidden="true"]')).toBeNull()
      expect(trigger.querySelector('.bg-status-warning, .bg-status-danger')).toBeNull()
    })
  })

  it.each([
    {
      usedMinor: 5310,
      usedPercent: 53,
      summary: copy.cappedText,
      remaining: copy.cappedRemaining,
      dot: undefined,
    },
    {
      usedMinor: null,
      usedPercent: 80,
      summary: copy.unknownUsedText,
      remaining: copy.warningRemaining,
      dot: 'warning',
    },
  ])(
    'shows a capped balance with $usedMinor minor units used and a remaining bar',
    async ({ usedMinor, usedPercent, summary, remaining, dot }) => {
      setupClaudeUsageBridge({
        extraUsage: { ...uncappedExtraUsage, usedMinor, limitMinor: 10_000, usedPercent },
      })

      await visitPopovers((section, trigger) => {
        expect(within(section).getByText(copy.extraLabel)).toBeTruthy()
        expect(within(section).getByText(summary)).toBeTruthy()
        expect(within(section).getByText(remaining).classList.contains('sr-only')).toBe(false)
        const bars = section.querySelectorAll<HTMLElement>('div[aria-hidden="true"] > div')
        expect(bars).toHaveLength(1)
        expect(bars[0]?.style.width).toBe(`${100 - usedPercent}%`)
        expect(trigger.querySelector('.bg-status-warning') !== null).toBe(dot === 'warning')
        expect(trigger.querySelector('.bg-status-danger')).toBeNull()
      })
    },
  )

  it.each([null, 10_000])(
    'announces a reached limit with cap %s and omits the remaining bar',
    async (limitMinor) => {
      setupClaudeUsageBridge({
        extraUsage: {
          ...uncappedExtraUsage,
          usedMinor: null,
          limitMinor,
          usedPercent: limitMinor === null ? null : 100,
          limitReached: true,
        },
      })

      await visitPopovers((section, trigger) => {
        expect(within(section).getByText(copy.extraLabel)).toBeTruthy()
        expect(within(section).getByText(copy.limitReached).classList.contains('sr-only')).toBe(
          false,
        )
        expect(
          within(section).getByText(copy.limitReachedAccessible).classList.contains('sr-only'),
        ).toBe(true)
        expect(section.querySelector('div[aria-hidden="true"]')).toBeNull()
        expect(trigger.querySelector('.bg-status-danger')).not.toBeNull()
      })
    },
  )
})

describe('Claude usage refresh and staleness', () => {
  it.each([
    [79, undefined],
    [80, 'warning'],
    [94, 'warning'],
    [95, 'danger'],
  ] as const)(
    'sets the trigger tone for capped Extra Usage at %i%% used',
    async (usedPercent, dot) => {
      setupClaudeUsageBridge({
        extraUsage: {
          ...uncappedExtraUsage,
          usedMinor: usedPercent * 100,
          limitMinor: 10_000,
          usedPercent,
        },
      })
      render(<ProviderUsagePanel visible />)
      await act(() => Promise.resolve())

      const trigger = screen.getByRole('button', { name: 'Usage' })
      expect(trigger.querySelector('.bg-status-warning') !== null).toBe(dot === 'warning')
      expect(trigger.querySelector('.bg-status-danger') !== null).toBe(dot === 'danger')
    },
  )

  it.each([
    { status: 'partial', ageMs: 301_000 },
    { status: 'stale', ageMs: 0 },
  ] as const)(
    'keeps a $status snapshot aged $ageMs ms visibly stale during refresh',
    async ({ status, ageMs }) => {
      const reply = Promise.withResolvers<RpcResult<ProviderUsageSnapshot>>()
      const { current, refreshProviderUsage } = setupClaudeUsageBridge(
        {
          status,
          checkedAt: new Date(usageTestNow - ageMs).toISOString(),
          extraUsage: { ...uncappedExtraUsage, limitReached: true },
        },
        () => reply.promise,
      )
      render(<ProviderUsagePanel visible />)
      await act(() => Promise.resolve())

      const trigger = screen.getByRole('button', { name: 'Usage' })
      expect(trigger.querySelector('.bg-status-danger')).toBeNull()
      fireEvent.click(trigger)

      expect(refreshProviderUsage).toHaveBeenCalledExactlyOnceWith({
        provider: 'claude',
        requestId: expect.any(String),
      })
      const section = claudeUsageSection(screen.getByRole('dialog', { name: 'Usage' }))
      expect(within(section).getByText('Outdated')).toBeTruthy()
      expect(within(section).getByText('Limit reached')).toBeTruthy()
      expect(trigger.querySelector('.bg-status-danger')).toBeNull()

      await act(async () => {
        reply.resolve({ ok: true, value: { ...current.claude, status: 'stale', revision: 2 } })
        await Promise.resolve()
      })
      expect(within(section).getByText('Outdated')).toBeTruthy()
      expect(trigger.querySelector('.bg-status-danger')).toBeNull()
    },
  )

  it.each(['failure result', 'rejection'] as const)(
    'retains confirmed Extra Usage in flight and clears it on %s',
    async (failure) => {
      const reply = Promise.withResolvers<RpcResult<ProviderUsageSnapshot>>()
      const { current } = setupClaudeUsageBridge({ status: 'stale' }, () => reply.promise)
      const { result } = renderHook(() => useProviderUsage(true))
      await act(() => Promise.resolve())
      expect(result.current.snapshots.claude).toStrictEqual(current.claude)

      act(() => result.current.refresh('claude'))
      expect(result.current.refreshing.claude).toBe(true)
      expect(result.current.snapshots.claude).toMatchObject({
        status: 'stale',
        extraUsage: uncappedExtraUsage,
      })

      await act(async () => {
        if (failure === 'rejection') reply.reject(new Error('Bridge rejected refresh'))
        else
          reply.resolve({
            ok: false,
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'Refresh failed' },
          })
        await Promise.resolve()
      })
      expect(result.current.refreshing.claude).toBe(false)
      expect(result.current.snapshots.claude).toMatchObject({
        status: 'unavailable',
        identityConfirmed: false,
      })
      expect(result.current.snapshots.claude).not.toHaveProperty('extraUsage')
    },
  )

  it('wakes before the periodic clock tick when only a model pool reset expires', async () => {
    const resetMs = usageTestNow + 4_000
    setupClaudeUsageBridge({
      fiveHour: { usedPercent: 30, resetsAt: new Date(usageTestNow + 3600_000).toISOString() },
      pools: [
        {
          id: 'fable',
          label: 'Fable',
          fiveHour: null,
          sevenDay: { usedPercent: 95, resetsAt: new Date(resetMs).toISOString() },
        },
      ],
    })
    const { result } = renderHook(() => useProviderUsage(true))
    await act(() => Promise.resolve())
    expect(result.current.snapshots.claude.status).toBe('partial')
    act(() => {
      vi.advanceTimersByTime(3_999)
    })
    expect(isUsageSnapshotStale(result.current.snapshots.claude, result.current.nowMs)).toBe(false)

    act(() => {
      vi.advanceTimersByTime(101)
    })
    expect(result.current.nowMs).toBeGreaterThanOrEqual(resetMs)
    expect(isUsageSnapshotStale(result.current.snapshots.claude, result.current.nowMs)).toBe(true)
  })
})

describe('ProviderUsagePanel & useProviderUsage', () => {
  it('places Usage icon trigger directly above Settings in ProjectNavigation', () => {
    setupUsageBridge({
      codex: makeSnapshot('codex', {
        status: 'ready',
        fiveHour: { usedPercent: 10, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
        sevenDay: { usedPercent: 20, resetsAt: new Date(Date.now() + 7200_000).toISOString() },
        checkedAt: new Date().toISOString(),
        identityConfirmed: true,
      }),
      claude: makeSnapshot('claude', {
        status: 'ready',
        fiveHour: { usedPercent: 10, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
        sevenDay: { usedPercent: 20, resetsAt: new Date(Date.now() + 7200_000).toISOString() },
        checkedAt: new Date().toISOString(),
        identityConfirmed: true,
      }),
      agy: makeSnapshot('agy', {
        status: 'ready',
        fiveHour: { usedPercent: 15, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
        sevenDay: null,
        checkedAt: new Date().toISOString(),
        identityConfirmed: true,
        message: 'Gemini Models quota',
      }),
    })

    const project: Project = {
      id: crypto.randomUUID(),
      name: 'Demo',
      directoryPath: '/tmp/demo',
      kind: 'directory',
      createdAt: '2026-11-16T10:00:00.000Z',
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled navigation workspace stub for layout verification.
    const workspace = {
      catalog: { navigation: { projects: {} }, sessions: [] },
      creating: false,
      writingOrganization: false,
      checkingWrite: false,
      setVisibleWindows: vi.fn<() => void>(),
    } as unknown as SessionWorkspaceFlow

    render(
      <ProjectNavigation
        projects={[project]}
        sessions={[]}
        workspace={workspace}
        loading={false}
        adding={false}
        settingsButtonRef={{ current: null }}
        onAddProject={vi.fn<() => void>()}
        onArchiveProject={vi.fn<() => void>()}
        onRenameProject={vi.fn<() => Promise<{ ok: true; value: never }>>()}
        onOpenSettings={vi.fn<() => void>()}
        onRetrySessions={vi.fn<() => void>()}
        onStartSession={vi.fn<() => void>()}
        onSelectSession={vi.fn<() => void>()}
        onArchiveSession={vi.fn<() => void>()}
      />,
    )

    const usageButton = screen.getByRole('button', { name: 'Usage' })
    const settingsButton = screen.getByRole('button', { name: 'Settings' })
    expect(usageButton.parentElement).toBe(settingsButton.parentElement)
    expect(usageButton.nextElementSibling).toBe(settingsButton)
  })

  it('displays % left with warning (<=20%) and danger (<=5%) thresholds, omits absent windows, and distinguishes hover compact vs click detailed popovers', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-11-16T10:00:00.000Z')
    vi.setSystemTime(now)
    const resetFive = new Date(now.getTime() + 90 * 60_000).toISOString()
    const resetSeven = new Date(now.getTime() + 3600_000).toISOString()
    const resetAgy = new Date(now.getTime() + 45 * 60_000).toISOString()

    setupUsageBridge({
      codex: makeSnapshot('codex', {
        status: 'partial',
        fiveHour: { usedPercent: 80, resetsAt: resetFive }, // 20% left -> warning
        sevenDay: null, // absent 7d omitted
        checkedAt: now.toISOString(),
        cooldownUntil: new Date(now.getTime() + 25_000).toISOString(),
        identityConfirmed: true,
      }),
      claude: makeSnapshot('claude', {
        status: 'partial',
        fiveHour: null, // absent 5h omitted
        sevenDay: { usedPercent: 95, resetsAt: resetSeven }, // 5% left -> danger
        checkedAt: now.toISOString(),
        identityConfirmed: true,
      }),
      agy: makeSnapshot('agy', {
        status: 'ready',
        fiveHour: { usedPercent: 30, resetsAt: resetAgy }, // 70% left -> normal
        sevenDay: null,
        checkedAt: now.toISOString(),
        identityConfirmed: true,
        message: 'Gemini Models quota',
      }),
    })

    render(<ProviderUsagePanel visible />)
    await act(async () => {
      await Promise.resolve()
    })

    const trigger = screen.getByRole('button', { name: 'Usage' })
    // Danger (<=5%) takes precedence over warning (<=20%) on trigger dot.
    expect(trigger.querySelector('.bg-status-danger')).not.toBeNull()

    // Hover opens compact popover after 70ms without reset times or Refresh buttons.
    fireEvent.mouseEnter(trigger)
    act(() => {
      vi.advanceTimersByTime(75)
    })
    const compact = screen.getByRole('dialog', { name: 'Usage' })
    expect(compact.getAttribute('data-provider-usage-popover')).toBe('compact')
    expect(screen.getByText('Codex 5h: 20% left')).not.toBeNull()
    expect(screen.queryByText(/Codex 7d/u)).toBeNull()
    expect(screen.getByText('Claude Code 7d: 5% left')).not.toBeNull()
    expect(screen.queryByText(/Claude Code 5h/u)).toBeNull()
    expect(within(compact).queryByText(/Resets/u)).toBeNull()
    expect(within(compact).queryByRole('button', { name: /Refresh/u })).toBeNull()

    const codexSection = compact.querySelector('[data-provider-usage="codex"]')!
    expect(codexSection.querySelector('.bg-status-warning')).not.toBeNull()
    expect(codexSection.querySelector('.text-status-warning-foreground')).not.toBeNull()

    const claudeSection = compact.querySelector('[data-provider-usage="claude"]')!
    expect(claudeSection.querySelector('.bg-status-danger')).not.toBeNull()
    expect(claudeSection.querySelector('.text-status-danger-foreground')).not.toBeNull()

    const agySection = compact.querySelector<HTMLElement>('[data-provider-usage="agy"]')!
    expect(within(agySection).getByText('Antigravity')).not.toBeNull()
    expect(within(agySection).getByText('Gemini Models quota')).not.toBeNull()
    expect(screen.getByText('Antigravity 5h: 70% left')).not.toBeNull()

    // Leaving hover closes compact popover after 140ms.
    fireEvent.mouseLeave(trigger)
    act(() => {
      vi.advanceTimersByTime(145)
    })
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull()

    // Clicking trigger opens detailed popover with reset times and Refresh controls.
    fireEvent.click(trigger)
    const detailed = screen.getByRole('dialog', { name: 'Usage' })
    expect(detailed.getAttribute('data-provider-usage-popover')).toBe('detailed')
    expect(within(detailed).getByText('Resets in 1h 30m')).not.toBeNull()
    expect(within(detailed).getByText('Resets in 1h')).not.toBeNull()
    expect(within(detailed).getByText('Resets in 45m')).not.toBeNull()
    const refreshCodex = within(detailed).getByRole<HTMLButtonElement>('button', {
      name: 'Refresh Codex',
    })
    expect(refreshCodex.disabled).toBe(true)
    expect(refreshCodex.title).toBe('Refresh available in 25s')
    expect(
      within(detailed).getByRole<HTMLButtonElement>('button', { name: 'Refresh Claude Code' })
        .disabled,
    ).toBe(false)

    // Escape closes detailed popover.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Usage' })).toBeNull()
  })

  it('persists initial failure snapshot across Settings round-trip during cooldown without re-probing', async () => {
    const now = Date.now()
    const cooldownUntil = new Date(now + 30_000).toISOString()
    const failedCodex = makeSnapshot('codex', {
      status: 'unavailable',
      checkedAt: new Date(now).toISOString(),
      cooldownUntil,
      identityConfirmed: false,
      message: 'Unavailable',
    })
    const readyClaude = makeSnapshot('claude', {
      status: 'ready',
      fiveHour: { usedPercent: 12, resetsAt: new Date(now + 3600_000).toISOString() },
      sevenDay: { usedPercent: 34, resetsAt: new Date(now + 7200_000).toISOString() },
      checkedAt: new Date(now).toISOString(),
      cooldownUntil,
      identityConfirmed: true,
    })

    const readyAgy = makeSnapshot('agy', {
      status: 'ready',
      fiveHour: { usedPercent: 25, resetsAt: new Date(now + 3600_000).toISOString() },
      sevenDay: null,
      checkedAt: new Date(now).toISOString(),
      cooldownUntil,
      identityConfirmed: true,
      message: 'Gemini Models quota',
    })

    const bridge = setupUsageBridge(
      {
        codex: makeSnapshot('codex'),
        claude: makeSnapshot('claude'),
        agy: makeSnapshot('agy'),
      },
      async (provider) => ({
        ok: true,
        value: provider === 'codex' ? failedCodex : provider === 'agy' ? readyAgy : readyClaude,
      }),
    )

    // Passive mount must only read cached snapshots and never spawn external probes before user interaction.
    const view = render(<ProviderUsagePanel visible />)
    await waitFor(() => expect(bridge.getProviderUsage).toHaveBeenCalledTimes(3))
    expect(bridge.refreshProviderUsage).not.toHaveBeenCalled()

    // First click opens detailed popover and triggers initial probes -> unavailable during cooldown.
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }))
    await waitFor(() => expect(bridge.refreshProviderUsage).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByText('Unavailable')).not.toBeNull())
    const refreshAfterFirst = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Refresh Codex',
    })
    expect(refreshAfterFirst.disabled).toBe(true)

    // Simulate navigating to Settings (unmounts ProjectNavigation/ProviderUsagePanel) and returning!
    view.unmount()
    render(<ProviderUsagePanel visible />)
    await waitFor(() => expect(bridge.getProviderUsage).toHaveBeenCalledTimes(6))

    // Must NOT start another refreshProviderUsage during cooldown, and must preserve 'Unavailable'!
    expect(bridge.refreshProviderUsage).toHaveBeenCalledTimes(3)
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }))
    expect(screen.getByText('Unavailable')).not.toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh Codex' }).disabled).toBe(
      true,
    )
    expect(bridge.refreshProviderUsage).toHaveBeenCalledTimes(3)
  })

  it('recovers from cancelling with a single scheduler in useProviderUsage', async () => {
    vi.useFakeTimers()
    const snapshotsQueue: ProviderUsageSnapshot[] = [
      makeSnapshot('codex', { status: 'cancelling' }),
      makeSnapshot('codex', {
        status: 'ready',
        fiveHour: { usedPercent: 15, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
        sevenDay: null,
        checkedAt: new Date().toISOString(),
        identityConfirmed: true,
      }),
    ]

    const getProviderUsage = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => {
      if (provider === 'codex') {
        return {
          ok: true,
          value: snapshotsQueue.shift() ?? makeSnapshot('codex', { status: 'ready' }),
        }
      }
      return {
        ok: true,
        value: makeSnapshot('claude', {
          status: 'ready',
          fiveHour: { usedPercent: 5, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
          sevenDay: null,
          checkedAt: new Date().toISOString(),
          identityConfirmed: true,
        }),
      }
    })
    const refreshProviderUsage = vi.fn<DesktopBridge['refreshProviderUsage']>(
      async ({ provider }) => ({
        ok: true,
        value: makeSnapshot(provider, { status: 'cancelling' }),
      }),
    )
    const cancelProviderUsage = vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
      ok: true,
      value: { cancelled: true, settled: true },
    }))
    vi.stubGlobal('pact', {
      getProviderUsage,
      refreshProviderUsage,
      cancelProviderUsage,
    })

    render(<UsageStatusHarness />)

    // Initial getProviderUsage returns idle for codex? Here queue first returns 'cancelling'.
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Codex status' }).textContent).toBe('cancelling')
    expect(refreshProviderUsage).not.toHaveBeenCalled()

    // 350ms later, single scheduler polls getProviderUsage and recovers to 'ready'.
    await act(async () => {
      vi.advanceTimersByTime(355)
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Codex status' }).textContent).toBe('ready')
    expect(screen.getByRole('status', { name: 'Codex 5h' }).textContent).toBe('15')
    expect(getProviderUsage).toHaveBeenCalledTimes(4) // 1 initial codex + 1 initial claude + 1 initial agy + 1 scheduled codex

    // Advance well past 350ms: no duplicate/stray scheduler polls run once settled.
    await act(async () => {
      vi.advanceTimersByTime(1000)
      await Promise.resolve()
    })
    expect(getProviderUsage).toHaveBeenCalledTimes(4)

    // Also verify refreshProviderUsage -> 'cancelling' -> single 350ms sync -> 'idle' -> refreshes once.
    cleanup()
    const statesAfterCancel: ProviderUsageSnapshot[] = [
      makeSnapshot('codex', { status: 'cancelling' }),
      makeSnapshot('codex', {
        status: 'idle',
      }),
    ]
    const get2 = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => ({
      ok: true,
      value:
        provider === 'codex'
          ? (statesAfterCancel.shift() ?? makeSnapshot('codex', { status: 'idle' }))
          : makeSnapshot('claude', {
              status: 'ready',
              fiveHour: { usedPercent: 5, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
              sevenDay: null,
              checkedAt: new Date().toISOString(),
              identityConfirmed: true,
            }),
    }))
    let codexRefreshCount = 0
    const refresh2 = vi.fn<DesktopBridge['refreshProviderUsage']>(async ({ provider }) => {
      if (provider === 'codex') {
        codexRefreshCount += 1
        return {
          ok: true,
          value:
            codexRefreshCount === 1
              ? makeSnapshot('codex', { status: 'cancelling' })
              : makeSnapshot('codex', {
                  status: 'ready',
                  fiveHour: {
                    usedPercent: 30,
                    resetsAt: new Date(Date.now() + 3600_000).toISOString(),
                  },
                  sevenDay: null,
                  checkedAt: new Date().toISOString(),
                  identityConfirmed: true,
                }),
        }
      }
      return { ok: true, value: makeSnapshot('claude', { status: 'ready' }) }
    })
    vi.stubGlobal('pact', {
      getProviderUsage: get2,
      refreshProviderUsage: refresh2,
      cancelProviderUsage,
    })

    render(<UsageRefreshHarness />)
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Status' }).textContent).toBe('cancelling')

    // Second cancelling poll at +350ms, then settles to idle at +700ms without auto-starting another CLI probe.
    await act(async () => {
      vi.advanceTimersByTime(355)
      await Promise.resolve()
    })
    await act(async () => {
      vi.advanceTimersByTime(355)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Status' }).textContent).toBe('idle')
    expect(codexRefreshCount).toBe(1)

    // Subsequent user Refresh succeeds without getting stuck in cancelling.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Status' }).textContent).toBe('ready')
    expect(screen.getByRole('status', { name: 'Percent' }).textContent).toBe('30')
    expect(codexRefreshCount).toBe(2)

    // Verify close_unconfirmed uses exponential backoff and clears once resolved.
    cleanup()
    const closeQueue: ProviderUsageSnapshot[] = [
      makeSnapshot('codex', { status: 'close_unconfirmed', message: 'Wait to retry' }),
      makeSnapshot('codex', { status: 'close_unconfirmed', message: 'Wait to retry' }),
      makeSnapshot('codex', { status: 'idle' }),
    ]
    const getClose = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => ({
      ok: true,
      value:
        provider === 'codex'
          ? (closeQueue.shift() ?? makeSnapshot('codex', { status: 'idle' }))
          : makeSnapshot('claude', { status: 'idle' }),
    }))
    vi.stubGlobal('pact', {
      getProviderUsage: getClose,
      refreshProviderUsage: refresh2,
      cancelProviderUsage,
    })

    render(<UsageStatusHarness />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Codex status' }).textContent).toBe(
      'close_unconfirmed',
    )
    await act(async () => {
      vi.advanceTimersByTime(355) // 1st backoff = 350ms
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Codex status' }).textContent).toBe(
      'close_unconfirmed',
    )
    await act(async () => {
      vi.advanceTimersByTime(705) // 2nd backoff = 700ms
      await Promise.resolve()
    })
    expect(screen.getByRole('status', { name: 'Codex status' }).textContent).toBe('idle')
  })

  it('renders multiple Antigravity quota pools in compact and detailed popovers, formats >24h resets in English, and aggregates badge/stale state across all pools', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-11-19T17:20:00.000Z')
    vi.setSystemTime(now)
    const resetFive = new Date(now.getTime() + 4 * 60 * 60_000).toISOString()
    const resetSevenGemini = new Date(now.getTime() + 5 * 86_400_000).toISOString()
    const resetSevenPartner = new Date(now.getTime() + 6 * 86_400_000).toISOString()

    setupUsageBridge({
      codex: makeSnapshot('codex', {
        status: 'ready',
        fiveHour: null,
        sevenDay: { usedPercent: 22, resetsAt: resetSevenGemini },
        checkedAt: now.toISOString(),
        identityConfirmed: true,
      }),
      claude: makeSnapshot('claude', {
        status: 'not_applicable',
        checkedAt: now.toISOString(),
        identityConfirmed: true,
        message: 'No plan limits',
      }),
      agy: makeSnapshot('agy', {
        status: 'ready',
        fiveHour: { usedPercent: 1, resetsAt: resetFive },
        sevenDay: { usedPercent: 54, resetsAt: resetSevenGemini },
        pools: [
          {
            id: 'gemini',
            label: 'Gemini Models',
            fiveHour: { usedPercent: 1, resetsAt: resetFive },
            sevenDay: { usedPercent: 54, resetsAt: resetSevenGemini },
          },
          {
            id: 'claude-gpt',
            label: 'Claude & GPT',
            fiveHour: { usedPercent: 0, resetsAt: resetFive },
            sevenDay: { usedPercent: 96, resetsAt: resetSevenPartner }, // 4% left -> danger
          },
        ],
        checkedAt: now.toISOString(),
        identityConfirmed: false,
        message: 'Gemini Models quota',
      }),
    })

    render(<ProviderUsagePanel visible />)
    await act(async () => {
      await Promise.resolve()
    })

    // Danger dot reflects <=5% left in the secondary Claude & GPT pool even when Gemini is 99% left.
    const trigger = screen.getByRole('button', { name: 'Usage' })
    expect(trigger.querySelector('.bg-status-danger')).not.toBeNull()

    // Compact hover popover shows both pools without duplicating the single-pool message caption.
    fireEvent.mouseEnter(trigger)
    act(() => {
      vi.advanceTimersByTime(75)
    })
    const compact = screen.getByRole('dialog', { name: 'Usage' })
    const compactAgy = compact.querySelector<HTMLElement>('[data-provider-usage="agy"]')!
    expect(within(compactAgy).getByText('Gemini Models')).not.toBeNull()
    expect(within(compactAgy).getByText('Claude & GPT')).not.toBeNull()
    expect(within(compactAgy).queryByText('Gemini Models quota')).toBeNull()
    expect(within(compactAgy).getByText('Antigravity Gemini Models 5h: 99% left')).not.toBeNull()
    expect(within(compactAgy).getByText('Antigravity Gemini Models 7d: 46% left')).not.toBeNull()
    expect(within(compactAgy).getByText('Antigravity Claude & GPT 5h: 100% left')).not.toBeNull()
    expect(within(compactAgy).getByText('Antigravity Claude & GPT 7d: 4% left')).not.toBeNull()

    // Detailed click popover shows English weekday + 24h reset times (never Chinese locale text).
    fireEvent.click(trigger)
    const detailed = screen.getByRole('dialog', { name: 'Usage' })
    expect(detailed.getAttribute('data-provider-usage-popover')).toBe('detailed')
    const resetLines = within(detailed).getAllByText(/^Resets /u)
    expect(resetLines.length).toBeGreaterThanOrEqual(3)
    const weekdayLines = resetLines.filter((el) => !el.textContent?.startsWith('Resets in '))
    expect(weekdayLines.length).toBeGreaterThanOrEqual(3)
    for (const el of weekdayLines) {
      expect(el.textContent).toMatch(/^Resets (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{2}:\d{2}$/u)
    }

    // Secondary pool reset expiry triggers stale detection via isUsageSnapshotStale.
    const expiredSecondary = makeSnapshot('agy', {
      status: 'ready',
      fiveHour: { usedPercent: 1, resetsAt: new Date(now.getTime() + 600_000).toISOString() },
      sevenDay: { usedPercent: 50, resetsAt: new Date(now.getTime() + 600_000).toISOString() },
      pools: [
        {
          id: 'gemini',
          label: 'Gemini Models',
          fiveHour: { usedPercent: 1, resetsAt: new Date(now.getTime() + 600_000).toISOString() },
          sevenDay: { usedPercent: 50, resetsAt: new Date(now.getTime() + 600_000).toISOString() },
        },
        {
          id: 'claude-gpt',
          label: 'Claude & GPT',
          fiveHour: { usedPercent: 10, resetsAt: new Date(now.getTime() - 1_000).toISOString() },
          sevenDay: { usedPercent: 20, resetsAt: new Date(now.getTime() + 600_000).toISOString() },
        },
      ],
      checkedAt: now.toISOString(),
      identityConfirmed: false,
    })
    expect(isUsageSnapshotStale(expiredSecondary, now.getTime())).toBe(true)
  })

  it('recovers from close_unconfirmed via realistic idle transition while open, on popover reopen, without looping on cancel, and fences stale sync replies', async () => {
    vi.useFakeTimers()
    const readyAgy = makeSnapshot('agy', {
      status: 'ready',
      fiveHour: { usedPercent: 4, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
      sevenDay: { usedPercent: 50, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
      checkedAt: new Date().toISOString(),
      identityConfirmed: true,
    })

    // 1. Open popover: refresh -> close_unconfirmed -> poll returns close_unconfirmed -> poll returns realistic 'idle' -> auto-triggers refresh -> ready.
    const agyGetQueue: ProviderUsageSnapshot[] = [
      makeSnapshot('agy', { status: 'idle' }),
      makeSnapshot('agy', { status: 'close_unconfirmed', message: 'Wait to retry' }),
      makeSnapshot('agy', { status: 'idle' }),
    ]
    const agyRefreshQueue: ProviderUsageSnapshot[] = [
      makeSnapshot('agy', { status: 'close_unconfirmed', message: 'Wait to retry' }),
      readyAgy,
    ]
    const getProviderUsage = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => ({
      ok: true,
      value:
        provider === 'agy'
          ? (agyGetQueue.shift() ?? makeSnapshot('agy', { status: 'idle' }))
          : makeSnapshot(provider, {
              status: 'ready',
              fiveHour: { usedPercent: 10, resetsAt: null },
            }),
    }))
    const refreshProviderUsage = vi.fn<DesktopBridge['refreshProviderUsage']>(
      async ({ provider }) => ({
        ok: true,
        value:
          provider === 'agy'
            ? (agyRefreshQueue.shift() ?? readyAgy)
            : makeSnapshot(provider, {
                status: 'ready',
                fiveHour: { usedPercent: 10, resetsAt: null },
              }),
      }),
    )
    vi.stubGlobal('pact', {
      getProviderUsage,
      refreshProviderUsage,
      cancelProviderUsage: vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
        ok: true,
        value: { cancelled: true, settled: true },
      })),
    })

    render(<ProviderUsagePanel visible />)
    await act(async () => {
      await Promise.resolve()
    })

    const trigger = screen.getByRole('button', { name: 'Usage' })
    fireEvent.click(trigger)
    await act(async () => {
      await Promise.resolve()
    })
    const detailed = screen.getByRole('dialog', { name: 'Usage' })
    const agySection = detailed.querySelector<HTMLElement>('[data-provider-usage="agy"]')!
    expect(within(agySection).getByText('Wait to retry')).not.toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(355)
      await Promise.resolve()
    })
    expect(within(agySection).getByText('Wait to retry')).not.toBeNull()

    // Realistic backend returns 'idle' once cleared; open panel must auto-refresh to 'ready' instead of hanging in skeleton.
    await act(async () => {
      vi.advanceTimersByTime(705)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(within(agySection).getByText('96% left')).not.toBeNull()
    expect(refreshProviderUsage.mock.calls.filter(([arg]) => arg.provider === 'agy')).toHaveLength(
      2,
    )

    // 2. Exhausted close_unconfirmed -> close popover -> reopen triggers single-flight sync -> idle -> refresh -> ready,
    // and rapid repeated hover/click does not stack concurrent getProviderUsage calls.
    cleanup()
    let resolveDelayedAgyGet!: (res: RpcResult<ProviderUsageSnapshot>) => void
    let agyGetCalls = 0
    let agyRefreshCalls = 0
    const getReopen = vi.fn<DesktopBridge['getProviderUsage']>(({ provider }) => {
      if (provider !== 'agy') {
        return Promise.resolve({
          ok: true as const,
          value: makeSnapshot(provider, {
            status: 'ready',
            fiveHour: { usedPercent: 10, resetsAt: null },
          }),
        })
      }
      agyGetCalls += 1
      if (agyGetCalls <= 11) {
        return Promise.resolve({
          ok: true as const,
          value: makeSnapshot('agy', { status: 'close_unconfirmed', message: 'Wait to retry' }),
        })
      }
      return new Promise<RpcResult<ProviderUsageSnapshot>>((resolve) => {
        resolveDelayedAgyGet = resolve
      })
    })
    const refreshReopen = vi.fn<DesktopBridge['refreshProviderUsage']>(async ({ provider }) => {
      if (provider === 'agy') {
        agyRefreshCalls += 1
        // First refresh after reopen returns 'idle' (simulating cancellation) — must NOT loop!
        if (agyRefreshCalls === 1) {
          return { ok: true, value: makeSnapshot('agy', { status: 'idle' }) }
        }
        return { ok: true, value: readyAgy }
      }
      return {
        ok: true,
        value: makeSnapshot(provider, {
          status: 'ready',
          fiveHour: { usedPercent: 10, resetsAt: null },
        }),
      }
    })
    vi.stubGlobal('pact', {
      getProviderUsage: getReopen,
      refreshProviderUsage: refreshReopen,
      cancelProviderUsage: vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
        ok: true,
        value: { cancelled: true, settled: true },
      })),
    })

    render(<ProviderUsagePanel visible />)
    await act(async () => {
      await Promise.resolve()
    })
    // Exhaust all 10 backoff polls while panel is closed.
    for (let i = 0; i < 10; i += 1) {
      // oxlint-disable-next-line no-await-in-loop -- Stepping fake backoff timers sequentially.
      await act(async () => {
        vi.advanceTimersByTime(5_100)
        await Promise.resolve()
      })
    }
    expect(agyGetCalls).toBe(11)

    // Reopen popover (hover + immediate click): must issue only ONE in-flight sync for agy (deduped).
    const trigger2 = screen.getByRole('button', { name: 'Usage' })
    fireEvent.mouseEnter(trigger2)
    act(() => {
      vi.advanceTimersByTime(75)
    })
    fireEvent.click(trigger2)
    expect(agyGetCalls).toBe(12)

    // Resolve delayed sync to 'idle': panel triggers ONE refresh (which returns 'idle' simulating cancel) and MUST NOT loop!
    await act(async () => {
      resolveDelayedAgyGet({ ok: true, value: makeSnapshot('agy', { status: 'idle' }) })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(agyRefreshCalls).toBe(1)

    // 3. Stale in-flight getProviderUsage cannot overwrite a fresher refreshProviderUsage snapshot.
    cleanup()
    let resolveStaleGet!: (res: RpcResult<ProviderUsageSnapshot>) => void
    let agyGetCount3 = 0
    vi.stubGlobal('pact', {
      getProviderUsage: vi.fn<DesktopBridge['getProviderUsage']>(({ provider }) => {
        if (provider !== 'agy') {
          return Promise.resolve({
            ok: true as const,
            value: makeSnapshot(provider, {
              status: 'ready',
              fiveHour: { usedPercent: 10, resetsAt: null },
            }),
          })
        }
        agyGetCount3 += 1
        if (agyGetCount3 === 1) {
          return new Promise<RpcResult<ProviderUsageSnapshot>>((resolve) => {
            resolveStaleGet = resolve
          })
        }
        return Promise.resolve({ ok: true as const, value: readyAgy })
      }),
      refreshProviderUsage: vi.fn<DesktopBridge['refreshProviderUsage']>(async ({ provider }) => ({
        ok: true,
        value: provider === 'agy' ? readyAgy : makeSnapshot(provider, { status: 'ready' }),
      })),
      cancelProviderUsage: vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
        ok: true,
        value: { cancelled: true, settled: true },
      })),
    })

    render(<ProviderUsagePanel visible />)
    const trigger3 = screen.getByRole('button', { name: 'Usage' })
    fireEvent.click(trigger3)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const dialog3 = screen.getByRole('dialog', { name: 'Usage' })
    expect(
      within(dialog3.querySelector<HTMLElement>('[data-provider-usage="agy"]')!).getByText(
        '96% left',
      ),
    ).not.toBeNull()

    // Now resolve the older in-flight getProviderUsage with stale close_unconfirmed -> must be ignored!
    await act(async () => {
      resolveStaleGet({
        ok: true,
        value: makeSnapshot('agy', { status: 'close_unconfirmed', message: 'Wait to retry' }),
      })
      await Promise.resolve()
    })
    expect(
      within(dialog3.querySelector<HTMLElement>('[data-provider-usage="agy"]')!).getByText(
        '96% left',
      ),
    ).not.toBeNull()
  })

  it('displays local vs remote host scope, clears previous host cache on switch, and guards offline state', async () => {
    const remoteHostId = '11111111111111111111111111111111'
    const localHost: RemoteActiveHostContext = {
      hostKey: 'local',
      kind: 'local',
      hostPlatform: 'darwin',
      connectionState: 'connected',
    }
    const remoteConnectedHost: RemoteActiveHostContext = {
      hostKey: `remote:${remoteHostId}`,
      kind: 'remote',
      hostId: remoteHostId,
      hostName: 'Workstation-Win',
      hostPlatform: 'win32',
      connectionState: 'connected',
    }
    const remoteOfflineHost: RemoteActiveHostContext = {
      ...remoteConnectedHost,
      connectionState: 'disconnected',
    }
    const remoteReconnectingHost: RemoteActiveHostContext = {
      ...remoteConnectedHost,
      connectionState: 'reconnecting',
    }

    let activeBackend: 'local' | 'remote' = 'local'
    let resolveStaleLocalRefresh!: (result: RpcResult<ProviderUsageSnapshot>) => void
    const getProviderUsage = vi.fn<DesktopBridge['getProviderUsage']>(async ({ provider }) => ({
      ok: true,
      value:
        activeBackend === 'local'
          ? makeSnapshot(provider, {
              status: 'ready',
              fiveHour: { usedPercent: 15, resetsAt: null },
            })
          : makeSnapshot(provider, {
              status: 'ready',
              fiveHour: { usedPercent: 72, resetsAt: null },
            }),
    }))
    const refreshProviderUsage = vi.fn<DesktopBridge['refreshProviderUsage']>(({ provider }) => {
      if (activeBackend === 'local' && provider === 'codex') {
        return new Promise<RpcResult<ProviderUsageSnapshot>>((resolve) => {
          resolveStaleLocalRefresh = resolve
        })
      }
      return Promise.resolve({
        ok: true,
        value: makeSnapshot(provider, {
          status: 'ready',
          fiveHour: { usedPercent: activeBackend === 'local' ? 15 : 72, resetsAt: null },
        }),
      })
    })
    const cancelProviderUsage = vi.fn<DesktopBridge['cancelProviderUsage']>(async () => ({
      ok: true,
      value: { cancelled: false, settled: true },
    }))
    vi.stubGlobal('pact', {
      getProviderUsage,
      refreshProviderUsage,
      cancelProviderUsage,
    })

    const view = render(<ProviderUsagePanel visible activeHost={localHost} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const trigger = screen.getByRole('button', { name: 'Usage' })
    fireEvent.click(trigger)
    let dialog = screen.getByRole('dialog', { name: 'Usage' })
    expect(within(dialog).getByText('Local')).not.toBeNull()
    expect(
      within(dialog.querySelector<HTMLElement>('[data-provider-usage="codex"]')!).getByText(
        '85% left',
      ),
    ).not.toBeNull()

    // Start an in-flight local Codex refresh, then switch active host to remote Workstation-Win.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Refresh Codex' }))
    activeBackend = 'remote'
    view.rerender(<ProviderUsagePanel visible activeHost={remoteConnectedHost} />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    dialog = screen.getByRole('dialog', { name: 'Usage' })
    expect(within(dialog).getByText('Remote · Workstation-Win')).not.toBeNull()
    expect(
      within(dialog.querySelector<HTMLElement>('[data-provider-usage="codex"]')!).getByText(
        '28% left',
      ),
    ).not.toBeNull()
    // Switching host must NOT send a cancel RPC to the newly active remote host.
    expect(cancelProviderUsage).not.toHaveBeenCalled()

    // Late resolution of the old local refresh must be ignored and never overwrite remote usage.
    await act(async () => {
      resolveStaleLocalRefresh({
        ok: true,
        value: makeSnapshot('codex', {
          status: 'ready',
          fiveHour: { usedPercent: 1, resetsAt: null },
        }),
      })
      await Promise.resolve()
    })
    expect(
      within(dialog.querySelector<HTMLElement>('[data-provider-usage="codex"]')!).getByText(
        '28% left',
      ),
    ).not.toBeNull()

    // Offline remote host shows Offline badge and disables manual refresh.
    view.rerender(<ProviderUsagePanel visible activeHost={remoteOfflineHost} />)
    dialog = screen.getByRole('dialog', { name: 'Usage' })
    expect(within(dialog).getByText('Offline')).not.toBeNull()
    expect(
      within(dialog).getByRole('button', { name: 'Refresh Codex' }).hasAttribute('disabled'),
    ).toBe(true)

    // Reconnecting remote host shows Reconnecting badge and keeps refresh disabled.
    view.rerender(<ProviderUsagePanel visible activeHost={remoteReconnectingHost} />)
    dialog = screen.getByRole('dialog', { name: 'Usage' })
    expect(within(dialog).getByText('Reconnecting')).not.toBeNull()
    expect(
      within(dialog).getByRole('button', { name: 'Refresh Codex' }).hasAttribute('disabled'),
    ).toBe(true)
  })
})
