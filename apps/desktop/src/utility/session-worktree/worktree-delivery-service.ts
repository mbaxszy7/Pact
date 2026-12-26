import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { relative } from 'node:path'

import {
  SESSION_WORKTREE_BRANCH_LIMIT,
  SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
  SESSION_WORKTREE_PATH_LIMIT,
  validateRemoteWorkspaceRelativePath,
  WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT,
  WORKTREE_DELIVERY_STATUS_BYTES,
  worktreeCommitInputSchema,
  worktreeCommitResultSchema,
  worktreeDeliveryInspectInputSchema,
  worktreeDeliveryStatusSchema,
  worktreeSquashMergeInputSchema,
  worktreeSquashMergeResultSchema,
  worktreeUndoMergeInputSchema,
  worktreeUndoMergeResultSchema,
  type RpcResult,
  type WorktreeCommitInput,
  type WorktreeCommitResult,
  type WorktreeDeliveryInspectInput,
  type WorktreeDeliveryMergeBlockCode,
  type WorktreeDeliveryMergeState,
  type WorktreeDeliveryStatus,
  type WorktreeSquashMergeInput,
  type WorktreeSquashMergeResult,
  type WorktreeUndoMergeInput,
  type WorktreeUndoMergeResult,
} from '@pact/contracts'
import {
  type ProjectCatalogRepository,
  type SessionRepository,
  type SessionWorktreeMergeReceipt,
  type SessionWorktreeRecord,
  type SessionWorktreeRepository,
} from '@pact/persistence'

import { clearRawBlobCache, verifyGitWorktreeRoot } from '../workspace-changes/git-checkpoint-store'
import { GitLockPool } from '../workspace-changes/git-lock-pool'
import {
  isPathInsideRoot,
  workspaceGitBuffer,
  WorkspaceGitTimeoutError,
} from '../workspace-changes/workspace-git'
import {
  SessionWorktreeError,
  verifyWorktreeBidirectionalOwnership,
  type SessionWorktreeManager,
} from './session-worktree-manager'
import {
  applySafeMainCheckoutTransition,
  detectInProgressGitOperation,
  detectOutOfConeSparseAddRejection,
  detectRequiredContentFilter,
  DURABLE_GIT_WRITE_ARGS,
  isCommitAncestorStrict,
  isDirectory,
  isValidOid,
  parseGitVersion,
  parseMergeTreeOutputZ,
  publishIsolatedWorktreeCommit,
  readAheadBehindStrict,
  readHeadAndBranch,
  readLatestSubject,
  readLocalBranchOid,
  readNaturalMergeBaseStrict,
  readPerCwdDriverDisableArgs,
  readPorcelainStatus,
  readTreeOid,
  resolveLocalGitAuthor,
  runMergeTreePreflight,
  SAFE_WRITE_CONFIG_ARGS,
  sanitizeCommitDefault,
  shortOid,
  SPARSE_OUT_OF_CONE_COMMIT_BLOCK_REASON,
  supportsMergeTreeMergeBase,
  supportsModernMergeTree,
  toAppError,
  truncateContractText,
  type GitVersionInfo,
  type ResolvedGitAuthor,
} from './worktree-delivery-git'

export { parseMergeTreeOutputZ }

const POST_PUBLISH_REFRESH_TIMEOUT_MS = 5_000

export interface WorktreeDeliveryServiceOptions {
  readonly projects: ProjectCatalogRepository
  readonly sessions: SessionRepository
  readonly worktrees: SessionWorktreeRepository
  readonly manager: SessionWorktreeManager
  readonly lockPool: GitLockPool
  readonly isQuitSealed?: () => boolean
  readonly isSessionBlockedByArchive?: (sessionId: string) => boolean
  readonly hasActiveWorkInRoot?: (projectId: string, canonicalRoot: string) => boolean
  readonly onWorktreeChanged?: (rootSessionId: string) => void
}

interface ResolvedCheckoutLockIdentity {
  readonly scopeRoot: string
  readonly topLevel: string
  readonly gitDir: string
  readonly gitCommonDir: string
  readonly repoPrefix: string
  readonly rootDevice: string | null
  readonly rootInode: string | null
  readonly lockRoots: readonly string[]
}

interface LockedTargetIdentity {
  readonly rootSessionId: string
  readonly projectId: string
  readonly worktreeId: string
  readonly persistedProjectPath: string
  readonly persistedCanonicalPath: string
  readonly operationToken: symbol
  readonly holdsMainCheckoutLock: boolean
  readonly mainLockIdentity?: ResolvedCheckoutLockIdentity
  readonly worktreeLockIdentity?: ResolvedCheckoutLockIdentity
  readonly lockedRoots: ReadonlySet<string>
}

interface InspectedDeliveryContext {
  status: WorktreeDeliveryStatus
  rawWorktreeBranch: string
  rawBaseRef: string
  repoPrefix: string
  mainRoot: string
  mainGitDir: string
  worktreeRoot: string
  worktreeGitDir: string
  gitCommonDir: string
  mainDriverDisableArgs: string[]
  wtDriverDisableArgs: string[]
  commitAuthor: ResolvedGitAuthor | null
  mergeAuthor: ResolvedGitAuthor | null
  followupMergeBaseOid: string | undefined
  worktreeRecord: SessionWorktreeRecord
  rootSessionId: string
  gitVersion: GitVersionInfo | null
  baseIsAncestorOfWorktree: boolean
}

function matchesLockedCheckoutIdentity(
  verified: {
    readonly scopeRoot: string
    readonly topLevel: string
    readonly gitDir: string
    readonly gitCommonDir: string
    readonly repoPrefix: string
    readonly rootDevice: string | null
    readonly rootInode: string | null
  },
  expected: ResolvedCheckoutLockIdentity,
  lockedRoots: ReadonlySet<string>,
): boolean {
  return (
    verified.scopeRoot === expected.scopeRoot &&
    verified.topLevel === expected.topLevel &&
    verified.gitDir === expected.gitDir &&
    verified.gitCommonDir === expected.gitCommonDir &&
    verified.repoPrefix === expected.repoPrefix &&
    verified.rootDevice === expected.rootDevice &&
    verified.rootInode === expected.rootInode &&
    lockedRoots.has(verified.topLevel) &&
    lockedRoots.has(verified.scopeRoot)
  )
}

function isWithinInitialSparseCone(relPath: string, repoPrefix: string): boolean {
  if (!repoPrefix) return true
  if (relPath.startsWith(repoPrefix)) return true
  const lastSlash = relPath.lastIndexOf('/')
  if (lastSlash < 0) return true
  const parentPrefix = relPath.slice(0, lastSlash + 1)
  return repoPrefix.startsWith(parentPrefix)
}

function assertRemotePathWithinRepoPrefix(relPath: string, repoPrefix: string): void {
  const fullCheck = validateRemoteWorkspaceRelativePath(relPath)
  if (!fullCheck.ok) {
    throw new SessionWorktreeError('PERMISSION_DENIED', fullCheck.reason)
  }
  if (!repoPrefix) return
  if (!relPath.startsWith(repoPrefix)) {
    throw new SessionWorktreeError(
      'PERMISSION_DENIED',
      `Remote Git operations cannot modify “${relPath}” outside this Project’s registered subdirectory.`,
    )
  }
  const subPath = relPath.slice(repoPrefix.length)
  const subCheck = validateRemoteWorkspaceRelativePath(subPath)
  if (!subCheck.ok) {
    throw new SessionWorktreeError('PERMISSION_DENIED', subCheck.reason)
  }
}

function buildMergeReceipt(record: SessionWorktreeRecord): SessionWorktreeMergeReceipt | null {
  if (!record.preMergeBaseOid || !record.mergedCommitOid || !record.mergedAt) return null
  return {
    preMergeBaseOid: record.preMergeBaseOid,
    mergedCommitOid: record.mergedCommitOid,
    mergedWorktreeHeadOid: record.mergedWorktreeHeadOid,
    mergedAt: record.mergedAt,
  }
}

/**
 * Sole Utility-process owner for Phase 3B Worktree Local Delivery:
 * - Purely offline (`GIT_ALLOW_PROTOCOL=''`, `GIT_CONFIG_GLOBAL=/dev/null`, no hooks, no GPG, `shell: false`).
 * - Resolves local/global Git author read-only per target checkout and injects via allowlisted env vars.
 * - Strictly respects `GitLockPool` lock order: ordered `checkoutLock(s)` -> leaf `sharedGitCommonDirLock` -> `gitChildSlot`.
 * - Durable intent persistence + safe kernel-atomic checkout transitions + isolated `GIT_INDEX_FILE` commits.
 */
export class WorktreeDeliveryService {
  private disposed = false
  private cachedGitVersion: GitVersionInfo | undefined
  private readonly readControllers = new Set<AbortController>()
  private readonly activeWriteWorktrees = new Map<string, number>()

