import type { BigIntStats } from 'node:fs'

import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  SESSION_WORKTREE_BRANCH_LIMIT,
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  type ProjectWorktreeListItem,
  type ProjectWorktreeOverview,
  type RpcResult,
  type SessionControlActionSummary,
  type SessionWorktreeBindInput,
  type SessionWorktreeInspectExitInput,
  type SessionWorktreeExitInspection,
  type SessionWorktreeInspectMainInput,
  type SessionWorktreeMainInspection,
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
  type SessionWorktreeLocation,
  type SessionWorktreeRepository,
} from '@pact/persistence'

import type { WorkspaceChanges } from '../workspace-changes/workspace-changes'

import {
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
import {
  archiveCheckoutPathConflict,
  addArchiveRestoreWorktree,
  assertArchiveRestoreHead,
  inspectInterruptedArchiveCheckout,
  assertArchiveRestoreBranch,
  verifyArchiveRemovalTargetIntact,
  readRegisteredWorktrees,
} from './archive-restore-checkout'
import {
  checkoutWorktreeContent,
  checkpointWorktreeBase,
  type CheckpointWorktreeInput,
} from './checkpoint-worktree-prepare'
import { resolveAvailableBranchName } from './worktree-branch-collision'
import {
  readHeadInfo,
  listLocalBranches,
  readQuickWorktreeDirtyCount,
  readAheadCount,
  verifySquashMergedIntoBase,
} from './worktree-checkout-status'
import { ownsUnboundCreation, removeUnboundCreation } from './worktree-creation-rollback'
import { inspectDirtyMain, promotionTransfer, verifyMain } from './worktree-dirty-copy'
import {
  inspectWorktreeForExitCore,
  removeExitWorktreeCheckoutCore,
  verifyExitRemoval,
  type ExitSource,
} from './worktree-exit'
import {
  assertSwitchRootsIdle,
  switchRootsBusy,
  WorktreeOperations,
  type WorktreeBindingOptions,
} from './worktree-operations'
import {
  defaultBranchName,
  inspectManagedWorktreeCheckout,
  ManagedWorktreeRoots,
  parsePorcelainV1ZCount,
  pathMissing,
  repoPrefixSegments,
  samePathForPlatform,
  SessionWorktreeError,
  verifyWorktreeBidirectionalOwnership,
  type ManagedWorktreeCheckoutState,
  type WorktreesRootFallbackCode,
} from './worktree-path-inspection'

export { SessionWorktreeError, verifyWorktreeBidirectionalOwnership }

const ARCHIVE_INSPECT_TIMEOUT_MS = 2_000
const LIST_OVERVIEW_TIMEOUT_MS = 5_000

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
  readonly worktreesRoot?: string | undefined
  readonly worktreesRootCandidates?: readonly string[] | undefined
  readonly onWorktreesRootFallback?: ((code: WorktreesRootFallbackCode) => void) | undefined
  readonly lockPool: GitLockPool
  readonly workspaceChanges?: WorkspaceChanges
  readonly evictWorktreeAdapters?:
    | ((worktreeTopLevel: string) => Promise<{ drained: boolean }>)
    | undefined
  readonly onWorkspacePromoted?: ((family: readonly string[]) => Promise<void>) | undefined
  readonly assertSessionIdleForWorkspaceSwitch?: (sessionId: string) => void
  readonly hasActiveWriteWorkInRoot?: (projectId: string, canonicalRoot: string) => boolean
  readonly hasActiveWorkInWorktree?: (worktreeId: string, canonicalPath: string) => boolean
  readonly onWorktreeStatusChanged?: (
    rootSessionId: string,
    action?: SessionControlActionSummary,
  ) => void
  readonly onSessionWorkspaceSwitched?:
    | ((sessionId: string, previousWorktreePath?: string) => void)
    | undefined
}

/**
 * Sole Utility-process owner for Phase 1 Optional Git Worktree Isolation.
 * Owns managed checkout paths (primary short root when configured plus `<storageRoot>/worktrees`
 * compatibility), shares `GitLockPool` with `WorkspaceChanges`, runs two-phase `--no-checkout --lock`
 * + `reset --hard`, copies gitignored root `.env*` regular files synchronously, and handles archive
 * inspection/removal/recovery.
 */
export class SessionWorktreeManager {
  private readonly managedRoots: ManagedWorktreeRoots
  private readonly inflightControllers = new Set<AbortController>()
  private readonly operations: WorktreeOperations
  private disposed = false

  constructor(private readonly options: SessionWorktreeManagerOptions) {
    this.managedRoots = new ManagedWorktreeRoots({
      storageRoot: options.storageRoot,
      worktrees: options.worktrees,
      worktreesRootCandidates:
        options.worktreesRootCandidates ?? (options.worktreesRoot ? [options.worktreesRoot] : []),
      onFallback: options.onWorktreesRootFallback,
    })
    this.operations = new WorktreeOperations(options)
  }

  blockedInternalRoots(): string[] {
    return this.managedRoots.blockedInternalRoots()
  }

  isManagedWorktreePath(path: string): boolean {
    return this.managedRoots.isManagedWorktreePath(path)
  }

  set onMutationChanged(handler: (root: string) => void) {
    this.operations.onMutationChanged = handler
  }

  beginExternalOperation(input: Parameters<WorktreeOperations['beginExternalOperation']>[0]) {
    return this.operations.beginExternalOperation(input)
  }
  hasActiveOperationOverlappingRoot(root: string, excludeToken?: symbol) {
    return this.operations.hasActiveOperationOverlappingRoot(root, excludeToken)
  }

  isSessionWorkspaceBusy(
    sessionId: string,
    excludeToken?: symbol,
    allowDeliveryRead = false,
  ): boolean {
    return this.operations.isSessionWorkspaceBusy(sessionId, excludeToken, allowDeliveryRead)
  }

  isWorktreeBusy(worktreeId: string, excludeToken?: symbol): boolean {
    return this.operations.isWorktreeBusy(worktreeId, excludeToken)
  }

  hasInternalWorktreeBusy(sessionId: string, worktreeId: string): boolean {
    return (
      this.operations.switchingSessions.has(sessionId) ||
      this.operations.activeWorktreeOps.has(worktreeId)
    )
  }

  isArchiveScopeBusy(scope: WorkspaceArchiveScope): boolean {
    return this.operations.isArchiveScopeBusy(scope)
  }

