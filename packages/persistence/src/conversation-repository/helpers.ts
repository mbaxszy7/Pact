import {
  getTableColumns,
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  sql,
} from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  collaborationDocumentSchema,
  collaborationReceivedMetadataSchema,
  CONVERSATION_PAGE_BYTES,
  persistedSkillInvocationSchema,
  frozenUniversalSkillInvocationSchema,
  universalInvocationPart,
  type PersistedSkillInvocation,
  type CollaborationReceivedMetadata,
  NATIVE_PERMISSION_REQUESTS,
  nativePermissionRequestSchema,
  originCrossSessionSchema,
  originSideChatSchema,
  runProgressStepsSchema,
  type OriginCrossSession,
  composerSkillSelectionsSchema,
  storedCommentAnchor,
  terminalAttachmentSnapshotsSchema,
  workspaceRestoreMessageMetaSchema,
  type AgentActivity,
  type AnchoredComment,
  type CollaborationDocument,
  type CollaborationTask,
  type ConversationMessage,
  type ConversationPage,
  type ConversationPatch,
  type NativeAgentContext,
  type RunProgressStep,
} from '@pact/contracts'

import { prepareAgentEvent } from '../agent-event-journal.js'
import { lazyStatement, type PactDrizzleDatabase } from '../drizzle-database.js'
import { workspaceGenerationFor } from '../live-predicates.js'
import {
  agentRuns,
  collaborationInputs,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
  nativeAgentContexts,
  nativeRebuildOperations,
  roleDelegations,
  sessionCheckpoints,
  sessions,
  agentRunActivities,
  type anchoredComments,
} from '../schema/index.js'
import { projectSessionTitle, type ProjectedSessionTitle } from '../session-projection.js'
import {
  INLINE_CONTENT_BYTES,
  publicRunColumns,
  RunOperationConflictError,
  type BackgroundReportIdentity,
} from './types.js'

// Both queries alias messages as m. The timeline materializes this cheap check before
// applying the correlated lookups to its bounded candidate window.
export const maybeAutomaticWorkflowHandoffSql = sql`(m.is_visible = 1 AND m.run_id IS NOT NULL AND m.origin_side_chat_json IS NULL
  AND m.origin_cross_session_json IS NULL AND m.skill_invocation_json IS NULL
  AND m.terminal_attachments_json IS NULL AND m.conversation_attachments_json IS NULL
  AND length(CAST(m.content AS BLOB)) <= ${INLINE_CONTENT_BYTES})`

export function isAutomaticWorkflowHandoffSql(candidate = maybeAutomaticWorkflowHandoffSql) {
  return sql`(
    ${candidate}
    AND EXISTS (
      SELECT 1 FROM workflow_turns wt
      WHERE wt.run_id = m.run_id
        AND wt.stage NOT IN ('reply', 'collaborate')
        AND COALESCE(json_extract(wt.state_json, '$.taskMessageId'), '') <> m.id
        AND json_extract(wt.authorization_json, '$.userAuthority') IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM collaboration_action_receipts r WHERE r.bound_run_id = wt.run_id
        )
        AND COALESCE(
          CASE WHEN wt.stage IN ('plan_review','code_review') THEN
              COALESCE(json_extract(wt.state_json,'$.planReference.author'),json_extract(wt.state_json,'$.planAuthor'))
            WHEN wt.stage IN ('plan','repair') THEN
              COALESCE(json_extract(wt.state_json,'$.review.actor'),json_extract(wt.state_json,'$.reviewer'))
          END,json_extract(wt.state_json,'$.owner')
        ) IN ('claude', 'codex', 'agy')
    )
    AND NOT EXISTS (
      SELECT 1 FROM anchored_comments c2 WHERE c2.sent_with_message_id = m.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM conversation_message_images img2 WHERE img2.message_id = m.id
    )
  )`
}

export const CONTEXT_CARRYOVER_MARKER = 'pact:system:context_carryover'
export const CONTINUED_IN_NEW_THREAD_MARKER = 'pact:system:continued_in_new_thread'

