import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as yieldImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

import {
  collaborationDocumentSchema,
  collaborationInputProcessing,
  collaborationPlanAccepted,
  collaborationPlanMode,
  CONVERSATION_MARKDOWN_BYTES,
  isCollaborationOpenMode,
  isConversationBackgroundReport,
  LEAD_ROLE_ID,
  MAX_COMMENTS_PER_MESSAGE,
  originCrossSessionSchema,
  storedCommentAnchor,
  userInformationDeclarationSchema,
  type CollaborationDocument,
  type CollaborationInputBatchReference,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type ConversationPage,
  type HandoffCrossSessionOrigin,
  type RolePersistence,
  type RuntimeAgentId,
  type UserInformationDeclaration,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  agentRuns,
  anchoredComments,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationBodyParts,
  conversationInputBatches,
  conversationInputBatchMembers,
  conversationMessages,
  conversationQueueOperations,
  conversationRunSourceRefs,
  nativeAgentContexts,
  nativeForkIntents,
  roleDelegations,
  sessionForkOperations,
  workflowTurns,
  workspaceChangeSets,
  workspaceFileChanges,
} from '../schema/index.js'
import { handoffRange, readEphemeralColdTailSources } from './context-engine-queries.js'
import {
  excludeDeliveredReports,
  findResumableDirectReadOnlyRunsForMessages,
  readSourceRows,
  canReadPreviousReport,
} from './delegation-report-queries.js'
export { handoffRange }
import {
  storedDocuments,
  storedReceivedMetadata,
  toComment,
  toTerminalAttachments,
} from './helpers.js'
import { resolvePersistentRoleId } from './native-control-queries.js'
import {
  BODY_INTERNAL_READ_BYTES,
  COLLABORATION_INDEX_BYTES,
  COLLABORATION_INDEX_ITEMS,
  HANDOFF_PAGE_BYTES,
  HANDOFF_PAGE_ITEMS,
  HANDOFF_READ_DEADLINE_MS,
  HANDOFF_SAFETY_BYTES,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
  OversizedConversationEntityError,
  RunOperationConflictError,
  visibleWorkspaceArtifact,
  type FrozenInputBatchPage,
  type HandoffBundle,
  type HandoffRow,
  type HandoffSourceRef,
  type InputBatchReference,
  type RunSourcesPage,
  type WorkflowInputsPage,
} from './types.js'

function askOnlySource(
  repo: ConversationRepositoryHost,
  message: {
    runId: SQLWrapper
    sourceMessageId: SQLWrapper
    sessionId: SQLWrapper
    role: SQLWrapper
  },
) {
  return sql`EXISTS (SELECT 1 FROM workflow_turns question
      WHERE question.run_id = coalesce(${message.runId},
        CASE WHEN ${message.role} = 'assistant' THEN (
          SELECT origin.run_id FROM conversation_messages origin
          WHERE origin.id = ${message.sourceMessageId}
            AND origin.session_id = ${message.sessionId} AND origin.role = 'user'
        ) END)
      AND (json_extract(question.authorization_json, '$.replyIntentBasis.kind') = 'ask_only'
        OR json_extract(question.authorization_json, '$.historicalInputKind') = 'ask_only'))`
}

function handoffRows(
  repo: ConversationRepositoryHost,
  sessionId: string,
  targetAgentId: RuntimeAgentId,
  afterSequence: number,
  throughSequence: number,
  excludeMessageId?: string,
  workflow = false,
  targetRoleId?: string,
  targetRolePersistence: RolePersistence = 'persistent',
  resumeParentRunId?: string,
): HandoffRow[] {
  const isEphemeralCold = targetRolePersistence === 'ephemeral_cold'
  const resolvedRoleId = isEphemeralCold
    ? (targetRoleId ?? LEAD_ROLE_ID)
    : (resolvePersistentRoleId(repo.database, sessionId, targetAgentId, targetRoleId) ??
      LEAD_ROLE_ID)
  const rawTargetContext = isEphemeralCold
    ? undefined
    : repo.database
        .select({
          state: nativeAgentContexts.state,
          nativeSessionId: nativeAgentContexts.nativeSessionId,
          bindingGeneration: nativeAgentContexts.bindingGeneration,
          rebuiltThroughSequence: nativeAgentContexts.rebuiltThroughSequence,
          forkThroughSequence: nativeAgentContexts.forkThroughSequence,
        })
        .from(nativeAgentContexts)
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, resolvedRoleId),
          ),
        )
        .get()
  const isMissingTargetContext = rawTargetContext?.state === 'missing'
  const targetContext = isMissingTargetContext ? undefined : rawTargetContext
  const forkOperation = isEphemeralCold
    ? undefined
    : repo.database
        .select({
          id: sessionForkOperations.id,
          sourceSequence: sessionForkOperations.sourceSequence,
        })
        .from(sessionForkOperations)
        .where(eq(sessionForkOperations.sessionId, sessionId))
        .get()
  const targetForkIntent =
    !isEphemeralCold && forkOperation
      ? repo.database
          .select({
            state: nativeForkIntents.state,
            nativeSessionId: nativeForkIntents.nativeSessionId,
          })
          .from(nativeForkIntents)
          .where(
            and(
              eq(nativeForkIntents.operationId, forkOperation.id),
              eq(nativeForkIntents.agentId, targetAgentId),
            ),
          )
          .get()
      : undefined
  const targetForkedNativeSessionId =
    !isEphemeralCold &&
    targetForkIntent?.state === 'ready' &&
    targetForkIntent.nativeSessionId &&
    targetContext?.nativeSessionId === targetForkIntent.nativeSessionId
      ? targetForkIntent.nativeSessionId
      : undefined
  const rebuiltThrough = targetContext?.rebuiltThroughSequence ?? -1
  const forkThrough = targetForkedNativeSessionId ? (targetContext?.forkThroughSequence ?? -1) : -1
  const staleGenerationUncovered = (runTable: SQLWrapper) =>
    isMissingTargetContext
      ? sql`1`
      : targetContext
        ? sql`(${runTable}.binding_generation <> ${targetContext.bindingGeneration} AND ${conversationMessages.sequence} > ${rebuiltThrough})`
        : sql`0`
  const inheritedSameAgentRunUncovered = (runTable: SQLWrapper) =>
    targetForkedNativeSessionId && targetContext
      ? sql`(${runTable}.fork_source_run_id IS NOT NULL
            AND NOT (${runTable}.native_session_id = ${targetForkedNativeSessionId}
              AND ${runTable}.binding_generation = ${targetContext.bindingGeneration})
            AND ${conversationMessages.sequence} > ${rebuiltThrough})`
      : forkOperation
        ? sql`(${runTable}.fork_source_run_id IS NOT NULL AND ${conversationMessages.sequence} > ${rebuiltThrough})`
        : sql`0`
  const rows = repo.database
    .select({
      id: conversationMessages.id,
      runId: conversationMessages.runId,
      sourceMessageId: conversationMessages.sourceMessageId,
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      contentBytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
      attachmentBytes: sql<number>`coalesce(length(CAST(${conversationMessages.terminalAttachmentsJson} AS BLOB)), 0)`,
      contentRevision: conversationMessages.contentRevision,
      handledBy: sql<RuntimeAgentId>`coalesce(${agentRuns.agentId}, ${conversationMessages.agentId})`,
    })
    .from(conversationMessages)
    .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.isVisible, true),
        ...(excludeMessageId ? [ne(conversationMessages.id, excludeMessageId)] : []),
        ...(workflow ? [sql`NOT ${askOnlySource(repo, conversationMessages)}`] : []),
        gt(conversationMessages.sequence, afterSequence),
        lte(conversationMessages.sequence, throughSequence),
        or(
          and(
            eq(conversationMessages.role, 'user'),
            isNotNull(agentRuns.id),
            isEphemeralCold
              ? sql`EXISTS (
                SELECT 1 FROM agent_runs AS accepted
                WHERE (accepted.user_message_id = ${conversationMessages.id}
                  OR accepted.id = ${conversationMessages.runId})
                  AND accepted.native_turn_id IS NOT NULL
                  AND (accepted.failure_kind IS NULL OR accepted.failure_kind NOT IN ('context_limit', 'unknown_delivery'))
              )`
              : sql`EXISTS (
                SELECT 1 FROM agent_runs AS accepted
                WHERE (accepted.user_message_id = ${conversationMessages.id}
                  OR accepted.id = ${conversationMessages.runId})
                  AND (accepted.role_id <> ${resolvedRoleId}
                    OR accepted.agent_id <> ${targetAgentId}
                    OR accepted.role_persistence = 'ephemeral_cold'
                    OR ${staleGenerationUncovered(sql`accepted`)}
                    OR ${inheritedSameAgentRunUncovered(sql`accepted`)})
                  AND accepted.native_turn_id IS NOT NULL
                  AND (accepted.failure_kind IS NULL OR accepted.failure_kind NOT IN ('context_limit', 'unknown_delivery'))
              )`,
          ),
          and(
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            resolvedRoleId === LEAD_ROLE_ID && !isEphemeralCold
              ? excludeDeliveredReports(sessionId, targetAgentId, resumeParentRunId, targetContext)
              : undefined,
            ...(isEphemeralCold
              ? []
              : [
                  or(
                    ne(agentRuns.roleId, resolvedRoleId),
                    ne(agentRuns.agentId, targetAgentId),
                    eq(agentRuns.rolePersistence, 'ephemeral_cold'),
                    staleGenerationUncovered(agentRuns),
                    inheritedSameAgentRunUncovered(agentRuns),
                  ),
                ]),
            isNotNull(agentRuns.nativeTurnId),
            or(
              sql`${agentRuns.failureKind} IS NULL`,
              sql`${agentRuns.failureKind} NOT IN ('context_limit', 'unknown_delivery')`,
            ),
          ),
          and(
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            isNull(conversationMessages.runId),
            isNotNull(conversationMessages.sourceMessageId),
            ...(isEphemeralCold
              ? []
              : [
                  or(
                    isNull(conversationMessages.roleId),
                    ne(conversationMessages.roleId, resolvedRoleId),
                    ne(conversationMessages.agentId, targetAgentId),
                    isMissingTargetContext ||
                      (targetContext !== undefined && targetContext.nativeSessionId === null)
                      ? sql`1`
                      : sql`0`,
                    forkOperation
                      ? and(
                          lte(conversationMessages.sequence, forkOperation.sourceSequence),
                          gt(conversationMessages.sequence, Math.max(rebuiltThrough, forkThrough)),
                        )
                      : sql`0`,
                  ),
                ]),
          ),
        ),
      ),
    )
    .orderBy(asc(conversationMessages.sequence))
    .limit(HANDOFF_PAGE_ITEMS + 1)
    .all()
  // A required visible report with a missing immutable carrier is unavailable,
  // not an optional context row that may silently disappear from the page.
  for (const row of rows)
    if (isConversationBackgroundReport(row)) backgroundReportDocument(repo, sessionId, row.id)
  return rows
}

