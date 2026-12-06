import { useState } from 'react'

import {
  defaultBuiltInAdvisorRole,
  resolveConfiguredAgents,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type RequestedAgentsInput,
  type RuntimeAgentId,
  type RuntimePreparation,
} from '@pact/contracts'

import {
  deriveAgentAvailability,
  initialSessionSettings,
  preferredReadyLeadAndAdvisor,
  resolveMergedDefaultModelCatalogs,
  SessionSettingsFields,
  sessionSettingsEqual,
  useActivePairCatalogs,
  type EditingRoleTarget,
} from './SessionSettingsFields'

interface DefaultSessionSettingsViewProps {
  editorState?: DefaultSessionSettingsEditorState | undefined
  runtimePreparation?: RuntimePreparation | undefined
  loading: boolean
  saving: boolean
  saveError?: string | undefined
  loadError?: string | undefined
  firstUse: boolean
  onRetry: () => void
  onSave: (settings: DefaultSessionSettings) => void
}

function resolveInitialDefaults(
  editorState?: DefaultSessionSettingsEditorState,
  runtimePreparation?: RuntimePreparation,
): DefaultSessionSettings {
  if (editorState?.current?.settings) return editorState.current.settings
  if (editorState?.recommendedLeadAgentId) {
    const [, advisorAgentId] = preferredReadyLeadAndAdvisor(
      runtimePreparation,
      editorState.recommendedLeadAgentId,
      editorState.recommendedLeadAgentId,
    )
    return {
      lead: {
        agentId: editorState.recommendedLeadAgentId,
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
      },
      roles: [defaultBuiltInAdvisorRole(advisorAgentId)],
    }
  }
  const [leadAgentId, advisorAgentId] = preferredReadyLeadAndAdvisor(
    runtimePreparation,
    initialSessionSettings.lead.agentId,
    initialSessionSettings.roles[0]?.agentId ?? initialSessionSettings.lead.agentId,
  )
  return {
    lead: { agentId: leadAgentId, model: null, effort: null, speed: 'native', capability: 'write' },
    roles: [defaultBuiltInAdvisorRole(advisorAgentId)],
  }
}

function SettingsSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-section" aria-busy="true" aria-label="Loading default settings">
      {[0, 1, 2].map((item) => (
        <div key={item} className="h-28 animate-pulse rounded-card bg-surface-muted" />
      ))}
    </div>
  )
}

