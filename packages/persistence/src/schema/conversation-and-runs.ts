import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

import { resultDeliveryStates, runPurposes } from '@pact/contracts'

import { conversationImageAssets } from './foundation.js'
import { sessions } from './projects-and-sessions.js'

export const conversationMessages = sqliteTable(
  'conversation_messages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    runId: text('run_id'),
    replyToMessageId: text('reply_to_message_id'),
    isVisible: integer('is_visible', { mode: 'boolean' }).notNull().default(true),
    role: text('role', { enum: ['user', 'assistant', 'system'] }).notNull(),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }),
    roleId: text('role_id'),
    roleSlug: text('role_slug'),
    roleDisplayName: text('role_display_name'),
    roleCapability: text('role_capability', { enum: ['read_only', 'write'] }),
    rolePersistence: text('role_persistence', { enum: ['persistent', 'ephemeral_cold'] }),
    contextMode: text('context_mode', {
      enum: ['clean_brief', 'incremental_handoff', 'brief_on_demand'],
    }),
    delegationId: text('delegation_id'),
    fanoutBatchId: text('fanout_batch_id'),
    routeKind: text('route_kind', { enum: ['primary', 'agent', 'all'] }),
    routeAgentsJson: text('route_agents_json'),
    skillInvocationJson: text('skill_invocation_json'),
    routePendingAgentId: text('route_pending_agent_id', { enum: ['claude', 'codex', 'agy'] }),
    sourceMessageId: text('source_message_id'),
    originSideChatJson: text('origin_side_chat_json'),
    originCrossSessionJson: text('origin_cross_session_json'),
    workspaceRestoreJson: text('workspace_restore_json'),
    terminalAttachmentsJson: text('terminal_attachments_json'),
    conversationAttachmentsJson: text('conversation_attachments_json'),
    content: text('content').notNull(),
    contentBytes: integer('content_bytes').notNull().default(0),
    contentChars: integer('content_chars').notNull().default(0),
    finalSegmentOffset: integer('final_segment_offset'),
    contentRevision: integer('content_revision').notNull().default(0),
    state: text('state', { enum: ['complete', 'streaming', 'incomplete'] }).notNull(),
    sequence: integer('sequence').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('conversation_messages_session_sequence_unique').on(
      table.sessionId,
      table.sequence,
    ),
    index('conversation_messages_session_role_state_sequence_idx').on(
      table.sessionId,
      table.role,
      table.state,
      table.sequence,
    ),
    index('conversation_messages_run_role_idx').on(
      table.runId,
      table.role,
      table.sequence,
      table.isVisible,
    ),
    index('conversation_messages_native_complete_idx')
      .on(table.runId, table.id)
      .where(
        sql`${table.role} = 'assistant' AND ${table.isVisible} = 1 AND ${table.state} = 'complete' AND length(${table.content}) > 0`,
      ),
    index('conversation_messages_session_visible_sequence_idx').on(
      table.sessionId,
      table.isVisible,
      table.sequence,
    ),
    index('conversation_messages_archived_background_idx')
      .on(table.sessionId, table.sequence)
      .where(
        sql`${table.isVisible} = 0 AND ${table.role} = 'assistant' AND ${table.runId} IS NULL AND ${table.sourceMessageId} IS NOT NULL`,
      ),
    uniqueIndex('conversation_messages_visible_segment_reply_unique')
      .on(table.runId, table.replyToMessageId)
      .where(
        sql`${table.role} = 'assistant' AND ${table.isVisible} = 1 AND ${table.runId} IS NOT NULL`,
      ),
    index('conversation_messages_session_role_idx')
      .on(table.sessionId, table.roleId, table.sequence)
      .where(sql`${table.roleId} IS NOT NULL`),
    index('conversation_messages_pending_route_idx')
      .on(table.routePendingAgentId, table.sessionId)
      .where(sql`${table.routePendingAgentId} IS NOT NULL`),
  ],
)

