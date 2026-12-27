import { and, eq, sql } from 'drizzle-orm'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  COLLABORATION_PROTOCOL,
  defaultLeadPermissionMode,
  isConfirmedUnstartedRunFields,
  LEAD_ROLE_ID,
  sessionLeadModelSaveInputSchema,
  sessionSettingsSavePayloadSchema,
  type CollaborationSession,
  type LeadSwitchBlockReason,
  type SessionCatalogChange,
  type SessionLeadModelSaveInput,
  type SessionPermissionSaveInput,
  type SessionSettings,
  type SessionSettingsSavePayload,
  type SessionSpeedSaveInput,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import { readEffectiveDefaultPermissionModeTx } from '../default-session-settings-repository.js'
import {
  isPersistentTurnNotSupersededSql,
  refreshNativeSessionMetadata,
} from '../native-presence-metadata.js'
import { readPinnedSkills, pinnedSkillsJson } from '../pinned-skills.js'
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationInputBatches,
  conversationMessages,
  conversationQueueOperations,
  nativeAgentContexts,
  nativeRebuildOperations,
  sessionCatalogRevisions,
  sessionForkOperations,
  sessionSettingsRevisions,
  sessions,
} from '../schema/index.js'
import { isRetiredAgentRecoverySettled } from '../session-issues.js'
import {
  applySessionRoleReconciliationTx,
  planSessionRoleReconciliation,
  resetRoleNativeContextForCliSwitch,
} from './session-role-queries.js'

type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]
type SettingsRevisionValues = typeof sessionSettingsRevisions.$inferInsert

export class SessionSettingsConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionSettingsConflictError'
  }
}

export interface SessionSettingsHost {
  readonly database: PactDrizzleDatabase
  readonly find: (sessionId: string) => CollaborationSession | undefined
  readonly change: (sessionId: string) => SessionCatalogChange
}

export function buildSessionSettingsRevisionValues(
  sessionId: string,
  revision: number,
  settings: Pick<SessionSettings, 'lead'>,
  createdAt: string,
): SettingsRevisionValues {
  return {
    sessionId,
    revision,
    leadAgentId: settings.lead.agentId,
    leadModel: settings.lead.model,
    leadEffort: settings.lead.effort,
    leadSpeed: settings.lead.speed ?? 'native',
    leadCapability: settings.lead.capability ?? 'write',
    leadInstructions: (settings.lead.instructions ?? '').trim(),
    pinnedSkillsJson: pinnedSkillsJson(settings.lead.pinnedSkills),
    leadPermissionMode:
      settings.lead.permissionMode ?? defaultLeadPermissionMode(settings.lead.agentId),
    runningMessagePolicy: 'next_round',
    createdAt,
  }
}

interface SessionSettingsChangePlan {
  readonly leadAgentChanged: boolean
  readonly leadCapabilityChanged: boolean
  readonly gatedRoleIds: readonly string[]
  readonly protectedReviewerRoleIds: readonly string[]
  readonly topologyChanged: boolean
}

function activeTaskQuery(sessionId: string) {
  return sql`
    SELECT state_json AS stateJson FROM ${collaborationTasks} INDEXED BY collaboration_tasks_active_session
    WHERE ${collaborationTasks.sessionId} = ${sessionId}
      AND ${collaborationTasks.active} = 1
    LIMIT 1
  `
}

function activeOrUnsettledRoleRunQuery(sessionId: string, roleId: string) {
  return sql`
    SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
    WHERE ${agentRuns.sessionId} = ${sessionId}
      AND ${agentRuns.forkSourceRunId} IS NULL
      AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
        OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
        OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
      AND ${agentRuns.roleId} = ${roleId}
      AND (
        (${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
        OR ${agentRuns.nativeEffectsState} = 'pending'
        OR (
          ${agentRuns.controlDisposition} <> 'abandoned'
          AND (
            ${agentRuns.nativeEffectsState} = 'unknown'
            OR (
              ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')
              AND ${agentRuns.nativeOutcome} IS NULL
            )
          )
          AND (
            ${agentRuns.rolePersistence} <> 'persistent'
            OR (
              NOT EXISTS (
                SELECT 1 FROM ${nativeAgentContexts} AS c
                WHERE c.session_id = ${agentRuns.sessionId}
                  AND c.role_id = ${agentRuns.roleId}
                  AND c.binding_generation > ${agentRuns.bindingGeneration}
              )
              AND ${isPersistentTurnNotSupersededSql()}
            )
          )
        )
      )
    LIMIT 1
  `
}

