import { statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'

import type {
  PersistedWorkspaceFileChange,
  SessionCheckpointRecord,
  WorkspaceChangesRepository,
} from '@pact/persistence'

import {
  WORKSPACE_OPERATION_TIMEOUT_MS,
  SESSION_CHECKPOINT_RETENTION,
  sessionDiffPageSchema,
  type AgentRun,
  type SessionCheckpointKind,
  type SessionDiffPage,
  type WorkspaceArchiveScope,
  type WorkspaceChangeFilePreview,
  type WorkspaceChangeSet,
  type WorkspaceFileChange,
} from '@pact/contracts'
import { matchesPhysicalRoot, paginateWorkspaceFileList } from '@pact/persistence'

import type { GitLockPool } from './git-lock-pool'

import { rootsOverlap, workspaceIdentity } from '../session-workspace/workspace-identity'
import {
  captureTreeSnapshot,
  type ProtectedLiveDbScope,
  checkpointRefNameFor,
  deleteCheckpointRef,
  deleteCheckpointRefsBatch,
  diffTrees,
  GitObjectMissingError,
  listCheckpointRefsForSession,
  readBlobPreview,
  unavailableFilePreview,
  validateRemoteScopedRelativePath,
  writeCheckpointRef,
  type SnapshotMetadata,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { WorkspaceChangeError } from './workspace-restore-engine'

const MAX_ORPHAN_REFS_PER_PRUNE = 16

export interface ActiveRunRecording {
  run: AgentRun
  projectId: string
  root: string
  rootDevice: string
  rootInode: string
  verifiedRoot?: VerifiedGitRoot | undefined
  preCheckpointId: string | null
  preTreeOid: string
  preSkippedPaths: string[]
  preSkippedPathStats?: Record<string, string> | undefined
  deferredOrphanPrune: boolean
  effectsUncertain: boolean
  overlappedConcurrentSession: boolean
}

export interface PendingTask<T> {
  sessionId: string
  projectId: string
  canonicalRoot?: string
  checkoutId?: string
  recording?: boolean
  verifiedRoot?: VerifiedGitRoot | undefined
  rootVerificationError?: unknown
  onVerifiedRootCallbacks?: Array<(root: VerifiedGitRoot) => void> | undefined
  attempt: Promise<T>
}

export interface ActiveWriteOperation {
  sessionId: string
  projectId: string
  canonicalRoot: string
  checkoutId: string
  controller: AbortController
  phase: 'preflight' | 'applying'
  done: Promise<void>
}

const MAX_ACTIVE_WRITE_OPS = 5

export interface ProjectWriteTarget {
  projectId: string
  sessionId?: string | undefined
  expectedCwd?: string | undefined
  expectedGeneration?: number | undefined
}
export interface ProjectWriteContext {
  projectId: string
  effectiveCwd: string
  canonicalRoot: string
  generation: number
}

export function resolveWriteTarget(
  target: ProjectWriteTarget,
  project: { directoryPath: string; archivedAt?: string | null | undefined } | undefined,
  session?: { project: { id: string }; effectiveCwd: string; generation: number },
): ProjectWriteContext {
  if (
    !project ||
    project.archivedAt ||
    (target.sessionId !== undefined && session?.project.id !== target.projectId)
  )
    throw new WorkspaceChangeError('VALIDATION', 'This Session or Project is unavailable.')
  const effectiveCwd = session?.effectiveCwd ?? project.directoryPath
  const generation = session?.generation ?? 0
  if (
    (target.expectedCwd !== undefined && effectiveCwd !== target.expectedCwd) ||
    (target.expectedGeneration !== undefined && generation !== target.expectedGeneration)
  )
    throw new WorkspaceChangeError('CONFLICT', 'The target workspace changed.')
  return { projectId: target.projectId, effectiveCwd, canonicalRoot: effectiveCwd, generation }
}

/** Undo, restore and direct writes share capacity, mutation notifications and physical drain. */
export function reserveWorkspaceWrite(
  operations: Set<ActiveWriteOperation>,
  target: Pick<ActiveWriteOperation, 'sessionId' | 'projectId' | 'canonicalRoot' | 'phase'>,
  changed: ((root: string) => void) | undefined,
  signal?: AbortSignal,
) {
  if (operations.size >= MAX_ACTIVE_WRITE_OPS)
    throw new WorkspaceChangeError(
      'WORKSPACE_BUSY',
      'All workspace write operation slots are busy.',
    )
  const checkoutId = workspaceIdentity(target.canonicalRoot).checkoutId
  const deadline = createDeadlineController(WORKSPACE_OPERATION_TIMEOUT_MS, signal)
  const done = Promise.withResolvers<void>()
  const writeOp: ActiveWriteOperation = {
    ...target,
    checkoutId,
    controller: deadline.controller,
    done: done.promise,
  }
  operations.add(writeOp)
  return {
    deadline,
    writeOp,
    release: () => {
      deadline.dispose()
      operations.delete(writeOp)
      done.resolve()
      changed?.(writeOp.canonicalRoot)
    },
  }
}

export async function withProtectedCheckout<T>(options: {
  target: ProjectWriteTarget
  current: () => ProjectWriteContext
  assertAvailable: (canonicalRoot: string, exclude: ActiveWriteOperation | null) => void
  operations: Set<ActiveWriteOperation>
  lockPool: GitLockPool
  changed: ((root: string) => void) | undefined
  signal: AbortSignal
  task: (ctx: ProjectWriteContext) => Promise<T>
}): Promise<T> {
  const { target, current, assertAvailable, operations, lockPool, changed, signal, task } = options
  const initial = current()
  const { canonicalRoot, projectId, generation } = initial
  // Reserve before yielding so Quit, Archive and competing writes see the preflight.
  assertAvailable(canonicalRoot, null)
  const { writeOp, deadline, release } = reserveWorkspaceWrite(
    operations,
    { sessionId: target.sessionId ?? '', projectId, canonicalRoot, phase: 'preflight' },
    changed,
    signal,
  )
  try {
    changed?.(canonicalRoot)
    return await lockPool.withCheckoutLock(
      canonicalRoot,
      async () => {
        const actual = await realpath(canonicalRoot)
        const latest = current()
        if (
          actual !== canonicalRoot ||
          latest.effectiveCwd !== canonicalRoot ||
          latest.generation !== generation
        )
          throw new WorkspaceChangeError('CONFLICT', 'The target workspace changed.')
        deadline.signal.throwIfAborted()
        assertAvailable(canonicalRoot, writeOp)
        writeOp.phase = 'applying'
        return task(initial)
      },
      deadline.signal,
    )
  } finally {
    release()
  }
}

export interface SessionDiffContext {
  verifiedRoot: VerifiedGitRoot
  baseline: SessionCheckpointRecord
  headCheckpointId: string | null
  treeOid: string
  skippedPaths: string[]
  incomplete: boolean
  objectEnv?: Record<string, string>
  signal: AbortSignal
}

export async function withSessionDiffTarget<T>(
  repository: WorkspaceChangesRepository,
  storageRoot: string,
  {
    verifiedRoot,
    protectedDb,
    signal,
  }: { verifiedRoot: VerifiedGitRoot; protectedDb: ProtectedLiveDbScope; signal: AbortSignal },
  baseline: SessionCheckpointRecord,
  target: 'latest_checkpoint' | 'working_tree',
  task: (ctx: SessionDiffContext) => Promise<T>,
): Promise<T> {
  const common = { verifiedRoot, baseline, signal }
  if (target === 'working_tree') {
    const live = await captureTreeSnapshot(verifiedRoot.scopeRoot, storageRoot, signal, {
      ...verifiedRoot,
      protectedLiveDbScope: protectedDb,
      ephemeralPreview: true,
    })
    try {
      return await task({
        ...common,
        headCheckpointId: null,
        treeOid: live.treeOid,
        skippedPaths: live.skippedPaths,
        incomplete: live.incomplete,
        ...(live.objectEnv ? { objectEnv: live.objectEnv } : {}),
      })
    } finally {
      await live.cleanup()
    }
  }
  const latest =
    repository.findLatestCheckpoint(baseline.sessionId, {
      excludeProtective: true,
      root: verifiedRoot,
    }) ?? baseline
  return task({
    ...common,
    headCheckpointId: latest.id,
    treeOid: latest.treeOid,
    skippedPaths: latest.skippedPaths,
    incomplete: latest.incomplete,
  })
}

export interface StagedCheckpoint {
  readonly save: () => SessionCheckpointRecord
  readonly discard: () => Promise<void>
}

export function directoryIdentity(root: string): string {
  const { dev, ino } = statSync(root, { bigint: true })
  return `${dev}:${ino}`
}

export async function stageSessionCheckpointRef(params: {
  readonly repository: WorkspaceChangesRepository
  readonly lockPool: GitLockPool
  readonly verifiedRoot: VerifiedGitRoot
  readonly sessionId: string
  readonly projectId: string
  readonly runId: string | null
  readonly kind: SessionCheckpointKind
  readonly sourceCheckpointId?: string | null
  readonly snapshot: SnapshotMetadata
  readonly message: string
  readonly signal: AbortSignal
}): Promise<StagedCheckpoint> {
  const { repository, lockPool, verifiedRoot } = params
  return await lockPool.withSharedGitCommonDirLock(
    verifiedRoot.gitCommonDir,
    async () => {
      const { topLevel: cwd, rootDevice, rootInode } = verifiedRoot
      let sequence = repository.nextCheckpointSequence(params.sessionId)
      let refName = checkpointRefNameFor(params.sessionId, sequence)
      let commitOid: string
      const writeRef = () =>
        writeCheckpointRef(
          cwd,
          {
            refName,
            treeOid: params.snapshot.treeOid,
            headCommitOid: params.snapshot.headCommitOid,
            message: params.message,
          },
          params.signal,
        )
      try {
        ;({ commitOid } = await writeRef())
      } catch (firstError) {
        const refs = await listCheckpointRefsForSession(cwd, params.sessionId, params.signal).catch(
          () => [],
        )
        const maxGitSeq = refs.reduce((max, ref) => Math.max(max, ref.sequence), 0)
        if (maxGitSeq < sequence) throw firstError
        sequence = maxGitSeq + 1
        refName = checkpointRefNameFor(params.sessionId, sequence)
        ;({ commitOid } = await writeRef())
      }
      return {
        save: () =>
          repository.recordCheckpoint({
            sessionId: params.sessionId,
            projectId: params.projectId,
            runId: params.runId,
            sequence,
            kind: params.kind,
            refName,
            commitOid,
            ...params.snapshot,
            sourceCheckpointId: params.sourceCheckpointId ?? null,
            rootDevice,
            rootInode,
          }),
        discard: async () => {
          const comp = createDeadlineController(5_000)
          try {
            await lockPool
              .withSharedGitCommonDirLock(
                verifiedRoot.gitCommonDir,
                () => deleteCheckpointRef(cwd, refName, commitOid, comp.signal),
                comp.signal,
              )
              .catch(() => undefined)
          } finally {
            comp.dispose()
          }
        },
      }
    },
    params.signal,
  )
}

export function findPrunableSessionCheckpoints(
  repository: WorkspaceChangesRepository,
  verifiedRoot: VerifiedGitRoot,
  sessionId: string,
  extraProtectedIds?: ReadonlySet<string>,
): SessionCheckpointRecord[] {
  return repository.findPrunableCheckpoints(sessionId, SESSION_CHECKPOINT_RETENTION, {
    rootDevice: verifiedRoot.rootDevice,
    rootInode: verifiedRoot.rootInode,
    ...(extraProtectedIds?.size ? { extraProtectedIds } : {}),
  })
}

export async function pruneSessionCheckpoints(params: {
  readonly repository: WorkspaceChangesRepository
  readonly lockPool: GitLockPool
  readonly verifiedRoot: VerifiedGitRoot
  readonly sessionId: string
  readonly signal: AbortSignal
  readonly extraProtectedIds?: ReadonlySet<string>
  readonly prunable?: readonly SessionCheckpointRecord[]
  readonly onChangeSetsUpdated?: (summaries: WorkspaceChangeSet[]) => void
}): Promise<void> {
  const { repository, lockPool, verifiedRoot, sessionId, signal, extraProtectedIds } = params
  const prunable =
    params.prunable ??
    findPrunableSessionCheckpoints(repository, verifiedRoot, sessionId, extraProtectedIds)
  if (signal.aborted) return
  const gitRefs = await listCheckpointRefsForSession(verifiedRoot.topLevel, sessionId, signal, {
    priority: 'background',
  }).catch(() => [])
  const trackedRefs = repository.listSessionCheckpointRefNames(sessionId)
  const prunableRefNames = new Set(prunable.map((cp) => cp.refName))
  const orphanTargets = gitRefs
    .filter((ref) => !trackedRefs.has(ref.refName) && !prunableRefNames.has(ref.refName))
    .slice(0, MAX_ORPHAN_REFS_PER_PRUNE)
    .map((ref) => ({ refName: ref.refName, expectedCommitOid: ref.commitOid }))
  if (prunable.length === 0 && orphanTargets.length === 0) return

  await lockPool.withSharedGitCommonDirLock(
    verifiedRoot.gitCommonDir,
    async () => {
      if (prunable.length > 0 && !signal.aborted) {
        const deletedRefs = await deleteCheckpointRefsBatch(
          verifiedRoot.topLevel,
          prunable.map((cp) => ({ refName: cp.refName, expectedCommitOid: cp.commitOid })),
          signal,
          { priority: 'background' },
        ).catch(() => new Set<string>())
        const deletedIds = prunable.filter((cp) => deletedRefs.has(cp.refName)).map((cp) => cp.id)
        if (deletedIds.length > 0) {
          const updatedSets = repository.deleteCheckpoints(deletedIds)
          if (updatedSets.length > 0) params.onChangeSetsUpdated?.(updatedSets)
        }
      }
      if (orphanTargets.length > 0 && !signal.aborted) {
        await deleteCheckpointRefsBatch(verifiedRoot.topLevel, orphanTargets, signal, {
          priority: 'background',
        }).catch(() => undefined)
      }
    },
    signal,
  )
}

export function createDeadlineController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { controller: AbortController; signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const onParentAbort = (): void => {
    controller.abort(
      parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : new WorkspaceChangeError('WORKSPACE_BUSY', 'Workspace operation was cancelled.'),
    )
  }
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => {
    controller.abort(
      new WorkspaceChangeError('TIMEOUT', 'Workspace Git operation exceeded its time limit.'),
    )
  }, timeoutMs)
  return {
    controller,
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

export function matchesArchiveScope(
  scope: WorkspaceArchiveScope | undefined,
  sessionId: string,
  projectId: string,
): boolean {
  if (!scope) return true
  return scope.kind === 'project' ? projectId === scope.projectId : sessionId === scope.sessionId
}

export function emptySessionDiffPage(
  sessionId: string,
  target: 'latest_checkpoint' | 'working_tree',
  unavailableReason: string | null,
): SessionDiffPage {
  return sessionDiffPageSchema.parse({
    sessionId,
    baselineCheckpointId: null,
    headCheckpointId: null,
    target,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    files: [],
    nextPath: null,
    unavailableReason,
  })
}

export function stripBlobOids(file: PersistedWorkspaceFileChange): WorkspaceFileChange {
  const { beforeBlobOid: _b, afterBlobOid: _a, ...publicFile } = file
  return publicFile
}

export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => Error,
): Promise<T> {
  if (signal.aborted) throw onAbort()
  let onSignalAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onSignalAbort = () => reject(onAbort())
        signal.addEventListener('abort', onSignalAbort, { once: true })
      }),
    ])
  } finally {
    if (onSignalAbort) signal.removeEventListener('abort', onSignalAbort)
  }
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  if (a.length === 0) return true
  const setA = new Set(a)
  return b.every((item) => setA.has(item))
}

