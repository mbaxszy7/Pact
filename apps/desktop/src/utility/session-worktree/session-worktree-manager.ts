import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import {
  PROJECT_BRANCH_LIST_LIMIT,
  SESSION_WORKTREE_BRANCH_LIMIT,
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  type AppError,
  type ProjectWorktreeListItem,
  type ProjectWorktreeOverview,
  type RpcResult,
  type SessionWorktreeBindInput,
  type SessionWorktreeMutationResult,
  type SessionWorktreeRecreateInput,
  type WorkspaceArchiveScope,
  type WorkspaceArchiveWorktreeInfo,
} from '@pact/contracts'
import {
  SessionWorktreeConflictError,
  type ProjectCatalogRepository,
  type SessionRepository,
  type SessionWorktreeRecord,
  type SessionWorktreeRepository,
} from '@pact/persistence'

import {
  canonicalizePathSync,
  pathsOverlap,
  type ResolvedSessionWorkspace,
  type SessionWorkspaceProjectRef,
  type SessionWorkspaceSessionRef,
} from '../session-workspace/session-workspace-root'
import {
  verifyGitWorktreeRoot,
  type VerifiedGitRoot,
} from '../workspace-changes/git-checkpoint-store'
import { GitLockPool } from '../workspace-changes/git-lock-pool'
import {
  isPathInsideRoot,
  readRepoDriverDisableArgs,
  workspaceGitBuffer,
} from '../workspace-changes/workspace-git'
import { copyGitignoredEnvFiles } from './env-copy'

const ARCHIVE_INSPECT_TIMEOUT_MS = 2_000
const LIST_OVERVIEW_TIMEOUT_MS = 5_000

export class SessionWorktreeError extends Error {
  constructor(
    readonly code: AppError['code'],
    message: string,
  ) {
    super(message)
    this.name = 'SessionWorktreeError'
  }
}

export interface PreparedNewWorktree {
  readonly worktreeId: string
  readonly canonicalPath: string
  readonly branchName: string
  readonly baseRef: string
  readonly baseCommitOid: string
  readonly copiedEnvFiles: string[]
  readonly skippedEnvSymlinks: string[]
  readonly rollback: () => Promise<void>
}

export interface SessionWorktreeManagerOptions {
  readonly projects: ProjectCatalogRepository
  readonly sessions: SessionRepository
  readonly worktrees: SessionWorktreeRepository
  readonly storageRoot: string
  readonly lockPool: GitLockPool
  readonly assertSessionIdleForWorkspaceSwitch?: (sessionId: string) => void
  readonly hasActiveWorkInWorktree?: (worktreeId: string, canonicalPath: string) => boolean
  readonly onWorktreeStatusChanged?: (rootSessionId: string) => void
  readonly onSessionWorkspaceSwitched?: (sessionId: string, previousWorktreePath?: string) => void
}

function slugifySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return cleaned || fallback
}

function defaultBranchName(worktreeId: string): string {
  const now = new Date()
  const stamp = [
    now.getUTCFullYear().toString(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('')
  return `pact/wt-${stamp}-${worktreeId.slice(0, 6)}`
}

function parsePorcelainV1ZCount(stdout: Buffer): number {
  if (stdout.length === 0) return 0
  const tokens = stdout.toString('utf8').split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry) continue
    count += 1
    // Porcelain v1 -z emits an extra source-path NUL token for renames and copies.
    const x = entry[0]
    const y = entry[1]
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
    }
  }
  return count
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

async function pathExistsAsDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory()
  } catch {
    return false
  }
}

async function pathMissing(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return false
  } catch (error) {
    return isEnoent(error)
  }
}

/**
 * Sole Utility-process owner for Phase 1 Optional Git Worktree Isolation.
 * Owns managed checkout paths under `<storageRoot>/worktrees`, shares `GitLockPool` with
 * `WorkspaceChanges`, runs two-phase `--no-checkout --lock` + `reset --hard`, copies gitignored
 * root `.env*` regular files synchronously, and handles archive inspection/removal/recovery.
 */
interface ActiveExternalWorktreeOp {
  readonly rootSessionId: string
  readonly projectId: string
  readonly worktreeId: string
  readonly roots: readonly string[]
}

export class SessionWorktreeManager {
  private managedRoot: string | undefined
  private readonly inflightControllers = new Set<AbortController>()
  private readonly switchingSessions = new Set<string>()
  private readonly activeWorktreeOps = new Set<string>()
  private readonly activeExternalOps = new Map<symbol, ActiveExternalWorktreeOp>()
  private disposed = false

  constructor(private readonly options: SessionWorktreeManagerOptions) {}

  /**
   * Registers an active external write operation (e.g. `WorktreeDeliveryService` commit/merge/undo)
   * with its session, project, worktree, and canonical affected roots so Archive (Keep/Remove/Project),
   * Native Quit, WorkspaceChanges, and overlapping Agent Runs stay symmetrically mutually exclusive.
   */
  beginExternalOperation(input: {
    rootSessionId: string
    projectId: string
    worktreeId: string
    affectedRoots: readonly string[]
  }): { token: symbol; release: () => void } {
    const token = Symbol('worktree-delivery-op')
    const normalizedRoots = [
      ...new Set(
        input.affectedRoots
          .filter((root) => root.length > 0)
          .map((root) => canonicalizePathSync(root)),
      ),
    ]
    this.activeExternalOps.set(token, {
      rootSessionId: input.rootSessionId,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      roots: normalizedRoots,
    })
    let released = false
    return {
      token,
      release: () => {
        if (released) return
        released = true
        this.activeExternalOps.delete(token)
      },
    }
  }

  hasActiveOperationOverlappingRoot(canonicalRoot: string, excludeToken?: symbol): boolean {
    const target = canonicalizePathSync(canonicalRoot)
    for (const [token, op] of this.activeExternalOps) {
      if (excludeToken && token === excludeToken) continue
      if (op.roots.some((root) => pathsOverlap(root, target))) return true
    }
    return false
  }

  isSessionWorkspaceBusy(sessionId: string, excludeToken?: symbol): boolean {
    if (this.switchingSessions.has(sessionId)) return true
    const session = this.options.sessions.find(sessionId)
    const rootSessionId = session?.parentSessionId ?? sessionId
    if (this.switchingSessions.has(rootSessionId)) return true
    const worktree = this.options.worktrees.findForSession(rootSessionId, { includeRemoved: true })
    if (worktree) {
      if (this.isWorktreeBusy(worktree.id, excludeToken)) return true
      if (this.hasActiveOperationOverlappingRoot(worktree.canonicalPath, excludeToken)) return true
    }
    if (session) {
      const project = this.options.projects.find(session.projectId)
      if (
        project &&
        !worktree &&
        this.hasActiveOperationOverlappingRoot(project.directoryPath, excludeToken)
      ) {
        return true
      }
    }
    return false
  }

  isWorktreeBusy(worktreeId: string, excludeToken?: symbol): boolean {
    if (this.activeWorktreeOps.has(worktreeId)) return true
    for (const [token, op] of this.activeExternalOps) {
      if (excludeToken && token === excludeToken) continue
      if (op.worktreeId === worktreeId) return true
    }
    return false
  }

  /** Checks only internal manager lifecycle operations (switch/recreate/remove), excluding external delivery ops. */
  hasInternalWorktreeBusy(sessionId: string, worktreeId: string): boolean {
    return this.switchingSessions.has(sessionId) || this.activeWorktreeOps.has(worktreeId)
  }

