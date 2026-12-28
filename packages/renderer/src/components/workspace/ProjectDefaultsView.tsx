import { ArrowLeft, Check, RotateCcw, SlidersHorizontal, Sparkles } from 'lucide-react'
import { useState } from 'react'

import {
  agentDisplayName,
  resolveConfiguredAgents,
  type AgentModelCatalog,
  type DefaultSessionSettings,
  type Project,
  type ProjectSessionDefaultsEditorState,
  type ProjectSessionDefaultsMode,
  type RequestedAgentsInput,
  type RuntimeAgentId,
  type RuntimePreparation,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  DefaultPermissionCard,
  formatDefaultPermissionLabel,
  settingsHaveWritableRole,
} from '../settings/session/DefaultPermissionCard'
import {
  deriveAgentAvailability,
  isLeadInstructionsWithinBudget,
  normalizeSessionSettingsForSave,
  resolveMergedDefaultModelCatalogs,
  SessionSettingsFields,
  sessionSettingsEqual,
  useActivePairCatalogs,
  type EditingRoleTarget,
} from '../settings/session/SessionSettingsFields'
import { ProjectSkillsCard } from '../settings/skills/ProjectSkillsCard'

interface ProjectDefaultsViewProps {
  project: Project
  targetHostKey?: string | undefined
  isRemoteActive?: boolean | undefined
  editorState?: ProjectSessionDefaultsEditorState | undefined
  runtimePreparation?: RuntimePreparation | undefined
  loading: boolean
  saving: boolean
  resetting: boolean
  loadError?: string | undefined
  saveError?: string | undefined
  onBack: () => void
  onRetry: () => void
  onOpenAppDefaults?: (() => void) | undefined
  onSave: (
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ) => void
  onReset: () => void
}

const unavailableCatalog = (agentId: RuntimeAgentId): AgentModelCatalog => ({
  agentId,
  status: 'unavailable',
  models: [],
  checkedAt: new Date(0).toISOString(),
})

function formatModelLabel(
  modelId: string | null,
  catalog: AgentModelCatalog | undefined,
  cliDefaultLabel: string,
): string {
  if (modelId === null) return cliDefaultLabel
  return catalog?.models.find((model) => model.id === modelId)?.displayName ?? modelId
}

