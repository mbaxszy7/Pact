import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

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

describe('DrizzleRuntimePreparationRepository', () => {
  it('defaults all CLIs to enabled with empty cache and supports selected executable paths on baseline schema', async () => {
    const filePath = await tempDbPath('pact-runtime-prep-defaults-')
    const db = await PactDatabase.open({ filePath, migrationsFolder })
    databases.push(db)
    const repo = db.runtimePreparationRepository

    expect(repo.readEnabledAgents?.()).toEqual({ claude: true, codex: true, agy: true })
    expect(repo.readCachedReadiness?.()).toEqual({})

    repo.saveSelectedExecutablePath('codex', '/opt/custom/codex')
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
