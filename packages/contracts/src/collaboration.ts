import type { CollaborationDocument } from './collaboration-documents.js'

import {
  AGENTS,
  type HistoricalPactSkill,
  type CollaborationStage,
  COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
  taskStageRolesSchema,
  type CollaborationPlanReference,
  type CollaborationReview,
  type CollaborationInputBasis,
  type CollaborationInputOutcome,
  type CollaborationInputProcessing,
  type CollaborationTurnAuthorization,
  collaborationTaskSchema,
  type CollaborationTask,
  type CollaborationAction,
} from './collaboration-schemas.js'
import {
  selectedReviewFindingIdsSchema,
  type CollaborationReviewVerdict,
} from './review-findings.js'

export * from './collaboration-documents.js'
export * from './collaboration-schemas.js'
export * from './review-findings.js'

type AgentId = (typeof AGENTS)[number]

/**
 * The semantic basis of the workflow's material user input. Pure explanation
 * replies advance the durable input cursor without replacing this basis;
 * receipts, pending input and authorization always use the real cursor.
 */
export function collaborationWorkflowInputBasis(task: CollaborationTask): CollaborationInputBasis {
  const state = task.inputProcessing
  const settled = state?.settled
  if (
    !state?.pending &&
    !state?.decision &&
    settled?.inputSequence === task.inputSequence &&
    settled.unchanged &&
    settled.unchanged.inputSequence <= task.inputSequence
  )
    return settled.unchanged
  return {
    inputSequence: task.inputSequence,
    ...(settled ? { settled: { runId: settled.runId, inputSequence: settled.inputSequence } } : {}),
  }
}

export function isCollaborationOpenMode(
  task: Pick<CollaborationTask, 'openMode' | 'kind' | 'codeRunId'>,
): boolean {
  return task.openMode ?? (task.kind !== 'plan' || Boolean(task.codeRunId))
}

export function collaborationAskMode(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  return authorization?.stage === 'reply' && authorization.replyIntentBasis?.kind === 'ask_only'
}

/** Only the assigned Phase 1 plan author may publish or retain a native plan for this root. */
export function collaborationPlanMode(
  task: CollaborationTask | undefined,
  authorization?: CollaborationTurnAuthorization,
): boolean {
  const effectiveAuth = authorization ?? task?.authorization
  if (!task || collaborationAskMode(task, effectiveAuth)) return false
  if ((effectiveAuth?.roleId ?? 'lead') !== 'lead') return false
  if (isCollaborationOpenMode(task)) return false
  const stage = authorization?.stage ?? task.stage
  const actor = authorization?.actor ?? task.actor
  const planningReply = authorization
    ? authorization.replyMode === 'plan' ||
      (authorization.replyMode === undefined && task.kind === 'plan' && !task.codeRunId)
    : task.kind === 'plan' && !task.codeRunId && !task.pendingWork && !task.planRevision
  return (
    actor === collaborationActor(task, 'plan') &&
    (stage === 'plan' || (stage === 'reply' && planningReply))
  )
}

/** In Open Mode, the active agent may publish a new plan version when not in a read-only stage. */
export function collaborationOpenPlanPublishAllowed(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  if (!task || !isCollaborationOpenMode(task) || collaborationAskMode(task, authorization))
    return false
  if ((authorization?.roleId ?? 'lead') !== 'lead') return false
  const stage = authorization?.stage ?? task.stage
  if (['plan', 'plan_review', 'code_review'].includes(stage)) return false
  const actor = authorization?.actor ?? task.actor
  return actor === task.actor
}

/** Shared by both providers; only the assigned plan author with an existing plan may retain it. */
export function collaborationPlanRetentionAllowed(
  task: CollaborationTask | undefined,
  authorization: CollaborationTurnAuthorization | undefined = task?.authorization,
): boolean {
  return Boolean(
    task &&
    authorization &&
    authorization.taskId === task.id &&
    authorization.taskRevision === task.revision &&
    authorization.runId === task.runId &&
    authorization.actor === task.actor &&
    authorization.stage === task.stage &&
    authorization.inputSequence === task.inputSequence &&
    collaborationPlanMode(task, authorization) &&
    authorization.planReference,
  )
}

export interface CollaborationLimits {
  maxDiscussionRounds: number
  maxReviewCycles: number
  maxRepairAttempts: number
}

export function collaborationRequiresPlan(task: CollaborationTask): boolean {
  if (task.planRevision) return true
  if (isCollaborationOpenMode(task) || task.kind !== 'plan' || task.codeRunId) return false
  const pending = task.pendingWork
  if (pending?.stage !== 'implement') return true
  const unchangedPlan =
    Boolean(pending.planReference && task.planReference) &&
    pending.planReference?.version === task.planReference?.version &&
    pending.planReference?.document.sha256 === task.planReference?.document.sha256 &&
    pending.planReference?.document.bytes === task.planReference?.document.bytes &&
    pending.planReference?.document.chars === task.planReference?.document.chars
  if (!unchangedPlan) return true
  if (pending.inputSequence === task.inputSequence || collaborationPlanAccepted(task)) return false
  // A later processed reply advances the input cursor, not the original write grant.
  // Later replies cannot erase an outstanding review of a genuinely retained/revised Plan.
  return (
    (task.planInputSequence !== undefined &&
      task.planInputSequence > pending.inputSequence &&
      acceptedPlanReview(task)?.review.inputSequence !== task.planInputSequence) ||
    Boolean(collaborationInputGate(task)) ||
    task.handledInputSequence !== task.inputSequence ||
    collaborationInputProcessing(task).settled?.inputSequence !== task.inputSequence
  )
}

export function counterpartAgent(
  task: Pick<CollaborationTask, 'owner' | 'reviewer'>,
  actor: AgentId,
): AgentId {
  if (task.owner === task.reviewer) return task.owner
  if (actor === task.owner) return task.reviewer
  return task.owner
}

function acceptedPlanReview(task: CollaborationTask) {
  const plan = task.planReference
  const review = task.review
  const reference = review?.planReference
  if (
    !plan ||
    task.awaitingDelegationId ||
    task.reviewerRebindRequired ||
    review?.stage !== 'plan_review' ||
    review.supplementPlanReturn ||
    review.actor !== collaborationActor(task, 'plan_review') ||
    review.verdict !== 'accepted' ||
    !review.document?.chars ||
    reference?.version !== plan.version ||
    reference.document.sha256 !== plan.document.sha256
  )
    return undefined
  return { plan, review, reference }
}

export function collaborationPlanAccepted(task: CollaborationTask): boolean {
  const accepted = acceptedPlanReview(task)
  const basis = collaborationWorkflowInputBasis(task)
  if (!accepted || collaborationInputGate(task) || task.planInputSequence !== basis.inputSequence)
    return false
  const { plan, review, reference } = accepted
  if (
    task.planRevision &&
    (task.planRevision.returnReview ||
      review.inputSequence < task.planRevision.inputSequence ||
      review.runId === task.planRevision.priorReviewRunId)
  )
    return false
  if (review.inputSequence === basis.inputSequence) return true

  const coverage = task.planAcceptanceCoverage
  const settled = basis.settled
  const sameReference = (ref: CollaborationPlanReference) =>
    ref.version === plan.version &&
    ref.sourceRunId === plan.sourceRunId &&
    ref.sourceMessageId === plan.sourceMessageId &&
    ref.document.id === plan.document.id &&
    ref.document.sha256 === plan.document.sha256 &&
    ref.document.bytes === plan.document.bytes &&
    ref.document.chars === plan.document.chars
  return Boolean(
    task.kind === 'plan' &&
    coverage &&
    coverage.reviewRunId === review.runId &&
    coverage.fromInputSequence === review.inputSequence &&
    coverage.fromInputSequence < coverage.throughInputSequence &&
    coverage.throughInputSequence === basis.inputSequence &&
    settled?.inputSequence === coverage.throughInputSequence &&
    settled.runId === coverage.producerRunId &&
    sameReference(coverage.planReference) &&
    sameReference(reference),
  )
}

