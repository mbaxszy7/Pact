import { and, asc, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  LEAD_ROLE_ID,
  MAX_DELEGATION_MICRO_LEDGER_BYTES,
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
  conversationRunSourceRefs,
  roleDelegations,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { parseDelegationClarification } from './fanout-delegation-queries.js'
import {
  clearAwaitingDelegationOnPlanTx,
  ensureRootUserBatchGrantTx,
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

/**
 * CAS at-most-once Lead resumption after a settled/declined/failed delegation (Invariant I6).
 * Reuses `root_user_message_id` with ZERO pseudo user messages and seamlessly resumes
 * Phase 1 `/plan` drafting when `task.awaitingDelegationId === delegation.id`.
 */
export function beginDelegationResumeLeadRun(
  host: ConversationRepositoryHost,
  input: {
    readonly delegationId: string
    readonly handoffSourceRefs?: ReadonlyArray<HandoffSourceRef> | undefined
    readonly yieldOnly?: boolean | undefined
  },
):
  | {
      readonly run: AgentRun
      readonly delegation: StoredRoleDelegationRecord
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

    let delegation: typeof roleDelegations.$inferSelect | undefined
    let batchRows: Array<typeof roleDelegations.$inferSelect> = []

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
      const anyUnsettled = siblings.some((row) => {
        if (row.status === 'cancelled') return false
        if (
          row.status === 'queued_on_turn' ||
          row.status === 'awaiting_approval' ||
          row.status === 'approved' ||
          row.status === 'running'
        ) {
          return true
        }
        const clar = parseDelegationClarification(row.clarificationJson)
        return clar?.status === 'pending_lead' || clar?.status === 'pending_user'
      })
      if (anyUnsettled) return undefined

      // If every sibling was cancelled (e.g. user stopped all specialists), never auto-resume Lead.
      if (siblings.every((row) => row.status === 'cancelled')) {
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
        batchRows[0]
    } else {
      const clar = parseDelegationClarification(candidate.clarificationJson)
      if (clar?.status === 'pending_lead' || clar?.status === 'pending_user') {
        return undefined
      }
      delegation = transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            eq(roleDelegations.id, input.delegationId),
            isNull(roleDelegations.resumeClaimedAt),
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
          ),
        )
        .returning()
        .get()
      if (delegation) batchRows = [delegation]
    }
    if (!delegation) return undefined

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
        status: sessions.status,
        settingsRevision: sessions.settingsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, delegation.sessionId))
      .get()
    if (!session || session.status === 'archived') {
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
      const planResumeInvalidated =
        Boolean(currentTask.reviewerRebindRequired) ||
        (!currentTask.openMode && currentTask.automation === 'paused') ||
        inputSequenceAdvanced
      if (planResumeInvalidated) {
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
        .where(inArray(roleDelegations.id, batchIds))
        .run()
      return undefined
    }
    // Fail-closed monotonic read-only guard (Invariant I3): never elevate Lead to 'write'/'full'
    // if either the parent Lead Run or the current committed revision is read-only, or while
    // an unfinished non-Open Mode /plan or /review task is active on this session.
    const parentRun = host.findRun(delegation.parentRunId)
    const forceReadOnly = Boolean(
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
      revRow.leadCapability === 'read_only' || parentRun?.roleCapability === 'read_only'
        ? 'read_only'
        : 'write'
    const leadBindingGeneration =
      host.nativeContext(delegation.sessionId, revRow.leadAgentId, LEAD_ROLE_ID)
        ?.bindingGeneration ?? 1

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
        roleCapability: resumedRoleCapability,
        rolePersistence: 'persistent',
        turnWriteAccess: forceReadOnly ? 'read_only' : 'write',
        delegationId: null,
        status: 'starting',
        bindingGeneration: leadBindingGeneration,
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: session.settingsRevision,
        permissionMode: forceReadOnly ? 'ask' : revRow.leadPermissionMode,
        model: revRow.leadModel,
        effort: revRow.leadEffort,
        speed: revRow.leadSpeed,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    host.freezeRunSources(runId, input.handoffSourceRefs ?? [], Boolean(nextTask))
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
        .set({ resumeLeadRunId: runId, updatedAt: now })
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
      .set({ resumeLeadRunId: runId, updatedAt: now })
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
        delegationId: delegation.id,
        targetRoleSlug: delegation.targetRoleSlug,
        delegationStatus: delegation.status,
        ...(delegation.fanoutBatchId
          ? { fanoutBatchId: delegation.fanoutBatchId, batchSize: batchRows.length }
          : {}),
      }),
      createdAt: now,
    })

    const freezeReportRef = (
      row: typeof roleDelegations.$inferSelect,
    ): import('@pact/contracts').CollaborationDocument | undefined => {
      if (!row.specialistRunId) return undefined
      const specialistRun = host.findRun(row.specialistRunId)
      if (!specialistRun?.responseMessageId) return undefined
      const doc = host.messageDocument(
        row.sessionId,
        specialistRun.id,
        specialistRun.responseMessageId,
      )
      if (!doc) return undefined
      const existingRef = transaction
        .select({
          sourceRevision: conversationRunSourceRefs.sourceRevision,
          batchId: conversationRunSourceRefs.batchId,
          documentsJson: conversationRunSourceRefs.documentsJson,
        })
        .from(conversationRunSourceRefs)
        .where(
          and(
            eq(conversationRunSourceRefs.runId, runId),
            eq(conversationRunSourceRefs.sourceMessageId, specialistRun.responseMessageId),
          ),
        )
        .get()
      const existingDocs: unknown[] = []
      if (existingRef?.documentsJson) {
        try {
          const parsed: unknown = JSON.parse(existingRef.documentsJson)
          if (Array.isArray(parsed)) {
            existingDocs.push(...parsed)
          }
        } catch {
          // Ignore malformed legacy document metadata and append reportRef cleanly.
        }
      }
      const alreadyHasReport = existingDocs.some((entry) => {
        if (!entry || typeof entry !== 'object') return false
        const source: unknown = Reflect.get(entry, 'source')
        return Boolean(source && typeof source === 'object' && Reflect.get(source, 'id') === doc.id)
      })
      const mergedDocumentsJson = alreadyHasReport
        ? existingRef!.documentsJson
        : JSON.stringify([...existingDocs, { key: 'body', source: doc }])
      transaction
        .insert(conversationRunSourceRefs)
        .values({
          runId,
          sourceMessageId: specialistRun.responseMessageId,
          sourceRevision: existingRef?.sourceRevision ?? 1,
          batchId: existingRef?.batchId ?? null,
          documentsJson: mergedDocumentsJson,
        })
        .onConflictDoUpdate({
          target: [conversationRunSourceRefs.runId, conversationRunSourceRefs.sourceMessageId],
          set: { documentsJson: mergedDocumentsJson },
        })
        .run()
      return doc
    }

    const batchDelegations = batchRows.map((row) => ({
      row:
        row.id === delegation.id ? (updatedDelegation ?? row) : { ...row, resumeLeadRunId: runId },
      reportRef: freezeReportRef(row),
    }))
    const reportRef = batchDelegations.find((entry) => entry.row.id === delegation.id)?.reportRef

    const startedRun = host.findRun(runId)
    if (!startedRun) {
      throw new RunOperationConflictError('The resumed Lead Run could not be loaded.')
    }

    return {
      run: startedRun,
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
    patch = host.runPatch(claimed.run.id)
  } catch {
    patch = host.metadataPatch(claimed.delegation.sessionId)
  }
  return {
    run: claimed.run,
    delegation: toDelegationRecord(claimed.delegation),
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
 * Atomically claims `resumeClaimedAt` and pauses any `/plan` task waiting on this delegation
 * when pre-launch Lead resumption fails (e.g., Lead CLI offline or handoff preparation error)
 * so zero orphaned `starting` runs or deadlocked `awaitingDelegationId` tasks remain.
 */
export function pausePlanOnDelegationResumeFailure(
  host: ConversationRepositoryHost,
  input: { readonly delegationId: string; readonly reason: string },
): ConversationPatch | undefined {
  const claimed = host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const row = transaction
      .update(roleDelegations)
      .set({ resumeClaimedAt: now, updatedAt: now })
      .where(
        and(
          eq(roleDelegations.id, input.delegationId),
          isNull(roleDelegations.resumeClaimedAt),
          inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
        ),
      )
      .returning()
      .get()
    if (!row) return undefined
    let batchIds = [row.id]
    if (row.fanoutBatchId) {
      const siblingRows = transaction
        .select({ id: roleDelegations.id })
        .from(roleDelegations)
        .where(
          and(
            eq(roleDelegations.sessionId, row.sessionId),
            eq(roleDelegations.fanoutBatchId, row.fanoutBatchId),
          ),
        )
        .all()
      batchIds = siblingRows.map((entry) => entry.id)
      transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: now, updatedAt: now })
        .where(
          and(
            eq(roleDelegations.sessionId, row.sessionId),
            eq(roleDelegations.fanoutBatchId, row.fanoutBatchId),
            isNull(roleDelegations.resumeClaimedAt),
          ),
        )
        .run()
    }
    clearAwaitingDelegationOnPlanTx(host, row.sessionId, batchIds, 'failure', input.reason)
    appendAgentEvent(transaction, {
      sessionId: row.sessionId,
      runId: row.specialistRunId ?? row.parentRunId,
      eventType: 'delegation.lead_resume_failed',
      payload: JSON.stringify({
        delegationId: row.id,
        reason: input.reason.slice(0, 240),
      }),
      createdAt: now,
    })
    return row
  })
  return claimed ? host.metadataPatch(claimed.sessionId) : undefined
}