  constructor(private readonly options: WorktreeDeliveryServiceOptions) {}

  hasActiveWriteForWorktree(worktreeId: string): boolean {
    return (this.activeWriteWorktrees.get(worktreeId) ?? 0) > 0
  }

  /** Immediately aborts in-flight read-only inspections so shutdown never waits on slow Git reads. */
  cancelReadOperations(): void {
    for (const controller of this.readControllers) {
      controller.abort(new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.'))
    }
    this.readControllers.clear()
  }

  dispose(): void {
    this.disposed = true
    this.cancelReadOperations()
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new SessionWorktreeError('RUNTIME_UNAVAILABLE', 'Pact is shutting down.')
    }
  }

  private assertWriteAdmitted(rootSessionId: string): void {
    this.assertNotDisposed()
    if (this.options.isQuitSealed?.()) {
      throw new SessionWorktreeError(
        'RUNTIME_UNAVAILABLE',
        'Pact is preparing to quit. New Git write operations are paused.',
      )
    }
    if (this.options.isSessionBlockedByArchive?.(rootSessionId)) {
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'This Session is currently being archived. Wait for archiving to settle.',
      )
    }
  }

  private beginWriteRegistration(input: {
    rootSessionId: string
    projectId: string
    worktreeId: string
    affectedRoots: readonly string[]
  }): { token: symbol; release: () => void } {
    const { worktreeId } = input
    this.activeWriteWorktrees.set(worktreeId, (this.activeWriteWorktrees.get(worktreeId) ?? 0) + 1)
    const managerHandle = this.options.manager.beginExternalOperation(input)
    let released = false
    return {
      token: managerHandle.token,
      release: () => {
        if (released) return
        released = true
        const next = (this.activeWriteWorktrees.get(worktreeId) ?? 1) - 1
        if (next <= 0) this.activeWriteWorktrees.delete(worktreeId)
        else this.activeWriteWorktrees.set(worktreeId, next)
        managerHandle.release()
      },
    }
  }

  /** Caches only valid parsed Git versions; transient failures remain uncached so callers can retry. */
  private async getGitVersion(cwd: string, signal: AbortSignal): Promise<GitVersionInfo | null> {
    if (this.cachedGitVersion !== undefined) return this.cachedGitVersion
    try {
      const result = await workspaceGitBuffer(['--version'], cwd, signal, {
        timeoutMs: 3_000,
        maxOutputBytes: 4096,
      })
      const parsed = parseGitVersion(result.stdout.toString('utf8'))
      if (parsed) this.cachedGitVersion = parsed
      return parsed
    } catch {
      return null
    }
  }

  private resolveTargetContext(
    sessionId: string,
    expectedWorktreeId?: string,
  ): {
    rootSessionId: string
    sessionTitle: string
    projectId: string
    projectDirectory: string
    worktree: SessionWorktreeRecord
  } {
    const session = this.options.sessions.find(sessionId)
    if (!session || session.status === 'archived') {
      throw new SessionWorktreeError('VALIDATION', 'Session is unavailable.')
    }
    if (session.parentSessionId) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'Worktree delivery is only available on the root Session, not Side chats.',
      )
    }
    const project = this.options.projects.find(session.projectId)
    if (!project || project.archivedAt || project.kind !== 'git') {
      throw new SessionWorktreeError('VALIDATION', 'Project is not an active Git repository.')
    }
    const worktree = this.options.worktrees.findForSession(session.id, { includeRemoved: true })
    if (!worktree) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'This Session is running in the Main directory rather than an isolated worktree.',
      )
    }
    if (expectedWorktreeId && worktree.id !== expectedWorktreeId) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'This Session’s worktree binding changed. Refresh before retrying.',
      )
    }
    return {
      rootSessionId: session.id,
      sessionTitle: session.title,
      projectId: project.id,
      projectDirectory: project.directoryPath,
      worktree,
    }
  }

  private async withOrderedCheckoutLocks<T>(
    roots: readonly string[],
    signal: AbortSignal,
    task: () => Promise<T>,
  ): Promise<T> {
    const ordered = [...new Set(roots)].toSorted((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    )
    const runAt = (index: number): Promise<T> => {
      const root = ordered[index]
      if (!root) return task()
      return this.options.lockPool.withCheckoutLock(root, () => runAt(index + 1), signal)
    }
    return runAt(0)
  }

  /**
   * Reconciles a previously persisted `pendingDelivery` intent against actual Git state on `mainRoot`.
   * Never replays writes: only finalizes SQLite if the target ref + clean checkout unambiguously
   * match `newOid` or `oldOid`, otherwise preserves recovery state and blocks further delivery writes.
   */
  private async reconcilePendingDelivery(
    wt: SessionWorktreeRecord,
    mainRoot: string,
    mainGitDir: string,
    mainDriverDisableArgs: readonly string[],
    signal: AbortSignal,
  ): Promise<{ record: SessionWorktreeRecord; recoveryRequiredReason: string | null }> {
    const pending = wt.pendingDelivery
    if (!pending) return { record: wt, recoveryRequiredReason: null }

    if (pending.mainRoot !== mainRoot || pending.mainGitDir !== mainGitDir) {
      return {
        record: wt,
        recoveryRequiredReason: `A previous ${pending.kind === 'squash' ? 'squash merge' : 'undo merge'} on ${pending.baseRef} recorded a different Main checkout path. Inspect the Main directory in Terminal before continuing.`,
      }
    }

    const [liveHead, liveBranchOid, liveStatus] = await Promise.all([
      readHeadAndBranch(mainRoot, signal),
      readLocalBranchOid(mainRoot, pending.baseRef, signal),
      readPorcelainStatus(mainRoot, mainDriverDisableArgs, signal, 'none'),
    ])

    if (
      liveBranchOid === pending.newOid &&
      liveHead.symbolicRef === pending.targetRef &&
      liveHead.headOid === pending.newOid &&
      liveStatus.total === 0
    ) {
      const updated =
        pending.kind === 'squash'
          ? this.options.worktrees.recordMergeResult(wt.id, {
              preMergeBaseOid: pending.oldOid,
              mergedCommitOid: pending.newOid,
              mergedWorktreeHeadOid: pending.worktreeHeadOid,
              mergedAt: pending.startedAt,
              previousMerge: pending.previousMerge,
              expectedPendingOperationId: pending.operationId,
            })
          : this.options.worktrees.clearMergeResult(wt.id, {
              restorePreviousMerge: pending.previousMerge,
              expectedPendingOperationId: pending.operationId,
              deliveredAt: pending.startedAt,
            })
      return { record: updated ?? wt, recoveryRequiredReason: null }
    }

    if (
      liveBranchOid === pending.oldOid &&
      liveHead.symbolicRef === pending.targetRef &&
      liveHead.headOid === pending.oldOid &&
      liveStatus.total === 0
    ) {
      const updated = this.options.worktrees.setPendingDelivery(wt.id, null, pending.operationId)
      return { record: updated ?? wt, recoveryRequiredReason: null }
    }

    return {
      record: wt,
      recoveryRequiredReason: `A previous ${pending.kind === 'squash' ? 'squash merge' : 'undo merge'} on ${pending.baseRef} did not finish cleanly. Inspect the Main directory in Terminal and ensure it is clean before continuing.`,
    }
  }

  private async inspectDeliveryUnlocked(
    sessionId: string,
    signal: AbortSignal,
    lockedTarget?: LockedTargetIdentity,
  ): Promise<InspectedDeliveryContext> {
    const batch = new AbortController()
    try {
      return await this.readDeliveryContext(
        sessionId,
        AbortSignal.any([signal, batch.signal]),
        lockedTarget,
      )
    } finally {
      // Promise.all rejects on the first failure. Cancel queued siblings and drain spawned children.
      batch.abort()
    }
  }

  private async readDeliveryContext(
    sessionId: string,
    signal: AbortSignal,
    lockedTarget?: LockedTargetIdentity,
  ): Promise<InspectedDeliveryContext> {
    const deadline = performance.now() + SESSION_WORKTREE_OPERATION_TIMEOUT_MS
    // The caller's signal also caps nested inspections and the shorter post-publish refresh.
    const statusTimeout = () => Math.min(18_000, Math.ceil(deadline - performance.now()))
    const ctx = this.resolveTargetContext(sessionId, lockedTarget?.worktreeId)
    let wt = ctx.worktree
    if (
      lockedTarget &&
      (wt.id !== lockedTarget.worktreeId ||
        wt.canonicalPath !== lockedTarget.persistedCanonicalPath ||
        ctx.projectId !== lockedTarget.projectId ||
        ctx.projectDirectory !== lockedTarget.persistedProjectPath)
    ) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'Session workspace identity changed while acquiring locks. Refresh and try again.',
      )
    }

    let canonicalProjectPath: string
    try {
      canonicalProjectPath = await realpath(ctx.projectDirectory)
    } catch {
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'Project directory is no longer available on disk.',
      )
    }
    if (canonicalProjectPath !== ctx.projectDirectory) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Project directory was redirected away from its persisted canonical path.',
      )
    }
    const mainVerified = await verifyGitWorktreeRoot(canonicalProjectPath, signal, {
      allowSubdirectory: true,
    })
    if (canonicalProjectPath !== mainVerified.scopeRoot) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Project directory does not match its verified Git checkout root.',
      )
    }
    if (
      lockedTarget?.mainLockIdentity &&
      !matchesLockedCheckoutIdentity(
        mainVerified,
        lockedTarget.mainLockIdentity,
        lockedTarget.lockedRoots,
      )
    ) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'Main checkout identity changed while acquiring locks. Refresh and try again.',
      )
    }
    const mainRoot = mainVerified.topLevel
    const mainDriverDisableArgs = await readPerCwdDriverDisableArgs(mainRoot, signal)
    const fallbackTitle =
      ctx.sessionTitle && ctx.sessionTitle !== 'New session' ? ctx.sessionTitle : wt.branchName

    const wtExists = wt.status === 'active' && (await isDirectory(wt.canonicalPath))
    if (!wtExists) {
      if (lockedTarget?.worktreeLockIdentity) {
        throw new SessionWorktreeError(
          'CONFLICT',
          'Worktree checkout became unavailable while acquiring locks. Refresh and try again.',
        )
      }
      const status = buildBoundedWorktreeDeliveryStatus({
        sessionId: ctx.rootSessionId,
        worktreeId: wt.id,
        branchName: wt.branchName,
        baseRef: wt.baseRef,
        worktreePath: wt.canonicalPath,
        worktreeStatus: wt.status === 'active' ? 'missing' : wt.status,
        dirtyFileCount: 0,
        modifiedCount: 0,
        addedCount: 0,
        deletedCount: 0,
        aheadCommitCount: 0,
        behindCommitCount: 0,
        worktreeHeadOid: null,
        baseHeadOid: null,
        mainCurrentBranch: null,
        mainDetachedCommit: null,
        mainDirtyFileCount: 0,
        authorConfigured: false,
        authorName: null,
        authorEmail: null,
        mergeState: 'none',
        preMergeBaseOid: wt.preMergeBaseOid,
        mergedCommitOid: wt.mergedCommitOid,
        mergedAt: wt.mergedAt,
        canCommit: false,
        commitBlockReason: 'This Session’s worktree directory is missing on disk.',
        canSquashMerge: false,
        mergeBlockCode: 'worktree_missing',
        mergeBlockReason: 'This Session’s worktree directory is missing on disk.',
        conflictPaths: [],
        canUndoMerge: false,
        undoBlockReason: 'Worktree is unavailable.',
        defaultCommitMessage: sanitizeCommitDefault(fallbackTitle),
      })
      return {
        status,
        rawWorktreeBranch: wt.branchName,
        rawBaseRef: wt.baseRef,
        repoPrefix: mainVerified.repoPrefix,
        mainRoot,
        mainGitDir: mainVerified.gitDir,
        worktreeRoot: wt.canonicalPath,
        worktreeGitDir: '',
        gitCommonDir: mainVerified.gitCommonDir,
        mainDriverDisableArgs,
        wtDriverDisableArgs: [],
        commitAuthor: null,
        mergeAuthor: null,
        followupMergeBaseOid: undefined,
        worktreeRecord: wt,
        rootSessionId: ctx.rootSessionId,
        gitVersion: null,
        baseIsAncestorOfWorktree: false,
      }
    }

    const canonicalWorktreePath = await realpath(wt.canonicalPath)
    if (canonicalWorktreePath !== wt.canonicalPath) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Worktree path was redirected away from its persisted canonical path.',
      )
    }
    const wtVerified = await verifyGitWorktreeRoot(canonicalWorktreePath, signal, {
      allowSubdirectory: true,
    })
    if (
      canonicalWorktreePath !== wtVerified.scopeRoot ||
      wtVerified.scopeRoot !== wt.canonicalPath
    ) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Worktree path was redirected away from its verified Git checkout root.',
      )
    }
    if (wtVerified.repoPrefix !== mainVerified.repoPrefix) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Worktree subdirectory scope does not match this Project’s repository path.',
      )
    }
    if (wtVerified.gitCommonDir !== mainVerified.gitCommonDir) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Worktree does not belong to this Project’s Git repository.',
      )
    }
    if (
      wtVerified.topLevel === mainVerified.topLevel ||
      wtVerified.gitDir === mainVerified.gitDir ||
      !(await verifyWorktreeBidirectionalOwnership(wtVerified.topLevel, wtVerified.gitDir))
    ) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Worktree path does not match an isolated linked worktree owned by this directory.',
      )
    }
    if (
      lockedTarget?.worktreeLockIdentity &&
      !matchesLockedCheckoutIdentity(
        wtVerified,
        lockedTarget.worktreeLockIdentity,
        lockedTarget.lockedRoots,
      )
    ) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'Worktree checkout identity changed while acquiring locks. Refresh and try again.',
      )
    }
    const worktreeRoot = wtVerified.topLevel
    const wtDriverDisableArgs = await readPerCwdDriverDisableArgs(worktreeRoot, signal)

    // Reconcile any prior interrupted delivery intent ONLY when we own the Main checkout lock
    // (squash/undo) or no live delivery/external operation is touching this worktree or Main root.
    let recoveryRequiredReason: string | null = null
    if (wt.pendingDelivery) {
      const canReconcilePending = lockedTarget
        ? lockedTarget.holdsMainCheckoutLock
        : !this.hasActiveWriteForWorktree(wt.id) &&
          !this.options.manager.hasActiveOperationOverlappingRoot(mainRoot)
      if (canReconcilePending) {
        const prevPending = wt.pendingDelivery
        const reconciled = await this.reconcilePendingDelivery(
          wt,
          mainRoot,
          mainVerified.gitDir,
          mainDriverDisableArgs,
          signal,
        )
        wt = reconciled.record
        recoveryRequiredReason = reconciled.recoveryRequiredReason
        if (prevPending && !wt.pendingDelivery) {
          this.options.onWorktreeChanged?.(ctx.rootSessionId)
        }
      }
    }

    const [wtHeadInfo, wtStatus, baseHeadOid, wtInProgress] = await Promise.all([
      readHeadAndBranch(worktreeRoot, signal),
      readPorcelainStatus(worktreeRoot, wtDriverDisableArgs, signal, 'none', statusTimeout()),
      readLocalBranchOid(mainRoot, wt.baseRef, signal),
      detectInProgressGitOperation(wtVerified.gitDir),
    ])

    const [aheadBehind, defaultCommitMessage, commitAuthor] = await Promise.all([
      baseHeadOid && wtHeadInfo.headOid
        ? readAheadBehindStrict(worktreeRoot, baseHeadOid, wtHeadInfo.headOid, signal)
        : { ahead: 0, behind: 0 },
      readLatestSubject(worktreeRoot, baseHeadOid, wtHeadInfo.headOid, fallbackTitle, signal),
      resolveLocalGitAuthor(worktreeRoot, signal),
    ])
    const maybeOutOfCone =
      wtVerified.repoPrefix !== '' &&
      wtStatus.paths.some((path) => !isWithinInitialSparseCone(path, wtVerified.repoPrefix))
    const [wtStageableStatus, requiredFilterName, outOfConeSparseBlocked] =
      wtStatus.total > 0
        ? await Promise.all([
            readPorcelainStatus(
              worktreeRoot,
              wtDriverDisableArgs,
              signal,
              'dirty',
              statusTimeout(),
            ),
            detectRequiredContentFilter(worktreeRoot, wtStatus.paths, signal),
            maybeOutOfCone
              ? detectOutOfConeSparseAddRejection(worktreeRoot, wtDriverDisableArgs, signal)
              : Promise.resolve(false),
          ])
        : [wtStatus, null, false]

    // Locked writes always revalidate both checkouts. A display-only read needs Main
    // status only for delivery recovery, a prior Undo receipt or a prospective merge.
    const needsMainInspection = Boolean(
      lockedTarget ||
      ctx.worktree.pendingDelivery ||
      (wt.preMergeBaseOid && wt.mergedCommitOid) ||
      (wtStatus.total === 0 && aheadBehind.ahead > 0),
    )
    const [mainHeadInfo, mainInProgress, mainStatus] = await Promise.all([
      readHeadAndBranch(mainRoot, signal),
      detectInProgressGitOperation(mainVerified.gitDir),
      needsMainInspection
        ? readPorcelainStatus(mainRoot, mainDriverDisableArgs, signal, 'none', statusTimeout())
        : null,
    ])
    const [mergeAuthor, gitVersion] = needsMainInspection
      ? await Promise.all([
          resolveLocalGitAuthor(mainRoot, signal),
          this.getGitVersion(mainRoot, signal),
        ])
      : [null, null]
    signal.throwIfAborted()

    const quitSealed = Boolean(this.options.isQuitSealed?.())
    const archiveBlocked = Boolean(this.options.isSessionBlockedByArchive?.(ctx.rootSessionId))
    const excludeToken = lockedTarget?.operationToken
    const managerBusy = lockedTarget
      ? this.options.manager.hasInternalWorktreeBusy(ctx.rootSessionId, wt.id) ||
        this.options.manager.isWorktreeBusy(wt.id, excludeToken) ||
        this.options.manager.hasActiveOperationOverlappingRoot(worktreeRoot, excludeToken)
      : this.options.manager.isSessionWorkspaceBusy(ctx.rootSessionId) ||
        this.options.manager.isWorktreeBusy(wt.id)
    const mainExternalBusy = this.options.manager.hasActiveOperationOverlappingRoot(
      mainRoot,
      excludeToken,
    )
    const wtBusy =
      managerBusy || Boolean(this.options.hasActiveWorkInRoot?.(ctx.projectId, worktreeRoot))
    const mainBusy =
      mainExternalBusy || Boolean(this.options.hasActiveWorkInRoot?.(ctx.projectId, mainRoot))

    // Evaluate squash-merge coverage and incremental merge-base independently from Main dirtiness
    // or `canSquashMerge`, preserving graph accuracy after merges/reverts/Undo.
    let alreadyCoveredByMerge = false
    let followupMergeBaseOid: string | undefined
    const baseIsAncestorOfWorktree =
      baseHeadOid && wtHeadInfo.headOid
        ? await isCommitAncestorStrict(worktreeRoot, baseHeadOid, wtHeadInfo.headOid, signal)
        : false

    if (wt.mergedCommitOid && wt.preMergeBaseOid && baseHeadOid && wtHeadInfo.headOid) {
      const mergedIsAncestorOfBase = await isCommitAncestorStrict(
        mainRoot,
        wt.mergedCommitOid,
        baseHeadOid,
        signal,
      )
      if (mergedIsAncestorOfBase) {
        const referenceCommit = wt.mergedWorktreeHeadOid ?? wt.mergedCommitOid
        const [wtTreeOid, referenceTreeOid] = await Promise.all([
          readTreeOid(worktreeRoot, wtHeadInfo.headOid, signal),
          readTreeOid(mainRoot, referenceCommit, signal),
        ])
        if (wtTreeOid && referenceTreeOid && wtTreeOid === referenceTreeOid) {
          alreadyCoveredByMerge = true
        } else if (
          !baseIsAncestorOfWorktree &&
          wt.mergedWorktreeHeadOid &&
          wtHeadInfo.headOid !== wt.mergedWorktreeHeadOid &&
          (await isCommitAncestorStrict(
            worktreeRoot,
            wt.mergedWorktreeHeadOid,
            wtHeadInfo.headOid,
            signal,
          ))
        ) {
          // Only override natural merge-base when neither the squash commit nor the previously
          // squashed worktree commit is already an ancestor of the natural merge-base.
          const naturalBase = await readNaturalMergeBaseStrict(
            mainRoot,
            baseHeadOid,
            wtHeadInfo.headOid,
            signal,
          )
          const [naturalHasMergedCommit, naturalHasMergedWtHead] = naturalBase
            ? await Promise.all([
                isCommitAncestorStrict(mainRoot, wt.mergedCommitOid, naturalBase, signal),
                isCommitAncestorStrict(worktreeRoot, wt.mergedWorktreeHeadOid, naturalBase, signal),
              ])
            : [false, false]
          const naturalAlreadyHasMerged = naturalHasMergedCommit || naturalHasMergedWtHead
          if (!naturalAlreadyHasMerged) {
            followupMergeBaseOid = wt.mergedWorktreeHeadOid
          }
        }
      }
    }

    // Evaluate Commit eligibility
    let canCommit = true
    let commitBlockReason: string | null = null
    if (quitSealed) {
      canCommit = false
      commitBlockReason = 'Pact is preparing to quit. Committing is paused.'
    } else if (archiveBlocked) {
      canCommit = false
      commitBlockReason = 'This Session is currently being archived.'
    } else if (wtBusy) {
      canCommit = false
      commitBlockReason = 'Wait for active tasks in this worktree to finish before committing.'
    } else if (wtInProgress) {
      canCommit = false
      commitBlockReason = `Finish or abort the in-progress Git ${wtInProgress} in this worktree first.`
    } else if (wtStatus.hasUnmerged) {
      canCommit = false
      commitBlockReason = 'Resolve merge conflicts in this worktree before committing.'
    } else if (!wtHeadInfo.branch) {
      canCommit = false
      commitBlockReason =
        'Worktree HEAD is detached. Checkout a branch in Terminal before committing.'
    } else if (wtStatus.total === 0) {
      canCommit = false
      commitBlockReason = 'There are no uncommitted changes in this worktree.'
    } else if (wtStageableStatus.total === 0) {
      canCommit = false
      commitBlockReason =
        'Submodule contains uncommitted changes. Commit or discard them inside the submodule in Terminal first.'
    } else if (requiredFilterName) {
      canCommit = false
      commitBlockReason = `Changed files require Git filter “${truncateContractText(requiredFilterName, 128)}” (such as Git LFS or git-crypt). Commit them in Terminal so configured filters can run.`
    } else if (outOfConeSparseBlocked) {
      canCommit = false
      commitBlockReason = SPARSE_OUT_OF_CONE_COMMIT_BLOCK_REASON
    } else if (!commitAuthor) {
      canCommit = false
      commitBlockReason = 'Configure Git user.name and user.email before committing.'
    }

    // Evaluate Undo Merge eligibility
    let canUndoMerge = false
    let undoBlockReason: string | null = null
    if (wt.preMergeBaseOid && wt.mergedCommitOid) {
      if (recoveryRequiredReason) {
        undoBlockReason = recoveryRequiredReason
      } else if (quitSealed) {
        undoBlockReason = 'Pact is preparing to quit. Undoing is paused.'
      } else if (archiveBlocked) {
        undoBlockReason = 'This Session is currently being archived.'
      } else if (mainBusy) {
        undoBlockReason = 'Wait for active tasks in the main directory to finish before undoing.'
      } else if (mainInProgress) {
        undoBlockReason = `Main directory has an in-progress Git ${mainInProgress}.`
      } else if (mainHeadInfo.branch !== wt.baseRef) {
        undoBlockReason = `Main directory is currently on ${mainHeadInfo.branch ?? 'detached HEAD'} (expected ${wt.baseRef}).`
      } else if (mainHeadInfo.headOid !== wt.mergedCommitOid) {
        undoBlockReason = `${wt.baseRef} has moved since this merge (${mainHeadInfo.headOid ? shortOid(mainHeadInfo.headOid) : 'unknown'} ≠ ${shortOid(wt.mergedCommitOid)}).`
      } else if (!mainStatus) {
        undoBlockReason = 'Main checkout has not been inspected.'
      } else if (mainStatus.total > 0) {
        undoBlockReason = `Main directory has ${mainStatus.total} uncommitted change${mainStatus.total === 1 ? '' : 's'}. Clean it before undoing this merge.`
      } else {
        canUndoMerge = true
      }
    }

    // Evaluate Squash Merge eligibility + zero-object-write preview preflight
    let canSquashMerge = false
    let mergeBlockCode: WorktreeDeliveryMergeBlockCode | null = null
    let mergeBlockReason: string | null = null
    let conflictPaths: string[] = []

    if (recoveryRequiredReason) {
      mergeBlockCode = 'recovery_required'
      mergeBlockReason = recoveryRequiredReason
    } else if (quitSealed || archiveBlocked || wtBusy || mainBusy) {
      mergeBlockCode = 'workspace_busy'
      mergeBlockReason = quitSealed
        ? 'Pact is preparing to quit. Merging is paused.'
        : archiveBlocked
          ? 'This Session is currently being archived.'
          : wtBusy
            ? 'Wait for active tasks in this worktree to finish before merging.'
            : 'Wait for active tasks in the main directory to finish before merging.'
    } else if (wtInProgress) {
      mergeBlockCode = 'worktree_dirty'
      mergeBlockReason = `Finish or abort the in-progress Git ${wtInProgress} in this worktree first.`
    } else if (wtStatus.total > 0) {
      mergeBlockCode = 'worktree_dirty'
      mergeBlockReason = `Commit or discard ${wtStatus.total} uncommitted change${wtStatus.total === 1 ? '' : 's'} in this worktree before merging.`
    } else if (!baseHeadOid) {
      mergeBlockCode = 'base_ref_missing'
      mergeBlockReason = `Local base branch “${wt.baseRef}” no longer exists.`
    } else if (alreadyCoveredByMerge) {
      mergeBlockCode = 'nothing_to_merge'
      mergeBlockReason = `Already merged into ${wt.baseRef}.`
    } else if (!wtHeadInfo.headOid || aheadBehind.ahead === 0) {
      mergeBlockCode = 'nothing_to_merge'
      mergeBlockReason = `No new commits ahead of ${wt.baseRef}.`
    } else if (!mainStatus) {
      mergeBlockCode = 'workspace_busy'
      mergeBlockReason = 'Main checkout has not been inspected.'
    } else if (mainInProgress) {
      mergeBlockCode = 'main_dirty'
      mergeBlockReason = `Main directory has an in-progress Git ${mainInProgress}. Finish or abort it before merging.`
    } else if (mainHeadInfo.branch !== wt.baseRef) {
      mergeBlockCode = 'main_wrong_branch'
      mergeBlockReason = mainHeadInfo.branch
        ? `Main directory is currently on ${mainHeadInfo.branch} (expected ${wt.baseRef}). Switch it to ${wt.baseRef} first.`
        : `Main directory is in detached HEAD state (expected ${wt.baseRef}). Checkout ${wt.baseRef} first.`
    } else if (mainStatus.total > 0) {
      mergeBlockCode = 'main_dirty'
      mergeBlockReason = `Main directory has ${mainStatus.total} uncommitted change${mainStatus.total === 1 ? '' : 's'}. Commit or stash them before merging.`
    } else if (!mergeAuthor) {
      mergeBlockCode = 'author_missing'
      mergeBlockReason = 'Configure Git user.name and user.email before squash merging.'
    } else if (followupMergeBaseOid && !supportsMergeTreeMergeBase(gitVersion)) {
      mergeBlockCode = 'git_too_old_behind'
      mergeBlockReason = `Follow-up squash merges after an earlier merge require Git >= 2.40. Rebase ${wt.branchName} onto ${wt.baseRef} in Terminal first.`
    } else if (aheadBehind.behind > 0 && !supportsModernMergeTree(gitVersion)) {
      mergeBlockCode = 'git_too_old_behind'
      mergeBlockReason = `${wt.baseRef} is ${aheadBehind.behind} commit${aheadBehind.behind === 1 ? '' : 's'} ahead and this Git version (< 2.38) cannot preflight three-way merges. Rebase in Terminal first.`
    } else {
      const baseTreeOid = await readTreeOid(mainRoot, baseHeadOid, signal)
      if (baseIsAncestorOfWorktree || !supportsModernMergeTree(gitVersion)) {
        const wtTreeOid = await readTreeOid(worktreeRoot, wtHeadInfo.headOid, signal)
        if (!wtTreeOid) {
          mergeBlockCode = 'nothing_to_merge'
          mergeBlockReason = 'Could not resolve worktree tree snapshot.'
        } else if (baseTreeOid && wtTreeOid === baseTreeOid) {
          mergeBlockCode = 'nothing_to_merge'
          mergeBlockReason = `Commits on ${wt.branchName} produce no file changes relative to ${wt.baseRef}.`
        } else {
          canSquashMerge = true
        }
      } else {
        const preflight = await runMergeTreePreflight({
          mainRoot,
          gitCommonDir: mainVerified.gitCommonDir,
          baseOid: baseHeadOid,
          worktreeHeadOid: wtHeadInfo.headOid,
          driverDisableArgs: mainDriverDisableArgs,
          signal,
          readOnlyPreview: true,
          mergeBaseOid: followupMergeBaseOid,
        })
        if (!preflight.ok) {
          mergeBlockCode = 'conflicts'
          conflictPaths = preflight.conflictPaths
          mergeBlockReason =
            conflictPaths.length > 0
              ? `Merge conflicts in ${conflictPaths.length} file${conflictPaths.length === 1 ? '' : 's'}. No files were modified.`
              : `Merge conflicts detected between ${wt.branchName} and ${wt.baseRef}. No files were modified.`
        } else if (baseTreeOid && preflight.treeOid === baseTreeOid) {
          mergeBlockCode = 'nothing_to_merge'
          mergeBlockReason = `Commits on ${wt.branchName} produce no file changes relative to ${wt.baseRef}.`
        } else {
          canSquashMerge = true
        }
      }
    }

    let mergeState: WorktreeDeliveryMergeState = 'none'
    if (
      !recoveryRequiredReason &&
      wt.mergedCommitOid &&
      wt.preMergeBaseOid &&
      wtStatus.total === 0 &&
      alreadyCoveredByMerge
    ) {
      mergeState = baseHeadOid === wt.mergedCommitOid ? 'merged_undoable' : 'merged_superseded'
    }

    const effectiveAuthor = wtStatus.total > 0 ? commitAuthor : (mergeAuthor ?? commitAuthor)
    const rawWorktreeBranch = wtHeadInfo.branch ?? wt.branchName
    const rawBaseRef = wt.baseRef
    const status = buildBoundedWorktreeDeliveryStatus({
      sessionId: ctx.rootSessionId,
      worktreeId: wt.id,
      branchName: rawWorktreeBranch,
      baseRef: rawBaseRef,
      worktreePath: wtVerified.scopeRoot,
      worktreeStatus: wt.status,
      dirtyFileCount: wtStatus.total,
      modifiedCount: wtStatus.modified,
      addedCount: wtStatus.added,
      deletedCount: wtStatus.deleted,
      aheadCommitCount: aheadBehind.ahead,
      behindCommitCount: aheadBehind.behind,
      worktreeHeadOid: wtHeadInfo.headOid,
      baseHeadOid,
      mainCurrentBranch: mainHeadInfo.branch,
      mainDetachedCommit: mainHeadInfo.detachedShort,
      // Wire-compatible placeholder only. Eligibility above requires actual Main status.
      mainDirtyFileCount: mainStatus?.total ?? 0,
      authorConfigured: Boolean(effectiveAuthor),
      authorName: effectiveAuthor?.name ?? null,
      authorEmail: effectiveAuthor?.email ?? null,
      mergeState,
      preMergeBaseOid: wt.preMergeBaseOid,
      mergedCommitOid: wt.mergedCommitOid,
      mergedAt: wt.mergedAt,
      canCommit,
      commitBlockReason,
      canSquashMerge,
      mergeBlockCode,
      mergeBlockReason,
      conflictPaths,
      canUndoMerge,
      undoBlockReason,
      defaultCommitMessage,
    })

    return {
      status,
      rawWorktreeBranch,
      rawBaseRef,
      repoPrefix: mainVerified.repoPrefix,
      mainRoot,
      mainGitDir: mainVerified.gitDir,
      worktreeRoot,
      worktreeGitDir: wtVerified.gitDir,
      gitCommonDir: mainVerified.gitCommonDir,
      mainDriverDisableArgs,
      wtDriverDisableArgs,
      commitAuthor,
      mergeAuthor,
      followupMergeBaseOid,
      worktreeRecord: wt,
      rootSessionId: ctx.rootSessionId,
      gitVersion,
      baseIsAncestorOfWorktree,
    }
  }

  private async refreshStatusBestEffort(
    sessionId: string,
    lockedTarget: LockedTargetIdentity,
    fallbackStatus: WorktreeDeliveryStatus,
  ): Promise<WorktreeDeliveryStatus> {
    const refreshController = new AbortController()
    const refreshTimer = setTimeout(
      () => refreshController.abort(),
      POST_PUBLISH_REFRESH_TIMEOUT_MS,
    )
    try {
      const refreshed = await this.inspectDeliveryUnlocked(
        sessionId,
        refreshController.signal,
        lockedTarget,
      )
      return refreshed.status
    } catch {
      return fallbackStatus
    } finally {
      clearTimeout(refreshTimer)
    }
  }

  async inspectDelivery(
    rawInput: WorktreeDeliveryInspectInput,
  ): Promise<RpcResult<WorktreeDeliveryStatus>> {
    try {
      this.assertNotDisposed()
      const input = worktreeDeliveryInspectInputSchema.parse(rawInput)
      const controller = new AbortController()
      this.readControllers.add(controller)
      const timer = setTimeout(
        () => controller.abort(new WorkspaceGitTimeoutError()),
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      )
      try {
        const inspected = await this.inspectDeliveryUnlocked(input.sessionId, controller.signal)
        return { ok: true, value: inspected.status }
      } finally {
        clearTimeout(timer)
        this.readControllers.delete(controller)
      }
    } catch (error) {
      return { ok: false, error: toAppError(error, 'Could not inspect worktree delivery status.') }
    }
  }

  async commitWorktree(
    rawInput: WorktreeCommitInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorktreeCommitResult>> {
    try {
      this.assertNotDisposed()
      const input = worktreeCommitInputSchema.parse(rawInput)
      const ctx = this.resolveTargetContext(input.sessionId, input.expectedWorktreeId)
      this.assertWriteAdmitted(ctx.rootSessionId)

      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new WorkspaceGitTimeoutError()),
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      )
      let writeHandle: { token: symbol; release: () => void } | undefined

      try {
        const wtLockIdentity = await this.resolveDeliveryCheckoutIdentity(
          ctx.worktree.canonicalPath,
          controller.signal,
        )
        writeHandle = this.beginWriteRegistration({
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          affectedRoots: wtLockIdentity.lockRoots,
        })
        const lockedTarget: LockedTargetIdentity = {
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          persistedProjectPath: ctx.projectDirectory,
          persistedCanonicalPath: ctx.worktree.canonicalPath,
          operationToken: writeHandle.token,
          holdsMainCheckoutLock: false,
          worktreeLockIdentity: wtLockIdentity,
          lockedRoots: new Set(wtLockIdentity.lockRoots),
        }
        return await this.withOrderedCheckoutLocks(
          wtLockIdentity.lockRoots,
          controller.signal,
          async () => {
            this.assertWriteAdmitted(ctx.rootSessionId)
            const inspected = await this.inspectDeliveryUnlocked(
              ctx.rootSessionId,
              controller.signal,
              lockedTarget,
            )
            if (!inspected.status.canCommit || !inspected.commitAuthor) {
              throw new SessionWorktreeError(
                'CONFLICT',
                inspected.status.commitBlockReason ??
                  'Cannot commit changes in this worktree right now.',
              )
            }
            if (
              input.expectedWorktreeHeadOid &&
              input.expectedWorktreeHeadOid !== inspected.status.worktreeHeadOid
            ) {
              throw new SessionWorktreeError(
                'CONFLICT',
                `${inspected.status.branchName} changed since preflight. Recheck before committing.`,
              )
            }
            if (options?.remoteRestricted) {
              await this.assertRemoteAllowedWorktreeStatus(
                inspected.worktreeRoot,
                inspected.repoPrefix,
                inspected.wtDriverDisableArgs,
                controller.signal,
              )
            }

            const commitOid = await publishIsolatedWorktreeCommit({
              worktreeRoot: inspected.worktreeRoot,
              worktreeGitDir: inspected.worktreeGitDir,
              gitCommonDir: inspected.gitCommonDir,
              branchName: inspected.rawWorktreeBranch,
              headOid: inspected.status.worktreeHeadOid,
              message: input.message,
              author: inspected.commitAuthor,
              wtDriverDisableArgs: inspected.wtDriverDisableArgs,
              signal: controller.signal,
              ...(options?.remoteRestricted
                ? {
                    validatePublishedTree: (oldTreeOid: string, newTreeOid: string) =>
                      this.assertRemoteAllowedTreeDiff(
                        inspected.worktreeRoot,
                        oldTreeOid,
                        newTreeOid,
                        inspected.repoPrefix,
                        controller.signal,
                      ),
                  }
                : {}),
              withSharedGitCommonDirLock: (commonDir, task, sig) =>
                this.options.lockPool.withSharedGitCommonDirLock(commonDir, task, sig),
            })

            clearRawBlobCache(inspected.worktreeRoot)
            this.options.onWorktreeChanged?.(ctx.rootSessionId)

            const refreshedStatus = await this.refreshStatusBestEffort(
              ctx.rootSessionId,
              lockedTarget,
              {
                ...inspected.status,
                worktreeHeadOid: commitOid,
                dirtyFileCount: 0,
                modifiedCount: 0,
                addedCount: 0,
                deletedCount: 0,
                aheadCommitCount: inspected.status.aheadCommitCount + 1,
                canCommit: false,
                commitBlockReason: 'There are no uncommitted changes in this worktree.',
              },
            )
            return {
              ok: true as const,
              value: worktreeCommitResultSchema.parse({
                commitOid,
                branchName: inspected.status.branchName,
                status: refreshedStatus,
              }),
            }
          },
        )
      } finally {
        clearTimeout(timer)
        writeHandle?.release()
      }
    } catch (error) {
      return { ok: false, error: toAppError(error, 'Could not commit worktree changes.') }
    }
  }

  async squashMergeWorktree(
    rawInput: WorktreeSquashMergeInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorktreeSquashMergeResult>> {
    try {
      this.assertNotDisposed()
      const input = worktreeSquashMergeInputSchema.parse(rawInput)
      const ctx = this.resolveTargetContext(input.sessionId, input.expectedWorktreeId)
      this.assertWriteAdmitted(ctx.rootSessionId)

      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new WorkspaceGitTimeoutError()),
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      )
      let writeHandle: { token: symbol; release: () => void } | undefined

      try {
        const [mainLockIdentity, wtLockIdentity] = await Promise.all([
          this.resolveDeliveryCheckoutIdentity(ctx.projectDirectory, controller.signal),
          this.resolveDeliveryCheckoutIdentity(ctx.worktree.canonicalPath, controller.signal),
        ])
        if (
          wtLockIdentity.gitCommonDir !== mainLockIdentity.gitCommonDir ||
          wtLockIdentity.repoPrefix !== mainLockIdentity.repoPrefix ||
          wtLockIdentity.topLevel === mainLockIdentity.topLevel ||
          wtLockIdentity.gitDir === mainLockIdentity.gitDir
        ) {
          throw new SessionWorktreeError(
            'PERMISSION_DENIED',
            'Worktree checkout identity does not match this Project’s isolated Git repository.',
          )
        }
        const allLockRoots = [...mainLockIdentity.lockRoots, ...wtLockIdentity.lockRoots]
        writeHandle = this.beginWriteRegistration({
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          affectedRoots: allLockRoots,
        })
        const lockedTarget: LockedTargetIdentity = {
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          persistedProjectPath: ctx.projectDirectory,
          persistedCanonicalPath: ctx.worktree.canonicalPath,
          operationToken: writeHandle.token,
          holdsMainCheckoutLock: true,
          mainLockIdentity,
          worktreeLockIdentity: wtLockIdentity,
          lockedRoots: new Set(allLockRoots),
        }
        return await this.withOrderedCheckoutLocks(allLockRoots, controller.signal, async () => {
          this.assertWriteAdmitted(ctx.rootSessionId)
          const initial = await this.inspectDeliveryUnlocked(
            ctx.rootSessionId,
            controller.signal,
            lockedTarget,
          )
          return this.options.lockPool.withSharedGitCommonDirLock(
            initial.gitCommonDir,
            async () => {
              this.assertWriteAdmitted(ctx.rootSessionId)
              const inspected = await this.inspectDeliveryUnlocked(
                ctx.rootSessionId,
                controller.signal,
                lockedTarget,
              )
              if (!inspected.status.canSquashMerge || !inspected.mergeAuthor) {
                throw new SessionWorktreeError(
                  inspected.status.mergeBlockCode === 'recovery_required'
                    ? 'WORKSPACE_RECOVERY_REQUIRED'
                    : 'CONFLICT',
                  inspected.status.mergeBlockReason ??
                    'Cannot squash merge this worktree right now.',
                )
              }
              const preMergeBaseOid = inspected.status.baseHeadOid
              const worktreeHeadOid = inspected.status.worktreeHeadOid
              if (!preMergeBaseOid || !worktreeHeadOid) {
                throw new SessionWorktreeError(
                  'CONFLICT',
                  'Could not resolve base or worktree commit OID.',
                )
              }
              if (input.expectedBaseOid && input.expectedBaseOid !== preMergeBaseOid) {
                throw new SessionWorktreeError(
                  'CONFLICT',
                  `${inspected.status.baseRef} changed since preflight. Recheck before merging.`,
                )
              }
              if (
                input.expectedWorktreeHeadOid &&
                input.expectedWorktreeHeadOid !== worktreeHeadOid
              ) {
                throw new SessionWorktreeError(
                  'CONFLICT',
                  `${inspected.status.branchName} changed since preflight. Recheck before merging.`,
                )
              }

              // Produce durable merged tree object in the real object store ONLY now that write is approved.
              let targetTreeOid: string | null = null
              if (
                inspected.baseIsAncestorOfWorktree ||
                !supportsModernMergeTree(inspected.gitVersion)
              ) {
                targetTreeOid = await readTreeOid(
                  inspected.worktreeRoot,
                  worktreeHeadOid,
                  controller.signal,
                )
              } else {
                const writePreflight = await runMergeTreePreflight({
                  mainRoot: inspected.mainRoot,
                  gitCommonDir: inspected.gitCommonDir,
                  baseOid: preMergeBaseOid,
                  worktreeHeadOid,
                  driverDisableArgs: inspected.mainDriverDisableArgs,
                  signal: controller.signal,
                  readOnlyPreview: false,
                  mergeBaseOid: inspected.followupMergeBaseOid,
                })
                if (!writePreflight.ok) {
                  throw new SessionWorktreeError(
                    'CONFLICT',
                    'Merge conflicts detected during write preflight. No files were modified.',
                  )
                }
                targetTreeOid = writePreflight.treeOid
              }
              const baseTreeOid = await readTreeOid(
                inspected.mainRoot,
                preMergeBaseOid,
                controller.signal,
              )
              if (!baseTreeOid) {
                throw new SessionWorktreeError(
                  'CONFLICT',
                  `Could not resolve the base tree for ${inspected.status.baseRef} before merging.`,
                )
              }
              if (!targetTreeOid || targetTreeOid === baseTreeOid) {
                throw new SessionWorktreeError(
                  'CONFLICT',
                  `Commits on ${inspected.status.branchName} produce no file changes relative to ${inspected.status.baseRef}.`,
                )
              }
              if (options?.remoteRestricted) {
                await this.assertRemoteAllowedTreeDiff(
                  inspected.mainRoot,
                  baseTreeOid,
                  targetTreeOid,
                  inspected.repoPrefix,
                  controller.signal,
                )
              }

              const authorEnv = {
                GIT_AUTHOR_NAME: inspected.mergeAuthor.name,
                GIT_AUTHOR_EMAIL: inspected.mergeAuthor.email,
                GIT_COMMITTER_NAME: inspected.mergeAuthor.name,
                GIT_COMMITTER_EMAIL: inspected.mergeAuthor.email,
              }

              const commitTreeRes = await workspaceGitBuffer(
                [
                  ...DURABLE_GIT_WRITE_ARGS,
                  ...SAFE_WRITE_CONFIG_ARGS,
                  ...inspected.mainDriverDisableArgs,
                  'commit-tree',
                  targetTreeOid,
                  '-p',
                  preMergeBaseOid,
                  '-F',
                  '-',
                ],
                inspected.mainRoot,
                controller.signal,
                {
                  env: authorEnv,
                  stdin: `${input.message}\n`,
                  maxOutputBytes: 4096,
                  timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
                },
              )
              const mergedCommitOid = commitTreeRes.stdout.toString('utf8').trim()
              if (!isValidOid(mergedCommitOid)) {
                throw new SessionWorktreeError('INTERNAL', 'Failed to create squash merge commit.')
              }

              const operationId = randomUUID()
              const mergedAt = new Date().toISOString()
              const previousMerge = buildMergeReceipt(inspected.worktreeRecord)
              await applySafeMainCheckoutTransition({
                mainRoot: inspected.mainRoot,
                protectedRepoPrefixes: this.collectProtectedRepoPrefixes(
                  inspected.mainRoot,
                  inspected.repoPrefix,
                ),
                baseRef: inspected.rawBaseRef,
                oldOid: preMergeBaseOid,
                newOid: mergedCommitOid,
                driverDisableArgs: inspected.mainDriverDisableArgs,
                signal: controller.signal,
                onBeforeFirstWrite: () => {
                  this.options.worktrees.setPendingDelivery(inspected.worktreeRecord.id, {
                    operationId,
                    kind: 'squash',
                    targetRef: `refs/heads/${inspected.rawBaseRef}`,
                    baseRef: inspected.rawBaseRef,
                    oldOid: preMergeBaseOid,
                    newOid: mergedCommitOid,
                    mainRoot: inspected.mainRoot,
                    mainGitDir: inspected.mainGitDir,
                    worktreeHeadOid,
                    previousMerge,
                    startedAt: mergedAt,
                  })
                },
                onRecoveryClearPending: () => {
                  this.options.worktrees.setPendingDelivery(
                    inspected.worktreeRecord.id,
                    null,
                    operationId,
                  )
                },
              })

              this.options.worktrees.recordMergeResult(inspected.worktreeRecord.id, {
                preMergeBaseOid,
                mergedCommitOid,
                mergedWorktreeHeadOid: worktreeHeadOid,
                mergedAt,
                previousMerge,
                expectedPendingOperationId: operationId,
              })
              clearRawBlobCache(inspected.mainRoot)
              this.options.onWorktreeChanged?.(ctx.rootSessionId)

              const refreshedStatus = await this.refreshStatusBestEffort(
                ctx.rootSessionId,
                lockedTarget,
                {
                  ...inspected.status,
                  baseHeadOid: mergedCommitOid,
                  mergeState: 'merged_undoable',
                  preMergeBaseOid,
                  mergedCommitOid,
                  mergedAt,
                  canSquashMerge: false,
                  mergeBlockCode: 'nothing_to_merge',
                  mergeBlockReason: `Already merged into ${inspected.status.baseRef}.`,
                  canUndoMerge: true,
                  undoBlockReason: null,
                },
              )
              return {
                ok: true as const,
                value: worktreeSquashMergeResultSchema.parse({
                  preMergeBaseOid,
                  mergedCommitOid,
                  baseRef: inspected.status.baseRef,
                  branchName: inspected.status.branchName,
                  status: refreshedStatus,
                }),
              }
            },
            controller.signal,
          )
        })
      } finally {
        clearTimeout(timer)
        writeHandle?.release()
      }
    } catch (error) {
      return { ok: false, error: toAppError(error, 'Could not squash merge worktree.') }
    }
  }

  async undoWorktreeMerge(
    rawInput: WorktreeUndoMergeInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<RpcResult<WorktreeUndoMergeResult>> {
    try {
      this.assertNotDisposed()
      const input = worktreeUndoMergeInputSchema.parse(rawInput)
      const ctx = this.resolveTargetContext(input.sessionId, input.expectedWorktreeId)
      this.assertWriteAdmitted(ctx.rootSessionId)

      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new WorkspaceGitTimeoutError()),
        SESSION_WORKTREE_OPERATION_TIMEOUT_MS,
      )
      let writeHandle: { token: symbol; release: () => void } | undefined

      try {
        const mainLockIdentity = await this.resolveDeliveryCheckoutIdentity(
          ctx.projectDirectory,
          controller.signal,
        )
        writeHandle = this.beginWriteRegistration({
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          affectedRoots: mainLockIdentity.lockRoots,
        })
        const lockedTarget: LockedTargetIdentity = {
          rootSessionId: ctx.rootSessionId,
          projectId: ctx.projectId,
          worktreeId: ctx.worktree.id,
          persistedProjectPath: ctx.projectDirectory,
          persistedCanonicalPath: ctx.worktree.canonicalPath,
          operationToken: writeHandle.token,
          holdsMainCheckoutLock: true,
          mainLockIdentity,
          lockedRoots: new Set(mainLockIdentity.lockRoots),
        }
        return await this.withOrderedCheckoutLocks(
          mainLockIdentity.lockRoots,
          controller.signal,
          async () => {
            this.assertWriteAdmitted(ctx.rootSessionId)
            const initial = await this.inspectDeliveryUnlocked(
              ctx.rootSessionId,
              controller.signal,
              lockedTarget,
            )
            return this.options.lockPool.withSharedGitCommonDirLock(
              initial.gitCommonDir,
              async () => {
                this.assertWriteAdmitted(ctx.rootSessionId)
                const inspected = await this.inspectDeliveryUnlocked(
                  ctx.rootSessionId,
                  controller.signal,
                  lockedTarget,
                )
                const preMergeBaseOid = inspected.worktreeRecord.preMergeBaseOid
                const mergedCommitOid = inspected.worktreeRecord.mergedCommitOid
                if (!inspected.status.canUndoMerge || !preMergeBaseOid || !mergedCommitOid) {
                  throw new SessionWorktreeError(
                    inspected.status.mergeBlockCode === 'recovery_required'
                      ? 'WORKSPACE_RECOVERY_REQUIRED'
                      : 'CONFLICT',
                    inspected.status.undoBlockReason ?? 'Cannot undo this squash merge right now.',
                  )
                }
                if (
                  input.expectedMergedCommitOid &&
                  input.expectedMergedCommitOid !== mergedCommitOid
                ) {
                  throw new SessionWorktreeError(
                    'CONFLICT',
                    'The recorded merge commit changed. Recheck before undoing.',
                  )
                }
                if (options?.remoteRestricted) {
                  const [preMergeTreeOid, mergedTreeOid] = await Promise.all([
                    readTreeOid(inspected.mainRoot, preMergeBaseOid, controller.signal),
                    readTreeOid(inspected.mainRoot, mergedCommitOid, controller.signal),
                  ])
                  if (!preMergeTreeOid || !mergedTreeOid) {
                    throw new SessionWorktreeError(
                      'CONFLICT',
                      'Could not resolve commit trees before undoing this squash merge remotely.',
                    )
                  }
                  await this.assertRemoteAllowedTreeDiff(
                    inspected.mainRoot,
                    mergedTreeOid,
                    preMergeTreeOid,
                    inspected.repoPrefix,
                    controller.signal,
                  )
                }

                const operationId = randomUUID()
                const priorDeliveredReceipt = inspected.worktreeRecord.previousMerge
                await applySafeMainCheckoutTransition({
                  mainRoot: inspected.mainRoot,
                  protectedRepoPrefixes: this.collectProtectedRepoPrefixes(
                    inspected.mainRoot,
                    inspected.repoPrefix,
                  ),
                  baseRef: inspected.rawBaseRef,
                  oldOid: mergedCommitOid,
                  newOid: preMergeBaseOid,
                  driverDisableArgs: inspected.mainDriverDisableArgs,
                  signal: controller.signal,
                  onBeforeFirstWrite: () => {
                    this.options.worktrees.setPendingDelivery(inspected.worktreeRecord.id, {
                      operationId,
                      kind: 'undo',
                      targetRef: `refs/heads/${inspected.rawBaseRef}`,
                      baseRef: inspected.rawBaseRef,
                      oldOid: mergedCommitOid,
                      newOid: preMergeBaseOid,
                      mainRoot: inspected.mainRoot,
                      mainGitDir: inspected.mainGitDir,
                      worktreeHeadOid: inspected.status.worktreeHeadOid,
                      previousMerge: priorDeliveredReceipt,
                      startedAt: new Date().toISOString(),
                    })
                  },
                  onRecoveryClearPending: () => {
                    this.options.worktrees.setPendingDelivery(
                      inspected.worktreeRecord.id,
                      null,
                      operationId,
                    )
                  },
                })

                this.options.worktrees.clearMergeResult(inspected.worktreeRecord.id, {
                  restorePreviousMerge: priorDeliveredReceipt,
                  expectedPendingOperationId: operationId,
                })
                clearRawBlobCache(inspected.mainRoot)
                this.options.onWorktreeChanged?.(ctx.rootSessionId)

                const refreshedStatus = await this.refreshStatusBestEffort(
                  ctx.rootSessionId,
                  lockedTarget,
                  {
                    ...inspected.status,
                    baseHeadOid: preMergeBaseOid,
                    mergeState: 'none',
                    preMergeBaseOid: priorDeliveredReceipt?.preMergeBaseOid ?? null,
                    mergedCommitOid: priorDeliveredReceipt?.mergedCommitOid ?? null,
                    mergedAt: priorDeliveredReceipt?.mergedAt ?? null,
                    canUndoMerge: false,
                    undoBlockReason: null,
                  },
                )
                return {
                  ok: true as const,
                  value: worktreeUndoMergeResultSchema.parse({
                    restoredBaseOid: preMergeBaseOid,
                    baseRef: inspected.status.baseRef,
                    status: refreshedStatus,
                  }),
                }
              },
              controller.signal,
            )
          },
        )
      } finally {
        clearTimeout(timer)
        writeHandle?.release()
      }
    } catch (error) {
      return { ok: false, error: toAppError(error, 'Could not undo squash merge.') }
    }
  }

  /**
   * Resolves and verifies both the checkout scope root AND enclosing Git top-level fail-closed
   * before acquiring locks or registering busy scopes so writes never proceed with incomplete locks.
   */
  private async resolveDeliveryCheckoutIdentity(
    directoryPath: string,
    signal: AbortSignal,
  ): Promise<ResolvedCheckoutLockIdentity> {
    let canonicalPath: string
    try {
      canonicalPath = await realpath(directoryPath)
    } catch {
      throw new SessionWorktreeError(
        'CONTEXT_UNAVAILABLE',
        'Workspace directory is no longer available on disk.',
      )
    }
    if (canonicalPath !== directoryPath) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Workspace directory was redirected away from its persisted canonical path.',
      )
    }
    let verified
    try {
      verified = await verifyGitWorktreeRoot(canonicalPath, signal, { allowSubdirectory: true })
    } catch (error) {
      if (error instanceof SessionWorktreeError || error instanceof WorkspaceGitTimeoutError) {
        throw error
      }
      throw new SessionWorktreeError(
        'CONFLICT',
        error instanceof Error && error.message
          ? error.message
          : 'Could not verify the Git checkout root before acquiring write locks.',
      )
    }
    if (canonicalPath !== verified.scopeRoot) {
      throw new SessionWorktreeError(
        'PERMISSION_DENIED',
        'Workspace directory does not match its persisted canonical Git checkout path.',
      )
    }
    const lockRoots =
      verified.topLevel === verified.scopeRoot
        ? [verified.topLevel]
        : [verified.topLevel, verified.scopeRoot]
    return {
      scopeRoot: verified.scopeRoot,
      topLevel: verified.topLevel,
      gitDir: verified.gitDir,
      gitCommonDir: verified.gitCommonDir,
      repoPrefix: verified.repoPrefix,
      rootDevice: verified.rootDevice,
      rootInode: verified.rootInode,
      lockRoots,
    }
  }

  /**
   * Collects the active Project's `repoPrefix` plus any other registered Project subdirectories
   * inside `mainRoot` so parent-Project merges/undos never `rmdir` or replace a child Project anchor.
   */
  private collectProtectedRepoPrefixes(mainRoot: string, currentRepoPrefix: string): string[] {
    const prefixes = new Set<string>()
    if (currentRepoPrefix) prefixes.add(currentRepoPrefix)
    for (const project of this.options.projects.read().projects) {
      const candidate = project.directoryPath
      if (candidate === mainRoot || !isPathInsideRoot(candidate, mainRoot)) continue
      const rel = relative(mainRoot, candidate).replaceAll('\\', '/')
      if (rel && !rel.startsWith('..')) {
        prefixes.add(rel.endsWith('/') ? rel : `${rel}/`)
      }
    }
    return [...prefixes]
  }

  private async assertRemoteAllowedWorktreeStatus(
    worktreeRoot: string,
    repoPrefix: string,
    wtDriverDisableArgs: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    const res = await workspaceGitBuffer(
      [...wtDriverDisableArgs, 'status', '--porcelain=v1', '-z', '-uall'],
      worktreeRoot,
      signal,
      { maxOutputBytes: 4 * 1024 * 1024, timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS },
    )
    const tokens = res.stdout.toString('utf8').split('\0')
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i]
      if (!entry || entry.length < 4) continue
      const x = entry[0]
      const y = entry[1]
      const pathA = entry.slice(3)
      assertRemotePathWithinRepoPrefix(pathA, repoPrefix)
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        const pathB = tokens[++i]
        if (pathB) {
          assertRemotePathWithinRepoPrefix(pathB, repoPrefix)
        }
      }
    }
  }

  private async assertRemoteAllowedTreeDiff(
    cwd: string,
    fromRef: string,
    toRef: string,
    repoPrefix: string,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await workspaceGitBuffer(
      ['diff-tree', '--no-commit-id', '--no-renames', '-r', '--name-only', '-z', fromRef, toRef],
      cwd,
      signal,
      { maxOutputBytes: 4 * 1024 * 1024, timeoutMs: SESSION_WORKTREE_OPERATION_TIMEOUT_MS },
    )
    for (const relPath of res.stdout.toString('utf8').split('\0')) {
      if (!relPath) continue
      assertRemotePathWithinRepoPrefix(relPath, repoPrefix)
    }
  }
}

