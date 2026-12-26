import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  delegationOutcomeReason,
  delegationOutcomeSchema,
  delegationSettlementMetadata,
  type DelegationSettlementMetadata,
  type DelegationOutcome,
  type DelegationOutcomeCode,
  type DelegationOutcomeKind,
  isDelegationResult,
  holdsFanoutBatch,
  RESULT_COALESCE_MS,
  type DeliveryRevision,
  type DelegationBatchProgress,
  isConcurrentReadDelegation,
  isDelegationEntryUnsettled,
  delegationPermissionMode,
  decodeDelegationResumeFailure,
  LEAD_ROLE_ID,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  MAX_DELEGATION_MICRO_LEDGER_BYTES,
  MAX_DELEGATION_RESUME_FAILURE_REASON_CHARS,
  projectAssistantDisplayText,
  utf8ByteLength,
  type AgentRun,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type ConversationPatch,
  type RoleDelegationSummary,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffSourceRef } from './types.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { workspaceGenerationFor } from '../live-predicates.js'
import {
  agentRuns,
  collaborationActionReceipts,
  collaborationInputs,
  conversationInputBatches,
  conversationMessages,
  roleDelegations,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import {
  EPHEMERAL_TAIL_SCAN_LIMIT,
  handoffEligibility,
  handoffRowFields,
  handoffRange,
} from './context-engine-queries.js'
import {
  handoffKey,
  admitsDelegationBackground,
  synthesisPeerSql,
} from './delegation-background.js'
import { freezeReportRef } from './delegation-report-queries.js'
import {
  recordDeliveryPause,
  isRunConfirmedUnstartedForResumeRevert,
  revertUnstartedDelegationResumeLeadRunTx,
} from './delegation-resume-recovery.js'
import {
  areInterveningMainInputsHandledByCurrentLeadTx,
  hasPendingMainInputTx,
  unstartedWriteFilter,
} from './delegation-user-input.js'
import {
  parseDelegationClarification,
  restoreTailClarificationTx,
} from './fanout-delegation-queries.js'
import { claimTriageNotes } from './incremental-triage-queries.js'
import { delegationResumeFacts } from './native-control-queries.js'
import { clearPassiveLeadRecoveryForManualResumeTx } from './native-recovery-block-queries.js'
import {
  claimResultDeliveries,
  undeliveredCancellations,
  latestResultDeliveries,
  nextResultWake,
  selectDeliveryResults,
  batchProgress,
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
  publicRunColumns,
  RunOperationConflictError,
} from './types.js'

export {
  revertUnstartedDelegationResumeLeadRun,
  recoverUnstartedDelegationResumeLeadRuns,
} from './delegation-resume-recovery.js'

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

// The resume reuses the original user message. Only a contiguous set of actual
// deliveries can carry its cursor past that root, never the current session tip.
function resumeHandoffCursor(
  host: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  rootUserMessageId: string,
  refs: readonly HandoffSourceRef[],
  throughSequence: number | undefined,
  resolutions: readonly (typeof roleDelegations.$inferSelect)[],
): number {
  const db = host.database
  const root = db.get<{ sequence: number }>(sql`
    SELECT sequence FROM conversation_messages WHERE id = ${rootUserMessageId}
      AND session_id = ${sessionId} AND role = 'user' AND state = 'complete' AND is_visible = 1
  `)
  if (!root) throw new RunOperationConflictError('The original delegation input is unavailable.')
  // Acceptance already covers the root. Earlier folded history cannot invalidate the post-root proof.
  const base = Math.max(
    handoffRange(host, sessionId, agentId, LEAD_ROLE_ID).afterSequence,
    root.sequence,
  )
  if (!refs.length) return base
  const ids = refs.map((ref) => ref.id)
  const delivered = db.get<{ sequence: number | null }>(sql`
    SELECT max(m.sequence) AS sequence FROM json_each(${JSON.stringify(ids)}) ref
    CROSS JOIN conversation_messages m ON m.id = ref.value
    WHERE m.session_id = ${sessionId} AND m.is_visible = 1
  `)?.sequence
  if (
    delivered == null ||
    delivered <= base ||
    (throughSequence !== undefined && delivered > throughSequence)
  )
    return base

  // A concurrent specialist may still own its report via result_deliveries.
  // An omission from the prompt is not evidence that the Lead received it.
  const eligible = handoffEligibility(host, sessionId, {
    agentId,
    roleId: LEAD_ROLE_ID,
    verifyCoverage: true,
  })
  const reportRuns = resolutions.flatMap((row) =>
    row.specialistRunId ? [row.specialistRunId] : [],
  )
  const rows = db
    .select({
      id: handoffRowFields.id,
      sequence: handoffRowFields.sequence,
      // Match freezeReportRef: only the final, complete response of a claimed specialist.
      reportId: sql<string | null>`CASE WHEN ${conversationMessages.state} = 'complete'
        AND ${inArray(agentRuns.id, reportRuns)} THEN ${publicRunColumns.responseMessageId} END`,
      required: sql<number>`CASE WHEN ${eligible} OR
      (${agentRuns.delegationId} IS NOT NULL AND ${conversationMessages.state} <> 'complete')
      THEN 1 ELSE 0 END`,
    })
    .from(
      sql`${conversationMessages} INDEXED BY conversation_messages_session_visible_sequence_idx`,
    )
    .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.isVisible, true),
        sql`${conversationMessages.sequence} > ${base} AND ${conversationMessages.sequence} <= ${delivered}`,
      ),
    )
    .orderBy(asc(conversationMessages.sequence))
    .limit(2 * EPHEMERAL_TAIL_SCAN_LIMIT)
    .all()
  const covered = new Set(ids)
  let cursor = base
  for (const row of rows) {
    if (row.id === row.reportId || covered.has(row.id)) cursor = row.sequence
    else if (row.required) break
  }
  return cursor
}

export function beginDelegationResumeLeadRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
    readonly handoffThroughSequence?: number | undefined
    readonly yieldOnly?: boolean | undefined
    readonly writerActiveReadOnly?: boolean
    readonly activeReaderIds?: readonly string[] | undefined
    /** Bind an already reserved checkout inside this transaction, before publishing the Run. */
    readonly bindWriteLease?: ((run: AgentRun) => void) | undefined
    /** Explicit early delivery or exact manual retry. Omit for all remaining once settled. */
    readonly deliveryResults?: readonly DeliveryRevision[] | undefined
    readonly expectedResultRevision?: number | undefined
    readonly expectedHandoff?: import('@pact/contracts').ExpectedBackgroundHandoff | undefined
    readonly trigger?: 'automatic' | 'manual_retry' | 'on_result'
  },
):
  | {
      readonly run: AgentRun
      readonly intentChanged: boolean
      readonly freezeReason?: string
      readonly strictFrozenResume: boolean
      readonly workflowOrSideChatFrozenResume: boolean
      readonly batchProgress?: DelegationBatchProgress | undefined
      readonly synthesisFanoutBatchId?: string | undefined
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

    const early = input.trigger === 'on_result'
    if (
      early &&
      (!candidate.fanoutBatchId ||
        candidate.deliveryMode !== 'on_result' ||
        !input.deliveryResults?.length)
    )
      return undefined
    // Only intermediate wakes yield to a follow-up that may need the final batch.
    if (early && host.queueState(candidate.sessionId).input?.state === 'queued') return undefined
    let allMembers = [candidate]
    const activeReaderIds =
      input.activeReaderIds?.length &&
      !input.yieldOnly &&
      !input.expectedHandoff &&
      (input.trigger !== 'manual_retry' || input.deliveryResults) &&
      candidate.fanoutBatchId &&
      isConcurrentReadDelegation(candidate)
        ? input.activeReaderIds
        : undefined

    // Include earlier attempts even after clarification replaces specialistRunId.
    const canClaim = (rows: typeof allMembers): boolean => {
      const unsettled = listUnsettledRunsForDelegationBatch(host, candidate.sessionId, {
        fanoutBatchId: candidate.fanoutBatchId,
        delegationIds: rows.map((row) => row.id),
        runIds: rows.flatMap((row) => (row.specialistRunId ? [row.specialistRunId] : [])),
      })
      if (
        unsettled.some(
          (run) => run.nativeEffectsState === 'pending' && !activeReaderIds?.includes(run.id),
        )
      )
        return false
      if (!input.yieldOnly && unsettled.some((run) => run.nativeEffectsState === 'unknown')) {
        if (input.trigger !== 'manual_retry' || input.expectedHandoff || activeReaderIds) {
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
      if (!siblings.length || siblings.length > MAX_READ_ONLY_DELEGATIONS_PER_TURN) return undefined
      allMembers = siblings
      if (
        siblings.some(
          (r) =>
            r.parentRunId !== candidate.parentRunId ||
            r.rootUserMessageId !== candidate.rootUserMessageId,
        )
      )
        return undefined
      if (siblings.some(isDelegationUnsettled) && !input.deliveryResults) return undefined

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

      const heldSibling = siblings.find(holdsFanoutBatch)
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
              isNull(roleDelegations.resumeClaimedAt),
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

      // Stop revocation on any recoverable sibling blocks the entire batch.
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
    }
    if (!canClaim(allMembers)) return undefined
    const latest = latestResultDeliveries(transaction, allMembers)
    // Async preparation may overlap another settlement. Fence the original revisions,
    // then include any newly ready gates or upgrade to the entire remaining tail.
    let selection = selectDeliveryResults(allMembers, latest, input.deliveryResults)
    if (early) {
      const wake = nextResultWake(transaction, candidate.sessionId)
      if (
        !wake ||
        wake.batchId !== candidate.fanoutBatchId ||
        selection.claimMembers.some((m) => m.deliveryMode !== 'on_result')
      )
        return undefined
      if (wake.kind === 'on_result') {
        if (!(Date.parse(wake.settledAt) + RESULT_COALESCE_MS <= Date.now())) return undefined
        selection = selectDeliveryResults(
          allMembers.filter((m) => m.deliveryMode === 'on_result' && !isDelegationUnsettled(m)),
          latest,
        )
      } else selection = selectDeliveryResults(allMembers, latest)
    }
    const { claimMembers, deliveryResults } = selection
    if (!claimMembers.length) return undefined
    if (claimMembers.some(isDelegationUnsettled)) return undefined
    if (input.deliveryResults && !claimMembers.some((r) => r.id === candidate.id))
      throw new RunOperationConflictError(
        'The selected result does not include the target delegation.',
      )
    const batchIds = claimMembers.map((row) => row.id)
    const delegation = claimMembers.find((row) => row.id === candidate.id) ?? claimMembers[0]!
    const claimBatch = () => {
      const { changes } = transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            inArray(roleDelegations.id, batchIds),
            isNull(roleDelegations.resumeClaimedAt),
            isNull(roleDelegations.resumeLeadRunId),
            isNull(roleDelegations.resumeFailedAt),
            deliverableStatus,
          ),
        )
        .run()
      if (changes !== claimMembers.length)
        throw new RunOperationConflictError('Delegation ownership changed.')
    }
    const supersedeBatch = () => {
      claimBatch()
      supersedeResults(transaction, claimMembers)
    }
    if (deliveryParentExpired(host, transaction, delegation)) {
      supersedeBatch()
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
          activeReaderIds
            ? sql`NOT ${synthesisPeerSql({ parentRunId: delegation.parentRunId, fanoutBatchId: delegation.fanoutBatchId, activeReaderIds })}`
            : undefined,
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
      supersedeBatch()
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
    const awaitingMatch = currentTask?.awaitingDelegationId
      ? claimMembers.find((row) => row.id === currentTask.awaitingDelegationId)
      : undefined
    const resumingAwaitingTask = Boolean(
      currentTask && !currentTask.ending && currentTask.status === 'waiting' && awaitingMatch,
    )
    // A progressed workflow may clear its stale wait but cannot resume a detached Lead.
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
        supersedeBatch()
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
        // Preserve explicit retry after restart without auto-resuming Lead.
        claimBatch()
        transaction
          .update(roleDelegations)
          .set({
            resumeClaimedAt: now,
            resumeFailedAt: now,
            resumeFailureReason: 'restart_interrupted',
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
        supersedeBatch()
        // Clear only the stale wait so reviewer rebind or queued input can proceed.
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
    if (input.yieldOnly) return undefined
    // Preserve the parent's access ceiling across successive synthesis turns.
    const parentRun = host.findRun(delegation.parentRunId)
    const parentFacts =
      parentRun?.runPurpose === 'delegation_synthesis'
        ? delegationResumeFacts(host, parentRun.id)
        : undefined
    if (!admitsDelegationBackground(host, delegation, false, input.expectedHandoff))
      throw new RunOperationConflictError('Lead background ownership changed before resume.')
    const intentChanged = claimMembers.some((row) => row.intentRevision !== session.intentRevision)
    let resumeFreezeReason: 'pending_input' | 'pending_writer' | 'unhandled_user_input' | null =
      null
    if (session.parentSessionId === null) {
      if (hasPendingMainInputTx(transaction, session.id)) resumeFreezeReason = 'pending_input'
      else if (
        transaction.get(sql`SELECT 1 FROM role_delegations d WHERE d.session_id=${session.id}
          AND d.capability='write' AND d.status IN ('queued_on_turn','awaiting_approval','approved','running')
          LIMIT 1`)
      )
        resumeFreezeReason = 'pending_writer'
      else if (
        intentChanged &&
        (!claimMembers.every((row) => row.capability === 'read_only') ||
          !areInterveningMainInputsHandledByCurrentLeadTx(transaction, {
            sessionId: session.id,
            parentRunId: delegation.parentRunId,
            rootUserMessageId: delegation.rootUserMessageId,
            leadAgentId: revRow.leadAgentId,
          }))
      )
        resumeFreezeReason = 'unhandled_user_input'
    }
    const freezeForUserInput = resumeFreezeReason !== null
    const resumedRoleCapability =
      (!input.expectedHandoff && (freezeForUserInput || parentFacts?.strictFrozenResume)) ||
      revRow.leadCapability === 'read_only' ||
      parentRun?.roleCapability === 'read_only'
        ? 'read_only'
        : 'write'
    const forceReadOnly = Boolean(
      input.expectedHandoff ||
      input.writerActiveReadOnly ||
      resumedRoleCapability === 'read_only' ||
      parentRun?.turnWriteAccess === 'read_only' ||
      resumingPlanDraft ||
      (currentTask &&
        !currentTask.ending &&
        currentTask.status !== 'complete' &&
        !currentTask.openMode),
    )
    const leadBindingGeneration =
      host.nativeContext(delegation.sessionId, revRow.leadAgentId, LEAD_ROLE_ID)
        ?.bindingGeneration ?? 1
    const isManualRecovery =
      input.trigger === 'manual_retry' && !input.expectedHandoff && !activeReaderIds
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
              activeReaderIds,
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
      supersedeBatch()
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
      supersedeBatch()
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

    const workflowOrSideChatFrozenResume = Boolean(
      parentFacts?.workflowOrSideChatFrozenResume ||
      session.parentSessionId !== null ||
      resumingPlanDraft ||
      (nextTask && !['implement', 'repair', 'collaborate'].includes(nextTask.stage)) ||
      (!nextTask &&
        currentTask &&
        !currentTask.ending &&
        currentTask.status !== 'complete' &&
        !currentTask.openMode),
    )
    const strictFrozenResume =
      freezeForUserInput ||
      workflowOrSideChatFrozenResume ||
      Boolean(parentFacts?.strictFrozenResume)
    if (input.expectedHandoff && strictFrozenResume && resumedRoleCapability === 'read_only') {
      throw new RunOperationConflictError(
        'Strict-frozen synthesis on a read-only Lead must wait for background work to drain.',
      )
    }
    const freezeReason = workflowOrSideChatFrozenResume
      ? 'workflow_or_side_chat'
      : (resumeFreezeReason ??
        (parentFacts?.strictFrozenResume
          ? (parentFacts.freezeReason ?? 'unhandled_user_input')
          : null))
    const synthesisFanoutBatchId =
      !session.parentSessionId &&
      !parentWfTurn &&
      !nextTask &&
      (!currentTask || currentTask.status === 'complete') &&
      parentRun?.roleId === LEAD_ROLE_ID &&
      parentRun.rolePersistence === 'persistent' &&
      !parentRun.delegationId &&
      !parentRun.collaboration &&
      !parentRun.forkSourceRunId &&
      allMembers.every(isConcurrentReadDelegation)
        ? (delegation.fanoutBatchId ?? undefined)
        : undefined
    if (
      (activeReaderIds ||
        (input.deliveryResults &&
          allMembers.some((m) => m.status !== 'cancelled' && !batchIds.includes(m.id)))) &&
      !synthesisFanoutBatchId
    )
      throw new RunOperationConflictError(
        'Workflow and side-chat Lead turns require exclusive admission.',
      )

    claimBatch()
    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        collaborationTaskId: nextTask?.id ?? null,
        collaborationKind: nextTask?.kind ?? null,
        collaborationStage: nextTask?.stage ?? null,
        sessionId: delegation.sessionId,
        workspaceGeneration: workspaceGenerationFor(delegation.sessionId),
        userMessageId: delegation.rootUserMessageId,
        agentId: revRow.leadAgentId,
        roleId: LEAD_ROLE_ID,
        roleSlug: LEAD_ROLE_ID,
        roleDisplayName: 'Lead',
        runPurpose: 'delegation_synthesis',
        handoffCursorSequence: resumeHandoffCursor(
          host,
          delegation.sessionId,
          revRow.leadAgentId,
          delegation.rootUserMessageId,
          input.handoffSourceRefs ?? [],
          input.handoffThroughSequence,
          claimMembers,
        ),
        roleCapability: resumedRoleCapability,
        rolePersistence: 'persistent',
        contextMode: 'incremental_handoff',
        turnWriteAccess: forceReadOnly || strictFrozenResume ? 'read_only' : 'write',
        delegationId: null,
        status: 'starting',
        bindingGeneration: leadBindingGeneration,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: workflowOrSideChatFrozenResume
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
    const deliveries = claimResultDeliveries(
      transaction,
      deliveryResults,
      runId,
      session.intentRevision,
    )
    claimTriageNotes(transaction, delegation.sessionId, delegation.fanoutBatchId, runId)
    // A still-uncovered escalation can inform the tail, but must not wake another Lead.
    if (early)
      transaction.run(sql`UPDATE incremental_triages SET phase='waiting' WHERE session_id=${delegation.sessionId}
      AND batch_id=${delegation.fanoutBatchId} AND phase='escalated' AND lead_run_id IS NULL`)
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

    const linked = transaction
      .update(roleDelegations)
      .set({ resumeLeadRunId: runId, updatedAt: now })
      .where(
        and(
          inArray(roleDelegations.id, batchIds),
          eq(roleDelegations.resumeClaimedAt, now),
          isNull(roleDelegations.resumeLeadRunId),
        ),
      )
      .returning()
      .all()
    if (linked.length !== claimMembers.length)
      throw new RunOperationConflictError('Delegation ownership changed.')
    const updatedDelegation = linked.find((r) => r.id === delegation.id)!

    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: now })
      .where(eq(sessions.id, delegation.sessionId))
      .run()

    const cancelledDelegationIds = undeliveredCancellations(transaction, allMembers)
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
        ...(freezeReason ? { freezeReason } : {}),
        strictFrozenResume,
        workflowOrSideChatFrozenResume,
        synthesisFanoutBatchId,
        ...(cancelledDelegationIds.length ? { cancelledDelegationIds } : {}),
        results: deliveries.map(({ taskId, resultRevision }) => ({ taskId, resultRevision })),
        targetRoleSlug: delegation.targetRoleSlug,
        delegationStatus: delegation.status,
        ...(delegation.fanoutBatchId
          ? { fanoutBatchId: delegation.fanoutBatchId, batchSize: allMembers.length }
          : {}),
      }),
      createdAt: now,
    })

    // Cancellations are context only. Never bind them to this Run or freeze a report.
    const batchDelegations = allMembers
      .filter((row) => batchIds.includes(row.id) || cancelledDelegationIds.includes(row.id))
      .map((member) => {
        const row = linked.find((r) => r.id === member.id) ?? member
        return {
          row,
          reportRef:
            row.status === 'cancelled' ? undefined : freezeReportRef(host, transaction, runId, row),
        }
      })
    const reportRef = batchDelegations.find((entry) => entry.row.id === delegation.id)?.reportRef

    const startedRun = host.findRun(runId)
    if (!startedRun) {
      throw new RunOperationConflictError('The resumed Lead Run could not be loaded.')
    }
    if (startedRun.turnWriteAccess === 'write') input.bindWriteLease?.(startedRun)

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
      ...(freezeReason ? { freezeReason } : {}),
      strictFrozenResume,
      workflowOrSideChatFrozenResume,
      batchProgress: batchProgress(allMembers, latest, deliveryResults),
      synthesisFanoutBatchId,
      delegationOutcome: event
        ? delegationOutcomeSchema.safeParse(JSON.parse(event.payload).delegationOutcome).data
        : undefined,
      delegation: updatedDelegation,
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
    ...(claimed.freezeReason ? { freezeReason: claimed.freezeReason } : {}),
    strictFrozenResume: claimed.strictFrozenResume,
    workflowOrSideChatFrozenResume: claimed.workflowOrSideChatFrozenResume,
    batchProgress: claimed.batchProgress,
    synthesisFanoutBatchId: claimed.synthesisFanoutBatchId,
    delegation: toDelegationRecord(claimed.delegation),
    delegationOutcome: claimed.delegationOutcome,
    patch,
    ...(claimed.reportRef ? { reportRef: claimed.reportRef } : {}),
    ...(claimed.delegation.fanoutBatchId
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
 * Ordinary preparation failures only hold the selected results. Safety pauses also gate later siblings.
 */
export function pausePlanOnDelegationResumeFailure(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly reason: string
    readonly deliveryResults?: readonly DeliveryRevision[] | undefined
  },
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
      const batchHold = holdsFanoutBatch({
        resumeFailedAt: now,
        resumeFailureReason: boundedReason,
      })
      const scoped = input.deliveryResults && !batchHold
      if (!batchHold && !scoped && siblings.some(isDelegationUnsettled)) return undefined
      const latest = latestResultDeliveries(transaction, siblings)
      const selected = siblings.filter(
        (r) =>
          isDelegationResult(r) &&
          !r.resumeClaimedAt &&
          !r.resumeLeadRunId &&
          (!scoped ||
            input.deliveryResults?.some(
              (d) =>
                d.taskId === r.id &&
                latest.some(
                  (v) =>
                    v.taskId === r.id &&
                    v.resultRevision === d.resultRevision &&
                    v.leadDeliveryState === 'pending',
                ),
            )),
      )
      batchIds = selected.map((r) => r.id)
      if (
        !batchIds.includes(candidate.id) ||
        (scoped && batchIds.length !== input.deliveryResults?.length)
      )
        return undefined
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
            inArray(roleDelegations.id, batchIds),
            isNull(roleDelegations.resumeClaimedAt),
            deliverableStatus,
          ),
        )
        .returning()
        .all()
      if (claimedNonCancelled.length !== selected.length)
        throw new RunOperationConflictError('The result selection changed.')
      recordDeliveryPause(
        transaction,
        candidate,
        now,
        latest.filter((r) => batchIds.includes(r.taskId)),
      )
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
    const failureCode = decodeDelegationResumeFailure(boundedReason).code
    clearAwaitingDelegationOnPlanTx(
      host,
      row.sessionId,
      batchIds,
      'failure',
      failureCode ?? boundedReason,
    )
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
    if (failureCode === 'loop_breaker_paused') {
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
  return claimed
    ? host.metadataPatch(claimed.sessionId, { fanoutBatchId: claimed.fanoutBatchId ?? undefined })
    : undefined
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
  readonly activeReaderIds?: readonly string[] | undefined
  readonly sessionId: string
  readonly delegationId: string
  recoverTail?: (run: AgentRun) => {
    needsLead?: import('@pact/contracts').SpecialistNeedsLeadPayload | undefined
    outcomeKind: DelegationOutcomeKind
    outcomeCode?: DelegationOutcomeCode | undefined
    outcomeReason?: string | undefined
    resultSummary: string
  }
}

