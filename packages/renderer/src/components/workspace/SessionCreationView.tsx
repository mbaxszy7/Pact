import { ArrowLeft, LoaderCircle, SlidersHorizontal, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  agentDisplayName,
  resolveAdvisorRole,
  resolveConfiguredAgents,
  type AgentModelCatalog,
  type AgentModelSelection,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type Project,
  type ProjectWorktreeOverview,
  type RequestedAgentsInput,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionCreateWorktreeInput,
  type SessionGroupColor,
} from '@pact/contracts'

import type { SessionCreateOptions } from './useSessionWorkspace'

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
  preferredReadyLeadAndAdvisor,
  resolveMergedDefaultModelCatalogs,
  SessionSettingsFields,
  useActivePairCatalogs,
  type EditingRoleTarget,
} from '../settings/session/SessionSettingsFields'
import {
  resolveSessionCreateWorktreeInput,
  SessionWorktreeSection,
  type SessionWorktreeDraft,
} from './SessionWorktreeSection'

const unavailableCatalog = (agentId: RuntimeAgentId): AgentModelCatalog => ({
  agentId,
  status: 'unavailable',
  models: [],
  checkedAt: new Date(0).toISOString(),
})

interface SessionCreationViewProps {
  project: Project
  targetGroup?: { readonly name: string; readonly color: SessionGroupColor } | undefined
  editorState?: DefaultSessionSettingsEditorState | undefined
  runtimePreparation?: RuntimePreparation | undefined
  loading: boolean
  creating: boolean
  error?: string | undefined
  onCancel: () => void
  onRetry: () => void
  onCreate: (
    settings: DefaultSessionSettings,
    worktree?: SessionCreateWorktreeInput,
    options?: SessionCreateOptions,
  ) => void
  onJumpToSession?: (sessionId: string) => void
  onOpenAppDefaults?: (() => void) | undefined
  onOpenProjectDefaults?: (() => void) | undefined
  targetHostKey?: string | undefined
}

