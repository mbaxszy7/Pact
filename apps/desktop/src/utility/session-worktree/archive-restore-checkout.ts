import { lstat, mkdir, opendir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { isPathInsideRoot, workspaceGitBuffer } from '../workspace-changes/workspace-git'
import {
  inspectManagedWorktreeCheckout,
  isEnoent,
  pathMissing,
  samePathForPlatform,
  SessionWorktreeError,
} from './worktree-path-inspection'

/** Prepares exactly the recorded checkout under the caller's shared Git lock. */
export async function addArchiveRestoreWorktree({
  projectRoot,
  topLevel,
  branchName,
  driverArgs,
  markCreating,
  signal,
}: {
  projectRoot: string
  topLevel: string
  branchName: string
  driverArgs: string[]
  markCreating: () => void
  signal: AbortSignal
}): Promise<void> {
  const parent = resolve(topLevel, '..')
  await mkdir(parent, { mode: 0o700 }).catch(async (error: unknown) => {
    if ((await realpath(parent).catch(() => undefined)) !== parent) throw error
  })
  if ((await realpath(parent)) !== parent) throw archiveCheckoutPathConflict()
  const branchRef = `refs/heads/${branchName}`
  if (!(await pathMissing(topLevel))) {
    throw new SessionWorktreeError('CONFLICT', 'The saved worktree path is occupied.', {
      messageKey: 'conversation.archive.path_conflict',
    })
  }
  const registrations = await readRegisteredWorktrees(projectRoot, signal)
  const stale = registrations.find(({ path }) => samePathForPlatform(path, topLevel))
  const checkedOutElsewhere = registrations.some(
    ({ path, facts }) =>
      !samePathForPlatform(path, topLevel) && facts.includes(`branch ${branchRef}`),
  )
  if (checkedOutElsewhere) {
    throw new SessionWorktreeError(
      'CONFLICT',
      `The original branch “${branchName}” is checked out in another worktree.`,
      { messageKey: 'conversation.archive.branch_occupied', messageParams: { branch: branchName } },
    )
  }
  if (stale) {
    if (
      !stale.facts.includes(`branch ${branchRef}`) ||
      stale.facts.some(
        (fact) => fact.startsWith('locked') && fact !== 'locked pact-session-worktree',
      )
    ) {
      throw new SessionWorktreeError(
        'CONFLICT',
        'Another Git worktree is registered at the saved path.',
        { messageKey: 'conversation.archive.path_conflict' },
      )
    }
    if (stale.facts.includes('locked pact-session-worktree')) {
      await workspaceGitBuffer(['worktree', 'unlock', '--', topLevel], projectRoot, signal, {
        timeoutMs: 5_000,
      })
    }
    if (!(await pathMissing(topLevel))) {
      throw new SessionWorktreeError('CONFLICT', 'The saved worktree path is occupied.', {
        messageKey: 'conversation.archive.path_conflict',
      })
    }
    await workspaceGitBuffer(['worktree', 'remove', '--', topLevel], projectRoot, signal, {
      timeoutMs: 5_000,
    })
  }
  markCreating()
  await workspaceGitBuffer(
    [
      ...driverArgs,
      'worktree',
      'add',
      '--no-guess-remote',
      '--no-checkout',
      '--lock',
      '--reason',
      'pact-session-worktree',
      '--',
      topLevel,
      branchName,
    ],
    projectRoot,
    signal,
    { timeoutMs: 15_000 },
  )
}

export async function readRegisteredWorktrees(projectRoot: string, signal: AbortSignal) {
  const listed = await workspaceGitBuffer(
    ['worktree', 'list', '--porcelain', '-z'],
    projectRoot,
    signal,
    { timeoutMs: 5_000, maxOutputBytes: 128 * 1024 },
  )
  return listed.stdout
    .toString('utf8')
    .split('\0\0')
    .filter(Boolean)
    .map((entry) => {
      const [path, ...facts] = entry.split('\0')
      return { path: resolve(path?.slice('worktree '.length) ?? ''), facts }
    })
}

export async function verifyArchiveRemovalTargetIntact<
  TLocation extends Parameters<typeof inspectManagedWorktreeCheckout>[0],
>({
  record,
  projectDirectoryPath,
  expected,
  resolveExistingLocation,
  verifyGitIdentity,
  signal,
}: {
  record: { id: string; canonicalPath: string; branchName: string; status: string }
  projectDirectoryPath: string
  expected: { id: string; canonicalPath: string; branchName: string }
  resolveExistingLocation: () => Promise<TLocation>
  verifyGitIdentity: (
    state: Awaited<ReturnType<typeof inspectManagedWorktreeCheckout>>,
    signal: AbortSignal,
  ) => Promise<boolean>
  signal: AbortSignal
}): Promise<boolean> {
  if (
    record.id !== expected.id ||
    record.canonicalPath !== expected.canonicalPath ||
    record.branchName !== expected.branchName ||
    record.status !== 'active'
  )
    return false
  const state = await inspectManagedWorktreeCheckout(
    await resolveExistingLocation(),
    record.canonicalPath,
  )
  if (state.scopeState !== 'valid' || !(await verifyGitIdentity(state, signal))) return false
  const registered = await readRegisteredWorktrees(projectDirectoryPath, signal)
  return registered.some(
    (entry) =>
      samePathForPlatform(entry.path, state.worktreeTopLevel) &&
      entry.facts.includes(`branch refs/heads/${record.branchName}`) &&
      entry.facts.includes('locked pact-session-worktree') &&
      !entry.facts.some((fact) => fact === 'prunable' || fact.startsWith('prunable ')),
  )
}

export async function assertArchiveRestoreBranch(
  projectRoot: string,
  branch: string,
  signal: AbortSignal,
): Promise<void> {
  const exists = await workspaceGitBuffer(
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    projectRoot,
    signal,
    { allowedExitCodes: [0, 1], timeoutMs: 3_000 },
  )
  if (exists.code !== 0) {
    throw new SessionWorktreeError(
      'CONTEXT_UNAVAILABLE',
      `The original branch “${branch}” no longer exists.`,
      { messageKey: 'conversation.archive.branch_missing', messageParams: { branch } },
    )
  }
}

export async function assertArchiveRestoreHead(
  topLevel: string,
  branch: string,
  signal: AbortSignal,
): Promise<void> {
  const head = await workspaceGitBuffer(['symbolic-ref', '--quiet', 'HEAD'], topLevel, signal, {
    allowedExitCodes: [0, 1],
    timeoutMs: 3_000,
  })
  if (head.stdout.toString('utf8').trimEnd() !== `refs/heads/${branch}`) {
    throw new SessionWorktreeError(
      'CONFLICT',
      'The checkout is no longer attached to its original branch.',
      { messageKey: 'conversation.archive.branch_changed' },
    )
  }
}

export function archiveCheckoutPathConflict(): SessionWorktreeError {
  return new SessionWorktreeError(
    'CONFLICT',
    'The saved worktree path is occupied or could not be verified.',
    { messageKey: 'conversation.archive.path_conflict' },
  )
}

function interruptedCheckoutConflict(): SessionWorktreeError {
  return new SessionWorktreeError(
    'CONFLICT',
    'Inspect the saved worktree and back up any changes before retrying.',
    { messageKey: 'conversation.archive.checkout_incomplete' },
  )
}

/** Runs only after the manager has verified the bidirectional Git identity. */
export async function inspectInterruptedArchiveCheckout(
  projectRoot: string,
  gitCommonDir: string,
  topLevel: string,
  branch: string,
  signal: AbortSignal,
): Promise<'uninitialized' | 'complete'> {
  const registration = (await readRegisteredWorktrees(projectRoot, signal)).find(({ path }) =>
    samePathForPlatform(path, topLevel),
  )
  if (
    !registration?.facts.includes('locked pact-session-worktree') ||
    !registration.facts.includes(`branch refs/heads/${branch}`)
  ) {
    throw interruptedCheckoutConflict()
  }
  const gitDir = await workspaceGitBuffer(['rev-parse', '--absolute-git-dir'], topLevel, signal, {
    timeoutMs: 3_000,
  })
  const admin = await realpath(gitDir.stdout.toString('utf8').trimEnd())
  if (!isPathInsideRoot(admin, join(gitCommonDir, 'worktrees'))) {
    throw interruptedCheckoutConflict()
  }
  if (!(await pathMissing(join(admin, 'index.lock')))) throw interruptedCheckoutConflict()
  const index = await lstat(join(admin, 'index')).catch((error: unknown) => {
    if (!isEnoent(error)) throw error
    return undefined
  })
  if (index) {
    if (!index.isFile() || index.isSymbolicLink()) throw interruptedCheckoutConflict()
    const tracked = await workspaceGitBuffer(
      ['status', '--porcelain=v1', '-z', '--untracked-files=no'],
      topLevel,
      signal,
      { timeoutMs: 3_000 },
    )
    if (tracked.stdout.length !== 0) throw interruptedCheckoutConflict()
    return 'complete'
  }

  // Any filesystem entry apart from the Git pointer may be user data, including ignored files,
  // empty directories and links. Inspect the top level without collecting the entire listing.
  const contents = await opendir(topLevel)
  for await (const item of contents) {
    if (item.name !== '.git') throw interruptedCheckoutConflict()
  }
  return 'uninitialized'
}