export interface RetryDelegationResumeOutcome {
  readonly deliveryResults?: readonly DeliveryRevision[] | undefined
  readonly action: 'retried' | 'already_resumed' | 'already_pending' | 'clarification_parked'
  readonly delegation: StoredRoleDelegationRecord
  readonly patch: ConversationPatch
  readonly wasBreakerPause?: boolean | undefined
  readonly recoveredSettlements?: readonly {
    delegationId: string
    runId: string
    agentId: AgentRun['agentId']
    settlement: DelegationSettlementMetadata
  }[]
}

/**
 * Atomic CAS recovery for a settled delegation (or fan-out batch) whose automatic Lead resumption
 * failed. Clears `resumeClaimedAt` / `resumeFailureReason` / `resumeFailedAt` strictly when
 * the selected revisions are still pending and no incompatible Run exists.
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
    if (!isDelegationResult(candidate))
      throw new RunOperationConflictError('Stopped delegations cannot be resumed automatically.')
    const linkedResumeRunId = candidate.resumeLeadRunId
    let activeBatchRows = batchRows
    if (linkedResumeRunId) {
      const revertedUnstarted = revertUnstartedDelegationResumeLeadRunTx(host, transaction, {
        sessionId: input.sessionId,
        runId: linkedResumeRunId,
        delegationId: candidate.id,
        reason: 'dispatch_not_started',
        requireTerminal: true,
      })
      if (!revertedUnstarted) {
        return { action: 'already_resumed' as const, row: candidate }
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
    }
    const requestedRow = activeBatchRows.find((r) => r.id === candidate.id)!
    const hold = activeBatchRows.find(holdsFanoutBatch)
    const batchHold = !!hold
    // An older resident card can still point at a subset when a batch pause takes priority.
    const activeTargetRow = hold && requestedRow.resumeFailedAt ? hold : requestedRow
    const activeReaderIds =
      !batchHold &&
      input.activeReaderIds?.length &&
      candidate.fanoutBatchId &&
      activeBatchRows.every(isConcurrentReadDelegation)
        ? input.activeReaderIds
        : undefined
    const paused =
      !batchHold && candidate.fanoutBatchId
        ? transaction.get<{
            results: string
          }>(sql`SELECT json_extract(e.payload,'$.results') results FROM agent_event_journal e
        WHERE e.run_id=${candidate.parentRunId} AND e.session_id=${input.sessionId} AND e.event_type='delegation.delivery_paused'
          AND (${activeTargetRow.resumeFailedAt} IS NULL OR e.created_at=${activeTargetRow.resumeFailedAt}) AND json_extract(e.payload,'$.fanoutBatchId')=${candidate.fanoutBatchId}
          AND EXISTS(SELECT 1 FROM json_each(e.payload,'$.results') x WHERE json_extract(x.value,'$.taskId')=${candidate.id})
        ORDER BY e.sequence DESC LIMIT 1`)
        : undefined
    const exact: DeliveryRevision[] | undefined = paused ? JSON.parse(paused.results) : undefined
    const activeRecoverableRows = activeBatchRows.filter(
      (r) =>
        isDelegationResult(r) &&
        !r.resumeLeadRunId &&
        (batchHold
          ? holdsFanoutBatch(r)
          : exact
            ? exact.some((e) => e.taskId === r.id) &&
              r.resumeFailedAt === activeTargetRow.resumeFailedAt
            : activeTargetRow.resumeFailedAt
              ? r.resumeFailedAt === activeTargetRow.resumeFailedAt
              : !r.resumeClaimedAt && !r.resumeFailedAt),
    )
    if (
      !activeRecoverableRows.includes(activeTargetRow) ||
      (exact && exact.length !== activeRecoverableRows.length)
    )
      throw new RunOperationConflictError('This delegation is not waiting for resume recovery.')
    const activeRun = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, input.sessionId),
          inArray(agentRuns.status, [...activeRunStatuses]),
          ne(agentRuns.controlDisposition, 'abandoned'),
          isNull(agentRuns.forkSourceRunId),
          activeReaderIds
            ? sql`NOT ${synthesisPeerSql({ parentRunId: candidate.parentRunId, fanoutBatchId: candidate.fanoutBatchId, activeReaderIds })}`
            : undefined,
        ),
      )
      .get()
    if (activeRun) {
      throw new RunOperationConflictError('This Session already has an active Run.')
    }

    if (!exact && activeBatchRows.some(isDelegationUnsettled)) {
      throw new RunOperationConflictError(
        'Wait for all delegated specialists in this batch to finish before retrying Lead resumption.',
      )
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
    const pending = latestResultDeliveries(transaction, activeRecoverableRows)
    if (
      pending.length !== activeRecoverableRows.length ||
      pending.some(
        (r) =>
          r.leadDeliveryState !== 'pending' ||
          (exact &&
            !exact.some((e) => e.taskId === r.taskId && e.resultRevision === r.resultRevision)),
      )
    )
      throw new RunOperationConflictError('The result is no longer available for retry.')
    if (alreadyPending)
      return { action: 'already_pending' as const, row: activeTargetRow, deliveryResults: pending }

    const batchIds = activeRecoverableRows.map((entry) => entry.id)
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
    const recoveredIds = new Set<string>()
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
          outcomeReason:
            delegationOutcomeReason(row.status, recovered.outcomeKind, recovered.outcomeReason) ??
            null,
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
      recoveredIds.add(row.id)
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

    if (!parked && updatedRows.length !== batchIds.length)
      throw new RunOperationConflictError('The selected retry is no longer pending.')
    const updatedTarget =
      parked ?? updatedRows.find((entry) => entry.id === activeTargetRow.id) ?? activeTargetRow

    // A single retry can restore several answers. Only committed terminal rows are settlements.
    const recoveredSettlements = updatedRows
      .filter((row) => recoveredIds.has(row.id) && row.status === 'completed')
      .map((row) => ({
        delegationId: row.id,
        runId: row.specialistRunId ?? row.parentRunId,
        agentId: row.targetAgentId,
        settlement: delegationSettlementMetadata(
          row.status,
          row.outcomeKind,
          row.outcomeCode,
          row.outcomeReason !== null,
        ),
      }))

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
        ...delegationSettlementMetadata(
          updatedTarget.status,
          updatedTarget.outcomeKind,
          updatedTarget.outcomeCode,
          updatedTarget.outcomeReason !== null,
        ),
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
      deliveryResults: parked ? undefined : latestResultDeliveries(transaction, updatedRows),
      row: updatedTarget,
      recoveredSettlements,
      wasBreakerPause,
    }
  })

  return {
    action: result.action,
    ...('recoveredSettlements' in result && result.recoveredSettlements.length
      ? { recoveredSettlements: result.recoveredSettlements }
      : {}),
    ...('wasBreakerPause' in result ? { wasBreakerPause: result.wasBreakerPause } : {}),
    delegation: toDelegationRecord(result.row),
    patch: host.metadataPatch(input.sessionId, {
      fanoutBatchId: result.row.fanoutBatchId ?? undefined,
    }),
    deliveryResults: result.deliveryResults?.map(({ taskId, resultRevision }) => ({
      taskId,
      resultRevision,
    })),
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
    // Stop revokes retry even if a rejected synthesis is still draining its startup hook.
    // Keep the receipt owner until physical non-dispatch has been confirmed.
    const receiptBatches = new Set<string>()
    if (target.scope === 'session') {
      for (const id of revokeOrdinaryDeliveries(transaction, sessionId)) receiptBatches.add(id)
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
            runPurpose: agentRuns.runPurpose,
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
        const revocableRunMap = new Map(
          linkedRuns
            .filter(
              (leadRun) =>
                isRunConfirmedUnstartedForResumeRevert(host, leadRun, false) ||
                (leadRun.runPurpose === 'delegation_synthesis' &&
                  leadRun.nativeEffectsState === 'pending' &&
                  (leadRun.dispatchPhase === 'rejected' || leadRun.dispatchPhase === 'not_sent') &&
                  !leadRun.nativeTurnId &&
                  !leadRun.nativeOutcome &&
                  leadRun.failureKind !== 'unknown_delivery'),
            )
            .map((leadRun) => [leadRun.id, leadRun] as const),
        )
        const terminalUnstartedLeadRunIds = new Set<string>()
        for (const bound of boundRecoverableRows) {
          const leadRun = bound.resumeLeadRunId
            ? revocableRunMap.get(bound.resumeLeadRunId)
            : undefined
          if (!leadRun) continue
          if (leadRun.nativeEffectsState === 'pending') {
            const revoked = transaction.run(sql`UPDATE result_deliveries SET revoked_at=${now}
              WHERE session_id=${sessionId} AND delivery_run_id=${leadRun.id} AND task_id=${bound.id}
                AND lead_delivery_state IN ('claimed','unknown') AND revoked_at IS NULL`)
            if (!revoked.changes) continue
          }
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
          if (bound.fanoutBatchId) receiptBatches.add(bound.fanoutBatchId)
          if (
            leadRun.nativeEffectsState !== 'pending' &&
            (leadRun.status === 'failed' || leadRun.status === 'interrupted')
          ) {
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
      ...new Set([
        ...receiptBatches,
        ...affectedRows
          .map((r) => r.fanoutBatchId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ]),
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
  const { sessionId, rootUserMessageId, resumeLeadRunId } = before
  if (!resumeLeadRunId) return ''
  // Walk at most 128 indexed ordinals, including later ordinals already accepted by L1.
  const kept: string[] = []
  let bytes = 0
  let cursor = host.database.get<{
    end: number
  }>(sql`SELECT max(turn_sequence_ordinal)+1 AS "end" FROM role_delegations
    WHERE session_id=${sessionId} AND root_user_message_id=${rootUserMessageId}`).end
  const lower = Math.max(1, cursor - 128)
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
          sql`${roleDelegations.turnSequenceOrdinal}>=${lower} AND EXISTS(
            SELECT 1 FROM result_deliveries r JOIN agent_runs previous ON previous.id=r.delivery_run_id
            JOIN agent_runs current ON current.id=${resumeLeadRunId}
            WHERE r.task_id=${roleDelegations.id} AND r.origin_run_id=${roleDelegations.parentRunId}
              AND r.lead_delivery_state='accepted' AND previous.rowid<current.rowid
              AND r.session_id=current.session_id AND previous.role_persistence='persistent' AND previous.delegation_id IS NULL
              AND previous.run_purpose='delegation_synthesis' AND r.result_revision=(SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=r.task_id)
              AND current.run_purpose='delegation_synthesis' AND current.session_id=${sessionId} AND current.user_message_id=${rootUserMessageId}
              AND previous.session_id=current.session_id AND previous.user_message_id=current.user_message_id
              AND previous.role_id='lead' AND previous.agent_id=current.agent_id AND previous.binding_generation=current.binding_generation
              AND previous.control_disposition<>'abandoned' AND previous.fork_source_run_id IS NULL)`,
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