export function buildReplacementGateQueries(
  sessionId: string,
  retiredRoleIds: readonly string[],
  carriedInputId?: string,
) {
  return {
    activeRun: sql`
      SELECT id FROM ${agentRuns} INDEXED BY agent_runs_active_per_session_idx
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND ${agentRuns.status} IN ('starting', 'running', 'recovering')
      LIMIT 1
    `,
    unreadyFork: sql`
      SELECT id FROM ${sessionForkOperations}
      WHERE ${sessionForkOperations.sessionId} = ${sessionId}
        AND ${sessionForkOperations.ready} = 0
      LIMIT 1
    `,
    queuedInput: sql`
      SELECT id FROM ${collaborationInputs} INDEXED BY collaboration_inputs_pending_session
      WHERE ${collaborationInputs.sessionId} = ${sessionId}
        AND ${collaborationInputs.state} IN ('accepted', 'blocked')
        ${carriedInputId ? sql`AND ${collaborationInputs.id} <> ${carriedInputId}` : sql``}
      LIMIT 1
    `,
    pendingSteer: sql`
      SELECT id FROM ${conversationQueueOperations} INDEXED BY conversation_queue_operations_kind_state_idx
      WHERE ${conversationQueueOperations.sessionId} = ${sessionId}
        AND ${conversationQueueOperations.kind} = 'steer'
        AND ${conversationQueueOperations.state} IN ('prepared', 'possibly_sent', 'unknown')
        AND (${conversationQueueOperations.state} <> 'unknown' OR NOT EXISTS (
          SELECT 1 FROM conversation_queue_operations released INDEXED BY conversation_queue_operations_input_kind_idx
          WHERE released.input_id = ${conversationQueueOperations.inputId}
            AND released.kind = 'remove' AND released.state = 'complete'
            AND released.session_id = ${conversationQueueOperations.sessionId}
            AND released.target_run_id = ${conversationQueueOperations.targetRunId}
        ))
      LIMIT 1
    `,
    pendingRoute: sql`
      SELECT id FROM ${conversationMessages} INDEXED BY conversation_messages_pending_route_idx
      WHERE ${conversationMessages.routePendingAgentId} IN ('claude', 'codex', 'agy')
        AND ${conversationMessages.sessionId} = ${sessionId}
        AND ${conversationMessages.routePendingAgentId} IS NOT NULL
      LIMIT 1
    `,
    pendingPreparedBatch: sql`
      SELECT id FROM ${conversationInputBatches} INDEXED BY conversation_input_batches_preparing_session_idx
      WHERE ${conversationInputBatches.sessionId} = ${sessionId}
        AND ${conversationInputBatches.dispatchState} = 'prepared'
        ${carriedInputId ? sql`AND ${conversationInputBatches.clientMessageId} <> ${carriedInputId}` : sql``}
      LIMIT 1
    `,
    pendingPausedBatch: sql`
      SELECT id FROM ${conversationInputBatches} INDEXED BY conversation_input_batches_paused_session_idx
      WHERE ${conversationInputBatches.sessionId} = ${sessionId}
        AND ${conversationInputBatches.dispatchState} = 'paused'
      LIMIT 1
    `,
    activeTask: activeTaskQuery(sessionId),
    retired: retiredRoleIds.map((retiredRoleId) => ({
      retiredRoleId,
      unsettledRun: activeOrUnsettledRoleRunQuery(sessionId, retiredRoleId),
      pendingRebuildStage: sql`
        SELECT id FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_one_pending_idx
        WHERE ${nativeRebuildOperations.sessionId} = ${sessionId}
          AND ${nativeRebuildOperations.roleId} = ${retiredRoleId}
          AND ${nativeRebuildOperations.stage} IN ('preparing', 'creating', 'seeding', 'unconfirmed')
        LIMIT 1
      `,
      pendingRebuildWork: sql`
        SELECT id FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx
        WHERE ${nativeRebuildOperations.sessionId} = ${sessionId}
          AND ${nativeRebuildOperations.roleId} = ${retiredRoleId}
          AND ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown')
          AND (${nativeRebuildOperations.nativeWorkState} = 'pending' OR ${nativeRebuildOperations.stage} <> 'superseded')
        LIMIT 1
      `,
      context: sql`
        SELECT
          continuation_state AS continuationState,
          recovery_action AS recoveryAction,
          recovery_failure_kind AS recoveryFailureKind,
          permission_requests_json AS permissionRequestsJson,
          latest.status, latest.failure_kind AS failureKind, latest.dispatch_phase AS dispatchPhase,
          latest.native_turn_id AS nativeTurnId, latest.native_outcome AS nativeOutcome,
          latest.native_effects_state AS nativeEffectsState, latest.native_effects_reason AS nativeEffectsReason
        FROM ${nativeAgentContexts}
        LEFT JOIN agent_runs latest ON latest.rowid = (
          SELECT r.rowid FROM agent_runs r INDEXED BY agent_runs_native_role_generation_latest_idx
          WHERE ${nativeAgentContexts.recoveryFailureKind} IS NOT NULL
            AND r.session_id = ${nativeAgentContexts.sessionId}
            AND r.role_id = ${nativeAgentContexts.roleId}
            AND r.binding_generation = ${nativeAgentContexts.bindingGeneration}
            AND r.agent_id = ${nativeAgentContexts.agentId}
            AND r.role_persistence = 'persistent' AND r.fork_source_run_id IS NULL
          ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
        )
        WHERE ${nativeAgentContexts.sessionId} = ${sessionId}
          AND ${nativeAgentContexts.roleId} = ${retiredRoleId}
        LIMIT 1
      `,
    })),
  }
}

