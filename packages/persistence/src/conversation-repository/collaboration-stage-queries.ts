import { and, desc, eq, isNotNull, isNull, max, ne, sql } from 'drizzle-orm'
import { isDeepStrictEqual } from 'node:util'

import {
  agentDisplayName,
  bindCollaborationQuestions,
  buildInitialSettledReviewFindings,
  collaborationActor,
  collaborationInputProcessing,
  collaborationOpenPlanPublishAllowed,
  collaborationPlanAccepted,
  collaborationPlanMode,
  collaborationTurnAuthorizationSchema,
  collaborationWorkflowInputBasis,
  settleCollaborationStage,
  type CollaborationTask,
  type ConversationPatch,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  conversationInputBatches,
  conversationInputBatchMembers,
  conversationMessages,
  nativeRebuildOperations,
  roleDelegations,
  workflowReviewFindings,
  workflowTurns,
} from '../schema/index.js'
import { syncReviewFindingsSearchDocTx } from '../search-index-mutations.js'
import {
  resolveCheckpointBusinessRunId,
  settleCollaborationAction,
} from './collaboration-action-queries.js'
import {
  receivedCollaborationInput,
  decodedCollaboration,
  collaboration,
  storedCollaboration,
  workflowInputWasNotSent,
} from './collaboration-document-queries.js'
import { storedReceivedMetadata } from './helpers.js'
import { hasOutputUnavailable } from './run-lifecycle-recovery-queries.js'
import { RunOperationConflictError } from './types.js'

function incompleteWrite(row: { kind: string | null; code: string | null }) {
  return row.kind === 'partial' || row.kind === 'blocked' || row.code === 'brief_conflict'
}

function rootDelegationCodeChangeRunId(
  repo: ConversationRepositoryHost,
  sessionId: string,
  rootUserMessageId: string,
): string | undefined {
  const rows = repo.database
    .select({
      specialistRunId: roleDelegations.specialistRunId,
      turnWriteAccess: roleDelegations.turnWriteAccess,
      kind: roleDelegations.outcomeKind,
      code: roleDelegations.outcomeCode,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        eq(roleDelegations.status, 'completed'),
        isNotNull(roleDelegations.specialistRunId),
      ),
    )
    .orderBy(desc(roleDelegations.turnSequenceOrdinal), desc(roleDelegations.updatedAt))
    .all()
  for (const row of rows) {
    if (row.specialistRunId === null) continue
    if (repo.runHasRecordedCodeChanges(sessionId, row.specialistRunId)) {
      return row.specialistRunId
    }
    if (row.turnWriteAccess === 'write' && !incompleteWrite(row)) {
      const specialistRun = repo.findRun(row.specialistRunId)
      if (
        specialistRun &&
        isNonGitRecordingUnavailableReason(specialistRun.workspaceRecordingUnavailableReason)
      ) {
        return row.specialistRunId
      }
    }
  }
  return undefined
}

// Delivery is distinct from edits. A later revision can supersede a blocked attempt.
function latestWriteDelivery(
  repo: ConversationRepositoryHost,
  sessionId: string,
  rootUserMessageId: string,
) {
  const writer = repo.database
    .select({ kind: roleDelegations.outcomeKind, code: roleDelegations.outcomeCode })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.rootUserMessageId, rootUserMessageId),
        eq(roleDelegations.capability, 'write'),
        eq(roleDelegations.status, 'completed'),
        isNotNull(roleDelegations.specialistRunId),
      ),
    )
    .orderBy(desc(roleDelegations.turnSequenceOrdinal))
    .limit(1)
    .get()
  if (!writer) return 'none'
  return incompleteWrite(writer) ? 'incomplete' : 'done'
}

export function consumeReturnedInputReceiptTx(
  repo: ConversationRepositoryHost,
  input: {
    readonly sessionId: string
    readonly operationId: string
    readonly replacementMessageId: string
    readonly explicitReturnOperation: boolean
    readonly reason:
      | 'returned_input_sent'
      | 'new_input_sent'
      | 'returned_input_queued'
      | 'new_input_queued'
  },
): boolean {
  const returned = repo.verifyReturnedInput(input.operationId, input.sessionId)
  if (input.explicitReturnOperation && returned.record.state !== 'installed') {
    throw new RunOperationConflictError('Restore this input before sending it.')
  }
  const shouldWithdrawBatch = Boolean(
    returned.record.inputBatchRef?.id &&
    (!input.explicitReturnOperation
      ? returned.record.state === 'pending' || returned.record.state === 'installed'
      : returned.record.state === 'installed'),
  )
  const withdrewTaskNow = shouldWithdrawBatch
    ? withdrawInputBatch(repo, returned.record.inputBatchRef!.id)
    : false
  returned.record.state = 'consumed'
  repo.database
    .update(nativeRebuildOperations)
    .set({ returnedInputJson: JSON.stringify(returned.record) })
    .where(eq(nativeRebuildOperations.id, input.operationId))
    .run()
  repo.nativeFact(returned.record.runId, 'native.input_consumed', {
    operationId: input.operationId,
    messageId: returned.record.messageId,
    replacementMessageId: input.replacementMessageId,
    reason: input.reason,
  })
  return withdrewTaskNow
}