  /**
   * Returns true if any worktree lifecycle or delivery write operation is active within the
   * archive scope (Session or Project), directly matching active operations by projectId and
   * overlapping canonical root so UI list pagination never blinds Project archiving.
   */
  isArchiveScopeBusy(scope: WorkspaceArchiveScope): boolean {
    if (scope.kind === 'session') {
      return this.isSessionWorkspaceBusy(scope.sessionId)
    }
    for (const sessionId of this.switchingSessions) {
      if (this.options.sessions.find(sessionId)?.projectId === scope.projectId) return true
    }
    for (const worktreeId of this.activeWorktreeOps) {
      if (this.options.worktrees.findById(worktreeId)?.projectId === scope.projectId) return true
    }
    const project = this.options.projects.find(scope.projectId)
    const projectCanonical = project ? canonicalizePathSync(project.directoryPath) : undefined
    for (const op of this.activeExternalOps.values()) {
      if (op.projectId === scope.projectId) return true
      if (projectCanonical && op.roots.some((root) => pathsOverlap(root, projectCanonical))) {
        return true
      }
    }
    return false
  }

  /** Lists active root Session IDs currently executing worktree lifecycle or delivery mutations. */
  busySessionIds(): string[] {
    const ids = new Set<string>(this.switchingSessions)
    for (const worktreeId of this.activeWorktreeOps) {
      const owner = this.options.worktrees.findActiveOwnerSession(worktreeId)
      if (owner) ids.add(owner.sessionId)
    }
    for (const op of this.activeExternalOps.values()) {
      ids.add(op.rootSessionId)
    }
    return [...ids]
  }

  listWorktreePathsForProject(projectId: string): string[] {
    return this.options.worktrees.listForProject(projectId).map((item) => item.canonicalPath)
  }

  /**
   * Called by `ArchiveAndQuitCoordinator` when `removeWorktreeForArchive` already deleted the
   * checkout directory on disk, but the subsequent SQLite archive commit threw/aborted.
   * Ensures an unarchived session's worktree is never left in `'removing'` or `'removed'`.
   */
  reconcileFailedArchiveRemoval(worktreeId: string): void {
    const record = this.options.worktrees.findById(worktreeId)
    if (!record || record.status !== 'removing') return
    const owner = this.options.worktrees.findActiveOwnerSession(record.id)
    if (owner) {
      this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
      this.options.onWorktreeStatusChanged?.(owner.sessionId)
    }
  }

