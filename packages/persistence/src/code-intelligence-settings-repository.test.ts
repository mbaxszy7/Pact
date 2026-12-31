import { sql } from 'drizzle-orm'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')

describe('CodeIntelligenceSettingsRepository', () => {
  let db: PactDatabase | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  it('defaults to empty revision 0, enforces CAS expectedRevision, and fails closed on corrupt JSON', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const repo = db.codeIntelligenceSettingsRepository

    expect(repo.get()).toEqual({
      revision: 0,
      servers: [],
      projectOverrides: [],
      customServers: [],
    })

    // Wrong expectedRevision fails CAS
    expect(
      repo.set(1, {
        servers: [{ serverId: 'python', enabled: false }],
        projectOverrides: [],
        customServers: [],
      }),
    ).toBeNull()

    const saved1 = repo.set(0, {
      servers: [{ serverId: 'python', enabled: false }],
      projectOverrides: [
        {
          projectId: 'proj-1',
          serverId: 'angular',
          trustedWorkspace: true,
          trustedWorkspaceCanonicalPath: '/tmp/workspace',
          approvedSha256Fingerprint: 'b'.repeat(64),
        },
      ],
      customServers: [
        {
          id: 'java-jdtls',
          displayName: 'Java',
          languageIds: ['java'],
          fileExtensions: ['.java'],
          executablePath: '/usr/local/bin/jdtls',
          args: [],
          enabled: true,
          scope: 'global',
          approvedSha256Fingerprint: 'c'.repeat(64),
        },
      ],
    })
    expect(saved1?.revision).toBe(1)
    expect(repo.get()).toEqual(saved1)

    // Stale CAS fails
    expect(
      repo.set(0, {
        servers: [],
        projectOverrides: [],
        customServers: [],
      }),
    ).toBeNull()

    // Corrupt JSON fails closed with zero trusted servers
    db.drizzle.run(
      sql`INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('code_intelligence_settings', '{corrupt json')`,
    )
    expect(repo.get()).toEqual({
      revision: 0,
      servers: [],
      projectOverrides: [],
      customServers: [],
    })

    // Schema-invalid JSON also fails closed
    db.drizzle.run(
      sql`INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('code_intelligence_settings', '{"revision":9,"servers":[{"serverId":"unknown"}],"projectOverrides":[],"customServers":[]}')`,
    )
    expect(repo.get()).toEqual({
      revision: 0,
      servers: [],
      projectOverrides: [],
      customServers: [],
    })
  })

  it('uses primary key index lookup on pact_schema_meta', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const rows = db.drizzle.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT value FROM pact_schema_meta WHERE key = 'code_intelligence_settings'`,
    )
    expect(
      rows.some((row) =>
        /SEARCH pact_schema_meta USING (?:INDEX sqlite_autoindex_pact_schema_meta_1|.*PRIMARY KEY)/iu.test(
          row.detail,
        ),
      ),
    ).toBe(true)
  })

  it('losslessly migrates legacy custom server id "java" without dropping settings or leaking trust to built-in java', async () => {
    db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
    const repo = db.codeIntelligenceSettingsRepository

    // Case 1: legacy custom server named "java" colliding with existing "java-custom" -> "java-custom-2"
    const legacyPayload = {
      revision: 4,
      servers: [{ serverId: 'python', enabled: true }],
      projectOverrides: [
        {
          projectId: 'proj-legacy',
          serverId: 'java',
          trustedWorkspace: true,
          trustedWorkspaceCanonicalPath: '/tmp/legacy-java',
          approvedSha256Fingerprint: 'a'.repeat(64),
        },
      ],
      customServers: [
        {
          id: 'java-custom',
          displayName: 'Existing Custom',
          languageIds: ['java'],
          fileExtensions: ['.java'],
          executablePath: '/usr/local/bin/other-jdtls',
          args: [],
          enabled: true,
          scope: 'global',
        },
        {
          id: 'java',
          displayName: 'My Old Java LSP',
          languageIds: ['java'],
          fileExtensions: ['.java'],
          executablePath: '/usr/local/bin/jdtls',
          args: [],
          enabled: true,
          scope: 'global',
          approvedSha256Fingerprint: 'b'.repeat(64),
        },
      ],
    }
    db.drizzle.run(
      sql`INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('code_intelligence_settings', ${JSON.stringify(legacyPayload)})`,
    )

    const migrated = repo.get()
    expect(migrated.revision).toBe(4)
    expect(migrated.servers).toEqual([{ serverId: 'python', enabled: true }])
    const moved = migrated.customServers.find((s) => s.displayName === 'My Old Java LSP')
    expect(moved?.id).toBe('java-custom-2')
    expect(moved?.approvedSha256Fingerprint).toBeUndefined()
    const movedOverride = migrated.projectOverrides.find((p) => p.projectId === 'proj-legacy')
    expect(movedOverride?.serverId).toBe('java-custom-2')
    expect(movedOverride?.approvedSha256Fingerprint).toBeUndefined()

    // Case 2: orphan project override for "java" when no custom server "java" existed MUST be pruned cleanly
    const orphanPayload = {
      revision: 5,
      servers: [],
      projectOverrides: [
        {
          projectId: 'proj-orphan',
          serverId: 'java',
          enabled: false,
          executablePath: '/usr/local/bin/old-java-lsp',
          nodeExecutablePath: '/usr/local/bin/node',
          trustedWorkspace: true,
          trustedWorkspaceCanonicalPath: '/tmp/orphan-java',
          approvedSha256Fingerprint: 'c'.repeat(64),
        },
      ],
      customServers: [],
    }
    db.drizzle.run(
      sql`INSERT OR REPLACE INTO pact_schema_meta (key, value) VALUES ('code_intelligence_settings', ${JSON.stringify(orphanPayload)})`,
    )
    const sanitized = repo.get()
    expect(sanitized.revision).toBe(5)
    expect(sanitized.projectOverrides.find((p) => p.projectId === 'proj-orphan')).toBeUndefined()
  })
})