export function withdrawInputBatch(repo: ConversationRepositoryHost, batchId: string): boolean {
  const batch = repo.database
    .select()
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.id, batchId))
    .get()
  if (!batch) return false
  const task = collaboration(repo, batch.sessionId)
  const matchesBatchId = (id: string | undefined): boolean =>
    Boolean(
      id && (id === batch.clientMessageId || (batch.messageId !== null && id === batch.messageId)),
    )
  const taskReferencesBatch = Boolean(
    task &&
    (matchesBatchId(task.taskMessageId) ||
      matchesBatchId(task.latestUserMessageId) ||
      collaborationInputProcessing(task).pending?.inputId === batch.clientMessageId),
  )
  if (batch.bodyState === 'withdrawn' && !taskReferencesBatch) return false
  const now = new Date().toISOString()
  if (batch.bodyState !== 'withdrawn') {
    repo.database
      .update(conversationInputBatchMembers)
      .set({ state: 'withdrawn', updatedAt: now })
      .where(eq(conversationInputBatchMembers.batchId, batchId))
      .run()
    repo.database
      .update(conversationInputBatches)
      .set({ bodyState: 'withdrawn', state: 'closed', closedAt: now })
      .where(eq(conversationInputBatches.id, batchId))
      .run()
  }
  if (
    task &&
    !batch.taskId &&
    collaborationInputProcessing(task).pending?.inputId === batch.clientMessageId
  ) {
    const receipt = repo.database
      .select()
      .from(collaborationInputs)
      .where(eq(collaborationInputs.id, batch.clientMessageId))
      .get()
    if (
      receipt?.sessionId === task.sessionId &&
      !receipt.taskId &&
      (storedReceivedMetadata(receipt.metadataJson).workflowCommand ||
        storedReceivedMetadata(receipt.metadataJson).originCrossSession)
    ) {
      task.inputProcessing = { ...collaborationInputProcessing(task), pending: undefined }
      if (matchesBatchId(task.latestUserMessageId)) {
        const latest = repo.database
          .select({ messageId: conversationInputBatches.messageId })
          .from(conversationInputBatches)
          .innerJoin(
            conversationMessages,
            eq(conversationMessages.id, conversationInputBatches.messageId),
          )
          .where(
            and(
              eq(conversationInputBatches.taskId, task.id),
              ne(conversationInputBatches.bodyState, 'withdrawn'),
              isNotNull(conversationInputBatches.messageId),
              eq(conversationMessages.isVisible, true),
            ),
          )
          .orderBy(desc(conversationInputBatches.sequence))
          .limit(1)
          .get()
        task.latestUserMessageId = latest?.messageId ?? undefined
      }
      task.revision++
      saveCollaboration(repo, task)
      return true
    }
    const intent = receipt ? storedReceivedMetadata(receipt.metadataJson) : undefined
    if (
      receipt?.sessionId === task.sessionId &&
      receipt.taskId === task.id &&
      intent?.replyIntentBasis?.kind === 'ask_only'
    ) {
      const run = batch.runId ? repo.findRun(batch.runId) : undefined
      if (
        !run ||
        workflowInputWasNotSent(repo, run) ||
        (run.dispatchPhase === 'ended' && run.nativeOutcome && run.nativeEffectsState === 'settled')
      ) {
        task.inputProcessing = { ...collaborationInputProcessing(task), pending: undefined }
        repo.restoreAskCheckpoint(
          task,
          intent.replyIntentBasis,
          'restored',
          'The question was withdrawn.',
        )
        task.revision++
        saveCollaboration(repo, task)
        return true
      }
      return false
    }
  }
  if (batch.taskId === task?.id && !task.ending && matchesBatchId(task.taskMessageId)) {
    const dispatchedTurn = repo.database
      .select({ id: agentRuns.id })
      .from(workflowTurns)
      .innerJoin(agentRuns, eq(agentRuns.id, workflowTurns.runId))
      .where(
        and(
          eq(workflowTurns.taskId, task.id),
          sql`(${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') OR ${agentRuns.nativeTurnId} IS NOT NULL)`,
        ),
      )
      .limit(1)
      .get()
    if (!dispatchedTurn) {
      repo.database
        .update(collaborationActionReceipts)
        .set({ state: 'cancelled', active: false, updatedAt: now })
        .where(
          and(
            eq(collaborationActionReceipts.taskId, task.id),
            eq(collaborationActionReceipts.state, 'available'),
            eq(collaborationActionReceipts.active, true),
            isNull(collaborationActionReceipts.boundRunId),
          ),
        )
        .run()
      task.ending = {
        clientMessageId: batch.clientMessageId,
        taskRevision: task.revision,
        endedAt: now,
        reason: 'ended',
        unreviewedChanges: false,
      }
      task.automation = 'paused'
      task.nextStage = undefined
      task.latestUserMessageId = undefined
      task.inputProcessing = { ...collaborationInputProcessing(task), pending: undefined }
      task.revision++
      saveCollaboration(repo, task)
      repo.database
        .update(collaborationTasks)
        .set({ active: false, updatedAt: now })
        .where(eq(collaborationTasks.id, task.id))
        .run()
      appendAgentEvent(repo.database, {
        sessionId: task.sessionId,
        runId: task.runId,
        eventType: 'collaboration.task_ended',
        payload: JSON.stringify({
          taskId: task.id,
          reason: 'root_input_withdrawn',
          batchId: batch.id,
          clientMessageId: batch.clientMessageId,
        }),
        createdAt: now,
      })
      return true
    }
  }
  if (batch.taskId === task?.id && matchesBatchId(task.latestUserMessageId)) {
    const latest = repo.database
      .select({ messageId: conversationInputBatches.messageId })
      .from(conversationInputBatches)
      .innerJoin(
        conversationMessages,
        eq(conversationMessages.id, conversationInputBatches.messageId),
      )
      .where(
        and(
          eq(conversationInputBatches.taskId, task.id),
          ne(conversationInputBatches.bodyState, 'withdrawn'),
          isNotNull(conversationInputBatches.messageId),
          eq(conversationMessages.isVisible, true),
        ),
      )
      .orderBy(desc(conversationInputBatches.sequence))
      .limit(1)
      .get()
    task.latestUserMessageId = latest?.messageId ?? undefined
    const processing = collaborationInputProcessing(task)
    if (processing.pending?.inputSequence === batch.sequence) {
      // Withdrawal changes the input basis without a new confirmed reply. Retain
      // explicit pauses and require reconciliation before any automatic handoff.
      if (task.automation === 'active') {
        task.automation = 'paused'
        task.pauseReason = 'failure'
      }
      task.notice =
        'An input was withdrawn. Confirm the current scope before continuing collaboration.'
      const turn = repo.database
        .select()
        .from(workflowTurns)
        .where(and(eq(workflowTurns.runId, task.runId), eq(workflowTurns.taskId, task.id)))
        .get()
      const auth = turn
        ? collaborationTurnAuthorizationSchema.parse(JSON.parse(turn.authorizationJson))
        : undefined
      const previous =
        (auth?.stage === 'reply' || auth?.stage === 'collaborate') && turn
          ? (
              auth.inputProcessing ??
              collaborationInputProcessing(decodedCollaboration(repo, turn.stateJson))
            ).pending
          : undefined
      const source = previous
        ? repo.database
            .select({ id: conversationInputBatches.id })
            .from(conversationInputBatches)
            .where(
              and(
                eq(conversationInputBatches.taskId, task.id),
                eq(conversationInputBatches.clientMessageId, previous.inputId),
                eq(conversationInputBatches.sequence, previous.inputSequence),
                ne(conversationInputBatches.bodyState, 'withdrawn'),
              ),
            )
            .get()
        : undefined
      const settled = source
        ? repo.database
            .select({ sequence: agentEventJournal.sequence })
            .from(agentEventJournal)
            .where(
              and(
                eq(agentEventJournal.runId, task.runId),
                eq(agentEventJournal.eventType, 'workflow.input_settled'),
              ),
            )
            .limit(1)
            .get()
        : undefined
      task.inputProcessing = {
        ...processing,
        pending: source && !settled ? previous : undefined,
      }
    }
    task.revision++
    const previousRun = task.inputProcessing?.pending ? repo.findRun(task.runId) : undefined
    if (
      (task.stage === 'reply' || task.stage === 'collaborate') &&
      previousRun?.dispatchPhase === 'ended'
    ) {
      task.status = 'failed'
      task.notice =
        'A later message was withdrawn. Check the previous reply and send a follow-up if its input still needs confirmation.'
    }
    saveCollaboration(repo, task)
    if (previousRun?.dispatchPhase === 'ended') repo.recoverAppliedWorkflowResult(task.runId)
    return true
  }
  return false
}