// Patch budgeting can discard message deltas. Keep the write fact local to the
// returned receipt, outside the wire schema, until Utility publishes it after commit.
const promptChanges = new WeakSet<ConversationPatch>()

export function markPromptChange(patch: ConversationPatch): void {
  promptChanges.add(patch)
}

export function takePromptChange(patch: ConversationPatch): boolean {
  return promptChanges.delete(patch)
}

export function systemKindForMessage(
  role: string,
  content: string,
): 'context_carryover' | 'continued_in_new_thread' | undefined {
  if (role !== 'system') return undefined
  if (content === CONTEXT_CARRYOVER_MARKER) return 'context_carryover'
  if (content === CONTINUED_IN_NEW_THREAD_MARKER) return 'continued_in_new_thread'
  return undefined
}

export function clearStaleDelegationResumeFailuresTx(
  transaction: Pick<PactDrizzleDatabase, 'update'>,
  sessionId: string,
  runId: string,
  now: string,
): void {
  transaction
    .update(roleDelegations)
    .set({
      resumeFailureReason: null,
      resumeFailedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(roleDelegations.sessionId, sessionId),
        isNotNull(roleDelegations.resumeFailedAt),
        isNull(roleDelegations.resumeLeadRunId),
        sql`EXISTS (SELECT 1 FROM agent_runs r
          JOIN conversation_messages input ON input.id=r.user_message_id
          JOIN conversation_messages origin ON origin.id=${roleDelegations.rootUserMessageId}
          WHERE r.id=${runId} AND r.run_purpose='ordinary' AND r.fork_source_run_id IS NULL
            AND input.session_id=origin.session_id AND input.sequence>origin.sequence)`,
      ),
    )
    .run()
}

// The queue receipt, not a later adapter attempt, owns the admitted bodies.
// Compare the canonical payload with the existing document proof without
// loading another copy of a segmented document inside the write transaction.
export function assertQueuedUniversalSkills(
  metadata: CollaborationReceivedMetadata,
  invocation: PersistedSkillInvocation | undefined,
): void {
  const admitted = metadata.queuedUniversalSkills
  const actual = universalInvocationPart(invocation)
  if (!admitted && !actual) return
  if (admitted && actual) {
    const json = JSON.stringify(frozenUniversalSkillInvocationSchema.parse(actual))
    const matches =
      'entries' in admitted
        ? JSON.stringify(admitted) === json
        : createHash('sha256').update(json).digest('hex') === admitted.sha256
    if (matches) return
  }
  throw new RunOperationConflictError(
    'The frozen Universal Skill content changed after queue admission.',
  )
}

export function storedReceivedMetadata(json: string) {
  const value: unknown = JSON.parse(json)
  // Retain the stored receipt while discarding a retired, nonexecuting UI action.
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const metadata = { ...value }
    Reflect.deleteProperty(metadata, 'planningAction')
    return collaborationReceivedMetadataSchema.parse(metadata)
  }
  return collaborationReceivedMetadataSchema.parse(value)
}

