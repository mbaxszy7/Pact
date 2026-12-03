import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  advanceAutomaticCollaboration,
  agentDisplayName,
  collaborationActionBasisSchema,
  collaborationActor,
  collaborationCanSwapCodeRoles,
  collaborationInputGate,
  collaborationNextStage,
  collaborationWorkflowInputBasis,
  defaultTaskStageRoles,
  isOptionalRelaySuggestion,
  preparedInputActionProofSchema,
  relayAnswerMatchesDecision,
  relayDecisionAnswerSchema,
  relayDecisionReceiptSchema,
  relayNativeRecoveryProofSchema,
  relayReassignRolesOperationSchema,
  relaySchedulingDecisionProofSchema,
  type CollaborationActionInput,
  type CollaborationLimits,
  type CollaborationTask,
  type ConversationPatch,
  type RelayDecisionAnswer,
  type RelayDecisionReceipt,
  type RelayPlanReviewExtensionOperation,
  type RelayReassignRolesOperation,
  type RelaySchedulingDecision,
  type RelaySchedulingDecisionProof,
  type RuntimeAgentId,
  type SchedulingHandoff,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import * as scheduling from '../conversation-scheduling.js'
import {
  agentEventJournal,
  collaborationActionReceipts,
  conversationBodyInputs,
  conversationInputBatches,
  relayDecisions,
  schedulingEvaluations,
  schedulingRecoveryFaults,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import {
  relayCompletedTurn,
  relayWorkflowSnapshotFromTurns,
  relayWorkflowTurns,
} from './relay-workflow-snapshot-queries.js'
import {
  BODY_PART_UNITS,
  HANDOFF_READ_DEADLINE_MS,
  RunOperationConflictError,
  type PreparedInputDispatch,
  type RelayWorkflowAlternative,
  type RelayWorkflowSnapshot,
} from './types.js'

export function activeRelayDecisionRow(
  repo: ConversationRepositoryHost,
  sessionId: string,
): typeof relayDecisions.$inferSelect | undefined {
  return repo.database
    .select()
    .from(relayDecisions)
    .where(and(eq(relayDecisions.sessionId, sessionId), eq(relayDecisions.active, true)))
    .limit(1)
    .get()
}

/** Proposal eligibility conveys no execution permission and consumes no extra Turn. */
export function relayWorkflowActionExecutionFingerprint(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  handoff: SchedulingHandoff,
  kind: 'reassign_roles' | 'extend_plan_review',
): string {
  if (kind === 'reassign_roles') {
    const taskMembers = (['codex', 'claude', 'agy'] as const).filter(
      (actor) => actor === task.owner || actor === task.reviewer,
    )
    return scheduling.fingerprint({
      kind,
      stageRoles:
        task.stageRoles ??
        defaultTaskStageRoles(task.owner, task.owner !== task.reviewer ? task.reviewer : undefined),
      bindings: taskMembers.map((actor) => repo.workflowHandoff(task, actor).freshnessGuard),
    })
  }
  return scheduling.fingerprint({
    action: repo.actionReceiptBasis(task, relayWorkflowActionNext(repo, task, kind), handoff),
    maximum: planReviewLimits(repo, task.sessionId).maxDiscussionRounds,
  })
}

export function relayWorkflowAlternatives(
  repo: ConversationRepositoryHost,
  handoff: SchedulingHandoff,
  existingDecisionId?: string,
): { snapshot: RelayWorkflowSnapshot; alternatives: RelayWorkflowAlternative[] } | undefined {
  const gate = activeRelayDecisionRow(repo, handoff.sessionId)
  if (gate && gate.id !== existingDecisionId) return undefined
  if (
    repo.handoffReceipt(handoff.id)?.runId ||
    repo.database
      .select({ id: collaborationActionReceipts.id })
      .from(collaborationActionReceipts)
      .where(
        and(
          eq(collaborationActionReceipts.handoffId, handoff.id),
          eq(collaborationActionReceipts.active, true),
        ),
      )
      .limit(1)
      .get()
  )
    return undefined
  const resolved = relayWorkflowTurns(repo, handoff)
  if (!resolved || resolved.task.owner === resolved.task.reviewer) return undefined
  if (resolved.node === 'plan_review_limit') {
    if (!planReviewExtensionAvailable(repo, resolved.task)) return undefined
    const snapshot = relayWorkflowSnapshotFromTurns(repo, resolved),
      actor = collaborationActor(snapshot.task, 'plan_review')
    const operation: RelayPlanReviewExtensionOperation = {
      kind: 'extend_plan_review',
      taskId: snapshot.task.id,
      afterRunId: snapshot.task.runId,
      actor,
      inputSequence: snapshot.task.inputSequence,
      planReference: snapshot.task.planReference!,
      expectedDiscussionRounds: snapshot.task.discussionRounds,
      maximum: planReviewLimits(repo, snapshot.task.sessionId).maxDiscussionRounds,
      scopeFingerprint: snapshot.sourceFingerprint,
    }
    return {
      snapshot,
      alternatives: [
        {
          kind: 'extend_plan_review',
          operation,
          taskId: snapshot.task.id,
          afterRunId: snapshot.task.runId,
          actor,
          returnActor: collaborationActor(snapshot.task, 'plan'),
          inputSequence: snapshot.task.inputSequence,
          sourceFingerprint: snapshot.sourceFingerprint,
          budgetAvailable: true,
        },
      ],
    }
  }
  if (resolved.node === 'plan_ready') {
    const snapshot = relayWorkflowSnapshotFromTurns(repo, resolved)
    const operation = relayRoleChangeOperation(repo, snapshot, handoff, existingDecisionId)
    if (!operation) return undefined
    return {
      snapshot,
      alternatives: [
        {
          kind: 'reassign_roles',
          taskId: snapshot.task.id,
          afterRunId: snapshot.task.runId,
          actor: operation.proposedRoles.codeAuthor,
          returnActor: operation.proposedRoles.codeReviewer,
          inputSequence: snapshot.task.inputSequence,
          sourceFingerprint: snapshot.sourceFingerprint,
          budgetAvailable: true as const,
          operation,
        },
      ],
    }
  }
  return undefined
}

/** Shared direct/Relay guards: the Plan and its review settle before any code stage exists. */
export function codeRoleChangeAvailable(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  existingDecisionId?: string,
  allowUnusedSuggestion = false,
): boolean {
  if (
    !collaborationCanSwapCodeRoles(task) ||
    repo.receivedCollaborationInput(task.sessionId) ||
    repo.nativeRecoveryBlocksInput(task.sessionId) ||
    repo.hasPendingRoutedContinuation(task.sessionId) ||
    !task.planReference ||
    !repo.workflowPlanSettled(task.planReference.sourceRunId) ||
    repo.archives.blocksSession(task.sessionId) ||
    repo.archives.hasNativeWork({ kind: 'session', sessionId: task.sessionId })
  )
    return false
  const gate = activeRelayDecisionRow(repo, task.sessionId)
  if (
    gate &&
    gate.id !== existingDecisionId &&
    !(allowUnusedSuggestion && isUnansweredRelaySuggestion(repo, gate))
  )
    return false
  const taskMembers = (['codex', 'claude', 'agy'] as const).filter(
    (actor) => actor === task.owner || actor === task.reviewer,
  )
  for (const actor of taskMembers) {
    const binding = repo.nativeContext(task.sessionId, actor)
    if (
      !binding ||
      binding.continuationState !== 'ready' ||
      (binding.permissionRequests?.length ?? 0) > 0
    )
      return false
  }
  // Any prior code-stage Run, even failed, unsent or abandoned, excludes a change.
  for (const stage of ['implement', 'respond', 'repair', 'code_review'] as const) {
    if (
      repo.database
        .select({ runId: workflowTurns.runId })
        .from(workflowTurns)
        .where(and(eq(workflowTurns.taskId, task.id), eq(workflowTurns.stage, stage)))
        .limit(1)
        .get()
    )
      return false
  }
  if (
    repo.database
      .select({ id: collaborationActionReceipts.id })
      .from(collaborationActionReceipts)
      .where(
        and(
          eq(collaborationActionReceipts.taskId, task.id),
          inArray(collaborationActionReceipts.state, ['available', 'bound']),
          eq(collaborationActionReceipts.active, true),
        ),
      )
      .limit(1)
      .get()
  )
    return false
  const review = task.review
  const row = review
    ? repo.database.select().from(workflowTurns).where(eq(workflowTurns.runId, review.runId)).get()
    : undefined
  const reviewed = relayCompletedTurn(repo, task, row)
  if (
    !review ||
    !reviewed ||
    reviewed.row.stage !== 'plan_review' ||
    reviewed.row.verdict !== 'accepted' ||
    reviewed.row.actor !== collaborationActor(task, 'plan_review') ||
    reviewed.auth.inputSequence !== review.inputSequence ||
    !isDeepStrictEqual(reviewed.source.document, review.document) ||
    !isDeepStrictEqual(reviewed.auth.planReference, task.planReference)
  )
    return false
  // Projection metadata only; the control action re-verifies complete document bodies.
  repo.collaborationDocumentRow(task.sessionId, task.planReference.document)
  if (!task.taskDocument) return false
  repo.collaborationDocumentRow(task.sessionId, task.taskDocument)
  return true
}

function relayRoleChangeOperation(
  repo: ConversationRepositoryHost,
  snapshot: RelayWorkflowSnapshot,
  handoff: SchedulingHandoff,
  existingDecisionId?: string,
): RelayReassignRolesOperation | undefined {
  const task = snapshot.task
  if (
    task.stage !== 'plan_review' ||
    task.automation !== 'active' ||
    repo.handoffReceipt(handoff.id)?.action ||
    !codeRoleChangeAvailable(repo, task, existingDecisionId)
  )
    return undefined
  const matterKey = `reassign_roles:${task.id}:${task.runId}`
  const prior = repo.database
    .select({ id: relayDecisions.id })
    .from(relayDecisions)
    .where(
      and(
        eq(relayDecisions.sessionId, task.sessionId),
        eq(relayDecisions.matterKey, matterKey),
        eq(relayDecisions.formatVersion, 2),
      ),
    )
    .limit(1)
    .get()
  if (prior && prior.id !== existingDecisionId) return undefined
  const previousRoles =
    task.stageRoles ??
    defaultTaskStageRoles(task.owner, task.owner !== task.reviewer ? task.reviewer : undefined)
  // An explicit role choice already made must not produce an automated swap-back proposal.
  if (previousRoles.revision > 0) return undefined
  return relayReassignRolesOperationSchema.parse({
    kind: 'reassign_roles',
    taskId: task.id,
    afterRunId: task.runId,
    expectedTaskRevision: task.revision,
    expectedRoleRevision: previousRoles.revision,
    previousRoles,
    proposedRoles: {
      ...previousRoles,
      revision: previousRoles.revision + 1,
      codeAuthor: previousRoles.codeReviewer,
      codeReviewer: previousRoles.codeAuthor,
    },
    futureStages: ['implement', 'respond', 'repair', 'code_review'],
    scopeFingerprint: snapshot.sourceFingerprint,
  })
}

export function relayWorkflowActionNext(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  _kind: 'extend_plan_review',
): CollaborationTask {
  if (!planReviewExtensionAvailable(repo, task))
    throw new RunOperationConflictError('The one-review extension is no longer available.')
  return advanceAutomaticCollaboration(
    { ...task, automation: 'active', pauseReason: undefined },
    {
      ...planReviewLimits(repo, task.sessionId),
      maxDiscussionRounds: task.discussionRounds + 1,
    },
  )
}

export function planReviewLimits(
  repo: ConversationRepositoryHost,
  sessionId: string,
): CollaborationLimits {
  const row = repo.database
    .select({
      maxDiscussionRounds: sessionSettingsRevisions.maxDiscussionRounds,
      maxReviewCycles: sessionSettingsRevisions.maxReviewCycles,
      maxRepairAttempts: sessionSettingsRevisions.maxRepairAttempts,
    })
    .from(sessions)
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessions.id, sessionSettingsRevisions.sessionId),
        eq(sessions.settingsRevision, sessionSettingsRevisions.revision),
      ),
    )
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row) throw new RunOperationConflictError('The current review allowance is unavailable.')
  return row
}