function assertSafeLeadCapabilityChange(transaction: DrizzleTransaction, sessionId: string): void {
  const activeLeadRun = transaction.get<{ id: string }>(sql`
    SELECT id FROM ${agentRuns} INDEXED BY agent_runs_active_per_session_idx
    WHERE ${agentRuns.sessionId} = ${sessionId}
      AND ${agentRuns.forkSourceRunId} IS NULL
      AND ${agentRuns.controlDisposition} <> 'abandoned'
      AND ${agentRuns.status} IN ('starting', 'running', 'recovering')
      AND ${agentRuns.roleId} = ${LEAD_ROLE_ID}
    LIMIT 1
  `)
  if (activeLeadRun) {
    throw new SessionSettingsConflictError(
      'Wait until the current Lead Agent turn finishes before changing Lead access level.',
    )
  }

  const unsettledLeadWrite = transaction.get<{ id: string }>(sql`
    SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
    WHERE ${agentRuns.sessionId} = ${sessionId}
      AND ${agentRuns.forkSourceRunId} IS NULL
      AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
        OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
        OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
      AND ${agentRuns.roleId} = ${LEAD_ROLE_ID}
      AND ${agentRuns.turnWriteAccess} = 'write'
      AND ${agentRuns.nativeEffectsState} = 'pending'
    LIMIT 1
  `)
  if (unsettledLeadWrite) {
    throw new SessionSettingsConflictError(
      'Wait for the Lead Agent’s pending file-edit effects to settle before changing Lead access level.',
    )
  }
}

function parseActiveTask(stateJson: string): object | undefined {
  try {
    const task: unknown = JSON.parse(stateJson)
    if (task && typeof task === 'object' && !Array.isArray(task)) return task
  } catch {
    // Malformed legacy state cannot establish that a task finished.
  }
  return undefined
}

