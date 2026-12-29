import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  activeUnresolvedReview,
  advanceCollaboration,
  BUILTIN_ADVISOR_ROLE_ID,
  collaborationActionSchema,
  collaborationActor,
  collaborationDocumentSchema,
  collaborationInputProcessing,
  collaborationPlanAccepted,
  collaborationTurnAuthorizationSchema,
  DEFAULT_COLLABORATION_LIMITS,
  deriveCollaborationDecision,
  isCollaborationOpenMode,
  LEAD_ROLE_ID,
  selectedReviewFindingIdsSchema,
  settledReviewFindingsSchema,
  TARGETED_REPAIR_DOC_BYTES,
  TARGETED_REPAIR_PROTOCOL,
  targetedReviewRepairDocumentSchema,
  type AgentRun,
  type CollaborationActionInput,
  type CollaborationDocument,
  type CollaborationLimits,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type RuntimeAgentId,
  type SettledReviewFinding,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentEventJournal,
  collaborationActionReceipts,
  conversationInputBatches,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
  workflowReviewFindings,
  workflowTurns,
} from '../schema/index.js'
import {
  receivedCollaborationInput,
  decodedCollaboration,
  collaboration,
  saveCollaborationDocument,
  collaborationDocumentRow,
  workflowInputWasNotSent,
} from './collaboration-document-queries.js'
import { canonicalFingerprint } from './helpers.js'
import { RunOperationConflictError, type BeginRunInput } from './types.js'

function resolveRebindReviewerOption(
  repo: ConversationRepositoryHost,
  sessionId: string,
  action: string,
): { rebindReviewer?: { agentId: RuntimeAgentId; displayName: string } } | undefined {
  if (action !== 'rebind_plan_reviewer') return undefined
  const advisor = repo.database
    .select({ agentId: sessionRoles.agentId, displayName: sessionRoles.displayName })
    .from(sessionRoles)
    .where(and(eq(sessionRoles.sessionId, sessionId), eq(sessionRoles.id, BUILTIN_ADVISOR_ROLE_ID)))
    .get()
  return advisor
    ? { rebindReviewer: { agentId: advisor.agentId, displayName: advisor.displayName } }
    : undefined
}

function sessionCollaborationLimits(
  _repo: ConversationRepositoryHost,
  _sessionId: string,
): CollaborationLimits {
  return { ...DEFAULT_COLLABORATION_LIMITS }
}

function resolveActionNativeContext(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  stage: CollaborationTask['stage'],
  actor: RuntimeAgentId,
  settingsRevision: number,
) {
  if (
    stage === 'plan_review' ||
    stage === 'code_review' ||
    (stage === 'reply' && task.kind === 'review' && !task.lastCodeActor)
  ) {
    return undefined
  }
  const leadAgentId = repo.database
    .select({ leadAgentId: sessionSettingsRevisions.leadAgentId })
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, task.sessionId),
        eq(sessionSettingsRevisions.revision, settingsRevision),
      ),
    )
    .get()?.leadAgentId
  if (leadAgentId === actor) {
    return repo.nativeContext(task.sessionId, actor, LEAD_ROLE_ID)
  }
  const roleRow = repo.database
    .select({ id: sessionRoles.id, capability: sessionRoles.capability })
    .from(sessionRoles)
    .where(
      and(
        eq(sessionRoles.sessionId, task.sessionId),
        eq(sessionRoles.agentId, actor),
        isNull(sessionRoles.retiredAt),
      ),
    )
    .get()
  if (!roleRow || roleRow.capability === 'read_only') return undefined
  return repo.nativeContext(task.sessionId, actor, roleRow.id)
}

function actionHandoffId(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  stage: CollaborationTask['stage'],
  actor: RuntimeAgentId,
): string {
  const session = repo.database
    .select({
      settingsRevision: sessions.settingsRevision,
      queueRevision: sessions.queueRevision,
      queuePauseReason: sessions.queuePauseReason,
    })
    .from(sessions)
    .where(eq(sessions.id, task.sessionId))
    .get()
  if (!session) throw new RunOperationConflictError('The workflow Session is unavailable.')
  const binding = resolveActionNativeContext(repo, task, stage, actor, session.settingsRevision)
  return canonicalFingerprint({
    taskId: task.id,
    runId: task.runId,
    stage: task.stage,
    actor,
    taskRevision: task.revision,
    settingsRevision: session.settingsRevision,
    inputSequence: task.inputSequence,
    taskDocument: task.taskDocument,
    planReference: task.planReference,
    review: task.review,
    ...(task.reviewControlCoverage ? { reviewControlCoverage: task.reviewControlCoverage } : {}),
    reviewScopeRef: task.reviewScopeRef,
    codeRunId: task.codeRunId,
    ...(task.planRevision ? { planRevision: task.planRevision } : {}),
    inputProcessing: collaborationInputProcessing(task),
    authorization: task.authorization,
    bindingGeneration: binding?.bindingGeneration ?? 1,
    nativeSessionId: binding?.nativeSessionId ?? null,
    continuationState: binding?.continuationState ?? null,
  })
}

