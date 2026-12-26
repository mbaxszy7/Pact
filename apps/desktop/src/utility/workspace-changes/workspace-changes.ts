/* oxlint-disable no-await-in-loop -- Project Git operations and startup recovery pages are deliberately serialized to protect per-repo consistency and memory budgets. */
import { mkdir, realpath, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  WORKSPACE_OPERATION_TIMEOUT_MS,
  sessionCheckpointRestoreInputSchema,
  sessionCheckpointRestorePreviewInputSchema,
  sessionCheckpointRestoreResultSchema,
  sessionCheckpointsListInputSchema,
  sessionCheckpointsListSchema,
  sessionDiffFileReadInputSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffReadInputSchema,
  workspaceChangeFileReadInputSchema,
  workspaceChangesPageSchema,
  workspaceChangesReadInputSchema,
  type AgentRun,
  type AppError,
  type SessionCheckpointKind,
  type SessionCheckpointForkEligibility,
  type SessionCheckpointRestoreInput,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestorePreviewInput,
  type SessionCheckpointRestoreResult,
  type SessionCheckpointTargetAnchor,
  type SessionCheckpointsList,
  type SessionCheckpointsListInput,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type WorkingTreeDiffFileReadInput,
  type WorkingTreeDiffPage,
  type WorkingTreeDiffReadInput,
  type WorkspaceArchiveScope,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangeSet,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  type WorkspaceFileChange,
} from '@pact/contracts'
import {
  NON_GIT_RECORDING_UNAVAILABLE_REASON,
  WorkspaceChangesRepository,
  matchesPhysicalRoot,
  paginateWorkspaceFileList,
  toPublicSessionCheckpoint,
  type PersistedWorkspaceFileChange,
  type ProjectCatalogRepository,
  type SessionCheckpointRecord,
  type SessionRepository,
  type WorkspaceChangeSetRecord,
} from '@pact/persistence'

