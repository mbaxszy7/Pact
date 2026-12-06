import { eq } from 'drizzle-orm'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  appSetupState,
  defaultRoles,
  defaultSessionSettings,
  runtimeCliPaths,
} from './schema/index.js'

export type RuntimeAgentId = 'claude' | 'codex' | 'agy'

export interface RuntimePreparationRepository {
  hasCompletedFirstUseSetup(): boolean
  readDefaultConfiguredAgents?(): RuntimeAgentId[] | undefined
  readSelectedExecutablePath(agentId: RuntimeAgentId): string | undefined
  saveSelectedExecutablePath(agentId: RuntimeAgentId, executablePath: string): void
}

export class DrizzleRuntimePreparationRepository implements RuntimePreparationRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  hasCompletedFirstUseSetup(): boolean {
    const row = this.database
      .select({ completedAt: appSetupState.completedAt })
      .from(appSetupState)
      .where(eq(appSetupState.id, 1))
      .get()

    if (!row) throw new Error('App setup state is missing after migration.')
    return row.completedAt !== null
  }

  readDefaultConfiguredAgents(): RuntimeAgentId[] | undefined {
    const row = this.database
      .select({ leadAgentId: defaultSessionSettings.leadAgentId })
      .from(defaultSessionSettings)
      .where(eq(defaultSessionSettings.id, 1))
      .get()
    if (!row) return undefined
    const roleRows = this.database
      .select({ agentId: defaultRoles.agentId })
      .from(defaultRoles)
      .all()
    return [
      ...new Set<RuntimeAgentId>([row.leadAgentId, ...roleRows.map((entry) => entry.agentId)]),
    ]
  }

  readSelectedExecutablePath(agentId: RuntimeAgentId): string | undefined {
    return this.database
      .select({ executablePath: runtimeCliPaths.executablePath })
      .from(runtimeCliPaths)
      .where(eq(runtimeCliPaths.agentId, agentId))
      .get()?.executablePath
  }

  saveSelectedExecutablePath(agentId: RuntimeAgentId, executablePath: string): void {
    const updatedAt = new Date().toISOString()
    this.database
      .insert(runtimeCliPaths)
      .values({ agentId, executablePath, updatedAt })
      .onConflictDoUpdate({
        target: runtimeCliPaths.agentId,
        set: { executablePath, updatedAt },
      })
      .run()
  }
}