export function actionReceiptBasis(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  next: CollaborationTask,
  handoffId: string,
): {
  handoffId: string
  sourceRunId: string
  taskId: string
  inputSequence: number
  stage: CollaborationTask['stage']
  actor: RuntimeAgentId
  planReference: CollaborationTask['planReference'] | null
  review: CollaborationTask['review'] | null
  reviewScopeRef: CollaborationDocument | null
  planRevision?: CollaborationTask['planRevision']
  actorBinding: {
    generation: number
    nativeSessionId: string | null
    continuationState: string | null
    permissions: string
  }
} {
  const settingsRevision =
    repo.database
      .select({ settingsRevision: sessions.settingsRevision })
      .from(sessions)
      .where(eq(sessions.id, task.sessionId))
      .get()?.settingsRevision ?? 1
  const binding = resolveActionNativeContext(repo, task, next.stage, next.actor, settingsRevision)
  return {
    handoffId,
    sourceRunId: task.runId,
    taskId: task.id,
    inputSequence: task.inputSequence,
    stage: next.stage,
    actor: next.actor,
    planReference: task.planReference ?? null,
    review: task.review ?? null,
    reviewScopeRef: task.reviewScopeRef ?? null,
    ...(task.planRevision ? { planRevision: task.planRevision } : {}),
    actorBinding: {
      generation: binding?.bindingGeneration ?? 1,
      nativeSessionId: binding?.nativeSessionId ?? null,
      continuationState: binding?.continuationState ?? null,
      permissions: canonicalFingerprint(binding?.permissionRequests ?? []),
    },
  }
}

export function authorityJson(repo: ConversationRepositoryHost, value: unknown): string {
  const json = JSON.stringify(value)
  if (Buffer.byteLength(json) > 4 * 1024)
    throw new RunOperationConflictError('The complete action receipt exceeds its metadata budget.')
  return json
}

export function collaborationActionProjection(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): {
  availableActions: import('@pact/contracts').CollaborationAction[]
} {
  const workflowDecision = deriveCollaborationDecision(
    task,
    sessionCollaborationLimits(repo, task.sessionId),
  )
  return { availableActions: workflowDecision.availableActions }
}

export function collaborationActionReceipt(
  repo: ConversationRepositoryHost,
  input: CollaborationActionInput,
) {
  const receipt = repo.database
    .select()
    .from(collaborationActionReceipts)
    .where(
      and(
        eq(collaborationActionReceipts.sessionId, input.sessionId),
        eq(collaborationActionReceipts.clientNonce, input.clientMessageId),
      ),
    )
    .get()
  if (receipt && receipt.requestDigest !== canonicalFingerprint(input))
    throw new RunOperationConflictError('This action nonce belongs to a different request.')
  return receipt
}

/** Resolve the frozen scope, independently of the cursor of later processed input. */
export function unfinishedWriteSource(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  runId: string,
): {
  run: AgentRun
  turn: typeof workflowTurns.$inferSelect
  auth: CollaborationTurnAuthorization
  frozen: CollaborationTask
} {
  const run = repo.findRun(runId)
  const turn = repo.database
    .select()
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, runId))
    .get()
  const auth = turn
    ? collaborationTurnAuthorizationSchema.parse(JSON.parse(turn.authorizationJson))
    : undefined
  const frozen = turn ? decodedCollaboration(repo, turn.stateJson) : undefined
  if (
    !run ||
    !turn ||
    !auth ||
    !frozen ||
    run.forkSourceRunId ||
    run.controlDisposition === 'abandoned' ||
    run.sessionId !== task.sessionId ||
    auth.runId !== run.id ||
    auth.taskId !== task.id ||
    turn.taskId !== task.id ||
    !['implement', 'repair'].includes(auth.stage) ||
    auth.actor !== collaborationActor(frozen, 'implement') ||
    turn.stage !== auth.stage ||
    turn.actor !== auth.actor ||
    turn.inputSequence !== auth.inputSequence ||
    run.collaboration?.taskId !== task.id ||
    run.collaboration.stage !== auth.stage ||
    run.agentId !== auth.actor ||
    frozen.id !== task.id ||
    frozen.sessionId !== task.sessionId ||
    frozen.owner !== task.owner ||
    frozen.reviewer !== task.reviewer ||
    collaborationActor(frozen, 'plan') !== collaborationActor(task, 'plan') ||
    collaborationActor(frozen, 'plan_review') !== collaborationActor(task, 'plan_review') ||
    frozen.kind !== task.kind ||
    frozen.taskMessageId !== task.taskMessageId ||
    !frozen.taskDocument ||
    !isDeepStrictEqual(frozen.taskDocument, task.taskDocument) ||
    (!workflowInputWasNotSent(repo, run) &&
      !(
        run.dispatchPhase === 'ended' &&
        run.nativeEffectsState === 'settled' &&
        (['failed', 'interrupted'].includes(run.nativeOutcome ?? '') ||
          (run.nativeOutcome === 'completed' && turn.applied))
      ))
  )
    throw new RunOperationConflictError(
      'The original write authorization or settled execution could not be verified. Start a new explicitly authorized action.',
    )
  // Verify its original task, complete input Batch,
  // published Plan/review scope and host-frozen authorization together.
  const inputOwnerRunId = run.id
  const batch =
    auth.inputBatchRef &&
    repo.database
      .select()
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.id, auth.inputBatchRef.id))
      .get()
  if (
    !batch ||
    batch.runId !== inputOwnerRunId ||
    batch.sessionId !== task.sessionId ||
    batch.messageId !== run.userMessageId ||
    batch.actor !== auth.actor ||
    batch.memberCount !== auth.inputBatchRef?.memberCount ||
    batch.commentsRevision !== auth.inputBatchRef?.revision ||
    !batch.bodyDocumentJson ||
    batch.bodyState === 'withdrawn'
  )
    throw new RunOperationConflictError('The original complete write input is unavailable.')
  collaborationDocumentRow(repo, task.sessionId, frozen.taskDocument)
  collaborationDocumentRow(
    repo,
    task.sessionId,
    collaborationDocumentSchema.parse(JSON.parse(batch.bodyDocumentJson)),
  )
  if (auth.planReference)
    collaborationDocumentRow(repo, task.sessionId, auth.planReference.document)
  if (task.planReference)
    collaborationDocumentRow(repo, task.sessionId, task.planReference.document)
  if (auth.reviewScopeRef) collaborationDocumentRow(repo, task.sessionId, auth.reviewScopeRef)
  const rootId = auth.userAuthority?.rootReceiptId
  if (
    !rootId ||
    auth.userAuthority?.receiptId !== rootId ||
    auth.userAuthority.purpose !== 'action'
  )
    throw new RunOperationConflictError('The original write receipt does not match its Run.')
  const receipt = repo.database
    .select()
    .from(collaborationActionReceipts)
    .where(eq(collaborationActionReceipts.id, rootId))
    .get()
  if (
    !receipt ||
    receipt.taskId !== task.id ||
    receipt.sessionId !== task.sessionId ||
    receipt.actor !== auth.actor ||
    receipt.boundRunId !== run.id ||
    receipt.rootReceiptId !== receipt.id ||
    !['execute', 'repair'].includes(receipt.action) ||
    !['bound', 'settled', 'unknown', 'not_sent'].includes(receipt.state)
  )
    throw new RunOperationConflictError('The original concrete write authorization is unavailable.')
  return { run, turn, auth, frozen }
}

