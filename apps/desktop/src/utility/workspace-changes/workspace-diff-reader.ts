import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'

import {
  SESSION_LINE_ORIGINS_TIMEOUT_MS,
  validateRemoteWorkspaceRelativePath,
  WORKSPACE_OPERATION_TIMEOUT_MS,
  workspaceChangesReadInputSchema,
  workspaceChangesPageSchema,
  workspaceChangeFileReadInputSchema,
  type WorkspaceChangeFileReadInput,
  type WorkspaceChangesPage,
  type WorkspaceChangesReadInput,
  sessionDiffFileReadInputSchema,
  sessionDiffPageSchema,
  sessionDiffReadInputSchema,
  sessionLineOriginsReadInputSchema,
  sessionLineOriginsSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffPageSchema,
  workingTreeDiffReadInputSchema,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type SessionLineOrigins,
  type SessionLineOriginsReadInput,
  type WorkingTreeDiffFileReadInput,
  type WorkingTreeDiffPage,
  type WorkingTreeDiffReadInput,
  type WorkspaceChangeFilePreview,
  type WorkspaceFileChange,
} from '@pact/contracts'
import {
  NON_GIT_RECORDING_UNAVAILABLE_REASON,
  matchesPhysicalRoot,
  paginateWorkspaceFileList,
  type SessionCheckpointRecord,
  type WorkspaceChangesRepository,
  type WorkspaceChangeSetRecord,
} from '@pact/persistence'

import { compareRecordedFiles } from './cross-head-attribution'
import {
  diffTrees,
  GitObjectMissingError,
  unavailableFilePreview,
  revParseQuiet,
  validateRemoteScopedRelativePath,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import {
  LineOriginError,
  readLineOriginTarget,
  traceLineOriginHistory,
  unavailableLineOrigins,
} from './session-line-origins'
import {
  captureLiveTree,
  captureWorkingTreeDiff,
  emptyWorkingTreeDiffPage,
  skippedPathFingerprint,
  readSessionTreeDiffFilePreview,
  readWorkingTreeDiffFilePreview,
  tryFastLiveFilePreview,
  type LiveTreeContext,
} from './working-tree-diff'
import {
  createDeadlineController,
  raceWithAbort,
  isCommitAncestor,
  isContentContinuousHeadAdvance,
  emptySessionDiffPage,
  assertRootIdentityMatches,
  readDiffEntryPreview,
  sameCheckoutOrPathOverlap,
  tryCheckoutId,
  stripBlobOids,
} from './workspace-checkpoint-ops'
import { WorkspaceGitTimeoutError } from './workspace-git'
import { validateSafeRelativePath, WorkspaceChangeError } from './workspace-restore-engine'

const MAX_SNAPSHOTS = 8
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
const SNAPSHOT_TTL_MS = 15_000
const MAX_CONCURRENT_DIFF_READS = 32
const MAX_ORIGIN_ENTRIES = 16

type DiffPageRequest = SessionDiffReadInput | (WorkingTreeDiffReadInput & { target: 'uncommitted' })
type DiffFileRequest =
  | SessionDiffFileReadInput
  | (WorkingTreeDiffFileReadInput & { target: 'uncommitted' })
type CheckpointRange = Pick<
  Extract<SessionDiffReadInput, { target: 'checkpoint_range' }>,
  'sessionId' | 'fromCheckpointId' | 'toCheckpointId'
>

function rangeEndpoints(input: DiffPageRequest | SessionLineOriginsReadInput) {
  return input.target === 'checkpoint_range'
    ? { fromCheckpointId: input.fromCheckpointId, toCheckpointId: input.toCheckpointId }
    : { fromCheckpointId: null, toCheckpointId: null }
}
type DiffMetadata = (SessionDiffPage | WorkingTreeDiffPage) & { lookupBasis?: string }
type RootContext = Omit<LiveTreeContext, 'storageRoot'>
type FileOptions = { readonly remoteRestricted?: boolean | undefined }

interface DiffOwner {
  repository: Pick<
    WorkspaceChangesRepository,
    | 'readPage'
    | 'files'
    | 'file'
    | 'find'
    | 'summary'
    | 'findCheckpoint'
    | 'findUndoCheckpoints'
    | 'resolveSessionEpochBaseline'
    | 'findBaselineCheckpoint'
    | 'findLatestCheckpoint'
    | 'listFileOriginStepCandidates'
  >
  storageRoot: string
  requireAccessibleChangeSet(changeSetId: string): { record: WorkspaceChangeSetRecord }
  requireAccessibleSession(sessionId: string): {
    project: { id: string; kind: 'git' | 'directory' }
    effectiveCwd: string
    generation: number
  }
  withLockedGitRoot<T>(
    root: string,
    task: (ctx: RootContext) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T>
  resolveCanonicalGitRoot(root: string, signal: AbortSignal): Promise<VerifiedGitRoot>
  getProtectedLiveDbScope(): Promise<ProtectedLiveDbScope>
  mutationEpoch(): number
  hasConflictingWriterIncludingSameRoot(root: string): boolean
}

interface DiffCheckout {
  root: string
  checkoutId: string | undefined
}

interface CachedSnapshot extends DiffCheckout {
  key: string
  metadata: DiffMetadata
  expiresAt: number
  cost: number
}

interface OriginRead {
  remoteRestricted: boolean
  input: SessionLineOriginsReadInput
  session: ReturnType<DiffOwner['requireAccessibleSession']>
  controller: AbortController
  deadlineAt: number
  done: PromiseWithResolvers<SessionLineOrigins>
}

function expired(): never {
  throw new WorkspaceChangeError('CONFLICT', 'Diff snapshot expired. Refresh and try again.')
}

async function physicalIdentity(root: string): Promise<string | undefined> {
  try {
    if ((await realpath(root)) !== root) return undefined
    const info = await stat(root, { bigint: true })
    return info.isDirectory() ? `${info.dev}:${info.ino}` : undefined
  } catch {
    return undefined
  }
}

function verifiedIdentity(root: VerifiedGitRoot): string {
  return `${root.rootDevice}:${root.rootInode}`
}

function checkCheckpoint(cp: SessionCheckpointRecord, root: VerifiedGitRoot, generation = 0): void {
  if (generation > 0 && (!cp.rootDevice || !cp.rootInode)) {
    throw new WorkspaceChangeError('CONFLICT', 'This checkpoint has no verified checkout identity.')
  }
  if (!matchesPhysicalRoot(cp.rootDevice, cp.rootInode, root.rootDevice, root.rootInode)) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'This checkpoint was captured in a different Project directory identity.',
    )
  }
}