const sameCollaborationDocument = (
  left: CollaborationDocument | undefined,
  right: CollaborationDocument,
) =>
  left?.id === right.id &&
  left.sha256 === right.sha256 &&
  left.bytes === right.bytes &&
  left.chars === right.chars

export function collaborationAskAvailable(task: CollaborationTask): boolean {
  return (
    !task.ending &&
    task.status !== 'running' &&
    task.status !== 'complete' &&
    !collaborationInputGate(task) &&
    (task.automation === 'paused' || collaborationNextStage(task) === undefined)
  )
}

/** The reviewer answers for a review checkpoint; other checkpoints use the reply actor. */
export function collaborationAskActor(task: CollaborationTask) {
  return task.stage === 'code_review'
    ? collaborationActor(task, 'code_review')
    : collaborationActor(task, 'reply')
}

/** Exact identity/digest equality for a frozen Plan reference. */
function samePlanReference(
  left: CollaborationPlanReference | undefined,
  right: CollaborationPlanReference,
): boolean {
  return (
    left?.version === right.version &&
    left.sourceRunId === right.sourceRunId &&
    left.sourceMessageId === right.sourceMessageId &&
    left.document.id === right.document.id &&
    left.document.sha256 === right.document.sha256 &&
    left.document.bytes === right.document.bytes &&
    left.document.chars === right.document.chars
  )
}

function copyPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value))
}

/** Strips retired Relay fields and malformed legacy role fragments while preserving valid historical split-stages decoding. */
export function stripRetiredCollaborationFields(value: unknown): unknown {
  const copy = copyPlainRecord(value)
  if (!copy) return value
  delete copy.relayWorkRef
  if (copy.rolePolicy !== undefined && copy.rolePolicy !== 'split-stages-v1') {
    delete copy.rolePolicy
  }
  if (copy.stageRoles !== undefined && !taskStageRolesSchema.safeParse(copy.stageRoles).success) {
    delete copy.stageRoles
  }
  const authCopy = copyPlainRecord(copy.authorization)
  if (authCopy) {
    delete authCopy.relayWorkRef
    if (
      authCopy.stageRoles !== undefined &&
      !taskStageRolesSchema.safeParse(authCopy.stageRoles).success
    ) {
      delete authCopy.stageRoles
    }
    const basisCopy = copyPlainRecord(authCopy.replyIntentBasis)
    if (basisCopy) {
      if (
        basisCopy.stageRoles !== undefined &&
        !taskStageRolesSchema.safeParse(basisCopy.stageRoles).success
      ) {
        delete basisCopy.stageRoles
      }
      authCopy.replyIntentBasis = basisCopy
    }
    copy.authorization = authCopy
  }
  return copy
}

/** One action basis for both the review's own input and a settled role-control input. */
export function collaborationCodeReviewCurrent(task: CollaborationTask): boolean {
  const { review, reviewScopeRef, reviewControlCoverage: coverage } = task
  if (
    task.planRevision ||
    collaborationInputGate(task) ||
    review?.stage !== 'code_review' ||
    review.verdict !== 'changes_requested'
  )
    return false
  const basis = collaborationWorkflowInputBasis(task)
  if (review.inputSequence === basis.inputSequence) return true
  return Boolean(
    coverage &&
    coverage.reviewRunId === review.runId &&
    coverage.reviewInputSequence === review.inputSequence &&
    coverage.inputSequence === basis.inputSequence &&
    coverage.reviewInputSequence <= coverage.priorInputSequence &&
    coverage.priorInputSequence + 1 === coverage.inputSequence &&
    sameCollaborationDocument(review.document, coverage.report) &&
    sameCollaborationDocument(review.scopeRef, coverage.scope) &&
    sameCollaborationDocument(reviewScopeRef, coverage.scope),
  )
}

/** Only Phase 1 frozen replies can submit a structured input result. */
export function collaborationInputOutcomeAllowed(
  task: CollaborationTask,
  auth: CollaborationTurnAuthorization | undefined,
  outcome: CollaborationInputOutcome,
): boolean {
  if (isCollaborationOpenMode(task) || (auth?.stage ?? task.stage) === 'collaborate') return false
  if (collaborationAskMode(task, auth)) return false
  if (outcome === 'explanation_only')
    return Boolean(
      auth?.stage === 'reply' &&
      !auth.userAuthority &&
      !auth.supplementPlanAnswerReceiptId &&
      !auth.supplementPlanReturn &&
      auth.replyIntentBasis?.kind !== 'ask_only' &&
      auth.replyIntentBasis?.askCheckpoint?.inputBasis &&
      auth.inputProcessing?.pending?.inputId === auth.replyIntentBasis.inputId &&
      auth.inputProcessing?.pending?.inputSequence === auth.inputSequence,
    )
  if (outcome === 'plan_revision_required' || outcome === 'repair_role_request') return false
  const planning = collaborationPlanMode(task, auth)
  return outcome !== 'processed' || !planning
}

/** Older native-workflow records retain their unresolved questions until proved processed. */
export function collaborationInputProcessing(
  task: CollaborationTask,
): CollaborationInputProcessing {
  if (task.inputProcessing) return task.inputProcessing
  const decision =
    task.status === 'questions' && task.runId !== task.review?.runId
      ? {
          runId: task.runId,
          inputSequence: task.authorization?.inputSequence ?? task.inputSequence,
          ...(task.sourceMessageId ? { messageId: task.sourceMessageId } : {}),
        }
      : task.review?.verdict === 'needs_user'
        ? {
            runId: task.review.runId,
            inputSequence: task.review.inputSequence,
            ...(task.runId === task.review.runId && task.sourceMessageId
              ? { messageId: task.sourceMessageId }
              : {}),
          }
        : undefined
  return {
    ...(decision ? { decision } : {}),
    ...(task.stage === 'reply' &&
    (task.status === 'running' ||
      task.status === 'failed' ||
      task.handledInputSequence < task.inputSequence)
      ? {
          pending: {
            inputId: task.latestUserMessageId ?? task.taskMessageId,
            inputSequence: task.inputSequence,
          },
        }
      : {}),
  }
}

export function collaborationInputGate(
  task: CollaborationTask,
): 'needs_reply' | 'queued' | 'processing' | 'incomplete' | undefined {
  const input = collaborationInputProcessing(task)
  const open = isCollaborationOpenMode(task)
  if (
    !open &&
    task.stage === 'reply' &&
    task.status === 'failed' &&
    !(collaborationAskMode(task) && !input.pending) &&
    (input.settled?.runId !== task.runId || input.settled.inputSequence !== task.inputSequence)
  )
    return 'incomplete'
  if (!input.pending) return input.decision ? 'needs_reply' : undefined
  if (task.status === 'failed')
    return open ? (input.decision ? 'needs_reply' : undefined) : 'incomplete'
  if ((task.stage === 'reply' || task.stage === 'collaborate') && task.status === 'running')
    return 'processing'
  return 'queued'
}