type ResolvedTargetedFindings =
  | { allSelected: true }
  | {
      allSelected: false
      selectedFindingIds: string[]
      unselectedFindingIds: string[]
      selectedFindings: SettledReviewFinding[]
    }

function resolveTargetedReviewFindings(
  repo: ConversationRepositoryHost,
  reviewRunId: string,
  requestedIds: readonly string[],
): ResolvedTargetedFindings {
  const row = repo.database
    .select({
      findingsJson: workflowReviewFindings.findingsJson,
      truncated: workflowReviewFindings.truncated,
      droppedCount: workflowReviewFindings.droppedCount,
    })
    .from(workflowReviewFindings)
    .where(eq(workflowReviewFindings.runId, reviewRunId))
    .get()
  if (!row) {
    throw new RunOperationConflictError(
      'The current review has no structured findings available for selective repair.',
    )
  }
  const settledFindings = settledReviewFindingsSchema.parse(JSON.parse(row.findingsJson))
  const settledIds = new Set(settledFindings.map((finding) => finding.id))
  for (const id of requestedIds) {
    if (!settledIds.has(id)) {
      throw new RunOperationConflictError(
        'One or more selected review findings do not belong to the current review.',
      )
    }
  }
  const selectedSet = new Set(requestedIds)
  const selectedFindings = settledFindings.filter((finding) => selectedSet.has(finding.id))
  const unselectedFindingIds = settledFindings
    .filter((finding) => !selectedSet.has(finding.id))
    .map((finding) => finding.id)
  if (selectedFindings.length === 0) {
    throw new RunOperationConflictError(
      'One or more selected review findings do not belong to the current review.',
    )
  }
  // Only normalize selecting every item to full Fix when the structured list is known complete.
  if (unselectedFindingIds.length === 0 && !row.truncated && row.droppedCount === 0) {
    return { allSelected: true }
  }
  return {
    allSelected: false,
    selectedFindingIds: selectedFindings.map((finding) => finding.id),
    unselectedFindingIds,
    selectedFindings,
  }
}

/**
 * Resolves the underlying business Run ID represented by a task's current checkpoint,
 * walking back through settled Ask-only / explanation-only turns whose checkpoint froze
 * a prior business Run. Throws on unprovable or cyclic Ask lineage when retrying a failure.
 */
export function resolveCheckpointBusinessRunId(
  repo: ConversationRepositoryHost,
  task: Pick<CollaborationTask, 'id' | 'sessionId' | 'runId' | 'status'>,
  requireFailedCheckpoint = false,
): string | undefined {
  let cursor: string | undefined = task.status === 'failed' ? task.runId : undefined
  if (!cursor && !requireFailedCheckpoint) cursor = task.runId
  if (!cursor) return undefined
  const visited = new Set<string>()
  for (let hop = 0; hop < 64; hop++) {
    if (visited.has(cursor)) {
      throw new RunOperationConflictError(
        'The checkpoint lineage for the failed turn contains a cycle.',
      )
    }
    visited.add(cursor)
    const turn = repo.database
      .select({ authorizationJson: workflowTurns.authorizationJson })
      .from(workflowTurns)
      .where(and(eq(workflowTurns.runId, cursor), eq(workflowTurns.taskId, task.id)))
      .get()
    if (!turn) {
      if (requireFailedCheckpoint && hop > 0) {
        throw new RunOperationConflictError(
          'The failed turn referenced by this Ask checkpoint is unavailable.',
        )
      }
      return cursor
    }
    let parsed: ReturnType<typeof collaborationTurnAuthorizationSchema.safeParse>
    try {
      parsed = collaborationTurnAuthorizationSchema.safeParse(JSON.parse(turn.authorizationJson))
    } catch {
      if (requireFailedCheckpoint && hop > 0) {
        throw new RunOperationConflictError(
          'The failed turn authorization referenced by this Ask checkpoint is malformed.',
        )
      }
      return cursor
    }
    if (!parsed.success) {
      if (requireFailedCheckpoint && hop > 0) {
        throw new RunOperationConflictError(
          'The failed turn authorization referenced by this Ask checkpoint is invalid.',
        )
      }
      return cursor
    }
    const intent = parsed.data.replyIntentBasis
    if (parsed.data.stage !== 'reply' || intent?.kind !== 'ask_only') {
      return cursor
    }
    // If an Ask checkpoint froze a non-failed status (e.g. 'waiting') and that Ask itself failed,
    // NEVER skip past it to an earlier already-settled business Run (which would pair an old
    // succeeded Run with task.status === 'failed' on a subsequent Ask or Retry).
    if (
      task.status === 'failed' &&
      intent.askCheckpoint &&
      intent.askCheckpoint.status !== 'failed'
    ) {
      return requireFailedCheckpoint ? undefined : cursor
    }
    const priorRunId = intent.askCheckpoint?.runId
    if (!priorRunId || priorRunId === cursor) {
      if (requireFailedCheckpoint) {
        throw new RunOperationConflictError(
          'The failed turn referenced by this Ask checkpoint could not be verified.',
        )
      }
      return undefined
    }
    const priorTurn = repo.database
      .select({ runId: workflowTurns.runId })
      .from(workflowTurns)
      .where(and(eq(workflowTurns.runId, priorRunId), eq(workflowTurns.taskId, task.id)))
      .get()
    if (!priorTurn) {
      if (requireFailedCheckpoint) {
        throw new RunOperationConflictError(
          'The failed turn referenced by this Ask checkpoint is unavailable.',
        )
      }
      return undefined
    }
    cursor = priorRunId
  }
  throw new RunOperationConflictError(
    'The Ask checkpoint chain for the failed turn exceeds its depth bound.',
  )
}