function assertSafeReviewerChange(
  transaction: DrizzleTransaction,
  sessionId: string,
  protectedReviewerRoleIds: readonly string[],
): void {
  const row = transaction.get<{ stateJson: string }>(activeTaskQuery(sessionId))
  if (!row) return
  const task = parseActiveTask(row.stateJson)
  if (!task || Reflect.get(task, 'protocol') !== COLLABORATION_PROTOCOL) return
  const rawReviewerRoleId = Reflect.get(task, 'reviewerRoleId')
  const reviewerRoleId =
    rawReviewerRoleId === undefined
      ? BUILTIN_ADVISOR_ROLE_ID
      : typeof rawReviewerRoleId === 'string' && rawReviewerRoleId.length > 0
        ? rawReviewerRoleId
        : undefined
  const status = Reflect.get(task, 'status')
  if (
    status === 'complete' ||
    Reflect.get(task, 'ending') ||
    reviewerRoleId === undefined ||
    !protectedReviewerRoleIds.includes(reviewerRoleId)
  )
    return

  const stage = Reflect.get(task, 'stage')
  if (
    (status === 'running' && (stage === 'plan_review' || stage === 'code_review')) ||
    transaction.get(activeOrUnsettledRoleRunQuery(sessionId, reviewerRoleId))
  ) {
    throw new SessionSettingsConflictError(
      'Wait until the current review turn finishes before changing the reviewer role’s settings.',
    )
  }
}

export function roleReplacementBlock(
  transaction: Pick<PactDrizzleDatabase, 'get'>,
  sessionId: string,
  retiredRoleIds: readonly string[],
  carriedInputId?: string,
): { reason: LeadSwitchBlockReason; message: string } | null {
  const queries = buildReplacementGateQueries(sessionId, retiredRoleIds, carriedInputId)
  const replacingLead = retiredRoleIds.includes(LEAD_ROLE_ID)
  if (transaction.get<{ id: string }>(queries.activeRun)) {
    return {
      reason: 'active_lead_run',
      message:
        'Wait until the current Agent turn finishes before replacing an Agent in this Session.',
    }
  }

  if (transaction.get<{ id: string }>(queries.unreadyFork)) {
    return {
      reason: 'active_native_rebuild',
      message: 'Finish initializing the forked Session before replacing an Agent.',
    }
  }

  if (
    replacingLead &&
    (transaction.get(queries.queuedInput) || transaction.get(queries.pendingSteer))
  ) {
    return {
      reason: 'queued_lead_work',
      message:
        'Send, return, or remove the queued message before replacing an Agent in this Session.',
    }
  }

  if (replacingLead && transaction.get<{ id: string }>(queries.pendingRoute)) {
    return {
      reason: 'queued_lead_work',
      message:
        'Wait for the pending message sequence to finish before replacing an Agent in this Session.',
    }
  }

  if (
    replacingLead &&
    (transaction.get<{ id: string }>(queries.pendingPreparedBatch) ||
      transaction.get<{ id: string }>(queries.pendingPausedBatch))
  ) {
    return {
      reason: 'queued_lead_work',
      message:
        'Finish or cancel the pending message preparation before replacing an Agent in this Session.',
    }
  }

  for (const retired of queries.retired) {
    if (transaction.get<{ id: string }>(retired.unsettledRun)) {
      return {
        reason: 'pending_permission_or_recovery',
        message:
          'Wait for the retiring role’s background effects and turn status to settle before replacing it.',
      }
    }

    if (
      transaction.get<{ id: string }>(retired.pendingRebuildStage) ||
      transaction.get<{ id: string }>(retired.pendingRebuildWork)
    ) {
      return {
        reason: 'active_native_rebuild',
        message: 'Finish or resolve the retiring role’s session rebuild before replacing it.',
      }
    }

    const context = transaction.get<{
      continuationState: string
      recoveryAction: string | null
      recoveryFailureKind: string | null
      permissionRequestsJson: string | null
      status: string | null
      failureKind: string | null
      dispatchPhase: string | null
      nativeTurnId: string | null
      nativeOutcome: string | null
      nativeEffectsState: string | null
      nativeEffectsReason: string | null
    }>(retired.context)
    if (context) {
      const hasPendingPermission =
        context.permissionRequestsJson !== null && context.permissionRequestsJson !== '[]'
      const settledRejection =
        context.status === 'failed' &&
        context.dispatchPhase === 'rejected' &&
        context.nativeEffectsState === 'settled'
      const confirmedUnstarted =
        context.continuationState === 'ready' &&
        context.recoveryAction === 'none' &&
        isConfirmedUnstartedRunFields(context, true)
      const diagnosticOnly =
        context.failureKind !== null &&
        context.failureKind !== 'unknown_delivery' &&
        context.failureKind === context.recoveryFailureKind &&
        (settledRejection || confirmedUnstarted)
      const pendingRecovery =
        retired.retiredRoleId === LEAD_ROLE_ID &&
        (context.recoveryAction === 'rebuild' ||
          ((context.recoveryAction === 'retry' || context.recoveryFailureKind !== null) &&
            !diagnosticOnly))
      if (
        pendingRecovery ||
        !isRetiredAgentRecoverySettled({
          continuationState: context.continuationState,
          recoveryAction: context.recoveryAction,
          recoveryFailureKind: context.recoveryFailureKind,
          hasPendingPermission,
        })
      ) {
        return {
          reason: 'pending_permission_or_recovery',
          message:
            'Resolve the retiring role’s pending approval, question, or recovery check before replacing it.',
        }
      }
    }
  }
  if (replacingLead) {
    const activeTask = transaction.get<{ stateJson: string }>(queries.activeTask)
    if (activeTask) {
      const task = parseActiveTask(activeTask.stateJson)
      if (!task || (Reflect.get(task, 'status') !== 'complete' && !Reflect.get(task, 'ending'))) {
        return {
          reason: 'active_collaboration_workflow',
          message:
            'Finish or end the current collaboration task before replacing the Lead Agent in this Session.',
        }
      }
    }
  }
  return null
}

