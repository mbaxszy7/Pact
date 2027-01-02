// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  type AgentModelCatalog,
  type CollaborationSession,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type DesktopBridge,
  type Project,
  type RequestedAgentsInput,
  type RpcResult,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionSettings,
  type SessionSettingsEditorState,
} from '@pact/contracts'
import { preloadLocaleCatalog } from '@pact/i18n/renderer'

import { LocaleProvider } from '../../../i18n/LocaleProvider'
import { CurrentPlanPanel } from '../../conversation/CurrentPlanPanel'
import { PermissionMenu } from '../../conversation/PermissionMenu'
import { SpeedMenu } from '../../conversation/SpeedMenu'
import {
  RuntimeInlineRecoveryBar,
  RuntimePreparationView,
} from '../../runtime-preparation/RuntimePreparationView'
import { SessionCreationView } from '../../workspace/SessionCreationView'
import { SessionHeader } from '../../workspace/SessionHeader'
import {
  DefaultSessionOnboardingView,
  DefaultSessionSettingsView,
} from './DefaultSessionSettingsView'
import {
  initialSessionSettings,
  SessionSettingsFields,
  sessionSettingsEqual,
} from './SessionSettingsFields'
import { SessionSettingsPanel } from './SessionSettingsPanel'
import { visibleModelOptions } from './SettingsSelect'

const checkedAt = '2026-11-19T06:00:00.000Z'

function makeDefaultSettings(
  leadAgentId: RuntimeAgentId,
  advisorAgentId: RuntimeAgentId,
  overrides?: {
    leadModel?: string | null
    leadEffort?: string | null
    advisorModel?: string | null
    advisorEffort?: string | null
  },
): DefaultSessionSettings {
  return {
    lead: {
      agentId: leadAgentId,
      model: overrides?.leadModel ?? null,
      effort: overrides?.leadEffort ?? null,
      speed: 'native',
    },
    roles: [
      {
        ...defaultBuiltInAdvisorRole(advisorAgentId),
        model: overrides?.advisorModel ?? null,
        effort: overrides?.advisorEffort ?? null,
      },
    ],
  }
}

function switchChiefAdvisorCli(nextCli: 'claude' | 'codex' | 'agy'): void {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Role Agent CLI' }), {
    target: { value: nextCli },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
}

function makeSessionSettings(
  leadAgentId: RuntimeAgentId,
  advisorAgentId: RuntimeAgentId,
  permissionMode?: SessionSettings['lead']['permissionMode'],
): SessionSettings {
  return {
    lead: {
      agentId: leadAgentId,
      model: null,
      effort: null,
      speed: 'native',
      ...(permissionMode ? { permissionMode } : {}),
    },
    roles: [defaultBuiltInSessionAdvisorRole(advisorAgentId)],
  }
}