function parseStoredSelectedFindingIds(
  rawJson: string | null | undefined,
  errorMessage: string,
): string[] | undefined {
  if (rawJson == null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new RunOperationConflictError(errorMessage)
  }
  const checked = selectedReviewFindingIdsSchema.safeParse(parsed)
  if (!checked.success) throw new RunOperationConflictError(errorMessage)
  return checked.data
}

/**
 * Shared mutual verifier for targeted repair receipts and frozen Run authorizations.
 * Used across Retry inheritance and confirmed-unsent receipt rebinding.
 */
function assertTargetedReceiptMatchesAuthorization(
  receipt:
    | Pick<
        typeof collaborationActionReceipts.$inferSelect,
        'id' | 'sessionId' | 'taskId' | 'action' | 'actor' | 'selectedFindingIdsJson'
      >
    | undefined,
  auth: CollaborationTurnAuthorization | undefined,
  expectedSessionId?: string,
): { selectedFindingIds: string[]; targetedRepairRef: CollaborationDocument } | undefined {
  const hasTargetedSignal =
    receipt?.selectedFindingIdsJson != null ||
    auth?.selectedFindingIds !== undefined ||
    auth?.targetedRepairRef !== undefined
  if (!hasTargetedSignal) return undefined
  if (
    !auth ||
    !['collaborate', 'repair'].includes(auth.stage) ||
    !auth.selectedFindingIds?.length ||
    !auth.targetedRepairRef ||
    !auth.userAuthority?.receiptId
  ) {
    throw new RunOperationConflictError(
      'The targeted repair authorization for the failed turn is incomplete. Start a new Fix action instead.',
    )
  }
  if (
    !receipt ||
    receipt.id !== auth.userAuthority.receiptId ||
    receipt.taskId !== auth.taskId ||
    receipt.actor !== auth.actor ||
    (expectedSessionId !== undefined && receipt.sessionId !== expectedSessionId) ||
    !['fix', 'retry'].includes(receipt.action) ||
    receipt.selectedFindingIdsJson == null
  ) {
    throw new RunOperationConflictError(
      'The targeted repair receipt is missing or does not match the failed turn authorization.',
    )
  }
  const receiptIds = parseStoredSelectedFindingIds(
    receipt.selectedFindingIdsJson,
    'The targeted repair receipt for the failed turn is malformed.',
  )
  if (!receiptIds || !isDeepStrictEqual(receiptIds, auth.selectedFindingIds)) {
    throw new RunOperationConflictError(
      'The targeted repair receipt does not match the failed turn authorization.',
    )
  }
  return {
    selectedFindingIds: auth.selectedFindingIds,
    targetedRepairRef: auth.targetedRepairRef,
  }
}

/** Verifies a prepared fix/retry receipt's selection matches its atomic authorization journal record. */
function assertPreparedActionReceiptMatchesJournal(
  repo: ConversationRepositoryHost,
  sessionId: string,
  anchorRunId: string,
  receipt: typeof collaborationActionReceipts.$inferSelect,
): string[] | undefined {
  const receiptIds = parseStoredSelectedFindingIds(
    receipt.selectedFindingIdsJson,
    'The stored review finding selection is malformed.',
  )
  if (!['fix', 'retry'].includes(receipt.action)) {
    return receiptIds
  }
  const event = repo.database
    .select({ payload: agentEventJournal.payload })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.runId, anchorRunId),
        eq(agentEventJournal.eventType, 'collaboration.action_authorized'),
        eq(agentEventJournal.sessionId, sessionId),
        sql`json_extract(${agentEventJournal.payload}, '$.receiptId') = ${receipt.id}`,
      ),
    )
    .limit(1)
    .get()
  if (!event) {
    throw new RunOperationConflictError(
      'The prepared action receipt is missing its recorded authorization.',
    )
  }
  let payload: unknown
  try {
    payload = JSON.parse(event.payload)
  } catch {
    throw new RunOperationConflictError(
      'The recorded authorization for this action receipt is malformed.',
    )
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RunOperationConflictError(
      'The recorded authorization for this action receipt is invalid.',
    )
  }
  const recordedIdsRaw = Reflect.get(payload, 'selectedFindingIds')
  let recordedIds: string[] | undefined
  if (recordedIdsRaw !== undefined) {
    const parsedIds = selectedReviewFindingIdsSchema.safeParse(recordedIdsRaw)
    if (!parsedIds.success) {
      throw new RunOperationConflictError(
        'The recorded finding selection for this action receipt is malformed.',
      )
    }
    recordedIds = parsedIds.data
  }
  if (
    Reflect.get(payload, 'action') !== receipt.action ||
    Reflect.get(payload, 'actor') !== receipt.actor ||
    Reflect.get(payload, 'handoffId') !== receipt.handoffId ||
    Reflect.get(payload, 'rootReceiptId') !== receipt.rootReceiptId ||
    !isDeepStrictEqual(recordedIds ?? null, receiptIds ?? null)
  ) {
    throw new RunOperationConflictError(
      'The prepared action receipt no longer matches its recorded authorization.',
    )
  }
  return receiptIds
}

