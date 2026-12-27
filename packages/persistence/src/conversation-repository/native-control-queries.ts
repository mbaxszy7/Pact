import { and, asc, desc, eq, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  LEAD_ROLE_ID,
  nativeInitializationWitnessSchema,
  nativeProbeResultSchema,
  type AgentRun,
  type ExpectedBackgroundHandoff,
  type AgentSpeed,
  type ConversationPatch,
  type NativeAgentContext,
  type NativeContinuationState,
  type NativeProbeResult,
  type RunFailureKind,
  type RuntimeAgentId,
  type SessionPermissionMode,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  hasCompletedBackgroundReport,
  hasCompletedRunOutput,
  hasCompleteOutputForSessionIssue as hasCompleteOutputForSessionIssueQuery,
} from '../conversation-output-snapshots.js'
import {
  isPersistentTurnNotSupersededSql,
  nativeSessionIssueMetadata,
  refreshNativeSessionMetadata,
  unsupersededWriteIssueRunIdSql,
} from '../native-presence-metadata.js'
import {
  agentRuns,
  conversationMessages,
  conversationOutputSnapshots,
  nativeAgentContexts,
  nativeForkIntents,
  nativeRebuildOperations,
  sessionForkOperations,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
} from '../schema/index.js'
import { syncMessageSearchDocTx } from '../search-index-mutations.js'
import { preserveMessagesBeforeCutoffMutation } from '../side-chat-persistence.js'
import { clearStaleDelegationResumeFailuresTx } from './helpers.js'
import { deliveryBatchId } from './result-delivery.js'
import { publicRunColumns, RunOperationConflictError } from './types.js'

/**
 * Resolves the target persistent roleId for a (sessionId, agentId, roleId?) lookup.
 * Callers that know the roleId pass it explicitly (O(1), same-CLI safe). Callers that
 * only supply agentId resolve via Lead -> existing context -> active session_role.
 */
export function resolvePersistentRoleId(
  database: PactDrizzleDatabase,
  sessionId: string,
  agentId: RuntimeAgentId,
  roleId?: string,
): string | undefined {
  if (roleId) return roleId
  const lead = database
    .select({ leadAgentId: sessionSettingsRevisions.leadAgentId })
    .from(sessions)
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessionSettingsRevisions.sessionId, sessions.id),
        eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
      ),
    )
    .where(eq(sessions.id, sessionId))
    .get()
  if (lead?.leadAgentId === agentId) return LEAD_ROLE_ID
  const activeWritableRole = database
    .select({ id: sessionRoles.id })
    .from(sessionRoles)
    .where(
      and(
        eq(sessionRoles.sessionId, sessionId),
        eq(sessionRoles.agentId, agentId),
        eq(sessionRoles.capability, 'write'),
        isNull(sessionRoles.retiredAt),
      ),
    )
    .orderBy(asc(sessionRoles.position), asc(sessionRoles.id))
    .limit(1)
    .get()
  if (activeWritableRole) return activeWritableRole.id
  const nonLegacyCtx = database
    .select({ roleId: nativeAgentContexts.roleId })
    .from(nativeAgentContexts)
    .where(
      and(
        eq(nativeAgentContexts.sessionId, sessionId),
        eq(nativeAgentContexts.agentId, agentId),
        sql`${nativeAgentContexts.roleId} NOT LIKE 'legacy:%'`,
        sql`(${nativeAgentContexts.roleId} = ${LEAD_ROLE_ID} OR EXISTS (SELECT 1 FROM session_roles sr WHERE sr.session_id = ${nativeAgentContexts.sessionId} AND sr.id = ${nativeAgentContexts.roleId} AND sr.retired_at IS NULL))`,
      ),
    )
    .orderBy(sql`CASE WHEN ${nativeAgentContexts.roleId} = ${LEAD_ROLE_ID} THEN 0 ELSE 1 END`)
    .limit(1)
    .get()
  if (nonLegacyCtx) return nonLegacyCtx.roleId
  const legacyCtx = database
    .select({ roleId: nativeAgentContexts.roleId })
    .from(nativeAgentContexts)
    .where(
      and(
        eq(nativeAgentContexts.sessionId, sessionId),
        eq(nativeAgentContexts.agentId, agentId),
        sql`${nativeAgentContexts.roleId} LIKE 'legacy:%'`,
      ),
    )
    .limit(1)
    .get()
  if (legacyCtx) return legacyCtx.roleId
  return undefined
}

export function nativeIssueMetadata(
  repo: ConversationRepositoryHost,
  sessionId: string,
): import('@pact/contracts').SessionIssues {
  return nativeSessionIssueMetadata(repo.database, sessionId).issues
}

export function nativeRunStatus(
  repo: ConversationRepositoryHost,
  runId: string,
): AgentRun['status'] | undefined {
  return repo.database
    .select({ status: agentRuns.status })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .get()?.status
}

export function refreshNativeAttention(repo: ConversationRepositoryHost, sessionId: string): void {
  refreshNativeSessionMetadata(repo.database, sessionId)
}

export function nativeMetadataTransaction<T>(
  repo: ConversationRepositoryHost,
  sessionId: string,
  work: (transaction: PactDrizzleDatabase) => T,
): T {
  return repo.database.transaction((transaction) => {
    const value = work(transaction)
    refreshNativeSessionMetadata(transaction, sessionId)
    return value
  })
}

export function initializeNativeAttention(
  repo: ConversationRepositoryHost,
  sessionIds: string[],
): void {
  if (sessionIds.length > 25)
    throw new Error('Native metadata initialization page exceeds its bound.')
  repo.database.transaction(() => {
    for (const sessionId of sessionIds) refreshNativeAttention(repo, sessionId)
  })
}

