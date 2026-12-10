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
import { verifyGitWorktreeRoot } from '../workspace-changes/git-checkpoint-store'
import { workspaceGit } from '../workspace-changes/workspace-git'

const MAX_GIT_ANCESTOR_DEPTH = 128
const PROJECT_KIND_DETECT_TIMEOUT_MS = 2_000
const MAX_RECONCILE_PROJECTS = 64
const RECONCILE_DEADLINE_MS = 2_000
const PER_PROJECT_RECONCILE_MS = 500

class ProjectDirectoryError extends Error {}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(signal.reason ?? new Error('Operation aborted.'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? new Error('Operation aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
        return undefined
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
        return undefined
      },
    )
  })
}

async function findNearestGitMarker(
  directoryPath: string,
  signal?: AbortSignal,
): Promise<'found' | 'none' | 'unavailable'> {
  let ancestor = directoryPath
  for (let depth = 0; depth < MAX_GIT_ANCESTOR_DEPTH; depth += 1) {
    signal?.throwIfAborted()
    try {
      // oxlint-disable-next-line no-await-in-loop -- Inspect one nearest ancestor at a time; do not enumerate project files.
      await stat(join(ancestor, '.git'))
      return 'found'
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        return 'unavailable'
      }
    }
    const parent = dirname(ancestor)
    if (parent === ancestor) return 'none'
    ancestor = parent
    if (depth === MAX_GIT_ANCESTOR_DEPTH - 1) return 'unavailable'
  }
  return 'none'
}

export class ProjectCatalog {
  private contextRead:
    | {
        key: string
        controller: AbortController
        promise: Promise<RpcResult<ProjectContext>>
      }
    | undefined
  private reconcileController: AbortController | undefined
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
    this.reconcileController?.abort()
  }

  /**
   * Bounded startup calibration: upgrades persisted `'directory'` Projects that live inside a Git
   * working tree (e.g. Monorepo subdirectories added before Subtree-Scoped Git support) to `'git'`.
   * Best-effort and strictly bounded so slow or offline mounts never block utility startup.
   */
  async reconcileProjectKinds(): Promise<number> {
    if (this.disposed) return 0
    const candidates = this.repository.listDirectoryProjects(MAX_RECONCILE_PROJECTS)
    if (candidates.length === 0) return 0

    const controller = new AbortController()
    this.reconcileController = controller
    const deadline = setTimeout(() => controller.abort(), RECONCILE_DEADLINE_MS)
    let upgraded = 0
    try {
      for (const project of candidates) {
        if (this.disposed || controller.signal.aborted) break
        const itemController = new AbortController()
        const onOuterAbort = (): void => itemController.abort(controller.signal.reason)
        controller.signal.addEventListener('abort', onOuterAbort, { once: true })
        const itemTimer = setTimeout(() => itemController.abort(), PER_PROJECT_RECONCILE_MS)
        try {
          // Race against itemController.signal so hung libuv fs calls on offline SMB/NFS mounts
          // cannot stall utility startup past the bounded per-project or total startup budget.
          // oxlint-disable-next-line no-await-in-loop -- Bounded sequential startup calibration avoids saturating Git slots.
          const detected = await raceWithAbort(
            (async () => {
              const canonicalPath = await realpath(project.directoryPath)
              if (canonicalPath !== project.directoryPath) return 'directory' as const
              return await ProjectCatalog.detectProjectKind(canonicalPath, itemController.signal)
            })(),
            itemController.signal,
          )
          if (
            detected === 'git' &&
            !this.disposed &&
            !controller.signal.aborted &&
            !itemController.signal.aborted
          ) {
            if (this.repository.updateKind(project.id, 'git')) upgraded += 1
          }
        } catch {
          // Ignore unavailable/offline folders or per-item timeouts during best-effort calibration.
        } finally {
          clearTimeout(itemTimer)
          controller.signal.removeEventListener('abort', onOuterAbort)
        }
      }
    } finally {
      clearTimeout(deadline)
      if (this.reconcileController === controller) this.reconcileController = undefined
    }
    return upgraded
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
      const marker = await findNearestGitMarker(directoryPath, signal)
      if (marker === 'unavailable') git = { state: 'unavailable' }
      signal.throwIfAborted()
      if (marker === 'found') {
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

  private static async detectProjectKind(
    directoryPath: string,
    parentSignal?: AbortSignal,
  ): Promise<ProjectKind> {
    const marker = await findNearestGitMarker(directoryPath, parentSignal)
    if (marker !== 'found') return 'directory'

    const controller = new AbortController()
    const onParentAbort = (): void => controller.abort(parentSignal?.reason)
    if (parentSignal?.aborted) return 'directory'
    parentSignal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), PROJECT_KIND_DETECT_TIMEOUT_MS)
    try {
      await verifyGitWorktreeRoot(directoryPath, controller.signal, { allowSubdirectory: true })
      return 'git'
    } catch {
      return 'directory'
    } finally {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', onParentAbort)
    }
  }
}