export function getLeadSwitchBlockReason(
  db: PactDrizzleDatabase,
  sessionId: string,
): LeadSwitchBlockReason | null {
  return roleReplacementBlock(db, sessionId, [LEAD_ROLE_ID])?.reason ?? null
}

// The immutable revision and both live cursors advance in the same transaction.
function commitSettingsRevision(
  transaction: DrizzleTransaction,
  sessionId: string,
  currentRevision: number,
  lead: SessionSettings['lead'],
  updatedAt: string,
  nextGrantsJson?: string,
  topologyChanged = false,
): void {
  const revision = currentRevision + 1
  transaction
    .insert(sessionSettingsRevisions)
    .values(buildSessionSettingsRevisionValues(sessionId, revision, { lead }, updatedAt))
    .run()
  transaction
    .update(sessions)
    .set({
      settingsRevision: revision,
      ...(nextGrantsJson !== undefined ? { autoApproveWriteGrantsJson: nextGrantsJson } : {}),
      updatedAt,
    })
    .where(eq(sessions.id, sessionId))
    .run()
  if (topologyChanged) refreshNativeSessionMetadata(transaction, sessionId)
  transaction
    .update(sessionCatalogRevisions)
    .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
    .where(eq(sessionCatalogRevisions.id, 1))
    .run()
}

export function saveSessionLeadModel(
  host: SessionSettingsHost,
  input: SessionLeadModelSaveInput,
): SessionCatalogChange {
  const parsed = sessionLeadModelSaveInputSchema.safeParse(input)
  if (!parsed.success) throw new SessionSettingsConflictError('Invalid Lead model or effort.')
  const { sessionId, expectedRevision, model, effort } = parsed.data
  return host.database.transaction((transaction) => {
    const current = host.find(sessionId)
    if (!current || current.archivedAt || current.status === 'archived')
      throw new SessionSettingsConflictError('This Session is no longer available.')
    if (current.parentSessionId)
      throw new SessionSettingsConflictError(
        'Side chat settings are inherited from the parent Session.',
      )
    if (expectedRevision !== undefined && expectedRevision !== current.settingsRevision)
      throw new SessionSettingsConflictError(
        'Session settings changed while editing. Reload settings and try again.',
      )
    const { lead } = current.settings
    if (lead.model !== model || lead.effort !== effort) {
      commitSettingsRevision(
        transaction,
        sessionId,
        current.settingsRevision,
        { ...lead, model, effort },
        new Date().toISOString(),
      )
    }
    return host.change(sessionId)
  })
}