export function nativeQuitUnsettled(
  repo: ConversationRepositoryHost,
  excludedIds: string[],
): { count: number; sessionIds: string[] } {
  if (excludedIds.length > 128) throw new Error('Native quit owner metadata exceeds its bound.')
  const excluded = excludedIds.length
    ? sql`WHERE session_id NOT IN (${sql.join(
        excludedIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``
  const work = sql`WITH work(session_id) AS (
      SELECT session_id FROM agent_runs WHERE fork_source_run_id IS NULL AND ((status IN ('starting', 'running', 'recovering') AND control_disposition <> 'abandoned') OR native_effects_state IN ('pending', 'unknown') OR (dispatch_phase IN ('possibly_sent', 'accepted', 'ended') AND native_outcome IS NULL)) AND ((status IN ('starting', 'running', 'recovering') AND control_disposition <> 'abandoned') OR native_effects_state = 'pending')
      UNION SELECT session_id FROM incremental_triages WHERE phase='analyzing'
      UNION SELECT session_id FROM native_agent_contexts WHERE continuation_state IN ('responding', 'waiting_user')
      UNION SELECT session_id FROM native_rebuild_operations WHERE native_work_state IN ('pending', 'unknown') AND native_work_state = 'pending'
      UNION SELECT coalesce(f.session_id, f.source_session_id) FROM native_fork_intents i JOIN session_fork_operations f ON f.id=i.operation_id WHERE i.native_work_state IN ('pending', 'unknown') AND i.native_work_state = 'pending'
      UNION SELECT d.session_id FROM role_delegations d JOIN sessions s ON s.id = d.session_id WHERE s.status <> 'archived' AND s.archived_at IS NULL AND (d.status IN ('queued_on_turn', 'approved', 'running') OR (d.status IN ('completed', 'declined', 'failed') AND d.resume_claimed_at IS NULL))
    )`
  const count =
    repo.database.get<{ count: number }>(
      sql`${work} SELECT count(*) AS count FROM work ${excluded}`,
    )?.count ?? 0
  const rows = repo.database.all<{ sessionId: string }>(
    sql`${work} SELECT session_id AS sessionId FROM work ${excluded} ORDER BY session_id LIMIT 5`,
  )
  return { count, sessionIds: rows.map((row) => row.sessionId) }
}

export function recordNativeEffects(
  repo: ConversationRepositoryHost,
  runId: string,
  state: 'not_dispatched' | 'pending' | 'settled' | 'unknown',
  reason?: string,
  handoffToRunId?: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The native observation owner is unavailable.')
  const updatedAt = new Date().toISOString()
  const fanoutBatchId = deliveryBatchId(repo.database, runId)
  nativeMetadataTransaction(repo, run.sessionId, (transaction) => {
    transaction
      .update(agentRuns)
      .set({ nativeEffectsState: state, nativeEffectsReason: reason?.slice(0, 128) ?? null })
      .where(eq(agentRuns.id, runId))
      .run()
    if (
      handoffToRunId &&
      state === 'settled' &&
      reason === 'background_handed_off' &&
      run.agentId === 'claude'
    ) {
      // Only the single active persistent Lead on this binding can inherit the recorder.
      // No matching recipient leaves the original owner intact for physical cleanup.
      transaction.run(sql`UPDATE workspace_write_leases SET effect_run_id=next.id
       FROM agent_runs AS next WHERE workspace_write_leases.session_id=${run.sessionId}
       AND coalesce(effect_run_id,run_id)=${runId} AND next.session_id=${run.sessionId}
       AND next.agent_id='claude' AND next.role_id='lead' AND next.role_persistence='persistent'
       AND next.id=${handoffToRunId} AND next.turn_write_access='read_only' AND next.id<>${runId}
       AND next.binding_generation=${run.bindingGeneration ?? 1} AND next.control_disposition='retained'
       AND next.status IN ('starting','running','interrupted','failed') AND next.native_effects_state='pending'`)
    }
    const observed = repo.findRun(runId)!
    if (
      observed.dispatchPhase === 'ended' ||
      ['completed', 'failed', 'interrupted'].includes(observed.status)
    )
      repo.settleCollaborationAction(observed)

    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId,
      eventType: 'run.native_effects_observed',
      payload: JSON.stringify({
        state,
        ...(reason ? { reason: reason.slice(0, 128) } : {}),
        ...(reason === 'background_handed_off' && handoffToRunId ? { handoffToRunId } : {}),
      }),
      createdAt: updatedAt,
    })
  })
  return repo.createPatch(run.sessionId, { fanoutBatchId, runs: [repo.findRun(runId)!] })
}

// These predicates refer to the outer agent_runs row. A later reader does not take Lead ownership.
export const noNewerPersistentLead = sql`NOT EXISTS (
  SELECT 1 FROM agent_runs later WHERE later.session_id=agent_runs.session_id
    AND later.role_id='lead' AND later.role_persistence='persistent' AND later.rowid>agent_runs.rowid)`

export const synthesisBatchSql = sql`(SELECT d.fanout_batch_id FROM agent_event_journal j
  JOIN role_delegations d ON d.id=json_extract(j.payload,'$.delegationId')
  JOIN sessions s ON s.id=d.session_id
  WHERE j.run_id=agent_runs.id AND j.session_id=agent_runs.session_id
    AND j.event_type='delegation.lead_resumed' AND d.session_id=agent_runs.session_id
    AND d.resume_lead_run_id=agent_runs.id AND d.root_user_message_id=agent_runs.user_message_id
    AND d.fanout_batch_id=json_extract(j.payload,'$.synthesisFanoutBatchId')
    AND d.parent_run_id=json_extract(j.payload,'$.originRunId') AND s.parent_session_id IS NULL
    AND agent_runs.run_purpose='delegation_synthesis' AND agent_runs.role_id='lead'
    AND agent_runs.role_persistence='persistent' AND agent_runs.delegation_id IS NULL
    AND agent_runs.fanout_batch_id IS NULL AND agent_runs.collaboration_task_id IS NULL
    AND agent_runs.collaboration_stage IS NULL AND agent_runs.fork_source_run_id IS NULL
    LIMIT 1)`

// Legacy receipts used intentChanged itself as a freeze. New receipts record the decision.
export const strictFrozenResumeSql = sql`CASE
  WHEN json_type(j.payload,'$.workflowOrSideChatFrozenResume') IS NULL
    OR json_type(j.payload,'$.strictFrozenResume') IS NULL
    THEN (json_extract(j.payload,'$.strictFrozenResume') IS 1
      OR json_extract(j.payload,'$.intentChanged') IS 1
      OR json_extract(j.payload,'$.workflowOrSideChatFrozenResume') IS 1)
  ELSE (json_extract(j.payload,'$.strictFrozenResume') IS 1
    OR json_extract(j.payload,'$.workflowOrSideChatFrozenResume') IS 1)
END`

export function delegationResumeFacts(repo: ConversationRepositoryHost, runId: string) {
  const row = repo.database.get<{
    frozen: number
    wfFrozen: number
    intentChanged: number
    freezeReason: unknown
    batchId: string | null
  }>(sql`
    SELECT ${strictFrozenResumeSql} frozen,
      CASE
        WHEN json_type(j.payload,'$.workflowOrSideChatFrozenResume') IS NULL
          THEN (json_extract(j.payload,'$.strictFrozenResume') IS 1 OR json_extract(j.payload,'$.intentChanged') IS 1)
        ELSE (json_extract(j.payload,'$.workflowOrSideChatFrozenResume') IS 1)
      END wfFrozen,
      (json_extract(j.payload,'$.intentChanged') IS 1) intentChanged,
      json_extract(j.payload,'$.freezeReason') freezeReason,
      ${synthesisBatchSql} batchId
    FROM agent_runs JOIN agent_event_journal j ON j.run_id=agent_runs.id AND j.session_id=agent_runs.session_id
    WHERE agent_runs.id=${runId} AND agent_runs.run_purpose='delegation_synthesis'
      AND j.event_type='delegation.lead_resumed' LIMIT 1`)
  if (!row) throw new RunOperationConflictError('The Lead resume authorization is unavailable.')
  return {
    strictFrozenResume: Boolean(row.frozen),
    workflowOrSideChatFrozenResume: Boolean(row.wfFrozen),
    intentChanged: Boolean(row.intentChanged),
    ...(typeof row.freezeReason === 'string' ? { freezeReason: row.freezeReason } : {}),
    synthesisFanoutBatchId: row.batchId ?? undefined,
  }
}

export function ownsNativeControl(repo: ConversationRepositoryHost, runId: string): boolean {
  const run = repo.findRun(runId)
  if (
    !run ||
    run.runPurpose === 'incremental_triage' ||
    run.forkSourceRunId ||
    run.controlDisposition === 'abandoned'
  )
    return false
  if (run.rolePersistence === 'ephemeral_cold') return true
  if (
    run.runPurpose === 'delegation_synthesis' &&
    !repo.database.get(sql`SELECT 1 FROM agent_runs WHERE id=${runId} AND ${noNewerPersistentLead}`)
  )
    return false
  const roleId = run.roleId ?? LEAD_ROLE_ID
  const rawContext = repo.sourceQueries.nativeContext().get({ sessionId: run.sessionId, roleId })
  if (rawContext && rawContext.agentId !== run.agentId) return false
  const context = rawContext ? repo.projectNativeContext(rawContext) : undefined
  return (
    (!context || context.bindingGeneration === run.bindingGeneration) &&
    latestAgentRun(repo, run.sessionId, run.agentId, undefined, roleId)?.id === run.id &&
    !repo.pendingNativeRebuild(run.sessionId, run.agentId, roleId)
  )
}

/** Current durable work may need recovery even when no executor can be controlled. */
export function isCurrentBackgroundCursor(
  repo: ConversationRepositoryHost,
  runId: string,
): boolean {
  const run = repo.findRun(runId)
  if (!run || run.forkSourceRunId || !run.nativeSessionId) return false
  if (run.rolePersistence === 'ephemeral_cold') return run.controlDisposition !== 'abandoned'
  const roleId = run.roleId ?? LEAD_ROLE_ID
  const context = nativeContext(repo, run.sessionId, run.agentId, roleId)
  return Boolean(context && isCurrentNativeCursor(repo, run, context))
}

/** Exact background control; later definitely-unsent attempts own no native work. */
export function ownsBackgroundControl(repo: ConversationRepositoryHost, runId: string): boolean {
  const run = repo.findRun(runId)
  if (!run || run.forkSourceRunId || !run.nativeSessionId || !run.executorId) return false
  if (run.rolePersistence === 'ephemeral_cold') return run.controlDisposition !== 'abandoned'
  const roleId = run.roleId ?? LEAD_ROLE_ID
  const context = nativeContext(repo, run.sessionId, run.agentId, roleId)
  return Boolean(
    context && context.executorId === run.executorId && isCurrentNativeCursor(repo, run, context),
  )
}

export function mayProjectNativeBody(repo: ConversationRepositoryHost, run: AgentRun): boolean {
  if (repo.hasCommittedStop(run.id)) return false
  if (run.rolePersistence === 'ephemeral_cold' || run.runPurpose === 'delegation_synthesis')
    return ownsNativeControl(repo, run.id)
  const roleId = run.roleId ?? LEAD_ROLE_ID
  const context = nativeContext(repo, run.sessionId, run.agentId, roleId)
  return (
    ownsNativeControl(repo, run.id) ||
    (context !== undefined && isCurrentNativeCursor(repo, run, context))
  )
}

export function nativeFact(
  repo: ConversationRepositoryHost,
  runId: string,
  eventType: string,
  payload: object,
): void {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The native fact has no Run.')

  appendAgentEvent(repo.database, {
    sessionId: run.sessionId,
    runId,
    eventType,
    payload: JSON.stringify(payload),
    createdAt: new Date().toISOString(),
  })
}

export function setContinuation(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  state: NativeContinuationState,
  reason?: string,
  generation?: number,
  failure?: { kind: RunFailureKind; message: string; action?: 'retry' | 'rebuild' | 'none' },
  roleId?: string,
): ConversationPatch {
  let retired: string | undefined
  nativeMetadataTransaction(repo, sessionId, () => {
    const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
    if (!targetRoleId) return
    const current = nativeContext(repo, sessionId, agentId, targetRoleId)
    if (generation !== undefined && current && current.bindingGeneration !== generation) return
    if (state === 'recovery_required')
      retired = repo.retirePendingRoute(sessionId, 'native_recovery_required')
    repo.database
      .update(nativeAgentContexts)
      .set({
        continuationState: state,
        recoveryReason: reason?.slice(0, 240) ?? null,
        ...(failure
          ? {
              recoveryFailureKind: failure.kind,
              recoveryFailureMessage: failure.message,
              recoveryAction: failure.action ?? 'retry',
            }
          : {}),
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
          ...(generation === undefined
            ? []
            : [eq(nativeAgentContexts.bindingGeneration, generation)]),
        ),
      )
      .run()
  })
  return repo.createPatch(sessionId, {
    messages: retired ? [repo.messageChange(retired, 'metadata')] : [],
  })
}

export function runSettingsAt(
  repo: ConversationRepositoryHost,
  sessionId: string,
  _agentId: RuntimeAgentId,
  revision: number,
  roleId?: string,
): {
  permissionMode: SessionPermissionMode
  speed: AgentSpeed
} {
  const settings = repo.database
    .select({
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      leadPermissionMode: sessionSettingsRevisions.leadPermissionMode,
      leadSpeed: sessionSettingsRevisions.leadSpeed,
      leadCapability: sessionSettingsRevisions.leadCapability,
    })
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, sessionId),
        eq(sessionSettingsRevisions.revision, revision),
      ),
    )
    .get()
  if (!settings)
    throw new RunOperationConflictError('The task permission settings are unavailable.')
  if (roleId && roleId !== LEAD_ROLE_ID) {
    const role = repo.database
      .select({ capability: sessionRoles.capability, speed: sessionRoles.speed })
      .from(sessionRoles)
      .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, roleId)))
      .get()
    return {
      permissionMode: settings.leadPermissionMode,
      speed: role?.speed ?? 'native',
    }
  }
  if (settings.leadAgentId !== _agentId)
    throw new RunOperationConflictError(
      'The Lead role does not match the target Agent in this settings revision.',
    )
  return {
    permissionMode: settings.leadPermissionMode,
    speed: settings.leadSpeed,
  }
}

export function recordExecutor(
  repo: ConversationRepositoryHost,
  runId: string,
  executorId: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (
    !run ||
    !ownsNativeControl(repo, runId) ||
    !['not_sent', 'rejected'].includes(run.dispatchPhase ?? 'not_sent')
  )
    throw new RunOperationConflictError('The initializing executor no longer owns this Run.')
  repo.database.update(agentRuns).set({ executorId }).where(eq(agentRuns.id, runId)).run()
  return repo.runPatch(runId)
}

export function recordDispatch(
  repo: ConversationRepositoryHost,
  runId: string,
  phase: 'possibly_sent' | 'accepted' | 'rejected',
  nativeSessionId?: string,
  executorId?: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('Dispatch owner is unavailable.')
  const fanoutBatchId = deliveryBatchId(repo.database, runId)
  if (run.dispatchPhase === 'ended')
    return repo.createPatch(run.sessionId, { runs: [run], fanoutBatchId })
  nativeMetadataTransaction(repo, run.sessionId, () => {
    repo.database
      .update(agentRuns)
      .set({
        dispatchPhase: phase,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(executorId ? { executorId } : {}),
      })
      .where(eq(agentRuns.id, runId))
      .run()
    if (phase === 'accepted' && !run.delegationId) {
      clearStaleDelegationResumeFailuresTx(
        repo.database,
        run.sessionId,
        runId,
        new Date().toISOString(),
      )
    }
    nativeFact(repo, runId, 'native.dispatch_observed', { phase, nativeSessionId, executorId })
  })
  return repo.createPatch(run.sessionId, { runs: [repo.findRun(runId)!], fanoutBatchId })
}

export function recordNativeEvidence(
  repo: ConversationRepositoryHost,
  result: NativeProbeResult,
  unavailableAction: 'retry' | 'rebuild' = 'rebuild',
): ConversationPatch {
  const evidence = nativeProbeResultSchema.parse(result)
  if (evidence.kind === 'binding_ready') {
    nativeMetadataTransaction(repo, evidence.identity.sessionId, () => {
      const rebuildOpRow = repo.database
        .select({ roleId: nativeRebuildOperations.roleId })
        .from(nativeRebuildOperations)
        .where(
          and(
            eq(nativeRebuildOperations.id, evidence.rebuildId),
            eq(nativeRebuildOperations.sessionId, evidence.identity.sessionId),
            eq(nativeRebuildOperations.agentId, evidence.identity.agentId),
          ),
        )
        .get()
      if (
        rebuildOpRow?.roleId &&
        evidence.identity.roleId &&
        evidence.identity.roleId !== rebuildOpRow.roleId
      ) {
        return
      }
      const targetRoleId =
        rebuildOpRow?.roleId ??
        resolvePersistentRoleId(
          repo.database,
          evidence.identity.sessionId,
          evidence.identity.agentId,
          evidence.identity.roleId,
        ) ??
        `legacy:${evidence.identity.agentId}`
      const receipt = confirmedNativeInitialization(
        repo,
        evidence.identity.sessionId,
        evidence.identity.agentId,
        targetRoleId,
      )
      if (
        !receipt ||
        evidence.identity.runId ||
        evidence.identity.nativeTurnId ||
        evidence.identity.executorId ||
        evidence.identity.requestId !== evidence.rebuildId ||
        receipt.rebuildId !== evidence.rebuildId ||
        receipt.sourceHash !== evidence.sourceHash ||
        receipt.nativeSessionId !== evidence.identity.nativeSessionId ||
        receipt.bindingGeneration !== evidence.identity.bindingGeneration ||
        JSON.stringify(receipt.witness) !== JSON.stringify(evidence.witness)
      )
        throw new RunOperationConflictError(
          'The checked initialization no longer owns this binding.',
        )
      repo.database
        .update(nativeAgentContexts)
        .set({
          continuationState: 'ready',
          state: 'active',
          recoveryReason: null,
          recoveryAction: null,
          recoveryFailureKind: null,
          recoveryFailureMessage: null,
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, evidence.identity.sessionId),
            eq(nativeAgentContexts.roleId, targetRoleId),
            eq(nativeAgentContexts.bindingGeneration, receipt.bindingGeneration),
            eq(nativeAgentContexts.nativeSessionId, receipt.nativeSessionId),
          ),
        )
        .run()

      appendAgentEvent(repo.database, {
        sessionId: evidence.identity.sessionId,
        runId: evidence.rebuildId,
        eventType: 'native.initialization_checked',
        payload: JSON.stringify({
          rebuildId: receipt.rebuildId,
          roleId: targetRoleId,
          bindingGeneration: receipt.bindingGeneration,
          source: evidence.source,
        }),
        createdAt: new Date().toISOString(),
      })
    })
    return repo.createPatch(evidence.identity.sessionId)
  }
  const id = evidence.identity
  const run = id.runId ? repo.findRun(id.runId) : undefined
  const isColdRun = run?.rolePersistence === 'ephemeral_cold'
  const targetRoleId = isColdRun
    ? (run.roleId ?? LEAD_ROLE_ID)
    : (run?.roleId ??
      resolvePersistentRoleId(repo.database, id.sessionId, id.agentId, id.roleId) ??
      LEAD_ROLE_ID)
  const context = isColdRun
    ? undefined
    : nativeContext(repo, id.sessionId, id.agentId, targetRoleId)
  if (id.runId && !run)
    throw new RunOperationConflictError('Native evidence has no recorded Run owner.')
  if (
    run &&
    (run.sessionId !== id.sessionId ||
      run.agentId !== id.agentId ||
      (id.roleId !== undefined && (run.roleId ?? LEAD_ROLE_ID) !== id.roleId) ||
      run.id !== id.requestId ||
      run.bindingGeneration !== id.bindingGeneration ||
      (run.nativeSessionId && run.nativeSessionId !== id.nativeSessionId) ||
      (run.nativeTurnId && id.nativeTurnId && run.nativeTurnId !== id.nativeTurnId) ||
      ('source' in evidence &&
        evidence.source.startsWith('live_') &&
        run.executorId &&
        run.executorId !== id.executorId))
  )
    throw new RunOperationConflictError('Native evidence identity does not match its Run.')
  let retired: string | undefined
  const fanoutBatchId = run ? deliveryBatchId(repo.database, run.id) : undefined
  nativeMetadataTransaction(repo, id.sessionId, () => {
    const currentContext = isColdRun
      ? undefined
      : nativeContext(repo, id.sessionId, id.agentId, targetRoleId)
    const controls =
      !isColdRun &&
      currentContext?.bindingGeneration === id.bindingGeneration &&
      currentContext.nativeSessionId === id.nativeSessionId &&
      (!run || ownsNativeControl(repo, run.id) || isCurrentNativeCursor(repo, run, currentContext))
    if (run && !run.nativeTurnId && id.nativeTurnId)
      repo.database
        .update(agentRuns)
        .set({ nativeTurnId: id.nativeTurnId })
        .where(and(eq(agentRuns.id, run.id), sql`${agentRuns.nativeTurnId} IS NULL`))
        .run()
    if (run)
      nativeFact(repo, run.id, 'native.state_evidence', {
        kind: evidence.kind,
        identity: id,
        ...('source' in evidence ? { source: evidence.source } : {}),
        ...(evidence.kind === 'ended' ? { outcome: evidence.outcome } : {}),
        ...(evidence.kind === 'no_evidence' ? { reason: evidence.reason } : {}),
      })
    if (run && evidence.kind === 'ended') {
      const outcome =
        run.dispatchPhase === 'ended' && run.nativeOutcome === 'completed'
          ? 'completed'
          : evidence.outcome
      const patch = outcome
        ? { nativeOutcome: outcome, dispatchPhase: 'ended' as const }
        : { dispatchPhase: 'ended' as const }
      repo.database.update(agentRuns).set(patch).where(eq(agentRuns.id, run.id)).run()
    }
    if (
      run &&
      ((evidence.kind === 'ended' && evidence.planUnavailable) ||
        ('output' in evidence && evidence.output?.planUnavailable))
    )
      repo.recordWorkflowPlanUnavailable(run.id)
    else if (run && 'output' in evidence && evidence.output?.plan)
      repo.recordWorkflowPlan(run.id, evidence.output.plan)
    else if (run && 'output' in evidence && evidence.output?.retainedPlan)
      repo.recordWorkflowPlanRetained(run.id, evidence.output.retainedPlan)
    if (
      run &&
      'output' in evidence &&
      (evidence.output?.reviewResult || evidence.output?.reviewVerdict)
    )
      repo.recordWorkflowReview(
        run.id,
        evidence.output.reviewResult ?? { verdict: evidence.output.reviewVerdict! },
      )
    if (
      run &&
      'output' in evidence &&
      (evidence.output?.inputResult || evidence.output?.inputOutcome)
    )
      repo.recordWorkflowInputResult(
        run.id,
        evidence.output.inputResult ?? { outcome: evidence.output.inputOutcome! },
      )
    if (!controls) return
    const occupiedPreserved =
      evidence.kind === 'ended' &&
      currentContext?.recoveryFailureKind === 'native_session_occupied' &&
      evidence.source !== 'live_terminal'
    // A missing thread cannot prove an accepted request never ran.
    const uncertain =
      run &&
      !run.nativeOutcome &&
      (run.dispatchPhase === 'possibly_sent' || run.dispatchPhase === 'accepted')
    const state: NativeContinuationState =
      evidence.kind === 'ended' || (evidence.kind === 'missing' && !uncertain)
        ? 'ready'
        : evidence.kind === 'running'
          ? 'responding'
          : evidence.kind === 'waiting_user'
            ? 'waiting_user'
            : 'recovery_required'
    if (state === 'recovery_required')
      retired = repo.retirePendingRoute(id.sessionId, 'native_evidence_unavailable')
    repo.database
      .update(nativeAgentContexts)
      .set({
        continuationState: state,
        recoveryAction:
          state === 'recovery_required'
            ? currentContext.recoveryAction === 'rebuild'
              ? 'rebuild'
              : unavailableAction
            : null,
        recoveryFailureKind:
          evidence.kind === 'missing'
            ? 'context_resume_failed'
            : occupiedPreserved
              ? 'native_session_occupied'
              : null,
        recoveryFailureMessage: null,
        executorId: id.executorId ?? context?.executorId ?? null,
        recoveryReason: occupiedPreserved
          ? 'Another Codex client holds the native writer lock.'
          : evidence.kind === 'missing'
            ? 'context_carryover_pending'
            : evidence.kind === 'no_evidence'
              ? evidence.reason
              : null,
        ...(evidence.kind === 'missing'
          ? { state: 'missing' as const }
          : state !== 'recovery_required'
            ? { state: 'active' as const }
            : {}),
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, id.sessionId),
          eq(nativeAgentContexts.roleId, targetRoleId),
          eq(nativeAgentContexts.bindingGeneration, id.bindingGeneration),
        ),
      )
      .run()
  })
  return repo.createPatch(id.sessionId, {
    fanoutBatchId,
    ...(run ? { runs: [repo.findRun(run.id)!] } : {}),
    messages: retired ? [repo.messageChange(retired, 'metadata')] : [],
  })
}

export function observationUnavailable(
  repo: ConversationRepositoryHost,
  runId: string,
  reason: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The observed Run is unavailable.')
  let retired: string | undefined
  const fanoutBatchId = deliveryBatchId(repo.database, runId)
  let affectedVisibleIds: string[] = []
  nativeMetadataTransaction(repo, run.sessionId, () => {
    if (ownsNativeControl(repo, runId))
      retired = repo.retirePendingRoute(run.sessionId, 'native_observation_unavailable')
    if (
      run.dispatchPhase !== 'ended' &&
      !run.nativeOutcome &&
      run.controlDisposition !== 'abandoned'
    ) {
      repo.database
        .update(agentRuns)
        .set({
          status: 'interrupted',
          failureKind: run.failureKind ?? 'transient_transport',
          failureMessage: run.failureMessage ?? reason.slice(0, 240),
        })
        .where(eq(agentRuns.id, runId))
        .run()
      const affected = repo.database
        .select({ id: conversationMessages.id, isVisible: conversationMessages.isVisible })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.runId, runId),
            eq(conversationMessages.role, 'assistant'),
            ne(conversationMessages.state, 'complete'),
          ),
        )
        .all()
      affectedVisibleIds = affected.filter((item) => item.isVisible).map((item) => item.id)
      preserveMessagesBeforeCutoffMutation(
        repo.database,
        affected.map((item) => item.id),
      )
      repo.database
        .update(conversationMessages)
        .set({ state: 'incomplete' })
        .where(
          and(
            eq(conversationMessages.runId, runId),
            eq(conversationMessages.role, 'assistant'),
            ne(conversationMessages.state, 'complete'),
          ),
        )
        .run()
      for (const item of affected) syncMessageSearchDocTx(repo.database, item.id)
    }
    if (run.rolePersistence !== 'ephemeral_cold' && ownsNativeControl(repo, runId))
      repo.database
        .update(nativeAgentContexts)
        .set({
          continuationState:
            run.nativeOutcome || ['ended', 'not_sent', 'rejected'].includes(run.dispatchPhase ?? '')
              ? 'ready'
              : 'recovery_required',
          recoveryReason:
            run.nativeOutcome || ['ended', 'not_sent', 'rejected'].includes(run.dispatchPhase ?? '')
              ? null
              : reason.slice(0, 240),
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, run.sessionId),
            eq(nativeAgentContexts.roleId, run.roleId ?? LEAD_ROLE_ID),
            eq(nativeAgentContexts.bindingGeneration, run.bindingGeneration ?? 1),
          ),
        )
        .run()
    nativeFact(repo, runId, 'pact.observation_unavailable', { reason: reason.slice(0, 240) })
  })
  const changedMessageIds = [
    ...new Set([...(retired ? [retired] : []), ...affectedVisibleIds]),
  ].slice(0, 4)
  return repo.createPatch(run.sessionId, {
    fanoutBatchId,
    runs: [repo.findRun(runId)!],
    messages: changedMessageIds.map((messageId) => repo.messageChange(messageId, 'metadata')),
  })
}

/** Preserve the durable prefix without promoting it to a complete native answer. */
export function recordOutputFailure(
  repo: ConversationRepositoryHost,
  runId: string,
  failure: { kind: RunFailureKind; message: string },
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The failed output has no Run owner.')
  return repo.database.transaction(() => {
    const latestCut = repo.database
      .select()
      .from(conversationOutputSnapshots)
      .where(eq(conversationOutputSnapshots.runId, runId))
      .orderBy(desc(conversationOutputSnapshots.ordinal))
      .limit(1)
      .get()
    const current = latestCut
      ? latestCut.sourceMessageId
        ? repo.database
            .select({ id: conversationMessages.id, state: conversationMessages.state })
            .from(conversationMessages)
            .where(eq(conversationMessages.id, latestCut.sourceMessageId))
            .get()
        : undefined
      : repo.database
          .select({ id: conversationMessages.id, state: conversationMessages.state })
          .from(conversationMessages)
          .where(
            and(
              eq(conversationMessages.runId, runId),
              eq(conversationMessages.role, 'assistant'),
              eq(conversationMessages.isVisible, true),
            ),
          )
          .orderBy(desc(conversationMessages.sequence))
          .limit(1)
          .get()
    // Only short-circuit when confirmed complete output already exists (idempotent guard for late errors).
    if (hasCompletedRunOutput(repo.database, runId)) return repo.runPatch(runId)
    const fanoutBatchId = deliveryBatchId(repo.database, runId)
    repo.database
      .update(agentRuns)
      .set({ failureKind: failure.kind, failureMessage: failure.message.slice(0, 240) })
      .where(eq(agentRuns.id, runId))
      .run()
    nativeFact(repo, runId, 'pact.output_unavailable', {
      kind: failure.kind,
      reason: failure.message.slice(0, 240),
    })
    if (!current && run.nativeTurnId) {
      if (latestCut || !mayProjectNativeBody(repo, run)) {
        // Never synthesize a fake empty bubble when post-steer output failed before any text
        // arrived or after projection authority ended; pact.output_unavailable drives recovery.
        return repo.createPatch(run.sessionId, { fanoutBatchId, runs: [repo.findRun(runId)!] })
      }
      return repo.commitEvents(
        run.sessionId,
        runId,
        [
          {
            agentId: run.agentId,
            type: 'text.completed',
            turnId: run.nativeTurnId,
            outputId: `${run.id}:assistant`,
            text: '',
          },
        ],
        true,
        'incomplete',
      )
    }
    if (current && current.state !== 'complete' && mayProjectNativeBody(repo, run)) {
      preserveMessagesBeforeCutoffMutation(repo.database, [current.id])
      repo.database
        .update(conversationMessages)
        .set({ state: 'incomplete' })
        .where(eq(conversationMessages.id, current.id))
        .run()
      syncMessageSearchDocTx(repo.database, current.id)
    }
    return repo.createPatch(run.sessionId, {
      fanoutBatchId,
      runs: [repo.findRun(runId)!],
      messages:
        current && mayProjectNativeBody(repo, run)
          ? [repo.messageChange(current.id, 'metadata')]
          : [],
    })
  })
}

/** Binding projection only: a refused local attempt cannot erase the actual native cursor. */
export function isCurrentNativeCursor(
  repo: ConversationRepositoryHost,
  run: AgentRun,
  context: NativeAgentContext,
): boolean {
  const roleId = run.roleId ?? LEAD_ROLE_ID
  return (
    !repo.pendingNativeRebuild(run.sessionId, run.agentId, roleId) &&
    matchesDurableNativeCursor(repo, run, context)
  )
}

/** Durable identity only. A pending candidate fences live control, not its recovery source. */
function matchesDurableNativeCursor(
  repo: ConversationRepositoryHost,
  run: AgentRun,
  context: NativeAgentContext,
): boolean {
  const runRoleId = run.roleId ?? LEAD_ROLE_ID
  const ctxRoleId = context.roleId ?? LEAD_ROLE_ID
  if (
    run.rolePersistence === 'ephemeral_cold' ||
    run.controlDisposition === 'abandoned' ||
    !context.nativeSessionId ||
    context.lastRunId !== run.id ||
    context.sessionId !== run.sessionId ||
    ctxRoleId !== runRoleId ||
    context.agentId !== run.agentId ||
    context.nativeSessionId !== run.nativeSessionId ||
    context.bindingGeneration !== run.bindingGeneration
  )
    return false
  const blocker = repo.database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, run.sessionId),
        eq(agentRuns.roleId, runRoleId),
        eq(agentRuns.rolePersistence, 'persistent'),
        eq(agentRuns.bindingGeneration, run.bindingGeneration ?? 1),
        sql`${agentRuns}.rowid > (SELECT rowid FROM agent_runs WHERE id=${run.id})`,
        sql`(${agentRuns.status} NOT IN ('failed','interrupted') OR ${agentRuns.dispatchPhase} NOT IN ('not_sent','rejected'))`,
      ),
    )
    .limit(1)
    .get()
  return blocker === undefined
}

/** The same recovery owner is used by UI scope and explicit Rebuild. */
export function nativeRecoveryRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  roleId?: string,
  persistentOnly = false,
): AgentRun | undefined {
  const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
  if (!targetRoleId) return undefined
  const context = nativeContext(repo, sessionId, agentId, targetRoleId)
  const cursor = context?.lastRunId ? repo.findRun(context.lastRunId) : undefined
  if (
    cursor &&
    context &&
    !cursor.forkSourceRunId &&
    cursor.nativeSessionId &&
    cursor.dispatchPhase === 'ended' &&
    ['pending', 'unknown'].includes(cursor.nativeEffectsState ?? '') &&
    matchesDurableNativeCursor(repo, cursor, context)
  )
    return cursor
  const unack =
    !context || !context.nativeSessionId
      ? unacknowledgedNativeRun(repo, sessionId, agentId, targetRoleId)
      : undefined
  const filteredUnack =
    persistentOnly && unack?.rolePersistence === 'ephemeral_cold' ? undefined : unack
  return (
    filteredUnack ??
    latestAgentRun(repo, sessionId, agentId, context?.bindingGeneration, targetRoleId)
  )
}

export function latestAgentRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  generation?: number,
  roleId?: string,
): AgentRun | undefined {
  const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
  if (!targetRoleId) return undefined
  const row =
    generation === undefined
      ? repo.sourceQueries.latestRun().get({ sessionId, roleId: targetRoleId, agentId })
      : repo.sourceQueries
          .latestGenerationRun()
          .get({ sessionId, roleId: targetRoleId, agentId, generation })
  return row ? repo.toRun(row) : undefined
}

export function hasCompleteResponse(repo: ConversationRepositoryHost, runId: string): boolean {
  return hasCompletedRunOutput(repo.database, runId)
}

export function hasCompleteBackgroundReport(
  repo: ConversationRepositoryHost,
  runId: string,
): boolean {
  return hasCompletedBackgroundReport(repo.database, runId)
}

export function hasCompleteOutputForSessionIssue(
  repo: ConversationRepositoryHost,
  runId: string,
): boolean {
  return hasCompleteOutputForSessionIssueQuery(repo.database, runId)
}

export function bindingHasUnsettledWork(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  generation: number,
  roleId?: string,
): boolean {
  const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
  if (!targetRoleId) return false
  return Boolean(
    repo.database.get<{ id: string }>(sql`
      SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.sessionId} = ${sessionId} AND ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        AND ${agentRuns.roleId} = ${targetRoleId} AND ${agentRuns.rolePersistence} = 'persistent'
        AND ${agentRuns.bindingGeneration} = ${generation}
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND (${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.nativeOutcome} IS NULL AND ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')))
        AND ${isPersistentTurnNotSupersededSql()}
      LIMIT 1
    `),
  )
}

export type BindingWriteGate =
  | { readonly kind: 'clear' }
  | { readonly kind: 'active'; readonly blockingRunId: string }
  | {
      readonly kind: 'unconfirmed'
      readonly blockingRunId: string
      readonly bindingGeneration: number
      readonly riskFingerprint: string
    }

export function liveLeadBackground(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  const run = repo.findRun(runId)
  return Boolean(
    run &&
    run.sessionId === sessionId &&
    run.roleId === LEAD_ROLE_ID &&
    run.agentId === 'claude' &&
    run.rolePersistence === 'persistent' &&
    !run.delegationId &&
    run.status === 'completed' &&
    run.dispatchPhase === 'ended' &&
    run.nativeOutcome === 'completed' &&
    run.nativeEffectsState === 'pending' &&
    run.controlDisposition === 'retained' &&
    run.executorId &&
    run.nativeSessionId &&
    (!expected ||
      (run.id === expected.runId &&
        run.executorId === expected.executorId &&
        run.nativeSessionId === expected.nativeSessionId &&
        run.bindingGeneration === expected.bindingGeneration)) &&
    !repo.hasCommittedStop(run.id) &&
    ownsBackgroundControl(repo, run.id),
  )
}

export type BindingWriteArgs = [sessionId: string, roleId: string, options?: BindingWriteOptions]

export interface BindingWriteOptions {
  readonly expectedHandoff?: ExpectedBackgroundHandoff | undefined
}

export function readBindingWriteGate(
  repo: ConversationRepositoryHost,
  ...args: BindingWriteArgs
): BindingWriteGate {
  return repo.database.transaction(() => bindingWriteGate(repo, ...args))
}

/** Check the current persistent binding, including generation one before a context exists.
 * Callers creating Runs use this inside their existing write transaction. */
export function bindingWriteGate(
  repo: ConversationRepositoryHost,
  sessionId: string,
  roleId?: string,
  { expectedHandoff }: BindingWriteOptions = {},
): BindingWriteGate {
  const excluded =
    expectedHandoff &&
    roleId === LEAD_ROLE_ID &&
    liveLeadBackground(repo, sessionId, expectedHandoff.runId, expectedHandoff)
      ? expectedHandoff.runId
      : undefined
  const rows = repo.database.all<{
    id: string
    generation: number
    active: number
    phase: string
    effects: string
    executor: string | null
    nativeId: string | null
  }>(sql`
    SELECT id, binding_generation AS generation, dispatch_phase AS phase,
      native_effects_state AS effects, executor_id AS executor, native_session_id AS nativeId,
      (native_effects_state = 'pending' OR status IN ('starting','running','recovering')) AS active
    FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
    WHERE ${agentRuns.sessionId} = ${sessionId} AND ${agentRuns.forkSourceRunId} IS NULL
      AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
        OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
        OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
      AND ${agentRuns.rolePersistence} = 'persistent'
      AND ${agentRuns.controlDisposition} <> 'abandoned'
      ${roleId ? sql`AND ${agentRuns.roleId} = ${roleId}` : sql``}
      ${excluded ? sql`AND ${agentRuns.id} <> ${excluded}` : sql``}
      AND ${agentRuns.bindingGeneration} = coalesce((
        SELECT c.binding_generation FROM ${nativeAgentContexts} c
        WHERE c.session_id = ${agentRuns.sessionId} AND c.role_id = ${agentRuns.roleId}
      ), 1)
      AND ${isPersistentTurnNotSupersededSql()}
    ORDER BY active DESC, rowid DESC
  `)
  const first = rows[0]
  if (!first) return { kind: 'clear' }
  if (first.active) return { kind: 'active', blockingRunId: first.id }
  return {
    kind: 'unconfirmed',
    blockingRunId: first.id,
    bindingGeneration: first.generation,
    riskFingerprint: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
  }
}

// Resume links are cleared on revert. The journal remains authoritative for input ownership.
export function isDelegationResume(repo: ConversationRepositoryHost, runId: string): boolean {
  return Boolean(
    repo.database.get(sql`
    SELECT 1 FROM agent_event_journal
    WHERE run_id=${runId} AND event_type='delegation.lead_resumed' LIMIT 1
  `),
  )
}

export function verifyRebuildReceipt(
  repo: ConversationRepositoryHost,
  id: string,
  sessionId: string,
  agentId: RuntimeAgentId,
  expectedRunId?: string | null,
  roleId?: string,
): void {
  const row = repo.database
    .select({
      sessionId: nativeRebuildOperations.sessionId,
      agentId: nativeRebuildOperations.agentId,
      roleId: nativeRebuildOperations.roleId,
      oldRunId: nativeRebuildOperations.oldRunId,
    })
    .from(nativeRebuildOperations)
    .where(eq(nativeRebuildOperations.id, id))
    .get()
  if (
    !row ||
    row.sessionId !== sessionId ||
    row.agentId !== agentId ||
    (roleId !== undefined && row.roleId !== roleId)
  )
    throw new RunOperationConflictError('The rebuild receipt belongs to another binding.')
  if (expectedRunId !== undefined && row.oldRunId !== expectedRunId)
    throw new RunOperationConflictError('The rebuild receipt belongs to another recovery target.')
}

/**
 * Bounded indexed query returning distinct Session IDs that currently have unsettled native
 * work across the database (active runs, pending/unknown effects, native rebuilds, or fork intents).
 * Callers check `truncated` and fail closed when more than `limit` sessions have unsettled work.
 */
export function listSessionIdsWithNativeWork(
  repo: ConversationRepositoryHost,
  limit = 128,
): { sessionIds: string[]; truncated: boolean } {
  const safeLimit = Math.max(1, Math.min(limit, 256))
  const fetchLimit = safeLimit + 1
  const sessionIds = new Set<string>()
  let truncated = false
  const addId = (id: string | null | undefined): void => {
    if (!id) return
    if (sessionIds.size >= safeLimit && !sessionIds.has(id)) {
      truncated = true
      return
    }
    sessionIds.add(id)
  }

  const runRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${agentRuns.sessionId} AS sessionId
      FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
      LIMIT ${fetchLimit}`,
  )
  if (runRows.length > safeLimit) truncated = true
  for (const row of runRows) addId(row.sessionId)
  if (truncated) return { sessionIds: [...sessionIds], truncated: true }

  const rebuildRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${nativeRebuildOperations.sessionId} AS sessionId
      FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx
      WHERE ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown')
      LIMIT ${fetchLimit}`,
  )
  if (rebuildRows.length > safeLimit) truncated = true
  for (const row of rebuildRows) addId(row.sessionId)
  if (truncated) return { sessionIds: [...sessionIds], truncated: true }

  const forkRows = repo.database.all<{ sessionId: string | null }>(
    sql`SELECT DISTINCT ${sessionForkOperations.sessionId} AS sessionId
      FROM ${nativeForkIntents} INDEXED BY native_fork_intents_work_idx
      INNER JOIN ${sessionForkOperations}
        ON ${sessionForkOperations.id} = ${nativeForkIntents.operationId}
      WHERE ${nativeForkIntents.nativeWorkState} IN ('pending', 'unknown')
      LIMIT ${fetchLimit}`,
  )
  if (forkRows.length > safeLimit) truncated = true
  for (const row of forkRows) {
    addId(row.sessionId)
  }
  return { sessionIds: [...sessionIds], truncated }
}

/**
 * Keyset-paginated indexed query over distinct Session IDs with unsettled native work.
 * Lets workspace-overlap checks scan beyond 128 unrelated historical-unknown sessions
 * using only the partial covering indexes, without triggering a global fail-closed cliff.
 */
export function listSessionIdsWithNativeWorkPage(
  repo: ConversationRepositoryHost,
  limit = 128,
  afterSessionId?: string,
): { sessionIds: string[]; nextCursor?: string } {
  const safeLimit = Math.max(1, Math.min(limit, 256))
  const fetchLimit = safeLimit + 1
  const runRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${agentRuns.sessionId} AS sessionId
      FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        ${afterSessionId ? sql`AND ${agentRuns.sessionId} > ${afterSessionId}` : sql``}
      ORDER BY ${agentRuns.sessionId} ASC
      LIMIT ${fetchLimit}`,
  )
  const rebuildRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${nativeRebuildOperations.sessionId} AS sessionId
      FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx
      WHERE ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown')
        ${afterSessionId ? sql`AND ${nativeRebuildOperations.sessionId} > ${afterSessionId}` : sql``}
      ORDER BY ${nativeRebuildOperations.sessionId} ASC
      LIMIT ${fetchLimit}`,
  )
  const forkRows = repo.database.all<{ sessionId: string | null }>(
    sql`SELECT DISTINCT coalesce(${sessionForkOperations.sessionId}, ${sessionForkOperations.sourceSessionId}) AS sessionId
      FROM ${nativeForkIntents} INDEXED BY native_fork_intents_work_idx
      INNER JOIN ${sessionForkOperations}
        ON ${sessionForkOperations.id} = ${nativeForkIntents.operationId}
      WHERE ${nativeForkIntents.nativeWorkState} IN ('pending', 'unknown')
        ${afterSessionId ? sql`AND coalesce(${sessionForkOperations.sessionId}, ${sessionForkOperations.sourceSessionId}) > ${afterSessionId}` : sql``}
      ORDER BY coalesce(${sessionForkOperations.sessionId}, ${sessionForkOperations.sourceSessionId}) ASC
      LIMIT ${fetchLimit}`,
  )
  const merged = [
    ...new Set([
      ...runRows.map((row) => row.sessionId),
      ...rebuildRows.map((row) => row.sessionId),
      ...forkRows
        .map((row) => row.sessionId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ]),
  ].toSorted()
  const hasMore =
    merged.length > safeLimit ||
    runRows.length > safeLimit ||
    rebuildRows.length > safeLimit ||
    forkRows.length > safeLimit
  const page = merged.slice(0, safeLimit)
  const nextCursor = hasMore && page.length > 0 ? page.at(-1) : undefined
  return nextCursor ? { sessionIds: page, nextCursor } : { sessionIds: page }
}

/** Indexed Project-wide facts, including old bindings whose native work is not settled. */
export function projectHasNativeWork(repo: ConversationRepositoryHost, projectId: string): boolean {
  if (
    repo.database
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(sessionForkOperations, eq(sessionForkOperations.sessionId, sessions.id))
      .innerJoin(nativeForkIntents, eq(nativeForkIntents.operationId, sessionForkOperations.id))
      .where(
        and(
          eq(sessions.projectId, projectId),
          inArray(nativeForkIntents.nativeWorkState, ['pending', 'unknown']),
        ),
      )
      .limit(1)
      .get()
  )
    return true
  const run = repo.database
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        sql`EXISTS (SELECT 1 FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx WHERE ${agentRuns.sessionId} = ${sessions.id} AND ${agentRuns.forkSourceRunId} IS NULL AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned') OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown') OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL)))`,
      ),
    )
    .limit(1)
    .get()
  if (run) return true
  return Boolean(
    repo.database
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          sql`EXISTS (SELECT 1 FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx WHERE ${nativeRebuildOperations.sessionId} = ${sessions.id} AND ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown'))`,
        ),
      )
      .limit(1)
      .get(),
  )
}

