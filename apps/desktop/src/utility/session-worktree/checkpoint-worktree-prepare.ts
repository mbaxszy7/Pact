import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import type { SessionCheckpointRecord } from '@pact/persistence'

import { SESSION_WORKTREE_BRANCH_LIMIT } from '@pact/contracts'

import {
  captureTreeSnapshot,
  verifyGitWorktreeRoot,
  type VerifiedGitRoot,
  type ProtectedLiveDbScope,
} from '../workspace-changes/git-checkpoint-store'
import { isPathInsideRoot, workspaceGitBuffer } from '../workspace-changes/workspace-git'
import { materializeCheckpointIntoWorktree } from '../workspace-changes/workspace-restore-engine'
import { assertArchiveRestoreHead, archiveCheckoutPathConflict } from './archive-restore-checkout'
import { copyGitignoredEnvFiles, createEnvCopyBudget, type EnvCopyResult } from './env-copy'
import { readHeadInfo } from './worktree-checkout-status'
import {
  isEnoent,
  repoPrefixSegments,
  SessionWorktreeError,
  verifyWorktreeBidirectionalOwnership,
} from './worktree-path-inspection'

export interface CheckpointWorktreeInput {
  projectId: string
  sourceSessionId: string
  childSessionId: string
  checkpoint: SessionCheckpointRecord
  signal: AbortSignal
}

export async function checkpointBaseCommitExists(
  root: VerifiedGitRoot,
  checkpoint: SessionCheckpointRecord,
  signal: AbortSignal,
) {
  return (
    !!checkpoint.headCommitOid &&
    (
      await workspaceGitBuffer(
        ['cat-file', '-e', checkpoint.headCommitOid + '^{commit}'],
        root.topLevel,
        signal,
        { allowedExitCodes: [0, 1, 128], timeoutMs: 3000 },
      )
    ).code === 0
  )
}

export async function checkpointWorktreeBase(
  root: VerifiedGitRoot,
  cp: SessionCheckpointRecord,
  signal: AbortSignal,
) {
  if (
    cp.rootDevice !== root.rootDevice ||
    cp.rootInode !== root.rootInode ||
    !cp.headCommitOid ||
    !(await checkpointBaseCommitExists(root, cp, signal))
  )
    throw new SessionWorktreeError('CONFLICT', 'The checkpoint base commit is unavailable.')
  const { branch } = await readHeadInfo(root.topLevel, signal)
  // Keep the local branch as the offline delivery destination, never as the checkout start point.
  return {
    baseRef: branch && branch.length <= SESSION_WORKTREE_BRANCH_LIMIT ? branch : cp.headCommitOid,
    baseCommitOid: cp.headCommitOid,
  }
}

interface ForkRestore {
  branchName: string
  checkpoint: SessionCheckpointRecord
  storageRoot: string
  protectedDb: ProtectedLiveDbScope
}