export function assertRootIdentityMatches(
  expectedRoot: string,
  expectedDevice: string | null,
  expectedInode: string | null,
  verified: VerifiedGitRoot,
): void {
  if (
    verified.scopeRoot !== expectedRoot ||
    !matchesPhysicalRoot(expectedDevice, expectedInode, verified.rootDevice, verified.rootInode)
  ) {
    throw new WorkspaceChangeError(
      'CONFLICT',
      'The Project directory identity changed on disk. Reopen the Project before continuing.',
    )
  }
}

export function assertUndoEligible(record: {
  state: WorkspaceChangeSet['state']
  undoUnavailableReason: string | null
}): void {
  if (record.state === 'undone') {
    throw new WorkspaceChangeError(
      'WORKSPACE_UNDO_UNAVAILABLE',
      'This round has already been undone.',
    )
  }
  if (record.state !== 'ready' && record.state !== 'mixed') {
    throw new WorkspaceChangeError('CONFLICT', 'This round cannot be undone safely.')
  }
  if (record.undoUnavailableReason !== null) {
    throw new WorkspaceChangeError('CONFLICT', record.undoUnavailableReason)
  }
}

export async function readDiffEntryPreview(input: {
  cwd: string
  scopeRoot?: string
  repoPrefix?: string
  changeSetId: string
  sessionId: string
  entry: PersistedWorkspaceFileChange
  side: 'before' | 'after'
  updatedAt: string
  signal: AbortSignal
  objectEnv?: Record<string, string>
  remoteRestricted?: boolean | undefined
}): Promise<WorkspaceChangeFilePreview> {
  const {
    cwd,
    scopeRoot,
    repoPrefix,
    changeSetId,
    sessionId,
    entry,
    side,
    updatedAt,
    signal,
    objectEnv,
    remoteRestricted,
  } = input
  if (remoteRestricted) {
    const checkedPath = validateRemoteScopedRelativePath(entry.path, repoPrefix ?? '')
    if (!checkedPath.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPath.reason)
    if (side === 'before' && entry.previousPath) {
      const checkedPrev = validateRemoteScopedRelativePath(entry.previousPath, repoPrefix ?? '')
      if (!checkedPrev.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPrev.reason)
    }
  }
  if (entry.reason !== null && !entry.reason.includes('Binary')) {
    const reason = entry.reason.includes('64 MiB')
      ? 'too_large'
      : entry.reason.includes('no longer available')
        ? 'blob_missing'
        : 'not_recorded'
    return unavailableFilePreview(changeSetId, sessionId, entry.path, side, reason)
  }
  return await readBlobPreview({
    cwd,
    ...(scopeRoot ? { scopeRoot } : {}),
    changeSetId,
    sessionId,
    relativePath: entry.path,
    side,
    oid: side === 'before' ? entry.beforeBlobOid : entry.afterBlobOid,
    allowMissingAsEmpty:
      (side === 'before' && entry.kind === 'added') ||
      (side === 'after' && entry.kind === 'deleted'),
    knownBytes: side === 'before' ? entry.before.bytes : entry.after.bytes,
    updatedAt,
    signal,
    ...(objectEnv ? { objectEnv } : {}),
  })
}

