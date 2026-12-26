import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROJECT_BRANCH_LIST_LIMIT, SESSION_WORKTREE_BRANCH_LIMIT } from '@pact/contracts'

import { verifyGitWorktreeRoot } from '../workspace-changes/git-checkpoint-store'
import { readRepoDriverDisableArgs, workspaceGitBuffer } from '../workspace-changes/workspace-git'
import { parsePorcelainV1ZCount } from './worktree-path-inspection'

export async function readQuickWorktreeDirtyCount(
  canonicalPath: string,
  signal: AbortSignal,
): Promise<number | null> {
  try {
    const driverDisableArgs = await readRepoDriverDisableArgs(canonicalPath, signal)
    const res = await workspaceGitBuffer(
      [
        ...driverDisableArgs,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ],
      canonicalPath,
      signal,
      {
        maxOutputBytes: 512 * 1024,
        timeoutMs: 1_500,
        priority: 'background',
      },
    )
    return parsePorcelainV1ZCount(res.stdout)
  } catch {
    return null
  }
}

/**
 * Confirms that a previously recorded squash merge commit is still an ancestor of `baseRef`
 * AND that `HEAD` introduces zero net changes beyond the merged worktree snapshot.
 */
export async function verifySquashMergedIntoBase(
  canonicalPath: string,
  baseRef: string,
  mergedCommitOid: string,
  mergedWorktreeHeadOid: string | null,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const baseFullRef = `refs/heads/${baseRef}`
    const [ancestorRes, headTreeRes, targetTreeRes] = await Promise.all([
      workspaceGitBuffer(
        ['merge-base', '--is-ancestor', '--end-of-options', mergedCommitOid, baseFullRef],
        canonicalPath,
        signal,
        { allowedExitCodes: [0, 1, 128], timeoutMs: 1_500 },
      ),
      workspaceGitBuffer(['rev-parse', '--verify', 'HEAD^{tree}'], canonicalPath, signal, {
        allowedExitCodes: [0, 128],
        timeoutMs: 1_500,
      }),
      workspaceGitBuffer(
        ['rev-parse', '--verify', `${mergedWorktreeHeadOid ?? mergedCommitOid}^{tree}`],
        canonicalPath,
        signal,
        { allowedExitCodes: [0, 128], timeoutMs: 1_500 },
      ),
    ])
    if (ancestorRes.code !== 0 || headTreeRes.code !== 0 || targetTreeRes.code !== 0) return null
    const headTreeOid = headTreeRes.stdout.toString('utf8').trim()
    const targetTreeOid = targetTreeRes.stdout.toString('utf8').trim()
    if (!headTreeOid || !targetTreeOid) return null
    if (mergedWorktreeHeadOid) {
      return headTreeOid === targetTreeOid ? mergedCommitOid : null
    }
    if (headTreeOid === targetTreeOid) {
      return mergedCommitOid
    }
    const [driverDisableArgs, verified] = await Promise.all([
      readRepoDriverDisableArgs(canonicalPath, signal),
      verifyGitWorktreeRoot(canonicalPath, signal, { allowSubdirectory: true }),
    ])
    const tmpObjDir = await mkdtemp(join(tmpdir(), 'pact-archive-merge-preview-'))
    try {
      const mergeTreeRes = await workspaceGitBuffer(
        [
          ...driverDisableArgs,
          'merge-tree',
          '--write-tree',
          '--no-messages',
          mergedCommitOid,
          'HEAD',
        ],
        canonicalPath,
        signal,
        {
          allowedExitCodes: [0, 1, 128, 129],
          timeoutMs: 2_000,
          env: {
            GIT_OBJECT_DIRECTORY: tmpObjDir,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: join(verified.gitCommonDir, 'objects'),
          },
        },
      )
      if (mergeTreeRes.code !== 0) return null
      const mergedResultTree = mergeTreeRes.stdout.toString('utf8').trim().split(/\s+/u)[0] ?? ''
      return mergedResultTree && mergedResultTree === targetTreeOid ? mergedCommitOid : null
    } finally {
      await rm(tmpObjDir, { recursive: true, force: true }).catch(() => undefined)
    }
  } catch {
    return null
  }
}

export async function readAheadCount(
  canonicalPath: string,
  baseRef: string,
  baseCommitOid: string | null,
  signal: AbortSignal,
): Promise<number | null> {
  const candidates = [
    baseRef,
    ...(baseCommitOid && baseCommitOid !== baseRef ? [baseCommitOid] : []),
  ]
  for (const candidate of candidates) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- At most 2 candidates (baseRef then baseCommitOid fallback).
      const res = await workspaceGitBuffer(
        ['rev-list', '--count', '--end-of-options', `${candidate}..HEAD`],
        canonicalPath,
        signal,
        { allowedExitCodes: [0, 128], timeoutMs: 1_500 },
      )
      if (res.code === 0) {
        const parsed = Number.parseInt(res.stdout.toString('utf8').trim(), 10)
        if (Number.isInteger(parsed) && parsed >= 0) return parsed
      }
    } catch {
      // Try fallback base commit OID.
    }
  }
  return null
}

export async function readHeadInfo(
  directoryPath: string,
  signal: AbortSignal,
): Promise<{ branch: string | null; detachedCommit: string | null }> {
  const branchResult = await workspaceGitBuffer(
    ['symbolic-ref', '--quiet', '--short', 'HEAD'],
    directoryPath,
    signal,
    { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
  )
  if (branchResult.code === 0) {
    const name = branchResult.stdout.toString('utf8').replace(/\r?\n$/u, '')
    if (name) return { branch: name, detachedCommit: null }
  }
  const commitResult = await workspaceGitBuffer(
    ['rev-parse', '--verify', '--short=8', 'HEAD'],
    directoryPath,
    signal,
    { allowedExitCodes: [0, 1, 128], timeoutMs: 2_000 },
  )
  if (commitResult.code === 0) {
    const commit = commitResult.stdout.toString('utf8').trim()
    if (/^[a-f0-9]{4,64}$/u.test(commit)) {
      return { branch: null, detachedCommit: commit }
    }
  }
  return { branch: null, detachedCommit: null }
}

export async function listLocalBranches(
  directoryPath: string,
  signal: AbortSignal,
): Promise<string[]> {
  const res = await workspaceGitBuffer(
    [
      'for-each-ref',
      '--sort=-committerdate',
      `--count=${PROJECT_BRANCH_LIST_LIMIT}`,
      '--format=%(refname:short)',
      'refs/heads',
    ],
    directoryPath,
    signal,
    { allowedExitCodes: [0, 128], maxOutputBytes: 64 * 1024, timeoutMs: 3_000 },
  )
  if (res.code !== 0) return []
  return res.stdout
    .toString('utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line.length <= SESSION_WORKTREE_BRANCH_LIMIT)
    .slice(0, PROJECT_BRANCH_LIST_LIMIT)
}
