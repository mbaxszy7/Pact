import { and, asc, eq } from 'drizzle-orm'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  defaultSessionSettingsSchema,
  roleWriteScopeSchema,
  type DefaultRole,
  type DefaultSessionSettings,
  type DefaultSessionSettingsState,
  type ProjectSessionDefaultsState,
  type SessionPermissionMode,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { readPinnedSkills, pinnedSkillsJson } from './pinned-skills.js'
import {
  appSetupState,
  defaultRoles,
  defaultSessionSettings,
  projectDefaultRoles,
  projectSessionDefaults,
} from './schema/index.js'
import { assertProjectAvailable } from './workspace-archive-repository.js'

const DEFAULT_SESSION_SETTINGS_ID = 1

type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]
type DefaultSessionSettingsRow = typeof defaultSessionSettings.$inferSelect
type DefaultSessionSettingsValues = typeof defaultSessionSettings.$inferInsert
type DefaultRoleRow = typeof defaultRoles.$inferSelect
type ProjectSessionDefaultsRow = typeof projectSessionDefaults.$inferSelect
type ProjectDefaultRoleRow = typeof projectDefaultRoles.$inferSelect

export class SessionPermissionConfirmationError extends Error {
  constructor(message = 'Full access requires explicit confirmation.') {
    super(message)
    this.name = 'SessionPermissionConfirmationError'
  }
}

function parseWriteScope(json: string | null): DefaultRole['writeScope'] {
  if (!json) return null
  const parsed = roleWriteScopeSchema.safeParse(JSON.parse(json))
  return parsed.success && parsed.data.length > 0 ? parsed.data : null
}

function toDefaultRole(row: DefaultRoleRow | ProjectDefaultRoleRow): DefaultRole {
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
    ...readPinnedSkills(row.pinnedSkillsJson),
    position: row.position,
  }
}

function toDefaultSessionSettingsState(
  row: Pick<
    DefaultSessionSettingsRow | ProjectSessionDefaultsRow,
    | 'leadAgentId'
    | 'leadModel'
    | 'leadEffort'
    | 'leadSpeed'
    | 'leadCapability'
    | 'leadInstructions'
    | 'pinnedSkillsJson'
    | 'permissionMode'
    | 'updatedAt'
  >,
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
        instructions: row.leadInstructions,
        ...readPinnedSkills(row.pinnedSkillsJson),
      },
      roles,
      ...(row.permissionMode ? { permissionMode: row.permissionMode } : {}),
    },
    updatedAt: row.updatedAt,
  }
}

function readAppDefaultsTx(
  db: PactDrizzleDatabase | DrizzleTransaction,
): DefaultSessionSettingsState | undefined {
  const row = db
    .select()
    .from(defaultSessionSettings)
    .where(eq(defaultSessionSettings.id, DEFAULT_SESSION_SETTINGS_ID))
    .get()
  if (!row) return undefined

  const roleRows = db
    .select()
    .from(defaultRoles)
    .orderBy(asc(defaultRoles.position), asc(defaultRoles.id))
    .all()
  const roles: DefaultRole[] =
    roleRows.length > 0 ? roleRows.map(toDefaultRole) : [defaultBuiltInAdvisorRole(row.leadAgentId)]

  return toDefaultSessionSettingsState(row, roles)
}

function readProjectOverrideTx(
  db: PactDrizzleDatabase | DrizzleTransaction,
  projectId: string,
): DefaultSessionSettingsState | undefined {
  const row = db
    .select()
    .from(projectSessionDefaults)
    .where(eq(projectSessionDefaults.projectId, projectId))
    .get()
  if (!row) return undefined

  const roleRows = db
    .select()
    .from(projectDefaultRoles)
    .where(eq(projectDefaultRoles.projectId, projectId))
    .orderBy(asc(projectDefaultRoles.position), asc(projectDefaultRoles.id))
    .all()
  const roles: DefaultRole[] =
    roleRows.length > 0 ? roleRows.map(toDefaultRole) : [defaultBuiltInAdvisorRole(row.leadAgentId)]

  return toDefaultSessionSettingsState(row, roles)
}

function toProjectDefaultsState(
  projectId: string,
  appDefaults: DefaultSessionSettingsState | undefined,
  projectOverride: DefaultSessionSettingsState | undefined,
): ProjectSessionDefaultsState {
  const effective = projectOverride ?? appDefaults
  return {
    projectId,
    mode: projectOverride ? 'custom' : 'inherit',
    ...(projectOverride ? { projectOverride } : {}),
    ...(appDefaults ? { appDefaults } : {}),
    ...(effective ? { effective } : {}),
  }
}

/**
 * Resolves the effective default write permission for a project strictly under the two-state
 * model: a project override row is authoritative on its own (no field-level fallback to App).
 */