function cancelDelegationsWhere(
  host: ConversationRepositoryHost,
  sessionId: string,
  reason: string,
  runId?: string,
): { readonly cancelledIds: string[] } {
  return host.database.transaction((transaction) => {
    const now = new Date().toISOString()
    const stoppedRunDelegationId = runId
      ? transaction
          .select({ delegationId: agentRuns.delegationId })
          .from(agentRuns)
          .where(and(eq(agentRuns.id, runId), eq(agentRuns.sessionId, sessionId)))
          .get()?.delegationId
      : null
    const runFilter = runId
      ? stoppedRunDelegationId
        ? or(
            eq(roleDelegations.parentRunId, runId),
            eq(roleDelegations.specialistRunId, runId),
            eq(roleDelegations.id, stoppedRunDelegationId),
          )
        : or(eq(roleDelegations.parentRunId, runId), eq(roleDelegations.specialistRunId, runId))
      : undefined
    const cancelledRows = transaction
      .update(roleDelegations)
      .set({
        status: 'cancelled',
        declineReason: reason,
        clarificationJson: null,
        resumeClaimedAt: now,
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
    const unclaimedResumes = transaction
      .update(roleDelegations)
      .set({ resumeClaimedAt: now, updatedAt: now })
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          runFilter,
          inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
          isNull(roleDelegations.resumeClaimedAt),
        ),
      )
      .returning({ id: roleDelegations.id, fanoutBatchId: roleDelegations.fanoutBatchId })
      .all()
    const affectedRows = [...cancelledRows, ...unclaimedResumes]
    const cancelledIds = affectedRows.map((r) => r.id)
    if (cancelledIds.length > 0) {
      if (runId) {
        // Targeted single-specialist Stop: if another non-cancelled sibling in the same fan-out
        // batch still exists, keep the workflow task waiting and repoint its awaitingDelegationId
        // anchor if it happened to point to the stopped member.
        const currentTask = collaboration(host, sessionId)
        const stoppedAnchor = currentTask?.awaitingDelegationId
          ? affectedRows.find((r) => r.id === currentTask.awaitingDelegationId)
          : undefined
        if (stoppedAnchor?.fanoutBatchId && currentTask && !currentTask.ending) {
          const remainingSibling = transaction
            .select({ id: roleDelegations.id })
            .from(roleDelegations)
            .where(
              and(
                eq(roleDelegations.sessionId, sessionId),
                eq(roleDelegations.fanoutBatchId, stoppedAnchor.fanoutBatchId),
                ne(roleDelegations.status, 'cancelled'),
              ),
            )
            .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.id))
            .limit(1)
            .get()
          if (remainingSibling) {
            saveCollaboration(host, {
              ...currentTask,
              revision: currentTask.revision + 1,
              awaitingDelegationId: remainingSibling.id,
            })
          } else {
            clearAwaitingDelegationOnPlanTx(host, sessionId, cancelledIds, 'stopped')
          }
        } else if (!stoppedAnchor) {
          clearAwaitingDelegationOnPlanTx(host, sessionId, cancelledIds, 'stopped')
        } else {
          clearAwaitingDelegationOnPlanTx(host, sessionId, cancelledIds, 'stopped')
        }
      } else {
        clearAwaitingDelegationOnPlanTx(host, sessionId, cancelledIds, 'stopped')
      }
    }
    return { cancelledIds }
  })
}

