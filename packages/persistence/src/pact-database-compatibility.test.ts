import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'

import { copyLegacyDatabase } from './legacy-database.test-support.js'
import { PactDatabase, DatabaseOpenError } from './pact-database.js'

const folder = resolve(import.meta.dirname, '../drizzle')
const migrations = readMigrationFiles({ migrationsFolder: folder })
const legacyGroupCleanupIndex = 105
const legacyGroupCleanupTag = '0105_legacy_sidebar_empty_groups.sql'
const legacyGroupCleanupPath = resolve(
  import.meta.dirname,
  '../../../tests/fixtures/migrations',
  legacyGroupCleanupTag,
)
const groupCleanupReplacement = migrations[legacyGroupCleanupIndex]!
const directories: string[] = []
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pact-compatible-database-'))
  directories.push(directory)
  return { directory, filePath: join(directory, 'pact.sqlite') }
}
function historical(file: string, count = migrations.length) {
  const db = new Database(file)
  try {
    db.exec(
      'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)',
    )
    db.transaction(() => {
      for (const migration of migrations.slice(0, count)) {
        for (const statement of migration.sql) db.exec(statement)
        db.prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)').run(
          migration.hash,
          migration.folderMillis,
        )
      }
      db.exec(
        "CREATE TABLE preserved_fixture(value TEXT); INSERT INTO preserved_fixture VALUES ('preserved')",
      )
    })()
  } finally {
    db.close()
  }
}

async function copyMigrationPrefix(
  directory: string,
  count: number,
  followUp?: string,
): Promise<string> {
  const prefix = join(directory, followUp ? 'with-follow-up' : `prefix-${count}`)
  await cp(folder, prefix, { recursive: true })
  const path = join(prefix, 'meta', '_journal.json')
  const journal: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (!journal || typeof journal !== 'object' || !('entries' in journal))
    throw new Error('Invalid migration journal.')
  if (!Array.isArray(journal.entries)) throw new Error('Invalid migration entries.')
  const entries: unknown[] = journal.entries.slice(0, count)
  if (followUp) {
    const tag = '0106_fixture_follow_up'
    await writeFile(join(prefix, `${tag}.sql`), followUp)
    entries.push({
      idx: count,
      version: '6',
      when: groupCleanupReplacement.folderMillis + 1,
      tag,
      breakpoints: true,
    })
  }
  await writeFile(path, JSON.stringify({ ...journal, entries }))
  return prefix
}

