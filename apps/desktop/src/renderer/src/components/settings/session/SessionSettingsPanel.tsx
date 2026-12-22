import { X } from 'lucide-react'
import { useState } from 'react'

import {
  agentDisplayName,
  LEAD_ROLE_ID,
  resolveActiveRoles,
  resolveConfiguredAgents,
  type CollaborationSession,
  type DefaultSessionSettings,
  type RequestedAgentsInput,
  type RevokeDelegationPolicyInput,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionPermissionMode,
  type SessionSettings,
  type SessionSettingsEditorState,
} from '@pact/contracts'

import type { ConversationViewProjection } from '../../conversation/conversation-window'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import {
  deriveAgentAvailability,
  resolveMergedSessionModelCatalogs,
  SessionSettingsFields,
  sessionSettingsEqual,
  useActivePairCatalogs,
  type EditingRoleTarget,
  type SessionPairNotice,
} from './SessionSettingsFields'

interface SessionSettingsPanelProps {
  editorState?: SessionSettingsEditorState | undefined
  runtimePreparation?: RuntimePreparation | undefined
  conversation?: ConversationViewProjection | undefined
  loading: boolean
  saving: boolean
  error?: string | undefined
  isGitProject?: boolean | undefined
  liveLeadPermissionMode?: SessionPermissionMode | undefined
  onClose: () => void
  onRetry: () => void
  onSave: (settings: DefaultSessionSettings, stopReadOnlyRoleIds?: string[]) => void
  onRevokeDelegationPolicy?:
    | ((input: Omit<RevokeDelegationPolicyInput, 'sessionId'>) => Promise<boolean>)
    | undefined
}

const UNAMBIGUOUS_COLLABORATION_STATUSES: ReadonlySet<CollaborationSession['status']> = new Set([
  'building',
  'discussing',
  'plan_ready',
  'reviewing',
])

const ACTIVE_REBUILD_STAGES = new Set(['preparing', 'creating', 'seeding', 'unconfirmed'])