interface InheritedTargetedRepair {
  selectedFindingIds: string[]
  targetedRepairRef: CollaborationDocument
}

function inheritedTargetedRepairForRetry(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): InheritedTargetedRepair | undefined {
  const sourceRunId = resolveCheckpointBusinessRunId(repo, task, true)
  if (!sourceRunId) return undefined
  const turn = repo.database
    .select({ authorizationJson: workflowTurns.authorizationJson })
    .from(workflowTurns)
    .where(and(eq(workflowTurns.runId, sourceRunId), eq(workflowTurns.taskId, task.id)))
    .get()
  const priorReceipt = repo.database
    .select({
      id: collaborationActionReceipts.id,
      sessionId: collaborationActionReceipts.sessionId,
      taskId: collaborationActionReceipts.taskId,
      action: collaborationActionReceipts.action,
      actor: collaborationActionReceipts.actor,
      selectedFindingIdsJson: collaborationActionReceipts.selectedFindingIdsJson,
    })
    .from(collaborationActionReceipts)
    .where(
      and(
        eq(collaborationActionReceipts.boundRunId, sourceRunId),
        eq(collaborationActionReceipts.sessionId, task.sessionId),
        eq(collaborationActionReceipts.taskId, task.id),
      ),
    )
    .get()
  let parsedTurnAuth: ReturnType<typeof collaborationTurnAuthorizationSchema.safeParse> | undefined
  if (turn) {
    try {
      parsedTurnAuth = collaborationTurnAuthorizationSchema.safeParse(
        JSON.parse(turn.authorizationJson),
      )
    } catch {
      if (priorReceipt?.selectedFindingIdsJson != null) {
        throw new RunOperationConflictError(
          'The targeted repair authorization for the failed turn is malformed.',
        )
      }
      parsedTurnAuth = undefined
    }
  }
  const auth = parsedTurnAuth?.success ? parsedTurnAuth.data : undefined
  const verified = assertTargetedReceiptMatchesAuthorization(priorReceipt, auth, task.sessionId)
  if (!verified) return undefined

  const review = task.review
  if (!review || review.verdict !== 'changes_requested') {
    throw new RunOperationConflictError(
      'The review referenced by the targeted repair is no longer current.',
    )
  }
  if (verified.targetedRepairRef.bytes > TARGETED_REPAIR_DOC_BYTES) {
    throw new RunOperationConflictError(
      'The frozen targeted repair document exceeds its 32 KiB budget.',
    )
  }
  let rawText: string
  try {
    collaborationDocumentRow(repo, task.sessionId, verified.targetedRepairRef)
    rawText = repo.collaborationDocumentText(task.sessionId, verified.targetedRepairRef)
  } catch {
    throw new RunOperationConflictError(
      'The frozen targeted repair document for the failed turn is unavailable.',
    )
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch {
    throw new RunOperationConflictError(
      'The frozen targeted repair document for the failed turn is malformed.',
    )
  }
  const doc = targetedReviewRepairDocumentSchema.safeParse(parsedJson)
  if (
    !doc.success ||
    doc.data.reviewRunId !== review.runId ||
    doc.data.reviewStage !== review.stage ||
    !isDeepStrictEqual(doc.data.selectedFindingIds, verified.selectedFindingIds) ||
    !isDeepStrictEqual(
      doc.data.selectedFindings.map((finding) => finding.id),
      verified.selectedFindingIds,
    )
  ) {
    throw new RunOperationConflictError(
      'The frozen targeted repair document no longer matches the current review or selection.',
    )
  }
  const selectedSet = new Set(doc.data.selectedFindingIds)
  if (doc.data.unselectedFindingIds.some((id) => selectedSet.has(id))) {
    throw new RunOperationConflictError(
      'The frozen targeted repair document contains overlapping finding selections.',
    )
  }
  if (doc.data.unselectedFindingIds.length === 0) {
    const reviewFindingsMeta = repo.database
      .select({
        truncated: workflowReviewFindings.truncated,
        droppedCount: workflowReviewFindings.droppedCount,
      })
      .from(workflowReviewFindings)
      .where(eq(workflowReviewFindings.runId, review.runId))
      .get()
    if (
      !reviewFindingsMeta ||
      (!reviewFindingsMeta.truncated && reviewFindingsMeta.droppedCount === 0)
    ) {
      throw new RunOperationConflictError(
        'The frozen targeted repair document no longer matches a targeted or truncated review subset.',
      )
    }
  }
  return verified
}

function inheritedRepairReviewRunIdForRetry(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
): string | undefined {
  const sourceRunId = resolveCheckpointBusinessRunId(repo, task, true)
  if (!sourceRunId) return undefined
  const turn = repo.database
    .select({ authorizationJson: workflowTurns.authorizationJson })
    .from(workflowTurns)
    .where(and(eq(workflowTurns.runId, sourceRunId), eq(workflowTurns.taskId, task.id)))
    .get()
  if (!turn) return undefined
  try {
    const parsed = collaborationTurnAuthorizationSchema.safeParse(
      JSON.parse(turn.authorizationJson),
    )
    return parsed.success ? parsed.data.repairReviewRunId : undefined
  } catch {
    return undefined
  }
}

function assertWritableExecutorAvailableForAction(
  repo: ConversationRepositoryHost,
  sessionId: string,
  settingsRevision: number,
  action: string,
  task: CollaborationTask,
  next: CollaborationTask,
): void {
  const requiresCodeEdit =
    action === 'execute' ||
    (action === 'fix' && activeUnresolvedReview(task)?.stage === 'code_review') ||
    (action === 'retry' &&
      (next.stage === 'implement' ||
        next.stage === 'repair' ||
        (task.review?.stage === 'code_review' &&
          inheritedRepairReviewRunIdForRetry(repo, task) === task.review.runId)))
  if (!requiresCodeEdit) return
  const settingsRow = repo.database
    .select({
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      leadCapability: sessionSettingsRevisions.leadCapability,
    })
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, sessionId),
        eq(sessionSettingsRevisions.revision, settingsRevision),
      ),
    )
    .get()
  if (
    !settingsRow ||
    settingsRow.leadAgentId !== next.actor ||
    settingsRow.leadCapability !== 'read_only'
  ) {
    return
  }
  const activeWritableRole = repo.database
    .select({ id: sessionRoles.id })
    .from(sessionRoles)
    .where(
      and(
        eq(sessionRoles.sessionId, sessionId),
        isNull(sessionRoles.retiredAt),
        eq(sessionRoles.capability, 'write'),
      ),
    )
    .limit(1)
    .get()
  if (!activeWritableRole) {
    throw new RunOperationConflictError(
      'Lead is in Read-only mode and no writable role is configured. Add a role with file edit access or switch Lead to Can edit files in Session settings.',
    )
  }
}