export function backgroundReportId(report: BackgroundReportIdentity): string {
  const hex = createHash('sha256')
    .update(
      JSON.stringify([
        'pact-background-report-v1',
        report.runId,
        report.bindingGeneration,
        report.nativeSessionId,
        report.executorId,
        report.frameId,
      ]),
    )
    .digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export const canonicalFingerprint = (facts: unknown): string =>
  createHash('sha256').update(JSON.stringify(facts)).digest('hex')

export function validBodyText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

export function samePlanContent(
  left: CollaborationTask['planReference'],
  right: CollaborationTask['planReference'],
): boolean {
  return (
    left?.version === right?.version &&
    left?.document.sha256 === right?.document.sha256 &&
    left?.document.bytes === right?.document.bytes &&
    left?.document.chars === right?.document.chars
  )
}

export function storedDocuments(
  text: string,
): Array<{ key: string; source: CollaborationDocument }> {
  const value: unknown = JSON.parse(text)
  if (!Array.isArray(value))
    throw new RunOperationConflictError('The frozen source manifest is invalid.')
  return value.map((item: unknown) => {
    if (!item || typeof item !== 'object' || typeof Reflect.get(item, 'key') !== 'string')
      throw new RunOperationConflictError('The frozen source entry is invalid.')
    return {
      key: String(Reflect.get(item, 'key')),
      source: collaborationDocumentSchema.parse(Reflect.get(item, 'source')),
    }
  })
}

// Fixed stream statements use the same SQLite connection as the enclosing transaction.
export function createStreamQueries(database: PactDrizzleDatabase) {
  return {
    latest: lazyStatement(() =>
      database
        .select({
          id: agentRuns.id,
          fanoutBatchId: agentRuns.fanoutBatchId,
          turnWriteAccess: agentRuns.turnWriteAccess,
        })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, sql.placeholder('sessionId')),
            ne(agentRuns.runPurpose, 'incremental_triage'),
          ),
        )
        .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
        .limit(1),
    ),
    current: lazyStatement(() =>
      database
        .select({
          id: agentRuns.id,
          agentId: agentRuns.agentId,
          status: agentRuns.status,
          nativeTurnId: agentRuns.nativeTurnId,
          runPurpose: agentRuns.runPurpose,
          fanoutBatchId: agentRuns.fanoutBatchId,
          turnWriteAccess: agentRuns.turnWriteAccess,
        })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.id, sql.placeholder('runId')),
            eq(agentRuns.sessionId, sql.placeholder('sessionId')),
          ),
        ),
    ),
    activity: lazyStatement(() =>
      database
        .select({
          ...getTableColumns(agentRunActivities),
          detail: sql<string | null>`CASE WHEN detail_bytes<=8192 THEN detail END`,
        })
        .from(agentRunActivities)
        .where(
          and(
            eq(agentRunActivities.runId, sql.placeholder('runId')),
            eq(agentRunActivities.kind, sql.placeholder('kind')),
            eq(agentRunActivities.nativeId, sql.placeholder('nativeId')),
          ),
        ),
    ),
    message: lazyStatement(() =>
      database
        .select({
          ...getTableColumns(conversationMessages),
          content: sql<string>`CASE WHEN content_bytes<=8192 THEN content ELSE '' END`,
        })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.runId, sql.placeholder('runId')),
            eq(conversationMessages.role, 'assistant'),
          ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .limit(1),
    ),
    visible: lazyStatement(() =>
      database
        .select({ visible: conversationMessages.isVisible })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, sql.placeholder('id'))),
    ),
    append: prepareAgentEvent(database),
  }
}