export function planReviewLimitReached(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): boolean {
  return (
    task.kind === 'plan' &&
    ['plan', 'reply'].includes(task.stage) &&
    task.status === 'waiting' &&
    !task.codeRunId &&
    !task.pendingWork &&
    Boolean(task.planReference) &&
    task.planInputSequence === collaborationWorkflowInputBasis(task).inputSequence &&
    !collaborationInputGate(task) &&
    collaborationNextStage(task) === 'plan_review' &&
    task.discussionRounds >= planReviewLimits(repo, task.sessionId).maxDiscussionRounds &&
    (task.automation === 'active' || (task.automation === 'paused' && task.pauseReason === 'limit'))
  )
}

export function planReviewExtensionAvailable(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): boolean {
  return (
    planReviewLimitReached(repo, task) &&
    (repo.schedulingBudget(`task:${task.id}`)?.extraPlanTurns ?? 0) === 0 &&
    !repo.receivedCollaborationInput(task.sessionId) &&
    !repo.hasPendingRoutedContinuation(task.sessionId) &&
    !repo.nativeRecoveryBlocksInput(task.sessionId)
  )
}

export function planReviewLimitAdviceConsidered(
  repo: ConversationRepositoryHost,
  handoff: SchedulingHandoff,
): boolean {
  if (!handoff.freshnessGuard.runId) return false
  return Boolean(
    repo.database
      .select({ sequence: agentEventJournal.sequence })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, handoff.freshnessGuard.runId),
          eq(agentEventJournal.eventType, 'scheduling.limit_advice_considered'),
          sql`json_extract(${agentEventJournal.payload}, '$.factFingerprint') = ${handoff.factFingerprint}`,
        ),
      )
      .limit(1)
      .get(),
  )
}

/** A refused source preparation is a considered fact, not a model invocation or a grant. */
export function recordPlanReviewLimitAdviceConsidered(
  repo: ConversationRepositoryHost,
  handoff: SchedulingHandoff,
): void {
  if (repo.decisionEvaluationReceipt(handoff) || planReviewLimitAdviceConsidered(repo, handoff))
    return
  try {
    repo.assertSchedulingFreshness(handoff)
  } catch {
    return
  }
  const task = repo.collaboration(handoff.sessionId)
  if (!task || !planReviewLimitReached(repo, task)) return
  repo.nativeFact(task.runId, 'scheduling.limit_advice_considered', {
    factFingerprint: handoff.factFingerprint,
  })
}

/** The complete recommendation is accepted while its evaluation receipt is still current. */
function relayNativeRecoveryScope(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
) {
  const session = repo.database.select().from(sessions).where(eq(sessions.id, sessionId)).get()
  const issue = repo
    .nativeIssueMetadata(sessionId)
    .agents.find((entry) => entry.agentId === agentId)
  if (
    !session ||
    !issue ||
    issue.action !== 'rebuild' ||
    session.archivedAt ||
    session.status === 'archived' ||
    repo.forkOperation(sessionId)?.ready === false
  )
    return undefined
  const task = repo.collaboration(sessionId)
  const operation = {
    kind: 'rebuild_native_context' as const,
    agentId,
    expectedGeneration: issue.generation,
    expectedNativeSessionId: issue.nativeSessionId ?? null,
    expectedRunId: issue.runId ?? null,
    expectedRebuildId: issue.rebuildId ?? null,
    abandonOldWork: issue.abandon,
  }
  const fingerprint = scheduling.fingerprint({
    operation,
    previousCreationUnconfirmed: issue.previousCreationUnconfirmed,
    settingsRevision: session.settingsRevision,
    permissions: repo.runSettingsAt(sessionId, agentId, session.settingsRevision),
    task: task && {
      id: task.id,
      revision: task.revision,
      inputSequence: task.inputSequence,
      runId: task.runId,
      status: task.status,
      automation: task.automation,
      pauseReason: task.pauseReason,
    },
    queueRevision: session.queueRevision,
    queuePauseReason: session.queuePauseReason,
    receivedInputId: repo.receivedCollaborationInput(sessionId)?.id,
  })
  const matterKey = `native-rebuild:${scheduling.fingerprint([
    sessionId,
    agentId,
    issue.generation,
    issue.nativeSessionId,
    issue.runId,
    issue.rebuildId,
  ])}`
  return { issue, operation, fingerprint, matterKey, task }
}

