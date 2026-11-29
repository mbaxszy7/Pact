import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  collaborationDocumentSchema,
  collaborationInputProcessing,
  collaborationPlanAccepted,
  DECISION_INPUT_BYTES,
  FROZEN_EXECUTION_INPUT_ITEMS,
  isConversationBackgroundReport,
  type AnchoredComment,
  type CollaborationDocument,
  type CollaborationTask,
  type RuntimeAgentId,
  type SchedulingHandoff,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import * as scheduling from '../conversation-scheduling.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationInputs,
  conversationBodyInputs,
  conversationBodyParts,
  conversationInputBatches,
  conversationMessages,
  conversationQueueOperations,
  nativeRebuildOperations,
  runReexecutionOperations,
  schedulingRecoveryFaults,
  sessions,
  workspaceChangeSets,
} from '../schema/index.js'
import { backgroundReportDocument, documentReference } from './handoff-source-queries.js'
import { validBodyText } from './helpers.js'
import { BODY_PART_UNITS, HANDOFF_SOURCE_IDS_BYTES, RunOperationConflictError } from './types.js'

export function workflowHandoff(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  actor: RuntimeAgentId,
  inputId?: string,
): SchedulingHandoff {
  const session = repo.database.select().from(sessions).where(eq(sessions.id, task.sessionId)).get()
  if (!session) throw new RunOperationConflictError('The workflow Session is unavailable.')
  const binding = repo.nativeContext(task.sessionId, actor)
  const facts = {
    taskId: task.id,
    ...(task.rolePolicy
      ? { rolePolicy: task.rolePolicy, owner: task.owner, reviewer: task.reviewer }
      : {}),
    ...(task.stageRoles ? { stageRoles: task.stageRoles } : {}),
    runId: task.runId,
    stage: task.stage,
    inputSequence: task.inputSequence,
    taskDocument: task.taskDocument,
    planReference: task.planReference,
    review: task.review,
    ...(task.reviewControlCoverage ? { reviewControlCoverage: task.reviewControlCoverage } : {}),
    reviewScopeRef: task.reviewScopeRef,
    codeRunId: task.codeRunId,
    pendingWork: task.pendingWork,
    ...(task.planRevision ? { planRevision: task.planRevision } : {}),
    inputProcessing: collaborationInputProcessing(task),
    authorization: task.authorization,
    inputId,
  }
  const roleHandoff =
    !inputId &&
    task.kind === 'plan' &&
    task.stage === 'plan_review' &&
    task.status === 'ready' &&
    collaborationPlanAccepted(task)
  return scheduling.handoff({
    sessionId: task.sessionId,
    budgetRoot: { kind: 'task', id: task.id },
    eventId: inputId ?? task.runId,
    slot: inputId ? 'input_dispatch' : 'workflow_next',
    factFingerprint: scheduling.fingerprint(
      repo.planReviewLimitReached(task)
        ? { ...facts, profile: 'plan_review_limit' }
        : roleHandoff
          ? { ...facts, stageRoles: undefined }
          : facts,
    ),
    freshnessGuard: {
      taskRevision: task.revision,
      settingsRevision: session.settingsRevision,
      inputSequence: task.inputSequence,
      runId: task.runId,
      agentId: actor,
      bindingGeneration: binding?.bindingGeneration ?? 1,
      stateFingerprint: scheduling.fingerprint({
        facts,
        status: task.status,
        automation: task.automation,
        pauseReason: task.pauseReason,
        nativeSessionId: binding?.nativeSessionId,
        continuationState: binding?.continuationState,
        permissions: binding?.permissionRequests,
        receivedInputId: repo.receivedCollaborationInput(task.sessionId)?.id,
        queueRevision: session.queueRevision,
        queuePauseReason: session.queuePauseReason,
      }),
    },
  })
}

