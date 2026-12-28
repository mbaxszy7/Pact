import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'

import {
  collaborationTaskSchema,
  isDelegationResult,
  type DeliveryRevision,
  CONFIRMED_UNSTARTED_SETTLED_EFFECTS_REASONS,
  isConfirmedUnstartedRunFields,
  MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS,
  type CollaborationTask,
  type ConversationPatch,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentRuns,
  collaborationActionReceipts,
  roleDelegations,
  sessions,
  workflowTurns,
} from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { claimHandoffDeferral, type ResumeRevertDisposition } from './delegation-background.js'
import {
  deliveryBatchId,
  recoverResultDeliveries,
  hasIrreversibleDelivery,
} from './result-delivery.js'
import { activeRunStatuses } from './types.js'

// Once the claim is released, the journal preserves the exact failed set, even if
// two attempts in this batch failed in the same millisecond.
export function recordDeliveryPause(
  tx: ConversationRepositoryHost['database'],
  row: { sessionId: string; parentRunId: string; fanoutBatchId: string | null },
  now: string,
  results: readonly DeliveryRevision[],
  deliveryRunId?: string,
) {
  if (!row.fanoutBatchId || !results.length) return
  appendAgentEvent(tx, {
    sessionId: row.sessionId,
    runId: row.parentRunId,
    eventType: 'delegation.delivery_paused',
    payload: JSON.stringify({
      fanoutBatchId: row.fanoutBatchId,
      deliveryRunId,
      results: results.map(({ taskId, resultRevision }) => ({ taskId, resultRevision })),
    }),
    createdAt: now,
  })
}

/**
 * Atomically reverts a committed Lead resume Run that failed deterministically BEFORE being
 * handed off to RunExecutor/native dispatch (`dispatchPhase === 'not_sent'`, `nativeEffectsState
 * === 'not_dispatched'`). Preserves the failed Run audit row and journal event while clearing
 * `resumeLeadRunId` back to NULL and recording `resumeFailureReason` so explicit `retry_resume`
 * can recover cleanly. Refuses to revert any Run that was already dispatched or has uncertain
 * native effects.
 */
type DbTransaction = Parameters<
  Parameters<ConversationRepositoryHost['database']['transaction']>[0]
>[0]

function isConfirmedUnstartedForResumeRevertFields(
  run: {
    readonly status: string
    readonly failureKind: string | null
    readonly dispatchPhase: string | null
    readonly nativeTurnId: string | null
    readonly nativeOutcome: string | null
    readonly nativeEffectsState: string | null
    readonly nativeEffectsReason: string | null
  },
  requireTerminal: boolean,
): boolean {
  if (isConfirmedUnstartedRunFields(run, requireTerminal)) {
    return true
  }
  return (
    (!requireTerminal || run.status === 'failed' || run.status === 'interrupted') &&
    run.failureKind !== 'user_stopped' &&
    run.failureKind !== 'unknown_delivery' &&
    run.nativeTurnId === null &&
    run.nativeOutcome === null &&
    (run.dispatchPhase === 'not_sent' || run.dispatchPhase === 'rejected') &&
    run.nativeEffectsState === 'settled' &&
    run.nativeEffectsReason === 'inherited_background_released'
  )
}

export function isRunConfirmedUnstartedForResumeRevert(
  host: ConversationRepositoryHost,
  run: {
    readonly id: string
    readonly status: string
    readonly failureKind: string | null
    readonly dispatchPhase: string | null
    readonly nativeTurnId: string | null
    readonly nativeOutcome: string | null
    readonly nativeEffectsState: string | null
    readonly nativeEffectsReason: string | null
  },
  requireTerminal: boolean,
): boolean {
  if (!isConfirmedUnstartedForResumeRevertFields(run, requireTerminal)) {
    return false
  }
  return !host.hasCommittedUserStop(run.id)
}