/**
 * Cancels all active/queued/awaiting delegations on a session when the user clicks Stop
 * (Invariant I11: Stop cancels delegation and NEVER auto-resumes Lead).
 */
export function cancelActiveDelegationsForStop(
  host: ConversationRepositoryHost,
  sessionId: string,
  reason = 'user_stopped',
): { readonly cancelledIds: string[] } {
  return cancelDelegationsWhere(host, sessionId, reason)
}

/**
 * Cancels any pending/awaiting/approved/running delegation or unclaimed Lead resumption tied to
 * a specific foreground/background Run when the user stops that Run's background work (S2-F5).
 */
export function cancelDelegationsForRunStop(
  host: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  reason = 'user_stopped',
): { readonly cancelledIds: string[] } {
  return cancelDelegationsWhere(host, sessionId, reason, runId)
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
    .where(
      and(
        ne(sessions.status, 'archived'),
        isNull(sessions.archivedAt),
        or(
          inArray(roleDelegations.status, ['queued_on_turn', 'approved', 'running']),
          and(
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
            isNull(roleDelegations.resumeClaimedAt),
          ),
        ),
      ),
    )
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
  sessionId: string,
  rootUserMessageId: string,
): string {
  const rows = host.database
    .select({
      turnSequenceOrdinal: roleDelegations.turnSequenceOrdinal,
      targetRoleSlug: roleDelegations.targetRoleSlug,
      capability: roleDelegations.capability,
      status: roleDelegations.status,
      goal: roleDelegations.goal,
      resultSummary: roleDelegations.resultSummary,
      declineReason: roleDelegations.declineReason,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
      ),
    )
    .orderBy(asc(roleDelegations.turnSequenceOrdinal))
    .all()
  if (rows.length === 0) return ''

  const lines = rows.map((row) => {
    const cap = row.capability === 'write' ? 'W' : 'RO'
    const detail =
      row.status === 'completed'
        ? (row.resultSummary?.replace(/\s+/gu, ' ').slice(0, 120) ?? row.goal.slice(0, 80))
        : row.declineReason
          ? row.declineReason
          : row.goal.slice(0, 80)
    return `#${row.turnSequenceOrdinal} @${row.targetRoleSlug} [${cap}]: ${row.status} — ${detail}`
  })

  // Fit strictly within MAX_DELEGATION_MICRO_LEDGER_BYTES (keep newest entries).
  const kept: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!
    const lineBytes = utf8ByteLength(line) + (kept.length > 0 ? 1 : 0)
    if (bytes + lineBytes > MAX_DELEGATION_MICRO_LEDGER_BYTES) break
    kept.unshift(line)
    bytes += lineBytes
  }
  return kept.join('\n')
}

export function listDelegationsForParentRun(
  host: ConversationRepositoryHost,
  parentRunId: string,
): RoleDelegationSummary[] {
  return host.database
    .select()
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
    .select()
    .from(roleDelegations)
    .where(eq(roleDelegations.sessionId, sessionId))
    .orderBy(asc(roleDelegations.createdAt), asc(roleDelegations.turnSequenceOrdinal))
    .limit(safeLimit)
    .all()
    .map(toDelegationSummary)
}
