import { statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'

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
import { matchesPhysicalRoot } from '@pact/persistence'

import type { GitLockPool } from './git-lock-pool'

import { pathsOverlap } from '../session-workspace/session-workspace-root'
import { rootsOverlap, workspaceIdentity } from '../session-workspace/workspace-identity'
import {
  checkpointRefNameFor,
  deleteCheckpointRef,
  deleteCheckpointRefsBatch,
  listCheckpointRefsForSession,
  readBlobPreview,
  unavailableFilePreview,
  validateRemoteScopedRelativePath,
  writeCheckpointRef,
  type SnapshotMetadata,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { isPathInsideRoot } from './workspace-git'
import { WorkspaceChangeError, validateSafeRelativePath } from './workspace-restore-engine'

const MAX_ORPHAN_REFS_PER_PRUNE = 16

export interface ActiveNativeRun {
  projectId: string
  sessionId: string
  canonicalRoot: string
  checkoutId: string
  directoryId?: string
}

export function sameCheckoutOrPathOverlap(
  leftRoot: string,
  leftCheckoutId: string | undefined,
  rightRoot: string,
  rightCheckoutId: string | undefined,
): boolean {
  return (
    Boolean(leftCheckoutId && leftCheckoutId === rightCheckoutId) ||
    pathsOverlap(leftRoot, rightRoot)
  )
}

export function tryCheckoutId(root: string): string | undefined {
  try {
    return workspaceIdentity(root).checkoutId
  } catch {
    return undefined
  }
}

export function hasOverlappingActiveNativeRun(
  runs: ReadonlyMap<string, ActiveNativeRun>,
  canonicalRoot: string,
  checkoutId?: string,
): boolean {
  for (const run of runs.values()) {
    if (
      checkoutId
        ? sameCheckoutOrPathOverlap(run.canonicalRoot, run.checkoutId, canonicalRoot, checkoutId)
        : rootsOverlap(run.canonicalRoot, canonicalRoot)
    )
      return true
  }
  return false
}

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

export interface StagedCheckpoint {
  readonly save: () => SessionCheckpointRecord
  readonly discard: () => Promise<void>
}

export function directoryIdentity(root: string): string {
  const { dev, ino } = statSync(root, { bigint: true })
  return `${dev}:${ino}`
}

export interface StageCheckpointInput {
  readonly sessionId: string
  readonly projectId: string
  readonly runId: string | null
  readonly kind: SessionCheckpointKind
  readonly sourceCheckpointId?: string | null
  readonly snapshot: SnapshotMetadata
  readonly message: string
  readonly signal: AbortSignal
}

export async function stageSessionCheckpointRef(
  params: StageCheckpointInput & {
    readonly repository: WorkspaceChangesRepository
    readonly lockPool: GitLockPool
    readonly verifiedRoot: VerifiedGitRoot
  },
): Promise<StagedCheckpoint> {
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
  readonly onPruned?: (sessionId: string) => void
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
          params.onPruned?.(sessionId)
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
  target: SessionDiffPage['target'],
  unavailableReason: string | null,
): SessionDiffPage {
  return sessionDiffPageSchema.parse({
    sessionId,
    baselineCheckpointId: null,
    headCheckpointId: null,
    fromCheckpointId: null,
    toCheckpointId: null,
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

/**
 * Collects registered Project directories (and their ancestors up to `scopeRoot`) strictly inside
 * `scopeRoot` so parent-Project Undo/Restore never removes a child Project's physical anchor dir.
 */
export function collectProtectedChildProjectDirs(
  projects: readonly { directoryPath: string }[],
  scopeRoot: string,
): ReadonlySet<string> {
  const protectedDirs = new Set<string>()
  for (const project of projects) {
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

export function selectUndoTargets(
  allFiles: readonly PersistedWorkspaceFileChange[],
  targetPath: string | undefined,
  remoteRepoPrefix: string | undefined,
): PersistedWorkspaceFileChange[] {
  let targets: PersistedWorkspaceFileChange[]
  if (targetPath !== undefined) {
    const safePath = validateSafeRelativePath(targetPath)
    const match = allFiles.find((file) => !file.hidden && file.path === safePath)
    if (!match)
      throw new WorkspaceChangeError(
        'VALIDATION',
        'The requested file does not belong to this round.',
      )
    if (match.undone)
      throw new WorkspaceChangeError(
        'WORKSPACE_UNDO_UNAVAILABLE',
        'This file has already been undone.',
      )
    targets = [match]
  } else {
    targets = allFiles.filter((file) => !file.hidden && !file.undone)
  }
  if (remoteRepoPrefix !== undefined) {
    for (const target of targets) {
      const checkedPath = validateRemoteScopedRelativePath(target.path, remoteRepoPrefix)
      if (!checkedPath.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPath.reason)
      if (target.previousPath) {
        const checkedPrev = validateRemoteScopedRelativePath(target.previousPath, remoteRepoPrefix)
        if (!checkedPrev.ok) throw new WorkspaceChangeError('PERMISSION_DENIED', checkedPrev.reason)
      }
    }
  }
  return targets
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
