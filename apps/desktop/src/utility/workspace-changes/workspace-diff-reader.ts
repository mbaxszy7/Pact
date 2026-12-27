import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'

import {
  WORKSPACE_OPERATION_TIMEOUT_MS,
  sessionDiffFileReadInputSchema,
  sessionDiffPageSchema,
  sessionDiffReadInputSchema,
  workingTreeDiffFileReadInputSchema,
  workingTreeDiffPageSchema,
  workingTreeDiffReadInputSchema,
  type SessionDiffFileReadInput,
  type SessionDiffPage,
  type SessionDiffReadInput,
  type SessionDiffTarget,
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
} from '@pact/persistence'

import { pathsOverlap } from '../session-workspace/session-workspace-root'
import {
  diffTrees,
  GitObjectMissingError,
  revParseQuiet,
  type ProtectedLiveDbScope,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import {
  captureLiveTree,
  captureWorkingTreeDiff,
  emptyWorkingTreeDiffPage,
  readSessionTreeDiffFilePreview,
  readWorkingTreeDiffFilePreview,
  tryFastLiveFilePreview,
  type LiveTreeContext,
} from './working-tree-diff'
import {
  createDeadlineController,
  emptySessionDiffPage,
  stripBlobOids,
} from './workspace-checkpoint-ops'
import { validateSafeRelativePath, WorkspaceChangeError } from './workspace-restore-engine'

const MAX_SNAPSHOTS = 8
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
const SNAPSHOT_TTL_MS = 15_000
const MAX_CONCURRENT_DIFF_READS = 32

type DiffScope = SessionDiffTarget | 'uncommitted'
type DiffMetadata = (SessionDiffPage | WorkingTreeDiffPage) & { lookupBasis?: string }
type RootContext = Omit<LiveTreeContext, 'storageRoot'>
type FileOptions = { readonly remoteRestricted?: boolean | undefined }

interface DiffOwner {
  repository: Pick<WorkspaceChangesRepository, 'findBaselineCheckpoint' | 'findLatestCheckpoint'>
  storageRoot: string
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

interface CachedSnapshot {
  root: string
  key: string
  metadata: DiffMetadata
  expiresAt: number
  cost: number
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

function checkCheckpoint(cp: SessionCheckpointRecord, root: VerifiedGitRoot): void {
  if (!matchesPhysicalRoot(cp.rootDevice, cp.rootInode, root.rootDevice, root.rootInode)) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'This checkpoint was captured in a different Project directory identity.',
    )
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
  private readonly diffSnapshotCache = new Map<string, CachedSnapshot>()
  private readonly flights = new Map<string, { root: string; task: Promise<DiffMetadata> }>()
  private readonly activeReads = new Set<Promise<unknown>>()
  private readonly shutdown = new AbortController()
  private bytes = 0
  private disposed = false

  constructor(private readonly owner: DiffOwner) {}

  invalidate(root: string): void {
    for (const [id, entry] of this.diffSnapshotCache) {
      if (pathsOverlap(root, entry.root)) this.remove(id)
    }
    for (const [key, flight] of this.flights) {
      if (pathsOverlap(root, flight.root)) this.flights.delete(key)
    }
  }

  dispose(): void {
    this.disposed = true
    this.shutdown.abort(new WorkspaceChangeError('PERMISSION_DENIED', 'Pact is closing.'))
    this.flights.clear()
    this.diffSnapshotCache.clear()
    this.bytes = 0
  }

  drainActiveReads(): Promise<PromiseSettledResult<unknown>[]> {
    return Promise.allSettled(this.activeReads)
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
      key,
      metadata: snapshot,
      expiresAt: performance.now() + SNAPSHOT_TTL_MS,
      cost,
    })
    this.bytes += cost
    return snapshot
  }

  readSessionDiff(input: SessionDiffReadInput): Promise<SessionDiffPage> {
    return this.trackRead(async () => {
      const parsed = sessionDiffReadInputSchema.parse(input)
      return sessionDiffPageSchema.parse(
        await this.readPage(parsed, parsed.target ?? 'latest_checkpoint'),
      )
    })
  }

  readWorkingTreeDiff(input: WorkingTreeDiffReadInput): Promise<WorkingTreeDiffPage> {
    return this.trackRead(async () =>
      workingTreeDiffPageSchema.parse(
        await this.readPage(workingTreeDiffReadInputSchema.parse(input), 'uncommitted'),
      ),
    )
  }

  private async readPage(input: WorkingTreeDiffReadInput, scope: DiffScope): Promise<DiffMetadata> {
    const { sessionId, snapshotId, afterPath, ignoreWhitespace = false } = input
    const { signal } = this.shutdown
    signal.throwIfAborted()
    const {
      project,
      effectiveCwd: root,
      generation,
    } = this.owner.requireAccessibleSession(sessionId)
    // Root identity also fences single-flight joins. Cache hits never run Git.
    const identity = await physicalIdentity(root)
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
          : { ...emptySessionDiffPage(sessionId, scope, reason), completeness: 'unavailable' }
      return buildPage(initial && identity ? this.remember(key, root, empty) : empty, input)
    }
    const pending = initial ? this.flights.get(key) : undefined
    if (pending) {
      const metadata = await pending.task
      this.checkSession(sessionId, root, generation)
      const page = buildPage(metadata, input)
      if (metadata.snapshotId && metadata.lookupBasis && input.lookupPath && !page.lookedUpFile) {
        return this.readPage({ ...input, snapshotId: metadata.snapshotId }, scope)
      }
      return page
    }

    const task: Promise<DiffMetadata> = this.owner.withLockedGitRoot(
      root,
      async (ctx) => {
        this.checkSession(sessionId, root, generation)
        if (ctx.verifiedRoot.scopeRoot !== root || verifiedIdentity(ctx.verifiedRoot) !== identity)
          expired()
        const live = { ...ctx, storageRoot: this.owner.storageRoot }
        const metadata =
          scope === 'uncommitted'
            ? await captureWorkingTreeDiff({
                ...live,
                sessionId,
                ignoreWhitespace,
                lookupPath: input.lookupPath,
              })
            : await this.captureSessionDiff(
                live,
                sessionId,
                scope,
                ignoreWhitespace,
                input.lookupPath,
              )
        if ((await physicalIdentity(root)) !== identity) expired()
        ctx.signal.throwIfAborted()
        this.checkSession(sessionId, root, generation)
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
      signal,
    )
    if (initial) this.flights.set(key, { root, task })
    try {
      const metadata = await task
      this.checkSession(sessionId, root, generation)
      return buildPage(metadata, input)
    } finally {
      if (this.flights.get(key)?.task === task) this.flights.delete(key)
    }
  }

  private checkSession(sessionId: string, root: string, generation: number): void {
    const current = this.owner.requireAccessibleSession(sessionId)
    if (
      current.project.kind !== 'git' ||
      current.effectiveCwd !== root ||
      current.generation !== generation
    )
      expired()
  }

  private baseline(sessionId: string, root: VerifiedGitRoot): SessionCheckpointRecord {
    const cp = this.owner.repository.findBaselineCheckpoint(sessionId, root)
    if (!cp)
      throw new WorkspaceChangeError('VALIDATION', 'No Session Checkpoint baseline exists yet.')
    checkCheckpoint(cp, root)
    return cp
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

  private async captureSessionDiff(
    ctx: LiveTreeContext,
    sessionId: string,
    target: SessionDiffTarget,
    ignoreWhitespace: boolean,
    lookupPath?: string,
  ): Promise<SessionDiffPage & { lookupBasis?: string }> {
    const { verifiedRoot, signal } = ctx
    const baseline = this.owner.repository.findBaselineCheckpoint(sessionId, verifiedRoot)
    if (!baseline)
      return { ...emptySessionDiffPage(sessionId, target, null), completeness: 'unavailable' }
    checkCheckpoint(baseline, verifiedRoot)
    const latest =
      target === 'latest_checkpoint' ? this.latest(sessionId, verifiedRoot, baseline) : undefined
    const live = latest ? undefined : await captureLiveTree(ctx)
    try {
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
        ...(diff.lookedUpFile ? { lookedUpFile: stripBlobOids(diff.lookedUpFile) } : {}),
        ...(diff.truncated ? { lookupBasis: `${baseline.id}:${latest?.id}:${post.treeOid}` } : {}),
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
        return {
          ...emptySessionDiffPage(sessionId, target, error.message),
          completeness: 'unavailable',
        }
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
      return this.readFile(parsed, parsed.target ?? 'latest_checkpoint', options)
    })
  }

  readWorkingTreeDiffFile(
    input: WorkingTreeDiffFileReadInput,
    options?: FileOptions,
  ): Promise<WorkspaceChangeFilePreview> {
    return this.trackRead(() =>
      this.readFile(workingTreeDiffFileReadInputSchema.parse(input), 'uncommitted', options),
    )
  }

  private async readFile(
    input: WorkingTreeDiffFileReadInput,
    scope: DiffScope,
    options?: FileOptions,
  ): Promise<WorkspaceChangeFilePreview> {
    const { sessionId, side } = input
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
        const head = baseline
          ? null
          : await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', readSignal)
        // Even a negative result (e.g. "unchanged") is valid only for the checked version.
        const [attempt] = await Promise.allSettled([
          tryFastLiveFilePreview({ ...file, ...ctx }, baseline, head),
        ])
        const currentHead = baseline
          ? null
          : await revParseQuiet(verifiedRoot.topLevel, 'HEAD^{commit}', readSignal)
        const physical = await physicalIdentity(root)
        readSignal.throwIfAborted()
        this.checkSession(sessionId, root, generation)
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
      if (scope !== 'latest_checkpoint' && !owner.hasConflictingWriterIncludingSameRoot(root)) {
        const epoch = owner.mutationEpoch()
        try {
          const verifiedRoot = await owner.resolveCanonicalGitRoot(root, signal)
          const protectedDb = await owner.getProtectedLiveDbScope()
          signal.throwIfAborted()
          this.checkSession(sessionId, root, generation)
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
            this.checkSession(sessionId, root, generation)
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

      this.checkSession(sessionId, root, generation)
      const preview = await owner.withLockedGitRoot(
        root,
        async (ctx) => {
          this.checkSession(sessionId, root, generation)
          const { verifiedRoot } = ctx
          const baseline =
            scope === 'uncommitted' ? undefined : this.baseline(sessionId, verifiedRoot)
          const args = { ...file, ...ctx }
          if (scope !== 'latest_checkpoint' && !needFullScan) {
            const fast = await tryCheckedPreview(ctx, baseline, owner.mutationEpoch())
            if (fast !== undefined) return fast
          }
          if (!baseline) return readWorkingTreeDiffFilePreview(args)
          const latest =
            scope === 'latest_checkpoint'
              ? this.latest(sessionId, verifiedRoot, baseline)
              : undefined
          const live = latest ? undefined : await captureLiveTree(args)
          try {
            const post = latest ?? live!
            return await readSessionTreeDiffFilePreview({
              ...args,
              baseline,
              postTreeOid: post.treeOid,
              postSkippedPaths: post.skippedPaths,
              postIncomplete: post.incomplete,
              objectEnv: live?.objectEnv,
            })
          } finally {
            await live?.cleanup()
          }
        },
        signal,
      )
      this.checkSession(sessionId, root, generation)
      return preview
    } finally {
      deadline.dispose()
    }
  }
}