export function readEffectiveDefaultPermissionModeTx(
  db: PactDrizzleDatabase | DrizzleTransaction,
  projectId: string,
): { source: 'project' | 'app'; permissionMode: SessionPermissionMode | undefined } {
  const projectRow = db
    .select({ permissionMode: projectSessionDefaults.permissionMode })
    .from(projectSessionDefaults)
    .where(eq(projectSessionDefaults.projectId, projectId))
    .get()
  if (projectRow) {
    return { source: 'project', permissionMode: projectRow.permissionMode ?? undefined }
  }
  const appRow = db
    .select({ permissionMode: defaultSessionSettings.permissionMode })
    .from(defaultSessionSettings)
    .where(eq(defaultSessionSettings.id, DEFAULT_SESSION_SETTINGS_ID))
    .get()
  return { source: 'app', permissionMode: appRow?.permissionMode ?? undefined }
}

export function saveProjectOverrideTx(
  transaction: DrizzleTransaction,
  projectId: string,
  rawSettings: DefaultSessionSettings,
  options?: {
    readonly confirmedFullAccess?: boolean | undefined
    readonly now?: string | undefined
  },
): DefaultSessionSettingsState {
  const settings = defaultSessionSettingsSchema.parse(rawSettings)
  if (settings.permissionMode === 'full' && options?.confirmedFullAccess !== true) {
    throw new SessionPermissionConfirmationError()
  }
  assertProjectAvailable(transaction, projectId)
  const updatedAt = options?.now ?? new Date().toISOString()
  const existing = transaction
    .select({
      pinnedSkillsJson: projectSessionDefaults.pinnedSkillsJson,
      leadInstructions: projectSessionDefaults.leadInstructions,
    })
    .from(projectSessionDefaults)
    .where(eq(projectSessionDefaults.projectId, projectId))
    .get()
  const leadCapability = settings.lead.capability ?? 'write'
  const leadInstructions = (settings.lead.instructions ?? existing?.leadInstructions ?? '').trim()
  const leadPins = pinnedSkillsJson(settings.lead.pinnedSkills, existing?.pinnedSkillsJson)
  const permissionMode = settings.permissionMode ?? null

  const saved = transaction
    .insert(projectSessionDefaults)
    .values({
      projectId,
      leadAgentId: settings.lead.agentId,
      leadModel: settings.lead.model,
      leadEffort: settings.lead.effort,
      leadSpeed: settings.lead.speed ?? 'native',
      leadCapability,
      leadInstructions,
      pinnedSkillsJson: leadPins,
      permissionMode,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: projectSessionDefaults.projectId,
      set: {
        leadAgentId: settings.lead.agentId,
        leadModel: settings.lead.model,
        leadEffort: settings.lead.effort,
        leadSpeed: settings.lead.speed ?? 'native',
        leadCapability,
        leadInstructions,
        pinnedSkillsJson: leadPins,
        permissionMode,
        updatedAt,
      },
    })
    .returning()
    .get()
  if (!saved) throw new Error('Project default session settings were not saved.')

  const existingRoles = new Map(
    transaction
      .select({
        id: projectDefaultRoles.id,
        createdAt: projectDefaultRoles.createdAt,
        pinnedSkillsJson: projectDefaultRoles.pinnedSkillsJson,
      })
      .from(projectDefaultRoles)
      .where(eq(projectDefaultRoles.projectId, projectId))
      .all()
      .map((entry) => [entry.id, entry]),
  )

  transaction
    .delete(projectDefaultRoles)
    .where(
      and(eq(projectDefaultRoles.projectId, projectId), eq(projectDefaultRoles.isBuiltin, false)),
    )
    .run()

  for (const [index, role] of settings.roles.entries()) {
    const previous = existingRoles.get(role.id)
    const createdAt = previous?.createdAt ?? updatedAt
    const writeScopeJson =
      role.capability === 'write' && role.writeScope && role.writeScope.length > 0
        ? JSON.stringify(role.writeScope)
        : null
    const rowValues = {
      projectId,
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
      pinnedSkillsJson: pinnedSkillsJson(role.pinnedSkills, previous?.pinnedSkillsJson),
      position: index,
      createdAt,
      updatedAt,
    }
    if (role.isBuiltin && role.id === BUILTIN_ADVISOR_ROLE_ID) {
      transaction
        .insert(projectDefaultRoles)
        .values(rowValues)
        .onConflictDoUpdate({
          target: [projectDefaultRoles.projectId, projectDefaultRoles.id],
          set: {
            displayName: rowValues.displayName,
            specialty: rowValues.specialty,
            writeScopeJson: null,
            agentId: rowValues.agentId,
            model: rowValues.model,
            effort: rowValues.effort,
            speed: rowValues.speed,
            instructions: rowValues.instructions,
            pinnedSkillsJson: rowValues.pinnedSkillsJson,
            position: rowValues.position,
            updatedAt: rowValues.updatedAt,
          },
        })
        .run()
    } else {
      transaction.insert(projectDefaultRoles).values(rowValues).run()
    }
  }

  const savedRoles = transaction
    .select()
    .from(projectDefaultRoles)
    .where(eq(projectDefaultRoles.projectId, projectId))
    .orderBy(asc(projectDefaultRoles.position), asc(projectDefaultRoles.id))
    .all()
    .map(toDefaultRole)

  return toDefaultSessionSettingsState(saved, savedRoles)
}

