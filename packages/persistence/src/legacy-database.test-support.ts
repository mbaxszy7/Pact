import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'

import type { PactDatabase } from './pact-database.js'

import { agentRuns, agentRunActivities, sessions } from './schema/index.js'

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`

function names(value: unknown): { name: string }[] {
  if (!Array.isArray(value)) throw new Error('Invalid legacy schema metadata.')
  return value.map((row: unknown) => {
    if (!row || typeof row !== 'object' || !('name' in row) || typeof row.name !== 'string')
      throw new Error('Invalid legacy schema name.')
    return { name: row.name }
  })
}

/** Builds the real historical schema and copies only columns that existed then. */
export function copyLegacyDatabase(
  current: PactDatabase,
  filePath: string,
  migrationsFolder: string,
  throughMigration: number,
): void {
  const legacy = new Database(filePath)
  // Historical tables include forward/cyclic references; validate after the copy.
  legacy.pragma('foreign_keys = OFF')
  try {
    legacy.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
    )
    legacy.transaction(() => {
      for (const migration of readMigrationFiles({ migrationsFolder }).slice(
        0,
        throughMigration + 1,
      )) {
        for (const statement of migration.sql) legacy.exec(statement)
        legacy
          .prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)')
          .run(migration.hash, migration.folderMillis)
      }
      const tables = names(
        legacy
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'",
          )
          .all(),
      )
      const currentTables = new Set(
        names(
          current.drizzle.all(
            sql.raw(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations'",
            ),
          ),
        ).map((row) => row.name),
      )
      for (const { name } of tables) {
        if (!currentTables.has(name)) continue
        const currentColumns = new Set(
          names(current.drizzle.all(sql.raw(`PRAGMA table_info(${quote(name)})`))).map(
            (column) => column.name,
          ),
        )
        const legacyColumns = names(legacy.prepare(`PRAGMA table_info(${quote(name)})`).all())
        if (
          (name === 'session_settings_revisions' || name === 'default_session_settings') &&
          !currentColumns.has('primary_agent_id') &&
          legacyColumns.some((column) => column.name === 'primary_agent_id')
        ) {
          const allLegacyCols = legacyColumns.map((column) => column.name)
          const rawRows = current.drizzle.all<Record<string, unknown>>(
            sql.raw(`SELECT * FROM ${quote(name)}`),
          )
          legacy.prepare(`DELETE FROM ${quote(name)}`).run()
          const insert = legacy.prepare(
            `INSERT INTO ${quote(name)} (${allLegacyCols.map(quote).join(', ')}) VALUES (${allLegacyCols.map(() => '?').join(', ')})`,
          )
          for (const row of rawRows) {
            const leadAgent =
              typeof row['lead_agent_id'] === 'string' ? row['lead_agent_id'] : 'codex'
            const rowSessionId = typeof row['session_id'] === 'string' ? row['session_id'] : ''
            const advisorRole =
              name === 'default_session_settings'
                ? current.drizzle.all<Record<string, unknown>>(
                    sql.raw("SELECT * FROM default_roles WHERE id = 'builtin:advisor' LIMIT 1"),
                  )[0]
                : current.drizzle.all<Record<string, unknown>>(
                    sql.raw(
                      `SELECT * FROM session_roles WHERE session_id = '${rowSessionId.replaceAll("'", "''")}' AND id = 'builtin:advisor' LIMIT 1`,
                    ),
                  )[0]
            let secondaryAgent =
              typeof advisorRole?.['agent_id'] === 'string'
                ? advisorRole['agent_id']
                : leadAgent === 'claude'
                  ? 'codex'
                  : 'claude'
            if (secondaryAgent === leadAgent) {
              secondaryAgent = leadAgent === 'claude' ? 'codex' : 'claude'
            }
            const leadPerm =
              typeof row['lead_permission_mode'] === 'string'
                ? row['lead_permission_mode']
                : leadAgent === 'codex'
                  ? 'native'
                  : 'ask'
            const synthesized: Record<string, unknown> = {
              ...row,
              primary_agent_id: leadAgent,
              secondary_agent_id: secondaryAgent,
              claude_model:
                leadAgent === 'claude'
                  ? (row['lead_model'] ?? null)
                  : advisorRole?.['agent_id'] === 'claude'
                    ? (advisorRole['model'] ?? null)
                    : null,
              claude_effort:
                leadAgent === 'claude'
                  ? (row['lead_effort'] ?? null)
                  : advisorRole?.['agent_id'] === 'claude'
                    ? (advisorRole['effort'] ?? null)
                    : null,
              claude_speed:
                leadAgent === 'claude'
                  ? (row['lead_speed'] ?? 'native')
                  : advisorRole?.['agent_id'] === 'claude'
                    ? (advisorRole['speed'] ?? 'native')
                    : 'native',
              codex_model:
                leadAgent === 'codex'
                  ? (row['lead_model'] ?? null)
                  : advisorRole?.['agent_id'] === 'codex'
                    ? (advisorRole['model'] ?? null)
                    : null,
              codex_effort:
                leadAgent === 'codex'
                  ? (row['lead_effort'] ?? null)
                  : advisorRole?.['agent_id'] === 'codex'
                    ? (advisorRole['effort'] ?? null)
                    : null,
              codex_speed:
                leadAgent === 'codex'
                  ? (row['lead_speed'] ?? 'native')
                  : advisorRole?.['agent_id'] === 'codex'
                    ? (advisorRole['speed'] ?? 'native')
                    : 'native',
              agy_model:
                leadAgent === 'agy'
                  ? (row['lead_model'] ?? null)
                  : advisorRole?.['agent_id'] === 'agy'
                    ? (advisorRole['model'] ?? null)
                    : null,
              agy_effort:
                leadAgent === 'agy'
                  ? (row['lead_effort'] ?? null)
                  : advisorRole?.['agent_id'] === 'agy'
                    ? (advisorRole['effort'] ?? null)
                    : null,
              agy_speed:
                leadAgent === 'agy'
                  ? (row['lead_speed'] ?? 'native')
                  : advisorRole?.['agent_id'] === 'agy'
                    ? (advisorRole['speed'] ?? 'native')
                    : 'native',
              claude_permission_mode: leadAgent === 'claude' ? leadPerm : 'ask',
              codex_permission_mode: leadAgent === 'codex' ? leadPerm : 'native',
              agy_permission_mode: leadAgent === 'agy' ? leadPerm : 'ask',
              max_discussion_rounds: 6,
              running_message_policy: 'immediate_safe_point',
              max_review_cycles: 3,
              max_repair_attempts: 3,
            }
            insert.run(...allLegacyCols.map((col) => synthesized[col] ?? null))
          }
          continue
        }
        const columns = legacyColumns.filter(
          (column) =>
            currentColumns.has(column.name) &&
            (name !== 'scheduling_settings' || column.name !== 'selection_json'),
        )
        if (columns.length === 0) continue
        const projection = columns.map((column) => quote(column.name)).join(', ')
        const rows = current.drizzle.all<Record<string, unknown>>(
          sql.raw(`SELECT ${projection} FROM ${quote(name)}`),
        )
        legacy.prepare(`DELETE FROM ${quote(name)}`).run()
        const insert = legacy.prepare(
          `INSERT INTO ${quote(name)} (${projection}) VALUES (${columns.map(() => '?').join(', ')})`,
        )
        for (const row of rows) insert.run(...columns.map((column) => row[column.name]))
      }
    })()
    const violations: unknown = legacy.pragma('foreign_key_check')
    if (!Array.isArray(violations) || violations.length > 0)
      throw new Error('Invalid legacy fixture references.')
  } finally {
    legacy.close()
  }
}