export function ProjectDefaultsView({
  project,
  targetHostKey,
  isRemoteActive = false,
  editorState,
  runtimePreparation,
  loading,
  saving,
  resetting,
  loadError,
  saveError,
  onBack,
  onRetry,
  onOpenAppDefaults,
  onSave,
  onReset,
}: ProjectDefaultsViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [draftMode, setDraftMode] = useState<ProjectSessionDefaultsMode | undefined>(undefined)
  const [draftSettings, setDraftSettings] = useState<DefaultSessionSettings | undefined>(undefined)
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState<boolean | undefined>(undefined)

  const busy = saving || resetting
  const savedMode: ProjectSessionDefaultsMode = editorState?.mode ?? 'inherit'
  const mode: ProjectSessionDefaultsMode = draftMode ?? savedMode
  const appSettings = editorState?.appDefaults?.settings
  const savedCustomSettings = editorState?.projectOverride?.settings
  const settings =
    draftSettings ?? savedCustomSettings ?? appSettings ?? editorState?.effective?.settings

  const savedPermissionMode = savedCustomSettings?.permissionMode
  const isFullAccessConfirmed = fullAccessConfirmed ?? savedPermissionMode === 'full'
  const hasWritableRole = settings ? settingsHaveWritableRole(settings) : false
  const showFullAccessConfirm =
    mode === 'custom' && hasWritableRole && settings?.permissionMode === 'full'
  const needsFullAccessConfirmation = showFullAccessConfirm && !isFullAccessConfirmed

  const agentAvailability = deriveAgentAvailability(runtimePreparation, t)
  const configuredAgents = settings ? resolveConfiguredAgents(settings) : undefined
  const requestedAgents =
    configuredAgents && probeAgent && !configuredAgents.includes(probeAgent)
      ? [...configuredAgents, probeAgent]
      : configuredAgents

  const bridgeLoader =
    typeof window !== 'undefined' &&
    typeof window.pact?.getProjectSessionDefaultsEditorState === 'function'
      ? (agents: RequestedAgentsInput) =>
          window.pact.getProjectSessionDefaultsEditorState!({
            projectId: project.id,
            requestedAgents: agents,
            ...(targetHostKey && targetHostKey !== 'local' ? { targetHostKey } : {}),
          })
      : undefined

  const { fetchedCatalogs, sameSource, pairCatalogLoading, refreshCatalogs } =
    useActivePairCatalogs({
      editorState,
      baseCatalogs: editorState?.modelCatalogs,
      requestedAgents,
      agentAvailability,
      enabled: Boolean(editorState && settings),
      loadForAgents: bridgeLoader,
      onFallbackRefresh: onRetry,
    })

  const mergedCatalogs = editorState
    ? resolveMergedDefaultModelCatalogs(editorState.modelCatalogs, fetchedCatalogs, sameSource)
    : undefined

  const hasChanges = Boolean(
    editorState &&
    (mode !== savedMode ||
      (mode === 'custom' &&
        settings &&
        (!savedCustomSettings || !sessionSettingsEqual(settings, savedCustomSettings)))),
  )
  const leadInstructionsValid =
    mode !== 'custom' || !settings || isLeadInstructionsWithinBudget(settings)

  const cliDefaultLabel = t('session_settings.cli_default')
  const appLeadSummary =
    appSettings && mergedCatalogs
      ? `${agentDisplayName(appSettings.lead.agentId)} · ${formatModelLabel(
          appSettings.lead.model,
          mergedCatalogs[appSettings.lead.agentId] ?? unavailableCatalog(appSettings.lead.agentId),
          cliDefaultLabel,
        )} · ${formatDefaultPermissionLabel(appSettings.permissionMode, appSettings.lead.agentId, t)}`
      : ''

  const appActiveRoles =
    appSettings?.roles.filter((role) => !('retiredAt' in role && role.retiredAt)) ?? []

  return (
    <main className="min-h-full bg-surface" data-pact-project-defaults-view>
      <div className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section pt-section sm:px-spacious max-[699px]:px-4 max-[699px]:pt-5">
        <div className="flex-1">
          <button
            className="-ml-2 inline-flex h-8 items-center gap-2 rounded-control px-2 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-50"
            type="button"
            disabled={busy}
            onClick={onBack}
          >
            <ArrowLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {t('project_defaults.back')}
          </button>

          <header className="mt-section flex items-start justify-between gap-group border-b border-border pb-section">
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-title font-medium tracking-[-0.025em]">
                {t('project_defaults.title', { project: project.name })}
              </h1>
              <p
                className="mt-group truncate font-mono text-caption text-tertiary"
                title={project.directoryPath}
              >
                {project.directoryPath}
              </p>
            </div>
            {savedMode === 'custom' ? (
              <button
                className="mt-1 inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary disabled:opacity-50"
                type="button"
                disabled={busy || loading}
                onClick={onReset}
              >
                <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                {resetting ? t('project_defaults.resetting') : t('project_defaults.reset')}
              </button>
            ) : null}
          </header>

          {loading && !editorState ? (
            <div
              className="space-y-section py-section"
              aria-busy="true"
              aria-label={t('project_defaults.loading_aria')}
            >
              {[0, 1, 2].map((item) => (
                <div key={item} className="h-24 animate-pulse rounded-card bg-surface-muted" />
              ))}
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

          {editorState && settings && appSettings && mergedCatalogs ? (
            <>
              <section
                className="py-section"
                aria-label={t('project_defaults.title', { project: project.name })}
              >
                <div className="grid overflow-hidden rounded-card border border-border sm:grid-cols-2">
                  <button
                    type="button"
                    data-selected={mode === 'inherit'}
                    aria-pressed={mode === 'inherit'}
                    disabled={busy}
                    className="flex min-h-20 items-start gap-group bg-surface-raised px-panel py-group text-left transition-colors duration-150 hover:bg-surface-muted data-[selected=true]:bg-surface-muted sm:[&+&]:border-l sm:[&+&]:border-t-0 [&+&]:border-t [&+&]:border-border"
                    onClick={() => {
                      setDraftMode('inherit')
                      setEditingRole(null)
                      setProbeAgent(undefined)
                    }}
                  >
                    <span className="mt-0.5 text-tertiary">
                      <Sparkles aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <strong className="text-body font-medium text-primary">
                          {t('project_defaults.mode_inherit_title')}
                        </strong>
                        {mode === 'inherit' ? (
                          <Check
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-focus"
                            strokeWidth={2.2}
                          />
                        ) : null}
                      </span>
                      <span
                        className="mt-0.5 block truncate text-caption text-secondary"
                        title={appLeadSummary}
                      >
                        {appLeadSummary}
                      </span>
                    </span>
                  </button>

                  <button
                    type="button"
                    data-selected={mode === 'custom'}
                    aria-pressed={mode === 'custom'}
                    disabled={busy}
                    className="flex min-h-20 items-start gap-group bg-surface-raised px-panel py-group text-left transition-colors duration-150 hover:bg-surface-muted data-[selected=true]:bg-surface-muted sm:[&+&]:border-l sm:[&+&]:border-t-0 [&+&]:border-t [&+&]:border-border"
                    onClick={() => {
                      setDraftMode('custom')
                      if (!draftSettings) {
                        setDraftSettings(savedCustomSettings ?? appSettings)
                      }
                    }}
                  >
                    <span className="mt-0.5 text-tertiary">
                      <SlidersHorizontal aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <strong className="text-body font-medium text-primary">
                          {t('project_defaults.mode_custom_title')}
                        </strong>
                        {mode === 'custom' ? (
                          <Check
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-focus"
                            strokeWidth={2.2}
                          />
                        ) : null}
                      </span>
                      <span className="mt-0.5 block text-caption text-secondary">
                        {t('project_defaults.mode_custom_desc')}
                      </span>
                    </span>
                  </button>
                </div>
              </section>

              <ProjectSkillsCard
                projectId={project.id}
                targetHostKey={targetHostKey}
                readOnly={
                  (targetHostKey !== undefined && targetHostKey !== 'local') || isRemoteActive
                }
              />

              {mode === 'inherit' ? (
                <section
                  className="mb-section overflow-hidden rounded-card border border-border bg-surface-muted text-caption"
                  aria-labelledby="project-defaults-inherit-heading"
                >
                  <div className="flex flex-wrap items-center justify-between gap-group border-b border-border bg-surface-raised px-panel py-group">
                    <h2
                      id="project-defaults-inherit-heading"
                      className="text-body font-medium text-primary"
                    >
                      {t('project_defaults.inherit_heading')}
                    </h2>
                    {onOpenAppDefaults ? (
                      <button
                        className="h-8 rounded-control border border-border px-3 text-caption font-medium text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary"
                        type="button"
                        disabled={busy}
                        onClick={onOpenAppDefaults}
                      >
                        {t('project_defaults.edit_app_defaults')}
                      </button>
                    ) : null}
                  </div>
                  <div className="space-y-2.5 px-panel py-group">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-tertiary">{t('session_settings.lead_title')}</span>
                      <span className="font-medium text-primary">
                        {`${agentDisplayName(appSettings.lead.agentId)} · ${formatModelLabel(
                          appSettings.lead.model,
                          mergedCatalogs[appSettings.lead.agentId] ??
                            unavailableCatalog(appSettings.lead.agentId),
                          cliDefaultLabel,
                        )} · ${appSettings.lead.effort ?? cliDefaultLabel}`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-tertiary">
                        {t('session_create.defaults.custom_roles', {
                          count: appActiveRoles.length,
                        })}
                      </span>
                      <span className="font-medium text-primary">
                        {appActiveRoles.map((role) => `@${role.slug}`).join(', ')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-tertiary">
                        {t('session_settings.default_permission')}
                      </span>
                      <span className="font-medium text-primary">
                        {formatDefaultPermissionLabel(
                          appSettings.permissionMode,
                          appSettings.lead.agentId,
                          t,
                        )}
                      </span>
                    </div>
                  </div>
                </section>
              ) : (
                <div>
                  <SessionSettingsFields
                    idPrefix="project-default-session"
                    scope="app"
                    settings={settings}
                    modelCatalogs={mergedCatalogs}
                    agentAvailability={agentAvailability}
                    skillOwner={{
                      projectId: project.id,
                      ...(targetHostKey ? { targetHostKey } : {}),
                    }}
                    disabled={busy}
                    refreshing={loading || pairCatalogLoading}
                    showRefresh
                    editingRole={editingRole}
                    onEditingRoleChange={setEditingRole}
                    onProbeAgent={setProbeAgent}
                    onChange={setDraftSettings}
                    onRefresh={refreshCatalogs}
                  />

                  <DefaultPermissionCard
                    idPrefix="project-default-session"
                    settings={settings}
                    disabled={busy}
                    fullAccessConfirmed={isFullAccessConfirmed}
                    onFullAccessConfirmedChange={setFullAccessConfirmed}
                    onPermissionModeChange={(permissionMode) => {
                      setFullAccessConfirmed(false)
                      setDraftSettings({ ...settings, permissionMode })
                    }}
                  />
                </div>
              )}
            </>
          ) : null}
        </div>

        <footer className="sticky bottom-0 -mx-section mt-section flex flex-wrap items-center justify-between gap-group border-t border-border bg-surface px-section py-group sm:-mx-spacious sm:px-spacious max-[699px]:-mx-4 max-[699px]:px-4">
          <div className="text-caption text-tertiary">
            {saveError ? (
              <p className="text-danger" role="alert">
                {saveError}
              </p>
            ) : (
              <p>
                {mode === 'custom'
                  ? t('project_defaults.footer_custom')
                  : savedMode === 'custom'
                    ? t('project_defaults.footer_inherit')
                    : t('project_defaults.footer_following')}
              </p>
            )}
          </div>
          <div className="flex items-center gap-group">
            <button
              className="h-9 rounded-control px-4 text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary"
              type="button"
              disabled={busy}
              onClick={onBack}
            >
              {t('common.cancel')}
            </button>
            <button
              className="primary-action-button"
              type="button"
              disabled={
                busy ||
                loading ||
                pairCatalogLoading ||
                editingRole !== null ||
                !hasChanges ||
                !leadInstructionsValid ||
                needsFullAccessConfirmation
              }
              data-busy={busy}
              aria-busy={busy}
              onClick={() => {
                if (!editorState || !settings) return
                if (mode === 'inherit') {
                  if (savedMode === 'custom') onReset()
                  return
                }
                if (needsFullAccessConfirmation || !leadInstructionsValid) return
                const effectivePermission = hasWritableRole ? settings.permissionMode : undefined
                const normalized = normalizeSessionSettingsForSave(settings)
                const payload: DefaultSessionSettings =
                  effectivePermission !== undefined
                    ? {
                        lead: normalized.lead,
                        roles: normalized.roles,
                        permissionMode: effectivePermission,
                      }
                    : { lead: normalized.lead, roles: normalized.roles }
                if (effectivePermission === 'full') {
                  if (!isFullAccessConfirmed) return
                  onSave(payload, { confirmedFullAccess: true })
                } else {
                  onSave(payload)
                }
              }}
            >
              {busy ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
              {saving
                ? t('project_defaults.saving')
                : resetting
                  ? t('project_defaults.resetting')
                  : t('project_defaults.save')}
            </button>
          </div>
        </footer>
      </div>
    </main>
  )
}