/** Produced after a real automatic check, never as a side effect of reading a projection. */
export function proposeRelayNativeRecovery(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  originFaultId?: string,
): boolean {
  if (
    !repo.schedulingRecoveryEpoch ||
    !repo.schedulingSettings().enabled ||
    activeRelayDecisionRow(repo, sessionId)
  )
    return false
  const scope = relayNativeRecoveryScope(repo, sessionId, agentId)
  if (!scope) return false
  if (originFaultId) {
    const origin = repo.database
      .select()
      .from(schedulingRecoveryFaults)
      .where(eq(schedulingRecoveryFaults.id, originFaultId))
      .get()
    if (
      !origin ||
      origin.sessionId !== sessionId ||
      origin.agentId !== agentId ||
      !origin.active ||
      origin.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
      origin.utilityEpoch !== repo.schedulingRecoveryEpoch
    )
      return false
  }
  const prior = repo.database
    .select({ id: relayDecisions.id })
    .from(relayDecisions)
    .where(
      and(
        eq(relayDecisions.sessionId, sessionId),
        eq(relayDecisions.matterKey, scope.matterKey),
        eq(relayDecisions.formatVersion, 2),
      ),
    )
    .limit(1)
    .get()
  if (prior) return false
  const name = agentDisplayName(agentId)
  const card: RelaySchedulingDecision = {
    version: 'relay-decision-v2',
    sessionId,
    decisionId: randomUUID(),
    revision: 0,
    handoffId: scheduling.fingerprint(scope.matterKey),
    title: `Rebuild the ${name} session?`,
    reason: (scope.issue.reason || 'The original native session could not be confirmed.').slice(
      0,
      512,
    ),
    consequence: `Creates a new native session from saved context without repeating your task.${scope.issue.abandon ? ' Old work may continue making changes.' : ''}${scope.issue.previousCreationUnconfirmed ? ' The previous attempt may already have created a session.' : ''}`,
    sources: [
      {
        id: `native_binding:${agentId}:${scope.issue.generation}`,
        label: `Current ${name} session`,
      },
    ],
    request: { category: 'arrangement_change', operation: scope.operation },
  }
  const proof = relayNativeRecoveryProofSchema.parse({
    version: 'relay-native-recovery-proof-v1',
    card,
    configurationGeneration: repo.schedulingConfigurationGeneration(),
    utilityEpoch: repo.schedulingRecoveryEpoch,
    scopeFingerprint: scope.fingerprint,
    ...(originFaultId ? { originFaultId } : {}),
  })
  const now = new Date().toISOString()
  repo.database.transaction(() => {
    repo.database
      .insert(relayDecisions)
      .values({
        id: card.decisionId,
        sessionId,
        taskId: scope.task?.id ?? null,
        afterRunId: scope.issue.runId ?? null,
        matterKey: scope.matterKey,
        kind: 'rebuild_native_context',
        formatVersion: 2,
        state: 'awaiting_answer',
        handoffId: card.handoffId,
        proofJson: repo.authorityJson(proof),
        createdAt: now,
        updatedAt: now,
      })
      .run()
    appendAgentEvent(repo.database, {
      sessionId,
      runId: scope.issue.runId ?? card.decisionId,
      eventType: 'scheduling.native_recovery_proposed',
      payload: JSON.stringify({
        decisionId: card.decisionId,
        agentId,
        generation: scope.issue.generation,
      }),
      createdAt: now,
    })
    scheduling.recordRelayDecisionActivity(repo.database, card.decisionId)
  })
  repo.schedulingChanged()
  return true
}

function currentRelayNativeRecoveryProof(
  repo: ConversationRepositoryHost,
  row: typeof relayDecisions.$inferSelect,
) {
  const parsed = relayNativeRecoveryProofSchema.safeParse(JSON.parse(row.proofJson))
  if (!parsed.success)
    throw new RunOperationConflictError('The saved native recovery decision is invalid.')
  const proof = parsed.data
  const operation =
    proof.card.request.category === 'arrangement_change' &&
    proof.card.request.operation.kind === 'rebuild_native_context'
      ? proof.card.request.operation
      : undefined
  const scope = operation && relayNativeRecoveryScope(repo, row.sessionId, operation.agentId)
  const origin = proof.originFaultId
    ? repo.database
        .select()
        .from(schedulingRecoveryFaults)
        .where(eq(schedulingRecoveryFaults.id, proof.originFaultId))
        .get()
    : undefined
  if (
    !row.active ||
    row.state !== 'awaiting_answer' ||
    row.formatVersion !== 2 ||
    proof.card.decisionId !== row.id ||
    proof.card.sessionId !== row.sessionId ||
    proof.card.revision !== row.revision ||
    !repo.schedulingSettings().enabled ||
    proof.utilityEpoch !== repo.schedulingRecoveryEpoch ||
    proof.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
    (proof.originFaultId &&
      (!origin?.active ||
        origin.utilityEpoch !== proof.utilityEpoch ||
        origin.configurationGeneration !== proof.configurationGeneration)) ||
    !scope ||
    scope.fingerprint !== proof.scopeFingerprint ||
    !isDeepStrictEqual(scope.operation, operation)
  )
    throw new RunOperationConflictError('The native recovery decision is no longer current.')
  return proof
}

export function proposeRelayWorkflowAction(
  repo: ConversationRepositoryHost,
  input: {
    handoff: SchedulingHandoff
    kind: 'reassign_roles' | 'extend_plan_review'
    evaluationId: string
    configurationGeneration: number
    configurationFingerprint: string
    inputSha256: string
    sourceFingerprint: string
    deadlineAt: number
    sourceIds: string[]
  },
): RelaySchedulingDecision {
  const proposalReasons = {
    extend_plan_review: 'Review the current revised plan once more.',
  } as const
  return repo.database.transaction(() => {
    repo.assertSchedulingFreshness(input.handoff)
    const current = relayWorkflowAlternatives(repo, input.handoff)
    const opportunity = current?.alternatives.find((entry) => entry.kind === input.kind)
    const snapshot = current?.snapshot
    const evaluation = repo.database
      .select()
      .from(schedulingEvaluations)
      .where(eq(schedulingEvaluations.id, input.evaluationId))
      .get()
    const candidateId = `propose_${input.kind}`
    if (
      !opportunity ||
      !snapshot ||
      opportunity.kind !== input.kind ||
      snapshot.sourceFingerprint !== input.sourceFingerprint ||
      input.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
      !repo.schedulingSettings().enabled ||
      Date.now() >= input.deadlineAt ||
      !evaluation ||
      evaluation.outcome !== 'completed' ||
      !evaluation.called ||
      evaluation.provider !== 'openai' ||
      evaluation.model !== 'gpt-6-luna' ||
      evaluation.sessionId !== input.handoff.sessionId ||
      evaluation.handoffId !== input.handoff.id ||
      evaluation.factFingerprint !== input.handoff.factFingerprint ||
      evaluation.budgetSubjectId !== input.handoff.budgetSubjectId ||
      !isDeepStrictEqual(JSON.parse(evaluation.handoffJson), input.handoff) ||
      evaluation.inputSha256 !== input.inputSha256 ||
      evaluation.selectedCandidateId !== candidateId ||
      evaluation.configurationFingerprint !== input.configurationFingerprint ||
      evaluation.configurationFingerprint !==
        scheduling.decisionConfigurationFingerprint(repo.database) ||
      Date.parse(evaluation.deadline) !== input.deadlineAt ||
      !input.sourceIds.length ||
      input.sourceIds.some((id) => !snapshot.sources.some((source) => source.id === id))
    )
      throw new RunOperationConflictError('The proposed scheduling action is no longer current.')
    const operation = opportunity.operation
    const card: RelaySchedulingDecision = {
      version: 'relay-decision-v2',
      sessionId: snapshot.task.sessionId,
      decisionId: randomUUID(),
      revision: 0,
      handoffId: input.handoff.id,
      title:
        operation.kind === 'extend_plan_review'
          ? `Have ${agentDisplayName(operation.actor)} review plan v${operation.planReference.version} once more.`
          : 'Change code roles?',
      reason:
        operation.kind === 'reassign_roles'
          ? `Suggested: ${agentDisplayName(operation.proposedRoles.codeAuthor)} implements · ${agentDisplayName(operation.proposedRoles.codeReviewer)} reviews`
          : proposalReasons.extend_plan_review,
      consequence:
        operation.kind === 'extend_plan_review'
          ? 'Allows exactly one additional review of this plan for this task. Session defaults are unchanged.'
          : 'Changes future code roles only.',
      sources: snapshot.sources
        .filter((source) => input.sourceIds.includes(source.id))
        .map((source) => ({
          id: source.id,
          label: source.roles.includes('review')
            ? 'Current review'
            : source.roles.includes('owner_response')
              ? 'Author response'
              : source.roles.includes('plan')
                ? 'Current plan'
                : 'Frozen task source',
        })),
      request:
        operation.kind === 'reassign_roles'
          ? { category: 'arrangement_change', operation }
          : { category: 'new_authorization', operation },
    }
    const proof = relaySchedulingDecisionProofSchema.parse({
      version: 'relay-decision-proof-v2',
      card,
      handoff: input.handoff,
      configurationGeneration: input.configurationGeneration,
      evaluationId: input.evaluationId,
      inputSha256: input.inputSha256,
      sourceFingerprint: input.sourceFingerprint,
      candidateId,
      operationFingerprint: scheduling.fingerprint(operation),
      executionFingerprint: relayWorkflowActionExecutionFingerprint(
        repo,
        snapshot.task,
        input.handoff,
        input.kind,
      ),
    })
    const now = new Date().toISOString()
    repo.database
      .insert(relayDecisions)
      .values({
        id: card.decisionId,
        sessionId: card.sessionId,
        taskId: snapshot.task.id,
        afterRunId: snapshot.task.runId,
        matterKey:
          operation.kind === 'reassign_roles'
            ? `reassign_roles:${snapshot.task.id}:${snapshot.task.runId}`
            : `${input.handoff.id}:${input.handoff.factFingerprint}`,
        kind: operation.kind,
        formatVersion: 2,
        state: 'awaiting_answer',
        handoffId: input.handoff.id,
        proofJson: repo.authorityJson(proof),
        createdAt: now,
        updatedAt: now,
      })
      .run()
    appendAgentEvent(repo.database, {
      sessionId: card.sessionId,
      runId: snapshot.task.runId,
      eventType: 'scheduling.user_decision_proposed',
      createdAt: now,
      payload: JSON.stringify({
        decisionId: card.decisionId,
        evaluationId: input.evaluationId,
        candidateId,
      }),
    })
    scheduling.recordRelayDecisionActivity(repo.database, card.decisionId)
    return proof.card
  })
}