import {
  pathsOverlap,
  canonicalizePathSync,
  defaultResolveSessionWorkspaceRoot,
  type SessionWorkspaceRootResolver,
} from '../session-workspace/session-workspace-root'
import { rootsOverlap, workspaceIdentity } from '../session-workspace/workspace-identity'
import {
  captureTreeSnapshot,
  clearRawBlobCache,
  deleteCheckpointRefsBatch,
  diffTrees,
  GitObjectMissingError,
  GitRoundBudgetError,
  resolveProtectedLiveDbPaths,
  unavailableFilePreview,
  validateRemoteScopedRelativePath,
  verifyCheckpointRef,
  verifyGitWorktreeRoot,
  type ProtectedLiveDbScope,
  type SnapshotMetadata,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { GitLockPool } from './git-lock-pool'
import { getRawTreeBaseline, getRawTreeBaselineEpoch } from './git-raw-snapshot-helpers'
import {
  emptyWorkingTreeDiffPage,
  readWorkingTreeDiffFilePreview,
  readWorkingTreeDiffPage,
} from './working-tree-diff'
import {
  assertRootIdentityMatches,
  assertUndoEligible,
  createDeadlineController,
  directoryIdentity,
  emptySessionDiffPage,
  findPrunableSessionCheckpoints,
  hasOverlappingRecoveryRoots,
  matchesArchiveScope,
  pruneSessionCheckpoints,
  raceWithAbort,
  readDiffEntryPreview,
  readSessionDiffFileFromContext,
  readSessionDiffPageFromContext,
  sameStringSet,
  stageSessionCheckpointRef,
  stripBlobOids,
  type ActiveRunRecording,
  type ActiveWriteOperation,
  type PendingTask,
  withSessionDiffTarget,
  type StagedCheckpoint,
} from './workspace-checkpoint-ops'
import { isPathInsideRoot } from './workspace-git'
import {
  CHECKPOINT_RESTORE_NOTICE,
  WorkspaceChangeError,
  executeCheckpointRestore,
  executeRoundUndo,
  previewCheckpointRestore,
  validateSafeRelativePath,
} from './workspace-restore-engine'

export { WorkspaceChangeError } from './workspace-restore-engine'

export type WorkspaceBusyChecker = (projectId: string, canonicalRoot: string) => boolean

export const NON_GIT_UNAVAILABLE_REASON = NON_GIT_RECORDING_UNAVAILABLE_REASON

export const RECORDING_RUNS = 5
const MAX_ACTIVE_WRITE_OPS = 5
const RECOVERY_PAGE_LIMIT = 1024

function fail(code: AppError['code'], message: string): never {
  throw new WorkspaceChangeError(code, message)
}

/**
 * Single-track Hidden Git Ref Session Checkpoints engine (`refs/pact/checkpoints/<sessionId>/<seq>`).
 * Owns pre/post turn snapshots, per-round & cumulative diffs, 3-way Undo, and checkpoint restores.
 */
export class WorkspaceChanges {
  private readonly runs = new Map<string, ActiveRunRecording>()
  /** Tracks ALL active native Runs in a Project (even when baseline/recording failed) for overlap detection. */
  private readonly activeNativeRuns = new Map<
    string,
    { projectId: string; sessionId: string; canonicalRoot: string; directoryId?: string }
  >()
  /** Persists overlap markers across preparing/recording phases even when a short peer Run exits early. */
  private readonly overlappedRunIds = new Set<string>()
  private readonly preparingRuns = new Map<string, PendingTask<string | undefined>>()
  private readonly finishingRuns = new Map<string, PendingTask<WorkspaceChangeSet | undefined>>()
  private readonly failedFinalizations = new Map<
    string,
    { sessionId: string; projectId: string; error: Error }
  >()
  /**
   * Strict lock partial order (MUST NEVER invert):
   *   checkoutSemaphores(canonicalRoot) -> sharedGitCommonDirSemaphores(gitCommonDir) -> gitChildSemaphore
   */
  private readonly lockPool: GitLockPool
  private readonly activeWriteOps = new Set<ActiveWriteOperation>()
  private readonly pendingPrunes = new Set<Promise<void>>()
  private readonly prewarmingByScope = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >()
  private protectedLiveDbScope: ProtectedLiveDbScope | undefined
  private onChangeSetsUpdated: ((summaries: WorkspaceChangeSet[]) => void) | undefined
  private isSessionArchiveBlocked: ((sessionId: string) => boolean) | undefined
  private isExternalRootBusy: ((canonicalRoot: string) => boolean) | undefined
  private disposed = false

  constructor(
    private readonly repository: WorkspaceChangesRepository,
    private readonly sessions: SessionRepository,
    private readonly projects: ProjectCatalogRepository,
    private readonly storageRoot: string,
    private readonly liveDatabaseFile?: string,
    private readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver = defaultResolveSessionWorkspaceRoot,
    lockPool?: GitLockPool,
  ) {
    this.lockPool =
      lockPool ?? new GitLockPool((message) => new WorkspaceChangeError('WORKSPACE_BUSY', message))
  }

  setOnChangeSetsUpdated(handler: (summaries: WorkspaceChangeSet[]) => void): void {
    this.onChangeSetsUpdated = handler
  }

  onMutationChanged?: (canonicalRoot: string) => void
  mutationActive(root: string, checkoutId = workspaceIdentity(root).checkoutId) {
    return (
      [...this.activeWriteOps].some(
        (op) => op.checkoutId === checkoutId || rootsOverlap(op.canonicalRoot, root),
      ) ||
      [...this.finishingRuns.values()].some(
        (entry) =>
          entry.checkoutId === checkoutId ||
          (entry.canonicalRoot && rootsOverlap(entry.canonicalRoot, root)),
      )
    )
  }
  private preparingRecorders() {
    return [...this.preparingRuns].flatMap(([id, owner]) => (owner.recording ? [id] : []))
  }
  recordingOwners() {
    return new Set([
      ...this.runs.keys(),
      ...this.preparingRecorders(),
      ...this.finishingRuns.keys(),
      ...this.failedFinalizations.keys(),
    ])
  }
  setArchiveBlockChecker(checker: (sessionId: string) => boolean): void {
    this.isSessionArchiveBlocked = checker
  }

  setExternalRootBusyChecker(checker: (canonicalRoot: string) => boolean): void {
    this.isExternalRootBusy = checker
  }

  hasActiveOrUnsettledWorkInRoot(_projectId: string, canonicalRoot: string): boolean {
    const targetRoot = canonicalizePathSync(canonicalRoot)
    for (const op of this.activeWriteOps) {
      if (rootsOverlap(op.canonicalRoot, targetRoot)) return true
    }
    for (const run of this.activeNativeRuns.values()) {
      if (rootsOverlap(run.canonicalRoot, targetRoot)) return true
    }
    for (const run of this.runs.values()) {
      if (rootsOverlap(run.root, targetRoot)) return true
    }
    for (const pending of this.preparingRuns.values()) {
      if (pending.canonicalRoot && rootsOverlap(pending.canonicalRoot, targetRoot)) {
        return true
      }
    }
    for (const pending of this.finishingRuns.values()) {
      if (pending.canonicalRoot && rootsOverlap(pending.canonicalRoot, targetRoot)) {
        return true
      }
    }
    return (
      this.hasOverlappingRecovery(targetRoot) ||
      (targetRoot !== canonicalRoot && this.hasOverlappingRecovery(canonicalRoot))
    )
  }

  private hasOverlappingRecovery(
    canonicalRoot: string,
    rootDevice?: string | null,
    rootInode?: string | null,
  ): boolean {
    return hasOverlappingRecoveryRoots(this.repository, canonicalRoot, rootDevice, rootInode)
  }

  /**
   * Collects registered Project directories (and their ancestors up to `scopeRoot`) strictly inside
   * `scopeRoot` so parent-Project Undo/Restore never removes a child Project's physical anchor dir.
   */
  private collectProtectedChildProjectDirs(scopeRoot: string): ReadonlySet<string> {
    const protectedDirs = new Set<string>()
    for (const project of this.projects.read().projects) {
      const candidate = project.directoryPath
      if (candidate === scopeRoot || !isPathInsideRoot(candidate, scopeRoot)) continue
      let current = candidate
      while (current !== scopeRoot && isPathInsideRoot(current, scopeRoot)) {
        protectedDirs.add(current)
        const parent = dirname(current)
        if (parent === current) break
        current = parent
      }
    }
    return protectedDirs
  }

  async initialize(): Promise<WorkspaceChangeSet[]> {
    this.protectedLiveDbScope = await resolveProtectedLiveDbPaths(this.liveDatabaseFile)
    // Preserve legacy `objects/` directory read-only so pre-0108 SQLite migration backups remain recoverable.
    for (const dir of ['git-index', 'git-objects', 'merge', 'staging-anchors', 'work']) {
      await rm(join(this.storageRoot, dir), { recursive: true, force: true }).catch(() => undefined)
    }
    for (const dir of ['git-index', 'git-objects', 'merge']) {
      await mkdir(join(this.storageRoot, dir), { recursive: true, mode: 0o700 })
    }
    const summaries = new Map(
      this.repository.reconcileInterruptedRestoreOps().map((s) => [s.id, s]),
    )
    let cursor: string | undefined
    for (let page = 0; page < RECOVERY_PAGE_LIMIT; page += 1) {
      const sets = this.repository.recoverableSets(cursor)
      if (!sets.length) break
      for (const record of sets) {
        summaries.set(
          record.id,
          record.state === 'recording'
            ? this.repository.recoverInterruptedRecording(record.id)
            : this.repository.summary(record.id),
        )
      }
      cursor = sets.at(-1)?.id
      if (sets.length < 100) break
    }
    return [...summaries.values()]
  }

  // Run lifecycle hooks (called by RunExecutor)

  start(
    run: AgentRun,
    signal: AbortSignal,
    recording?: boolean,
    options?: {
      readonly onVerifiedRoot?: (root: VerifiedGitRoot) => void
      readonly rethrowRootVerificationError?: boolean
    },
  ): Promise<string | undefined> {
    if (run.turnWriteAccess === 'read_only' || run.roleCapability === 'read_only') {
      return Promise.resolve(undefined)
    }
    const previous = this.preparingRuns.get(run.id)
    if (previous) {
      if (options?.onVerifiedRoot) {
        if (previous.verifiedRoot) {
          options.onVerifiedRoot(previous.verifiedRoot)
        } else {
          previous.onVerifiedRootCallbacks ??= []
          previous.onVerifiedRootCallbacks.push(options.onVerifiedRoot)
        }
      }
      if (options?.rethrowRootVerificationError) {
        return previous.attempt.then((issue) => {
          if (previous.rootVerificationError !== undefined) {
            throw previous.rootVerificationError
          }
          return issue
        })
      }
      return previous.attempt
    }
    const session = this.sessions.find(run.sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    const workspace =
      session && project ? this.resolveSessionWorkspaceRoot(session, project) : undefined
    const initialCanonicalRoot = workspace
      ? canonicalizePathSync(workspace.effectiveCwd)
      : undefined
    if (initialCanonicalRoot) this.cancelPreflightWritesForScope(initialCanonicalRoot)
    const existingRun = this.runs.get(run.id)
    if (existingRun) {
      if (options?.onVerifiedRoot && existingRun.verifiedRoot) {
        options.onVerifiedRoot(existingRun.verifiedRoot)
      }
      return Promise.resolve(undefined)
    }
    if (this.disposed) return Promise.resolve('Pact is closing.')
    if (!session || session.status === 'archived' || !project || project.archivedAt || !workspace) {
      return Promise.resolve('This Project is unavailable.')
    }
    const deferred = Promise.withResolvers<string | undefined>()
    const preparation: PendingTask<string | undefined> = {
      recording: recording ?? project.kind === 'git',
      sessionId: run.sessionId,
      projectId: project.id,
      canonicalRoot: initialCanonicalRoot!,
      ...(options?.onVerifiedRoot ? { onVerifiedRootCallbacks: [options.onVerifiedRoot] } : {}),
      attempt: deferred.promise,
    }
    this.preparingRuns.set(run.id, preparation)
    void this.startInternal(
      run,
      recording === undefined ? project : { ...project, kind: recording ? 'git' : 'directory' },
      workspace.effectiveCwd,
      preparation,
      signal,
      options,
    )
      .then(deferred.resolve, deferred.reject)
      .finally(() => {
        if (this.preparingRuns.get(run.id) === preparation) {
          this.preparingRuns.delete(run.id)
        }
      })
    void deferred.promise.catch(() => undefined)
    return preparation.attempt
  }

  private async startInternal(
    run: AgentRun,
    project: { id: string; kind: 'git' | 'directory'; directoryPath: string },
    directoryPath: string,
    preparation: PendingTask<string | undefined>,
    signal: AbortSignal,
    options?: {
      readonly onVerifiedRoot?: (root: VerifiedGitRoot) => void
      readonly rethrowRootVerificationError?: boolean
    },
  ): Promise<string | undefined> {
    const canonicalDir = await realpath(directoryPath).catch(() => resolve(directoryPath))
    preparation.canonicalRoot = canonicalDir
    // Mutual exclusion BEFORE registering activeNativeRuns / capacity / non-Git early exits:
    // cancel overlapping preflight ops, drain overlapping applying disk writes, AND drain
    // overlapping finishingRuns so sequential back-to-back Runs (e.g. `@all`) never falsely
    // flag overlap or race an in-flight closing snapshot.
    await this.drainOverlappingApplyingWrites(run.id, project.id, canonicalDir, signal)
    signal.throwIfAborted()
    if (this.disposed) return 'Pact is closing.'

    if (project.kind !== 'git') {
      this.activeNativeRuns.set(run.id, {
        projectId: project.id,
        sessionId: run.sessionId,
        canonicalRoot: canonicalDir,
        directoryId: directoryIdentity(canonicalDir),
      })
      this.markConcurrentRunsOverlapped(run.id, canonicalDir)
      return NON_GIT_UNAVAILABLE_REASON
    }
    return await this.prepareGitBaseline(
      run,
      project.id,
      directoryPath,
      preparation,
      signal,
      options,
    )
  }

  private abortPrewarmForScope(canonicalDir: string): void {
    for (const [scopeRoot, entry] of this.prewarmingByScope) {
      if (rootsOverlap(scopeRoot, canonicalDir)) entry.controller.abort()
    }
  }

  private captureCheckpointTree(
    root: VerifiedGitRoot,
    protectedDb: ProtectedLiveDbScope,
    signal: AbortSignal,
    sessionId?: string,
    projectId?: string,
  ) {
    const { scopeRoot, topLevel, repoPrefix, gitDir, gitCommonDir } = root
    return captureTreeSnapshot(scopeRoot, this.storageRoot, signal, {
      topLevel,
      repoPrefix,
      gitDir,
      gitCommonDir,
      protectedLiveDbScope: protectedDb,
      ...(sessionId && projectId
        ? {
            resolvePersistedSeedTreeOid: () =>
              this.repository.findLatestCompleteSeedTreeOid({
                projectId,
                sessionId,
                rootDevice: root.rootDevice,
                rootInode: root.rootInode,
              }),
          }
        : {}),
    })
  }

  /**
   * Triggers a bounded, single-flight, zero-write background baseline warm when a Git Session
   * becomes interested after App startup. Skips ordinary POSIX repos, busy roots, and brand-new
   * repos with no persisted complete checkpoint tree matching `(rootDevice, rootInode)`.
   */
  prewarmSessionBaseline(sessionId: string): void {
    if (this.disposed || this.prewarmingByScope.size >= 2) return
    const session = this.sessions.find(sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    if (!session || session.status === 'archived' || !project || project.archivedAt) return
    if (project.kind !== 'git') return
    const workspace = this.resolveSessionWorkspaceRoot(session, project)
    const canonicalRoot = canonicalizePathSync(workspace.effectiveCwd)
    if (
      [...this.prewarmingByScope.keys()].some((root) => rootsOverlap(root, canonicalRoot)) ||
      this.hasActiveOrUnsettledWorkInRoot(project.id, canonicalRoot) ||
      this.isExternalRootBusy?.(canonicalRoot) ||
      getRawTreeBaseline(canonicalRoot, performance.now()) !== undefined
    ) {
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    timer.unref?.()
    const warmEpoch = getRawTreeBaselineEpoch()
    const done = (async () => {
      try {
        const verifiedRoot = await verifyGitWorktreeRoot(
          workspace.effectiveCwd,
          controller.signal,
          { allowSubdirectory: true, requireCanonicalMatch: true },
        )
        if (controller.signal.aborted || this.disposed) return
        if (
          this.hasActiveOrUnsettledWorkInRoot(project.id, verifiedRoot.scopeRoot) ||
          this.isExternalRootBusy?.(verifiedRoot.scopeRoot) ||
          getRawTreeBaseline(verifiedRoot.scopeRoot, performance.now()) !== undefined ||
          getRawTreeBaselineEpoch() !== warmEpoch
        ) {
          return
        }
        const persistedSeedTreeOid = this.repository.findLatestCompleteSeedTreeOid({
          projectId: project.id,
          sessionId,
          rootDevice: verifiedRoot.rootDevice,
          rootInode: verifiedRoot.rootInode,
        })
        if (!persistedSeedTreeOid) return
        const protectedDb =
          this.protectedLiveDbScope ?? (await resolveProtectedLiveDbPaths(this.liveDatabaseFile))
        if (controller.signal.aborted || this.disposed) return
        const snapshot = await captureTreeSnapshot(
          verifiedRoot.scopeRoot,
          this.storageRoot,
          controller.signal,
          {
            topLevel: verifiedRoot.topLevel,
            repoPrefix: verifiedRoot.repoPrefix,
            gitDir: verifiedRoot.gitDir,
            gitCommonDir: verifiedRoot.gitCommonDir,
            gitObjectsDir: verifiedRoot.gitObjectsDir,
            protectedLiveDbScope: protectedDb,
            persistedSeedTreeOid,
            readOnlyWarmOnly: true,
            baselineWarmEpoch: warmEpoch,
          },
        )
        await snapshot.cleanup()
      } catch {
        // Best-effort zero-write warm; never surface background failures.
      } finally {
        clearTimeout(timer)
        if (this.prewarmingByScope.get(canonicalRoot)?.controller === controller) {
          this.prewarmingByScope.delete(canonicalRoot)
        }
      }
    })()
    this.prewarmingByScope.set(canonicalRoot, { controller, done })
  }

  private async prepareGitBaseline(
    run: AgentRun,
    projectId: string,
    directoryPath: string,
    preparation: PendingTask<string | undefined>,
    parentSignal: AbortSignal,
    options?: {
      readonly onVerifiedRoot?: (root: VerifiedGitRoot) => void
      readonly rethrowRootVerificationError?: boolean
    },
  ): Promise<string | undefined> {
    let rootVerified = false
    try {
      return await this.withLockedGitRoot(
        directoryPath,
        async ({ verifiedRoot, protectedDb, signal }) => {
          preparation.verifiedRoot = verifiedRoot
          const callbacks = preparation.onVerifiedRootCallbacks?.splice(0) ?? []
          for (const cb of callbacks) cb(verifiedRoot)
          rootVerified = true

          // Register active native writer only AFTER locked root verification succeeds so a
          // failed verification never pollutes overlapping active Runs' Undo state.
          this.activeNativeRuns.set(run.id, {
            projectId,
            sessionId: run.sessionId,
            canonicalRoot: verifiedRoot.scopeRoot,
          })
          this.markConcurrentRunsOverlapped(run.id, verifiedRoot.scopeRoot)

          const occupiedRecordingIds = new Set([...this.runs.keys(), ...this.preparingRecorders()])
          occupiedRecordingIds.delete(run.id)
          if (occupiedRecordingIds.size >= RECORDING_RUNS) {
            return 'File change recording is unavailable because its bounded recording slots are occupied. The native Agent can continue; these edits cannot be undone in Pact.'
          }

          const snapshot = await this.captureCheckpointTree(
            verifiedRoot,
            protectedDb,
            signal,
            run.sessionId,
            projectId,
          )
          const latest = this.repository.findLatestCheckpoint(run.sessionId, {
            root: verifiedRoot,
            excludeProtective: true,
          })
          const metadataReusable =
            latest !== undefined &&
            latest.treeOid === snapshot.treeOid &&
            latest.incomplete === snapshot.incomplete &&
            sameStringSet(latest.skippedPaths, snapshot.skippedPaths) &&
            matchesPhysicalRoot(
              latest.rootDevice,
              latest.rootInode,
              verifiedRoot.rootDevice,
              verifiedRoot.rootInode,
            )
          const canReuseLatest =
            metadataReusable &&
            (await verifyCheckpointRef(
              verifiedRoot.topLevel,
              latest.refName,
              latest.treeOid,
              signal,
              latest.commitOid,
            ))

          let preCheckpoint: SessionCheckpointRecord
          let deferredOrphanPrune = false
          if (!canReuseLatest) {
            preCheckpoint = await this.createCheckpointLocked(verifiedRoot, {
              sessionId: run.sessionId,
              projectId,
              runId: run.id,
              kind: 'task_baseline',
              snapshot,
              message: `Pact task baseline before run ${run.id}`,
              signal,
            })
            const prunable = findPrunableSessionCheckpoints(
              this.repository,
              verifiedRoot,
              run.sessionId,
            )
            if (prunable.length === 0) {
              deferredOrphanPrune = true
            } else {
              await this.pruneSessionCheckpointsLocked(
                verifiedRoot,
                run.sessionId,
                signal,
                undefined,
                prunable,
              )
            }
          } else {
            preCheckpoint = latest
          }

          const overlapped =
            this.overlappedRunIds.has(run.id) ||
            this.markConcurrentRunsOverlapped(run.id, verifiedRoot.scopeRoot)

          this.runs.set(
            run.id,
            this.beginRecording(
              run,
              projectId,
              verifiedRoot,
              preCheckpoint.id,
              snapshot,
              overlapped,
              deferredOrphanPrune,
            ),
          )
          return undefined
        },
        parentSignal,
      )
    } catch (error) {
      if (!rootVerified) {
        preparation.rootVerificationError = error
        if (options?.rethrowRootVerificationError) {
          throw error
        }
        const fallbackDir = preparation.canonicalRoot ?? resolve(directoryPath)
        this.activeNativeRuns.set(run.id, {
          projectId,
          sessionId: run.sessionId,
          canonicalRoot: fallbackDir,
        })
        this.markConcurrentRunsOverlapped(run.id, fallbackDir)
      }
      return error instanceof GitRoundBudgetError
        ? 'File change recording skipped this round because changes exceed the 1 GiB snapshot budget. The native Agent can continue; these edits cannot be undone in Pact.'
        : 'File change recording could not verify this Git repository. The native Agent can continue; these edits cannot be undone in Pact.'
    }
  }

  // The caller has proven that no native input has been dispatched. A diff here
  // belongs to an outside edit and must never be attributed to the synthesis.
  discardUnstarted(runId: string) {
    if (
      this.preparingRuns.has(runId) ||
      this.finishingRuns.has(runId) ||
      this.failedFinalizations.has(runId)
    )
      throw new Error('The recorder has not drained.')
    if (this.runs.has(runId) && !this.repository.discardEmptyRecording(runId, 'unstarted'))
      throw new Error('The recording could not be discarded safely.')
    this.runs.delete(runId)
    this.activeNativeRuns.delete(runId)
    this.overlappedRunIds.delete(runId)
  }

  finish(runId: string): Promise<WorkspaceChangeSet | undefined> {
    const existing = this.finishingRuns.get(runId)
    if (existing) return existing.attempt
    const active = this.runs.get(runId)
    const activeNative = this.activeNativeRuns.get(runId)
    const preparing = this.preparingRuns.get(runId)
    const stored = active ? undefined : this.repository.find(runId)
    const sessionId =
      active?.run.sessionId ??
      preparing?.sessionId ??
      activeNative?.sessionId ??
      stored?.sessionId ??
      ''
    const projectId =
      active?.projectId ??
      preparing?.projectId ??
      activeNative?.projectId ??
      stored?.projectId ??
      ''
    const canonicalRoot =
      active?.root ?? activeNative?.canonicalRoot ?? preparing?.canonicalRoot ?? stored?.root
    const attempt = this.finishInternal(runId).finally(() => {
      this.finishingRuns.delete(runId)
    })
    this.finishingRuns.set(runId, {
      sessionId,
      projectId,
      ...(canonicalRoot
        ? { canonicalRoot, checkoutId: workspaceIdentity(canonicalRoot).checkoutId }
        : {}),
      attempt,
    })
    return attempt
  }

  /**
   * Awaits any in-flight `finish(runId)` workspace change finalizations on the same physical
   * checkout as `sessionId` (including Side chats sharing that checkout), returning `true`
   * if at least one in-flight finalization was awaited.
   */
  async awaitFinishingForSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.find(sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    const targetRoot =
      session && project
        ? canonicalizePathSync(this.resolveSessionWorkspaceRoot(session, project).effectiveCwd)
        : undefined
    const pending: Array<Promise<unknown>> = []
    for (const entry of this.finishingRuns.values()) {
      const sameSession = entry.sessionId === sessionId
      const sameRoot =
        targetRoot !== undefined &&
        entry.canonicalRoot !== undefined &&
        rootsOverlap(canonicalizePathSync(entry.canonicalRoot), targetRoot)
      if (sameSession || sameRoot) {
        pending.push(entry.attempt.catch(() => undefined))
      }
    }
    if (pending.length === 0) return false
    await Promise.all(pending)
    return true
  }

  private beginRecording(
    run: AgentRun,
    projectId: string,
    root: VerifiedGitRoot,
    preCheckpointId: string | null,
    snapshot: SnapshotMetadata & { skippedPathStats?: Record<string, string> },
    overlapped: boolean,
    deferredOrphanPrune = false,
  ): ActiveRunRecording {
    const baseline = {
      projectId,
      root: root.scopeRoot,
      rootDevice: root.rootDevice,
      rootInode: root.rootInode,
      preCheckpointId,
      preTreeOid: snapshot.treeOid,
    }
    this.repository.begin({
      ...baseline,
      runId: run.id,
      sessionId: run.sessionId,
      agentId: run.agentId,
    })
    return {
      ...baseline,
      verifiedRoot: root,
      run,
      preSkippedPaths: snapshot.skippedPaths,
      preSkippedPathStats: snapshot.skippedPathStats,
      deferredOrphanPrune,
      effectsUncertain: overlapped,
      overlappedConcurrentSession: overlapped,
    }
  }

  private async prepareRecordingEnd(
    active: ActiveRunRecording,
    verifiedRoot: VerifiedGitRoot,
    protectedDb: ProtectedLiveDbScope,
    signal: AbortSignal,
  ) {
    const runId = active.run.id
    const postSnapshot = await this.captureCheckpointTree(
      verifiedRoot,
      protectedDb,
      signal,
      active.run.sessionId,
      active.projectId,
    )
    const diff = await diffTrees(
      verifiedRoot.topLevel,
      active.preTreeOid,
      postSnapshot.treeOid,
      signal,
      {
        preSkippedPaths: active.preSkippedPaths,
        postSkippedPaths: postSnapshot.skippedPaths,
        ...(active.preSkippedPathStats ? { preSkippedPathStats: active.preSkippedPathStats } : {}),
        ...(postSnapshot.skippedPathStats
          ? { postSkippedPathStats: postSnapshot.skippedPathStats }
          : {}),
        enforceRoundBudget: true,
      },
    )
    let staged
    if (
      postSnapshot.treeOid !== active.preTreeOid ||
      !sameStringSet(active.preSkippedPaths, postSnapshot.skippedPaths) ||
      diff.files.length > 0
    ) {
      staged = await this.stageCheckpointLocked(verifiedRoot, {
        sessionId: active.run.sessionId,
        projectId: active.projectId,
        runId: active.run.id,
        kind: 'turn_settled',
        snapshot: postSnapshot,
        message: `Pact turn settled after run ${active.run.id}`,
        signal,
      })
    }
    return {
      staged,
      postSnapshot,
      settle: (postCheckpointId: string | null) => {
        const wasOverlapped = active.overlappedConcurrentSession || this.overlappedRunIds.has(runId)
        const roundWideReason = diff.truncated
          ? 'This round changed more than 256 files; inspect the full working tree in Git.'
          : wasOverlapped && diff.files.length > 0
            ? 'Another Session or Run overlapped in this Project concurrently; inspect or restore via Session Checkpoints instead of per-round Undo.'
            : null
        if (
          diff.files.length === 0 &&
          roundWideReason === null &&
          !active.effectsUncertain &&
          !wasOverlapped &&
          this.repository.discardEmptyRecording(runId)
        ) {
          return undefined
        }
        return this.repository.settle({
          id: runId,
          postCheckpointId,
          postTreeOid: postSnapshot.treeOid,
          files: diff.files,
          undoUnavailableReason: roundWideReason,
          effectsUncertain: active.effectsUncertain || wasOverlapped,
        })
      },
    }
  }

  // Keep the old native owner and its one recording slot until the lease transaction commits.
  async prepareHandoffBoundary(
    recorderId: string,
    next: AgentRun,
    recording: boolean,
    handoffSignal: AbortSignal,
  ) {
    const native = this.activeNativeRuns.get(recorderId)
    const active = this.runs.get(recorderId)
    if (
      !native ||
      native.sessionId !== next.sessionId ||
      recording !== Boolean(active) ||
      this.finishingRuns.has(recorderId) ||
      this.failedFinalizations.has(recorderId)
    )
      fail('WORKSPACE_BUSY', 'The previous workspace recorder is unavailable.')
    this.abortPrewarmForScope(active?.root ?? native.canonicalRoot)
    const boundary = active
      ? await this.withLockedGitRoot(
          active.root,
          async ({ verifiedRoot, protectedDb, signal }) => {
            assertRootIdentityMatches(
              active.root,
              active.rootDevice,
              active.rootInode,
              verifiedRoot,
            )
            const end = await this.prepareRecordingEnd(active, verifiedRoot, protectedDb, signal)
            let staged = end.staged
            if (!staged) {
              const existingCheckpoint = active.preCheckpointId
                ? this.repository.findCheckpoint(active.preCheckpointId)
                : undefined
              const reusable =
                existingCheckpoint !== undefined &&
                existingCheckpoint.treeOid === end.postSnapshot.treeOid &&
                existingCheckpoint.incomplete === end.postSnapshot.incomplete &&
                sameStringSet(existingCheckpoint.skippedPaths, end.postSnapshot.skippedPaths) &&
                matchesPhysicalRoot(
                  existingCheckpoint.rootDevice,
                  existingCheckpoint.rootInode,
                  verifiedRoot.rootDevice,
                  verifiedRoot.rootInode,
                ) &&
                (await verifyCheckpointRef(
                  verifiedRoot.topLevel,
                  existingCheckpoint.refName,
                  existingCheckpoint.treeOid,
                  signal,
                  existingCheckpoint.commitOid,
                ))
              if (!reusable) {
                staged = await this.stageCheckpointLocked(verifiedRoot, {
                  sessionId: next.sessionId,
                  projectId: active.projectId,
                  runId: next.id,
                  kind: 'task_baseline',
                  snapshot: end.postSnapshot,
                  message: `Pact task baseline before run ${next.id}`,
                  signal,
                })
              }
            }
            return {
              verifiedRoot,
              ...end,
              staged,
            }
          },
          handoffSignal,
        )
      : undefined
    return {
      discard: boundary?.staged?.discard,
      commit: (transaction: (persist: () => WorkspaceChangeSet | undefined) => void) => {
        handoffSignal.throwIfAborted()
        if (
          this.disposed ||
          this.activeNativeRuns.get(recorderId) !== native ||
          (native.directoryId && directoryIdentity(native.canonicalRoot) !== native.directoryId) ||
          this.runs.get(recorderId) !== active ||
          this.finishingRuns.has(recorderId) ||
          this.failedFinalizations.has(recorderId)
        )
          fail('WORKSPACE_BUSY', 'The recorder changed before handoff.')
        let successor: ActiveRunRecording | undefined
        transaction(() => {
          if (!active || !boundary) return undefined
          if (
            directoryIdentity(active.root) !== `${active.rootDevice}:${active.rootInode}` ||
            this.repository.find(recorderId)?.state !== 'recording' ||
            this.repository.find(next.id)
          )
            fail('CONFLICT', 'The workspace changed before handoff.')
          const checkpointId = boundary.staged?.save().id ?? active.preCheckpointId
          const summary = boundary.settle(checkpointId)
          successor = this.beginRecording(
            next,
            active.projectId,
            boundary.verifiedRoot,
            checkpointId,
            boundary.postSnapshot,
            active.overlappedConcurrentSession,
            active.deferredOrphanPrune && !boundary.staged,
          )
          successor.effectsUncertain = true
          this.repository.observeUncertainEffects(next.id)
          return summary
        })
        if (successor) this.runs.set(next.id, successor)
        this.activeNativeRuns.set(next.id, native)
        this.activeNativeRuns.delete(recorderId)
        this.runs.delete(recorderId)
        if (this.overlappedRunIds.delete(recorderId)) this.overlappedRunIds.add(next.id)
        if (active && boundary?.staged) this.schedulePostCommitPrune(active.root, next.sessionId)
      },
    }
  }

  private async finishInternal(runId: string): Promise<WorkspaceChangeSet | undefined> {
    const preparing = this.preparingRuns.get(runId)
    if (preparing) await preparing.attempt.catch(() => undefined)
    const active = this.runs.get(runId)
    if (!active) {
      this.activeNativeRuns.delete(runId)
      this.overlappedRunIds.delete(runId)
      const stored = this.repository.find(runId)
      if (!stored) return undefined
      return stored.state === 'recording'
        ? this.repository.recoverInterruptedRecording(runId)
        : this.repository.summary(runId)
    }
    this.abortPrewarmForScope(active.root)
    let persisted = false
    try {
      const result = await this.withLockedGitRoot(
        active.root,
        async ({ verifiedRoot, protectedDb, signal }) => {
          let discarded = false
          let settled: WorkspaceChangeSet | undefined
          try {
            if (
              verifiedRoot.scopeRoot !== active.root ||
              verifiedRoot.rootDevice !== active.rootDevice ||
              verifiedRoot.rootInode !== active.rootInode
            ) {
              const recovered = this.repository.recoverInterruptedRecording(
                runId,
                'The Project directory identity changed while this round was running; no closing Git checkpoint was written.',
              )
              persisted = true
              return recovered
            }
            const end = await this.prepareRecordingEnd(active, verifiedRoot, protectedDb, signal)
            const checkpoint = end.staged && (await this.saveCheckpoint(end.staged))
            settled = end.settle(checkpoint?.id ?? active.preCheckpointId)
            discarded = settled === undefined
            persisted = true
            if (end.staged) {
              await this.pruneSessionCheckpointsLocked(
                verifiedRoot,
                active.run.sessionId,
                signal,
              ).catch(() => undefined)
              return discarded ? undefined : (this.repository.summary(runId) ?? settled)
            }
            if (active.deferredOrphanPrune) {
              // Only orphan refs remain to be checked. Never replay a baseline deletion list.
              await this.pruneSessionCheckpointsLocked(
                verifiedRoot,
                active.run.sessionId,
                signal,
                undefined,
                [],
              ).catch(() => undefined)
            }
            return settled
          } catch (error) {
            if (persisted) return discarded ? undefined : settled
            const recovered = this.repository.recoverInterruptedRecording(
              runId,
              error instanceof GitRoundBudgetError ? error.message : undefined,
            )
            persisted = true
            return recovered
          }
        },
      )
      return result
    } catch (lockError) {
      if (persisted) throw lockError
      try {
        const recovered = this.repository.recoverInterruptedRecording(runId)
        persisted = true
        return recovered
      } catch (persistError) {
        const failure =
          persistError instanceof Error
            ? persistError
            : new Error('Failed to persist workspace round finalization.')
        this.failedFinalizations.set(runId, {
          sessionId: active.run.sessionId,
          projectId: active.projectId,
          error: failure,
        })
        throw failure
      }
    } finally {
      if (persisted) {
        this.failedFinalizations.delete(runId)
        this.runs.delete(runId)
        this.activeNativeRuns.delete(runId)
        this.overlappedRunIds.delete(runId)
      }
    }
  }

  observeUncertainEffects(runId: string): void {
    const active = this.runs.get(runId)
    if (active) active.effectsUncertain = true
    if (this.repository.find(runId)) this.repository.observeUncertainEffects(runId)
  }

  summary(runId: string): WorkspaceChangeSet | undefined {
    return this.repository.find(runId) ? this.repository.summary(runId) : undefined
  }

  // Per-Round Reads & Undo

  readPage(input: WorkspaceChangesReadInput): WorkspaceChangesPage {
    const parsed = workspaceChangesReadInputSchema.parse(input)
    this.requireAccessibleChangeSet(parsed.changeSetId)
    return this.repository.readPage(parsed)
  }

  async readPageAsync(input: WorkspaceChangesReadInput): Promise<WorkspaceChangesPage> {
    const parsed = workspaceChangesReadInputSchema.parse(input)
    const { record } = this.requireAccessibleChangeSet(parsed.changeSetId)
    if (!parsed.ignoreWhitespace || !record.preTreeOid || !record.postTreeOid) {
      return this.repository.readPage(parsed)
    }
    const persistedFiles = this.repository.files(record.id).filter((file) => !file.hidden)
    if (persistedFiles.length === 0) return this.repository.readPage(parsed)
    return await this.withVerifiedChangeSetRoot(
      record,
      record.root,
      async (verifiedRoot, signal) => {
        let diff: Awaited<ReturnType<typeof diffTrees>>
        try {
          diff = await diffTrees(
            verifiedRoot.topLevel,
            record.preTreeOid!,
            record.postTreeOid!,
            signal,
            { ignoreWhitespace: true, computeSha256: false },
          )
        } catch (error) {
          if (error instanceof GitObjectMissingError) return this.repository.readPage(parsed)
          throw error
        }
        const diffByPath = new Map(diff.files.map((file) => [file.path, file]))
        const latestRecord = this.repository.find(record.id)
        if (
          !latestRecord ||
          latestRecord.preTreeOid !== record.preTreeOid ||
          latestRecord.postTreeOid !== record.postTreeOid
        ) {
          return this.repository.readPage(parsed)
        }
        const currentFiles = this.repository.files(record.id).filter((file) => !file.hidden)
        const changeSet = this.repository.summary(record.id)
        const visibleFiles: WorkspaceFileChange[] = currentFiles.flatMap((persisted) => {
          if (persisted.reason !== null) return [stripBlobOids(persisted)]
          const filtered = diffByPath.get(persisted.path)
          return filtered
            ? [
                {
                  ...stripBlobOids(persisted),
                  additions: filtered.additions,
                  deletions: filtered.deletions,
                },
              ]
            : []
        })
        const paged = paginateWorkspaceFileList(
          visibleFiles,
          parsed.afterPath,
          (files, nextPath) => ({
            changeSet,
            files,
            nextPath,
          }),
        )
        return workspaceChangesPageSchema.parse({ changeSet, ...paged })
      },
    )
  }

  async readFile(
    input: WorkspaceChangeFileReadInput,
    options?: {
      readonly remoteRestricted?: boolean | undefined
      signal?: AbortSignal | undefined
      deadlineAt?: number
    },
  ): Promise<WorkspaceChangeFilePreview> {
    options?.signal?.throwIfAborted()
    const parsed = workspaceChangeFileReadInputSchema.parse(input)
    const { record } = this.requireAccessibleChangeSet(parsed.changeSetId)
    const side = parsed.side
    if (side === 'patch') {
      return unavailableFilePreview(
        record.id,
        record.sessionId,
        parsed.path,
        'patch',
        'not_recorded',
        parsed.patchIndex,
      )
    }
    const file = this.repository.file(parsed.changeSetId, parsed.path)
    if (!file || file.hidden)
      fail('VALIDATION', 'The requested file does not belong to this round.')
    return await this.withVerifiedChangeSetRoot(
      record,
      record.root,
      (verifiedRoot, signal) =>
        this.readDiffEntryPreview({
          cwd: verifiedRoot.topLevel,
          scopeRoot: verifiedRoot.scopeRoot,
          repoPrefix: verifiedRoot.repoPrefix,
          changeSetId: record.id,
          sessionId: record.sessionId,
          entry: file,
          side,
          updatedAt: record.finalizedAt ?? record.createdAt,
          signal,
          ...(options?.remoteRestricted ? { remoteRestricted: true } : {}),
        }),
      options,
    )
  }

  async undo(
    changeSetId: string,
    workspaceBusy?: WorkspaceBusyChecker,
    targetPath?: string,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<WorkspaceChangeSet> {
    const { record, project } = this.requireAccessibleChangeSet(changeSetId)
    this.assertCurrentWorkspace(record.sessionId, record.root, record.workspaceGeneration)
    if (record.workspaceGeneration && (!record.rootDevice || !record.rootInode))
      fail('CONFLICT', 'This change has no verified checkout identity.')
    assertUndoEligible(record)
    if (project.kind !== 'git') fail('VALIDATION', NON_GIT_UNAVAILABLE_REASON)

    return await this.runWriteOperation({
      sessionId: record.sessionId,
      projectId: record.projectId,
      directoryPath: record.root,
      workspaceGeneration: record.workspaceGeneration ?? 0,
      workspaceBusy,
      protectCheckpointIds: [record.preCheckpointId, record.postCheckpointId].filter(
        (id): id is string => id !== null,
      ),
      execute: async ({
        verifiedRoot,
        protectedDb,
        signal,
        deadlineAt,
        beginOp,
        assertPreflightReady,
        onProtectiveCreated,
        markDiskMutated,
      }) => {
        const latestRecord = this.repository.find(changeSetId)
        if (!latestRecord) fail('VALIDATION', 'Workspace changes do not exist.')
        assertUndoEligible(latestRecord)
        assertRootIdentityMatches(
          latestRecord.root,
          latestRecord.rootDevice,
          latestRecord.rootInode,
          verifiedRoot,
        )
        if (
          this.hasOverlappingRecovery(
            verifiedRoot.scopeRoot,
            verifiedRoot.rootDevice,
            verifiedRoot.rootInode,
          )
        ) {
          fail(
            'WORKSPACE_RECOVERY_REQUIRED',
            'An earlier Undo or Checkpoint Restore did not finish cleanly in this Project. Restore from a Session Checkpoint or verify your files before running Undo again.',
          )
        }
        const allFiles = this.repository.files(changeSetId)
        let targets: PersistedWorkspaceFileChange[]
        if (targetPath !== undefined) {
          const safePath = validateSafeRelativePath(targetPath)
          const match = allFiles.find((file) => !file.hidden && file.path === safePath)
          if (!match) fail('VALIDATION', 'The requested file does not belong to this round.')
          if (match.undone) fail('WORKSPACE_UNDO_UNAVAILABLE', 'This file has already been undone.')
          targets = [match]
        } else {
          targets = allFiles.filter((file) => !file.hidden && !file.undone)
        }
        if (options?.remoteRestricted) {
          for (const target of targets) {
            const checkedPath = validateRemoteScopedRelativePath(
              target.path,
              verifiedRoot.repoPrefix,
            )
            if (!checkedPath.ok) fail('PERMISSION_DENIED', checkedPath.reason)
            if (target.previousPath) {
              const checkedPrev = validateRemoteScopedRelativePath(
                target.previousPath,
                verifiedRoot.repoPrefix,
              )
              if (!checkedPrev.ok) fail('PERMISSION_DENIED', checkedPrev.reason)
            }
          }
        }

        const protectedDirs = this.collectProtectedChildProjectDirs(verifiedRoot.scopeRoot)
        const outcome = await executeRoundUndo({
          canonicalRoot: verifiedRoot.scopeRoot,
          topLevel: verifiedRoot.topLevel,
          rootDevice: verifiedRoot.rootDevice,
          rootInode: verifiedRoot.rootInode,
          storageRoot: this.storageRoot,
          protectedLiveDbScope: protectedDb,
          protectedDirs,
          targets,
          signal,
          deadlineAt,
          captureProtectiveCheckpoint: async () => {
            const preUndoSnapshot = await this.captureCheckpointTree(
              verifiedRoot,
              protectedDb,
              signal,
              latestRecord.sessionId,
              latestRecord.projectId,
            )
            if (preUndoSnapshot.incomplete || preUndoSnapshot.skippedPaths.length > 0) {
              fail(
                'CONFLICT',
                'Undo was blocked because the protective checkpoint could not back up files larger than 64 MiB.',
              )
            }
            const created = await this.createCheckpointLocked(verifiedRoot, {
              sessionId: latestRecord.sessionId,
              projectId: latestRecord.projectId,
              runId: latestRecord.runId,
              kind: 'protective_restore',
              sourceCheckpointId: latestRecord.preCheckpointId ?? null,
              snapshot: preUndoSnapshot,
              message: `Pact protective checkpoint before undo of run ${latestRecord.runId}`,
              signal,
            })
            onProtectiveCreated()
            return created
          },
          onBeforeFirstWrite: (plannedPaths, protectiveCheckpointId) =>
            beginOp({
              kind: 'undo',
              changeSetId: latestRecord.id,
              protectiveCheckpointId,
              targets: plannedPaths,
            }),
          onDiskMutated: markDiskMutated,
        })

        if (outcome.opId === null) assertPreflightReady()
        let updatedSummary: WorkspaceChangeSet
        try {
          updatedSummary = this.repository.markFilesUndone(
            changeSetId,
            targetPath !== undefined ? [targetPath] : 'all',
            outcome.opId ?? undefined,
            outcome.appliedPaths,
          )
        } catch {
          fail(
            'WORKSPACE_RECOVERY_REQUIRED',
            'Undo updated files on disk, but Pact could not save the final undone state. Inspect your files or restore from the protective checkpoint.',
          )
        }
        return {
          value: updatedSummary,
          shouldPrune: outcome.appliedCount > 0,
          refreshAfterPrune: () => this.repository.summary(changeSetId),
          protectCheckpointIds: [
            latestRecord.preCheckpointId,
            latestRecord.postCheckpointId,
          ].filter((id): id is string => id !== null),
        }
      },
    })
  }

  // Session Checkpoints & Cumulative Session Diff

  listCheckpoints(input: SessionCheckpointsListInput): SessionCheckpointsList {
    const { sessionId, afterSequence } = sessionCheckpointsListInputSchema.parse(input)
    const { project } = this.requireAccessibleSession(sessionId)
    if (project.kind !== 'git') {
      return sessionCheckpointsListSchema.parse({
        sessionId,
        gitSupported: false,
        unavailableReason: NON_GIT_UNAVAILABLE_REASON,
        checkpoints: [],
      })
    }
    const page = this.repository.listCheckpointsPage(sessionId, afterSequence)
    return sessionCheckpointsListSchema.parse({
      sessionId,
      gitSupported: true,
      unavailableReason: null,
      checkpoints: page.checkpoints,
      ...(page.nextSequence !== null ? { nextSequence: page.nextSequence } : {}),
    })
  }

  findCheckpoint(sessionId: string, checkpointId: string): SessionCheckpointRecord | undefined {
    const checkpoint = this.repository.findCheckpoint(checkpointId)
    return checkpoint && checkpoint.sessionId === sessionId ? checkpoint : undefined
  }

  async previewCheckpointRestore(
    input: SessionCheckpointRestorePreviewInput,
    workspaceBusy?: WorkspaceBusyChecker,
    evaluateContext?: (checkpoint: SessionCheckpointRecord) => {
      forkEligibility?: SessionCheckpointForkEligibility | undefined
      targetAnchor?: SessionCheckpointTargetAnchor | null | undefined
    },
  ): Promise<SessionCheckpointRestorePreview> {
    const parsed = sessionCheckpointRestorePreviewInputSchema.parse(input)
    const { project, effectiveCwd, checkpoint } = this.requireGitCheckpoint(
      parsed.sessionId,
      parsed.checkpointId,
    )
    return await this.withLockedGitRoot(
      effectiveCwd,
      async ({ verifiedRoot, protectedDb, signal }) => {
        this.assertCurrentWorkspace(parsed.sessionId, effectiveCwd, checkpoint.workspaceGeneration)
        const context = evaluateContext?.(checkpoint)
        return await previewCheckpointRestore({
          canonicalRoot: verifiedRoot.scopeRoot,
          topLevel: verifiedRoot.topLevel,
          repoPrefix: verifiedRoot.repoPrefix,
          gitDir: verifiedRoot.gitDir,
          gitCommonDir: verifiedRoot.gitCommonDir,
          gitObjectsDir: verifiedRoot.gitObjectsDir,
          rootDevice: verifiedRoot.rootDevice,
          rootInode: verifiedRoot.rootInode,
          storageRoot: this.storageRoot,
          protectedLiveDbScope: protectedDb,
          checkpoint,
          projectBusy:
            Boolean(workspaceBusy?.(project.id, verifiedRoot.scopeRoot)) ||
            this.hasOverlappingActiveNativeRun(verifiedRoot.scopeRoot),
          ...(context?.forkEligibility !== undefined
            ? { forkEligibility: context.forkEligibility }
            : {}),
          ...(context?.targetAnchor !== undefined ? { targetAnchor: context.targetAnchor } : {}),
          signal,
        })
      },
    )
  }

  async restoreCheckpoint(
    input: SessionCheckpointRestoreInput,
    workspaceBusy?: WorkspaceBusyChecker,
    options?: {
      onCommittedInTransaction?: (
        transaction: Parameters<
          NonNullable<
            Parameters<
              WorkspaceChangesRepository['completeCheckpointRestoreOp']
            >[0]['onCommittedInTransaction']
          >
        >[0],
        outcome: {
          targetCheckpointId: string
          protectiveCheckpointId: string | null
          appliedFileCount: number
        },
      ) => void
      afterCommitLocked?: (result: SessionCheckpointRestoreResult) => Promise<void> | void
      readonly remoteRestricted?: boolean | undefined
    },
  ): Promise<SessionCheckpointRestoreResult> {
    const parsed = sessionCheckpointRestoreInputSchema.parse(input)
    const { project, effectiveCwd, checkpoint } = this.requireGitCheckpoint(
      parsed.sessionId,
      parsed.checkpointId,
    )

    return await this.runWriteOperation({
      sessionId: parsed.sessionId,
      projectId: project.id,
      directoryPath: effectiveCwd,
      workspaceGeneration: checkpoint.workspaceGeneration ?? 0,
      workspaceBusy,
      execute: async ({
        verifiedRoot,
        protectedDb,
        signal,
        deadlineAt,
        beginOp,
        assertPreflightReady,
        onProtectiveCreated,
        markDiskMutated,
      }) => {
        assertRootIdentityMatches(
          effectiveCwd,
          checkpoint.rootDevice,
          checkpoint.rootInode,
          verifiedRoot,
        )
        const outcome = await executeCheckpointRestore({
          canonicalRoot: verifiedRoot.scopeRoot,
          topLevel: verifiedRoot.topLevel,
          repoPrefix: verifiedRoot.repoPrefix,
          gitDir: verifiedRoot.gitDir,
          gitCommonDir: verifiedRoot.gitCommonDir,
          rootDevice: verifiedRoot.rootDevice,
          rootInode: verifiedRoot.rootInode,
          storageRoot: this.storageRoot,
          protectedLiveDbScope: protectedDb,
          protectedDirs: this.collectProtectedChildProjectDirs(verifiedRoot.scopeRoot),
          checkpoint,
          ...(parsed.expectedLiveTreeOid !== undefined
            ? { expectedLiveTreeOid: parsed.expectedLiveTreeOid }
            : {}),
          signal,
          deadlineAt,
          ...(options?.remoteRestricted
            ? {
                validatePlannedPaths: (plannedPaths) => {
                  for (const plannedPath of plannedPaths) {
                    const checked = validateRemoteScopedRelativePath(
                      plannedPath,
                      verifiedRoot.repoPrefix,
                    )
                    if (!checked.ok) fail('PERMISSION_DENIED', checked.reason)
                  }
                },
              }
            : {}),
          captureProtectiveCheckpoint: async (liveSnapshot) => {
            const created = await this.createCheckpointLocked(verifiedRoot, {
              sessionId: parsed.sessionId,
              projectId: project.id,
              runId: null,
              kind: 'protective_restore',
              sourceCheckpointId: checkpoint.id,
              snapshot: liveSnapshot,
              message: `Pact protective checkpoint before restoring ${checkpoint.id}`,
              signal,
            })
            onProtectiveCreated()
            return created
          },
          onBeforeFirstWrite: (plannedPaths, protectiveCheckpointId) => {
            if (options?.remoteRestricted) {
              for (const plannedPath of plannedPaths) {
                const checked = validateRemoteScopedRelativePath(
                  plannedPath,
                  verifiedRoot.repoPrefix,
                )
                if (!checked.ok) fail('PERMISSION_DENIED', checked.reason)
              }
            }
            return beginOp({
              kind: 'checkpoint_restore',
              protectiveCheckpointId,
              targetCheckpointId: checkpoint.id,
              targets: plannedPaths,
            })
          },
          onDiskMutated: markDiskMutated,
        })

        if (outcome.opId === null) assertPreflightReady()
        let resolvedSets: WorkspaceChangeSet[] = []
        try {
          resolvedSets = this.repository.completeCheckpointRestoreOp({
            opId: outcome.opId,
            sessionId: parsed.sessionId,
            checkpointId: checkpoint.id,
            protectiveCheckpointId: outcome.protectiveCheckpoint?.id ?? null,
            appliedFileCount: outcome.appliedFileCount,
            appliedFiles: outcome.appliedFiles,
            targetTreeOid: checkpoint.treeOid,
            liveTreeOidBefore: outcome.liveTreeOidBefore,
            resolveRootRecovery: {
              root: verifiedRoot.scopeRoot,
              rootDevice: verifiedRoot.rootDevice,
              rootInode: verifiedRoot.rootInode,
              clearOrphanedApplying: true,
            },
            ...(options?.onCommittedInTransaction
              ? {
                  onCommittedInTransaction: (transaction) => {
                    options.onCommittedInTransaction?.(transaction, {
                      targetCheckpointId: checkpoint.id,
                      protectiveCheckpointId: outcome.protectiveCheckpoint?.id ?? null,
                      appliedFileCount: outcome.appliedFileCount,
                    })
                  },
                }
              : {}),
          })
        } catch {
          fail(
            'WORKSPACE_RECOVERY_REQUIRED',
            'Checkpoint restore wrote workspace files, but Pact could not save the final audit receipt.',
          )
        }
        if (resolvedSets.length > 0) this.onChangeSetsUpdated?.(resolvedSets)
        const result = sessionCheckpointRestoreResultSchema.parse({
          restoredCheckpoint: toPublicSessionCheckpoint(checkpoint),
          protectiveCheckpoint: outcome.protectiveCheckpoint,
          appliedFileCount: outcome.appliedFileCount,
          nativeContextPolicy: 'workspace_files_only',
          notice: CHECKPOINT_RESTORE_NOTICE,
        })
        if (options?.afterCommitLocked) {
          await options.afterCommitLocked(result)
        }
        return {
          value: result,
          shouldPrune: outcome.protectiveCheckpoint !== null,
          ...(outcome.protectiveCheckpoint
            ? { protectCheckpointIds: [outcome.protectiveCheckpoint.id] }
            : {}),
        }
      },
    })
  }

  async readSessionDiff(input: SessionDiffReadInput): Promise<SessionDiffPage> {
    const parsed = sessionDiffReadInputSchema.parse(input)
    const target = parsed.target ?? 'latest_checkpoint'
    const { project, effectiveCwd, generation } = this.requireAccessibleSession(parsed.sessionId)
    if (project.kind !== 'git') {
      return emptySessionDiffPage(parsed.sessionId, target, NON_GIT_UNAVAILABLE_REASON)
    }
    return this.withLockedGitRoot(effectiveCwd, async (locked) => {
      this.assertCurrentWorkspace(parsed.sessionId, effectiveCwd, generation)
      const baseline = this.repository.findBaselineCheckpoint(parsed.sessionId, locked.verifiedRoot)
      if (!baseline) return emptySessionDiffPage(parsed.sessionId, target, null)
      return withSessionDiffTarget(
        this.repository,
        this.storageRoot,
        locked,
        baseline,
        target,
        (ctx) =>
          readSessionDiffPageFromContext(ctx, {
            sessionId: parsed.sessionId,
            target,
            ignoreWhitespace: parsed.ignoreWhitespace,
            afterPath: parsed.afterPath,
          }),
      )
    })
  }

  async readSessionDiffFile(
    input: SessionDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<WorkspaceChangeFilePreview> {
    const parsed = sessionDiffFileReadInputSchema.parse(input)
    const safePath = validateSafeRelativePath(parsed.path)
    const target = parsed.target ?? 'latest_checkpoint'
    const { project, effectiveCwd, generation } = this.requireAccessibleSession(parsed.sessionId)
    if (project.kind !== 'git') fail('VALIDATION', NON_GIT_UNAVAILABLE_REASON)
    return this.withLockedGitRoot(effectiveCwd, async (locked) => {
      this.assertCurrentWorkspace(parsed.sessionId, effectiveCwd, generation)
      const baseline = this.repository.findBaselineCheckpoint(parsed.sessionId, locked.verifiedRoot)
      if (!baseline) fail('VALIDATION', 'No Session Checkpoint baseline exists yet.')
      return withSessionDiffTarget(
        this.repository,
        this.storageRoot,
        locked,
        baseline,
        target,
        (ctx) =>
          readSessionDiffFileFromContext(ctx, {
            sessionId: parsed.sessionId,
            safePath,
            side: parsed.side,
            remoteRestricted: options?.remoteRestricted,
          }),
      )
    })
  }

  async readWorkingTreeDiff(input: WorkingTreeDiffReadInput): Promise<WorkingTreeDiffPage> {
    const parsed = workingTreeDiffReadInputSchema.parse(input)
    const { project, effectiveCwd } = this.requireAccessibleSession(parsed.sessionId)
    if (project.kind !== 'git') {
      return emptyWorkingTreeDiffPage(parsed.sessionId, {
        gitSupported: false,
        unavailableReason: NON_GIT_UNAVAILABLE_REASON,
      })
    }
    return await this.withLockedGitRoot(
      effectiveCwd,
      async ({ verifiedRoot, protectedDb, signal }) => {
        this.requireAccessibleSession(parsed.sessionId)
        return await readWorkingTreeDiffPage({
          sessionId: parsed.sessionId,
          verifiedRoot,
          storageRoot: this.storageRoot,
          protectedDb,
          afterPath: parsed.afterPath,
          ignoreWhitespace: parsed.ignoreWhitespace,
          signal,
        })
      },
    )
  }

  async readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    options?: { readonly remoteRestricted?: boolean | undefined },
  ): Promise<WorkspaceChangeFilePreview> {
    const parsed = workingTreeDiffFileReadInputSchema.parse(input)
    const safePath = validateSafeRelativePath(parsed.path)
    const { project, effectiveCwd } = this.requireAccessibleSession(parsed.sessionId)
    if (project.kind !== 'git') fail('VALIDATION', NON_GIT_UNAVAILABLE_REASON)
    return await this.withLockedGitRoot(
      effectiveCwd,
      async ({ verifiedRoot, protectedDb, signal }) => {
        this.requireAccessibleSession(parsed.sessionId)
        return await readWorkingTreeDiffFilePreview({
          sessionId: parsed.sessionId,
          safePath,
          side: parsed.side,
          verifiedRoot,
          storageRoot: this.storageRoot,
          protectedDb,
          signal,
          ...(options?.remoteRestricted ? { remoteRestricted: true } : {}),
        })
      },
    )
  }

  // Coordination, cancellation, and disposal

  async runWithCheckoutLock<T>(
    sessionId: string,
    signal: AbortSignal,
    task: () => Promise<T> | T,
  ): Promise<T> {
    const { effectiveCwd } = this.requireAccessibleSession(sessionId)
    const canonicalRoot = canonicalizePathSync(effectiveCwd)
    return await this.withCheckoutLock(canonicalRoot, async () => await task(), signal)
  }

  cancelUndoForNativeSession(sessionId: string): void {
    const session = this.sessions.find(sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    if (session && project) {
      const workspace = this.resolveSessionWorkspaceRoot(session, project)
      this.cancelPreflightWritesForScope(canonicalizePathSync(workspace.effectiveCwd))
    }
  }

  private cancelPreflightWritesForScope(canonicalDir: string): void {
    this.abortPrewarmForScope(canonicalDir)
    for (const op of this.activeWriteOps) {
      if (op.phase === 'preflight' && rootsOverlap(op.canonicalRoot, canonicalDir)) {
        op.controller.abort(
          new WorkspaceChangeError(
            'WORKSPACE_BUSY',
            'An Agent started while a workspace restore was preparing.',
          ),
        )
      }
    }
  }

  private async drainOverlappingApplyingWrites(
    runId: string,
    projectId: string,
    canonicalDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (;;) {
      this.cancelPreflightWritesForScope(canonicalDir)
      const overlappingApplying = [...this.activeWriteOps].filter(
        (op) => op.phase === 'applying' && rootsOverlap(op.canonicalRoot, canonicalDir),
      )
      const overlappingFinishing = [...this.finishingRuns.entries()]
        .filter(
          ([otherRunId, task]) =>
            otherRunId !== runId &&
            (task.canonicalRoot !== undefined
              ? rootsOverlap(task.canonicalRoot, canonicalDir)
              : task.projectId === projectId),
        )
        .map(([, task]) => task.attempt)
      if (overlappingApplying.length === 0 && overlappingFinishing.length === 0) return
      await raceWithAbort(
        Promise.all([
          ...overlappingApplying.map((op) => op.done.catch(() => undefined)),
          ...overlappingFinishing.map((attempt) => attempt.catch(() => undefined)),
        ]),
        signal,
        () =>
          new WorkspaceChangeError(
            'WORKSPACE_BUSY',
            'An active workspace operation is still finishing in this directory.',
          ),
      )
    }
  }

  private hasOverlappingActiveNativeRun(canonicalRoot: string): boolean {
    for (const other of this.activeNativeRuns.values()) {
      if (rootsOverlap(other.canonicalRoot, canonicalRoot)) {
        return true
      }
    }
    return false
  }

  private hasOverlappingWriteOp(
    excludeOp: ActiveWriteOperation | null,
    canonicalRoot: string,
  ): boolean {
    for (const op of this.activeWriteOps) {
      if (op === excludeOp) continue
      if (op.canonicalRoot !== canonicalRoot && rootsOverlap(op.canonicalRoot, canonicalRoot)) {
        return true
      }
    }
    return false
  }

  private allPendingRecords(): Array<{
    sessionId: string
    projectId: string
    wait?: Promise<unknown>
    propagateFailure?: boolean
  }> {
    return [
      ...[...this.runs.values()].map((r) => ({
        sessionId: r.run.sessionId,
        projectId: r.projectId,
      })),
      ...[...this.preparingRuns.values()].map((t) => ({
        sessionId: t.sessionId,
        projectId: t.projectId,
        wait: t.attempt,
      })),
      ...[...this.finishingRuns.values()].map((t) => ({
        sessionId: t.sessionId,
        projectId: t.projectId,
        wait: t.attempt,
        propagateFailure: true,
      })),
      ...[...this.activeWriteOps].map((o) => ({
        sessionId: o.sessionId,
        projectId: o.projectId,
        wait: o.done,
      })),
    ]
  }

  pendingSessionIds(): string[] {
    return [
      ...new Set(
        [
          ...this.allPendingRecords().map((item) => item.sessionId),
          ...[...this.failedFinalizations.values()].map((item) => item.sessionId),
        ].filter(Boolean),
      ),
    ]
  }

  hasSessionWork(sessionId: string): boolean {
    return (
      this.hasPendingFinalization({ kind: 'session', sessionId }) ||
      [...this.activeNativeRuns.values()].some((run) => run.sessionId === sessionId)
    )
  }

  hasPendingFinalization(scope?: WorkspaceArchiveScope): boolean {
    return (
      this.allPendingRecords().some((item) =>
        matchesArchiveScope(scope, item.sessionId, item.projectId),
      ) ||
      [...this.failedFinalizations.values()].some((item) =>
        matchesArchiveScope(scope, item.sessionId, item.projectId),
      )
    )
  }

  async awaitFinalization(scope?: WorkspaceArchiveScope): Promise<void> {
    const items = this.allPendingRecords().filter(
      (item) => item.wait && matchesArchiveScope(scope, item.sessionId, item.projectId),
    )
    const results = await Promise.allSettled(items.map((item) => item.wait!))
    for (let i = 0; i < results.length; i += 1) {
      const outcome = results[i]!
      if (outcome.status === 'rejected' && items[i]!.propagateFailure) {
        throw outcome.reason
      }
    }
    for (const failed of this.failedFinalizations.values()) {
      if (matchesArchiveScope(scope, failed.sessionId, failed.projectId)) {
        throw failed.error
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const pendingPrewarms = [...this.prewarmingByScope.values()].map((entry) => {
      entry.controller.abort()
      return entry.done
    })
    this.prewarmingByScope.clear()
    for (const op of this.activeWriteOps) {
      if (op.phase === 'preflight') {
        op.controller.abort(new WorkspaceChangeError('PERMISSION_DENIED', 'Pact is closing.'))
      }
    }
    await Promise.all([
      ...pendingPrewarms,
      ...[...this.preparingRuns.values()].map((p) => p.attempt.catch(() => undefined)),
    ])
    for (const runId of this.runs.keys()) {
      if (!this.finishingRuns.has(runId)) void this.finish(runId).catch(() => undefined)
    }
    const finishOutcomes = await Promise.allSettled(
      [...this.finishingRuns.values()].map((task) => task.attempt),
    )
    await Promise.all([
      ...[...this.activeWriteOps].map((op) => op.done.catch(() => undefined)),
      ...this.pendingPrunes,
      this.lockPool.drainAll(),
    ])
    clearRawBlobCache()
    for (const outcome of finishOutcomes) {
      if (outcome.status === 'rejected') throw outcome.reason
    }
    const firstFailed = this.failedFinalizations.values().next().value
    if (firstFailed) throw firstFailed.error
  }

  // Shared internal orchestration helpers

  private async runWriteOperation<T>(input: {
    sessionId: string
    projectId: string
    directoryPath: string
    workspaceGeneration: number
    workspaceBusy?: WorkspaceBusyChecker | undefined
    protectCheckpointIds?: readonly string[]
    execute: (ctx: {
      verifiedRoot: VerifiedGitRoot
      protectedDb: ProtectedLiveDbScope
      signal: AbortSignal
      deadlineAt: number
      beginOp: (params: {
        kind: 'undo' | 'checkpoint_restore'
        changeSetId?: string
        protectiveCheckpointId: string | null
        targetCheckpointId?: string
        targets: string[]
      }) => Promise<string>
      assertPreflightReady: () => void
      onProtectiveCreated: () => void
      markDiskMutated: () => void
    }) => Promise<{
      value: T
      shouldPrune: boolean
      refreshAfterPrune?: () => T
      protectCheckpointIds?: readonly string[]
    }>
  }): Promise<T> {
    if (this.disposed) fail('PERMISSION_DENIED', 'Pact is closing.')
    const initialCanonicalRoot = canonicalizePathSync(input.directoryPath)
    this.abortPrewarmForScope(initialCanonicalRoot)
    this.assertArchiveAndBusyClear(
      input.sessionId,
      input.projectId,
      input.workspaceBusy,
      initialCanonicalRoot,
      null,
    )
    if (this.activeWriteOps.size >= MAX_ACTIVE_WRITE_OPS) {
      fail(
        'WORKSPACE_BUSY',
        'All five workspace write operation slots are busy. Wait for an active Undo or Restore to finish.',
      )
    }

    const canonicalRoot = await realpath(input.directoryPath).catch(() =>
      resolve(input.directoryPath),
    )
    this.assertArchiveAndBusyClear(
      input.sessionId,
      input.projectId,
      input.workspaceBusy,
      canonicalRoot,
      null,
    )
    const deadlineAt = performance.now() + WORKSPACE_OPERATION_TIMEOUT_MS
    const deadline = createDeadlineController(WORKSPACE_OPERATION_TIMEOUT_MS)
    const doneDeferred = Promise.withResolvers<void>()
    const writeOp: ActiveWriteOperation = {
      sessionId: input.sessionId,
      projectId: input.projectId,
      canonicalRoot,
      checkoutId: workspaceIdentity(canonicalRoot).checkoutId,
      controller: deadline.controller,
      phase: 'preflight',
      done: doneDeferred.promise,
    }
    this.activeWriteOps.add(writeOp)
    try {
      this.onMutationChanged?.(writeOp.canonicalRoot)
      const protectedDb = await this.getProtectedLiveDbScope()
      return await this.withCheckoutLock(
        canonicalRoot,
        async () => {
          const assertPreflightReady = (): void => {
            this.assertCurrentWorkspace(
              input.sessionId,
              input.directoryPath,
              input.workspaceGeneration,
            )
            deadline.signal.throwIfAborted()
            this.assertArchiveAndBusyClear(
              input.sessionId,
              input.projectId,
              input.workspaceBusy,
              writeOp.canonicalRoot,
              writeOp,
            )
            if (deadlineAt <= performance.now()) {
              fail(
                'TIMEOUT',
                'Workspace write operation exceeded its deadline before modifying files.',
              )
            }
          }
          assertPreflightReady()
          const verifiedRoot = await this.resolveCanonicalGitRoot(
            input.directoryPath,
            deadline.signal,
          )
          writeOp.canonicalRoot = verifiedRoot.scopeRoot
          assertPreflightReady()
          let activeOpId: string | null = null
          let diskMutated = false
          let wroteProtective = false
          let didPrune = false
          try {
            const result = await input.execute({
              verifiedRoot,
              protectedDb,
              signal: deadline.signal,
              deadlineAt,
              beginOp: async (params) => {
                assertPreflightReady()
                const op = this.repository.beginRestoreOp({
                  projectId: input.projectId,
                  sessionId: input.sessionId,
                  changeSetId: params.changeSetId ?? null,
                  kind: params.kind,
                  root: verifiedRoot.scopeRoot,
                  rootDevice: verifiedRoot.rootDevice,
                  rootInode: verifiedRoot.rootInode,
                  protectiveCheckpointId: params.protectiveCheckpointId,
                  targetCheckpointId: params.targetCheckpointId ?? null,
                  targets: params.targets,
                })
                activeOpId = op.id
                writeOp.phase = 'applying'
                return op.id
              },
              assertPreflightReady,
              onProtectiveCreated: () => {
                wroteProtective = true
              },
              markDiskMutated: () => {
                diskMutated = true
              },
            })
            if (result.shouldPrune || wroteProtective) {
              didPrune = true
              const protectedIds = new Set([
                ...(input.protectCheckpointIds ?? []),
                ...(result.protectCheckpointIds ?? []),
              ])
              await this.pruneSessionCheckpointsLocked(
                verifiedRoot,
                input.sessionId,
                deadline.signal,
                protectedIds.size > 0 ? protectedIds : undefined,
              ).catch(() => undefined)
              return result.refreshAfterPrune ? result.refreshAfterPrune() : result.value
            }
            return result.value
          } catch (error) {
            if (activeOpId !== null) {
              const needsRecovery =
                diskMutated ||
                (error instanceof WorkspaceChangeError &&
                  error.code === 'WORKSPACE_RECOVERY_REQUIRED')
              if (needsRecovery) {
                try {
                  this.repository.markRestoreOpRecoveryRequired(
                    activeOpId,
                    error instanceof Error
                      ? error.message
                      : 'Workspace write operation stopped partway through applying files.',
                  )
                } catch {
                  /* Never delete an applying row once disk writes occurred. */
                }
              } else {
                this.repository.cancelRestoreOpBeforeWrite(activeOpId)
              }
            }
            if (wroteProtective && !didPrune) {
              const cleanupDeadline = createDeadlineController(5_000)
              try {
                const protectedIds = input.protectCheckpointIds?.length
                  ? new Set(input.protectCheckpointIds)
                  : undefined
                await this.pruneSessionCheckpointsLocked(
                  verifiedRoot,
                  input.sessionId,
                  cleanupDeadline.signal,
                  protectedIds,
                ).catch(() => undefined)
              } finally {
                cleanupDeadline.dispose()
              }
            }
            throw error
          }
        },
        deadline.signal,
      )
    } finally {
      deadline.dispose()
      this.activeWriteOps.delete(writeOp)
      doneDeferred.resolve()
      this.onMutationChanged?.(writeOp.canonicalRoot)
    }
  }

  private async withLockedGitRoot<T>(
    directoryPath: string,
    task: (ctx: {
      verifiedRoot: VerifiedGitRoot
      protectedDb: ProtectedLiveDbScope
      signal: AbortSignal
    }) => Promise<T>,
    parentSignal?: AbortSignal,
  ): Promise<T> {
    const deadline = createDeadlineController(WORKSPACE_OPERATION_TIMEOUT_MS, parentSignal)
    try {
      const [protectedDb, canonicalRoot] = await Promise.all([
        this.getProtectedLiveDbScope(),
        realpath(directoryPath).catch(() => resolve(directoryPath)),
      ])
      return await this.withCheckoutLock(
        canonicalRoot,
        async () => {
          deadline.signal.throwIfAborted()
          const verifiedRoot = await this.resolveCanonicalGitRoot(directoryPath, deadline.signal)
          return await task({ verifiedRoot, protectedDb, signal: deadline.signal })
        },
        deadline.signal,
      )
    } finally {
      deadline.dispose()
    }
  }

  private async withVerifiedChangeSetRoot<T>(
    record: WorkspaceChangeSetRecord,
    directoryPath: string,
    task: (verifiedRoot: VerifiedGitRoot, signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal | undefined; deadlineAt?: number },
  ): Promise<T> {
    const remaining =
      options?.deadlineAt === undefined
        ? WORKSPACE_OPERATION_TIMEOUT_MS
        : Math.min(WORKSPACE_OPERATION_TIMEOUT_MS, options.deadlineAt - performance.now())
    if (remaining <= 0) throw new WorkspaceChangeError('TIMEOUT', 'Preview time limit exceeded.')
    const deadline = createDeadlineController(remaining, options?.signal)
    try {
      const verifiedRoot = await this.resolveCanonicalGitRoot(directoryPath, deadline.signal)
      assertRootIdentityMatches(record.root, record.rootDevice, record.rootInode, verifiedRoot)
      deadline.signal.throwIfAborted()
      const result = await task(verifiedRoot, deadline.signal)
      deadline.signal.throwIfAborted()
      return result
    } finally {
      deadline.dispose()
    }
  }

  /** Hold the destination lock until the caller saves the staged ref in the binding transaction. */
  async withPromotionBaseline<T>(
    sessionId: string,
    projectId: string,
    path: string,
    signal: AbortSignal,
    commit: (save: StagedCheckpoint['save'], copiedDirtyFileCount: number) => T,
    prepare?: (
      root: VerifiedGitRoot,
      db: ProtectedLiveDbScope,
      signal: AbortSignal,
    ) => Promise<void | {
      count: number
      verify: () => Promise<void>
      finish: (committed: boolean) => Promise<void>
    }>,
  ): Promise<T> {
    return this.withLockedGitRoot(
      path,
      async ({ verifiedRoot, protectedDb, signal: deadline }) => {
        if (this.disposed || this.hasActiveOrUnsettledWorkInRoot(projectId, path))
          fail('WORKSPACE_BUSY', 'The destination checkout is busy.')
        const transfer = await prepare?.(verifiedRoot, protectedDb, deadline)
        let committed = false
        try {
          const snapshot = await this.captureCheckpointTree(verifiedRoot, protectedDb, deadline)
          try {
            if (snapshot.incomplete || snapshot.skippedPaths.length)
              fail('CONFLICT', 'A complete baseline could not be captured for this checkout.')
            const staged = await this.stageCheckpointLocked(verifiedRoot, {
              sessionId,
              projectId,
              runId: null,
              kind: 'task_baseline',
              snapshot,
              message: 'Pact worktree promotion baseline',
              signal: deadline,
            })
            try {
              await transfer?.verify()
              deadline.throwIfAborted()
              if (
                this.disposed ||
                directoryIdentity(path) !== `${verifiedRoot.rootDevice}:${verifiedRoot.rootInode}`
              )
                fail('CONFLICT', 'The destination checkout changed during promotion.')
              const result = commit(staged.save, transfer?.count ?? 0)
              committed = true
              return result
            } catch (error) {
              await staged.discard()
              throw error
            }
          } finally {
            await snapshot.cleanup().catch(() => undefined)
          }
        } finally {
          await transfer?.finish(committed)
        }
      },
      signal,
    )
  }

  private markConcurrentRunsOverlapped(runId: string, canonicalRoot: string): boolean {
    let overlapped = false
    for (const [otherRunId, other] of this.activeNativeRuns) {
      if (otherRunId === runId) continue
      // Admission locks the checkout. Undo attribution only covers the recorded subtree.
      if (!pathsOverlap(other.canonicalRoot, canonicalRoot)) {
        continue
      }
      overlapped = true
      this.overlappedRunIds.add(runId)
      this.overlappedRunIds.add(otherRunId)
      const existing = this.runs.get(otherRunId)
      if (existing) {
        existing.overlappedConcurrentSession = true
        existing.effectsUncertain = true
      }
    }
    return overlapped
  }

  private readDiffEntryPreview(
    input: Parameters<typeof readDiffEntryPreview>[0],
  ): Promise<WorkspaceChangeFilePreview> {
    return readDiffEntryPreview(input)
  }

  private assertArchiveAndBusyClear(
    sessionId: string,
    projectId: string,
    workspaceBusy: WorkspaceBusyChecker | undefined,
    canonicalRoot: string,
    excludeWriteOp?: ActiveWriteOperation | null,
  ): void {
    if (this.isSessionArchiveBlocked?.(sessionId)) {
      fail(
        'CONFLICT',
        'Wait for the active Archive operation to finish before modifying workspace files.',
      )
    }
    if (
      workspaceBusy?.(projectId, canonicalRoot) ||
      this.hasOverlappingActiveNativeRun(canonicalRoot)
    ) {
      fail(
        'WORKSPACE_BUSY',
        'Wait for the active Agent Run in this Project to finish before modifying workspace files.',
      )
    }
    if (
      this.hasOverlappingWriteOp(excludeWriteOp ?? null, canonicalRoot) ||
      this.isExternalRootBusy?.(canonicalRoot)
    ) {
      fail(
        'WORKSPACE_BUSY',
        'Another Undo, Checkpoint Restore, or worktree Git operation is already modifying files in an overlapping directory.',
      )
    }
  }

  private async getProtectedLiveDbScope(): Promise<ProtectedLiveDbScope> {
    this.protectedLiveDbScope ??= await resolveProtectedLiveDbPaths(this.liveDatabaseFile)
    return this.protectedLiveDbScope
  }

  private assertCurrentWorkspace(
    sessionId: string,
    path: string,
    generation: number | undefined,
  ): void {
    const current = this.requireAccessibleSession(sessionId)
    if (current.effectiveCwd !== path || current.generation !== (generation ?? 0))
      fail('CONFLICT', 'This change belongs to an earlier Session workspace and is read-only.')
  }

  private requireAccessibleSession(sessionId: string): {
    generation: number
    project: { id: string; directoryPath: string; kind: 'git' | 'directory' }
    effectiveCwd: string
  } {
    const session = this.sessions.find(sessionId)
    const project = session ? this.projects.find(session.projectId) : undefined
    if (!session || session.status === 'archived' || !project || project.archivedAt) {
      fail('VALIDATION', 'This Session or Project is unavailable.')
    }
    return {
      project,
      generation: session.workspaceGeneration ?? 0,
      effectiveCwd: this.resolveSessionWorkspaceRoot(session, project).effectiveCwd,
    }
  }

  private requireAccessibleChangeSet(changeSetId: string): {
    record: ReturnType<WorkspaceChangesRepository['find']> & {}
    project: { id: string; directoryPath: string; kind: 'git' | 'directory' }
  } {
    const record = this.repository.find(changeSetId)
    if (!record) fail('VALIDATION', 'Workspace changes do not exist.')
    return { record, project: this.requireAccessibleSession(record.sessionId).project }
  }

  private requireGitCheckpoint(
    sessionId: string,
    checkpointId: string,
  ): {
    project: { id: string; directoryPath: string }
    effectiveCwd: string
    checkpoint: SessionCheckpointRecord
  } {
    const { project, effectiveCwd } = this.requireAccessibleSession(sessionId)
    if (project.kind !== 'git') fail('VALIDATION', NON_GIT_UNAVAILABLE_REASON)
    const checkpoint = this.repository.findCheckpoint(checkpointId)
    if (!checkpoint || checkpoint.sessionId !== sessionId || checkpoint.projectId !== project.id) {
      fail('VALIDATION', 'This Session Checkpoint does not belong to the requested Session.')
    }
    this.assertCurrentWorkspace(sessionId, effectiveCwd, checkpoint.workspaceGeneration)
    if (checkpoint.workspaceGeneration && (!checkpoint.rootDevice || !checkpoint.rootInode))
      fail('CONFLICT', 'This checkpoint has no verified checkout identity.')
    return { project, effectiveCwd, checkpoint }
  }

  private async resolveCanonicalGitRoot(
    directoryPath: string,
    signal: AbortSignal,
  ): Promise<VerifiedGitRoot> {
    const resolved = await realpath(directoryPath)
    if (resolved !== directoryPath) {
      fail('VALIDATION', 'The registered Project root was replaced or redirected.')
    }
    return await verifyGitWorktreeRoot(resolved, signal, { allowSubdirectory: true })
  }

  private async createCheckpointLocked(
    verifiedRoot: VerifiedGitRoot,
    input: Parameters<WorkspaceChanges['stageCheckpointLocked']>[1],
  ): Promise<SessionCheckpointRecord> {
    return this.saveCheckpoint(await this.stageCheckpointLocked(verifiedRoot, input))
  }

  private async saveCheckpoint(staged: StagedCheckpoint) {
    try {
      return staged.save()
    } catch (error) {
      await staged.discard()
      throw error
    }
  }

  private async stageCheckpointLocked(
    verifiedRoot: VerifiedGitRoot,
    input: {
      sessionId: string
      projectId: string
      runId: string | null
      kind: SessionCheckpointKind
      sourceCheckpointId?: string | null
      snapshot: SnapshotMetadata
      message: string
      signal: AbortSignal
    },
  ): Promise<StagedCheckpoint> {
    return await stageSessionCheckpointRef({
      repository: this.repository,
      lockPool: this.lockPool,
      verifiedRoot,
      ...input,
    })
  }

  private schedulePostCommitPrune(directoryPath: string, sessionId: string): void {
    if (this.disposed) return
    const task = this.withLockedGitRoot(directoryPath, async ({ verifiedRoot, signal }) => {
      await this.pruneSessionCheckpointsLocked(verifiedRoot, sessionId, signal)
    })
      .catch(() => undefined)
      .finally(() => {
        this.pendingPrunes.delete(task)
      })
    this.pendingPrunes.add(task)
  }

  private async pruneSessionCheckpointsLocked(
    verifiedRoot: VerifiedGitRoot,
    sessionId: string,
    signal: AbortSignal,
    extraProtectedIds?: ReadonlySet<string>,
    prunable?: readonly SessionCheckpointRecord[],
  ): Promise<void> {
    await pruneSessionCheckpoints({
      repository: this.repository,
      lockPool: this.lockPool,
      verifiedRoot,
      sessionId,
      signal,
      ...(extraProtectedIds ? { extraProtectedIds } : {}),
      ...(prunable !== undefined ? { prunable } : {}),
      ...(this.onChangeSetsUpdated ? { onChangeSetsUpdated: this.onChangeSetsUpdated } : {}),
    })
  }

  async deleteSessionCheckpointRefs(
    projectDirectory: string,
    targets: ReadonlyArray<{ readonly refName: string; readonly expectedCommitOid: string }>,
  ): Promise<void> {
    if (this.disposed || targets.length === 0) return
    const deadline = createDeadlineController(5_000)
    try {
      const verifiedRoot = await this.resolveCanonicalGitRoot(projectDirectory, deadline.signal)
      await this.withSharedGitCommonDirLock(
        verifiedRoot.gitCommonDir,
        async () => {
          await deleteCheckpointRefsBatch(verifiedRoot.topLevel, targets, deadline.signal, {
            priority: 'background',
          })
        },
        deadline.signal,
      )
    } catch {
      // Best-effort post-commit cleanup; never fails a committed session deletion.
    } finally {
      deadline.dispose()
    }
  }

  private withCheckoutLock<T>(
    canonicalRoot: string,
    task: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.lockPool.withCheckoutLock(canonicalRoot, task, signal)
  }

  /**
   * Leaf lock serializing shared Git common-dir ref updates (`refs/pact/checkpoints/*` and
   * `packed-refs.lock`) across a repository and all its linked worktrees.
   * Callers MUST NEVER acquire `withCheckoutLock` while holding this lock.
   */
  private withSharedGitCommonDirLock<T>(
    gitCommonDir: string,
    task: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return this.lockPool.withSharedGitCommonDirLock(gitCommonDir, task, signal)
  }
}