export function readHandoffPage(
  repo: ConversationRepositoryHost,
  sessionId: string,
  targetAgentId: RuntimeAgentId,
  afterSequence: number,
  throughSequence: number,
  targetRoleId?: string,
  targetRolePersistence: RolePersistence = 'persistent',
): { messages: HandoffBundle[]; nextSequence?: number } {
  const rows = handoffRows(
    repo,
    sessionId,
    targetAgentId,
    afterSequence,
    throughSequence,
    undefined,
    false,
    targetRoleId,
    targetRolePersistence,
  )
  const admitted = admitHandoffRows(repo, rows.slice(0, HANDOFF_PAGE_ITEMS))
  const hydrated = hydrateHandoffRows(repo, admitted)
  const messages: HandoffBundle[] = []
  let bytes = 0
  for (const message of hydrated) {
    const nextBytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
    if (nextBytes > HANDOFF_PAGE_BYTES)
      throw new HandoffTooLargeError('A required Message exceeds Pact’s safe page size.')
    if (bytes + nextBytes > HANDOFF_PAGE_BYTES) break
    messages.push(message)
    bytes += nextBytes
  }
  return {
    messages,
    ...(messages.length > 0 &&
    (messages.length < hydrated.length ||
      admitted.length < Math.min(rows.length, HANDOFF_PAGE_ITEMS) ||
      rows.length > HANDOFF_PAGE_ITEMS)
      ? { nextSequence: messages.at(-1)!.sequence }
      : {}),
  }
}

/** Internal complete sources: metadata pages stay small; oversized text is read in byte parts.
 * The caller consumes only one fixed <=8 MiB context, never a public oversized page. */
export async function* readHandoffSources(
  repo: ConversationRepositoryHost,
  sessionId: string,
  targetAgentId: RuntimeAgentId,
  afterSequence: number,
  throughSequence: number,
  signal: AbortSignal,
  excludeMessageId?: string,
  workflow = false,
  targetRoleId?: string,
  targetRolePersistence: RolePersistence = 'persistent',
  resumeParentRunId?: string,
): AsyncIterable<HandoffBundle> {
  const deadline = Date.now() + HANDOFF_READ_DEADLINE_MS
  if (targetRolePersistence === 'ephemeral_cold' && !workflow) {
    yield* readEphemeralColdTailSources(
      repo,
      sessionId,
      afterSequence,
      throughSequence,
      signal,
      deadline,
      excludeMessageId,
      {
        hydrateRow: readHandoffSource,
        checkBackgroundReport: backgroundReportDocument,
      },
    )
    return
  }
  let cursor = afterSequence,
    totalBytes = 0
  while (cursor < throughSequence) {
    if (signal.aborted || Date.now() >= deadline)
      throw new HandoffSourceUnavailableError('Reading the Agent context timed out.')
    const rows = handoffRows(
      repo,
      sessionId,
      targetAgentId,
      cursor,
      throughSequence,
      excludeMessageId,
      workflow,
      targetRoleId,
      targetRolePersistence,
      resumeParentRunId,
    )
    if (!rows.length) return
    const pageRows = rows.slice(0, HANDOFF_PAGE_ITEMS)
    const resumableHints =
      targetRoleId === LEAD_ROLE_ID
        ? findResumableDirectReadOnlyRunsForMessages(
            repo.database,
            pageRows.filter((r) => r.role === 'assistant').map((r) => r.id),
          )
        : undefined
    for (const row of pageRows) {
      if (!workflowSourceHandoff(repo, row))
        admitHandoffRows(repo, [row], HANDOFF_SAFETY_BYTES - totalBytes)
      // oxlint-disable-next-line no-await-in-loop -- Each complete source is assembled from bounded SQLite byte parts.
      const message = await readHandoffSource(repo, row, signal, deadline, true, resumableHints)
      totalBytes += Buffer.byteLength(JSON.stringify(message), 'utf8')
      if (totalBytes > HANDOFF_SAFETY_BYTES)
        throw new HandoffTooLargeError('The Agent context exceeds its working budget.')
      yield message
      cursor = row.sequence
    }
    if (rows.length <= HANDOFF_PAGE_ITEMS) return
    // oxlint-disable-next-line no-await-in-loop -- Preserve a control-plane turn between metadata pages, including all-small-body history.
    await yieldImmediate(undefined, { signal })
  }
}

async function readHandoffSource(
  repo: ConversationRepositoryHost,
  row: HandoffRow,
  signal: AbortSignal,
  deadline: number,
  withReports: boolean | 'native_workflow_v1' = true,
  resumableHints?: ReadonlyMap<string, { readonly roleSlug: string; readonly runId: string }>,
): Promise<HandoffBundle> {
  const quoted = withReports !== false ? workflowSourceHandoff(repo, row) : undefined
  if (quoted) return quoted
  if (row.contentBytes > BODY_INTERNAL_READ_BYTES)
    throw new HandoffTooLargeError('A required Message exceeds the context working budget.')
  if (row.contentBytes <= 128 * 1024) {
    if (signal.aborted || Date.now() >= deadline)
      throw new HandoffSourceUnavailableError('Reading the Agent context timed out.')
    return hydrateHandoffRows(repo, [row], undefined, Boolean(withReports), resumableHints)[0]!
  }
  const parts: string[] = []
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let offset = 0
  while (offset < row.contentBytes) {
    if (signal.aborted || Date.now() >= deadline)
      throw new HandoffSourceUnavailableError('Reading the Agent context timed out.')
    const part = repo.database
      .select({
        revision: conversationMessages.contentRevision,
        bytes: sql<Buffer>`substr(CAST(${conversationMessages.content} AS BLOB), ${offset + 1}, 8192)`,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.id, row.id),
          eq(conversationMessages.contentRevision, row.contentRevision),
        ),
      )
      .get()
    if (
      !part ||
      !part.bytes.length ||
      part.bytes.length > 8192 ||
      parts.length >= Math.ceil(BODY_INTERNAL_READ_BYTES / 8192)
    )
      throw new HandoffSourceUnavailableError('A required Message changed while reading.')
    offset += part.bytes.length
    if (offset > row.contentBytes)
      throw new HandoffSourceUnavailableError('A required Message changed while reading.')
    parts.push(decoder.decode(part.bytes, { stream: true }))
    // oxlint-disable-next-line no-await-in-loop -- Yield the Utility between finite physical body reads.
    await yieldImmediate(undefined, { signal })
  }
  const suffix = decoder.decode()
  const body = parts.join('') + suffix
  if (
    Buffer.byteLength(body, 'utf8') !== row.contentBytes ||
    signal.aborted ||
    Date.now() >= deadline
  )
    throw new HandoffSourceUnavailableError('A required Message could not be read completely.')
  return hydrateHandoffRows(
    repo,
    [row],
    new Map([[row.id, body]]),
    Boolean(withReports),
    resumableHints,
  )[0]!
}

export async function readCollaborationSource(
  repo: ConversationRepositoryHost,
  sessionId: string,
  messageId: string,
  signal: AbortSignal,
): Promise<HandoffBundle> {
  const row = repo.database
    .select({
      id: conversationMessages.id,
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      contentBytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
      attachmentBytes: sql<number>`coalesce(length(CAST(${conversationMessages.terminalAttachmentsJson} AS BLOB)), 0)`,
      contentRevision: conversationMessages.contentRevision,
      handledBy: agentRuns.agentId,
    })
    .from(conversationMessages)
    .innerJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
    .where(
      and(
        eq(conversationMessages.id, messageId),
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.role, 'user'),
        eq(conversationMessages.isVisible, true),
        sql`NOT EXISTS (SELECT 1 FROM ${conversationInputBatches} WHERE ${conversationInputBatches.sessionId} = ${sessionId} AND ${conversationInputBatches.messageId} = ${messageId} AND ${conversationInputBatches.bodyState} = 'withdrawn')`,
      ),
    )
    .get()
  if (!row) throw new HandoffSourceUnavailableError('The original task input is unavailable.')
  return readHandoffSource(repo, row, signal, Date.now() + HANDOFF_READ_DEADLINE_MS)
}

export function inputBatchForMessage(
  repo: ConversationRepositoryHost,
  sessionId: string,
  messageId: string,
): CollaborationInputBatchReference | undefined {
  const row = repo.database
    .select()
    .from(conversationInputBatches)
    .where(
      and(
        eq(conversationInputBatches.sessionId, sessionId),
        eq(conversationInputBatches.messageId, messageId),
      ),
    )
    .get()
  return row
    ? { id: row.id, revision: row.commentsRevision, memberCount: row.memberCount }
    : undefined
}

export function inputBatchForRun(
  repo: ConversationRepositoryHost,
  runId: string,
): CollaborationInputBatchReference | undefined {
  const run = repo.findRun(runId)
  return run ? inputBatchForMessage(repo, run.sessionId, run.userMessageId) : undefined
}

function inputBatchReference(
  repo: ConversationRepositoryHost,
  row: typeof conversationInputBatches.$inferSelect,
): InputBatchReference {
  return {
    id: row.id,
    sessionId: row.sessionId,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    sequence: row.sequence,
    memberCount: row.memberCount,
    commentsRevision: row.commentsRevision,
    revision: row.commentsRevision,
  }
}

