import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { BUILTIN_ADVISOR_ROLE_ID, defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { appLocaleSettings } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const allMigrations = readMigrationFiles({ migrationsFolder })
const now = '2026-12-07T00:00:00.000Z'

const tempDirs: string[] = []
const databases: PactDatabase[] = []

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return join(dir, 'pact.sqlite')
}

function expectSqliteCheckConstraint(fn: () => void): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeDefined()
  const cause =
    caught instanceof Error && 'cause' in caught ? (caught as { cause?: unknown }).cause : caught
  const detail = cause instanceof Error ? cause.message : String(cause)
  expect(detail).toMatch(/CHECK constraint/iu)
}

describe('Migration 0118_app_locale_settings, LocaleSettingsRepository & placeholder provenance', () => {
  it('upgrades a populated 0117 database (preserving read-only Lead) and performs zero writes on get()', async () => {
    const filePath = await tempDbPath('pact-0117-to-0118-')
    const upTo0117 = allMigrations.slice(0, 118)
    expect(upTo0117.length).toBe(118)

    const raw = new Database(filePath)
    const projectId = randomUUID()
    const sessionId = randomUUID()
    try {
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY NOT NULL, hash TEXT NOT NULL, created_at NUMERIC)',
      )
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        for (const migration of upTo0117) {
          for (const stmt of migration.sql) raw.exec(stmt)
          raw
            .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
            .run(migration.hash, migration.folderMillis)
        }
        raw
          .prepare(
            `INSERT INTO default_session_settings (
               id, lead_agent_id, lead_model, lead_effort, lead_speed, lead_capability,
               running_message_policy, updated_at
             ) VALUES (1, 'codex', NULL, NULL, 'native', 'read_only', 'immediate_safe_point', ?)`,
          )
          .run(now)
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Upgrade 0117', '/upgrade/0117', 'git', now)
        raw
          .prepare(
            `INSERT INTO sessions (id, project_id, title, title_source, status, settings_revision, last_seen_message_sequence, created_at, updated_at)
             VALUES (?, ?, 'New session', 'placeholder', 'idle', 1, 0, ?, ?)`,
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            `INSERT INTO session_settings_revisions (
               session_id, revision, lead_agent_id, lead_model, lead_effort, lead_speed,
               lead_capability, lead_permission_mode, running_message_policy, created_at
             ) VALUES (?, 1, 'codex', NULL, NULL, 'native', 'read_only', 'full', 'immediate_safe_point', ?)`,
          )
          .run(sessionId, now)
        raw
          .prepare(
            `INSERT INTO session_roles (
               session_id, id, slug, is_builtin, display_name, specialty, capability,
               agent_id, model, effort, speed, instructions, position, definition_revision, created_at, updated_at
             ) VALUES (?, ?, 'advisor', 1, 'Chief Advisor', 'Reviews plans and code', 'read_only', 'claude', NULL, NULL, 'native', '', 0, 1, ?, ?)`,
          )
          .run(sessionId, BUILTIN_ADVISOR_ROLE_ID, now, now)
      })()
    } finally {
      raw.close()
    }

    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)

    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
    expect(db.defaultSessionSettingsRepository.read()?.settings.lead.capability).toBe('read_only')
    expect(db.sessionRepository.find(sessionId)?.settings.lead.capability).toBe('read_only')

    // Prove strictly zero-write SELECT under SQLite query_only=ON.
    db.drizzle.run(sql`PRAGMA query_only = ON`)
    try {
      expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })
      expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })
    } finally {
      db.drizzle.run(sql`PRAGMA query_only = OFF`)
    }
  })

  it('enforces CAS revisions, SQLite CHECK constraints, legacy zh-CN normalization, and forward-compatible tags', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })

    expect(
      db.localeSettingsRepository.update({ expectedRevision: 0, preference: 'zh-Hans' }),
    ).toEqual({
      status: 'updated',
      settings: { preference: 'zh-Hans', revision: 1 },
    })

    // Stale CAS revision returns conflict without mutating stored preference.
    expect(db.localeSettingsRepository.update({ expectedRevision: 0, preference: 'en' })).toEqual({
      status: 'conflict',
      currentRevision: 1,
    })
    expect(db.localeSettingsRepository.get()).toEqual({ preference: 'zh-Hans', revision: 1 })

    // Legacy stored zh-CN normalizes to zh-Hans on pure read without writing back.
    db.drizzle
      .update(appLocaleSettings)
      .set({ preference: 'zh-CN' })
      .where(eq(appLocaleSettings.id, 1))
      .run()
    db.drizzle.run(sql`PRAGMA query_only = ON`)
    try {
      expect(db.localeSettingsRepository.get()).toEqual({ preference: 'zh-Hans', revision: 1 })
    } finally {
      db.drizzle.run(sql`PRAGMA query_only = OFF`)
    }

    // Forward-compatible future tag passes CHECK and reads back cleanly; invalid non-BCP-47 falls back to system in memory.
    db.drizzle
      .update(appLocaleSettings)
      .set({ preference: 'ja-JP' })
      .where(eq(appLocaleSettings.id, 1))
      .run()
    expect(db.localeSettingsRepository.get()).toEqual({ preference: 'ja-JP', revision: 1 })

    db.drizzle
      .update(appLocaleSettings)
      .set({ preference: 'bad value!!' })
      .where(eq(appLocaleSettings.id, 1))
      .run()
    expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 1 })

    // CHECK constraints reject non-singleton IDs, out-of-range tags, and negative revisions.
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`INSERT INTO app_locale_settings (id, preference, revision, updated_at) VALUES (2, 'en', 0, ${now})`,
      ),
    )
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(sql`UPDATE app_locale_settings SET preference = 'x' WHERE id = 1`),
    )
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(
        sql`UPDATE app_locale_settings SET preference = ${'a'.repeat(36)} WHERE id = 1`,
      ),
    )
    expectSqliteCheckConstraint(() =>
      db.drizzle.run(sql`UPDATE app_locale_settings SET revision = -1 WHERE id = 1`),
    )
  })

  it('propagates paired titlePlaceholderKind across session, conversation, native, worktree, side-chat, and archive projections', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    const projectId = randomUUID()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Locale Repo',
      directoryPath: '/tmp/locale-repo',
      kind: 'git',
      createdAt: now,
    })

    const defaultSessionId = randomUUID()
    const renamedLiteralSessionId = randomUUID()
    const baseSettings = {
      lead: { agentId: 'codex' as const, model: null, effort: null },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    }

    const createdDefault = db.sessionRepository.create(
      {
        id: defaultSessionId,
        projectId,
        title: 'New session',
        createdAt: now,
      },
      baseSettings,
    )
    expect(createdDefault.session.titlePlaceholderKind).toBe('session')
    expect(db.sessionRepository.findNativeRow(defaultSessionId)?.titlePlaceholderKind).toBe(
      'session',
    )
    expect(db.conversationRepository.read(defaultSessionId).session.titlePlaceholderKind).toBe(
      'session',
    )
    const defaultPage = db.conversationRepository.readPage({
      scope: 'messages',
      sessionId: defaultSessionId,
    })
    if (defaultPage.scope !== 'messages') throw new Error('Expected messages page')
    expect(defaultPage.header.session.titlePlaceholderKind).toBe('session')
    expect(
      db.conversationRepository.archives.context({
        kind: 'session',
        sessionId: defaultSessionId,
      }),
    ).toEqual({
      title: 'New session',
      titlePlaceholderKind: 'session',
      projectId,
    })
    expect(db.conversationRepository.archives.sessionMetadata(defaultSessionId)).toEqual({
      title: 'New session',
      titlePlaceholderKind: 'session',
      projectId,
    })

    // Worktree ownership projection preserves paired placeholder marker for default owner.
    const wt1Id = randomUUID()
    db.sessionWorktreeRepository.beginCreate({
      id: wt1Id,
      projectId,
      canonicalPath: '/tmp/locale-repo/.wt-1',
      branchName: 'feat/default-owner',
      baseRef: 'main',
      baseCommitOid: 'a'.repeat(40),
      createdAt: now,
    })
    db.sessionWorktreeRepository.activateAndBindToSession({
      worktreeId: wt1Id,
      sessionId: defaultSessionId,
      canonicalPath: '/tmp/locale-repo/.wt-1',
      branchName: 'feat/default-owner',
      baseCommitOid: 'a'.repeat(40),
      requireEmptySession: true,
    })

    // User-renamed literal "New session" must NEVER emit titlePlaceholderKind anywhere.
    db.sessionRepository.create(
      {
        id: renamedLiteralSessionId,
        projectId,
        title: 'New session',
        createdAt: now,
      },
      baseSettings,
    )
    const renamed = db.sessionRepository.rename(renamedLiteralSessionId, 'New session')
    expect(renamed.session.title).toBe('New session')
    expect(renamed.session.titleSource).toBe('user')
    expect(renamed.session.titlePlaceholderKind).toBeUndefined()
    expect(
      db.sessionRepository.findNativeRow(renamedLiteralSessionId)?.titlePlaceholderKind,
    ).toBeUndefined()
    expect(
      db.conversationRepository.read(renamedLiteralSessionId).session.titlePlaceholderKind,
    ).toBeUndefined()
    expect(
      db.conversationRepository.archives.context({
        kind: 'session',
        sessionId: renamedLiteralSessionId,
      }).titlePlaceholderKind,
    ).toBeUndefined()

    const wt2Id = randomUUID()
    db.sessionWorktreeRepository.beginCreate({
      id: wt2Id,
      projectId,
      canonicalPath: '/tmp/locale-repo/.wt-2',
      branchName: 'feat/literal-owner',
      baseRef: 'main',
      baseCommitOid: 'b'.repeat(40),
      createdAt: now,
    })
    db.sessionWorktreeRepository.activateAndBindToSession({
      worktreeId: wt2Id,
      sessionId: renamedLiteralSessionId,
      canonicalPath: '/tmp/locale-repo/.wt-2',
      branchName: 'feat/literal-owner',
      baseCommitOid: 'b'.repeat(40),
      requireEmptySession: true,
    })

    const worktrees = db.sessionWorktreeRepository.listForProject(projectId)
    expect(worktrees.find((wt) => wt.id === wt1Id)?.activeSessionTitlePlaceholderKind).toBe(
      'session',
    )
    expect(
      worktrees.find((wt) => wt.id === wt2Id)?.activeSessionTitlePlaceholderKind,
    ).toBeUndefined()

    // Side chat creation & cold pagination emit 'side_chat' only for placeholder titles.
    const sideChatReceipt = db.conversationRepository.createSideChat({
      origin: 'btw',
      operationId: randomUUID(),
      parentSessionId: defaultSessionId,
    })
    expect(sideChatReceipt.sideChat.titlePlaceholderKind).toBe('side_chat')
    const listed = db.sessionRepository.listSideChatsPage({
      parentSessionId: defaultSessionId,
      direction: 'older',
      limit: 5,
    })
    expect(listed.items[0]?.titlePlaceholderKind).toBe('side_chat')

    // User renaming side chat literally to "New side chat" clears titlePlaceholderKind.
    db.sessionRepository.rename(sideChatReceipt.sideChat.id, 'New side chat')
    const listedAfterRename = db.sessionRepository.listSideChatsPage({
      parentSessionId: defaultSessionId,
      direction: 'older',
      limit: 5,
    })
    expect(listedAfterRename.items[0]?.title).toBe('New side chat')
    expect(listedAfterRename.items[0]?.titlePlaceholderKind).toBeUndefined()
  })
})