export function revertUnstartedDelegationResumeLeadRunTx(
  host: ConversationRepositoryHost,
  transaction: DbTransaction,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly delegationId?: string | undefined
    readonly reason: string
    readonly disposition?: ResumeRevertDisposition | undefined
    readonly requireTerminal?: boolean | undefined
  },
): boolean {
  const safeReason =
    input.reason.trim().slice(0, MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS) ||
    'Lead resumption failed before dispatch.'
  const sessionRow = transaction
    .select({ status: sessions.status, archivedAt: sessions.archivedAt })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()
  if (!sessionRow || sessionRow.status === 'archived' || sessionRow.archivedAt !== null) {
    return false
  }
  const run = transaction
    .select({
      id: agentRuns.id,
      sessionId: agentRuns.sessionId,
      status: agentRuns.status,
      runPurpose: agentRuns.runPurpose,
      failureKind: agentRuns.failureKind,
      failureMessage: agentRuns.failureMessage,
      dispatchPhase: agentRuns.dispatchPhase,
      nativeTurnId: agentRuns.nativeTurnId,
      nativeOutcome: agentRuns.nativeOutcome,
      nativeEffectsState: agentRuns.nativeEffectsState,
      nativeEffectsReason: agentRuns.nativeEffectsReason,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
    .get()
  if (
    !run ||
    run.failureKind === 'lead_cancelled' ||
    !isRunConfirmedUnstartedForResumeRevert(host, run, Boolean(input.requireTerminal))
  ) {
    return false
  }
  // A possibly_sent receipt can precede explicit rejection. Require positive
  // non-dispatch evidence before releasing a transient unknown receipt.
  const confirmedRejected =
    (run.dispatchPhase === 'rejected' || run.dispatchPhase === 'not_sent') &&
    (run.nativeEffectsState === 'not_dispatched' || run.nativeEffectsState === 'settled')
  if (hasIrreversibleDelivery(transaction, run.id, confirmedRejected)) return false
  const matchingDelegations = transaction
    .select({
      id: roleDelegations.id,
      status: roleDelegations.status,
      capability: roleDelegations.capability,
      declineCode: roleDelegations.declineCode,
      parentRunId: roleDelegations.parentRunId,
      fanoutBatchId: roleDelegations.fanoutBatchId,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, input.sessionId),
        eq(roleDelegations.resumeLeadRunId, input.runId),
      ),
    )
    .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
    .all()
  if (
    !matchingDelegations.length ||
    (input.delegationId && !matchingDelegations.some((m) => m.id === input.delegationId))
  )
    return false
  const owned = transaction.all<
    DeliveryRevision & { revokedAt: string | null }
  >(sql`SELECT task_id taskId,result_revision resultRevision,revoked_at revokedAt FROM result_deliveries r
    WHERE r.delivery_run_id=${run.id} AND r.session_id=${input.sessionId} AND (r.lead_delivery_state='claimed' OR (${confirmedRejected ? 1 : 0}=1 AND r.lead_delivery_state='unknown'))
      AND r.result_revision=(SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=r.task_id)`)
  if (
    matchingDelegations.some((m) => isDelegationResult(m) && !owned.some((r) => r.taskId === m.id))
  )
    return false
  const freshness = input.disposition === 'defer_freshness'
  if (
    freshness &&
    (run.runPurpose !== 'delegation_synthesis' ||
      run.dispatchPhase !== 'not_sent' ||
      run.nativeEffectsState !== 'not_dispatched' ||
      host.hasCommittedUserStop(matchingDelegations[0]!.parentRunId))
  )
    return false
  const yieldUser = input.disposition === 'yield_user'
  if (
    yieldUser &&
    matchingDelegations.some((t) => t.capability !== 'read_only' || !t.fanoutBatchId)
  )
    return false
  const now = new Date().toISOString()
  transaction
    .update(agentRuns)
    .set({
      status: 'failed',
      failureKind: run.failureKind ?? 'runtime_incompatible',
      failureMessage: run.failureMessage ?? safeReason,
      updatedAt: now,
    })
    .where(eq(agentRuns.id, input.runId))
    .run()

  // Clear only this delivery Run's links and stamp
  // retryable `resumeFailedAt` ONLY on recoverable terminal members not revoked by Stop.
  const allMatchedIds = matchingDelegations.map((row) => row.id)
  transaction
    .update(roleDelegations)
    .set({
      resumeLeadRunId: null,
      resumeClaimedAt: now,
      resumeFailedAt: null,
      resumeFailureReason: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(roleDelegations.sessionId, input.sessionId),
        inArray(roleDelegations.id, allMatchedIds),
      ),
    )
    .run()

  // Stopped rows still belong to this Run until recovery releases them as superseded.
  const recoverableIds = matchingDelegations
    .filter(
      (row) =>
        isDelegationResult(row) && owned.some((r) => r.taskId === row.id && r.revokedAt === null),
    )
    .map((row) => row.id)
  const first = matchingDelegations[0]!
  const defer =
    recoverableIds.length > 0 &&
    (freshness ||
      yieldUser ||
      (input.disposition === 'defer_handoff' &&
        claimHandoffDeferral(host, run, first.parentRunId, first.fanoutBatchId ?? first.id, now)))
  let waitingId: string | undefined
  let reissuedRetryCount = 0
  if (owned.length > 0) {
    const reissuedRows = transaction
      .update(roleDelegations)
      .set({
        resumeClaimedAt: defer ? null : now,
        resumeFailedAt: defer ? null : now,
        resumeFailureReason: defer ? null : safeReason,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, input.sessionId),
          inArray(roleDelegations.id, recoverableIds),
          sql`NOT EXISTS (
            SELECT 1 FROM agent_event_journal ev
            WHERE ev.session_id = ${roleDelegations.sessionId}
              AND ev.event_type = 'delegation.resume_revoked_by_stop'
              AND json_extract(ev.payload, '$.delegationId') = ${roleDelegations.id}
          )`,
        ),
      )
      .returning({ id: roleDelegations.id })
      .all()
    // The next synthesis gets a new Run ID. Pin the read-only decision to the
    // returned result revisions, even if the competing writer has already exited.
    if (freshness && reissuedRows.length) {
      waitingId = reissuedRows[0]!.id
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId: first.parentRunId,
        eventType: 'delegation.freshness_deferred',
        payload: JSON.stringify({
          resumeRunId: run.id,
          results: owned
            .filter((r) => reissuedRows.some((member) => member.id === r.taskId))
            .map(({ taskId, resultRevision }) => ({ taskId, resultRevision })),
        }),
        createdAt: now,
      })
    }
    if (!defer && first.fanoutBatchId) {
      recordDeliveryPause(
        transaction,
        { ...first, sessionId: input.sessionId },
        now,
        owned.filter((r) => reissuedRows.some((m) => m.id === r.taskId)),
        run.id,
      )
    }
    recoverResultDeliveries(
      transaction,
      run.id,
      reissuedRows.map((row) => row.id),
      confirmedRejected,
    )
    transaction.run(
      sql`UPDATE incremental_triages SET lead_run_id=NULL,phase='waiting' WHERE session_id=${input.sessionId} AND batch_id=${first.fanoutBatchId ?? null} AND lead_run_id=${run.id}`,
    )
    reissuedRetryCount = reissuedRows.length
  }

  // Mark the unstarted workflow turn settled with a terminal historical snapshot (matching
  // `finishCollaboration`) & cancel its bound action receipt so historical views never read
  // `status = 'running'` for a reverted unstarted attempt.
  const unstartedWfTurn = transaction
    .select({ stateJson: workflowTurns.stateJson })
    .from(workflowTurns)
    .where(and(eq(workflowTurns.runId, input.runId), eq(workflowTurns.applied, false)))
    .get()
  if (unstartedWfTurn) {
    let terminalStateJson = unstartedWfTurn.stateJson
    try {
      const frozenSnapshot = collaborationTaskSchema.parse(JSON.parse(unstartedWfTurn.stateJson))
      const terminalSnapshot: CollaborationTask = {
        ...frozenSnapshot,
        status: 'failed',
        automation: 'paused',
        pauseReason: reissuedRetryCount > 0 ? 'failure' : 'stopped',
        awaitingDelegationId: undefined,
        notice: reissuedRetryCount > 0 ? safeReason : undefined,
        revision: frozenSnapshot.revision + 1,
      }
      terminalStateJson = JSON.stringify(terminalSnapshot)
    } catch {
      /* Preserve existing JSON if unparseable. */
    }
    transaction
      .update(workflowTurns)
      .set({ applied: true, stateJson: terminalStateJson })
      .where(and(eq(workflowTurns.runId, input.runId), eq(workflowTurns.applied, false)))
      .run()
  }
  transaction
    .update(collaborationActionReceipts)
    .set({ state: 'cancelled', active: false, updatedAt: now })
    .where(
      and(
        eq(collaborationActionReceipts.sessionId, input.sessionId),
        eq(collaborationActionReceipts.boundRunId, input.runId),
      ),
    )
    .run()

  const remainingActive = transaction
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, input.sessionId),
        inArray(agentRuns.status, [...activeRunStatuses]),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
      ),
    )
    .limit(1)
    .get()
  if (!remainingActive) {
    transaction
      .update(sessions)
      .set({ status: 'idle', updatedAt: now })
      .where(
        and(
          eq(sessions.id, input.sessionId),
          ne(sessions.status, 'archived'),
          isNull(sessions.archivedAt),
        ),
      )
      .run()
  }

  // Restore the workflow task's parent run anchor & parent frozen authorization ONLY if this
  // exact unstarted Lead Run still owns `task.runId` (never clobbering a newer workflow task).
  const task = collaboration(host, input.sessionId)
  const targetParentRunId = matchingDelegations[0]!.parentRunId
  if (task && task.status !== 'complete' && task.runId === input.runId) {
    const parentAuthorization = host.collaborationTurnAuthorization(targetParentRunId)
    saveCollaboration(host, {
      ...task,
      runId: targetParentRunId,
      authorization: parentAuthorization,
      awaitingDelegationId: waitingId,
      status: waitingId || !reissuedRetryCount ? 'waiting' : 'failed',
      automation: waitingId ? task.automation : 'paused',
      pauseReason: waitingId ? task.pauseReason : reissuedRetryCount > 0 ? 'failure' : 'stopped',
      notice: !waitingId && reissuedRetryCount > 0 ? safeReason : undefined,
      revision: task.revision + 1,
    })
  }
  appendAgentEvent(transaction, {
    sessionId: input.sessionId,
    runId: input.runId,
    eventType: 'delegation.lead_resume_reverted_unstarted',
    payload: JSON.stringify({
      delegationId: input.delegationId ?? matchingDelegations[0]!.id,
      batchDelegationIds: allMatchedIds,
      disposition: defer ? input.disposition : 'manual_retry',
      reason: safeReason,
    }),
    createdAt: now,
  })
  return true
}