/** Capture the exact user action synchronously, before any preparation await. */
export function prepareCollaborationAction(
  repo: ConversationRepositoryHost,
  input: CollaborationActionInput,
  limits: CollaborationLimits,
) {
  return repo.database.transaction(() => {
    const duplicate = collaborationActionReceipt(repo, input)
    const task = collaboration(repo, input.sessionId)
    if (duplicate) {
      if (duplicate.boundRunId)
        return {
          receipt: duplicate,
          task,
          next: undefined,
          selectedFindingIds: undefined,
        }
      if (duplicate.state !== 'available')
        throw new RunOperationConflictError(
          'This action was already settled or cancelled. Refresh its receipt.',
        )
    }
    if (!task || task.id !== input.taskId || (!duplicate && task.revision !== input.revision))
      throw new RunOperationConflictError('This collaboration action is no longer current.')
    if (
      receivedCollaborationInput(repo, input.sessionId) ||
      repo.nativeRecoveryBlocksInput(input.sessionId, 'interactive_send')
    )
      throw new RunOperationConflictError(
        'Finish the active input or pending native operation before starting this action.',
      )
    if (
      input.action === 'fix' &&
      (input.freezeDrafts === true || (input.commentIds?.length ?? 0) > 0)
    ) {
      const sessionRow = repo.database
        .select({ commentsRevision: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (!sessionRow || sessionRow.commentsRevision !== input.expectedCommentsRevision) {
        throw new RunOperationConflictError('Comment drafts changed. Refresh and try again.')
      }
    }
    const next = advanceCollaboration(
      task,
      input.action,
      limits,
      resolveRebindReviewerOption(repo, input.sessionId, input.action),
    )
    const currentSettingsRev = repo.database
      .select({ settingsRevision: sessions.settingsRevision })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()?.settingsRevision
    if (currentSettingsRev !== undefined) {
      assertWritableExecutorAvailableForAction(
        repo,
        input.sessionId,
        currentSettingsRev,
        input.action,
        task,
        next,
      )
    }
    if (!isCollaborationOpenMode(next) && next.stage === 'plan_review') {
      const reviewerRoleId = next.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID
      const reviewerRow = repo.database
        .select({
          capability: sessionRoles.capability,
          agentId: sessionRoles.agentId,
        })
        .from(sessionRoles)
        .where(
          and(
            eq(sessionRoles.sessionId, input.sessionId),
            eq(sessionRoles.id, reviewerRoleId),
            isNull(sessionRoles.retiredAt),
          ),
        )
        .get()
      if (!reviewerRow || reviewerRow.capability !== 'read_only') {
        throw new RunOperationConflictError(
          'The assigned plan reviewer is no longer an active read-only role. Rebind to Chief Advisor (@advisor) before reviewing.',
        )
      }
      if (reviewerRow.agentId !== next.reviewer) {
        next.reviewer = reviewerRow.agentId
        next.actor = reviewerRow.agentId
      }
    }
    const handoffId = actionHandoffId(repo, task, next.stage, next.actor)
    const basisJson = authorityJson(repo, actionReceiptBasis(repo, task, next, handoffId))
    let selectedFindingIdsJson: string | null = null
    let selectedFindingIds: string[] | undefined
    if (input.action === 'fix' && input.selectedFindingIds !== undefined) {
      const latestReview = activeUnresolvedReview(task)
      if (!latestReview) {
        throw new RunOperationConflictError('There is no current review for selective repair.')
      }
      const resolved = resolveTargetedReviewFindings(
        repo,
        latestReview.runId,
        input.selectedFindingIds,
      )
      if (!resolved.allSelected) {
        selectedFindingIds = resolved.selectedFindingIds
        selectedFindingIdsJson = JSON.stringify(resolved.selectedFindingIds)
      }
    } else if (input.action === 'retry') {
      const inherited = inheritedTargetedRepairForRetry(repo, task)
      if (inherited) {
        selectedFindingIds = inherited.selectedFindingIds
        selectedFindingIdsJson = JSON.stringify(inherited.selectedFindingIds)
      }
    }
    let retryRoleOrigin:
      | { readonly roleId: string; readonly turnWriteAccess?: 'read_only' | 'write' | undefined }
      | undefined
    if (input.action === 'retry') {
      const retrySourceRunId = resolveCheckpointBusinessRunId(repo, task, true)
      const retrySourceRun = retrySourceRunId ? repo.findRun(retrySourceRunId) : undefined
      if (retrySourceRun && retrySourceRun.agentId === next.actor && retrySourceRun.roleId) {
        retryRoleOrigin = {
          roleId: retrySourceRun.roleId,
          ...(retrySourceRun.turnWriteAccess
            ? { turnWriteAccess: retrySourceRun.turnWriteAccess }
            : {}),
        }
      } else if (!retrySourceRunId && task.runId) {
        // Failed Ask-only on top of an already-settled write checkpoint must never re-authorize write.
        const failedAskRun = repo.findRun(task.runId)
        if (failedAskRun?.roleId && failedAskRun.agentId === next.actor) {
          retryRoleOrigin = {
            roleId: failedAskRun.roleId,
            turnWriteAccess: 'read_only',
          }
        }
      }
    }
    if (duplicate) {
      if (
        duplicate.basisJson !== basisJson ||
        (duplicate.selectedFindingIdsJson ?? null) !== selectedFindingIdsJson
      )
        throw new RunOperationConflictError('The authorized action changed before dispatch.')
      return { receipt: duplicate, task, next, selectedFindingIds, retryRoleOrigin }
    }
    if (
      repo.database
        .select({ id: collaborationActionReceipts.id })
        .from(collaborationActionReceipts)
        .where(
          and(
            eq(collaborationActionReceipts.handoffId, handoffId),
            eq(collaborationActionReceipts.active, true),
          ),
        )
        .get()
    )
      throw new RunOperationConflictError(
        'Another action already owns this handoff. Read its original receipt.',
      )
    const id = randomUUID()
    const now = new Date().toISOString()
    const receipt = repo.database
      .insert(collaborationActionReceipts)
      .values({
        id,
        sessionId: task.sessionId,
        taskId: task.id,
        clientNonce: input.clientMessageId,
        requestDigest: canonicalFingerprint(input),
        action: input.action,
        actor: next.actor,
        handoffId,
        rootReceiptId: id,
        basisJson,
        selectedFindingIdsJson,
        state: 'available',
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get()
    appendAgentEvent(repo.database, {
      sessionId: task.sessionId,
      runId: task.runId,
      eventType: 'collaboration.action_authorized',
      payload: JSON.stringify({
        receiptId: id,
        action: input.action,
        actor: next.actor,
        handoffId,
        rootReceiptId: receipt.rootReceiptId,
        ...(selectedFindingIdsJson
          ? { selectedFindingIds: JSON.parse(selectedFindingIdsJson) }
          : {}),
      }),
      createdAt: now,
    })
    return { receipt, task, next, selectedFindingIds, retryRoleOrigin }
  })
}

export function cancelPreparedCollaborationAction(
  repo: ConversationRepositoryHost,
  id: string,
): void {
  repo.database
    .update(collaborationActionReceipts)
    .set({ state: 'cancelled', active: false, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(collaborationActionReceipts.id, id),
        eq(collaborationActionReceipts.state, 'available'),
      ),
    )
    .run()
}

export function admitCollaborationAction(
  repo: ConversationRepositoryHost,
  input: BeginRunInput,
  runId: string,
  current: CollaborationTask | undefined,
):
  | {
      userAuthority: NonNullable<CollaborationTurnAuthorization['userAuthority']>
      repairReviewRunId?: string
      selectedFindingIds?: string[]
      targetedRepairRef?: CollaborationDocument
    }
  | undefined {
  const next = input.collaboration
  if (!next) return undefined
  const receipt = input.collaborationActionReceiptId
    ? repo.database
        .select()
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.id, input.collaborationActionReceiptId))
        .get()
    : undefined
  const handoffId = current ? actionHandoffId(repo, current, next.stage, next.actor) : undefined
  if (!receipt) {
    if (
      input.collaborationActionReceiptId ||
      ['implement', 'repair', 'respond'].includes(next.stage)
    )
      throw new RunOperationConflictError(
        'This action requires its original concrete user receipt.',
      )
    return undefined
  }
  if (
    !current ||
    !handoffId ||
    receipt.rootReceiptId !== receipt.id ||
    receipt.state !== 'available' ||
    !receipt.active ||
    receipt.boundRunId ||
    receipt.sessionId !== input.sessionId ||
    receipt.taskId !== next.id ||
    receipt.clientNonce !== input.clientMessageId ||
    receipt.actor !== next.actor ||
    receipt.handoffId !== handoffId ||
    receipt.basisJson !== authorityJson(repo, actionReceiptBasis(repo, current, next, handoffId))
  )
    throw new RunOperationConflictError('The concrete user authorization is no longer current.')
  if (
    current.planRevision &&
    ['implement', 'repair', 'respond'].includes(next.stage) &&
    (receipt.action !== 'execute' ||
      receipt.rootReceiptId !== receipt.id ||
      next.stage !== 'implement' ||
      !collaborationPlanAccepted(current) ||
      !isDeepStrictEqual(next.planReference, current.planReference))
  )
    throw new RunOperationConflictError(
      'The revised Plan requires a new explicit Implement action.',
    )
  const settingsRow = repo.database
    .select({
      revision: sessionSettingsRevisions.revision,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
    })
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, input.sessionId),
        eq(sessionSettingsRevisions.revision, input.settingsRevision),
      ),
    )
    .get()
  if (!settingsRow)
    throw new RunOperationConflictError('The original collaboration limits are unavailable.')
  if (input.roleId === LEAD_ROLE_ID && settingsRow.leadAgentId !== input.agentId)
    throw new RunOperationConflictError(
      'The Lead role does not match the target Agent in this settings revision.',
    )
  const liveSettingsRev = repo.database
    .select({ settingsRevision: sessions.settingsRevision })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .get()?.settingsRevision
  assertWritableExecutorAvailableForAction(
    repo,
    input.sessionId,
    liveSettingsRev ?? input.settingsRevision,
    receipt.action,
    current,
    next,
  )
  const expected = advanceCollaboration(
    current,
    collaborationActionSchema.parse(receipt.action),
    DEFAULT_COLLABORATION_LIMITS,
    resolveRebindReviewerOption(repo, input.sessionId, receipt.action),
  )
  if (!isDeepStrictEqual(next, expected))
    throw new RunOperationConflictError(
      'The authorized action, scope or original business counters changed before admission.',
    )
  const storedIds = assertPreparedActionReceiptMatchesJournal(
    repo,
    current.sessionId,
    current.runId,
    receipt,
  )
  let repairReviewRunId: string | undefined
  let selectedFindingIds: string[] | undefined
  let targetedRepairRef: CollaborationDocument | undefined
  if (receipt.action === 'fix') {
    const activeReview = activeUnresolvedReview(current)
    if (activeReview?.verdict === 'changes_requested') {
      repairReviewRunId = activeReview.runId
    }
  }
  if (receipt.action === 'retry') {
    repairReviewRunId = inheritedRepairReviewRunIdForRetry(repo, current)
    const inherited = inheritedTargetedRepairForRetry(repo, current)
    if (storedIds) {
      if (!inherited || !isDeepStrictEqual(inherited.selectedFindingIds, storedIds)) {
        throw new RunOperationConflictError(
          'The targeted repair selection for this Retry no longer matches the failed turn.',
        )
      }
      selectedFindingIds = inherited.selectedFindingIds
      targetedRepairRef = inherited.targetedRepairRef
    } else if (inherited) {
      throw new RunOperationConflictError(
        'The Retry receipt is missing the failed turn’s targeted repair selection.',
      )
    }
  } else if (storedIds) {
    if (receipt.action !== 'fix') {
      throw new RunOperationConflictError(
        'Selected review findings are only valid for repair actions.',
      )
    }
    const review = activeUnresolvedReview(current)
    if (!review || review.verdict !== 'changes_requested') {
      throw new RunOperationConflictError(
        'The review referenced by the selected findings is no longer current.',
      )
    }
    repairReviewRunId = review.runId
    const resolved = resolveTargetedReviewFindings(repo, review.runId, storedIds)
    if (resolved.allSelected) {
      throw new RunOperationConflictError(
        'The selected findings no longer match a targeted repair subset.',
      )
    }
    const targetedDoc = targetedReviewRepairDocumentSchema.parse({
      version: TARGETED_REPAIR_PROTOCOL,
      reviewRunId: review.runId,
      reviewStage: review.stage,
      selectedFindingIds: resolved.selectedFindingIds,
      unselectedFindingIds: resolved.unselectedFindingIds,
      selectedFindings: resolved.selectedFindings,
    })
    const targetedJson = JSON.stringify(targetedDoc)
    if (Buffer.byteLength(targetedJson, 'utf8') > TARGETED_REPAIR_DOC_BYTES) {
      throw new RunOperationConflictError(
        'The targeted review repair document exceeds its 32 KiB budget.',
      )
    }
    selectedFindingIds = resolved.selectedFindingIds
    targetedRepairRef = saveCollaborationDocument(repo, runId, targetedJson)
  }
  repo.database
    .update(collaborationActionReceipts)
    .set({
      state: 'bound',
      boundRunId: runId,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(collaborationActionReceipts.id, receipt.id))
    .run()
  return {
    userAuthority: {
      receiptId: receipt.id,
      rootReceiptId: receipt.rootReceiptId,
      purpose: 'action',
    },
    ...(repairReviewRunId ? { repairReviewRunId } : {}),
    ...(selectedFindingIds && targetedRepairRef ? { selectedFindingIds, targetedRepairRef } : {}),
  }
}

