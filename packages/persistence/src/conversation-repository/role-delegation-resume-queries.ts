import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  collaborationTaskSchema,
  delegationOutcomeSchema,
  type DelegationOutcome,
  type DelegationOutcomeCode,
  type DelegationOutcomeKind,
  isDelegationResult,
  isDelegationEntryUnsettled,
  delegationPermissionMode,
  CONFIRMED_UNSTARTED_SETTLED_EFFECTS_REASONS,
  decodeDelegationResumeFailure,
  isConfirmedUnstartedRunFields,
  LEAD_ROLE_ID,
  MAX_DELEGATION_MICRO_LEDGER_BYTES,
  MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS,
  projectAssistantDisplayText,
  utf8ByteLength,
  type AgentRun,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type ConversationPatch,
  type RoleDelegationSummary,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffSourceRef } from './types.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentRuns,
  collaborationActionReceipts,
  collaborationInputs,
  conversationInputBatches,
  roleDelegations,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { handoffRange } from './context-engine-queries.js'
import {
  claimHandoffDeferral,
  handoffKey,
  admitsDelegationBackground,
  type ResumeRevertDisposition,
} from './delegation-background.js'
import { freezeReportRef } from './delegation-report-queries.js'
import { unstartedWriteFilter } from './delegation-user-input.js'
import {
  parseDelegationClarification,
  restoreTailClarificationTx,
} from './fanout-delegation-queries.js'
import { claimTriageNotes } from './incremental-triage-queries.js'
import { clearPassiveLeadRecoveryForManualResumeTx } from './native-recovery-block-queries.js'
import {
  claimResultDeliveries,
  recoverResultDeliveries,
  hasAcceptedDelivery,
  supersedeResults,
  revokeOrdinaryDeliveries,
  getResultDelivery,
} from './result-delivery.js'
import { briefConflictOutcome } from './role-delegation-audit-queries.js'
import {
  countRootDelegationUsage,
  MAX_RESULT_SUMMARY_CHARS,
  clearAwaitingDelegationOnPlanTx,
  delegationSummaryColumns,
  ensureRootUserBatchGrantTx,
  isLeadRunSupersededTx,
  repointOrClearAwaitingDelegationOnPlanTx,
  toDelegationRecord,
  toDelegationSummary,
  type StoredRoleDelegationRecord,
} from './role-delegation-queries.js'
import {
  activeRunStatuses,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffTooLargeError,
  RunOperationConflictError,
} from './types.js'

export { clearStaleDelegationResumeFailuresTx } from './helpers.js'

function isDelegationUnsettled(row: typeof roleDelegations.$inferSelect): boolean {
  return isDelegationEntryUnsettled({
    status: row.status,
    clarification: parseDelegationClarification(row.clarificationJson),
  })
}

/**
 * CAS at-most-once Lead resumption after a settled/declined/failed delegation (Invariant I6).
 * Reuses `root_user_message_id` with ZERO pseudo user messages and seamlessly resumes
 * Phase 1 `/plan` drafting when `task.awaitingDelegationId === delegation.id`.
 */
/**
 * Returns ALL non-abandoned, non-fork `agent_runs` belonging to a delegation or fan-out batch
 * whose `nativeEffectsState` is `pending` or `unknown` — including earlier specialist attempts
 * that were superseded by clarification/re-dispatch after `specialist_run_id` was cleared.
 */
export function listUnsettledRunsForDelegationBatch(
  host: ConversationRepositoryHost,
  sessionId: string,
  scope: {
    readonly fanoutBatchId?: string | null | undefined
    readonly delegationIds?: readonly string[] | undefined
    readonly runIds?: readonly string[] | undefined
  },
): ReadonlyArray<{
  readonly id: string
  readonly nativeEffectsState: 'pending' | 'unknown'
}> {
  const predicates = [
    ...(scope.fanoutBatchId ? [eq(agentRuns.fanoutBatchId, scope.fanoutBatchId)] : []),
    ...(scope.delegationIds?.length
      ? [inArray(agentRuns.delegationId, [...scope.delegationIds])]
      : []),
    ...(scope.runIds?.length ? [inArray(agentRuns.id, [...scope.runIds])] : []),
  ]
  if (predicates.length === 0) return []
  const rows = host.database
    .select({
      id: agentRuns.id,
      nativeEffectsState: agentRuns.nativeEffectsState,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        isNull(agentRuns.forkSourceRunId),
        ne(agentRuns.controlDisposition, 'abandoned'),
        inArray(agentRuns.nativeEffectsState, ['pending', 'unknown']),
        or(...predicates),
      ),
    )
    .all()
  return rows.filter(
    (
      row,
    ): row is {
      readonly id: string
      readonly nativeEffectsState: 'pending' | 'unknown'
    } => row.nativeEffectsState === 'pending' || row.nativeEffectsState === 'unknown',
  )
}

// SQL counterpart of isDelegationResult for updates, including recovery/Stop.
const deliverableStatus = inArray(roleDelegations.status, ['completed', 'declined', 'failed'])

function deliveryParentExpired(
  host: ConversationRepositoryHost,
  transaction: ConversationRepositoryHost['database'],
  row: typeof roleDelegations.$inferSelect,
) {
  const parent = host.findRun(row.parentRunId)
  if (!parent || parent.status !== 'completed') return true
  // A user may decline a pending approval after explicitly switching the
  // Lead CLI. Only that particular decision can authorize the new binding.
  const decision =
    row.status === 'declined' && row.declineCode === 'user_declined'
      ? transaction.get<{ agentId: AgentRun['agentId']; bindingGeneration: number }>(sql`
      SELECT json_extract(payload,'$.lead.agentId') AS agentId, json_extract(payload,'$.lead.bindingGeneration') AS bindingGeneration
      FROM agent_event_journal WHERE run_id=${row.parentRunId} AND event_type='delegation.declined'
        AND json_extract(payload,'$.delegationId')=${row.id}
      ORDER BY sequence DESC LIMIT 1`)
      : undefined
  return isLeadRunSupersededTx(
    host,
    transaction,
    decision?.agentId && decision.agentId !== parent.agentId && decision.bindingGeneration
      ? { ...parent, agentId: decision.agentId, bindingGeneration: decision.bindingGeneration }
      : parent,
    { retryDeliveryFor: row.id },
  )
}

function hasSupersededParent(
  rows: readonly (typeof roleDelegations.$inferSelect)[],
  parentRunId: string,
): boolean {
  return rows.some(
    (row) =>
      row.parentRunId === parentRunId &&
      row.status === 'cancelled' &&
      row.declineCode === 'turn_superseded',
  )
}

export function beginDelegationResumeLeadRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
    readonly yieldOnly?: boolean | undefined
    readonly writerActiveReadOnly?: boolean
    readonly expectedResultRevision?: number | undefined
    readonly expectedHandoff?: import('@pact/contracts').ExpectedBackgroundHandoff | undefined
    readonly trigger?: 'automatic' | 'manual_retry'
  },
):
  | {
      readonly run: AgentRun
      readonly intentChanged: boolean
      readonly delegation: StoredRoleDelegationRecord
      readonly delegationOutcome?: DelegationOutcome | undefined
      readonly patch: ConversationPatch
      readonly reportRef?: import('@pact/contracts').CollaborationDocument | undefined
      readonly batchDelegations?:
        | ReadonlyArray<{
            readonly delegation: StoredRoleDelegationRecord
            readonly reportRef?: import('@pact/contracts').CollaborationDocument | undefined
          }>
        | undefined
      readonly collaboration?: CollaborationTask | undefined
      readonly collaborationAuthorization?: CollaborationTurnAuthorization | undefined
    }
  | undefined {
  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES) {
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
  }
  const claimed = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const candidate = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!candidate) return undefined
    if (
      input.expectedResultRevision !== undefined &&
      getResultDelivery(transaction, candidate.id)?.resultRevision !== input.expectedResultRevision
    )
      throw new RunOperationConflictError('The selected result changed during preparation.')

    let delegation: typeof roleDelegations.$inferSelect | undefined
    let batchRows: Array<typeof roleDelegations.$inferSelect> = []

    // Include earlier attempts even after clarification replaces specialistRunId.
    const canClaim = (rows: typeof batchRows): boolean => {
      const unsettled = listUnsettledRunsForDelegationBatch(host, candidate.sessionId, {
        fanoutBatchId: candidate.fanoutBatchId,
        delegationIds: rows.map((row) => row.id),
        runIds: rows.flatMap((row) => (row.specialistRunId ? [row.specialistRunId] : [])),
      })
      if (unsettled.some((run) => run.nativeEffectsState === 'pending')) return false
      if (!input.yieldOnly && unsettled.length) {
        if (input.trigger !== 'manual_retry' || input.expectedHandoff) {
          throw new RunOperationConflictError(
            'Background work in this delegation could not be confirmed before resuming Lead.',
          )
        }
      }
      return true
    }

    if (candidate.fanoutBatchId) {
      const siblings = transaction
        .select()
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.sessionId, candidate.sessionId),
            eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
          ),
        )
        .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
        .all()
      if (siblings.length === 0) return undefined
      // Durable Fan-Out Barrier: wait until EVERY sibling in the batch has settled AND
      // no sibling is waiting on Lead or user clarification.
      if (siblings.some(isDelegationUnsettled)) return undefined

      // A superseded parent invalidates delivery even for siblings that finished earlier.
      // Keep their reports and never transfer them to the new Lead binding.
      if (
        !siblings.some(isDelegationResult) ||
        hasSupersededParent(siblings, candidate.parentRunId)
      ) {
        supersedeResults(transaction, siblings)
        transaction
          .update(roleDelegations)
          .set({ resumeClaimedAt: now, updatedAt: now })
          .where(
            and(
              eq(roleDelegations.sessionId, candidate.sessionId),
              eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
              isNull(roleDelegations.resumeClaimedAt),
            ),
          )
          .run()
        return undefined
      }

      // If any sibling already owns a committed Lead resume run, never create a duplicate.
      if (siblings.some((row) => row.resumeLeadRunId !== null)) {
        return undefined
      }

      // Batch-wide explicit-retry hold (restart pause, loop breaker pause, or workspace-record
      // failure `suppressLeadResume`): a newly settled sibling must NOT bypass another sibling's
      // active pause/suppression hold; propagate the batch hold and wait for explicit retry.
      const heldSibling = siblings.find(
        (row) =>
          isDelegationResult(row) && row.resumeFailedAt !== null && row.resumeLeadRunId === null,
      )
      const batchBreakerPaused = isDelegationBatchBreakerPausedTx(
        transaction,
        candidate.sessionId,
        {
          fanoutBatchId: candidate.fanoutBatchId,
          delegationId: candidate.id,
        },
      )
      if (heldSibling || batchBreakerPaused) {
        const heldReason =
          heldSibling?.resumeFailureReason ??
          (batchBreakerPaused ? 'loop_breaker_paused' : 'Lead resumption paused; retry when ready.')
        const heldFailedAt = heldSibling?.resumeFailedAt ?? now
        transaction
          .update(roleDelegations)
          .set({
            resumeClaimedAt: now,
            resumeFailedAt: heldFailedAt,
            resumeFailureReason: heldReason,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.sessionId, candidate.sessionId),
              eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
              deliverableStatus,
              isNull(roleDelegations.resumeLeadRunId),
              isNull(roleDelegations.resumeFailedAt),
            ),
          )
          .run()
        const taskForHold = collaboration(host, candidate.sessionId)
        if (
          taskForHold &&
          !taskForHold.ending &&
          taskForHold.status !== 'complete' &&
          taskForHold.awaitingDelegationId &&
          siblings.some((row) => row.id === taskForHold.awaitingDelegationId)
        ) {
          const keepRestartPause =
            taskForHold.automation === 'paused' && taskForHold.pauseReason === 'restart'
          saveCollaboration(host, {
            ...taskForHold,
            awaitingDelegationId: undefined,
            ...(keepRestartPause
              ? !taskForHold.openMode
                ? { nextStage: 'plan' as const }
                : {}
              : {
                  status: 'failed' as const,
                  automation: 'paused' as const,
                  pauseReason: 'failure' as const,
                  notice: heldReason,
                }),
            revision: taskForHold.revision + 1,
          })
        }
        return undefined
      }

      // Whole-session Stop revocation check: if any recoverable sibling in this batch already had
      // its resume revoked by Stop, never let another sibling auto-resume the stopped batch.
      const stopRevokedRow = transaction.get<{ id: string }>(sql`
        SELECT d.id FROM role_delegations d
        WHERE d.session_id = ${candidate.sessionId}
          AND d.fanout_batch_id = ${candidate.fanoutBatchId}
          AND d.status IN ('completed', 'declined', 'failed')
          AND EXISTS (
            SELECT 1 FROM agent_event_journal ev
            WHERE ev.session_id = d.session_id
              AND ev.event_type = 'delegation.resume_revoked_by_stop'
              AND json_extract(ev.payload, '$.delegationId') = d.id
          )
        LIMIT 1
      `)
      if (stopRevokedRow) {
        supersedeResults(transaction, siblings)
        transaction
          .update(roleDelegations)
          .set({ resumeClaimedAt: now, updatedAt: now })
          .where(
            and(
              eq(roleDelegations.sessionId, candidate.sessionId),
              eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
              isNull(roleDelegations.resumeClaimedAt),
            ),
          )
          .run()
        return undefined
      }

      if (!canClaim(siblings)) return undefined

      const claimedSiblings = transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            eq(roleDelegations.sessionId, candidate.sessionId),
            eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
            isNull(roleDelegations.resumeClaimedAt),
            inArray(roleDelegations.status, ['completed', 'declined', 'failed', 'cancelled']),
          ),
        )
        .returning()
        .all()
      if (claimedSiblings.length === 0) return undefined
      batchRows = siblings.map(
        (row) => claimedSiblings.find((claimedRow) => claimedRow.id === row.id) ?? row,
      )
      delegation =
        batchRows.find((row) => row.id === candidate.id && row.status !== 'cancelled') ??
        batchRows.find((row) => row.status !== 'cancelled') ??
        claimedSiblings.find(isDelegationResult)
    } else {
      const clar = parseDelegationClarification(candidate.clarificationJson)
      if (clar?.status === 'pending_lead' || clar?.status === 'pending_user') {
        return undefined
      }
      if (!canClaim([candidate])) return undefined
      delegation = transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            eq(roleDelegations.id, input.delegationId),
            isNull(roleDelegations.resumeClaimedAt),
            deliverableStatus,
          ),
        )
        .returning()
        .get()
      if (delegation) batchRows = [delegation]
    }
    if (!delegation) return undefined
    if (deliveryParentExpired(host, transaction, delegation)) {
      supersedeResults(transaction, batchRows)
      return undefined
    }

    const activeRun = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, delegation.sessionId),
          inArray(agentRuns.status, [...activeRunStatuses]),
          ne(agentRuns.controlDisposition, 'abandoned'),
          isNull(agentRuns.forkSourceRunId),
        ),
      )
      .get()
    if (activeRun) {
      throw new RunOperationConflictError('This Session already has an active Run.')
    }

    const session = transaction
      .select({
        id: sessions.id,
        intentRevision: sessions.intentRevision,
        parentSessionId: sessions.parentSessionId,
        status: sessions.status,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, delegation.sessionId))
      .get()
    if (!session || session.status === 'archived') {
      supersedeResults(transaction, batchRows)
      return undefined
    }

    const revRow = transaction
      .select({
        leadAgentId: sessionSettingsRevisions.leadAgentId,
        leadModel: sessionSettingsRevisions.leadModel,
        leadEffort: sessionSettingsRevisions.leadEffort,
        leadSpeed: sessionSettingsRevisions.leadSpeed,
        leadCapability: sessionSettingsRevisions.leadCapability,
        leadPermissionMode: sessionSettingsRevisions.leadPermissionMode,
      })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, delegation.sessionId),
          eq(sessionSettingsRevisions.revision, session.settingsRevision),
        ),
      )
      .get()
    if (!revRow) {
      throw new RunOperationConflictError('The Session Lead settings revision is unavailable.')
    }

    const runId = randomUUID()
    const currentTask = collaboration(host, delegation.sessionId)
    const parentWfTurn = transaction
      .select({
        taskId: workflowTurns.taskId,
        planBodyId: workflowTurns.planBodyId,
        planNativeId: workflowTurns.planNativeId,
        verdict: workflowTurns.verdict,
      })
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, delegation.parentRunId))
      .get()
    const batchIds = batchRows.map((row) => row.id)
    const awaitingMatch = currentTask?.awaitingDelegationId
      ? batchRows.find((row) => row.id === currentTask.awaitingDelegationId)
      : undefined
    const resumingAwaitingTask = Boolean(
      currentTask && !currentTask.ending && currentTask.status === 'waiting' && awaitingMatch,
    )
    // G1-2: If the parent Run was a workflow turn whose Plan, decision, capture failure, or next
    // stage already settled (e.g. late Plan recovered while delegation was `declined`), never
    // overwrite `plan_review` or spawn a detached non-workflow Lead Run; only clear stale awaitingId.
    if (parentWfTurn) {
      const parentWorkflowProgressed =
        !resumingAwaitingTask ||
        !currentTask ||
        currentTask.id !== parentWfTurn.taskId ||
        currentTask.nextStage === 'plan_review' ||
        parentWfTurn.planBodyId !== null ||
        parentWfTurn.planNativeId !== null ||
        parentWfTurn.verdict !== null ||
        host.workflowPlanSettled(delegation.parentRunId) ||
        host.workflowPlanCaptureFailed(delegation.parentRunId) ||
        host.workflowInputResult(delegation.parentRunId) !== undefined ||
        host.workflowPlanHasUnansweredInput(delegation.parentRunId)
      if (parentWorkflowProgressed) {
        supersedeResults(transaction, batchRows)
        if (currentTask && awaitingMatch) {
          saveCollaboration(host, {
            ...currentTask,
            awaitingDelegationId: undefined,
            revision: currentTask.revision + 1,
          })
        }
        return undefined
      }
    }
    const resumingPlanDraft = Boolean(resumingAwaitingTask && currentTask && !currentTask.openMode)
    const resumingOpenWorkflow = Boolean(
      resumingAwaitingTask &&
      currentTask?.openMode &&
      (currentTask.stage === 'collaborate' ||
        currentTask.stage === 'implement' ||
        currentTask.stage === 'repair'),
    )
    const parentAuth = resumingAwaitingTask
      ? host.collaborationTurnAuthorization(delegation.parentRunId)
      : undefined
    if (resumingAwaitingTask && currentTask) {
      const pendingWorkflowInput = transaction
        .select({ id: collaborationInputs.id })
        .from(collaborationInputs)
        .where(
          and(
            eq(collaborationInputs.sessionId, delegation.sessionId),
            eq(collaborationInputs.taskId, currentTask.id),
            eq(collaborationInputs.state, 'accepted'),
          ),
        )
        .limit(1)
        .get()
      const inputSequenceAdvanced =
        (parentAuth !== undefined && currentTask.inputSequence !== parentAuth.inputSequence) ||
        Boolean(pendingWorkflowInput)
      const restartPausedRetryable =
        currentTask.automation === 'paused' &&
        currentTask.pauseReason === 'restart' &&
        !currentTask.reviewerRebindRequired &&
        !inputSequenceAdvanced &&
        currentTask.nextStage !== 'plan_review' &&
        !currentTask.ending &&
        currentTask.runId === delegation.parentRunId
      if (restartPausedRetryable) {
        // Cold restart after specialist Run committed but before delegation settlement (covers
        // both `/plan` and Open Mode): preserve explicit retry eligibility identically to a
        // restart right after delegation settlement without auto-resuming Lead.
        const restartReason = 'restart_interrupted'
        transaction
          .update(roleDelegations)
          .set({
            resumeClaimedAt: now,
            resumeFailedAt: now,
            resumeFailureReason: restartReason,
            updatedAt: now,
          })
          .where(
            and(
              inArray(roleDelegations.id, batchIds),
              isNull(roleDelegations.resumeLeadRunId),
              deliverableStatus,
            ),
          )
          .run()
        saveCollaboration(host, {
          ...currentTask,
          awaitingDelegationId: undefined,
          ...(!currentTask.openMode ? { nextStage: 'plan' as const } : {}),
          revision: currentTask.revision + 1,
        })
        return undefined
      }
      const planResumeInvalidated =
        Boolean(currentTask.reviewerRebindRequired) ||
        (!currentTask.openMode && currentTask.automation === 'paused') ||
        inputSequenceAdvanced
      if (planResumeInvalidated) {
        supersedeResults(transaction, batchRows)
        // Clear stale awaitingDelegationId while preserving reviewerRebindRequired / pending input
        // so the rebind action or queued M2 reply dispatcher takes over cleanly (S2-F4).
        saveCollaboration(host, {
          ...currentTask,
          awaitingDelegationId: undefined,
          ...(currentTask.reviewerRebindRequired || currentTask.openMode
            ? {}
            : { nextStage: 'plan' as const }),
          revision: currentTask.revision + 1,
        })
        return undefined
      }
    }
    if (input.yieldOnly) {
      // Revert the optimistic resumeClaimedAt CAS across the whole batch because resume is still
      // valid; caller will proceed through normal preparation and claim again cleanly.
      transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: null, updatedAt: now })
        .where(and(inArray(roleDelegations.id, batchIds), deliverableStatus))
        .run()
      return undefined
    }
    // Fail-closed monotonic read-only guard (Invariant I3): never elevate Lead to 'write'/'full'
    // if either the parent Lead Run or the current committed revision is read-only, or while
    // an unfinished non-Open Mode /plan or /review task is active on this session.
    const parentRun = host.findRun(delegation.parentRunId)
    if (!admitsDelegationBackground(host, delegation, false, input.expectedHandoff))
      throw new RunOperationConflictError('Lead background ownership changed before resume.')
    const intentChanged = batchRows.some((row) => row.intentRevision !== session.intentRevision)
    const forceReadOnly = Boolean(
      input.expectedHandoff ||
      input.writerActiveReadOnly ||
      intentChanged ||
      revRow.leadCapability === 'read_only' ||
      parentRun?.turnWriteAccess === 'read_only' ||
      parentRun?.roleCapability === 'read_only' ||
      resumingPlanDraft ||
      (currentTask &&
        !currentTask.ending &&
        currentTask.status !== 'complete' &&
        !currentTask.openMode),
    )
    const resumedRoleCapability =
      intentChanged ||
      revRow.leadCapability === 'read_only' ||
      parentRun?.roleCapability === 'read_only'
        ? 'read_only'
        : 'write'
    const leadBindingGeneration =
      host.nativeContext(delegation.sessionId, revRow.leadAgentId, LEAD_ROLE_ID)
        ?.bindingGeneration ?? 1
    const isManualRecovery = input.trigger === 'manual_retry' && !input.expectedHandoff
    if (
      host.nativeRecoveryBlocksInput(
        delegation.sessionId,
        isManualRecovery ? 'interactive_send' : 'delegation_lead_resume',
        isManualRecovery
          ? undefined
          : {
              parentRunId: delegation.parentRunId,
              fanoutBatchId: delegation.fanoutBatchId,
              expectedHandoff: input.expectedHandoff,
              readOnlyLead: forceReadOnly,
            },
      )
    ) {
      throw new RunOperationConflictError(
        'Background work for Lead could not be confirmed before resuming Lead.',
      )
    }
    if (isManualRecovery) {
      clearPassiveLeadRecoveryForManualResumeTx(transaction, delegation.sessionId, now)
    }

    const nextTask: CollaborationTask | undefined =
      resumingPlanDraft && currentTask
        ? {
            ...currentTask,
            stage: 'plan',
            actor: revRow.leadAgentId,
            status: 'running',
            nextStage: undefined,
            awaitingDelegationId: undefined,
            authorization: undefined,
            notice: undefined,
            runId,
            revision: currentTask.revision + 1,
          }
        : resumingOpenWorkflow && currentTask
          ? {
              ...currentTask,
              stage: currentTask.stage,
              actor: revRow.leadAgentId,
              status: 'running',
              automation: 'active',
              pauseReason: undefined,
              nextStage: undefined,
              awaitingDelegationId: undefined,
              authorization: undefined,
              notice: undefined,
              runId,
              revision: currentTask.revision + 1,
            }
          : undefined

    const parentReceipt =
      nextTask && currentTask && parentAuth?.userAuthority
        ? transaction
            .select()
            .from(collaborationActionReceipts)
            .where(eq(collaborationActionReceipts.id, parentAuth.userAuthority.receiptId))
            .get()
        : undefined
    const requiresUserAuthority = Boolean(
      nextTask &&
      currentTask &&
      (parentAuth?.userAuthority || ['implement', 'repair', 'respond'].includes(nextTask.stage)),
    )
    if (
      requiresUserAuthority &&
      nextTask &&
      currentTask &&
      (!parentAuth?.userAuthority ||
        !parentReceipt ||
        parentReceipt.sessionId !== delegation.sessionId ||
        parentReceipt.taskId !== nextTask.id ||
        parentReceipt.rootReceiptId !== parentAuth.userAuthority.rootReceiptId)
    ) {
      supersedeResults(transaction, batchRows)
      saveCollaboration(host, {
        ...currentTask,
        awaitingDelegationId: undefined,
        status: 'waiting',
        automation: 'paused',
        pauseReason: 'user',
        revision: currentTask.revision + 1,
      })
      return undefined
    }

    const resolvedWorkflowBatch =
      nextTask && currentTask
        ? (() => {
            const batchRow =
              (parentAuth?.inputBatchRef?.id
                ? transaction
                    .select()
                    .from(conversationInputBatches)
                    .where(
                      and(
                        eq(conversationInputBatches.sessionId, delegation.sessionId),
                        eq(conversationInputBatches.id, parentAuth.inputBatchRef.id),
                      ),
                    )
                    .get()
                : undefined) ??
              transaction
                .select()
                .from(conversationInputBatches)
                .where(
                  and(
                    eq(conversationInputBatches.sessionId, delegation.sessionId),
                    eq(conversationInputBatches.messageId, delegation.rootUserMessageId),
                  ),
                )
                .get() ??
              transaction
                .select()
                .from(conversationInputBatches)
                .where(
                  and(
                    eq(conversationInputBatches.sessionId, delegation.sessionId),
                    eq(conversationInputBatches.messageId, currentTask.taskMessageId),
                  ),
                )
                .get()
            return batchRow
              ? {
                  id: batchRow.id,
                  sessionId: batchRow.sessionId,
                  ...(batchRow.taskId ? { taskId: batchRow.taskId } : {}),
                  sequence: batchRow.sequence,
                  memberCount: batchRow.memberCount,
                  commentsRevision: batchRow.commentsRevision,
                  revision: batchRow.commentsRevision,
                }
              : undefined
          })()
        : undefined
    if (nextTask && currentTask && !resolvedWorkflowBatch) {
      supersedeResults(transaction, batchRows)
      saveCollaboration(host, {
        ...currentTask,
        awaitingDelegationId: undefined,
        status: 'waiting',
        automation: 'paused',
        pauseReason: 'failure',
        notice: 'The frozen workflow input batch for this task is unavailable.',
        revision: currentTask.revision + 1,
      })
      return undefined
    }

    const strictFrozenResume = Boolean(
      intentChanged ||
      session.parentSessionId !== null ||
      resumingPlanDraft ||
      (nextTask && !['implement', 'repair', 'collaborate'].includes(nextTask.stage)) ||
      (currentTask &&
        !currentTask.ending &&
        currentTask.status !== 'complete' &&
        !currentTask.openMode &&
        !['implement', 'repair', 'collaborate'].includes(currentTask.stage)),
    )

    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        collaborationTaskId: nextTask?.id ?? null,
        collaborationKind: nextTask?.kind ?? null,
        collaborationStage: nextTask?.stage ?? null,
        sessionId: delegation.sessionId,
        userMessageId: delegation.rootUserMessageId,
        agentId: revRow.leadAgentId,
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        runPurpose: 'delegation_synthesis',
        handoffCursorSequence: handoffRange(
          host,
          delegation.sessionId,
          revRow.leadAgentId,
          LEAD_ROLE_ID,
        ).afterSequence,
        roleCapability: resumedRoleCapability,
        rolePersistence: 'persistent',
        contextMode: 'incremental_handoff',
        turnWriteAccess: forceReadOnly ? 'read_only' : 'write',
        delegationId: null,
        status: 'starting',
        bindingGeneration: leadBindingGeneration,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: strictFrozenResume
          ? 'ask'
          : delegationPermissionMode(revRow.leadPermissionMode ?? 'ask', parentRun?.permissionMode),
        model: revRow.leadModel,
        effort: revRow.leadEffort,
        speed: revRow.leadSpeed,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const deliveries = claimResultDeliveries(transaction, batchRows, runId, session.intentRevision)
    claimTriageNotes(transaction, delegation.sessionId, delegation.fanoutBatchId, runId)
    host.freezeRunSources(runId, input.handoffSourceRefs ?? [])
    ensureRootUserBatchGrantTx(
      host,
      transaction,
      runId,
      delegation.sessionId,
      delegation.rootUserMessageId,
    )

    if (nextTask && currentTask && resolvedWorkflowBatch) {
      const batch = resolvedWorkflowBatch
      let resumeUserAuthority: CollaborationTurnAuthorization['userAuthority']
      if (parentAuth?.userAuthority && parentReceipt) {
        const resumeReceiptId = randomUUID()
        transaction
          .insert(collaborationActionReceipts)
          .values({
            id: resumeReceiptId,
            sessionId: delegation.sessionId,
            taskId: nextTask.id,
            clientNonce: `delegation-resume:${delegation.id}:${runId}`,
            requestDigest: parentReceipt.requestDigest,
            action: parentReceipt.action,
            actor: revRow.leadAgentId,
            handoffId: `${parentReceipt.handoffId}:resume:${delegation.id}`,
            rootReceiptId: parentReceipt.rootReceiptId,
            basisJson: parentReceipt.basisJson,
            selectedFindingIdsJson: parentReceipt.selectedFindingIdsJson,
            state: 'bound',
            boundRunId: runId,
            active: false,
            createdAt: now,
            updatedAt: now,
          })
          .run()
        resumeUserAuthority = {
          ...parentAuth.userAuthority,
          receiptId: resumeReceiptId,
          rootReceiptId: parentReceipt.rootReceiptId,
        }
      }
      const inheritedTargetedRepair =
        parentAuth &&
        (parentAuth.repairReviewRunId ||
          parentAuth.selectedFindingIds?.length ||
          parentAuth.targetedRepairRef)
          ? {
              ...(parentAuth.repairReviewRunId
                ? { repairReviewRunId: parentAuth.repairReviewRunId }
                : {}),
              ...(parentAuth.selectedFindingIds?.length
                ? { selectedFindingIds: parentAuth.selectedFindingIds }
                : {}),
              ...(parentAuth.targetedRepairRef
                ? { targetedRepairRef: parentAuth.targetedRepairRef }
                : {}),
            }
          : undefined
      host.freezeCollaborationAuthorization(
        nextTask,
        runId,
        batch,
        resumeUserAuthority,
        currentTask,
        inheritedTargetedRepair,
      )
    }

    if (batchRows.length > 1) {
      transaction
        .update(roleDelegations)
        .set({
          resumeLeadRunId: runId,
          resumeFailureReason: null,
          resumeFailedAt: null,
          updatedAt: now,
        })
        .where(
          inArray(
            roleDelegations.id,
            batchRows.map((row) => row.id),
          ),
        )
        .run()
    }
    const updatedDelegation = transaction
      .update(roleDelegations)
      .set({
        resumeLeadRunId: runId,
        resumeFailureReason: null,
        resumeFailedAt: null,
        updatedAt: now,
      })
      .where(eq(roleDelegations.id, delegation.id))
      .returning()
      .get()

    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: now })
      .where(eq(sessions.id, delegation.sessionId))
      .run()

    appendAgentEvent(transaction, {
      sessionId: delegation.sessionId,
      runId,
      eventType: 'delegation.lead_resumed',
      payload: JSON.stringify({
        ...(input.expectedHandoff ? { handoffKey: handoffKey(input.expectedHandoff) } : {}),
        delegationId: delegation.id,
        originRunId: delegation.parentRunId,
        intentRevision: session.intentRevision,
        intentChanged,
        results: deliveries.map(({ taskId, resultRevision }) => ({ taskId, resultRevision })),
        targetRoleSlug: delegation.targetRoleSlug,
        delegationStatus: delegation.status,
        ...(delegation.fanoutBatchId
          ? { fanoutBatchId: delegation.fanoutBatchId, batchSize: batchRows.length }
          : {}),
      }),
      createdAt: now,
    })

    const batchDelegations = batchRows.map((row) => ({
      row:
        row.id === delegation.id ? (updatedDelegation ?? row) : { ...row, resumeLeadRunId: runId },
      reportRef: freezeReportRef(host, transaction, runId, row),
    }))
    const reportRef = batchDelegations.find((entry) => entry.row.id === delegation.id)?.reportRef

    const startedRun = host.findRun(runId)
    if (!startedRun) {
      throw new RunOperationConflictError('The resumed Lead Run could not be loaded.')
    }

    // Use settlement-time evidence even when Lead resumes after a restart or Undo.
    const event =
      delegation.outcomeCode === 'brief_conflict' && delegation.specialistRunId
        ? transaction.get<{ payload: string }>(sql`SELECT payload FROM agent_event_journal
        WHERE run_id=${delegation.specialistRunId} AND session_id=${delegation.sessionId}
          AND event_type IN ('delegation.completed','delegation.lead_resume_retried') AND json_valid(payload) AND json_type(payload,'$.delegationOutcome')='object'
          AND json_extract(payload,'$.delegationId')=${delegation.id}
        ORDER BY sequence DESC LIMIT 1`)
        : undefined
    return {
      run: startedRun,
      intentChanged,
      delegationOutcome: event
        ? delegationOutcomeSchema.safeParse(JSON.parse(event.payload).delegationOutcome).data
        : undefined,
      delegation: updatedDelegation ?? delegation,
      batchDelegations,
      hasCollaboration: Boolean(nextTask),
      reportRef,
    }
  })

  if (!claimed) return undefined
  const activeTask = claimed.hasCollaboration
    ? collaboration(host, claimed.delegation.sessionId)
    : undefined
  const activeAuth = claimed.hasCollaboration
    ? host.collaborationTurnAuthorization(claimed.run.id)
    : undefined
  let patch: ConversationPatch
  try {
    patch = claimed.delegation.fanoutBatchId
      ? host.createPatch(claimed.delegation.sessionId, {
          runs: [claimed.run],
          fanoutBatchId: claimed.delegation.fanoutBatchId,
        })
      : host.runPatch(claimed.run.id)
  } catch {
    patch = claimed.delegation.fanoutBatchId
      ? host.createPatch(claimed.delegation.sessionId, {
          fanoutBatchId: claimed.delegation.fanoutBatchId,
        })
      : host.metadataPatch(claimed.delegation.sessionId)
  }
  return {
    run: claimed.run,
    intentChanged: claimed.intentChanged,
    delegation: toDelegationRecord(claimed.delegation),
    delegationOutcome: claimed.delegationOutcome,
    patch,
    ...(claimed.reportRef ? { reportRef: claimed.reportRef } : {}),
    ...(claimed.batchDelegations.length > 1
      ? {
          batchDelegations: claimed.batchDelegations.map((entry) => {
            const delegation = toDelegationRecord(entry.row)
            return entry.reportRef ? { delegation, reportRef: entry.reportRef } : { delegation }
          }),
        }
      : {}),
    ...(activeTask ? { collaboration: activeTask } : {}),
    ...(activeAuth ? { collaborationAuthorization: activeAuth } : {}),
  }
}

