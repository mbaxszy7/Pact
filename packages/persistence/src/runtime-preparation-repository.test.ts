import Database from 'better-sqlite3'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const allMigrations = readMigrationFiles({ migrationsFolder })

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

describe('Migration 0130_runtime_cli_preferences_and_cache & DrizzleRuntimePreparationRepository', () => {
  it('upgrades a populated pre-0130 database with all CLIs defaulting to enabled and empty cache', async () => {
    const filePath = await tempDbPath('pact-0129-to-0130-')
    const upTo0129 = allMigrations.slice(0, 130)
    const legacyDb = new Database(filePath)
    try {
      legacyDb.pragma('foreign_keys = ON')
      legacyDb.exec(
        'CREATE TABLE IF NOT EXISTS __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)',
      )
      for (const migration of upTo0129) {
        for (const statement of migration.sql) legacyDb.exec(statement)
        legacyDb
          .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
          .run(migration.hash, migration.folderMillis)
      }
      legacyDb
        .prepare(
          'INSERT INTO runtime_cli_paths (agent_id, executable_path, updated_at) VALUES (?, ?, ?)',
        )
        .run('codex', '/opt/custom/codex', '2026-12-13T00:00:00.000Z')
    } finally {
      legacyDb.close()
    }

    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    const repo = db.runtimePreparationRepository

    expect(repo.readEnabledAgents?.()).toEqual({ claude: true, codex: true, agy: true })
    expect(repo.readCachedReadiness?.()).toEqual({})
    expect(repo.readSelectedExecutablePath('codex')).toBe('/opt/custom/codex')

    repo.clearSelectedExecutablePath?.('codex')
    expect(repo.readSelectedExecutablePath('codex')).toBeUndefined()
  })

  it('persists CLI enable/disable toggles, readiness cache rows, and default lead lookups', async () => {
    const filePath = await tempDbPath('pact-runtime-prep-repo-')
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    const repo = db.runtimePreparationRepository

    expect(repo.readDefaultLeadAgent?.()).toBeUndefined()
    db.defaultSessionSettingsRepository.save({
      lead: { agentId: 'claude', model: null, effort: null, speed: 'native', capability: 'write' },
      roles: [defaultBuiltInAdvisorRole('codex')],
    })
    expect(repo.readDefaultLeadAgent?.()).toBe('claude')

    repo.setAgentEnabled?.('codex', false)
    repo.setAgentEnabled?.('agy', false)
    expect(repo.readEnabledAgents?.()).toEqual({ claude: true, codex: false, agy: false })

    repo.setAgentEnabled?.('codex', true)
    expect(repo.readEnabledAgents?.()).toEqual({ claude: true, codex: true, agy: false })

    repo.writeCachedReadiness?.({
      agentId: 'claude',
      state: 'ready',
      executablePath: '/opt/homebrew/bin/claude',
      version: '2.1.272 (Claude Code)',
      fingerprintJson: JSON.stringify({
        executablePath: '/opt/homebrew/bin/claude',
        size: 1024,
        mtimeMs: 1000,
        ctimeMs: 1000,
        ino: 42,
        discoverySource: 'discovered',
      }),
      checkedAt: '2026-12-13T05:00:00.000Z',
    })
    repo.writeCachedReadiness?.({
      agentId: 'codex',
      state: 'authentication_required',
      executablePath: '/opt/homebrew/bin/codex',
      version: 'codex-cli 0.159.2',
      detailCode: 'runtime.cli.detail.auth_required_codex',
      checkedAt: '2026-12-13T05:00:00.000Z',
    })

    const cached = repo.readCachedReadiness?.()
    expect(cached?.claude).toMatchObject({
      agentId: 'claude',
      state: 'ready',
      executablePath: '/opt/homebrew/bin/claude',
      version: '2.1.272 (Claude Code)',
    })
    expect(cached?.codex).toMatchObject({
      agentId: 'codex',
      state: 'authentication_required',
      detailCode: 'runtime.cli.detail.auth_required_codex',
    })

    repo.clearCachedReadiness?.('codex')
    expect(repo.readCachedReadiness?.()?.codex).toBeUndefined()
    expect(repo.readCachedReadiness?.()?.claude?.state).toBe('ready')

    repo.clearCachedReadiness?.()
    expect(repo.readCachedReadiness?.()).toEqual({})
  })
})