  busySessionIds(): string[] {
    return this.operations.busySessionIds()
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
    await this.managedRoots.initialize()
    await this.managedRoots
      .resolveCreationRoot()
      .catch(() => this.options.onWorktreesRootFallback?.('CONFLICT'))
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
  assertSessionWorkspaceAdmissibleSync(
    sessionId: string,
    allowDeliveryRead = false,
  ): SessionWorktreeRecord | undefined {
    if (this.isSessionWorkspaceBusy(sessionId, undefined, allowDeliveryRead)) {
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

  /** Verify physical worktree identity even on a read-only delivery overlap. */
  async assertSessionWorkspacePresent(sessionId: string, allowDeliveryRead = false): Promise<void> {
    const worktree = this.assertSessionWorkspaceAdmissibleSync(sessionId, allowDeliveryRead)
    if (!worktree) return
    await this.assertManagedCheckoutAdmissible(worktree, {
      onMissing: () => {
        const owner = this.options.worktrees.findActiveOwnerSession(worktree.id)
        const session = this.options.sessions.find(sessionId)
        this.options.onWorktreeStatusChanged?.(
          owner?.sessionId ?? session?.parentSessionId ?? sessionId,
        )
      },
      missingMessage:
        'This Session’s worktree directory is missing on disk. Recreate the worktree or archive this Session.',
    })
  }

  /**
   * Handles a Terminal or script launcher ENOENT on `effectiveCwd`: persists `'missing'` ONLY when
   * the managed top-level checkout itself is gone (never when only a subdirectory is absent/redirected).
   */
  async handleReportedMissingWorktree(worktreeId: string): Promise<boolean> {
    const record = this.options.worktrees.findById(worktreeId)
    if (!record || record.status === 'removed' || record.status === 'removing') return false
    try {
      const location = await this.managedRoots.resolveExistingLocation(record)
      const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
      if (state.topLevelState !== 'missing') return false
    } catch {
      return false
    }
    this.options.worktrees.updateStatus(worktreeId, 'missing', { bumpCatalog: true })
    return true
  }

  async listProjectWorktrees(
    projectId: string,
    sessionId?: string,
  ): Promise<RpcResult<ProjectWorktreeOverview>> {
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
    if (sessionId && this.options.sessions.find(sessionId)?.projectId !== projectId)
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Session does not belong to this Project.' },
      }
    const dirtyProbeDeadline = performance.now() + (LIST_OVERVIEW_TIMEOUT_MS - 1_500)
    return await this.runWithDeadline<ProjectWorktreeOverview>(
      LIST_OVERVIEW_TIMEOUT_MS,
      async (signal) => {
        let verifiedRoot: VerifiedGitRoot
        try {
          verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal, {
            allowSubdirectory: true,
          })
        } catch {
          if (signal.aborted)
            throw (
              signal.reason ??
              new SessionWorktreeError('TIMEOUT', 'Worktree operation exceeded its time limit.')
            )
          return {
            ok: true as const,
            value: {
              projectId,
              isGitRepo: false,
              ...(sessionId ? { workspaceTransitionAvailability: 'not_git' as const } : {}),
              currentBranch: null,
              detachedCommit: null,
              branches: [],
              worktrees: [],
            },
          }
        }

        const [headInfo, branches] = await Promise.all([
          readHeadInfo(verifiedRoot.topLevel, signal),
          listLocalBranches(verifiedRoot.topLevel, signal),
        ])

        const rows = this.options.worktrees.listForProject(projectId)
        const items: ProjectWorktreeListItem[] = []
        for (const row of rows) {
          let status = row.status
          let dirtyFileCount: number | null | undefined
          if (status === 'active' || status === 'preserved') {
            let state: ManagedWorktreeCheckoutState | undefined
            try {
              // oxlint-disable-next-line no-await-in-loop -- Bounded <= 64 worktrees; fast lstat check.
              const location = await this.managedRoots.resolveExistingLocation(row)
              // oxlint-disable-next-line no-await-in-loop -- Bounded <= 64 worktrees; fast lstat check.
              state = await inspectManagedWorktreeCheckout(location, row.canonicalPath)
            } catch {
              // Preserve row status when a historical/offline root cannot be verified without breaking the project list.
              state = undefined
            }
            if (state?.topLevelState === 'missing') {
              // An exit may have removed this checkout while the list was reading its paths.
              if (
                this.isWorktreeBusy(row.id) ||
                this.options.worktrees.findById(row.id)?.status !== row.status
              )
                continue
              this.options.worktrees.updateStatus(row.id, 'missing', { bumpCatalog: true })
              status = 'missing'
            } else if (
              !sessionId &&
              state &&
              status === 'preserved' &&
              state.topLevelState === 'valid' &&
              state.dotGitState === 'valid' &&
              state.scopeState === 'valid'
            ) {
              dirtyFileCount = null
              const remaining = dirtyProbeDeadline - performance.now()
              if (remaining > 0 && !signal.aborted) {
                const probeSignal = AbortSignal.any([
                  signal,
                  AbortSignal.timeout(Math.min(1_500, Math.ceil(remaining))),
                ])
                // oxlint-disable-next-line no-await-in-loop -- Sequential probes share the overview deadline and child budget.
                dirtyFileCount = await readQuickWorktreeDirtyCount(
                  state.worktreeTopLevel,
                  probeSignal,
                )
              }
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
            ...(sessionId
              ? {
                  workspaceTransitionAvailability: this.workspaceTransitionAvailability(sessionId),
                }
              : {}),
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
  prepareNewWorktree(
    projectId: string,
    input: { baseRef?: string | undefined; branchName?: string | undefined },
    allowBranchCollisionSuffix = false,
  ): Promise<PreparedNewWorktree> {
    return this.prepareManagedWorktree(projectId, input, allowBranchCollisionSuffix)
  }

  countActiveProjectWorktrees(projectId: string) {
    return this.options.worktrees.countActiveProjectWorktrees(projectId)
  }

  async prepareCheckpointWorktree(input: CheckpointWorktreeInput) {
    const { projectId, sourceSessionId, childSessionId, checkpoint } = input
    const source = this.options.sessions.find(sourceSessionId)
    if (
      !source ||
      source.parentSessionId ||
      source.worktree ||
      source.status === 'archived' ||
      source.projectId !== projectId ||
      checkpoint.sessionId !== sourceSessionId ||
      checkpoint.projectId !== projectId ||
      checkpoint.kind !== 'turn_settled' ||
      (source.workspaceGeneration ?? 0) !== (checkpoint.workspaceGeneration ?? 0) ||
      !this.options.workspaceChanges
    )
      throw new SessionWorktreeError('CONFLICT', 'The source checkpoint is unavailable.')
    const prepared = await this.prepareManagedWorktree(
      projectId,
      { branchName: 'pact/fork-' + childSessionId },
      false,
      input,
    )
    const { worktreeId, canonicalPath, branchName, baseCommitOid } = prepared
    return {
      worktreeId,
      worktreePath: prepared.worktreePath,
      scopeRoot: canonicalPath,
      branchName,
      baseRef: prepared.baseRef,
      headCommitOid: baseCommitOid,
      rollback: prepared.rollback,
      activate: () =>
        this.options.worktrees.activateAndBindToSession({
          worktreeId,
          sessionId: childSessionId,
          canonicalPath,
          branchName,
          baseCommitOid,
          requireEmptySession: false,
        }),
    }
  }

  private async prepareManagedWorktree(
    projectId: string,
    input: { baseRef?: string | undefined; branchName?: string | undefined },
    allowBranchCollisionSuffix: boolean,
    fork?: CheckpointWorktreeInput,
  ): Promise<PreparedNewWorktree & { worktreePath: string }> {
    if (this.disposed) {
      throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
    }
    const project = this.options.projects.find(projectId)
    if (!project || project.archivedAt) {
      throw new SessionWorktreeError('VALIDATION', 'This Project is no longer available.')
    }
    const managedRoot = await this.managedRoots.resolveCreationRoot()

    return await this.runThrowingWithDeadline(
      SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      async (deadline) => {
        const signal = fork ? AbortSignal.any([deadline, fork.signal]) : deadline
        signal.throwIfAborted()
        let verifiedRoot
        try {
          verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal, {
            allowSubdirectory: true,
            requireCanonicalMatch: true,
          })
        } catch {
          throw new SessionWorktreeError(
            'VALIDATION',
            'Isolated worktrees require a valid, non-redirected Git repository.',
          )
        }

        const { baseRef, baseCommitOid } = fork
          ? await checkpointWorktreeBase(verifiedRoot, fork.checkpoint, signal)
          : await this.resolveBaseCommit(verifiedRoot.topLevel, input.baseRef, signal)

        if (isPathInsideRoot(managedRoot, verifiedRoot.topLevel)) {
          throw new SessionWorktreeError(
            'CONFLICT',
            'Managed worktrees cannot be created inside the source checkout.',
          )
        }
        const driverDisableArgs = await readRepoDriverDisableArgs(verifiedRoot.topLevel, signal)
        if ((await realpath(managedRoot)) !== managedRoot) throw archiveCheckoutPathConflict()

        let record: SessionWorktreeRecord | undefined
        let targetPath = ''
        for (let attempt = 0; attempt < 8; attempt += 1) {
          signal.throwIfAborted()
          const id = randomUUID()
          targetPath = join(managedRoot, 'w' + id.slice(0, 8))
          this.assertManagedPath(targetPath, managedRoot)
          if (this.options.worktrees.isCheckoutReserved(targetPath)) continue
          const candidate = this.options.worktrees.beginCreate({
            id,
            projectId,
            baseRef,
            baseCommitOid,
            canonicalPath: join(targetPath, ...repoPrefixSegments(verifiedRoot.repoPrefix)),
            location: {
              layoutVersion: 'flat-v2',
              managedRoot,
              checkoutTopLevel: targetPath,
            },
            branchName: input.branchName?.trim() || defaultBranchName(id),
            createdAt: new Date().toISOString(),
          })
          try {
            // oxlint-disable-next-line no-await-in-loop -- Only an exclusive mkdir can win a slot across profiles.
            await mkdir(targetPath, { mode: 0o700 })
            record = candidate
            break
          } catch (error) {
            this.options.worktrees.abortUnboundCreating(id)
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
          }
        }
        if (!record)
          throw new SessionWorktreeError('CONFLICT', 'No free worktree directory was available.')
        const worktreeId = record.id
        let reservation: BigIntStats | undefined
        const sameReservation = async () => {
          const current = await lstat(targetPath, { bigint: true })
          return (
            reservation !== undefined &&
            current.isDirectory() &&
            !current.isSymbolicLink() &&
            current.dev === reservation.dev &&
            current.ino === reservation.ino &&
            (await realpath(targetPath)) === targetPath &&
            isPathInsideRoot(targetPath, managedRoot)
          )
        }
        let worktreeAdded = false
        const rollback = async (): Promise<void> => {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 10_000)
          try {
            if (!ownsUnboundCreation(this.options.worktrees, record)) return
            if (!reservation) {
              // Initial stat failed before Git ran. Only an empty, non-redirected slot may be removed.
              if (!(await pathMissing(targetPath))) {
                if (
                  (await realpath(targetPath)) !== targetPath ||
                  !ownsUnboundCreation(this.options.worktrees, record)
                )
                  return
                await rmdir(targetPath)
              }
            } else if (!(await sameReservation())) return
            else if (worktreeAdded || !(await pathMissing(join(targetPath, '.git')))) {
              await removeUnboundCreation(
                this.options,
                record,
                verifiedRoot,
                targetPath,
                controller.signal,
                sameReservation,
              )
            } else {
              if (!ownsUnboundCreation(this.options.worktrees, record)) return
              await rmdir(targetPath)
            }
            if (await pathMissing(targetPath))
              this.options.worktrees.abortUnboundCreating(worktreeId)
          } catch {
            // Retain the creating row when physical cleanup or identity verification failed.
          } finally {
            clearTimeout(timer)
          }
        }

        try {
          reservation = await lstat(targetPath, { bigint: true })
          // Phase A: Under shared gitCommonDir lock, add locked empty worktree without checkout
          // and configure per-worktree cone sparse-checkout when the Project is a subdirectory.
          await this.options.lockPool.withSharedGitCommonDirLock(
            verifiedRoot.gitCommonDir,
            async () => {
              record.branchName = await resolveAvailableBranchName(
                verifiedRoot.topLevel,
                record,
                this.options.worktrees,
                allowBranchCollisionSuffix,
                signal,
              )
              if (!(await sameReservation())) throw archiveCheckoutPathConflict()
              await workspaceGitBuffer(
                [
                  ...driverDisableArgs,
                  'worktree',
                  'add',
                  '--no-checkout',
                  '--lock',
                  '--reason',
                  'pact-session-worktree',
                  '-b',
                  record.branchName,
                  '--',
                  targetPath,
                  baseCommitOid,
                ],
                verifiedRoot.topLevel,
                signal,
                { timeoutMs: 15_000 },
              )
              worktreeAdded = true
              if (!(await sameReservation())) throw archiveCheckoutPathConflict()
              const targetDriverDisableArgs = await readRepoDriverDisableArgs(targetPath, signal)
              if (verifiedRoot.repoPrefix !== '') {
                await this.configureSparseWorktreeCone(
                  targetPath,
                  verifiedRoot.repoPrefix,
                  targetDriverDisableArgs,
                  signal,
                  verifiedRoot.topLevel,
                )
              }
            },
            signal,
          )

          if (!(await sameReservation())) throw archiveCheckoutPathConflict()
          const canonicalTarget = targetPath
          const targetDriverDisableArgs = await readRepoDriverDisableArgs(canonicalTarget, signal)

          // Phase B: Under per-checkout lock (outside gitCommonDir lock!), populate working tree + copy .env*.
          const { canonicalScopePath, envCopy } = await this.options.lockPool.withCheckoutLock(
            canonicalTarget,
            async () =>
              await checkoutWorktreeContent(
                verifiedRoot,
                canonicalTarget,
                targetDriverDisableArgs,
                signal,
                false,
                fork
                  ? {
                      checkpoint: fork.checkpoint,
                      branchName: record.branchName,
                      storageRoot: this.options.storageRoot,
                      protectedDb: await this.options.workspaceChanges!.getProtectedLiveDbScope(),
                    }
                  : undefined,
              ),
            signal,
          )

          signal.throwIfAborted()
          if (fork && !(await sameReservation())) throw archiveCheckoutPathConflict()
          return {
            worktreeId,
            worktreePath: canonicalTarget,
            canonicalPath: canonicalScopePath,
            branchName: record.branchName,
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
    if (record.pendingDelivery)
      throw new SessionWorktreeError('WORKSPACE_BUSY', 'The worktree has a pending delivery.')
    if (record.status !== 'preserved') {
      throw new SessionWorktreeError(
        'CONFLICT',
        record.status === 'missing'
          ? 'This worktree directory is missing on disk and cannot be reused.'
          : 'This worktree is not available for reuse.',
      )
    }
    await this.assertManagedCheckoutAdmissible(record, {
      missingMessage: 'This worktree directory is missing on disk and cannot be reused.',
    })
    return record
  }

  reservePreservedWorktree(worktreeId: string) {
    if (this.operations.isWorktreeBusy(worktreeId))
      throw new SessionWorktreeError('WORKSPACE_BUSY', 'The workspace is busy.')
    return this.operations.beginLifecycle(undefined, worktreeId)
  }

  async inspectMainForWorktreePromotion(
    { sessionId, target }: SessionWorktreeInspectMainInput,
    onFingerprint?: (value: string) => void,
  ): Promise<RpcResult<SessionWorktreeMainInspection>> {
    return this.runWithDeadline(SESSION_WORKTREE_OPERATION_TIMEOUT_MS, async (signal) => {
      if (this.disposed)
        throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
      const { project, previous } = this.operations.bindingRoot(sessionId)
      if (previous) throw new SessionWorktreeError('CONFLICT', 'This Session is already isolated.')
      const preserved =
        target.mode === 'reuse'
          ? await this.assertPreservedWorktreeReady(project.id, target.worktreeId)
          : undefined
      const value = await inspectDirtyMain(
        project.directoryPath,
        target,
        preserved?.canonicalPath,
        signal,
        onFingerprint,
      )
      if (this.operations.bindingRoot(sessionId).previous)
        throw new SessionWorktreeError('CONFLICT', 'The Session workspace changed.')
      return { ok: true, value }
    })
  }

  hasActiveSwitchWrites(sessionId: string): boolean {
    const { project, previous } = this.operations.bindingRoot(sessionId)
    return switchRootsBusy(
      this.options,
      project.id,
      project.directoryPath,
      previous?.canonicalPath,
      previous?.checkoutTopLevel ?? undefined,
    )
  }

  workspaceTransitionAvailability(sessionId: string, queued?: WorktreeBindingOptions['queued']) {
    return this.operations.transitionScope(sessionId, queued).availability
  }

  private async exitSource(sessionId: string): Promise<ExitSource> {
    if (this.disposed)
      throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
    const { project, previous, session } = this.operations.bindingRoot(sessionId)
    if (
      previous?.status !== 'active' ||
      previous.projectId !== project.id ||
      previous.pendingDelivery
    )
      throw new SessionWorktreeError(
        'CONFLICT',
        'An active worktree without pending delivery is required.',
      )
    const location = await this.managedRoots.resolveExistingLocation(previous)
    return {
      options: this.options,
      sessionId,
      generation: session.workspaceGeneration ?? 0,
      record: previous,
      topLevel: location.checkoutTopLevel,
      projectDirectory: project.directoryPath,
      verifyDeletion: async (main, signal) => {
        const checked = await this.verifyManagedWorktreeForDeletion(
          previous,
          location,
          main,
          signal,
          false,
        )
        return checked.action === 'git_remove' && checked.state.scopeState === 'valid'
      },
    }
  }

  async inspectWorktreeForExit({
    sessionId,
  }: SessionWorktreeInspectExitInput): Promise<RpcResult<SessionWorktreeExitInspection>> {
    return this.runWithDeadline(SESSION_WORKTREE_OPERATION_TIMEOUT_MS, async (signal) => {
      const source = await this.exitSource(sessionId)
      return { ok: true, value: await inspectWorktreeForExitCore(source, signal) }
    })
  }

  /** Empty switches and settled transitions share one family reservation through publication. */
  async bindSessionWorktree(
    input: SessionWorktreeBindInput,
    options: WorktreeBindingOptions = {},
  ): Promise<RpcResult<SessionWorktreeMutationResult>> {
    const { sessionId, target, dirtyTransferMode = 'clean', expectedMainHeadOid } = input
    const deadline = performance.now() + SESSION_WORKTREE_OPERATION_TIMEOUT_MS
    let release: (() => void) | undefined
    let releasePrepared: (() => void) | undefined
    let prepared: PreparedNewWorktree | undefined
    let committed = false
    try {
      const source =
        target.mode === 'main' && target.exitAction ? await this.exitSource(sessionId) : undefined
      if (this.disposed)
        throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
      const binding = this.operations.beginBinding(input, options, source)
      release = binding.release
      const { session, project, previous, scope, promote } = binding
      if (options.inspectionFingerprint && target.mode === 'new')
        await this.runThrowingWithDeadline(LIST_OVERVIEW_TIMEOUT_MS, (signal) =>
          inspectDirtyMain(project.directoryPath, target, undefined, signal, (current) => {
            if (current !== options.inspectionFingerprint)
              throw new SessionWorktreeError(
                'CONFLICT',
                'Main or the requested branch changed after the switch was scheduled.',
              )
          }),
        )
      else if (expectedMainHeadOid)
        await this.runThrowingWithDeadline(LIST_OVERVIEW_TIMEOUT_MS, (signal) =>
          verifyMain(project.directoryPath, signal, expectedMainHeadOid),
        )
      const assertIdle = () => {
        options.assertCurrent?.()
        this.operations.assertFamilyIdle(scope.family)
      }
      assertIdle()
      let action: SessionControlActionSummary | undefined
      let removalFingerprint: string | undefined
      if (scope.availability === 'exit_to_main' && source && target.mode === 'main') {
        const changes = this.options.workspaceChanges
        if (!changes)
          throw new SessionWorktreeError(
            'RUNTIME_UNAVAILABLE',
            'Workspace checkpoint recording is unavailable.',
          )
        const assertReady = () => {
          assertIdle()
          assertSwitchRootsIdle(
            this.options,
            project.id,
            source.topLevel,
            source.record.canonicalPath,
            project.directoryPath,
          )
          this.operations.assertExitIdle(
            source.record.id,
            source.record.canonicalPath,
            source.topLevel,
          )
        }
        action = await this.runThrowingWithDeadline(
          deadline - performance.now(),
          async (signal) => {
            // Release the source checkout locks before withPromotionBaseline takes Main's lock.
            if (target.exitAction === 'remove') {
              const inspected = await inspectWorktreeForExitCore(source, signal)
              removalFingerprint = verifyExitRemoval(inspected, target)
            }
            let mainBranch: string | null = null
            assertReady()
            return changes.withPromotionBaseline(
              sessionId,
              session.projectId,
              project.directoryPath,
              signal,
              (saveBaseline) =>
                this.options.worktrees.exitToMain({
                  sessionId,
                  previous: source.record,
                  projectName: project.name,
                  mainBranch,
                  family: scope.family,
                  generation: scope.generation,
                  saveBaseline,
                  assertIdleInTx: assertReady,
                  queued: options.queued,
                  promotionSource: options.promotionSource,
                  onPromotedInTx: options.onPromotedInTx,
                }),
              async (root, _db, lockedSignal) => {
                assertReady()
                mainBranch = (await readHeadInfo(root.topLevel, lockedSignal)).branch
                if (mainBranch && mainBranch.length > SESSION_WORKTREE_BRANCH_LIMIT)
                  mainBranch = null
              },
            )
          },
        )
      } else if (target.mode === 'main') {
        this.options.worktrees.unbindEmptySessionToMain(sessionId, assertIdle)
      } else {
        if (promote && !this.options.workspaceChanges)
          throw new SessionWorktreeError(
            'RUNTIME_UNAVAILABLE',
            'Workspace checkpoint recording is unavailable.',
          )
        let checkout: SessionWorktreeRecord
        if (target.mode === 'reuse')
          checkout = await this.assertPreservedWorktreeReady(session.projectId, target.worktreeId)
        else {
          prepared = await this.prepareNewWorktree(
            session.projectId,
            target,
            options.allowBranchCollisionSuffix,
          )
          const row = this.options.worktrees.findById(prepared.worktreeId)
          if (!row || row.canonicalPath !== prepared.canonicalPath)
            throw archiveCheckoutPathConflict()
          checkout = row
          releasePrepared = this.operations.beginLifecycle(undefined, row.id)
        }
        const assertReady = () => {
          assertIdle()
          if (promote)
            assertSwitchRootsIdle(
              this.options,
              project.id,
              project.directoryPath,
              checkout.canonicalPath,
              checkout.checkoutTopLevel ?? undefined,
            )
          if (
            this.disposed ||
            checkout.pendingDelivery ||
            (!prepared &&
              this.options.hasActiveWorkInWorktree?.(checkout.id, checkout.canonicalPath))
          )
            throw new SessionWorktreeError('WORKSPACE_BUSY', 'The destination worktree is busy.')
        }
        if (!promote && expectedMainHeadOid)
          await this.runThrowingWithDeadline(LIST_OVERVIEW_TIMEOUT_MS, (signal) =>
            verifyMain(project.directoryPath, signal, expectedMainHeadOid),
          )
        assertReady()
        if (promote) {
          const changes = this.options.workspaceChanges!
          if (prepared)
            await this.assertManagedCheckoutAdmissible(checkout, {
              missingMessage: 'The destination checkout disappeared.',
            })
          const transfer =
            dirtyTransferMode === 'copy' || expectedMainHeadOid || options.inspectionFingerprint
              ? promotionTransfer(
                  project.directoryPath,
                  dirtyTransferMode,
                  expectedMainHeadOid,
                  options.inspectionFingerprint,
                  options.remoteRestricted,
                )
              : undefined
          const remaining = deadline - performance.now()
          if (remaining <= 0)
            throw new SessionWorktreeError('TIMEOUT', 'Workspace promotion timed out.')
          action = await this.runThrowingWithDeadline(remaining, (signal) =>
            changes.withPromotionBaseline(
              sessionId,
              session.projectId,
              checkout.canonicalPath,
              signal,
              (saveBaseline, copiedDirtyFileCount) =>
                this.options.worktrees.promoteFromMain({
                  sessionId,
                  family: scope.family,
                  generation: scope.generation,
                  target: checkout,
                  assertIdleInTx: assertReady,
                  saveBaseline,
                  copiedDirtyFileCount,
                  promotionSource: options.promotionSource,
                  queued: options.queued,
                  onPromotedInTx: options.onPromotedInTx,
                }),
              async (root, db, lockedSignal) => {
                assertReady()
                return transfer?.(root, db, lockedSignal)
              },
            ),
          )
        } else if (prepared) {
          this.options.worktrees.activateAndBindToSession({
            worktreeId: prepared.worktreeId,
            sessionId,
            canonicalPath: prepared.canonicalPath,
            branchName: prepared.branchName,
            baseCommitOid: prepared.baseCommitOid,
            requireEmptySession: true,
            assertIdleInTx: assertReady,
          })
        } else
          this.options.worktrees.attachPreservedToSession({
            worktreeId: checkout.id,
            sessionId,
            requireEmptySession: true,
            assertIdleInTx: assertReady,
          })
      }
      committed = true
      // Keep admission sealed through session-scoped adapter eviction. A failed subscriber cannot undo a commit.
      await this.operations.publishSwitch(scope.family, previous?.canonicalPath, action)
      if (action && source && removalFingerprint && target.mode === 'main') {
        const fingerprint = removalFingerprint
        try {
          const { record, topLevel } = source
          const evicted = (await this.options.evictWorktreeAdapters?.(topLevel)) ?? {
            drained: true,
          }
          const remaining = deadline - performance.now()
          if (evicted.drained && !this.disposed && remaining > 0) {
            assertSwitchRootsIdle(this.options, project.id, topLevel, record.canonicalPath)
            this.operations.assertExitIdle(record.id, record.canonicalPath, topLevel)
            options.assertPostCommitRemovalAllowed?.()
            await this.runThrowingWithDeadline(remaining, (signal) =>
              removeExitWorktreeCheckoutCore(
                source,
                target,
                fingerprint,
                signal,
                options.assertPostCommitRemovalAllowed,
              ),
            )
            const updated = this.options.worktrees.finalizeRemovedExitWorktree(record.id, action.id)
            if (updated) {
              action = updated
              this.options.onWorktreeStatusChanged?.(sessionId, updated)
            }
          }
        } catch {
          // Main is already authoritative. A retained checkout stays preserved across restart.
        }
      }
      const copiedEnvFiles = prepared?.copiedEnvFiles ?? []
      const skippedEnvSymlinks = prepared?.skippedEnvSymlinks ?? []
      return {
        ok: true,
        value: {
          change: {
            ...this.options.sessions.change(sessionId),
            ...(copiedEnvFiles.length ? { copiedEnvFiles } : {}),
            ...(skippedEnvSymlinks.length ? { skippedEnvSymlinks } : {}),
          },
          copiedEnvFiles,
          skippedEnvSymlinks,
          ...(action ? { promotionAction: action } : {}),
        },
      }
    } catch (error) {
      if (!committed && prepared) await prepared.rollback()
      return this.toRpcError(error, 'Couldn’t update the Session workspace.')
    } finally {
      releasePrepared?.()
      release?.()
    }
  }

  async archiveRestoreNeedsRebuild(sessionId: string): Promise<boolean> {
    const record = this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
    if (!record) return false
    if (record.status === 'removed' || record.status === 'creating') return true
    const root = await this.managedRoots.resolveExistingLocation(record)
    const checkout = root.checkoutTopLevel
    return await pathMissing(checkout)
  }

  async withArchiveRestoreCheckout<T>(
    sessionId: string,
    allowRebuild: boolean,
    commit: (verifiedWorktreeId?: string) => RpcResult<T>,
  ): Promise<RpcResult<T>> {
    const record = this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
    if (!record) return commit()
    if (this.disposed || this.isSessionWorkspaceBusy(sessionId)) {
      return this.toRpcError(
        new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'The Session workspace is busy. Check its saved state before retrying.',
          { messageKey: 'conversation.archive.busy' },
        ),
        '',
      )
    }
    const releaseMutation = this.operations.beginLifecycle(sessionId, record.id)
    try {
      if (record.status === 'removing' || record.pendingDelivery) {
        throw new SessionWorktreeError('CONFLICT', 'The worktree operation has not settled.', {
          messageKey: 'conversation.archive.busy',
        })
      }
      const owner = this.options.worktrees.findActiveOwnerSession(record.id)
      if (owner && owner.sessionId !== sessionId) {
        throw new SessionWorktreeError('CONFLICT', `This worktree is in use by “${owner.title}”.`, {
          messageKey: 'conversation.archive.worktree_owned',
          messageParams: { title: owner.title },
        })
      }
      if (this.options.hasActiveWorkInWorktree?.(record.id, record.canonicalPath)) {
        throw new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'Close worktree activity before restoring.',
          {
            messageKey: 'conversation.archive.busy',
          },
        )
      }
      const project = this.options.projects.find(record.projectId)
      if (!project || project.archivedAt) {
        throw new SessionWorktreeError('CONFLICT', 'This Project is archived or unavailable.')
      }
      const location = await this.managedRoots.resolveExistingLocation(record, {
        createIfMissing: allowRebuild,
      })
      return await this.runThrowingWithDeadline(
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
        async (signal) => {
          const verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal, {
            allowSubdirectory: true,
            requireCanonicalMatch: true,
          })
          const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
          const topLevel = state.worktreeTopLevel
          if (
            join(topLevel, ...repoPrefixSegments(verifiedRoot.repoPrefix)) !== record.canonicalPath
          ) {
            throw archiveCheckoutPathConflict()
          }
          await assertArchiveRestoreBranch(verifiedRoot.topLevel, record.branchName, signal)
          if (state.topLevelState !== 'missing' && record.status !== 'creating') {
            if (
              record.status === 'removed' ||
              state.scopeState !== 'valid' ||
              !(await this.verifyManagedWorktreeGitIdentity(record, state, signal))
            ) {
              throw archiveCheckoutPathConflict()
            }
            await assertArchiveRestoreHead(topLevel, record.branchName, signal)
            signal.throwIfAborted()
            return commit(record.id)
          }
          if (!allowRebuild) {
            throw new SessionWorktreeError(
              'CONTEXT_UNAVAILABLE',
              'The original worktree needs to be recreated.',
              { messageKey: 'conversation.archive.checkout_missing' },
            )
          }
          await this.rebuildArchiveCheckout(record, location, verifiedRoot, topLevel, signal)
          signal.throwIfAborted()
          return commit(record.id)
        },
      )
    } catch (error) {
      return this.toRpcError(error, 'Could not restore the original worktree.')
    } finally {
      releaseMutation()
    }
  }

  private async rebuildArchiveCheckout(
    record: SessionWorktreeRecord,
    location: SessionWorktreeLocation,
    project: VerifiedGitRoot,
    topLevel: string,
    signal: AbortSignal,
  ): Promise<void> {
    await this.options.lockPool.withCheckoutLock(
      topLevel,
      async () => {
        await this.options.lockPool.withSharedGitCommonDirLock(
          project.gitCommonDir,
          async () => {
            let state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
            if (state.topLevelState === 'missing') {
              await addArchiveRestoreWorktree({
                projectRoot: project.topLevel,
                topLevel,
                branchName: record.branchName,
                driverArgs: await readRepoDriverDisableArgs(project.topLevel, signal),
                markCreating: () => {
                  this.options.worktrees.updateStatus(record.id, 'creating')
                },
                signal,
              })
              state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
            } else if (record.status !== 'creating') {
              throw archiveCheckoutPathConflict()
            }
            if (
              state.scopeState === 'invalid' ||
              !(await this.verifyManagedWorktreeGitIdentity(record, state, signal))
            ) {
              throw archiveCheckoutPathConflict()
            }
            await assertArchiveRestoreHead(topLevel, record.branchName, signal)
            const inspectCheckout = () =>
              inspectInterruptedArchiveCheckout(
                project.topLevel,
                project.gitCommonDir,
                topLevel,
                record.branchName,
                signal,
              )
            if ((await inspectCheckout()) === 'uninitialized') {
              const targetArgs = await readRepoDriverDisableArgs(topLevel, signal)
              if (project.repoPrefix !== '') {
                await this.configureSparseWorktreeCone(
                  topLevel,
                  project.repoPrefix,
                  targetArgs,
                  signal,
                  project.topLevel,
                )
              }
              if ((await inspectCheckout()) === 'uninitialized') {
                await checkoutWorktreeContent(project, topLevel, targetArgs, signal, true)
              }
            }
            const finalState = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
            if (
              finalState.scopeState !== 'valid' ||
              !(await this.verifyManagedWorktreeGitIdentity(record, finalState, signal)) ||
              (await inspectCheckout()) !== 'complete'
            ) {
              throw archiveCheckoutPathConflict()
            }
            await assertArchiveRestoreHead(topLevel, record.branchName, signal)
            signal.throwIfAborted()
            this.options.worktrees.updateStatus(record.id, 'preserved')
          },
          signal,
        )
      },
      signal,
    )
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
    const releaseMutation = this.operations.beginLifecycle(rootSessionId, record.id)
    try {
      this.options.assertSessionIdleForWorkspaceSwitch?.(rootSessionId)
      const project = this.options.projects.find(record.projectId)
      if (!project || project.archivedAt) {
        return {
          ok: false,
          error: { code: 'VALIDATION', message: 'This Project is no longer available.' },
        }
      }
      const location = await this.managedRoots.resolveExistingLocation(record, {
        createIfMissing: true,
      })
      const wasCreatingStub = record.status === 'creating'
      const initialState = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
      const worktreeTopLevel = initialState.worktreeTopLevel

      if (!wasCreatingStub) {
        const preAction = await this.runThrowingWithDeadline(5_000, async (signal) =>
          this.decideExistingCheckoutRecreate(record, initialState, signal, {
            remoteRestricted: options?.remoteRestricted,
          }),
        )
        if (preAction === 'reactivate') {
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
      }

      const envCopy = await this.runThrowingWithDeadline(
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
        async (signal) => {
          const verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal, {
            allowSubdirectory: true,
            requireCanonicalMatch: true,
          })
          if (
            join(worktreeTopLevel, ...repoPrefixSegments(verifiedRoot.repoPrefix)) !==
            record.canonicalPath
          )
            throw archiveCheckoutPathConflict()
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
          await mkdir(resolve(worktreeTopLevel, '..'), { recursive: true, mode: 0o700 })

          let alreadyPresent = false
          let createdInThisCall = false
          let markedCreating = wasCreatingStub

          try {
            await this.options.lockPool.withSharedGitCommonDirLock(
              verifiedRoot.gitCommonDir,
              async () => {
                const lockedState = await inspectManagedWorktreeCheckout(
                  location,
                  record.canonicalPath,
                )
                if (!wasCreatingStub) {
                  const lockedAction = await this.decideExistingCheckoutRecreate(
                    record,
                    lockedState,
                    signal,
                    {
                      remoteRestricted: options?.remoteRestricted,
                      heldLockRepoTopLevel: verifiedRoot.topLevel,
                    },
                  )
                  if (lockedAction === 'reactivate') {
                    alreadyPresent = true
                    return
                  }
                }

                // Mark 'creating' before Phase A so a mid-Phase-B crash is cleaned up on startup
                // rather than falsely reactivating an empty --no-checkout directory.
                this.options.worktrees.updateStatus(record.id, 'creating')
                markedCreating = true

                // Locked worktrees are skipped by `git worktree prune` unless explicitly unlocked first.
                await workspaceGitBuffer(
                  ['worktree', 'unlock', '--', worktreeTopLevel],
                  verifiedRoot.topLevel,
                  signal,
                  { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                )
                if (wasCreatingStub && lockedState.topLevelState !== 'missing') {
                  const delCheck = await this.verifyManagedWorktreeForDeletion(
                    record,
                    location,
                    verifiedRoot,
                    signal,
                    true,
                  )
                  if (delCheck.action === 'git_remove') {
                    await workspaceGitBuffer(
                      ['worktree', 'remove', '--force', '--', worktreeTopLevel],
                      verifiedRoot.topLevel,
                      signal,
                      { timeoutMs: 5_000 },
                    )
                  } else if (delCheck.action === 'rmdir_empty') {
                    await rmdir(worktreeTopLevel)
                  } else if (delCheck.action === 'refuse') {
                    throw new SessionWorktreeError(
                      options?.remoteRestricted ? 'PERMISSION_DENIED' : 'CONFLICT',
                      'Existing directory at the worktree location could not be verified as an incomplete Pact worktree stub. Inspect or remove it manually before recreating.',
                    )
                  }
                }
                await workspaceGitBuffer(
                  ['worktree', 'prune', '--expire', 'now'],
                  verifiedRoot.topLevel,
                  signal,
                  { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                )
                await workspaceGitBuffer(
                  [
                    ...driverDisableArgs,
                    'worktree',
                    'add',
                    '--no-checkout',
                    '--lock',
                    '--reason',
                    'pact-session-worktree',
                    '--',
                    worktreeTopLevel,
                    record.branchName,
                  ],
                  verifiedRoot.topLevel,
                  signal,
                  { timeoutMs: 15_000 },
                )
                createdInThisCall = true
                const targetDriverDisableArgs = await readRepoDriverDisableArgs(
                  worktreeTopLevel,
                  signal,
                )
                if (verifiedRoot.repoPrefix !== '') {
                  await this.configureSparseWorktreeCone(
                    worktreeTopLevel,
                    verifiedRoot.repoPrefix,
                    targetDriverDisableArgs,
                    signal,
                    verifiedRoot.topLevel,
                  )
                }
              },
              signal,
            )

            if (alreadyPresent) {
              this.options.worktrees.updateStatus(record.id, 'active', { bumpCatalog: true })
              return { copiedEnvFiles: [] as string[], skippedEnvSymlinks: [] as string[] }
            }

            const canonicalTarget = await realpath(worktreeTopLevel)
            if (canonicalTarget !== worktreeTopLevel) throw archiveCheckoutPathConflict()
            this.assertManagedPath(canonicalTarget, location.managedRoot)
            const targetDriverDisableArgs = await readRepoDriverDisableArgs(canonicalTarget, signal)

            const { canonicalScopePath, envCopy: copied } =
              await this.options.lockPool.withCheckoutLock(
                canonicalTarget,
                async () =>
                  await checkoutWorktreeContent(
                    verifiedRoot,
                    canonicalTarget,
                    targetDriverDisableArgs,
                    signal,
                  ),
                signal,
              )
            this.options.worktrees.updateStatus(record.id, 'active', {
              canonicalPath: canonicalScopePath,
              bumpCatalog: true,
            })
            return copied
          } catch (error) {
            // Reconciliation verifies linked checkout ownership before removing any partial rebuild.
            if (createdInThisCall) throw error
            if (markedCreating) {
              this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
            }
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
      releaseMutation()
    }
  }

  async archiveRemovalTargetIntact(
    sessionId: string,
    expected: WorkspaceArchiveWorktreeInfo,
  ): Promise<boolean> {
    const record = this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
    const project = record ? this.options.projects.find(record.projectId) : undefined
    if (!record || !project) return false
    return this.runThrowingWithDeadline(ARCHIVE_INSPECT_TIMEOUT_MS, (signal) =>
      verifyArchiveRemovalTargetIntact({
        record,
        projectDirectoryPath: project.directoryPath,
        expected,
        resolveExistingLocation: () => this.managedRoots.resolveExistingLocation(record),
        verifyGitIdentity: (state, s) => this.verifyManagedWorktreeGitIdentity(record, state, s),
        signal,
      }),
    ).catch(() => false)
  }

  async inspectWorktreeForArchive(
    sessionId: string,
  ): Promise<WorkspaceArchiveWorktreeInfo | undefined> {
    const session = this.options.sessions.find(sessionId)
    if (!session || session.parentSessionId) return undefined
    const record = this.options.worktrees.findForSession(sessionId)
    if (!record || record.status === 'removed') return undefined

    let location: SessionWorktreeLocation
    try {
      location = await this.managedRoots.resolveExistingLocation(record)
    } catch {
      return {
        id: record.id,
        branchName: record.branchName,
        baseRef: record.baseRef,
        canonicalPath: record.canonicalPath,
        status: record.status,
        dirtyFileCount: null,
        aheadCommitCount: null,
        statusUnavailableReason: 'Worktree checkout root is currently unavailable.',
      }
    }
    const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
    if (state.topLevelState === 'missing') {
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
    if (state.topLevelState !== 'valid' || state.dotGitState !== 'valid') {
      return {
        id: record.id,
        branchName: record.branchName,
        baseRef: record.baseRef,
        canonicalPath: record.canonicalPath,
        status: record.status,
        dirtyFileCount: null,
        aheadCommitCount: null,
        statusUnavailableReason: 'Worktree checkout path could not be verified safely.',
      }
    }

    const inspectCwd = state.worktreeTopLevel
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ARCHIVE_INSPECT_TIMEOUT_MS)
    this.inflightControllers.add(controller)
    try {
      const ownedByProject = await this.verifyManagedWorktreeGitIdentity(
        record,
        state,
        controller.signal,
      )
      if (!ownedByProject) {
        return {
          id: record.id,
          branchName: record.branchName,
          baseRef: record.baseRef,
          canonicalPath: record.canonicalPath,
          status: record.status,
          dirtyFileCount: null,
          aheadCommitCount: null,
          statusUnavailableReason: 'Worktree Git ownership could not be verified for this Project.',
        }
      }
      const driverDisableArgs = await readRepoDriverDisableArgs(inspectCwd, controller.signal)
      const [head, statusRes, aheadCount, confirmedMergedOid] = await Promise.all([
        readHeadInfo(inspectCwd, controller.signal),
        workspaceGitBuffer(
          [
            ...driverDisableArgs,
            'status',
            '--porcelain=v1',
            '-z',
            '--untracked-files=all',
            '--ignore-submodules=none',
          ],
          inspectCwd,
          controller.signal,
          { maxOutputBytes: 1024 * 1024, timeoutMs: ARCHIVE_INSPECT_TIMEOUT_MS },
        ),
        readAheadCount(inspectCwd, record.baseRef, record.baseCommitOid, controller.signal),
        record.mergedCommitOid
          ? verifySquashMergedIntoBase(
              inspectCwd,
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
    const location = await this.managedRoots.resolveExistingLocation(record)
    const worktreeTopLevel = location.checkoutTopLevel

    if (
      this.options.hasActiveWorkInWorktree?.(record.id, record.canonicalPath) ||
      (worktreeTopLevel !== record.canonicalPath &&
        this.options.hasActiveWorkInWorktree?.(record.id, worktreeTopLevel))
    ) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'Active work or terminals are still using this worktree. Nothing was removed.',
      )
    }

    if (this.operations.activeWorktreeOps.has(record.id)) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'This worktree is currently busy. Try again in a moment.',
      )
    }
    const releaseMutation = this.operations.beginLifecycle(undefined, record.id, worktreeTopLevel)
    const previousStatus = record.status
    try {
      this.options.worktrees.updateStatus(record.id, 'removing')
      await this.runThrowingWithDeadline(SESSION_WORKTREE_OPERATION_TIMEOUT_MS, async (signal) => {
        const project = this.options.projects.find(record.projectId)
        let verifiedRoot: VerifiedGitRoot | undefined
        if (project) {
          try {
            verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, signal, {
              allowSubdirectory: true,
            })
          } catch {
            verifiedRoot = undefined
          }
        }

        const existsOnDisk = !(await pathMissing(worktreeTopLevel))
        const lockRoots = [...new Set([worktreeTopLevel, record.canonicalPath])].toSorted(
          (left, right) => (left < right ? -1 : left > right ? 1 : 0),
        )
        const runWithLocks = async (index: number, task: () => Promise<void>): Promise<void> => {
          const root = lockRoots[index]
          if (!root) return await task()
          return await this.options.lockPool.withCheckoutLock(
            root,
            () => runWithLocks(index + 1, task),
            signal,
          )
        }
        if (existsOnDisk) {
          await runWithLocks(0, async () => {
            const delCheck = await this.verifyManagedWorktreeForDeletion(
              record,
              location,
              verifiedRoot,
              signal,
              false,
            )
            if (delCheck.action === 'already_missing') return
            if (delCheck.action === 'git_remove' && verifiedRoot) {
              await this.options.lockPool.withSharedGitCommonDirLock(
                verifiedRoot.gitCommonDir,
                async () => {
                  await workspaceGitBuffer(
                    ['worktree', 'unlock', '--', worktreeTopLevel],
                    verifiedRoot.topLevel,
                    signal,
                    { allowedExitCodes: [0, 128], timeoutMs: 5_000 },
                  )
                  await workspaceGitBuffer(
                    ['worktree', 'remove', '--force', '--', worktreeTopLevel],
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
              return
            }
            throw new SessionWorktreeError(
              'CONFLICT',
              'Worktree directory ownership could not be verified as a linked Git worktree for this Project. Inspect or remove it manually before archiving.',
            )
          })
        } else if (verifiedRoot) {
          await this.options.lockPool.withSharedGitCommonDirLock(
            verifiedRoot.gitCommonDir,
            async () => {
              await workspaceGitBuffer(
                ['worktree', 'unlock', '--', worktreeTopLevel],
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

        if (!(await pathMissing(worktreeTopLevel))) {
          throw new SessionWorktreeError(
            'WORKSPACE_BUSY',
            'Worktree directory could not be removed completely. Close any external programs using it and try again.',
          )
        }
      })
    } catch (error) {
      // Never mark a worktree 'removed' while an unarchived session still owns it; transition to
      // 'missing' instead so the unarchived session fails closed and offers Recreate/Archive.
      if (await pathMissing(worktreeTopLevel)) {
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
      releaseMutation()
    }
  }

  private async reconcileRecord(record: SessionWorktreeRecord): Promise<void> {
    let location: SessionWorktreeLocation
    let worktreeTopLevel: string
    try {
      location = await this.managedRoots.resolveExistingLocation(record)
      worktreeTopLevel = location.checkoutTopLevel
    } catch {
      return
    }
    if (record.status === 'creating') {
      const owner = this.options.worktrees.findActiveOwnerSession(record.id)
      // An archived restore owns a bound checkout. A partial checkout must keep its evidence.
      if (!owner && this.options.worktrees.hasBoundSession(record.id)) return
      const cleaned = await this.cleanupOrphanCheckout(record, location)
      if (!cleaned) {
        // Leave pending 'creating' record intact when directory ownership could not be verified.
        return
      }
      if (!owner) {
        this.options.worktrees.abortUnboundCreating(record.id)
      } else {
        this.options.worktrees.updateStatus(record.id, 'missing')
      }
      return
    }
    if (record.status === 'removing') {
      const owner = this.options.worktrees.findActiveOwnerSession(record.id)
      if (await pathMissing(worktreeTopLevel)) {
        if (!(await this.cleanupOrphanCheckout(record, location, true))) return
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
        await this.cleanupOrphanCheckout(record, location)
        if (await pathMissing(worktreeTopLevel)) {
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
      const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
      if (state.topLevelState === 'missing') {
        this.options.worktrees.updateStatus(record.id, 'missing')
        return
      }
      // Repair linked .git pointer if needed (e.g. if project directory moved), without touching
      // or deleting a checkout whose registered subdirectory is missing or redirected.
      if (state.topLevelState === 'valid' && state.dotGitState === 'valid') {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 3_000)
        try {
          const valid = await this.verifyManagedWorktreeGitIdentity(
            record,
            state,
            controller.signal,
          )
          if (!valid) {
            await this.repairWorktreePointer(record.projectId, state.worktreeTopLevel)
          }
        } catch {
          // Leave existing checkout intact on transient startup probe failures.
        } finally {
          clearTimeout(timer)
        }
      }
    }
  }

  private async cleanupOrphanCheckout(
    record: SessionWorktreeRecord,
    location: SessionWorktreeLocation,
    missingOnly = false,
  ): Promise<boolean> {
    const worktreeTopLevel = location.checkoutTopLevel
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    try {
      const project = this.options.projects.find(record.projectId)
      const verifiedRoot = project
        ? await verifyGitWorktreeRoot(project.directoryPath, controller.signal, {
            allowSubdirectory: true,
            requireCanonicalMatch: true,
          }).catch(() => undefined)
        : undefined
      const unbound =
        record.status === 'creating' && !this.options.worktrees.hasBoundSession(record.id)
      const delCheck = await this.verifyManagedWorktreeForDeletion(
        record,
        location,
        verifiedRoot,
        controller.signal,
        record.status === 'creating',
      )
      if (unbound && !ownsUnboundCreation(this.options.worktrees, record)) return false
      if (delCheck.action === 'already_missing') {
        if (!verifiedRoot) return false
        const { topLevel, gitCommonDir } = verifiedRoot
        const { signal } = controller
        return await this.options.lockPool.withSharedGitCommonDirLock(
          gitCommonDir,
          async () => {
            const registered = (await readRegisteredWorktrees(topLevel, signal)).find((entry) =>
              samePathForPlatform(entry.path, worktreeTopLevel),
            )
            const stillMissing = async () =>
              (await pathMissing(worktreeTopLevel)) &&
              (!unbound || ownsUnboundCreation(this.options.worktrees, record))
            if (!registered) return stillMissing()
            const { facts } = registered
            if (
              !facts.includes(`branch refs/heads/${record.branchName}`) ||
              (unbound && !facts.includes(`HEAD ${record.baseCommitOid}`)) ||
              facts.some((f) => f.startsWith('locked') && f !== 'locked pact-session-worktree') ||
              !(await stillMissing())
            )
              return false
            if (facts.includes('locked pact-session-worktree'))
              await workspaceGitBuffer(
                ['worktree', 'unlock', '--', worktreeTopLevel],
                topLevel,
                signal,
              )
            if (!(await stillMissing())) return false
            await workspaceGitBuffer(
              ['worktree', 'remove', '--force', '--', worktreeTopLevel],
              topLevel,
              signal,
            )
            return stillMissing()
          },
          signal,
          'background',
        )
      }
      if (missingOnly) return false
      if (delCheck.action === 'rmdir_empty') {
        await rmdir(worktreeTopLevel).catch(() => undefined)
        return await pathMissing(worktreeTopLevel)
      }
      if (delCheck.action === 'git_remove' && verifiedRoot) {
        if (unbound) {
          await removeUnboundCreation(
            this.options,
            record,
            verifiedRoot,
            worktreeTopLevel,
            controller.signal,
          )
          return await pathMissing(worktreeTopLevel)
        }
        await this.options.lockPool.withSharedGitCommonDirLock(
          verifiedRoot.gitCommonDir,
          async () => {
            await workspaceGitBuffer(
              ['worktree', 'unlock', '--', worktreeTopLevel],
              verifiedRoot.topLevel,
              controller.signal,
              { allowedExitCodes: [0, 128], timeoutMs: 3_000 },
            ).catch(() => undefined)
            await workspaceGitBuffer(
              ['worktree', 'remove', '--force', '--', worktreeTopLevel],
              verifiedRoot.topLevel,
              controller.signal,
              { timeoutMs: 4_000 },
            ).catch(() => undefined)
          },
          controller.signal,
          'background',
        )
        return await pathMissing(worktreeTopLevel)
      }
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  private async assertManagedCheckoutAdmissible(
    record: SessionWorktreeRecord,
    options: { readonly missingMessage: string; readonly onMissing?: () => void },
  ): Promise<void> {
    const location = await this.managedRoots.resolveExistingLocation(record)
    const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
    if (state.topLevelState === 'missing') {
      this.options.worktrees.updateStatus(record.id, 'missing', { bumpCatalog: true })
      options.onMissing?.()
      throw new SessionWorktreeError('CONTEXT_UNAVAILABLE', options.missingMessage)
    }
    if (
      state.topLevelState === 'invalid' ||
      state.dotGitState === 'invalid' ||
      state.scopeState === 'invalid'
    ) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'This worktree directory was redirected or is no longer a valid Git worktree. Inspect it before continuing.',
      )
    }
    if (state.dotGitState !== 'valid' || state.scopeState !== 'valid') {
      throw new SessionWorktreeError(
        'CONFLICT',
        'This worktree checkout still exists on disk, but its registered project subdirectory or Git metadata is missing. Restore it in Terminal or remove the worktree intentionally before recreating.',
      )
    }
    const validIdentity = await this.runThrowingWithDeadline(3_000, async (signal) =>
      this.verifyManagedWorktreeGitIdentity(record, state, signal),
    )
    if (!validIdentity) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'This worktree’s Git identity does not match this Project. Inspect it in Terminal before continuing.',
      )
    }
  }

  private async decideExistingCheckoutRecreate(
    record: SessionWorktreeRecord,
    state: ManagedWorktreeCheckoutState,
    signal: AbortSignal,
    options: {
      readonly remoteRestricted?: boolean | undefined
      readonly heldLockRepoTopLevel?: string | undefined
    },
  ): Promise<'reactivate' | 'recreate'> {
    if (state.topLevelState === 'missing') return 'recreate'
    const denyCode = options.remoteRestricted ? 'PERMISSION_DENIED' : 'CONFLICT'
    if (
      state.topLevelState === 'valid' &&
      state.dotGitState === 'valid' &&
      state.scopeState === 'valid'
    ) {
      let verified = await this.verifyManagedWorktreeGitIdentity(record, state, signal)
      if (!verified) {
        if (options.heldLockRepoTopLevel) {
          await workspaceGitBuffer(
            ['worktree', 'repair', '--', state.worktreeTopLevel],
            options.heldLockRepoTopLevel,
            signal,
            { allowedExitCodes: [0, 128], timeoutMs: 4_000 },
          ).catch(() => undefined)
        } else {
          await this.repairWorktreePointer(record.projectId, state.worktreeTopLevel)
        }
        verified = await this.verifyManagedWorktreeGitIdentity(record, state, signal)
      }
      if (!verified) {
        throw new SessionWorktreeError(
          denyCode,
          'The existing worktree directory does not match this Project’s Git repository. Inspect it in Terminal before continuing.',
        )
      }
      return 'reactivate'
    }
    // Never unlock or recursively delete a live checkout directory when only its registered
    // subdirectory or Git metadata is missing/redirected.
    throw new SessionWorktreeError(
      denyCode,
      'The worktree checkout directory still exists on disk, but its registered project subdirectory or Git metadata is missing or redirected. Restore it in Terminal or remove the worktree intentionally before recreating.',
    )
  }

  /**
   * Shared pre-deletion ownership verifier for `recreateMissingWorktree`, `cleanupOrphanCheckout`,
   * and `removeWorktree`: refuses deleting symlinked/redirected paths or unowned directories.
   */
  private async verifyManagedWorktreeForDeletion(
    record: SessionWorktreeRecord,
    location: SessionWorktreeLocation,
    verifiedProjectRoot: VerifiedGitRoot | undefined,
    signal: AbortSignal,
    allowEmptyStub: boolean,
  ): Promise<{
    action: 'already_missing' | 'git_remove' | 'rmdir_empty' | 'refuse'
    state: ManagedWorktreeCheckoutState
  }> {
    const state = await inspectManagedWorktreeCheckout(location, record.canonicalPath)
    if (state.topLevelState === 'missing') {
      return { action: 'already_missing', state }
    }
    if (state.topLevelState !== 'valid') {
      return { action: 'refuse', state }
    }
    if (state.dotGitState === 'valid' && verifiedProjectRoot) {
      const owned = await this.verifyManagedWorktreeGitIdentity(record, state, signal)
      if (owned) {
        return { action: 'git_remove', state }
      }
      return { action: 'refuse', state }
    }
    if (allowEmptyStub && state.dotGitState === 'missing') {
      try {
        const entries = await readdir(state.worktreeTopLevel)
        if (entries.length === 0) {
          return { action: 'rmdir_empty', state }
        }
      } catch {
        // Fall through to refuse.
      }
    }
    return { action: 'refuse', state }
  }

  private async verifyManagedWorktreeGitIdentity(
    record: SessionWorktreeRecord,
    state: ManagedWorktreeCheckoutState,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (state.topLevelState !== 'valid' || state.dotGitState !== 'valid') return false
    const project = this.options.projects.find(record.projectId)
    if (!project) return false
    try {
      const inspectTarget =
        state.scopeState === 'valid' ? record.canonicalPath : state.worktreeTopLevel
      const [projectVerified, wtVerified] = await Promise.all([
        verifyGitWorktreeRoot(project.directoryPath, signal, {
          allowSubdirectory: true,
          requireCanonicalMatch: true,
        }),
        verifyGitWorktreeRoot(inspectTarget, signal, {
          allowSubdirectory: true,
          requireCanonicalMatch: true,
        }),
      ])
      if (
        wtVerified.topLevel !== state.worktreeTopLevel ||
        wtVerified.gitCommonDir !== projectVerified.gitCommonDir ||
        wtVerified.gitDir === projectVerified.gitDir
      ) {
        return false
      }
      if (
        !(await verifyWorktreeBidirectionalOwnership(state.worktreeTopLevel, wtVerified.gitDir))
      ) {
        return false
      }
      if (state.scopeState === 'valid') {
        return (
          wtVerified.scopeRoot === record.canonicalPath &&
          wtVerified.repoPrefix === projectVerified.repoPrefix
        )
      }
      return true
    } catch {
      return false
    }
  }

  private async repairWorktreePointer(projectId: string, canonicalPath: string): Promise<void> {
    const project = this.options.projects.find(projectId)
    if (!project) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    try {
      const verifiedRoot = await verifyGitWorktreeRoot(project.directoryPath, controller.signal, {
        allowSubdirectory: true,
      }).catch(() => undefined)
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

  /**
   * Configures per-worktree cone sparse-checkout under the shared `gitCommonDir` lock BEFORE
   * `reset --hard`, so `[extensions] worktreeConfig = true` writes never race across concurrent
   * worktrees and large Monorepos only materialize ancestor files + the target subdirectory.
   */
  private async configureSparseWorktreeCone(
    worktreeTopLevel: string,
    repoPrefix: string,
    driverDisableArgs: readonly string[],
    signal: AbortSignal,
    sourceRepoTopLevel: string,
  ): Promise<void> {
    const repoPrefixNoSlash = repoPrefix.endsWith('/') ? repoPrefix.slice(0, -1) : repoPrefix
    if (
      !repoPrefixNoSlash ||
      repoPrefixNoSlash.startsWith('"') ||
      /[\r\n\0]/u.test(repoPrefixNoSlash)
    ) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'This subdirectory path contains characters unsupported by Git sparse-checkout.',
      )
    }
    try {
      // `init --cone` + `set -- <dir>` works across Git >= 2.25 (not just 2.37+ `set --cone`).
      await workspaceGitBuffer(
        [...driverDisableArgs, 'sparse-checkout', 'init', '--cone'],
        worktreeTopLevel,
        signal,
        { timeoutMs: 15_000, excludeRoots: [sourceRepoTopLevel] },
      )
      await workspaceGitBuffer(
        [...driverDisableArgs, 'sparse-checkout', 'set', '--', repoPrefixNoSlash],
        worktreeTopLevel,
        signal,
        { timeoutMs: 15_000, excludeRoots: [sourceRepoTopLevel] },
      )
    } catch (error) {
      if (signal.aborted) throw error
      const msg = error instanceof Error ? error.message : ''
      if (/is not a git command|unknown option/iu.test(msg)) {
        throw new SessionWorktreeError(
          'VALIDATION',
          'Isolated worktrees for Monorepo subdirectories require Git 2.25 or newer with sparse-checkout support.',
        )
      }
      throw error
    }
  }

  private assertManagedPath(targetPath: string, managedRoot: string): void {
    const normalized = resolve(targetPath)
    if (
      samePathForPlatform(normalized, managedRoot) ||
      !isPathInsideRoot(normalized, managedRoot)
    ) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'Worktree path lies outside Pact’s managed worktrees directory.',
      )
    }
  }

  private async resolveBaseCommit(
    topLevel: string,
    requestedBaseRef: string | undefined,
    signal: AbortSignal,
  ): Promise<{ baseRef: string; baseCommitOid: string }> {
    const headInfo = await readHeadInfo(topLevel, signal)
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
      return {
        ok: false,
        error: { code: error.code, message: error.message, ...error.presentation },
      }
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