export function saveCollaboration(repo: ConversationRepositoryHost, task: CollaborationTask): void {
  task = { ...task, inputProcessing: collaborationInputProcessing(task) }
  const persistent = repo.database
    .select({ inputSequence: collaborationTasks.inputSequence })
    .from(collaborationTasks)
    .where(eq(collaborationTasks.id, task.id))
    .get()
  task.inputSequence = persistent?.inputSequence ?? task.inputSequence
  if (task.planAcceptanceCoverage?.throughInputSequence !== task.inputSequence)
    task.planAcceptanceCoverage = undefined
  if (task.reviewControlCoverage?.inputSequence !== task.inputSequence)
    task.reviewControlCoverage = undefined
  task = storedCollaboration(repo, task)
  const now = new Date().toISOString()
  repo.database
    .update(collaborationTasks)
    .set({ stateJson: JSON.stringify(task), updatedAt: now })
    .where(eq(collaborationTasks.id, task.id))
    .run()
  const run = repo.findRun(task.runId)
  if (run)
    repo.database
      .update(agentRuns)
      .set({
        updatedAt: new Date(Math.max(Date.now(), Date.parse(run.updatedAt) + 1)).toISOString(),
      })
      .where(eq(agentRuns.id, run.id))
      .run()
}

/** Explicit maintenance operation for an accepted plan with no code authority to transfer. */

export function planRevisionBasisMatches(
  repo: ConversationRepositoryHost,
  current: CollaborationTask,
  next: CollaborationTask,
): boolean {
  return (
    isDeepStrictEqual(current.planRevision, next.planRevision) &&
    (!current.planRevision ||
      (current.inputSequence === next.inputSequence &&
        current.handledInputSequence === next.handledInputSequence &&
        isDeepStrictEqual(
          collaborationInputProcessing(current),
          collaborationInputProcessing(next),
        ) &&
        current.planVersion === next.planVersion &&
        current.planInputSequence === next.planInputSequence &&
        current.codeRunId === next.codeRunId &&
        isDeepStrictEqual(current.planReference, next.planReference) &&
        isDeepStrictEqual(current.review, next.review) &&
        isDeepStrictEqual(current.reviewScopeRef, next.reviewScopeRef)))
  )
}

export function setCollaborationState(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): ConversationPatch {
  return repo.database.transaction(() => {
    const current = collaboration(repo, task.sessionId)
    if (
      !current ||
      current.id !== task.id ||
      current.revision + 1 !== task.revision ||
      current.owner !== task.owner ||
      current.reviewer !== task.reviewer ||
      !isDeepStrictEqual(current.planAcceptanceCoverage, task.planAcceptanceCoverage) ||
      !isDeepStrictEqual(current.reviewControlCoverage, task.reviewControlCoverage) ||
      !planRevisionBasisMatches(repo, current, task) ||
      (current.planRevision &&
        (task.status === 'complete' ||
          task.stage !== current.stage ||
          task.actor !== current.actor ||
          task.runId !== current.runId ||
          !isDeepStrictEqual(current.pendingWork, task.pendingWork)))
    )
      throw new RunOperationConflictError('The collaboration changed before this action.')
    saveCollaboration(repo, task)
    return repo.metadataPatch(task.sessionId)
  })
}

export function pauseCollaboration(
  repo: ConversationRepositoryHost,
  sessionId: string,
  reason: NonNullable<CollaborationTask['pauseReason']>,
): ConversationPatch {
  return repo.database.transaction(() => {
    const task = collaboration(repo, sessionId)
    if (task && task.status !== 'complete') {
      task.automation = 'paused'
      task.pauseReason = reason
      task.revision++
      task.notice =
        reason === 'user_message'
          ? 'Automatic collaboration is paused. Your message will be answered next.'
          : 'Collaboration is paused. Continue when ready.'
      saveCollaboration(repo, task)
    }
    return repo.metadataPatch(sessionId)
  })
}

/** Terminal retirement for confirmed replacement, inside the caller's transaction. */

