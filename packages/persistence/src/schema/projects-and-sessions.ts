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

export const projectSessionDefaults = sqliteTable(
  'project_session_defaults',
  {
    projectId: text('project_id')
      .primaryKey()
      .references(() => projects.id, { onDelete: 'cascade' }),
    leadAgentId: text('lead_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    leadModel: text('lead_model'),
    leadEffort: text('lead_effort'),
    leadSpeed: text('lead_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    leadCapability: text('lead_capability', { enum: ['read_only', 'write'] })
      .notNull()
      .default('write'),
    leadInstructions: text('lead_instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    permissionMode: text('permission_mode', { enum: ['native', 'ask', 'auto', 'full'] }),
    updatedAt: text('updated_at').notNull(),
  },
  () => [
    check(
      'project_session_defaults_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check(
      'project_session_defaults_lead_agent_check',
      sql.raw("lead_agent_id IN ('claude', 'codex', 'agy')"),
    ),
    check(
      'project_session_defaults_lead_speed_check',
      sql.raw("lead_speed IN ('native', 'standard', 'fast')"),
    ),
    check(
      'project_session_defaults_lead_capability_check',
      sql.raw("lead_capability IN ('read_only', 'write')"),
    ),
    check(
      'project_session_defaults_lead_instructions_len_check',
      sql.raw('octet_length(lead_instructions) <= 16384'),
    ),
    check(
      'project_session_defaults_permission_mode_check',
      sql.raw("permission_mode IS NULL OR permission_mode IN ('native', 'ask', 'auto', 'full')"),
    ),
  ],
)

export const projectDefaultRoles = sqliteTable(
  'project_default_roles',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projectSessionDefaults.projectId, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    slug: text('slug').notNull(),
    isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
    displayName: text('display_name').notNull(),
    specialty: text('specialty').notNull(),
    capability: text('capability', { enum: ['read_only', 'write'] }).notNull(),
    writeScopeJson: text('write_scope_json'),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    model: text('model'),
    effort: text('effort'),
    speed: text('speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    instructions: text('instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    position: integer('position').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.id] }),
    uniqueIndex('project_default_roles_project_slug_unique').on(table.projectId, table.slug),
    index('project_default_roles_project_position_idx').on(
      table.projectId,
      table.position,
      table.id,
    ),
    check(
      'project_default_roles_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check('project_default_roles_is_builtin_check', sql.raw('is_builtin IN (0, 1)')),
    check(
      'project_default_roles_capability_check',
      sql.raw("capability IN ('read_only', 'write')"),
    ),
    check('project_default_roles_agent_check', sql.raw("agent_id IN ('claude', 'codex', 'agy')")),
    check('project_default_roles_speed_check', sql.raw("speed IN ('native', 'standard', 'fast')")),
    check(
      'project_default_roles_builtin_advisor_check',
      sql.raw(
        "(is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only') OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead')",
      ),
    ),
  ],
)

export const projectScripts = sqliteTable(
  'project_scripts',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    command: text('command').notNull(),
    icon: text('icon', { enum: ['play', 'test', 'lint', 'build', 'configure', 'debug'] })
      .notNull()
      .default('play'),
    sortOrder: integer('sort_order').notNull().default(0),
    lastUsedAt: text('last_used_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_project_scripts_project').on(table.projectId, table.sortOrder, table.id),
    check(
      'project_scripts_icon_check',
      sql.raw("icon IN ('play','test','lint','build','configure','debug')"),
    ),
  ],
)