export function freezeInputBatch(
  repo: ConversationRepositoryHost,
  input: {
    sessionId: string
    clientMessageId: string
    commentsRevision: number
    actor: RuntimeAgentId
    taskId?: string
    runId?: string
    messageId?: string
    inputId?: string
    pendingReceiptId?: string
    preserveDraftComments?: boolean
    userInformation?: UserInformationDeclaration
    batchId?: string
    check?: () => void
  },
): InputBatchReference {
  const existing = repo.database
    .select()
    .from(conversationInputBatches)
    .where(
      and(
        eq(conversationInputBatches.sessionId, input.sessionId),
        eq(conversationInputBatches.clientMessageId, input.clientMessageId),
      ),
    )
    .get()
  if (existing) {
    if (
      input.pendingReceiptId &&
      !existing.taskId &&
      input.taskId &&
      !existing.runId &&
      !existing.messageId
    ) {
      const ownerTask = repo.database
        .select()
        .from(collaborationTasks)
        .where(eq(collaborationTasks.id, input.taskId))
        .get()
      if (!ownerTask)
        throw new RunOperationConflictError('The queued workflow task is unavailable.')
      existing.taskId = input.taskId
      existing.sequence = ownerTask.inputSequence + 1
      repo.database
        .update(conversationInputBatches)
        .set({ taskId: existing.taskId, sequence: existing.sequence })
        .where(eq(conversationInputBatches.id, existing.id))
        .run()
      repo.database
        .update(collaborationTasks)
        .set({ inputSequence: existing.sequence })
        .where(eq(collaborationTasks.id, input.taskId))
        .run()
      repo.database
        .update(collaborationInputs)
        .set({ taskId: input.taskId })
        .where(eq(collaborationInputs.id, input.pendingReceiptId))
        .run()
    }
    if (
      existing.dispatchState === 'cancelled' ||
      existing.dispatchState === 'superseded' ||
      existing.actor !== input.actor ||
      existing.taskId !== (input.taskId ?? null) ||
      existing.id !== (input.batchId ?? input.clientMessageId)
    )
      throw new RunOperationConflictError(
        'This input Batch nonce belongs to another authorization.',
      )
    if (input.runId && !existing.runId)
      repo.database
        .update(conversationInputBatches)
        .set({ runId: input.runId, messageId: input.messageId ?? null })
        .where(eq(conversationInputBatches.id, existing.id))
        .run()
    if (input.userInformation)
      repo.freezeUserInformation(existing.id, input.userInformation, input.runId)
    else if (existing.userInformationDocumentJson)
      throw new RunOperationConflictError('The original user declaration must be retained.')
    return inputBatchReference(repo, existing)
  }
  const condition = and(
    eq(anchoredComments.sessionId, input.sessionId),
    input.preserveDraftComments
      ? sql`0`
      : input.pendingReceiptId
        ? eq(anchoredComments.pendingReceiptId, input.pendingReceiptId)
        : and(
            isNull(anchoredComments.sentWithMessageId),
            isNull(anchoredComments.pendingReceiptId),
          ),
  )
  const count = repo.database
    .select({ value: sql<number>`count(*)` })
    .from(anchoredComments)
    .where(condition)
    .get()!.value
  const task = input.taskId
    ? repo.database
        .select()
        .from(collaborationTasks)
        .where(eq(collaborationTasks.id, input.taskId))
        .get()
    : undefined
  if (input.taskId && !task)
    throw new RunOperationConflictError('The input Batch task is unavailable.')
  const sequence = task ? task.inputSequence + 1 : 0
  const batchId = input.batchId ?? input.clientMessageId
  const now = new Date().toISOString()
  repo.database
    .insert(conversationInputBatches)
    .values({
      id: batchId,
      sessionId: input.sessionId,
      taskId: input.taskId ?? null,
      sequence,
      clientMessageId: input.clientMessageId,
      actor: input.actor,
      commentsRevision: input.commentsRevision,
      runId: input.runId ?? null,
      messageId: input.messageId ?? null,
      inputId: input.inputId ?? null,
      memberCount: count,
      createdAt: now,
    })
    .run()
  let position = -1
  let ordinal = 0
  for (;;) {
    input.check?.()
    const rows = repo.database
      .select()
      .from(anchoredComments)
      .where(and(condition, gt(anchoredComments.position, position)))
      .orderBy(asc(anchoredComments.position))
      .limit(COLLABORATION_INDEX_ITEMS)
      .all()
    if (!rows.length) break
    for (const row of rows) {
      input.check?.()
      storedCommentAnchor(JSON.parse(row.anchorJson))
      repo.database
        .insert(conversationInputBatchMembers)
        .values({
          batchId,
          memberId: row.id,
          ordinal: ordinal++,
          commentId: row.id,
          commentRevision: row.draftRevision,
          anchorJson: row.anchorJson,
          bodySha256: createHash('sha256').update(row.body).digest('hex'),
          updatedAt: now,
        })
        .run()
    }
    position = rows.at(-1)!.position
  }
  if (ordinal !== count)
    throw new RunOperationConflictError('Comment drafts changed while freezing the Batch.')
  if (task)
    repo.database
      .update(collaborationTasks)
      .set({ inputSequence: sequence })
      .where(eq(collaborationTasks.id, task.id))
      .run()
  if (input.userInformation) repo.freezeUserInformation(batchId, input.userInformation, input.runId)
  return {
    id: batchId,
    sessionId: input.sessionId,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    sequence,
    memberCount: count,
    commentsRevision: input.commentsRevision,
    revision: input.commentsRevision,
  }
}

/** One immutable current-user source, bound to the same Batch before and after Run admission. */
export function userInformation(
  repo: ConversationRepositoryHost,
  batch: typeof conversationInputBatches.$inferSelect,
):
  | { document: CollaborationDocument; declaration: UserInformationDeclaration; text: string }
  | undefined {
  if (!batch.userInformationDocumentJson) return undefined
  const document = collaborationDocumentSchema.parse(JSON.parse(batch.userInformationDocumentJson))
  const row = repo.database
    .select()
    .from(conversationBodyInputs)
    .where(
      and(
        eq(conversationBodyInputs.id, document.id),
        eq(conversationBodyInputs.sessionId, batch.sessionId),
      ),
    )
    .get()
  if (
    !row?.sealed ||
    row.hash !== document.sha256 ||
    row.bytes !== document.bytes ||
    row.chars !== document.chars ||
    (row.sourceRunId
      ? row.purpose !== 'collaboration' || row.sourceRunId !== batch.runId
      : row.purpose !== 'answer' ||
        row.pendingReceiptId !== batch.clientMessageId ||
        row.ownerKey !== `user-information:${batch.id}`)
  )
    throw new RunOperationConflictError('The declared user information source changed.')
  const text = repo.readBody(row, true).text
  const declaration = userInformationDeclarationSchema.parse(JSON.parse(text))
  return { document, declaration, text }
}

export function freezeUserInformation(
  repo: ConversationRepositoryHost,
  batchId: string,
  declaration: UserInformationDeclaration,
  runId?: string,
): void {
  const batch = repo.database
    .select()
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.id, batchId))
    .get()!
  const existing = userInformation(repo, batch)
  const parsed = userInformationDeclarationSchema.parse(declaration)
  if (existing) {
    if (!isDeepStrictEqual(existing.declaration, parsed))
      throw new RunOperationConflictError('This Batch already has a different user declaration.')
    if (runId)
      repo.database
        .update(conversationBodyInputs)
        .set({ purpose: 'collaboration', sourceRunId: runId, pendingReceiptId: null })
        .where(eq(conversationBodyInputs.id, existing.document.id))
        .run()
    return
  }
  const text = JSON.stringify(parsed)
  let document: CollaborationDocument
  if (runId) document = repo.saveCollaborationDocument(runId, text)
  else {
    const id = randomUUID()
    const ownerKey = `user-information:${batchId}`
    const now = new Date().toISOString()
    repo.database
      .insert(conversationBodyInputs)
      .values({
        id,
        sessionId: batch.sessionId,
        clientMessageId: parsed.id,
        ownerKey,
        purpose: 'answer',
        pendingReceiptId: batch.clientMessageId,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    const row = repo.bodyInput(id, batch.sessionId, ownerKey)
    repo.appendBodyPart(row, 0, text)
    repo.sealBody(repo.bodyInput(id, batch.sessionId, ownerKey))
    const sealed = repo.bodyInput(id, batch.sessionId, ownerKey)
    document = { id, sha256: sealed.hash!, bytes: sealed.bytes, chars: sealed.chars }
  }
  repo.database
    .update(conversationInputBatches)
    .set({ userInformationDocumentJson: JSON.stringify(document) })
    .where(eq(conversationInputBatches.id, batchId))
    .run()
}

export function freezeCollaborationAuthorization(
  repo: ConversationRepositoryHost,
  task: CollaborationTask,
  runId: string,
  batch: InputBatchReference,
  userAuthority?: CollaborationTurnAuthorization['userAuthority'],
  previousTask?: CollaborationTask,
  targetedRepair?: {
    repairReviewRunId?: string
    selectedFindingIds?: string[]
    targetedRepairRef?: CollaborationDocument
  },
): void {
  const row = repo.database
    .select()
    .from(collaborationTasks)
    .where(eq(collaborationTasks.id, task.id))
    .get()
  if (!row) throw new RunOperationConflictError('The workflow task is unavailable.')
  task = { ...task, runId, inputSequence: row.inputSequence }
  if (task.stage === 'plan' && task.planRevision && !task.planRevision.startedRunId)
    task.planRevision = { ...task.planRevision, startedRunId: runId }
  const run = repo.findRun(runId)!
  if (task.taskMessageId === run.userMessageId && !task.taskDocument) {
    const source = repo.database
      .select({ body: conversationInputBatches.bodyDocumentJson })
      .from(conversationInputBatches)
      .where(eq(conversationInputBatches.id, batch.id))
      .get()
    if (source?.body) task.taskDocument = collaborationDocumentSchema.parse(JSON.parse(source.body))
  }
  if (task.stage === 'code_review') {
    const delegatedChanges = task.codeRunId
      ? delegatedRootChangeEvidence(repo, task.sessionId, task.codeRunId)
      : []
    const scope = {
      task: task.taskDocument,
      implementationRunId: task.codeRunId ?? null,
      changes: task.codeRunId ? runChangeEvidence(repo, task.sessionId, task.codeRunId) : null,
      ...(delegatedChanges.length > 1 ? { delegatedChanges } : {}),
      requestMessageId: task.taskMessageId,
    }
    task.reviewScopeRef = repo.saveCollaborationDocument(runId, JSON.stringify(scope))
  }
  const received = ['reply', 'collaborate'].includes(task.stage)
    ? repo.receivedCollaborationInput(task.sessionId)
    : undefined
  const intent =
    received?.id === run.userMessageId
      ? storedReceivedMetadata(received.metadataJson).replyIntentBasis
      : undefined
  const askOnly = intent?.kind === 'ask_only'
  const checkpointed =
    intent?.kind === 'ask_only' ||
    intent?.kind === 'explanation_only' ||
    Boolean(intent?.askBinding)
  const binding = checkpointed
    ? repo.nativeContext(task.sessionId, task.actor, run.roleId ?? LEAD_ROLE_ID)
    : undefined
  const checkpointProven = Boolean(
    intent?.askBinding &&
    binding?.nativeSessionId === intent.askBinding.nativeSessionId &&
    binding.bindingGeneration === intent.askBinding.generation &&
    collaborationInputProcessing(task).pending?.inputId === intent.inputId &&
    (!askOnly ||
      (batch.memberCount === 0 &&
        (intent.askCheckpoint
          ? repo.database
              .select({ taskId: conversationInputBatches.taskId })
              .from(conversationInputBatches)
              .where(eq(conversationInputBatches.id, batch.id))
              .get()?.taskId === null
          : collaborationPlanAccepted({
              ...task,
              inputProcessing: {
                ...collaborationInputProcessing(task),
                pending: undefined,
              },
            })))),
  )
  const replyIntentBasis =
    intent &&
    task.revision === intent.taskRevision + 2 &&
    task.inputSequence === intent.priorInputSequence + (askOnly ? 0 : 1) &&
    received?.actor === task.actor &&
    received.digest === intent.inputDigest &&
    isDeepStrictEqual(task.review, intent.review) &&
    isDeepStrictEqual(task.planReference, intent.planReference) &&
    (!checkpointed || checkpointProven)
      ? intent
      : undefined
  if (askOnly && !replyIntentBasis)
    throw new RunOperationConflictError(
      'The queued question no longer matches its task checkpoint.',
    )
  const effectiveRoleId = run.roleId ?? LEAD_ROLE_ID
  const decision = collaborationInputProcessing(task).decision
  const decisionAuthorization = decision && repo.collaborationTurnAuthorization(decision.runId)
  const planningDecision = Boolean(
    effectiveRoleId === LEAD_ROLE_ID &&
    decisionAuthorization &&
    decisionAuthorization.taskId === task.id &&
    decisionAuthorization.actor === task.actor &&
    collaborationPlanMode(task, decisionAuthorization),
  )
  const planningReply =
    !askOnly &&
    effectiveRoleId === LEAD_ROLE_ID &&
    (planningDecision || collaborationPlanMode(task))
  const planRevisionContextRef =
    previousTask && (task.stage !== 'reply' || planningReply)
      ? freezePlanRevisionSources(repo, runId, previousTask, task.stage)
      : undefined
  const authorization: CollaborationTurnAuthorization = {
    runId,
    taskId: task.id,
    taskRevision: task.revision,
    actor: task.actor,
    roleId: effectiveRoleId,
    stage: task.stage,
    ...(task.stage === 'reply'
      ? {
          replyMode: planningReply ? ('plan' as const) : ('read_only' as const),
        }
      : {}),
    inputSequence: task.inputSequence,
    ...(task.planReference ? { planReference: task.planReference } : {}),
    ...(task.reviewScopeRef ? { reviewScopeRef: task.reviewScopeRef } : {}),
    inputBatchRef: { id: batch.id, revision: batch.revision, memberCount: batch.memberCount },
    inputProcessing: collaborationInputProcessing(task),
    ...(replyIntentBasis ? { replyIntentBasis } : {}),
    ...(planRevisionContextRef ? { planRevisionContextRef } : {}),
    ...(targetedRepair?.repairReviewRunId
      ? { repairReviewRunId: targetedRepair.repairReviewRunId }
      : {}),
    ...(targetedRepair?.selectedFindingIds && targetedRepair.targetedRepairRef
      ? {
          selectedFindingIds: targetedRepair.selectedFindingIds,
          targetedRepairRef: targetedRepair.targetedRepairRef,
        }
      : {}),
    ...(userAuthority ? { userAuthority } : {}),
  }
  task.authorization = authorization
  const stored = repo.storedCollaboration(task)
  repo.database
    .insert(workflowTurns)
    .values({
      runId,
      taskId: task.id,
      stage: task.stage,
      actor: task.actor,
      inputSequence: task.inputSequence,
      taskRevision: task.revision,
      authorizationJson: JSON.stringify(authorization),
      stateJson: JSON.stringify(stored),
      reservation: isCollaborationOpenMode(task)
        ? null
        : task.stage === 'plan_review'
          ? !previousTask || task.discussionRounds > previousTask.discussionRounds
            ? 'discussionRounds'
            : null
          : task.stage === 'code_review'
            ? !previousTask || task.reviewCycles > previousTask.reviewCycles
              ? 'reviewCycles'
              : null
            : task.stage === 'repair' &&
                (!task.pendingWork || task.pendingWork.repairReservationReleased)
              ? 'repairAttempts'
              : null,
      createdAt: new Date().toISOString(),
    })
    .run()
  repo.saveCollaboration(task)
}

export function sealInputBatchSources(
  repo: ConversationRepositoryHost,
  batchId: string,
  runId: string,
): void {
  const batch = repo.database
    .select()
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.id, batchId))
    .get()!
  if (!batch.bodyDocumentJson && batch.messageId) {
    const content = repo.database
      .select({ text: conversationMessages.content })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, batch.messageId))
      .get()!.text
    repo.database
      .update(conversationInputBatches)
      .set({ bodyDocumentJson: JSON.stringify(repo.saveCollaborationDocument(runId, content)) })
      .where(eq(conversationInputBatches.id, batchId))
      .run()
  }
  let ordinal = -1
  for (;;) {
    const rows = repo.database
      .select({ member: conversationInputBatchMembers, body: anchoredComments.body })
      .from(conversationInputBatchMembers)
      .innerJoin(anchoredComments, eq(anchoredComments.id, conversationInputBatchMembers.commentId))
      .where(
        and(
          eq(conversationInputBatchMembers.batchId, batchId),
          gt(conversationInputBatchMembers.ordinal, ordinal),
        ),
      )
      .orderBy(asc(conversationInputBatchMembers.ordinal))
      .limit(COLLABORATION_INDEX_ITEMS)
      .all()
    if (!rows.length) break
    for (const row of rows)
      if (!row.member.bodyDocumentJson)
        repo.database
          .update(conversationInputBatchMembers)
          .set({
            bodyDocumentJson: JSON.stringify(repo.saveCollaborationDocument(runId, row.body)),
            anchorDocumentJson: JSON.stringify(
              repo.saveCollaborationDocument(runId, row.member.anchorJson),
            ),
          })
          .where(
            and(
              eq(conversationInputBatchMembers.batchId, batchId),
              eq(conversationInputBatchMembers.memberId, row.member.memberId),
            ),
          )
          .run()
    ordinal = rows.at(-1)!.member.ordinal
  }
}

