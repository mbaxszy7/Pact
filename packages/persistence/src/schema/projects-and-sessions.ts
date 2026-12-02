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
    lastMainDeliveryAt: text('last_main_delivery_at'),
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