/** Recovery identity/readback only: this does not run Check, retry, resend or create a candidate. */
export function recoveryHandoff(
  repo: ConversationRepositoryHost,
  fault: NonNullable<SchedulingHandoff['fault']>,
): SchedulingHandoff {
  const operation =
    fault.kind === 'queue'
      ? repo.database
          .select()
          .from(conversationQueueOperations)
          .where(eq(conversationQueueOperations.id, fault.id))
          .get()
      : fault.kind === 'rebuild'
        ? repo.database
            .select()
            .from(nativeRebuildOperations)
            .where(eq(nativeRebuildOperations.id, fault.id))
            .get()
        : undefined
  const queuedInput =
    operation && 'inputId' in operation && operation.inputId
      ? repo.database
          .select()
          .from(collaborationInputs)
          .where(eq(collaborationInputs.id, operation.inputId))
          .get()
      : undefined
  const queuedBody = queuedInput
    ? repo.database
        .select({ clientMessageId: conversationBodyInputs.clientMessageId })
        .from(conversationBodyInputs)
        .where(eq(conversationBodyInputs.id, queuedInput.inputId))
        .get()
    : undefined
  const replacement =
    fault.kind === 'run'
      ? repo.database
          .select({ runId: runReexecutionOperations.replacementRunId })
          .from(runReexecutionOperations)
          .innerJoin(
            schedulingRecoveryFaults,
            eq(schedulingRecoveryFaults.id, runReexecutionOperations.faultId),
          )
          .where(
            and(
              eq(schedulingRecoveryFaults.faultKind, 'run'),
              eq(schedulingRecoveryFaults.faultId, fault.id),
            ),
          )
          .get()
      : undefined
  const runId =
    fault.kind === 'run'
      ? (replacement?.runId ?? fault.id)
      : operation &&
        ('oldRunId' in operation
          ? operation.oldRunId
          : (operation.targetRunId ?? queuedInput?.anchorRunId))
  const run = runId ? repo.findRun(runId) : undefined
  if (!run) throw new RunOperationConflictError('The original recovery target is unavailable.')
  const session = repo.database.select().from(sessions).where(eq(sessions.id, run.sessionId)).get()!
  const task = run.collaboration ? repo.collaboration(run.sessionId) : undefined
  const binding = repo.nativeContext(run.sessionId, run.agentId)
  const facts = {
    target: fault,
    operation: operation
      ? 'oldRunId' in operation
        ? {
            id: operation.id,
            stage: operation.stage,
            oldGeneration: operation.oldGeneration,
            oldNativeSessionId: operation.oldNativeSessionId,
            provisionalNativeSessionId: operation.provisionalNativeSessionId,
            sourceHash: operation.sourceHash,
            nativeWorkState: operation.nativeWorkState,
            initializationWitness: operation.initializationWitnessJson,
          }
        : {
            id: operation.id,
            kind: operation.kind,
            state: operation.state,
            inputId: operation.inputId,
            targetRunId: operation.targetRunId,
            bindingGeneration: operation.bindingGeneration,
            nativeTurnId: operation.nativeTurnId,
            executorId: operation.executorId,
          }
      : undefined,
    runId: run.id,
    dispatchPhase: run.dispatchPhase,
    nativeTurnId: run.nativeTurnId,
    nativeOutcome: run.nativeOutcome,
    nativeEffectsState: run.nativeEffectsState,
    responseComplete: repo.hasCompleteResponse(run.id),
    nativeSessionId: run.nativeSessionId,
  }
  return scheduling.handoff({
    sessionId: run.sessionId,
    budgetRoot:
      queuedInput && queuedBody
        ? queuedInput.taskId
          ? { kind: 'task', id: queuedInput.taskId }
          : { kind: 'input', id: queuedBody.clientMessageId }
        : run.collaboration
          ? { kind: 'task', id: run.collaboration.taskId }
          : { kind: 'input', id: run.userMessageId },
    fault,
    eventId: `${fault.id}:${scheduling.fingerprint(facts)}`,
    slot:
      fault.kind === 'run'
        ? 'native_check'
        : fault.kind === 'queue'
          ? 'queue_check'
          : 'rebuild_check',
    factFingerprint: scheduling.fingerprint(facts),
    freshnessGuard: {
      taskRevision: task?.revision ?? null,
      settingsRevision: session.settingsRevision,
      inputSequence: task?.inputSequence ?? 0,
      runId: run.id,
      agentId: run.agentId,
      bindingGeneration: binding?.bindingGeneration ?? run.bindingGeneration ?? 1,
      stateFingerprint: scheduling.fingerprint({
        facts,
        task: task
          ? {
              id: task.id,
              revision: task.revision,
              status: task.status,
              automation: task.automation,
              inputSequence: task.inputSequence,
              runId: task.runId,
            }
          : undefined,
        binding: binding
          ? {
              generation: binding.bindingGeneration,
              nativeSessionId: binding.nativeSessionId,
              continuationState: binding.continuationState,
              permissions: binding.permissionRequests,
            }
          : undefined,
        queueRevision: session.queueRevision,
      }),
    },
  })
}