function hasCurrentUnreviewedPlan(task: CollaborationTask): boolean {
  return Boolean(task.unreviewedPlanActor && task.planReference)
}

/** Recompute Phase 1 automatic step from current facts; Open Mode never auto-chains. */
function collaborationResolvedNextStage(task: CollaborationTask): CollaborationStage | undefined {
  if (isCollaborationOpenMode(task)) return undefined
  if (task.planRevision?.returnReview) return task.planRevision.returnReview.stage
  const basis = collaborationWorkflowInputBasis(task)
  if (collaborationRequiresPlan(task)) {
    if (!task.planReference || task.planInputSequence !== basis.inputSequence) return 'plan'
    if (collaborationPlanAccepted(task)) return undefined
    if (
      task.review?.stage === 'plan_review' &&
      task.review.inputSequence === basis.inputSequence &&
      task.review.planReference?.version === task.planReference.version &&
      task.review.verdict === 'changes_requested' &&
      task.nextStage === 'plan'
    )
      return 'plan'
    return 'plan_review'
  }
  return undefined
}

export function collaborationNextStage(task: CollaborationTask): CollaborationStage | undefined {
  return deriveCollaborationDecision(task).nextStage
}

/** Resolve the acting Agent for both Phase 1 split stages and Open Mode collaboration. */
export function collaborationActor(
  task: Pick<
    CollaborationTask,
    | 'owner'
    | 'reviewer'
    | 'rolePolicy'
    | 'stageRoles'
    | 'kind'
    | 'codeRunId'
    | 'pendingWork'
    | 'planRevision'
  > &
    Partial<
      Pick<
        CollaborationTask,
        | 'openMode'
        | 'lastCodeActor'
        | 'unreviewedCodeActor'
        | 'unreviewedPlanActor'
        | 'planAuthor'
        | 'review'
        | 'status'
        | 'runId'
      >
    >,
  stage: CollaborationStage,
) {
  const roles = task.stageRoles
  const defaultCodeAuthor = roles
    ? roles.codeAuthor
    : task.rolePolicy === 'split-stages-v1'
      ? task.reviewer
      : task.owner
  const defaultCodeReviewer = roles
    ? roles.codeReviewer
    : task.rolePolicy === 'split-stages-v1'
      ? task.owner
      : task.reviewer
  const defaultPlanAuthor = roles ? roles.planAuthor : task.owner
  const defaultPlanReviewer = roles ? roles.planReviewer : task.reviewer

  if (isCollaborationOpenMode(task)) {
    if (stage === 'collaborate' || stage === 'reply' || stage === 'respond' || stage === 'repair')
      return task.kind === 'review' && !task.lastCodeActor && stage === 'reply'
        ? defaultCodeReviewer
        : (task.lastCodeActor ?? defaultCodeAuthor)
    if (stage === 'code_review')
      return task.unreviewedCodeActor
        ? counterpartAgent(task, task.unreviewedCodeActor)
        : task.lastCodeActor
          ? counterpartAgent(task, task.lastCodeActor)
          : defaultCodeReviewer
    if (stage === 'plan_review')
      return task.unreviewedPlanActor
        ? counterpartAgent(task, task.unreviewedPlanActor)
        : task.planAuthor
          ? counterpartAgent(task, task.planAuthor)
          : defaultPlanReviewer
    if (stage === 'implement')
      return task.status === 'running'
        ? (task.lastCodeActor ?? defaultCodeAuthor)
        : task.review?.stage === 'plan_review' &&
            task.review.verdict === 'accepted' &&
            (!task.runId || task.review.runId === task.runId)
          ? counterpartAgent(task, task.review.actor)
          : (task.lastCodeActor ?? defaultCodeAuthor)
    return task.planAuthor ?? defaultPlanAuthor
  }

  if (stage === 'reply' && task.planRevision) return collaborationActor(task, 'plan')
  if (roles) {
    if (stage === 'plan') return roles.planAuthor
    if (stage === 'plan_review') return roles.planReviewer
    if (stage === 'code_review') return roles.codeReviewer
    if (stage === 'reply')
      return task.kind === 'review'
        ? roles.codeReviewer
        : task.kind === 'plan' && !task.codeRunId && !task.pendingWork
          ? roles.planAuthor
          : roles.codeAuthor
    return roles.codeAuthor
  }
  if (task.rolePolicy === 'split-stages-v1') {
    if (stage === 'plan' || stage === 'code_review') return task.owner
    if (stage === 'reply')
      return task.kind === 'review' ||
        (task.kind === 'plan' && !task.codeRunId && !task.pendingWork)
        ? task.owner
        : task.reviewer
    return task.reviewer
  }
  return stage === 'plan_review' || stage === 'code_review'
    ? task.reviewer
    : stage === 'reply' && task.kind === 'review'
      ? task.reviewer
      : task.owner
}

/** Shared parent target resolver used identically by Main sync UI badges and Utility dispatch. */
export function resolveMainChatSyncTarget(
  primaryAgentId: AgentId,
  task?: Pick<
    CollaborationTask,
    | 'owner'
    | 'reviewer'
    | 'rolePolicy'
    | 'stageRoles'
    | 'kind'
    | 'codeRunId'
    | 'pendingWork'
    | 'planRevision'
    | 'openMode'
    | 'lastCodeActor'
    | 'unreviewedCodeActor'
    | 'unreviewedPlanActor'
    | 'planAuthor'
    | 'review'
    | 'status'
    | 'runId'
  >,
): AgentId {
  return task ? collaborationActor(task, 'reply') : primaryAgentId
}

export function collaborationStageLabel(
  stage: CollaborationStage,
  kind?: HistoricalPactSkill,
): string {
  return {
    plan: 'Update the plan',
    plan_review: 'Review the current plan',
    implement: kind === 'build' ? 'Implement the task' : 'Implement the accepted plan',
    code_review: 'Review the current changes',
    collaborate: 'Continue collaboration',
    respond: 'Respond to the review',
    repair: 'Repair the reviewed changes',
    reply: 'Reply to your message',
  }[stage]
}

export function collaborationActionPrompt(
  task: Pick<CollaborationTask, 'stage' | 'kind' | 'planVersion' | 'review'>,
  action?: CollaborationAction,
  selectedFindingIds?: readonly string[],
): string {
  if (task.stage === 'plan_review')
    return task.planVersion > 0 ? `Review Plan v${task.planVersion}.` : 'Review the current plan.'
  if (task.stage === 'plan')
    return task.planVersion > 0
      ? `Update Plan v${task.planVersion} based on the review.`
      : 'Draft the plan.'
  if (task.stage === 'implement')
    return task.planVersion > 0 ? `Implement Plan v${task.planVersion}.` : 'Implement the task.'
  if (task.stage === 'code_review') return 'Review the latest code changes.'
  if (task.stage === 'collaborate') {
    if (
      (action === 'fix' || action === 'retry') &&
      selectedFindingIds &&
      selectedFindingIds.length > 0
    ) {
      const normalizedIds = selectedReviewFindingIdsSchema.parse(selectedFindingIds)
      const count = normalizedIds.length
      const noun = count === 1 ? 'finding' : 'findings'
      const ids = normalizedIds.join(', ')
      if (task.review?.stage === 'plan_review') {
        return task.planVersion > 0
          ? `Update Plan v${task.planVersion} for ${count} selected review ${noun} (${ids}).`
          : `Update the plan for ${count} selected review ${noun} (${ids}).`
      }
      return `Fix ${count} selected review ${noun} (${ids}).`
    }
    if (action === 'fix')
      return task.review?.stage === 'plan_review' && task.planVersion > 0
        ? `Update Plan v${task.planVersion} based on the review.`
        : 'Fix the issues from code review.'
    return 'Continue with the previous request.'
  }
  return `${collaborationStageLabel(task.stage, task.kind)}.`
}

