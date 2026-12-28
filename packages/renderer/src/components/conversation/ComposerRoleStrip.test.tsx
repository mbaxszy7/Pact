// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
  type LocaleSnapshot,
  type RuntimePreparation,
  type SessionLeadModelSaveInput,
  type SessionSettings,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
import { SettingsSelect } from '../settings/session/SettingsSelect'
import { resolveAtomicLeadModelChange } from './ComposerLeadModelFields'
import { ComposerRoleStrip, buildComposerRoleSummaries } from './ComposerRoleStrip'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubLocale(locale: 'en' | 'zh-Hans'): void {
  const snapshot: LocaleSnapshot = {
    requested: { preference: locale, revision: 1 },
    effective: { locale, systemLocale: locale, direction: 'ltr', revision: 1 },
  }
  vi.stubGlobal('pact', {
    onLocaleChanged: vi.fn<DesktopBridge['onLocaleChanged']>(() => () => undefined),
    getLocaleSettings: vi.fn<DesktopBridge['getLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
    updateLocaleSettings: vi.fn<DesktopBridge['updateLocaleSettings']>(async () => ({
      ok: true,
      value: snapshot,
    })),
  })
}

function makeSettings(overrides?: Partial<SessionSettings>): SessionSettings {
  return {
    lead: {
      agentId: 'agy',
      model: 'gemini-4-neon',
      effort: 'xhigh',
      speed: 'native',
      capability: 'write',
      permissionMode: 'ask',
    },
    roles: [
      {
        ...defaultBuiltInAdvisorRole('codex', {
          model: 'gpt-6.2-astra',
          effort: 'xhigh',
          position: 0,
        }),
        definitionRevision: 1,
        retiredAt: null,
      },
      {
        id: '11111111-1111-4111-8111-111111111111',
        slug: 'coder',
        isBuiltin: false,
        displayName: 'Coder',
        specialty: 'Implements focused changes',
        capability: 'write',
        writeScope: null,
        agentId: 'codex',
        model: 'gpt-6.2-sol',
        effort: ' high ',
        speed: 'native',
        instructions: '',
        position: 1,
        definitionRevision: 1,
        retiredAt: null,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        slug: 'reviewer',
        isBuiltin: false,
        displayName: 'Reviewer',
        specialty: 'Reviews changes',
        capability: 'read_only',
        writeScope: null,
        agentId: 'claude',
        model: 'claude-sonnet-5-5',
        effort: null,
        speed: 'native',
        instructions: '',
        position: 2,
        definitionRevision: 1,
        retiredAt: null,
      },
    ],
    ...overrides,
  }
}

describe('ComposerRoleStrip effort display', () => {
  it('extracts trimmed effortLabel and omits blank or null effort in buildComposerRoleSummaries', () => {
    const settings = makeSettings()
    const summaries = buildComposerRoleSummaries(settings, {
      lead: 'Lead',
      defaultModel: 'Default',
    })

    expect(summaries.map((item) => [item.label, item.modelLabel, item.effortLabel])).toEqual([
      ['Lead', 'gemini-4-neon', 'xhigh'],
      ['@advisor', 'gpt-6.2-astra', 'xhigh'],
      ['@coder', 'gpt-6.2-sol', 'high'],
      ['@reviewer', 'claude-sonnet-5-5', undefined],
    ])

    const blankEffortSummaries = buildComposerRoleSummaries(
      makeSettings({
        lead: {
          agentId: 'agy',
          model: null,
          effort: '   ',
          speed: 'native',
          capability: 'write',
          permissionMode: 'ask',
        },
        roles: [],
      }),
      { lead: 'Lead', defaultModel: 'Default' },
    )
    expect(blankEffortSummaries[0]?.modelLabel).toBe('Default')
    expect(blankEffortSummaries[0]?.effortLabel).toBeUndefined()
  })

  it('renders effort in popover rows and trigger tooltip across en and zh-Hans locales', async () => {
    stubLocale('en')
    const settings = makeSettings()
    const { container } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-effort-en"
          settings={settings}
          onInsertRoleMention={vi.fn<(slug: string) => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Antigravity · gemini-4-neon · xhigh')).toBeTruthy()
    })
    expect(screen.getByText('Codex · gpt-6.2-astra · xhigh')).toBeTruthy()
    expect(screen.getByText('Codex · gpt-6.2-sol · high')).toBeTruthy()
    expect(screen.getByText('Claude · claude-sonnet-5-5')).toBeTruthy()

    const trigger = container.querySelector('[data-pact-role-strip-trigger]')
    expect(trigger?.getAttribute('title')).toBe('Lead · Antigravity · gemini-4-neon · xhigh')
    expect(trigger?.textContent).not.toContain('xhigh')

    cleanup()
    stubLocale('zh-Hans')
    const zh = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-effort-zh"
          settings={settings}
          onInsertRoleMention={vi.fn<(slug: string) => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      const zhTrigger = zh.container.querySelector('[data-pact-role-strip-trigger]')
      expect(zhTrigger?.getAttribute('title')).toBe(
        '主 Agent · Antigravity · gemini-4-neon · xhigh',
      )
    })
    expect(screen.getByText('Antigravity · gemini-4-neon · xhigh')).toBeTruthy()
    expect(screen.getByText('Claude · claude-sonnet-5-5')).toBeTruthy()
  })

  it('omits effort from trigger tooltip when Lead effort is unset', async () => {
    stubLocale('en')
    const { container } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-no-effort"
          settings={makeSettings({
            lead: {
              agentId: 'codex',
              model: 'gpt-6.2-astra',
              effort: null,
              speed: 'native',
              capability: 'write',
              permissionMode: 'ask',
            },
            roles: [],
          })}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      const trigger = container.querySelector('[data-pact-role-strip-trigger]')
      expect(trigger?.getAttribute('title')).toBe('Lead · Codex · gpt-6.2-astra')
    })
    expect(screen.getByText('Codex · gpt-6.2-astra')).toBeTruthy()
  })

  it('shows amber hard-failure dot and reason only for confirmed hard failures, never for cannot_verify', async () => {
    stubLocale('en')
    const now = new Date().toISOString()
    const runtimePreparation: RuntimePreparation = {
      firstUse: false,
      defaultConfiguredAgents: ['claude', 'codex'],
      agents: [
        { agentId: 'claude', state: 'ready', version: '2.1.272', checkedAt: now },
        { agentId: 'codex', state: 'authentication_required', version: '0.159.2', checkedAt: now },
        {
          agentId: 'agy',
          state: 'cannot_verify',
          version: '1.5.9',
          detail: 'Authentication check timed out.',
          checkedAt: now,
        },
      ],
    }

    render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-runtime-dots"
          settings={makeSettings()}
          runtimePreparation={runtimePreparation}
          onInsertRoleMention={vi.fn<(slug: string) => void>()}
        />
      </LocaleProvider>,
    )

    await waitFor(() => {
      expect(screen.getAllByText('Codex · Sign-in required')).toHaveLength(2)
    })
    expect(screen.getByText('Antigravity · gemini-4-neon · xhigh')).toBeTruthy()
    expect(screen.queryByText(/cannot_verify|timed out/iu)).toBeNull()
  })

  it('loads single-CLI catalog on popover open, clamps incompatible effort atomically, shows active-run next-turn note, and opens Session settings on Switch CLI…', async () => {
    stubLocale('en')
    const codexCatalog = {
      agentId: 'codex' as const,
      status: 'available' as const,
      models: [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT-6.3 Astra',
          supportedEfforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
        {
          id: 'gpt-mini',
          displayName: 'GPT Mini',
          supportedEfforts: ['low'],
          defaultEffort: 'low',
        },
      ],
      checkedAt: '2026-12-22T00:00:00.000Z',
    }
    const getSessionSettings = vi.fn<
      (sessionId: string, requestedAgents?: readonly string[]) => Promise<unknown>
    >(async (_sessionId: string, _requestedAgents?: readonly string[]) => ({
      ok: true as const,
      value: {
        session: {
          id: 'session-inline-picker',
          projectId: 'proj-1',
          title: 'Inline Picker',
          status: 'idle' as const,
          settingsRevision: 4,
          settings: makeSettings({
            lead: {
              agentId: 'codex',
              model: 'gpt-6.3-astra',
              effort: 'high',
              speed: 'native',
              capability: 'write',
              permissionMode: 'ask',
            },
          }),
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
          activity: { state: 'idle' as const },
          pinned: false,
          archived: false,
          sidebarHidden: false,
        },
        leadSwitchBlockReason: null,
        modelCatalogs: {
          claude: {
            agentId: 'claude' as const,
            status: 'unavailable' as const,
            models: [],
            checkedAt: '2026-12-22T00:00:00.000Z',
          },
          codex: codexCatalog,
        },
      },
    }))
    Object.assign(window.pact, { getSessionSettings })

    const onSaveLeadModel = vi
      .fn<(input: SessionLeadModelSaveInput) => Promise<boolean>>()
      .mockResolvedValue(true)
    const onOpenSessionSettings = vi.fn<() => void>()

    const { container } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-inline-picker"
          settingsRevision={4}
          activeRunInProgress={true}
          settings={makeSettings({
            lead: {
              agentId: 'codex',
              model: 'gpt-6.3-astra',
              effort: 'high',
              speed: 'native',
              capability: 'write',
              permissionMode: 'ask',
            },
          })}
          onSaveLeadModel={onSaveLeadModel}
          onOpenSessionSettings={onOpenSessionSettings}
        />
      </LocaleProvider>,
    )

    const popover = container.querySelector('[data-pact-role-roster-popover]')!
    const toggleEvent = new Event('beforetoggle')
    Object.defineProperty(toggleEvent, 'newState', { value: 'open' })
    fireEvent(popover, toggleEvent)

    await waitFor(() => {
      expect(getSessionSettings).toHaveBeenCalledWith('session-inline-picker', ['codex'])
    })

    expect(
      screen.getByText('Current reply keeps its settings. New settings apply next turn.'),
    ).toBeTruthy()
    const modelSelect = container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-model]',
    )!
    await waitFor(() => expect(modelSelect.disabled).toBe(false))

    fireEvent.change(modelSelect, { target: { value: 'gpt-mini' } })
    await waitFor(() => {
      expect(onSaveLeadModel).toHaveBeenCalledWith({
        sessionId: 'session-inline-picker',
        expectedRevision: 4,
        model: 'gpt-mini',
        effort: null,
      })
    })

    expect(resolveAtomicLeadModelChange('gpt-6.3-astra', 'high', codexCatalog)).toEqual({
      model: 'gpt-6.3-astra',
      effort: 'high',
    })
    expect(resolveAtomicLeadModelChange(null, 'high', codexCatalog)).toEqual({
      model: null,
      effort: null,
    })

    fireEvent.click(container.querySelector('[data-pact-composer-switch-cli]')!)
    expect(onOpenSessionSettings).toHaveBeenCalledTimes(1)
  })

  it('retries catalog fetch after popover close and reopen on transient error or temporary unavailable status', async () => {
    stubLocale('en')
    const codexAvailable = {
      agentId: 'codex' as const,
      status: 'available' as const,
      models: [
        {
          id: 'gpt-6.3-astra',
          displayName: 'GPT-6.3 Astra',
          supportedEfforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
      checkedAt: '2026-12-22T00:00:00.000Z',
    }
    let attempt = 0
    const getSessionSettings = vi.fn<
      (sessionId: string, requestedAgents?: readonly string[]) => Promise<unknown>
    >(async () => {
      attempt += 1
      if (attempt === 1) {
        return { ok: false as const, error: { code: 'internal_error', message: 'Transient error' } }
      }
      if (attempt === 2) {
        return {
          ok: true as const,
          value: {
            session: { id: 'session-retry', settingsRevision: 1 },
            modelCatalogs: {
              codex: {
                agentId: 'codex' as const,
                status: 'unavailable' as const,
                models: [],
                checkedAt: '2026-12-22T00:00:00.000Z',
              },
            },
          },
        }
      }
      return {
        ok: true as const,
        value: {
          session: { id: 'session-retry', settingsRevision: 1 },
          modelCatalogs: { codex: codexAvailable },
        },
      }
    })
    Object.assign(window.pact, { getSessionSettings })

    const { container } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-retry"
          settingsRevision={1}
          settings={makeSettings({
            lead: {
              agentId: 'codex',
              model: null,
              effort: null,
              speed: 'native',
              capability: 'write',
              permissionMode: 'ask',
            },
            roles: [],
          })}
          onSaveLeadModel={vi
            .fn<(input: SessionLeadModelSaveInput) => Promise<boolean>>()
            .mockResolvedValue(true)}
        />
      </LocaleProvider>,
    )

    const popover = container.querySelector('[data-pact-role-roster-popover]')!
    const toggle = (state: 'open' | 'closed'): void => {
      const event = new Event('beforetoggle')
      Object.defineProperty(event, 'newState', { value: state })
      fireEvent(popover, event)
    }

    // Open #1: transient ok: false failure
    toggle('open')
    await waitFor(() => expect(getSessionSettings).toHaveBeenCalledTimes(1))
    toggle('closed')

    // Open #2: temporary unavailable catalog -> does not lock out future reopen
    toggle('open')
    await waitFor(() => expect(getSessionSettings).toHaveBeenCalledTimes(2))
    toggle('closed')

    // Open #3: succeeds and populates GPT-6.3 Astra
    toggle('open')
    await waitFor(() => expect(getSessionSettings).toHaveBeenCalledTimes(3))
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'GPT-6.3 Astra', hidden: true })).toBeTruthy()
    })
  })

  it('preserves Lead hard-failure and disabled-CLI indicators in inline picker and skips catalog fetch when Lead CLI is disabled', async () => {
    stubLocale('en')
    const getSessionSettings = vi.fn<
      (sessionId: string, requestedAgents?: readonly string[]) => Promise<unknown>
    >(async () => ({ ok: false as const, error: { code: 'internal_error', message: 'unused' } }))
    Object.assign(window.pact, { getSessionSettings })

    const now = new Date().toISOString()
    const hardFailurePrep: RuntimePreparation = {
      firstUse: false,
      defaultConfiguredAgents: ['codex'],
      agents: [
        { agentId: 'claude', state: 'ready', version: '2.1.272', checkedAt: now },
        { agentId: 'codex', state: 'authentication_required', version: '0.159.2', checkedAt: now },
        { agentId: 'agy', state: 'ready', version: '1.5.9', checkedAt: now },
      ],
    }

    const codexLeadSettings = makeSettings({
      lead: {
        agentId: 'codex',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
        permissionMode: 'ask',
      },
      roles: [],
    })

    const onSaveLeadModel = vi
      .fn<(input: SessionLeadModelSaveInput) => Promise<boolean>>()
      .mockResolvedValue(true)

    const { container, rerender } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-lead-readiness"
          settings={codexLeadSettings}
          runtimePreparation={hardFailurePrep}
          onSaveLeadModel={onSaveLeadModel}
          onOpenSessionSettings={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )

    const leadRow = container.querySelector('[data-pact-role-roster-row="lead"]')
    expect(leadRow?.getAttribute('data-pact-role-hard-failure')).toBe('true')
    await waitFor(() => {
      expect(screen.getByText('Codex · Sign-in required')).toBeTruthy()
    })

    // Disabled Lead CLI: marks disabled-cli, disables selects, keeps Switch CLI enabled, and skips getSessionSettings.
    const disabledPrep: RuntimePreparation = {
      ...hardFailurePrep,
      agents: [
        { agentId: 'claude', state: 'ready', version: '2.1.272', checkedAt: now },
        { agentId: 'codex', state: 'ready', enabled: false, version: '0.159.2', checkedAt: now },
        { agentId: 'agy', state: 'ready', version: '1.5.9', checkedAt: now },
      ],
    }
    rerender(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-lead-readiness"
          settings={codexLeadSettings}
          runtimePreparation={disabledPrep}
          onSaveLeadModel={onSaveLeadModel}
          onOpenSessionSettings={vi.fn<() => void>()}
        />
      </LocaleProvider>,
    )

    const popover = container.querySelector('[data-pact-role-roster-popover]')!
    const openEvent = new Event('beforetoggle')
    Object.defineProperty(openEvent, 'newState', { value: 'open' })
    fireEvent(popover, openEvent)

    const updatedLeadRow = container.querySelector('[data-pact-role-roster-row="lead"]')
    expect(updatedLeadRow?.getAttribute('data-pact-role-disabled-cli')).toBe('true')
    expect(
      container.querySelector<HTMLSelectElement>('[data-pact-composer-lead-model]')?.disabled,
    ).toBe(true)
    expect(
      container.querySelector<HTMLButtonElement>('[data-pact-composer-switch-cli]')?.disabled,
    ).toBe(false)
    expect(getSessionSettings).not.toHaveBeenCalled()
  })

  it('Astra XHigh #12: shows localized unavailable notice with working Retry button on catalog failure', async () => {
    stubLocale('en')
    let calls = 0
    const getSessionSettings = vi.fn<
      (sessionId: string, requestedAgents?: readonly string[]) => Promise<unknown>
    >(async () => {
      calls += 1
      if (calls === 1) {
        return { ok: false as const, error: { code: 'internal_error', message: 'Failed' } }
      }
      return {
        ok: true as const,
        value: {
          session: { id: 'session-retry-btn', settingsRevision: 1 },
          modelCatalogs: {
            codex: {
              agentId: 'codex' as const,
              status: 'available' as const,
              models: [
                {
                  id: 'gpt-6.3-astra',
                  displayName: 'GPT-6.3 Astra',
                  supportedEfforts: ['medium', 'high'],
                  defaultEffort: 'medium',
                },
              ],
              checkedAt: new Date().toISOString(),
            },
          },
        },
      }
    })
    Object.assign(window.pact, { getSessionSettings })

    const { container } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-retry-btn"
          settingsRevision={1}
          settings={makeSettings({
            lead: {
              agentId: 'codex',
              model: null,
              effort: null,
              speed: 'native',
              capability: 'write',
              permissionMode: 'ask',
            },
            roles: [],
          })}
          onSaveLeadModel={vi
            .fn<(input: SessionLeadModelSaveInput) => Promise<boolean>>()
            .mockResolvedValue(true)}
        />
      </LocaleProvider>,
    )

    const popover = container.querySelector('[data-pact-role-roster-popover]')!
    const openEvent = new Event('beforetoggle')
    Object.defineProperty(openEvent, 'newState', { value: 'open' })
    fireEvent(popover, openEvent)

    await waitFor(() => {
      expect(container.querySelector('[data-pact-composer-lead-catalog-error]')).toBeTruthy()
    })
    expect(screen.getByText('Model list unavailable.')).toBeTruthy()
    fireEvent.click(container.querySelector('[data-pact-composer-lead-catalog-retry]')!)
    await waitFor(() => expect(getSessionSettings).toHaveBeenCalledTimes(2))
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'GPT-6.3 Astra', hidden: true })).toBeTruthy()
    })
    expect(container.querySelector('[data-pact-composer-lead-catalog-error]')).toBeNull()
  })

  it('Scheme A: renders compact 24px inline Lead selects with concise localized defaults across en/zh-Hans and effort/unavailable states', async () => {
    stubLocale('en')
    const codexCatalog = {
      agentId: 'codex' as const,
      status: 'available' as const,
      models: [
        {
          id: 'gpt-flex',
          displayName: 'GPT Flex',
          supportedEfforts: ['medium', 'high'],
          defaultEffort: 'medium',
        },
        {
          id: 'gpt-fixed',
          displayName: 'GPT Fixed',
          supportedEfforts: [],
          defaultEffort: null,
        },
      ],
      checkedAt: new Date().toISOString(),
    }
    const getSessionSettings = vi.fn<
      (sessionId: string, requestedAgents?: readonly string[]) => Promise<unknown>
    >(async () => ({
      ok: true as const,
      value: {
        session: { id: 'session-scheme-a', settingsRevision: 1 },
        modelCatalogs: { codex: codexCatalog },
      },
    }))
    Object.assign(window.pact, { getSessionSettings })

    const onSaveLeadModel = vi
      .fn<(input: SessionLeadModelSaveInput) => Promise<boolean>>()
      .mockResolvedValue(true)

    const buildLead = (model: string | null, effort: string | null) =>
      makeSettings({
        lead: {
          agentId: 'codex',
          model,
          effort,
          speed: 'native',
          capability: 'write',
          permissionMode: 'ask',
        },
        roles: [],
      })

    // 1. English: model === null -> CLI default + Effort: — (compact h-6, no stacked <label> tags)
    const { container, rerender, unmount } = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a"
          settingsRevision={1}
          settings={buildLead(null, null)}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )

    const popover = container.querySelector('[data-pact-role-roster-popover]')!
    const openEvent = new Event('beforetoggle')
    Object.defineProperty(openEvent, 'newState', { value: 'open' })
    fireEvent(popover, openEvent)

    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'GPT Flex', hidden: true })).toBeTruthy()
    })

    const leadPicker = container.querySelector('[data-pact-composer-lead-picker]')!
    expect(leadPicker.querySelectorAll('label').length).toBe(0)

    const modelSelect = container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-model]',
    )!
    const effortSelect = container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-effort]',
    )!
    expect(modelSelect.className).toContain('block')
    expect(modelSelect.className).toContain('h-6')
    expect(modelSelect.className).not.toContain('leading-none')
    expect(modelSelect.className).toContain('focus-visible:outline-solid')
    expect(modelSelect.className).toContain('focus-visible:outline-2')
    expect(modelSelect.className).toContain('focus-visible:outline-transparent')
    expect(effortSelect.className).toContain('block')
    expect(effortSelect.className).toContain('h-6')
    expect(effortSelect.className).not.toContain('leading-none')
    expect(effortSelect.className).toContain('focus-visible:outline-solid')
    expect(effortSelect.className).toContain('focus-visible:outline-2')
    expect(effortSelect.className).toContain('focus-visible:outline-transparent')
    expect(modelSelect.getAttribute('aria-label')).toBe('Lead Agent Model')
    expect(effortSelect.getAttribute('aria-label')).toBe('Lead Agent Effort')
    expect(modelSelect.options[0]?.textContent).toBe('CLI default')
    expect(effortSelect.options[0]?.textContent).toBe('Effort: —')
    expect(effortSelect.disabled).toBe(true)

    // 2. Model with supportedEfforts -> Effort: Default (enabled)
    rerender(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a"
          settingsRevision={2}
          settings={buildLead('gpt-flex', null)}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )
    expect(effortSelect.disabled).toBe(false)
    expect(effortSelect.options[0]?.textContent).toBe('Effort: Default')

    // 3. Model with empty supportedEfforts -> Effort: Fixed (disabled)
    rerender(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a"
          settingsRevision={3}
          settings={buildLead('gpt-fixed', null)}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )
    expect(effortSelect.disabled).toBe(true)
    expect(effortSelect.options[0]?.textContent).toBe('Effort: Fixed')

    // 4. Unavailable saved model with effort === null -> Effort: — (disabled, not Effort: Default)
    rerender(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a"
          settingsRevision={4}
          settings={buildLead('gpt-removed', null)}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )
    expect(effortSelect.disabled).toBe(true)
    expect(effortSelect.options[0]?.textContent).toBe('Effort: —')
    unmount()

    // 5. While loading catalog for a saved non-null model & explicit effort -> Effort shows neutral Effort: — (never flashes Effort: Default)
    stubLocale('en')
    let resolvePendingCatalog: ((value: unknown) => void) | undefined
    Object.assign(window.pact, {
      getSessionSettings: vi.fn<() => Promise<unknown>>(
        () =>
          new Promise((resolve) => {
            resolvePendingCatalog = resolve
          }),
      ),
    })
    const loadingRender = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a-loading"
          settingsRevision={1}
          settings={buildLead('gpt-flex', 'high')}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )
    const loadingPopover = loadingRender.container.querySelector('[data-pact-role-roster-popover]')!
    const loadingOpen = new Event('beforetoggle')
    Object.defineProperty(loadingOpen, 'newState', { value: 'open' })
    fireEvent(loadingPopover, loadingOpen)
    const loadingModelSelect = loadingRender.container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-model]',
    )!
    const loadingEffortSelect = loadingRender.container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-effort]',
    )!
    expect(loadingModelSelect.options[0]?.textContent).toBe('Loading models…')
    expect(loadingEffortSelect.options[0]?.textContent).toBe('Effort: —')
    expect(loadingEffortSelect.disabled).toBe(true)
    resolvePendingCatalog?.({
      ok: true as const,
      value: {
        session: { id: 'session-scheme-a-loading', settingsRevision: 1 },
        modelCatalogs: { codex: codexCatalog },
      },
    })
    loadingRender.unmount()

    // 6. Simplified Chinese (zh-Hans): CLI 默认模型 + 强度：—
    stubLocale('zh-Hans')
    const zhRender = render(
      <LocaleProvider>
        <ComposerRoleStrip
          sessionId="session-scheme-a-zh"
          settingsRevision={1}
          settings={buildLead(null, null)}
          onSaveLeadModel={onSaveLeadModel}
        />
      </LocaleProvider>,
    )
    const zhModelSelect = zhRender.container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-model]',
    )!
    const zhEffortSelect = zhRender.container.querySelector<HTMLSelectElement>(
      '[data-pact-composer-lead-effort]',
    )!
    await waitFor(() => {
      expect(zhModelSelect.options[0]?.textContent).toBe('CLI 默认模型')
      expect(zhEffortSelect.options[0]?.textContent).toBe('强度：—')
    })
  })

  it('SettingsSelect contentWidth enforces block display, max-w-full truncation, non-clipping line-height, and forced-colors focus fallback', () => {
    const { container } = render(
      <div>
        <SettingsSelect
          inline
          contentWidth
          aria-label="Language select"
          value="en"
          onChange={vi.fn<() => void>()}
        >
          <option value="en">English</option>
        </SettingsSelect>
        <SettingsSelect
          size="sm"
          inline
          contentWidth
          aria-label="Compact select"
          value="a"
          onChange={vi.fn<() => void>()}
        >
          <option value="a">CLI 默认模型</option>
        </SettingsSelect>
      </div>,
    )
    const mdSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Language select"]',
    )!
    const smSelect = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Compact select"]',
    )!
    expect(mdSelect.className).toContain('block')
    expect(mdSelect.className).toContain('max-w-full')
    expect(mdSelect.className).toContain('focus-visible:outline-solid')
    expect(mdSelect.className).toContain('focus-visible:outline-2')
    expect(mdSelect.className).toContain('focus-visible:outline-transparent')
    expect(mdSelect.parentElement?.className).toContain('max-w-[210px]')
    expect(smSelect.className).toContain('block')
    expect(smSelect.className).toContain('max-w-full')
    expect(smSelect.className).not.toContain('leading-none')
    expect(smSelect.className).toContain('leading-[1.35]')
    expect(smSelect.className).toContain('focus-visible:outline-solid')
    expect(smSelect.className).toContain('focus-visible:outline-2')
    expect(smSelect.className).toContain('focus-visible:outline-transparent')
    expect(smSelect.parentElement?.className).toContain('max-w-full')
  })
})