// At most fourteen immutable templates. Each prepares on first use and SQLite
// finalizes it when this Repository's connection closes. All facts are reread.
export function createSourceQueries(database: PactDrizzleDatabase) {
  return {
    session: lazyStatement(() =>
      database
        .select()
        .from(sessions)
        .where(eq(sessions.id, sql.placeholder('sessionId'))),
    ),
    latestEligibleRun: lazyStatement(() =>
      database
        .select(publicRunColumns)
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, sql.placeholder('sessionId')),
            ne(agentRuns.controlDisposition, 'abandoned'),
            ne(agentRuns.runPurpose, 'incremental_triage'),
            isNull(agentRuns.forkSourceRunId),
            sql`NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=${agentRuns.sessionId} AND n.role_id=${agentRuns.roleId} AND ${agentRuns.rolePersistence}='persistent' AND n.binding_generation<>${agentRuns.bindingGeneration})`,
          ),
        )
        .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
        .limit(1),
    ),
    latestCompleteVisibleSequence: lazyStatement(() =>
      database
        .select({ value: max(conversationMessages.sequence) })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.sessionId, sql.placeholder('sessionId')),
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            eq(conversationMessages.isVisible, true),
          ),
        ),
    ),
    activeReceivedInput: lazyStatement(() =>
      database
        .select()
        .from(collaborationInputs)
        .where(
          and(
            eq(collaborationInputs.sessionId, sql.placeholder('sessionId')),
            inArray(collaborationInputs.state, ['accepted', 'blocked']),
          ),
        )
        .orderBy(desc(collaborationInputs.createdAt))
        .limit(1),
    ),
    run: lazyStatement(() =>
      database
        .select(publicRunColumns)
        .from(agentRuns)
        .where(eq(agentRuns.id, sql.placeholder('runId'))),
    ),
    latestRun: lazyStatement(() =>
      database
        .select(publicRunColumns)
        .from(agentRuns)
        .where(
          eq(
            agentRuns.id,
            database
              .select({ id: agentRuns.id })
              .from(agentRuns)
              .where(
                and(
                  eq(agentRuns.sessionId, sql.placeholder('sessionId')),
                  eq(agentRuns.roleId, sql.placeholder('roleId')),
                  eq(agentRuns.agentId, sql.placeholder('agentId')),
                  eq(agentRuns.rolePersistence, 'persistent'),
                  isNull(agentRuns.forkSourceRunId),
                ),
              )
              .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
              .limit(1),
          ),
        ),
    ),
    latestGenerationRun: lazyStatement(() =>
      database
        .select(publicRunColumns)
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.sessionId, sql.placeholder('sessionId')),
            eq(agentRuns.roleId, sql.placeholder('roleId')),
            eq(agentRuns.agentId, sql.placeholder('agentId')),
            eq(agentRuns.rolePersistence, 'persistent'),
            isNull(agentRuns.forkSourceRunId),
            eq(agentRuns.bindingGeneration, sql.placeholder('generation')),
            ne(agentRuns.controlDisposition, 'abandoned'),
          ),
        )
        .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
        .limit(1),
    ),
    nativeContext: lazyStatement(() =>
      database
        .select()
        .from(nativeAgentContexts)
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sql.placeholder('sessionId')),
            eq(nativeAgentContexts.roleId, sql.placeholder('roleId')),
          ),
        ),
    ),
    lastRebuild: lazyStatement(() =>
      database
        .select({ id: nativeRebuildOperations.id })
        .from(nativeRebuildOperations)
        .where(
          and(
            eq(nativeRebuildOperations.sessionId, sql.placeholder('sessionId')),
            eq(nativeRebuildOperations.roleId, sql.placeholder('roleId')),
          ),
        )
        .orderBy(desc(nativeRebuildOperations.createdAt), desc(nativeRebuildOperations.id))
        .limit(1),
    ),
    rebuild: lazyStatement(() =>
      database
        .select({
          id: nativeRebuildOperations.id,
          oldGeneration: nativeRebuildOperations.oldGeneration,
          stage: nativeRebuildOperations.stage,
          provisionalNativeSessionId: nativeRebuildOperations.provisionalNativeSessionId,
          sourceHash: nativeRebuildOperations.sourceHash,
          failureReason: nativeRebuildOperations.failureReason,
          checkAction: nativeRebuildOperations.checkAction,
        })
        .from(nativeRebuildOperations)
        .where(eq(nativeRebuildOperations.id, sql.placeholder('operationId'))),
    ),
    document: lazyStatement(() =>
      database
        .select()
        .from(conversationBodyInputs)
        .where(
          and(
            eq(conversationBodyInputs.id, sql.placeholder('documentId')),
            eq(conversationBodyInputs.sessionId, sql.placeholder('sessionId')),
            inArray(conversationBodyInputs.purpose, ['collaboration', 'answer']),
          ),
        ),
    ),
    earlierInputDocument: lazyStatement(() =>
      database
        .select({ found: sql<number>`1`.as('found') })
        .from(sql`conversation_input_batches b
          LEFT JOIN conversation_input_batch_members m ON m.batch_id=b.id`)
        .where(sql`b.task_id=${sql.placeholder('taskId')} AND b.sequence<=${sql.placeholder('inputSequence')}
          AND b.body_state<>'withdrawn'
          AND (b.message_id IS NULL OR EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.id=b.message_id AND cm.is_visible=1))
          AND (json_extract(b.body_document_json,'$.id')=${sql.placeholder('documentId')}
          OR json_extract(m.body_document_json,'$.id')=${sql.placeholder('documentId')}
          OR json_extract(m.anchor_document_json,'$.id')=${sql.placeholder('documentId')})`)
        .limit(1),
    ),
    quotedDocument: lazyStatement(() =>
      database
        .select({ found: sql<number>`1`.as('found') })
        .from(sql`conversation_run_source_refs s
          LEFT JOIN conversation_input_batches b ON b.id=s.batch_id
          LEFT JOIN conversation_input_batch_members m ON m.batch_id=s.batch_id`)
        .where(sql`s.run_id=${sql.placeholder('runId')}
          AND (b.id IS NULL OR b.body_state<>'withdrawn')
          AND EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.id=s.source_message_id AND cm.is_visible=1)
          AND (EXISTS (SELECT 1 FROM json_each(s.documents_json) j WHERE json_extract(j.value,'$.source.id')=${sql.placeholder('documentId')})
          OR json_extract(b.body_document_json,'$.id')=${sql.placeholder('documentId')}
          OR json_extract(m.body_document_json,'$.id')=${sql.placeholder('documentId')}
          OR json_extract(m.anchor_document_json,'$.id')=${sql.placeholder('documentId')})`)
        .limit(1),
    ),
    documentPart: lazyStatement(() =>
      database
        .select()
        .from(conversationBodyParts)
        .where(
          and(
            eq(conversationBodyParts.inputId, sql.placeholder('documentId')),
            lte(conversationBodyParts.offset, sql.placeholder('offset')),
          ),
        )
        .orderBy(desc(conversationBodyParts.offset))
        .limit(1),
    ),
  }
}