function unavailableSessionDiff(
  input: SessionDiffReadInput,
  reason: string | null,
): SessionDiffPage {
  return {
    ...emptySessionDiffPage(input.sessionId, input.target, reason),
    ...rangeEndpoints(input),
    completeness: 'unavailable',
  }
}

function buildPage(metadata: DiffMetadata, input: WorkingTreeDiffReadInput): DiffMetadata {
  const { files: allFiles, lookedUpFile, lookupBasis: _basis, ...header } = metadata
  const lookup =
    input.lookupPath === undefined
      ? {}
      : {
          lookedUpFile:
            lookedUpFile?.path === input.lookupPath
              ? lookedUpFile
              : (allFiles.find((file) => file.path === input.lookupPath) ?? null),
        }
  const envelope = (files: WorkspaceFileChange[], nextPath: string | null) => ({
    ...header,
    ...lookup,
    files,
    nextPath,
  })
  const page = paginateWorkspaceFileList(allFiles, input.afterPath, envelope)
  return envelope(page.files, page.nextPath)
}

/** Owns public diff metadata only. All temporary Git trees are released before publication. */
export class WorkspaceDiffReader {
  private readonly origins = new Map<
    string,
    { root: string; value: SessionLineOrigins; expiresAt: number }
  >()
  // Only an active reader can race invalidation. Evicted sessions need no retained counters.
  private readonly historyEpoch = new Map<string, number>()
  private originRead: OriginRead | undefined
  private pendingOrigin: OriginRead | undefined
  private readonly diffSnapshotCache = new Map<string, CachedSnapshot>()
  private readonly flights = new Map<string, DiffCheckout & { task: Promise<DiffMetadata> }>()
  private readonly activeReads = new Set<Promise<unknown>>()
  private readonly shutdown = new AbortController()
  private bytes = 0
  private disposed = false

  constructor(private readonly owner: DiffOwner) {}

  invalidateRoot(root: string): void {
    const checkoutId = tryCheckoutId(root)
    const stale = (entry: DiffCheckout) =>
      !checkoutId ||
      !entry.checkoutId ||
      sameCheckoutOrPathOverlap(root, checkoutId, entry.root, entry.checkoutId)
    this.invalidateOrigins((path) => {
      const originCheckoutId = tryCheckoutId(path)
      return (
        !checkoutId ||
        !originCheckoutId ||
        sameCheckoutOrPathOverlap(root, checkoutId, path, originCheckoutId)
      )
    })
    for (const [id, entry] of this.diffSnapshotCache) {
      if (stale(entry)) this.remove(id)
    }
    for (const [key, flight] of this.flights) {
      if (stale(flight)) this.flights.delete(key)
    }
  }

  invalidateSession(sessionId: string): void {
    const epoch = this.historyEpoch.get(sessionId)
    if (epoch !== undefined) this.historyEpoch.set(sessionId, epoch + 1)
    this.invalidateOrigins((_, id) => id === sessionId)
  }

  private invalidateOrigins(matches: (root: string, sessionId: string) => boolean) {
    for (const [key, entry] of this.origins) {
      if (matches(entry.root, entry.value.sessionId)) this.origins.delete(key)
    }
    for (const job of [this.pendingOrigin, this.originRead]) {
      if (job && matches(job.session.effectiveCwd, job.input.sessionId)) job.controller.abort()
    }
  }

  dispose(): void {
    this.disposed = true
    this.invalidateOrigins(() => true)
    this.shutdown.abort(new WorkspaceChangeError('PERMISSION_DENIED', 'Pact is closing.'))
    this.flights.clear()
    this.diffSnapshotCache.clear()
    this.bytes = 0
  }

  drainActiveReads(): Promise<PromiseSettledResult<unknown>[]> {
    const reads = [...this.activeReads]
    if (this.originRead) reads.push(this.originRead.done.promise)
    return Promise.allSettled(reads)
  }

  private async trackRead<T>(read: () => Promise<T>): Promise<T> {
    if (this.disposed) throw new WorkspaceChangeError('PERMISSION_DENIED', 'Pact is closing.')
    if (this.activeReads.size >= MAX_CONCURRENT_DIFF_READS) {
      throw new WorkspaceChangeError('WORKSPACE_BUSY', 'Too many pending diff reads.')
    }
    const task = read()
    this.activeReads.add(task)
    try {
      return await task
    } finally {
      this.activeReads.delete(task)
    }
  }