function saveSessionSettingsInternal(
  host: SessionSettingsHost,
  sessionId: string,
  rawSettings: SessionSettingsSavePayload | SessionSettings,
  options: {
    allowPermissionMutation: boolean
    expectedRevision?: number
    stopReadOnlyRoleIds?: readonly string[]
    onBatches?: ((ids: readonly string[]) => void) | undefined
  },
): SessionCatalogChange {
  const affected = host.database.transaction((transaction) => {
    const current = transaction.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    if (!current) throw new Error('Session does not exist.')
    if (current.archivedAt || current.status === 'archived') {
      throw new SessionSettingsConflictError('This Session is archived.')
    }
    if (current.parentSessionId) {
      throw new SessionSettingsConflictError(
        'Side chat settings are inherited from the parent Session.',
      )
    }
    if (
      options.expectedRevision !== undefined &&
      current.settingsRevision !== options.expectedRevision
    ) {
      throw new SessionSettingsConflictError(
        'Session settings changed while editing. Reload settings and try again.',
      )
    }
    const validated = sessionSettingsSavePayloadSchema.safeParse(rawSettings)
    if (!validated.success) {
      throw new SessionSettingsConflictError(
        validated.error.issues[0]?.message ?? 'Session settings are invalid.',
      )
    }
    const next = validated.data

    const currentSettingsRow = transaction
      .select()
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, sessionId),
          eq(sessionSettingsRevisions.revision, current.settingsRevision),
        ),
      )
      .get()
    if (!currentSettingsRow) {
      throw new Error('Current Session settings revision is missing.')
    }

    const updatedAt = new Date().toISOString()
    const leadAgentChanged = currentSettingsRow.leadAgentId !== next.lead.agentId
    const nextLeadCapability = next.lead.capability ?? currentSettingsRow.leadCapability
    const nextLeadInstructions =
      next.lead.instructions !== undefined
        ? next.lead.instructions.trim()
        : currentSettingsRow.leadInstructions
    let nextLeadPermissionMode = options.allowPermissionMutation
      ? (next.lead.permissionMode ?? currentSettingsRow.leadPermissionMode)
      : currentSettingsRow.leadPermissionMode

    const rolePlan = planSessionRoleReconciliation(transaction, sessionId, next.roles)
    const gatedRoleIds = leadAgentChanged
      ? [LEAD_ROLE_ID, ...rolePlan.gatedRoleIds]
      : rolePlan.gatedRoleIds

    const plan: SessionSettingsChangePlan = {
      leadAgentChanged,
      leadCapabilityChanged: currentSettingsRow.leadCapability !== nextLeadCapability,
      gatedRoleIds,
      protectedReviewerRoleIds: rolePlan.protectedReviewerRoleIds,
      topologyChanged: gatedRoleIds.length > 0,
    }
    if (plan.gatedRoleIds.length > 0) {
      const block = roleReplacementBlock(transaction, sessionId, plan.gatedRoleIds)
      if (block) throw new SessionSettingsConflictError(block.message)
    }
    if (plan.leadCapabilityChanged) {
      assertSafeLeadCapabilityChange(transaction, sessionId)
    }
    if (plan.protectedReviewerRoleIds.length > 0) {
      assertSafeReviewerChange(transaction, sessionId, plan.protectedReviewerRoleIds)
    }

    if (plan.leadAgentChanged) {
      if (
        nextLeadPermissionMode === 'full' &&
        readEffectiveDefaultPermissionModeTx(transaction, current.projectId).permissionMode !==
          'full'
      ) {
        nextLeadPermissionMode = 'ask'
      }
      resetRoleNativeContextForCliSwitch(
        transaction,
        sessionId,
        LEAD_ROLE_ID,
        next.lead.agentId,
        updatedAt,
      )
    }

    const { nextGrantsJson, affectedBatchIds } = applySessionRoleReconciliationTx(
      transaction,
      sessionId,
      rolePlan,
      current.autoApproveWriteGrantsJson,
      updatedAt,
      options.stopReadOnlyRoleIds,
    )

    commitSettingsRevision(
      transaction,
      sessionId,
      current.settingsRevision,
      {
        agentId: next.lead.agentId,
        model: next.lead.model,
        effort: next.lead.effort,
        speed: plan.leadAgentChanged
          ? 'native'
          : (next.lead.speed ?? currentSettingsRow.leadSpeed ?? 'native'),
        capability: nextLeadCapability,
        instructions: nextLeadInstructions,
        pinnedSkills:
          next.lead.pinnedSkills ??
          readPinnedSkills(currentSettingsRow.pinnedSkillsJson).pinnedSkills,
        permissionMode: nextLeadPermissionMode,
      },
      updatedAt,
      nextGrantsJson,
      plan.topologyChanged,
    )
    return affectedBatchIds
  })
  options.onBatches?.(affected)
  return host.change(sessionId)
}

