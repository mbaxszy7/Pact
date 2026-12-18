import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import {
  agentRuns,
  anchoredComments,
  conversationBodyInputs,
  conversationMessages,
  nativeRebuildOperations,
} from './conversation-and-runs.js'
import { sessions } from './projects-and-sessions.js'

export const collaborationTasks = sqliteTable(
  'collaboration_tasks',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    stateJson: text('state_json').notNull(),
    ledgerRevision: integer('ledger_revision').notNull().default(0),
    inputSequence: integer('input_sequence').notNull().default(0),
    processedWatermark: integer('processed_watermark').notNull().default(0),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('collaboration_tasks_active_session')
      .on(table.sessionId)
      .where(sql`${table.active} = 1`),
    index('collaboration_tasks_pending_workflow')
      .on(table.updatedAt, table.id)
      .where(
        sql`${table.active} = 1 AND json_extract(${table.stateJson}, '$.protocol') = 'native-workflow-v1' AND (json_extract(${table.stateJson}, '$.automation') = 'active' OR (json_extract(${table.stateJson}, '$.automation') = 'paused' AND json_extract(${table.stateJson}, '$.pauseReason') = 'limit' AND json_extract(${table.stateJson}, '$.kind') = 'plan' AND json_extract(${table.stateJson}, '$.stage') IN ('plan','reply'))) AND json_extract(${table.stateJson}, '$.status') IN ('waiting','ready')`,
      ),
  ],
)
/** One immutable user action, with a single Run binding; no receipt is a replay queue. */

export const collaborationActionReceipts = sqliteTable(
  'collaboration_action_receipts',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    clientNonce: text('client_nonce').notNull(),
    requestDigest: text('request_digest').notNull(),
    action: text('action').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    handoffId: text('handoff_id').notNull(),
    rootReceiptId: text('root_receipt_id').notNull(),
    basisJson: text('basis_json').notNull(),
    selectedFindingIdsJson: text('selected_finding_ids_json'),
    state: text('state', {
      enum: ['available', 'bound', 'settled', 'unknown', 'not_sent', 'cancelled'],
    }).notNull(),
    boundRunId: text('bound_run_id').references(() => agentRuns.id),
    reviewState: text('review_state', { enum: ['pending', 'fulfilled', 'not_required'] }),
    reviewRunId: text('review_run_id').references(() => agentRuns.id),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('collaboration_action_receipts_nonce').on(t.sessionId, t.clientNonce),
    uniqueIndex('collaboration_action_receipts_handoff')
      .on(t.handoffId)
      .where(sql`${t.active} = 1`),
    uniqueIndex('collaboration_action_receipts_run').on(t.boundRunId),
    index('collaboration_action_receipts_session_state').on(t.sessionId, t.state),
    index('collaboration_action_receipts_task_state').on(t.taskId, t.state),
    index('collaboration_action_receipts_pending_review')
      .on(t.taskId, t.id)
      .where(sql`${t.reviewState} = 'pending'`),
    uniqueIndex('collaboration_action_receipts_review_run').on(t.reviewRunId),
    index('collaboration_action_receipts_unsettled')
      .on(t.id)
      .where(sql`${t.boundRunId} IS NOT NULL AND ${t.state} IN ('bound', 'unknown')`),
  ],
)

/** Native workflow turns bind small metadata to an immutable host-owned root. */
export const workflowTurns = sqliteTable(
  'workflow_turns',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    stage: text('stage', {
      enum: [
        'plan',
        'plan_review',
        'implement',
        'code_review',
        'collaborate',
        'respond',
        'repair',
        'reply',
      ],
    }).notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    inputSequence: integer('input_sequence').notNull(),
    taskRevision: integer('task_revision').notNull().default(0),
    authorizationJson: text('authorization_json').notNull(),
    stateJson: text('state_json').notNull(),
    planBodyId: text('plan_body_id').references(() => conversationBodyInputs.id),
    planNativeId: text('plan_native_id'),
    verdict: text('verdict', {
      enum: ['accepted', 'changes_requested', 'needs_user', 'incomplete'],
    }),
    verdictConflict: integer('verdict_conflict', { mode: 'boolean' }).notNull().default(false),
    reservation: text('reservation', {
      enum: ['discussionRounds', 'reviewCycles', 'repairAttempts'],
    }),
    reportBodyId: text('report_body_id').references(() => conversationBodyInputs.id),
    applied: integer('applied', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('workflow_turns_task_created_idx').on(t.taskId, t.createdAt),
    index('workflow_turns_task_stage_revision_idx').on(t.taskId, t.stage, t.taskRevision),
  ],
)