/** Whether the latest authorized write lacks a successful settled review of that exact write. */
function collaborationUnreviewedWrite(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): boolean {
  // A current or interrupted write is reviewed before an earlier code Run it may supersede.
  const currentWrite =
    task.pendingWork?.runId ??
    (task.stage === 'implement' || task.stage === 'repair' ? task.runId : undefined)
  const currentRun = currentWrite ? repo.findRun(currentWrite) : undefined
  const lastWrite =
    currentRun && !workflowInputWasNotSent(repo, currentRun) ? currentRun.id : task.codeRunId
  if (!lastWrite) return false
  const review = task.review
  if (
    !review ||
    review.stage !== 'code_review' ||
    review.verdict === 'incomplete' ||
    !review.scopeRef ||
    !review.document
  )
    return true
  const reviewRun = repo.findRun(review.runId)
  const turn = repo.database
    .select({ applied: workflowTurns.applied, state: workflowTurns.stateJson })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, review.runId))
    .get()
  if (
    !turn?.applied ||
    !reviewRun ||
    reviewRun.dispatchPhase !== 'ended' ||
    reviewRun.nativeOutcome !== 'completed' ||
    reviewRun.nativeEffectsState !== 'settled' ||
    !repo.hasCompleteResponse(review.runId)
  )
    return true
  const frozen = decodedCollaboration(repo, turn.state)
  return !(
    frozen.codeRunId === lastWrite &&
    frozen.review?.stage === 'code_review' &&
    frozen.review.verdict !== 'incomplete' &&
    Boolean(frozen.review.scopeRef) &&
    Boolean(frozen.review.document)
  )
}

/** Terminal retirement for confirmed replacement, inside the caller's transaction. */
export function replaceCollaborationTask(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  input: {
    clientMessageId: string
    taskRevision: number
  },
): void {
  const now = new Date().toISOString()
  // Only unused task-bound grants retire; bound receipts and native evidence stay fenced by CAS.
  repo.database
    .update(collaborationActionReceipts)
    .set({ state: 'cancelled', active: false, updatedAt: now })
    .where(
      and(
        eq(collaborationActionReceipts.taskId, task.id),
        eq(collaborationActionReceipts.state, 'available'),
        eq(collaborationActionReceipts.active, true),
        isNull(collaborationActionReceipts.boundRunId),
      ),
    )
    .run()
  const unreviewedChanges = collaborationUnreviewedWrite(repo, task)
  appendAgentEvent(repo.database, {
    sessionId: task.sessionId,
    runId: task.runId,
    eventType: 'collaboration.task_replaced',
    payload: JSON.stringify({
      taskId: task.id,
      nonce: input.clientMessageId,
      stage: task.stage,
      status: task.status,
      pendingWorkStage: task.pendingWork?.stage ?? null,
      planRevision: Boolean(task.planRevision),
      unreviewedChanges,
      inputId: input.clientMessageId,
    }),
    createdAt: now,
  })
  task.ending = {
    clientMessageId: input.clientMessageId,
    taskRevision: input.taskRevision,
    endedAt: now,
    reason: 'replaced',
    replacementMessageId: input.clientMessageId,
    unreviewedChanges,
  }
  task.automation = 'paused'
  task.nextStage = undefined
  task.revision++
  saveCollaboration(repo, task)
  repo.database
    .update(collaborationTasks)
    .set({ active: false, updatedAt: now })
    .where(eq(collaborationTasks.id, task.id))
    .run()
}

/** Whether the latest authorized write lacks a successful settled review of that exact write. */

export function collaborationReplacementProjection(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): NonNullable<import('@pact/contracts').CollaborationView['replacement']> {
  const agentName = (stage: Parameters<typeof collaborationActor>[1]) =>
    agentDisplayName(collaborationActor(task, stage))
  const unreviewedChanges = collaborationUnreviewedWrite(repo, task)
  const review = task.review
  const summary = task.planRevision
    ? 'The requirement change has not been re-planned.'
    : task.pendingWork
      ? `${agentName(task.pendingWork.stage)}'s ${
          task.pendingWork.stage === 'implement' ? 'implementation' : 'repair'
        } was interrupted and will not be resumed.`
      : task.status === 'running' && (task.stage === 'implement' || task.stage === 'repair')
        ? `${agentName(task.stage)} is still working. That response finishes first; its changes will not be reviewed.`
        : unreviewedChanges
          ? `${agentName('implement')}'s changes have not been reviewed.`
          : review?.stage === 'code_review' &&
              review.verdict === 'changes_requested' &&
              review.inputSequence === collaborationWorkflowInputBasis(task).inputSequence
            ? `${agentName('code_review')} requested changes that have not been addressed.`
            : collaborationPlanAccepted(task) && !task.codeRunId
              ? `Plan v${task.planReference?.version ?? task.planVersion} is accepted but not implemented.`
              : task.stage === 'plan'
                ? 'The plan is still being prepared.'
                : task.stage === 'plan_review'
                  ? `Plan v${task.planReference?.version ?? task.planVersion} is still in review.`
                  : 'This task is paused.'
  return {
    summary: summary.slice(0, 512),
    unreviewedChanges,
  }
}

const LEGACY_0107_RECORDING_UNAVAILABLE_REASON = 'Recorded before upgrading to Git Checkpoints.'

export const NON_GIT_RECORDING_UNAVAILABLE_REASON =
  'Checkpoints, Diff, and Undo require a Git repository. Initialize Git in this Project (and re-add it if needed) to enable them.'

export function isLegacy0107CodeChangeRun(reason: string | null | undefined): boolean {
  return reason === LEGACY_0107_RECORDING_UNAVAILABLE_REASON
}

export function isNonGitRecordingUnavailableReason(reason: string | null | undefined): boolean {
  return reason === NON_GIT_RECORDING_UNAVAILABLE_REASON
}