export interface CollaborationStageLimit {
  stage: 'plan_review' | 'code_review' | 'repair'
  used: number
  maximum: number
}

/** The projection and actual reservation use the same stage allowance. */
function collaborationStageLimit(
  task: CollaborationTask,
  stage: CollaborationStage | undefined,
  limits: CollaborationLimits,
): CollaborationStageLimit | undefined {
  if (stage === 'plan_review' && task.discussionRounds >= limits.maxDiscussionRounds)
    return { stage, used: task.discussionRounds, maximum: limits.maxDiscussionRounds }
  if (stage === 'code_review' && task.reviewCycles >= limits.maxReviewCycles)
    return { stage, used: task.reviewCycles, maximum: limits.maxReviewCycles }
  if (
    stage === 'repair' &&
    (!task.pendingWork || task.pendingWork.repairReservationReleased) &&
    task.repairAttempts >= limits.maxRepairAttempts
  )
    return { stage, used: task.repairAttempts, maximum: limits.maxRepairAttempts }
  return undefined
}

export interface CollaborationDecision {
  inputGate: ReturnType<typeof collaborationInputGate>
  nextStage: CollaborationStage | undefined
  nextActor: AgentId | undefined
  availableActions: CollaborationAction[]
  continuationLimit: CollaborationStageLimit | undefined
}

/**
 * Returns the active review eligible for `fix` or direct post-review actions.
 * In Open Mode, an unresolved `changes_requested` review stays actionable across
 * pure Q&A `collaborate` turns that produced neither code changes nor a newer plan.
 */
type UnresolvedReviewTask = Pick<
  CollaborationTask,
  | 'openMode'
  | 'kind'
  | 'runId'
  | 'review'
  | 'codeRunId'
  | 'unreviewedCodeActor'
  | 'unreviewedPlanActor'
  | 'planReference'
  | 'planVersion'
> & {
  readonly stage?: CollaborationStage | undefined
  readonly pauseReason?: CollaborationTask['pauseReason'] | undefined
}

export function activeUnresolvedReview(
  task: UnresolvedReviewTask,
): CollaborationReview | undefined {
  if (!task.review) return undefined
  if (task.review.supersededByRestore || task.review.resolvedByRunId) return undefined
  if (task.review.runId === task.runId) return task.review
  if (isUnimplementedAcceptedOpenPlanReview(task)) return task.review
  if (!isCollaborationOpenMode(task) || task.review.verdict !== 'changes_requested') {
    return undefined
  }
  if (task.review.stage === 'code_review') {
    if (task.unreviewedCodeActor) return undefined
    if (task.codeRunId && task.codeRunId === task.runId) return undefined
    return task.review
  }
  if (task.review.stage === 'plan_review') {
    const reviewedRef = task.review.planReference
    if (reviewedRef) {
      if (task.planVersion > reviewedRef.version) return undefined
      if (
        task.planReference &&
        (task.planReference.version !== reviewedRef.version ||
          task.planReference.sourceRunId !== reviewedRef.sourceRunId ||
          task.planReference.document.sha256 !== reviewedRef.document.sha256)
      ) {
        return undefined
      }
    } else if (task.unreviewedPlanActor) {
      return undefined
    }
    if (task.planReference && task.planReference.sourceRunId === task.runId) return undefined
    return task.review
  }
  return undefined
}

function isUnimplementedAcceptedOpenPlanReview(task: UnresolvedReviewTask): boolean {
  return Boolean(
    isCollaborationOpenMode(task) &&
    task.stage === 'implement' &&
    task.pauseReason === 'user' &&
    task.review &&
    !task.review.supersededByRestore &&
    !task.review.resolvedByRunId &&
    task.review.stage === 'plan_review' &&
    task.review.verdict === 'accepted' &&
    !task.unreviewedCodeActor &&
    !task.unreviewedPlanActor &&
    task.codeRunId !== task.runId &&
    (!task.review.planReference || task.review.planReference.version === task.planVersion),
  )
}

function isLegacyPendingBuildWrite(task: CollaborationTask): boolean {
  return (
    task.kind === 'build' &&
    !task.openMode &&
    Boolean(
      task.pendingWork &&
      (task.pendingWork.stage === 'implement' || task.pendingWork.stage === 'repair'),
    )
  )
}

/**
 * True when an inactive Phase 1 `plan_review` task paused with a retired reviewer still holds
 * an unanswered `needs_reply` decision from that retired reviewer and no pending user input.
 */
export function collaborationRebindClearsRetiredReviewerDecision(task: CollaborationTask): boolean {
  const decision = task.inputProcessing?.decision
  return Boolean(
    !isCollaborationOpenMode(task) &&
    !task.ending &&
    task.status !== 'complete' &&
    !task.awaitingDelegationId &&
    task.reviewerRebindRequired &&
    task.automation === 'paused' &&
    collaborationInputGate(task) === 'needs_reply' &&
    Boolean(decision) &&
    (task.stage === 'plan_review' ||
      (task.stage === 'reply' &&
        decision?.actor === task.reviewer &&
        (decision?.roleId !== undefined
          ? decision.roleId === (task.reviewerRoleId ?? 'builtin:advisor')
          : task.owner !== task.reviewer))) &&
    !task.inputProcessing?.pending,
  )
}

