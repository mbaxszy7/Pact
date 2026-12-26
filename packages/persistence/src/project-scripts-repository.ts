import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  MAX_PROJECT_SCRIPTS,
  projectScriptDeleteInputSchema,
  projectScriptReorderInputSchema,
  projectScriptSaveInputSchema,
  type ProjectScript,
  type ProjectScriptDeleteInput,
  type ProjectScriptDeleteResult,
  type ProjectScriptReorderInput,
  type ProjectScriptSaveInput,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { projects, projectScripts } from './schema/index.js'

type ProjectScriptRow = typeof projectScripts.$inferSelect

function toProjectScript(row: ProjectScriptRow): ProjectScript {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    command: row.command,
    icon: row.icon,
    sortOrder: row.sortOrder,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export class ProjectScriptsLimitError extends Error {
  constructor() {
    super(`A project can store at most ${MAX_PROJECT_SCRIPTS} quick scripts.`)
  }
}

export class ProjectScriptsNotFoundError extends Error {
  constructor(message = 'Project or script was not found.') {
    super(message)
  }
}

export class ProjectScriptsRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  list(projectId: string): ProjectScript[] {
    return this.database
      .select()
      .from(projectScripts)
      .where(eq(projectScripts.projectId, projectId))
      .orderBy(asc(projectScripts.sortOrder), asc(projectScripts.createdAt), asc(projectScripts.id))
      .limit(MAX_PROJECT_SCRIPTS)
      .all()
      .map(toProjectScript)
  }

  find(projectId: string, scriptId: string): ProjectScript | undefined {
    const row = this.database
      .select()
      .from(projectScripts)
      .where(and(eq(projectScripts.projectId, projectId), eq(projectScripts.id, scriptId)))
      .get()
    return row ? toProjectScript(row) : undefined
  }

  save(rawInput: ProjectScriptSaveInput): ProjectScript {
    const input = projectScriptSaveInputSchema.parse(rawInput)
    return this.database.transaction((tx) => {
      const project = tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, input.projectId), isNull(projects.archivedAt)))
        .get()
      if (!project) {
        throw new ProjectScriptsNotFoundError('Project no longer exists or is archived.')
      }
      const now = new Date().toISOString()

      if (input.id) {
        const existing = tx
          .select()
          .from(projectScripts)
          .where(
            and(eq(projectScripts.id, input.id), eq(projectScripts.projectId, input.projectId)),
          )
          .get()
        if (!existing) {
          throw new ProjectScriptsNotFoundError('Quick script was not found in this project.')
        }
        const updated = tx
          .update(projectScripts)
          .set({
            name: input.name,
            command: input.command,
            icon: input.icon,
            ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
            updatedAt: now,
          })
          .where(
            and(eq(projectScripts.id, input.id), eq(projectScripts.projectId, input.projectId)),
          )
          .returning()
          .get()
        if (!updated) throw new ProjectScriptsNotFoundError('Quick script could not be updated.')
        return toProjectScript(updated)
      }

      const existingStats = tx
        .select({
          count: sql<number>`count(*)`,
          maxOrder: sql<number | null>`max(${projectScripts.sortOrder})`,
        })
        .from(projectScripts)
        .where(eq(projectScripts.projectId, input.projectId))
        .get()
      const currentCount = existingStats?.count ?? 0
      if (currentCount >= MAX_PROJECT_SCRIPTS) {
        throw new ProjectScriptsLimitError()
      }
      const sortOrder = input.sortOrder ?? (existingStats?.maxOrder ?? -1) + 1
      const inserted = tx
        .insert(projectScripts)
        .values({
          id: randomUUID(),
          projectId: input.projectId,
          name: input.name,
          command: input.command,
          icon: input.icon,
          sortOrder,
          lastUsedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get()
      if (!inserted) throw new Error('Quick script could not be created.')
      return toProjectScript(inserted)
    })
  }

  delete(rawInput: ProjectScriptDeleteInput): ProjectScriptDeleteResult {
    const input = projectScriptDeleteInputSchema.parse(rawInput)
    return this.database.transaction((tx) => {
      const removed = tx
        .delete(projectScripts)
        .where(
          and(eq(projectScripts.projectId, input.projectId), eq(projectScripts.id, input.scriptId)),
        )
        .run()
      const scripts = tx
        .select()
        .from(projectScripts)
        .where(eq(projectScripts.projectId, input.projectId))
        .orderBy(
          asc(projectScripts.sortOrder),
          asc(projectScripts.createdAt),
          asc(projectScripts.id),
        )
        .limit(MAX_PROJECT_SCRIPTS)
        .all()
        .map(toProjectScript)
      return {
        deleted: removed.changes > 0,
        scripts,
      }
    })
  }

  reorder(rawInput: ProjectScriptReorderInput): ProjectScript[] {
    const input = projectScriptReorderInputSchema.parse(rawInput)
    return this.database.transaction((tx) => {
      const existing = tx
        .select()
        .from(projectScripts)
        .where(eq(projectScripts.projectId, input.projectId))
        .orderBy(
          asc(projectScripts.sortOrder),
          asc(projectScripts.createdAt),
          asc(projectScripts.id),
        )
        .limit(MAX_PROJECT_SCRIPTS)
        .all()
      const existingById = new Map(existing.map((row) => [row.id, row]))
      const ordered: string[] = []
      const seen = new Set<string>()
      for (const id of input.orderedIds) {
        if (existingById.has(id) && !seen.has(id)) {
          ordered.push(id)
          seen.add(id)
        }
      }
      for (const row of existing) {
        if (!seen.has(row.id)) ordered.push(row.id)
      }
      const now = new Date().toISOString()
      for (const [index, id] of ordered.entries()) {
        tx.update(projectScripts)
          .set({ sortOrder: index, updatedAt: now })
          .where(and(eq(projectScripts.projectId, input.projectId), eq(projectScripts.id, id)))
          .run()
      }
      return tx
        .select()
        .from(projectScripts)
        .where(eq(projectScripts.projectId, input.projectId))
        .orderBy(
          asc(projectScripts.sortOrder),
          asc(projectScripts.createdAt),
          asc(projectScripts.id),
        )
        .limit(MAX_PROJECT_SCRIPTS)
        .all()
        .map(toProjectScript)
    })
  }

  touchLastUsed(
    projectId: string,
    scriptId: string,
    atIso = new Date().toISOString(),
  ): ProjectScript | undefined {
    const updated = this.database
      .update(projectScripts)
      .set({ lastUsedAt: atIso })
      .where(and(eq(projectScripts.projectId, projectId), eq(projectScripts.id, scriptId)))
      .returning()
      .get()
    return updated ? toProjectScript(updated) : undefined
  }
}