export function isBoundNonGitCodeFixRun(
  repo: ConversationRepositoryHost,
  runId: string,
  review?: CollaborationTask['review'] | null,
): boolean {
  let currentRunId: string | undefined = runId
  const visited = new Set<string>()
  let isFixLineage = false
  for (let hop = 0; hop < 32 && currentRunId && !visited.has(currentRunId); hop += 1) {
    visited.add(currentRunId)
    const receipt = repo.database
      .select({
        action: collaborationActionReceipts.action,
        basisJson: collaborationActionReceipts.basisJson,
      })
      .from(collaborationActionReceipts)
      .where(eq(collaborationActionReceipts.boundRunId, currentRunId))
      .limit(1)
      .get()
    if (!receipt) {
      // A Retry after Ask-only points to the settled Ask Run;
      // follow the verified Ask checkpoint back to the underlying failed business Run.
      const askTurn = repo.database
        .select({
          taskId: workflowTurns.taskId,
          authorizationJson: workflowTurns.authorizationJson,
        })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, currentRunId))
        .get()
      const askRun = askTurn ? repo.findRun(currentRunId) : undefined
      if (askTurn && askRun) {
        let resolvedFromAsk: string | undefined
        try {
          const parsedAsk = collaborationTurnAuthorizationSchema.safeParse(
            JSON.parse(askTurn.authorizationJson),
          )
          if (
            parsedAsk.success &&
            parsedAsk.data.stage === 'reply' &&
            parsedAsk.data.replyIntentBasis?.kind === 'ask_only'
          ) {
            resolvedFromAsk = resolveCheckpointBusinessRunId(
              repo,
              {
                id: askTurn.taskId,
                sessionId: askRun.sessionId,
                runId: currentRunId,
                status: 'failed',
              },
              true,
            )
          }
        } catch {
          resolvedFromAsk = undefined
        }
        if (resolvedFromAsk && resolvedFromAsk !== currentRunId) {
          currentRunId = resolvedFromAsk
          continue
        }
      }
      currentRunId = undefined
      continue
    }
    if (receipt.action === 'fix') {
      isFixLineage = true
      break
    }
    if (receipt.action !== 'retry') break
    let previousRunId: string | undefined
    try {
      const basis: unknown = JSON.parse(receipt.basisJson)
      if (basis && typeof basis === 'object') {
        if ('sourceRunId' in basis && typeof basis.sourceRunId === 'string') {
          previousRunId = basis.sourceRunId
        } else if ('handoff' in basis) {
          const { handoff } = basis
          if (handoff && typeof handoff === 'object' && 'freshnessGuard' in handoff) {
            const { freshnessGuard } = handoff
            if (
              freshnessGuard &&
              typeof freshnessGuard === 'object' &&
              'runId' in freshnessGuard &&
              typeof freshnessGuard.runId === 'string'
            ) {
              previousRunId = freshnessGuard.runId
            }
          }
        }
      }
    } catch {
      previousRunId = undefined
    }
    currentRunId = previousRunId
  }
  if (!isFixLineage) return false
  if (review !== undefined) {
    return review?.stage === 'code_review' && review.verdict === 'changes_requested'
  }
  const turn = repo.database
    .select({ stateJson: workflowTurns.stateJson })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, runId))
    .get()
  if (!turn) return false
  const frozen = decodedCollaboration(repo, turn.stateJson)
  return frozen.review?.stage === 'code_review' && frozen.review.verdict === 'changes_requested'
}

export function reconcileCompletedCollaboration(
  repo: ConversationRepositoryHost,
  runId: string,
): ConversationPatch | undefined {
  const run = repo.findRun(runId)
  if (
    !run?.collaboration ||
    run.forkSourceRunId ||
    (run.dispatchPhase !== 'ended' && !workflowInputWasNotSent(repo, run))
  )
    return undefined
  const task = collaboration(repo, run.sessionId)
  const before = task?.revision
  const userStopped = repo.hasCommittedUserStop(run.id)
  finishCollaboration(
    repo,
    runId,
    !userStopped && run.dispatchPhase === 'ended' && run.nativeOutcome === 'completed',
  )
  return collaboration(repo, run.sessionId)?.revision !== before
    ? repo.metadataPatch(run.sessionId)
    : undefined
}