/** Resolve next step and available user Proposal actions from current task facts. */
export function deriveCollaborationDecision(
  task: CollaborationTask,
  limits?: CollaborationLimits,
): CollaborationDecision {
  const inputGate = collaborationInputGate(task)
  const open = isCollaborationOpenMode(task)
  const retiredBuild = task.kind === 'build'
  const legacyPendingBuild = isLegacyPendingBuildWrite(task)
  const gated = Boolean(
    task.ending ||
    task.status === 'complete' ||
    inputGate ||
    retiredBuild ||
    task.awaitingDelegationId,
  )
  const nextStage =
    gated || open || task.reviewerRebindRequired ? undefined : collaborationResolvedNextStage(task)
  const continuationLimit =
    limits && !open && !gated && !task.reviewerRebindRequired && task.status !== 'running'
      ? collaborationStageLimit(task, task.status === 'failed' ? task.stage : nextStage, limits)
      : undefined
  const availableActions: CollaborationAction[] = []

  if (!task.ending && task.status !== 'complete' && !inputGate && retiredBuild) {
    if (legacyPendingBuild && task.status === 'failed') availableActions.push('retry')
  } else if (collaborationRebindClearsRetiredReviewerDecision(task)) {
    availableActions.push('rebind_plan_reviewer')
  } else if (
    !task.ending &&
    task.status !== 'complete' &&
    !inputGate &&
    !task.awaitingDelegationId
  ) {
    if (!open && task.reviewerRebindRequired && task.automation === 'paused') {
      availableActions.push('rebind_plan_reviewer')
    } else if (task.status === 'failed') {
      if (continuationLimit?.stage === 'plan_review') availableActions.push('continue_plan_review')
      else if (!continuationLimit) availableActions.push('retry')
    } else if (task.status !== 'running') {
      if (open) {
        const latestReview = activeUnresolvedReview(task)
        if (latestReview?.stage === 'code_review') {
          if (latestReview.verdict === 'changes_requested') availableActions.push('fix')
          if (hasCurrentUnreviewedPlan(task)) availableActions.push('review_plan')
        } else if (latestReview?.stage === 'plan_review') {
          if (latestReview.verdict === 'accepted') availableActions.push('execute')
          else if (latestReview.verdict === 'changes_requested') availableActions.push('fix')
          if (task.unreviewedCodeActor) availableActions.push('review_code')
        } else {
          const hasPlan = hasCurrentUnreviewedPlan(task)
          const hasCode = Boolean(task.unreviewedCodeActor)
          if (
            hasCode &&
            task.codeRunId === task.runId &&
            task.planReference?.sourceRunId !== task.runId
          ) {
            availableActions.push('review_code')
            if (hasPlan) availableActions.push('review_plan')
          } else {
            if (hasPlan) availableActions.push('review_plan')
            if (hasCode) availableActions.push('review_code')
          }
        }
      } else if (collaborationPlanAccepted(task)) {
        availableActions.push('execute')
      } else if (nextStage === 'plan_review') {
        if (continuationLimit) availableActions.push('continue_plan_review')
        else availableActions.push('review_plan')
      } else if (nextStage === 'plan' && task.automation === 'paused') {
        availableActions.push('resume')
      }
    }
  }

  return {
    inputGate,
    nextStage,
    nextActor: nextStage ? collaborationActor(task, nextStage) : undefined,
    availableActions,
    continuationLimit,
  }
}

export function collaborationAvailableActions(task: CollaborationTask): CollaborationAction[] {
  return deriveCollaborationDecision(task).availableActions
}

export function collaborationContinuationLimit(
  task: CollaborationTask,
  limits: CollaborationLimits,
): CollaborationStageLimit | undefined {
  return deriveCollaborationDecision(task, limits).continuationLimit
}

export type CollaborationTransitionReason =
  | { kind: 'limit'; limit: CollaborationStageLimit }
  | {
      kind:
        | 'ended'
        | 'complete'
        | 'recorded_control_action'
        | 'recovery_only'
        | 'input_pending'
        | 'not_paused'
        | 'running'
        | 'paused'
        | 'plan_not_accepted'
        | 'review_not_current'
        | 'no_next_step'
        | 'unavailable_action'
    }

export class CollaborationTransitionError extends Error {
  constructor(
    readonly reason: CollaborationTransitionReason,
    message: string,
  ) {
    super(message)
    this.name = 'CollaborationTransitionError'
  }
}

/** Advance Phase 1 automatically between plan and plan_review. Open Mode never auto-chains. */
export function advanceAutomaticCollaboration(
  task: CollaborationTask,
  limits: CollaborationLimits,
): CollaborationTask {
  if (task.kind === 'build')
    throw new CollaborationTransitionError(
      { kind: 'no_next_step' },
      '/build has been retired; historical /build tasks are read-only.',
    )
  if (isCollaborationOpenMode(task))
    throw new CollaborationTransitionError(
      { kind: 'no_next_step' },
      'Open collaboration does not auto-advance.',
    )
  if (task.ending)
    throw new CollaborationTransitionError(
      { kind: 'ended' },
      'This task has already ended. Start a new task instead.',
    )
  if (task.status === 'complete')
    throw new CollaborationTransitionError(
      { kind: 'complete' },
      'This collaboration is already complete.',
    )
  if (task.status === 'running')
    throw new CollaborationTransitionError(
      { kind: 'running' },
      'The current Agent is still working.',
    )
  if (task.automation === 'paused')
    throw new CollaborationTransitionError(
      { kind: 'paused' },
      'Continue collaboration before starting its next action.',
    )
  const decision = deriveCollaborationDecision(task, limits)
  if (decision.inputGate)
    throw new CollaborationTransitionError(
      { kind: 'input_pending' },
      'Reply to the questions and wait until your reply has been processed before continuing collaboration.',
    )
  if (decision.continuationLimit)
    throw new CollaborationTransitionError(
      { kind: 'limit', limit: decision.continuationLimit },
      'Plan review limit reached.',
    )
  const stage = decision.nextStage
  if (stage !== 'plan' && stage !== 'plan_review')
    throw new CollaborationTransitionError(
      { kind: 'no_next_step' },
      'This task has no next automatic step.',
    )
  const next = structuredClone(task)
  if (stage === 'plan_review') next.discussionRounds++
  next.stage = stage
  next.actor = collaborationActor(next, stage)
  next.status = 'running'
  next.nextStage = undefined
  next.authorization = undefined
  next.notice = undefined
  next.revision++
  return collaborationTaskSchema.parse(next)
}