export const agentRuns = sqliteTable(
  'agent_runs',
  {
    runPurpose: text('run_purpose', { enum: runPurposes }).notNull().default('ordinary'),
    handoffCursorSequence: integer('handoff_cursor_sequence'),
    collaborationTaskId: text('collaboration_task_id'),
    collaborationKind: text('collaboration_kind', { enum: ['plan', 'build', 'review'] }),
    collaborationStage: text('collaboration_stage', {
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
    }),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    userMessageId: text('user_message_id').notNull(),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    roleId: text('role_id').notNull().default('lead'),
    roleSlug: text('role_slug'),
    roleDisplayName: text('role_display_name'),
    roleCapability: text('role_capability', { enum: ['read_only', 'write'] }),
    rolePersistence: text('role_persistence', { enum: ['persistent', 'ephemeral_cold'] })
      .notNull()
      .default('persistent'),
    turnWriteAccess: text('turn_write_access', { enum: ['read_only', 'write'] })
      .notNull()
      .default('write'),
    contextMode: text('context_mode', {
      enum: ['clean_brief', 'incremental_handoff', 'brief_on_demand'],
    }).notNull(),
    delegationId: text('delegation_id'),
    resumeFromRunId: text('resume_from_run_id'),
    nativeThreadPersisted: integer('native_thread_persisted', { mode: 'boolean' })
      .notNull()
      .default(false),
    fanoutBatchId: text('fanout_batch_id'),
    status: text('status', {
      enum: ['starting', 'running', 'recovering', 'completed', 'failed', 'interrupted'],
    }).notNull(),
    attemptCount: integer('attempt_count').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    model: text('model'),
    permissionMode: text('permission_mode', { enum: ['native', 'ask', 'auto', 'full'] })
      .notNull()
      .default('native'),
    effort: text('effort'),
    speed: text('speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    observedSpeed: text('observed_speed', { enum: ['standard', 'fast'] }),
    speedDetail: text('speed_detail'),
    nativeSessionId: text('native_session_id'),
    nativeTurnId: text('native_turn_id'),
    nativeInputIdsJson: text('native_input_ids_json').notNull().default('[]'),
    forkSourceRunId: text('fork_source_run_id'),
    bindingGeneration: integer('binding_generation').notNull().default(1),
    executorId: text('executor_id'),
    controlDisposition: text('control_disposition', { enum: ['retained', 'abandoned'] })
      .notNull()
      .default('retained'),
    dispatchPhase: text('dispatch_phase', {
      enum: ['not_sent', 'possibly_sent', 'accepted', 'ended', 'rejected'],
    })
      .notNull()
      .default('not_sent'),
    nativeOutcome: text('native_outcome', { enum: ['completed', 'failed', 'interrupted'] }),
    nativeEffectsState: text('native_effects_state', {
      enum: ['not_dispatched', 'pending', 'settled', 'unknown'],
    })
      .notNull()
      .default('unknown'),
    nativeEffectsReason: text('native_effects_reason'),
    workspaceRecordingUnavailableReason: text('workspace_recording_unavailable_reason'),
    reexecutedFromRunId: text('reexecuted_from_run_id'),
    reexecutionOperationId: text('reexecution_operation_id'),
    automaticRecoveryRevoked: integer('automatic_recovery_revoked', { mode: 'boolean' })
      .notNull()
      .default(false),
    failureKind: text('failure_kind', {
      enum: [
        'transient_transport',
        'agent_process_crash',
        'authentication_required',
        'quota_or_rate_limit',
        'runtime_incompatible',
        'native_session_occupied',
        'protocol_error',
        'response_too_large',
        'permission_blocked',
        'unknown_delivery',
        'context_resume_failed',
        'context_limit',
        'user_stopped',
        'lead_cancelled',
      ],
    }),
    failureMessage: text('failure_message'),
    handoffSourceIds: text('handoff_source_ids').notNull().default('[]'),
    handoffMessageCount: integer('handoff_message_count').notNull().default(0),
    leadHandoffProposalJson: text('lead_handoff_proposal_json'),
    leadHandoffState: text('lead_handoff_state', {
      enum: ['pending', 'handed_off', 'dismissed', 'superseded'],
    }),
    codeTrailJson: text('code_trail_json'),
    workspaceChangesJson: text('workspace_changes_json'),
    progressStepsJson: text('progress_steps_json'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    contextUsedTokens: integer('context_used_tokens'),
    contextWindowTokens: integer('context_window_tokens'),
    durationMs: integer('duration_ms'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    workspaceGeneration: integer('workspace_generation').notNull().default(0),
  },
  (table) => [
    check(
      'agent_runs_proposal_size_check',
      sql.raw(
        'lead_handoff_proposal_json IS NULL OR length(CAST(lead_handoff_proposal_json AS BLOB)) <= 4096',
      ),
    ),
    check(
      'agent_runs_handoff_state_check',
      sql.raw(
        "lead_handoff_state IS NULL OR lead_handoff_state IN ('pending','handed_off','dismissed','superseded')",
      ),
    ),

    index('agent_runs_code_trail_idx')
      .on(table.sessionId, sql`json_extract(${table.codeTrailJson}, '$.trailId')`)
      .where(sql`${table.codeTrailJson} IS NOT NULL AND json_valid(${table.codeTrailJson})`),
    uniqueIndex('agent_runs_one_active_exclusive_per_session')
      .on(table.sessionId)
      .where(
        sql`${table.status} IN ('starting', 'running', 'recovering') AND ${table.controlDisposition} <> 'abandoned' AND (${table.fanoutBatchId} IS NULL OR ${table.turnWriteAccess} <> 'read_only') AND NOT (${table.roleId} = 'lead' AND ${table.rolePersistence} = 'persistent' AND ${table.runPurpose} = 'ordinary' AND ${table.turnWriteAccess} = 'read_only' AND ${table.collaborationTaskId} IS NULL AND ${table.delegationId} IS NULL) AND NOT (${table.runPurpose} = 'delegated_specialist' AND ${table.delegationId} IS NOT NULL AND ${table.roleId} <> 'lead' AND ${table.roleCapability} IS 'read_only' AND ${table.rolePersistence} = 'ephemeral_cold' AND ${table.turnWriteAccess} = 'read_only')`,
      ),
    uniqueIndex('agent_runs_one_persistent_lead')
      .on(table.sessionId)
      .where(
        sql`${table.status} IN ('starting','running','recovering') AND ${table.controlDisposition} <> 'abandoned' AND ${table.roleId}='lead' AND ${table.rolePersistence}='persistent'`,
      ),
    index('agent_runs_active_per_session_idx')
      .on(table.sessionId)
      .where(
        sql`${table.status} IN ('starting', 'running', 'recovering') AND ${table.controlDisposition} <> 'abandoned'`,
      ),
    index('agent_runs_fanout_batch_idx')
      .on(table.sessionId, table.fanoutBatchId)
      .where(sql`${table.fanoutBatchId} IS NOT NULL`),
    index('agent_runs_session_created_idx').on(table.sessionId, table.createdAt),
    index('agent_runs_session_unsettled_work_idx')
      .on(table.sessionId)
      .where(
        sql`(${table.status} IN ('starting', 'running', 'recovering') AND ${table.controlDisposition} <> 'abandoned') OR ${table.nativeEffectsState} IN ('pending', 'unknown')`,
      ),
    index('agent_runs_native_quit_unsettled_idx')
      .on(table.sessionId)
      .where(
        sql`${table.forkSourceRunId} IS NULL AND ((${table.status} IN ('starting', 'running', 'recovering') AND ${table.controlDisposition} <> 'abandoned') OR ${table.nativeEffectsState} IN ('pending', 'unknown') OR (${table.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${table.nativeOutcome} IS NULL))`,
      ),
    index('agent_runs_cold_output_recovery_idx')
      .on(table.sessionId, table.createdAt)
      .where(
        sql`${table.rolePersistence} = 'ephemeral_cold' AND ${table.forkSourceRunId} IS NULL AND ${table.controlDisposition} <> 'abandoned' AND ${table.status} = 'interrupted' AND ${table.dispatchPhase} = 'ended' AND ${table.nativeOutcome} = 'completed'`,
      ),

    index('agent_runs_session_agent_native_session_idx')
      .on(table.sessionId, table.agentId, table.nativeSessionId)
      .where(sql`${table.nativeSessionId} IS NOT NULL`),
    index('agent_runs_native_generation_latest_idx').on(
      table.sessionId,
      table.agentId,
      table.bindingGeneration,
      table.createdAt,
    ),
    index('agent_runs_native_unacknowledged_idx')
      .on(table.sessionId, table.agentId, table.createdAt)
      .where(
        sql`${table.forkSourceRunId} IS NULL AND ${table.controlDisposition} <> 'abandoned' AND ${table.dispatchPhase} IN ('possibly_sent', 'accepted') AND ${table.status} IN ('failed', 'interrupted', 'recovering') AND ${table.nativeOutcome} IS NULL`,
      ),
    index('agent_runs_user_created_idx').on(table.userMessageId, table.createdAt, table.id),
    index('agent_runs_user_artifacts_idx')
      .on(table.userMessageId, table.agentId, table.createdAt, table.id)
      .where(
        sql`${table.workspaceChangesJson} IS NOT NULL OR ${table.controlDisposition} = 'abandoned'`,
      ),
    index('agent_runs_session_pending_handoff_idx')
      .on(table.sessionId)
      .where(sql`${table.leadHandoffState} = 'pending'`),
    uniqueIndex('agent_runs_reexecution_operation_idx')
      .on(table.reexecutionOperationId)
      .where(sql`${table.reexecutionOperationId} IS NOT NULL`),
    index('agent_runs_session_agent_accepted_idx')
      .on(table.sessionId, table.agentId, table.createdAt)
      .where(sql`${table.nativeTurnId} IS NOT NULL`),
    index('agent_runs_user_agent_accepted_idx')
      .on(table.userMessageId, table.agentId)
      .where(sql`${table.nativeTurnId} IS NOT NULL`),
    index('agent_runs_native_role_latest_idx').on(table.sessionId, table.roleId, table.createdAt),
    index('agent_runs_native_role_generation_latest_idx').on(
      table.sessionId,
      table.roleId,
      table.bindingGeneration,
      table.createdAt,
    ),
    index('agent_runs_native_role_unacknowledged_idx')
      .on(table.sessionId, table.roleId, table.createdAt)
      .where(
        sql`${table.forkSourceRunId} IS NULL AND ${table.controlDisposition} <> 'abandoned' AND ${table.dispatchPhase} IN ('possibly_sent', 'accepted') AND ${table.status} IN ('failed', 'interrupted', 'recovering') AND ${table.nativeOutcome} IS NULL`,
      ),
    index('agent_runs_user_role_artifacts_idx')
      .on(table.userMessageId, table.roleId, table.createdAt, table.id)
      .where(
        sql`${table.workspaceChangesJson} IS NOT NULL OR ${table.controlDisposition} = 'abandoned'`,
      ),
    index('agent_runs_delegation_idx')
      .on(table.delegationId)
      .where(sql`${table.delegationId} IS NOT NULL`),
  ],
)

/** Presentation cut points; bodies and Comment identity remain ordinary Message sources. */
export const conversationOutputSnapshots = sqliteTable(
  'conversation_output_snapshots',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    afterMessageId: text('after_message_id')
      .notNull()
      .references(() => conversationMessages.id),
    sourceMessageId: text('source_message_id').references(() => conversationMessages.id),
    sourceSequence: integer('source_sequence'),
    afterSequence: integer('after_sequence').notNull().default(0),
    hasBody: integer('has_body', { mode: 'boolean' }).notNull().default(false),
    frozen: integer('frozen', { mode: 'boolean' }).notNull().default(false),
    prefixChars: integer('prefix_chars').notNull().default(0),
    seamChars: integer('seam_chars').notNull().default(0),
    frozenAt: text('frozen_at'),
    contextSequence: integer('context_sequence').notNull(),
    contextRank: integer('context_rank').notNull(),
  },
  (table) => [
    index('conversation_output_snapshots_after_message_id_idx').on(table.afterMessageId),

    primaryKey({ columns: [table.runId, table.ordinal] }),
    uniqueIndex('conversation_output_snapshots_source_unique').on(table.sourceMessageId),
    index('conversation_output_snapshots_session_idx').on(table.sessionId, table.runId),
    index('conversation_output_snapshots_source_order_idx').on(
      table.sessionId,
      table.sourceSequence,
      table.sourceMessageId,
    ),
    index('conversation_output_snapshots_input_order_idx').on(
      table.sessionId,
      table.afterSequence,
      table.runId,
    ),
    index('conversation_output_snapshots_context_order_idx')
      .on(table.sessionId, table.contextSequence, table.runId)
      .where(sql`${table.ordinal}=0`),
  ],
)

export const conversationMessageImages = sqliteTable(
  'conversation_message_images',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    imageId: text('image_id')
      .notNull()
      .references(() => conversationImageAssets.id),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.ordinal] }),
    uniqueIndex('conversation_message_images_unique_idx').on(t.messageId, t.imageId),
    index('conversation_message_images_asset_idx').on(t.imageId),
  ],
)

