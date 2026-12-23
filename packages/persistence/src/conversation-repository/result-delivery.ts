import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'

import {
  isDelegationResult,
  type AgentRun,
  type DeliveryRevision,
  type DelegationBatchProgress,
  type ResultDelivery,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { resultDeliveries, roleDelegations, sessions } from '../schema/index.js'
import { RunOperationConflictError } from './types.js'

type Tx = ConversationRepositoryHost['database']
type Member = Pick<
  typeof roleDelegations.$inferSelect,
  'sessionId' | 'parentRunId' | 'id' | 'status'
>

export function advanceIntent(tx: Tx, sessionId: string): void {
  tx.update(sessions)
    .set({ intentRevision: sql`${sessions.intentRevision}+1` })
    .where(eq(sessions.id, sessionId))
    .run()
}

export function getResultDelivery(tx: Tx, taskId: string): ResultDelivery | undefined {
  const result = tx
    .select()
    .from(resultDeliveries)
    .where(eq(resultDeliveries.taskId, taskId))
    .orderBy(desc(resultDeliveries.resultRevision))
    .limit(1)
    .get()
  if (result?.leadDeliveryState !== 'superseded') return result
  const partial = tx.get<{ paths: string }>(sql`SELECT e.partial_paths paths FROM role_delegations d
    JOIN workspace_review_evidence e ON e.run_id=d.specialist_run_id
    WHERE d.id=${taskId} AND d.status='cancelled' AND d.capability='write' AND e.partial_paths IS NOT NULL`)
  return partial ? { ...result, partialModifiedPaths: JSON.parse(partial.paths) } : result
}

// Rank only pending results, never retained delivery history. A closed batch wins
// even while another batch's early window is open. The timer owns no claims.
export function nextResultWake(tx: Tx, sessionId: string) {
  return tx.get<{
    batchId: string
    taskId: string
    settledAt: string
    kind: 'all_remaining' | 'on_result'
  }>(sql`
    SELECT d.fanout_batch_id batchId,d.id taskId,d.updated_at settledAt,
      CASE WHEN NOT EXISTS(
        SELECT 1 FROM role_delegations sibling
        WHERE sibling.session_id=d.session_id AND sibling.fanout_batch_id=d.fanout_batch_id
          AND sibling.status<>'cancelled' AND (sibling.status IN ('queued_on_turn','awaiting_approval','approved','running')
            OR json_extract(sibling.clarification_json,'$.status') IN ('pending_lead','pending_user'))
      ) THEN 'all_remaining' ELSE d.delivery_mode END AS kind
    FROM result_deliveries r INDEXED BY result_deliveries_pending_idx
    CROSS JOIN role_delegations d ON d.id=r.task_id AND d.session_id=r.session_id AND d.parent_run_id=r.origin_run_id
    WHERE r.session_id=${sessionId} AND r.lead_delivery_state='pending' AND r.delivery_run_id IS NULL AND r.revoked_at IS NULL
      AND d.fanout_batch_id IS NOT NULL AND d.resume_claimed_at IS NULL AND d.resume_failed_at IS NULL AND d.resume_lead_run_id IS NULL
      AND d.status IN ('completed','declined','failed') AND coalesce(json_extract(d.clarification_json,'$.status'),'') NOT IN ('pending_lead','pending_user')
      AND r.result_revision=(SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=d.id)
      AND kind<>'with_batch'
    ORDER BY kind,d.updated_at,d.id LIMIT 1`)
}

export function latestResultDeliveries(tx: Tx, members: readonly Member[]) {
  if (!members.length) return []
  return tx
    .select()
    .from(resultDeliveries)
    .where(
      and(
        eq(resultDeliveries.sessionId, members[0]!.sessionId),
        inArray(
          resultDeliveries.taskId,
          members.map((r) => r.id),
        ),
        sql`${resultDeliveries.resultRevision}=(SELECT max(d.result_revision) FROM result_deliveries d WHERE d.task_id=${resultDeliveries.taskId})`,
      ),
    )
    .all()
}

type BatchMember = typeof roleDelegations.$inferSelect

// The default is all remaining. An explicit selection is a fence, never a hint.
export function selectDeliveryResults(
  members: readonly BatchMember[],
  latest: readonly ResultDelivery[],
  requested?: readonly DeliveryRevision[],
) {
  const claimMembers = members.filter(
    (m) =>
      isDelegationResult(m) &&
      !m.resumeClaimedAt &&
      !m.resumeFailedAt &&
      !m.resumeLeadRunId &&
      (!requested || requested.some((r) => r.taskId === m.id)),
  )
  const deliveryResults = claimMembers.map((m) => {
    const row = latest.find(
      (r) => r.taskId === m.id && r.sessionId === m.sessionId && r.originRunId === m.parentRunId,
    )
    if (!row || row.leadDeliveryState !== 'pending' || row.deliveryRunId)
      throw new RunOperationConflictError('The selected delegation results are no longer pending.')
    if (
      requested &&
      !requested.some((r) => r.taskId === m.id && r.resultRevision === row.resultRevision)
    )
      throw new RunOperationConflictError('The selected result changed during preparation.')
    return row
  })
  if (requested && (!requested.length || requested.length !== deliveryResults.length))
    throw new RunOperationConflictError('The selected delegation results are no longer pending.')
  return { claimMembers, deliveryResults }
}

export function batchProgress(
  all: readonly BatchMember[],
  latest: readonly ResultDelivery[],
  results: readonly DeliveryRevision[],
): DelegationBatchProgress | undefined {
  const cancelledCount = all.filter((m) => m.status === 'cancelled').length
  if (all.length === results.length + cancelledCount) return undefined
  const stillRunning = all
    .filter((m) => !isDelegationResult(m) && m.status !== 'cancelled')
    .map((m) => ({ taskId: m.id, roleSlug: m.targetRoleSlug }))
  const alreadyDeliveredCount = latest.filter((r) => r.leadDeliveryState === 'accepted').length
  return {
    totalCount: all.length,
    deliveredNow: results.map((r) => r.taskId),
    alreadyDeliveredCount,
    stillRunning,
    cancelledCount,
    pendingCount:
      all.length - results.length - cancelledCount - stillRunning.length - alreadyDeliveredCount,
  }
}

// Cancellations have no delivery row. Their attachment follows the exact
// receipt owner of the results they accompanied, including after a restart.
export function undeliveredCancellations(tx: Tx, members: readonly BatchMember[]) {
  const cancelled = members.filter((m) => m.status === 'cancelled').map((m) => m.id)
  const first = members[0]
  if (!first?.fanoutBatchId || !cancelled.length) return cancelled
  const attached = tx.all<{ id: string }>(sql`SELECT DISTINCT c.value id FROM role_delegations d
    CROSS JOIN result_deliveries r ON r.task_id=d.id AND r.session_id=d.session_id
    CROSS JOIN agent_event_journal e ON e.run_id=r.delivery_run_id AND e.session_id=d.session_id
    CROSS JOIN json_each(e.payload,'$.cancelledDelegationIds') c
    WHERE d.session_id=${first.sessionId} AND d.fanout_batch_id=${first.fanoutBatchId}
      AND r.lead_delivery_state IN ('claimed','accepted','unknown')
      AND e.event_type IN ('delegation.lead_resumed','delegation.cancellations_attached')`)
  return cancelled.filter((id) => !attached.some((a) => a.id === id))
}

// Each Lead consumes at most one batch. Capture before any unsent trigger clears the owner.
export function deliveryBatchId(tx: Tx, runId: string) {
  return tx.get<{ batchId: string }>(sql`SELECT d.fanout_batch_id batchId FROM result_deliveries r
    JOIN role_delegations d ON d.id=r.task_id AND d.session_id=r.session_id
    WHERE r.delivery_run_id=${runId} AND d.fanout_batch_id IS NOT NULL LIMIT 1`)?.batchId
}

export function claimResultDeliveries(
  tx: Tx,
  results: readonly ResultDelivery[],
  runId: string,
  intentRevision: number,
) {
  const first = results[0]
  if (!first) throw new RunOperationConflictError('No result is available for this Lead.')
  const claimed = tx
    .update(resultDeliveries)
    .set({
      leadDeliveryState: 'claimed',
      deliveryRunId: runId,
      deliveryIntentRevision: intentRevision,
    })
    .where(
      and(
        eq(resultDeliveries.sessionId, first.sessionId),
        eq(resultDeliveries.originRunId, first.originRunId),
        sql`(${resultDeliveries.taskId},${resultDeliveries.resultRevision}) IN (${sql.join(
          results.map((r) => sql`(${r.taskId},${r.resultRevision})`),
          sql`,`,
        )})`,
        sql`${resultDeliveries.resultRevision}=(SELECT max(d.result_revision) FROM result_deliveries d WHERE d.task_id=${resultDeliveries.taskId})`,
        isNull(resultDeliveries.revokedAt),
        eq(resultDeliveries.leadDeliveryState, 'pending'),
        isNull(resultDeliveries.deliveryRunId),
      ),
    )
    .returning()
    .all()
  if (
    claimed.length !== results.length ||
    new Set(claimed.map((row) => row.taskId)).size !== results.length
  )
    throw new RunOperationConflictError('The selected delegation results are no longer pending.')
  return claimed
}

export function supersedeResults(tx: Tx, members: readonly Pick<Member, 'id'>[]) {
  if (!members.length) return
  tx.update(resultDeliveries)
    .set({ leadDeliveryState: 'superseded' })
    .where(
      and(
        inArray(
          resultDeliveries.taskId,
          members.map((row) => row.id),
        ),
        eq(resultDeliveries.leadDeliveryState, 'pending'),
      ),
    )
    .run()
}

// A whole-session stop revokes automatic delivery, including a claim made by a
// user turn. Accepted reports are immutable; a later native rejection cannot rearm a revoked row.
export function revokeOrdinaryDeliveries(tx: Tx, sessionId: string) {
  const returning = sql`RETURNING (SELECT d.fanout_batch_id FROM role_delegations d WHERE d.id=task_id) AS batchId`
  type Affected = { batchId: string | null }
  // Preserve the receipt owner while dispatch is uncertain. Later acceptance still wins.
  const uncertain =
    tx.all<Affected>(sql`UPDATE result_deliveries SET revoked_at=${new Date().toISOString()}
    WHERE session_id=${sessionId} AND lead_delivery_state='unknown' AND revoked_at IS NULL AND delivery_run_id IN
      (SELECT id FROM agent_runs WHERE session_id=${sessionId} AND run_purpose='ordinary' AND role_id='lead'
       AND role_persistence='persistent' AND (status IN ('starting','running','recovering') OR native_effects_state='pending'
         OR (failure_kind='user_stopped' AND native_turn_id IS NULL AND native_outcome IS NULL
           AND id=(SELECT id FROM agent_runs WHERE session_id=${sessionId} AND role_id='lead' AND role_persistence='persistent'
             AND run_purpose='ordinary' ORDER BY rowid DESC LIMIT 1)))) ${returning}`)
  const unsent =
    tx.all<Affected>(sql`UPDATE result_deliveries SET lead_delivery_state='superseded',delivery_run_id=NULL,delivery_intent_revision=NULL
    WHERE session_id=${sessionId} AND lead_delivery_state='claimed' AND delivery_run_id IN
      (SELECT id FROM agent_runs WHERE session_id=${sessionId} AND run_purpose='ordinary' AND role_id='lead' AND role_persistence='persistent') ${returning}`)
  return [
    ...new Set([...uncertain, ...unsent].flatMap((row) => (row.batchId ? [row.batchId] : []))),
  ]
}

// Call only after the existing native unsent proof and Stop revocation checks.
export function recoverResultDeliveries(
  tx: Tx,
  runId: string,
  retryable: readonly string[],
  confirmedRejected: boolean,
) {
  const eligible = retryable.length ? inArray(resultDeliveries.taskId, [...retryable]) : sql`0`
  tx.update(resultDeliveries)
    .set({
      deliveryRunId: null,
      deliveryIntentRevision: null,
      leadDeliveryState: sql`CASE WHEN revoked_at IS NULL AND ${eligible} THEN 'pending' ELSE 'superseded' END`,
    })
    .where(
      and(
        eq(resultDeliveries.deliveryRunId, runId),
        confirmedRejected
          ? inArray(resultDeliveries.leadDeliveryState, ['claimed', 'unknown'])
          : eq(resultDeliveries.leadDeliveryState, 'claimed'),
      ),
    )
    .run()
}

export function hasIrreversibleDelivery(tx: Tx, runId: string, confirmedRejected: boolean) {
  return !!tx
    .select({ id: resultDeliveries.taskId })
    .from(resultDeliveries)
    .where(
      and(
        eq(resultDeliveries.deliveryRunId, runId),
        confirmedRejected
          ? eq(resultDeliveries.leadDeliveryState, 'accepted')
          : inArray(resultDeliveries.leadDeliveryState, ['accepted', 'unknown']),
      ),
    )
    .limit(1)
    .get()
}

export function restoreUnsentOrdinaryClaimReadyDeliveriesTx(
  repo: ConversationRepositoryHost,
  transaction: Tx,
  run: AgentRun,
  now: string,
): boolean {
  if (
    run.runPurpose === 'delegation_synthesis' ||
    (run.status !== 'failed' && run.status !== 'interrupted') ||
    (run.dispatchPhase !== 'not_sent' && run.dispatchPhase !== 'rejected') ||
    run.nativeTurnId ||
    run.nativeOutcome ||
    run.failureKind === 'unknown_delivery' ||
    repo.hasCommittedUserStop(run.id) ||
    hasIrreversibleDelivery(transaction, run.id, true)
  ) {
    return false
  }
  const claimed = transaction.all<{ taskId: string; revokedAt: string | null }>(
    sql`SELECT rd.task_id taskId, rd.revoked_at revokedAt FROM result_deliveries rd
        WHERE rd.session_id=${run.sessionId} AND rd.delivery_run_id=${run.id}
          AND rd.lead_delivery_state IN ('claimed', 'unknown')
          AND rd.result_revision=(
            SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=rd.task_id
          )`,
  )
  if (claimed.length === 0) return false
  const taskIds = claimed.map((row) => row.taskId)
  const matchingRows = transaction
    .select({
      id: roleDelegations.id,
      status: roleDelegations.status,
      declineCode: roleDelegations.declineCode,
      resumeLeadRunId: roleDelegations.resumeLeadRunId,
      resumeFailedAt: roleDelegations.resumeFailedAt,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, run.sessionId),
        inArray(roleDelegations.id, taskIds),
        isNull(roleDelegations.resumeLeadRunId),
        isNull(roleDelegations.resumeFailedAt),
        sql`NOT EXISTS (
          SELECT 1 FROM agent_event_journal ev
          WHERE ev.session_id = ${roleDelegations.sessionId}
            AND ev.event_type = 'delegation.resume_revoked_by_stop'
            AND json_extract(ev.payload, '$.delegationId') = ${roleDelegations.id}
        )`,
      ),
    )
    .all()
  const retryableIds = matchingRows
    .filter(
      (row) =>
        isDelegationResult(row) &&
        claimed.some((entry) => entry.taskId === row.id && entry.revokedAt === null),
    )
    .map((row) => row.id)
  recoverResultDeliveries(transaction, run.id, retryableIds, true)
  if (retryableIds.length > 0) {
    transaction
      .update(roleDelegations)
      .set({ resumeClaimedAt: null, updatedAt: now })
      .where(
        and(
          eq(roleDelegations.sessionId, run.sessionId),
          inArray(roleDelegations.id, retryableIds),
          isNull(roleDelegations.resumeLeadRunId),
        ),
      )
      .run()
  }
  transaction.run(
    sql`UPDATE incremental_triages SET lead_run_id=NULL, phase='waiting'
        WHERE session_id=${run.sessionId} AND lead_run_id=${run.id}`,
  )
  return true
}