/** Same durable blocker used by the send gate and recovery card, including older attempts. */
export function unacknowledgedNativeRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId?: RuntimeAgentId,
  roleId?: string,
): AgentRun | undefined {
  const row = repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        ...(agentId ? [eq(agentRuns.agentId, agentId)] : []),
        ...(roleId ? [eq(agentRuns.roleId, roleId)] : []),
        isNull(agentRuns.forkSourceRunId),
        sql`${agentRuns.controlDisposition} <> 'abandoned'
            AND ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')
            AND ${agentRuns.status} IN ('failed', 'interrupted', 'recovering')
            AND ${agentRuns.nativeOutcome} IS NULL`,
        // Cold runs have independent recovery owners. Only an unsuperseded write
        // can take precedence over the latest turn of an unbound persistent role.
        sql`(${agentRuns.rolePersistence} = 'ephemeral_cold' OR (
              ${agentRuns.turnWriteAccess} = 'write'
              AND NOT EXISTS (SELECT 1 FROM native_agent_contexts c
                WHERE c.session_id = ${agentRuns.sessionId}
                  AND c.role_id = ${agentRuns.roleId}
                  AND (c.native_session_id IS NOT NULL OR c.binding_generation <> ${agentRuns.bindingGeneration}))
              AND ${isPersistentTurnNotSupersededSql()}
            ))`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
    .limit(1)
    .get()
  return row ? repo.toRun(row) : undefined
}