/** Ordered temporary inputs and sealed answer versions; referenced versions survive cleanup. */

export const conversationBodyInputs = sqliteTable(
  'conversation_body_inputs',
  {
    projectionBasis: text('projection_basis', {
      enum: ['markdown-visible-v2', 'plain-visible-v1'],
    }),
    projectionPages: integer('projection_pages'),
    sourceRunId: text('source_run_id').references(() => agentRuns.id),
    pendingReceiptId: text('pending_receipt_id'),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    clientMessageId: text('client_message_id').notNull(),
    ownerKey: text('owner_key').notNull(),
    purpose: text('purpose', { enum: ['input', 'answer', 'collaboration', 'cutoff'] }).notNull(),
    bytes: integer('bytes').notNull().default(0),
    chars: integer('chars').notNull().default(0),
    parts: integer('parts').notNull().default(0),
    sealed: integer('sealed', { mode: 'boolean' }).notNull().default(false),
    hash: text('hash'),
    committedMessageId: text('committed_message_id').references(() => conversationMessages.id, {
      onDelete: 'cascade',
    }),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('conversation_body_inputs_session_id_idx').on(table.sessionId),
    index('conversation_body_inputs_source_run_id_idx').on(table.sourceRunId),
    index('conversation_body_inputs_committed_message_id_idx').on(table.committedMessageId),

    index('conversation_body_inputs_committed_answer_idx')
      .on(table.committedMessageId)
      .where(sql`${table.committedMessageId} IS NOT NULL AND ${table.purpose}='answer'`),
    uniqueIndex('conversation_body_inputs_owner_nonce_idx')
      .on(table.ownerKey, table.sessionId, table.clientMessageId, table.purpose)
      .where(sql`${table.committedMessageId} IS NULL`),
    index('conversation_body_inputs_owner_capacity_idx')
      .on(table.ownerKey, table.bytes, table.parts)
      .where(
        sql`${table.committedMessageId} IS NULL AND ${table.pendingReceiptId} IS NULL AND ${table.sourceRunId} IS NULL AND ${table.purpose} <> 'cutoff'`,
      ),
    index('conversation_body_inputs_bytes_idx')
      .on(table.bytes, table.parts)
      .where(
        sql`${table.committedMessageId} IS NULL AND ${table.pendingReceiptId} IS NULL AND ${table.sourceRunId} IS NULL AND ${table.purpose} <> 'cutoff'`,
      ),
    index('conversation_body_inputs_unreferenced_expiry_idx')
      .on(table.updatedAt)
      .where(
        sql`${table.committedMessageId} IS NULL AND ${table.pendingReceiptId} IS NULL AND ${table.sourceRunId} IS NULL AND ${table.purpose} <> 'cutoff'`,
      ),
  ],
)

export const conversationBodyParts = sqliteTable(
  'conversation_body_parts',
  {
    inputId: text('input_id')
      .notNull()
      .references(() => conversationBodyInputs.id, { onDelete: 'cascade' }),
    offset: integer('offset').notNull(),
    text: text('text').notNull(),
    endBytes: integer('end_bytes').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.inputId, table.offset] }),
    index('conversation_body_parts_input_end_bytes_idx').on(table.inputId, table.endBytes),
  ],
)

