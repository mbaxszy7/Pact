import { eq, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'
import { appLocaleSettings } from './schema/index.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const now = '2026-12-07T00:00:00.000Z'

const databases: PactDatabase[] = []

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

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

describe('LocaleSettingsRepository & placeholder provenance', () => {
  it('seeds system locale on baseline schema and performs zero writes on get()', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])

    // Prove strictly zero-write SELECT under SQLite query_only=ON.
    db.drizzle.run(sql`PRAGMA query_only = ON`)
    try {
      expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })
      expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })
    } finally {
      db.drizzle.run(sql`PRAGMA query_only = OFF`)
    }
  })

  it('persists last-write-wins updates, enforces SQLite CHECK constraints, legacy zh-CN normalization, and forward-compatible tags', async () => {
    const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    databases.push(db)

    expect(db.localeSettingsRepository.get()).toEqual({ preference: 'system', revision: 0 })

    expect(db.localeSettingsRepository.update({ preference: 'zh-Hans' })).toEqual({
      preference: 'zh-Hans',
      revision: 1,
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