async function restoreFork(
  sourceRoot: VerifiedGitRoot,
  path: string,
  fork: ForkRestore,
  driverDisableArgs: readonly string[],
  signal: AbortSignal,
) {
  const targetRoot = await verifyGitWorktreeRoot(path, signal, {
    allowSubdirectory: true,
    requireCanonicalMatch: true,
  })
  const { checkpoint, protectedDb } = fork
  await assertArchiveRestoreHead(targetRoot.topLevel, fork.branchName, signal)
  const status = await workspaceGitBuffer(
    [...driverDisableArgs, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    targetRoot.topLevel,
    signal,
    { timeoutMs: 5_000, excludeRoots: [sourceRoot.topLevel] },
  )
  if (status.stdout.length > 0) {
    throw new SessionWorktreeError(
      'CONFLICT',
      'The new worktree checkout was modified externally during initialization.',
    )
  }
  const baseline = await captureTreeSnapshot(path, fork.storageRoot, signal, {
    ...targetRoot,
    protectedLiveDbScope: protectedDb,
  })
  try {
    if (
      baseline.incomplete ||
      baseline.skippedPaths.length ||
      baseline.headCommitOid !== checkpoint.headCommitOid
    )
      throw new SessionWorktreeError('CONFLICT', 'The new checkout has no complete raw baseline.')
    await materializeCheckpointIntoWorktree({
      sourceRoot,
      targetRoot,
      checkpoint,
      protectedDb,
      signal,
      liveTreeOid: baseline.treeOid,
    })
  } finally {
    await baseline.cleanup()
  }
  const snapshot = await captureTreeSnapshot(path, fork.storageRoot, signal, {
    ...targetRoot,
    protectedLiveDbScope: protectedDb,
  })
  try {
    if (
      snapshot.incomplete ||
      snapshot.skippedPaths.length ||
      snapshot.treeOid !== checkpoint.treeOid ||
      snapshot.headCommitOid !== checkpoint.headCommitOid
    )
      throw new SessionWorktreeError(
        'CONFLICT',
        'The restored checkout did not match the selected checkpoint.',
      )
  } finally {
    await snapshot.cleanup()
  }
}

/** Populates the newly added worktree and copies gitignored `.env*` files for its active scope. */
export async function checkoutWorktreeContent(
  verifiedRoot: VerifiedGitRoot,
  canonicalWorktreeTopLevel: string,
  driverDisableArgs: readonly string[],
  signal: AbortSignal,
  initializeArchive = false,
  fork?: ForkRestore,
): Promise<{ canonicalScopePath: string; envCopy: EnvCopyResult }> {
  if (fork) {
    // A replaced .git pointer must never direct the reset to the source index.
    const checkout = await verifyGitWorktreeRoot(canonicalWorktreeTopLevel, signal, {
      requireCanonicalMatch: true,
    })
    if (
      checkout.gitCommonDir !== verifiedRoot.gitCommonDir ||
      checkout.gitDir === verifiedRoot.gitDir ||
      !(await verifyWorktreeBidirectionalOwnership(canonicalWorktreeTopLevel, checkout.gitDir))
    )
      throw archiveCheckoutPathConflict()
    await assertArchiveRestoreHead(canonicalWorktreeTopLevel, fork.branchName, signal)
  }
  const checkoutArgs = initializeArchive
    ? ['-c', 'submodule.recurse=false', 'read-tree', '-m', '-u', 'HEAD']
    : ['reset', '--hard', 'HEAD']
  await workspaceGitBuffer(
    [...driverDisableArgs, ...checkoutArgs],
    canonicalWorktreeTopLevel,
    signal,
    { timeoutMs: 15_000, excludeRoots: [verifiedRoot.topLevel] },
  )
  const prefixParts = repoPrefixSegments(verifiedRoot.repoPrefix)
  if (prefixParts.length === 0) {
    if (fork)
      await restoreFork(verifiedRoot, canonicalWorktreeTopLevel, fork, driverDisableArgs, signal)
    const envCopy = await copyGitignoredEnvFiles(
      verifiedRoot.topLevel,
      canonicalWorktreeTopLevel,
      signal,
    )
    return { canonicalScopePath: canonicalWorktreeTopLevel, envCopy }
  }
  // Walk and create missing subdirectory segments one level at a time with lstat guards so a
  // tracked symlink along `prefixParts` can NEVER be followed outside the worktree or cone.
  let current = canonicalWorktreeTopLevel
  for (const segment of prefixParts) {
    current = join(current, segment)
    let segmentStat
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded segment walk verifying no symlink traversal before mkdir.
      segmentStat = await lstat(current)
    } catch (error) {
      if (!isEnoent(error)) throw error
      // oxlint-disable-next-line no-await-in-loop
      await mkdir(current)
      continue
    }
    if (segmentStat.isSymbolicLink() || !segmentStat.isDirectory()) {
      throw new SessionWorktreeError(
        'VALIDATION',
        'Worktree subdirectory path collides with a symbolic link or non-directory entry in the target branch.',
      )
    }
  }
  const canonicalScopePath = await realpath(current)
  if (
    canonicalScopePath !== current ||
    !isPathInsideRoot(canonicalScopePath, canonicalWorktreeTopLevel)
  ) {
    throw new SessionWorktreeError(
      'VALIDATION',
      'Worktree subdirectory resolved outside its managed checkout root.',
    )
  }
  if (fork) {
    await restoreFork(verifiedRoot, canonicalScopePath, fork, driverDisableArgs, signal)
    return {
      canonicalScopePath,
      envCopy: await copyGitignoredEnvFiles(verifiedRoot.scopeRoot, canonicalScopePath, signal),
    }
  }
  const envBudget = createEnvCopyBudget()
  const scopeEnv = await copyGitignoredEnvFiles(
    verifiedRoot.scopeRoot,
    canonicalScopePath,
    signal,
    envBudget,
  )
  const rootEnv = await copyGitignoredEnvFiles(
    verifiedRoot.topLevel,
    canonicalWorktreeTopLevel,
    signal,
    envBudget,
  )
  return {
    canonicalScopePath,
    envCopy: {
      copiedEnvFiles: [...scopeEnv.copiedEnvFiles, ...rootEnv.copiedEnvFiles],
      skippedEnvSymlinks: [...scopeEnv.skippedEnvSymlinks, ...rootEnv.skippedEnvSymlinks],
    },
  }
}