export function SessionCreationView({
  project,
  targetGroup,
  editorState,
  runtimePreparation,
  loading,
  creating,
  error,
  onCancel,
  onRetry,
  onCreate,
  onJumpToSession,
  onOpenAppDefaults,
  onOpenProjectDefaults,
  targetHostKey,
}: SessionCreationViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [scope, setScope] = useState<'defaults' | 'custom'>('defaults')
  const [settings, setSettings] = useState<DefaultSessionSettings | undefined>(undefined)
  const [saveAsProjectDefaults, setSaveAsProjectDefaults] = useState(false)
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState<boolean | undefined>(undefined)
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const [worktreeOverview, setWorktreeOverview] = useState<ProjectWorktreeOverview>()
  const [worktreeDraft, setWorktreeDraft] = useState<SessionWorktreeDraft>({
    mode: 'main',
    subMode: 'new',
    baseRef: '',
    branchName: '',
    reuseWorktreeId: '',
  })

  useEffect(() => {
    let active = true
    if (project.kind !== 'git' || typeof window.pact?.listProjectWorktrees !== 'function') {
      return undefined
    }
    void window.pact
      .listProjectWorktrees({ projectId: project.id })
      .then((result) => {
        if (!active || !result.ok) return undefined
        setWorktreeOverview(result.value)
        setWorktreeDraft((current) => ({
          ...current,
          baseRef: current.baseRef || result.value.currentBranch || result.value.branches[0] || '',
          reuseWorktreeId:
            current.reuseWorktreeId ||
            result.value.worktrees.find(
              (item) => item.status === 'preserved' && !item.activeSessionId,
            )?.id ||
            '',
        }))
        return undefined
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [project.id, project.kind])

  const activeWorktreeOverview =
    project.kind === 'git' && worktreeOverview?.projectId === project.id
      ? worktreeOverview
      : undefined
  const effectiveSettings =
    scope === 'custom'
      ? (settings ?? editorState?.current?.settings)
      : editorState?.current?.settings
  const resolvedWorktreeInput = resolveSessionCreateWorktreeInput(
    activeWorktreeOverview,
    worktreeDraft,
  )
  const worktreeSelectionValid =
    !activeWorktreeOverview?.isGitRepo ||
    worktreeDraft.mode === 'main' ||
    worktreeDraft.subMode === 'new' ||
    Boolean(resolvedWorktreeInput)
  const agentAvailability = deriveAgentAvailability(runtimePreparation, t)
  const configuredAgents = effectiveSettings
    ? resolveConfiguredAgents(effectiveSettings)
    : undefined
  const requestedAgents =
    configuredAgents && probeAgent && !configuredAgents.includes(probeAgent)
      ? [...configuredAgents, probeAgent]
      : configuredAgents
  const remoteHostKey = targetHostKey?.startsWith('remote:') ? targetHostKey : undefined
  const bridgeLoader =
    typeof window !== 'undefined' && typeof window.pact?.prepareSessionCreation === 'function'
      ? (agents: RequestedAgentsInput) =>
          remoteHostKey
            ? window.pact.prepareSessionCreation(project.id, agents, remoteHostKey)
            : window.pact.prepareSessionCreation(project.id, agents)
      : undefined
  const { fetchedCatalogs, sameSource, pairCatalogLoading, refreshCatalogs } =
    useActivePairCatalogs({
      editorState,
      baseCatalogs: editorState?.modelCatalogs,
      requestedAgents,
      agentAvailability,
      enabled: Boolean(editorState && effectiveSettings),
      loadForAgents: bridgeLoader,
      onFallbackRefresh: onRetry,
    })
  const mergedCatalogs = editorState
    ? resolveMergedDefaultModelCatalogs(editorState.modelCatalogs, fetchedCatalogs, sameSource)
    : undefined
  const leadCliReady = Boolean(
    effectiveSettings &&
    (!agentAvailability || (agentAvailability[effectiveSettings.lead.agentId]?.available ?? true)),
  )
  const leadModelAvailable = Boolean(
    effectiveSettings &&
    mergedCatalogs &&
    selectionIsAvailable(
      { model: effectiveSettings.lead.model, effort: effectiveSettings.lead.effort },
      mergedCatalogs[effectiveSettings.lead.agentId] ??
        unavailableCatalog(effectiveSettings.lead.agentId),
    ),
  )
  const settingsAvailable = leadCliReady && leadModelAvailable
  const leadInstructionsValid =
    !effectiveSettings || isLeadInstructionsWithinBudget(effectiveSettings)
  const isProjectDefaults = editorState?.defaultsSource === 'project'
  const baselinePermissionMode = editorState?.current?.settings.permissionMode
  const customHasWritableRole = effectiveSettings
    ? settingsHaveWritableRole(effectiveSettings)
    : false
  const customPermissionIsFull =
    scope === 'custom' && customHasWritableRole && effectiveSettings?.permissionMode === 'full'
  const isFullAccessConfirmed =
    fullAccessConfirmed ?? (!saveAsProjectDefaults && baselinePermissionMode === 'full')
  const needsFullAccessConfirmation = customPermissionIsFull && !isFullAccessConfirmed

  return (
    <main className="min-h-full bg-surface">
      <div className="mx-auto flex min-h-full w-full max-w-[48rem] flex-col px-section pt-section sm:px-spacious max-[699px]:px-4 max-[699px]:pt-5">
        <div className="flex-1">
          <button
            className="-ml-2 inline-flex h-8 items-center gap-2 rounded-control px-2 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
            type="button"
            onClick={onCancel}
          >
            <ArrowLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {t('session_create.back_to_project')}
          </button>

          <header className="mt-section border-b border-border pb-section">
            <h1 className="text-title font-medium tracking-[-0.025em]">
              {t('session_create.title')}
            </h1>
            <p className="mt-group max-w-[66ch] text-body leading-relaxed text-secondary">
              {t('session_create.subtitle', { project: project.name })}
            </p>
            {targetGroup ? (
              <div
                className="mt-3 inline-flex items-center gap-2 rounded-full border border-border bg-surface-raised px-2.5 py-1 text-caption font-medium text-secondary"
                data-group-color={targetGroup.color}
                data-testid="session-create-target-group"
              >
                <span
                  aria-hidden="true"
                  className="pact-nav-group-dot size-2 shrink-0 rounded-full"
                />
                <span>{t('session_create.target_group', { name: targetGroup.name })}</span>
              </div>
            ) : null}
          </header>

          {loading && !editorState ? (
            <div className="space-y-group py-section" aria-busy="true">
              <p className="inline-flex items-center gap-2 text-caption text-secondary">
                <LoaderCircle
                  aria-hidden="true"
                  className="size-3.5 shrink-0 animate-spin text-tertiary"
                  strokeWidth={2}
                />
                <span>{t('session_create.loading_models')}</span>
              </p>
              <div className="h-24 animate-pulse rounded-card bg-surface-muted" />
              <div className="h-40 animate-pulse rounded-card bg-surface-muted" />
            </div>
          ) : null}

          {error ? (
            <div
              className="mt-section rounded-card bg-danger-muted p-section text-body text-danger"
              role="alert"
            >
              <p>{error}</p>
              <button
                className="mt-group h-8 rounded-control border border-current px-3 font-medium"
                type="button"
                onClick={onRetry}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : null}

          {editorState?.current && effectiveSettings && mergedCatalogs ? (
            <>
              <SessionWorktreeSection
                project={project}
                overview={activeWorktreeOverview}
                draft={worktreeDraft}
                disabled={creating}
                onChange={setWorktreeDraft}
                onJumpToSession={onJumpToSession}
              />

              <section className="py-section" aria-labelledby="session-scope-title">
                <h2
                  id="session-scope-title"
                  className="text-subtitle font-medium tracking-[-0.015em]"
                >
                  {t('session_create.starting_settings')}
                </h2>
                <div className="mt-group grid overflow-hidden rounded-card border border-border sm:grid-cols-2">
                  <ScopeChoice
                    icon={<Sparkles aria-hidden="true" className="size-4" strokeWidth={1.75} />}
                    title={
                      isProjectDefaults
                        ? t('session_create.use_project_defaults_title')
                        : t('session_create.use_defaults_title')
                    }
                    description={
                      isProjectDefaults
                        ? t('session_create.use_project_defaults_desc', { project: project.name })
                        : t('session_create.use_defaults_desc')
                    }
                    selected={scope === 'defaults'}
                    onSelect={() => {
                      setScope('defaults')
                      setSaveAsProjectDefaults(false)
                      setFullAccessConfirmed(undefined)
                      setEditingRole(null)
                      setProbeAgent(undefined)
                      setSettings(undefined)
                    }}
                  />
                  <ScopeChoice
                    icon={
                      <SlidersHorizontal aria-hidden="true" className="size-4" strokeWidth={1.75} />
                    }
                    title={t('session_create.customize_title')}
                    description={t('session_create.customize_desc')}
                    selected={scope === 'custom'}
                    onSelect={() => {
                      setScope('custom')
                      if (
                        effectiveSettings &&
                        agentAvailability &&
                        !(agentAvailability[effectiveSettings.lead.agentId]?.available ?? true)
                      ) {
                        const [nextLead] = preferredReadyLeadAndAdvisor(
                          runtimePreparation,
                          effectiveSettings.lead.agentId,
                          resolveAdvisorRole(effectiveSettings.roles)?.agentId ??
                            effectiveSettings.lead.agentId,
                        )
                        setSettings({
                          ...effectiveSettings,
                          lead: {
                            ...effectiveSettings.lead,
                            agentId: nextLead,
                            model: null,
                            effort: null,
                          },
                        })
                      }
                    }}
                  />
                </div>
              </section>

              {scope === 'defaults' ? (
                <DefaultSettingsSummary
                  projectName={project.name}
                  isProjectDefaults={isProjectDefaults}
                  settings={effectiveSettings}
                  modelCatalogs={mergedCatalogs}
                  onOpenAppDefaults={onOpenAppDefaults}
                  onOpenProjectDefaults={onOpenProjectDefaults}
                />
              ) : (
                <>
                  <SessionSettingsFields
                    idPrefix="new-session"
                    scope="app"
                    settings={effectiveSettings}
                    modelCatalogs={mergedCatalogs}
                    agentAvailability={agentAvailability}
                    skillOwner={{
                      projectId: project.id,
                      ...(targetHostKey ? { targetHostKey } : {}),
                    }}
                    disabled={creating}
                    refreshing={loading || pairCatalogLoading}
                    showRefresh
                    editingRole={editingRole}
                    onEditingRoleChange={setEditingRole}
                    onProbeAgent={setProbeAgent}
                    onChange={setSettings}
                    onRefresh={refreshCatalogs}
                  />
                  <DefaultPermissionCard
                    idPrefix="new-session"
                    settings={effectiveSettings}
                    disabled={creating}
                    fullAccessConfirmed={isFullAccessConfirmed}
                    onFullAccessConfirmedChange={setFullAccessConfirmed}
                    onPermissionModeChange={(permissionMode) => {
                      setFullAccessConfirmed(false)
                      setSettings({ ...effectiveSettings, permissionMode })
                    }}
                  />
                  <label className="mb-section flex cursor-pointer items-center gap-2.5 rounded-card border border-border bg-surface-raised px-panel py-group text-caption text-secondary transition-colors duration-150 hover:text-primary">
                    <input
                      type="checkbox"
                      checked={saveAsProjectDefaults}
                      disabled={creating}
                      onChange={(event) => {
                        setSaveAsProjectDefaults(event.target.checked)
                        if (event.target.checked && effectiveSettings.permissionMode === 'full') {
                          setFullAccessConfirmed(false)
                        }
                      }}
                      className="size-3.5 shrink-0 accent-focus"
                    />
                    <span>
                      {t('session_create.save_as_project_defaults', { project: project.name })}
                    </span>
                  </label>
                </>
              )}
              {!settingsAvailable && (!pairCatalogLoading || !leadCliReady) ? (
                <output className="mb-section rounded-control bg-status-warning-muted px-group py-2 text-caption text-status-warning-foreground">
                  {!leadCliReady
                    ? t('session_create.lead_not_ready')
                    : t('session_create.lead_model_unavailable')}
                </output>
              ) : null}
            </>
          ) : null}
        </div>

        <footer className="sticky bottom-0 -mx-section mt-section flex flex-wrap items-center justify-between gap-group border-t border-border bg-surface px-section py-group sm:-mx-spacious sm:px-spacious max-[699px]:-mx-4 max-[699px]:px-4">
          <span className="text-caption text-tertiary">
            {activeWorktreeOverview?.isGitRepo && !worktreeSelectionValid
              ? t('session_create.footer.select_preserved')
              : null}
          </span>
          <div className="flex items-center gap-group">
            <button
              className="h-9 rounded-control px-4 text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary"
              type="button"
              disabled={creating}
              onClick={onCancel}
            >
              {t('common.cancel')}
            </button>
            <button
              className="primary-action-button"
              type="button"
              disabled={
                !effectiveSettings ||
                !settingsAvailable ||
                !leadInstructionsValid ||
                !worktreeSelectionValid ||
                editingRole !== null ||
                loading ||
                pairCatalogLoading ||
                creating ||
                needsFullAccessConfirmation
              }
              data-busy={creating}
              aria-busy={creating}
              onClick={() => {
                if (
                  !effectiveSettings ||
                  !settingsAvailable ||
                  !leadInstructionsValid ||
                  !worktreeSelectionValid ||
                  needsFullAccessConfirmation
                ) {
                  return
                }
                const normalized = normalizeSessionSettingsForSave(effectiveSettings)
                const payload: DefaultSessionSettings =
                  scope === 'custom' && !customHasWritableRole
                    ? { lead: normalized.lead, roles: normalized.roles }
                    : normalized
                const createOptions: SessionCreateOptions = {
                  ...(scope === 'custom' && saveAsProjectDefaults
                    ? { saveAsProjectDefaults: true }
                    : {}),
                  ...(customPermissionIsFull && isFullAccessConfirmed
                    ? { confirmedFullAccess: true }
                    : {}),
                }
                const hasOptions =
                  createOptions.saveAsProjectDefaults !== undefined ||
                  createOptions.confirmedFullAccess !== undefined
                if (hasOptions) {
                  onCreate(payload, resolvedWorktreeInput, createOptions)
                } else if (resolvedWorktreeInput) {
                  onCreate(payload, resolvedWorktreeInput)
                } else {
                  onCreate(payload)
                }
              }}
            >
              {creating ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
              {creating
                ? resolvedWorktreeInput || worktreeDraft.mode === 'worktree'
                  ? t('session_create.cta.creating_worktree')
                  : t('session_create.cta.creating_session')
                : resolvedWorktreeInput ||
                    (activeWorktreeOverview?.isGitRepo && worktreeDraft.mode === 'worktree')
                  ? t('session_create.cta.create_in_worktree')
                  : t('session_create.cta.create_session')}
            </button>
          </div>
        </footer>
      </div>
    </main>
  )
}

function ScopeChoice({
  icon,
  title,
  description,
  selected,
  onSelect,
}: {
  icon: React.ReactNode
  title: string
  description: string
  selected: boolean
  onSelect: () => void
}): React.JSX.Element {
  return (
    <button
      className="flex min-h-20 items-start gap-group bg-surface-raised px-panel py-group text-left transition-colors duration-150 hover:bg-surface-muted data-[selected=true]:bg-surface-muted sm:[&+&]:border-l sm:[&+&]:border-t-0 [&+&]:border-t [&+&]:border-border"
      type="button"
      data-selected={selected}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <span className="mt-0.5 text-tertiary">{icon}</span>
      <span>
        <strong className="block text-body font-medium text-primary">{title}</strong>
        <span className="mt-0.5 block text-caption text-secondary">{description}</span>
      </span>
    </button>
  )
}

function DefaultSettingsSummary({
  projectName,
  isProjectDefaults,
  settings,
  modelCatalogs,
  onOpenAppDefaults,
  onOpenProjectDefaults,
}: {
  projectName: string
  isProjectDefaults: boolean
  settings: DefaultSessionSettings
  modelCatalogs: DefaultSessionSettingsEditorState['modelCatalogs']
  onOpenAppDefaults?: (() => void) | undefined
  onOpenProjectDefaults?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const cliDefaultLabel = t('session_settings.cli_default')
  const activeRoles = settings.roles.filter((role) => !('retiredAt' in role && role.retiredAt))
  const roleSlugsSummary = activeRoles.map((role) => `@${role.slug}`).join(', ')
  const permissionSummary = formatDefaultPermissionLabel(
    settings.permissionMode,
    settings.lead.agentId,
    t,
  )
  return (
    <section className="border-t border-border py-section" aria-labelledby="defaults-summary-title">
      <div className="flex flex-wrap items-center justify-between gap-group">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="defaults-summary-title" className="text-subtitle font-medium tracking-[-0.015em]">
            {isProjectDefaults
              ? t('session_create.defaults.project_title', { project: projectName })
              : t('session_create.defaults.title')}
          </h2>
          <span
            className="rounded-full bg-status-info-muted px-2 py-0.5 text-caption font-medium text-status-info-foreground"
            data-defaults-source={isProjectDefaults ? 'project' : 'app'}
          >
            {isProjectDefaults
              ? t('session_create.source_badge_project')
              : t('session_create.source_badge_app')}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {onOpenProjectDefaults ? (
            <button
              className="h-8 rounded-control border border-border px-3 text-caption font-medium text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary"
              type="button"
              onClick={onOpenProjectDefaults}
            >
              {isProjectDefaults
                ? t('session_create.defaults.edit_project')
                : t('session_create.defaults.set_project')}
            </button>
          ) : null}
          {!isProjectDefaults && onOpenAppDefaults ? (
            <button
              className="h-8 rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
              type="button"
              onClick={onOpenAppDefaults}
            >
              {t('session_create.defaults.edit')}
            </button>
          ) : null}
        </div>
      </div>
      <div
        className="mt-group overflow-hidden rounded-card bg-surface-muted text-caption"
        aria-label={
          isProjectDefaults
            ? t('session_create.defaults.project_summary_aria', { project: projectName })
            : t('session_create.defaults.summary_aria')
        }
      >
        <div className="border-b border-border px-panel py-group">
          <p className="text-tertiary">{t('session_settings.lead_title')}</p>
          <div className="mt-2">
            <AgentSummaryItem
              label={agentDisplayName(settings.lead.agentId)}
              roleLabel={t('session_settings.primary_badge')}
              isPrimary
              value={`${modelDisplayName(settings.lead.model, modelCatalogs[settings.lead.agentId] ?? unavailableCatalog(settings.lead.agentId), cliDefaultLabel)} · ${settingValue(settings.lead.effort, cliDefaultLabel)}`}
            />
          </div>
        </div>
        <div className="grid divide-y divide-border sm:grid-cols-2 sm:divide-x sm:divide-y-0">
          <SummaryItem
            className="px-panel py-group"
            label={t('session_create.defaults.custom_roles', { count: activeRoles.length })}
            value={roleSlugsSummary}
          />
          <SummaryItem
            className="px-panel py-group"
            label={t('session_settings.default_permission')}
            value={permissionSummary}
          />
        </div>
      </div>
    </section>
  )
}

function settingValue(value: string | null, cliDefaultLabel: string): string {
  return value ?? cliDefaultLabel
}

function modelDisplayName(
  modelId: string | null,
  catalog: DefaultSessionSettingsEditorState['modelCatalogs']['claude'],
  cliDefaultLabel: string,
): string {
  if (modelId === null) return cliDefaultLabel
  return catalog.models.find((model) => model.id === modelId)?.displayName ?? modelId
}

function selectionIsAvailable(
  selection: Pick<AgentModelSelection, 'model' | 'effort'>,
  catalog: DefaultSessionSettingsEditorState['modelCatalogs']['claude'],
): boolean {
  if (selection.model === null) return true
  const model = catalog.models.find((option) => option.id === selection.model)
  return Boolean(
    model && (selection.effort === null || model.supportedEfforts.includes(selection.effort)),
  )
}

function SummaryItem({
  label,
  value,
  className = '',
}: {
  label: string
  value: string
  className?: string
}): React.JSX.Element {
  return (
    <div className={`min-w-0 ${className}`}>
      <p className="text-tertiary">{label}</p>
      <p className="mt-0.5 truncate font-medium text-primary" title={value}>
        {value}
      </p>
    </div>
  )
}

function AgentSummaryItem({
  label,
  roleLabel,
  isPrimary = false,
  value,
}: {
  label: string
  roleLabel: string
  isPrimary?: boolean
  value: string
}): React.JSX.Element {
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-secondary">{label}</p>
        <span
          className={
            isPrimary
              ? 'rounded-full bg-status-ready-muted px-2 py-0.5 text-caption font-medium text-status-ready-foreground'
              : 'rounded-full border border-border px-2 py-0.5 text-caption font-medium text-tertiary'
          }
        >
          {roleLabel}
        </span>
      </div>
      <p className="mt-1 truncate font-medium text-primary" title={value}>
        {value}
      </p>
    </div>
  )
}