/**
 * Atomically claims `resumeClaimedAt`, persists bounded `resumeFailureReason`/`resumeFailedAt`,
 * and pauses any `/plan` task waiting on this delegation when pre-launch Lead resumption fails.
 * Never claims non-terminal rows or unsettled fan-out batches so running siblings still drive
 * convergence cleanly once they finish.
 */
export function pausePlanOnDelegationResumeFailure(
  host: ConversationRepositoryHost,
  input: { readonly delegationId: string; readonly reason: string },
): ConversationPatch | undefined {
  const boundedReason =
    input.reason.trim().slice(0, MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS) ||
    'Lead resumption failed.'
  const claimed = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const candidate = transaction
      .select()
      .from(roleDelegations)
      .where(eq(roleDelegations.id, input.delegationId))
      .get()
    if (!candidate || candidate.resumeClaimedAt !== null || !isDelegationResult(candidate)) {
      return undefined
    }

    let row: typeof roleDelegations.$inferSelect | undefined
    let batchIds: string[] = [candidate.id]
    if (candidate.fanoutBatchId) {
      const siblings = transaction
        .select()
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.sessionId, candidate.sessionId),
            eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
          ),
        )
        .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
        .all()
      if (
        siblings.length === 0 ||
        siblings.some(isDelegationUnsettled) ||
        !siblings.some(isDelegationResult)
      ) {
        return undefined
      }
      batchIds = siblings.map((entry) => entry.id)
      const claimedNonCancelled = transaction
        .update(roleDelegations)
        .set({
          resumeClaimedAt: now,
          resumeFailureReason: boundedReason,
          resumeFailedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(roleDelegations.sessionId, candidate.sessionId),
            eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
            isNull(roleDelegations.resumeClaimedAt),
            deliverableStatus,
          ),
        )
        .returning()
        .all()
      if (claimedNonCancelled.length === 0) return undefined
      transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            eq(roleDelegations.sessionId, candidate.sessionId),
            eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
            isNull(roleDelegations.resumeClaimedAt),
            eq(roleDelegations.status, 'cancelled'),
          ),
        )
        .run()
      row = claimedNonCancelled.find((entry) => entry.id === candidate.id) ?? claimedNonCancelled[0]
    } else {
      if (isDelegationUnsettled(candidate)) return undefined
      row = transaction
        .update(roleDelegations)
        .set({
          resumeClaimedAt: now,
          resumeFailureReason: boundedReason,
          resumeFailedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(roleDelegations.id, candidate.id),
            isNull(roleDelegations.resumeClaimedAt),
            deliverableStatus,
          ),
        )
        .returning()
        .get()
      if (!row) return undefined
    }

    if (!row) return undefined
    clearAwaitingDelegationOnPlanTx(host, row.sessionId, batchIds, 'failure', boundedReason)
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.specialistRunId ?? row.parentRunId,
      eventType: 'delegation.lead_resume_failed',
      payload: JSON.stringify({
        delegationId: row.id,
        ...(row.fanoutBatchId ? { fanoutBatchId: row.fanoutBatchId } : {}),
        reason: boundedReason,
      }),
      createdAt: now,
    })
    if (decodeDelegationResumeFailure(boundedReason).code === 'loop_breaker_paused') {
      appendAgentEvent(transaction, {
        sessionId: row.sessionId,
        runId: row.specialistRunId ?? row.parentRunId,
        eventType: 'delegation.breaker_paused',
        payload: JSON.stringify({
          delegationId: row.id,
          ...(row.fanoutBatchId ? { fanoutBatchId: row.fanoutBatchId } : {}),
          reason: 'loop_breaker_paused',
        }),
        createdAt: now,
      })
    }
    return row
  })
  return claimed ? host.metadataPatch(claimed.sessionId) : undefined
}