async function historicalWithLegacyGroupCleanup(filePath: string) {
  historical(filePath, legacyGroupCleanupIndex)
  const originalSql = await readFile(legacyGroupCleanupPath, 'utf8')
  const hash = createHash('sha256').update(originalSql).digest('hex')
  const receipt = { hash, created_at: groupCleanupReplacement.folderMillis }
  const raw = new Database(filePath)
  try {
    raw.pragma('foreign_keys = ON')
    raw.transaction(() => {
      raw.exec(originalSql)
      raw
        .prepare('INSERT INTO __drizzle_migrations(hash, created_at) VALUES (?, ?)')
        .run(receipt.hash, receipt.created_at)
    })()
  } finally {
    raw.close()
  }
  return receipt
}
async function digest(file: string) {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex')
}
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('complete migration compatibility through PactDatabase.open', () => {
  it('refuses a shadow rowid that disguises reversed physical migration history without modifying data', async () => {
    const { filePath } = await fixture()
    historical(filePath)
    const raw = new Database(filePath)
    try {
      const rows = raw
        .prepare<[], { hash: string; created_at: number }>(
          'SELECT hash,created_at FROM __drizzle_migrations ORDER BY rowid',
        )
        .all()
      raw.exec(
        'DROP TABLE __drizzle_migrations; CREATE TABLE __drizzle_migrations(id SERIAL PRIMARY KEY,hash TEXT NOT NULL,created_at NUMERIC,rowid INTEGER)',
      )
      for (let index = rows.length - 1; index >= 0; index--)
        raw
          .prepare('INSERT INTO __drizzle_migrations(hash,created_at,rowid) VALUES(?,?,?)')
          .run(rows[index]!.hash, rows[index]!.created_at, index + 1)
    } finally {
      raw.close()
    }
    const before = await digest(filePath)
    await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject({
      reason: 'unproven-migration-history-shape',
    })
    expect(await digest(filePath)).toBe(before)
  })

  it('rejects a driver-trimmed backup path before reserving or overwriting either recovery file', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 1)
    const backup = join(directory, 'recovery.sqlite')
    historical(backup)
    const before = await digest(backup),
      source = await digest(filePath)
    await expect(
      PactDatabase.open({ filePath, migrationsFolder: folder, backupFilePath: `${backup} ` }),
    ).rejects.toMatchObject({ reason: 'database-path-normalization-ambiguous' })
    expect(await digest(backup)).toBe(before)
    expect(await digest(filePath)).toBe(source)
    expect(await readdir(directory)).not.toContain('recovery.sqlite ')
  })

  it('initializes a missing file atomically and retains its writer for the business lifetime', async () => {
    const { directory, filePath } = await fixture()
    const first = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        { code: 'DATABASE_IN_USE' },
      )
      expect((await readdir(directory)).some((name) => name.startsWith('.pact-initialize-'))).toBe(
        false,
      )
      const history = first.drizzle.all(
        'SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid',
      )
      expect(history).toHaveLength(migrations.length)
      expect(history[legacyGroupCleanupIndex]).toEqual({
        hash: groupCleanupReplacement.hash,
        created_at: groupCleanupReplacement.folderMillis,
      })
    } finally {
      first.close()
    }
    const next = await PactDatabase.open({ filePath, migrationsFolder: folder })
    next.close()
  })

  it('reconciles a dirty 0140 upgrade and subsequent boots without losing native history', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 141)
    const raw = new Database(filePath)
    try {
      raw
        .prepare(
          "INSERT INTO projects(id,name,directory_path,kind,created_at) VALUES ('p','P',?,'git','t')",
        )
        .run(directory)
      raw.exec(`INSERT INTO sessions(id,project_id,title,status,settings_revision,last_seen_message_sequence,created_at,updated_at) VALUES ('s','p','S','idle',1,0,'t','t');
        INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at) VALUES ('m','s','user','Request','complete',4,'t','t');`)
      const insert =
        raw.prepare(`INSERT INTO agent_runs(id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,created_at,updated_at,dispatch_phase,native_effects_state,control_disposition)
      VALUES (?,'s','m','claude','interrupted',1,1,'ask','lead','write','persistent','write','incremental_handoff','t','t','possibly_sent',?,?)`)
      for (let i = 0; i < 5; i++)
        insert.run('old-' + i, 'unknown', i === 0 ? 'abandoned' : 'retained')
      insert.run('settled', 'settled', 'retained')
      raw.exec(`UPDATE agent_runs SET binding_generation=2 WHERE id IN ('old-1','settled');
        UPDATE agent_runs SET role_id='writer' WHERE id='old-4';
        UPDATE agent_runs SET status='completed',dispatch_phase='ended',native_outcome='completed' WHERE id='settled';
        INSERT INTO sessions(id,project_id,title,status,settings_revision,last_seen_message_sequence,created_at,updated_at,archived_at)
          VALUES ('a','p','Archived','archived',1,0,'t','t','t');
        INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at)
          VALUES ('am','a','user','Old','complete',1,'t','t');
        UPDATE agent_runs SET session_id='a',user_message_id='am' WHERE id='old-2';`)
    } finally {
      raw.close()
    }
    const db = await PactDatabase.open({
      filePath,
      migrationsFolder: folder,
      backupFilePath: join(directory, 'backup.sqlite'),
    })
    try {
      const store = db.conversationRepository.writes
      expect(store.owners()).toHaveLength(5)
      db.drizzle.run(
        sql`UPDATE workspace_write_leases SET canonical_root=${join(directory, 'deleted-worktree')} WHERE run_id='old-2'`,
      )
      db.drizzle.run(
        sql`UPDATE workspace_write_leases SET effect_run_id='unconfirmed' WHERE run_id='old-3'`,
      )
      const history = () =>
        db.drizzle.all(
          sql`SELECT id,session_id,control_disposition,binding_generation,native_effects_state FROM agent_runs ORDER BY id`,
        )
      const before = history()
      const identity = {
        canonicalRoot: directory,
        checkoutId: 'shared',
        gitCommonDir: null,
        recording: true,
        sessionId: 's',
      }
      store.recover(() => identity)
      expect(store.owners()).toHaveLength(0)
      expect(history()).toEqual(before)
      expect(db.conversationRepository.bindingWriteGate('s', 'lead').kind).toBe('unconfirmed')
      expect(db.conversationRepository.bindingWriteGate('s', 'writer')).toMatchObject({
        kind: 'unconfirmed',
        blockingRunId: 'old-4',
      })
      // Simulate losing an unbound reservation on the already-upgraded database.
      expect(
        store.acquire(
          identity,
          () => true,
          5,
          () => false,
        ).kind,
      ).toBe('acquired')
    } finally {
      db.close()
    }
    const reopened = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const store = reopened.conversationRepository.writes
      store.recover()
      store.recover()
      expect(store.owners()).toHaveLength(0)
      expect(
        reopened.drizzle.all(sql`SELECT id FROM agent_runs WHERE native_effects_state='unknown'`),
      ).toHaveLength(5)
    } finally {
      reopened.close()
    }
  })
  it('upgrades populated 0138 results without fabricating acceptance or replaying an uncertain Run', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 139)
    const raw = new Database(filePath)
    try {
      raw.exec(`INSERT INTO projects(id,name,directory_path,kind,created_at) VALUES ('p','P','/fixture','git','t');
        INSERT INTO sessions(id,project_id,title,status,settings_revision,last_seen_message_sequence,created_at,updated_at) VALUES ('s','p','S','idle',1,0,'t','t');
        INSERT INTO conversation_messages(id,session_id,role,content,state,sequence,created_at,updated_at) VALUES ('m','s','user','Request','complete',4,'t','t');`)
      const run =
        raw.prepare(`INSERT INTO agent_runs(id,session_id,user_message_id,agent_id,status,attempt_count,settings_revision,
        permission_mode,role_id,role_capability,role_persistence,turn_write_access,context_mode,created_at,updated_at,dispatch_phase,native_turn_id)
        VALUES (?,'s','m','claude','completed',1,1,'ask','lead','write','persistent','write','incremental_handoff','t','t',?,?)`)
      run.run('origin', 'ended', 'first')
      run.run('receipt', 'ended', 'second')
      run.run('uncertain', 'possibly_sent', null)
      const result =
        raw.prepare(`INSERT INTO role_delegations(id,session_id,root_user_message_id,parent_run_id,native_call_id,turn_sequence_ordinal,target_role_id,
        target_role_slug,target_role_display_name,target_role_revision,target_agent_id,capability,role_persistence,turn_write_access,context_mode,goal,done_criteria,status,created_at,updated_at,resume_lead_run_id,resume_claimed_at)
        VALUES (?,'s','m','origin',?,?,'advisor','advisor','Advisor',1,'codex','read_only','ephemeral_cold','read_only','clean_brief','Check','Finish','completed','t','t',?,?)`)
      result.run('a', 'one', 1, 'receipt', 't')
      result.run('b', 'two', 2, 'uncertain', 't')
      result.run('c', 'three', 3, null, null)
      result.run('d', 'four', 4, null, 't')
      const cases = [
        ['unknown', 'failed', 'unknown', null, null],
        ['pending', 'failed', 'pending', null, null],
        ['unexplained', 'failed', 'settled', 'other', null],
        ['ended', 'completed', 'not_dispatched', null, null],
        ['stopped', 'failed', 'not_dispatched', null, 'user_stopped'],
        ['uncertain_failure', 'failed', 'not_dispatched', null, 'unknown_delivery'],
        ['unsent', 'failed', 'not_dispatched', null, null],
        ['withheld', 'failed', 'settled', 'workflow_input_withheld', null],
        ['not_started', 'failed', 'settled', 'native_turn_not_started', null],
      ] as const
      const update = raw.prepare(
        'UPDATE agent_runs SET status=?,native_effects_state=?,native_effects_reason=?,failure_kind=? WHERE id=?',
      )
      for (const [offset, [id, status, effects, reason, failure]] of cases.entries()) {
        run.run(id, 'not_sent', null)
        update.run(status, effects, reason, failure, id)
        result.run(id, id, offset + 5, id, 't')
      }
    } finally {
      raw.close()
    }
    const upgraded = await PactDatabase.open({
      filePath,
      migrationsFolder: folder,
      backupFilePath: join(directory, 'backup.sqlite'),
    })
    try {
      const repo = upgraded.conversationRepository
      expect(repo.getResultDelivery('a')).toMatchObject({
        leadDeliveryState: 'accepted',
        deliveryRunId: 'receipt',
        originRunId: 'origin',
        intentRevision: 5,
      })
      expect(repo.getResultDelivery('b')).toMatchObject({
        leadDeliveryState: 'unknown',
        deliveryRunId: 'uncertain',
      })
      expect(repo.getResultDelivery('c')?.leadDeliveryState).toBe('pending')
      expect(repo.getResultDelivery('d')?.leadDeliveryState).toBe('superseded')
      for (const id of [
        'unknown',
        'pending',
        'unexplained',
        'ended',
        'stopped',
        'uncertain_failure',
      ])
        expect(repo.getResultDelivery(id)).toMatchObject({
          deliveryRunId: id,
          leadDeliveryState: 'unknown',
        })
      for (const id of ['unsent', 'withheld', 'not_started'])
        expect(repo.getResultDelivery(id)).toMatchObject({
          deliveryRunId: id,
          leadDeliveryState: 'claimed',
        })
      expect(upgraded.drizzle.all('PRAGMA foreign_key_check')).toEqual([])
      const plan = upgraded.drizzle.all(
        "EXPLAIN QUERY PLAN SELECT task_id FROM result_deliveries WHERE delivery_run_id='receipt'",
      )
      expect(JSON.stringify(plan)).toContain('result_deliveries_consumer_idx')
    } finally {
      upgraded.close()
    }
  })

  it('opens identical ordered NULL-id Drizzle history without making a backup', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath)
    const db = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      expect(db.drizzle.get('SELECT value FROM preserved_fixture')).toEqual({ value: 'preserved' })
    } finally {
      db.close()
    }
    expect((await readdir(directory)).some((name) => name.includes('before-migrate'))).toBe(false)
  })

  it('preserves a group with a previously hidden member and a later archived member on upgrade', async () => {
    const { filePath } = await fixture()
    const staging = await PactDatabase.open({ filePath: ':memory:', migrationsFolder: folder })
    const projectId = randomUUID(),
      groupId = randomUUID(),
      archivedId = randomUUID(),
      hiddenId = randomUUID(),
      laterGroupId = randomUUID()
    const createdAt = '2026-10-14T00:00:00.000Z'
    const settings: DefaultSessionSettings = {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    }
    const groupInput = { projectId, groupId }
    const sessionRepository = staging.sessionRepository
    try {
      staging.projectCatalogRepository.add({
        id: projectId,
        name: 'Migration fixture',
        directoryPath: '/group-migration-fixture',
        kind: 'directory',
        createdAt,
      })
      sessionRepository.create(
        { id: archivedId, projectId, title: 'Archive later', createdAt },
        settings,
      )
      sessionRepository.create(
        { id: hiddenId, projectId, title: 'Hide first', createdAt },
        settings,
      )
      const first = sessionRepository.createSessionGroup({
        ...groupInput,
        name: 'Keep this group',
        color: 'purple',
        sessionId: archivedId,
        expectedRevision: 0,
      })
      const joined = sessionRepository.setSessionGroup({
        ...groupInput,
        sessionId: hiddenId,
        expectedRevision: first.revision,
      })
      sessionRepository.createSessionGroup({
        projectId,
        groupId: laterGroupId,
        name: 'Keep this position',
        color: 'blue',
        expectedRevision: joined.revision,
      })
      sessionRepository.setSidebarHidden({ sessionId: hiddenId, hidden: true })

      const archives = staging.conversationRepository.archives
      const scope = { kind: 'session' as const, sessionId: archivedId }
      const operationId = randomUUID()
      archives.prepare(
        {
          ...archives.context(scope),
          scope,
          operationId,
          tasks: [],
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        },
        'fixture',
      )
      archives.claim(operationId, 'fixture', [], [], () => {})
      archives.finish(operationId, [], () => sessionRepository.archive(archivedId, operationId))
      expect(sessionRepository.readSessionGroup(groupInput).exists).toBe(true)
      expect(sessionRepository.find(archivedId)?.groupId).toBe(groupId)
      expect(sessionRepository.find(hiddenId)?.groupId).toBe(groupId)
      copyLegacyDatabase(staging, filePath, folder, legacyGroupCleanupIndex - 1)
    } finally {
      staging.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const sessions = upgraded.sessionRepository
      expect(sessions.readSessionGroups({ projectId }).groups).toMatchObject([
        { id: groupId, name: 'Keep this group', color: 'purple', position: 0 },
        { id: laterGroupId, position: 1 },
      ])
      expect(sessions.find(archivedId)).toMatchObject({ groupId, status: 'archived' })
      expect(sessions.find(hiddenId)).toMatchObject({ groupId, sidebarHidden: true })
      expect(sessions.restore(archivedId).session.groupId).toBe(groupId)
      expect(
        upgraded.drizzle.all('SELECT hash FROM __drizzle_migrations ORDER BY rowid')[
          legacyGroupCleanupIndex
        ],
      ).toEqual({ hash: groupCleanupReplacement.hash })
    } finally {
      upgraded.close()
    }
  })

  it('opens an exact previously applied legacy group cleanup without rewriting its receipt', async () => {
    const { directory, filePath } = await fixture()
    const receipt = await historicalWithLegacyGroupCleanup(filePath)
    const prefix = await copyMigrationPrefix(directory, legacyGroupCleanupIndex + 1)
    const opened = await PactDatabase.open({ filePath, migrationsFolder: prefix })
    try {
      expect(opened.drizzle.get('SELECT value FROM preserved_fixture')).toEqual({
        value: 'preserved',
      })
      expect(
        opened.drizzle.get(
          'SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid DESC LIMIT 1',
        ),
      ).toEqual(receipt)
    } finally {
      opened.close()
    }
    expect((await readdir(directory)).some((name) => name.includes('before-migrate'))).toBe(false)
  })

  it('backs up the exact legacy receipt before applying a later migration', async () => {
    const { directory, filePath } = await fixture()
    const receipt = await historicalWithLegacyGroupCleanup(filePath)
    const backupFilePath = join(directory, 'verified-backup.sqlite')
    const prefix = await copyMigrationPrefix(
      directory,
      legacyGroupCleanupIndex + 1,
      "CREATE TABLE migration_follow_up(value TEXT);\n--> statement-breakpoint\nINSERT INTO migration_follow_up VALUES ('ready');",
    )
    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: prefix, backupFilePath })
    try {
      expect(upgraded.drizzle.get('SELECT value FROM migration_follow_up')).toEqual({
        value: 'ready',
      })
      expect(
        upgraded.drizzle.all('SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid')[
          legacyGroupCleanupIndex
        ],
      ).toEqual(receipt)
    } finally {
      upgraded.close()
    }
    const backup = new Database(backupFilePath, { readonly: true, fileMustExist: true })
    try {
      expect(
        backup
          .prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid DESC LIMIT 1')
          .get(),
      ).toEqual(receipt)
      expect(
        backup.prepare("SELECT name FROM sqlite_master WHERE name='migration_follow_up'").get(),
      ).toBeUndefined()
    } finally {
      backup.close()
    }
  })

  it.each(['backup', 'source'] as const)(
    'rejects a %s that changes between the two known cleanup receipts before applying migrations',
    async (changed) => {
      const { directory, filePath } = await fixture()
      await historicalWithLegacyGroupCleanup(filePath)
      const prefix = await copyMigrationPrefix(
        directory,
        legacyGroupCleanupIndex + 1,
        'CREATE TABLE migration_follow_up(value TEXT);',
      )
      // oxlint-disable-next-line typescript/unbound-method -- Call the original with the live database receiver.
      const originalBackup = Database.prototype.backup
      vi.spyOn(Database.prototype, 'backup').mockImplementation(
        async function (this: Database.Database, target, options) {
          const result = await originalBackup.call(this, target, options)
          const other = new Database(changed === 'backup' ? target : filePath, {
            fileMustExist: true,
          })
          try {
            other
              .prepare('UPDATE __drizzle_migrations SET hash=? WHERE rowid=?')
              .run(groupCleanupReplacement.hash, legacyGroupCleanupIndex + 1)
          } finally {
            other.close()
          }
          return result
        },
      )
      const recoveryPath = expect.any(String)
      await expect(PactDatabase.open({ filePath, migrationsFolder: prefix })).rejects.toMatchObject(
        changed === 'backup'
          ? { code: 'DATABASE_BACKUP_FAILED', partialBackupFilePath: recoveryPath }
          : { reason: 'migration-history-changed-during-open', backupFilePath: recoveryPath },
      )
      const current = new Database(filePath, { readonly: true, fileMustExist: true })
      try {
        expect(
          current.prepare("SELECT name FROM sqlite_master WHERE name='migration_follow_up'").get(),
        ).toBeUndefined()
        expect(current.pragma('journal_mode', { simple: true })).toBe('delete')
      } finally {
        current.close()
      }
    },
  )

  it('refuses a package with the original cleanup SQL in the active migration slot', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, legacyGroupCleanupIndex)
    const prefix = await copyMigrationPrefix(directory, legacyGroupCleanupIndex + 1)
    await cp(legacyGroupCleanupPath, join(prefix, legacyGroupCleanupTag))
    const before = await digest(filePath)
    await expect(PactDatabase.open({ filePath, migrationsFolder: prefix })).rejects.toMatchObject({
      code: 'DATABASE_STORAGE_FAILED',
      reason: 'storage-or-migration-package-unavailable',
    })
    expect(await digest(filePath)).toBe(before)
    expect((await readdir(directory)).some((name) => name.includes('before-migrate'))).toBe(false)
  })

  it.each(['wrong-slot', 'wrong-timestamp', 'unknown-hash'] as const)(
    'refuses a legacy group cleanup receipt with %s before writing the database',
    async (kind) => {
      const { directory, filePath } = await fixture()
      historical(filePath)
      const hash = await digest(legacyGroupCleanupPath)
      const original = new Database(filePath)
      try {
        const index = kind === 'wrong-slot' ? legacyGroupCleanupIndex - 1 : legacyGroupCleanupIndex
        const createdAt = migrations[index]!.folderMillis + (kind === 'wrong-timestamp' ? 1 : 0)
        original
          .prepare('UPDATE __drizzle_migrations SET hash=?,created_at=? WHERE rowid=?')
          .run(kind === 'unknown-hash' ? 'f'.repeat(64) : hash, createdAt, index + 1)
      } finally {
        original.close()
      }
      const before = await digest(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
          reason: 'divergent-migration-history',
        },
      )
      expect(await digest(filePath)).toBe(before)
      expect((await readdir(directory)).some((name) => name.includes('before-migrate'))).toBe(false)
    },
  )

  it.each([
    'wrong-hash',
    'missing-middle',
    'reordered',
    'duplicate',
    'newer',
    'empty',
    'unmanaged',
    'zero-file',
  ] as const)('preserves the exact original file and refuses %s history', async (kind) => {
    const { directory, filePath } = await fixture()
    if (kind === 'zero-file') await writeFile(filePath, '')
    else {
      historical(filePath)
      const original = new Database(filePath)
      try {
        if (kind === 'wrong-hash')
          original.exec("UPDATE __drizzle_migrations SET hash = 'version-zero' WHERE rowid = 1")
        if (kind === 'missing-middle')
          original.exec('DELETE FROM __drizzle_migrations WHERE rowid = 2')
        if (kind === 'reordered')
          original
            .prepare('UPDATE __drizzle_migrations SET hash=?,created_at=? WHERE rowid=1')
            .run(migrations[1]!.hash, migrations[1]!.folderMillis)
        if (kind === 'duplicate')
          original
            .prepare('INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)')
            .run(migrations[0]!.hash, migrations[0]!.folderMillis)
        if (kind === 'newer')
          original
            .prepare('INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)')
            .run('a'.repeat(64), migrations.at(-1)!.folderMillis + 1)
        if (kind === 'empty') original.exec('DELETE FROM __drizzle_migrations')
        if (kind === 'unmanaged') original.exec('DROP TABLE __drizzle_migrations')
      } finally {
        original.close()
      }
    }
    const before = await digest(filePath)
    const result: unknown = await PactDatabase.open({ filePath, migrationsFolder: folder }).catch(
      (error: unknown) => error,
    )
    if (result instanceof PactDatabase) result.close()
    expect(result).toBeInstanceOf(DatabaseOpenError)
    expect(result).toMatchObject({ code: 'DATABASE_INCOMPATIBLE' })
    expect(await digest(filePath)).toBe(before)
    expect((await readdir(directory)).some((name) => name.includes('before-migrate'))).toBe(false)
  })

  it('never overwrites an existing recovery backup', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 1)
    const backupFilePath = join(directory, 'recovery.sqlite')
    await writeFile(backupFilePath, 'existing recovery evidence')
    const before = await digest(filePath)
    await expect(
      PactDatabase.open({ filePath, migrationsFolder: folder, backupFilePath }),
    ).rejects.toMatchObject({ code: 'DATABASE_BACKUP_FAILED' })
    expect(await readFile(backupFilePath, 'utf8')).toBe('existing recovery evidence')
    expect(await digest(filePath)).toBe(before)
  })

  it('uses the already validated migration bytes when the checkout changes during backup', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 1)
    const ownFolder = join(directory, 'migrations')
    await cp(folder, ownFolder, { recursive: true })
    // oxlint-disable-next-line typescript/unbound-method -- The probe explicitly invokes the saved native method with the original receiver.
    const originalBackup = Database.prototype.backup
    vi.spyOn(Database.prototype, 'backup').mockImplementation(
      async function (this: Database.Database, target, options) {
        await writeFile(
          join(ownFolder, '0001_appearance_preferences.sql'),
          'INVALID SQL FROM A DIFFERENT CHECKOUT',
        )
        return originalBackup.call(this, target, options)
      },
    )
    const db = await PactDatabase.open({ filePath, migrationsFolder: ownFolder })
    try {
      expect(db.drizzle.get('SELECT value FROM preserved_fixture')).toEqual({ value: 'preserved' })
      expect(db.drizzle.all('SELECT hash FROM __drizzle_migrations')).toHaveLength(
        migrations.length,
      )
    } finally {
      db.close()
    }
  })

  it('rolls back the complete failed upgrade and retains its completed backup', async () => {
    const { directory, filePath } = await fixture()
    historical(filePath, 1)
    const ownFolder = join(directory, 'migrations')
    await cp(folder, ownFolder, { recursive: true })
    await writeFile(join(ownFolder, '0002_runtime_preparation.sql'), 'THIS IS INVALID SQL')
    const result: unknown = await PactDatabase.open({
      filePath,
      migrationsFolder: ownFolder,
    }).catch((error: unknown) => error)
    expect(result).toMatchObject({
      code: 'DATABASE_MIGRATION_FAILED',
      backupFilePath: expect.any(String),
    })
    const inspect = new Database(filePath, { readonly: true })
    try {
      expect(inspect.prepare('SELECT hash FROM __drizzle_migrations').all()).toHaveLength(1)
      expect(
        inspect.prepare("SELECT name FROM sqlite_master WHERE name='appearance_settings'").get(),
      ).toBeUndefined()
      expect(inspect.prepare('SELECT value FROM preserved_fixture').get()).toEqual({
        value: 'preserved',
      })
    } finally {
      inspect.close()
    }
  })

  it('upgrades a 0106 Side Chat database cleanly to 0107 without fabricating agy contexts and enforces distinct active pairs', async () => {
    const { filePath } = await fixture()
    const staging = await PactDatabase.open({ filePath: ':memory:', migrationsFolder: folder })
    const projectId = randomUUID(),
      codexMainId = randomUUID(),
      claudeMainId = randomUUID(),
      createdAt = '2026-11-19T00:00:00.000Z'
    let sideChatId = ''
    try {
      staging.defaultSessionSettingsRepository.save({
        lead: { agentId: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
        roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-5.4', effort: 'medium' })],
      })
      staging.projectCatalogRepository.add({
        id: projectId,
        name: '0106 Upgrade Fixture',
        directoryPath: '/0106-upgrade-fixture',
        kind: 'git',
        createdAt,
      })
      staging.sessionRepository.create(
        { id: codexMainId, projectId, title: 'Codex Main', createdAt },
        {
          lead: { agentId: 'codex', model: 'gpt-5.4', effort: 'high' },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )
      staging.sessionRepository.create(
        { id: claudeMainId, projectId, title: 'Claude Main', createdAt },
        {
          lead: { agentId: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )
      const drafts = staging.conversationRepository.readPage({
        scope: 'drafts',
        sessionId: codexMainId,
      })
      if (drafts.scope !== 'drafts') throw new Error('Expected drafts page')
      const started = staging.conversationRepository.beginRun({
        sessionId: codexMainId,
        clientMessageId: randomUUID(),
        content: 'Inspect SQLite WAL checkpoint invariant.',
        expectedCommentsRevision: drafts.commentsRevision,
        commentIds: [],
        agentId: 'codex',
        settingsRevision: 1,
        model: null,
        effort: null,
      })
      staging.conversationRepository.applyEvent(codexMainId, started.run.id, {
        agentId: 'codex',
        type: 'session.started',
        nativeSessionId: 'codex-0106-native',
      })
      staging.conversationRepository.applyEvent(codexMainId, started.run.id, {
        agentId: 'codex',
        type: 'turn.started',
        turnId: 'turn-0106',
      })
      staging.conversationRepository.applyEvent(codexMainId, started.run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: 'turn-0106',
        outputId: 'out-0106',
        text: 'SQLite WAL checkpoint invariant verified.',
      })
      staging.conversationRepository.applyEvent(codexMainId, started.run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: 'turn-0106',
        outcome: 'completed',
      })
      const responseMessageId = staging.conversationRepository.findRun(
        started.run.id,
      )!.responseMessageId!
      const sideReceipt = staging.conversationRepository.createSideChat({
        origin: 'selection',
        operationId: randomUUID(),
        parentSessionId: codexMainId,
        messageId: responseMessageId,
        quote: 'SQLite WAL checkpoint invariant',
        startOffset: 0,
        endOffset: 'SQLite WAL checkpoint invariant'.length,
      })
      sideChatId = sideReceipt.sideChat.id

      // Build authentic 0106 SQLite file (migrations 0000..0106, omitting 0107 columns)
      copyLegacyDatabase(staging, filePath, folder, 106)
    } finally {
      staging.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const defaults = upgraded.defaultSessionSettingsRepository.read()
      expect(defaults?.settings).toMatchObject({
        lead: { agentId: 'claude', model: 'claude-sonnet-4-5', effort: 'high', speed: 'native' },
      })
      expect(defaults?.settings.roles[0]).toMatchObject({
        id: 'builtin:advisor',
        slug: 'advisor',
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'medium',
      })

      const codexMain = upgraded.sessionRepository.find(codexMainId)!
      expect(codexMain.settings.lead).toMatchObject({
        agentId: 'codex',
        model: 'gpt-5.4',
        effort: 'high',
        permissionMode: 'native',
      })

      const claudeMain = upgraded.sessionRepository.find(claudeMainId)!
      expect(claudeMain.settings.lead).toMatchObject({
        agentId: 'claude',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        permissionMode: 'ask',
      })

      const sideChat = upgraded.sessionRepository.find(sideChatId)!
      expect(sideChat.parentSessionId).toBe(codexMainId)
      expect(sideChat.settings.lead).toMatchObject({
        agentId: 'codex',
        permissionMode: 'native',
      })
      expect(upgraded.conversationRepository.read(sideChatId).comments).toHaveLength(1)

      // Never fabricate 'agy' rows in native_agent_contexts on upgrade
      const agyContexts = upgraded.drizzle.all(
        "SELECT session_id FROM native_agent_contexts WHERE agent_id = 'agy'",
      )
      expect(agyContexts).toEqual([])

      // New sessions created post-0116 default lead permissionMode by CLI and allow same-CLI roles
      const freshId = randomUUID()
      const fresh = upgraded.sessionRepository.create(
        { id: freshId, projectId, title: 'Post-0116 Session', createdAt },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('agy', { model: 'gemini-3.1-pro', effort: 'high' })],
        },
      )
      expect(fresh.session.settings.lead.permissionMode).toBe('ask')

      // SQLite built-in advisor protection triggers reject direct deletion while parent session exists
      const expectTriggerAbort = (stmt: string) => {
        let caught: unknown
        try {
          upgraded.drizzle.run(stmt)
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(Error)
        const causeMessage =
          caught instanceof Error && caught.cause instanceof Error
            ? caught.cause.message
            : String(caught)
        expect(causeMessage).toMatch(/cannot delete built-in advisor role/)
      }
      expectTriggerAbort("DELETE FROM default_roles WHERE id = 'builtin:advisor'")
      expectTriggerAbort(
        `DELETE FROM session_roles WHERE session_id = '${codexMainId}' AND id = 'builtin:advisor'`,
      )
    } finally {
      upgraded.close()
    }
  })

  it('upgrades a populated 0107 database cleanly to 0108 under foreign_keys=ON by retiring legacy workspace blob/intent tables', async () => {
    const { filePath } = await fixture()
    historical(filePath, 108)
    const now = '2026-11-29T00:00:00.000Z'
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const runId = randomUUID()
    const workflowRunId = randomUUID()
    const unappliedWorkflowRunId = randomUUID()
    const taskId = randomUUID()
    const msgId = randomUUID()
    const workflowMsgId = randomUUID()
    const unappliedMsgId = randomUUID()
    const blobHash = 'a'.repeat(64)
    const raw = new Database(filePath)
    try {
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Legacy', '/legacy-git', 'git', now)
        raw
          .prepare(
            "INSERT INTO sessions (id, project_id, title, status, settings_revision, created_at, updated_at) VALUES (?, ?, 'Legacy', 'idle', 1, ?, ?)",
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            "INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, workspace_changes_json, created_at, updated_at) VALUES (?, ?, ?, 'codex', 'completed', 1, 1, '{\"stale\":true}', ?, ?)",
          )
          .run(runId, sessionId, msgId, now, now)
        raw
          .prepare(
            "INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, created_at, updated_at) VALUES (?, ?, ?, 'codex', 'completed', 1, 1, ?, ?)",
          )
          .run(workflowRunId, sessionId, workflowMsgId, now, now)
        raw
          .prepare(
            "INSERT INTO agent_runs (id, session_id, user_message_id, agent_id, status, attempt_count, settings_revision, created_at, updated_at) VALUES (?, ?, ?, 'codex', 'failed', 1, 1, ?, ?)",
          )
          .run(unappliedWorkflowRunId, sessionId, unappliedMsgId, now, now)
        raw
          .prepare(
            "INSERT INTO collaboration_tasks (id, session_id, state_json, active, updated_at) VALUES (?, ?, '{}', 1, ?)",
          )
          .run(taskId, sessionId, now)
        raw
          .prepare(
            "INSERT INTO workflow_turns (run_id, task_id, stage, actor, input_sequence, task_revision, authorization_json, state_json, applied, created_at) VALUES (?, ?, 'implement', 'codex', 1, 1, '{}', '{}', 1, ?)",
          )
          .run(workflowRunId, taskId, now)
        raw
          .prepare(
            "INSERT INTO workflow_turns (run_id, task_id, stage, actor, input_sequence, task_revision, authorization_json, state_json, applied, created_at) VALUES (?, ?, 'collaborate', 'codex', 2, 2, '{}', '{}', 0, ?)",
          )
          .run(unappliedWorkflowRunId, taskId, now)
        raw
          .prepare('INSERT INTO workspace_blobs (hash, bytes, created_at) VALUES (?, ?, ?)')
          .run(blobHash, 12, now)
        raw
          .prepare(
            "INSERT INTO workspace_change_sets (id, run_id, session_id, project_id, agent_id, root, root_device, root_inode, staging_root, state, created_at) VALUES (?, ?, ?, ?, 'codex', '/legacy-git', '1', '2', '/staging', 'ready', ?)",
          )
          .run(runId, runId, sessionId, projectId, now)
        raw
          .prepare(
            "INSERT INTO workspace_change_sets (id, run_id, session_id, project_id, agent_id, root, root_device, root_inode, staging_root, state, file_count, created_at) VALUES (?, ?, ?, ?, 'codex', '/legacy-git', '1', '2', '/staging', 'ready', 1, ?)",
          )
          .run(workflowRunId, workflowRunId, sessionId, projectId, now)
        raw
          .prepare(
            "INSERT INTO workspace_change_sets (id, run_id, session_id, project_id, agent_id, root, root_device, root_inode, staging_root, state, file_count, created_at) VALUES (?, ?, ?, ?, 'codex', '/legacy-git', '1', '2', '/staging', 'ready', 1, ?)",
          )
          .run(unappliedWorkflowRunId, unappliedWorkflowRunId, sessionId, projectId, now)
        raw
          .prepare(
            "INSERT INTO workspace_file_changes (change_set_id, path, kind, before_hash, before_bytes, before_mode, after_hash, after_bytes, after_mode, hidden) VALUES (?, 'a.ts', 'modified', ?, 12, 420, ?, 12, 420, 0)",
          )
          .run(runId, blobHash, blobHash)
        raw
          .prepare(
            "INSERT INTO workspace_file_changes (change_set_id, path, kind, before_hash, before_bytes, before_mode, after_hash, after_bytes, after_mode, hidden) VALUES (?, 'impl.ts', 'modified', ?, 12, 420, ?, 12, 420, 0)",
          )
          .run(workflowRunId, blobHash, blobHash)
        raw
          .prepare(
            "INSERT INTO workspace_file_changes (change_set_id, path, kind, before_hash, before_bytes, before_mode, after_hash, after_bytes, after_mode, hidden) VALUES (?, 'unapplied.ts', 'modified', ?, 12, 420, ?, 12, 420, 0)",
          )
          .run(unappliedWorkflowRunId, blobHash, blobHash)
        raw
          .prepare(
            "INSERT INTO workspace_change_intents (id, change_set_id, kind, payload_json, payload_bytes, created_at, updated_at) VALUES (?, ?, 'undo', '{}', 2, ?, ?)",
          )
          .run(randomUUID(), runId, now, now)
        raw
          .prepare(
            "INSERT INTO workspace_change_intents (id, change_set_id, kind, status, payload_json, payload_bytes, created_at, updated_at, reconciled_at) VALUES (?, ?, 'undo', 'applied', '{}', 2, ?, ?, ?)",
          )
          .run(randomUUID(), runId, now, now, now)
        raw
          .prepare(
            "INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('workspace_storage_bytes', '14')",
          )
          .run()
      })()
    } finally {
      raw.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const legacyTables = upgraded.drizzle.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workspace_blobs', 'workspace_change_intents')",
      )
      expect(legacyTables).toEqual([])
      const newTables = upgraded.drizzle.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_checkpoints', 'workspace_change_sets', 'workspace_file_changes', 'workspace_restore_ops') ORDER BY name",
      )
      expect(newTables.map((t) => t.name)).toEqual([
        'session_checkpoints',
        'workspace_change_sets',
        'workspace_file_changes',
        'workspace_restore_ops',
      ])
      const migratedOps = upgraded.drizzle.all<{ status: string; root: string }>(
        'SELECT status, root FROM workspace_restore_ops',
      )
      expect(migratedOps).toEqual([{ status: 'recovery_required', root: '/legacy-git' }])
      expect(upgraded.workspaceChangesRepository.hasRecoveryForRoot('/legacy-git')).toBe(true)
      const runRow = upgraded.drizzle.get<{
        workspace_changes_json: string | null
        workspace_recording_unavailable_reason: string | null
      }>(
        `SELECT workspace_changes_json, workspace_recording_unavailable_reason FROM agent_runs WHERE id = '${runId}'`,
      )
      expect(runRow?.workspace_changes_json).toBeNull()
      expect(runRow?.workspace_recording_unavailable_reason).toBeNull()
      const workflowRunRow = upgraded.drizzle.get<{
        workspace_recording_unavailable_reason: string | null
      }>(
        `SELECT workspace_recording_unavailable_reason FROM agent_runs WHERE id = '${workflowRunId}'`,
      )
      expect(workflowRunRow?.workspace_recording_unavailable_reason).toBe(
        'Recorded before upgrading to Git Checkpoints.',
      )
      const unappliedWorkflowRunRow = upgraded.drizzle.get<{
        workspace_recording_unavailable_reason: string | null
      }>(
        `SELECT workspace_recording_unavailable_reason FROM agent_runs WHERE id = '${unappliedWorkflowRunId}'`,
      )
      expect(unappliedWorkflowRunRow?.workspace_recording_unavailable_reason).toBe(
        'Recorded before upgrading to Git Checkpoints.',
      )
      const storageMeta = upgraded.drizzle.get<{ value: string }>(
        "SELECT value FROM pact_schema_meta WHERE key = 'workspace_storage_bytes'",
      )
      expect(storageMeta).toBeUndefined()
    } finally {
      upgraded.close()
    }
  })

  it('upgrades a populated 0108 database cleanly to 0109 with workspace_sync_journal_seq=-1, workspace_restore_json=NULL, and partial sync index', async () => {
    const { filePath } = await fixture()
    historical(filePath, 109)
    const now = '2026-11-29T00:00:00.000Z'
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const msgId = randomUUID()
    const raw = new Database(filePath)
    try {
      raw.pragma('foreign_keys = ON')
      raw.transaction(() => {
        raw
          .prepare(
            'INSERT INTO projects (id, name, directory_path, kind, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(projectId, 'Sync', '/sync-project', 'git', now)
        raw
          .prepare(
            "INSERT INTO sessions (id, project_id, title, status, settings_revision, created_at, updated_at) VALUES (?, ?, 'Sync', 'idle', 1, ?, ?)",
          )
          .run(sessionId, projectId, now, now)
        raw
          .prepare(
            "INSERT INTO conversation_messages (id, session_id, role, content, state, sequence, created_at, updated_at) VALUES (?, ?, 'user', 'hello', 'complete', 0, ?, ?)",
          )
          .run(msgId, sessionId, now, now)
        raw
          .prepare(
            "INSERT INTO native_agent_contexts (session_id, agent_id, native_session_id, binding_generation, continuation_state, state, updated_at) VALUES (?, 'claude', 'native-claude-1', 1, 'ready', 'active', ?)",
          )
          .run(sessionId, now)
        raw
          .prepare(
            "INSERT INTO agent_event_journal (session_id, sequence, run_id, event_type, payload, created_at) VALUES (?, 0, 'checkpoint_restore:test', 'workspace.checkpoint_restored', ?, ?)",
          )
          .run(
            sessionId,
            JSON.stringify({
              checkpointId: randomUUID(),
              appliedFileCount: 1,
              files: [{ path: 'src/app.ts', action: 'modify' }],
            }),
            now,
          )
      })()
    } finally {
      raw.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const ctxRow = upgraded.drizzle.get<{ workspace_sync_journal_seq: number }>(
        `SELECT workspace_sync_journal_seq FROM native_agent_contexts WHERE session_id = '${sessionId}' AND agent_id = 'claude'`,
      )
      expect(ctxRow).toEqual({ workspace_sync_journal_seq: -1 })

      const msgRow = upgraded.drizzle.get<{ workspace_restore_json: string | null }>(
        `SELECT workspace_restore_json FROM conversation_messages WHERE id = '${msgId}'`,
      )
      expect(msgRow).toEqual({ workspace_restore_json: null })

      // Partial index exists and SQLite uses it for unseenWorkspaceStateEvents lookup.
      const plan = upgraded.drizzle.all<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT sequence, event_type, payload, created_at FROM agent_event_journal WHERE session_id = '${sessionId}' AND event_type IN ('workspace.checkpoint_restored', 'workspace.round_undone') AND sequence > -1 ORDER BY sequence DESC LIMIT 16`,
      )
      expect(plan.map((row) => row.detail).join('\n')).toContain(
        'agent_event_journal_workspace_sync_idx',
      )

      // Existing journal event at sequence=0 is visible with default watermark=-1.
      const unseen = upgraded.conversationRepository.unseenWorkspaceStateEvents(
        sessionId,
        'claude',
        1,
      ).events
      expect(unseen).toHaveLength(1)
      expect(unseen[0]?.sequence).toBe(0)
    } finally {
      upgraded.close()
    }
  })

  it('R16 migration 0156: upgrades pre-0156 DB with unbound rows, duplicate same-session leases, and legacy prefix collisions into session_id unique index', async () => {
    const { filePath } = await fixture()
    const pre0156Index = migrations.findIndex(
      (m) => m.folderMillis === migrations.at(-1)!.folderMillis,
    )
    expect(pre0156Index).toBeGreaterThan(141)
    historical(filePath, pre0156Index)

    const sessionA = randomUUID()
    const sessionB = randomUUID()
    const raw = new Database(filePath)
    try {
      raw.transaction(() => {
        // 1. Unbound preparation row (run_id IS NULL) -> dropped by 0156.
        raw
          .prepare(
            `INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
             VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          )
          .run('unbound-tok', sessionA, 'chk-unbound', '/repo/unbound', '2026-12-01T00:00:00.000Z')
        // 2. Duplicate bound active leases on the same session_id (allowed under old checkout_id index) + legacy collision!
        raw
          .prepare(
            `INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)`,
          )
          .run(
            'legacy:dup-old',
            sessionA,
            'chk-legacy',
            '/repo/legacy',
            'run-legacy',
            '2026-12-01T00:00:00.000Z',
          )
        raw
          .prepare(
            `INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)`,
          )
          .run('dup-old', sessionA, 'chk-old', '/repo/old', 'run-old', '2026-12-02T00:00:00.000Z')
        raw
          .prepare(
            `INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
             VALUES (?, ?, ?, ?, ?, 1, ?)`,
          )
          .run('dup-new', sessionA, 'chk-new', '/repo/new', 'run-new', '2026-12-03T00:00:00.000Z')
      })()
    } finally {
      raw.close()
    }

    const upgraded = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      const rows = upgraded.drizzle.all<{ token: string; run_id: string | null }>(
        sql`SELECT token, run_id FROM workspace_write_leases ORDER BY created_at ASC`,
      )
      // Unbound row removed; all 3 bound recovery rows preserved without token collision.
      expect(rows.find((r) => r.token === 'unbound-tok')).toBeUndefined()
      expect(rows).toHaveLength(3)
      expect(rows.find((r) => r.run_id === 'run-new')?.token).toBe('dup-new')
      expect(rows.find((r) => r.run_id === 'run-old')?.token).toBe('legacy:legacy:dup-old')

      // New index allows two distinct Sessions on the exact same checkout_id...
      upgraded.drizzle.run(
        sql`INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
            VALUES ('peer-tok', ${sessionB}, 'chk-new', '/repo/new', 'run-peer', 1, '2026-12-04T00:00:00.000Z')`,
      )
      // ...while rejecting a second active lease on the same session_id!
      let duplicateMessage = ''
      try {
        upgraded.drizzle.run(
          sql`INSERT INTO workspace_write_leases(token, session_id, checkout_id, canonical_root, run_id, recording, created_at)
              VALUES ('second-a', ${sessionA}, 'chk-other', '/repo/other', 'run-a2', 1, '2026-12-05T00:00:00.000Z')`,
        )
      } catch (error) {
        if (error instanceof Error) {
          duplicateMessage = error.cause instanceof Error ? error.cause.message : error.message
        }
      }
      expect(duplicateMessage).toMatch(/UNIQUE constraint failed/u)
    } finally {
      upgraded.close()
    }
  })
})