export function hasOverlappingRecoveryRoots(
  repository: WorkspaceChangesRepository,
  canonicalRoot: string,
  rootDevice?: string | null,
  rootInode?: string | null,
): boolean {
  const { entries, truncated } = repository.listOverlappingRecoveryRoots(canonicalRoot)
  for (const entry of entries) {
    if (entry.root !== canonicalRoot && !rootsOverlap(entry.root, canonicalRoot)) continue
    if (entry.rootDevice === null && entry.rootInode === null) return true
    if (entry.root === canonicalRoot && rootDevice !== undefined && rootInode !== undefined) {
      if (matchesPhysicalRoot(entry.rootDevice, entry.rootInode, rootDevice, rootInode)) {
        return true
      }
      continue
    }
    try {
      const info = statSync(entry.root, { bigint: true })
      if (
        matchesPhysicalRoot(
          entry.rootDevice,
          entry.rootInode,
          info.dev.toString(),
          info.ino.toString(),
        )
      ) {
        return true
      }
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined
      // Only treat provably absent directories as stale; fail closed on EACCES/EIO/etc.
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      return true
    }
  }
  return truncated
}

export async function readSessionDiffPageFromContext(
  ctx: SessionDiffContext,
  input: {
    sessionId: string
    target: 'latest_checkpoint' | 'working_tree'
    ignoreWhitespace?: boolean | undefined
    afterPath?: string | undefined
  },
): Promise<SessionDiffPage> {
  let diff: Awaited<ReturnType<typeof diffTrees>>
  try {
    diff = await diffTrees(
      ctx.verifiedRoot.topLevel,
      ctx.baseline.treeOid,
      ctx.treeOid,
      ctx.signal,
      {
        ...(input.ignoreWhitespace !== undefined
          ? { ignoreWhitespace: input.ignoreWhitespace }
          : {}),
        preSkippedPaths: ctx.baseline.skippedPaths,
        postSkippedPaths: ctx.skippedPaths,
        sameCheckpoint: ctx.headCheckpointId !== null && ctx.headCheckpointId === ctx.baseline.id,
        ...(ctx.objectEnv ? { objectEnv: ctx.objectEnv } : {}),
      },
    )
  } catch (error) {
    if (error instanceof GitObjectMissingError) {
      return emptySessionDiffPage(input.sessionId, input.target, error.message)
    }
    throw error
  }
  const publicFiles = diff.files.map(stripBlobOids)
  const additions = publicFiles.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deletions = publicFiles.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const unavailableReason = diff.truncated
    ? 'Session diff exceeded 256 files; inspect full changes in Git.'
    : ctx.baseline.incomplete || ctx.incomplete
      ? 'One or more checkpoints skipped >256 oversized files; inspect full changes in Git.'
      : null
  const base = {
    sessionId: input.sessionId,
    baselineCheckpointId: ctx.baseline.id,
    headCheckpointId: ctx.headCheckpointId,
    target: input.target,
    fileCount: publicFiles.length,
    additions,
    deletions,
    unavailableReason,
  }
  const paged = paginateWorkspaceFileList(publicFiles, input.afterPath, (files, nextPath) => ({
    ...base,
    files,
    nextPath,
  }))
  return sessionDiffPageSchema.parse({ ...base, ...paged })
}