function isDelegationBatchBreakerPausedTx(
  transaction: ConversationRepositoryHost['database'],
  sessionId: string,
  target: {
    readonly fanoutBatchId?: string | null | undefined
    readonly delegationId?: string | undefined
  },
): boolean {
  const matchPredicate = target.fanoutBatchId
    ? sql`json_extract(ev.payload, '$.fanoutBatchId') = ${target.fanoutBatchId}`
    : target.delegationId
      ? sql`json_extract(ev.payload, '$.delegationId') = ${target.delegationId}`
      : undefined
  if (!matchPredicate) return false
  const latestPaused = transaction.get<{ maxRowId: number | null }>(sql`
    SELECT MAX(ev.rowid) AS maxRowId
    FROM agent_event_journal ev
    WHERE ev.session_id = ${sessionId}
      AND ev.event_type = 'delegation.breaker_paused'
      AND ${matchPredicate}
  `)
  const latestRetried = transaction.get<{ maxRowId: number | null }>(sql`
    SELECT MAX(ev.rowid) AS maxRowId
    FROM agent_event_journal ev
    WHERE ev.session_id = ${sessionId}
      AND ev.event_type = 'delegation.lead_resume_retried'
      AND ${matchPredicate}
  `)
  const pausedRowId = latestPaused?.maxRowId ?? 0
  const retriedRowId = latestRetried?.maxRowId ?? 0
  if (pausedRowId > retriedRowId) return true
  if (retriedRowId > 0) return false
  // Legacy fallback before `delegation.breaker_paused` journal events existed: check only active
  // unsettled failure markers on non-cancelled rows (never cancelled rows' historical declineReason).
  const scopeFilter = target.fanoutBatchId
    ? eq(roleDelegations.fanoutBatchId, target.fanoutBatchId)
    : eq(roleDelegations.id, target.delegationId!)
  const rows = transaction
    .select({
      status: roleDelegations.status,
      capability: roleDelegations.capability,
      declineCode: roleDelegations.declineCode,
      resumeFailedAt: roleDelegations.resumeFailedAt,
      resumeLeadRunId: roleDelegations.resumeLeadRunId,
      resumeFailureReason: roleDelegations.resumeFailureReason,
    })
    .from(roleDelegations)
    .where(and(eq(roleDelegations.sessionId, sessionId), scopeFilter))
    .all()
  return rows.some(
    (entry) =>
      isDelegationResult(entry) &&
      entry.resumeFailedAt !== null &&
      entry.resumeLeadRunId === null &&
      decodeDelegationResumeFailure(entry.resumeFailureReason).code === 'loop_breaker_paused',
  )
}