/** Physical parts are normalized before UTF-8 hashing or JSON escaping, including split pairs. */
export function* planRevisionDocumentChunks(
  repo: ConversationRepositoryHost,
  sessionId: string,
  document: CollaborationDocument,
  check = () => {},
): Generator<string> {
  repo.collaborationDocumentRow(sessionId, document)
  const hash = createHash('sha256')
  let offset = 0,
    chars = 0,
    bytes = 0,
    highSurrogate = ''
  while (offset < document.chars) {
    check()
    const part = repo.database
      .select({
        text: sql<
          string | null
        >`CASE WHEN length(CAST(${conversationBodyParts.text} AS BLOB)) <= ${4 * BODY_PART_UNITS} THEN ${conversationBodyParts.text} ELSE NULL END`,
      })
      .from(conversationBodyParts)
      .where(
        and(
          eq(conversationBodyParts.inputId, document.id),
          eq(conversationBodyParts.offset, offset),
        ),
      )
      .get()
    if (
      !part?.text ||
      part.text.length > BODY_PART_UNITS ||
      offset + part.text.length > document.chars
    )
      throw new RunOperationConflictError('The decision source has a missing text segment.')
    offset += part.text.length
    let text = highSurrogate + part.text
    highSurrogate = ''
    if (/[\uD800-\uDBFF]/u.test(text.at(-1)!)) {
      highSurrogate = text.slice(-1)
      text = text.slice(0, -1)
    }
    if (!validBodyText(text))
      throw new RunOperationConflictError('The decision source has invalid Unicode.')
    for (let start = 0; start < text.length;) {
      check()
      let end = Math.min(text.length, start + 2048)
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--
      const chunk = text.slice(start, end)
      hash.update(chunk)
      chars += chunk.length
      bytes += Buffer.byteLength(chunk)
      yield chunk
      start = end
    }
  }
  if (
    highSurrogate ||
    chars !== document.chars ||
    bytes !== document.bytes ||
    hash.digest('hex') !== document.sha256
  )
    throw new RunOperationConflictError('The complete decision source digest changed.')
}

export function planRevisionAnchorText(
  repo: ConversationRepositoryHost,
  sessionId: string,
  document: CollaborationDocument,
  check: () => void,
): string {
  let text = ''
  for (const chunk of planRevisionDocumentChunks(repo, sessionId, document, check)) text += chunk
  return text
}

