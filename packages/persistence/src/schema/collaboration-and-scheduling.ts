import { sql } from 'drizzle-orm'
import {
  blob,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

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
    inputSequence: integer('input_sequence').notNull().default(0),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('collaboration_tasks_session_id_idx').on(table.sessionId),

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
    index('workflow_turns_plan_body_id_idx').on(t.planBodyId),
    index('workflow_turns_report_body_id_idx').on(t.reportBodyId),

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
    index('conversation_input_batches_input_id_idx').on(t.inputId),
    index('conversation_input_batches_message_id_idx').on(t.messageId),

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
    bodySha256: text('body_sha256').notNull(),
    bodyDocumentJson: text('body_document_json'),
    state: text('state', {
      enum: ['pending_response', 'responded', 'awaiting_confirmation', 'resolved', 'withdrawn'],
    })
      .notNull()
      .default('pending_response'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.memberId] }),
    uniqueIndex('conversation_input_batch_members_ordinal_idx').on(t.batchId, t.ordinal),
    index('conversation_input_batch_members_state_idx').on(t.batchId, t.state, t.ordinal),
  ],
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
    index('conversation_run_source_refs_source_message_id_idx').on(t.sourceMessageId),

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
  (t) => [
    index('conversation_rebuild_source_refs_source_message_id_idx').on(t.sourceMessageId),
    primaryKey({ columns: [t.operationId, t.sourceMessageId] }),
  ],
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
    treeBlob: blob('tree_blob', { mode: 'buffer' }).notNull(),
    visibleText: text('visible_text').notNull(),
  },
  (t) => [
    check(
      'collaboration_markdown_pages_blob_check',
      sql.raw("typeof(tree_blob) = 'blob' AND length(tree_blob) BETWEEN 1 AND 40960"),
    ),

    primaryKey({ columns: [t.documentId, t.ordinal] }),
    index('collaboration_markdown_pages_range').on(t.documentId, t.visibleStart, t.visibleEnd),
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
    index('collaboration_inputs_input_id_idx').on(t.inputId),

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