export function DefaultSessionSettingsView({
  editorState,
  runtimePreparation,
  loading,
  saving,
  saveError,
  loadError,
  firstUse,
  onRetry,
  onSave,
}: DefaultSessionSettingsViewProps): React.JSX.Element {
  const [draft, setDraft] = useState<DefaultSessionSettings | undefined>(() =>
    editorState ? resolveInitialDefaults(editorState, runtimePreparation) : undefined,
  )
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const settings = draft ?? resolveInitialDefaults(editorState, runtimePreparation)
  const agentAvailability = deriveAgentAvailability(runtimePreparation)
  const configuredAgents = resolveConfiguredAgents(settings)
  const requestedAgents =
    probeAgent && !configuredAgents.includes(probeAgent)
      ? [...configuredAgents, probeAgent]
      : configuredAgents
  const bridgeLoader =
    typeof window !== 'undefined' &&
    typeof window.pact?.getDefaultSessionSettingsEditorState === 'function'
      ? (agents: RequestedAgentsInput) => window.pact.getDefaultSessionSettingsEditorState(agents)
      : undefined
  const { fetchedCatalogs, sameSource, pairCatalogLoading, refreshCatalogs } =
    useActivePairCatalogs({
      editorState,
      baseCatalogs: editorState?.modelCatalogs,
      requestedAgents,
      agentAvailability,
      enabled: Boolean(editorState),
      loadForAgents: bridgeLoader,
      onFallbackRefresh: onRetry,
    })
  const mergedCatalogs = editorState
    ? resolveMergedDefaultModelCatalogs(editorState.modelCatalogs, fetchedCatalogs, sameSource)
    : undefined
  const leadReady =
    !firstUse || !agentAvailability || (agentAvailability[settings.lead.agentId]?.available ?? true)
  const hasChanges =
    !editorState?.current || !sessionSettingsEqual(settings, editorState.current.settings)

  return (
    <div className="mx-auto min-h-full w-full max-w-[48rem] px-section py-spacious sm:px-spacious">
      <header className="border-b border-border pb-section">
        <h1 className="text-title font-medium tracking-[-0.025em]">
          {firstUse ? 'Set your default session' : 'Default session settings'}
        </h1>
        <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
          Inherited by new sessions. Existing sessions keep their own Lead Agent and custom roles.
        </p>
      </header>

      {loading && !editorState ? (
        <div className="mt-section">
          <SettingsSkeleton />
        </div>
      ) : null}

      {loadError && !editorState ? (
        <div
          className="mt-section rounded-card bg-danger-muted p-section text-body text-danger"
          role="alert"
        >
          <p>{loadError}</p>
          <button
            className="mt-group h-9 rounded-control border border-current px-4 font-medium"
            type="button"
            onClick={onRetry}
          >
            Try again
          </button>
        </div>
      ) : null}

      {loadError && editorState ? (
        <div
          className="mt-section flex flex-wrap items-center justify-between gap-group rounded-control bg-status-warning-muted px-group py-2 text-caption text-status-warning-foreground"
          role="alert"
        >
          <span>{loadError} Existing selections are still shown.</span>
          <button
            className="h-7 rounded-control px-2 font-medium hover:bg-surface-raised/40"
            type="button"
            onClick={onRetry}
          >
            Try again
          </button>
        </div>
      ) : null}

      {editorState && mergedCatalogs ? (
        <div>
          <SessionSettingsFields
            idPrefix="default-session"
            scope="app"
            settings={settings}
            modelCatalogs={mergedCatalogs}
            agentAvailability={agentAvailability}
            disabled={saving}
            refreshing={loading || pairCatalogLoading}
            showRefresh={!firstUse}
            editingRole={editingRole}
            onEditingRoleChange={setEditingRole}
            onProbeAgent={setProbeAgent}
            onChange={setDraft}
            onRefresh={refreshCatalogs}
          />

          <footer className="flex flex-wrap items-center justify-between gap-group border-t border-border py-section">
            <div className="text-caption text-tertiary">
              {saveError ? (
                <p className="text-danger" role="alert">
                  {saveError}
                </p>
              ) : (
                <p>
                  Only 1 ready CLI is required — roles can share the same CLI with different models.
                </p>
              )}
            </div>
            <button
              className="primary-action-button"
              type="button"
              disabled={
                saving ||
                loading ||
                pairCatalogLoading ||
                editingRole !== null ||
                !hasChanges ||
                !leadReady
              }
              data-busy={saving}
              aria-busy={saving}
              onClick={() => onSave(settings)}
            >
              {saving ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
              {saving ? 'Saving defaults' : firstUse ? 'Save and enter Pact' : 'Save defaults'}
            </button>
          </footer>
        </div>
      ) : null}
    </div>
  )
}

export function DefaultSessionOnboardingView(
  props: Omit<DefaultSessionSettingsViewProps, 'firstUse'>,
): React.JSX.Element {
  return (
    <section className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-canvas text-primary">
      <header className="pact-titlebar h-12 shrink-0 border-b border-border bg-canvas">
        <div className="pact-titlebar-content flex h-full items-center justify-between px-section">
          <span className="text-body font-medium tracking-[-0.015em]">Pact</span>
          <span className="text-caption text-tertiary">Final setup</span>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto bg-surface">
        <DefaultSessionSettingsView {...props} firstUse />
      </div>
    </section>
  )
}
