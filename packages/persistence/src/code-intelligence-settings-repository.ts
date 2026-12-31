import { eq } from 'drizzle-orm'

import { codeIntelligenceSettingsSchema, type CodeIntelligenceSettings } from '@pact/contracts'

import type { PactDrizzleDatabase, PactDrizzleTransaction } from './drizzle-database.js'

import { pactSchemaMeta } from './schema/index.js'

const key = 'code_intelligence_settings'
export interface CodeIntelligenceSettingsRepository {
  get(): CodeIntelligenceSettings
  set(
    expectedRevision: number,
    next: Omit<CodeIntelligenceSettings, 'revision'>,
  ): CodeIntelligenceSettings | null
}

// Only unversioned rows can contain a custom Java server or its orphaned grants.
function normalize(value: unknown) {
  if (!value || typeof value !== 'object') return value
  if ('formatVersion' in value && value.formatVersion === 2) {
    const { formatVersion: _, ...settings } = value
    return settings
  }
  if (
    !(
      'customServers' in value &&
      Array.isArray(value.customServers) &&
      'projectOverrides' in value &&
      Array.isArray(value.projectOverrides)
    )
  )
    return value
  const java = value.customServers.find((s) => s.id === 'java')
  if (!java) {
    value.projectOverrides = value.projectOverrides.filter(
      (override) => override.serverId !== 'java',
    )
    return value
  }
  const reserved = new Set([
    ...value.customServers.map((s) => s.id),
    ...value.projectOverrides.map((s) => s.serverId),
  ])
  let id = 'java-custom'
  for (let n = 2; reserved.has(id); n++) id = 'java-custom-' + n
  java.id = id
  delete java.approvedSha256Fingerprint
  for (const override of value.projectOverrides) {
    if (override.serverId !== 'java') continue
    override.serverId = id
    delete override.approvedSha256Fingerprint
  }
  return value
}

function read(db: PactDrizzleDatabase | PactDrizzleTransaction): CodeIntelligenceSettings {
  const row = db
    .select({ value: pactSchemaMeta.value })
    .from(pactSchemaMeta)
    .where(eq(pactSchemaMeta.key, key))
    .get()
  if (row && row.value.length <= 1024 * 1024 + '"formatVersion":2,'.length) {
    try {
      const parsed = codeIntelligenceSettingsSchema.safeParse(normalize(JSON.parse(row.value)))
      if (parsed.success) return parsed.data
    } catch {
      /* Invalid local settings convey no trust. */
    }
  }
  return { revision: 0, servers: [], projectOverrides: [], customServers: [] }
}

export class DrizzleCodeIntelligenceSettingsRepository implements CodeIntelligenceSettingsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}
  get() {
    return read(this.database)
  }
  set(expectedRevision: number, next: Omit<CodeIntelligenceSettings, 'revision'>) {
    return this.database.transaction(
      (tx) => {
        if (read(tx).revision !== expectedRevision) return null
        const settings = codeIntelligenceSettingsSchema.parse({
          ...next,
          revision: expectedRevision + 1,
        })
        const value = JSON.stringify({ formatVersion: 2, ...settings })
        tx.insert(pactSchemaMeta)
          .values({ key, value })
          .onConflictDoUpdate({ target: pactSchemaMeta.key, set: { value } })
          .run()
        return settings
      },
      { behavior: 'immediate' },
    )
  }
}