export type SourceQueries = ReturnType<typeof createSourceQueries>

function pageWireBytes(page: ConversationPage): number {
  return Buffer.byteLength(
    JSON.stringify({
      type: 'conversation.page.response',
      requestId: '00000000-0000-0000-0000-000000000000',
      result: { ok: true, value: page },
    }),
  )
}

export function fitsPage(page: ConversationPage): boolean {
  return pageWireBytes(page) <= CONVERSATION_PAGE_BYTES
}

// During admission only a suffix is tentative. Commit lengths together so a
// rejected item never charges the following candidate. Reversal preserves bytes.
export function messagePageBudget(page: Extract<ConversationPage, { scope: 'messages' }>) {
  let base = pageWireBytes(page)
  const lists = [
    'messages',
    'runs',
    'runArtifacts',
    'terminalPreStartDelegations',
    'pageDelegations',
    'fanoutBatches',
    'sessionControlActions',
  ] as const
  const counts = new Map<string, number>()
  const sizes = new WeakMap<object, number>()
  let next = base
  function fits() {
    next = base
    for (const key of lists) {
      const values = page[key]
      if (!values) continue
      const start = counts.get(key) ?? 0
      if (!start && key !== 'messages' && key !== 'runs' && key !== 'runArtifacts') {
        next += key.length + 6 // ,"key":[]
      }
      for (let i = start; i < values.length; i++) {
        const item = values[i]!
        let size = sizes.get(item)
        if (size === undefined) {
          size = Buffer.byteLength(JSON.stringify(item))
          sizes.set(item, size)
        }
        next += size + Number(i > 0)
      }
    }
    // Each false -> true shortens the literal by one byte.
    return (
      next -
        Number(page.hasOlder) -
        Number(page.hasNewer) +
        (page.preStartDelegationsCompacted ? ',"preStartDelegationsCompacted":true'.length : 0) <=
      CONVERSATION_PAGE_BYTES
    )
  }
  function commit() {
    base = next
    for (const key of lists) counts.set(key, page[key]?.length ?? 0)
  }
  // Sibling hydration can replace arbitrary earlier delegations, not just append.
  function allowDelegationReplacement() {
    if (page.pageDelegations?.length) {
      base -= Buffer.byteLength(JSON.stringify(page.pageDelegations)) + ',"pageDelegations":'.length
      counts.delete('pageDelegations')
    }
  }
  return { fits, commit, allowDelegationReplacement }
}

