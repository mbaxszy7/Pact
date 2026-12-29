import { ChevronLeft, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import {
  agentDisplayName,
  LEAD_ROLE_ID,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  pinnedSkillsSetEqual,
  resolveActiveRoles,
  resolveConfiguredAgents,
  type CollaborationSession,
  type DefaultSessionSettings,
  type LeadSwitchBlockReason,
  type RequestedAgentsInput,
  type RevokeDelegationPolicyInput,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionPermissionMode,
  type SessionSettings,
  type SessionSettingsEditorState,
} from '@pact/contracts'

import type { ConversationViewProjection } from '../../conversation/conversation-window'

import { useWorkspaceHostKey } from '../../../app/remote-host-scope'
import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import {
  LeadInstructionsWritePreviewToggle,
  type LeadInstructionsViewMode,
} from './LeadInstructionsMarkdownField'
import {
  deriveAgentAvailability,
  formatLeadInstructionsKiB,
  isLeadInstructionsWithinBudget,
  LEAD_INSTRUCTIONS_WARN_BYTES,
  normalizeSessionSettingsForSave,
  resolveMergedSessionModelCatalogs,
  SessionSettingsFields,
  sessionSettingsEqual,
  useActivePairCatalogs,
  utf8LeadInstructionsBytes,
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

const CONVERSATION_AUTHORITATIVE_SWITCH_BLOCKS: ReadonlySet<LeadSwitchBlockReason> = new Set([
  'active_lead_run',
  'active_collaboration_workflow',
  'active_native_rebuild',
])

function resolveLiveLeadSwitchBlockReason(
  retiredLeadAgent: RuntimeAgentId,
  conversation?: ConversationViewProjection,
): LeadSwitchBlockReason | null {
  if (!conversation) return null

  const hasActiveRun = conversation.runs.some(
    (run) =>
      !run.forkSourceRunId &&
      run.controlDisposition !== 'abandoned' &&
      ['starting', 'running', 'recovering'].includes(run.status),
  )
  if (hasActiveRun) return 'active_lead_run'

  if (conversation.forkOperation?.ready === false) return 'active_native_rebuild'
  if (conversation.queue?.input) return 'queued_lead_work'
  if (
    conversation.collaborationTask &&
    conversation.collaborationTask.status !== 'complete' &&
    !conversation.collaborationTask.ending
  ) {
    return 'active_collaboration_workflow'
  }

  if (
    (conversation.rebuildOperations ?? []).some(
      (entry) =>
        (entry.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        entry.agentId === retiredLeadAgent &&
        ACTIVE_REBUILD_STAGES.has(entry.operation.stage),
    ) ||
    conversation.rebuildInputRecovery?.agentId === retiredLeadAgent
  ) {
    return 'active_native_rebuild'
  }

  const hasPendingLeadEffects = conversation.runs.some(
    (run) =>
      !run.forkSourceRunId &&
      (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
      run.agentId === retiredLeadAgent &&
      run.nativeEffectsState === 'pending',
  )
  if (hasPendingLeadEffects) return 'pending_permission_or_recovery'

  if (
    (conversation.pendingNativeInteractions ?? []).some(
      (entry) =>
        (entry.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && entry.agentId === retiredLeadAgent,
    )
  ) {
    return 'pending_permission_or_recovery'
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
    return 'pending_permission_or_recovery'
  }

  return null
}

function hasAmbiguousLeadRecoveryEvidence(
  retiredLeadAgent: RuntimeAgentId,
  conversation?: ConversationViewProjection,
): boolean {
  if (!conversation) return false
  return (
    conversation.runs.some(
      (run) =>
        !run.forkSourceRunId &&
        (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        run.agentId === retiredLeadAgent &&
        (run.nativeEffectsState === 'unknown' ||
          (run.controlDisposition !== 'abandoned' &&
            (run.dispatchPhase === 'possibly_sent' ||
              (run.dispatchPhase === 'accepted' && !run.nativeOutcome)))),
    ) ||
    conversation.nativeContexts.some(
      (ctx) =>
        (ctx.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        ctx.agentId === retiredLeadAgent &&
        ctx.continuationState === 'recovery_required' &&
        ctx.recoveryAction !== 'rebuild',
    )
  )
}

function roleDefinitionEqual(
  left: SessionSettings['roles'][number],
  right: SessionSettings['roles'][number],
): boolean {
  const leftScope = left.writeScope ?? []
  const rightScope = right.writeScope ?? []
  return (
    left.slug === right.slug &&
    left.displayName === right.displayName &&
    left.specialty === right.specialty &&
    left.capability === right.capability &&
    left.agentId === right.agentId &&
    left.model === right.model &&
    left.effort === right.effort &&
    (left.speed ?? 'native') === (right.speed ?? 'native') &&
    left.instructions === right.instructions &&
    (left.retiredAt ?? null) === (right.retiredAt ?? null) &&
    leftScope.length === rightScope.length &&
    leftScope.every((entry, idx) => entry === rightScope[idx]) &&
    pinnedSkillsSetEqual(left.pinnedSkills, right.pinnedSkills)
  )
}

function reconcileSessionRoles(
  prevRoles: SessionSettings['roles'],
  draftRoles: SessionSettings['roles'],
  nextRoles: SessionSettings['roles'],
): SessionSettings['roles'] {
  const prevById = new Map(prevRoles.map((role) => [role.id, role]))
  const draftById = new Map(draftRoles.map((role) => [role.id, role]))
  const merged: SessionSettings['roles'][number][] = nextRoles.map((nextRole) => {
    const prevRole = prevById.get(nextRole.id)
    const draftRole = draftById.get(nextRole.id)
    if (
      prevRole &&
      draftRole &&
      !roleDefinitionEqual(draftRole, prevRole) &&
      roleDefinitionEqual(nextRole, prevRole)
    ) {
      return { ...draftRole, definitionRevision: nextRole.definitionRevision }
    }
    return nextRole
  })
  const activeIds = new Set(nextRoles.map((role) => role.id))
  const activeSlugs = new Set(nextRoles.filter((role) => !role.retiredAt).map((role) => role.slug))
  for (const draftRole of draftRoles) {
    if (
      !prevById.has(draftRole.id) &&
      !activeIds.has(draftRole.id) &&
      !draftRole.retiredAt &&
      !activeSlugs.has(draftRole.slug)
    ) {
      merged.push(draftRole)
    }
  }
  return merged.map((role, index) => Object.assign({}, role, { position: index }))
}

interface LeadAgentDraft {
  baselineModel: string | null
  baselineEffort: string | null
  model: string | null
  effort: string | null
}

function reconcileLeadDraft(
  draft: LeadAgentDraft | undefined,
  prevLead: SessionSettings['lead'],
  nextLead: SessionSettings['lead'],
): LeadAgentDraft {
  const baselineModel = draft ? draft.baselineModel : prevLead.model
  const baselineEffort = draft ? draft.baselineEffort : prevLead.effort
  const currentModel = draft ? draft.model : prevLead.model
  const currentEffort = draft ? draft.effort : prevLead.effort
  const modelUnchanged = currentModel === baselineModel
  const effortUnchanged = currentEffort === baselineEffort
  const incomingModelChanged = nextLead.model !== prevLead.model
  const mergedModel = modelUnchanged ? nextLead.model : currentModel
  const mergedEffort =
    mergedModel === null
      ? null
      : modelUnchanged && (incomingModelChanged || effortUnchanged)
        ? nextLead.effort
        : currentEffort
  return {
    baselineModel: nextLead.model,
    baselineEffort: nextLead.effort,
    model: mergedModel,
    effort: mergedEffort,
  }
}

function leadSwitchBlockedMessage(
  reason: LeadSwitchBlockReason,
  agent: string,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (reason) {
    case 'active_lead_run':
      return t('session_settings.lead_switch_blocked.active_lead_run', { agent })
    case 'queued_lead_work':
      return t('session_settings.lead_switch_blocked.queued_lead_work', { agent })
    case 'pending_permission_or_recovery':
      return t('session_settings.lead_switch_blocked.pending_permission_or_recovery', { agent })
    case 'active_native_rebuild':
      return t('session_settings.lead_switch_blocked.active_native_rebuild', { agent })
    case 'active_collaboration_workflow':
      return t('session_settings.lead_switch_blocked.active_collaboration_workflow', { agent })
    default:
      return t('session_settings.notice_lead_blocked', { agent })
  }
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
  const hostKey = useWorkspaceHostKey()
  const [settings, setSettings] = useState<SessionSettings | undefined>(
    editorState?.session.settings,
  )
  const [leadDraftsByAgent, setLeadDraftsByAgent] = useState<
    Partial<Record<RuntimeAgentId, LeadAgentDraft>>
  >(() =>
    editorState
      ? {
          [editorState.session.settings.lead.agentId]: {
            baselineModel: editorState.session.settings.lead.model,
            baselineEffort: editorState.session.settings.lead.effort,
            model: editorState.session.settings.lead.model,
            effort: editorState.session.settings.lead.effort,
          },
        }
      : {},
  )
  const [stopScope, setStopScope] = useState<string>()
  const [editingRole, setEditingRole] = useState<EditingRoleTarget>(null)
  const [editingLeadInstructions, setEditingLeadInstructions] = useState(false)
  const [leadInstructionsMode, setLeadInstructionsMode] =
    useState<LeadInstructionsViewMode>('write')
  const [probeAgent, setProbeAgent] = useState<RuntimeAgentId | undefined>()
  const [revokingPolicyKey, setRevokingPolicyKey] = useState<string | null>(null)
  const [recheckedSwitchBlock, setRecheckedSwitchBlock] = useState<
    | {
        sourceKey: string
        sequenceKey: string
        reason: LeadSwitchBlockReason | null
      }
    | undefined
  >()
  const [syncedSession, setSyncedSession] = useState<
    | {
        id: string
        settingsRevision: number
        settings: SessionSettings
      }
    | undefined
  >(() =>
    editorState
      ? {
          id: editorState.session.id,
          settingsRevision: editorState.session.settingsRevision,
          settings: editorState.session.settings,
        }
      : undefined,
  )
  if (
    editorState &&
    (!syncedSession ||
      syncedSession.id !== editorState.session.id ||
      syncedSession.settingsRevision !== editorState.session.settingsRevision)
  ) {
    const incoming = editorState.session
    if (!syncedSession || syncedSession.id !== incoming.id) {
      setSettings(incoming.settings)
      setLeadDraftsByAgent({
        [incoming.settings.lead.agentId]: {
          baselineModel: incoming.settings.lead.model,
          baselineEffort: incoming.settings.lead.effort,
          model: incoming.settings.lead.model,
          effort: incoming.settings.lead.effort,
        },
      })
      setEditingRole(null)
      setEditingLeadInstructions(false)
      setLeadInstructionsMode('write')
      setStopScope(undefined)
      setProbeAgent(undefined)
    } else {
      const prev = syncedSession.settings
      const next = incoming.settings
      const isNarrowLeadUpdate = sessionSettingsEqual(
        { ...prev, lead: { ...prev.lead, model: null, effort: null } },
        { ...next, lead: { ...next.lead, model: null, effort: null } },
      )
      if (!settings || sessionSettingsEqual(settings, next)) {
        setSettings(next)
        setLeadDraftsByAgent({
          [next.lead.agentId]: {
            baselineModel: next.lead.model,
            baselineEffort: next.lead.effort,
            model: next.lead.model,
            effort: next.lead.effort,
          },
        })
      } else if (!isNarrowLeadUpdate) {
        const activeAgent = settings.lead.agentId
        const samePersistedLeadAgent = prev.lead.agentId === next.lead.agentId
        const existingDraftForNextLead: LeadAgentDraft | undefined =
          activeAgent === next.lead.agentId
            ? {
                baselineModel: leadDraftsByAgent[activeAgent]?.baselineModel ?? prev.lead.model,
                baselineEffort: leadDraftsByAgent[activeAgent]?.baselineEffort ?? prev.lead.effort,
                model: settings.lead.model,
                effort: settings.lead.effort,
              }
            : leadDraftsByAgent[next.lead.agentId]
        const reconciledNextLead = samePersistedLeadAgent
          ? reconcileLeadDraft(existingDraftForNextLead, prev.lead, next.lead)
          : {
              baselineModel: next.lead.model,
              baselineEffort: next.lead.effort,
              model: next.lead.model,
              effort: next.lead.effort,
            }
        setLeadDraftsByAgent({
          ...leadDraftsByAgent,
          [next.lead.agentId]: reconciledNextLead,
        })
        const preserveUnsavedLeadInstructions =
          (settings.lead.instructions ?? '') !== (prev.lead.instructions ?? '') &&
          (prev.lead.instructions ?? '') === (next.lead.instructions ?? '')
        const preserveUnsavedLeadPinnedSkills =
          !pinnedSkillsSetEqual(settings.lead.pinnedSkills, prev.lead.pinnedSkills) &&
          pinnedSkillsSetEqual(prev.lead.pinnedSkills, next.lead.pinnedSkills)
        const nextLeadState =
          samePersistedLeadAgent && activeAgent !== prev.lead.agentId
            ? settings.lead
            : {
                ...next.lead,
                model: reconciledNextLead.model,
                effort: reconciledNextLead.effort,
                ...(preserveUnsavedLeadInstructions
                  ? { instructions: settings.lead.instructions }
                  : {}),
                ...(preserveUnsavedLeadPinnedSkills
                  ? { pinnedSkills: settings.lead.pinnedSkills }
                  : {}),
              }
        setSettings({
          ...next,
          lead: nextLeadState,
          roles: reconcileSessionRoles(prev.roles, settings.roles, next.roles),
        })
        if (editingRole?.kind === 'edit') {
          const updatedTarget = next.roles.find((role) => role.id === editingRole.roleId)
          if (!updatedTarget || updatedTarget.retiredAt) {
            setEditingRole(null)
          }
        }
      } else {
        const activeAgent = settings.lead.agentId
        const existingDraftForNextLead: LeadAgentDraft | undefined =
          activeAgent === next.lead.agentId
            ? {
                baselineModel: leadDraftsByAgent[activeAgent]?.baselineModel ?? prev.lead.model,
                baselineEffort: leadDraftsByAgent[activeAgent]?.baselineEffort ?? prev.lead.effort,
                model: settings.lead.model,
                effort: settings.lead.effort,
              }
            : leadDraftsByAgent[next.lead.agentId]
        const reconciledNextLead = reconcileLeadDraft(
          existingDraftForNextLead,
          prev.lead,
          next.lead,
        )
        setLeadDraftsByAgent({
          ...leadDraftsByAgent,
          [next.lead.agentId]: reconciledNextLead,
        })
        if (activeAgent === prev.lead.agentId) {
          setSettings({
            ...settings,
            lead: {
              ...settings.lead,
              model: reconciledNextLead.model,
              effort: reconciledNextLead.effort,
              speed: next.lead.speed,
              permissionMode: next.lead.permissionMode,
            },
          })
        }
      }
    }
    setSyncedSession({
      id: incoming.id,
      settingsRevision: incoming.settingsRevision,
      settings: incoming.settings,
    })
  }
  const handleSelectLeadAgent = (nextLead: RuntimeAgentId): void => {
    if (!settings || nextLead === settings.lead.agentId) return
    const currentAgent = settings.lead.agentId
    const savedLead = editorState?.session.settings.lead
    const currentBaselineModel =
      leadDraftsByAgent[currentAgent]?.baselineModel ??
      (savedLead?.agentId === currentAgent ? savedLead.model : null)
    const currentBaselineEffort =
      leadDraftsByAgent[currentAgent]?.baselineEffort ??
      (savedLead?.agentId === currentAgent ? savedLead.effort : null)
    const nextDrafts: Partial<Record<RuntimeAgentId, LeadAgentDraft>> = {
      ...leadDraftsByAgent,
      [currentAgent]: {
        baselineModel: currentBaselineModel,
        baselineEffort: currentBaselineEffort,
        model: settings.lead.model,
        effort: settings.lead.effort,
      },
    }
    const restored =
      nextDrafts[nextLead] ??
      (savedLead?.agentId === nextLead
        ? {
            baselineModel: savedLead.model,
            baselineEffort: savedLead.effort,
            model: savedLead.model,
            effort: savedLead.effort,
          }
        : undefined)
    setLeadDraftsByAgent(nextDrafts)
    setSettings({
      ...settings,
      lead: {
        ...settings.lead,
        agentId: nextLead,
        model: restored?.model ?? null,
        effort: restored?.effort ?? null,
        speed: 'native',
      },
    })
  }
  const handleSettingsChange = (nextSettings: SessionSettings): void => {
    setSettings(nextSettings)
    const savedLead = editorState?.session.settings.lead
    const agent = nextSettings.lead.agentId
    setLeadDraftsByAgent((current) => ({
      ...current,
      [agent]: {
        baselineModel:
          current[agent]?.baselineModel ?? (savedLead?.agentId === agent ? savedLead.model : null),
        baselineEffort:
          current[agent]?.baselineEffort ??
          (savedLead?.agentId === agent ? savedLead.effort : null),
        model: nextSettings.lead.model,
        effort: nextSettings.lead.effort,
      },
    }))
  }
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
        old.instructions !== next.instructions ||
        !pinnedSkillsSetEqual(old.pinnedSkills, next.pinnedSkills))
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
  const editorSessionId = editorState?.session.id
  const snapshotBlockReason = editorState?.leadSwitchBlockReason ?? null
  const switchBlockSourceKey = editorState
    ? `${editorState.session.id}:${editorState.session.settingsRevision}:${snapshotBlockReason ?? ''}`
    : ''
  const conversationMatchesSession = Boolean(
    editorSessionId && conversation && conversation.sessionId === editorSessionId,
  )
  const liveLeadSwitchBlockReason: LeadSwitchBlockReason | null =
    editorState && currentLead && !isSideChat
      ? resolveLiveLeadSwitchBlockReason(currentLead, conversation)
      : null
  const ambiguousLeadRecovery = Boolean(
    editorState &&
    currentLead &&
    !isSideChat &&
    conversationMatchesSession &&
    hasAmbiguousLeadRecoveryEvidence(currentLead, conversation),
  )
  const leadBindingKey = conversation?.nativeContexts
    .filter((ctx) => (ctx.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && ctx.agentId === currentLead)
    .map((ctx) => `${ctx.bindingGeneration ?? ''}:${ctx.continuationState ?? ''}`)
    .join(',')
  const observationSequence = conversation?.observation.sequence
  const sequenceKey = `${observationSequence ?? 'none'}:${leadBindingKey ?? ''}`
  const effectiveSnapshotBlockReason: LeadSwitchBlockReason | null =
    recheckedSwitchBlock?.sourceKey === switchBlockSourceKey &&
    recheckedSwitchBlock.sequenceKey === sequenceKey
      ? recheckedSwitchBlock.reason
      : snapshotBlockReason === null
        ? null
        : conversationMatchesSession &&
            CONVERSATION_AUTHORITATIVE_SWITCH_BLOCKS.has(snapshotBlockReason)
          ? null
          : snapshotBlockReason
  const activeLeadSwitchBlockReason: LeadSwitchBlockReason | null =
    editorState && currentLead && !isSideChat
      ? (liveLeadSwitchBlockReason ?? effectiveSnapshotBlockReason)
      : null
  const shouldRecheckSwitchBlock = Boolean(
    editorSessionId &&
    !isSideChat &&
    currentLead &&
    conversationMatchesSession &&
    liveLeadSwitchBlockReason === null &&
    (snapshotBlockReason !== null || ambiguousLeadRecovery) &&
    typeof window !== 'undefined' &&
    typeof window.pact?.getSessionSettings === 'function',
  )
  const alreadyRecheckedCurrentObservation =
    recheckedSwitchBlock?.sourceKey === switchBlockSourceKey &&
    recheckedSwitchBlock.sequenceKey === sequenceKey
  const lastBlockRecheckKeyRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (
      !shouldRecheckSwitchBlock ||
      alreadyRecheckedCurrentObservation ||
      !editorSessionId ||
      !currentLead
    ) {
      return undefined
    }
    const attemptKey = `${switchBlockSourceKey}:${sequenceKey}`
    if (lastBlockRecheckKeyRef.current === attemptKey) return undefined
    lastBlockRecheckKeyRef.current = attemptKey
    let cancelled = false
    void window.pact
      .getSessionSettings(editorSessionId, [currentLead])
      .then((result) => {
        if (cancelled || !result.ok) return undefined
        setRecheckedSwitchBlock({
          sourceKey: switchBlockSourceKey,
          sequenceKey,
          reason: result.value.leadSwitchBlockReason ?? null,
        })
        return undefined
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [
    alreadyRecheckedCurrentObservation,
    currentLead,
    editorSessionId,
    sequenceKey,
    shouldRecheckSwitchBlock,
    switchBlockSourceKey,
  ])
  const leadSwitchBlocked = Boolean(
    editorState &&
    currentLead &&
    settings &&
    settings.lead.agentId !== currentLead &&
    activeLeadSwitchBlockReason !== null,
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
  const switchingLeadCli = Boolean(
    editorState && currentLead && settings && settings.lead.agentId !== currentLead,
  )
  const switchingLeadFromFullAccess =
    switchingLeadCli &&
    !leadSwitchBlocked &&
    editorState?.session.settings.lead.permissionMode === 'full' &&
    editorState.effectiveDefaultPermissionMode !== 'full'
  const pairNotice: SessionPairNotice | undefined = isSideChat
    ? {
        tone: 'info',
        text: t('session_settings.notice_side_chat'),
      }
    : activeLeadSwitchBlockReason !== null && currentLead
      ? {
          tone: 'info',
          text: leadSwitchBlockedMessage(
            activeLeadSwitchBlockReason,
            agentDisplayName(currentLead),
            t,
          ),
        }
      : switchingLeadFromFullAccess && currentLead
        ? {
            tone: 'warning',
            text: t('session_settings.notice_full_access_reset', {
              agent: agentDisplayName(currentLead),
            }),
          }
        : switchingLeadCli
          ? {
              tone: 'info',
              text: t('session_settings.notice_lead_cli_carryover'),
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
  const leadInstructionsText = settings?.lead.instructions ?? ''
  const leadInstructionsHasContent = leadInstructionsText.trim().length > 0
  const effectiveLeadInstructionsMode: LeadInstructionsViewMode = leadInstructionsHasContent
    ? leadInstructionsMode
    : 'write'
  const leadInstructionsBytes = utf8LeadInstructionsBytes(leadInstructionsText)
  const leadInstructionsWithinBudget = settings ? isLeadInstructionsWithinBudget(settings) : true
  const leadInstructionsOverLimit = leadInstructionsBytes > MAX_ROLE_INSTRUCTIONS_BYTES
  const leadInstructionsNearLimit =
    !leadInstructionsOverLimit && leadInstructionsBytes >= LEAD_INSTRUCTIONS_WARN_BYTES
  const headerTitle = editingLeadInstructions
    ? t('session_settings.lead_instructions_panel_title')
    : editingRole === null
      ? t('session_settings.panel_title')
      : editingRole.kind === 'edit' && editingRoleRecord
        ? t('session_settings.panel_edit_role', { slug: editingRoleRecord.slug })
        : t('session_settings.panel_add_role')
  const headerSubtitle = editingLeadInstructions
    ? isSideChat
      ? t('session_settings.lead_instructions_hint_readonly')
      : t('session_settings.lead_instructions_panel_subtitle')
    : editingRole === null
      ? t('session_settings.panel_subtitle')
      : t('session_settings.panel_role_subtitle')

  return (
    <section
      className="flex h-full min-h-0 flex-col rounded-[inherit] bg-surface-raised"
      aria-labelledby="session-settings-title"
    >
      <header className="flex shrink-0 items-start justify-between gap-group border-b border-border px-panel py-3.5 max-[699px]:px-4">
        <div className="flex min-w-0 items-start gap-2">
          {editingLeadInstructions ? (
            <button
              className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-control text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              type="button"
              aria-label={t('session_settings.lead_instructions_back_aria')}
              onClick={() => setEditingLeadInstructions(false)}
            >
              <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.8} />
            </button>
          ) : null}
          <div className="min-w-0">
            <h2 id="session-settings-title" className="text-[15px] font-medium tracking-[-0.01em]">
              {headerTitle}
            </h2>
            <p className="mt-0.5 text-caption leading-snug text-secondary">{headerSubtitle}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {editingLeadInstructions && !isSideChat && settings ? (
            <LeadInstructionsWritePreviewToggle
              mode={effectiveLeadInstructionsMode}
              canPreview={leadInstructionsHasContent}
              disabled={saving}
              onChange={setLeadInstructionsMode}
            />
          ) : null}
          <button
            className="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-surface-raised text-primary hover:bg-surface-muted"
            type="button"
            aria-label={t('session_settings.panel_close_aria')}
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      <ScrollArea
        inset="sheet"
        className="min-h-0 flex-1 px-panel max-[699px]:px-4"
        viewportClassName={editingLeadInstructions ? 'flex h-full flex-col' : undefined}
      >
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
              skillOwner={{ sessionId: editorState.session.id, targetHostKey: hostKey }}
              pairNotice={pairNotice}
              disabled={saving || isSideChat}
              lockedReadOnly={isSideChat}
              leadCliDisabled={activeLeadSwitchBlockReason !== null && !switchingLeadCli}
              refreshing={loading || pairCatalogLoading}
              showRefresh={!isSideChat}
              compact
              editingRole={editingRole}
              editingLeadInstructions={editingLeadInstructions}
              leadInstructionsMode={effectiveLeadInstructionsMode}
              roleEditorFormId={roleEditorFormId}
              onEditingRoleChange={(target) => {
                if (target !== null) setEditingLeadInstructions(false)
                setEditingRole(target)
              }}
              onEditingLeadInstructionsChange={(open) => {
                if (open) setEditingRole(null)
                setEditingLeadInstructions(open)
              }}
              onLeadInstructionsModeChange={setLeadInstructionsMode}
              onProbeAgent={setProbeAgent}
              onSelectLeadAgent={handleSelectLeadAgent}
              onChange={handleSettingsChange}
              onRefresh={refreshCatalogs}
            />
            {editingRole === null && !editingLeadInstructions && hasActiveSessionApprovals ? (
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

      {editorState && settings && editingLeadInstructions ? (
        <footer className="flex shrink-0 items-center justify-between gap-group border-t border-border bg-surface-raised px-panel py-3 max-[699px]:px-4">
          <div className="flex items-center gap-3">
            {!isSideChat && leadInstructionsText.length > 0 ? (
              <button
                className="text-caption font-medium text-secondary hover:text-primary hover:underline disabled:opacity-45"
                type="button"
                disabled={saving}
                onClick={() => {
                  setLeadInstructionsMode('write')
                  handleSettingsChange({
                    ...settings,
                    lead: { ...settings.lead, instructions: '' },
                  })
                }}
              >
                {t('session_settings.lead_instructions_clear')}
              </button>
            ) : null}
            <span
              data-pact-lead-instructions-subview-meter
              className={`font-mono text-caption tabular-nums ${
                leadInstructionsOverLimit
                  ? 'font-semibold text-danger'
                  : leadInstructionsNearLimit
                    ? 'font-medium text-status-warning-foreground'
                    : 'text-tertiary'
              }`}
            >
              {t('session_settings.lead_instructions_meter', {
                used: formatLeadInstructionsKiB(leadInstructionsBytes),
              })}
            </span>
          </div>
          <button
            className="primary-action-button"
            type="button"
            onClick={() => setEditingLeadInstructions(false)}
          >
            {t('session_settings.lead_instructions_done')}
          </button>
        </footer>
      ) : editorState && settings && !isSideChat ? (
        editingRole !== null ? (
          <footer className="flex shrink-0 items-center justify-between gap-group border-t border-border bg-surface-raised px-panel py-3 max-[699px]:px-4">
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
          <footer className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-surface-raised px-panel py-3 max-[699px]:px-4">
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
                  saving ||
                  loading ||
                  pairCatalogLoading ||
                  !hasChanges ||
                  leadSwitchBlocked ||
                  !leadInstructionsWithinBudget
                }
                data-busy={saving}
                aria-busy={saving}
                onClick={() => {
                  const normalized = normalizeSessionSettingsForSave(settings)
                  if (stopOnSave) {
                    onSave(normalized, affectedIds)
                  } else {
                    onSave(normalized)
                  }
                }}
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