export function finishCollaboration(
  repo: ConversationRepositoryHost,
  runId: string,
  complete: boolean,
  notice?: string,
): void {
  repo.database.transaction(() => {
    const run = repo.findRun(runId)
    const turn = repo.database
      .select()
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, runId))
      .get()
    if (!run || run.forkSourceRunId || !turn || run.controlDisposition === 'abandoned') return
    settleCollaborationAction(repo, run)
    if (turn.applied) {
      if (complete) repo.recoverAppliedWorkflowResult(runId)
      return
    }
    const current = collaboration(repo, run.sessionId)
    const isCurrent = current?.id === turn.taskId && current.runId === runId
    if (!isCurrent) return
    const task = current
    task.inputProcessing = collaborationInputProcessing(task)
    const auth = collaborationTurnAuthorizationSchema.parse(JSON.parse(turn.authorizationJson))
    const frozen = decodedCollaboration(repo, turn.stateJson)
    const userStopped = repo.hasCommittedUserStop(run.id)
    const nativeCompleted =
      complete && !userStopped && run.dispatchPhase === 'ended' && run.nativeOutcome === 'completed'
    if (auth.replyIntentBasis?.kind === 'ask_only') {
      repo.finishAskOnly(task, run, auth, nativeCompleted, notice)
      return
    }
    const unstarted = workflowInputWasNotSent(repo, run)
    const effectsSettled =
      run.nativeEffectsState === 'settled' || run.nativeEffectsState === 'not_dispatched'
    if (nativeCompleted && !effectsSettled) {
      if (
        run.nativeEffectsState === 'unknown' &&
        (task.status !== 'failed' || task.automation !== 'paused')
      ) {
        Object.assign(
          task,
          settleCollaborationStage(task, { kind: 'unavailable', reason: 'effects' }),
        )
        task.revision++
        saveCollaboration(repo, task)
      }
      return
    }
    // Terminal receipts, archived output and effect settlement can arrive before T1.
    // Do not consume the one-shot workflow transition while capture is in flight.
    const proof =
      nativeCompleted && (auth.stage === 'plan_review' || auth.stage === 'code_review')
        ? repo.database.get<{ verified: number; completion: string | null }>(
            sql`SELECT verified,completion FROM workspace_review_evidence WHERE run_id=${runId} AND formal=1`,
          )
        : undefined
    if (proof?.completion === null && !proof.verified) return
    const coldMissingOutput =
      run.rolePersistence === 'ephemeral_cold' &&
      run.status === 'interrupted' &&
      run.dispatchPhase === 'ended' &&
      run.nativeOutcome === 'completed' &&
      !hasOutputUnavailable(repo, runId)
    if (
      nativeCompleted &&
      !repo.hasCompleteResponse(runId) &&
      run.status !== 'completed' &&
      !coldMissingOutput
    )
      return
    if (!nativeCompleted) {
      const ended = run.dispatchPhase === 'ended'
      Object.assign(
        task,
        settleCollaborationStage(task, {
          kind: 'interrupted',
          authorization: auth,
          stopped:
            run.nativeOutcome !== 'failed' && (run.nativeOutcome === 'interrupted' || userStopped),
          unstarted,
          failed: run.nativeOutcome === 'failed',
          ended,
          effectsSettled,
          completeResponse: false,
          ...(turn.reservation ? { reservation: turn.reservation } : {}),
          ...(notice !== undefined ? { notice } : {}),
        }),
      )
      task.revision++
      saveCollaboration(repo, task)
      if (unstarted || run.dispatchPhase === 'ended')
        repo.database
          .update(workflowTurns)
          .set({
            applied: true,
            stateJson: JSON.stringify({
              ...task,
              inputSequence: auth.inputSequence,
              latestUserMessageId: frozen.latestUserMessageId,
            }),
          })
          .where(eq(workflowTurns.runId, runId))
          .run()
      return
    }
    const messageId = run.responseMessageId
    const report = messageId ? repo.messageDocument(run.sessionId, runId, messageId) : undefined
    const plan =
      turn.planBodyId && turn.planNativeId
        ? repo.documentReference(run.sessionId, turn.planBodyId)
        : undefined
    const queuedDelegation =
      auth.stage === 'plan' ||
      auth.stage === 'implement' ||
      (frozen.openMode && auth.stage === 'collaborate')
        ? repo.database
            .select({ id: roleDelegations.id })
            .from(roleDelegations)
            .where(
              and(
                eq(roleDelegations.parentRunId, runId),
                eq(roleDelegations.status, 'queued_on_turn'),
              ),
            )
            .limit(1)
            .get()
        : undefined
    const planner = collaborationPlanMode(frozen, auth)
    const canPublishPlan = planner || collaborationOpenPlanPublishAllowed(frozen, auth)
    if (
      (!report && !plan && !queuedDelegation) ||
      ((auth.stage === 'plan_review' || auth.stage === 'code_review') && !report)
    ) {
      Object.assign(task, settleCollaborationStage(task, { kind: 'unavailable', reason: 'source' }))
      task.revision++
      saveCollaboration(repo, task)
      return
    }
    const retained = repo.workflowPlanRetention(runId, turn.planNativeId)
    const planSettled = Boolean(
      canPublishPlan && turn.planNativeId && repo.settleWorkflowPlan(task, run, auth, turn),
    )
    // A completed older root cannot settle or fail a newer accepted input.
    // A real failed Plan capture still pauses automation when newer input is queued.
    const supersededInput =
      ((auth.inputSequence < task.inputSequence &&
        task.inputProcessing?.pending?.inputSequence === task.inputSequence) ||
        Boolean(receivedCollaborationInput(repo, task.sessionId))) &&
      (!canPublishPlan || !repo.workflowPlanCaptureFailed(runId))
    task.sourceMessageId = messageId ?? run.userMessageId
    task.authorization = auth
    task.handledInputSequence = Math.max(task.handledInputSequence, auth.inputSequence)
    task.notice = undefined
    if (auth.stage === 'reply') {
      Object.assign(task, settleCollaborationStage(task, { kind: 'reply' }))
      if (
        !supersededInput &&
        !repo.settleWorkflowInput(task, run, auth, turn, planSettled) &&
        task.status === 'waiting'
      )
        Object.assign(
          task,
          settleCollaborationStage(task, { kind: 'unavailable', reason: 'reply' }),
        )
    } else if (auth.stage === 'plan') {
      const unanswered =
        !planSettled && !supersededInput && repo.workflowPlanHasUnansweredInput(runId)
      const planCaptureFailed = !planSettled && repo.workflowPlanCaptureFailed(runId)
      const hasWorkflowDecision =
        planSettled || unanswered || planCaptureFailed || Boolean(repo.workflowInputResult(runId))
      if ((hasWorkflowDecision || supersededInput) && queuedDelegation) {
        // Same-turn Plan/workflow-decision-wins, capture failure, or superseded input (Invariant I6):
        // supersede undelivered delegation with zero quota burned.
        const now = new Date().toISOString()
        repo.database
          .update(roleDelegations)
          .set({
            approvalPromptJson: null,
            status: 'cancelled',
            declineCode: supersededInput
              ? 'superseded_by_user_input'
              : planCaptureFailed
                ? 'superseded_by_plan_capture_failure'
                : 'superseded_by_plan_submission',
            resumeClaimedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.id, queuedDelegation.id),
              eq(roleDelegations.status, 'queued_on_turn'),
            ),
          )
          .run()
      }
      const awaitingDelegationId =
        !hasWorkflowDecision && !supersededInput ? queuedDelegation?.id : undefined
      const observed =
        !planSettled &&
        !supersededInput &&
        !unanswered &&
        !awaitingDelegationId &&
        Boolean(plan || retained || planCaptureFailed || repo.workflowInputResult(runId))
      Object.assign(
        task,
        settleCollaborationStage(task, {
          kind: 'plan',
          authorization: auth,
          settled: planSettled,
          supersededInput,
          observed,
          ...(awaitingDelegationId ? { awaitingDelegationId } : {}),
          ...(unanswered
            ? {
                decision: {
                  runId,
                  inputSequence: auth.inputSequence,
                  ...(messageId ? { messageId } : {}),
                  questions: bindCollaborationQuestions(repo.workflowInputResult(runId)?.questions),
                  actor: auth.actor,
                  ...(run.roleId ? { roleId: run.roleId } : {}),
                },
              }
            : {}),
        }),
      )
    } else if (auth.stage === 'plan_review' || auth.stage === 'code_review') {
      const hasAuthenticatedReview = Boolean(
        proof?.verified === 1 && !turn.verdictConflict && turn.verdict && report?.chars,
      )
      const verdict = hasAuthenticatedReview && turn.verdict ? turn.verdict : 'incomplete'
      const rawObservation = hasAuthenticatedReview ? repo.workflowReviewResult(runId) : undefined
      const observation =
        rawObservation && rawObservation.verdict === verdict ? rawObservation : undefined
      const needsDecision = verdict === 'needs_user'
      Object.assign(
        task,
        settleCollaborationStage(task, {
          kind: 'review',
          authorization: { ...auth, stage: auth.stage },
          verdict,
          verdictConflict: turn.verdictConflict,
          supersededInput,
          ...(report ? { document: report } : {}),
          ...(needsDecision
            ? {
                decision: {
                  runId,
                  inputSequence: auth.inputSequence,
                  ...(messageId ? { messageId } : {}),
                  questions: bindCollaborationQuestions(observation?.questions),
                  actor: auth.actor,
                },
              }
            : {}),
        }),
      )
      if (observation && (observation.findings?.length || observation.findingsMeta)) {
        const settledFindings = buildInitialSettledReviewFindings(observation.findings ?? [])
        const blockingCount = settledFindings.filter((finding) => finding.blocking).length
        const settledJournalSeq =
          repo.database
            .select({ value: max(agentEventJournal.sequence) })
            .from(agentEventJournal)
            .where(eq(agentEventJournal.sessionId, run.sessionId))
            .get()?.value ?? null
        repo.database
          .insert(workflowReviewFindings)
          .values({
            runId,
            findingsJson: JSON.stringify(settledFindings),
            totalCount: settledFindings.length,
            blockingCount,
            truncated: observation.findingsMeta?.truncated ?? false,
            droppedCount: observation.findingsMeta?.droppedCount ?? 0,
            settledJournalSeq,
            createdAt: new Date().toISOString(),
          })
          .onConflictDoNothing()
          .run()
        syncReviewFindingsSearchDocTx(repo.database, runId)
      }
    } else if (auth.stage === 'collaborate') {
      const isReadOnlyLeadRun = run.turnWriteAccess === 'read_only'
      const isBoundCodeFix =
        !isReadOnlyLeadRun &&
        isNonGitRecordingUnavailableReason(run.workspaceRecordingUnavailableReason) &&
        isBoundNonGitCodeFixRun(repo, runId, task.review)
      const leadHasCodeChanges =
        !isReadOnlyLeadRun && repo.runHasRecordedCodeChanges(run.sessionId, runId)
      const delegatedCodeRunId = rootDelegationCodeChangeRunId(
        repo,
        run.sessionId,
        run.userMessageId,
      )
      const hasCodeChanges =
        leadHasCodeChanges ||
        Boolean(delegatedCodeRunId) ||
        (!isReadOnlyLeadRun &&
          isLegacy0107CodeChangeRun(run.workspaceRecordingUnavailableReason)) ||
        isBoundCodeFix
      const hasPublishedPlan = Boolean(planSettled && turn.planBodyId)
      const planCaptureFailed = !hasPublishedPlan && repo.workflowPlanCaptureFailed(runId)
      const unanswered = !supersededInput && repo.workflowPlanHasUnansweredInput(runId)
      const openCollaborateAwaitingDelegation =
        queuedDelegation &&
        !hasPublishedPlan &&
        !planCaptureFailed &&
        !unanswered &&
        !supersededInput
          ? queuedDelegation.id
          : undefined
      if (queuedDelegation && !openCollaborateAwaitingDelegation) {
        const now = new Date().toISOString()
        repo.database
          .update(roleDelegations)
          .set({
            approvalPromptJson: null,
            status: 'cancelled',
            declineCode: supersededInput
              ? 'superseded_by_user_input'
              : 'superseded_by_plan_submission',
            resumeClaimedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.id, queuedDelegation.id),
              eq(roleDelegations.status, 'queued_on_turn'),
            ),
          )
          .run()
      }
      const reviewBeforeSettle = task.review
      Object.assign(
        task,
        settleCollaborationStage(task, {
          kind: 'collaborate',
          authorization: auth,
          hasCodeChanges,
          hasPublishedPlan,
          ...(planCaptureFailed ? { planCaptureFailed: true } : {}),
          ...(unanswered
            ? {
                decision: {
                  runId,
                  inputSequence: auth.inputSequence,
                  ...(messageId ? { messageId } : {}),
                  questions: bindCollaborationQuestions(repo.workflowInputResult(runId)?.questions),
                  actor: auth.actor,
                  ...(run.roleId ? { roleId: run.roleId } : {}),
                },
              }
            : {}),
        }),
      )
      if (!leadHasCodeChanges && delegatedCodeRunId && task.codeRunId === runId) {
        task.codeRunId = delegatedCodeRunId
      }
      const delivery = latestWriteDelivery(repo, run.sessionId, run.userMessageId)
      if (openCollaborateAwaitingDelegation) {
        if (
          reviewBeforeSettle &&
          task.review &&
          task.review.runId === reviewBeforeSettle.runId &&
          task.review.resolvedByRunId === runId &&
          reviewBeforeSettle.resolvedByRunId === undefined
        ) {
          task.review = reviewBeforeSettle
        }
        task.status = 'waiting'
        task.automation = 'paused'
        task.pauseReason = 'user'
        task.awaitingDelegationId = openCollaborateAwaitingDelegation
      } else if (
        !unanswered &&
        reviewBeforeSettle &&
        auth.repairReviewRunId === reviewBeforeSettle.runId &&
        reviewBeforeSettle.resolvedByRunId === undefined &&
        ((delivery === 'incomplete' &&
          (reviewBeforeSettle.stage === 'code_review' || !hasPublishedPlan)) ||
          (reviewBeforeSettle.stage === 'code_review' &&
            isReadOnlyLeadRun &&
            !hasCodeChanges &&
            delivery === 'none'))
      ) {
        // An incomplete edit cannot resolve the bound findings. A replacement plan supersedes its review.
        task.review = reviewBeforeSettle
        task.status = 'waiting'
        task.automation = 'paused'
        task.pauseReason = 'user'
      }
    } else if (auth.stage === 'implement' || auth.stage === 'repair' || auth.stage === 'respond') {
      const isReadOnlyLeadRun = run.turnWriteAccess === 'read_only'
      const previousCodeRunId = task.codeRunId
      const previousLastCodeActor = task.lastCodeActor
      const previousReview = task.review
      const leadHasCodeChanges =
        !isReadOnlyLeadRun && repo.runHasRecordedCodeChanges(run.sessionId, runId)
      const delegatedCodeRunId = rootDelegationCodeChangeRunId(
        repo,
        run.sessionId,
        run.userMessageId,
      )
      const hasCodeChanges =
        leadHasCodeChanges ||
        Boolean(delegatedCodeRunId) ||
        (!isReadOnlyLeadRun &&
          isLegacy0107CodeChangeRun(run.workspaceRecordingUnavailableReason)) ||
        (!isReadOnlyLeadRun &&
          (auth.stage === 'implement' || auth.stage === 'repair') &&
          isNonGitRecordingUnavailableReason(run.workspaceRecordingUnavailableReason))
      const hasPublishedPlan = Boolean(planSettled && turn.planBodyId)
      const planCaptureFailed = !hasPublishedPlan && repo.workflowPlanCaptureFailed(runId)
      const unanswered = !supersededInput && repo.workflowPlanHasUnansweredInput(runId)
      const implementAwaitingDelegation =
        (auth.stage === 'implement' || auth.stage === 'repair') &&
        queuedDelegation &&
        !hasPublishedPlan &&
        !planCaptureFailed &&
        !unanswered &&
        !supersededInput
          ? queuedDelegation.id
          : undefined
      if (
        (auth.stage === 'implement' || auth.stage === 'repair') &&
        queuedDelegation &&
        !implementAwaitingDelegation
      ) {
        const now = new Date().toISOString()
        repo.database
          .update(roleDelegations)
          .set({
            approvalPromptJson: null,
            status: 'cancelled',
            declineCode: supersededInput
              ? 'superseded_by_user_input'
              : 'superseded_by_plan_submission',
            resumeClaimedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(roleDelegations.id, queuedDelegation.id),
              eq(roleDelegations.status, 'queued_on_turn'),
            ),
          )
          .run()
      }
      Object.assign(
        task,
        settleCollaborationStage(task, {
          kind: 'work',
          authorization: { ...auth, stage: auth.stage },
          hasCodeChanges,
          hasPublishedPlan,
          ...(planCaptureFailed ? { planCaptureFailed: true } : {}),
          ...(unanswered
            ? {
                decision: {
                  runId,
                  inputSequence: auth.inputSequence,
                  ...(messageId ? { messageId } : {}),
                  questions: bindCollaborationQuestions(repo.workflowInputResult(runId)?.questions),
                  actor: auth.actor,
                  ...(run.roleId ? { roleId: run.roleId } : {}),
                },
              }
            : {}),
        }),
      )
      if (!leadHasCodeChanges && delegatedCodeRunId && task.codeRunId === runId) {
        task.codeRunId = delegatedCodeRunId
      }
      const delivery = latestWriteDelivery(repo, run.sessionId, run.userMessageId)
      if (implementAwaitingDelegation) {
        task.status = 'waiting'
        task.automation = 'paused'
        task.pauseReason = 'user'
        task.awaitingDelegationId = implementAwaitingDelegation
      } else if (
        (auth.stage === 'implement' || auth.stage === 'repair') &&
        (delivery === 'incomplete' ||
          (isReadOnlyLeadRun && !hasCodeChanges && delivery === 'none')) &&
        !hasPublishedPlan &&
        !unanswered &&
        !planCaptureFailed
      ) {
        // Keep Implement plan / repair recoverable when Read-only Lead completed zero write delegations.
        if (
          delivery === 'incomplete' &&
          previousReview &&
          auth.repairReviewRunId === previousReview.runId
        )
          task.review = previousReview
        if (auth.stage === 'implement' && !previousCodeRunId && !hasCodeChanges) {
          task.openMode = false
        }
        if (!hasCodeChanges) task.lastCodeActor = previousLastCodeActor
        task.status = 'waiting'
        task.automation = 'paused'
        task.pauseReason = 'user'
      }
    }
    task.revision++
    const snapshot = storedCollaboration(repo, {
      ...task,
      inputProcessing:
        task.inputProcessing?.pending &&
        task.inputProcessing.pending.inputSequence > auth.inputSequence
          ? (auth.inputProcessing ?? collaborationInputProcessing(frozen))
          : task.inputProcessing,
      inputSequence: auth.inputSequence,
      handledInputSequence: Math.min(task.handledInputSequence, auth.inputSequence),
      latestUserMessageId: frozen.latestUserMessageId,
    })
    repo.database
      .update(workflowTurns)
      .set({
        applied: true,
        reportBodyId: report?.id ?? null,
        stateJson: JSON.stringify(snapshot),
      })
      .where(eq(workflowTurns.runId, runId))
      .run()
    saveCollaboration(repo, task)
  })
}
