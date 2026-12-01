import { sql } from 'drizzle-orm'
import {
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core'

import { SESSION_GROUP_COLORS } from '@pact/contracts'

export const pactSchemaMeta = sqliteTable('pact_schema_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})

export const appearanceSettings = sqliteTable('appearance_settings', {
  id: integer('id').primaryKey(),
  theme: text('theme', { enum: ['system', 'light', 'dark'] }).notNull(),
  windowMaterial: text('window_material', { enum: ['system', 'solid', 'translucent'] }).notNull(),
  materialOpacity: integer('material_opacity').notNull(),
  revision: integer('revision').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const schedulingSettings = sqliteTable('scheduling_settings', {
  id: integer('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  showIndicator: integer('show_indicator', { mode: 'boolean' }).notNull().default(true),
  revision: integer('revision').notNull().default(0),
  configurationGeneration: integer('configuration_generation').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
})

/** Encrypted-at-rest singleton; the plaintext key never enters this table. */
export const relayCredentials = sqliteTable('relay_credentials', {
  id: integer('id').primaryKey(),
  ciphertext: text('ciphertext'),
  revision: integer('revision').notNull().default(0),
  updatedAt: text('updated_at').notNull(),
})

/** Durable credential mutation receipts; requestFingerprint is a ciphertext-identity hash, never key material. */
export const relayCredentialReceipts = sqliteTable('relay_credential_receipts', {
  nonce: text('nonce').primaryKey(),
  operation: text('operation', { enum: ['save', 'remove'] }).notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  revision: integer('revision').notNull(),
  configured: integer('configured', { mode: 'boolean' }).notNull(),
  requestFingerprint: text('request_fingerprint').notNull(),
  createdAt: text('created_at').notNull(),
})

export const appUpdateSettings = sqliteTable('app_update_settings', {
  id: integer('id').primaryKey(),
  autoCheck: integer('auto_check', { mode: 'boolean' }).notNull().default(true),
  revision: integer('revision').notNull().default(0),
  releaseVersion: text('release_version'),
  releasePublishedAt: text('release_published_at'),
  releaseUrl: text('release_url'),
  checkedAt: text('checked_at'),
  retryAt: text('retry_at'),
})
export const appUpdateNotices = sqliteTable('app_update_notices', {
  version: text('version').primaryKey(),
  notifiedAt: text('notified_at').notNull(),
})

export const appSetupState = sqliteTable('app_setup_state', {
  id: integer('id').primaryKey(),
  completedAt: text('completed_at'),
})

export const runtimeCliPaths = sqliteTable('runtime_cli_paths', {
  agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).primaryKey(),
  executablePath: text('executable_path').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const defaultSessionSettings = sqliteTable('default_session_settings', {
  id: integer('id').primaryKey(),
  primaryAgentId: text('primary_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
  secondaryAgentId: text('secondary_agent_id', { enum: ['claude', 'codex', 'agy'] })
    .notNull()
    .default('claude'),
  claudeModel: text('claude_model'),
  claudeEffort: text('claude_effort'),
  claudeSpeed: text('claude_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  codexModel: text('codex_model'),
  codexEffort: text('codex_effort'),
  codexSpeed: text('codex_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  agyModel: text('agy_model'),
  agyEffort: text('agy_effort'),
  agySpeed: text('agy_speed', { enum: ['native', 'standard', 'fast'] })
    .notNull()
    .default('native'),
  maxDiscussionRounds: integer('max_discussion_rounds').notNull(),
  runningMessagePolicy: text('running_message_policy', {
    enum: ['immediate_safe_point', 'next_round'],
  }).notNull(),
  maxReviewCycles: integer('max_review_cycles').notNull(),
  maxRepairAttempts: integer('max_repair_attempts').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const sessionCatalogRevisions = sqliteTable('session_catalog_revisions', {
  id: integer('id').primaryKey(),
  revision: integer('revision').notNull(),
})

export const nativePresenceMetadata = sqliteTable('native_presence_metadata', {
  id: integer('id').primaryKey(),
  openingOrdinal: integer('opening_ordinal').notNull().default(0),
  attentionTotal: integer('attention_total').notNull().default(0),
  initialized: integer('initialized', { mode: 'boolean' }).notNull().default(false),
})

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  directoryPath: text('directory_path').notNull().unique(),
  kind: text('kind', { enum: ['git', 'directory'] }).notNull(),
  createdAt: text('created_at').notNull(),
  archivedAt: text('archived_at'),
  needsAttentionCount: integer('needs_attention_count').notNull().default(0),
  sessionGroupRevision: integer('session_group_revision').notNull().default(0),
  nextSessionGroupOrdinal: integer('next_session_group_ordinal').notNull().default(1),
})

export const sessionWorktrees = sqliteTable(
  'session_worktrees',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    canonicalPath: text('canonical_path').notNull(),
    branchName: text('branch_name').notNull(),
    baseRef: text('base_ref').notNull(),
    baseCommitOid: text('base_commit_oid'),
    preMergeBaseOid: text('pre_merge_base_oid'),
    mergedCommitOid: text('merged_commit_oid'),
    mergedWorktreeHeadOid: text('merged_worktree_head_oid'),
    mergedAt: text('merged_at'),
    previousMergeJson: text('previous_merge_json'),
    pendingDeliveryJson: text('pending_delivery_json'),
    status: text('status', {
      enum: ['creating', 'active', 'preserved', 'missing', 'removing', 'removed'],
    })
      .notNull()
      .default('creating'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    removedAt: text('removed_at'),
  },
  (table) => [
    uniqueIndex('session_worktrees_canonical_path_live_unique')
      .on(table.canonicalPath)
      .where(sql`${table.status} <> 'removed'`),
    index('session_worktrees_project_status_idx').on(
      table.projectId,
      table.status,
      table.updatedAt,
      table.id,
    ),
    check(
      'session_worktrees_status_check',
      sql.raw("status IN ('creating', 'active', 'preserved', 'missing', 'removing', 'removed')"),
    ),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    title: text('title').notNull(),
    titleSource: text('title_source', {
      enum: ['placeholder', 'local', 'agent', 'user'],
    })
      .notNull()
      .default('placeholder'),
    status: text('status', {
      enum: [
        'draft',
        'idle',
        'discussing',
        'waiting_for_user',
        'plan_ready',
        'building',
        'reviewing',
        'completed',
        'paused',
        'archived',
      ],
    }).notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    lastSeenMessageSequence: integer('last_seen_message_sequence'),
    lastOpenedOrdinal: integer('last_opened_ordinal'),
    workspaceVisible: integer('workspace_visible', { mode: 'boolean' }).notNull().default(true),
    sidebarHidden: integer('sidebar_hidden', { mode: 'boolean' }).notNull().default(false),
    needsAttention: integer('needs_attention', { mode: 'boolean' }).notNull().default(false),
    jumpListSuppressed: integer('jump_list_suppressed', { mode: 'boolean' })
      .notNull()
      .default(false),
    jumpListRemovalObserved: integer('jump_list_removal_observed', { mode: 'boolean' })
      .notNull()
      .default(false),
    queueEnabled: integer('queue_enabled', { mode: 'boolean' }).notNull().default(true),
    queueRevision: integer('queue_revision').notNull().default(0),
    nextMessageSequence: integer('next_message_sequence').notNull().default(0),
    queuePauseReason: text('queue_pause_reason'),
    commentsRevision: integer('comments_revision').notNull().default(0),
    parentSessionId: text('parent_session_id').references((): AnySQLiteColumn => sessions.id, {
      onDelete: 'cascade',
    }),
    sideChatOrigin: text('side_chat_origin', { enum: ['selection', 'btw'] }),
    anchorCutoffId: text('anchor_cutoff_id'),
    anchorMessageId: text('anchor_message_id'),
    anchorQuote: text('anchor_quote'),
    anchorQuotePreview: text('anchor_quote_preview'),
    anchorStartOffset: integer('anchor_start_offset'),
    anchorEndOffset: integer('anchor_end_offset'),
    worktreeId: text('worktree_id').references(() => sessionWorktrees.id, { onDelete: 'restrict' }),
    mutationSeq: integer('mutation_seq').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    archivedAt: text('archived_at'),
  },
  (table) => [
    index('sessions_native_recent_idx')
      .on(table.lastOpenedOrdinal, table.id)
      .where(
        sql`${table.workspaceVisible} = 1 AND ${table.needsAttention} = 0 AND ${table.lastOpenedOrdinal} IS NOT NULL AND ${table.parentSessionId} IS NULL`,
      ),
    index('sessions_native_attention_idx')
      .on(table.lastOpenedOrdinal, table.id)
      .where(sql`${table.workspaceVisible} = 1 AND ${table.needsAttention} = 1`),
    index('sessions_project_native_work_idx').on(table.projectId, table.id),
    index('sessions_project_created_id_active_idx')
      .on(table.projectId, table.createdAt, table.id)
      .where(sql`${table.status} <> 'archived'`),
    index('sessions_parent_created_id_idx').on(table.parentSessionId, table.createdAt, table.id),
    uniqueIndex('sessions_active_worktree_unique')
      .on(table.worktreeId)
      .where(
        sql`${table.worktreeId} IS NOT NULL AND ${table.parentSessionId} IS NULL AND ${table.archivedAt} IS NULL AND ${table.status} <> 'archived'`,
      ),
    uniqueIndex('sessions_id_project_unique').on(table.id, table.projectId),
    check(
      'sessions_side_chat_origin_check',
      sql.raw(
        "(CASE WHEN ((parent_session_id IS NULL AND side_chat_origin IS NULL AND anchor_cutoff_id IS NULL AND anchor_message_id IS NULL AND anchor_quote IS NULL AND anchor_quote_preview IS NULL AND anchor_start_offset IS NULL AND anchor_end_offset IS NULL) OR (parent_session_id IS NOT NULL AND parent_session_id <> id AND side_chat_origin = 'selection' AND anchor_cutoff_id IS NOT NULL AND anchor_message_id IS NOT NULL AND anchor_quote IS NOT NULL AND anchor_quote_preview IS NOT NULL AND anchor_start_offset IS NOT NULL AND anchor_end_offset IS NOT NULL AND anchor_start_offset >= 0 AND anchor_end_offset > anchor_start_offset) OR (parent_session_id IS NOT NULL AND parent_session_id <> id AND side_chat_origin = 'btw' AND anchor_cutoff_id IS NOT NULL AND anchor_message_id IS NULL AND anchor_quote IS NULL AND anchor_quote_preview IS NULL AND anchor_start_offset IS NULL AND anchor_end_offset IS NULL)) THEN 1 ELSE 0 END) = 1",
      ),
    ),
  ],
)

export const sessionGroups = sqliteTable(
  'session_groups',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    creationOrdinal: integer('creation_ordinal').notNull(),
    name: text('name').notNull(),
    color: text('color', { enum: SESSION_GROUP_COLORS }).notNull(),
    position: integer('position').notNull(),
    collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('session_groups_id_project_unique').on(table.id, table.projectId),
    uniqueIndex('session_groups_project_creation_ordinal_unique').on(
      table.projectId,
      table.creationOrdinal,
    ),
    uniqueIndex('session_groups_project_position_unique').on(table.projectId, table.position),
    index('session_groups_project_position_id_idx').on(table.projectId, table.position, table.id),
  ],
)

export const sessionGroupMembers = sqliteTable(
  'session_group_members',
  {
    sessionId: text('session_id').primaryKey(),
    projectId: text('project_id').notNull(),
    groupId: text('group_id').notNull(),
    position: integer('position').notNull().default(0),
  },
  (table) => [
    uniqueIndex('session_group_members_position_unique').on(
      table.groupId,
      table.projectId,
      table.position,
    ),
    foreignKey({
      columns: [table.sessionId, table.projectId],
      foreignColumns: [sessions.id, sessions.projectId],
      name: 'session_group_members_session_project_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.groupId, table.projectId],
      foreignColumns: [sessionGroups.id, sessionGroups.projectId],
      name: 'session_group_members_group_project_fk',
    }).onDelete('cascade'),
  ],
)

export const sessionOpenOperations = sqliteTable('session_open_operations', {
  openingId: text('opening_id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  ordinal: integer('ordinal').notNull(),
})

export const workspaceArchiveOperations = sqliteTable(
  'workspace_archive_operations',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'restrict' }),
    ownerId: text('owner_id').notNull(),
    state: text('state', {
      enum: ['prepared', 'stopping', 'archived', 'cancelled', 'not_archived', 'unresolved'],
    }).notNull(),
    previewJson: text('preview_json').notNull(),
    resultsJson: text('results_json').notNull().default('[]'),
    message: text('message'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('workspace_archive_scope_active_idx')
      .on(table.projectId, table.sessionId)
      .where(sql`${table.state} IN ('stopping', 'unresolved')`),
    index('workspace_archive_owner_prepared_idx')
      .on(table.ownerId)
      .where(sql`${table.state} = 'prepared'`),
  ],
)

export const sessionSettingsRevisions = sqliteTable(
  'session_settings_revisions',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    primaryAgentId: text('primary_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    secondaryAgentId: text('secondary_agent_id', { enum: ['claude', 'codex', 'agy'] })
      .notNull()
      .default('claude'),
    claudeModel: text('claude_model'),
    claudeEffort: text('claude_effort'),
    claudeSpeed: text('claude_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    codexModel: text('codex_model'),
    codexEffort: text('codex_effort'),
    codexSpeed: text('codex_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    agyModel: text('agy_model'),
    agyEffort: text('agy_effort'),
    agySpeed: text('agy_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    claudePermissionMode: text('claude_permission_mode', {
      enum: ['native', 'ask', 'auto', 'full'],
    })
      .notNull()
      .default('ask'),
    codexPermissionMode: text('codex_permission_mode', { enum: ['native', 'ask', 'auto', 'full'] })
      .notNull()
      .default('native'),
    agyPermissionMode: text('agy_permission_mode', { enum: ['native', 'ask', 'auto', 'full'] })
      .notNull()
      .default('native'),
    maxDiscussionRounds: integer('max_discussion_rounds').notNull(),
    runningMessagePolicy: text('running_message_policy', {
      enum: ['immediate_safe_point', 'next_round'],
    }).notNull(),
    maxReviewCycles: integer('max_review_cycles').notNull(),
    maxRepairAttempts: integer('max_repair_attempts').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.revision] })],
)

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
    routeKind: text('route_kind', { enum: ['primary', 'agent', 'all'] }),
    routeAgentsJson: text('route_agents_json'),
    skillInvocationJson: text('skill_invocation_json'),
    routePendingAgentId: text('route_pending_agent_id', { enum: ['claude', 'codex', 'agy'] }),
    sourceMessageId: text('source_message_id'),
    originSideChatJson: text('origin_side_chat_json'),
    workspaceRestoreJson: text('workspace_restore_json'),
    content: text('content').notNull(),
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
    index('conversation_messages_run_role_idx').on(table.runId, table.role),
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
    uniqueIndex('conversation_messages_visible_reply_unique')
      .on(table.replyToMessageId, table.agentId)
      .where(
        sql`${table.role} = 'assistant' AND ${table.isVisible} = 1 AND ${table.replyToMessageId} IS NOT NULL`,
      ),
    index('conversation_messages_pending_route_idx')
      .on(table.routePendingAgentId, table.sessionId)
      .where(sql`${table.routePendingAgentId} IS NOT NULL`),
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
    contextSequence: integer('context_sequence').notNull(),
    contextRank: integer('context_rank').notNull(),
  },
  (table) => [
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

export const conversationImageAssets = sqliteTable(
  'conversation_image_assets',
  {
    pendingReceiptId: text('pending_receipt_id'),
    id: text('id').primaryKey(),
    ownerKey: text('owner_key').notNull(),
    ownerSessionId: text('owner_session_id').notNull(),
    name: text('name').notNull(),
    bytes: integer('bytes').notNull().default(0),
    ready: integer('ready', { mode: 'boolean' }).notNull().default(false),
    committed: integer('committed', { mode: 'boolean' }).notNull().default(false),
    mediaType: text('media_type', { enum: ['image/png', 'image/jpeg', 'image/webp'] }),
    width: integer('width'),
    height: integer('height'),
    sha256: text('sha256'),
    thumbnailBytes: integer('thumbnail_bytes').notNull().default(0),
    storageObjectId: text('storage_object_id'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('conversation_image_assets_owner_temp_idx')
      .on(t.ownerKey)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_temp_idx')
      .on(t.updatedAt)
      .where(sql`${t.committed} = 0`),
    index('conversation_image_assets_storage_object_idx').on(t.storageObjectId),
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
    sourceRunId: text('source_run_id').references(() => agentRuns.id, { onDelete: 'cascade' }),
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

export const agentRuns = sqliteTable(
  'agent_runs',
  {
    collaborationTaskId: text('collaboration_task_id'),
    answerFormat: text('answer_format', {
      enum: ['collaboration_envelope_v5'],
    }),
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
      ],
    }),
    failureMessage: text('failure_message'),
    handoffSourceIds: text('handoff_source_ids').notNull().default('[]'),
    handoffMessageCount: integer('handoff_message_count').notNull().default(0),
    peerProposalId: text('peer_proposal_id'),
    peerProposalTargetAgentId: text('peer_proposal_target_agent_id', {
      enum: ['claude', 'codex', 'agy'],
    }),
    peerProposalKind: text('peer_proposal_kind', {
      enum: ['supplement', 'fact_check', 'challenge', 'review'],
    }),
    peerProposalReason: text('peer_proposal_reason'),
    peerProposalState: text('peer_proposal_state', {
      enum: ['pending', 'accepted', 'dismissed', 'superseded'],
    }),
    peerProposalAcceptedMessageId: text('peer_proposal_accepted_message_id'),
    workspaceChangesJson: text('workspace_changes_json'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('agent_runs_one_active_per_session')
      .on(table.sessionId)
      .where(
        sql`${table.status} IN ('starting', 'running', 'recovering') AND ${table.controlDisposition} <> 'abandoned'`,
      ),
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
    index('agent_runs_session_agent_generation_idx').on(
      table.sessionId,
      table.agentId,
      table.bindingGeneration,
    ),
    index('agent_runs_native_latest_idx').on(table.sessionId, table.agentId, table.createdAt),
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
    uniqueIndex('agent_runs_reexecution_operation_idx')
      .on(table.reexecutionOperationId)
      .where(sql`${table.reexecutionOperationId} IS NOT NULL`),
    index('agent_runs_session_agent_accepted_idx')
      .on(table.sessionId, table.agentId, table.createdAt)
      .where(sql`${table.nativeTurnId} IS NOT NULL`),
    index('agent_runs_user_agent_accepted_idx')
      .on(table.userMessageId, table.agentId)
      .where(sql`${table.nativeTurnId} IS NOT NULL`),
    uniqueIndex('agent_runs_peer_proposal_unique')
      .on(table.peerProposalId)
      .where(sql`${table.peerProposalId} IS NOT NULL`),
  ],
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
    detailRevision: integer('detail_revision').notNull().default(0),
    status: text('status', { enum: ['running', 'completed', 'failed', 'interrupted'] }).notNull(),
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
    index('agent_run_activities_run_status_idx').on(table.runId, table.status),
  ],
)

export const sessionCheckpoints = sqliteTable(
  'session_checkpoints',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    runId: text('run_id').references(() => agentRuns.id, { onDelete: 'set null' }),
    sequence: integer('sequence').notNull(),
    kind: text('kind', {
      enum: ['task_baseline', 'turn_settled', 'protective_restore'],
    }).notNull(),
    refName: text('ref_name').notNull(),
    commitOid: text('commit_oid').notNull(),
    treeOid: text('tree_oid').notNull(),
    headCommitOid: text('head_commit_oid'),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    sourceCheckpointId: text('source_checkpoint_id'),
    rootDevice: text('root_device'),
    rootInode: text('root_inode'),
    skippedPathsJson: text('skipped_paths_json').notNull().default('[]'),
    incomplete: integer('incomplete', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('session_checkpoints_session_sequence_unique').on(table.sessionId, table.sequence),
    uniqueIndex('session_checkpoints_project_ref_unique').on(table.projectId, table.refName),
    index('session_checkpoints_project_tree_idx').on(table.projectId, table.treeOid),
    index('session_checkpoints_session_created_idx').on(table.sessionId, table.createdAt, table.id),
  ],
)

export const workspaceChangeSets = sqliteTable(
  'workspace_change_sets',
  {
    id: text('id')
      .primaryKey()
      .references(() => agentRuns.id, { onDelete: 'restrict' }),
    runId: text('run_id').notNull().unique(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'restrict' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    root: text('root').notNull(),
    rootDevice: text('root_device'),
    rootInode: text('root_inode'),
    preCheckpointId: text('pre_checkpoint_id').references(() => sessionCheckpoints.id, {
      onDelete: 'set null',
    }),
    postCheckpointId: text('post_checkpoint_id').references(() => sessionCheckpoints.id, {
      onDelete: 'set null',
    }),
    preTreeOid: text('pre_tree_oid'),
    postTreeOid: text('post_tree_oid'),
    state: text('state', {
      enum: ['recording', 'ready', 'mixed', 'undone', 'recovery_required'],
    })
      .notNull()
      .default('recording'),
    fileCount: integer('file_count').notNull().default(0),
    additions: integer('additions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0),
    undoUnavailableReason: text('undo_unavailable_reason'),
    effectsUncertain: integer('effects_uncertain', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    finalizedAt: text('finalized_at'),
    projectionPending: integer('projection_pending', { mode: 'boolean' }).notNull().default(true),
    revision: integer('revision').notNull().default(1),
  },
  (table) => [
    index('workspace_change_sets_root_state_idx').on(table.root, table.state),
    index('workspace_change_sets_session_created_idx').on(table.sessionId, table.createdAt),
    index('workspace_change_sets_project_pre_tree_idx').on(table.projectId, table.preTreeOid),
    index('workspace_change_sets_project_post_tree_idx').on(table.projectId, table.postTreeOid),
    index('workspace_change_sets_reconcile_id_idx')
      .on(table.id)
      .where(
        sql`${table.projectionPending} = 1 OR ${table.state} = 'recording' OR ${table.finalizedAt} IS NULL`,
      ),
  ],
)

export const workspaceFileChanges = sqliteTable(
  'workspace_file_changes',
  {
    changeSetId: text('change_set_id')
      .notNull()
      .references(() => workspaceChangeSets.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    previousPath: text('previous_path'),
    kind: text('kind', { enum: ['added', 'modified', 'deleted', 'renamed'] }).notNull(),
    beforeBlobOid: text('before_blob_oid'),
    beforeSha256: text('before_sha256'),
    beforeBytes: integer('before_bytes').notNull(),
    beforeMode: integer('before_mode').notNull(),
    afterBlobOid: text('after_blob_oid'),
    afterSha256: text('after_sha256'),
    afterBytes: integer('after_bytes').notNull(),
    afterMode: integer('after_mode').notNull(),
    additions: integer('additions'),
    deletions: integer('deletions'),
    hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
    undone: integer('undone', { mode: 'boolean' }).notNull().default(false),
    reason: text('reason'),
  },
  (table) => [primaryKey({ columns: [table.changeSetId, table.path] })],
)

export const workspaceRestoreOps = sqliteTable(
  'workspace_restore_ops',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    changeSetId: text('change_set_id').references(() => workspaceChangeSets.id, {
      onDelete: 'set null',
    }),
    kind: text('kind', { enum: ['undo', 'checkpoint_restore'] }).notNull(),
    status: text('status', { enum: ['applying', 'recovery_required', 'completed'] })
      .notNull()
      .default('applying'),
    root: text('root').notNull(),
    rootDevice: text('root_device'),
    rootInode: text('root_inode'),
    protectiveCheckpointId: text('protective_checkpoint_id').references(
      () => sessionCheckpoints.id,
      { onDelete: 'set null' },
    ),
    targetCheckpointId: text('target_checkpoint_id').references(() => sessionCheckpoints.id, {
      onDelete: 'set null',
    }),
    targetsJson: text('targets_json').notNull().default('[]'),
    reason: text('reason'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('workspace_restore_ops_root_status_idx').on(table.root, table.status),
    index('workspace_restore_ops_status_idx').on(table.status),
  ],
)

export const nativeAgentContexts = sqliteTable(
  'native_agent_contexts',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    nativeSessionId: text('native_session_id').notNull(),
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
      ],
    }),
    recoveryFailureMessage: text('recovery_failure_message'),
    rebuildMessageCount: integer('rebuild_message_count'),
    rebuiltThroughSequence: integer('rebuilt_through_sequence'),
    forkThroughSequence: integer('fork_through_sequence'),
    deliveredCutoffIdsJson: text('delivered_cutoff_ids_json'),
    workspaceSyncJournalSeq: integer('workspace_sync_journal_seq').notNull().default(-1),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.agentId] }),
    index('native_contexts_pending_permission_idx')
      .on(table.sessionId, table.agentId)
      .where(sql`${table.permissionRequestsJson} IS NOT NULL`),
    index('native_contexts_quit_unsettled_idx')
      .on(table.sessionId)
      .where(sql`${table.continuationState} IN ('responding', 'waiting_user')`),
    index('native_contexts_recovery_idx')
      .on(table.sessionId)
      .where(
        sql`${table.continuationState} IN ('responding','waiting_user','checking','rebuilding')`,
      ),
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
  ],
)

export const nativeRebuildOperations = sqliteTable(
  'native_rebuild_operations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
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
    uniqueIndex('native_rebuild_operations_returned_input_idx')
      .on(table.sessionId)
      .where(sql`json_extract(${table.returnedInputJson}, '$.state') IN ('pending', 'installed')`),
    index('native_rebuild_operations_unsettled_work_idx')
      .on(table.sessionId)
      .where(sql`${table.nativeWorkState} IN ('pending', 'unknown')`),
    index('native_rebuild_operations_binding_idx').on(
      table.sessionId,
      table.agentId,
      table.createdAt,
      table.id,
    ),
    uniqueIndex('native_rebuild_operations_one_pending_idx')
      .on(table.sessionId, table.agentId)
      .where(sql`${table.stage} IN ('preparing', 'creating', 'seeding', 'unconfirmed')`),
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
  },
  (table) => [index('session_forks_source_pending_idx').on(table.sourceSessionId, table.ready)],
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
/** User decisions stay durable across lost acknowledgements, cancellation and restart. */
export const relayDecisions = sqliteTable(
  'relay_decisions',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    taskId: text('task_id').references(() => collaborationTasks.id, { onDelete: 'cascade' }),
    matterKey: text('matter_key').notNull(),
    kind: text('kind', {
      enum: [
        'supplement_plan',
        'supplement_code_response',
        'repair',
        'rebuild_native_context',
        'scheduling_information',
        'prepared_input_continue',
        'reassign_roles',
        'extend_plan_review',
        'repair_role_request',
      ],
    }).notNull(),
    formatVersion: integer('format_version').notNull().default(1),
    state: text('state', {
      enum: [
        'requested',
        'awaiting_answer',
        'available',
        'bound',
        'cancelled',
        'invalid',
        'closed',
      ],
    }).notNull(),
    revision: integer('revision').notNull().default(0),
    afterRunId: text('after_run_id').references(() => agentRuns.id),
    handoffId: text('handoff_id'),
    proofJson: text('proof_json').notNull(),
    answerNonce: text('answer_nonce'),
    answerDigest: text('answer_digest'),
    answerJson: text('answer_json'),
    resultJson: text('result_json'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('relay_decisions_active_matter')
      .on(t.sessionId, t.matterKey)
      .where(sql`${t.active} = 1`),
    index('relay_decisions_session_active').on(t.sessionId, t.active),
    index('relay_decisions_task_state').on(t.taskId, t.state),
    index('relay_decisions_handoff_created').on(t.handoffId, t.createdAt, t.id),
    index('relay_decisions_matter_history').on(t.sessionId, t.matterKey, t.formatVersion),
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
    decisionId: text('decision_id').references(() => relayDecisions.id),
    rootReceiptId: text('root_receipt_id').notNull(),
    basisJson: text('basis_json').notNull(),
    state: text('state', {
      enum: ['available', 'bound', 'settled', 'unknown', 'not_sent', 'cancelled'],
    }).notNull(),
    boundRunId: text('bound_run_id').references(() => agentRuns.id),
    budgetReservationId: text('budget_reservation_id'),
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
/** Exact pathless root input and native-effective receipts; never an executable queue. */
export const runExecutionInputs = sqliteTable('run_execution_inputs', {
  runId: text('run_id')
    .primaryKey()
    .references(() => agentRuns.id, { onDelete: 'cascade' }),
  documentJson: text('document_json').notNull(),
  requestedJson: text('requested_json').notNull(),
  effectiveJson: text('effective_json'),
  executorId: text('executor_id'),
  nativeSessionId: text('native_session_id'),
  proofJson: text('proof_json'),
  nativeGeneration: text('native_generation').notNull(),
  configurationGeneration: integer('configuration_generation').notNull(),
  utilityEpoch: text('utility_epoch').notNull(),
  createdAt: text('created_at').notNull(),
})

/** One independently identified replacement per original fault. Startup never dispatches these rows. */
export const runReexecutionOperations = sqliteTable(
  'run_reexecution_operations',
  {
    id: text('id').primaryKey(),
    faultId: text('fault_id')
      .notNull()
      .references(() => schedulingRecoveryFaults.id),
    originalRunId: text('original_run_id')
      .notNull()
      .references(() => agentRuns.id),
    replacementRunId: text('replacement_run_id')
      .notNull()
      .references(() => agentRuns.id),
    budgetReservationId: text('budget_reservation_id')
      .notNull()
      .references(() => schedulingBudgetReservations.id),
    handoffJson: text('handoff_json').notNull(),
    dispatchGuardJson: text('dispatch_guard_json'),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('reserved'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('run_reexecution_operations_fault').on(table.faultId),
    uniqueIndex('run_reexecution_operations_replacement').on(table.replacementRunId),
    index('run_reexecution_operations_original').on(table.originalRunId),
  ],
)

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

/** Durable dispatch facts; configuration and task revisions never form the identity. */
export const schedulingHandoffs = sqliteTable(
  'scheduling_handoffs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    budgetSubjectId: text('budget_subject_id').notNull(),
    eventId: text('event_id').notNull(),
    slot: text('slot').notNull(),
    faultSubjectId: text('fault_subject_id'),
    factFingerprint: text('fact_fingerprint').notNull(),
    freshnessGuardJson: text('freshness_guard_json').notNull(),
    action: text('action'),
    runId: text('run_id').references(() => agentRuns.id, { onDelete: 'restrict' }),
    operationId: text('operation_id'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_handoffs_event_slot').on(t.budgetSubjectId, t.eventId, t.slot),
    uniqueIndex('scheduling_handoffs_run').on(t.runId),
  ],
)

export const schedulingBudgetCounters = sqliteTable('scheduling_budget_counters', {
  subjectId: text('subject_id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  evaluationCalls: integer('evaluation_calls').notNull().default(0),
  extraPlanTurns: integer('extra_plan_turns').notNull().default(0),
  extraCodeTurns: integer('extra_code_turns').notNull().default(0),
  automaticChecks: integer('automatic_checks').notNull().default(0),
  automaticResends: integer('automatic_resends').notNull().default(0),
})

export const schedulingEvaluations = sqliteTable(
  'scheduling_evaluations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    handoffId: text('handoff_id')
      .notNull()
      .references(() => schedulingHandoffs.id),
    budgetSubjectId: text('budget_subject_id').notNull(),
    factFingerprint: text('fact_fingerprint').notNull(),
    provider: text('provider', { enum: ['codex', 'claude', 'agy', 'openai'] }).notNull(),
    model: text('model').notNull(),
    configurationFingerprint: text('configuration_fingerprint').notNull(),
    inputSha256: text('input_sha256'),
    remoteOutcome: text('remote_outcome', {
      enum: ['not_sent', 'unknown', 'responded'],
    }),
    selectedCandidateId: text('selected_candidate_id'),
    handoffJson: text('handoff_json').notNull(),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    called: integer('called', { mode: 'boolean' }).notNull().default(false),
    outcome: text('outcome', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    }).notNull(),
    usageJson: text('usage_json'),
    physicalWitnessJson: text('physical_witness_json'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    settledAt: text('settled_at'),
  },
  (t) => [
    uniqueIndex('scheduling_evaluations_fact').on(t.budgetSubjectId, t.factFingerprint),
    index('scheduling_evaluations_activity_created').on(t.createdAt, t.id),
    index('scheduling_evaluations_activity_unresolved').on(t.active, t.createdAt, t.id),
    uniqueIndex('scheduling_evaluations_active_app')
      .on(t.active)
      .where(sql`${t.active} = 1`),
    index('scheduling_evaluations_handoff').on(t.handoffId),
  ],
)

/** The sole App-wide physical admission; evaluation.active is a compatibility projection. */
export const schedulingRuntimeOwners = sqliteTable(
  'scheduling_runtime_owners',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['probe', 'evaluation', 'check'] }).notNull(),
    sessionId: text('session_id').references(() => sessions.id),
    evaluationId: text('evaluation_id').references(() => schedulingEvaluations.id),
    provider: text('provider', { enum: ['codex', 'claude', 'agy', 'openai'] }).notNull(),
    model: text('model').notNull(),
    configurationFingerprint: text('configuration_fingerprint').notNull(),
    physicalWitnessJson: text('physical_witness_json'),
    httpOwnerJson: text('http_owner_json'),
    nativeGeneration: integer('native_generation').notNull().default(0),
    nativeStage: text('native_stage', {
      enum: [
        'host_metadata',
        'project_metadata',
        'guarded_context',
        'project_verification',
        'native_context',
      ],
    }),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    phase: text('phase', {
      enum: ['reserved', 'preparing', 'running', 'cleanup_unconfirmed', 'released'],
    })
      .notNull()
      .default('reserved'),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
    settledAt: text('settled_at'),
  },
  (t) => [
    uniqueIndex('scheduling_runtime_owners_active_app')
      .on(t.active)
      .where(sql`${t.active} = 1`),
    uniqueIndex('scheduling_runtime_owners_evaluation').on(t.evaluationId),
  ],
)

/** Already-closed native receipt files awaiting retirement; never an execution admission. */
export const schedulingPhysicalReceipts = sqliteTable(
  'scheduling_physical_receipts',
  {
    receiptId: text('receipt_id').primaryKey(),
    runtimeOwnerId: text('runtime_owner_id')
      .notNull()
      .references(() => schedulingRuntimeOwners.id, { onDelete: 'restrict' }),
    nativeGeneration: integer('native_generation').notNull(),
    witnessJson: text('witness_json').notNull(),
    state: text('state', { enum: ['pending', 'retiring'] }).notNull(),
    entryBytes: integer('entry_bytes').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_physical_receipts_generation').on(t.runtimeOwnerId, t.nativeGeneration),
  ],
)

export const schedulingBudgetReservations = sqliteTable(
  'scheduling_budget_reservations',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    handoffId: text('handoff_id')
      .notNull()
      .references(() => schedulingHandoffs.id),
    budgetSubjectId: text('budget_subject_id').notNull(),
    faultSubjectId: text('fault_subject_id'),
    factFingerprint: text('fact_fingerprint').notNull(),
    budget: text('budget', {
      enum: ['extra_plan_turn', 'extra_code_turn', 'automatic_check', 'automatic_resend'],
    }).notNull(),
    authorizationId: text('authorization_id'),
    replacesReservationId: text('replaces_reservation_id').references(
      (): AnySQLiteColumn => schedulingBudgetReservations.id,
    ),
    state: text('state', { enum: ['reserved', 'possibly_sent', 'settled', 'not_sent'] }).notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_budget_reservations_handoff')
      .on(t.handoffId, t.budget)
      .where(sql`${t.replacesReservationId} IS NULL`),
    uniqueIndex('scheduling_budget_reservations_replacement')
      .on(t.replacesReservationId)
      .where(sql`${t.replacesReservationId} IS NOT NULL`),
    uniqueIndex('scheduling_budget_reservations_fault_fact').on(
      t.faultSubjectId,
      t.budget,
      t.factFingerprint,
    ),
  ],
)

/** Immutable fault origin; settings changes/restarts cannot create new recovery eligibility. */
export const schedulingRecoveryFaults = sqliteTable(
  'scheduling_recovery_faults',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    faultKind: text('fault_kind', { enum: ['run', 'queue', 'rebuild'] }).notNull(),
    faultId: text('fault_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => agentRuns.id, { onDelete: 'restrict' }),
    agentId: text('agent_id', { enum: ['codex', 'claude', 'agy'] }).notNull(),
    utilityEpoch: text('utility_epoch').notNull(),
    configurationGeneration: integer('configuration_generation').notNull(),
    originSequence: integer('origin_sequence').notNull(),
    observedFingerprint: text('observed_fingerprint').notNull(),
    consideredFingerprint: text('considered_fingerprint'),
    armed: integer('armed', { mode: 'boolean' }).notNull().default(false),
    pending: integer('pending', { mode: 'boolean' }).notNull().default(false),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    latestAction: text('latest_action', { enum: ['check', 'resend'] })
      .notNull()
      .default('check'),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('not_sent'),
    physicalUnconfirmed: integer('physical_unconfirmed', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: text('created_at').notNull(),
    activityAt: text('activity_at').notNull(),
  },
  (t) => [
    uniqueIndex('scheduling_recovery_faults_origin').on(t.faultKind, t.faultId),
    index('scheduling_recovery_faults_eligible').on(
      t.utilityEpoch,
      t.configurationGeneration,
      t.active,
      t.pending,
      t.id,
    ),
    index('scheduling_recovery_faults_session').on(
      t.sessionId,
      t.active,
      t.utilityEpoch,
      t.configurationGeneration,
      t.agentId,
      t.faultKind,
    ),
    index('scheduling_recovery_faults_activity').on(t.activityAt, t.id),
    index('scheduling_recovery_faults_unresolved').on(t.physicalUnconfirmed, t.activityAt, t.id),
    index('scheduling_recovery_faults_run').on(t.runId, t.id),
  ],
)

/** Attempts own the existing App lease and original budget; no queued or restart replay intent. */
export const schedulingRecoveryAttempts = sqliteTable(
  'scheduling_recovery_attempts',
  {
    id: text('id')
      .primaryKey()
      .references(() => schedulingRuntimeOwners.id, { onDelete: 'restrict' }),
    faultId: text('fault_id')
      .notNull()
      .references(() => schedulingRecoveryFaults.id, { onDelete: 'restrict' }),
    reservationId: text('reservation_id')
      .notNull()
      .references(() => schedulingBudgetReservations.id, { onDelete: 'restrict' }),
    handoffJson: text('handoff_json').notNull(),
    utilityPid: integer('utility_pid').notNull(),
    physicalOwnerJson: text('physical_owner_json').notNull(),
    started: integer('started', { mode: 'boolean' }).notNull().default(false),
    result: text('result', {
      enum: ['reserved', 'possibly_sent', 'completed', 'failed', 'not_sent'],
    })
      .notNull()
      .default('reserved'),
    physicalReleased: integer('physical_released', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    deadline: text('deadline').notNull(),
  },
  (t) => [index('scheduling_recovery_attempts_fault').on(t.faultId, t.createdAt, t.id)],
)

/** Durable metadata projection of existing scheduling facts; never execution authority. */
export const schedulingActivity = sqliteTable(
  'scheduling_activity',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    evaluationId: text('evaluation_id').references(() => schedulingEvaluations.id),
    faultId: text('fault_id').references(() => schedulingRecoveryFaults.id),
    decisionId: text('decision_id').references(() => relayDecisions.id),
    rebuildId: text('rebuild_id').references(() => nativeRebuildOperations.id),
    handoffId: text('handoff_id').references(() => schedulingHandoffs.id),
    reason: text('reason', {
      enum: [
        'workflow',
        'input',
        'native_check',
        'queue_check',
        'rebuild_check',
        'confirmed_resend',
        'native_rebuild',
      ],
    }).notNull(),
    suggestionState: text('suggestion_state').notNull().default('none'),
    action: text('action'),
    actionResult: text('action_result'),
    unresolved: integer('unresolved', { mode: 'boolean' }).notNull().default(true),
    activityAt: text('activity_at').notNull(),
  },
  (t) => [
    index('scheduling_activity_created').on(t.activityAt, t.id),
    index('scheduling_activity_unresolved').on(t.unresolved, t.activityAt, t.id),
    uniqueIndex('scheduling_activity_evaluation').on(t.evaluationId),
    uniqueIndex('scheduling_activity_fault').on(t.faultId),
    index('scheduling_activity_handoff').on(t.handoffId),
    uniqueIndex('scheduling_activity_decision').on(t.decisionId),
    uniqueIndex('scheduling_activity_rebuild').on(t.rebuildId),
  ],
)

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

export const sideChatOperations = sqliteTable(
  'side_chat_operations',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['create', 'sync_main'] }).notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    targetSessionId: text('target_session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    requestSha256: text('request_sha256').notNull(),
    receiptJson: text('receipt_json'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('side_chat_operations_session_kind_idx').on(table.sessionId, table.kind),
    index('side_chat_operations_target_kind_idx').on(table.targetSessionId, table.kind),
  ],
)

export const schema = {
  schedulingSettings,
  schedulingHandoffs,
  schedulingBudgetCounters,
  schedulingEvaluations,
  schedulingRuntimeOwners,
  schedulingPhysicalReceipts,
  schedulingBudgetReservations,
  schedulingRecoveryFaults,
  schedulingRecoveryAttempts,
  schedulingActivity,
  runExecutionInputs,
  runReexecutionOperations,
  conversationOutputSnapshots,
  conversationQueueOperations,
  nativePresenceMetadata,
  sessionOpenOperations,
  workspaceArchiveOperations,
  commentDraftReceipts,
  collaborationTodos,
  collaborationTodoRevisions,
  collaborationTurnAuthorizations,
  conversationInputBatches,
  conversationInputBatchMembers,
  collaborationRequiredInputMembers,
  conversationRunSourceRefs,
  conversationRebuildSourceRefs,
  collaborationReviewFacts,
  collaborationResultApplications,
  collaborationResultOperations,
  collaborationResultInputResponses,
  collaborationInputs,
  collaborationTasks,
  relayDecisions,
  collaborationActionReceipts,
  collaborationTurns,
  collaborationReportItems,
  collaborationMarkdownPages,
  conversationImageAssets,
  conversationMessageImages,
  pactSchemaMeta,
  appearanceSettings,
  appUpdateSettings,
  appUpdateNotices,
  appSetupState,
  defaultSessionSettings,
  sessionCatalogRevisions,
  runtimeCliPaths,
  projects,
  sessionWorktrees,
  sessions,
  sessionSettingsRevisions,
  conversationMessages,
  conversationBodyInputs,
  conversationBodyParts,
  anchoredComments,
  agentRuns,
  sessionCheckpoints,
  workspaceChangeSets,
  workspaceFileChanges,
  agentRunActivities,
  nativeAgentContexts,
  nativeRebuildOperations,
  agentEventJournal,
  sessionForkOperations,
  nativeForkIntents,
  nativeForkCandidateReceipts,
  conversationCutoffs,
  conversationCutoffRevisions,
  sideChatOperations,
}