export const anchoredComments = sqliteTable(
  'anchored_comments',
  {
    pendingReceiptId: text('pending_receipt_id'),
    draftRevision: integer('draft_revision').notNull().default(1),
    answerKey: text('answer_key'),
    returnOperationId: text('return_operation_id'),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    anchorJson: text('anchor_json').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    sentWithMessageId: text('sent_with_message_id').references(() => conversationMessages.id, {
      onDelete: 'restrict',
    }),
    position: integer('position').notNull(),
  },
  (table) => [
    uniqueIndex('anchored_comments_session_position_unique').on(table.sessionId, table.position),
    index('anchored_comments_sent_message_position_idx').on(
      table.sentWithMessageId,
      table.position,
    ),
    index('anchored_comments_code_trail_idx')
      .on(
        table.sessionId,
        sql`json_extract(${table.anchorJson}, '$.trail.trailId')`,
        table.position,
      )
      .where(
        sql`${table.sentWithMessageId} IS NOT NULL AND json_extract(${table.anchorJson}, '$.trail.trailId') IS NOT NULL`,
      ),
    index('anchored_comments_message_source_idx')
      .on(table.sessionId, sql`json_extract(${table.anchorJson}, '$.messageId')`)
      .where(sql`json_extract(${table.anchorJson}, '$.type') = 'message'`),
    index('anchored_comments_session_draft_position_idx')
      .on(table.sessionId, table.position)
      .where(sql`${table.sentWithMessageId} IS NULL`),
    index('anchored_comments_active_return_owner_idx')
      .on(table.sessionId, table.returnOperationId)
      .where(sql`${table.sentWithMessageId} IS NULL AND ${table.pendingReceiptId} IS NULL`),
    uniqueIndex('anchored_comments_unsent_answer_unique')
      .on(table.sessionId, table.answerKey)
      .where(
        sql`${table.sentWithMessageId} IS NULL AND ${table.pendingReceiptId} IS NULL AND ${table.answerKey} IS NOT NULL`,
      ),
  ],
)

export const commentDraftReceipts = sqliteTable(
  'comment_draft_receipts',
  {
    requestId: text('request_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    commentId: text('comment_id').notNull(),
    payloadHash: text('payload_hash').notNull(),
    commentsRevision: integer('comments_revision').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('comment_draft_receipts_session_idx').on(t.sessionId, t.createdAt)],
)

export const agentRunActivities = sqliteTable(
  'agent_run_activities',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    nativeId: text('native_id').notNull(),
    kind: text('kind', { enum: ['reasoning', 'tool'] }).notNull(),
    toolName: text('tool_name'),
    title: text('title').notNull(),
    detail: text('detail'),
    detailBytes: integer('detail_bytes').notNull().default(0),
    detailChars: integer('detail_chars').notNull().default(0),
    detailRevision: integer('detail_revision').notNull().default(0),
    status: text('status', { enum: ['running', 'completed', 'failed', 'interrupted'] }).notNull(),
    segmentOrdinal: integer('segment_ordinal').notNull().default(0),
    sequence: integer('sequence').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('agent_run_activities_run_kind_native_unique').on(
      table.runId,
      table.kind,
      table.nativeId,
    ),
    uniqueIndex('agent_run_activities_session_sequence_unique').on(table.sessionId, table.sequence),
    index('agent_run_activities_run_sequence_idx').on(table.runId, table.sequence),
    index('agent_run_activities_run_segment_sequence_idx').on(
      table.runId,
      table.segmentOrdinal,
      table.sequence,
    ),
    index('agent_run_activities_run_status_idx').on(table.runId, table.status),
  ],
)

export const nativeAgentContexts = sqliteTable(
  'native_agent_contexts',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    roleId: text('role_id').notNull(),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    nativeSessionId: text('native_session_id'),
    bindingGeneration: integer('binding_generation').notNull().default(1),
    executorId: text('executor_id'),
    continuationState: text('continuation_state', {
      enum: ['ready', 'responding', 'waiting_user', 'checking', 'recovery_required', 'rebuilding'],
    })
      .notNull()
      .default('recovery_required'),
    recoveryReason: text('recovery_reason'),
    recoveryAction: text('recovery_action', { enum: ['retry', 'rebuild', 'none'] }),
    permissionRequestsJson: text('permission_requests_json'),
    state: text('state', {
      enum: [
        'active',
        'interrupted',
        'missing',
        'rebuilding',
        'unavailable',
        'uncertain',
        'superseded',
      ],
    }).notNull(),
    lastRunId: text('last_run_id'),
    recoveryFailureKind: text('recovery_failure_kind', {
      enum: [
        'transient_transport',
        'agent_process_crash',
        'authentication_required',
        'quota_or_rate_limit',
        'runtime_incompatible',
        'native_session_occupied',
        'protocol_error',
        'response_too_large',
        'permission_blocked',
        'unknown_delivery',
        'context_resume_failed',
        'context_limit',
        'user_stopped',
        'lead_cancelled',
      ],
    }),
    recoveryFailureMessage: text('recovery_failure_message'),
    rebuildMessageCount: integer('rebuild_message_count'),
    rebuiltThroughSequence: integer('rebuilt_through_sequence'),
    forkThroughSequence: integer('fork_through_sequence'),
    occupiedFromGeneration: integer('occupied_from_generation'),
    deliveredCutoffIdsJson: text('delivered_cutoff_ids_json'),
    deliveredInstructionsSha256: text('delivered_instructions_sha256'),
    workspaceSyncJournalSeq: integer('workspace_sync_journal_seq').notNull().default(-1),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.roleId] }),
    index('native_contexts_pending_permission_idx')
      .on(table.sessionId, table.roleId)
      .where(sql`${table.permissionRequestsJson} IS NOT NULL`),
    index('native_contexts_quit_unsettled_idx')
      .on(table.sessionId)
      .where(sql`${table.continuationState} IN ('responding', 'waiting_user')`),
    index('native_contexts_recovery_idx')
      .on(table.sessionId)
      .where(
        sql`${table.continuationState} IN ('responding','waiting_user','checking','rebuilding')`,
      ),
    index('native_contexts_session_agent_idx').on(table.sessionId, table.agentId),
  ],
)

export const agentEventJournal = sqliteTable(
  'agent_event_journal',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    runId: text('run_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: text('payload').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.sequence] }),
    index('agent_event_journal_run_type_sequence').on(table.runId, table.eventType, table.sequence),
    index('agent_event_journal_reported_title')
      .on(table.sessionId)
      .where(
        sql`${table.eventType} = 'session.title.updated' AND json_extract(${table.payload}, '$.titleAdopted') = 1`,
      ),
    index('agent_event_journal_workspace_sync_idx')
      .on(table.sessionId, table.sequence)
      .where(
        sql`${table.eventType} IN ('workspace.checkpoint_restored', 'workspace.round_undone')`,
      ),
    index('agent_event_journal_hunk_reject_sync_idx')
      .on(table.sessionId, table.sequence)
      .where(sql`${table.eventType} = 'workspace.hunk_rejected'`),
    index('agent_event_journal_worktree_fork_sync_idx')
      .on(table.sessionId, table.sequence)
      .where(sql`${table.eventType} = 'workspace.checkpoint_worktree_forked'`),
  ],
)

