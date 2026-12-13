import { and, asc, eq, sql } from 'drizzle-orm'

import type { Project, ProjectCatalogState, ProjectNameChange } from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { liveProjects } from './live-predicates.js'
import { updateProjectNativeVisibility } from './native-presence-metadata.js'
import { projectSessionDefaults, projects } from './schema/index.js'
import { assertArchiveCommit, workspaceArchiveBlocked } from './workspace-archive-repository.js'

const hasCustomSessionDefaultsExpr = sql<number>`EXISTS (
  SELECT 1 FROM ${projectSessionDefaults} d WHERE d.project_id = ${projects.id}
)`

export class ProjectCatalogRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  read(): ProjectCatalogState {
    return {
      projects: this.database
        .select({
          project: projects,
          hasCustomSessionDefaults: hasCustomSessionDefaultsExpr,
        })
        .from(projects)
        .where(liveProjects())
        .orderBy(asc(projects.createdAt))
        .all()
        .map((row) =>
          ProjectCatalogRepository.toProject(row.project, Boolean(row.hasCustomSessionDefaults)),
        ),
    }
  }

  find(projectId: string): Project | undefined {
    const row = this.database
      .select({
        project: projects,
        hasCustomSessionDefaults: hasCustomSessionDefaultsExpr,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()
    return row
      ? ProjectCatalogRepository.toProject(row.project, Boolean(row.hasCustomSessionDefaults))
      : undefined
  }

  add(project: Project): ProjectCatalogState {
    return this.database.transaction(() => {
      const existing = this.database
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.directoryPath, project.directoryPath))
        .get()
      if (existing && workspaceArchiveBlocked(this.database, existing.id))
        throw new Error('This Project archive is still settling.')
      this.database
        .insert(projects)
        .values({ ...project, archivedAt: null })
        .onConflictDoUpdate({
          target: projects.directoryPath,
          set: { kind: project.kind, archivedAt: null },
        })
        .run()
      updateProjectNativeVisibility(this.database, existing?.id ?? project.id)
      return this.read()
    })
  }

  archive(projectId: string, operationId?: string): ProjectCatalogState {
    return this.database.transaction(() => {
      assertArchiveCommit(this.database, { kind: 'project', projectId }, operationId, {
        destructive: false,
      })
      const archivedAt = new Date().toISOString()
      const result = this.database
        .update(projects)
        .set({ archivedAt })
        .where(eq(projects.id, projectId))
        .run()
      if (result.changes === 0) throw new Error('Project does not exist.')
      updateProjectNativeVisibility(this.database, projectId)
      return this.read()
    })
  }

  rename(input: ProjectNameChange): ProjectNameChange {
    const change = this.database
      .update(projects)
      .set({ name: input.name })
      .where(and(eq(projects.id, input.projectId), liveProjects()))
      .returning({ projectId: projects.id, name: projects.name })
      .get()
    if (!change) throw new Error('Active Project does not exist.')
    return change
  }

  updateKind(projectId: string, kind: Project['kind']): boolean {
    const result = this.database
      .update(projects)
      .set({ kind })
      .where(and(eq(projects.id, projectId), liveProjects()))
      .run()
    return result.changes > 0
  }

  listDirectoryProjects(limit = 64): Array<{ id: string; directoryPath: string }> {
    return this.database
      .select({ id: projects.id, directoryPath: projects.directoryPath })
      .from(projects)
      .where(and(liveProjects(), eq(projects.kind, 'directory')))
      .orderBy(asc(projects.createdAt))
      .limit(limit)
      .all()
  }

  restore(projectId: string): ProjectCatalogState {
    return this.database.transaction(() => {
      if (workspaceArchiveBlocked(this.database, projectId))
        throw new Error(
          'This Project archive is still settling. Check its result before restoring.',
        )
      const result = this.database
        .update(projects)
        .set({ archivedAt: null })
        .where(eq(projects.id, projectId))
        .run()
      if (result.changes === 0) throw new Error('Project does not exist.')
      updateProjectNativeVisibility(this.database, projectId)
      return this.read()
    })
  }

  private static toProject(
    row: typeof projects.$inferSelect,
    hasCustomSessionDefaults = false,
  ): Project {
    const project: Project = {
      id: row.id,
      name: row.name,
      directoryPath: row.directoryPath,
      kind: row.kind,
      createdAt: row.createdAt,
    }
    if (row.archivedAt) project.archivedAt = row.archivedAt
    if (hasCustomSessionDefaults) project.hasCustomSessionDefaults = true
    return project
  }
}