/** Settled structured findings bound 1-to-1 to a completed independent review Turn. */
export const workflowReviewFindings = sqliteTable('workflow_review_findings', {
  runId: text('run_id')
    .primaryKey()
    .references(() => workflowTurns.runId, { onDelete: 'cascade' }),
  findingsJson: text('findings_json').notNull(),
  totalCount: integer('total_count').notNull(),
  blockingCount: integer('blocking_count').notNull(),
  truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
  droppedCount: integer('dropped_count').notNull().default(0),
  settledJournalSeq: integer('settled_journal_seq'),
  createdAt: text('created_at').notNull(),
})

export const collaborationTurns = sqliteTable(
  'collaboration_turns',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    stateJson: text('state_json').notNull(),
    resultJson: text('result_json'),
    completedFailureRevision: integer('completed_failure_revision'),
    pendingEnvelopeBodyId: text('pending_envelope_body_id').references(
      () => conversationBodyInputs.id,
    ),
    nativeEnvelopeBodyId: text('native_envelope_body_id').references(
      () => conversationBodyInputs.id,
    ),
    answerProjectionBodyId: text('answer_projection_body_id').references(
      () => conversationBodyInputs.id,
    ),
  },
  (table) => [index('collaboration_turns_task').on(table.taskId)],
)

/** Run authorization is immutable; the mutable Turn projection is never its basis. */

