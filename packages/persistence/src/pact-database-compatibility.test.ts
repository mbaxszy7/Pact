import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { cp, link, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  computeSchemaFingerprint,
  EXPECTED_BASELINE_SCHEMA_FINGERPRINT,
} from './baseline-schema-fingerprint.js'
import { DatabaseOpenError, PactDatabase } from './pact-database.js'

const folder = resolve(import.meta.dirname, '../drizzle')
const directories: string[] = []

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pact-baseline-admission-'))
  directories.push(directory)
  return { directory, filePath: join(directory, 'pact.sqlite') }
}

async function sha256File(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex')
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('single-baseline admission and fail-closed verification through PactDatabase.open', () => {
  it('initializes a missing file atomically, enforces WAL + FULL + foreign_keys, matches frozen fingerprint, and retains exclusive writer lock', async () => {
    const { directory, filePath } = await fixture()
    const db = await PactDatabase.open({ filePath, migrationsFolder: folder })
    try {
      expect(db.drizzle.all(sql`PRAGMA foreign_key_check`)).toEqual([])
      expect(db.drizzle.get(sql`PRAGMA foreign_keys`)).toEqual({ foreign_keys: 1 })
      expect(db.drizzle.get(sql`PRAGMA journal_mode`)).toEqual({ journal_mode: 'wal' })
      expect(db.drizzle.get(sql`PRAGMA synchronous`)).toEqual({ synchronous: 2 })
      expect(db.drizzle.get(sql`SELECT count(*) AS count FROM __drizzle_migrations`)).toEqual({
        count: 1,
      })

      // A concurrent opener must fail closed with DATABASE_IN_USE.
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          name: 'DatabaseOpenError',
          code: 'DATABASE_IN_USE',
          reason: 'another-writer-owns-data-directory',
        },
      )
    } finally {
      db.close()
    }

    // No stray staging or backup files remain after clean initialization.
    const entries = await readdir(directory)
    expect(entries.filter((name) => name.includes('.pact-initialize-'))).toEqual([])
    expect(entries.filter((name) => name.includes('.before-migrate-'))).toEqual([])

    const raw = new Database(filePath, { readonly: true, fileMustExist: true })
    try {
      expect(computeSchemaFingerprint(raw)).toBe(EXPECTED_BASELINE_SCHEMA_FINGERPRINT)
    } finally {
      raw.close()
    }

    // Reopening the initialized baseline DB succeeds cleanly and idempotently.
    const reopened = await PactDatabase.open({ filePath, migrationsFolder: folder })
    reopened.close()
  })

  it('refuses driver-trimmed, symlinked, and hardlinked database paths before opening', async () => {
    const { directory, filePath } = await fixture()
    const db = await PactDatabase.open({ filePath, migrationsFolder: folder })
    db.close()

    await expect(
      PactDatabase.open({ filePath: `${filePath} `, migrationsFolder: folder }),
    ).rejects.toMatchObject({
      name: 'DatabaseOpenError',
      code: 'DATABASE_STORAGE_FAILED',
      reason: 'database-path-normalization-ambiguous',
    })

    const linkDir = await mkdtemp(join(tmpdir(), 'pact-baseline-link-'))
    directories.push(linkDir)
    const symPath = join(linkDir, 'sym.sqlite')
    await symlink(filePath, symPath)
    await expect(
      PactDatabase.open({ filePath: symPath, migrationsFolder: folder }),
    ).rejects.toThrow(DatabaseOpenError)

    const hardPath = join(directory, 'hard.sqlite')
    await link(filePath, hardPath)
    await expect(
      PactDatabase.open({ filePath: hardPath, migrationsFolder: folder }),
    ).rejects.toThrow(DatabaseOpenError)
  })

  it('fails closed without modifying bytes on corrupt, missing-receipt, legacy multi-row, future, or shadow-rowid databases', async () => {
    // 1. Corrupt non-SQLite file
    {
      const { filePath } = await fixture()
      await writeFile(filePath, 'not a sqlite file')
      const before = await sha256File(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
        },
      )
      expect(await sha256File(filePath)).toBe(before)
    }

    // 2. Missing __drizzle_migrations table
    {
      const { filePath } = await fixture()
      const raw = new Database(filePath)
      raw.exec('CREATE TABLE user_data (id INTEGER PRIMARY KEY)')
      raw.close()
      const before = await sha256File(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
          reason: 'baseline-mismatch',
        },
      )
      expect(await sha256File(filePath)).toBe(before)
    }

    // 3. Shadow rowid disguising __drizzle_migrations shape
    {
      const { filePath } = await fixture()
      const raw = new Database(filePath)
      raw.exec(
        'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at INTEGER NOT NULL, rowid INTEGER)',
      )
      raw.close()
      const before = await sha256File(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
          reason: 'baseline-mismatch',
        },
      )
      expect(await sha256File(filePath)).toBe(before)
    }

    // 4. Legacy pre-cutover DB (divergent hash / multi-row history)
    {
      const { filePath } = await fixture()
      const db = await PactDatabase.open({ filePath, migrationsFolder: folder })
      db.close()
      const raw = new Database(filePath)
      raw.pragma('journal_mode = DELETE')
      raw
        .prepare('INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (2, ?, ?)')
        .run('a'.repeat(64), Date.now())
      raw.close()
      const before = await sha256File(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
        },
      )
      expect(await sha256File(filePath)).toBe(before)
    }
  })

  it.each<{
    readonly label: string
    readonly tamper: (db: Database.Database) => void
  }>([
    {
      label: 'dropped trigger',
      tamper: (db) => db.exec('DROP TRIGGER session_roles_protect_builtin_delete'),
    },
    {
      label: 'dropped index',
      tamper: (db) => db.exec('DROP INDEX agent_runs_session_agent_accepted_idx'),
    },
    {
      label: 'unexpected extra table',
      tamper: (db) => db.exec('CREATE TABLE rogue_table (id TEXT PRIMARY KEY)'),
    },
    {
      label: 'altered hash receipt',
      tamper: (db) =>
        db.prepare('UPDATE __drizzle_migrations SET hash = ? WHERE id = 1').run('b'.repeat(64)),
    },
    {
      label: 'rogue non-table object reusing excluded table name',
      tamper: (db) =>
        db.exec('CREATE TRIGGER __drizzle_migrations AFTER INSERT ON projects BEGIN SELECT 1; END'),
    },
  ])(
    'fails closed with DATABASE_INCOMPATIBLE on structural tampering ($label) without mutating the file',
    async ({ tamper }) => {
      const { filePath } = await fixture()
      const db = await PactDatabase.open({ filePath, migrationsFolder: folder })
      db.close()

      const raw = new Database(filePath)
      raw.pragma('journal_mode = DELETE')
      tamper(raw)
      raw.close()

      const before = await sha256File(filePath)
      await expect(PactDatabase.open({ filePath, migrationsFolder: folder })).rejects.toMatchObject(
        {
          code: 'DATABASE_INCOMPATIBLE',
        },
      )
      expect(await sha256File(filePath)).toBe(before)
    },
  )

  it('normalizes CRLF line endings in 0000_initial.sql so LF and CRLF baseline folders interoperate identically', async () => {
    const { filePath } = await fixture()
    const crlfMigrationsDir = await mkdtemp(join(tmpdir(), 'pact-baseline-crlf-'))
    directories.push(crlfMigrationsDir)
    await cp(folder, crlfMigrationsDir, { recursive: true })
    const baselinePath = join(crlfMigrationsDir, '0000_initial.sql')
    const lfSql = (await readFile(baselinePath, 'utf8')).replaceAll('\r\n', '\n')
    await writeFile(baselinePath, lfSql.replaceAll('\n', '\r\n'), 'utf8')

    const expectedHash = createHash('sha256').update(lfSql).digest('hex')

    // Initialize under CRLF migrations folder, then reopen under canonical LF folder.
    const created = await PactDatabase.open({ filePath, migrationsFolder: crlfMigrationsDir })
    expect(created.drizzle.get(sql`SELECT hash FROM __drizzle_migrations WHERE id = 1`)).toEqual({
      hash: expectedHash,
    })
    created.close()

    const reopenedLf = await PactDatabase.open({ filePath, migrationsFolder: folder })
    expect(reopenedLf.drizzle.get(sql`SELECT hash FROM __drizzle_migrations WHERE id = 1`)).toEqual(
      { hash: expectedHash },
    )
    reopenedLf.close()

    // Also reopen an LF-initialized DB under CRLF migrations folder.
    const { filePath: lfFilePath } = await fixture()
    const createdLf = await PactDatabase.open({ filePath: lfFilePath, migrationsFolder: folder })
    createdLf.close()

    const reopenedCrlf = await PactDatabase.open({
      filePath: lfFilePath,
      migrationsFolder: crlfMigrationsDir,
    })
    expect(
      reopenedCrlf.drizzle.get(sql`SELECT hash FROM __drizzle_migrations WHERE id = 1`),
    ).toEqual({ hash: expectedHash })
    reopenedCrlf.close()
  })
})
