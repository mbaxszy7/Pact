import { eq } from 'drizzle-orm'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  appSetupState,
  defaultRoles,
  defaultSessionSettings,
  runtimeCliPaths,
  runtimeCliPreferences,
  runtimeCliReadinessCache,
} from './schema/index.js'

export type RuntimeAgentId = 'claude' | 'codex' | 'agy'

export type RuntimeReadinessStateValue =
  | 'ready'
  | 'missing'
  | 'unsupported_version'
  | 'authentication_required'
  | 'startup_failed'
  | 'cannot_verify'

export interface PersistedRuntimeReadinessCacheRow {
  readonly agentId: RuntimeAgentId
  readonly state: RuntimeReadinessStateValue
  readonly executablePath?: string | undefined
  readonly version?: string | undefined
  readonly agentInfoVersion?: string | undefined
  readonly acpVersion?: string | undefined
  readonly fingerprintJson?: string | undefined
  readonly detailCode?: string | undefined
  readonly detailParamsJson?: string | undefined
  readonly checkedAt: string
}

export interface RuntimePreparationRepository {
  hasCompletedFirstUseSetup(): boolean
  readDefaultConfiguredAgents?(): RuntimeAgentId[] | undefined
  readDefaultLeadAgent?(): RuntimeAgentId | undefined
  readSelectedExecutablePath(agentId: RuntimeAgentId): string | undefined
  saveSelectedExecutablePath(agentId: RuntimeAgentId, executablePath: string): void
  clearSelectedExecutablePath?(agentId: RuntimeAgentId): void
  readEnabledAgents?(): Record<RuntimeAgentId, boolean>
  setAgentEnabled?(agentId: RuntimeAgentId, enabled: boolean): void
  readCachedReadiness?(): Partial<Record<RuntimeAgentId, PersistedRuntimeReadinessCacheRow>>
  writeCachedReadiness?(row: PersistedRuntimeReadinessCacheRow): void
  clearCachedReadiness?(agentId?: RuntimeAgentId): void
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

  readDefaultLeadAgent(): RuntimeAgentId | undefined {
    const row = this.database
      .select({ leadAgentId: defaultSessionSettings.leadAgentId })
      .from(defaultSessionSettings)
      .where(eq(defaultSessionSettings.id, 1))
      .get()
    return row?.leadAgentId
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

  clearSelectedExecutablePath(agentId: RuntimeAgentId): void {
    this.database.delete(runtimeCliPaths).where(eq(runtimeCliPaths.agentId, agentId)).run()
  }

  readEnabledAgents(): Record<RuntimeAgentId, boolean> {
    const result: Record<RuntimeAgentId, boolean> = {
      claude: true,
      codex: true,
      agy: true,
    }
    const rows = this.database
      .select({
        agentId: runtimeCliPreferences.agentId,
        enabled: runtimeCliPreferences.enabled,
      })
      .from(runtimeCliPreferences)
      .all()
    for (const row of rows) {
      result[row.agentId] = row.enabled
    }
    return result
  }

  setAgentEnabled(agentId: RuntimeAgentId, enabled: boolean): void {
    const updatedAt = new Date().toISOString()
    this.database
      .insert(runtimeCliPreferences)
      .values({ agentId, enabled, updatedAt })
      .onConflictDoUpdate({
        target: runtimeCliPreferences.agentId,
        set: { enabled, updatedAt },
      })
      .run()
  }

  readCachedReadiness(): Partial<Record<RuntimeAgentId, PersistedRuntimeReadinessCacheRow>> {
    const rows = this.database.select().from(runtimeCliReadinessCache).all()
    const out: Partial<Record<RuntimeAgentId, PersistedRuntimeReadinessCacheRow>> = {}
    for (const row of rows) {
      out[row.agentId] = {
        agentId: row.agentId,
        state: row.state,
        ...(row.executablePath !== null ? { executablePath: row.executablePath } : {}),
        ...(row.version !== null ? { version: row.version } : {}),
        ...(row.agentInfoVersion !== null ? { agentInfoVersion: row.agentInfoVersion } : {}),
        ...(row.acpVersion !== null ? { acpVersion: row.acpVersion } : {}),
        ...(row.fingerprintJson !== null ? { fingerprintJson: row.fingerprintJson } : {}),
        ...(row.detailCode !== null ? { detailCode: row.detailCode } : {}),
        ...(row.detailParamsJson !== null ? { detailParamsJson: row.detailParamsJson } : {}),
        checkedAt: row.checkedAt,
      }
    }
    return out
  }

  writeCachedReadiness(row: PersistedRuntimeReadinessCacheRow): void {
    const payload = {
      agentId: row.agentId,
      state: row.state,
      executablePath: row.executablePath ?? null,
      version: row.version ?? null,
      agentInfoVersion: row.agentInfoVersion ?? null,
      acpVersion: row.acpVersion ?? null,
      fingerprintJson: row.fingerprintJson ?? null,
      detailCode: row.detailCode ?? null,
      detailParamsJson: row.detailParamsJson ?? null,
      checkedAt: row.checkedAt,
    }
    this.database
      .insert(runtimeCliReadinessCache)
      .values(payload)
      .onConflictDoUpdate({
        target: runtimeCliReadinessCache.agentId,
        set: {
          state: payload.state,
          executablePath: payload.executablePath,
          version: payload.version,
          agentInfoVersion: payload.agentInfoVersion,
          acpVersion: payload.acpVersion,
          fingerprintJson: payload.fingerprintJson,
          detailCode: payload.detailCode,
          detailParamsJson: payload.detailParamsJson,
          checkedAt: payload.checkedAt,
        },
      })
      .run()
  }

  clearCachedReadiness(agentId?: RuntimeAgentId): void {
    if (agentId) {
      this.database
        .delete(runtimeCliReadinessCache)
        .where(eq(runtimeCliReadinessCache.agentId, agentId))
        .run()
      return
    }
    this.database.delete(runtimeCliReadinessCache).run()
  }
}