export const nativeRebuildOperations = sqliteTable(
  'native_rebuild_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    roleId: text('role_id').notNull().default('lead'),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    oldGeneration: integer('old_generation').notNull(),
    oldNativeSessionId: text('old_native_session_id'),
    oldRunId: text('old_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    abandon: integer('abandon', { mode: 'boolean' }).notNull(),
    stage: text('stage', {
      enum: [
        'preparing',
        'creating',
        'seeding',
        'unconfirmed',
        'completed',
        'failed',
        'superseded',
      ],
    }).notNull(),
    provisionalNativeSessionId: text('provisional_native_session_id'),
    sourceHash: text('source_hash'),
    sourceChunksJson: text('source_chunks_json'),
    initializationWitnessJson: text('initialization_witness_json'),
    returnedInputJson: text('returned_input_json'),
    messageCount: integer('message_count').notNull().default(0),
    throughSequence: integer('through_sequence').notNull().default(-1),
    failureReason: text('failure_reason'),
    checkAction: text('check_action', { enum: ['inspect', 'rebuild'] })
      .notNull()
      .default('inspect'),
    nativeWorkState: text('native_work_state', {
      enum: ['not_dispatched', 'pending', 'unknown', 'settled'],
    })
      .notNull()
      .default('not_dispatched'),
    creationExecutorId: text('creation_executor_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('native_rebuild_operations_old_run_id_idx').on(table.oldRunId),

    uniqueIndex('native_rebuild_operations_returned_input_idx')
      .on(table.sessionId)
      .where(sql`json_extract(${table.returnedInputJson}, '$.state') IN ('pending', 'installed')`),
    index('native_rebuild_operations_unsettled_work_idx')
      .on(table.sessionId)
      .where(sql`${table.nativeWorkState} IN ('pending', 'unknown')`),
    index('native_rebuild_operations_binding_idx').on(
      table.sessionId,
      table.roleId,
      table.createdAt,
      table.id,
    ),
    uniqueIndex('native_rebuild_operations_one_pending_idx')
      .on(table.sessionId, table.roleId)
      .where(sql`${table.stage} IN ('preparing', 'creating', 'seeding', 'unconfirmed')`),
  ],
)

// Only superseded read-only definitions with a live delegation are retained.
export const delegationRoleSnapshots = sqliteTable(
  'delegation_role_snapshots',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    roleId: text('role_id').notNull(),
    revision: integer('revision').notNull(),
    roleJson: text('role_json').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.roleId, table.revision] })],
)

export const roleDelegations = sqliteTable(
  'role_delegations',
  {
    intentRevision: integer('intent_revision').notNull().default(0),
    deliveryMode: text('delivery_mode', { enum: ['on_result', 'with_batch'] })
      .notNull()
      .default('with_batch'),
    waitingForWriteLease: integer('waiting_for_write_lease', { mode: 'boolean' })
      .notNull()
      .default(false),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    rootUserMessageId: text('root_user_message_id').notNull(),
    parentRunId: text('parent_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    fanoutBatchId: text('fanout_batch_id'),
    nativeCallId: text('native_call_id').notNull(),
    turnSequenceOrdinal: integer('turn_sequence_ordinal').notNull(),
    targetRoleId: text('target_role_id').notNull(),
    targetRoleSlug: text('target_role_slug').notNull(),
    targetRoleDisplayName: text('target_role_display_name').notNull(),
    targetRoleRevision: integer('target_role_revision').notNull(),
    targetAgentId: text('target_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    capability: text('capability', { enum: ['read_only', 'write'] }).notNull(),
    turnWriteAccess: text('turn_write_access', { enum: ['read_only', 'write'] }).notNull(),
    rolePersistence: text('role_persistence', { enum: ['persistent', 'ephemeral_cold'] }).notNull(),
    contextMode: text('context_mode', {
      enum: ['clean_brief', 'incremental_handoff', 'brief_on_demand'],
    }).notNull(),
    resumeFromDelegationId: text('resume_from_delegation_id'),
    resumeFromRunId: text('resume_from_run_id'),
    goal: text('goal').notNull(),
    doneCriteria: text('done_criteria').notNull(),
    brief: text('brief'),
    contextRefsJson: text('context_refs_json').notNull().default('[]'),
    suggestedPathsJson: text('suggested_paths_json').notNull().default('[]'),
    status: text('status', {
      enum: [
        'queued_on_turn',
        'awaiting_approval',
        'approved',
        'running',
        'completed',
        'declined',
        'failed',
        'cancelled',
      ],
    }).notNull(),
    outcomeKind: text('outcome_kind', { enum: ['done', 'partial', 'blocked'] }),
    outcomeCode: text('outcome_code'),
    outcomeReason: text('outcome_reason'),
    repoModifiedPathsJson: text('repo_modified_paths_json'),
    approvalPromptJson: text('approval_prompt_json'),
    specialistRunId: text('specialist_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    resumeLeadRunId: text('resume_lead_run_id').references(() => agentRuns.id, {
      onDelete: 'set null',
    }),
    resumeClaimedAt: text('resume_claimed_at'),
    resumeFailureReason: text('resume_failure_reason'),
    resumeFailedAt: text('resume_failed_at'),
    resultSummary: text('result_summary'),
    declineCode: text('decline_code').$type<import('@pact/contracts').RoleDelegationDeclineCode>(),
    declineReason: text('decline_reason'),
    clarificationJson: text('clarification_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('role_delegations_unclaimed_idx')
      .on(table.sessionId, table.createdAt, table.id)
      .where(sql`resume_claimed_at IS NULL`),

    uniqueIndex('role_delegations_parent_call_unique').on(table.parentRunId, table.nativeCallId),
    index('role_delegations_resume_ordinal_idx')
      .on(table.resumeLeadRunId, table.turnSequenceOrdinal)
      .where(sql`${table.resumeLeadRunId} IS NOT NULL`),
    index('role_delegations_active_role_revision_idx')
      .on(table.sessionId, table.targetRoleId, table.targetRoleRevision)
      .where(sql`${table.status} IN ('queued_on_turn','approved','awaiting_approval','running')`),
    index('role_delegations_executable_idx')
      .on(table.createdAt, table.id)
      .where(
        sql`(${table.status} IN ('queued_on_turn','approved','running') OR (${table.status} IN ('completed','declined','failed') AND ${table.resumeClaimedAt} IS NULL))`,
      ),
    index('role_delegations_session_status_created_idx').on(
      table.sessionId,
      table.status,
      table.createdAt,
    ),
    index('role_delegations_session_root_ordinal_idx').on(
      table.sessionId,
      table.rootUserMessageId,
      table.turnSequenceOrdinal,
    ),
    index('role_delegations_session_parent_ordinal_idx').on(
      table.sessionId,
      table.parentRunId,
      table.turnSequenceOrdinal,
    ),
    index('role_delegations_session_prestart_terminal_idx')
      .on(table.sessionId, table.updatedAt, table.id)
      .where(
        sql`${table.specialistRunId} IS NULL AND ${table.status} IN ('failed', 'declined', 'cancelled')`,
      ),
    index('role_delegations_specialist_run_idx')
      .on(table.specialistRunId)
      .where(sql`${table.specialistRunId} IS NOT NULL`),
    index('role_delegations_fanout_batch_idx')
      .on(table.sessionId, table.fanoutBatchId)
      .where(sql`${table.fanoutBatchId} IS NOT NULL`),
    index('role_delegations_session_resume_failed_idx')
      .on(table.sessionId, table.updatedAt, table.id)
      .where(sql`${table.resumeFailedAt} IS NOT NULL AND ${table.resumeLeadRunId} IS NULL`),
    index('role_delegations_session_settled_summary_idx')
      .on(table.sessionId, table.updatedAt, table.id)
      .where(
        sql`${table.resumeClaimedAt} IS NOT NULL AND ${table.resumeFailedAt} IS NULL AND ((${table.status} IN ('completed', 'failed', 'declined') AND ((${table.fanoutBatchId} IS NOT NULL AND ${table.clarificationJson} IS NOT NULL) OR ${table.outcomeKind} IS NOT NULL OR ${table.repoModifiedPathsJson} IS NOT NULL)) OR (${table.status} = 'cancelled' AND (${table.repoModifiedPathsJson} IS NOT NULL OR ${table.declineCode} = 'lead_cancelled')))`,
      ),
    check('role_delegations_agent_check', sql.raw("target_agent_id IN ('claude', 'codex', 'agy')")),
    check('role_delegations_capability_check', sql.raw("capability IN ('read_only', 'write')")),
    check(
      'role_delegations_write_access_check',
      sql.raw("turn_write_access IN ('read_only', 'write')"),
    ),
    check(
      'role_delegations_persistence_check',
      sql.raw("role_persistence IN ('persistent', 'ephemeral_cold')"),
    ),
    check(
      'role_delegations_status_check',
      sql.raw(
        "status IN ('queued_on_turn', 'awaiting_approval', 'approved', 'running', 'completed', 'declined', 'failed', 'cancelled')",
      ),
    ),
  ],
)

export const sessionForkOperations = sqliteTable(
  'session_fork_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .unique()
      .references(() => sessions.id, { onDelete: 'restrict' }),
    sourceSessionId: text('source_session_id').notNull(),
    sourceMessageId: text('source_message_id').notNull(),
    sourceSequence: integer('source_sequence').notNull(),
    sourceRevision: text('source_revision').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    fullConsentJson: text('full_consent_json').notNull(),
    revision: integer('revision').notNull().default(1),
    ready: integer('ready', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    workspaceMode: text('workspace_mode', { enum: ['main', 'worktree'] })
      .notNull()
      .default('main'),
    sourceWorkspaceRoot: text('source_workspace_root'),
    targetWorkspaceRoot: text('target_workspace_root'),
    workspaceGeneration: integer('workspace_generation').notNull().default(0),
    checkpointId: text('checkpoint_id'),
  },
  (table) => [
    index('session_forks_source_pending_idx').on(table.sourceSessionId, table.ready),
    check(
      'session_forks_workspace_check',
      sql.raw(`
  (workspace_mode = 'main' AND source_workspace_root IS NULL AND target_workspace_root IS NULL AND checkpoint_id IS NULL)
  OR (workspace_mode = 'worktree' AND source_workspace_root IS NOT NULL AND target_workspace_root IS NOT NULL AND checkpoint_id IS NOT NULL)
`),
    ),
  ],
)

export const nativeForkIntents = sqliteTable(
  'native_fork_intents',
  {
    operationId: text('operation_id')
      .notNull()
      .references(() => sessionForkOperations.id, { onDelete: 'restrict' }),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    sourceJson: text('source_json').notNull(),
    state: text('state', {
      enum: ['prepared', 'forking', 'unconfirmed', 'initializing', 'ready', 'error'],
    }).notNull(),
    dispatched: integer('dispatched', { mode: 'boolean' }).notNull().default(false),
    candidateMissing: integer('candidate_missing', { mode: 'boolean' }).notNull().default(false),
    candidateVerified: integer('candidate_verified', { mode: 'boolean' }).notNull().default(false),
    phase: text('phase', { enum: ['fork', 'initialize'] })
      .notNull()
      .default('fork'),
    settingsRevision: integer('settings_revision').notNull().default(1),
    nativeSessionId: text('native_session_id'),
    witnessJson: text('witness_json'),
    executorId: text('executor_id'),
    nativeWorkState: text('native_work_state', {
      enum: ['not_dispatched', 'pending', 'unknown', 'settled'],
    })
      .notNull()
      .default('not_dispatched'),
    reason: text('reason'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.operationId, table.agentId] }),
    index('native_fork_intents_work_idx').on(table.nativeWorkState, table.operationId),
    index('native_fork_intents_recovery_idx')
      .on(table.operationId)
      .where(
        sql`${table.nativeWorkState} = 'pending' OR ${table.state} IN ('forking','initializing') OR (${table.state} = 'prepared' AND ${table.dispatched} = 0)`,
      ),
  ],
)