  async initialize(): Promise<void> {
    if (this.disposed) return
    await this.ensureManagedRoot()
    const candidates = this.options.worktrees.listReconcileCandidates()
    for (const record of candidates) {
      if (this.disposed) return
      // oxlint-disable-next-line no-await-in-loop -- Bounded startup reconciliation; serialized to respect Git child budgets.
      await this.reconcileRecord(record).catch(() => undefined)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const controller of this.inflightControllers) {
      controller.abort(new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.'))
    }
    this.inflightControllers.clear()
  }

  /**
   * Synchronous resolver plugged into Phase 0's `SessionWorkspaceRootResolver` seam across
   * `WorkspaceChanges`, `ProjectFileReader`, `SessionWorkspace`, `Conversation`, and `TerminalManager`.
   */
  resolveSessionWorkspaceRoot(
    session: SessionWorkspaceSessionRef,
    project: SessionWorkspaceProjectRef,
  ): ResolvedSessionWorkspace {
    // Include 'removed' records so an unarchived session with a bound worktree NEVER silently
    // falls back to the Project's main directory; downstream checks fail closed instead.
    const worktree = this.options.worktrees.findForSession(session.id, { includeRemoved: true })
    if (worktree && worktree.projectId === project.id) {
      return {
        projectId: project.id,
        projectRoot: project.directoryPath,
        effectiveCwd: worktree.canonicalPath,
        worktreeId: worktree.id,
        worktreeBranch: worktree.branchName,
        isIsolatedWorktree: true,
      }
    }
    return {
      projectId: project.id,
      projectRoot: project.directoryPath,
      effectiveCwd: project.directoryPath,
      worktreeId: null,
      worktreeBranch: null,
      isIsolatedWorktree: false,
    }
  }

  /**
   * Synchronous admission check for a session's isolated worktree before reserving execution slots.
   * Does not yield a microtask so callers preserve synchronous admission invariants.
   */
  assertSessionWorkspaceAdmissibleSync(sessionId: string): SessionWorktreeRecord | undefined {
    if (this.isSessionWorkspaceBusy(sessionId)) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'Wait for the Session workspace update to finish before starting new work.',
      )
    }
    const worktree = this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
    if (!worktree) return undefined
    if (worktree.status === 'creating') {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'This Session’s worktree is still being prepared. Try again in a moment.',
      )
    }
    if (worktree.status === 'missing') {
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'This Session’s worktree directory is missing on disk. Recreate the worktree or archive this Session.',
      )
    }
    if (worktree.status === 'removing' || worktree.status === 'removed') {
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'This Session’s worktree is being removed or is no longer available on disk. Recreate the worktree or archive this Session.',
      )
    }
    return worktree
  }

  /**
   * Verifies that a session's isolated worktree directory still exists on disk before admitting a
   * native Run or opening a Terminal. If absent, transitions DB status to `'missing'` fail-closed.
   */
  async assertSessionWorkspacePresent(sessionId: string): Promise<void> {
    const worktree = this.assertSessionWorkspaceAdmissibleSync(sessionId)
    if (!worktree) return
    if (await pathMissing(worktree.canonicalPath)) {
      this.options.worktrees.updateStatus(worktree.id, 'missing', { bumpCatalog: true })
      const owner = this.options.worktrees.findActiveOwnerSession(worktree.id)
      const session = this.options.sessions.find(sessionId)
      const rootSessionId = owner?.sessionId ?? session?.parentSessionId ?? sessionId
      this.options.onWorktreeStatusChanged?.(rootSessionId)
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'This Session’s worktree directory is missing on disk. Recreate the worktree or archive this Session.',
      )
    }
  }

  async listProjectWorktrees(projectId: string): Promise<RpcResult<ProjectWorktreeOverview>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      }
    }
    const project = this.options.projects.find(projectId)
    if (!project || project.archivedAt) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Project is no longer available.' },
      }
    }
    return await this.runWithDeadline<ProjectWorktreeOverview>(
      LIST_OVERVIEW_TIMEOUT_MS,
      async (signal) => {
        let verifiedRoot: VerifiedGitRoot
        try {
          verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal)
        } catch {
          return {
            ok: true as const,
            value: {
              projectId,
              isGitRepo: false,
              currentBranch: null,
              detachedCommit: null,
              branches: [],
              worktrees: [],
            },
          }
        }

        const [headInfo, branches] = await Promise.all([
          this.readHeadInfo(verifiedRoot.topLevel, signal),
          this.listLocalBranches(verifiedRoot.topLevel, signal),
        ])

        const rows = this.options.worktrees.listForProject(projectId)
        const items: ProjectWorktreeListItem[] = []
        for (const row of rows) {
          let status = row.status
          let dirtyFileCount: number | null | undefined
          if (status === 'active' || status === 'preserved') {
            // oxlint-disable-next-line no-await-in-loop -- Bounded <= 64 worktrees; fast stat check.
            if (await pathMissing(row.canonicalPath)) {
              this.options.worktrees.updateStatus(row.id, 'missing', { bumpCatalog: true })
              status = 'missing'
            } else if (status === 'preserved') {
              // Surface dirty count for preserved reusable worktrees without blocking if slow.
              // oxlint-disable-next-line no-await-in-loop -- Bounded preserved worktrees inspected sequentially under 5-child budget.
              const statusSummary = await this.readQuickWorktreeDirtyCount(
                row.canonicalPath,
                signal,
              )
              dirtyFileCount = statusSummary
            }
          }
          items.push({
            id: row.id,
            projectId: row.projectId,
            branchName: row.branchName,
            baseRef: row.baseRef,
            canonicalPath: row.canonicalPath,
            status,
            activeSessionId: row.activeSessionId,
            activeSessionTitle: row.activeSessionTitle,
            ...(row.activeSessionTitlePlaceholderKind
              ? { activeSessionTitlePlaceholderKind: row.activeSessionTitlePlaceholderKind }
              : {}),
            ...(dirtyFileCount !== undefined ? { dirtyFileCount } : {}),
            updatedAt: row.updatedAt,
          })
        }

        return {
          ok: true as const,
          value: {
            projectId,
            isGitRepo: true,
            currentBranch:
              headInfo.branch && headInfo.branch.length <= SESSION_WORKTREE_BRANCH_LIMIT
                ? headInfo.branch
                : null,
            detachedCommit: headInfo.detachedCommit,
            branches,
            worktrees: items,
          },
        }
      },
    )
  }

  /**
   * Prepares a brand-new isolated worktree on disk with status `'creating'`, two-tier locks,
   * `--no-checkout --lock` + `reset --hard`, and synchronous gitignored `.env*` regular-file copy.
   * Caller MUST either commit activation in SQLite or invoke `prepared.rollback()`.
   */
  async prepareNewWorktree(
    projectId: string,
    input: { baseRef?: string | undefined; branchName?: string | undefined },
  ): Promise<PreparedNewWorktree> {
    if (this.disposed) {
      throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
    }
    const project = this.options.projects.find(projectId)
    if (!project || project.archivedAt) {
      throw new SessionWorktreeError('VALIDATION', 'This Project is no longer available.')
    }
    const managedRoot = await this.ensureManagedRoot()

    return await this.runThrowingWithDeadline(
      SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      async (signal) => {
        let verifiedRoot
        try {
          verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal)
        } catch {
          throw new SessionWorktreeError(
            'VALIDATION',
            'Isolated worktrees require a Git repository.',
          )
        }

        const { baseRef, baseCommitOid } = await this.resolveBaseCommit(
          verifiedRoot.topLevel,
          input.baseRef,
          signal,
        )

        const worktreeId = randomUUID()
        const branchName = input.branchName?.trim() || defaultBranchName(worktreeId)
        await this.validateNewBranchName(verifiedRoot.topLevel, branchName, signal)

        const projectBucket = join(
          managedRoot,
          `${slugifySegment(project.name || basename(project.directoryPath), 'project')}-${project.id.slice(0, 8)}`,
        )
        const targetPath = join(projectBucket, `wt-${worktreeId.slice(0, 8)}`)
        this.assertManagedPath(targetPath, managedRoot)

        const driverDisableArgs = await readRepoDriverDisableArgs(verifiedRoot.topLevel, signal)
        const createdAt = new Date().toISOString()

        this.options.worktrees.beginCreate({
          id: worktreeId,
          projectId,
          canonicalPath: resolve(targetPath),
          branchName,
          baseRef,
          baseCommitOid,
          createdAt,
        })

        let worktreeAdded = false
        let branchCreated = false
        let canonicalTarget = resolve(targetPath)

        const rollback = async (): Promise<void> => {
          const cleanupController = new AbortController()
          const timer = setTimeout(() => cleanupController.abort(), 10_000)
          try {
            if (worktreeAdded) {
              await this.options.lockPool.withSharedGitCommonDirLock(
                verifiedRoot.gitCommonDir,
                async () => {
                  await workspaceGitBuffer(
                    ['worktree', 'unlock', '--', canonicalTarget],
                    verifiedRoot.topLevel,
                    cleanupController.signal,
                    { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
                  ).catch(() => undefined)
                  await workspaceGitBuffer(
                    ['worktree', 'remove', '--force', '--', canonicalTarget],
                    verifiedRoot.topLevel,
                    cleanupController.signal,
                    { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                  ).catch(() => undefined)
                  if (branchCreated) {
                    await workspaceGitBuffer(
                      ['branch', '-D', '--', branchName],
                      verifiedRoot.topLevel,
                      cleanupController.signal,
                      { allowedExitCodes: [0, 1, 128], timeoutMs: 3_000 },
                    ).catch(() => undefined)
                  }
                  await workspaceGitBuffer(
                    ['worktree', 'prune'],
                    verifiedRoot.topLevel,
                    cleanupController.signal,
                    { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
                  ).catch(() => undefined)
                },
                cleanupController.signal,
              )
            }
            if (isPathInsideRoot(canonicalTarget, managedRoot)) {
              await rm(canonicalTarget, { recursive: true, force: true }).catch(() => undefined)
            }
          } catch {
            // Best-effort rollback; startup reconciliation cleans any leftover creating record.
          } finally {
            clearTimeout(timer)
            this.options.worktrees.abortUnboundCreating(worktreeId)
          }
        }

        try {
          await mkdir(projectBucket, { recursive: true, mode: 0o700 })

          // Phase A: Under shared gitCommonDir lock, add locked empty worktree without checkout.
          await this.options.lockPool.withSharedGitCommonDirLock(
            verifiedRoot.gitCommonDir,
            async () => {
              await workspaceGitBuffer(
                [
                  '-c',
                  'core.hooksPath=/dev/null',
                  ...driverDisableArgs,
                  'worktree',
                  'add',
                  '--no-checkout',
                  '--lock',
                  '--reason',
                  'pact-session-worktree',
                  '-b',
                  branchName,
                  '--',
                  targetPath,
                  baseCommitOid,
                ],
                verifiedRoot.topLevel,
                signal,
                { timeoutMs: 15_000 },
              )
              worktreeAdded = true
              branchCreated = true
            },
            signal,
          )

          canonicalTarget = await realpath(targetPath)
          this.assertManagedPath(canonicalTarget, managedRoot)

          // Phase B: Under per-checkout lock (outside gitCommonDir lock!), populate working tree + copy .env*.
          const envCopy = await this.options.lockPool.withCheckoutLock(
            canonicalTarget,
            async () => {
              await workspaceGitBuffer(
                ['-c', 'core.hooksPath=/dev/null', ...driverDisableArgs, 'reset', '--hard', 'HEAD'],
                canonicalTarget,
                signal,
                { timeoutMs: 15_000 },
              )
              return await copyGitignoredEnvFiles(verifiedRoot.topLevel, canonicalTarget, signal)
            },
            signal,
          )

          return {
            worktreeId,
            canonicalPath: canonicalTarget,
            branchName,
            baseRef,
            baseCommitOid,
            copiedEnvFiles: envCopy.copiedEnvFiles,
            skippedEnvSymlinks: envCopy.skippedEnvSymlinks,
            rollback,
          }
        } catch (error) {
          await rollback()
          throw error
        }
      },
    )
  }

  /**
   * Validates that a preserved worktree belongs to `projectId`, is reusable (1:1 exclusivity),
   * and still exists on disk before binding to a session.
   */
  async assertPreservedWorktreeReady(
    projectId: string,
    worktreeId: string,
  ): Promise<SessionWorktreeRecord> {
    const record = this.options.worktrees.findById(worktreeId)
    if (!record || record.projectId !== projectId) {
      throw new SessionWorktreeError('VALIDATION', 'This worktree does not belong to this Project.')
    }
    const owner = this.options.worktrees.findActiveOwnerSession(worktreeId)
    if (owner) {
      throw new SessionWorktreeError(
        'CONFLICT',
        `This worktree is currently in use by “${owner.title}”.`,
      )
    }
    if (record.status !== 'preserved') {
      throw new SessionWorktreeError(
        'CONFLICT',
        record.status === 'missing'
          ? 'This worktree directory is missing on disk and cannot be reused.'
          : 'This worktree is not available for reuse.',
      )
    }
    if (await pathMissing(record.canonicalPath)) {
      this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'This worktree directory is missing on disk and cannot be reused.',
      )
    }
    return record
  }

  /** Switches an empty root session (0 messages / 0 runs) between Main directory and an isolated worktree. */
  async bindSessionWorktree(
    input: SessionWorktreeBindInput,
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      }
    }
    if (this.isSessionWorkspaceBusy(input.sessionId)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'A workspace operation is already in progress for this Session.',
        },
      }
    }
    const targetWorktreeId = input.target.mode === 'reuse' ? input.target.worktreeId : undefined
    if (targetWorktreeId && this.isWorktreeBusy(targetWorktreeId)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message: 'This worktree is currently busy. Try again in a moment.',
        },
      }
    }
    this.switchingSessions.add(input.sessionId)
    if (targetWorktreeId) this.activeWorktreeOps.add(targetWorktreeId)
    try {
      const session = this.options.sessions.find(input.sessionId)
      if (!session || session.status === 'archived') {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This Session is no longer available.' },
        }
      }
      if (session.parentSessionId) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Side chats inherit their parent Session’s workspace.',
          },
        }
      }
      const assertIdle = (): void => {
        this.options.assertSessionIdleForWorkspaceSwitch?.(input.sessionId)
      }
      assertIdle()
      if (!this.options.worktrees.isSessionEmptyForSwitch(input.sessionId)) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT',
            message: 'Workspace can only be changed before sending the first message.',
          },
        }
      }
      const previousWorktree = this.options.worktrees.findForSession(input.sessionId, {
        includeRemoved: true,
      })

      if (input.target.mode === 'main') {
        this.options.worktrees.unbindEmptySessionToMain(input.sessionId, assertIdle)
        this.options.onSessionWorkspaceSwitched?.(input.sessionId, previousWorktree?.canonicalPath)
        this.options.onWorktreeStatusChanged?.(input.sessionId)
        return {
          ok: true,
          value: {
            change: this.options.sessions.change(input.sessionId),
            copiedEnvFiles: [],
            skippedEnvSymlinks: [],
          },
        }
      }

      if (input.target.mode === 'reuse') {
        await this.assertPreservedWorktreeReady(session.projectId, input.target.worktreeId)
        this.options.worktrees.attachPreservedToSession({
          worktreeId: input.target.worktreeId,
          sessionId: input.sessionId,
          requireEmptySession: true,
          assertIdleInTx: assertIdle,
        })
        const nextWorktree = this.options.worktrees.findById(input.target.worktreeId)
        this.options.onSessionWorkspaceSwitched?.(
          input.sessionId,
          previousWorktree && previousWorktree.canonicalPath !== nextWorktree?.canonicalPath
            ? previousWorktree.canonicalPath
            : undefined,
        )
        this.options.onWorktreeStatusChanged?.(input.sessionId)
        return {
          ok: true,
          value: {
            change: this.options.sessions.change(input.sessionId),
            copiedEnvFiles: [],
            skippedEnvSymlinks: [],
          },
        }
      }

      const prepared = await this.prepareNewWorktree(session.projectId, {
        baseRef: input.target.baseRef,
        branchName: input.target.branchName,
      })
      try {
        this.options.worktrees.activateAndBindToSession({
          worktreeId: prepared.worktreeId,
          sessionId: input.sessionId,
          canonicalPath: prepared.canonicalPath,
          branchName: prepared.branchName,
          baseCommitOid: prepared.baseCommitOid,
          requireEmptySession: true,
          assertIdleInTx: assertIdle,
        })
      } catch (error) {
        await prepared.rollback()
        throw error
      }
      this.options.onSessionWorkspaceSwitched?.(
        input.sessionId,
        previousWorktree && previousWorktree.canonicalPath !== prepared.canonicalPath
          ? previousWorktree.canonicalPath
          : undefined,
      )
      this.options.onWorktreeStatusChanged?.(input.sessionId)
      return {
        ok: true,
        value: {
          change: {
            ...this.options.sessions.change(input.sessionId),
            ...(prepared.copiedEnvFiles.length ? { copiedEnvFiles: prepared.copiedEnvFiles } : {}),
            ...(prepared.skippedEnvSymlinks.length
              ? { skippedEnvSymlinks: prepared.skippedEnvSymlinks }
              : {}),
          },
          copiedEnvFiles: prepared.copiedEnvFiles,
          skippedEnvSymlinks: prepared.skippedEnvSymlinks,
        },
      }
    } catch (error) {
      return this.toRpcError(error, 'Couldn’t update the Session workspace.')
    } finally {
      this.switchingSessions.delete(input.sessionId)
      if (targetWorktreeId) this.activeWorktreeOps.delete(targetWorktreeId)
    }
  }

  /** Recreates a missing managed worktree directory on disk when its Git branch still exists. */
  async recreateMissingWorktree(
    input: SessionWorktreeRecreateInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    if (this.disposed) {
      return {
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Pact is shutting down.' },
      }
    }
    const session = this.options.sessions.find(input.sessionId)
    if (!session || session.status === 'archived') {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Session is no longer available.' },
      }
    }
    const rootSessionId = session.parentSessionId ?? session.id
    const record = this.options.worktrees.findForSession(rootSessionId, { includeRemoved: true })
    if (!record) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Session does not use an isolated worktree.' },
      }
    }
    if (record.status === 'removed' || record.status === 'removing') {
      return {
        ok: false,
        error: {
          code: 'CONFLICT',
          message:
            'This worktree was removed and cannot be recreated. Archive this Session instead.',
        },
      }
    }
    if (this.isSessionWorkspaceBusy(rootSessionId) || this.isWorktreeBusy(record.id)) {
      return {
        ok: false,
        error: {
          code: 'WORKSPACE_BUSY',
          message:
            'This worktree is already being updated. Wait for the current operation to finish.',
        },
      }
    }
    this.switchingSessions.add(rootSessionId)
    this.activeWorktreeOps.add(record.id)
    try {
      this.options.assertSessionIdleForWorkspaceSwitch?.(rootSessionId)
      const project = this.options.projects.find(record.projectId)
      if (!project || project.archivedAt) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This Project is no longer available.' },
        }
      }
      const managedRoot = await this.ensureManagedRoot()
      this.assertManagedPath(record.canonicalPath, managedRoot)

      // Fast-path only when the worktree was cleanly present (not an interrupted 'creating' stub)
      // and has a valid .git pointer.
      if (
        record.status !== 'creating' &&
        (await pathExistsAsDirectory(record.canonicalPath)) &&
        !(await pathMissing(join(record.canonicalPath, '.git')))
      ) {
        await this.repairWorktreePointer(record.projectId, record.canonicalPath)
        this.options.worktrees.updateStatus(record.id, 'active', { bumpCatalog: true })
        this.options.onWorktreeStatusChanged?.(rootSessionId)
        return {
          ok: true,
          value: {
            change: this.options.sessions.change(rootSessionId),
            copiedEnvFiles: [],
            skippedEnvSymlinks: [],
          },
        }
      }

      const envCopy = await this.runThrowingWithDeadline(
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
        async (signal) => {
          const verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal)
          const branchCheck = await workspaceGitBuffer(
            ['show-ref', '--verify', '--quiet', `refs/heads/${record.branchName}`],
            verifiedRoot.topLevel,
            signal,
            { allowedExitCodes: [0, 1], timeoutMs: 3_000 },
          )
          if (branchCheck.code !== 0) {
            throw new SessionWorktreeError(
              'CONTEXT_UNAVAILABLE',
              `Branch “${record.branchName}” no longer exists in this repository. Archive this Session to keep its conversation history.`,
            )
          }

          const driverDisableArgs = await readRepoDriverDisableArgs(verifiedRoot.topLevel, signal)
          await mkdir(resolve(record.canonicalPath, '..'), { recursive: true, mode: 0o700 })

          let alreadyPresent = false
          let createdInThisCall = false
          const wasCreatingStub = record.status === 'creating'

          // Mark 'creating' before Phase A so a mid-Phase-B crash is cleaned up on startup
          // rather than falsely reactivating an empty --no-checkout directory.
          this.options.worktrees.updateStatus(record.id, 'creating')

          try {
            await this.options.lockPool.withSharedGitCommonDirLock(
              verifiedRoot.gitCommonDir,
              async () => {
                if (
                  !wasCreatingStub &&
                  (await pathExistsAsDirectory(record.canonicalPath)) &&
                  !(await pathMissing(join(record.canonicalPath, '.git')))
                ) {
                  alreadyPresent = true
                  return
                }
                // Locked worktrees are skipped by `git worktree prune` unless explicitly unlocked first.
                await workspaceGitBuffer(
                  ['worktree', 'unlock', '--', record.canonicalPath],
                  verifiedRoot.topLevel,
                  signal,
                  { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                )
                if (await pathExistsAsDirectory(record.canonicalPath)) {
                  if (options?.remoteRestricted && !wasCreatingStub) {
                    throw new SessionWorktreeError(
                      'PERMISSION_DENIED',
                      'Refusing to delete an existing worktree directory with a missing .git pointer remotely.',
                    )
                  }
                  await workspaceGitBuffer(
                    ['worktree', 'remove', '--force', '--', record.canonicalPath],
                    verifiedRoot.topLevel,
                    signal,
                    { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                  )
                  await rm(record.canonicalPath, { recursive: true, force: true })
                }
                await workspaceGitBuffer(
                  ['worktree', 'prune', '--expire', 'now'],
                  verifiedRoot.topLevel,
                  signal,
                  { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                )
                await workspaceGitBuffer(
                  [
                    '-c',
                    'core.hooksPath=/dev/null',
                    ...driverDisableArgs,
                    'worktree',
                    'add',
                    '--no-checkout',
                    '--lock',
                    '--reason',
                    'pact-session-worktree',
                    '--',
                    record.canonicalPath,
                    record.branchName,
                  ],
                  verifiedRoot.topLevel,
                  signal,
                  { timeoutMs: 15_000 },
                )
                createdInThisCall = true
              },
              signal,
            )

            if (alreadyPresent) {
              await this.repairWorktreePointer(record.projectId, record.canonicalPath)
              this.options.worktrees.updateStatus(record.id, 'active', { bumpCatalog: true })
              return { copiedEnvFiles: [] as string[], skippedEnvSymlinks: [] as string[] }
            }

            const canonicalTarget = await realpath(record.canonicalPath)
            this.assertManagedPath(canonicalTarget, managedRoot)

            const copied = await this.options.lockPool.withCheckoutLock(
              canonicalTarget,
              async () => {
                await workspaceGitBuffer(
                  [
                    '-c',
                    'core.hooksPath=/dev/null',
                    ...driverDisableArgs,
                    'reset',
                    '--hard',
                    'HEAD',
                  ],
                  canonicalTarget,
                  signal,
                  { timeoutMs: 15_000 },
                )
                return await copyGitignoredEnvFiles(verifiedRoot.topLevel, canonicalTarget, signal)
              },
              signal,
            )
            this.options.worktrees.updateStatus(record.id, 'active', {
              canonicalPath: canonicalTarget,
              bumpCatalog: true,
            })
            return copied
          } catch (error) {
            if (createdInThisCall) {
              const cleanupController = new AbortController()
              const cleanupTimer = setTimeout(() => cleanupController.abort(), 10_000)
              try {
                await this.options.lockPool.withSharedGitCommonDirLock(
                  verifiedRoot.gitCommonDir,
                  async () => {
                    await workspaceGitBuffer(
                      ['worktree', 'unlock', '--', record.canonicalPath],
                      verifiedRoot.topLevel,
                      cleanupController.signal,
                      { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
                    ).catch(() => undefined)
                    await workspaceGitBuffer(
                      ['worktree', 'remove', '--force', '--', record.canonicalPath],
                      verifiedRoot.topLevel,
                      cleanupController.signal,
                      { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                    ).catch(() => undefined)
                    await workspaceGitBuffer(
                      ['worktree', 'prune', '--expire', 'now'],
                      verifiedRoot.topLevel,
                      cleanupController.signal,
                      { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
                    ).catch(() => undefined)
                  },
                  cleanupController.signal,
                )
                if (isPathInsideRoot(resolve(record.canonicalPath), managedRoot)) {
                  await rm(record.canonicalPath, { recursive: true, force: true }).catch(
                    () => undefined,
                  )
                }
              } catch {
                // Startup reconciliation cleans up any remaining creating record.
              } finally {
                clearTimeout(cleanupTimer)
              }
            }
            this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
            throw error
          }
        },
      )

      this.options.onWorktreeStatusChanged?.(rootSessionId)
      return {
        ok: true,
        value: {
          change: {
            ...this.options.sessions.change(rootSessionId),
            ...(envCopy.copiedEnvFiles.length ? { copiedEnvFiles: envCopy.copiedEnvFiles } : {}),
            ...(envCopy.skippedEnvSymlinks.length
              ? { skippedEnvSymlinks: envCopy.skippedEnvSymlinks }
              : {}),
          },
          copiedEnvFiles: envCopy.copiedEnvFiles,
          skippedEnvSymlinks: envCopy.skippedEnvSymlinks,
        },
      }
    } catch (error) {
      return this.toRpcError(error, 'Couldn’t recreate the missing worktree.')
    } finally {
      this.switchingSessions.delete(rootSessionId)
      this.activeWorktreeOps.delete(record.id)
    }
  }

  /** Inspects a session's isolated worktree for `ArchiveConfirmation` (bounded 2 s; fails gracefully). */
  async inspectWorktreeForArchive(
    sessionId: string,
  ): Promise<WorkspaceArchiveWorktreeInfo | undefined> {
    const session = this.options.sessions.find(sessionId)
    if (!session || session.parentSessionId) return undefined
    const record = this.options.worktrees.findForSession(sessionId)
    if (!record || record.status === 'removed') return undefined

    if (await pathMissing(record.canonicalPath)) {
      if (record.status !== 'missing') {
        this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
      }
      return {
        id: record.id,
        branchName: record.branchName,
        baseRef: record.baseRef,
        canonicalPath: record.canonicalPath,
        status: 'missing',
        dirtyFileCount: null,
        aheadCommitCount: null,
      }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ARCHIVE_INSPECT_TIMEOUT_MS)
    this.inflightControllers.add(controller)
    try {
      const driverDisableArgs = await readRepoDriverDisableArgs(
        record.canonicalPath,
        controller.signal,
      )
      const [head, statusRes, aheadCount, confirmedMergedOid] = await Promise.all([
        this.readHeadInfo(record.canonicalPath, controller.signal),
        workspaceGitBuffer(
          [
            ...driverDisableArgs,
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            '--ignore-submodules=none',
          ],
          record.canonicalPath,
          controller.signal,
          { maxOutputBytes: 1024 * 1024, timeoutMs: ARCHIVE_INSPECT_TIMEOUT_MS },
        ),
        this.readAheadCount(
          record.canonicalPath,
          record.baseRef,
          record.baseCommitOid,
          controller.signal,
        ),
        record.mergedCommitOid
          ? this.verifySquashMergedIntoBase(
              record.canonicalPath,
              record.baseRef,
              record.mergedCommitOid,
              record.mergedWorktreeHeadOid,
              controller.signal,
            )
          : Promise.resolve(null),
      ])
      const liveBranch = head.branch ?? record.branchName
      if (liveBranch !== record.branchName) {
        this.options.worktrees.updateStatus(record.id, record.status, { branchName: liveBranch })
      }
      return {
        id: record.id,
        branchName: liveBranch,
        baseRef: record.baseRef,
        canonicalPath: record.canonicalPath,
        status: record.status,
        dirtyFileCount: parsePorcelainV1ZCount(statusRes.stdout),
        aheadCommitCount: aheadCount,
        ...(confirmedMergedOid ? { mergedCommitOid: confirmedMergedOid } : {}),
      }
    } catch {
      return {
        id: record.id,
        branchName: record.branchName,
        baseRef: record.baseRef,
        canonicalPath: record.canonicalPath,
        status: record.status,
        dirtyFileCount: null,
        aheadCommitCount: null,
        statusUnavailableReason: 'Git status could not be checked within the timeout.',
      }
    } finally {
      clearTimeout(timer)
      this.inflightControllers.delete(controller)
    }
  }

  /**
   * Physically removes a managed worktree checkout from disk during `Archive and remove worktree`.
   * Caller MUST stop tasks, close worktree terminals, and evict idle adapters for `canonicalPath`
   * BEFORE calling this method.
   */
  async removeWorktreeForArchive(worktreeId: string): Promise<void> {
    const record = this.options.worktrees.findById(worktreeId)
    if (!record || record.status === 'removed') return
    const managedRoot = await this.ensureManagedRoot()
    this.assertManagedPath(record.canonicalPath, managedRoot)

    if (this.options.hasActiveWorkInWorktree?.(record.id, record.canonicalPath)) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'Active work or terminals are still using this worktree. Nothing was removed.',
      )
    }

    if (this.activeWorktreeOps.has(record.id)) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'This worktree is currently busy. Try again in a moment.',
      )
    }
    this.activeWorktreeOps.add(record.id)
    const previousStatus = record.status
    this.options.worktrees.updateStatus(record.id, 'removing')

    try {
      await this.runThrowingWithDeadline(SESSION_WORKTREE_OPERATION_TIMEOUT_MS, async (signal) => {
        const project = this.options.projects.find(record.projectId)
        let verifiedRoot: VerifiedGitRoot | undefined
        if (project) {
          try {
            verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal)
          } catch {
            verifiedRoot = undefined
          }
        }

        const existsOnDisk = !(await pathMissing(record.canonicalPath))
        if (existsOnDisk) {
          await this.options.lockPool.withCheckoutLock(
            record.canonicalPath,
            async () => {
              if (verifiedRoot) {
                await this.options.lockPool.withSharedGitCommonDirLock(
                  verifiedRoot.gitCommonDir,
                  async () => {
                    await workspaceGitBuffer(
                      ['worktree', 'unlock', '--', record.canonicalPath],
                      verifiedRoot.topLevel,
                      signal,
                      { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                    )
                    await workspaceGitBuffer(
                      ['worktree', 'remove', '--force', '--', record.canonicalPath],
                      verifiedRoot.topLevel,
                      signal,
                      { timeoutMs: 15_000 },
                    )
                    await workspaceGitBuffer(
                      ['worktree', 'prune', '--expire', 'now'],
                      verifiedRoot.topLevel,
                      signal,
                      {
                        allowedExitCodes: [0, 128],
                        timeoutMs: 5_000,
                      },
                    )
                  },
                  signal,
                )
              } else {
                await rm(record.canonicalPath, { recursive: true, force: true })
              }
            },
            signal,
          )
        } else if (verifiedRoot) {
          await this.options.lockPool.withSharedGitCommonDirLock(
            verifiedRoot.gitCommonDir,
            async () => {
              await workspaceGitBuffer(
                ['worktree', 'unlock', '--', record.canonicalPath],
                verifiedRoot.topLevel,
                signal,
                { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
              )
              await workspaceGitBuffer(
                ['worktree', 'prune', '--expire', 'now'],
                verifiedRoot.topLevel,
                signal,
                {
                  allowedExitCodes: [0, 128],
                  timeoutMs: 5_000,
                },
              )
            },
            signal,
          )
        }

        if (!(await pathMissing(record.canonicalPath))) {
          throw new SessionWorktreeError(
            'WORKSPACE_BUSY',
            'Worktree directory could not be removed completely. Close any external programs using it and try again.',
          )
        }
      })
    } catch (error) {
      // Never mark a worktree 'removed' while an unarchived session still owns it; transition to
      // 'missing' instead so the unarchived session fails closed and offers Recreate/Archive.
      if (await pathMissing(record.canonicalPath)) {
        const owner = this.options.worktrees.findActiveOwnerSession(record.id)
        if (owner) {
          this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
          this.options.onWorktreeStatusChanged?.(owner.sessionId)
        } else {
          this.options.worktrees.updateStatus(record.id, 'removed', {
            removedAt: new Date().toISOString(),
          })
        }
      } else {
        this.options.worktrees.updateStatus(record.id, previousStatus)
      }
      throw error
    } finally {
      this.activeWorktreeOps.delete(record.id)
    }
  }

  private async reconcileRecord(record: SessionWorktreeRecord): Promise<void> {
    const managedRoot = await this.ensureManagedRoot()
    if (record.status === 'creating') {
      const owner = this.options.worktrees.findActiveOwnerSession(record.id)
      // Clean up any partial --no-checkout stub whether unbound or from an interrupted recreate.
      await this.cleanupOrphanCheckout(record, managedRoot)
      if (!owner) {
        this.options.worktrees.abortUnboundCreating(record.id)
      } else {
        this.options.worktrees.updateStatus(record.id, 'missing')
      }
      return
    }
    if (record.status === 'removing') {
      const owner = this.options.worktrees.findActiveOwnerSession(record.id)
      if (await pathMissing(record.canonicalPath)) {
        await this.pruneProjectWorktrees(record.projectId, record.canonicalPath)
        if (owner) {
          // Directory is gone, but the session was NOT archived before crash -> fail closed as missing.
          this.options.worktrees.updateStatus(record.id, 'missing')
        } else {
          this.options.worktrees.updateStatus(record.id, 'removed', {
            removedAt: new Date().toISOString(),
          })
        }
        return
      }
      if (owner) {
        this.options.worktrees.updateStatus(record.id, 'active')
      } else {
        await this.cleanupOrphanCheckout(record, managedRoot)
        if (await pathMissing(record.canonicalPath)) {
          this.options.worktrees.updateStatus(record.id, 'removed', {
            removedAt: new Date().toISOString(),
          })
        } else {
          this.options.worktrees.updateStatus(record.id, 'preserved')
        }
      }
      return
    }
    if (record.status === 'active' || record.status === 'preserved') {
      if (await pathMissing(record.canonicalPath)) {
        this.options.worktrees.updateStatus(record.id, 'missing')
        return
      }
      // Repair linked .git pointer if needed (e.g. if project directory moved).
      const dotGitPath = join(record.canonicalPath, '.git')
      if (await pathMissing(dotGitPath)) {
        await this.repairWorktreePointer(record.projectId, record.canonicalPath)
      }
    }
  }

  private async cleanupOrphanCheckout(
    record: SessionWorktreeRecord,
    managedRoot: string,
  ): Promise<void> {
    if (!isPathInsideRoot(resolve(record.canonicalPath), managedRoot)) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const project = this.options.projects.find(record.projectId)
      if (project) {
        const verifiedRoot = await verifyGitWorktreeRoot(
          project.directoryPath,
          controller.signal,
        ).catch(() => undefined)
        if (verifiedRoot) {
          await this.options.lockPool.withSharedGitCommonDirLock(
            verifiedRoot.gitCommonDir,
            async () => {
              await workspaceGitBuffer(
                ['worktree', 'unlock', '--', record.canonicalPath],
                verifiedRoot.topLevel,
                controller.signal,
                { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
              ).catch(() => undefined)
              await workspaceGitBuffer(
                ['worktree', 'remove', '--force', '--', record.canonicalPath],
                verifiedRoot.topLevel,
                controller.signal,
                { allowedExitCodes: [0, 128], timeoutMs: 4_000 },
              ).catch(() => undefined)
              await workspaceGitBuffer(
                ['worktree', 'prune', '--expire', 'now'],
                verifiedRoot.topLevel,
                controller.signal,
                {
                  allowedExitCodes: [0, 128],
                  timeoutMs: 3_000,
                },
              ).catch(() => undefined)
            },
            controller.signal,
            'background',
          )
        }
      }
      await rm(record.canonicalPath, { recursive: true, force: true }).catch(() => undefined)
    } finally {
      clearTimeout(timer)
    }
  }

  private async pruneProjectWorktrees(projectId: string, unlockPath?: string): Promise<void> {
    const project = this.options.projects.find(projectId)
    if (!project) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      const verifiedRoot = await verifyGitWorktreeRoot(
        project.directoryPath,
        controller.signal,
      ).catch(() => undefined)
      if (!verifiedRoot) return
      await this.options.lockPool.withSharedGitCommonDirLock(
        verifiedRoot.gitCommonDir,
        async () => {
          if (unlockPath) {
            await workspaceGitBuffer(
              ['worktree', 'unlock', '--', unlockPath],
              verifiedRoot.topLevel,
              controller.signal,
              { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
            )
          }
          await workspaceGitBuffer(
            ['worktree', 'prune', '--expire', 'now'],
            verifiedRoot.topLevel,
            controller.signal,
            {
              allowedExitCodes: [0, 128],
              timeoutMs: 4_000,
            },
          )
        },
        controller.signal,
        'background',
      )
    } finally {
      clearTimeout(timer)
    }
  }

  private async repairWorktreePointer(projectId: string, canonicalPath: string): Promise<void> {
    const project = this.options.projects.find(projectId)
    if (!project) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      const verifiedRoot = await verifyGitWorktreeRoot(
        project.directoryPath,
        controller.signal,
      ).catch(() => undefined)
      if (!verifiedRoot) return
      await this.options.lockPool.withSharedGitCommonDirLock(
        verifiedRoot.gitCommonDir,
        async () => {
          await workspaceGitBuffer(
            ['worktree', 'repair', '--', canonicalPath],
            verifiedRoot.topLevel,
            controller.signal,
            { allowedExitCodes: [0, 128], timeoutMs: 4_000 },
          ).catch(() => undefined)
        },
        controller.signal,
        'background',
      )
    } finally {
      clearTimeout(timer)
    }
  }

  private async ensureManagedRoot(): Promise<string> {
    if (this.managedRoot) return this.managedRoot
    const dir = join(this.options.storageRoot, 'worktrees')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    this.managedRoot = await realpath(dir)
    return this.managedRoot
  }

  private assertManagedPath(targetPath: string, managedRoot: string): void {
    const normalized = resolve(targetPath)
    if (normalized === managedRoot || !isPathInsideRoot(normalized, managedRoot)) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'Worktree path lies outside Pact’s managed worktrees directory.',
      )
    }
  }

  private async readHeadInfo(
    directoryPath: string,
    signal: AbortSignal,
  ): Promise<{ branch: string | null; detachedCommit: string | null }> {
    const branchResult = await workspaceGitBuffer(
      ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      directoryPath,
      signal,
      { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
    )
    if (branchResult.code === 0) {
      const name = branchResult.stdout.toString('utf8').replace(/\r?\n$/u, '')
      if (name) return { branch: name, detachedCommit: null }
    }
    const commitResult = await workspaceGitBuffer(
      ['rev-parse', '--verify', '--short=8', 'HEAD'],
      directoryPath,
      signal,
      { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
    )
    if (commitResult.code === 0) {
      const commit = commitResult.stdout.toString('utf8').trim()
      if (/^[a-f0-9]{4,64}$/u.test(commit)) {
        return { branch: null, detachedCommit: commit }
      }
    }
    return { branch: null, detachedCommit: null }
  }

  private async listLocalBranches(directoryPath: string, signal: AbortSignal): Promise<string[]> {
    const res = await workspaceGitBuffer(
      [
        'for-each-ref',
        '--sort=-committerdate',
        `--count=${PROJECT_BRANCH_LIST_LIMIT}`,
        '--format=%(refname:short)',
        'refs/heads',
      ],
      directoryPath,
      signal,
      { allowedExitCodes: [0, 128], maxOutputBytes: 64 * 1024, timeoutMs: 3_000 },
    )
    if (res.code !== 0) return []
    return res.stdout
      .toString('utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.length <= SESSION_WORKTREE_BRANCH_LIMIT)
      .slice(0, PROJECT_BRANCH_LIST_LIMIT)
  }

  private async readQuickWorktreeDirtyCount(
    canonicalPath: string,
    signal: AbortSignal,
  ): Promise<number | null> {
    try {
      const driverDisableArgs = await readRepoDriverDisableArgs(canonicalPath, signal)
      const res = await workspaceGitBuffer(
        [
          ...driverDisableArgs,
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--ignore-submodules=none',
        ],
        canonicalPath,
        signal,
        {
          maxOutputBytes: 512 * 1024,
          timeoutMs: 1_500,
          priority: 'background',
        },
      )
      return parsePorcelainV1ZCount(res.stdout)
    } catch {
      return null
    }
  }

  /**
   * Confirms that a previously recorded squash merge commit is still an ancestor of `baseRef`
   * AND that `HEAD` introduces zero net changes beyond the merged worktree snapshot.
   */
  private async verifySquashMergedIntoBase(
    canonicalPath: string,
    baseRef: string,
    mergedCommitOid: string,
    mergedWorktreeHeadOid: string | null,
    signal: AbortSignal,
  ): Promise<string | null> {
    try {
      const baseFullRef = `refs/heads/${baseRef}`
      const [ancestorRes, headTreeRes, targetTreeRes] = await Promise.all([
        workspaceGitBuffer(
          ['merge-base', '--is-ancestor', '--end-of-options', mergedCommitOid, baseFullRef],
          canonicalPath,
          signal,
          { allowedExitCodes: [0, 1, 128], timeoutMs: 1_500 },
        ),
        workspaceGitBuffer(['rev-parse', '--verify', 'HEAD^{tree}'], canonicalPath, signal, {
          allowedExitCodes: [0, 128],
          timeoutMs: 1_500,
        }),
        workspaceGitBuffer(
          ['rev-parse', '--verify', `${mergedWorktreeHeadOid ?? mergedCommitOid}^{tree}`],
          canonicalPath,
          signal,
          { allowedExitCodes: [0, 128], timeoutMs: 1_500 },
        ),
      ])
      if (ancestorRes.code !== 0 || headTreeRes.code !== 0 || targetTreeRes.code !== 0) return null
      const headTreeOid = headTreeRes.stdout.toString('utf8').trim()
      const targetTreeOid = targetTreeRes.stdout.toString('utf8').trim()
      if (!headTreeOid || !targetTreeOid) return null
      if (mergedWorktreeHeadOid) {
        return headTreeOid === targetTreeOid ? mergedCommitOid : null
      }
      if (headTreeOid === targetTreeOid) {
        return mergedCommitOid
      }
      const [driverDisableArgs, verified] = await Promise.all([
        readRepoDriverDisableArgs(canonicalPath, signal),
        verifyGitWorktreeRoot(canonicalPath, signal),
      ])
      const tmpObjDir = await mkdtemp(join(tmpdir(), 'pact-archive-merge-preview-'))
      try {
        const mergeTreeRes = await workspaceGitBuffer(
          [
            ...driverDisableArgs,
            'merge-tree',
            '--write-tree',
            '--no-messages',
            mergedCommitOid,
            'HEAD',
          ],
          canonicalPath,
          signal,
          {
            allowedExitCodes: [0, 1, 128, 129],
            timeoutMs: 2_000,
            env: {
              GIT_OBJECT_DIRECTORY: tmpObjDir,
              GIT_ALTERNATE_OBJECT_DIRECTORIES: join(verified.gitCommonDir, 'objects'),
            },
          },
        )
        if (mergeTreeRes.code !== 0) return null
        const mergedResultTree = mergeTreeRes.stdout.toString('utf8').trim().split(/\s+/u)[0] ?? ''
        return mergedResultTree && mergedResultTree === targetTreeOid ? mergedCommitOid : null
      } finally {
        await rm(tmpObjDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch {
      return null
    }
  }

  private async readAheadCount(
    canonicalPath: string,
    baseRef: string,
    baseCommitOid: string | null,
    signal: AbortSignal,
  ): Promise<number | null> {
    const candidates = [
      baseRef,
      ...(baseCommitOid && baseCommitOid !== baseRef ? [baseCommitOid] : []),
    ]
    for (const candidate of candidates) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- At most 2 candidates (baseRef then baseCommitOid fallback).
        const res = await workspaceGitBuffer(
          ['rev-list', '--count', '--end-of-options', `${candidate}..HEAD`],
          canonicalPath,
          signal,
          { allowedExitCodes: [0, 128], timeoutMs: 1_500 },
        )
        if (res.code === 0) {
          const parsed = Number.parseInt(res.stdout.toString('utf8').trim(), 10)
          if (Number.isInteger(parsed) && parsed >= 0) return parsed
        }
      } catch {
        // Try fallback base commit OID.
      }
    }
    return null
  }

  private async resolveBaseCommit(
    topLevel: string,
    requestedBaseRef: string | undefined,
    signal: AbortSignal,
  ): Promise<{ baseRef: string; baseCommitOid: string }> {
    const headInfo = await this.readHeadInfo(topLevel, signal)
    const chosenRef =
      requestedBaseRef?.trim() || headInfo.branch || headInfo.detachedCommit || 'HEAD'
    if (chosenRef.startsWith('-')) {
      throw new SessionWorktreeError('VALIDATION', `“${chosenRef}” is not a valid Git base ref.`)
    }
    if (chosenRef.length > SESSION_WORKTREE_BRANCH_LIMIT) {
      throw new SessionWorktreeError(
        'VALIDATION',
        `Base branch name exceeds the ${SESSION_WORKTREE_BRANCH_LIMIT}-character limit. Choose a shorter branch or switch branches first.`,
      )
    }
    const verifyRes = await workspaceGitBuffer(
      ['rev-parse', '--verify', '--end-of-options', `${chosenRef}^{commit}`],
      topLevel,
      signal,
      { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
    )
    if (verifyRes.code !== 0) {
      throw new SessionWorktreeError(
        'VALIDATION',
        chosenRef === 'HEAD'
          ? 'Create an initial commit in this Git repository before creating an isolated worktree.'
          : `Base ref “${chosenRef}” could not be resolved to a commit.`,
      )
    }
    const oid = verifyRes.stdout.toString('utf8').trim()
    if (!/^[a-f0-9]{40,64}$/u.test(oid)) {
      throw new SessionWorktreeError(
        'VALIDATION',
        `Base ref “${chosenRef}” did not resolve cleanly.`,
      )
    }
    return { baseRef: chosenRef, baseCommitOid: oid }
  }

  private async validateNewBranchName(
    topLevel: string,
    branchName: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!branchName || branchName.startsWith('-')) {
      throw new SessionWorktreeError(
        'VALIDATION',
        `“${branchName}” is not a valid Git branch name.`,
      )
    }
    if (branchName.length > SESSION_WORKTREE_BRANCH_LIMIT) {
      throw new SessionWorktreeError(
        'VALIDATION',
        `Branch name exceeds the ${SESSION_WORKTREE_BRANCH_LIMIT}-character limit.`,
      )
    }
    const formatCheck = await workspaceGitBuffer(
      ['check-ref-format', '--branch', branchName],
      topLevel,
      signal,
      { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
    )
    if (formatCheck.code !== 0) {
      throw new SessionWorktreeError(
        'VALIDATION',
        `“${branchName}” is not a valid Git branch name.`,
      )
    }
    const existsCheck = await workspaceGitBuffer(
      ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`],
      topLevel,
      signal,
      { allowedExitCodes: [0, 1], timeoutMs: 2_000 },
    )
    if (existsCheck.code === 0) {
      throw new SessionWorktreeError(
        'CONFLICT',
        `Branch “${branchName}” already exists. Choose another branch name or leave it blank.`,
      )
    }
  }

  private async runWithDeadline<T>(
    timeoutMs: number,
    task: (signal: AbortSignal) => Promise<RpcResult<T>>,
  ): Promise<RpcResult<T>> {
    try {
      return await this.runThrowingWithDeadline(timeoutMs, task)
    } catch (error) {
      return this.toRpcError(error, 'Worktree operation failed.')
    }
  }

  private async runThrowingWithDeadline<T>(
    timeoutMs: number,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController()
    this.inflightControllers.add(controller)
    const timer = setTimeout(() => {
      controller.abort(
        new SessionWorktreeError('TIMEOUT', 'Worktree operation exceeded its time limit.'),
      )
    }, timeoutMs)
    try {
      return await task(controller.signal)
    } finally {
      clearTimeout(timer)
      this.inflightControllers.delete(controller)
    }
  }

  private toRpcError(error: unknown, fallbackMessage: string): RpcResult<never> {
    if (error instanceof SessionWorktreeError) {
      return { ok: false, error: { code: error.code, message: error.message } }
    }
    if (error instanceof SessionWorktreeConflictError) {
      return { ok: false, error: { code: 'CONFLICT', message: error.message } }
    }
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      const { code } = error
      if (
        code === 'WORKSPACE_BUSY' ||
        code === 'CONFLICT' ||
        code === 'VALIDATION' ||
        code === 'CONTEXT_UNAVAILABLE' ||
        code === 'TIMEOUT' ||
        code === 'RUNTIME_UNAVAILABLE'
      ) {
        return { ok: false, error: { code, message: error.message || fallbackMessage } }
      }
    }
    return {
      ok: false,
      error: {
        code: 'INTERNAL',
        message: error instanceof Error && error.message ? error.message : fallbackMessage,
      },
    }
  }
}