export function recoverUnsentOrdinaryClaimReadyDeliveries(repo: ConversationRepositoryHost): void {
  const candidates = repo.database.all<{ sessionId: string; runId: string }>(sql`
    SELECT DISTINCT r.session_id sessionId, r.id runId
    FROM result_deliveries rd
    INNER JOIN agent_runs r ON r.id = rd.delivery_run_id AND r.session_id = rd.session_id
    INNER JOIN sessions s ON s.id = r.session_id
    WHERE rd.lead_delivery_state IN ('claimed', 'unknown')
      AND s.status <> 'archived'
      AND s.archived_at IS NULL
      AND r.run_purpose <> 'delegation_synthesis'
      AND r.status IN ('failed', 'interrupted')
      AND r.dispatch_phase IN ('not_sent', 'rejected')
      AND r.native_turn_id IS NULL
      AND r.native_outcome IS NULL
      AND coalesce(r.failure_kind, '') NOT IN ('user_stopped', 'unknown_delivery')
      AND (
        r.native_effects_state IS NULL
        OR r.native_effects_state = 'not_dispatched'
        OR (
          r.native_effects_state = 'settled'
          AND r.native_effects_reason IN (
            'native_turn_not_started',
            'workflow_input_withheld',
            'inherited_background_released'
          )
        )
      )
  `)
  const now = new Date().toISOString()
  for (const candidate of candidates) {
    repo.nativeMetadataTransaction(candidate.sessionId, (transaction) => {
      const run = repo.findRun(candidate.runId)
      if (!run || run.sessionId !== candidate.sessionId) return
      if (restoreUnsentOrdinaryClaimReadyDeliveriesTx(repo, transaction, run, now)) {
        transaction
          .update(sessions)
          .set({ updatedAt: now })
          .where(eq(sessions.id, candidate.sessionId))
          .run()
      }
    })
  }
}