export const managedWorktreeRoots = sqliteTable('managed_worktree_roots', {
  rootKey: text('root_key').primaryKey(),
  rawPath: text('raw_path').notNull(),
  canonicalPath: text('canonical_path').notNull(),
  layoutFamily: text('layout_family', { enum: ['legacy', 'compact-v1', 'flat-v2'] }).notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const sessionWorktrees = sqliteTable(
  'session_worktrees',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    canonicalPath: text('canonical_path').notNull(),
    layoutVersion: text('layout_version', { enum: ['legacy', 'compact-v1', 'flat-v2'] }),
    managedRoot: text('managed_root'),
    checkoutTopLevel: text('checkout_top_level'),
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
    uniqueIndex('session_worktrees_live_checkout_top_level_unique')
      .on(table.checkoutTopLevel)
      .where(sql`${table.checkoutTopLevel} IS NOT NULL AND ${table.status} <> 'removed'`),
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
    intentRevision: integer('intent_revision').notNull().default(0),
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
    autoApproveReadOnlyDelegations: integer('auto_approve_read_only_delegations', {
      mode: 'boolean',
    })
      .notNull()
      .default(false),
    autoApproveWriteGrantsJson: text('auto_approve_write_grants_json').notNull().default('[]'),
    delegationLimitDisabled: integer('delegation_limit_disabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    mutationSeq: integer('mutation_seq').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    archivedAt: text('archived_at'),
    pinnedAt: text('pinned_at'),
    workspaceGeneration: integer('workspace_generation').notNull().default(0),
  },
  (table) => [
    index('sessions_project_pinned_idx')
      .on(table.projectId, table.pinnedAt, table.id)
      .where(
        sql`${table.pinnedAt} IS NOT NULL AND ${table.parentSessionId} IS NULL AND ${table.status} <> 'archived'`,
      ),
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
    index('sessions_project_live_root_updated_idx')
      .on(table.projectId, table.updatedAt, table.id)
      .where(
        sql`${table.parentSessionId} IS NULL AND ${table.archivedAt} IS NULL AND ${table.status} <> 'archived'`,
      ),
    index('sessions_live_root_updated_idx')
      .on(table.updatedAt, table.id)
      .where(
        sql`${table.parentSessionId} IS NULL AND ${table.archivedAt} IS NULL AND ${table.status} <> 'archived'`,
      ),
    index('sessions_parent_created_id_idx').on(table.parentSessionId, table.createdAt, table.id),
    index('sessions_worktree_references_idx')
      .on(table.worktreeId)
      .where(sql`${table.worktreeId} IS NOT NULL`),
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

export const sessionOpenOperations = sqliteTable(
  'session_open_operations',
  {
    openingId: text('opening_id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
  },
  (t) => [index('session_open_operations_session_id_idx').on(t.sessionId)],
)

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
    index('workspace_archive_operations_session_id_idx').on(table.sessionId),
    index('workspace_archive_operations_project_id_idx').on(table.projectId),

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
    leadAgentId: text('lead_agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    leadModel: text('lead_model'),
    leadEffort: text('lead_effort'),
    leadSpeed: text('lead_speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    leadPermissionMode: text('lead_permission_mode', {
      enum: ['native', 'ask', 'auto', 'full'],
    })
      .notNull()
      .default('ask'),
    leadCapability: text('lead_capability', { enum: ['read_only', 'write'] })
      .notNull()
      .default('write'),
    leadInstructions: text('lead_instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    runningMessagePolicy: text('running_message_policy', {
      enum: ['immediate_safe_point', 'next_round'],
    })
      .notNull()
      .default('next_round'),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.revision] }),
    check(
      'session_settings_revisions_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check(
      'session_settings_revisions_lead_agent_check',
      sql.raw("lead_agent_id IN ('claude', 'codex', 'agy')"),
    ),
    check(
      'session_settings_revisions_lead_speed_check',
      sql.raw("lead_speed IN ('native', 'standard', 'fast')"),
    ),
    check(
      'session_settings_revisions_lead_perm_check',
      sql.raw("lead_permission_mode IN ('native', 'ask', 'auto', 'full')"),
    ),
    check(
      'session_settings_revisions_lead_capability_check',
      sql.raw("lead_capability IN ('read_only', 'write')"),
    ),
    check(
      'session_settings_revisions_lead_instructions_len_check',
      sql.raw('octet_length(lead_instructions) <= 16384'),
    ),
  ],
)

export const sessionRoles = sqliteTable(
  'session_roles',
  {
    id: text('id').notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
    definitionRevision: integer('definition_revision').notNull().default(1),
    displayName: text('display_name').notNull(),
    specialty: text('specialty').notNull(),
    capability: text('capability', { enum: ['read_only', 'write'] }).notNull(),
    writeScopeJson: text('write_scope_json'),
    agentId: text('agent_id', { enum: ['claude', 'codex', 'agy'] }).notNull(),
    model: text('model'),
    effort: text('effort'),
    speed: text('speed', { enum: ['native', 'standard', 'fast'] })
      .notNull()
      .default('native'),
    instructions: text('instructions').notNull().default(''),
    pinnedSkillsJson: text('pinned_skills_json').notNull().default('[]'),
    position: integer('position').notNull().default(0),
    retiredAt: text('retired_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.id] }),
    uniqueIndex('session_roles_active_slug_unique')
      .on(table.sessionId, table.slug)
      .where(sql`${table.retiredAt} IS NULL`),
    index('session_roles_active_position_idx')
      .on(table.sessionId, table.position, table.id)
      .where(sql`${table.retiredAt} IS NULL`),
    check(
      'session_roles_pinned_skills_len_check',
      sql.raw('octet_length(pinned_skills_json) <= 4096'),
    ),
    check('session_roles_is_builtin_check', sql.raw('is_builtin IN (0, 1)')),
    check('session_roles_capability_check', sql.raw("capability IN ('read_only', 'write')")),
    check('session_roles_agent_check', sql.raw("agent_id IN ('claude', 'codex', 'agy')")),
    check('session_roles_speed_check', sql.raw("speed IN ('native', 'standard', 'fast')")),
    check(
      'session_roles_builtin_advisor_check',
      sql.raw(
        "(is_builtin = 1 AND id = 'builtin:advisor' AND slug = 'advisor' AND capability = 'read_only' AND retired_at IS NULL) OR (is_builtin = 0 AND id <> 'builtin:advisor' AND slug <> 'advisor' AND id <> 'lead' AND slug <> 'lead')",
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