export class DefaultSessionSettingsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  read(): DefaultSessionSettingsState | undefined {
    return readAppDefaultsTx(this.database)
  }

  readProjectOverride(projectId: string): DefaultSessionSettingsState | undefined {
    return readProjectOverrideTx(this.database, projectId)
  }

  readProjectDefaultsState(projectId: string): ProjectSessionDefaultsState {
    return this.database.transaction((transaction) => {
      const appDefaults = readAppDefaultsTx(transaction)
      const projectOverride = readProjectOverrideTx(transaction, projectId)
      return toProjectDefaultsState(projectId, appDefaults, projectOverride)
    })
  }

  readEffectivePermissionMode(projectId: string): {
    source: 'project' | 'app'
    permissionMode: SessionPermissionMode | undefined
  } {
    return readEffectiveDefaultPermissionModeTx(this.database, projectId)
  }

  saveProjectOverride(
    projectId: string,
    rawSettings: DefaultSessionSettings,
    options?: { readonly confirmedFullAccess?: boolean | undefined },
  ): ProjectSessionDefaultsState {
    return this.database.transaction((transaction) => {
      const projectOverride = saveProjectOverrideTx(transaction, projectId, rawSettings, options)
      const appDefaults = readAppDefaultsTx(transaction)
      return toProjectDefaultsState(projectId, appDefaults, projectOverride)
    })
  }

  resetProjectOverride(projectId: string): ProjectSessionDefaultsState {
    return this.database.transaction((transaction) => {
      assertProjectAvailable(transaction, projectId)
      transaction
        .delete(projectSessionDefaults)
        .where(eq(projectSessionDefaults.projectId, projectId))
        .run()
      const appDefaults = readAppDefaultsTx(transaction)
      return toProjectDefaultsState(projectId, appDefaults, undefined)
    })
  }

  save(
    rawSettings: DefaultSessionSettings,
    options?: { readonly confirmedFullAccess?: boolean | undefined },
  ): DefaultSessionSettingsState {
    const settings = defaultSessionSettingsSchema.parse(rawSettings)
    if (settings.permissionMode === 'full' && options?.confirmedFullAccess !== true) {
      throw new SessionPermissionConfirmationError()
    }
    return this.database.transaction((transaction) => {
      const updatedAt = new Date().toISOString()
      const existing = transaction
        .select({
          leadCapability: defaultSessionSettings.leadCapability,
          pinnedSkillsJson: defaultSessionSettings.pinnedSkillsJson,
          leadInstructions: defaultSessionSettings.leadInstructions,
          permissionMode: defaultSessionSettings.permissionMode,
        })
        .from(defaultSessionSettings)
        .where(eq(defaultSessionSettings.id, DEFAULT_SESSION_SETTINGS_ID))
        .get()
      const leadCapability = settings.lead.capability ?? existing?.leadCapability ?? 'write'
      const leadInstructions = (
        settings.lead.instructions ??
        existing?.leadInstructions ??
        ''
      ).trim()
      const leadPins = pinnedSkillsJson(settings.lead.pinnedSkills, existing?.pinnedSkillsJson)
      const permissionMode = settings.permissionMode ?? existing?.permissionMode ?? null
      const values: DefaultSessionSettingsValues = {
        id: DEFAULT_SESSION_SETTINGS_ID,
        leadAgentId: settings.lead.agentId,
        leadModel: settings.lead.model,
        leadEffort: settings.lead.effort,
        leadSpeed: settings.lead.speed ?? 'native',
        leadCapability,
        leadInstructions,
        pinnedSkillsJson: leadPins,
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
            leadInstructions: values.leadInstructions,
            pinnedSkillsJson: values.pinnedSkillsJson,
            permissionMode: values.permissionMode,
            runningMessagePolicy: values.runningMessagePolicy,
            updatedAt: values.updatedAt,
          },
        })
        .returning()
        .get()
      if (!saved) throw new Error('Default Session Settings were not saved.')

      const existingRoles = new Map(
        transaction
          .select({
            id: defaultRoles.id,
            createdAt: defaultRoles.createdAt,
            pinnedSkillsJson: defaultRoles.pinnedSkillsJson,
          })
          .from(defaultRoles)
          .all()
          .map((entry) => [entry.id, entry]),
      )

      // Hard-delete custom templates (no runtime bindings) to avoid transient slug swap conflicts;
      // the built-in @advisor row is strictly updated in place per its DELETE trigger.
      transaction.delete(defaultRoles).where(eq(defaultRoles.isBuiltin, false)).run()

      for (const [index, role] of settings.roles.entries()) {
        const previous = existingRoles.get(role.id)
        const createdAt = previous?.createdAt ?? updatedAt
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
          pinnedSkillsJson: pinnedSkillsJson(role.pinnedSkills, previous?.pinnedSkillsJson),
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
                pinnedSkillsJson: rowValues.pinnedSkillsJson,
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

      return toDefaultSessionSettingsState(saved, savedRoles)
    })
  }
}