export const collaborationTurnAuthorizations = sqliteTable(
  'collaboration_turn_authorizations',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    duty: text('duty').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    inputWatermark: integer('input_watermark').notNull(),
    inputSequence: integer('input_sequence').notNull(),
    inputBatchId: text('input_batch_id'),
    basisJson: text('basis_json').notNull(),
    authorizationJson: text('authorization_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('collaboration_turn_authorizations_task_idx').on(t.taskId, t.createdAt)],
)

export const collaborationTodos = sqliteTable(
  'collaboration_todos',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    todoId: text('todo_id').notNull(),
    revision: integer('revision').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', { enum: ['opinion', 'decision', 'information'] }).notNull(),
    status: text('status', { enum: ['open', 'awaiting_review', 'done'] }).notNull(),
    titlePreview: text('title_preview').notNull(),
    author: text('author', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    sourceRunId: text('source_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    documentJson: text('document_json').notNull(),
    documentId: text('document_id').notNull(),
    contentDocumentJson: text('content_document_json').notNull(),
    contentDocumentId: text('content_document_id').notNull(),
    reasonDocumentJson: text('reason_document_json'),
    reasonDocumentId: text('reason_document_id'),
    resolutionKind: text('resolution_kind', {
      enum: ['resolved', 'merged', 'not_adopted', 'withdrawn'],
    }),
    mergedInto: text('merged_into'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    questionJson: text('question_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    confirmedBy: text('confirmed_by', { enum: ['claude', 'codex', 'agy'] }),
    confirmedRunId: text('confirmed_run_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.todoId] }),
    uniqueIndex('collaboration_todos_task_ordinal_idx').on(t.taskId, t.ordinal),
    index('collaboration_todos_task_status_ordinal_idx').on(t.taskId, t.status, t.ordinal),
    index('collaboration_todos_question_idx').on(t.taskId, t.questionId, t.questionRevision),
  ],
)

export const collaborationTodoRevisions = sqliteTable(
  'collaboration_todo_revisions',
  {
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    todoId: text('todo_id').notNull(),
    revision: integer('revision').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind', { enum: ['opinion', 'decision', 'information'] }).notNull(),
    status: text('status', { enum: ['open', 'awaiting_review', 'done'] }).notNull(),
    titlePreview: text('title_preview').notNull(),
    author: text('author', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    sourceRunId: text('source_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    documentJson: text('document_json').notNull(),
    documentId: text('document_id').notNull(),
    contentDocumentJson: text('content_document_json').notNull(),
    contentDocumentId: text('content_document_id').notNull(),
    reasonDocumentJson: text('reason_document_json'),
    reasonDocumentId: text('reason_document_id'),
    resolutionKind: text('resolution_kind', {
      enum: ['resolved', 'merged', 'not_adopted', 'withdrawn'],
    }),
    mergedInto: text('merged_into'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    questionJson: text('question_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    confirmedBy: text('confirmed_by', { enum: ['claude', 'codex', 'agy'] }),
    confirmedRunId: text('confirmed_run_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.todoId, t.revision] }),
    index('collaboration_todo_revisions_snapshot_idx').on(
      t.taskId,
      t.todoId,
      t.ledgerRevision,
      t.revision,
    ),
    index('collaboration_todo_revisions_frozen_page_idx').on(t.taskId, t.ordinal, t.ledgerRevision),
    index('collaboration_todo_revisions_document_idx').on(t.taskId, t.documentId, t.ledgerRevision),
    index('collaboration_todo_revisions_reason_idx').on(
      t.taskId,
      t.reasonDocumentId,
      t.ledgerRevision,
    ),
    index('collaboration_todo_revisions_content_idx').on(
      t.taskId,
      t.contentDocumentId,
      t.ledgerRevision,
    ),
  ],
)

/** One Send freezes all persisted draft members, independently of Renderer paging. */

export const conversationInputBatches = sqliteTable(
  'conversation_input_batches',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    clientMessageId: text('client_message_id').notNull(),
    commentsRevision: integer('comments_revision').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    /** Prepared retains the frozen default actor; only Run admission binds the recipient. */
    dispatchState: text('dispatch_state', {
      enum: ['prepared', 'paused', 'superseded', 'cancelled', 'dispatched'],
    }),
    dispatchMetadataJson: text('dispatch_metadata_json'),
    dispatchInformationJson: text('dispatch_information_json'),
    userInformationDocumentJson: text('user_information_document_json'),
    runId: text('run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
    messageId: text('message_id').references(() => conversationMessages.id, {
      onDelete: 'cascade',
    }),
    inputId: text('input_id').references(() => conversationBodyInputs.id),
    memberCount: integer('member_count').notNull(),
    bodyDocumentJson: text('body_document_json'),
    bodyState: text('body_state', {
      enum: ['pending_response', 'responded', 'awaiting_confirmation', 'resolved', 'withdrawn'],
    })
      .notNull()
      .default('pending_response'),
    state: text('state', { enum: ['open', 'closed'] })
      .notNull()
      .default('open'),
    createdAt: text('created_at').notNull(),
    closedAt: text('closed_at'),
  },
  (t) => [
    uniqueIndex('conversation_input_batches_nonce_idx').on(t.sessionId, t.clientMessageId),
    uniqueIndex('conversation_input_batches_task_sequence_idx').on(t.taskId, t.sequence),
    index('conversation_input_batches_task_state_sequence_idx').on(t.taskId, t.state, t.sequence),
    index('conversation_input_batches_run_idx').on(t.runId),
    uniqueIndex('conversation_input_batches_preparing_session_idx')
      .on(t.sessionId)
      .where(sql`${t.dispatchState} = 'prepared'`),
    uniqueIndex('conversation_input_batches_paused_session_idx')
      .on(t.sessionId)
      .where(sql`${t.dispatchState} = 'paused'`),
  ],
)

export const conversationInputBatchMembers = sqliteTable(
  'conversation_input_batch_members',
  {
    batchId: text('batch_id')
      .notNull()
      .references(() => conversationInputBatches.id, { onDelete: 'cascade' }),
    memberId: text('member_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    commentId: text('comment_id')
      .notNull()
      .references(() => anchoredComments.id, { onDelete: 'restrict' }),
    commentRevision: integer('comment_revision').notNull(),
    anchorJson: text('anchor_json').notNull(),
    anchorDocumentJson: text('anchor_document_json'),
    sourceTaskId: text('source_task_id'),
    sourceTodoId: text('source_todo_id'),
    questionId: text('question_id'),
    questionRevision: integer('question_revision'),
    bodySha256: text('body_sha256').notNull(),
    bodyDocumentJson: text('body_document_json'),
    answerResolver: text('answer_resolver', { enum: ['claude', 'codex', 'agy'] }),
    state: text('state', {
      enum: ['pending_response', 'responded', 'awaiting_confirmation', 'resolved', 'withdrawn'],
    })
      .notNull()
      .default('pending_response'),
    responseRunId: text('response_run_id'),
    responseDocumentJson: text('response_document_json'),
    todoId: text('todo_id'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.memberId] }),
    uniqueIndex('conversation_input_batch_members_ordinal_idx').on(t.batchId, t.ordinal),
    index('conversation_input_batch_members_state_idx').on(t.batchId, t.state, t.ordinal),
    index('conversation_input_batch_members_question_idx').on(
      t.sourceTaskId,
      t.sourceTodoId,
      t.questionId,
      t.questionRevision,
      t.state,
    ),
  ],
)

export const collaborationRequiredInputMembers = sqliteTable(
  'collaboration_required_input_members',
  {
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    batchId: text('batch_id')
      .notNull()
      .references(() => conversationInputBatches.id, { onDelete: 'cascade' }),
    memberId: text('member_id').notNull(),
    inputRevision: integer('input_revision').notNull().default(0),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.runId, t.batchId, t.memberId] })],
)

/** Frozen quoted-source access for ordinary, collaboration, handoff, and rebuilt Runs. */

export const conversationRunSourceRefs = sqliteTable(
  'conversation_run_source_refs',
  {
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    sourceMessageId: text('source_message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    sourceRevision: integer('source_revision').notNull(),
    batchId: text('batch_id').references(() => conversationInputBatches.id, {
      onDelete: 'cascade',
    }),
    documentsJson: text('documents_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.sourceMessageId] }),
    index('conversation_run_source_refs_batch_idx').on(t.runId, t.batchId),
  ],
)

export const conversationRebuildSourceRefs = sqliteTable(
  'conversation_rebuild_source_refs',
  {
    operationId: text('operation_id')
      .notNull()
      .references(() => nativeRebuildOperations.id, { onDelete: 'cascade' }),
    sourceMessageId: text('source_message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    sourceRevision: integer('source_revision').notNull(),
    batchId: text('batch_id').references(() => conversationInputBatches.id, {
      onDelete: 'cascade',
    }),
    documentsJson: text('documents_json').notNull(),
  },
  (t) => [primaryKey({ columns: [t.operationId, t.sourceMessageId] })],
)

export const collaborationReviewFacts = sqliteTable(
  'collaboration_review_facts',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    reviewer: text('reviewer', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    phase: text('phase', { enum: ['plan', 'code'] }).notNull(),
    basisJson: text('basis_json').notNull(),
    ledgerRevision: integer('ledger_revision').notNull(),
    inputWatermark: integer('input_watermark').notNull(),
    verdict: text('verdict').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('collaboration_review_facts_run_idx').on(t.runId),
    index('collaboration_review_facts_task_phase_idx').on(t.taskId, t.phase, t.createdAt),
  ],
)

export const collaborationResultApplications = sqliteTable(
  'collaboration_result_applications',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    resultId: text('result_id').notNull(),
    manifestJson: text('manifest_json').notNull(),
    sourceJson: text('source_json').notNull(),
    digest: text('digest').notNull(),
    state: text('state', { enum: ['archived', 'applied', 'invalid', 'stale'] })
      .notNull()
      .default('archived'),
    settlementRevision: integer('settlement_revision'),
    reason: text('reason'),
    createdAt: text('created_at').notNull(),
    appliedAt: text('applied_at'),
  },
  (t) => [uniqueIndex('collaboration_result_applications_identity_idx').on(t.taskId, t.resultId)],
)

export const collaborationResultOperations = sqliteTable(
  'collaboration_result_operations',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationResultApplications.runId, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    todoId: text('todo_id').notNull(),
    expectedRevision: integer('expected_revision').notNull(),
    operation: text('operation').notNull(),
    titlePreview: text('title_preview').notNull(),
    documentJson: text('document_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.ordinal] }),
    uniqueIndex('collaboration_result_operations_todo_idx').on(t.runId, t.todoId),
  ],
)

export const collaborationResultInputResponses = sqliteTable(
  'collaboration_result_input_responses',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationResultApplications.runId, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    memberId: text('member_id').notNull(),
    disposition: text('disposition').notNull(),
    todoId: text('todo_id'),
    documentJson: text('document_json').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.batchId, t.memberId] })],
)

export const collaborationMarkdownPages = sqliteTable(
  'collaboration_markdown_pages',
  {
    documentId: text('document_id')
      .notNull()
      .references(() => conversationBodyInputs.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    visibleStart: integer('visible_start').notNull(),
    visibleEnd: integer('visible_end').notNull(),
    treeJson: text('tree_json').notNull(),
    visibleText: text('visible_text').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.documentId, t.ordinal] }),
    index('collaboration_markdown_pages_range').on(t.documentId, t.visibleStart, t.visibleEnd),
  ],
)

export const collaborationReportItems = sqliteTable(
  'collaboration_report_items',
  {
    runId: text('run_id')
      .notNull()
      .references(() => collaborationTurns.runId, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    itemId: text('item_id').notNull(),
    category: text('category', { enum: ['blocking', 'suggestion', 'decision'] }).notNull(),
    disposition: text('disposition', {
      enum: ['open', 'addressed', 'declined', 'needs_user'],
    }).notNull(),
    documentJson: text('document_json').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.ordinal] }),
    uniqueIndex('collaboration_report_items_identity').on(t.runId, t.itemId),
  ],
)