export function isDelegationBatchBreakerPaused(
  host: ConversationRepositoryHost,
  sessionId: string,
  target: {
    readonly fanoutBatchId?: string | null | undefined
    readonly delegationId?: string | undefined
  },
): boolean {
  return isDelegationBatchBreakerPausedTx(host.database, sessionId, target)
}

export type RetryInput = {
  readonly sessionId: string
  readonly delegationId: string
  recoverTail?: (run: AgentRun) => {
    needsLead?: import('@pact/contracts').SpecialistNeedsLeadPayload | undefined
    outcomeKind: DelegationOutcomeKind
    outcomeCode?: DelegationOutcomeCode | undefined
    resultSummary: string
  }
}

export interface RetryDelegationResumeOutcome {
  readonly action: 'retried' | 'already_resumed' | 'already_pending' | 'clarification_parked'
  readonly delegation: StoredRoleDelegationRecord
  readonly patch: ConversationPatch
  readonly wasBreakerPause?: boolean | undefined
}

/**
 * Atomic CAS recovery for a settled delegation (or fan-out batch) whose automatic Lead resumption
 * failed. Clears `resumeClaimedAt` / `resumeFailureReason` / `resumeFailedAt` strictly when
 * `resumeLeadRunId IS NULL AND resumeFailedAt IS NOT NULL` and zero active Runs exist on the
 * Session, preventing double-resume races or reviving user-stopped batches.
 */