/** Seeds a persisted pre-removal answer attempt; production has no replay command. */
export function seedHistoricalAnswerAttempt(database: PactDatabase, originalRunId: string) {
  const repository = database.conversationRepository
  const original = repository.findRun(originalRunId)
  const stored = database.drizzle
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, originalRunId))
    .get()
  if (!original || !stored) throw new Error('Missing historical Run fixture.')
  const message = repository.message(original.userMessageId, original.sessionId)
  if (!message) throw new Error('Missing historical Message fixture.')
  const current = database.sessionRepository.find(original.sessionId)!
  const id = crypto.randomUUID(),
    timestamp = new Date().toISOString()
  database.drizzle.transaction((transaction) => {
    if (original.status === 'recovering') {
      transaction
        .update(agentRuns)
        .set({ status: 'interrupted' })
        .where(eq(agentRuns.id, originalRunId))
        .run()
      transaction
        .update(agentRunActivities)
        .set({ status: 'failed' })
        .where(eq(agentRunActivities.runId, originalRunId))
        .run()
    }
    transaction
      .insert(agentRuns)
      .values({
        contextMode: 'incremental_handoff' as const,
        id,
        sessionId: original.sessionId,
        userMessageId: original.userMessageId,
        agentId: original.agentId,
        roleId: stored.roleId,
        roleSlug: stored.roleSlug,
        roleDisplayName: stored.roleDisplayName,
        roleCapability: stored.roleCapability,
        rolePersistence: stored.rolePersistence,
        turnWriteAccess: stored.turnWriteAccess,
        status: 'starting',
        attemptCount: 1,
        bindingGeneration:
          repository.nativeContext(original.sessionId, original.agentId, stored.roleId)
            ?.bindingGeneration ?? 1,
        nativeEffectsState: 'not_dispatched',
        settingsRevision: original.settingsRevision,
        permissionMode:
          (original.agentId === current.settings.lead.agentId
            ? current.settings.lead.permissionMode
            : undefined) ?? (original.agentId === 'codex' ? 'native' : 'ask'),
        model: original.model,
        effort: original.effort,
        handoffSourceIds: stored.handoffSourceIds,
        handoffMessageCount: stored.handoffMessageCount,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run()
    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: timestamp })
      .where(eq(sessions.id, original.sessionId))
      .run()
  })
  const run = repository.findRun(id)!
  return {
    run,
    message,
    comments: repository.commentsForMessage(message.id),
    patch: repository.runPatch(id),
  }
}