// Single-list pages only append. Reset the baseline if first-item metadata is shed.
export function listPageBudget(page: ConversationPage) {
  let bytes = pageWireBytes(page)
  return (item: object, count: number) => {
    bytes += Buffer.byteLength(JSON.stringify(item)) + Number(count > 1)
    return bytes <= CONVERSATION_PAGE_BYTES
  }
}

export function toOriginSideChat(
  row: {
    originSideChatJson?: string | null
  },
  liveSideChatTitles?: ReadonlyMap<string, ProjectedSessionTitle>,
): Pick<ConversationMessage, 'originSideChat'> {
  if (!row.originSideChatJson) return {}
  const parsed = originSideChatSchema.parse(JSON.parse(row.originSideChatJson))
  const liveTitle = liveSideChatTitles?.get(parsed.sideChatId)
  if (!liveTitle) {
    return { originSideChat: parsed }
  }
  const next = {
    sideChatId: parsed.sideChatId,
    cutoffId: parsed.cutoffId,
    sideChatTitle: liveTitle.title,
    ...(liveTitle.titlePlaceholderKind
      ? { sideChatTitlePlaceholderKind: liveTitle.titlePlaceholderKind }
      : {}),
  }
  return { originSideChat: next }
}

export function toOriginCrossSession(
  row: {
    originCrossSessionJson?: string | null
  },
  liveCrossSessionSources?: ReadonlyMap<string, { readonly title: string }>,
): Pick<ConversationMessage, 'originCrossSession'> {
  if (!row.originCrossSessionJson) return {}
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(row.originCrossSessionJson)
  } catch {
    return {}
  }
  const parsed = originCrossSessionSchema.safeParse(parsedJson)
  if (!parsed.success) return {}
  if (!liveCrossSessionSources) {
    return { originCrossSession: parsed.data }
  }
  const live = liveCrossSessionSources.get(parsed.data.sourceSessionId)
  if (!live) {
    return {
      originCrossSession: {
        ...parsed.data,
        sourceDeleted: true,
      },
    }
  }
  const next: OriginCrossSession = {
    ...parsed.data,
    sourceSessionTitle: live.title,
  }
  delete next.sourceDeleted
  return { originCrossSession: next }
}

export function toWorkspaceRestore(
  row: { workspaceRestoreJson?: string | null },
  protectiveCheckpointIds?: ReadonlySet<string>,
): Pick<ConversationMessage, 'workspaceRestore'> {
  if (!row.workspaceRestoreJson) return {}
  const parsed = workspaceRestoreMessageMetaSchema.safeParse(JSON.parse(row.workspaceRestoreJson))
  if (!parsed.success) return {}
  const available =
    parsed.data.protectiveCheckpointId !== null && protectiveCheckpointIds !== undefined
      ? protectiveCheckpointIds.has(parsed.data.protectiveCheckpointId)
      : parsed.data.protectiveCheckpointAvailable
  return {
    workspaceRestore: {
      ...parsed.data,
      ...(available !== undefined ? { protectiveCheckpointAvailable: available } : {}),
    },
  }
}

export function toMessageSkills(row: {
  skillsJson?: string | null
  skillInvocationJson?: string | null
}): Pick<ConversationMessage, 'skills'> {
  if (row.skillsJson !== null && row.skillsJson !== undefined)
    return { skills: composerSkillSelectionsSchema.parse(JSON.parse(row.skillsJson)) }
  return row.skillInvocationJson
    ? {
        skills: persistedSkillInvocationSchema.parse(JSON.parse(row.skillInvocationJson))
          .selections,
      }
    : {}
}

