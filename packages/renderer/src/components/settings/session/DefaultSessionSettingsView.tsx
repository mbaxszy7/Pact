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

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import { DefaultPermissionCard, settingsHaveWritableRole } from './DefaultPermissionCard'
import {
  deriveAgentAvailability,
  initialSessionSettings,
  isLeadInstructionsWithinBudget,
  normalizeSessionSettingsForSave,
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
  onBackToRuntimeSetup?: (() => void) | undefined
  onSave: (
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ) => void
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

function SettingsSkeleton({ label }: { label: string }): React.JSX.Element {
  return (
    <div className="space-y-section" aria-busy="true" aria-label={label}>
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
  onBackToRuntimeSetup,
  onSave,
}: DefaultSessionSettingsViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [draft, setDraft] = useState<DefaultSessionSettings | undefined>(() =>
    editorState ? resolveInitialDefaults(editorState, runtimePreparation) : undefined,
  )
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const savedPermissionMode = editorState?.current?.settings.permissionMode
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState<boolean | undefined>(undefined)
  const isFullAccessConfirmed = fullAccessConfirmed ?? savedPermissionMode === 'full'
  const settings = draft ?? resolveInitialDefaults(editorState, runtimePreparation)
  const hasWritableRole = settingsHaveWritableRole(settings)
  const showFullAccessConfirm = hasWritableRole && settings.permissionMode === 'full'
  const needsFullAccessConfirmation = showFullAccessConfirm && !isFullAccessConfirmed
  const agentAvailability = deriveAgentAvailability(runtimePreparation, t)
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
  const leadInstructionsValid = isLeadInstructionsWithinBudget(settings)

  return (
    <div className="mx-auto min-h-full w-full max-w-[48rem] px-section py-spacious sm:px-spacious">
      <header className="border-b border-border pb-section">
        <h1 className="text-title font-medium tracking-[-0.025em]">
          {firstUse ? t('session_settings.first_use_title') : t('session_settings.title')}
        </h1>
        <p className="mt-group max-w-[68ch] text-body leading-relaxed text-secondary">
          {t('session_settings.subtitle')}
        </p>
      </header>

      {loading && !editorState ? (
        <div className="mt-section">
          <SettingsSkeleton label={t('session_settings.loading_aria')} />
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
            {t('common.retry')}
          </button>
        </div>
      ) : null}

      {loadError && editorState ? (
        <div
          className="mt-section flex flex-wrap items-center justify-between gap-group rounded-control bg-status-warning-muted px-group py-2 text-caption text-status-warning-foreground"
          role="alert"
        >
          <span>{t('session_settings.existing_shown', { error: loadError })}</span>
          <button
            className="h-7 rounded-control px-2 font-medium hover:bg-surface-raised/40"
            type="button"
            onClick={onRetry}
          >
            {t('common.retry')}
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
            skillOwner={{ targetHostKey: 'local' }}
            disabled={saving}
            refreshing={loading || pairCatalogLoading}
            showRefresh={!firstUse}
            editingRole={editingRole}
            onEditingRoleChange={setEditingRole}
            onProbeAgent={setProbeAgent}
            onChange={setDraft}
            onRefresh={refreshCatalogs}
          />

          <DefaultPermissionCard
            idPrefix="default-session"
            settings={settings}
            disabled={saving}
            fullAccessConfirmed={isFullAccessConfirmed}
            onFullAccessConfirmedChange={setFullAccessConfirmed}
            onPermissionModeChange={(mode) => {
              setFullAccessConfirmed(false)
              setDraft({ ...settings, permissionMode: mode })
            }}
          />

          <footer className="flex flex-wrap items-center justify-between gap-group border-t border-border py-section">
            <div className="text-caption text-tertiary">
              {saveError ? (
                <p className="text-danger" role="alert">
                  {saveError}
                </p>
              ) : (
                <p>{t('session_settings.footer_hint')}</p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {firstUse && onBackToRuntimeSetup && !leadReady ? (
                <button
                  className="pact-pressable h-9 cursor-pointer rounded-control border border-border-strong bg-surface-raised px-3.5 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  type="button"
                  onClick={onBackToRuntimeSetup}
                >
                  {t('session_settings.back_to_runtime_setup')}
                </button>
              ) : null}
              <button
                className="primary-action-button"
                type="button"
                disabled={
                  saving ||
                  loading ||
                  pairCatalogLoading ||
                  editingRole !== null ||
                  !hasChanges ||
                  !leadReady ||
                  !leadInstructionsValid ||
                  needsFullAccessConfirmation
                }
                data-busy={saving}
                aria-busy={saving}
                onClick={() => {
                  if (needsFullAccessConfirmation || !leadInstructionsValid) return
                  const preserveExistingPermission =
                    !hasWritableRole ||
                    (settings.permissionMode === savedPermissionMode &&
                      savedPermissionMode !== undefined)
                  const permissionChangedToFull =
                    !preserveExistingPermission && settings.permissionMode === 'full'
                  if (permissionChangedToFull && !isFullAccessConfirmed) return
                  const normalized = normalizeSessionSettingsForSave(settings)
                  const payload: DefaultSessionSettings = preserveExistingPermission
                    ? { lead: normalized.lead, roles: normalized.roles }
                    : normalized
                  if (permissionChangedToFull) {
                    onSave(payload, { confirmedFullAccess: true })
                  } else {
                    onSave(payload)
                  }
                }}
              >
                {saving ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
                {saving
                  ? t('session_settings.saving_defaults')
                  : firstUse
                    ? t('session_settings.save_enter')
                    : t('session_settings.save_defaults')}
              </button>
            </div>
          </footer>
        </div>
      ) : null}
    </div>
  )
}

export function DefaultSessionOnboardingView(
  props: Omit<DefaultSessionSettingsViewProps, 'firstUse'>,
): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-canvas text-primary">
      <header className="pact-titlebar h-12 shrink-0 border-b border-border bg-canvas">
        <div className="pact-titlebar-content flex h-full items-center justify-between px-section">
          <span className="text-body font-medium tracking-[-0.015em]">Pact</span>
          <span className="text-caption text-tertiary">{t('session_settings.final_setup')}</span>
        </div>
      </header>
      <ScrollArea inset="sheet" className="min-h-0 flex-1 bg-surface">
        <DefaultSessionSettingsView {...props} firstUse />
      </ScrollArea>
    </section>
  )
}