function makeCatalog(agentId: RuntimeAgentId): AgentModelCatalog {
  return {
    agentId,
    status: 'available',
    cliVersion: `${agentId}-1.0.0`,
    models: [
      {
        id: `${agentId}-pro`,
        displayName: `${agentId.toUpperCase()} Pro`,
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
    checkedAt,
  }
}

function makePreparation(
  states: Record<RuntimeAgentId, 'ready' | 'missing' | 'authentication_required' | 'cannot_verify'>,
): RuntimePreparation {
  return {
    firstUse: true,
    agents: (['claude', 'codex', 'agy'] as const).map((agentId) =>
      states[agentId] !== 'missing'
        ? {
            agentId,
            state: states[agentId],
            executablePath: `/usr/local/bin/${agentId}`,
            version: '9.9.9',
            checkedAt,
          }
        : {
            agentId,
            state: states[agentId],
            checkedAt,
          },
    ),
  }
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'showPopover', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
  Object.defineProperty(HTMLElement.prototype, 'hidePopover', {
    configurable: true,
    value: vi.fn<() => void>(),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Module 1 settings: Lead + Chief Advisor, 3-CLI catalog loading, and Antigravity controls', () => {
  it('renders RuntimePreparationView readiness and scopes RuntimeInlineRecoveryBar to relevant agents', () => {
    const onContinue = vi.fn<() => void>()
    const onRetry = vi.fn<() => void>()
    const twoOfThree = makePreparation({
      claude: 'ready',
      codex: 'missing',
      agy: 'ready',
    })

    render(
      <RuntimePreparationView
        preparation={twoOfThree}
        loading={false}
        canReturnToWorkspace={false}
        onBack={vi.fn<() => void>()}
        onRetry={onRetry}
        onContinue={onContinue}
        onChooseExecutable={vi.fn<() => void>()}
      />,
    )

    expect(screen.getByRole('heading', { name: 'Claude Code' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Codex' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Antigravity' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(onContinue).toHaveBeenCalledTimes(1)

    cleanup()
    const { container } = render(
      <RuntimeInlineRecoveryBar
        preparation={twoOfThree}
        relevantAgentIds={['claude', 'agy']}
        onReview={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('auto-preselects ready Lead & Chief Advisor CLIs on first-use onboarding and disables unready Lead options', () => {
    const twoOfThree = makePreparation({
      claude: 'ready',
      codex: 'authentication_required',
      agy: 'ready',
    })
    const editorState: DefaultSessionSettingsEditorState = {
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
      recommendedLeadAgentId: 'claude',
    }
    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()

    render(
      <DefaultSessionOnboardingView
        editorState={editorState}
        runtimePreparation={twoOfThree}
        loading={false}
        saving={false}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    const leadSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' })
    const codexOption = within(leadSelect).getByRole<HTMLOptionElement>('option', {
      name: /Codex/u,
    })
    expect(codexOption.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Save and enter Pact' }))
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        lead: expect.objectContaining({ agentId: 'claude' }),
        roles: [expect.objectContaining({ slug: 'advisor', agentId: 'agy' })],
      }),
    )
  })

  it('supports switching Lead & Chief Advisor across all 3 CLIs including same-CLI and creates Sessions with those defaults', () => {
    const catalogs = {
      claude: makeCatalog('claude'),
      codex: makeCatalog('codex'),
      agy: makeCatalog('agy'),
    }
    const recorded: [string, string][] = []

    function PermutationHarness() {
      const [current, setCurrent] = useState<DefaultSessionSettings>(initialSessionSettings)
      return (
        <SessionSettingsFields
          idPrefix="perm"
          settings={current}
          modelCatalogs={catalogs}
          disabled={false}
          onChange={(next) => {
            recorded.push([next.lead.agentId, next.roles[0]?.agentId ?? ''])
            setCurrent(next)
          }}
        />
      )
    }

    render(<PermutationHarness />)
    // Switch Chief Advisor -> agy => (claude, agy)
    switchChiefAdvisorCli('agy')
    // Switch Lead -> agy (same-CLI allowed!) => (agy, agy)
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'agy' },
    })
    // Switch Chief Advisor -> codex => (agy, codex)
    switchChiefAdvisorCli('codex')
    // Switch Lead -> codex => (codex, codex)
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'codex' },
    })
    // Switch Chief Advisor -> claude => (codex, claude)
    switchChiefAdvisorCli('claude')

    expect(recorded).toEqual([
      ['claude', 'agy'],
      ['agy', 'agy'],
      ['agy', 'codex'],
      ['codex', 'codex'],
      ['codex', 'claude'],
    ])

    cleanup()
    const project: Project = {
      id: crypto.randomUUID(),
      name: 'Pact Repo',
      directoryPath: '/tmp/pact',
      kind: 'git',
      createdAt: checkedAt,
    }
    const onCreate = vi.fn<(settings: DefaultSessionSettings) => void>()
    render(
      <SessionCreationView
        project={project}
        editorState={{
          modelCatalogs: catalogs,
          current: {
            settings: makeDefaultSettings('agy', 'claude'),
            updatedAt: checkedAt,
          },
        }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        creating={false}
        onCancel={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onCreate={onCreate}
        onOpenAppDefaults={vi.fn<() => void>()}
      />,
    )
    expect(screen.getByText('Antigravity')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Create Session' }))
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        lead: expect.objectContaining({ agentId: 'agy' }),
        roles: [expect.objectContaining({ slug: 'advisor', agentId: 'claude' })],
      }),
    )
  })

  it('warns when switching Lead from Full access when idle and blocks Lead switch while current Lead has active work', () => {
    const sessionId = crypto.randomUUID()
    const baseSession: CollaborationSession = {
      id: sessionId,
      projectId: crypto.randomUUID(),
      title: 'Session',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: makeSessionSettings('claude', 'codex', 'full'),
      settingsRevision: 1,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    }
    const editorState: SessionSettingsEditorState = {
      session: baseSession,
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
    }
    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()

    const { rerender } = render(
      <SessionSettingsPanel
        editorState={editorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={{
          observation: { incarnation: crypto.randomUUID(), sequence: 1 },
          sessionId,
          session: {
            id: sessionId,
            title: baseSession.title,
            titleSource: baseSession.titleSource,
            status: 'idle',
            activity: { state: 'agent_working', agentId: 'claude' },
            hasUnread: false,
            updatedAt: checkedAt,
          },
          messages: [],
          draftComments: [],
          commentsRevision: 0,
          activities: [],
          runs: [
            {
              contextMode: 'incremental_handoff',
              id: crypto.randomUUID(),
              sessionId,
              userMessageId: crypto.randomUUID(),
              agentId: 'claude',
              status: 'running',
              attemptCount: 1,
              settingsRevision: 1,
              model: null,
              effort: null,
              dispatchPhase: 'accepted',
              nativeEffectsState: 'pending',
              createdAt: checkedAt,
              updatedAt: checkedAt,
            },
          ],
          nativeContexts: [],
        }}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)
    expect(
      screen.getByText(
        /Wait for Claude Code’s current reply to finish or stop it before switching the Lead agent/u,
      ),
    ).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save changes' }).disabled).toBe(
      true,
    )

    // Once idle, switching Lead away from Full access warns and enables Save changes
    rerender(
      <SessionSettingsPanel
        key="idle"
        editorState={editorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'agy' },
    })
    expect(
      screen.getByText('Claude Code Full access resets when switching the Lead agent.'),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        lead: expect.objectContaining({ agentId: 'agy' }),
      }),
    )

    // When App/Project effective default permission is already 'full', switching Lead suppresses the reset warning.
    cleanup()
    render(
      <SessionSettingsPanel
        key="idle-default-full"
        editorState={{ ...editorState, effectiveDefaultPermissionMode: 'full' }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'agy' },
    })
    expect(
      screen.queryByText('Claude Code Full access resets when switching the Lead agent.'),
    ).toBeNull()
  })

  it('supports Antigravity in role-first PermissionMenu and keeps SpeedMenu native-only for agy', () => {
    const session: CollaborationSession = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: 'Agy Controls',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: makeSessionSettings('agy', 'claude'),
      settingsRevision: 1,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    }

    render(
      <div>
        <PermissionMenu
          session={session}
          agent="agy"
          onSave={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
          onNotice={vi.fn<() => void>()}
        />
        <SpeedMenu
          session={session}
          agent="agy"
          visible
          onSave={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
          onNotice={vi.fn<() => void>()}
        />
      </div>,
    )

    expect(
      screen.getByRole('button', {
        name: 'Session permissions for the next task: Ask for approval',
      }),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Lead speed: Native' })).toBeTruthy()
    expect(screen.getByText('This CLI uses its native speed.')).toBeTruthy()
    const fastItem = screen.getByRole<HTMLButtonElement>('menuitemradio', {
      name: /^Fast/u,
      hidden: true,
    })
    expect(fastItem.disabled).toBe(true)
  })

  it('loads newly selected CLI model catalogs on demand across DefaultSessionSettingsView, SessionCreationView, and SessionSettingsPanel', async () => {
    const unselectedAgyCatalog: AgentModelCatalog = {
      agentId: 'agy',
      status: 'unavailable',
      cliVersion: 'agy-1.5.9',
      models: [],
      checkedAt,
      detail: 'Select Antigravity for the Lead or a custom role to load its models.',
    }
    const unselectedCodexCatalog: AgentModelCatalog = {
      agentId: 'codex',
      status: 'unavailable',
      cliVersion: 'codex-1.0.0',
      models: [],
      checkedAt,
      detail: 'Select Codex for the Lead or a custom role to load its models.',
    }
    const initialDefaultsState: DefaultSessionSettingsEditorState = {
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: unselectedAgyCatalog,
      },
      current: {
        settings: makeDefaultSettings('claude', 'codex', {
          leadModel: 'claude-pro',
          leadEffort: 'medium',
          advisorModel: 'codex-pro',
          advisorEffort: 'medium',
        }),
        updatedAt: checkedAt,
      },
    }

    const getDefaultSessionSettingsEditorState = vi.fn<
      (
        requestedAgents?: RequestedAgentsInput,
      ) => Promise<RpcResult<DefaultSessionSettingsEditorState>>
    >(async (requestedAgents) => ({
      ok: true,
      value: {
        ...initialDefaultsState,
        modelCatalogs: {
          claude: makeCatalog('claude'),
          codex: requestedAgents?.includes('codex') ? makeCatalog('codex') : unselectedCodexCatalog,
          agy: requestedAgents?.includes('agy') ? makeCatalog('agy') : unselectedAgyCatalog,
        },
      },
    }))
    const prepareSessionCreation = vi.fn<
      (
        projectId: string,
        requestedAgents?: RequestedAgentsInput,
      ) => Promise<RpcResult<DefaultSessionSettingsEditorState>>
    >(async (_projectId, requestedAgents) => getDefaultSessionSettingsEditorState(requestedAgents))

    const session: CollaborationSession = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: 'Switchable Session',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: makeSessionSettings('claude', 'codex'),
      settingsRevision: 1,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    }
    const getSessionSettings = vi.fn<
      (
        sessionId: string,
        requestedAgents?: RequestedAgentsInput,
      ) => Promise<RpcResult<SessionSettingsEditorState>>
    >(async (_sessionId, requestedAgents) => ({
      ok: true,
      value: {
        session,
        modelCatalogs: {
          claude: makeCatalog('claude'),
          codex: requestedAgents?.includes('codex') ? makeCatalog('codex') : unselectedCodexCatalog,
          agy: requestedAgents?.includes('agy') ? makeCatalog('agy') : unselectedAgyCatalog,
        },
      },
    }))

    const previousPact = Reflect.get(window, 'pact')
    const partialBridge: Pick<
      DesktopBridge,
      'getDefaultSessionSettingsEditorState' | 'prepareSessionCreation' | 'getSessionSettings'
    > = {
      getDefaultSessionSettingsEditorState,
      prepareSessionCreation,
      getSessionSettings,
    }
    Reflect.set(window, 'pact', partialBridge)

    try {
      // 1. DefaultSessionSettingsView: switch Chief Advisor -> Antigravity, load AGY Pro, save
      const onSaveDefaults = vi.fn<(settings: DefaultSessionSettings) => void>()
      render(
        <DefaultSessionSettingsView
          editorState={initialDefaultsState}
          runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
          loading={false}
          saving={false}
          firstUse={false}
          onRetry={vi.fn<() => void>()}
          onSave={onSaveDefaults}
        />,
      )
      expect(getDefaultSessionSettingsEditorState).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Role Agent CLI' }), {
        target: { value: 'agy' },
      })

      await waitFor(() => {
        expect(getDefaultSessionSettingsEditorState).toHaveBeenCalledWith([
          'claude',
          'codex',
          'agy',
        ])
        expect(screen.getByRole('option', { name: 'AGY Pro' })).toBeTruthy()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save role' }))

      fireEvent.click(screen.getByRole('button', { name: 'Refresh options' }))
      await waitFor(() => {
        expect(getDefaultSessionSettingsEditorState).toHaveBeenCalledTimes(2)
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }))
      expect(onSaveDefaults).toHaveBeenCalledWith(
        expect.objectContaining({
          lead: expect.objectContaining({ agentId: 'claude' }),
          roles: [expect.objectContaining({ slug: 'advisor', agentId: 'agy' })],
        }),
      )

      cleanup()

      // 2. SessionCreationView (Customize this Session)
      const project: Project = {
        id: crypto.randomUUID(),
        name: 'Catalog Project',
        directoryPath: '/tmp/catalog-project',
        kind: 'git',
        createdAt: checkedAt,
      }
      const onCreate = vi.fn<(settings: DefaultSessionSettings) => void>()
      render(
        <SessionCreationView
          project={project}
          editorState={initialDefaultsState}
          runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
          loading={false}
          creating={false}
          onCancel={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onCreate={onCreate}
          onOpenAppDefaults={vi.fn<() => void>()}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: /Customize this Session/u }))
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Role Agent CLI' }), {
        target: { value: 'agy' },
      })

      await waitFor(() => {
        expect(prepareSessionCreation).toHaveBeenCalledWith(project.id, ['claude', 'codex', 'agy'])
        expect(screen.getByRole('option', { name: 'AGY Pro' })).toBeTruthy()
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
      fireEvent.click(screen.getByRole('button', { name: 'Create Session' }))
      expect(onCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          lead: expect.objectContaining({ agentId: 'claude' }),
          roles: [expect.objectContaining({ slug: 'advisor', agentId: 'agy' })],
        }),
      )

      cleanup()

      // 3. SessionSettingsPanel: initial modelCatalogs.agy is undefined; switching Chief Advisor -> Antigravity loads AGY Pro
      const onSaveSession = vi.fn<(settings: DefaultSessionSettings) => void>()
      render(
        <SessionSettingsPanel
          editorState={{
            session,
            modelCatalogs: {
              claude: makeCatalog('claude'),
              codex: makeCatalog('codex'),
            },
          }}
          runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
          loading={false}
          saving={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={onSaveSession}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.change(screen.getByRole('combobox', { name: 'Role Agent CLI' }), {
        target: { value: 'agy' },
      })

      await waitFor(() => {
        expect(getSessionSettings).toHaveBeenCalledWith(session.id, ['claude', 'codex', 'agy'])
        expect(screen.getByRole('option', { name: 'AGY Pro' })).toBeTruthy()
      })
      fireEvent.change(screen.getByRole('combobox', { name: 'Role Model' }), {
        target: { value: 'agy-pro' },
      })
      const agyEffortSelect = screen.getByRole('combobox', { name: 'Role Effort' })
      expect(
        within(agyEffortSelect).getByRole('option', { name: 'medium — recommended' }),
      ).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      expect(onSaveSession).toHaveBeenCalledWith(
        expect.objectContaining({
          lead: expect.objectContaining({ agentId: 'claude' }),
          roles: [expect.objectContaining({ slug: 'advisor', agentId: 'agy', model: 'agy-pro' })],
        }),
      )
    } finally {
      Reflect.set(window, 'pact', previousPact)
    }
  })

  it('keeps SessionHeader free of policy pills, manages Active session approvals in SessionSettingsPanel, and keeps CurrentPlanPanel a pure reader', async () => {
    const frontendRoleId = crypto.randomUUID()
    const session: CollaborationSession = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: 'Policy Polish',
      titleSource: 'user',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      autoApproveReadOnlyDelegations: true,
      delegationLimitDisabled: true,
      autoApproveWriteGrants: [{ roleId: frontendRoleId, definitionRevision: 2, agentId: 'codex' }],
      settings: {
        lead: { agentId: 'agy', model: null, effort: null },
        roles: [
          defaultBuiltInSessionAdvisorRole('claude'),
          {
            id: frontendRoleId,
            slug: 'frontend',
            isBuiltin: false,
            displayName: 'Frontend Engineer',
            specialty: 'React components',
            capability: 'write',
            writeScope: ['apps/desktop/src/renderer/**'],
            agentId: 'codex',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
            definitionRevision: 2,
          },
        ],
      },
      settingsRevision: 3,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    }

    const onRevoke = vi
      .fn<(input: { kind: string; roleId?: string | undefined }) => Promise<boolean>>()
      .mockResolvedValue(true)

    const renderPanels = (props?: {
      readonly isGitProject?: boolean | undefined
      readonly liveLeadPermissionMode?: 'ask' | 'auto' | 'full' | undefined
    }) => (
      <>
        <SessionHeader
          session={session}
          projectName="Pact"
          saving={false}
          onSave={vi.fn<() => Promise<boolean>>().mockResolvedValue(true)}
          onOpenSettings={vi.fn<() => void>()}
        />
        <SessionSettingsPanel
          editorState={{
            session,
            modelCatalogs: {
              claude: makeCatalog('claude'),
              codex: makeCatalog('codex'),
              agy: makeCatalog('agy'),
            },
          }}
          runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
          loading={false}
          saving={false}
          isGitProject={props?.isGitProject}
          liveLeadPermissionMode={props?.liveLeadPermissionMode}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={vi.fn<() => void>()}
          onRevokeDelegationPolicy={onRevoke}
        />
        <CurrentPlanPanel
          plan={{
            runId: crypto.randomUUID(),
            messageId: crypto.randomUUID(),
            version: 1,
            author: 'agy',
            content: '# Pure Plan Reader',
            status: 'Changes requested',
          }}
          loading={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onOpenProjectFile={vi.fn<() => void>()}
        />
      </>
    )

    const { container, rerender } = render(
      renderPanels({ isGitProject: true, liveLeadPermissionMode: 'ask' }),
    )

    // SessionHeader stays clean — zero policy badges.
    expect(container.querySelector('[data-session-policy-pill]')).toBeNull()

    // SessionSettingsPanel omits obsolete read-only consultation approvals and exposes limit + per-role write grants under 'ask'.
    const approvalsRegion = screen.getByRole('region', { name: 'Active session approvals' })
    expect(within(approvalsRegion).queryByText('Read-only consultations')).toBeNull()
    expect(within(approvalsRegion).getByText('Per-message delegation limit')).toBeTruthy()
    expect(within(approvalsRegion).getByText('@frontend file edits')).toBeTruthy()

    fireEvent.click(
      within(approvalsRegion).getByRole('button', {
        name: 'Reset per-message delegation limits',
      }),
    )
    await waitFor(() =>
      expect(onRevoke).toHaveBeenCalledWith({ kind: 'delegation_limit_disabled' }),
    )

    fireEvent.click(
      within(approvalsRegion).getByRole('button', {
        name: 'Reset edit auto-approval for @frontend',
      }),
    )
    await waitFor(() =>
      expect(onRevoke).toHaveBeenCalledWith({
        kind: 'write_role_grant',
        roleId: frontendRoleId,
      }),
    )

    // Under 'full' (or 'auto' on a Git project), per-role write grants are redundant and hidden while delegation limit stays visible.
    rerender(renderPanels({ isGitProject: true, liveLeadPermissionMode: 'full' }))
    const fullRegion = screen.getByRole('region', { name: 'Active session approvals' })
    expect(within(fullRegion).getByText('Per-message delegation limit')).toBeTruthy()
    expect(within(fullRegion).queryByText('@frontend file edits')).toBeNull()

    rerender(renderPanels({ isGitProject: true, liveLeadPermissionMode: 'auto' }))
    expect(
      within(screen.getByRole('region', { name: 'Active session approvals' })).queryByText(
        '@frontend file edits',
      ),
    ).toBeNull()

    // Under 'auto' on a non-Git directory, per-role write grants still govern writes and remain visible.
    rerender(renderPanels({ isGitProject: false, liveLeadPermissionMode: 'auto' }))
    expect(
      within(screen.getByRole('region', { name: 'Active session approvals' })).getByText(
        '@frontend file edits',
      ),
    ).toBeTruthy()

    // CurrentPlanPanel renders pure status without CLI vendor prefix and zero approval footer.
    const planRegion = screen.getByRole('region', { name: 'Current plan' })
    expect(within(planRegion).getByText('Changes requested')).toBeTruthy()
    expect(planRegion.textContent).not.toContain('Antigravity ·')
    expect(planRegion.querySelector('[aria-label="Plan approval gate"]')).toBeNull()
  })

  it('deduplicates pre-expanded Antigravity model variants, disables Effort with Fixed by model, and omits Default on fixed-effort cards', () => {
    const agyCatalog: AgentModelCatalog = {
      agentId: 'agy',
      status: 'available',
      cliVersion: '1.5.25',
      models: [
        {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'high',
        },
        {
          id: 'gemini-4-carbon',
          displayName: 'Gemini 4 Carbon',
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'gpt-oss-120b',
          displayName: 'GPT-OSS 120B',
          supportedEfforts: [],
        },
        {
          id: 'gemini-4-neon-low',
          displayName: 'Gemini 4 Neon (Low)',
          supportedEfforts: [],
        },
        {
          id: 'gemini-4-neon-medium',
          displayName: 'Gemini 4 Neon (Medium)',
          supportedEfforts: [],
        },
        {
          id: 'gemini-4-neon-high',
          displayName: 'Gemini 4 Neon (High)',
          supportedEfforts: [],
        },
        {
          id: 'gemini-4-neon-xhigh',
          displayName: 'Gemini 4 Neon (XHigh)',
          supportedEfforts: [],
        },
        {
          id: 'gemini-4-carbon-high',
          displayName: 'Gemini 4 Carbon (High)',
          supportedEfforts: [],
        },
      ],
      checkedAt,
    }

    // 1. Direct helper contract: hides covered pre-expanded variants while preserving the active legacy value.
    expect(visibleModelOptions(agyCatalog.models, null).map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gpt-oss-120b',
    ])
    expect(visibleModelOptions(agyCatalog.models, 'gemini-4-neon-xhigh').map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gpt-oss-120b',
      'gemini-4-neon-xhigh',
    ])

    // 2. Full SessionSettingsFields + RoleEditorForm integration.
    function Harness(): React.JSX.Element {
      const [settings, setSettings] = useState<DefaultSessionSettings>(() =>
        makeDefaultSettings('agy', 'agy', {
          leadModel: 'gemini-4-neon-xhigh',
          leadEffort: null,
          advisorModel: 'gpt-oss-120b',
          advisorEffort: null,
        }),
      )
      return (
        <SessionSettingsFields
          idPrefix="agy-effort"
          settings={settings}
          modelCatalogs={{
            claude: makeCatalog('claude'),
            codex: makeCatalog('codex'),
            agy: agyCatalog,
          }}
          disabled={false}
          onChange={setSettings}
        />
      )
    }

    render(<Harness />)

    const leadModelSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Lead Agent Model',
    })
    const leadEffortSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Lead Agent Effort',
    })

    // Saved legacy pre-expanded model stays visible, redundant siblings stay hidden, and Effort is disabled as "Fixed by model".
    expect([...leadModelSelect.options].map((o) => o.value)).toEqual([
      '',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gpt-oss-120b',
      'gemini-4-neon-xhigh',
    ])
    expect(leadEffortSelect.disabled).toBe(true)
    expect(leadEffortSelect.options[leadEffortSelect.selectedIndex]?.textContent?.trim()).toBe(
      'Fixed by model',
    )
    expect(leadEffortSelect.closest('label')?.title).toBe('This model uses a fixed effort level.')

    // Custom role card with fixed-effort `gpt-oss-120b` omits trailing `· Default`.
    expect(screen.getByText('Antigravity · GPT-OSS 120B')).toBeTruthy()
    expect(screen.queryByText('Antigravity · GPT-OSS 120B · Default')).toBeNull()

    // Switching Lead to family `gemini-4-neon` removes legacy variant and unlocks Effort choices.
    fireEvent.change(leadModelSelect, { target: { value: 'gemini-4-neon' } })
    expect([...leadModelSelect.options].map((o) => o.value)).toEqual([
      '',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gpt-oss-120b',
    ])
    expect(leadEffortSelect.disabled).toBe(false)
    expect([...leadEffortSelect.options].map((o) => o.value)).toEqual([
      '',
      'low',
      'medium',
      'high',
      'xhigh',
    ])

    // Switching Lead to standalone fixed-effort `gpt-oss-120b` disables Effort again.
    fireEvent.change(leadModelSelect, { target: { value: 'gpt-oss-120b' } })
    expect(leadEffortSelect.disabled).toBe(true)
    expect(leadEffortSelect.options[leadEffortSelect.selectedIndex]?.textContent?.trim()).toBe(
      'Fixed by model',
    )

    // RoleEditorForm parity: Add role -> Antigravity -> deduplicated models & Fixed by model on `gpt-oss-120b`.
    fireEvent.click(screen.getByRole('button', { name: 'Add role' }))
    const roleAgentSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Role Agent CLI',
    })
    fireEvent.change(roleAgentSelect, { target: { value: 'agy' } })
    const roleModelSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Role Model' })
    const roleEffortSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Role Effort',
    })
    expect([...roleModelSelect.options].map((o) => o.value)).toEqual([
      '',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gpt-oss-120b',
    ])
    fireEvent.change(roleModelSelect, { target: { value: 'gpt-oss-120b' } })
    expect(roleEffortSelect.disabled).toBe(true)
    expect(roleEffortSelect.options[roleEffortSelect.selectedIndex]?.textContent?.trim()).toBe(
      'Fixed by model',
    )
    expect(roleEffortSelect.closest('label')?.title).toBe('This model uses a fixed effort level.')
  })

  it('toggles Lead Access level (Can edit files / Read-only), updates leadSummary & sessionSettingsEqual, and toggles zero-writer hint', () => {
    const catalogs = {
      claude: makeCatalog('claude'),
      codex: makeCatalog('codex'),
      agy: makeCatalog('agy'),
    }
    const base = makeDefaultSettings('codex', 'claude')
    expect(
      sessionSettingsEqual(base, { ...base, lead: { ...base.lead, capability: 'write' } }),
    ).toBe(true)
    expect(
      sessionSettingsEqual(base, { ...base, lead: { ...base.lead, capability: 'read_only' } }),
    ).toBe(false)

    function Harness() {
      const [settings, setSettings] = useState<DefaultSessionSettings>(base)
      return (
        <SessionSettingsFields
          idPrefix="lead-ro"
          settings={settings}
          modelCatalogs={catalogs}
          disabled={false}
          onChange={setSettings}
        />
      )
    }

    const { container } = render(<Harness />)
    expect(container.querySelector('[data-pact-lead-readonly-hint]')).toBeNull()

    const readOnlyButton = screen.getByRole('button', { name: 'Read-only' })
    fireEvent.click(readOnlyButton)
    expect(readOnlyButton.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(/Codex · CLI default · Default · Read-only/u)).toBeTruthy()
    expect(container.querySelector('[data-pact-lead-readonly-hint]')).not.toBeNull()

    // Adding a writable role clears the zero-writer hint while keeping Lead Read-only
    fireEvent.click(screen.getByRole('button', { name: 'Add role' }))
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Coder' } })
    fireEvent.change(screen.getByLabelText('@slug'), { target: { value: 'coder' } })
    fireEvent.change(screen.getByLabelText('Specialty'), { target: { value: 'Writes code' } })
    const editButtons = screen.getAllByRole('button', { name: 'Can edit files' })
    fireEvent.click(editButtons.at(-1)!)
    fireEvent.click(screen.getByRole('button', { name: 'Save role' }))
    expect(container.querySelector('[data-pact-lead-readonly-hint]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Read-only' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(screen.getByText('Does not edit repository files.')).toBeTruthy()
  })

  it('shows secondary Check again on RuntimePreparationView and filters RuntimeInlineRecoveryBar to confirmed hard failures with remote read-only hint', () => {
    const onRetry = vi.fn<() => void>()
    const onReview = vi.fn<() => void>()
    const onDismiss = vi.fn<() => void>()
    const mixed = makePreparation({
      claude: 'authentication_required',
      codex: 'ready',
      agy: 'cannot_verify',
    })

    const { container } = render(
      <RuntimePreparationView
        preparation={mixed}
        loading={false}
        canReturnToWorkspace={true}
        onBack={vi.fn<() => void>()}
        onRetry={onRetry}
        onContinue={vi.fn<() => void>()}
        onChooseExecutable={vi.fn<() => void>()}
      />,
    )
    const recheck = container.querySelector<HTMLButtonElement>('[data-pact-runtime-recheck]')
    expect(recheck).not.toBeNull()
    fireEvent.click(recheck!)
    expect(onRetry).toHaveBeenCalledTimes(1)

    // cannot_verify alone produces NO RuntimeInlineRecoveryBar!
    cleanup()
    const cannotVerifyOnly = render(
      <RuntimeInlineRecoveryBar
        preparation={mixed}
        relevantAgentIds={['codex', 'agy']}
        onReview={onReview}
        onRetry={onRetry}
      />,
    )
    expect(cannotVerifyOnly.container.firstChild).toBeNull()

    // Inline recovery bar displays specific hard-failure summary + Retry + Review setup + optional dismiss ×
    cleanup()
    const hardFail = render(
      <RuntimeInlineRecoveryBar
        preparation={mixed}
        relevantAgentIds={['claude', 'agy']}
        onReview={onReview}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    )
    expect(screen.getByText('Claude Code needs sign-in.')).toBeTruthy()
    expect(hardFail.container.textContent).not.toContain('Antigravity')
    fireEvent.click(screen.getByRole('button', { name: 'Review setup' }))
    expect(onReview).toHaveBeenCalledTimes(1)
    fireEvent.click(hardFail.container.querySelector('[data-pact-degraded-dismiss]')!)
    expect(onDismiss).toHaveBeenCalledTimes(1)

    // Remote read-only mode hides local Retry/Review actions and appends remote hint
    cleanup()
    render(
      <RuntimeInlineRecoveryBar
        preparation={mixed}
        relevantAgentIds={['claude']}
        readOnlyRemote
        onReview={onReview}
        onRetry={onRetry}
      />,
    )
    expect(screen.getByText(/Fix on the remote host to continue/iu)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Review setup' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('SessionSettingsPanel preserves per-CLI Lead model/effort drafts, syncs open-drawer revisions from Composer, shows idle carryover notice, and disables Lead CLI with localized block reason', () => {
    const baseSession: CollaborationSession = {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: '22222222-2222-4222-8222-222222222222',
      title: 'Panel Polish',
      titleSource: 'local',
      status: 'idle',
      hasUnread: false,
      settingsRevision: 1,
      settings: makeSessionSettings('claude', 'codex', 'ask'),
      createdAt: checkedAt,
      updatedAt: checkedAt,
      activity: { state: 'idle' },
    }
    const baseEditorState: SessionSettingsEditorState = {
      session: baseSession,
      leadSwitchBlockReason: null,
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
    }

    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()
    const { rerender } = render(
      <SessionSettingsPanel
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // 1. Pick Claude model + effort, toggle Lead CLI Claude -> Codex -> Claude before Save -> restores unsaved draft!
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent Model' }), {
      target: { value: 'claude-pro' },
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent Effort' }), {
      target: { value: 'high' },
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'codex' },
    })
    expect(
      screen.getByText(
        'Switching Lead CLI starts a fresh session and carries recent context automatically.',
      ),
    ).toBeTruthy()
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('')

    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent CLI' }), {
      target: { value: 'claude' },
    })
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('claude-pro')
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Effort' }).value,
    ).toBe('high')

    // 2. Incoming revision update from Composer syncs clean fields when drawer is open.
    const syncedEditorState: SessionSettingsEditorState = {
      ...baseEditorState,
      session: {
        ...baseSession,
        settingsRevision: 2,
        settings: {
          ...baseSession.settings,
          lead: {
            ...baseSession.settings.lead,
            model: 'claude-pro',
            effort: 'medium',
          },
        },
      },
    }
    // Reset local state first to clean rev 1, then advance to rev 2.
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent Model' }), {
      target: { value: '' },
    })
    rerender(
      <SessionSettingsPanel
        editorState={syncedEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('claude-pro')
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Effort' }).value,
    ).toBe('medium')

    // 3. Backend leadSwitchBlockReason disables Lead CLI selector and displays exact localized reason while keeping Model enabled.
    rerender(
      <SessionSettingsPanel
        editorState={{ ...syncedEditorState, leadSwitchBlockReason: 'queued_lead_work' }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).disabled,
    ).toBe(false)
    expect(
      screen.getByText(
        'Wait for queued messages to finish or clear them before switching the Lead agent.',
      ),
    ).toBeTruthy()
  })

  it('SessionSettingsPanel preserves unsaved drafts across settingsRevision bumps, clamps dirty effort on incoming model: null, and dynamically unlocks stale active_lead_run block when conversation settles', () => {
    const sessionId = '33333333-3333-4333-8333-333333333333'
    const baseSession: CollaborationSession = {
      id: sessionId,
      projectId: '22222222-2222-4222-8222-222222222222',
      title: 'Open Drawer Sync & Unlock',
      titleSource: 'local',
      status: 'idle',
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        ...makeSessionSettings('claude', 'codex', 'ask'),
        lead: {
          ...makeSessionSettings('claude', 'codex', 'ask').lead,
          model: 'claude-pro',
          effort: 'medium',
        },
      },
      createdAt: checkedAt,
      updatedAt: checkedAt,
      activity: { state: 'idle' },
    }
    const baseEditorState: SessionSettingsEditorState = {
      session: baseSession,
      leadSwitchBlockReason: 'active_lead_run',
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
    }
    const runningConversation = {
      observation: { incarnation: 'inc-1', sequence: 1 },
      sessionId,
      session: {
        id: sessionId,
        title: baseSession.title,
        titleSource: baseSession.titleSource,
        status: 'idle' as const,
        activity: { state: 'agent_working' as const, agentId: 'claude' as const },
        hasUnread: false,
        updatedAt: checkedAt,
      },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [
        {
          contextMode: 'incremental_handoff' as const,
          id: 'run-active-1',
          sessionId,
          userMessageId: 'msg-1',
          agentId: 'claude' as const,
          status: 'running' as const,
          attemptCount: 1,
          settingsRevision: 1,
          model: 'claude-pro',
          effort: 'medium',
          dispatchPhase: 'accepted' as const,
          nativeEffectsState: 'pending' as const,
          createdAt: checkedAt,
          updatedAt: checkedAt,
        },
      ],
      nativeContexts: [],
    }

    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()
    const { rerender } = render(
      <SessionSettingsPanel
        key={sessionId}
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={runningConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // 1. Initially blocked by active_lead_run
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)

    // 2. Dirty Lead effort ('medium' -> 'high') while Composer resets model to null (settingsRevision 1 -> 2).
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent Effort' }), {
      target: { value: 'high' },
    })
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Effort' }).value,
    ).toBe('high')

    const rev2EditorState: SessionSettingsEditorState = {
      ...baseEditorState,
      session: {
        ...baseSession,
        settingsRevision: 2,
        settings: {
          ...baseSession.settings,
          lead: {
            ...baseSession.settings.lead,
            model: null,
            effort: null,
          },
        },
      },
    }
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={rev2EditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={runningConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    // Effort MUST be clamped to '' (null) when incoming model becomes null (never { model: null, effort: 'high' }).
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('')
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Effort' }).value,
    ).toBe('')

    // 3. Conversation finishes and settles idle while editorState STILL carries stale leadSwitchBlockReason: 'active_lead_run'.
    const settledConversation = {
      ...runningConversation,
      observation: { incarnation: 'inc-1', sequence: 2 },
      session: {
        ...runningConversation.session,
        activity: { state: 'idle' as const },
      },
      runs: [
        {
          ...runningConversation.runs[0]!,
          status: 'completed' as const,
          nativeOutcome: 'completed' as const,
          nativeEffectsState: 'settled' as const,
        },
      ],
    }
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={rev2EditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={settledConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    // Lead CLI selector dynamically unlocks and active-run block banner clears!
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(false)
    expect(
      screen.queryByText(
        /Wait for Claude Code’s current reply to finish or stop it before switching the Lead agent/u,
      ),
    ).toBeNull()
  })

  it('Astra XHigh #9 & #10: allows Lead CLI switch when historical unknown run is unlocked by backend null and reconciles hidden per-CLI Lead draft on Composer narrow save', () => {
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const baseSession: CollaborationSession = {
      id: sessionId,
      projectId: '22222222-2222-4222-8222-222222222222',
      title: 'Hidden Draft & Historical Unknown',
      titleSource: 'local',
      status: 'idle',
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        ...makeSessionSettings('claude', 'codex', 'ask'),
        lead: {
          ...makeSessionSettings('claude', 'codex', 'ask').lead,
          model: 'claude-pro',
          effort: 'medium',
        },
      },
      createdAt: checkedAt,
      updatedAt: checkedAt,
      activity: { state: 'idle' },
    }
    const baseEditorState: SessionSettingsEditorState = {
      session: baseSession,
      leadSwitchBlockReason: null,
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
    }
    const historicalUnknownConversation = {
      observation: { incarnation: 'inc-2', sequence: 5 },
      sessionId,
      session: {
        id: sessionId,
        title: baseSession.title,
        titleSource: baseSession.titleSource,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        updatedAt: checkedAt,
      },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [
        {
          contextMode: 'incremental_handoff' as const,
          id: 'run-historical-unknown',
          sessionId,
          userMessageId: 'msg-old',
          agentId: 'claude' as const,
          status: 'failed' as const,
          attemptCount: 1,
          settingsRevision: 1,
          model: 'claude-pro',
          effort: 'medium',
          dispatchPhase: 'accepted' as const,
          nativeOutcome: 'failed' as const,
          nativeEffectsState: 'unknown' as const,
          createdAt: checkedAt,
          updatedAt: checkedAt,
        },
      ],
      nativeContexts: [],
    }

    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()
    const { rerender } = render(
      <SessionSettingsPanel
        key={sessionId}
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={historicalUnknownConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // #9: Historical unknown run does NOT override authoritative backend leadSwitchBlockReason: null!
    const leadCliSelect = screen.getByRole<HTMLSelectElement>('combobox', {
      name: 'Lead Agent CLI',
    })
    expect(leadCliSelect.disabled).toBe(false)

    // #10: Stage unsaved Codex draft while initial Claude was claude-pro/medium.
    fireEvent.change(leadCliSelect, { target: { value: 'codex' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Lead Agent Model' }), {
      target: { value: 'codex-pro' },
    })
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('codex-pro')

    // While drawer is viewing Codex, Composer narrows Claude Lead model from claude-pro -> claude-fast (rev 2).
    const rev2EditorState: SessionSettingsEditorState = {
      ...baseEditorState,
      session: {
        ...baseSession,
        settingsRevision: 2,
        settings: {
          ...baseSession.settings,
          lead: {
            ...baseSession.settings.lead,
            model: 'claude-fast',
            effort: 'low',
          },
        },
      },
    }
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={rev2EditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={historicalUnknownConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // Active Codex draft MUST stay intact ('codex-pro').
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('codex-pro')

    // Switching back to Claude MUST restore reconciled 'claude-fast' / 'low' (NOT stale 'claude-pro'!)
    fireEvent.change(leadCliSelect, { target: { value: 'claude' } })
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('claude-fast')
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Effort' }).value,
    ).toBe('low')

    // Switching back to Codex STILL preserves unsaved 'codex-pro' draft!
    fireEvent.change(leadCliSelect, { target: { value: 'codex' } })
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent Model' }).value,
    ).toBe('codex-pro')
  })

  it('Targeted closure #9 & #10: unlocks crash-restarted accepted/no-outcome unknown run while keeping pending blocked, and remounts RoleEditorForm on external definitionRevision bump while preserving unconflicted role drafts', () => {
    const sessionId = '55555555-5555-4555-8555-555555555550'
    const roleA = {
      id: '55555555-5555-4555-8555-555555555551',
      slug: 'alpha',
      isBuiltin: false,
      displayName: 'Alpha',
      specialty: 'Architecture',
      capability: 'read_only' as const,
      agentId: 'codex' as const,
      model: null,
      effort: null,
      speed: 'native' as const,
      instructions: 'Alpha v1 instructions',
      position: 1,
      definitionRevision: 1,
    }
    const roleB = {
      id: '55555555-5555-4555-8555-555555555552',
      slug: 'beta',
      isBuiltin: false,
      displayName: 'Beta',
      specialty: 'Tests',
      capability: 'read_only' as const,
      agentId: 'codex' as const,
      model: null,
      effort: null,
      speed: 'native' as const,
      instructions: 'Beta v1 instructions',
      position: 2,
      definitionRevision: 1,
    }
    const baseSession: CollaborationSession = {
      id: sessionId,
      projectId: 'project-1',
      title: 'Targeted closure session',
      titleSource: 'user',
      status: 'idle',
      hasUnread: false,
      settingsRevision: 1,
      settings: {
        lead: {
          agentId: 'claude',
          model: 'claude-pro',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
          permissionMode: 'ask',
        },
        roles: [{ ...defaultBuiltInAdvisorRole('codex'), definitionRevision: 1 }, roleA, roleB],
      },
      createdAt: checkedAt,
      updatedAt: checkedAt,
      activity: { state: 'idle' },
    }
    const baseEditorState: SessionSettingsEditorState = {
      session: baseSession,
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
      effectiveDefaultPermissionMode: 'ask',
      leadSwitchBlockReason: null,
    }

    // #9: Crash-restarted historical run (interrupted/retained/unknown/accepted, NO nativeOutcome)
    // must NOT override authoritative backend leadSwitchBlockReason: null.
    const crashRestartConversation = {
      observation: { incarnation: 'inc-3', sequence: 10 },
      sessionId,
      session: {
        id: sessionId,
        title: baseSession.title,
        titleSource: baseSession.titleSource,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        updatedAt: checkedAt,
      },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [
        {
          contextMode: 'incremental_handoff' as const,
          id: 'run-crash-restart',
          sessionId,
          userMessageId: 'msg-crash',
          agentId: 'claude' as const,
          status: 'interrupted' as const,
          controlDisposition: 'retained' as const,
          attemptCount: 1,
          settingsRevision: 1,
          model: 'claude-pro',
          effort: 'medium',
          dispatchPhase: 'accepted' as const,
          nativeEffectsState: 'unknown' as const,
          createdAt: checkedAt,
          updatedAt: checkedAt,
        },
      ],
      nativeContexts: [],
    }

    const onSave = vi.fn<(settings: DefaultSessionSettings) => void>()
    const { rerender } = render(
      <SessionSettingsPanel
        key={sessionId}
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={crashRestartConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(false)

    // Real pending native effects MUST still block!
    const pendingEffectsConversation = {
      ...crashRestartConversation,
      observation: { incarnation: 'inc-3', sequence: 11 },
      runs: [
        {
          ...crashRestartConversation.runs[0]!,
          nativeEffectsState: 'pending' as const,
        },
      ],
    }
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={pendingEffectsConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)

    // Restore unlocked conversation for #10 concurrent role edit check.
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={baseEditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={crashRestartConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // Edit Beta locally and save into drawer draft, then open Alpha in RoleEditorForm and type stale draft.
    // Roles list order: [0] @advisor, [1] @alpha, [2] @beta.
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[2]!)
    const betaInstructions = screen.getByLabelText<HTMLTextAreaElement>(/Instructions/u)
    fireEvent.change(betaInstructions, { target: { value: 'Beta local unconflicted draft' } })
    fireEvent.submit(document.getElementById(`session-role-editor-${sessionId}`)!)

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]!)
    const alphaInstructions = screen.getByLabelText<HTMLTextAreaElement>(/Instructions/u)
    fireEvent.change(alphaInstructions, { target: { value: 'Alpha stale window A draft' } })

    // External window B updates Alpha (definitionRevision 1 -> 2) and submits settingsRevision 2.
    const externalRev2EditorState: SessionSettingsEditorState = {
      ...baseEditorState,
      session: {
        ...baseSession,
        settingsRevision: 2,
        settings: {
          ...baseSession.settings,
          roles: [
            { ...defaultBuiltInAdvisorRole('codex'), definitionRevision: 1 },
            {
              ...roleA,
              instructions: 'Alpha authoritative v2 from Window B',
              definitionRevision: 2,
            },
            roleB,
          ],
        },
      },
    }
    rerender(
      <SessionSettingsPanel
        key={sessionId}
        editorState={externalRev2EditorState}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={crashRestartConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={onSave}
      />,
    )

    // RoleEditorForm MUST have remounted onto Alpha's authoritative v2 instructions (preventing stale v1 overwrite)!
    expect(screen.getByLabelText<HTMLTextAreaElement>(/Instructions/u).value).toBe(
      'Alpha authoritative v2 from Window B',
    )

    // Cancel Alpha editor and verify unconflicted Beta draft survived external revision 2!
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[2]!)
    expect(screen.getByLabelText<HTMLTextAreaElement>(/Instructions/u).value).toBe(
      'Beta local unconflicted draft',
    )
  })

  it('preserves backend active_native_rebuild fail-closed on first render, blocks on non-Lead rebuildInputRecovery, and unlocks passive unconfirmed/recovery_required', () => {
    const sessionId = crypto.randomUUID()
    const baseSession: CollaborationSession = {
      id: sessionId,
      projectId: crypto.randomUUID(),
      title: 'Rebuild Gate Session',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: makeSessionSettings('claude', 'codex', 'ask'),
      settingsRevision: 1,
      createdAt: checkedAt,
      updatedAt: checkedAt,
    }
    type PanelConversation = NonNullable<Parameters<typeof SessionSettingsPanel>[0]['conversation']>
    const baseConversation: PanelConversation = {
      sessionId,
      session: {
        id: sessionId,
        title: baseSession.title,
        titleSource: baseSession.titleSource,
        status: 'idle' as const,
        activity: { state: 'idle' as const },
        hasUnread: false,
        updatedAt: checkedAt,
      },
      draftComments: [],
      commentsRevision: 0,
      messages: [],
      activities: [],
      runs: [],
      nativeContexts: [
        {
          sessionId,
          agentId: 'claude',
          roleId: 'lead',
          bindingGeneration: 1,
          state: 'active',
          continuationState: 'recovery_required',
          recoveryAction: 'rebuild',
          permissionRequests: [],
          updatedAt: checkedAt,
        },
      ],
      rebuildOperations: [
        {
          agentId: 'claude',
          roleId: 'lead',
          operation: {
            id: crypto.randomUUID(),
            stage: 'unconfirmed',
            oldGeneration: 1,
            checkAction: 'inspect',
          },
        },
      ],
      observation: { sequence: 1, incarnation: 'inc-1' },
    }

    // (a) Backend active_native_rebuild stays disabled on first frame even without local creating rebuilds!
    const { rerender } = render(
      <SessionSettingsPanel
        editorState={{
          session: baseSession,
          leadSwitchBlockReason: 'active_native_rebuild',
          modelCatalogs: {
            claude: makeCatalog('claude'),
            codex: makeCatalog('codex'),
            agy: makeCatalog('agy'),
          },
        }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={baseConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)

    // (b) When backend reports null, passive recovery_required+rebuild and unconfirmed stage unlock Lead selector!
    rerender(
      <SessionSettingsPanel
        editorState={{
          session: baseSession,
          leadSwitchBlockReason: null,
          modelCatalogs: {
            claude: makeCatalog('claude'),
            codex: makeCatalog('codex'),
            agy: makeCatalog('agy'),
          },
        }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={baseConversation}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(false)

    // (c) Lead-scoped rebuildInputRecovery (claude) blocks Lead (claude) switch while non-Lead (codex) does not!
    rerender(
      <SessionSettingsPanel
        editorState={{
          session: baseSession,
          leadSwitchBlockReason: null,
          modelCatalogs: {
            claude: makeCatalog('claude'),
            codex: makeCatalog('codex'),
            agy: makeCatalog('agy'),
          },
        }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={{
          ...baseConversation,
          rebuildInputRecovery: {
            operationId: crypto.randomUUID(),
            agentId: 'codex',
            messageId: crypto.randomUUID(),
            bindingGeneration: 1,
            state: 'pending',
            route: { type: 'agent', agentId: 'codex' },
            commentIds: [],
          },
        }}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(false)

    rerender(
      <SessionSettingsPanel
        editorState={{
          session: baseSession,
          leadSwitchBlockReason: null,
          modelCatalogs: {
            claude: makeCatalog('claude'),
            codex: makeCatalog('codex'),
            agy: makeCatalog('agy'),
          },
        }}
        runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
        conversation={{
          ...baseConversation,
          rebuildInputRecovery: {
            operationId: crypto.randomUUID(),
            agentId: 'claude',
            messageId: crypto.randomUUID(),
            bindingGeneration: 1,
            state: 'pending',
            route: { type: 'primary', agentId: 'claude' },
            commentIds: [],
          },
        }}
        loading={false}
        saving={false}
        onClose={vi.fn<() => void>()}
        onRetry={vi.fn<() => void>()}
        onSave={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(
      screen.getByRole<HTMLSelectElement>('combobox', { name: 'Lead Agent CLI' }).disabled,
    ).toBe(true)
  })

  it('shows localized Antigravity read-only Auto notices in SessionSettingsFields, RoleEditorForm, and SessionSettingsPanel only under Auto + agy + read_only (R18)', async () => {
    const catalogs = {
      claude: makeCatalog('claude'),
      codex: makeCatalog('codex'),
      agy: makeCatalog('agy'),
    }
    const base: DefaultSessionSettings = {
      lead: { agentId: 'claude', model: null, effort: null, speed: 'native' },
      permissionMode: 'auto',
      roles: [
        defaultBuiltInAdvisorRole('agy'),
        {
          id: crypto.randomUUID(),
          slug: 'coder',
          isBuiltin: false,
          displayName: 'Coder',
          specialty: 'Implements changes',
          capability: 'write',
          writeScope: null,
          agentId: 'agy',
          model: null,
          effort: null,
          speed: 'native',
          instructions: '',
          position: 1,
        },
        {
          id: crypto.randomUUID(),
          slug: 'codex-rev',
          isBuiltin: false,
          displayName: 'Codex Reviewer',
          specialty: 'Reviews code',
          capability: 'read_only',
          writeScope: null,
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          instructions: '',
          position: 2,
        },
      ],
    }

    function Harness({ initial }: { readonly initial: DefaultSessionSettings }) {
      const [settings, setSettings] = useState<DefaultSessionSettings>(initial)
      return (
        <SessionSettingsFields
          idPrefix="agy-ro-auto"
          settings={settings}
          modelCatalogs={catalogs}
          disabled={false}
          onChange={setSettings}
        />
      )
    }

    const { container, rerender } = render(<Harness initial={base} />)
    // Shown on read-only AGY @advisor, NOT on writable AGY @coder, NOT on read-only Codex @codex-rev.
    expect(
      container.querySelector('[data-pact-agy-readonly-auto-notice="advisor"]')?.textContent,
    ).toContain(
      'Read-only in Auto: verified inspection commands may run automatically; others still ask.',
    )
    expect(container.querySelector('[data-pact-agy-readonly-auto-notice="coder"]')).toBeNull()
    expect(container.querySelector('[data-pact-agy-readonly-auto-notice="codex-rev"]')).toBeNull()
    expect(container.querySelector('[data-pact-agy-readonly-auto-lead-notice]')).toBeNull()

    // Editing @advisor shows detailed editor notice, and switching CLI away from Antigravity hides it live.
    const advisorRow = container
      .querySelector('[data-pact-agy-readonly-auto-notice="advisor"]')!
      .closest('li')!
    fireEvent.click(within(advisorRow).getByRole('button', { name: 'Edit' }))
    expect(
      container.querySelector('[data-pact-agy-readonly-auto-editor-notice]')?.textContent,
    ).toContain('Antigravity cannot combine read-only protection with native Auto.')
    fireEvent.change(screen.getByRole('combobox', { name: 'Role Agent CLI' }), {
      target: { value: 'codex' },
    })
    expect(container.querySelector('[data-pact-agy-readonly-auto-editor-notice]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    // Editing non-builtin writable AGY @coder toggles the editor notice live when switching capability.
    const coderRow = screen.getByText('@coder').closest('li')!
    fireEvent.click(within(coderRow).getByRole('button', { name: 'Edit' }))
    expect(container.querySelector('[data-pact-agy-readonly-auto-editor-notice]')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Read-only' }).at(-1)!)
    expect(container.querySelector('[data-pact-agy-readonly-auto-editor-notice]')).not.toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Can edit files' }).at(-1)!)
    expect(container.querySelector('[data-pact-agy-readonly-auto-editor-notice]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    // Switching permissionMode to ask hides the row notice.
    rerender(
      <SessionSettingsFields
        idPrefix="agy-ro-ask"
        settings={{ ...base, permissionMode: 'ask' }}
        modelCatalogs={catalogs}
        disabled={false}
        onChange={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(container.querySelector('[data-pact-agy-readonly-auto-notice="advisor"]')).toBeNull()

    // Read-only AGY Lead in Auto mode shows the Lead detail notice.
    rerender(
      <SessionSettingsFields
        idPrefix="agy-lead-ro"
        settings={{
          ...base,
          lead: { ...base.lead, agentId: 'agy', capability: 'read_only' },
        }}
        modelCatalogs={catalogs}
        disabled={false}
        onChange={vi.fn<(settings: DefaultSessionSettings) => void>()}
      />,
    )
    expect(
      container.querySelector('[data-pact-agy-readonly-auto-lead-notice]')?.textContent,
    ).toContain('Antigravity cannot combine read-only protection with native Auto.')

    // SessionSettingsPanel propagates liveLeadPermissionMode AND renders localized zh-Hans copy.
    cleanup()
    await preloadLocaleCatalog('zh-Hans')
    vi.stubGlobal('pact', { initialLocale: 'zh-Hans' })
    const now = '2026-11-19T06:00:00.000Z'
    const panelSession: CollaborationSession = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: 'Live Auto',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: {
        lead: { agentId: 'claude', model: null, effort: null, permissionMode: 'ask' },
        roles: [defaultBuiltInSessionAdvisorRole('agy')],
      },
      settingsRevision: 1,
      createdAt: now,
      updatedAt: now,
    }
    const panel = render(
      <LocaleProvider>
        <SessionSettingsPanel
          editorState={{
            session: panelSession,
            leadSwitchBlockReason: null,
            modelCatalogs: catalogs,
          }}
          runtimePreparation={makePreparation({ claude: 'ready', codex: 'ready', agy: 'ready' })}
          liveLeadPermissionMode="auto"
          loading={false}
          saving={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={vi.fn<(settings: DefaultSessionSettings) => void>()}
        />
      </LocaleProvider>,
    )
    expect(
      panel.container.querySelector('[data-pact-agy-readonly-auto-notice="advisor"]')?.textContent,
    ).toContain('Auto 下保持只读：常见只读检查命令可自动运行，其余命令仍需确认。')
  })
})
