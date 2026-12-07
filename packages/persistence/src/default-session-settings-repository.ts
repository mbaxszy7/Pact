import { asc, eq } from 'drizzle-orm'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  defaultSessionSettingsSchema,
  roleWriteScopeSchema,
  type DefaultRole,
  type DefaultSessionSettings,
  type DefaultSessionSettingsState,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { appSetupState, defaultRoles, defaultSessionSettings } from './schema/index.js'

const DEFAULT_SESSION_SETTINGS_ID = 1

type DefaultSessionSettingsRow = typeof defaultSessionSettings.$inferSelect
type DefaultSessionSettingsValues = typeof defaultSessionSettings.$inferInsert
type DefaultRoleRow = typeof defaultRoles.$inferSelect

function parseWriteScope(json: string | null): DefaultRole['writeScope'] {
  if (!json) return null
  const parsed = roleWriteScopeSchema.safeParse(JSON.parse(json))
  return parsed.success && parsed.data.length > 0 ? parsed.data : null
}

function toDefaultRole(row: DefaultRoleRow): DefaultRole {
  return {
    id: row.id,
    slug: row.slug,
    isBuiltin: row.isBuiltin,
    displayName: row.displayName,
    specialty: row.specialty,
    capability: row.capability,
    writeScope: row.capability === 'write' ? parseWriteScope(row.writeScopeJson) : null,
    agentId: row.agentId,
    model: row.model,
    effort: row.effort,
    speed: row.speed,
    instructions: row.instructions,
    position: row.position,
  }
}

export class DefaultSessionSettingsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  read(): DefaultSessionSettingsState | undefined {
    const row = this.database
      .select()
      .from(defaultSessionSettings)
      .where(eq(defaultSessionSettings.id, DEFAULT_SESSION_SETTINGS_ID))
      .get()
    if (!row) return undefined

    const roleRows = this.database
      .select()
      .from(defaultRoles)
      .orderBy(asc(defaultRoles.position), asc(defaultRoles.id))
      .all()
    const roles: DefaultRole[] =
      roleRows.length > 0
        ? roleRows.map(toDefaultRole)
        : [defaultBuiltInAdvisorRole(row.leadAgentId)]

    return DefaultSessionSettingsRepository.toState(row, roles)
  }

  save(
    rawSettings: DefaultSessionSettings,
    options?: { readonly confirmedFullAccess?: boolean | undefined },
  ): DefaultSessionSettingsState {
    const settings = defaultSessionSettingsSchema.parse(rawSettings)
    if (settings.permissionMode === 'full' && options?.confirmedFullAccess !== true) {
      throw new Error('Full access requires explicit confirmation.')
    }
    return this.database.transaction((transaction) => {
      const updatedAt = new Date().toISOString()
      const existing = transaction
        .select({
          leadCapability: defaultSessionSettings.leadCapability,
          permissionMode: defaultSessionSettings.permissionMode,
        })
        .from(defaultSessionSettings)
        .where(eq(defaultSessionSettings.id, DEFAULT_SESSION_SETTINGS_ID))
        .get()
      const leadCapability = settings.lead.capability ?? existing?.leadCapability ?? 'write'
      const permissionMode = settings.permissionMode ?? existing?.permissionMode ?? null
      const values: DefaultSessionSettingsValues = {
        id: DEFAULT_SESSION_SETTINGS_ID,
        leadAgentId: settings.lead.agentId,
        leadModel: settings.lead.model,
        leadEffort: settings.lead.effort,
        leadSpeed: settings.lead.speed ?? 'native',
        leadCapability,
        permissionMode,
        runningMessagePolicy: 'next_round',
        updatedAt,
      }

      const saved = transaction
        .insert(defaultSessionSettings)
        .values(values)
        .onConflictDoUpdate({
          target: defaultSessionSettings.id,
          set: {
            leadAgentId: values.leadAgentId,
            leadModel: values.leadModel,
            leadEffort: values.leadEffort,
            leadSpeed: values.leadSpeed,
            leadCapability: values.leadCapability,
            permissionMode: values.permissionMode,
            runningMessagePolicy: values.runningMessagePolicy,
            updatedAt: values.updatedAt,
          },
        })
        .returning()
        .get()
      if (!saved) throw new Error('Default Session Settings were not saved.')

      const existingCreatedAt = new Map(
        transaction
          .select({ id: defaultRoles.id, createdAt: defaultRoles.createdAt })
          .from(defaultRoles)
          .all()
          .map((entry) => [entry.id, entry.createdAt]),
      )

      // Hard-delete custom templates (no runtime bindings) to avoid transient slug swap conflicts;
      // the built-in @advisor row is strictly updated in place per its DELETE trigger.
      transaction.delete(defaultRoles).where(eq(defaultRoles.isBuiltin, false)).run()

      for (const [index, role] of settings.roles.entries()) {
        const createdAt = existingCreatedAt.get(role.id) ?? updatedAt
        const writeScopeJson =
          role.capability === 'write' && role.writeScope && role.writeScope.length > 0
            ? JSON.stringify(role.writeScope)
            : null
        const rowValues = {
          id: role.id,
          slug: role.slug,
          isBuiltin: role.isBuiltin,
          displayName: role.displayName,
          specialty: role.specialty,
          capability: role.capability,
          writeScopeJson,
          agentId: role.agentId,
          model: role.model,
          effort: role.effort,
          speed: role.speed ?? 'native',
          instructions: role.instructions,
          position: index,
          createdAt,
          updatedAt,
        }
        if (role.isBuiltin && role.id === BUILTIN_ADVISOR_ROLE_ID) {
          transaction
            .insert(defaultRoles)
            .values(rowValues)
            .onConflictDoUpdate({
              target: defaultRoles.id,
              set: {
                displayName: rowValues.displayName,
                specialty: rowValues.specialty,
                writeScopeJson: null,
                agentId: rowValues.agentId,
                model: rowValues.model,
                effort: rowValues.effort,
                speed: rowValues.speed,
                instructions: rowValues.instructions,
                position: rowValues.position,
                updatedAt: rowValues.updatedAt,
              },
            })
            .run()
        } else {
          transaction.insert(defaultRoles).values(rowValues).run()
        }
      }

      const setupUpdate = transaction
        .update(appSetupState)
        .set({ completedAt: updatedAt })
        .where(eq(appSetupState.id, 1))
        .run()
      if (setupUpdate.changes !== 1) {
        throw new Error('App setup state is missing after migration.')
      }

      const savedRoles = transaction
        .select()
        .from(defaultRoles)
        .orderBy(asc(defaultRoles.position), asc(defaultRoles.id))
        .all()
        .map(toDefaultRole)

      return DefaultSessionSettingsRepository.toState(saved, savedRoles)
    })
  }

  private static toState(
    row: DefaultSessionSettingsRow,
    roles: DefaultRole[],
  ): DefaultSessionSettingsState {
    return {
      settings: {
        lead: {
          agentId: row.leadAgentId,
          model: row.leadModel,
          effort: row.leadEffort,
          speed: row.leadSpeed,
          capability: row.leadCapability,
        },
        roles,
        ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}),
      },
      updatedAt: row.updatedAt,
    }
  }
}