export async function readSessionDiffFileFromContext(
  ctx: SessionDiffContext,
  input: {
    sessionId: string
    safePath: string
    side: 'before' | 'after'
    remoteRestricted?: boolean | undefined
  },
): Promise<WorkspaceChangeFilePreview> {
  let diff: Awaited<ReturnType<typeof diffTrees>>
  try {
    diff = await diffTrees(
      ctx.verifiedRoot.topLevel,
      ctx.baseline.treeOid,
      ctx.treeOid,
      ctx.signal,
      {
        preSkippedPaths: ctx.baseline.skippedPaths,
        postSkippedPaths: ctx.skippedPaths,
        computeSha256: false,
        pathFilter: [input.safePath],
        ...(ctx.objectEnv ? { objectEnv: ctx.objectEnv } : {}),
      },
    )
  } catch (error) {
    if (error instanceof GitObjectMissingError) {
      return unavailableFilePreview(
        ctx.baseline.id,
        input.sessionId,
        input.safePath,
        input.side,
        'blob_missing',
      )
    }
    throw error
  }
  const match = diff.files.find((file) => file.path === input.safePath)
  if (!match) {
    throw new WorkspaceChangeError('VALIDATION', 'The requested file is not in this Session diff.')
  }
  const sideUncertain =
    (input.side === 'before' && match.beforeBlobOid === null && ctx.baseline.incomplete) ||
    (input.side === 'after' && match.afterBlobOid === null && ctx.incomplete)
  if (sideUncertain) {
    return unavailableFilePreview(
      ctx.baseline.id,
      input.sessionId,
      match.path,
      input.side,
      'too_large',
    )
  }
  return await readDiffEntryPreview({
    cwd: ctx.verifiedRoot.topLevel,
    scopeRoot: ctx.verifiedRoot.scopeRoot,
    repoPrefix: ctx.verifiedRoot.repoPrefix,
    changeSetId: ctx.baseline.id,
    sessionId: input.sessionId,
    entry: match,
    side: input.side,
    updatedAt: ctx.baseline.createdAt,
    signal: ctx.signal,
    ...(ctx.objectEnv ? { objectEnv: ctx.objectEnv } : {}),
    ...(input.remoteRestricted ? { remoteRestricted: true } : {}),
  })
}