/** Existing immutable carriers only. Resolving an anchor cannot seal text or read the worktree. */
export function planRevisionAnchorTarget(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  anchor: Extract<AnchoredComment['anchor'], { type: 'message' }>,
  check: () => void,
): CollaborationDocument {
  const sessionId = task.sessionId
  const message = repo.database
    .select({
      id: conversationMessages.id,
      runId: conversationMessages.runId,
      role: conversationMessages.role,
      sourceMessageId: conversationMessages.sourceMessageId,
      state: conversationMessages.state,
      revision: conversationMessages.contentRevision,
      bytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, anchor.messageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  if (!message || message.state !== 'complete')
    throw new RunOperationConflictError(
      'The complete immutable Comment target Message is unavailable.',
    )
  if (repo.workflowDecisionMessageHasImages(message.id))
    throw new RunOperationConflictError('Decision advice does not support required target images.')
  let document: CollaborationDocument | undefined
  if (isConversationBackgroundReport(message) && !anchor.plan && !anchor.report) {
    document = backgroundReportDocument(repo, sessionId, message.id)
  } else if (!message.runId) {
    throw new RunOperationConflictError(
      'The complete immutable Comment target Message is unavailable.',
    )
  } else if (anchor.plan || anchor.report) {
    document = repo.collaborationCommentDocument(sessionId, anchor)
  } else if (message.role === 'user') {
    const batch = repo.database
      .select({ body: conversationInputBatches.bodyDocumentJson })
      .from(conversationInputBatches)
      .where(
        and(
          eq(conversationInputBatches.runId, message.runId),
          eq(conversationInputBatches.messageId, message.id),
          eq(conversationInputBatches.sessionId, sessionId),
        ),
      )
      .limit(1)
      .get()
    if (batch?.body) document = collaborationDocumentSchema.parse(JSON.parse(batch.body))
  } else {
    const sealed = repo.database
      .select({ source: sql<string>`json_extract(${agentEventJournal.payload}, '$.source')` })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, message.runId),
          eq(agentEventJournal.eventType, 'text.body.sealed'),
          eq(agentEventJournal.sessionId, sessionId),
          sql`json_extract(${agentEventJournal.payload}, '$.source.messageId')=${message.id}`,
          sql`json_extract(${agentEventJournal.payload}, '$.source.sha256')=${anchor.contentHash}`,
        ),
      )
      .orderBy(desc(agentEventJournal.sequence))
      .limit(1)
      .get()
    if (sealed) {
      const source: unknown = JSON.parse(sealed.source)
      document = collaborationDocumentSchema.parse({
        id: Reflect.get(Object(source), 'inputId'),
        sha256: Reflect.get(Object(source), 'sha256'),
        bytes: Reflect.get(Object(source), 'bytes'),
        chars: Reflect.get(Object(source), 'chars'),
      })
      const row = repo.collaborationDocumentRow(sessionId, document)
      if (row.committedMessageId !== message.id || row.sourceRunId !== message.runId)
        throw new RunOperationConflictError('The sealed Comment target does not match its Message.')
    } else {
      const known = repo.database
        .select({ id: conversationBodyInputs.id })
        .from(conversationBodyInputs)
        .where(
          and(
            eq(conversationBodyInputs.ownerKey, `collaboration:${message.runId}`),
            eq(conversationBodyInputs.sessionId, sessionId),
            eq(conversationBodyInputs.clientMessageId, anchor.contentHash),
            eq(conversationBodyInputs.purpose, 'collaboration'),
            isNull(conversationBodyInputs.committedMessageId),
            eq(conversationBodyInputs.sourceRunId, message.runId),
            eq(conversationBodyInputs.sealed, true),
          ),
        )
        .get()
      if (known) {
        const candidate = documentReference(repo, sessionId, known.id)
        if (!planRevisionTargetAlreadyAuthorized(repo, task, candidate))
          throw new RunOperationConflictError(
            'The Comment target is outside the original revision authorization.',
          )
        if (candidate.bytes !== message.bytes || message.bytes > DECISION_INPUT_BYTES)
          throw new RunOperationConflictError(
            'The complete Comment target exceeds its decision budget.',
          )
        const hash = createHash('sha256')
        for (let offset = 0; offset < message.bytes;) {
          check()
          const part = repo.database
            .select({
              bytes: sql<Buffer>`substr(CAST(${conversationMessages.content} AS BLOB), ${offset + 1}, 8192)`,
            })
            .from(conversationMessages)
            .where(
              and(
                eq(conversationMessages.id, message.id),
                eq(conversationMessages.contentRevision, message.revision),
              ),
            )
            .get()
          if (!part?.bytes.length || part.bytes.length > 8192)
            throw new RunOperationConflictError('The exact Comment target Message changed.')
          hash.update(part.bytes)
          offset += part.bytes.length
        }
        if (hash.digest('hex') !== anchor.contentHash)
          throw new RunOperationConflictError('The exact Comment target Message digest changed.')
        document = candidate
      }
    }
  }
  if (!document || document.sha256 !== anchor.contentHash)
    throw new RunOperationConflictError(
      'The complete exact-SHA Comment target source is unavailable.',
    )
  if (!planRevisionTargetAlreadyAuthorized(repo, task, document))
    throw new RunOperationConflictError(
      'The Comment target is outside the original revision authorization.',
    )
  repo.collaborationDocumentRow(sessionId, document)
  return document
}

function planRevisionTargetAlreadyAuthorized(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  document: CollaborationDocument,
): boolean {
  const refs = [
    task.taskDocument,
    task.planReference?.document,
    task.review?.document,
    task.review?.planReference?.document,
    task.review?.scopeRef,
    task.reviewScopeRef,
  ]
  return (
    refs.some((ref) => ref?.id === document.id && ref.sha256 === document.sha256) ||
    Boolean(
      repo.sourceQueries
        .earlierInputDocument()
        .get({ taskId: task.id, inputSequence: task.inputSequence, documentId: document.id }),
    )
  )
}

