import { statSync } from 'node:fs'

import type {
  PersistedWorkspaceFileChange,
  SessionCheckpointRecord,
  WorkspaceChangesRepository,
} from '@pact/persistence'

import {
  SESSION_CHECKPOINT_RETENTION,
  sessionDiffPageSchema,
  type SessionCheckpointKind,
  type SessionDiffPage,
  type WorkspaceArchiveScope,
  type WorkspaceChangeSet,
  type WorkspaceFileChange,
} from '@pact/contracts'

import type { GitLockPool } from './git-lock-pool'

import {
  checkpointRefNameFor,
  deleteCheckpointRef,
  deleteCheckpointRefsBatch,
  listCheckpointRefsForSession,
  writeCheckpointRef,
  type SnapshotMetadata,
  type VerifiedGitRoot,
} from './git-checkpoint-store'
import { WorkspaceChangeError } from './workspace-restore-engine'

const MAX_ORPHAN_REFS_PER_PRUNE = 16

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