function currentRelaySchedulingProof(
  repo: ConversationRepositoryHost,
  row: typeof relayDecisions.$inferSelect,
): RelaySchedulingDecisionProof {
  if (row.formatVersion !== 2 || !row.active || row.state !== 'awaiting_answer')
    throw new RunOperationConflictError('This Relay decision is no longer awaiting an answer.')
  const parsed = relaySchedulingDecisionProofSchema.safeParse(JSON.parse(row.proofJson))
  if (!parsed.success)
    throw new RunOperationConflictError('The saved scheduling decision is invalid.')
  const proof = parsed.data
  if (
    proof.card.decisionId !== row.id ||
    proof.card.sessionId !== row.sessionId ||
    proof.card.revision !== row.revision ||
    proof.configurationGeneration !== repo.schedulingConfigurationGeneration() ||
    !repo.schedulingSettings().enabled
  )
    throw new RunOperationConflictError('The Relay decision configuration changed.')
  repo.assertSchedulingFreshness(proof.handoff)
  if (proof.card.request.category === 'necessary_information') {
    const consumer = proof.card.request.consumer,
      batch = repo.database
        .select()
        .from(conversationInputBatches)
        .where(eq(conversationInputBatches.id, consumer.batchId))
        .get(),
      control = batch && repo.preparedInformation(batch)
    if (
      row.kind !== 'scheduling_information' ||
      !batch ||
      batch.sessionId !== row.sessionId ||
      batch.dispatchState !== 'prepared' ||
      batch.clientMessageId !== consumer.clientMessageId ||
      !control ||
      control.decisionId !== row.id ||
      control.answerDocument ||
      control.continuation ||
      consumer.requestFingerprint !==
        repo.preparedExecutionFacts(batch).metadata.requestFingerprint ||
      consumer.sourceFingerprint !==
        repo.preparedExecutionFacts(batch).metadata.sourceFingerprint ||
      proof.operationFingerprint !== scheduling.fingerprint(consumer) ||
      proof.executionFingerprint !== proof.handoff.freshnessGuard.stateFingerprint
    )
      throw new RunOperationConflictError('This saved input question is no longer current.')
    const source = repo
      .preparedInputSources(batch.id)
      .find((item) => item.id === proof.informationEvidence?.sourceId)
    if (
      !source ||
      source.kind !== 'input' ||
      source.sha256 !== proof.informationEvidence?.sourceSha256
    )
      throw new RunOperationConflictError('The user-owned information source changed.')
    const declared = repo.userInformation(batch),
      field = proof.card.request.field
    if (
      !declared ||
      declared.declaration.state.status !== 'unanswered' ||
      proof.informationEvidence?.fieldId !== declared.declaration.id ||
      consumer.declaredFieldId !== declared.declaration.id ||
      field.fieldId !== declared.declaration.id ||
      field.prompt !== declared.declaration.question ||
      !isDeepStrictEqual(proof.informationEvidence.declarationDocument, declared.document) ||
      !isDeepStrictEqual(
        field.input,
        declared.declaration.input === 'text'
          ? { kind: 'text', maxLength: 1024 }
          : { kind: 'single', options: declared.declaration.options },
      )
    )
      throw new RunOperationConflictError('The saved user declaration changed.')
    const contextText = repo.preparedSourceText(
      { batchId: batch.id, sessionId: batch.sessionId },
      source,
    )
    if (
      proof.informationEvidence.start !== 0 ||
      proof.informationEvidence.end !== contextText.length
    )
      throw new RunOperationConflictError('The original context range changed.')
    return proof
  }
  if (
    proof.card.request.category === 'arrangement_change' &&
    proof.card.request.operation.kind === 'reassign_roles'
  ) {
    const operation = proof.card.request.operation
    const opportunity = relayWorkflowAlternatives(repo, proof.handoff, row.id)?.alternatives.find(
      (entry) => entry.kind === 'reassign_roles',
    )
    if (
      row.kind !== 'reassign_roles' ||
      !opportunity ||
      opportunity.kind !== 'reassign_roles' ||
      row.taskId !== operation.taskId ||
      row.afterRunId !== operation.afterRunId ||
      proof.candidateId !== 'propose_reassign_roles' ||
      proof.sourceFingerprint !== operation.scopeFingerprint ||
      !isDeepStrictEqual(operation, opportunity.operation) ||
      proof.sourceFingerprint !== opportunity.sourceFingerprint ||
      proof.operationFingerprint !== scheduling.fingerprint(opportunity.operation) ||
      proof.executionFingerprint !==
        relayWorkflowActionExecutionFingerprint(
          repo,
          repo.collaboration(row.sessionId)!,
          proof.handoff,
          'reassign_roles',
        )
    )
      throw new RunOperationConflictError('The role change is no longer current.')
    return proof
  }
  // These are the only currently registered typed consumers. A shape alone cannot open another action.
  if (proof.card.request.category !== 'new_authorization')
    throw new RunOperationConflictError('The scheduling operation has no admitted consumer.')
  const operation = proof.card.request.operation
  const opportunity = relayWorkflowAlternatives(repo, proof.handoff, row.id)?.alternatives.find(
    (entry) => entry.kind === 'extend_plan_review',
  )
  if (
    row.kind !== 'extend_plan_review' ||
    opportunity?.kind !== 'extend_plan_review' ||
    !isDeepStrictEqual(opportunity.operation, operation) ||
    proof.candidateId !== 'propose_extend_plan_review' ||
    proof.sourceFingerprint !== opportunity.sourceFingerprint ||
    proof.operationFingerprint !== scheduling.fingerprint(operation) ||
    proof.executionFingerprint !==
      relayWorkflowActionExecutionFingerprint(
        repo,
        repo.collaboration(row.sessionId)!,
        proof.handoff,
        'extend_plan_review',
      )
  )
    throw new RunOperationConflictError('The one-review extension is no longer current.')
  return proof
}