export function toTerminalAttachments(row: {
  terminalAttachmentsJson?: string | null
}): Pick<ConversationMessage, 'terminalAttachments'> {
  if (!row.terminalAttachmentsJson) return {}
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(row.terminalAttachmentsJson)
  } catch {
    return {}
  }
  const parsed = terminalAttachmentSnapshotsSchema.safeParse(parsedJson)
  if (!parsed.success || parsed.data.length === 0) return {}
  return { terminalAttachments: parsed.data }
}

export function toComment(row: typeof anchoredComments.$inferSelect): AnchoredComment {
  return {
    id: row.id,
    sessionId: row.sessionId,
    body: row.body,
    anchor: storedCommentAnchor(JSON.parse(row.anchorJson)),
    status: row.sentWithMessageId ? 'sent' : 'draft',
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.sentWithMessageId ? { sentWithMessageId: row.sentWithMessageId } : {}),
  }
}

export function toActivity(row: typeof agentRunActivities.$inferSelect): AgentActivity {
  return {
    id: row.id,
    sessionId: row.sessionId,
    runId: row.runId,
    agentId: row.agentId,
    nativeId: row.nativeId,
    kind: row.kind,
    title: row.title,
    detailRevision: row.detailRevision,
    status: row.status,
    segmentOrdinal: row.segmentOrdinal,
    sequence: row.sequence,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.toolName ? { toolName: row.toolName } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
  }
}

export function toMessageRoute(
  row: Pick<typeof conversationMessages.$inferSelect, 'routeKind' | 'routeAgentsJson'>,
): Pick<ConversationMessage, 'route'> | undefined {
  if (!row.routeKind || !row.routeAgentsJson) return undefined
  const agents: unknown = JSON.parse(row.routeAgentsJson)
  if (
    !Array.isArray(agents) ||
    agents.some((agent) => agent !== 'claude' && agent !== 'codex' && agent !== 'agy')
  )
    throw new Error('Conversation Message has an invalid persisted route.')
  if (row.routeKind === 'all') {
    const [firstAgentId, secondAgentId] = agents
    if (!firstAgentId || !secondAgentId || firstAgentId === secondAgentId)
      throw new Error('Conversation Message has an invalid all-Agent route.')
    return { route: { type: 'all', firstAgentId, secondAgentId } }
  }
  const [agentId] = agents
  if (!agentId) throw new Error('Conversation Message has no routed Agent.')
  return { route: { type: row.routeKind, agentId } }
}

export function truncateUtf16Safe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 0) return ''
  let end = maxChars
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return value.slice(0, end)
}

export function toNativeContext(row: typeof nativeAgentContexts.$inferSelect): NativeAgentContext {
  return {
    ...(row.permissionRequestsJson
      ? {
          permissionRequests: nativePermissionRequestSchema
            .array()
            .max(NATIVE_PERMISSION_REQUESTS)
            .parse(JSON.parse(row.permissionRequestsJson)),
        }
      : {}),
    sessionId: row.sessionId,
    roleId: row.roleId,
    agentId: row.agentId,
    ...(row.nativeSessionId ? { nativeSessionId: row.nativeSessionId } : {}),
    bindingGeneration: row.bindingGeneration,
    continuationState: row.continuationState,
    ...(row.executorId ? { executorId: row.executorId } : {}),
    ...(row.recoveryReason ? { recoveryReason: truncateUtf16Safe(row.recoveryReason, 240) } : {}),
    ...(row.recoveryAction ? { recoveryAction: row.recoveryAction } : {}),
    state: row.state,
    updatedAt: row.updatedAt,
    ...(row.lastRunId ? { lastRunId: row.lastRunId } : {}),
    ...(row.recoveryFailureKind ? { recoveryFailureKind: row.recoveryFailureKind } : {}),
    ...(row.recoveryFailureMessage
      ? { recoveryFailureMessage: truncateUtf16Safe(row.recoveryFailureMessage, 2048) }
      : {}),
    ...(row.rebuildMessageCount !== null ? { rebuildMessageCount: row.rebuildMessageCount } : {}),
    ...(row.rebuiltThroughSequence !== null
      ? { rebuiltThroughSequence: row.rebuiltThroughSequence }
      : {}),
  }
}