export function retryDelegationResume(
  host: ConversationRepositoryHost,
  input: RetryInput,
): RetryDelegationResumeOutcome {
  const result = host.database.transaction((transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    const candidate = transaction
      .select()
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          eq(roleDelegations.sessionId, input.sessionId),
        ),
      )
      .get()
    if (!candidate) {
      throw new RunOperationConflictError('This delegation is no longer available.')
    }

    const batchRows = candidate.fanoutBatchId
      ? transaction
          .select()
          .from(roleDelegations)
          .where(
            and(
              eq(roleDelegations.sessionId, input.sessionId),
              eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
            ),
          )
          .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
          .all()
      : [candidate]

    if (hasSupersededParent(batchRows, candidate.parentRunId)) {
      throw new RunOperationConflictError('The original Lead turn has been superseded.')
    }
    const recoverableRows = batchRows.filter((entry) => isDelegationResult(entry))
    const targetRow =
      recoverableRows.find((entry) => entry.id === candidate.id) ?? recoverableRows[0]

    // Recognize already-committed Lead resumption BEFORE checking active runs so ACK-lost
    // replays return the committed receipt cleanly even while that Lead Run is still running.
    // However, if a referenced `resumeLeadRunId` already terminated without ever dispatching,
    // revert that unstarted link atomically inside this transaction so explicit retry succeeds.
    const linkedResumeRunId = batchRows.find(
      (entry) => entry.resumeLeadRunId !== null,
    )?.resumeLeadRunId
    let activeBatchRows = batchRows
    let activeRecoverableRows = recoverableRows
    let activeTargetRow = targetRow
    if (linkedResumeRunId) {
      const revertedUnstarted = revertUnstartedDelegationResumeLeadRunTx(host, transaction, {
        sessionId: input.sessionId,
        runId: linkedResumeRunId,
        delegationId: candidate.id,
        reason: 'dispatch_not_started',
        requireTerminal: true,
      })
      if (!revertedUnstarted) {
        return { action: 'already_resumed' as const, row: activeTargetRow ?? candidate }
      }
      activeBatchRows = candidate.fanoutBatchId
        ? transaction
            .select()
            .from(roleDelegations)
            .where(
              and(
                eq(roleDelegations.sessionId, input.sessionId),
                eq(roleDelegations.fanoutBatchId, candidate.fanoutBatchId),
              ),
            )
            .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
            .all()
        : transaction
            .select()
            .from(roleDelegations)
            .where(
              and(
                eq(roleDelegations.id, candidate.id),
                eq(roleDelegations.sessionId, input.sessionId),
              ),
            )
            .all()
      activeRecoverableRows = activeBatchRows.filter((entry) => isDelegationResult(entry))
      activeTargetRow =
        activeRecoverableRows.find((entry) => entry.id === candidate.id) ?? activeRecoverableRows[0]
    }

    const activeRun = transaction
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
      .get()
    if (activeRun) {
      throw new RunOperationConflictError('This Session already has an active Run.')
    }

    if (activeBatchRows.some(isDelegationUnsettled)) {
      throw new RunOperationConflictError(
        'Wait for all delegated specialists in this batch to finish before retrying Lead resumption.',
      )
    }

    if (!activeTargetRow || activeRecoverableRows.length === 0) {
      throw new RunOperationConflictError('Stopped delegations cannot be resumed automatically.')
    }

    const alreadyPending = activeRecoverableRows.every(
      (entry) => entry.resumeClaimedAt === null && entry.resumeFailedAt === null,
    )
    const hasRecoverableFailure = activeRecoverableRows.some(
      (entry) => entry.resumeFailedAt !== null && entry.resumeLeadRunId === null,
    )
    if (!alreadyPending && !hasRecoverableFailure) {
      throw new RunOperationConflictError('This delegation is not waiting for resume recovery.')
    }
    // Retry is fenced by the result itself. A pre-dispatch failure of a late
    // synthesis can legitimately occur after the next user input.
    if (
      activeRecoverableRows.some(
        (row) => getResultDelivery(transaction, row.id)?.leadDeliveryState !== 'pending',
      )
    )
      throw new RunOperationConflictError('The result is no longer available for retry.')
    if (alreadyPending) return { action: 'already_pending' as const, row: activeTargetRow }

    const batchIds = activeBatchRows.map((entry) => entry.id)
    const wasBreakerPause =
      activeRecoverableRows.some(
        (entry) =>
          entry.resumeFailedAt !== null &&
          entry.resumeLeadRunId === null &&
          decodeDelegationResumeFailure(entry.resumeFailureReason).code === 'loop_breaker_paused',
      ) ||
      isDelegationBatchBreakerPausedTx(transaction, input.sessionId, {
        fanoutBatchId: activeTargetRow.fanoutBatchId,
        delegationId: activeTargetRow.id,
      })
    if (deliveryParentExpired(host, transaction, activeTargetRow))
      throw new RunOperationConflictError(
        'A newer run has already started in this Session since this delegation paused.',
      )

    // Validate workflow identity and anchor restoration BEFORE clearing resumeFailedAt so a
    // retry never wipes the recovery credential without leaving a valid awaitingDelegationId.
    const parentWfTurn = transaction
      .select({
        taskId: workflowTurns.taskId,
        planBodyId: workflowTurns.planBodyId,
        planNativeId: workflowTurns.planNativeId,
        verdict: workflowTurns.verdict,
      })
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, activeTargetRow.parentRunId))
      .get()
    let workflowTaskToRearm: ReturnType<typeof collaboration> | undefined
    if (parentWfTurn) {
      const currentTask = collaboration(host, input.sessionId)
      const parentAuth = host.collaborationTurnAuthorization(activeTargetRow.parentRunId)
      const pendingWorkflowInput = currentTask
        ? transaction
            .select({ id: collaborationInputs.id })
            .from(collaborationInputs)
            .where(
              and(
                eq(collaborationInputs.sessionId, input.sessionId),
                eq(collaborationInputs.taskId, currentTask.id),
                eq(collaborationInputs.state, 'accepted'),
              ),
            )
            .limit(1)
            .get()
        : undefined
      const inputSequenceAdvanced =
        (parentAuth !== undefined &&
          currentTask !== undefined &&
          currentTask.inputSequence !== parentAuth.inputSequence) ||
        Boolean(pendingWorkflowInput)
      const parentUnsettled =
        parentWfTurn.planBodyId === null &&
        parentWfTurn.planNativeId === null &&
        parentWfTurn.verdict === null &&
        !host.workflowPlanSettled(activeTargetRow.parentRunId) &&
        !host.workflowPlanCaptureFailed(activeTargetRow.parentRunId) &&
        host.workflowInputResult(activeTargetRow.parentRunId) === undefined &&
        !host.workflowPlanHasUnansweredInput(activeTargetRow.parentRunId)
      const taskMatchesParent = Boolean(
        parentUnsettled &&
        currentTask &&
        currentTask.id === parentWfTurn.taskId &&
        currentTask.runId === activeTargetRow.parentRunId &&
        currentTask.nextStage !== 'plan_review' &&
        !currentTask.reviewerRebindRequired &&
        !inputSequenceAdvanced &&
        !currentTask.ending,
      )
      const alreadyArmedForBatch = Boolean(
        taskMatchesParent &&
        currentTask?.awaitingDelegationId &&
        batchIds.includes(currentTask.awaitingDelegationId) &&
        currentTask.pauseReason !== 'restart' &&
        (currentTask.openMode || currentTask.automation !== 'paused'),
      )
      const canRearmPausedAnchor =
        taskMatchesParent &&
        ((!currentTask?.awaitingDelegationId &&
          ((currentTask?.status === 'failed' && currentTask.pauseReason === 'failure') ||
            (currentTask?.pauseReason === 'restart' &&
              (currentTask.status === 'failed' || currentTask.status === 'waiting')))) ||
          (Boolean(
            currentTask?.awaitingDelegationId &&
            batchIds.includes(currentTask.awaitingDelegationId),
          ) &&
            currentTask?.pauseReason === 'restart'))
      if (!alreadyArmedForBatch && !canRearmPausedAnchor) {
        throw new RunOperationConflictError(
          'This workflow task has already moved on and cannot be resumed from this delegation.',
        )
      }
      if (canRearmPausedAnchor && currentTask) {
        workflowTaskToRearm = currentTask
      }
    }

    let parked: typeof activeTargetRow | undefined
    for (const row of activeRecoverableRows) {
      if (row.status !== 'completed' || row.declineCode !== 'specialist_tail_unavailable') continue
      const run = row.specialistRunId ? host.findRun(row.specialistRunId) : undefined
      if (!run || run.status !== 'completed' || run.delegationId !== row.id || !input.recoverTail)
        throw new RunOperationConflictError(
          'The specialist response must be verified before resumption.',
        )
      const recovered = input.recoverTail(run)
      if (recovered.needsLead && row.capability === 'read_only' && !row.clarificationJson) {
        const question = restoreTailClarificationTx(host, transaction, row, recovered.needsLead)
        if (!parked || !recovered.needsLead.needsUserDecision) parked = question
        continue
      }
      transaction
        .update(roleDelegations)
        .set({
          outcomeKind: recovered.outcomeKind,
          outcomeCode:
            row.capability === 'write' && recovered.outcomeKind === 'blocked'
              ? (recovered.outcomeCode ?? null)
              : null,
          resultSummary: recovered.resultSummary.slice(0, MAX_RESULT_SUMMARY_CHARS),
          declineCode: null,
          declineReason: null,
        })
        .where(eq(roleDelegations.id, row.id))
        .run()
      if (row.capability === 'read_only')
        transaction.run(sql`DELETE FROM delegation_role_snapshots AS s
        WHERE session_id=${row.sessionId} AND role_id=${row.targetRoleId} AND revision=${row.targetRoleRevision}
        AND NOT EXISTS (SELECT 1 FROM role_delegations d WHERE d.session_id=s.session_id AND d.target_role_id=s.role_id
          AND d.target_role_revision=s.revision AND (d.status IN ('queued_on_turn','approved','awaiting_approval','running')
            OR (d.decline_code='specialist_tail_unavailable' AND d.resume_failed_at IS NOT NULL)))`)
    }
    const now = new Date().toISOString()
    const updatedRows = transaction
      .update(roleDelegations)
      .set({
        resumeClaimedAt: null,
        resumeFailureReason: null,
        resumeFailedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          inArray(roleDelegations.id, batchIds),
          isNull(roleDelegations.resumeLeadRunId),
          deliverableStatus,
        ),
      )
      .returning()
      .all()

    const updatedTarget =
      parked ?? updatedRows.find((entry) => entry.id === activeTargetRow.id) ?? activeTargetRow

    if (workflowTaskToRearm) {
      saveCollaboration(host, {
        ...workflowTaskToRearm,
        status: 'waiting',
        automation: 'active',
        pauseReason: undefined,
        awaitingDelegationId: updatedTarget.id,
        notice: undefined,
        revision: workflowTaskToRearm.revision + 1,
      })
    }

    appendAgentEvent(transaction, {
      sessionId: input.sessionId,
      runId: updatedTarget.specialistRunId ?? updatedTarget.parentRunId,
      eventType: 'delegation.lead_resume_retried',
      payload: JSON.stringify({
        delegationId: updatedTarget.id,
        delegationOutcome:
          updatedTarget.outcomeCode === 'brief_conflict' && updatedTarget.specialistRunId
            ? briefConflictOutcome(
                transaction,
                updatedTarget,
                updatedTarget.specialistRunId,
                countRootDelegationUsage(host, input.sessionId, updatedTarget.rootUserMessageId)
                  .writeUsed,
              )
            : undefined,
        ...(updatedTarget.fanoutBatchId ? { fanoutBatchId: updatedTarget.fanoutBatchId } : {}),
      }),
      createdAt: now,
    })

    return {
      action: parked ? ('clarification_parked' as const) : ('retried' as const),
      row: updatedTarget,
      wasBreakerPause,
    }
  })

  return {
    action: result.action,
    ...('wasBreakerPause' in result ? { wasBreakerPause: result.wasBreakerPause } : {}),
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(input.sessionId),
  }
}

export type DelegationStopTarget =
  | { scope: 'session'; reason?: 'workspace_archived' }
  | { scope: Exclude<import('@pact/contracts').DelegationStopScope, 'session'>; runId: string }