export function revertUnstartedDelegationResumeLeadRun(
  host: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly delegationId?: string | undefined
    readonly reason: string
    readonly disposition?: ResumeRevertDisposition | undefined
    readonly requireTerminal?: boolean | undefined
  },
): { readonly reverted: boolean; readonly patch?: ConversationPatch | undefined } {
  const fanoutBatchId = deliveryBatchId(host.database, input.runId)
  const reverted = host.database.transaction((transaction) =>
    revertUnstartedDelegationResumeLeadRunTx(host, transaction, input),
  )
  if (!reverted) return { reverted: false }
  const run = host.findRun(input.runId)
  return {
    reverted: true,
    patch: host.metadataPatch(input.sessionId, { fanoutBatchId, extraRunIds: run ? [run.id] : [] }),
  }
}

/**
 * Cold-start recovery companion: reverts any active (non-archived) delegation batch whose
 * `resumeLeadRunId` points to a terminated, confirmed-unstarted Lead Run so explicit retry remains
 * available across restart identically to synchronous pre-dispatch failure.
 */
export function recoverUnstartedDelegationResumeLeadRuns(host: ConversationRepositoryHost): void {
  const candidates = host.database
    .selectDistinct({
      sessionId: roleDelegations.sessionId,
      runId: roleDelegations.resumeLeadRunId,
    })
    .from(roleDelegations)
    .innerJoin(agentRuns, eq(agentRuns.id, roleDelegations.resumeLeadRunId))
    .innerJoin(sessions, eq(sessions.id, roleDelegations.sessionId))
    .where(
      and(
        isNotNull(roleDelegations.resumeLeadRunId),
        ne(sessions.status, 'archived'),
        isNull(sessions.archivedAt),
        inArray(agentRuns.status, ['failed', 'interrupted']),
        isNull(agentRuns.nativeTurnId),
        isNull(agentRuns.nativeOutcome),
        or(
          isNull(agentRuns.dispatchPhase),
          inArray(agentRuns.dispatchPhase, ['not_sent', 'rejected']),
        ),
        or(
          isNull(agentRuns.nativeEffectsState),
          eq(agentRuns.nativeEffectsState, 'not_dispatched'),
          and(
            eq(agentRuns.nativeEffectsState, 'settled'),
            inArray(agentRuns.dispatchPhase, ['not_sent', 'rejected']),
            inArray(agentRuns.nativeEffectsReason, [
              ...CONFIRMED_UNSTARTED_SETTLED_EFFECTS_REASONS,
              'inherited_background_released',
            ]),
          ),
        ),
      ),
    )
    .all()
  for (const item of candidates) {
    if (!item.runId) continue
    host.database.transaction((transaction) => {
      revertUnstartedDelegationResumeLeadRunTx(host, transaction, {
        sessionId: item.sessionId,
        runId: item.runId!,
        reason: 'restart_interrupted',
        requireTerminal: true,
      })
    })
  }
}