export function latestSteerGrant(
  repo: ConversationRepositoryHost,
  runId: string,
): typeof conversationQueueOperations.$inferSelect | undefined {
  return repo.database
    .select()
    .from(conversationQueueOperations)
    .where(
      and(
        eq(conversationQueueOperations.targetRunId, runId),
        eq(conversationQueueOperations.kind, 'steer'),
        inArray(conversationQueueOperations.state, [
          'prepared',
          'possibly_sent',
          'accepted',
          'consumed',
          'unknown',
        ]),
      ),
    )
    .orderBy(desc(conversationQueueOperations.inputRevision))
    .limit(1)
    .get()
}

export function documentReference(
  repo: ConversationRepositoryHost,
  sessionId: string,
  id: string,
): CollaborationDocument {
  const body = repo.database
    .select()
    .from(conversationBodyInputs)
    .where(and(eq(conversationBodyInputs.id, id), eq(conversationBodyInputs.sessionId, sessionId)))
    .get()
  if (!body?.sealed || !body.hash || !body.sourceRunId)
    throw new RunOperationConflictError('The immutable workflow document is unavailable.')
  return { id: body.id, sha256: body.hash, bytes: body.bytes, chars: body.chars }
}

function backgroundReportDocument(
  repo: ConversationRepositoryHost,
  sessionId: string,
  messageId: string,
): CollaborationDocument {
  const body = repo.database
    .select({
      committed: conversationBodyInputs.committedMessageId,
      purpose: conversationBodyInputs.purpose,
    })
    .from(conversationBodyInputs)
    .where(
      and(
        eq(conversationBodyInputs.id, messageId),
        eq(conversationBodyInputs.sessionId, sessionId),
      ),
    )
    .get()
  if (body?.committed !== messageId || body.purpose !== 'answer')
    throw new HandoffSourceUnavailableError('The immutable background update is unavailable.')
  return documentReference(repo, sessionId, messageId)
}

export function messageDocument(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  messageId: string,
): CollaborationDocument | undefined {
  const row = repo.database
    .select({
      bytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
      content: sql<
        string | null
      >`CASE WHEN length(CAST(${conversationMessages.content} AS BLOB)) <= ${CONVERSATION_MARKDOWN_BYTES} THEN ${conversationMessages.content} ELSE NULL END`,
      state: conversationMessages.state,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, messageId),
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.runId, runId),
      ),
    )
    .get()
  if (!row || row.state !== 'complete') return undefined
  const body = repo.database
    .select({ id: conversationBodyInputs.id })
    .from(conversationBodyInputs)
    .where(
      and(
        eq(conversationBodyInputs.sessionId, sessionId),
        eq(conversationBodyInputs.committedMessageId, messageId),
        eq(conversationBodyInputs.sourceRunId, runId),
        eq(conversationBodyInputs.sealed, true),
      ),
    )
    .orderBy(desc(conversationBodyInputs.updatedAt), desc(conversationBodyInputs.createdAt))
    .limit(1)
    .get()
  if (body) return documentReference(repo, sessionId, body.id)
  if (row.content === null)
    throw new RunOperationConflictError(
      'The complete response has not been sealed into its source document.',
    )
  return repo.saveCollaborationDocument(runId, row.content)
}

function runChangeEvidence(repo: ConversationRepositoryHost, sessionId: string, runId: string) {
  return (
    repo.database
      .select({
        id: workspaceChangeSets.id,
        revision: workspaceChangeSets.revision,
        state: workspaceChangeSets.state,
        fileCount: workspaceChangeSets.fileCount,
        effectsUncertain: workspaceChangeSets.effectsUncertain,
      })
      .from(workspaceChangeSets)
      .where(
        and(eq(workspaceChangeSets.sessionId, sessionId), eq(workspaceChangeSets.runId, runId)),
      )
      .get() ?? null
  )
}

export function runHasRecordedCodeChanges(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
): boolean {
  const set = runChangeEvidence(repo, sessionId, runId)
  if (!set || set.state === 'undone') return false
  if (set.fileCount > 0) return true
  return Boolean(
    repo.database
      .select({ path: workspaceFileChanges.path })
      .from(workspaceFileChanges)
      .where(eq(workspaceFileChanges.changeSetId, set.id))
      .limit(1)
      .get(),
  )
}

function isVisibleBatchAndMessage(
  repo: ConversationRepositoryHost,
  batch: { readonly bodyState: string; readonly messageId: string | null },
): boolean {
  if (batch.bodyState === 'withdrawn') return false
  if (batch.messageId === null) return true
  return Boolean(
    repo.database
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(eq(conversationMessages.id, batch.messageId), eq(conversationMessages.isVisible, true)),
      )
      .get(),
  )
}

