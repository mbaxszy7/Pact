// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
  type LocaleSnapshot,
  type RuntimePreparation,
  type SessionSettings,
} from '@pact/contracts'

import { LocaleProvider } from '../../i18n/LocaleProvider'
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
})
