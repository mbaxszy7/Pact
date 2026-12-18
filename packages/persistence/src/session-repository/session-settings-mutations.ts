import { and, eq, sql } from 'drizzle-orm'

import {
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  sessionSettingsSavePayloadSchema,
  type CollaborationSession,
  type SessionCatalogChange,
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
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationInputBatches,
  conversationMessages,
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
    leadPermissionMode:
      settings.lead.permissionMode ?? defaultLeadPermissionMode(settings.lead.agentId),
    runningMessagePolicy: 'next_round',
    createdAt,
  }
}

export function buildReplacementGateQueries(sessionId: string, retiredRoleIds: readonly string[]) {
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
      LIMIT 1
    `,
    pendingPausedBatch: sql`
      SELECT id FROM ${conversationInputBatches} INDEXED BY conversation_input_batches_paused_session_idx
      WHERE ${conversationInputBatches.sessionId} = ${sessionId}
        AND ${conversationInputBatches.dispatchState} = 'paused'
      LIMIT 1
    `,
    activeTask: sql`
      SELECT state_json AS stateJson FROM ${collaborationTasks} INDEXED BY collaboration_tasks_active_session
      WHERE ${collaborationTasks.sessionId} = ${sessionId}
        AND ${collaborationTasks.active} = 1
      LIMIT 1
    `,
    retired: retiredRoleIds.map((retiredRoleId) => ({
      retiredRoleId,
      unsettledRun: sql`
        SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
        WHERE ${agentRuns.sessionId} = ${sessionId}
          AND ${agentRuns.forkSourceRunId} IS NULL
          AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
            OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
            OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
          AND ${agentRuns.roleId} = ${retiredRoleId}
          AND (
            ${agentRuns.nativeEffectsState} = 'pending'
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
      `,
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
        LIMIT 1
      `,
      context: sql`
        SELECT
          continuation_state AS continuationState,
          recovery_action AS recoveryAction,
          recovery_failure_kind AS recoveryFailureKind,
          permission_requests_json AS permissionRequestsJson
        FROM ${nativeAgentContexts}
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

function assertSafeRoleReplacement(
  transaction: DrizzleTransaction,
  sessionId: string,
  retiredRoleIds: readonly string[],
): void {
  const queries = buildReplacementGateQueries(sessionId, retiredRoleIds)
  const replacingLead = retiredRoleIds.includes(LEAD_ROLE_ID)
  if (transaction.get<{ id: string }>(queries.activeRun)) {
    throw new SessionSettingsConflictError(
      'Wait until the current Agent turn finishes before replacing an Agent in this Session.',
    )
  }

  if (transaction.get<{ id: string }>(queries.unreadyFork)) {
    throw new SessionSettingsConflictError(
      'Finish initializing the forked Session before replacing an Agent.',
    )
  }

  if (replacingLead && transaction.get<{ id: string }>(queries.queuedInput)) {
    throw new SessionSettingsConflictError(
      'Send, return, or remove the queued message before replacing an Agent in this Session.',
    )
  }

  if (replacingLead && transaction.get<{ id: string }>(queries.pendingRoute)) {
    throw new SessionSettingsConflictError(
      'Wait for the pending message sequence to finish before replacing an Agent in this Session.',
    )
  }

  if (
    replacingLead &&
    (transaction.get<{ id: string }>(queries.pendingPreparedBatch) ||
      transaction.get<{ id: string }>(queries.pendingPausedBatch))
  ) {
    throw new SessionSettingsConflictError(
      'Finish or cancel the pending message preparation before replacing an Agent in this Session.',
    )
  }

  if (replacingLead) {
    const activeTask = transaction.get<{ stateJson: string }>(queries.activeTask)
    if (activeTask) {
      const parsedTask: unknown = JSON.parse(activeTask.stateJson)
      const status =
        typeof parsedTask === 'object' && parsedTask !== null
          ? Reflect.get(parsedTask, 'status')
          : undefined
      const ending =
        typeof parsedTask === 'object' && parsedTask !== null
          ? Reflect.get(parsedTask, 'ending')
          : undefined
      if (status !== 'complete' && !ending) {
        throw new SessionSettingsConflictError(
          'Finish or end the current collaboration task before replacing the Lead Agent in this Session.',
        )
      }
    }
  }

  for (const retired of queries.retired) {
    if (transaction.get<{ id: string }>(retired.unsettledRun)) {
      throw new SessionSettingsConflictError(
        'Wait for the retiring role’s background effects and turn status to settle before replacing it.',
      )
    }

    if (
      transaction.get<{ id: string }>(retired.pendingRebuildStage) ||
      transaction.get<{ id: string }>(retired.pendingRebuildWork)
    ) {
      throw new SessionSettingsConflictError(
        'Finish or resolve the retiring role’s session rebuild before replacing it.',
      )
    }

    const context = transaction.get<{
      continuationState: string
      recoveryAction: string | null
      recoveryFailureKind: string | null
      permissionRequestsJson: string | null
    }>(retired.context)
    if (context) {
      const hasPendingPermission =
        context.permissionRequestsJson !== null && context.permissionRequestsJson !== '[]'
      if (
        !isRetiredAgentRecoverySettled({
          continuationState: context.continuationState,
          recoveryAction: context.recoveryAction,
          recoveryFailureKind: context.recoveryFailureKind,
          hasPendingPermission,
        })
      ) {
        throw new SessionSettingsConflictError(
          'Resolve the retiring role’s pending approval, question, or recovery check before replacing it.',
        )
      }
    }
  }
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
  let topologyChanged = false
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
    const leadCapabilityChanged = currentSettingsRow.leadCapability !== nextLeadCapability
    let nextLeadPermissionMode = options.allowPermissionMutation
      ? (next.lead.permissionMode ?? currentSettingsRow.leadPermissionMode)
      : currentSettingsRow.leadPermissionMode

    const rolePlan = planSessionRoleReconciliation(transaction, sessionId, next.roles)
    const gatedRoleIds = leadAgentChanged
      ? [LEAD_ROLE_ID, ...rolePlan.gatedRoleIds]
      : rolePlan.gatedRoleIds

    if (gatedRoleIds.length > 0) {
      topologyChanged = true
      assertSafeRoleReplacement(transaction, sessionId, gatedRoleIds)
    } else if (leadCapabilityChanged) {
      assertSafeLeadCapabilityChange(transaction, sessionId)
    }

    if (leadAgentChanged) {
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

    // Atomically bump sessions.settings_revision so concurrent Fork confirmations fail cleanly (I9).
    const revision = current.settingsRevision + 1
    transaction
      .insert(sessionSettingsRevisions)
      .values(
        buildSessionSettingsRevisionValues(
          sessionId,
          revision,
          {
            lead: {
              agentId: next.lead.agentId,
              model: next.lead.model,
              effort: next.lead.effort,
              speed: leadAgentChanged
                ? 'native'
                : (next.lead.speed ?? currentSettingsRow.leadSpeed ?? 'native'),
              capability: nextLeadCapability,
              permissionMode: nextLeadPermissionMode,
            },
          },
          updatedAt,
        ),
      )
      .run()
    transaction
      .update(sessions)
      .set({
        settingsRevision: revision,
        autoApproveWriteGrantsJson: nextGrantsJson,
        updatedAt,
      })
      .where(eq(sessions.id, sessionId))
      .run()
    if (topologyChanged) {
      refreshNativeSessionMetadata(transaction, sessionId)
    }
    transaction
      .update(sessionCatalogRevisions)
      .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
      .where(eq(sessionCatalogRevisions.id, 1))
      .run()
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