export function settleCollaborationAction(repo: ConversationRepositoryHost, run: AgentRun): void {
  const receipt = repo.database
    .select()
    .from(collaborationActionReceipts)
    .where(eq(collaborationActionReceipts.boundRunId, run.id))
    .get()
  if (!receipt || ['settled', 'not_sent'].includes(receipt.state)) return
  const notSent = workflowInputWasNotSent(repo, run)
  const state = notSent
    ? 'not_sent'
    : run.dispatchPhase === 'ended' && run.nativeEffectsState === 'settled'
      ? 'settled'
      : 'unknown'
  repo.database
    .update(collaborationActionReceipts)
    .set({
      state,
      active: false,
      ...(notSent && receipt.reviewState === 'pending'
        ? { reviewState: 'not_required' as const }
        : {}),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(collaborationActionReceipts.id, receipt.id))
    .run()
}

export function reconcileCollaborationActionReceipts(repo: ConversationRepositoryHost): void {
  let cursor: string | undefined
  for (;;) {
    const rows = repo.database
      .select({
        id: collaborationActionReceipts.id,
        runId: collaborationActionReceipts.boundRunId,
      })
      .from(collaborationActionReceipts)
      .where(
        and(
          sql`${collaborationActionReceipts.boundRunId} IS NOT NULL AND ${collaborationActionReceipts.state} IN ('bound', 'unknown')`,
          cursor ? gt(collaborationActionReceipts.id, cursor) : undefined,
        ),
      )
      .orderBy(collaborationActionReceipts.id)
      .limit(25)
      .all()
    if (!rows.length) return
    repo.database.transaction(() => {
      for (const row of rows) {
        const run = row.runId ? repo.findRun(row.runId) : undefined
        if (
          run &&
          !run.forkSourceRunId &&
          (run.dispatchPhase === 'ended' ||
            ['completed', 'failed', 'interrupted'].includes(run.status))
        )
          settleCollaborationAction(repo, run)
      }
    })
    cursor = rows.at(-1)!.id
  }
}
