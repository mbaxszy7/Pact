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

function read(db: PactDrizzleDatabase | PactDrizzleTransaction): CodeIntelligenceSettings {
  const row = db
    .select({ value: pactSchemaMeta.value })
    .from(pactSchemaMeta)
    .where(eq(pactSchemaMeta.key, key))
    .get()
  if (row && row.value.length <= 1024 * 1024) {
    try {
      const parsed = codeIntelligenceSettingsSchema.safeParse(JSON.parse(row.value))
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
        const value = JSON.stringify(settings)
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