export function liveOriginSideChatTitles(
  repo: { readonly database: PactDrizzleDatabase },
  rows: ReadonlyArray<{ originSideChatJson?: string | null }>,
): Map<string, ProjectedSessionTitle> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!row.originSideChatJson) continue
    const parsed = originSideChatSchema.safeParse(JSON.parse(row.originSideChatJson))
    if (parsed.success) ids.add(parsed.data.sideChatId)
  }
  const titles = new Map<string, ProjectedSessionTitle>()
  if (ids.size === 0) return titles
  const uniqueIds = [...ids]
  for (let start = 0; start < uniqueIds.length; start += 200) {
    const chunk = uniqueIds.slice(start, start + 200)
    const fetched = repo.database
      .select({
        id: sessions.id,
        title: sessions.title,
        titleSource: sessions.titleSource,
      })
      .from(sessions)
      .where(inArray(sessions.id, chunk))
      .all()
    for (const entry of fetched) {
      titles.set(entry.id, projectSessionTitle(entry.title, entry.titleSource, 'side_chat'))
    }
  }
  return titles
}

export function liveProtectiveCheckpointIds(
  repo: { readonly database: PactDrizzleDatabase },
  rows: ReadonlyArray<{ sessionId: string; workspaceRestoreJson?: string | null }>,
): Set<string> {
  const idsBySession = new Map<string, Set<string>>()
  for (const row of rows) {
    if (!row.workspaceRestoreJson) continue
    try {
      const parsed = workspaceRestoreMessageMetaSchema.safeParse(
        JSON.parse(row.workspaceRestoreJson),
      )
      if (parsed.success && parsed.data.protectiveCheckpointId) {
        let set = idsBySession.get(row.sessionId)
        if (!set) {
          set = new Set()
          idsBySession.set(row.sessionId, set)
        }
        set.add(parsed.data.protectiveCheckpointId)
      }
    } catch {
      /* Ignore malformed metadata rows. */
    }
  }
  const existing = new Set<string>()
  for (const [sessionId, ids] of idsBySession) {
    const uniqueIds = [...ids]
    for (let start = 0; start < uniqueIds.length; start += 200) {
      const chunk = uniqueIds.slice(start, start + 200)
      const fetched = repo.database
        .select({ id: sessionCheckpoints.id })
        .from(sessionCheckpoints)
        .where(
          and(
            eq(sessionCheckpoints.sessionId, sessionId),
            eq(sessionCheckpoints.workspaceGeneration, workspaceGenerationFor(sessionId)),
            inArray(sessionCheckpoints.id, chunk),
          ),
        )
        .all()
      for (const entry of fetched) existing.add(entry.id)
    }
  }
  return existing
}

export function toProgressSteps(json: string | null | undefined): RunProgressStep[] | undefined {
  if (!json) return undefined
  try {
    const parsed = runProgressStepsSchema.safeParse(JSON.parse(json))
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function readProgressStepRunsForUsers(
  repo: { readonly database: PactDrizzleDatabase },
  sessionId: string,
  userMessageIds: readonly string[],
) {
  if (userMessageIds.length === 0) return []
  const session = repo.database
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (session?.parentSessionId) return []
  return repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        inArray(agentRuns.userMessageId, [...userMessageIds]),
        eq(agentRuns.roleId, 'lead'),
        isNull(agentRuns.delegationId),
        isNotNull(agentRuns.progressStepsJson),
      ),
    )
    .all()
}