/** Reserve counters before dispatch; proven-unsent reservations alone may be released. */
export function advanceCollaboration(
  task: CollaborationTask,
  action: CollaborationAction,
  limits: CollaborationLimits,
  options?: { rebindReviewer?: { agentId: AgentId; displayName: string } },
): CollaborationTask {
  if (task.kind === 'build' && !(action === 'retry' && isLegacyPendingBuildWrite(task)))
    throw new CollaborationTransitionError(
      { kind: 'unavailable_action' },
      '/build has been retired; historical /build tasks are read-only.',
    )
  if (task.ending)
    throw new CollaborationTransitionError(
      { kind: 'ended' },
      'This task has already ended. Start a new task instead.',
    )
  if (task.status === 'complete')
    throw new CollaborationTransitionError(
      { kind: 'complete' },
      'This collaboration is already complete.',
    )
  if (action === 'recover_plan')
    throw new CollaborationTransitionError(
      { kind: 'recovery_only' },
      'Plan recovery checks the original source; it cannot advance collaboration.',
    )
  const decision = deriveCollaborationDecision(task, limits)
  const next = structuredClone(task)
  const open = isCollaborationOpenMode(next)
  const rebindClearsRetiredReviewerDecision =
    action === 'rebind_plan_reviewer' && collaborationRebindClearsRetiredReviewerDecision(next)
  if (decision.inputGate && !rebindClearsRetiredReviewerDecision)
    throw new CollaborationTransitionError(
      { kind: 'input_pending' },
      'Reply to the questions and wait until your reply has been processed before continuing collaboration.',
    )
  if (task.status === 'running')
    throw new CollaborationTransitionError(
      { kind: 'running' },
      'The current Agent is still working.',
    )
  if (task.awaitingDelegationId)
    throw new CollaborationTransitionError(
      { kind: 'running' },
      'Wait for the delegated role to finish before advancing this task.',
    )

  if (action === 'retry') {
    const legacyPendingAfterReply =
      !next.openMode &&
      Boolean(next.pendingWork) &&
      (next.pendingWork?.stage === 'implement' || next.pendingWork?.stage === 'repair') &&
      (task.status === 'waiting' || task.status === 'ready') &&
      !decision.inputGate
    if (task.status !== 'failed' && !legacyPendingAfterReply)
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Only a stopped or failed turn can be retried.',
      )
    if (legacyPendingAfterReply && next.pendingWork) {
      next.stage = next.pendingWork.stage
      next.actor = collaborationActor(next, next.pendingWork.stage)
    } else if (!open && next.stage === 'plan_review') {
      const limit = collaborationStageLimit(next, 'plan_review', limits)
      if (limit)
        throw new CollaborationTransitionError(
          { kind: 'limit', limit },
          'Plan review limit reached.',
        )
      next.discussionRounds++
    }
    if (open && next.stage === 'reply') next.stage = 'collaborate'
    next.automation = 'active'
    next.pauseReason = undefined
    next.status = 'running'
    next.nextStage = undefined
    next.authorization = undefined
    next.notice = undefined
    next.revision++
    return collaborationTaskSchema.parse(next)
  }

  let stage: CollaborationStage | undefined
  let actor: AgentId | undefined

  if (action === 'resume') {
    if (task.automation !== 'paused' || open || decision.nextStage !== 'plan')
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'No paused plan update can be resumed here.',
      )
    stage = 'plan'
    actor = collaborationActor(next, 'plan')
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'execute') {
    const openPlanAccepted =
      open &&
      !next.awaitingDelegationId &&
      !next.reviewerRebindRequired &&
      (next.review?.runId === next.runId || isUnimplementedAcceptedOpenPlanReview(next)) &&
      next.review?.stage === 'plan_review' &&
      next.review.verdict === 'accepted' &&
      Boolean(next.review.document?.chars)
    if (!((!open && collaborationPlanAccepted(next)) || openPlanAccepted))
      throw new CollaborationTransitionError(
        { kind: 'plan_not_accepted' },
        'The current plan is not ready for implementation.',
      )
    actor = open
      ? Boolean(next.reviewerRoleId) || next.owner === next.reviewer
        ? next.owner
        : counterpartAgent(next, next.review!.actor)
      : collaborationActor(next, 'implement')
    stage = 'implement'
    next.openMode = true
    next.lastCodeActor = actor
    next.unreviewedPlanActor = undefined
    next.pendingWork = undefined
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'rebind_plan_reviewer') {
    if (open || !next.reviewerRebindRequired || task.automation !== 'paused')
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Plan reviewer rebinding is not required.',
      )
    if (options?.rebindReviewer) {
      next.reviewer = options.rebindReviewer.agentId
      next.reviewerRoleDisplayName = options.rebindReviewer.displayName
    } else {
      next.reviewerRoleDisplayName = 'Chief Advisor'
    }
    next.reviewerRoleId = 'builtin:advisor'
    next.reviewerRoleSlug = 'advisor'
    next.reviewerRebindRequired = undefined
    next.review = undefined
    next.reviewControlCoverage = undefined
    if (rebindClearsRetiredReviewerDecision && next.inputProcessing) {
      next.inputProcessing.decision = undefined
    }
    stage = next.planReference ? 'plan_review' : 'plan'
    actor = stage === 'plan_review' ? next.reviewer : collaborationActor(next, 'plan')
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'continue_plan_review') {
    const atLimit =
      !open &&
      !next.reviewerRebindRequired &&
      Boolean(next.planReference) &&
      (decision.nextStage === 'plan_review' ||
        (task.status === 'failed' && task.stage === 'plan_review')) &&
      Boolean(decision.continuationLimit)
    if (!atLimit)
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Plan review continuation is only available after the review cycle limit is reached.',
      )
    actor = collaborationActor(next, 'plan_review')
    stage = 'plan_review'
    next.discussionRounds++
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'review_plan') {
    if (!next.planReference)
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'No plan version is available to review.',
      )
    if (open) {
      if (!hasCurrentUnreviewedPlan(next))
        throw new CollaborationTransitionError(
          { kind: 'unavailable_action' },
          'The current plan revision does not need review.',
        )
      actor = next.reviewerRoleId
        ? next.reviewer
        : counterpartAgent(next, next.unreviewedPlanActor!)
      next.automation = 'active'
      next.pauseReason = undefined
    } else {
      const limit = collaborationStageLimit(next, 'plan_review', limits)
      if (limit)
        throw new CollaborationTransitionError(
          { kind: 'limit', limit },
          'Plan review limit reached.',
        )
      actor = collaborationActor(next, 'plan_review')
      next.discussionRounds++
      next.automation = 'active'
      next.pauseReason = undefined
    }
    stage = 'plan_review'
  } else if (action === 'review_code') {
    if (!next.unreviewedCodeActor)
      throw new CollaborationTransitionError(
        { kind: 'review_not_current' },
        'There are no unreviewed code changes.',
      )
    actor = next.reviewerRoleId ? next.reviewer : counterpartAgent(next, next.unreviewedCodeActor)
    stage = 'code_review'
    next.openMode = true
    next.reviewCycles++
    next.automation = 'active'
    next.pauseReason = undefined
  } else if (action === 'fix') {
    if (!open || task.status === 'failed')
      throw new CollaborationTransitionError(
        { kind: 'unavailable_action' },
        'Fix is only available after a review requests changes in open collaboration.',
      )
    const latestReview = activeUnresolvedReview(next)
    if (
      !latestReview ||
      (latestReview.stage !== 'code_review' && latestReview.stage !== 'plan_review') ||
      latestReview.verdict !== 'changes_requested' ||
      !decision.availableActions.includes('fix')
    )
      throw new CollaborationTransitionError(
        { kind: 'review_not_current' },
        'There is no review requesting changes.',
      )
    actor =
      Boolean(next.reviewerRoleId) || next.owner === next.reviewer
        ? next.owner
        : counterpartAgent(next, latestReview.actor)
    stage = 'collaborate'
    next.openMode = true
    if (latestReview.stage === 'code_review') {
      next.repairAttempts++
      next.lastCodeActor = actor
    }
    next.automation = 'active'
    next.pauseReason = undefined
  }

  if (!stage || !actor)
    throw new CollaborationTransitionError(
      { kind: 'unavailable_action' },
      'This collaboration action is unavailable.',
    )

  next.stage = stage
  next.actor = actor
  next.status = 'running'
  next.nextStage = undefined
  next.authorization = undefined
  next.notice = undefined
  next.revision++
  return collaborationTaskSchema.parse(next)
}

type CollaborationSettlementDecision = NonNullable<
  NonNullable<CollaborationTask['inputProcessing']>['decision']
>
type CollaborationReviewAuthorization = CollaborationTurnAuthorization & {
  stage: 'plan_review' | 'code_review'
}
type CollaborationWorkAuthorization = CollaborationTurnAuthorization & {
  stage: 'implement' | 'repair' | 'respond'
}
export type CollaborationStageSettlement =
  | { kind: 'unavailable'; reason: 'effects' | 'source' | 'reply' | 'recovered_reply' }
  | {
      kind: 'interrupted'
      authorization: CollaborationTurnAuthorization
      stopped: boolean
      unstarted: boolean
      failed: boolean
      ended: boolean
      effectsSettled: boolean
      completeResponse: boolean
      reservation?: 'discussionRounds' | 'reviewCycles' | 'repairAttempts'
      supplementReviewState?: 'pending' | 'fulfilled' | 'not_required'
      notice?: string
    }
  | { kind: 'reply' }
  | { kind: 'recovered_reply' }
  | { kind: 'recovered_plan'; actor?: AgentId }
  | {
      kind: 'plan'
      authorization: CollaborationTurnAuthorization
      settled: boolean
      supersededInput: boolean
      observed: boolean
      awaitingDelegationId?: string
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'review'
      authorization: CollaborationReviewAuthorization
      verdict: CollaborationReviewVerdict
      verdictConflict: boolean
      supersededInput: boolean
      document?: CollaborationDocument
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'work'
      authorization: CollaborationWorkAuthorization
      hasCodeChanges?: boolean
      hasPublishedPlan?: boolean
      planCaptureFailed?: boolean
      decision?: CollaborationSettlementDecision
    }
  | {
      kind: 'collaborate'
      authorization: CollaborationTurnAuthorization
      hasCodeChanges: boolean
      hasPublishedPlan: boolean
      planCaptureFailed?: boolean
      decision?: CollaborationSettlementDecision
    }
  | { kind: 'input_processed'; runId: string; inputSequence: number }
  | { kind: 'input_control'; inputSequence: number }
  | { kind: 'input_needs_user'; decision: CollaborationSettlementDecision }
  | { kind: 'input_unconfirmed' }
  | { kind: 'input_plan_withdrawn' }