export function cancelDelegationsForStop(
  host: ConversationRepositoryHost,
  sessionId: string,
  target: DelegationStopTarget,
): { readonly cancelledIds: string[]; readonly affectedFanoutBatchIds: string[] } {
  return host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const reason =
      target.scope === 'session'
        ? (target.reason ?? 'user_stopped_session')
        : target.scope === 'parent_background'
          ? 'parent_background_stopped'
          : 'user_stopped_specialist'
    const runFilter =
      target.scope === 'session'
        ? undefined
        : target.scope === 'parent_background'
          ? unstartedWriteFilter(sessionId, target.runId)
          : eq(roleDelegations.specialistRunId, target.runId)
    const cancelledRows = transaction
      .update(roleDelegations)
      .set({
        approvalPromptJson: null,
        status: 'cancelled',
        declineCode: reason,
        clarificationJson: null,
        resumeClaimedAt: now,
        resumeFailureReason: null,
        resumeFailedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          runFilter,
          inArray(roleDelegations.status, [
            'queued_on_turn',
            'awaiting_approval',
            'approved',
            'running',
          ]),
        ),
      )
      .returning({ id: roleDelegations.id, fanoutBatchId: roleDelegations.fanoutBatchId })
      .all()
    if (target.scope === 'parent_background') {
      const cancelledIds = cancelledRows.map((row) => row.id)
      if (cancelledIds.length)
        repointOrClearAwaitingDelegationOnPlanTx(
          host,
          transaction,
          sessionId,
          cancelledRows,
          'stopped',
        )
      return { cancelledIds, affectedFanoutBatchIds: [] }
    }
    const unclaimedResumes = transaction
      .update(roleDelegations)
      .set({
        resumeClaimedAt: now,
        resumeFailureReason: null,
        resumeFailedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          runFilter,
          deliverableStatus,
          or(
            isNull(roleDelegations.resumeClaimedAt),
            and(isNotNull(roleDelegations.resumeFailedAt), isNull(roleDelegations.resumeLeadRunId)),
          ),
        ),
      )
      .returning({
        id: roleDelegations.id,
        fanoutBatchId: roleDelegations.fanoutBatchId,
        parentRunId: roleDelegations.parentRunId,
        specialistRunId: roleDelegations.specialistRunId,
      })
      .all()
    for (const revoked of unclaimedResumes) {
      appendAgentEvent(transaction, {
        sessionId,
        runId: revoked.specialistRunId ?? revoked.parentRunId,
        eventType: 'delegation.resume_revoked_by_stop',
        payload: JSON.stringify({
          delegationId: revoked.id,
          ...(revoked.fanoutBatchId ? { fanoutBatchId: revoked.fanoutBatchId } : {}),
          reason,
        }),
        createdAt: now,
      })
    }
    // Whole-session Stop must also revoke any recoverable delegation still linked to a
    // confirmed-unstarted Lead resume Run (e.g., failed pre-dispatch before settlement revert ran)
    // so Stop-before-revert and revert-before-Stop converge to identical zero-retry durability.
    if (target.scope === 'session') {
      revokeOrdinaryDeliveries(transaction, sessionId)
      supersedeResults(transaction, unclaimedResumes)
      const boundRecoverableRows = transaction
        .select({
          id: roleDelegations.id,
          fanoutBatchId: roleDelegations.fanoutBatchId,
          parentRunId: roleDelegations.parentRunId,
          specialistRunId: roleDelegations.specialistRunId,
          resumeLeadRunId: roleDelegations.resumeLeadRunId,
        })
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.sessionId, sessionId),
            deliverableStatus,
            isNotNull(roleDelegations.resumeLeadRunId),
          ),
        )
        .all()
      if (boundRecoverableRows.length > 0) {
        const linkedRunIds = [
          ...new Set(
            boundRecoverableRows
              .map((row) => row.resumeLeadRunId)
              .filter((id): id is string => typeof id === 'string' && id.length > 0),
          ),
        ]
        const linkedRuns = transaction
          .select({
            id: agentRuns.id,
            status: agentRuns.status,
            failureKind: agentRuns.failureKind,
            dispatchPhase: agentRuns.dispatchPhase,
            nativeTurnId: agentRuns.nativeTurnId,
            nativeOutcome: agentRuns.nativeOutcome,
            nativeEffectsState: agentRuns.nativeEffectsState,
            nativeEffectsReason: agentRuns.nativeEffectsReason,
          })
          .from(agentRuns)
          .where(and(eq(agentRuns.sessionId, sessionId), inArray(agentRuns.id, linkedRunIds)))
          .all()
        const unstartedRunMap = new Map(
          linkedRuns
            .filter((leadRun) => isRunConfirmedUnstartedForResumeRevert(host, leadRun, false))
            .map((leadRun) => [leadRun.id, leadRun] as const),
        )
        const terminalUnstartedLeadRunIds = new Set<string>()
        for (const bound of boundRecoverableRows) {
          const leadRun = bound.resumeLeadRunId
            ? unstartedRunMap.get(bound.resumeLeadRunId)
            : undefined
          if (!leadRun) continue
          const alreadyRevoked = transaction.get<{ seq: number }>(sql`
            SELECT sequence AS seq FROM agent_event_journal
            WHERE session_id = ${sessionId}
              AND event_type = 'delegation.resume_revoked_by_stop'
              AND json_extract(payload, '$.delegationId') = ${bound.id}
            LIMIT 1
          `)
          if (!alreadyRevoked) {
            appendAgentEvent(transaction, {
              sessionId,
              runId: bound.specialistRunId ?? bound.parentRunId,
              eventType: 'delegation.resume_revoked_by_stop',
              payload: JSON.stringify({
                delegationId: bound.id,
                ...(bound.fanoutBatchId ? { fanoutBatchId: bound.fanoutBatchId } : {}),
                reason,
              }),
              createdAt: now,
            })
          }
          if (leadRun.status === 'failed' || leadRun.status === 'interrupted') {
            terminalUnstartedLeadRunIds.add(leadRun.id)
          }
        }
        for (const terminalLeadRunId of terminalUnstartedLeadRunIds) {
          revertUnstartedDelegationResumeLeadRunTx(host, transaction, {
            sessionId,
            runId: terminalLeadRunId,
            reason,
            requireTerminal: true,
          })
        }
      }
    }
    // Also clear any residual resume-failure markers on cancelled batch siblings in the same
    // transaction so a Stop revocation can never be bypassed by a cancelled sibling's marker.
    transaction
      .update(roleDelegations)
      .set({
        resumeClaimedAt: now,
        resumeFailureReason: null,
        resumeFailedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          runFilter,
          eq(roleDelegations.status, 'cancelled'),
          or(isNull(roleDelegations.resumeClaimedAt), isNotNull(roleDelegations.resumeFailedAt)),
        ),
      )
      .run()
    const affectedRows = [...cancelledRows, ...unclaimedResumes]
    const cancelledIds = affectedRows.map((r) => r.id)
    const affectedFanoutBatchIds = [
      ...new Set(
        affectedRows
          .map((r) => r.fanoutBatchId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ]
    if (cancelledIds.length > 0) {
      if (target.scope === 'specialist') {
        repointOrClearAwaitingDelegationOnPlanTx(
          host,
          transaction,
          sessionId,
          affectedRows,
          'stopped',
        )
      } else {
        clearAwaitingDelegationOnPlanTx(host, sessionId, cancelledIds, 'stopped')
      }
    }
    return { cancelledIds, affectedFanoutBatchIds }
  })
}