export function saveSessionSettings(
  host: SessionSettingsHost,
  sessionId: string,
  rawSettings: SessionSettingsSavePayload | SessionSettings,
  expectedRevision?: number,
  stopReadOnlyRoleIds: readonly string[] = [],
  onBatches?: (ids: readonly string[]) => void,
): SessionCatalogChange {
  if (stopReadOnlyRoleIds.length && expectedRevision === undefined)
    throw new SessionSettingsConflictError(
      'Refresh the current Session settings before stopping delegated work.',
    )
  return saveSessionSettingsInternal(host, sessionId, rawSettings, {
    stopReadOnlyRoleIds,
    onBatches,
    allowPermissionMutation: false,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  })
}

export function saveSessionPermission(
  host: SessionSettingsHost,
  input: SessionPermissionSaveInput,
): SessionCatalogChange {
  return host.database.transaction(() => {
    const current = host.find(input.sessionId)
    if (current?.parentSessionId) {
      throw new SessionSettingsConflictError(
        'Side chat settings are inherited from the parent Session.',
      )
    }
    if (
      !current ||
      current.status === 'archived' ||
      current.settingsRevision !== input.expectedRevision
    )
      throw new Error('Session settings changed. Reopen the permissions menu and try again.')
    if (input.mode === 'full' && !input.confirmedFullAccess)
      throw new Error('Full access requires explicit confirmation.')
    if (input.agentId !== current.settings.lead.agentId) {
      throw new SessionSettingsConflictError(
        'Permissions can only be changed for the Session’s Lead Agent.',
      )
    }
    const currentMode =
      current.settings.lead.permissionMode ??
      defaultLeadPermissionMode(current.settings.lead.agentId)
    if (currentMode === input.mode) return host.change(input.sessionId)
    return saveSessionSettingsInternal(
      host,
      input.sessionId,
      {
        lead: { ...current.settings.lead, permissionMode: input.mode },
        roles: current.settings.roles.filter((role) => !role.retiredAt),
      },
      { allowPermissionMutation: true },
    )
  })
}

export function saveSessionSpeed(
  host: SessionSettingsHost,
  input: SessionSpeedSaveInput,
): SessionCatalogChange {
  return host.database.transaction(() => {
    const current = host.find(input.sessionId)
    if (current?.parentSessionId) {
      throw new SessionSettingsConflictError(
        'Side chat settings are inherited from the parent Session.',
      )
    }
    if (
      !current ||
      current.status === 'archived' ||
      current.settingsRevision !== input.expectedRevision
    )
      throw new Error('Session settings changed. Reopen the Speed menu and try again.')
    if (input.agentId !== current.settings.lead.agentId) {
      throw new SessionSettingsConflictError(
        'Speed can only be changed for the Session’s Lead Agent.',
      )
    }
    if ((current.settings.lead.speed ?? 'native') === input.speed)
      return host.change(input.sessionId)
    return saveSessionSettings(host, input.sessionId, {
      lead: { ...current.settings.lead, speed: input.speed },
      roles: current.settings.roles.filter((role) => !role.retiredAt),
    })
  })
}