export const collaborationInputs = sqliteTable(
  'collaboration_inputs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    anchorRunId: text('anchor_run_id').notNull(),
    inputId: text('input_id')
      .notNull()
      .references(() => conversationBodyInputs.id),
    metadataJson: text('metadata_json').notNull(),
    digest: text('digest').notNull(),
    actor: text('actor', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    policy: text('policy', { enum: ['immediate_safe_point', 'next_round'] }).notNull(),
    state: text('state', { enum: ['accepted', 'blocked', 'cancelled', 'materialized'] }).notNull(),
    materializedRunId: text('materialized_run_id'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    queueState: text('queue_state', {
      enum: ['queued', 'paused', 'dispatching', 'unknown', 'returned', 'removed', 'delivered'],
    })
      .notNull()
      .default('queued'),
    queueReason: text('queue_reason'),
    queueRevision: integer('queue_revision').notNull().default(0),
    preview: text('preview').notNull().default(''),
  },
  (t) => [
    uniqueIndex('collaboration_inputs_pending_session')
      .on(t.sessionId)
      .where(sql`${t.state} IN ('accepted','blocked')`),
    index('collaboration_inputs_state').on(t.state, t.createdAt),
    index('collaboration_inputs_session_created').on(t.sessionId, t.createdAt),
  ],
)

/** Durable queue operation receipts and append-only same-Run input grants. */

export const conversationQueueOperations = sqliteTable(
  'conversation_queue_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    inputId: text('input_id').references(() => collaborationInputs.id),
    kind: text('kind', { enum: ['enabled', 'resume', 'remove', 'return', 'steer'] }).notNull(),
    state: text('state', {
      enum: [
        'complete',
        'returned',
        'installed',
        'consumed',
        'prepared',
        'possibly_sent',
        'accepted',
        'unknown',
        'refused',
      ],
    }).notNull(),
    expectedRevision: integer('expected_revision').notNull(),
    claimId: text('claim_id'),
    claimExpectedCommentsRevision: integer('claim_expected_comments_revision'),
    installedCommentsRevision: integer('installed_comments_revision'),
    enabled: integer('enabled', { mode: 'boolean' }),
    targetRunId: text('target_run_id').references(() => agentRuns.id),
    bindingGeneration: integer('binding_generation'),
    nativeTurnId: text('native_turn_id'),
    executorId: text('executor_id'),
    inputRevision: integer('input_revision'),
    resultNonce: text('result_nonce'),
    inputScopeJson: text('input_scope_json'),
    candidateCarrierJson: text('candidate_carrier_json'),
    batchId: text('batch_id').references(() => conversationInputBatches.id),
    messageId: text('message_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('conversation_queue_operations_session_idx').on(t.sessionId, t.createdAt),
    index('conversation_queue_operations_run_idx').on(t.targetRunId, t.inputRevision),
    index('conversation_queue_operations_kind_state_idx').on(t.kind, t.state, t.createdAt),
    index('conversation_queue_operations_input_kind_idx').on(t.inputId, t.kind, t.createdAt),
    index('conversation_queue_operations_active_grant_idx')
      .on(t.targetRunId, t.inputRevision)
      .where(
        sql`${t.kind} = 'steer' AND ${t.state} IN ('prepared','possibly_sent','accepted','consumed','unknown')`,
      ),
    uniqueIndex('conversation_queue_operations_returned_idx')
      .on(t.sessionId)
      .where(sql`${t.state} IN ('returned','installed')`),
  ],
)