export interface ExecutableDelegationCandidate {
  readonly id: string
  readonly sessionId: string
  readonly parentRunId: string
  readonly rootUserMessageId: string
  readonly fanoutBatchId: string | null
  readonly turnSequenceOrdinal: number
  readonly targetRoleId: string
  readonly targetRoleSlug: string
  readonly targetAgentId: 'claude' | 'codex' | 'agy'
  readonly capability: 'read_only' | 'write'
  readonly rolePersistence: 'persistent' | 'ephemeral_cold'
  readonly turnWriteAccess: 'read_only' | 'write'
  readonly status:
    | 'queued_on_turn'
    | 'awaiting_approval'
    | 'approved'
    | 'running'
    | 'completed'
    | 'declined'
    | 'failed'
    | 'cancelled'
  readonly declineCode: string | null
  readonly specialistRunId: string | null
  readonly resumeLeadRunId: string | null
  readonly resumeClaimedAt: string | null
  readonly resumeFailedAt: string | null
  readonly clarificationJson: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ExecutableDelegationCursor {
  readonly createdAt: string
  readonly id: string
}

// Match the partial index literally. Parameterized IN lists prevent SQLite
// from proving that a query is covered by role_delegations_executable_idx.
const executableDelegation = sql`(${roleDelegations.status} IN ('queued_on_turn','approved','running') OR (${roleDelegations.status} IN ('completed','declined','failed') AND ${roleDelegations.resumeClaimedAt} IS NULL))`

/**
 * Narrow keyset-paginated candidate scan for fair multi-session delegation refill without
 * hydrating heavy `brief`, `context_refs_json`, or `result_summary` columns.
 */
export function listExecutableDelegationCandidates(
  host: ConversationRepositoryHost,
  options?: {
    readonly limit?: number | undefined
    readonly after?: ExecutableDelegationCursor | undefined
  },
): {
  readonly items: ExecutableDelegationCandidate[]
  readonly nextCursor?: ExecutableDelegationCursor | undefined
} {
  const safeLimit = Math.max(1, Math.min(256, Math.trunc(options?.limit ?? 128)))
  const after = options?.after
  const rows = host.database
    .select({
      id: roleDelegations.id,
      sessionId: roleDelegations.sessionId,
      parentRunId: roleDelegations.parentRunId,
      rootUserMessageId: roleDelegations.rootUserMessageId,
      fanoutBatchId: roleDelegations.fanoutBatchId,
      turnSequenceOrdinal: roleDelegations.turnSequenceOrdinal,
      targetRoleId: roleDelegations.targetRoleId,
      targetRoleSlug: roleDelegations.targetRoleSlug,
      targetAgentId: roleDelegations.targetAgentId,
      capability: roleDelegations.capability,
      rolePersistence: roleDelegations.rolePersistence,
      turnWriteAccess: roleDelegations.turnWriteAccess,
      status: roleDelegations.status,
      declineCode: roleDelegations.declineCode,
      specialistRunId: roleDelegations.specialistRunId,
      resumeLeadRunId: roleDelegations.resumeLeadRunId,
      resumeClaimedAt: roleDelegations.resumeClaimedAt,
      resumeFailedAt: roleDelegations.resumeFailedAt,
      clarificationJson: roleDelegations.clarificationJson,
      createdAt: roleDelegations.createdAt,
      updatedAt: roleDelegations.updatedAt,
    })
    .from(roleDelegations)
    .innerJoin(sessions, eq(sessions.id, roleDelegations.sessionId))
    .where(
      and(
        ne(sessions.status, 'archived'),
        isNull(sessions.archivedAt),
        executableDelegation,
        after
          ? sql`(${roleDelegations.createdAt}, ${roleDelegations.id}) > (${after.createdAt}, ${after.id})`
          : undefined,
      ),
    )
    .orderBy(asc(roleDelegations.createdAt), asc(roleDelegations.id))
    .limit(safeLimit + 1)
    .all()
  const hasMore = rows.length > safeLimit
  const items = hasMore ? rows.slice(0, safeLimit) : rows
  const tail = items.at(-1)
  return {
    items,
    ...(hasMore && tail ? { nextCursor: { createdAt: tail.createdAt, id: tail.id } } : {}),
  }
}

/**
 * Lists active executable delegations (queued, approved, running, or completed/declined/failed
 * awaiting Lead resume), intentionally excluding idle `awaiting_approval` user prompts.
 */
export function listExecutableDelegations(
  host: ConversationRepositoryHost,
  limit = 128,
): StoredRoleDelegationRecord[] {
  const rows = host.database
    .select({ delegation: roleDelegations })
    .from(roleDelegations)
    .innerJoin(sessions, eq(sessions.id, roleDelegations.sessionId))
    .where(and(ne(sessions.status, 'archived'), isNull(sessions.archivedAt), executableDelegation))
    .orderBy(asc(roleDelegations.createdAt), asc(roleDelegations.id))
    .limit(limit)
    .all()
  return rows.map((row) => toDelegationRecord(row.delegation))
}

/**
 * Builds the deterministic bounded `<= 2 KiB` UTF-8 delegation micro-ledger for a given
 * `root_user_message_id` (Guardrail #3). Keeps the newest entries if total exceeds 2 KiB.
 */
export function buildDelegationMicroLedger(
  host: ConversationRepositoryHost,
  before: RoleDelegationSummary,
): string {
  const { sessionId, rootUserMessageId, turnSequenceOrdinal: beforeOrdinal } = before
  // Current results are already in the resume envelope. Walk earlier pages newest first
  // using the session/root/ordinal index, retaining only a contiguous UTF-8 suffix.
  const kept: string[] = []
  let bytes = 0
  let cursor = beforeOrdinal
  const pageSize = 16
  while (cursor > 1) {
    const rows = host.database
      .select({
        turnSequenceOrdinal: roleDelegations.turnSequenceOrdinal,
        targetRoleSlug: roleDelegations.targetRoleSlug,
        capability: roleDelegations.capability,
        status: roleDelegations.status,
        goal: roleDelegations.goal,
        resultSummary: roleDelegations.resultSummary,
        declineCode: roleDelegations.declineCode,
        declineReason: roleDelegations.declineReason,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          eq(roleDelegations.rootUserMessageId, rootUserMessageId),
          lt(roleDelegations.turnSequenceOrdinal, cursor),
        ),
      )
      .orderBy(desc(roleDelegations.turnSequenceOrdinal))
      .limit(pageSize)
      .all()
    for (const row of rows) {
      cursor = row.turnSequenceOrdinal
      const cap = row.capability === 'write' ? 'W' : 'RO'
      const detail =
        row.status === 'completed'
          ? projectAssistantDisplayText(row.resultSummary ?? '', {
              phase: 'preview',
              audience: 'delegated',
            })
              .replace(/\s+/gu, ' ')
              .slice(0, 120) || row.goal.slice(0, 80)
          : (row.declineCode ?? row.declineReason ?? row.goal.slice(0, 80))
      const line = `#${row.turnSequenceOrdinal} @${row.targetRoleSlug} [${cap}]: ${row.status} — ${detail}`
      bytes += utf8ByteLength(line) + (kept.length ? 1 : 0)
      if (bytes > MAX_DELEGATION_MICRO_LEDGER_BYTES) return kept.toReversed().join('\n')
      kept.push(line)
    }
    if (rows.length < pageSize) break
  }
  return kept.toReversed().join('\n')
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

function isRunConfirmedUnstartedForResumeRevert(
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
  if (!isConfirmedUnstartedRunFields(run, requireTerminal)) {
    return false
  }
  return !host.hasCommittedUserStop(run.id)
}

function revertUnstartedDelegationResumeLeadRunTx(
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
    hasAcceptedDelivery(transaction, run.id) ||
    !isRunConfirmedUnstartedForResumeRevert(host, run, Boolean(input.requireTerminal))
  ) {
    return false
  }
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
  if (matchingDelegations.length === 0) return false
  const yieldUser = input.disposition === 'yield_user'
  if (
    yieldUser &&
    (matchingDelegations.length < 2 ||
      matchingDelegations.some((t) => t.capability !== 'read_only' || !t.fanoutBatchId))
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

  // Clear `resumeLeadRunId` across EVERY linked row (including cancelled siblings), but stamp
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

  const recoverableIds = matchingDelegations
    .filter((row) => isDelegationResult(row))
    .map((row) => row.id)
  const first = matchingDelegations[0]!
  const defer =
    recoverableIds.length > 0 &&
    (yieldUser ||
      (input.disposition === 'defer_handoff' &&
        claimHandoffDeferral(host, run, first.parentRunId, first.fanoutBatchId ?? first.id, now)))
  let reissuedRetryCount = 0
  if (recoverableIds.length > 0) {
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
    recoverResultDeliveries(
      transaction,
      run.id,
      reissuedRows.map((row) => row.id),
    )
    transaction.run(
      sql`UPDATE incremental_triages SET lead_run_id=NULL WHERE session_id=${input.sessionId} AND batch_id=${first.fanoutBatchId ?? null} AND lead_run_id=${run.id}`,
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
      awaitingDelegationId: undefined,
      status: reissuedRetryCount > 0 ? 'failed' : 'waiting',
      automation: 'paused',
      pauseReason: reissuedRetryCount > 0 ? 'failure' : 'stopped',
      notice: reissuedRetryCount > 0 ? safeReason : undefined,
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
  const reverted = host.database.transaction((transaction) =>
    revertUnstartedDelegationResumeLeadRunTx(host, transaction, input),
  )
  if (!reverted) return { reverted: false }
  const run = host.findRun(input.runId)
  return {
    reverted: true,
    patch: host.createPatch(input.sessionId, run ? { runs: [run] } : {}),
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

export function hasDelegationsForResumeLeadRun(
  host: ConversationRepositoryHost,
  runId: string,
): boolean {
  const row = host.database
    .select({ id: roleDelegations.id })
    .from(roleDelegations)
    .where(eq(roleDelegations.resumeLeadRunId, runId))
    .limit(1)
    .get()
  return Boolean(row)
}

export function listDelegationsForParentRun(
  host: ConversationRepositoryHost,
  parentRunId: string,
): RoleDelegationSummary[] {
  return host.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(eq(roleDelegations.parentRunId, parentRunId))
    .orderBy(desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .all()
    .map(toDelegationSummary)
}

export function listDelegationsForSession(
  host: ConversationRepositoryHost,
  sessionId: string,
  limit = 64,
): RoleDelegationSummary[] {
  const safeLimit = Math.max(1, Math.min(256, Math.trunc(limit)))
  return host.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(eq(roleDelegations.sessionId, sessionId))
    .orderBy(asc(roleDelegations.createdAt), asc(roleDelegations.turnSequenceOrdinal))
    .limit(safeLimit)
    .all()
    .map(toDelegationSummary)
}

/**
 * Lists currently active/unclaimed delegations for a session ordered newest-first so long
 * sessions with >64 historical rows still discover their live fan-out batch on breaker pause.
 */
export function listActiveBatchDelegationsForSession(
  host: ConversationRepositoryHost,
  sessionId: string,
  limit = 32,
): RoleDelegationSummary[] {
  const safeLimit = Math.max(1, Math.min(64, Math.trunc(limit)))
  return host.database
    .select(delegationSummaryColumns)
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNull(roleDelegations.resumeClaimedAt),
        ne(roleDelegations.status, 'cancelled'),
      ),
    )
    .orderBy(desc(roleDelegations.createdAt), desc(roleDelegations.id))
    .limit(safeLimit)
    .all()
    .map(toDelegationSummary)
}