function preservedExplicitPauseReason(
  task: Pick<CollaborationTask, 'automation' | 'pauseReason'>,
): CollaborationTask['pauseReason'] | undefined {
  return task.automation === 'paused' &&
    task.pauseReason !== undefined &&
    task.pauseReason !== 'failure'
    ? task.pauseReason
    : undefined
}

/** Apply only host-verified facts. Does not authorize work, persist, or increment revision. */
export function settleCollaborationStage(
  task: CollaborationTask,
  settlement: CollaborationStageSettlement,
): CollaborationTask {
  const next = structuredClone(task)
  switch (settlement.kind) {
    case 'unavailable': {
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice =
        settlement.reason === 'effects'
          ? 'Background changes from the last turn didn’t finish saving.'
          : settlement.reason === 'source'
            ? 'Full response text isn’t available.'
            : 'Couldn’t confirm whether this turn finished.'
      break
    }
    case 'interrupted': {
      const auth = settlement.authorization
      const legacyStage =
        !next.openMode &&
        Boolean(next.pendingWork) &&
        (auth.stage === 'implement' || auth.stage === 'repair')
          ? auth.stage
          : undefined
      const open = isCollaborationOpenMode(next) || auth.stage === 'collaborate'
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = settlement.stopped ? 'stopped' : 'failure'
      delete next.planSyncPaused
      next.notice = settlement.stopped ? undefined : settlement.notice?.slice(0, 512)
      if (legacyStage) {
        next.openMode = next.codeRunId ? false : undefined
        next.nextStage = undefined
        next.pendingWork = {
          ...next.pendingWork!,
          stage: legacyStage,
          runId: auth.runId,
          inputSequence: auth.inputSequence,
        }
        next.inputProcessing = { ...collaborationInputProcessing(next), pending: undefined }
      } else if (open) {
        next.openMode = true
        next.nextStage = undefined
        next.pendingWork = undefined
        next.inputProcessing = { ...collaborationInputProcessing(next), pending: undefined }
      } else {
        if (auth.stage !== 'reply' && auth.stage !== 'respond') next.nextStage = auth.stage
      }
      if (settlement.unstarted && settlement.reservation)
        next[settlement.reservation] = Math.max(0, next[settlement.reservation] - 1)
      break
    }
    case 'reply': {
      next.status = 'waiting'
      if (isCollaborationOpenMode(next)) next.nextStage = undefined
      else if (collaborationRequiresPlan(next))
        next.nextStage =
          next.planReference && next.planInputSequence === next.inputSequence
            ? 'plan_review'
            : 'plan'
      break
    }
    case 'recovered_reply': {
      next.status = 'waiting'
      const stage = deriveCollaborationDecision(next).nextStage
      next.nextStage = stage === 'reply' ? undefined : stage
      break
    }
    case 'recovered_plan': {
      if (isCollaborationOpenMode(next)) {
        const decision = collaborationInputProcessing(next).decision
        next.status = decision && decision.runId === next.runId ? 'questions' : 'waiting'
        next.nextStage = undefined
        const pausedByPlanSync =
          next.planSyncPaused === true ||
          (next.pauseReason === 'failure' && next.notice === COLLABORATION_PLAN_SYNC_FAILURE_NOTICE)
        if (pausedByPlanSync && next.pauseReason === 'failure') {
          next.automation = 'active'
          next.pauseReason = undefined
          next.notice = undefined
        } else if (next.notice === COLLABORATION_PLAN_SYNC_FAILURE_NOTICE) {
          next.notice = undefined
        }
        delete next.planSyncPaused
        if (settlement.actor) next.unreviewedPlanActor = settlement.actor
      } else {
        next.status = 'waiting'
        next.nextStage = 'plan_review'
        next.notice = undefined
        delete next.planSyncPaused
        if (next.pauseReason === 'failure') next.pauseReason = 'user'
      }
      break
    }
    case 'plan': {
      if (settlement.settled) {
        next.status = 'waiting'
        next.nextStage = 'plan_review'
        next.awaitingDelegationId = undefined
        next.unreviewedPlanActor = undefined
        next.notice = undefined
      } else if (settlement.supersededInput) {
        next.status = 'waiting'
        next.nextStage = 'plan'
        next.awaitingDelegationId = undefined
      } else if (settlement.decision) {
        next.status = 'questions'
        next.nextStage = 'plan'
        next.awaitingDelegationId = undefined
        next.inputProcessing = {
          ...collaborationInputProcessing(next),
          decision: settlement.decision,
        }
        next.notice = undefined
      } else if (settlement.awaitingDelegationId) {
        next.status = 'waiting'
        next.nextStage = 'plan'
        next.awaitingDelegationId = settlement.awaitingDelegationId
        next.notice = undefined
      } else {
        next.status = 'failed'
        next.nextStage = 'plan'
        next.awaitingDelegationId = undefined
        next.automation = 'paused'
        next.pauseReason = 'failure'
        next.notice = settlement.observed
          ? 'The latest plan hasn’t finished syncing to Pact.'
          : 'The agent finished without saving a plan.'
      }
      break
    }
    case 'review': {
      const auth = settlement.authorization
      const open = isCollaborationOpenMode(next)
      next.planAcceptanceCoverage = undefined
      next.reviewControlCoverage = undefined
      if (
        open &&
        !settlement.supersededInput &&
        next.inputProcessing?.pending?.inputSequence === auth.inputSequence &&
        settlement.verdict !== 'needs_user'
      ) {
        next.inputProcessing = { settled: { runId: auth.runId, inputSequence: auth.inputSequence } }
      }
      if (settlement.document)
        next.review = {
          runId: auth.runId,
          actor: auth.actor,
          stage: auth.stage,
          verdict: settlement.verdict,
          inputSequence: auth.inputSequence,
          ...(auth.planReference ? { planReference: auth.planReference } : {}),
          ...(auth.reviewScopeRef ? { scopeRef: auth.reviewScopeRef } : {}),
          document: settlement.document,
        }
      const currentBasis =
        auth.inputSequence === next.inputSequence &&
        (auth.stage !== 'plan_review' ||
          (auth.planReference?.version === next.planReference?.version &&
            auth.planReference?.document.sha256 === next.planReference?.document.sha256))
      if (
        currentBasis &&
        ((auth.stage === 'plan_review' && settlement.verdict === 'accepted') ||
          (auth.stage === 'code_review' &&
            (settlement.verdict === 'accepted' || settlement.verdict === 'changes_requested')))
      ) {
        if (auth.stage === 'plan_review') next.unreviewedPlanActor = undefined
        if (auth.stage === 'code_review') next.unreviewedCodeActor = undefined
      }
      if (open && settlement.verdict !== 'incomplete') {
        const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
        if (incomingExplicitPauseReason) {
          next.automation = 'paused'
          next.pauseReason = incomingExplicitPauseReason
        } else {
          next.automation = 'active'
          next.pauseReason = undefined
        }
      }
      if (settlement.verdict === 'accepted' && currentBasis) {
        if (auth.stage === 'plan_review') {
          next.status = open ? 'waiting' : 'ready'
        } else {
          next.status = next.kind === 'plan' ? 'waiting' : 'complete'
        }
        next.nextStage = undefined
        next.notice = undefined
      } else if (settlement.verdict === 'changes_requested' && currentBasis) {
        next.status = 'waiting'
        next.nextStage = auth.stage === 'plan_review' && !open ? 'plan' : undefined
        next.notice = undefined
      } else if (settlement.verdict === 'incomplete') {
        next.status = 'failed'
        next.nextStage = open ? undefined : auth.stage
        next.automation = 'paused'
        next.pauseReason = 'failure'
        next.notice = settlement.verdictConflict
          ? 'The review returned conflicting results.'
          : 'The review didn’t return a complete result.'
      } else if (settlement.verdict === 'needs_user') {
        if (!settlement.decision)
          throw new Error('A needs_user review requires a supplied decision.')
        const priorInput = collaborationInputProcessing(next)
        const newerPending =
          priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
            ? priorInput.pending
            : undefined
        next.status = 'questions'
        next.nextStage = open ? undefined : auth.stage === 'plan_review' ? 'plan' : 'code_review'
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
        next.notice = undefined
      } else {
        next.status = 'waiting'
        next.nextStage = auth.stage === 'plan_review' && !open ? 'plan' : undefined
      }
      break
    }
    case 'work': {
      const auth = settlement.authorization
      const priorInput = collaborationInputProcessing(next)
      const newerPending =
        priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
          ? priorInput.pending
          : undefined
      const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
      next.openMode = true
      if (incomingExplicitPauseReason) {
        next.automation = 'paused'
        next.pauseReason = incomingExplicitPauseReason
      } else {
        next.automation = 'active'
        next.pauseReason = undefined
      }
      delete next.planSyncPaused
      next.status = settlement.decision ? 'questions' : 'waiting'
      next.nextStage = undefined
      next.pendingWork = undefined
      next.notice = undefined
      if (settlement.decision) {
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
      }
      next.lastCodeActor = auth.actor
      if (settlement.hasCodeChanges !== false) {
        next.codeRunId = auth.runId
        next.unreviewedCodeActor = auth.actor
      }
      if (settlement.hasPublishedPlan) {
        next.unreviewedPlanActor = auth.actor
      } else if (settlement.planCaptureFailed) {
        if (!settlement.decision) next.status = 'failed'
        next.automation = 'paused'
        if (incomingExplicitPauseReason) {
          next.pauseReason = incomingExplicitPauseReason
          delete next.planSyncPaused
        } else {
          next.pauseReason = 'failure'
          next.planSyncPaused = true
        }
        next.notice = COLLABORATION_PLAN_SYNC_FAILURE_NOTICE
      }
      break
    }
    case 'collaborate': {
      const auth = settlement.authorization
      const priorInput = collaborationInputProcessing(next)
      const newerPending =
        priorInput.pending && priorInput.pending.inputSequence > auth.inputSequence
          ? priorInput.pending
          : undefined
      const incomingExplicitPauseReason = preservedExplicitPauseReason(task)
      next.openMode = true
      if (incomingExplicitPauseReason) {
        next.automation = 'paused'
        next.pauseReason = incomingExplicitPauseReason
      } else {
        next.automation = 'active'
        next.pauseReason = undefined
      }
      delete next.planSyncPaused
      next.pendingWork = undefined
      next.nextStage = undefined
      next.notice = undefined
      if (settlement.decision) {
        next.status = 'questions'
        next.inputProcessing = {
          ...priorInput,
          pending: newerPending,
          decision: settlement.decision,
        }
      } else {
        next.status = 'waiting'
        next.inputProcessing = {
          ...(newerPending ? { pending: newerPending } : {}),
          settled: { runId: auth.runId, inputSequence: auth.inputSequence },
        }
      }
      if (settlement.hasCodeChanges) {
        next.codeRunId = auth.runId
        next.lastCodeActor = auth.actor
        next.unreviewedCodeActor = auth.actor
      }
      if (
        !settlement.decision &&
        auth.repairReviewRunId &&
        next.review &&
        next.review.runId === auth.repairReviewRunId &&
        next.review.verdict === 'changes_requested'
      ) {
        next.review = { ...next.review, resolvedByRunId: auth.runId }
      }
      if (settlement.hasPublishedPlan) {
        next.unreviewedPlanActor = auth.actor
      } else if (settlement.planCaptureFailed) {
        if (!settlement.decision) next.status = 'failed'
        next.automation = 'paused'
        if (incomingExplicitPauseReason) {
          next.pauseReason = incomingExplicitPauseReason
          delete next.planSyncPaused
        } else {
          next.pauseReason = 'failure'
          next.planSyncPaused = true
        }
        next.notice = COLLABORATION_PLAN_SYNC_FAILURE_NOTICE
      }
      break
    }
    case 'input_processed': {
      next.inputProcessing = {
        settled: { runId: settlement.runId, inputSequence: settlement.inputSequence },
      }
      next.notice = undefined
      break
    }
    case 'input_control': {
      next.inputProcessing = {}
      next.handledInputSequence = settlement.inputSequence
      next.status = 'waiting'
      next.nextStage = undefined
      break
    }
    case 'input_needs_user': {
      const inputProcessing = collaborationInputProcessing(next)
      next.status = 'questions'
      next.inputProcessing = {
        ...inputProcessing,
        pending: undefined,
        decision: settlement.decision,
      }
      next.notice = undefined
      break
    }
    case 'input_unconfirmed': {
      next.inputProcessing = collaborationInputProcessing(next)
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice = 'Couldn’t confirm your reply.'
      break
    }
    case 'input_plan_withdrawn': {
      next.status = 'failed'
      next.automation = 'paused'
      next.pauseReason = 'failure'
      next.notice = 'A newer message was cancelled.'
      break
    }
  }
  const settled = next.inputProcessing?.settled
  if (
    settled?.unchanged &&
    ((settlement.kind === 'plan' && settlement.settled) ||
      (settlement.kind === 'review' && next.review?.runId === settlement.authorization.runId) ||
      settlement.kind === 'work' ||
      settlement.kind === 'collaborate')
  ) {
    if (
      settlement.kind === 'review' &&
      settlement.authorization.stage === 'plan_review' &&
      next.planReference &&
      samePlanReference(settlement.authorization.planReference, next.planReference) &&
      next.planInputSequence === settled.unchanged?.inputSequence
    )
      next.planInputSequence = settlement.authorization.inputSequence
    next.inputProcessing = {
      ...next.inputProcessing,
      settled: { runId: settled.runId, inputSequence: settled.inputSequence },
    }
  }
  return next
}