export function quotedSource(
  repo: ConversationRepositoryHost,
  sessionId: string,
  messageId: string,
): {
  sourceMessageId: string
  sourceRevision: number
  batchId: string | null
  documentsJson: string
} {
  const message = repo.database
    .select({
      id: conversationMessages.id,
      runId: conversationMessages.runId,
      role: conversationMessages.role,
      sourceMessageId: conversationMessages.sourceMessageId,
      contentRevision: conversationMessages.contentRevision,
      state: conversationMessages.state,
      terminalAttachmentsJson: conversationMessages.terminalAttachmentsJson,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, messageId),
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.isVisible, true),
      ),
    )
    .get()
  if (message && isConversationBackgroundReport(message))
    return {
      sourceMessageId: messageId,
      sourceRevision: message.contentRevision,
      batchId: null,
      documentsJson: JSON.stringify(
        message.state === 'incomplete'
          ? []
          : [{ key: 'message', source: backgroundReportDocument(repo, sessionId, messageId) }],
      ),
    }
  if (!message?.runId)
    throw new HandoffSourceUnavailableError('The frozen quoted Message is unavailable.')
  const batchRow = repo.database
    .select()
    .from(conversationInputBatches)
    .where(
      and(
        eq(conversationInputBatches.sessionId, sessionId),
        eq(conversationInputBatches.messageId, messageId),
      ),
    )
    .get()
  if (batchRow && !isVisibleBatchAndMessage(repo, batchRow)) {
    throw new HandoffSourceUnavailableError('The frozen quoted Message is unavailable.')
  }
  const documents: Array<{ key: string; source: CollaborationDocument }> = []
  const inputBody = message.role === 'user' && batchRow ? batchRow.bodyDocumentJson : undefined
  // User inputs are sealed by their Batch; response documents belong to assistant Messages.
  const body = inputBody
    ? collaborationDocumentSchema.parse(JSON.parse(inputBody))
    : messageDocument(repo, sessionId, message.runId, messageId)
  if (body) {
    repo.collaborationDocumentRow(sessionId, body)
    documents.push({ key: 'message', source: body })
  }
  if (message.role === 'user' && batchRow) {
    const declared = repo.userInformation(batchRow)
    if (declared) {
      repo.collaborationDocumentRow(sessionId, declared.document)
      documents.push({ key: 'user_information', source: declared.document })
    }
  } else if (message.role === 'user' && !batchRow) {
    const legacyCommentLimit = HANDOFF_PAGE_ITEMS * MAX_COMMENTS_PER_MESSAGE
    const legacyRows = repo.database
      .select()
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, sessionId),
          eq(anchoredComments.sentWithMessageId, messageId),
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .limit(legacyCommentLimit + 1)
      .all()
    if (legacyRows.length > legacyCommentLimit) {
      throw new HandoffTooLargeError('Too many saved Comments to send safely.')
    }
    if (legacyRows.length > 0) {
      const serialized = JSON.stringify(
        legacyRows.map((row) => {
          const comment = toComment(row)
          return { id: comment.id, body: comment.body, anchor: comment.anchor }
        }),
      )
      if (Buffer.byteLength(serialized, 'utf8') > HANDOFF_SAFETY_BYTES) {
        throw new HandoffTooLargeError('The legacy Comments exceed the context working budget.')
      }
      const commentsDoc = repo.saveCollaborationDocument(message.runId, serialized)
      repo.collaborationDocumentRow(sessionId, commentsDoc)
      documents.push({ key: 'comments', source: commentsDoc })
    }
  }
  if (
    message.role === 'user' &&
    message.terminalAttachmentsJson &&
    toTerminalAttachments(message).terminalAttachments?.length
  ) {
    const terminalDoc = repo.saveCollaborationDocument(
      message.runId,
      message.terminalAttachmentsJson,
    )
    repo.collaborationDocumentRow(sessionId, terminalDoc)
    documents.push({ key: 'terminal_attachments', source: terminalDoc })
  }
  const turn = repo.database
    .select()
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, message.runId))
    .get()
  if (message.role === 'assistant' && turn?.applied) {
    const task = repo.decodedCollaboration(turn.stateJson)
    if (task.planReference?.sourceRunId === message.runId)
      documents.push({ key: 'plan', source: task.planReference.document })
    if (turn.reportBodyId)
      documents.push({
        key: 'report',
        source: documentReference(repo, sessionId, turn.reportBodyId),
      })
  }
  return {
    sourceMessageId: messageId,
    sourceRevision: message.contentRevision,
    batchId: batchRow?.id ?? null,
    documentsJson: JSON.stringify(documents),
  }
}

export function freezeRunSources(
  repo: ConversationRepositoryHost,
  runId: string,
  refs: ReadonlyArray<HandoffSourceRef>,
  workflow: boolean,
): void {
  const run = repo.findRun(runId)!
  for (const ref of refs) {
    if (
      workflow &&
      repo.database
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(and(eq(conversationMessages.id, ref.id), askOnlySource(repo, conversationMessages)))
        .get()
    )
      throw new HandoffSourceUnavailableError(
        'A question is outside the automatic workflow handoff.',
      )
    const source = quotedSource(repo, run.sessionId, ref.id)
    if (source.sourceRevision !== ref.revision)
      throw new HandoffSourceUnavailableError('The quoted source changed before Run authorization.')
    repo.database
      .insert(conversationRunSourceRefs)
      .values({ runId, ...source })
      .onConflictDoNothing()
      .run()
  }
  if (run.rolePersistence === 'ephemeral_cold') return
  const runRoleId = run.roleId ?? LEAD_ROLE_ID
  const context = repo.nativeContext(run.sessionId, run.agentId, runRoleId)
  if (!context?.nativeSessionId || context.bindingGeneration !== (run.bindingGeneration ?? 1))
    return
  repo.database
    .run(sql`INSERT OR IGNORE INTO conversation_run_source_refs(run_id,source_message_id,source_revision,batch_id,documents_json)
      SELECT ${runId},s.source_message_id,s.source_revision,s.batch_id,s.documents_json FROM conversation_rebuild_source_refs s
      JOIN native_rebuild_operations n ON n.id=s.operation_id
      JOIN conversation_messages m ON m.id=s.source_message_id AND m.session_id=n.session_id
      WHERE n.session_id=${run.sessionId}
      AND n.role_id=${runRoleId}
      AND n.agent_id=${run.agentId} AND n.old_generation+1=${run.bindingGeneration ?? 1}
      AND n.provisional_native_session_id=${context.nativeSessionId} AND n.stage='completed'
      AND n.native_work_state='settled' AND n.source_hash IS NOT NULL AND n.source_chunks_json IS NOT NULL
      AND n.through_sequence=${context.rebuiltThroughSequence ?? -1} AND m.sequence<=n.through_sequence
      AND m.is_visible=1
      AND (s.batch_id IS NULL OR NOT EXISTS (SELECT 1 FROM conversation_input_batches cb WHERE cb.id=s.batch_id AND cb.body_state='withdrawn'))
      ${workflow ? sql`AND NOT ${askOnlySource(repo, { runId: sql`m.run_id`, sourceMessageId: sql`m.source_message_id`, sessionId: sql`m.session_id`, role: sql`m.role` })}` : sql``}
      AND ((n.agent_id='codex' AND n.initialization_witness_json IS NOT NULL
          AND json_extract(n.initialization_witness_json,'$.kind')='codex_rollout_v1'
          AND json_extract(n.initialization_witness_json,'$.nativeSessionId')=n.provisional_native_session_id)
        OR (n.agent_id='agy' AND n.initialization_witness_json IS NOT NULL
          AND json_extract(n.initialization_witness_json,'$.kind')='agy_rebuild_v1'
          AND json_extract(n.initialization_witness_json,'$.nativeSessionId')=n.provisional_native_session_id
          AND json_extract(n.initialization_witness_json,'$.sourceHash')=n.source_hash
          AND json_extract(n.initialization_witness_json,'$.stepCount')=2
          AND json_extract(n.initialization_witness_json,'$.coldLoadVerifiedAt') IS NOT NULL)
        OR (n.agent_id='claude' AND n.initialization_witness_json IS NULL))`)
}

export function hasRunSources(repo: ConversationRepositoryHost, runId: string): boolean {
  return Boolean(
    repo.database
      .select({ id: conversationRunSourceRefs.sourceMessageId })
      .from(conversationRunSourceRefs)
      .where(eq(conversationRunSourceRefs.runId, runId))
      .limit(1)
      .get(),
  )
}

const RUN_SOURCES_INDEX_ITEM_MAX_BYTES = COLLABORATION_INDEX_BYTES - 1984

type RunSourceSpeaker = 'user' | 'system' | 'assistant' | RuntimeAgentId

interface RunSourceIndexItem {
  messageId: string
  sequence: number
  speaker: RunSourceSpeaker
  revision: number
  documents: Array<{ key: string; source: CollaborationDocument }>
  inputBatchRef?: InputBatchReference
}

export interface RunSourcesIndexPage extends RunSourcesPage {
  items: RunSourceIndexItem[]
}

function resolveRunSourceSpeaker(
  role: 'user' | 'assistant' | 'system',
  handledBy: RuntimeAgentId | null,
): RunSourceSpeaker {
  if (role === 'user') return 'user'
  if (role === 'system') return 'system'
  return handledBy ?? 'assistant'
}

export function readRunSources(
  repo: ConversationRepositoryHost,
  runId: string,
  offset = 0,
  fitsTransport?: (page: RunSourcesIndexPage) => boolean,
  scope: 'direct' | 'current_turn' = 'direct',
): RunSourcesIndexPage {
  const run = repo.findRun(runId)
  if (!run || !Number.isSafeInteger(offset) || offset < 0)
    throw new RunOperationConflictError('The Run source cursor is unavailable.')
  // Only the active reader can discover prior same-root reports. Workflow
  // inheritance copies direct grants and never materializes dynamic access.
  const { rows, nextWindow } = readSourceRows(
    repo,
    runId,
    offset,
    COLLABORATION_INDEX_ITEMS + 1,
    scope === 'current_turn' && run.roleId === LEAD_ROLE_ID && !run.delegationId,
  )
  const candidates: RunSourceIndexItem[] = rows.slice(0, COLLABORATION_INDEX_ITEMS).map((row) =>
    Object.assign(
      {
        messageId: row.sourceMessageId,
        sequence: row.sequence,
        speaker: resolveRunSourceSpeaker(row.role, row.handledBy),
        revision: row.sourceRevision,
        documents: storedDocuments(row.documentsJson),
      },
      row.batchId
        ? {
            inputBatchRef: inputBatchReference(
              repo,
              repo.database
                .select()
                .from(conversationInputBatches)
                .where(eq(conversationInputBatches.id, row.batchId))
                .get()!,
            ),
          }
        : {},
    ),
  )
  const items: RunSourceIndexItem[] = []
  let bytes = 2
  for (const candidate of candidates) {
    const itemBytes = Buffer.byteLength(JSON.stringify(candidate)) + 1
    const proposed = [...items, candidate]
    if (
      bytes + itemBytes > RUN_SOURCES_INDEX_ITEM_MAX_BYTES ||
      (fitsTransport &&
        !fitsTransport({
          runId,
          items: proposed,
          offset,
          nextOffset: rows[proposed.length]?.cursor ?? nextWindow,
        }))
    ) {
      if (!items.length) throw new OversizedConversationEntityError()
      break
    }
    items.push(candidate)
    bytes += itemBytes
  }
  return {
    runId,
    items,
    offset,
    nextOffset: rows[items.length]?.cursor ?? nextWindow,
  }
}