  private remove(id: string): void {
    const entry = this.diffSnapshotCache.get(id)
    if (entry) this.bytes -= entry.cost
    this.diffSnapshotCache.delete(id)
  }

  private remember(key: string, root: string, metadata: DiffMetadata): DiffMetadata {
    const snapshotId = randomUUID()
    const snapshot = { ...metadata, snapshotId }
    const cost = Buffer.byteLength(JSON.stringify(snapshot)) + Buffer.byteLength(key) + 256
    // Oversized snapshots still support the legacy live cursor, without a dangling cache ID.
    if (cost > MAX_SNAPSHOT_BYTES) return metadata
    while (this.diffSnapshotCache.size >= MAX_SNAPSHOTS || this.bytes + cost > MAX_SNAPSHOT_BYTES) {
      this.remove(this.diffSnapshotCache.keys().next().value!)
    }
    this.diffSnapshotCache.set(snapshotId, {
      root,
      checkoutId: tryCheckoutId(root),
      key,
      metadata: snapshot,
      expiresAt: performance.now() + SNAPSHOT_TTL_MS,
      cost,
    })
    this.bytes += cost
    return snapshot
  }

  async readPageAsync(input: WorkspaceChangesReadInput): Promise<WorkspaceChangesPage> {
    const parsed = workspaceChangesReadInputSchema.parse(input)
    const { record } = this.owner.requireAccessibleChangeSet(parsed.changeSetId)
    if (!parsed.ignoreWhitespace) {
      return this.owner.repository.readPage(parsed)
    }
    const persistedFiles = this.owner.repository.files(record.id).filter((file) => !file.hidden)
    if (persistedFiles.length === 0) return this.owner.repository.readPage(parsed)
    return await this.withVerifiedChangeSetRoot(
      record,
      record.root,
      async (verifiedRoot, signal) => {
        const pair = this.owner.repository.findUndoCheckpoints(record, verifiedRoot)
        let diffByPath: Map<string, WorkspaceFileChange>
        try {
          if (pair && pair.pre.headCommitOid === pair.post.headCommitOid) {
            const diff = await diffTrees(
              verifiedRoot.topLevel,
              pair.pre.treeOid,
              pair.post.treeOid,
              signal,
              { ignoreWhitespace: true, computeSha256: false },
            )
            diffByPath = new Map(diff.files.map((file) => [file.path, file]))
          } else {
            diffByPath = await compareRecordedFiles(
              { verifiedRoot, signal, storageRoot: this.owner.storageRoot },
              persistedFiles,
            )
          }
        } catch (error) {
          if (error instanceof GitObjectMissingError) return this.owner.repository.readPage(parsed)
          throw error
        }
        const latestRecord = this.owner.repository.find(record.id)
        if (
          !latestRecord ||
          latestRecord.revision !== record.revision ||
          latestRecord.preTreeOid !== record.preTreeOid ||
          latestRecord.postTreeOid !== record.postTreeOid
        ) {
          return this.owner.repository.readPage(parsed)
        }
        const currentFiles = this.owner.repository.files(record.id).filter((file) => !file.hidden)
        const changeSet = this.owner.repository.summary(record.id)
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

  async readChangeFile(
    input: WorkspaceChangeFileReadInput,
    options?: {
      readonly remoteRestricted?: boolean | undefined
      signal?: AbortSignal | undefined
      deadlineAt?: number
    },
  ): Promise<WorkspaceChangeFilePreview> {
    options?.signal?.throwIfAborted()
    const parsed = workspaceChangeFileReadInputSchema.parse(input)
    const { record } = this.owner.requireAccessibleChangeSet(parsed.changeSetId)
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
    const file = this.owner.repository.file(parsed.changeSetId, parsed.path)
    if (!file || file.hidden)
      throw new WorkspaceChangeError(
        'VALIDATION',
        'The requested file does not belong to this round.',
      )
    return await this.withVerifiedChangeSetRoot(
      record,
      record.root,
      (verifiedRoot, signal) =>
        readDiffEntryPreview({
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
      const verifiedRoot = await this.owner.resolveCanonicalGitRoot(directoryPath, deadline.signal)
      assertRootIdentityMatches(record.root, record.rootDevice, record.rootInode, verifiedRoot)
      deadline.signal.throwIfAborted()
      const result = await task(verifiedRoot, deadline.signal)
      deadline.signal.throwIfAborted()
      return result
    } finally {
      deadline.dispose()
    }
  }

  async readSessionLineOrigins(
    raw: SessionLineOriginsReadInput,
    options?: FileOptions,
  ): Promise<SessionLineOrigins> {
    const remoteRestricted = Boolean(options?.remoteRestricted)
    if (remoteRestricted) {
      const checked = validateRemoteWorkspaceRelativePath(raw.path)
      if (!checked.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checked.reason)
    }
    const input = sessionLineOriginsReadInputSchema.parse(raw)
    const cancelled = () => unavailableLineOrigins(input, 'cancelled')
    if (this.disposed) return cancelled()
    const job: OriginRead = {
      remoteRestricted,
      input,
      session: this.owner.requireAccessibleSession(input.sessionId),
      controller: new AbortController(),
      deadlineAt: performance.now() + SESSION_LINE_ORIGINS_TIMEOUT_MS,
      done: Promise.withResolvers<SessionLineOrigins>(),
    }
    this.pendingOrigin?.controller.abort()
    if (this.originRead) {
      this.pendingOrigin = job
      const cancel = () => {
        if (this.pendingOrigin !== job) return
        this.pendingOrigin = undefined
        job.done.resolve(
          job.controller.signal.aborted ? cancelled() : unavailableLineOrigins(input, 'timed_out'),
        )
      }
      job.controller.signal.addEventListener('abort', cancel, { once: true })
      const timer = setTimeout(cancel, SESSION_LINE_ORIGINS_TIMEOUT_MS)
      this.originRead.controller.abort()
      try {
        return await job.done.promise
      } finally {
        clearTimeout(timer)
        job.controller.signal.removeEventListener('abort', cancel)
      }
    }
    this.startOriginRead(job)
    return job.done.promise
  }

  private startOriginRead(job: OriginRead): void {
    this.originRead = job
    this.historyEpoch.set(job.input.sessionId, 0)
    const { controller, deadlineAt } = job
    const deadline = createDeadlineController(
      Math.max(0, deadlineAt - performance.now()),
      controller.signal,
    )
    const finish = () => {
      deadline.dispose()
      this.historyEpoch.delete(job.input.sessionId)
      this.originRead = undefined
      const next = this.pendingOrigin
      this.pendingOrigin = undefined
      if (next) this.startOriginRead(next)
    }
    void this.captureOrigins(job, deadline.signal)
      .finally(finish)
      .then(job.done.resolve, job.done.reject)
  }

  private async captureOrigins(job: OriginRead, signal: AbortSignal): Promise<SessionLineOrigins> {
    const {
      input,
      controller,
      deadlineAt,
      session: { project, effectiveCwd: root, generation },
    } = job
    const { sessionId, path, target } = input
    const epoch = this.historyEpoch.get(sessionId)
    if (project.kind !== 'git')
      return unavailableLineOrigins(input, 'non_git', NON_GIT_RECORDING_UNAVAILABLE_REASON)
    try {
      // No checkout lock or diff admission slot. Recheck identity after all asynchronous reads.
      const verified = await this.owner.resolveCanonicalGitRoot(root, signal)
      const identity = verifiedIdentity(verified)
      if (verified.scopeRoot !== root) expired()
      this.checkSession(sessionId, root, generation, project.id)
      signal.throwIfAborted()
      const range =
        target === 'checkpoint_range'
          ? this.resolveCheckpointRange(input, verified, generation, project.id)
          : undefined
      let head = range?.latest
      if (target === 'latest_checkpoint') {
        head = this.owner.repository.findLatestCheckpoint(sessionId, {
          excludeProtective: true,
          root: verified,
        })
        if (
          !head ||
          head.projectId !== project.id ||
          (head.workspaceGeneration ?? 0) !== generation
        )
          throw new LineOriginError('checkpoint_unavailable', 'No Session Checkpoint is available.')
        checkCheckpoint(head, verified, generation)
      }
      const checkRemotePath = (filePath: string) => {
        if (!job.remoteRestricted) return
        const checked = validateRemoteScopedRelativePath(filePath, verified.repoPrefix)
        if (!checked.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checked.reason)
      }
      checkRemotePath(path)
      const liveHead = !head
        ? await revParseQuiet(verified.topLevel, 'HEAD^{commit}', signal)
        : undefined
      const epochResult = this.owner.repository.resolveSessionEpochBaseline(
        sessionId,
        verified,
        head?.sequence,
      )
      const baseline = epochResult.status === 'ok' ? epochResult.checkpoint : undefined
      const protectedDb = await this.owner.getProtectedLiveDbScope()
      const latest =
        liveHead === undefined
          ? undefined
          : this.owner.repository.findLatestCheckpoint(sessionId, {
              excludeProtective: true,
              root: verified,
            })
      let drifted = false
      let liveTreeOid: string | undefined
      if (latest && liveHead !== undefined && liveHead !== latest.headCommitOid) {
        drifted =
          !liveHead ||
          !latest.headCommitOid ||
          latest.incomplete ||
          latest.skippedPaths.length > 0 ||
          !(await isCommitAncestor(verified.topLevel, latest.headCommitOid, liveHead, signal))
        // A fast-forward can introduce unrelated files while the requested file stays identical.
        if (!drifted) {
          const live = await captureLiveTree({
            verifiedRoot: verified,
            protectedDb,
            storageRoot: this.owner.storageRoot,
            signal,
            initialHeadCommitOid: liveHead,
          })
          try {
            if (live.headCommitOid !== liveHead) expired()
            liveTreeOid = live.treeOid
            drifted = !(await isContentContinuousHeadAdvance(verified, latest, live, signal))
          } finally {
            await live.cleanup()
          }
        }
      }
      const file = await readLineOriginTarget(
        verified,
        validateSafeRelativePath(path),
        head,
        protectedDb,
        signal,
      )
      controller.signal.throwIfAborted()
      const key = JSON.stringify([
        sessionId,
        project.id,
        generation,
        root,
        identity,
        target,
        rangeEndpoints(input),
        job.remoteRestricted,
        head?.id,
        baseline?.id ?? epochResult.status,
        liveHead,
        liveTreeOid,
        drifted,
        path,
        file.contentHash,
      ])
      if (this.historyEpoch.get(sessionId) !== epoch) expired()
      const cached = this.origins.get(key)
      let value: SessionLineOrigins
      if (cached && cached.expiresAt > performance.now()) value = cached.value
      else {
        const isLiveTarget = !head
        const sessionBaseline =
          !drifted &&
          baseline &&
          baseline.kind !== 'protective_restore' &&
          baseline.projectId === project.id &&
          (!head || baseline.sequence <= head.sequence) &&
          (!range || range.baseline.sequence >= baseline.sequence) &&
          (baseline.workspaceGeneration ?? 0) === generation &&
          baseline.rootDevice === verified.rootDevice &&
          baseline.rootInode === verified.rootInode
            ? baseline
            : undefined
        const steps =
          drifted ||
          epochResult.status === 'unavailable' ||
          (target !== 'checkpoint_range' && epochResult.status !== 'ok')
            ? []
            : this.owner.repository.listFileOriginStepCandidates(
                sessionId,
                undefined,
                head?.sequence,
                baseline?.sequence,
              )
        value = await traceLineOriginHistory(
          input,
          file,
          verified,
          steps,
          isLiveTarget,
          sessionBaseline,
          checkRemotePath,
          (from, to) =>
            this.resolveCheckpointRange(
              { sessionId, fromCheckpointId: from, toCheckpointId: to },
              verified,
              generation,
              project.id,
            ),
          signal,
          deadlineAt,
          controller.signal,
        )
      }
      if (
        liveHead !== undefined &&
        liveHead !== (await revParseQuiet(verified.topLevel, 'HEAD^{commit}', signal))
      )
        expired()
      if ((await physicalIdentity(root)) !== identity) expired()
      this.checkSession(sessionId, root, generation, project.id)
      controller.signal.throwIfAborted()
      if (this.historyEpoch.get(sessionId) !== epoch) expired()
      const result = sessionLineOriginsSchema.parse(value)
      if (result.completeness === 'complete') {
        this.origins.delete(key)
        if (this.origins.size >= MAX_ORIGIN_ENTRIES)
          this.origins.delete(this.origins.keys().next().value!)
        this.origins.set(key, {
          root,
          value,
          expiresAt:
            cached?.value === value ? cached.expiresAt : performance.now() + SNAPSHOT_TTL_MS,
        })
      }
      return result
    } catch (error) {
      if (controller.signal.aborted) return unavailableLineOrigins(input, 'cancelled')
      if (
        signal.aborted ||
        error instanceof WorkspaceGitTimeoutError ||
        (error instanceof WorkspaceChangeError && error.code === 'TIMEOUT')
      )
        return unavailableLineOrigins(input, 'timed_out')
      if (
        error instanceof WorkspaceChangeError &&
        (error.code === 'VALIDATION' || error.code === 'PERMISSION_DENIED')
      )
        throw error
      if (error instanceof LineOriginError)
        return unavailableLineOrigins(input, error.code, error.message)
      if (
        error instanceof GitObjectMissingError ||
        (error instanceof WorkspaceChangeError && error.code === 'CONFLICT')
      )
        return unavailableLineOrigins(input, 'checkpoint_unavailable', error.message)
      return unavailableLineOrigins(input, 'unavailable')
    }
  }

  readSessionDiff(input: SessionDiffReadInput): Promise<SessionDiffPage> {
    return this.trackPage(async (signal) =>
      sessionDiffPageSchema.parse(
        await this.readPage(sessionDiffReadInputSchema.parse(input), signal),
      ),
    )
  }
  readWorkingTreeDiff(input: WorkingTreeDiffReadInput): Promise<WorkingTreeDiffPage> {
    return this.trackPage(async (signal) =>
      workingTreeDiffPageSchema.parse(
        await this.readPage(
          { ...workingTreeDiffReadInputSchema.parse(input), target: 'uncommitted' },
          signal,
        ),
      ),
    )
  }
  private trackPage<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.trackRead(async () => {
      const deadline = createDeadlineController(
        WORKSPACE_OPERATION_TIMEOUT_MS,
        this.shutdown.signal,
      )
      try {
        return await read(deadline.signal)
      } finally {
        deadline.dispose()
      }
    })
  }

  private async readPage(input: DiffPageRequest, signal: AbortSignal): Promise<DiffMetadata> {
    const scope = input.target
    const { sessionId, snapshotId, afterPath, ignoreWhitespace = false } = input
    signal.throwIfAborted()
    const {
      project,
      effectiveCwd: root,
      generation,
    } = this.owner.requireAccessibleSession(sessionId)
    // External HEAD changes do not invalidate the in-process mutation epoch.
    const identity = await physicalIdentity(root)
    const liveHead =
      identity &&
      project.kind === 'git' &&
      (scope === 'working_tree' ||
        scope === 'uncommitted' ||
        (input.target === 'checkpoint_range' && !input.toCheckpointId))
        ? await revParseQuiet(root, 'HEAD^{commit}', signal)
        : undefined
    const [rootDevice, rootInode] = identity?.split(':') ?? []
    const baselineId =
      rootDevice &&
      rootInode &&
      project.kind === 'git' &&
      (scope === 'working_tree' || scope === 'latest_checkpoint')
        ? this.owner.repository.findBaselineCheckpoint(sessionId, { rootDevice, rootInode })?.id
        : undefined
    signal.throwIfAborted()
    const current = this.owner.requireAccessibleSession(sessionId)
    if (
      current.generation !== generation ||
      current.effectiveCwd !== root ||
      current.project.id !== project.id ||
      current.project.kind !== project.kind
    )
      expired()
    const key = JSON.stringify([
      sessionId,
      project.id,
      project.kind,
      generation,
      root,
      identity,
      scope,
      liveHead,
      baselineId,
      rangeEndpoints(input),
      ignoreWhitespace,
    ])
    const entry = snapshotId ? this.diffSnapshotCache.get(snapshotId) : undefined
    if (snapshotId) {
      if (!entry || !identity || entry.key !== key) expired()
      if (entry.expiresAt <= performance.now()) {
        this.remove(snapshotId)
        expired()
      }
      this.diffSnapshotCache.delete(snapshotId)
      this.diffSnapshotCache.set(snapshotId, entry)
      const page = buildPage(entry.metadata, input)
      if (!entry.metadata.lookupBasis || !input.lookupPath || page.lookedUpFile) return page
      // A new lookup outside the resident 256 needs the same tree pair, never a mixed snapshot.
    }
    const initial = afterPath === undefined && !snapshotId
    if (project.kind !== 'git') {
      if (entry) expired()
      const reason = NON_GIT_RECORDING_UNAVAILABLE_REASON
      const empty: DiffMetadata =
        scope === 'uncommitted'
          ? emptyWorkingTreeDiffPage(sessionId, { gitSupported: false, unavailableReason: reason })
          : unavailableSessionDiff(input, reason)
      return buildPage(initial && identity ? this.remember(key, root, empty) : empty, input)
    }
    const waitForPage = (task: Promise<DiffMetadata>) =>
      raceWithAbort(task, signal, () => signal.reason)
    const pending = initial ? this.flights.get(key) : undefined
    if (pending) {
      const metadata = await waitForPage(pending.task)
      this.checkSession(sessionId, root, generation, project.id)
      const page = buildPage(metadata, input)
      if (metadata.snapshotId && metadata.lookupBasis && input.lookupPath && !page.lookedUpFile) {
        return this.readPage({ ...input, snapshotId: metadata.snapshotId }, signal)
      }
      return page
    }

    signal.throwIfAborted()
    let settled = false
    const task: Promise<DiffMetadata> = this.owner
      .withLockedGitRoot(
        root,
        async (ctx) => {
          this.checkSession(sessionId, root, generation, project.id)
          if (
            ctx.verifiedRoot.scopeRoot !== root ||
            verifiedIdentity(ctx.verifiedRoot) !== identity
          )
            expired()
          if (liveHead !== undefined && ctx.initialHeadCommitOid !== liveHead) expired()
          const live = { ...ctx, storageRoot: this.owner.storageRoot }
          const metadata =
            scope === 'uncommitted'
              ? await captureWorkingTreeDiff({
                  ...live,
                  sessionId,
                  ignoreWhitespace,
                  lookupPath: input.lookupPath,
                })
              : await this.captureSessionDiff(live, input, generation, project.id)
          if (
            liveHead !== undefined &&
            liveHead !==
              (await revParseQuiet(ctx.verifiedRoot.topLevel, 'HEAD^{commit}', ctx.signal))
          )
            expired()
          if ((await physicalIdentity(root)) !== identity) expired()
          ctx.signal.throwIfAborted()
          this.checkSession(sessionId, root, generation, project.id)
          if (entry && snapshotId) {
            if (
              this.diffSnapshotCache.get(snapshotId) !== entry ||
              entry.expiresAt <= performance.now() ||
              entry.metadata.lookupBasis !== metadata.lookupBasis
            )
              expired()
            return { ...metadata, snapshotId }
          }
          // An invalidated in-flight capture must never refill the cache.
          return initial && this.flights.get(key)?.task === task
            ? this.remember(key, root, metadata)
            : metadata
        },
        // withLockedGitRoot owns the shared capture deadline, independent of any one reader.
        initial ? this.shutdown.signal : signal,
      )
      .finally(() => {
        settled = true
        this.activeReads.delete(task)
        if (this.flights.get(key)?.task === task) this.flights.delete(key)
      })
    if (initial) this.flights.set(key, { root, checkoutId: tryCheckoutId(root), task })
    let metadata: DiffMetadata
    try {
      metadata = await waitForPage(task)
    } catch (error) {
      // Disposal must still drain a shared capture after its initiating reader times out.
      if (!settled) this.activeReads.add(task)
      throw error
    }
    this.checkSession(sessionId, root, generation, project.id)
    return buildPage(metadata, input)
  }

  private checkSession(
    sessionId: string,
    root: string,
    generation: number,
    projectId: string,
  ): void {
    const current = this.owner.requireAccessibleSession(sessionId)
    if (
      current.project.kind !== 'git' ||
      current.project.id !== projectId ||
      current.effectiveCwd !== root ||
      current.generation !== generation
    )
      expired()
  }

  private baseline(sessionId: string, root: VerifiedGitRoot): SessionCheckpointRecord {
    const resolved = this.owner.repository.resolveSessionEpochBaseline(sessionId, root)
    if (resolved.status === 'unavailable')
      throw new WorkspaceChangeError('CONFLICT', resolved.reason)
    if (resolved.status === 'empty')
      throw new WorkspaceChangeError('VALIDATION', 'No Session Checkpoint baseline exists yet.')
    checkCheckpoint(resolved.checkpoint, root)
    return resolved.checkpoint
  }

  private latest(
    sessionId: string,
    root: VerifiedGitRoot,
    baseline: SessionCheckpointRecord,
  ): SessionCheckpointRecord {
    const latest =
      this.owner.repository.findLatestCheckpoint(sessionId, { excludeProtective: true, root }) ??
      baseline
    checkCheckpoint(latest, root)
    return latest
  }

  private resolveCheckpointRange(
    { sessionId, fromCheckpointId, toCheckpointId }: CheckpointRange,
    root: VerifiedGitRoot,
    generation: number,
    projectId: string,
  ) {
    const resolve = (id: string, side: 'start' | 'end') => {
      const cp = this.owner.repository.findCheckpoint(sessionId, id)
      if (!cp || cp.projectId !== projectId || (cp.workspaceGeneration ?? 0) !== generation) {
        throw new WorkspaceChangeError(
          'CONFLICT',
          `The selected ${side} checkpoint is no longer available.`,
        )
      }
      if (
        !cp.rootDevice ||
        !cp.rootInode ||
        cp.rootDevice !== root.rootDevice ||
        cp.rootInode !== root.rootInode
      )
        throw new WorkspaceChangeError(
          'CONFLICT',
          'This checkpoint does not match the verified checkout identity.',
        )
      return cp
    }
    const baseline = resolve(fromCheckpointId, 'start')
    const latest =
      toCheckpointId === baseline.id
        ? baseline
        : toCheckpointId
          ? resolve(toCheckpointId, 'end')
          : undefined
    if (latest && latest.sequence < baseline.sequence) {
      throw new WorkspaceChangeError(
        'VALIDATION',
        'End checkpoint must not precede start checkpoint.',
      )
    }
    return { baseline, latest }
  }

  private async captureSessionDiff(
    ctx: LiveTreeContext,
    input: SessionDiffReadInput,
    generation: number,
    projectId: string,
  ): Promise<SessionDiffPage & { lookupBasis?: string }> {
    const { verifiedRoot, signal } = ctx
    const { sessionId, target, ignoreWhitespace = false, lookupPath } = input
    let baseline: SessionCheckpointRecord | undefined
    let latest: SessionCheckpointRecord | undefined
    if (target === 'checkpoint_range') {
      try {
        const range = this.resolveCheckpointRange(input, verifiedRoot, generation, projectId)
        baseline = range.baseline
        latest = range.latest
      } catch (error) {
        if (error instanceof WorkspaceChangeError && error.code === 'CONFLICT')
          return unavailableSessionDiff(input, error.message)
        throw error
      }
    } else {
      const resolved = this.owner.repository.resolveSessionEpochBaseline(sessionId, verifiedRoot)
      if (resolved.status !== 'ok')
        return unavailableSessionDiff(
          input,
          resolved.status === 'unavailable' ? resolved.reason : null,
        )
      baseline = resolved.checkpoint
      checkCheckpoint(baseline, verifiedRoot)
      if (target === 'latest_checkpoint') latest = this.latest(sessionId, verifiedRoot, baseline)
    }
    const live = latest ? undefined : await captureLiveTree(ctx)
    try {
      if (
        target === 'working_tree' &&
        live &&
        !(await isContentContinuousHeadAdvance(
          verifiedRoot,
          this.latest(sessionId, verifiedRoot, baseline),
          live,
          signal,
        ))
      ) {
        const {
          gitSupported: _supported,
          branchName: _branch,
          headCommitOid,
          ...projection
        } = await captureWorkingTreeDiff({ ...ctx, sessionId, ignoreWhitespace, lookupPath })
        if (headCommitOid !== live.headCommitOid) expired()
        return {
          ...projection,
          target,
          baselineCheckpointId: null,
          headCheckpointId: null,
          ...rangeEndpoints(input),
        }
      }
      const post = latest ?? live!
      const diff = await diffTrees(verifiedRoot.topLevel, baseline.treeOid, post.treeOid, signal, {
        ignoreWhitespace,
        lookupPath,
        preSkippedPaths: baseline.skippedPaths,
        postSkippedPaths: post.skippedPaths,
        sameCheckpoint: latest?.id === baseline.id,
        ...(live?.objectEnv ? { objectEnv: live.objectEnv } : {}),
      })
      const files = diff.files.map(stripBlobOids)
      const unavailableReason = diff.truncated
        ? 'Session diff exceeded 256 files; inspect full changes in Git.'
        : baseline.incomplete || post.incomplete
          ? 'One or more checkpoints skipped >256 oversized files; inspect full changes in Git.'
          : null
      return {
        sessionId,
        target,
        baselineCheckpointId: baseline.id,
        headCheckpointId: latest?.id ?? null,
        ...rangeEndpoints(input),
        ...(diff.lookedUpFile ? { lookedUpFile: stripBlobOids(diff.lookedUpFile) } : {}),
        ...(diff.truncated
          ? {
              lookupBasis: JSON.stringify([
                rangeEndpoints(input),
                baseline.id,
                latest?.id,
                post.treeOid,
                skippedPathFingerprint(baseline),
                skippedPathFingerprint(post),
              ]),
            }
          : {}),
        fileCount: files.length,
        files,
        nextPath: null,
        unavailableReason,
        additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
        deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
        completeness: unavailableReason ? 'truncated' : 'complete',
      }
    } catch (error) {
      if (error instanceof GitObjectMissingError)
        return unavailableSessionDiff(input, error.message)
      throw error
    } finally {
      await live?.cleanup()
    }
  }

  readSessionDiffFile(
    input: SessionDiffFileReadInput,
    options?: FileOptions,
  ): Promise<WorkspaceChangeFilePreview> {
    return this.trackRead(() => {
      const parsed = sessionDiffFileReadInputSchema.parse(input)
      return this.readFile(parsed, options)
    })
  }

  readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    options?: FileOptions,
  ): Promise<WorkspaceChangeFilePreview> {
    return this.trackRead(() =>
      this.readFile(
        { ...workingTreeDiffFileReadInputSchema.parse(input), target: 'uncommitted' },
        options,
      ),
    )
  }

  private async readFile(
    input: DiffFileRequest,
    options?: FileOptions,
  ): Promise<WorkspaceChangeFilePreview> {
    const { sessionId, side, target: scope } = input
    const safePath = validateSafeRelativePath(input.path)
    const {
      project,
      effectiveCwd: root,
      generation,
    } = this.owner.requireAccessibleSession(sessionId)
    if (project.kind !== 'git')
      throw new WorkspaceChangeError('VALIDATION', NON_GIT_RECORDING_UNAVAILABLE_REASON)
    const file = {
      sessionId,
      side,
      safePath,
      remoteRestricted: options?.remoteRestricted,
      storageRoot: this.owner.storageRoot,
    }
    const deadline = createDeadlineController(WORKSPACE_OPERATION_TIMEOUT_MS, this.shutdown.signal)
    const { signal } = deadline
    try {
      signal.throwIfAborted()
      const owner = this.owner
      const tryCheckedPreview = async (
        ctx: RootContext,
        baseline: SessionCheckpointRecord | undefined,
        epoch: number,
      ) => {
        const { verifiedRoot, signal: readSignal } = ctx
        const head = await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', readSignal)
        if (baseline && this.latest(sessionId, verifiedRoot, baseline).headCommitOid !== head)
          return undefined
        // Even a negative result (e.g. "unchanged") is valid only for the checked version.
        const [attempt] = await Promise.allSettled([
          tryFastLiveFilePreview({ ...file, ...ctx }, baseline, head),
        ])
        const currentHead = await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', readSignal)
        const physical = await physicalIdentity(root)
        readSignal.throwIfAborted()
        this.checkSession(sessionId, root, generation, project.id)
        const current = baseline
          ? owner.repository.findBaselineCheckpoint(sessionId, verifiedRoot)
          : undefined
        if (
          verifiedRoot.scopeRoot !== root ||
          physical !== verifiedIdentity(verifiedRoot) ||
          head !== currentHead ||
          current?.id !== baseline?.id ||
          current?.treeOid !== baseline?.treeOid ||
          epoch !== owner.mutationEpoch()
        )
          expired()
        if (attempt.status === 'rejected') throw attempt.reason
        return attempt.value
      }
      let needFullScan = false
      const allowLiveFastPath = scope === 'working_tree' || scope === 'uncommitted'
      if (allowLiveFastPath && !owner.hasConflictingWriterIncludingSameRoot(root)) {
        const epoch = owner.mutationEpoch()
        try {
          const verifiedRoot = await owner.resolveCanonicalGitRoot(root, signal)
          const protectedDb = await owner.getProtectedLiveDbScope()
          signal.throwIfAborted()
          this.checkSession(sessionId, root, generation, project.id)
          const baseline =
            scope === 'working_tree' ? this.baseline(sessionId, verifiedRoot) : undefined
          const preview = await tryCheckedPreview(
            { verifiedRoot, protectedDb, signal },
            baseline,
            epoch,
          )
          if (
            epoch === owner.mutationEpoch() &&
            !owner.hasConflictingWriterIncludingSameRoot(root)
          ) {
            this.checkSession(sessionId, root, generation, project.id)
            if (preview !== undefined) return preview
            needFullScan = true
          }
        } catch (error) {
          signal.throwIfAborted()
          if (
            !(error instanceof WorkspaceChangeError && error.code === 'CONFLICT') &&
            epoch === owner.mutationEpoch() &&
            !owner.hasConflictingWriterIncludingSameRoot(root)
          )
            throw error
        }
      }

      this.checkSession(sessionId, root, generation, project.id)
      let identity: string | undefined
      const preview = await owner.withLockedGitRoot(
        root,
        async (ctx) => {
          this.checkSession(sessionId, root, generation, project.id)
          const { verifiedRoot } = ctx
          if (verifiedRoot.scopeRoot !== root) expired()
          identity = verifiedIdentity(verifiedRoot)
          const range =
            scope === 'checkpoint_range'
              ? this.resolveCheckpointRange(input, verifiedRoot, generation, project.id)
              : undefined
          const baseline =
            scope === 'uncommitted'
              ? undefined
              : range
                ? range.baseline
                : this.baseline(sessionId, verifiedRoot)
          const args = { ...file, ...ctx }
          if (allowLiveFastPath && !needFullScan) {
            const fast = await tryCheckedPreview(ctx, baseline, owner.mutationEpoch())
            if (fast !== undefined) return fast
          }
          if (!baseline) return readWorkingTreeDiffFilePreview(args)
          const latest =
            scope === 'latest_checkpoint'
              ? this.latest(sessionId, verifiedRoot, baseline)
              : range?.latest
          const live = latest ? undefined : await captureLiveTree(args)
          try {
            if (
              scope === 'working_tree' &&
              live &&
              !(await isContentContinuousHeadAdvance(
                verifiedRoot,
                this.latest(sessionId, verifiedRoot, baseline),
                live,
                ctx.signal,
              ))
            ) {
              const result = await readWorkingTreeDiffFilePreview(args)
              if (
                live.headCommitOid !==
                (await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', ctx.signal))
              )
                expired()
              return result
            }
            const post = latest ?? live!
            const sessionPreview = await readSessionTreeDiffFilePreview({
              ...args,
              baseline,
              postTreeOid: post.treeOid,
              postSkippedPaths: post.skippedPaths,
              postIncomplete: post.incomplete,
              objectEnv: live?.objectEnv,
            })
            if (
              scope === 'working_tree' &&
              live &&
              live.headCommitOid !==
                (await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', ctx.signal))
            )
              expired()
            return sessionPreview
          } finally {
            await live?.cleanup()
          }
        },
        signal,
      )
      if (!identity || (await physicalIdentity(root)) !== identity) expired()
      signal.throwIfAborted()
      this.checkSession(sessionId, root, generation, project.id)
      return preview
    } finally {
      deadline.dispose()
    }
  }
}
