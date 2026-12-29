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

import { agentRuns } from './conversation-and-runs.js'
import { projects, sessions } from './projects-and-sessions.js'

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
    workspaceGeneration: integer('workspace_generation').notNull().default(0),
  },
  (table) => [
    index('session_checkpoints_run_id_idx').on(table.runId),

    index('session_checkpoints_generation_idx').on(
      table.sessionId,
      table.workspaceGeneration,
      table.sequence,
    ),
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
    undoUnavailableCode:
      text('undo_unavailable_code').$type<import('@pact/contracts').WorkspaceUndoUnavailableCode>(),
    effectsUncertain: integer('effects_uncertain', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
    finalizedAt: text('finalized_at'),
    projectionPending: integer('projection_pending', { mode: 'boolean' }).notNull().default(true),
    revision: integer('revision').notNull().default(1),
    workspaceGeneration: integer('workspace_generation').notNull().default(0),
  },
  (table) => [
    index('workspace_change_sets_pre_checkpoint_id_idx').on(table.preCheckpointId),
    index('workspace_change_sets_post_checkpoint_id_idx').on(table.postCheckpointId),
    check(
      'workspace_change_sets_undo_code_check',
      sql.raw(
        "undo_unavailable_code IS NULL OR undo_unavailable_code IN ('concurrent_write_overlap','inherited_history','earlier_workspace','file_limit_exceeded','recording_interrupted','snapshot_aged_out','snapshot_unavailable')",
      ),
    ),
    check(
      'workspace_change_sets_undo_parity_check',
      sql.raw('(undo_unavailable_reason IS NULL) = (undo_unavailable_code IS NULL)'),
    ),

    index('workspace_change_sets_root_state_idx').on(table.root, table.state),
    index('workspace_change_sets_root_finalized_idx')
      .on(table.root, table.finalizedAt)
      .where(
        sql`${table.state} != 'undone' AND ${table.fileCount} > 0 AND ${table.finalizedAt} IS NOT NULL`,
      ),
    index('workspace_change_sets_recording_session_idx')
      .on(table.sessionId)
      .where(sql`${table.state} = 'recording'`),
    index('workspace_change_sets_generation_idx')
      .on(table.sessionId, table.workspaceGeneration, table.createdAt)
      .where(sql`${table.state} != 'undone' AND ${table.fileCount} > 0`),
    index('workspace_change_sets_session_created_idx').on(table.sessionId, table.createdAt),
    index('workspace_change_sets_session_active_created_idx')
      .on(table.sessionId, table.createdAt)
      .where(sql`${table.state} != 'undone' AND ${table.fileCount} > 0`),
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
  (table) => [
    primaryKey({ columns: [table.changeSetId, table.path] }),
    index('workspace_file_changes_changeset_previous_path_idx')
      .on(table.changeSetId, table.previousPath)
      .where(sql`${table.previousPath} IS NOT NULL`),
  ],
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
    kind: text('kind', { enum: ['undo', 'checkpoint_restore', 'hunk_reject'] }).notNull(),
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
    index('workspace_restore_ops_session_id_idx').on(table.sessionId),
    index('workspace_restore_ops_project_id_idx').on(table.projectId),
    index('workspace_restore_ops_change_set_id_idx').on(table.changeSetId),
    index('workspace_restore_ops_target_checkpoint_id_idx').on(table.targetCheckpointId),
    index('workspace_restore_ops_protective_checkpoint_id_idx').on(table.protectiveCheckpointId),

    index('workspace_restore_ops_root_status_idx').on(table.root, table.status),
    index('workspace_restore_ops_root_completed_idx')
      .on(table.root, table.updatedAt)
      .where(sql`${table.status} = 'completed'`),
    index('workspace_restore_ops_status_idx').on(table.status),
  ],
)

export const workspaceReviewDecisions = sqliteTable(
  'workspace_review_decisions',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    scopeKey: text('scope_key').notNull(),
    filePath: text('file_path').notNull(),
    hunkKey: text('hunk_key').notNull(),
    decision: text('decision', { enum: ['accepted', 'rejected', 'pending'] }).notNull(),
    baseHash: text('base_hash'),
    modifiedHash: text('modified_hash'),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.sessionId, table.scopeKey, table.filePath, table.hunkKey],
    }),
  ],
)