export function buildBoundedWorktreeDeliveryStatus(
  input: WorktreeDeliveryStatus,
): WorktreeDeliveryStatus {
  const clampedMainBranch =
    input.mainCurrentBranch === null
      ? null
      : truncateContractText(input.mainCurrentBranch, SESSION_WORKTREE_BRANCH_LIMIT) || null
  const candidate: WorktreeDeliveryStatus = {
    ...input,
    branchName: truncateContractText(input.branchName, SESSION_WORKTREE_BRANCH_LIMIT) || 'HEAD',
    baseRef: truncateContractText(input.baseRef, SESSION_WORKTREE_BRANCH_LIMIT) || 'HEAD',
    worktreePath: truncateContractText(input.worktreePath, SESSION_WORKTREE_PATH_LIMIT) || '/',
    mainCurrentBranch: clampedMainBranch,
    authorName: input.authorName === null ? null : truncateContractText(input.authorName, 256),
    authorEmail: input.authorEmail === null ? null : truncateContractText(input.authorEmail, 256),
    commitBlockReason:
      input.commitBlockReason === null ? null : truncateContractText(input.commitBlockReason, 512),
    mergeBlockReason:
      input.mergeBlockReason === null ? null : truncateContractText(input.mergeBlockReason, 1024),
    undoBlockReason:
      input.undoBlockReason === null ? null : truncateContractText(input.undoBlockReason, 512),
    defaultCommitMessage: truncateContractText(input.defaultCommitMessage, 512),
    conflictPaths: input.conflictPaths
      .slice(0, WORKTREE_DELIVERY_CONFLICT_PATH_LIMIT)
      .map((item) => truncateContractText(item, SESSION_WORKTREE_PATH_LIMIT))
      .filter((item) => item.length > 0),
  }
  while (
    candidate.conflictPaths.length > 0 &&
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') > WORKTREE_DELIVERY_STATUS_BYTES
  ) {
    candidate.conflictPaths.pop()
  }
  return worktreeDeliveryStatusSchema.parse(candidate)
}