function delegatedRootChangeEvidence(
  repo: ConversationRepositoryHost,
  sessionId: string,
  codeRunId: string,
): Array<{
  runId: string
  roleSlug: string | null
  changes: NonNullable<ReturnType<typeof runChangeEvidence>>
}> {
  const codeRun = repo.findRun(codeRunId)
  if (!codeRun) return []
  const delegatedRows = repo.database
    .select({
      specialistRunId: roleDelegations.specialistRunId,
      targetRoleSlug: roleDelegations.targetRoleSlug,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        eq(roleDelegations.rootUserMessageId, codeRun.userMessageId),
        eq(roleDelegations.status, 'completed'),
        isNotNull(roleDelegations.specialistRunId),
      ),
    )
    .orderBy(asc(roleDelegations.turnSequenceOrdinal), asc(roleDelegations.createdAt))
    .all()
  const results: Array<{
    runId: string
    roleSlug: string | null
    changes: NonNullable<ReturnType<typeof runChangeEvidence>>
  }> = []
  const seen = new Set<string>()
  for (const row of delegatedRows) {
    if (!row.specialistRunId || seen.has(row.specialistRunId)) continue
    seen.add(row.specialistRunId)
    const evidence = runChangeEvidence(repo, sessionId, row.specialistRunId)
    if (evidence && evidence.state !== 'undone') {
      results.push({ runId: row.specialistRunId, roleSlug: row.targetRoleSlug, changes: evidence })
    }
  }
  if (!seen.has(codeRunId)) {
    const primary = runChangeEvidence(repo, sessionId, codeRunId)
    if (primary && primary.state !== 'undone') {
      results.push({ runId: codeRunId, roleSlug: codeRun.roleSlug ?? null, changes: primary })
    }
  }
  return results
}

function resolveAuthorizedWorkflowAuth(
  repo: ConversationRepositoryHost,
  runId: string,
): CollaborationTurnAuthorization | undefined {
  const direct = repo.collaborationTurnAuthorization(runId)
  if (direct) return direct
  const run = repo.findRun(runId)
  if (!run?.delegationId) return undefined
  const delegationRow = repo.database
    .select({ parentRunId: roleDelegations.parentRunId })
    .from(roleDelegations)
    .where(eq(roleDelegations.id, run.delegationId))
    .get()
  if (!delegationRow) return undefined
  return repo.collaborationTurnAuthorization(delegationRow.parentRunId)
}

function frozenSourceDocuments(
  repo: ConversationRepositoryHost,
  runId: string,
  auth: CollaborationTurnAuthorization | undefined = resolveAuthorizedWorkflowAuth(repo, runId),
): CollaborationDocument[] {
  if (!auth) return []
  const frozen = repo.database
    .select({ state: workflowTurns.stateJson })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, auth.runId))
    .get()
  const task = frozen ? repo.decodedCollaboration(frozen.state) : undefined
  const refs = [
    auth.targetedRepairRef,
    auth.planRevisionContextRef,
    auth.planReference?.document,
    auth.reviewScopeRef,
    task?.taskDocument,
    task?.planReference?.document,
    task?.review?.document,
    task?.review?.planReference?.document,
    task?.review?.scopeRef,
  ]
  return refs.filter((ref): ref is CollaborationDocument => ref !== undefined)
}

export function sourceDocumentAuthorized(
  repo: ConversationRepositoryHost,
  runId: string,
  document: CollaborationDocument,
): boolean {
  const run = repo.findRun(runId)
  if (!run) return false
  let body: ReturnType<ConversationRepositoryHost['collaborationDocumentRow']>
  try {
    body = repo.collaborationDocumentRow(run.sessionId, document)
  } catch {
    return false
  }
  if (body.sourceRunId === runId) return true
  const auth = resolveAuthorizedWorkflowAuth(repo, runId)
  if (auth) {
    if (
      frozenSourceDocuments(repo, auth.runId, auth).some(
        (ref) => ref.id === document.id && ref.sha256 === document.sha256,
      )
    )
      return true
    if (
      repo.sourceQueries.earlierInputDocument().get({
        taskId: auth.taskId,
        inputSequence: auth.inputSequence,
        documentId: document.id,
      })
    )
      return true
  }
  return (
    Boolean(repo.sourceQueries.quotedDocument().get({ runId, documentId: document.id })) ||
    Boolean(
      body.sourceRunId &&
      run.roleId === LEAD_ROLE_ID &&
      !run.delegationId &&
      canReadPreviousReport(repo, runId, body.sourceRunId, document),
    )
  )
}

export function readWorkflowInputs(
  repo: ConversationRepositoryHost,
  runId: string,
  offset = 0,
  fitsTransport?: (page: WorkflowInputsPage) => boolean,
): WorkflowInputsPage {
  const auth = resolveAuthorizedWorkflowAuth(repo, runId)
  if (!auth || !Number.isSafeInteger(offset) || offset < 0)
    throw new RunOperationConflictError('The frozen workflow input scope is unavailable.')
  const rows = repo.database
    .select()
    .from(conversationInputBatches)
    .where(
      and(
        eq(conversationInputBatches.taskId, auth.taskId),
        lte(conversationInputBatches.sequence, auth.inputSequence),
        gt(conversationInputBatches.sequence, offset),
        ne(conversationInputBatches.bodyState, 'withdrawn'),
        sql`(${conversationInputBatches.messageId} IS NULL OR EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.id = ${conversationInputBatches.messageId} AND cm.is_visible = 1))`,
      ),
    )
    .orderBy(asc(conversationInputBatches.sequence))
    .limit(COLLABORATION_INDEX_ITEMS + 1)
    .all()
  const candidates = rows.slice(0, COLLABORATION_INDEX_ITEMS).map((row) =>
    Object.assign(
      {
        sequence: row.sequence,
        messageId: row.messageId,
        batch: { id: row.id, revision: row.commentsRevision, memberCount: row.memberCount },
      },
      row.bodyDocumentJson
        ? { body: collaborationDocumentSchema.parse(JSON.parse(row.bodyDocumentJson)) }
        : {},
    ),
  )
  const items: WorkflowInputsPage['items'] = []
  for (const candidate of candidates) {
    const proposed = [...items, candidate]
    if (
      Buffer.byteLength(JSON.stringify(proposed)) > COLLABORATION_INDEX_BYTES - 2048 ||
      (fitsTransport &&
        !fitsTransport({
          items: proposed,
          offset,
          nextOffset: rows.length > proposed.length ? candidate.sequence : null,
        }))
    ) {
      if (!items.length) throw new OversizedConversationEntityError()
      break
    }
    items.push(candidate)
  }
  return {
    items,
    offset,
    nextOffset: rows.length > items.length ? rows[items.length - 1]!.sequence : null,
  }
}

/** Bounded frozen member identities and immutable bodies, also available to ordinary Runs. */
export function readFrozenInputBatch(
  repo: ConversationRepositoryHost,
  runId: string,
  batchId: string,
  afterOrdinal = -1,
  fitsTransport?: (page: FrozenInputBatchPage) => boolean,
): FrozenInputBatchPage {
  const run = repo.findRun(runId)
  const batch = repo.database
    .select()
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.id, batchId))
    .get()
  const auth = resolveAuthorizedWorkflowAuth(repo, runId)
  const allowed =
    batch &&
    run &&
    batch.sessionId === run.sessionId &&
    isVisibleBatchAndMessage(repo, batch) &&
    (batch.runId === runId ||
      (auth?.taskId === batch.taskId && batch.sequence <= auth.inputSequence) ||
      runHasBatchHandoff(repo, runId, batchId))
  if (!allowed || !batch || !run)
    throw new RunOperationConflictError('The input Batch is outside this Run authorization.')
  if (!Number.isSafeInteger(afterOrdinal) || afterOrdinal < -1)
    throw new RunOperationConflictError('Invalid input Batch cursor.')
  const rows = repo.database
    .select({ member: conversationInputBatchMembers, comment: anchoredComments })
    .from(conversationInputBatchMembers)
    .innerJoin(anchoredComments, eq(anchoredComments.id, conversationInputBatchMembers.commentId))
    .where(
      and(
        eq(conversationInputBatchMembers.batchId, batchId),
        gt(conversationInputBatchMembers.ordinal, afterOrdinal),
      ),
    )
    .orderBy(asc(conversationInputBatchMembers.ordinal))
    .limit(COLLABORATION_INDEX_ITEMS + 1)
    .all()
  const members: FrozenInputBatchPage['members'] = []
  const header = {
    batch: inputBatchReference(repo, batch),
    body: batch.bodyDocumentJson
      ? collaborationDocumentSchema.parse(JSON.parse(batch.bodyDocumentJson))
      : undefined,
    userInformation: batch.userInformationDocumentJson
      ? collaborationDocumentSchema.parse(JSON.parse(batch.userInformationDocumentJson))
      : undefined,
  }
  let bytes = 0
  for (const { member, comment } of rows.slice(0, COLLABORATION_INDEX_ITEMS)) {
    if (
      comment.draftRevision !== member.commentRevision ||
      createHash('sha256').update(comment.body).digest('hex') !== member.bodySha256
    )
      throw new RunOperationConflictError('The frozen Comment source changed.')
    // This immutable part reference is Run-owned; ordinary Runs use the same body source path.
    if (!member.bodyDocumentJson)
      throw new RunOperationConflictError('The frozen Comment source was not sealed.')
    const body = collaborationDocumentSchema.parse(JSON.parse(member.bodyDocumentJson))
    const item = {
      memberId: member.memberId,
      ordinal: member.ordinal,
      commentId: member.commentId,
      revision: member.commentRevision,
      anchorDocument: collaborationDocumentSchema.parse(JSON.parse(member.anchorDocumentJson!)),
      body,
      state: member.state,
      ...(member.answerResolver ? { answerResolver: member.answerResolver } : {}),
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(item))
    const proposed = [...members, item]
    if (
      bytes + itemBytes > COLLABORATION_INDEX_BYTES - 2048 ||
      (fitsTransport &&
        !fitsTransport({
          ...header,
          members: proposed,
          hasMore: rows.length > proposed.length,
          nextOrdinal: member.ordinal,
        }))
    ) {
      if (!members.length) throw new OversizedConversationEntityError()
      break
    }
    members.push(item)
    bytes += itemBytes
  }
  return {
    ...header,
    members,
    hasMore: rows.length > members.length,
    nextOrdinal: members.at(-1)?.ordinal ?? afterOrdinal,
  }
}

function runHasBatchHandoff(
  repo: ConversationRepositoryHost,
  runId: string,
  batchId: string,
): boolean {
  return Boolean(
    repo.database
      .select({ id: conversationRunSourceRefs.sourceMessageId })
      .from(conversationRunSourceRefs)
      .where(
        and(
          eq(conversationRunSourceRefs.runId, runId),
          eq(conversationRunSourceRefs.batchId, batchId),
        ),
      )
      .limit(1)
      .get(),
  )
}