/** A recorded metadata action: swapping future code roles starts no Run and grants no write. */
export function swapCodeRoles(
  repo: ConversationRepositoryHost,
  input: CollaborationActionInput,
  waitingForWork: boolean,
): ConversationPatch {
  const patch = repo.database.transaction(() => {
    const duplicate = repo.collaborationActionReceipt(input)
    if (duplicate) {
      if (duplicate.action !== 'swap_code_roles')
        throw new RunOperationConflictError('This action nonce belongs to another request.')
      return repo.metadataPatch(input.sessionId)
    }
    assertSessionAvailable(repo.database, input.sessionId)
    const task = repo.collaboration(input.sessionId)
    if (
      input.action !== 'swap_code_roles' ||
      waitingForWork ||
      !task ||
      task.id !== input.taskId ||
      task.revision !== input.revision
    )
      throw new RunOperationConflictError('This code-role decision is no longer current.')
    if (!codeRoleChangeAvailable(repo, task, undefined, true))
      throw new RunOperationConflictError(
        'Code roles can only change before implementation is authorized.',
      )
    const previousRoles =
      task.stageRoles ??
      defaultTaskStageRoles(task.owner, task.owner !== task.reviewer ? task.reviewer : undefined)
    const proposedRoles = {
      ...previousRoles,
      revision: previousRoles.revision + 1,
      codeAuthor: previousRoles.codeReviewer,
      codeReviewer: previousRoles.codeAuthor,
    }
    const reviewTurn = repo.database
      .select({ reportBodyId: workflowTurns.reportBodyId })
      .from(workflowTurns)
      .where(eq(workflowTurns.runId, task.review!.runId))
      .get()
    const reviewDocument = reviewTurn?.reportBodyId
      ? repo.documentReference(task.sessionId, reviewTurn.reportBodyId)
      : undefined
    if (!task.taskDocument || !task.planReference || !reviewDocument)
      throw new RunOperationConflictError('The complete role-change sources are unavailable.')
    const deadlineAt = Date.now() + HANDOFF_READ_DEADLINE_MS
    const check = () => {
      if (Date.now() >= deadlineAt)
        throw new RunOperationConflictError(
          'Role-change source verification exceeded its deadline.',
        )
    }
    for (const document of [task.taskDocument, task.planReference.document, reviewDocument])
      for (const chunk of repo.planRevisionDocumentChunks(task.sessionId, document, check))
        void chunk
    const gate = activeRelayDecisionRow(repo, task.sessionId)
    if (gate && isUnansweredRelaySuggestion(repo, gate))
      discardUnansweredRelaySchedulingDecision(repo, input.sessionId, false)
    repo.saveCollaboration({ ...task, stageRoles: proposedRoles, revision: task.revision + 1 })
    const now = new Date().toISOString()
    const id = randomUUID()
    repo.database
      .insert(collaborationActionReceipts)
      .values({
        id,
        sessionId: task.sessionId,
        taskId: task.id,
        clientNonce: input.clientMessageId,
        requestDigest: scheduling.fingerprint(input),
        action: 'swap_code_roles',
        actor: proposedRoles.codeAuthor,
        handoffId: scheduling.fingerprint({
          taskId: task.id,
          revision: input.revision,
          clientMessageId: input.clientMessageId,
          action: input.action,
        }),
        rootReceiptId: id,
        basisJson: repo.authorityJson({
          taskId: task.id,
          inputSequence: task.inputSequence,
          planReference: task.planReference,
          review: task.review,
          previousRoles,
          proposedRoles,
        }),
        state: 'settled',
        active: false,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    appendAgentEvent(repo.database, {
      sessionId: task.sessionId,
      runId: task.runId,
      eventType: 'collaboration.code_roles_swapped',
      payload: JSON.stringify({
        clientMessageId: input.clientMessageId,
        taskId: task.id,
        taskRevision: input.revision,
        revision: task.revision + 1,
        previousRoles,
        proposedRoles,
      }),
      createdAt: now,
    })
    return repo.metadataPatch(input.sessionId)
  })
  repo.schedulingChanged()
  return patch
}

/** Disposable projection. Native interaction priority is applied by Conversation, not this reader. */
export function relaySchedulingDecision(
  repo: ConversationRepositoryHost,
  sessionId: string,
): RelaySchedulingDecision | null {
  const row = activeRelayDecisionRow(repo, sessionId)
  if (!row || row.formatVersion !== 2 || row.state !== 'awaiting_answer') return null
  try {
    if (row.kind === 'rebuild_native_context')
      return currentRelayNativeRecoveryProof(repo, row).card
    return currentRelaySchedulingProof(repo, row).card
  } catch (error) {
    if (error instanceof RunOperationConflictError || error instanceof SyntaxError) return null
    throw error
  }
}

/** Retire only unused auxiliary intent; no pause, native obligation or budget is cleared. */
export function discardStaleRelaySchedulingDecision(
  repo: ConversationRepositoryHost,
  sessionId: string,
): boolean {
  const row = activeRelayDecisionRow(repo, sessionId)
  if (!row || ![2, 4].includes(row.formatVersion) || row.state !== 'awaiting_answer') return false
  if (relaySchedulingDecision(repo, sessionId)) return false
  repo.database.transaction(() => {
    repo.database
      .update(relayDecisions)
      .set({
        state: 'invalid',
        active: false,
        revision: row.revision + 1,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(relayDecisions.id, row.id), eq(relayDecisions.revision, row.revision)))
      .run()
    scheduling.recordRelayDecisionActivity(repo.database, row.id)
    if (row.formatVersion === 4) {
      const task = repo.collaboration(sessionId)
      if (task?.id === row.taskId && task.runId === row.afterRunId)
        repo.saveCollaboration({ ...task, revision: task.revision + 1 })
    }
  })
  repo.schedulingChanged()
  return true
}

/** A concrete existing user action supersedes an unused suggestion, never a bound operation. */
export function isUnansweredRelaySuggestion(
  repo: ConversationRepositoryHost,
  row: typeof relayDecisions.$inferSelect,
): boolean {
  if (!row.active || row.formatVersion !== 2 || row.state !== 'awaiting_answer') return false
  const proof = relaySchedulingDecisionProofSchema.safeParse(JSON.parse(row.proofJson))
  if (!proof.success) return false
  const card = proof.data.card
  return (
    card.decisionId === row.id &&
    card.sessionId === row.sessionId &&
    card.revision === row.revision &&
    isOptionalRelaySuggestion(card)
  )
}

export function discardUnansweredRelaySchedulingDecision(
  repo: ConversationRepositoryHost,
  sessionId: string,
  includePact = true,
): void {
  const decisionId = activeRelayDecisionRow(repo, sessionId)?.id
  repo.database
    .update(relayDecisions)
    .set({
      state: 'invalid',
      active: false,
      revision: sql`${relayDecisions.revision} + 1`,
      updatedAt: new Date().toISOString(),
    })
    .where(
      and(
        eq(relayDecisions.sessionId, sessionId),
        inArray(relayDecisions.formatVersion, includePact ? [2, 4] : [2]),
        eq(relayDecisions.active, true),
        eq(relayDecisions.state, 'awaiting_answer'),
      ),
    )
    .run()
  if (decisionId) scheduling.recordRelayDecisionActivity(repo.database, decisionId)
}

export function relayDecisionReceipt(
  repo: ConversationRepositoryHost,
  input: import('@pact/contracts').RelayDecisionReceiptRead,
): RelayDecisionReceipt | undefined {
  const row = repo.database
    .select()
    .from(relayDecisions)
    .where(
      and(eq(relayDecisions.id, input.decisionId), eq(relayDecisions.sessionId, input.sessionId)),
    )
    .get()
  if (!row || row.answerNonce !== input.clientOperationId || !row.resultJson) return undefined
  const result = relayDecisionReceiptSchema.parse(JSON.parse(row.resultJson))
  if (
    result.sessionId !== row.sessionId ||
    result.decisionId !== row.id ||
    result.clientOperationId !== row.answerNonce
  )
    throw new RunOperationConflictError('The saved decision receipt identity is invalid.')
  if (row.formatVersion === 3) {
    const proof = preparedInputActionProofSchema.parse(JSON.parse(row.proofJson))
    if (
      row.kind !== 'prepared_input_continue' ||
      row.active ||
      proof.request.sessionId !== row.sessionId ||
      proof.request.operationId !== row.id ||
      row.answerDigest !== scheduling.fingerprint(proof.request)
    )
      throw new RunOperationConflictError('The saved Continue receipt is invalid.')
    if (result.runId) {
      const batch = repo.inputBatchForRun(result.runId),
        run = repo.findRun(result.runId)
      if (
        batch?.id !== proof.request.batchId ||
        run?.sessionId !== row.sessionId ||
        run.userMessageId !== proof.clientMessageId ||
        row.afterRunId !== run.id
      )
        throw new RunOperationConflictError('The Continue Run binding is invalid.')
    }
    return result
  }
  if (row.formatVersion === 2 && row.kind === 'scheduling_information') {
    const proof = relaySchedulingDecisionProofSchema.parse(JSON.parse(row.proofJson))
    if (proof.card.request.category !== 'necessary_information')
      throw new RunOperationConflictError('The saved input question has no typed consumer.')
    if (result.runId) {
      const batch = repo.inputBatchForRun(result.runId),
        run = repo.findRun(result.runId),
        consumer = proof.card.request.consumer
      if (
        batch?.id !== consumer.batchId ||
        run?.sessionId !== row.sessionId ||
        run.userMessageId !== consumer.clientMessageId ||
        row.afterRunId !== run.id ||
        run.collaboration
      )
        throw new RunOperationConflictError('The user answer Run binding is invalid.')
    }
    return result
  }
  if (row.formatVersion === 4) {
    return undefined
  }
  if (row.kind === 'reassign_roles') {
    const proof = relaySchedulingDecisionProofSchema.parse(JSON.parse(row.proofJson))
    const operation =
      proof.card.request.category === 'arrangement_change' &&
      proof.card.request.operation.kind === 'reassign_roles'
        ? proof.card.request.operation
        : undefined
    if (
      !operation ||
      row.formatVersion !== 2 ||
      row.active ||
      proof.card.decisionId !== row.id ||
      proof.card.sessionId !== row.sessionId ||
      proof.card.handoffId !== row.handoffId ||
      proof.handoff.id !== row.handoffId ||
      proof.candidateId !== 'propose_reassign_roles' ||
      proof.sourceFingerprint !== operation.scopeFingerprint ||
      proof.operationFingerprint !== scheduling.fingerprint(operation) ||
      row.taskId !== operation.taskId ||
      row.afterRunId !== operation.afterRunId ||
      result.runId !== null ||
      result.rebuildId !== null ||
      (result.disposition === 'confirmed'
        ? row.state !== 'bound' || !result.roleChange
        : result.disposition !== 'cancelled' ||
          row.state !== 'cancelled' ||
          result.roleChange !== undefined) ||
      (result.roleChange &&
        (result.roleChange.taskId !== operation.taskId ||
          result.roleChange.taskRevision !== operation.expectedTaskRevision + 1 ||
          !isDeepStrictEqual(result.roleChange.stageRoles, operation.proposedRoles)))
    )
      throw new RunOperationConflictError('The saved role-change receipt is invalid.')
    return result
  }
  const action = repo.database
    .select({ runId: collaborationActionReceipts.boundRunId })
    .from(collaborationActionReceipts)
    .where(eq(collaborationActionReceipts.decisionId, row.id))
    .limit(1)
    .get()
  return { ...result, runId: action?.runId ?? result.runId }
}

function answerPreparedInputInformation(
  repo: ConversationRepositoryHost,
  row: typeof relayDecisions.$inferSelect,
  input: RelayDecisionAnswer,
  requestDigest: string,
) {
  const proof =
    input.answer.kind === 'cancel'
      ? relaySchedulingDecisionProofSchema.parse(JSON.parse(row.proofJson))
      : currentRelaySchedulingProof(repo, row)
  if (
    !row.active ||
    row.state !== 'awaiting_answer' ||
    row.formatVersion !== 2 ||
    proof.card.request.category !== 'necessary_information' ||
    !relayAnswerMatchesDecision(proof.card, input)
  )
    throw new RunOperationConflictError('This answer does not match the current input question.')
  const consumer = proof.card.request.consumer,
    batch = repo.database
      .select()
      .from(conversationInputBatches)
      .where(
        and(
          eq(conversationInputBatches.id, consumer.batchId),
          eq(conversationInputBatches.sessionId, row.sessionId),
        ),
      )
      .get(),
    control = batch && repo.preparedInformation(batch)
  if (
    !batch ||
    batch.dispatchState !== 'prepared' ||
    batch.runId ||
    !control ||
    control.decisionId !== row.id ||
    control.continuation
  )
    throw new RunOperationConflictError('This saved input already has a different action.')
  const cancelled = input.answer.kind === 'cancel',
    now = new Date().toISOString(),
    result: RelayDecisionReceipt = {
      sessionId: row.sessionId,
      decisionId: row.id,
      clientOperationId: input.clientOperationId,
      disposition: cancelled ? 'cancelled' : 'confirmed',
      runId: null,
      rebuildId: null,
    }
  let draftsChanged = false
  if (cancelled)
    draftsChanged = repo.restorePreparedInformationDrafts(batch, 'cancelled', 'cancelled')
  else {
    const field = proof.card.request.field,
      answer = input.answer,
      text =
        input.answer.kind === 'text'
          ? input.answer.text
          : input.answer.kind === 'selection' && field.input.kind === 'single'
            ? field.input.options.find(
                (option) => answer.kind === 'selection' && option.id === answer.optionId,
              )!.label
            : undefined
    if (text === undefined)
      throw new RunOperationConflictError('Choose an answer for this question.')
    const answerText = JSON.stringify({ question: field.prompt, answer: text }),
      id = randomUUID(),
      ownerKey = `prepared-information:${batch.id}`
    repo.database
      .insert(conversationBodyInputs)
      .values({
        id,
        sessionId: batch.sessionId,
        clientMessageId: input.clientOperationId,
        ownerKey,
        purpose: 'answer',
        pendingReceiptId: batch.clientMessageId,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    let body = repo.bodyInput(id, batch.sessionId, ownerKey)
    for (let offset = 0; offset < answerText.length;) {
      let end = Math.min(answerText.length, offset + BODY_PART_UNITS)
      if (end < answerText.length && /[\uD800-\uDBFF]/u.test(answerText.charAt(end - 1))) end--
      repo.appendBodyPart(body, offset, answerText.slice(offset, end))
      offset = end
      body = repo.bodyInput(id, batch.sessionId, ownerKey)
    }
    repo.sealBody(body)
    const sealed = repo.bodyInput(id, batch.sessionId, ownerKey),
      facts = repo.preparedExecutionFacts(batch)
    repo.writePreparedInformation(batch.id, {
      ...control,
      revision: control.revision + 1,
      answerDocument: { id, sha256: sealed.hash!, bytes: sealed.bytes, chars: sealed.chars },
      continuation: {
        operationId: input.clientOperationId,
        receiptId: row.id,
        kind: 'answer',
        requestDigest,
        settingsRevision: facts.session.settingsRevision,
        queueRevision: facts.session.queueRevision,
        executionFingerprint: facts.fingerprint,
      },
    })
  }
  repo.database
    .update(relayDecisions)
    .set({
      state: cancelled ? 'cancelled' : 'available',
      active: false,
      answerNonce: input.clientOperationId,
      answerDigest: requestDigest,
      answerJson: repo.authorityJson(input.answer),
      resultJson: repo.authorityJson(result),
      updatedAt: now,
    })
    .where(eq(relayDecisions.id, row.id))
    .run()
  scheduling.recordRelayDecisionActivity(repo.database, row.id)
  return {
    result,
    created: true,
    receiptId: undefined,
    draftsChanged,
    preparedInput: cancelled ? undefined : repo.preparedOriginalRequest(batch),
  }
}

export function answerRelaySchedulingDecision(
  repo: ConversationRepositoryHost,
  raw: RelayDecisionAnswer,
): {
  result: RelayDecisionReceipt
  created: boolean
  receiptId?: string | undefined
  draftsChanged?: boolean | undefined
  preparedInput?:
    | { receipt: PreparedInputDispatch; input: import('@pact/contracts').ConversationSendInput }
    | undefined
  nativeRebuild?: { agentId: RuntimeAgentId; operationId: string } | undefined
} {
  const input = relayDecisionAnswerSchema.parse(raw)
  const answer = repo.database.transaction(() => {
    const row = repo.database
      .select()
      .from(relayDecisions)
      .where(
        and(
          eq(relayDecisions.id, input.reference.decisionId),
          eq(relayDecisions.sessionId, input.reference.sessionId),
        ),
      )
      .get()
    if (!row) throw new RunOperationConflictError('This Relay decision is unavailable.')
    const requestDigest = scheduling.fingerprint(input)
    if (row.answerNonce) {
      if (row.answerNonce !== input.clientOperationId || row.answerDigest !== requestDigest)
        throw new RunOperationConflictError('This Relay decision already has a different answer.')
      return {
        result: relayDecisionReceipt(repo, {
          sessionId: row.sessionId,
          decisionId: row.id,
          clientOperationId: input.clientOperationId,
        })!,
        created: false,
      }
    }
    if (row.kind === 'repair_role_request')
      throw new RunOperationConflictError('This repair choice decision is no longer active.')
    if (row.kind === 'scheduling_information')
      return answerPreparedInputInformation(repo, row, input, requestDigest)
    if (row.kind === 'rebuild_native_context') {
      const proof = currentRelayNativeRecoveryProof(repo, row)
      if (
        !relayAnswerMatchesDecision(proof.card, input) ||
        proof.card.request.category !== 'arrangement_change'
      )
        throw new RunOperationConflictError(
          'This answer does not match the native recovery request.',
        )
      const cancelled = input.answer.kind === 'cancel',
        operation =
          proof.card.request.operation.kind === 'rebuild_native_context'
            ? proof.card.request.operation
            : undefined
      if (!operation)
        throw new RunOperationConflictError('The saved native recovery decision is invalid.')
      if (!cancelled && repo.nativeRebuildOperation(input.clientOperationId))
        throw new RunOperationConflictError(
          'This confirmation identity already belongs to an existing native rebuild.',
        )
      const result: RelayDecisionReceipt = {
        sessionId: row.sessionId,
        decisionId: row.id,
        clientOperationId: input.clientOperationId,
        disposition: cancelled ? 'cancelled' : 'confirmed',
        runId: null,
        rebuildId: cancelled ? null : input.clientOperationId,
      }
      const now = new Date().toISOString()
      repo.database
        .update(relayDecisions)
        .set({
          state: cancelled ? 'cancelled' : 'bound',
          active: false,
          answerNonce: input.clientOperationId,
          answerDigest: requestDigest,
          answerJson: repo.authorityJson(input.answer),
          resultJson: repo.authorityJson(result),
          updatedAt: now,
        })
        .where(eq(relayDecisions.id, row.id))
        .run()
      if (!cancelled)
        repo.beginNativeRebuild({
          id: input.clientOperationId,
          sessionId: row.sessionId,
          agentId: operation.agentId,
          expectedGeneration: operation.expectedGeneration,
          expectedRunId: operation.expectedRunId,
          abandon: operation.abandonOldWork,
          ...(operation.agentId === 'claude' ? { reservedNativeSessionId: randomUUID() } : {}),
        })
      appendAgentEvent(repo.database, {
        sessionId: row.sessionId,
        runId: operation.expectedRunId ?? row.id,
        eventType: 'scheduling.native_recovery_answered',
        payload: JSON.stringify({
          decisionId: row.id,
          choice: cancelled ? 'cancel' : 'confirm',
          rebuildId: result.rebuildId,
        }),
        createdAt: now,
      })
      scheduling.recordRelayDecisionActivity(repo.database, row.id)
      return {
        result,
        created: true,
        receiptId: undefined,
        nativeRebuild: cancelled
          ? undefined
          : { agentId: operation.agentId, operationId: input.clientOperationId },
      }
    }
    const proof = currentRelaySchedulingProof(repo, row)
    if (!relayAnswerMatchesDecision(proof.card, input))
      throw new RunOperationConflictError('This answer does not match the current Relay request.')
    if (
      proof.card.request.category === 'arrangement_change' &&
      proof.card.request.operation.kind === 'reassign_roles'
    ) {
      const operation = proof.card.request.operation
      const task = repo.collaboration(row.sessionId)
      if (
        !task ||
        task.id !== operation.taskId ||
        task.revision !== operation.expectedTaskRevision ||
        task.runId !== operation.afterRunId ||
        !isDeepStrictEqual(
          task.stageRoles ??
            defaultTaskStageRoles(
              task.owner,
              task.owner !== task.reviewer ? task.reviewer : undefined,
            ),
          operation.previousRoles,
        )
      )
        throw new RunOperationConflictError('The role change is no longer current.')
      const cancelled = input.answer.kind === 'cancel'
      if (!cancelled) {
        const current = relayWorkflowAlternatives(repo, proof.handoff, row.id)
        if (!current || current.snapshot.sourceFingerprint !== proof.sourceFingerprint)
          throw new RunOperationConflictError('The role-change sources are no longer current.')
        const deadlineAt = Date.now() + HANDOFF_READ_DEADLINE_MS
        const check = () => {
          if (Date.now() >= deadlineAt)
            throw new RunOperationConflictError(
              'Role-change source verification exceeded its deadline.',
            )
        }
        for (const source of current.snapshot.sources) {
          for (const chunk of repo.planRevisionDocumentChunks(
            row.sessionId,
            source.document,
            check,
          ))
            void chunk
        }
      }
      const next = cancelled
        ? task
        : {
            ...task,
            stageRoles: operation.proposedRoles,
            revision: task.revision + 1,
          }
      if (!cancelled) repo.saveCollaboration(next)
      const result: RelayDecisionReceipt = {
        sessionId: row.sessionId,
        decisionId: row.id,
        clientOperationId: input.clientOperationId,
        disposition: cancelled ? 'cancelled' : 'confirmed',
        runId: null,
        rebuildId: null,
        ...(cancelled
          ? {}
          : {
              roleChange: {
                taskId: task.id,
                taskRevision: next.revision,
                stageRoles: next.stageRoles!,
              },
            }),
      }
      const now = new Date().toISOString()
      repo.database
        .update(relayDecisions)
        .set({
          state: cancelled ? 'cancelled' : 'bound',
          active: false,
          answerNonce: input.clientOperationId,
          answerDigest: requestDigest,
          answerJson: repo.authorityJson(input.answer),
          resultJson: repo.authorityJson(result),
          updatedAt: now,
        })
        .where(eq(relayDecisions.id, row.id))
        .run()
      appendAgentEvent(repo.database, {
        sessionId: row.sessionId,
        runId: operation.afterRunId,
        eventType: cancelled ? 'scheduling.user_decision_answered' : 'scheduling.roles_reassigned',
        payload: JSON.stringify(
          cancelled
            ? { decisionId: row.id, choice: 'cancel' }
            : {
                decisionId: row.id,
                clientOperationId: input.clientOperationId,
                taskId: task.id,
                afterRunId: operation.afterRunId,
                expectedTaskRevision: operation.expectedTaskRevision,
                newTaskRevision: next.revision,
                previousRoles: operation.previousRoles,
                proposedRoles: operation.proposedRoles,
                futureStages: operation.futureStages,
              },
        ),
        createdAt: now,
      })
      scheduling.recordRelayDecisionActivity(repo.database, row.id)
      return { result, created: true, receiptId: undefined }
    }
    const task = row.taskId ? repo.collaboration(row.sessionId) : undefined
    if (!task || proof.card.request.category !== 'new_authorization' || task.id !== row.taskId)
      throw new RunOperationConflictError('This scheduling operation has no current consumer.')
    const cancelled = input.answer.kind === 'cancel'
    const result: RelayDecisionReceipt = {
      sessionId: row.sessionId,
      decisionId: row.id,
      clientOperationId: input.clientOperationId,
      disposition: cancelled ? 'cancelled' : 'confirmed',
      runId: null,
      rebuildId: null,
    }
    const now = new Date().toISOString()
    let receiptId: string | undefined
    if (!cancelled) {
      const operation = proof.card.request.operation
      const next = relayWorkflowActionNext(repo, task, operation.kind)
      receiptId = randomUUID()
      repo.database
        .insert(collaborationActionReceipts)
        .values({
          id: receiptId,
          sessionId: row.sessionId,
          taskId: task.id,
          clientNonce: input.clientOperationId,
          requestDigest,
          action: operation.kind,
          actor: operation.actor,
          handoffId: proof.handoff.id,
          decisionId: row.id,
          rootReceiptId: receiptId,
          basisJson: repo.authorityJson(repo.actionReceiptBasis(task, next, proof.handoff)),
          state: 'available',
          createdAt: now,
          updatedAt: now,
        })
        .run()
    }
    repo.database
      .update(relayDecisions)
      .set({
        state: cancelled ? 'cancelled' : 'available',
        active: !cancelled,
        answerNonce: input.clientOperationId,
        answerDigest: requestDigest,
        answerJson: repo.authorityJson(input.answer),
        resultJson: repo.authorityJson(result),
        updatedAt: now,
      })
      .where(eq(relayDecisions.id, row.id))
      .run()
    appendAgentEvent(repo.database, {
      sessionId: row.sessionId,
      runId: task.runId,
      eventType: 'scheduling.user_decision_answered',
      createdAt: now,
      payload: JSON.stringify({
        decisionId: row.id,
        choice: cancelled ? 'cancel' : 'allow_once',
        receiptId,
      }),
    })
    scheduling.recordRelayDecisionActivity(repo.database, row.id)
    return { result, created: true, receiptId }
  })
  return answer
}

export function retireRelayDecisionGates(
  repo: ConversationRepositoryHost,
  publish?: (patch: ConversationPatch) => void,
): void {
  for (;;) {
    // The active-matter index bounds memory; a crash is also fenced by configuration generation.
    const rows = repo.database
      .select()
      .from(relayDecisions)
      .where(and(sql`${relayDecisions.active} = 1`, ne(relayDecisions.formatVersion, 4)))
      .orderBy(relayDecisions.sessionId, relayDecisions.matterKey)
      .limit(25)
      .all()
    if (!rows.length) return
    repo.database.transaction(() => {
      const now = new Date().toISOString()
      for (const gate of rows) {
        repo.database
          .update(relayDecisions)
          .set({ state: 'invalid', active: false, revision: gate.revision + 1, updatedAt: now })
          .where(eq(relayDecisions.id, gate.id))
          .run()
        scheduling.recordRelayDecisionActivity(repo.database, gate.id)
        repo.database
          .update(collaborationActionReceipts)
          .set({ state: 'cancelled', active: false, updatedAt: now })
          .where(
            and(
              eq(collaborationActionReceipts.decisionId, gate.id),
              eq(collaborationActionReceipts.state, 'available'),
              isNull(collaborationActionReceipts.boundRunId),
            ),
          )
          .run()
        const task = repo.collaboration(gate.sessionId)
        if (task?.id === gate.taskId && task.runId === gate.afterRunId) {
          task.revision++
          task.notice =
            task.automation === 'paused'
              ? 'Relay settings changed. Collaboration remains paused.'
              : undefined
          repo.saveCollaboration(task)
        }
        if (gate.afterRunId)
          appendAgentEvent(repo.database, {
            sessionId: gate.sessionId,
            runId: gate.afterRunId,
            eventType: 'scheduling.user_decision_invalidated',
            payload: JSON.stringify({ decisionId: gate.id, reason: 'configuration_changed' }),
            createdAt: now,
          })
      }
    })
    for (const sessionId of new Set(rows.map((row) => row.sessionId)))
      publish?.(repo.metadataPatch(sessionId))
  }
}

/** Startup discards auxiliary intent; durable business receipts and native recovery survive. */
export function recoverRelayDecisionGates(repo: ConversationRepositoryHost): void {
  let cursor: { sessionId: string; matterKey: string } | undefined
  for (;;) {
    // The existing active-matter partial index also bounds this startup walk by active cards.
    const rows = repo.database
      .select()
      .from(relayDecisions)
      .where(
        and(
          sql`${relayDecisions.active} = 1`,
          cursor
            ? sql`(${relayDecisions.sessionId}, ${relayDecisions.matterKey}) > (${cursor.sessionId}, ${cursor.matterKey})`
            : undefined,
        ),
      )
      .orderBy(relayDecisions.sessionId, relayDecisions.matterKey)
      .limit(25)
      .all()
    if (!rows.length) break
    for (const row of rows)
      repo.database.transaction(() => {
        const revision = row.revision + 1,
          now = new Date().toISOString()
        repo.database
          .update(relayDecisions)
          .set({ state: 'invalid', active: false, revision, updatedAt: now })
          .where(eq(relayDecisions.id, row.id))
          .run()
        scheduling.recordRelayDecisionActivity(repo.database, row.id)
        repo.database
          .update(collaborationActionReceipts)
          .set({ state: 'cancelled', active: false, updatedAt: now })
          .where(
            and(
              eq(collaborationActionReceipts.decisionId, row.id),
              eq(collaborationActionReceipts.state, 'available'),
              isNull(collaborationActionReceipts.boundRunId),
            ),
          )
          .run()
        if (row.afterRunId)
          appendAgentEvent(repo.database, {
            sessionId: row.sessionId,
            runId: row.afterRunId,
            eventType: 'scheduling.user_decision_discarded',
            payload: JSON.stringify({ decisionId: row.id, reason: 'restart', revision }),
            createdAt: now,
          })
      })
    const last = rows.at(-1)!
    cursor = { sessionId: last.sessionId, matterKey: last.matterKey }
  }
}

export function hasRelayDecision(repo: ConversationRepositoryHost, sessionId: string): boolean {
  return Boolean(activeRelayDecisionRow(repo, sessionId))
}

export function assertRelayDecisionResolved(
  repo: ConversationRepositoryHost,
  sessionId: string,
  receiptId?: string,
  newInput = false,
): void {
  const gate = activeRelayDecisionRow(repo, sessionId)
  if (!gate || (newInput && isUnansweredRelaySuggestion(repo, gate))) return
  const receipt = receiptId
    ? repo.database
        .select()
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.id, receiptId))
        .get()
    : undefined
  if (
    gate.state === 'available' &&
    receipt?.decisionId === gate.id &&
    receipt.state === 'available' &&
    receipt.active
  )
    return
  throw new RunOperationConflictError(
    'Answer or cancel the current scheduling decision before starting another action.',
  )
}

export function releaseUnusedRelayWorkflowAction(
  repo: ConversationRepositoryHost,
  receiptId: string,
  pause: boolean,
): ConversationPatch | undefined {
  return repo.database.transaction(() => {
    const receipt = repo.database
      .select()
      .from(collaborationActionReceipts)
      .where(eq(collaborationActionReceipts.id, receiptId))
      .get()
    if (!receipt || receipt.state !== 'available' || !receipt.decisionId) return undefined
    repo.cancelPreparedCollaborationAction(receiptId)
    repo.database
      .update(relayDecisions)
      .set({ state: 'closed', active: false, updatedAt: new Date().toISOString() })
      .where(eq(relayDecisions.id, receipt.decisionId))
      .run()
    scheduling.recordRelayDecisionActivity(repo.database, receipt.decisionId)
    const task = repo.collaboration(receipt.sessionId)
    if (task && task.id === receipt.taskId && pause) {
      if (receipt.action === 'extend_plan_review') {
        const basis = collaborationActionBasisSchema.parse(JSON.parse(receipt.basisJson))
        if (
          task.automation !== 'paused' ||
          task.pauseReason !== 'limit' ||
          task.runId !== basis.previousRunId ||
          task.inputSequence !== basis.inputSequence
        )
          return repo.metadataPatch(receipt.sessionId)
      } else {
        task.automation = 'paused'
        task.pauseReason = 'user'
      }
      task.revision++
      task.notice = 'The scheduling action did not start. Collaboration remains paused.'
      repo.saveCollaboration(task)
    }
    return repo.metadataPatch(receipt.sessionId)
  })
}

export function preparedRelayWorkflowAction(repo: ConversationRepositoryHost, receiptId: string) {
  const receipt = repo.database
    .select()
    .from(collaborationActionReceipts)
    .where(eq(collaborationActionReceipts.id, receiptId))
    .get()
  const task = receipt ? repo.collaboration(receipt.sessionId) : undefined
  if (
    !receipt ||
    !task ||
    receipt.taskId !== task.id ||
    receipt.state !== 'available' ||
    !receipt.active ||
    receipt.action !== 'extend_plan_review'
  )
    throw new RunOperationConflictError('This plan-review extension grant is no longer available.')
  const handoff = collaborationActionBasisSchema.parse(JSON.parse(receipt.basisJson)).handoff
  repo.assertSchedulingFreshness(handoff)
  const next = relayWorkflowActionNext(repo, task, 'extend_plan_review')
  if (receipt.basisJson !== repo.authorityJson(repo.actionReceiptBasis(task, next, handoff)))
    throw new RunOperationConflictError('The plan-review extension scope or actor changed.')
  return { receipt, task, next, handoff }
}