function isLeadSwitchBlocked(
  retiredLeadAgent: RuntimeAgentId,
  conversation?: ConversationViewProjection,
): boolean {
  if (!conversation) return false

  // Any active foreground run in this session blocks replacing the Lead CLI (mirrors assertSafeRoleReplacement).
  const hasActiveRun = conversation.runs.some(
    (run) =>
      !run.forkSourceRunId &&
      run.controlDisposition !== 'abandoned' &&
      ['starting', 'running', 'recovering'].includes(run.status),
  )
  if (hasActiveRun) return true

  // Pending fork, queued message, or unfinished collaboration task blocks replacing Lead.
  if (conversation.forkOperation?.ready === false) return true
  if (conversation.queue?.input) return true
  if (
    conversation.collaborationTask &&
    conversation.collaborationTask.status !== 'complete' &&
    !conversation.collaborationTask.ending
  ) {
    return true
  }

  // Unsettled Lead runs & Lead native contexts are scoped strictly by roleId === 'lead' (I1 / I9).
  const hasUnsettledLeadRun = conversation.runs.some(
    (run) =>
      !run.forkSourceRunId &&
      (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      run.agentId === retiredLeadAgent &&
      (run.nativeEffectsState === 'pending' ||
        run.nativeEffectsState === 'unknown' ||
        (run.controlDisposition !== 'abandoned' &&
          (run.dispatchPhase === 'possibly_sent' ||
            (run.dispatchPhase === 'accepted' && !run.nativeOutcome)))),
  )
  if (hasUnsettledLeadRun) return true

  if (
    (conversation.pendingNativeInteractions ?? []).some(
      (entry) =>
        (entry.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && entry.agentId === retiredLeadAgent,
    )
  ) {
    return true
  }

  if (
    (conversation.rebuildOperations ?? []).some(
      (entry) =>
        (entry.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        entry.agentId === retiredLeadAgent &&
        ACTIVE_REBUILD_STAGES.has(entry.operation.stage),
    )
  ) {
    return true
  }

  if (conversation.rebuildInputRecovery?.agentId === retiredLeadAgent) {
    return true
  }

  if (
    conversation.nativeContexts.some(
      (ctx) =>
        (ctx.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        ctx.agentId === retiredLeadAgent &&
        ((ctx.permissionRequests?.length ?? 0) > 0 ||
          ['responding', 'waiting_user', 'checking', 'rebuilding'].includes(
            ctx.continuationState ?? '',
          ) ||
          (ctx.continuationState === 'recovery_required' && ctx.recoveryAction === 'rebuild')),
    )
  ) {
    return true
  }

  return false
}

export function SessionSettingsPanel({
  editorState,
  runtimePreparation,
  conversation,
  loading,
  saving,
  error,
  isGitProject = true,
  liveLeadPermissionMode,
  onClose,
  onRetry,
  onSave,
  onRevokeDelegationPolicy,
}: SessionSettingsPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [settings, setSettings] = useState<SessionSettings | undefined>(
    editorState?.session.settings,
  )
  const [stopScope, setStopScope] = useState<string>()
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const [revokingPolicyKey, setRevokingPolicyKey] = useState<string | null>(null)
  const isSideChat = Boolean(editorState?.session.parentSessionId)
  const liveSession = conversation?.session ?? editorState?.session
  const sessionRevoking = Boolean(
    liveSession && revokingPolicyKey?.startsWith(`${liveSession.id}:`),
  )
  const activeRoles = editorState ? resolveActiveRoles(editorState.session.settings.roles) : []
  const activeWriteGrants =
    !isSideChat && liveSession
      ? (liveSession.autoApproveWriteGrants ?? []).flatMap((grant) => {
          const matched = activeRoles.find(
            (role) =>
              role.id === grant.roleId &&
              role.definitionRevision === grant.definitionRevision &&
              role.agentId === grant.agentId,
          )
          return matched
            ? [{ roleId: grant.roleId, slug: matched.slug, displayName: matched.displayName }]
            : []
        })
      : []
  const savedLeadPermissionMode =
    liveLeadPermissionMode ?? editorState?.session.settings.lead.permissionMode
  const visibleWriteGrants =
    savedLeadPermissionMode === 'full' || (savedLeadPermissionMode === 'auto' && isGitProject)
      ? []
      : activeWriteGrants
  const hasDelegationLimitDisabled = Boolean(!isSideChat && liveSession?.delegationLimitDisabled)
  const hasActiveSessionApprovals = hasDelegationLimitDisabled || visibleWriteGrants.length > 0
  const revokePolicy = (
    key: string,
    input: Omit<RevokeDelegationPolicyInput, 'sessionId'>,
  ): void => {
    if (!liveSession || !onRevokeDelegationPolicy || sessionRevoking) return
    const scopedKey = `${liveSession.id}:${key}`
    setRevokingPolicyKey(scopedKey)
    void onRevokeDelegationPolicy(input).finally(() => {
      setRevokingPolicyKey((current) => (current === scopedKey ? null : current))
    })
  }
  const hasChanges = Boolean(
    editorState && settings && !sessionSettingsEqual(settings, editorState.session.settings),
  )
  const changedReadOnly = activeRoles.filter((old) => {
    const next = settings?.roles.find((r) => r.id === old.id)
    return (
      next &&
      !next.retiredAt &&
      old.capability === 'read_only' &&
      next.capability === 'read_only' &&
      old.agentId === next.agentId &&
      (old.displayName !== next.displayName ||
        old.slug !== next.slug ||
        old.specialty !== next.specialty ||
        old.model !== next.model ||
        old.effort !== next.effort ||
        (old.speed ?? 'native') !== (next.speed ?? 'native') ||
        old.instructions !== next.instructions)
    )
  })
  const affected = changedReadOnly.filter(
    (role) =>
      conversation?.delegations?.some(
        (d) =>
          d.targetRoleId === role.id &&
          ['queued_on_turn', 'approved', 'running', 'awaiting_approval'].includes(d.status),
      ) ||
      conversation?.fanoutBatches?.some((b) =>
        b.members.some(
          (m) =>
            m.roleId === role.id &&
            ['queued_on_turn', 'approved', 'running', 'awaiting_approval'].includes(m.status),
        ),
      ) ||
      conversation?.runs.some(
        (r) =>
          r.roleId === role.id &&
          r.delegationId &&
          ['starting', 'running', 'recovering'].includes(r.status),
      ),
  )
  const affectedIds = affected.map((r) => r.id).toSorted()
  const scope = affectedIds.join(',') || undefined
  const stopOnSave = Boolean(scope && stopScope === scope)
  const agentAvailability = deriveAgentAvailability(runtimePreparation, t)
  const currentLead = editorState?.session.settings.lead.agentId
  const currentAgents = editorState ? resolveConfiguredAgents(editorState.session.settings) : []
  const configuredNextAgents = settings ? resolveConfiguredAgents(settings) : undefined
  const nextAgents =
    configuredNextAgents && probeAgent && !configuredNextAgents.includes(probeAgent)
      ? [...configuredNextAgents, probeAgent]
      : configuredNextAgents
  const leadSwitchBlocked = Boolean(
    editorState &&
    currentLead &&
    settings &&
    settings.lead.agentId !== currentLead &&
    isLeadSwitchBlocked(currentLead, conversation),
  )
  const bridgeLoader =
    typeof window !== 'undefined' &&
    editorState &&
    typeof window.pact?.getSessionSettings === 'function'
      ? (agents: RequestedAgentsInput) =>
          window.pact.getSessionSettings(editorState.session.id, agents)
      : undefined
  const { fetchedCatalogs, sameSource, pairCatalogLoading, refreshCatalogs } =
    useActivePairCatalogs({
      editorState,
      baseCatalogs: editorState?.modelCatalogs,
      requestedAgents: nextAgents,
      agentAvailability,
      enabled: Boolean(editorState && settings),
      loadForAgents: bridgeLoader,
      onFallbackRefresh: onRetry,
    })
  const mergedCatalogs = editorState
    ? resolveMergedSessionModelCatalogs(editorState.modelCatalogs, fetchedCatalogs, sameSource)
    : undefined
  const switchingLeadFromFullAccess = Boolean(
    editorState &&
    currentLead &&
    settings &&
    settings.lead.agentId !== currentLead &&
    !leadSwitchBlocked &&
    editorState.session.settings.lead.permissionMode === 'full' &&
    editorState.effectiveDefaultPermissionMode !== 'full',
  )
  const pairNotice: SessionPairNotice | undefined = isSideChat
    ? {
        tone: 'info',
        text: t('session_settings.notice_side_chat'),
      }
    : leadSwitchBlocked
      ? {
          tone: 'info',
          text: t('session_settings.notice_lead_blocked', {
            agent: agentDisplayName(currentLead!),
          }),
        }
      : switchingLeadFromFullAccess
        ? {
            tone: 'warning',
            text: t('session_settings.notice_full_access_reset', {
              agent: agentDisplayName(currentLead!),
            }),
          }
        : currentAgents.length > 0 &&
            UNAMBIGUOUS_COLLABORATION_STATUSES.has(
              (conversation?.session ?? editorState?.session)?.status ?? 'idle',
            )
          ? {
              tone: 'info',
              text: t('session_settings.notice_workflow_turns'),
            }
          : undefined

  const editingRoleRecord =
    editingRole?.kind === 'edit' && settings
      ? resolveActiveRoles(settings.roles).find((role) => role.id === editingRole.roleId)
      : undefined
  const roleEditorFormId = editorState ? `session-role-editor-${editorState.session.id}` : undefined
  const headerTitle =
    editingRole === null
      ? t('session_settings.panel_title')
      : editingRole.kind === 'edit' && editingRoleRecord
        ? t('session_settings.panel_edit_role', { slug: editingRoleRecord.slug })
        : t('session_settings.panel_add_role')
  const headerSubtitle =
    editingRole === null
      ? t('session_settings.panel_subtitle')
      : t('session_settings.panel_role_subtitle')

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-surface-raised"
      aria-labelledby="session-settings-title"
    >
      <header className="flex shrink-0 items-start justify-between gap-group border-b border-border px-panel py-3.5">
        <div className="min-w-0">
          <h2 id="session-settings-title" className="text-[15px] font-medium tracking-[-0.01em]">
            {headerTitle}
          </h2>
          <p className="mt-0.5 text-caption leading-snug text-secondary">{headerSubtitle}</p>
        </div>
        <button
          className="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-surface-raised text-primary hover:bg-surface-muted"
          type="button"
          aria-label={t('session_settings.panel_close_aria')}
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </header>

      <ScrollArea inset="sheet" className="min-h-0 flex-1 px-panel">
        {loading && !editorState ? (
          <div className="space-y-group py-section" aria-busy="true">
            <div className="h-28 animate-pulse rounded-card bg-surface-muted" />
            <div className="h-40 animate-pulse rounded-card bg-surface-muted" />
          </div>
        ) : null}

        {error ? (
          <div
            className="my-section rounded-card bg-danger-muted p-group text-caption text-danger"
            role="alert"
          >
            <p>{error}</p>
            <button
              className="mt-2 font-medium underline underline-offset-4"
              type="button"
              onClick={onRetry}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : null}

        {editorState && settings && mergedCatalogs ? (
          <>
            <SessionSettingsFields
              idPrefix={`session-${editorState.session.id}`}
              scope="session"
              settings={settings}
              modelCatalogs={mergedCatalogs}
              agentAvailability={agentAvailability}
              pairNotice={pairNotice}
              disabled={saving || isSideChat}
              refreshing={loading || pairCatalogLoading}
              showRefresh={!isSideChat}
              compact
              editingRole={editingRole}
              roleEditorFormId={roleEditorFormId}
              onEditingRoleChange={setEditingRole}
              onProbeAgent={setProbeAgent}
              onChange={setSettings}
              onRefresh={refreshCatalogs}
            />
            {editingRole === null && hasActiveSessionApprovals ? (
              <section
                aria-label={t('session_settings.approvals_heading')}
                data-session-approvals-section
                className="border-t border-border py-4"
              >
                <div className="mb-2.5">
                  <h3 className="text-caption font-medium text-primary">
                    {t('session_settings.approvals_heading')}
                  </h3>
                  <p className="mt-0.5 text-caption text-tertiary">
                    {t('session_settings.approvals_subtitle')}
                  </p>
                </div>
                <ul className="divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
                  {hasDelegationLimitDisabled ? (
                    <li
                      data-session-approval-item="delegation_limit_disabled"
                      className="flex items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-caption font-medium text-primary">
                          {t('session_settings.approvals_limit_title')}
                        </p>
                        <p className="truncate text-caption text-secondary">
                          {t('session_settings.approvals_limit_desc')}
                        </p>
                      </div>
                      {onRevokeDelegationPolicy ? (
                        <button
                          type="button"
                          disabled={sessionRevoking}
                          aria-label={t('session_settings.approvals_limit_reset_aria')}
                          onClick={() =>
                            revokePolicy('limit', { kind: 'delegation_limit_disabled' })
                          }
                          className="pact-pressable h-7 shrink-0 cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                        >
                          {revokingPolicyKey === `${liveSession?.id}:limit`
                            ? t('common.resetting')
                            : t('common.reset')}
                        </button>
                      ) : null}
                    </li>
                  ) : null}
                  {visibleWriteGrants.map((grant) => (
                    <li
                      key={grant.roleId}
                      data-session-approval-item={`write:${grant.slug}`}
                      className="flex items-center justify-between gap-3 px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-caption font-medium text-primary">
                          {t('session_settings.approvals_write_title', { slug: grant.slug })}
                        </p>
                        <p className="truncate text-caption text-secondary">
                          {t('session_settings.approvals_write_desc')}
                        </p>
                      </div>
                      {onRevokeDelegationPolicy ? (
                        <button
                          type="button"
                          disabled={sessionRevoking}
                          aria-label={t('session_settings.approvals_write_reset_aria', {
                            slug: grant.slug,
                          })}
                          onClick={() =>
                            revokePolicy(`write:${grant.roleId}`, {
                              kind: 'write_role_grant',
                              roleId: grant.roleId,
                            })
                          }
                          className="pact-pressable h-7 shrink-0 cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                        >
                          {revokingPolicyKey === `${liveSession?.id}:write:${grant.roleId}`
                            ? t('common.resetting')
                            : t('common.reset')}
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : null}
      </ScrollArea>

      {editorState && settings && !isSideChat ? (
        editingRole !== null ? (
          <footer className="flex shrink-0 items-center justify-between gap-group border-t border-border bg-surface-raised px-panel py-3">
            <button
              className="h-8 rounded-control px-3 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary"
              type="button"
              disabled={saving}
              onClick={() => {
                setEditingRole(null)
                setProbeAgent(undefined)
              }}
            >
              {t('common.cancel')}
            </button>
            <button
              className="primary-action-button"
              type="submit"
              form={roleEditorFormId}
              disabled={saving}
            >
              {t('session_settings.save_role')}
            </button>
          </footer>
        ) : (
          <footer className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-surface-raised px-panel py-3">
            {scope ? (
              <label
                aria-label={t('session_settings.stop_changed_roles')}
                className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-3 py-2.5 transition-colors focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus ${
                  stopOnSave
                    ? 'border-status-warning/35 bg-status-warning-muted/50'
                    : 'border-border bg-surface-muted/70 hover:bg-surface-muted'
                }`}
              >
                <input
                  type="checkbox"
                  aria-describedby="session-settings-stop-scope-note"
                  className="sr-only"
                  checked={stopOnSave}
                  disabled={saving}
                  onChange={(event) =>
                    setStopScope(event.currentTarget.checked ? scope : undefined)
                  }
                />
                <div className="min-w-0 flex-1">
                  <span className="block text-caption font-medium text-primary">
                    {t('session_settings.stop_changed_roles')}
                  </span>
                  <ScrollArea
                    as="p"
                    axis="y"
                    inset="compact"
                    id="session-settings-stop-scope-note"
                    className="mt-0.5 max-h-16"
                    viewportClassName={`break-words text-caption leading-snug ${
                      stopOnSave ? 'text-status-warning-foreground' : 'text-secondary'
                    }`}
                  >
                    {t(
                      stopOnSave ? 'session_settings.stop_scope' : 'session_settings.pending_roles',
                      { roles: affected.map((r) => '@' + r.slug).join(', ') },
                    )}
                  </ScrollArea>
                </div>
                <span
                  aria-hidden="true"
                  className={`inline-flex h-5 w-9 shrink-0 items-center rounded-pill p-0.5 transition-colors ${
                    stopOnSave ? 'bg-status-warning' : 'bg-border-strong'
                  }`}
                >
                  <span
                    className={`size-4 rounded-full bg-white shadow-xs transition-transform ${
                      stopOnSave ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </span>
              </label>
            ) : null}
            <div className="flex items-center justify-between gap-group">
              <span className="text-caption text-tertiary">
                {hasChanges
                  ? t('session_settings.unsaved_changes')
                  : t('session_settings.up_to_date')}
              </span>
              <button
                className="primary-action-button"
                type="button"
                disabled={
                  saving || loading || pairCatalogLoading || !hasChanges || leadSwitchBlocked
                }
                data-busy={saving}
                aria-busy={saving}
                onClick={() => (stopOnSave ? onSave(settings, affectedIds) : onSave(settings))}
              >
                {saving ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
                {saving
                  ? t('session_settings.saving_short')
                  : stopOnSave
                    ? t('session_settings.save_and_stop')
                    : t('session_settings.save_changes')}
              </button>
            </div>
          </footer>
        )
      ) : null}
    </section>
  )
}
