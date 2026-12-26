import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

import type { SessionWorktreeRecord, SessionWorktreeRepository } from '@pact/persistence'

import type { GitLockPool } from '../workspace-changes/git-lock-pool'

import {
  verifyGitWorktreeRoot,
  type VerifiedGitRoot,
} from '../workspace-changes/git-checkpoint-store'
import { workspaceGitBuffer } from '../workspace-changes/workspace-git'
import {
  archiveCheckoutPathConflict,
  assertArchiveRestoreHead,
  readRegisteredWorktrees,
} from './archive-restore-checkout'
import {
  pathMissing,
  samePathForPlatform,
  verifyWorktreeBidirectionalOwnership,
} from './worktree-path-inspection'

/** Shared by failed preparation, late MCP timeouts and recovery of unbound creations. */
export function ownsUnboundCreation(
  worktrees: SessionWorktreeRepository,
  record: SessionWorktreeRecord,
): boolean {
  const current = worktrees.findById(record.id)
  return (
    current?.status === 'creating' &&
    current.projectId === record.projectId &&
    current.canonicalPath === record.canonicalPath &&
    current.layoutVersion === record.layoutVersion &&
    current.managedRoot === record.managedRoot &&
    current.checkoutTopLevel === record.checkoutTopLevel &&
    current.branchName === record.branchName &&
    current.baseCommitOid === record.baseCommitOid &&
    current.createdAt === record.createdAt &&
    !worktrees.hasBoundSession(record.id)
  )
}

export async function removeUnboundCreation(
  { worktrees, lockPool }: { worktrees: SessionWorktreeRepository; lockPool: GitLockPool },
  record: SessionWorktreeRecord,
  source: VerifiedGitRoot,
  target: string,
  signal: AbortSignal,
  sameReservation?: () => Promise<boolean>,
): Promise<void> {
  const expected = record.baseCommitOid
  if (
    !expected ||
    !record.checkoutTopLevel ||
    !samePathForPlatform(record.checkoutTopLevel, target) ||
    !ownsUnboundCreation(worktrees, record)
  )
    throw archiveCheckoutPathConflict()
  await lockPool.withSharedGitCommonDirLock(
    source.gitCommonDir,
    async () => {
      const pointer = await lstat(join(target, '.git'))
      if (!pointer.isFile() || pointer.isSymbolicLink() || pointer.size > 16_384)
        throw archiveCheckoutPathConflict()
      const checkout = await verifyGitWorktreeRoot(target, signal, {
        requireCanonicalMatch: true,
      })
      if (
        checkout.topLevel !== target ||
        checkout.gitCommonDir !== source.gitCommonDir ||
        checkout.gitDir === source.gitDir ||
        !(await verifyWorktreeBidirectionalOwnership(target, checkout.gitDir))
      )
        throw archiveCheckoutPathConflict()
      await assertArchiveRestoreHead(target, record.branchName, signal)
      const ref = `refs/heads/${record.branchName}`
      const registrations = await readRegisteredWorktrees(source.topLevel, signal)
      const owners = registrations.filter(({ facts }) => facts.includes(`branch ${ref}`))
      if (
        owners.length !== 1 ||
        !owners[0] ||
        !samePathForPlatform(owners[0].path, target) ||
        !owners[0].facts.includes('locked pact-session-worktree')
      )
        throw archiveCheckoutPathConflict()
      const head = await workspaceGitBuffer(
        ['show-ref', '--verify', '--hash', ref],
        source.topLevel,
        signal,
      )
      if (
        head.stdout.toString('utf8').trim() !== expected ||
        (sameReservation && !(await sameReservation())) ||
        !ownsUnboundCreation(worktrees, record)
      )
        throw archiveCheckoutPathConflict()
      await workspaceGitBuffer(['worktree', 'unlock', '--', target], source.topLevel, signal)
      if (
        (sameReservation && !(await sameReservation())) ||
        !ownsUnboundCreation(worktrees, record)
      )
        throw archiveCheckoutPathConflict()
      await workspaceGitBuffer(
        ['worktree', 'remove', '--force', '--', target],
        source.topLevel,
        signal,
      )
      if (
        !(await pathMissing(target)) ||
        (await readRegisteredWorktrees(source.topLevel, signal)).some(({ facts }) =>
          facts.includes(`branch ${ref}`),
        ) ||
        !ownsUnboundCreation(worktrees, record)
      )
        throw archiveCheckoutPathConflict()
      // Compare-and-delete prevents removing a branch advanced during checkout cleanup.
      await workspaceGitBuffer(
        ['update-ref', '--no-deref', '-d', ref, expected],
        source.topLevel,
        signal,
      )
    },
    signal,
  )
}