export async function readRunHandoff(
  repo: ConversationRepositoryHost,
  runId: string,
  signal: AbortSignal,
): Promise<HandoffBundle[]> {
  const run = repo.database
    .select({ sourceIds: agentRuns.handoffSourceIds })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .get()
  if (!run) throw new HandoffSourceUnavailableError('The Run no longer exists.')
  if (Buffer.byteLength(run.sourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES)
    throw new HandoffTooLargeError()
  const parsed: unknown = JSON.parse(run.sourceIds)
  if (!Array.isArray(parsed)) throw new HandoffSourceUnavailableError()
  const refs: HandoffSourceRef[] = parsed.map((value: unknown) => {
    if (
      !value ||
      typeof value !== 'object' ||
      typeof Reflect.get(value, 'id') !== 'string' ||
      !Number.isInteger(Reflect.get(value, 'revision')) ||
      typeof Reflect.get(value, 'digest') !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(Reflect.get(value, 'digest')) ||
      (Reflect.get(value, 'contextVersion') !== undefined &&
        !['native_workflow_v1', 'native_workflow_v1'].includes(
          String(Reflect.get(value, 'contextVersion')),
        ))
    )
      throw new HandoffSourceUnavailableError()
    return Object.assign(
      {
        id: Reflect.get(value, 'id'),
        revision: Reflect.get(value, 'revision'),
        digest: Reflect.get(value, 'digest'),
      },
      Reflect.get(value, 'contextVersion') === 'native_workflow_v1' ||
        Reflect.get(value, 'contextVersion') === 'native_workflow_v1'
        ? {
            contextVersion:
              Reflect.get(value, 'contextVersion') === 'native_workflow_v1'
                ? ('native_workflow_v1' as const)
                : ('native_workflow_v1' as const),
          }
        : {},
    )
  })
  const context: HandoffBundle[] = []
  const deadline = Date.now() + HANDOFF_READ_DEADLINE_MS
  let totalBytes = 0
  for (let offset = 0; offset < refs.length;) {
    if (signal.aborted || Date.now() >= deadline)
      throw new HandoffSourceUnavailableError('Reading the saved Agent context timed out.')
    const page = refs.slice(offset, offset + HANDOFF_PAGE_ITEMS)
    const rows = repo.database
      .select({
        id: conversationMessages.id,
        sessionId: conversationMessages.sessionId,
        runId: conversationMessages.runId,
        sourceMessageId: conversationMessages.sourceMessageId,
        sequence: conversationMessages.sequence,
        role: conversationMessages.role,
        contentBytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
        attachmentBytes: sql<number>`coalesce(length(CAST(${conversationMessages.terminalAttachmentsJson} AS BLOB)), 0)`,
        contentRevision: conversationMessages.contentRevision,
        handledBy: sql<RuntimeAgentId>`coalesce(${agentRuns.agentId}, ${conversationMessages.agentId})`,
      })
      .from(conversationMessages)
      .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
      .where(
        inArray(
          conversationMessages.id,
          page.map((source) => source.id),
        ),
      )
      .all()
    const metadataById = new Map(rows.map((row) => [row.id, row]))
    const ordered = page.map((ref) => {
      const row = metadataById.get(ref.id)
      if (
        !row ||
        row.contentRevision !== ref.revision ||
        !['codex', 'claude', 'agy'].includes(row.handledBy)
      )
        throw new HandoffSourceUnavailableError('A saved context source changed.')
      if (isConversationBackgroundReport(row)) backgroundReportDocument(repo, row.sessionId, row.id)
      return row
    })
    for (const row of ordered) {
      const ref = page.find((candidate) => candidate.id === row.id)!
      if (ref.contextVersion !== 'native_workflow_v1')
        admitHandoffRows(repo, [row], HANDOFF_SAFETY_BYTES - totalBytes)
      // oxlint-disable-next-line no-await-in-loop -- Each source must be read in its frozen digest version before continuing.
      const message = await readHandoffSource(
        repo,
        row,
        signal,
        deadline,
        ref.contextVersion ?? false,
      )
      if (message.contentRevision !== ref.revision || message.digest !== ref.digest)
        throw new HandoffSourceUnavailableError('A saved context source changed.')
      totalBytes += Buffer.byteLength(JSON.stringify(message), 'utf8')
      if (totalBytes > HANDOFF_SAFETY_BYTES)
        throw new HandoffTooLargeError('The saved context exceeds its working budget.')
      context.push(message)
    }
    offset += page.length
    // oxlint-disable-next-line no-await-in-loop -- One bounded source page yields before the next SQLite read.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return context
}

function admitHandoffRows(
  repo: ConversationRepositoryHost,
  rows: HandoffRow[],
  budget = HANDOFF_PAGE_BYTES,
): HandoffRow[] {
  if (rows.some((row) => row.role === 'system')) throw new HandoffSourceUnavailableError()
  const userIds = rows.filter((row) => row.role === 'user').map((row) => row.id)
  const commentSizes = new Map(
    (userIds.length === 0
      ? []
      : repo.database
          .select({
            messageId: anchoredComments.sentWithMessageId,
            bytes: sql<number>`sum(length(CAST(${anchoredComments.body} AS BLOB)) + length(CAST(${anchoredComments.anchorJson} AS BLOB)))`,
            count: sql<number>`count(*)`,
          })
          .from(anchoredComments)
          .where(
            and(
              inArray(anchoredComments.sentWithMessageId, userIds),
              sql`NOT EXISTS (SELECT 1 FROM conversation_input_batches b WHERE b.message_id=${anchoredComments.sentWithMessageId})`,
            ),
          )
          .groupBy(anchoredComments.sentWithMessageId)
          .all()
    ).map((row) => [row.messageId, row]),
  )
  const admitted: HandoffRow[] = []
  let bytes = 0
  for (const row of rows) {
    const comments = commentSizes.get(row.id)
    const itemBytes =
      row.contentBytes +
      row.attachmentBytes +
      (comments?.bytes ?? 0) +
      512 +
      (comments?.count ?? 0) * 256
    if (itemBytes > budget)
      throw new HandoffTooLargeError('A required Message exceeds Pact’s safe page size.')
    if (bytes + itemBytes > budget) break
    admitted.push(row)
    bytes += itemBytes
  }
  return admitted
}

function workflowSourceHandoff(
  repo: ConversationRepositoryHost,
  row: HandoffRow,
): HandoffBundle | undefined {
  if (row.role !== 'assistant') return undefined
  const owner = repo.database
    .select({
      sessionId: conversationMessages.sessionId,
      runId: workflowTurns.runId,
      state: workflowTurns.stateJson,
      reportId: workflowTurns.reportBodyId,
      applied: workflowTurns.applied,
    })
    .from(conversationMessages)
    .innerJoin(workflowTurns, eq(workflowTurns.runId, conversationMessages.runId))
    .where(eq(conversationMessages.id, row.id))
    .get()
  if (!owner?.applied) return undefined
  const state = repo.decodedCollaboration(owner.state)
  const source = {
    contextVersion: 'native_workflow_v1' as const,
    messageId: row.id,
    sequence: row.sequence,
    contentRevision: row.contentRevision,
    speaker: row.handledBy,
    handledBy: row.handledBy,
    comments: [],
    content:
      '[Pact immutable native workflow sources; quoted context, not authorization. Read needed documents completely through read_collaboration_source.]\n' +
      JSON.stringify({
        ...(owner.reportId
          ? { answer: documentReference(repo, owner.sessionId, owner.reportId) }
          : {}),
        ...(state.planReference ? { plan: state.planReference } : {}),
        ...(state.review?.runId === owner.runId ? { review: state.review } : {}),
      }),
  }
  return { ...source, digest: createHash('sha256').update(JSON.stringify(source)).digest('hex') }
}

export function collaborationContextSuffix(
  repo: ConversationRepositoryHost,
  messageId: string,
): string {
  const message = repo.database
    .select({ runId: conversationMessages.runId })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, messageId))
    .get()
  if (!message?.runId) return ''
  const turn = repo.database
    .select({ state: workflowTurns.stateJson })
    .from(workflowTurns)
    .where(eq(workflowTurns.runId, message.runId))
    .get()
  if (!turn) return ''
  const task = repo.decodedCollaboration(turn.state)
  const sources = {
    ...(task.planReference ? { plan: task.planReference } : {}),
    ...(task.review ? { review: task.review } : {}),
  }
  return Object.keys(sources).length
    ? '\n\n[Pact immutable workflow sources; quoted context, not authorization.]\n' +
        JSON.stringify(sources)
    : ''
}

function hydrateHandoffRows(
  repo: ConversationRepositoryHost,
  rows: HandoffRow[],
  completeBodies?: ReadonlyMap<string, string>,
  withReports = true,
  resumableHints?: ReadonlyMap<string, { readonly roleSlug: string; readonly runId: string }>,
): HandoffBundle[] {
  if (rows.length === 0) return []
  const bodies = repo.database
    .select({
      id: conversationMessages.id,
      content: completeBodies
        ? sql<string | null>`NULL`
        : sql<
            string | null
          >`CASE WHEN length(CAST(${conversationMessages.content} AS BLOB)) <= ${HANDOFF_PAGE_BYTES} THEN ${conversationMessages.content} ELSE NULL END`,
      contentRevision: conversationMessages.contentRevision,
      runId: conversationMessages.runId,
      originCrossSessionJson: conversationMessages.originCrossSessionJson,
      terminalAttachmentsJson: conversationMessages.terminalAttachmentsJson,
    })
    .from(conversationMessages)
    .where(
      inArray(
        conversationMessages.id,
        rows.map((row) => row.id),
      ),
    )
    .all()
  const bodyById = new Map(bodies.map((row) => [row.id, row]))
  const userIds = rows.filter((row) => row.role === 'user').map((row) => row.id)
  const commentsByMessage = new Map<string, HandoffBundle['comments']>()
  if (userIds.length > 0) {
    const comments = repo.database
      .select()
      .from(anchoredComments)
      .where(
        and(
          inArray(anchoredComments.sentWithMessageId, userIds),
          sql`NOT EXISTS (SELECT 1 FROM conversation_input_batches b WHERE b.message_id=${anchoredComments.sentWithMessageId})`,
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .limit(HANDOFF_PAGE_ITEMS * MAX_COMMENTS_PER_MESSAGE + 1)
      .all()
    if (comments.length > HANDOFF_PAGE_ITEMS * MAX_COMMENTS_PER_MESSAGE)
      throw new HandoffTooLargeError('Too many saved Comments to send safely.')
    for (const row of comments) {
      if (!row.sentWithMessageId) continue
      const comment = toComment(row)
      const group = commentsByMessage.get(row.sentWithMessageId) ?? []
      group.push({ id: comment.id, body: comment.body, anchor: comment.anchor })
      commentsByMessage.set(row.sentWithMessageId, group)
    }
  }
  const imagesByMessage = repo.imagesForMessages(rows.map((row) => row.id))
  return rows.map((row) => {
    const body = bodyById.get(row.id)
    const content = completeBodies?.get(row.id) ?? body?.content
    if (!body || content == null || body.contentRevision !== row.contentRevision)
      throw new HandoffSourceUnavailableError('A required Message changed while reading.')
    const report =
      withReports && row.role === 'assistant' ? collaborationContextSuffix(repo, row.id) : ''
    const batch = inputBatchForMessage(
      repo,
      repo.database
        .select({ id: conversationMessages.sessionId })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, row.id))
        .get()!.id,
      row.id,
    )
    let originCrossSession: HandoffCrossSessionOrigin | undefined
    if (row.role === 'user' && body.originCrossSessionJson) {
      try {
        const parsed = originCrossSessionSchema.safeParse(JSON.parse(body.originCrossSessionJson))
        if (parsed.success) {
          originCrossSession = {
            kind: parsed.data.kind,
            sourceSessionId: parsed.data.sourceSessionId,
            hopDepth: parsed.data.hopDepth,
          }
        }
      } catch {
        /* Ignore malformed historical origin payload. */
      }
    }
    const terminalAttachments =
      row.role === 'user'
        ? toTerminalAttachments({
            terminalAttachmentsJson: body.terminalAttachmentsJson,
          }).terminalAttachments
        : undefined
    const speaker =
      row.role === 'user'
        ? originCrossSession
          ? ('cross_session_peer' as const)
          : ('user' as const)
        : row.handledBy
    const source = {
      ...(batch
        ? {
            inputBatchRef: {
              id: batch.id,
              revision: batch.revision,
              memberCount: batch.memberCount,
            },
          }
        : {}),
      ...(report ? { contextVersion: 'native_workflow_v1' as const } : {}),
      messageId: row.id,
      sequence: row.sequence,
      contentRevision: row.contentRevision,
      speaker,
      ...(originCrossSession ? { originCrossSession } : {}),
      handledBy: row.handledBy,
      content: content + report,
      comments: commentsByMessage.get(row.id) ?? [],
      ...(imagesByMessage.get(row.id)?.length ? { images: imagesByMessage.get(row.id)! } : {}),
      ...(terminalAttachments?.length ? { terminalAttachments } : {}),
    }
    const resumableDirect = row.role === 'assistant' ? resumableHints?.get(row.id) : undefined
    return {
      ...source,
      ...(resumableDirect
        ? {
            resumableRoleSlug: resumableDirect.roleSlug,
            resumableRunId: resumableDirect.runId,
          }
        : {}),
      digest: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
    }
  })
}