export const nativeForkCandidateReceipts = sqliteTable(
  'native_fork_candidate_receipts',
  {
    operationId: text('operation_id')
      .notNull()
      .references(() => sessionForkOperations.id, { onDelete: 'restrict' }),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    nativeSessionId: text('native_session_id').notNull(),
    witnessJson: text('witness_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.operationId, table.agentId, table.nativeSessionId] })],
)

export const conversationCutoffs = sqliteTable(
  'conversation_cutoffs',
  {
    id: text('id').primaryKey(),
    sourceSessionId: text('source_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    ownerKind: text('owner_kind', { enum: ['side_chat', 'sync_main'] }).notNull(),
    ownerOperationId: text('owner_operation_id').notNull(),
    maxMessageSequence: integer('max_message_sequence').notNull(),
    sessionMutationSeq: integer('session_mutation_seq').notNull(),
    streamingMessageId: text('streaming_message_id'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('conversation_cutoffs_owner_unique_idx').on(
      table.ownerKind,
      table.ownerOperationId,
    ),
    index('conversation_cutoffs_source_seq_idx').on(
      table.sourceSessionId,
      table.sessionMutationSeq,
    ),
    index('conversation_cutoffs_source_max_msg_idx').on(
      table.sourceSessionId,
      table.maxMessageSequence,
      table.sessionMutationSeq,
    ),
    check(
      'conversation_cutoffs_bounds_check',
      sql.raw('max_message_sequence >= -1 AND session_mutation_seq >= 1'),
    ),
  ],
)

export const conversationCutoffRevisions = sqliteTable(
  'conversation_cutoff_revisions',
  {
    id: text('id').primaryKey(),
    sourceSessionId: text('source_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    messageId: text('message_id').references(() => conversationMessages.id, {
      onDelete: 'set null',
    }),
    preservedMessageId: text('preserved_message_id').notNull(),
    messageSequence: integer('message_sequence').notNull(),
    role: text('role', { enum: ['user', 'assistant', 'system'] }).notNull(),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }),
    messageCreatedAt: text('message_created_at').notNull(),
    validUpToMutationSeq: integer('valid_up_to_mutation_seq').notNull(),
    state: text('state', { enum: ['complete', 'streaming', 'incomplete'] }).notNull(),
    isVisible: integer('is_visible', { mode: 'boolean' }).notNull(),
    contentInline: text('content_inline'),
    bodyInputId: text('body_input_id').references(() => conversationBodyInputs.id, {
      onDelete: 'set null',
    }),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('conversation_cutoff_revisions_message_id_idx').on(table.messageId),

    uniqueIndex('conversation_cutoff_revisions_msg_seq_unique_idx').on(
      table.preservedMessageId,
      table.validUpToMutationSeq,
    ),
    index('conversation_cutoff_revisions_source_msg_idx').on(
      table.sourceSessionId,
      table.preservedMessageId,
      table.validUpToMutationSeq,
    ),
    index('conversation_cutoff_revisions_source_seq_idx').on(
      table.sourceSessionId,
      table.messageSequence,
      table.validUpToMutationSeq,
    ),
    index('conversation_cutoff_revisions_body_input_idx').on(table.bodyInputId),
    check(
      'conversation_cutoff_revisions_body_check',
      sql.raw(
        '(content_inline IS NOT NULL AND body_input_id IS NULL) OR (content_inline IS NULL AND body_input_id IS NOT NULL)',
      ),
    ),
  ],
)

export const worktreePromotionOperations = sqliteTable(
  'worktree_promotion_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    triggerRunId: text('trigger_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    expectedWorkspaceGeneration: integer('expected_workspace_generation').notNull(),
    operationKind: text('operation_kind', { enum: ['enter', 'exit'] })
      .notNull()
      .default('enter'),
    sourceWorktreeId: text('source_worktree_id'),
    exitAction: text('exit_action', { enum: ['keep', 'remove'] }),
    discardChanges: integer('discard_changes', { mode: 'boolean' }).notNull().default(false),
    branchSlug: text('branch_slug'),
    resolvedBranchName: text('resolved_branch_name'),
    baseRef: text('base_ref'),
    requestedDirtyMode: text('requested_dirty_mode', { enum: ['auto', 'clean', 'copy'] }),
    dirtyMode: text('dirty_mode', { enum: ['clean', 'copy'] }),
    expectedMainHeadOid: text('expected_main_head_oid'),
    inspectionFingerprint: text('inspection_fingerprint'),
    summary: text('summary'),
    nativeCallId: text('native_call_id').notNull(),
    status: text('status', {
      enum: ['pending_cutover', 'promoting', 'promoted', 'continued', 'cancelled', 'failed'],
    }).notNull(),
    continuationRunId: text('continuation_run_id'),
    failureMessage: text('failure_message'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('worktree_promotions_session_status_idx').on(t.sessionId, t.status),
    uniqueIndex('worktree_promotions_trigger_unique').on(t.triggerRunId),
    uniqueIndex('worktree_promotions_active_unique')
      .on(t.sessionId)
      .where(sql`${t.status} IN ('pending_cutover','promoting','promoted')`),
    check('worktree_promotions_kind_check', sql.raw("operation_kind IN ('enter','exit')")),
    check(
      'worktree_promotions_target_check',
      sql.raw(
        "(operation_kind = 'enter' AND branch_slug IS NOT NULL AND requested_dirty_mode IS NOT NULL AND requested_dirty_mode IN ('auto','clean','copy') AND dirty_mode IS NOT NULL AND dirty_mode IN ('clean','copy') AND source_worktree_id IS NULL AND exit_action IS NULL AND discard_changes = 0) OR (operation_kind = 'exit' AND source_worktree_id IS NOT NULL AND exit_action IS NOT NULL AND exit_action IN ('keep','remove') AND (discard_changes = 0 OR (exit_action = 'remove' AND discard_changes = 1)))",
      ),
    ),
    check(
      'worktree_promotions_status_check',
      sql.raw(
        "status IN ('pending_cutover','promoting','promoted','continued','cancelled','failed')",
      ),
    ),
  ],
)

export const sessionControlActions = sqliteTable(
  'session_control_actions',
  {
    id: text('id').primaryKey(),
    sourceSessionId: text('source_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    sourceRunId: text('source_run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    sourceMessageId: text('source_message_id').references(() => conversationMessages.id, {
      onDelete: 'set null',
    }),
    nativeCallId: text('native_call_id').notNull(),
    kind: text('kind', {
      enum: [
        'create_session',
        'send_session_message',
        'organize_session',
        'enter_worktree',
        'exit_worktree',
      ],
    }).notNull(),
    status: text('status', { enum: ['completed', 'queued_paused', 'failed'] }).notNull(),
    targetProjectId: text('target_project_id').notNull(),
    targetSessionId: text('target_session_id'),
    targetSessionTitle: text('target_session_title').notNull(),
    crossProject: integer('cross_project', { mode: 'boolean' }).notNull().default(false),
    summaryJson: text('summary_json').notNull(),
    hopDepth: integer('hop_depth').notNull().default(0),
    deliveredMessageId: text('delivered_message_id'),
    replyToCaller: integer('reply_to_caller', { mode: 'boolean' }).notNull().default(false),
    replyDeliveredAt: text('reply_delivered_at'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('session_control_actions_source_message_id_idx').on(table.sourceMessageId),

    uniqueIndex('session_control_actions_run_call_unique')
      .on(table.sourceRunId, table.nativeCallId)
      .where(sql`${table.sourceRunId} IS NOT NULL`),
    index('session_control_actions_source_target_created_idx').on(
      table.sourceSessionId,
      table.targetSessionId,
      table.createdAt,
    ),
    index('session_control_actions_source_session_created_idx').on(
      table.sourceSessionId,
      table.createdAt,
    ),
    index('session_control_actions_target_source_created_idx')
      .on(table.targetSessionId, table.sourceSessionId, table.createdAt)
      .where(sql`${table.targetSessionId} IS NOT NULL`),
    index('session_control_actions_pending_reply_idx')
      .on(table.targetSessionId, table.replyToCaller)
      .where(
        sql`${table.replyToCaller} = 1 AND ${table.replyDeliveredAt} IS NULL AND ${table.targetSessionId} IS NOT NULL`,
      ),
    check(
      'session_control_actions_kind_check',
      sql.raw(
        "kind IN ('create_session', 'send_session_message', 'organize_session', 'enter_worktree', 'exit_worktree')",
      ),
    ),
    check(
      'session_control_actions_status_check',
      sql.raw("status IN ('completed', 'queued_paused', 'failed')"),
    ),
    check(
      'session_control_actions_summary_bytes_check',
      sql.raw('length(CAST(summary_json AS BLOB)) <= 16384'),
    ),
    check('session_control_actions_hop_depth_check', sql.raw('hop_depth >= 0 AND hop_depth <= 2')),
  ],
)

export const resultDeliveries = sqliteTable(
  'result_deliveries',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id')
      .notNull()
      .references(() => roleDelegations.id, { onDelete: 'cascade' }),
    originRunId: text('origin_run_id').notNull(),
    intentRevision: integer('intent_revision').notNull(),
    resultRevision: integer('result_revision').notNull(),
    triagedRevision: integer('triaged_revision').notNull().default(0),
    leadDeliveryState: text('lead_delivery_state', { enum: resultDeliveryStates })
      .notNull()
      .default('pending'),
    deliveryRunId: text('delivery_run_id'),
    deliveryIntentRevision: integer('delivery_intent_revision'),
    revokedAt: text('revoked_at'),
  },
  (table) => [
    index('result_deliveries_session_id_idx').on(table.sessionId),

    primaryKey({ columns: [table.taskId, table.resultRevision] }),
    index('result_deliveries_consumer_idx')
      .on(table.deliveryRunId)
      .where(sql`${table.deliveryRunId} IS NOT NULL`),
    index('result_deliveries_pending_idx')
      .on(table.sessionId, table.originRunId, table.taskId)
      .where(sql`${table.leadDeliveryState}='pending'`),
    check(
      'delivery_revisions',
      sql.raw(
        'intent_revision >= 0 AND result_revision >= 1 AND triaged_revision BETWEEN 0 AND result_revision',
      ),
    ),
    check(
      'delivery_owner',
      sql.raw(
        `(lead_delivery_state IN ('pending','superseded') AND delivery_run_id IS NULL AND delivery_intent_revision IS NULL) OR (lead_delivery_state IN ('claimed','accepted','unknown') AND delivery_run_id IS NOT NULL AND delivery_intent_revision IS NOT NULL AND delivery_intent_revision >= 0)`,
      ),
    ),
  ],
)

export const workspaceWriteLeases = sqliteTable(
  'workspace_write_leases',
  {
    token: text('token').primaryKey(),
    sessionId: text('session_id').notNull(),
    checkoutId: text('checkout_id').notNull(),
    canonicalRoot: text('canonical_root').notNull(),
    gitCommonDir: text('git_common_dir'),
    runId: text('run_id').unique(),
    effectRunId: text('effect_run_id'),
    priorRunId: text('prior_run_id'),
    recording: integer('recording', { mode: 'boolean' }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('workspace_write_leases_session_idx').on(t.sessionId),
    uniqueIndex('workspace_write_leases_session_id_unique')
      .on(t.sessionId)
      .where(sql`${t.priorRunId} IS NULL`),
  ],
)
export const workspaceReviewEvidence = sqliteTable(
  'workspace_review_evidence',
  {
    runId: text('run_id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    checkoutId: text('checkout_id').notNull(),
    baseline: text('baseline'),
    completion: text('completion'),
    delivery: text('delivery'),
    formal: integer('formal', { mode: 'boolean' }).notNull().default(false),
    verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
    partialPaths: text('partial_paths'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('workspace_partial_writes')
      .on(t.checkoutId, t.updatedAt)
      .where(sql`${t.partialPaths} IS NOT NULL`),
  ],
)

// An in-flight cold invocation owns no conversation cursor. Its terminal usage
// is materialized as an agent_run in the same transaction as its decision.
export const incrementalTriages = sqliteTable(
  'incremental_triages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    originRunId: text('origin_run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'cascade' }),
    intentRevision: integer('intent_revision').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    startedMs: integer('started_ms').notNull(),
    attempt: integer('attempt').notNull(),
    observedJson: text('observed_json').notNull(),
    phase: text('phase', {
      enum: ['analyzing', 'waiting', 'escalated', 'invalidated', 'failed'],
    }).notNull(),
    decisionJson: text('decision_json'),
    leadRunId: text('lead_run_id'),
  },
  (t) => [
    index('incremental_triages_origin_run_id_idx').on(t.originRunId),

    uniqueIndex('triage_session_active')
      .on(t.sessionId)
      .where(sql`${t.phase}='analyzing'`),
    uniqueIndex('triage_batch_attempt').on(t.sessionId, t.batchId, t.attempt),
    index('triage_pending_escalations')
      .on(t.sessionId, t.startedMs)
      .where(sql`${t.phase}='escalated' AND ${t.leadRunId} IS NULL`),
    check('triage_attempt_cap', sql`attempt IN (1,2)`),
  ],
)

export const pactSkillChangeProposals = sqliteTable(
  'pact_skill_change_proposals',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    runId: text('run_id').notNull(),
    nativeCallId: text('native_call_id').notNull(),
    operation: text('operation', { enum: ['create', 'update', 'delete'] }).notNull(),
    scope: text('scope', { enum: ['global', 'project'] }).notNull(),
    projectId: text('project_id'),
    name: text('name').notNull(),
    workspaceIdentity: text('workspace_identity'),
    workspaceGeneration: integer('workspace_generation'),
    expectedHash: text('expected_hash'),
    proposedHash: text('proposed_hash'),
    proposedContent: text('proposed_content'),
    requestHash: text('request_hash').notNull(),
    status: text('status', {
      enum: [
        'pending',
        'applying',
        'applied',
        'declined',
        'expired',
        'conflict',
        'failed',
        'recovery_required',
      ],
    })
      .notNull()
      .default('pending'),
    failureReason: text('failure_reason'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    resolvedAt: text('resolved_at'),
  },
  (table) => [
    uniqueIndex('pact_skill_proposals_call_unique').on(table.runId, table.nativeCallId),
    uniqueIndex('pact_skill_proposals_active_target_unique')
      .on(table.scope, sql.raw("coalesce(project_id, '')"), sql.raw('lower(name)'))
      .where(sql.raw("status IN ('pending', 'applying')")),
    index('pact_skill_proposals_session_idx').on(table.sessionId, table.status, table.createdAt),
    index('pact_skill_proposals_expiry_idx').on(table.status, table.expiresAt),
    check(
      'pact_skill_proposals_operation_check',
      sql.raw("operation IN ('create', 'update', 'delete')"),
    ),
    check('pact_skill_proposals_scope_check', sql.raw("scope IN ('global', 'project')")),
    check(
      'pact_skill_proposals_status_check',
      sql.raw(
        "status IN ('pending', 'applying', 'applied', 'declined', 'expired', 'conflict', 'failed', 'recovery_required')",
      ),
    ),
    check(
      'pact_skill_proposals_project_check',
      sql.raw(
        "(scope = 'project' AND project_id IS NOT NULL) OR (scope = 'global' AND project_id IS NULL)",
      ),
    ),
    check(
      'pact_skill_proposals_terminal_content_check',
      sql.raw("status IN ('pending', 'applying') OR proposed_content IS NULL"),
    ),
    check(
      'pact_skill_proposals_content_check',
      sql.raw('proposed_content IS NULL OR octet_length(proposed_content) <= 32768'),
    ),
  ],
)

export const conversationMessageChunks = sqliteTable(
  'conversation_message_chunks',
  {
    messageId: text('message_id')
      .notNull()
      .references(() => conversationMessages.id, { onDelete: 'cascade' }),
    offset: integer('offset').notNull(),
    endBytes: integer('end_bytes').notNull(),
    text: text('text').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.offset] }),
    index('conversation_message_chunks_end_bytes_idx').on(t.messageId, t.endBytes),
    check('conversation_message_chunks_offset_check', sql.raw('offset >= 0 AND end_bytes > 0')),
  ],
)

export const agentRunActivityChunks = sqliteTable(
  'agent_run_activity_chunks',
  {
    activityId: text('activity_id')
      .notNull()
      .references(() => agentRunActivities.id, { onDelete: 'cascade' }),
    offset: integer('offset').notNull(),
    endBytes: integer('end_bytes').notNull(),
    text: text('text').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.activityId, t.offset] }),
    index('agent_run_activity_chunks_end_bytes_idx').on(t.activityId, t.endBytes),
    check('agent_run_activity_chunks_offset_check', sql.raw('offset >= 0 AND end_bytes > 0')),
  ],
)