export function unsupersededWriteIssueRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId?: RuntimeAgentId,
  roleId?: string,
): AgentRun | undefined {
  const row = repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(eq(agentRuns.id, unsupersededWriteIssueRunIdSql(sessionId, agentId, roleId)))
    .get()
  return row ? repo.toRun(row) : undefined
}

/** Cold run whose execution ended/interrupted while native background effects remain pending/unknown. */
export function unsettledColdNativeRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId?: RuntimeAgentId,
  excludePendingFanoutBatchId?: string | null,
  excludeRunIds?: readonly string[],
): AgentRun | undefined {
  const row = repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        ...(agentId ? [eq(agentRuns.agentId, agentId)] : []),
        eq(agentRuns.rolePersistence, 'ephemeral_cold'),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
        inArray(agentRuns.status, ['completed', 'failed', 'interrupted', 'recovering']),
        inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
        ...(excludeRunIds?.length ? [notInArray(agentRuns.id, [...excludeRunIds])] : []),
        ...(excludePendingFanoutBatchId
          ? [
              or(
                isNull(agentRuns.fanoutBatchId),
                ne(agentRuns.fanoutBatchId, excludePendingFanoutBatchId),
                ne(agentRuns.nativeEffectsState, 'pending'),
              ),
            ]
          : []),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${agentRuns.nativeEffectsState} = 'pending' THEN 0 ELSE 1 END`,
      desc(agentRuns.createdAt),
      desc(sql`${agentRuns}.rowid`),
    )
    .limit(1)
    .get()
  return row ? repo.toRun(row) : undefined
}

const MAX_COLD_SILENT_RECOVERY_CANDIDATES = 8

/**
 * Bounded indexed query for `ephemeral_cold` runs eligible for silent native recovery or local
 * convergence on session load. Matches the exact predicate of `agent_runs_native_quit_unsettled_idx`
 * so SQLite scans only unsettled runs for the session, covers mid-flight crashed cold runs even when
 * `native_effects_state` stayed `'not_dispatched'`, and excludes already-complete `completed` rows
 * so settled historical runs never crowd out the 8-row scan budget.
 */
export function listSilentColdRecoveryCandidates(
  repo: ConversationRepositoryHost,
  sessionId: string,
  limit = MAX_COLD_SILENT_RECOVERY_CANDIDATES,
): AgentRun[] {
  const normalizedLimit = Number.isFinite(limit)
    ? Math.floor(limit)
    : MAX_COLD_SILENT_RECOVERY_CANDIDATES
  const boundedLimit = Math.max(1, Math.min(MAX_COLD_SILENT_RECOVERY_CANDIDATES, normalizedLimit))
  const idRows = repo.database.all<{ id: string }>(sql`
    WITH candidates(id, created_at, rid) AS (
      SELECT ${agentRuns.id} AS id, ${agentRuns.createdAt} AS created_at, ${agentRuns}.rowid AS rid
      FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        AND ${agentRuns.rolePersistence} = 'ephemeral_cold'
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND ${agentRuns.nativeSessionId} IS NOT NULL
        AND length(trim(${agentRuns.nativeSessionId})) > 0
        AND (${agentRuns.failureKind} IS NULL OR ${agentRuns.failureKind} NOT IN ('user_stopped','lead_cancelled'))
        AND (
          (
            ${agentRuns.status} IN ('failed', 'interrupted', 'recovering')
            AND ${agentRuns.nativeOutcome} IS NULL
            AND (${agentRuns.nativeEffectsReason} = 'pact_restarted' OR ${agentRuns.dispatchPhase} IN ('accepted', 'possibly_sent'))
          )
          OR (
            ${agentRuns.status} IN ('interrupted', 'completed')
            AND ${agentRuns.dispatchPhase} = 'ended'
            AND ${agentRuns.nativeOutcome} = 'completed'
            AND ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
            AND (
              ${agentRuns.status} = 'interrupted'
              OR NOT EXISTS (
                SELECT 1 FROM ${conversationMessages} AS cm
                WHERE cm.session_id = ${agentRuns.sessionId}
                  AND cm.run_id = ${agentRuns.id}
                  AND cm.role = 'assistant'
                  AND cm.is_visible = 1
                  AND cm.state = 'complete'
                  AND length(cm.content) > 0
              )
            )
          )
        )
      UNION
      SELECT ${agentRuns.id} AS id, ${agentRuns.createdAt} AS created_at, ${agentRuns}.rowid AS rid
      FROM ${agentRuns} INDEXED BY agent_runs_cold_output_recovery_idx
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.rolePersistence} = 'ephemeral_cold'
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND ${agentRuns.status} = 'interrupted'
        AND ${agentRuns.dispatchPhase} = 'ended'
        AND ${agentRuns.nativeOutcome} = 'completed'
        AND ${agentRuns.nativeSessionId} IS NOT NULL
        AND length(trim(${agentRuns.nativeSessionId})) > 0
        AND (${agentRuns.failureKind} IS NULL OR ${agentRuns.failureKind} NOT IN ('user_stopped','lead_cancelled'))
    )
    SELECT id FROM candidates
    ORDER BY created_at DESC, rid DESC
    LIMIT ${boundedLimit}
  `)
  if (idRows.length === 0) return []
  const ids = idRows.map((row) => row.id)
  const rows = repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(inArray(agentRuns.id, ids))
    .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
    .all()
  return rows.map((row) => repo.toRun(row))
}

export function nativeContext(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  roleId?: string,
): NativeAgentContext | undefined {
  const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
  if (!targetRoleId) return undefined
  const context = repo.sourceQueries.nativeContext().get({ sessionId, roleId: targetRoleId })
  if (!context || context.agentId !== agentId) return undefined
  return repo.projectNativeContext(context)
}

export function confirmedNativeInitialization(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  roleId?: string,
) {
  const targetRoleId = resolvePersistentRoleId(repo.database, sessionId, agentId, roleId)
  if (!targetRoleId) return undefined
  const context = nativeContext(repo, sessionId, agentId, targetRoleId)
  const operation = repo.lastNativeRebuild(sessionId, agentId, targetRoleId)
  if (
    !context ||
    !context.nativeSessionId ||
    !operation ||
    operation.stage !== 'completed' ||
    !operation.sourceHash ||
    operation.provisionalNativeSessionId !== context.nativeSessionId ||
    operation.oldGeneration + 1 !== context.bindingGeneration ||
    repo.pendingNativeRebuild(sessionId, agentId, targetRoleId)
  )
    return undefined
  const laterRun = repo.database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.roleId, targetRoleId),
        eq(agentRuns.rolePersistence, 'persistent'),
        eq(agentRuns.bindingGeneration, context.bindingGeneration ?? 1),
      ),
    )
    .limit(1)
    .get()
  const witnessRow = repo.database
    .select({ value: nativeRebuildOperations.initializationWitnessJson })
    .from(nativeRebuildOperations)
    .where(eq(nativeRebuildOperations.id, operation.id))
    .get()
  const parsedWitness = witnessRow?.value
    ? nativeInitializationWitnessSchema.safeParse(JSON.parse(witnessRow.value))
    : undefined
  if (parsedWitness && !parsedWitness.success) return undefined
  const witness = parsedWitness?.data
  if (
    ((agentId === 'codex' || agentId === 'agy') && !witness) ||
    (witness &&
      (agentId === 'claude' ||
        witness.nativeSessionId !== context.nativeSessionId ||
        (agentId === 'codex' && witness.kind !== 'codex_rollout_v1') ||
        (agentId === 'agy' &&
          (witness.kind !== 'agy_rebuild_v1' ||
            witness.sourceHash !== operation.sourceHash ||
            witness.stepCount !== 2 ||
            !witness.coldLoadVerifiedAt))))
  )
    return undefined
  return laterRun
    ? undefined
    : {
        rebuildId: operation.id,
        sourceHash: operation.sourceHash,
        nativeSessionId: context.nativeSessionId,
        bindingGeneration: context.bindingGeneration ?? 1,
        ...(witness ? { witness } : {}),
      }
}