export interface PeerWorkspaceChangeCandidate {
  messageId: string
  sequence: number
  runId: string
  changeSetId: string
}

/** Metadata-only bounded lookup of recent unseen peer turns with active non-undone workspace changes. */
export function recentPeerWorkspaceChangeCandidates(
  repo: ConversationRepositoryHost,
  input: {
    sessionId: string
    messageIds: readonly string[]
    limit: number
    check?: () => void
  },
): PeerWorkspaceChangeCandidate[] {
  const maxItems = Math.max(0, Math.min(input.limit, 64))
  if (!maxItems || !input.messageIds.length) return []
  const seenRunIds = new Set<string>()
  const collected: PeerWorkspaceChangeCandidate[] = []
  for (let end = input.messageIds.length; end > 0 && collected.length < maxItems; end -= 256) {
    input.check?.()
    const start = Math.max(0, end - 256)
    const chunk = input.messageIds.slice(start, end)
    const rows = repo.database
      .select({
        messageId: conversationMessages.id,
        sequence: conversationMessages.sequence,
        runId: workspaceChangeSets.runId,
        changeSetId: workspaceChangeSets.id,
      })
      .from(conversationMessages)
      .innerJoin(
        workspaceChangeSets,
        and(
          eq(workspaceChangeSets.runId, conversationMessages.runId),
          eq(workspaceChangeSets.sessionId, conversationMessages.sessionId),
        ),
      )
      .where(
        and(
          eq(conversationMessages.sessionId, input.sessionId),
          inArray(conversationMessages.id, chunk),
          isNotNull(conversationMessages.runId),
          ne(workspaceChangeSets.state, 'undone'),
          gt(workspaceChangeSets.fileCount, 0),
          sql`EXISTS (
            SELECT 1 FROM workspace_file_changes f
            WHERE f.change_set_id = ${workspaceChangeSets.id}
              AND f.hidden = 0
              AND f.undone = 0
          )`,
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(maxItems)
      .all()
    for (const row of rows) {
      if (seenRunIds.has(row.runId)) continue
      seenRunIds.add(row.runId)
      collected.push(row)
      if (collected.length >= maxItems) break
    }
  }
  return collected
}

/** Validated frozen handoff message IDs within throughSequence that carry a Side Chat origin cutoff. */
export function frozenRunHandoffMessageIdsWithOriginCutoffs(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
): string[] {
  const run = repo.database
    .select({
      id: agentRuns.id,
      userMessageId: agentRuns.userMessageId,
      handoffSourceIds: agentRuns.handoffSourceIds,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.sessionId, sessionId)))
    .get()
  if (
    !run?.handoffSourceIds ||
    Buffer.byteLength(run.handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES
  ) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(run.handoffSourceIds)
  } catch {
    return []
  }
  if (!Array.isArray(parsed) || !parsed.length) return []
  const refsById = new Map<string, number>()
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const refId = Reflect.get(item, 'id')
    const revision = Reflect.get(item, 'revision')
    if (
      typeof refId === 'string' &&
      typeof revision === 'number' &&
      Number.isInteger(revision) &&
      !refsById.has(refId)
    ) {
      refsById.set(refId, revision)
      if (refsById.size >= FROZEN_EXECUTION_INPUT_ITEMS) break
    }
  }
  const refIds = [...refsById.keys()]
  if (!refIds.length) return []
  const userMessage = repo.database
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, run.userMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  const throughSequence = userMessage?.sequence
  const matched: Array<{ id: string; sequence: number }> = []
  for (let start = 0; start < refIds.length; start += 256) {
    const chunk = refIds.slice(start, start + 256)
    const rows = repo.database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        contentRevision: conversationMessages.contentRevision,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          inArray(conversationMessages.id, chunk),
          isNotNull(conversationMessages.originSideChatJson),
          ...(throughSequence !== undefined
            ? [lte(conversationMessages.sequence, throughSequence)]
            : []),
        ),
      )
      .all()
    for (const row of rows) {
      if (refsById.get(row.id) === row.contentRevision) {
        matched.push({ id: row.id, sequence: row.sequence })
      }
    }
  }
  matched.sort((left, right) => left.sequence - right.sequence)
  return matched.map((item) => item.id)
}
