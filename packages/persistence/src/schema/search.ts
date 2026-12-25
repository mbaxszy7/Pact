import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { projects, sessions } from './projects-and-sessions.js'

/**
 * External-content source table backing the SQLite FTS5 `search_fts` virtual table.
 * Authoritative content lives in domain tables; `body_text` is UTF-8 codepoint-safe truncated
 * to 32 KiB for index sizing without mutating any source row.
 */
export const searchDocuments = sqliteTable(
  'search_documents',
  {
    docId: integer('doc_id').primaryKey(),
    entityKind: text('entity_kind', {
      enum: ['session', 'message', 'plan', 'review_finding', 'comment', 'worktree'],
    }).notNull(),
    entityId: text('entity_id').notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').references(() => sessions.id, { onDelete: 'cascade' }),
    parentSessionId: text('parent_session_id'),
    messageId: text('message_id'),
    messageSequence: integer('message_sequence'),
    runId: text('run_id'),
    filePath: text('file_path'),
    lineNumber: integer('line_number'),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull().default(''),
    bodyText: text('body_text').notNull(),
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    isArchived: integer('is_archived', { mode: 'boolean' }).notNull().default(false),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    uniqueIndex('search_documents_entity_unique').on(table.entityKind, table.entityId),
    index('search_documents_project_archived_updated_idx').on(
      table.projectId,
      table.isArchived,
      table.updatedAt,
      table.docId,
    ),
    index('search_documents_archived_updated_idx').on(
      table.isArchived,
      table.updatedAt,
      table.docId,
    ),
    index('search_documents_project_updated_idx').on(table.projectId, table.updatedAt, table.docId),
    index('search_documents_project_kind_archived_updated_idx').on(
      table.projectId,
      table.entityKind,
      table.isArchived,
      table.updatedAt,
      table.docId,
    ),
    index('search_documents_session_kind_idx').on(table.sessionId, table.entityKind),
  ],
)

/**
 * Crash-resumable background backfill watermark per searchable source table.
 * Never populated inside DDL migrations; Utility advances rows in short bounded batches
 * after `runtime.ready.event`.
 */
export const searchBackfillState = sqliteTable('search_backfill_state', {
  sourceKind: text('source_kind', {
    enum: [
      'session',
      'worktree',
      'message',
      'comment',
      'plan',
      'review_finding',
      'assistant_display',
    ],
  }).primaryKey(),
  cursorKey: text('cursor_key').notNull().default(''),
  completed: integer('completed', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
})