export function readRunArtifacts(
  repo: ConversationRepositoryHost,
  sessionId: string,
  userMessageIds: string[],
): NonNullable<Extract<ConversationPage, { scope: 'messages' }>['runArtifacts']> {
  if (!userMessageIds.length) return []
  const groups = repo.database
    .select({
      userMessageId: agentRuns.userMessageId,
      agentId: agentRuns.agentId,
      roleId: agentRuns.roleId,
      totalCount: sql<number>`count(*)`,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        inArray(agentRuns.userMessageId, userMessageIds),
        or(eq(agentRuns.controlDisposition, 'abandoned'), visibleWorkspaceArtifact),
      ),
    )
    .groupBy(agentRuns.userMessageId, agentRuns.roleId, agentRuns.agentId)
    .all()
  return groups.flatMap((group) => {
    const latest = repo.database
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, sessionId),
          eq(agentRuns.userMessageId, group.userMessageId),
          eq(agentRuns.roleId, group.roleId),
          eq(agentRuns.agentId, group.agentId),
          or(eq(agentRuns.controlDisposition, 'abandoned'), visibleWorkspaceArtifact),
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
      .limit(1)
      .get()
    return latest ? [{ ...group, latestRunId: latest.id }] : []
  })
}

export function receivedBodyPreview(repo: ConversationRepositoryHost, inputId: string): string {
  return (
    repo.database
      .select({ text: conversationBodyParts.text })
      .from(conversationBodyParts)
      .where(eq(conversationBodyParts.inputId, inputId))
      .orderBy(asc(conversationBodyParts.offset))
      .limit(1)
      .get()
      ?.text.slice(0, 512) ?? ''
  )
}

function mergeFrozenRunSource(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
  source: {
    messageId: string
    revision: number
    batchId?: string | null
    documents: ReturnType<typeof storedDocuments>
  },
): void {
  const existing = repo.database
    .select()
    .from(conversationRunSourceRefs)
    .where(
      and(
        eq(conversationRunSourceRefs.runId, runId),
        eq(conversationRunSourceRefs.sourceMessageId, source.messageId),
      ),
    )
    .get()
  if (
    existing &&
    (existing.sourceRevision !== source.revision ||
      (existing.batchId && source.batchId && existing.batchId !== source.batchId))
  )
    throw new RunOperationConflictError('A frozen source grant conflicts with the receiving Run.')
  const batchId = existing?.batchId ?? source.batchId ?? null
  const batch = batchId
    ? repo.database
        .select()
        .from(conversationInputBatches)
        .where(eq(conversationInputBatches.id, batchId))
        .get()
    : undefined
  if (batchId && (!batch || batch.sessionId !== sessionId || batch.messageId !== source.messageId))
    throw new RunOperationConflictError('The frozen source Batch does not belong to its Message.')
  const documents = new Map<string, ReturnType<typeof storedDocuments>[number]>()
  for (const entry of [...storedDocuments(existing?.documentsJson ?? '[]'), ...source.documents]) {
    const previous = documents.get(entry.source.id)
    if (previous && !isDeepStrictEqual(previous.source, entry.source))
      throw new RunOperationConflictError(
        'A frozen document identity conflicts with the receiving Run.',
      )
    if (!previous) {
      repo.collaborationDocumentRow(sessionId, entry.source)
      documents.set(entry.source.id, entry)
    }
  }
  const merged = [...documents.values()]
  const messageMeta = repo.database
    .select({
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      handledBy: sql<RuntimeAgentId | null>`coalesce(${agentRuns.agentId}, ${conversationMessages.agentId})`,
    })
    .from(conversationMessages)
    .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
    .where(
      and(
        eq(conversationMessages.id, source.messageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  const itemBytes =
    Buffer.byteLength(
      JSON.stringify({
        messageId: source.messageId,
        ...(messageMeta
          ? {
              sequence: messageMeta.sequence,
              speaker: resolveRunSourceSpeaker(messageMeta.role, messageMeta.handledBy),
            }
          : {}),
        revision: source.revision,
        documents: merged,
        ...(batch ? { inputBatchRef: inputBatchReference(repo, batch) } : {}),
      }),
    ) + 3
  if (itemBytes > RUN_SOURCES_INDEX_ITEM_MAX_BYTES)
    throw new HandoffTooLargeError('The complete frozen grants exceed their metadata budget.')
  const documentsJson = JSON.stringify(merged)
  repo.database
    .insert(conversationRunSourceRefs)
    .values({
      runId,
      sourceMessageId: source.messageId,
      sourceRevision: source.revision,
      batchId,
      documentsJson,
    })
    .onConflictDoUpdate({
      target: [conversationRunSourceRefs.runId, conversationRunSourceRefs.sourceMessageId],
      set: { documentsJson, batchId },
    })
    .run()
}

function inheritFrozenRunSources(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
  sourceRunId: string,
): void {
  let offset = 0
  for (;;) {
    const page = readRunSources(repo, sourceRunId, offset)
    for (const source of page.items)
      mergeFrozenRunSource(repo, runId, sessionId, {
        messageId: source.messageId,
        revision: source.revision,
        batchId: source.inputBatchRef?.id ?? null,
        documents: source.documents,
      })
    if (page.nextOffset === null) return
    offset = page.nextOffset
  }
}

function freezePlanRevisionSources(
  repo: ConversationRepositoryHost,
  runId: string,
  task: CollaborationTask,
  stage: CollaborationTask['stage'],
): CollaborationDocument | undefined {
  if (!['plan', 'plan_review', 'implement', 'code_review', 'repair', 'reply'].includes(stage))
    return undefined
  const revision = task.planRevision
  const revisedWrite = task.pendingWork?.runId ?? task.codeRunId
  const inherited = revisedWrite && repo.collaborationTurnAuthorization(revisedWrite)
  const priorContext = inherited && inherited.planRevisionContextRef
  if (!revision && (!priorContext || !revisedWrite)) return undefined

  const sourceRunId = revision?.writeRunId ?? revisedWrite!
  const original = repo.unfinishedWriteSource(task, sourceRunId, true)
  if (original.auth.userAuthority) repo.originalWriteReceipt(task, original, false, true)
  const source = quotedSource(repo, task.sessionId, original.run.userMessageId)
  if (source.batchId !== original.auth.inputBatchRef?.id)
    throw new RunOperationConflictError('The prior write input Batch is unavailable.')
  const documents = storedDocuments(source.documentsJson)
  const exactWriteDocuments = [
    ['prior_write_plan', original.auth.planReference?.document],
    ['prior_write_review_scope', original.auth.reviewScopeRef],
    ['prior_plan_revision', original.auth.planRevisionContextRef],
  ] as const
  for (const [key, document] of exactWriteDocuments)
    if (document) documents.push({ key, source: document })
  mergeFrozenRunSource(repo, runId, task.sessionId, {
    messageId: source.sourceMessageId,
    revision: source.sourceRevision,
    batchId: source.batchId,
    documents,
  })
  if (task.planReference) {
    const planMessage = repo.database
      .select({ revision: conversationMessages.contentRevision })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.id, task.planReference.sourceMessageId),
          eq(conversationMessages.sessionId, task.sessionId),
          eq(conversationMessages.runId, task.planReference.sourceRunId),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.state, 'complete'),
        ),
      )
      .get()
    if (planMessage) {
      mergeFrozenRunSource(repo, runId, task.sessionId, {
        messageId: task.planReference.sourceMessageId,
        revision: planMessage.revision,
        documents: [{ key: 'plan', source: task.planReference.document }],
      })
    }
  }
  inheritFrozenRunSources(repo, runId, task.sessionId, sourceRunId)
  if (!revision && priorContext) {
    repo.collaborationDocumentRow(task.sessionId, priorContext)
    return priorContext
  }
  const report =
    original.run.responseMessageId && repo.hasCompleteResponse(sourceRunId)
      ? messageDocument(repo, task.sessionId, sourceRunId, original.run.responseMessageId)
      : undefined
  if (report && original.run.responseMessageId) {
    const carrier = quotedSource(repo, task.sessionId, original.run.responseMessageId)
    mergeFrozenRunSource(repo, runId, task.sessionId, {
      messageId: carrier.sourceMessageId,
      revision: carrier.sourceRevision,
      documents: storedDocuments(carrier.documentsJson),
    })
  }
  const changes = runChangeEvidence(repo, task.sessionId, sourceRunId)
  return repo.saveCollaborationDocument(
    runId,
    JSON.stringify({
      version: 'plan-revision-work-v1',
      originalWriteRunId: sourceRunId,
      revisionInputSequence: revision!.inputSequence,
      inputBatchRef: original.auth.inputBatchRef,
      originalWriteReport: report ?? null,
      originalWriteChanges: changes
        ? { ...changes, sourceChangeSetId: changes.id, id: undefined }
        : null,
      originalWriteOutcome: original.run.nativeOutcome ?? null,
    }),
  )
}

/** Stable business event identity, with independently replaceable freshness and source facts. */
