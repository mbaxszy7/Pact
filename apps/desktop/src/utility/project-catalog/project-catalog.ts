import { randomUUID } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'

import type {
  ExternalEditorTargetRootInput,
  ExternalEditorTargetRootResult,
  Project,
  ProjectArchiveInput,
  ProjectCatalogState,
  ProjectDirectoryAddInput,
  ProjectKind,
  ProjectNameChange,
  ProjectContext,
  ProjectContextInput,
  RpcResult,
} from '@pact/contracts'

import {
  externalEditorTargetRootInputSchema,
  externalEditorTargetRootResultSchema,
  projectContextSchema,
  projectNameChangeSchema,
} from '@pact/contracts'
import {
  ProjectCatalogRepository,
  type SessionRepository,
  type SessionWorktreeRepository,
} from '@pact/persistence'

import {
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { workspaceGit } from '../workspace-changes/workspace-git'

class ProjectDirectoryError extends Error {}

export class ProjectCatalog {
  private contextRead:
    | {
        key: string
        controller: AbortController
        promise: Promise<RpcResult<ProjectContext>>
      }
    | undefined
  private disposed = false

  constructor(
    private readonly repository: ProjectCatalogRepository,
    private readonly sessions?: SessionRepository,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    private readonly worktrees?: SessionWorktreeRepository,
  ) {}

  async resolveExternalEditorRoot(
    rawInput: ExternalEditorTargetRootInput,
  ): Promise<RpcResult<ExternalEditorTargetRootResult>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project catalog is shutting down.' },
      }
    }
    const parsed = externalEditorTargetRootInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Choose a valid workspace target.' },
      }
    }
    const { projectId, sessionId, worktreeId } = parsed.data
    const project = this.repository.find(projectId)
    if (!project || project.archivedAt) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This project is no longer available.' },
      }
    }

    let sessionDirectory: string | undefined
    let sessionWorktreeId: string | null = null
    if (sessionId) {
      if (!this.sessions) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Session catalog is unavailable.' },
        }
      }
      const session = this.sessions.find(sessionId)
      if (
        !session ||
        session.projectId !== project.id ||
        session.archivedAt ||
        session.status === 'archived'
      ) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'This session is unavailable or does not belong to the requested project.',
          },
        }
      }
      if (session.parentSessionId) {
        const parent = this.sessions.find(session.parentSessionId)
        if (
          !parent ||
          parent.projectId !== project.id ||
          parent.archivedAt ||
          parent.status === 'archived'
        ) {
          return {
            ok: false,
            error: {
              code: 'VALIDATION',
              message: 'The parent session is unavailable for this project.',
            },
          }
        }
      }
      if (this.worktrees) {
        const boundWorktree = this.worktrees.findForSession(session.id, { includeRemoved: true })
        if (boundWorktree) {
          if (
            boundWorktree.projectId !== project.id ||
            boundWorktree.removedAt !== null ||
            (boundWorktree.status !== 'active' && boundWorktree.status !== 'preserved')
          ) {
            return {
              ok: false,
              error: {
                code: 'VALIDATION',
                message: 'The worktree for this session is no longer available.',
              },
            }
          }
          sessionWorktreeId = boundWorktree.id
          sessionDirectory = boundWorktree.canonicalPath
        } else {
          sessionWorktreeId = null
          sessionDirectory = project.directoryPath
        }
      } else {
        const resolved = this.resolveSessionWorkspaceRoot(session, project)
        sessionWorktreeId = resolved.worktreeId
        sessionDirectory = resolved.effectiveCwd
      }
    }

    let targetDirectory = sessionDirectory ?? project.directoryPath
    let resolvedWorktreeId: string | null = sessionId ? sessionWorktreeId : null

    if (worktreeId) {
      if (!this.worktrees) {
        return {
          ok: false,
          error: { code: 'RUNTIME_UNAVAILABLE', message: 'Worktree catalog is unavailable.' },
        }
      }
      const worktree = this.worktrees.findById(worktreeId)
      if (
        !worktree ||
        worktree.projectId !== project.id ||
        worktree.removedAt !== null ||
        (worktree.status !== 'active' && worktree.status !== 'preserved')
      ) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'This worktree is unavailable or does not belong to the requested project.',
          },
        }
      }
      if (sessionId && sessionWorktreeId !== worktree.id) {
        return {
          ok: false,
          error: {
            code: 'VALIDATION',
            message: 'The requested session is not bound to the specified worktree.',
          },
        }
      }
      targetDirectory = worktree.canonicalPath
      resolvedWorktreeId = worktree.id
    }

    try {
      const canonical = await realpath(targetDirectory)
      const info = await lstat(canonical)
      if (canonical !== targetDirectory || !info.isDirectory() || info.isSymbolicLink()) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'The workspace directory is unavailable.' },
        }
      }
      return {
        ok: true,
        value: externalEditorTargetRootResultSchema.parse({
          projectId: project.id,
          projectDirectoryPath: project.directoryPath,
          directoryPath: canonical,
          worktreeId: resolvedWorktreeId,
        }),
      }
    } catch {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'The workspace directory is unavailable.' },
      }
    }
  }

  readContext(input: ProjectContextInput): Promise<RpcResult<ProjectContext>> {
    const key = `${input.projectId}:${input.sessionId ?? ''}`
    if (this.disposed || (this.contextRead && this.contextRead.key !== key))
      return Promise.resolve({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Project context is busy. Try again.' },
      })
    if (this.contextRead) return this.contextRead.promise
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(), 2_000)
    const promise = this.inspectContext(
      input.projectId,
      input.sessionId,
      controller.signal,
    ).finally(() => {
      clearTimeout(deadline)
      this.contextRead = undefined
    })
    this.contextRead = { key, controller, promise }
    return promise
  }

  dispose(): void {
    this.disposed = true
    this.contextRead?.controller.abort()
  }

  private async inspectContext(
    projectId: string,
    sessionId: string | undefined,
    signal: AbortSignal,
  ): Promise<RpcResult<ProjectContext>> {
    try {
      const project = this.repository.find(projectId)
      if (!project || project.archivedAt)
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This project is no longer available.' },
        }
      let targetDirectory = project.directoryPath
      if (sessionId && this.sessions) {
        const session = this.sessions.find(sessionId)
        if (session && session.projectId === project.id) {
          const resolved = this.resolveSessionWorkspaceRoot(session, project)
          targetDirectory = resolved.effectiveCwd
        }
      }
      const directoryPath = await realpath(targetDirectory)
      if (directoryPath !== targetDirectory || !(await stat(directoryPath)).isDirectory())
        throw new Error('Project directory changed.')
      signal.throwIfAborted()
      let git: ProjectContext['git'] = { state: 'none' }
      // Branch metadata follows the containing repository, while the registered
      // Project remains the exact user-selected directory with its original kind.
      let ancestor = directoryPath
      let repositoryFound = false
      for (let depth = 0; depth < 128; depth += 1) {
        signal.throwIfAborted()
        try {
          // oxlint-disable-next-line no-await-in-loop -- Inspect one nearest ancestor at a time; do not enumerate project files.
          await stat(join(ancestor, '.git'))
          repositoryFound = true
          break
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
            git = { state: 'unavailable' }
            break
          }
        }
        const parent = dirname(ancestor)
        if (parent === ancestor) break
        ancestor = parent
        if (depth === 127) git = { state: 'unavailable' }
      }
      signal.throwIfAborted()
      if (repositoryFound) {
        try {
          const branch = await workspaceGit(
            ['symbolic-ref', '--quiet', '--short', 'HEAD'],
            directoryPath,
            signal,
          )
          if (branch.code === 0)
            git = { state: 'branch', name: branch.output.replace(/\r?\n$/u, '') }
          else if (branch.code === 1) {
            const head = await workspaceGit(
              ['rev-parse', '--verify', '--short=8', 'HEAD'],
              directoryPath,
              signal,
            )
            git =
              head.code === 0
                ? { state: 'detached', commit: head.output.trim() }
                : { state: 'unavailable' }
          } else git = { state: 'unavailable' }
        } catch {
          git = { state: 'unavailable' }
        }
      }
      // Validate complete identifiers; never turn a truncated/invalid Git result into a name.
      const value = projectContextSchema.safeParse({
        projectId,
        directoryPath,
        folderName: basename(directoryPath),
        git,
      })
      if (!value.success) {
        return {
          ok: true,
          value: projectContextSchema.parse({
            projectId,
            directoryPath,
            folderName: basename(directoryPath),
            git: { state: 'unavailable' },
          }),
        }
      }
      return { ok: true, value: value.data }
    } catch {
      return {
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Couldn’t read the project folder. Check that it is still available.',
        },
      }
    }
  }

  load(): RpcResult<ProjectCatalogState> {
    try {
      return { ok: true, value: this.repository.read() }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Projects could not be loaded.' },
      }
    }
  }

  async add(input: ProjectDirectoryAddInput): Promise<RpcResult<ProjectCatalogState>> {
    try {
      const project = await this.inspectProjectDirectory(input.directoryPath)
      return { ok: true, value: this.repository.add(project) }
    } catch (error) {
      if (error instanceof ProjectDirectoryError) {
        return { ok: false, error: { code: 'VALIDATION', message: error.message } }
      }
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The project could not be added.' },
      }
    }
  }

  archive(input: ProjectArchiveInput): RpcResult<ProjectCatalogState> {
    try {
      return { ok: true, value: this.repository.archive(input.projectId, input.operationId) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The Project could not be archived.' },
      }
    }
  }

  restore(input: ProjectArchiveInput): RpcResult<ProjectCatalogState> {
    try {
      return { ok: true, value: this.repository.restore(input.projectId) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'The Project could not be restored.' },
      }
    }
  }

  rename(input: ProjectNameChange): RpcResult<ProjectNameChange> {
    const parsed = projectNameChangeSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: 'Use a single-line Project name of 1–120 characters.',
        },
      }
    }
    try {
      return { ok: true, value: this.repository.rename(parsed.data) }
    } catch {
      return {
        ok: false,
        error: { code: 'INTERNAL', message: 'Couldn’t rename the Project. Try again.' },
      }
    }
  }

  private async inspectProjectDirectory(directoryPath: string): Promise<Project> {
    if (!isAbsolute(directoryPath)) {
      throw new ProjectDirectoryError('Choose a local project folder.')
    }

    let canonicalPath: string
    try {
      canonicalPath = await realpath(directoryPath)
      const metadata = await stat(canonicalPath)
      if (!metadata.isDirectory()) throw new ProjectDirectoryError('Choose a project folder.')
    } catch (error) {
      if (error instanceof ProjectDirectoryError) throw error
      throw new ProjectDirectoryError('The selected project folder is no longer available.')
    }

    const name = basename(canonicalPath)
    if (!name) throw new ProjectDirectoryError('The filesystem root cannot be added as a project.')

    return {
      id: randomUUID(),
      name,
      directoryPath: canonicalPath,
      kind: await ProjectCatalog.detectProjectKind(canonicalPath),
      createdAt: new Date().toISOString(),
    }
  }

  private static async detectProjectKind(directoryPath: string): Promise<ProjectKind> {
    try {
      await stat(join(directoryPath, '.git'))
      return 'git'
    } catch {
      return 'directory'
    }
  }
}
