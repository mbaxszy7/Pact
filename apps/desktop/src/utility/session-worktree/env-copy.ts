import { constants as fsConstants } from 'node:fs'
import { copyFile, lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import {
  SESSION_WORKTREE_ENV_FILE_MAX_BYTES,
  SESSION_WORKTREE_ENV_MAX_FILES,
  SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES,
} from '@pact/contracts'

import { isPathInsideRoot, workspaceGitBuffer } from '../workspace-changes/workspace-git'

export interface EnvCopyResult {
  copiedEnvFiles: string[]
  skippedEnvSymlinks: string[]
}

/**
 * Matches only the locked Phase 1 root-level env allowlist:
 *   `.env`, `.env.local`, `.env.*.local`
 * Never matches directories, nested paths, or `node_modules`.
 */
export function matchesWorktreeEnvFilename(name: string): boolean {
  if (name === '.env' || name === '.env.local') return true
  if (!name.startsWith('.env.') || !name.endsWith('.local')) return false
  const middle = name.slice('.env.'.length, -'.local'.length)
  return (
    middle.length > 0 && !middle.includes('/') && !middle.includes('\\') && !middle.includes('\0')
  )
}

/**
 * Synchronously (during worktree creation/recreation) copies gitignored root-level `.env*` regular
 * files from the main project directory into a newly checked-out isolated worktree.
 *
 * Security invariants:
 * - Strictly root-level `.env`, `.env.local`, `.env.*.local` only (never `node_modules`).
 * - Strictly gitignored files verified via `git check-ignore -z --stdin` (so newly created worktrees stay `git status` clean and tracked files are never overwritten).
 * - Never follows symlinks (`lstat` check); skipped symlinks are surfaced for user visibility.
 * - Enforces per-file (1 MiB), aggregate (4 MiB), and count (32) bounds and `COPYFILE_EXCL`.
 */
export async function copyGitignoredEnvFiles(
  sourceProjectRoot: string,
  targetWorktreeRoot: string,
  signal: AbortSignal,
): Promise<EnvCopyResult> {
  signal.throwIfAborted()
  const canonicalSource = await realpath(sourceProjectRoot)
  const canonicalTarget = await realpath(targetWorktreeRoot)
  if (canonicalSource === canonicalTarget) {
    return { copiedEnvFiles: [], skippedEnvSymlinks: [] }
  }

  let entries
  try {
    entries = await readdir(canonicalSource, { withFileTypes: true })
  } catch {
    return { copiedEnvFiles: [], skippedEnvSymlinks: [] }
  }

  const regularCandidates: Array<{ name: string; size: number; fullPath: string }> = []
  const skippedEnvSymlinks: string[] = []

  const matchingNames = entries
    .map((entry) => entry.name)
    .filter(matchesWorktreeEnvFilename)
    .toSorted((left, right) => left.localeCompare(right))

  for (const name of matchingNames) {
    signal.throwIfAborted()
    if (regularCandidates.length + skippedEnvSymlinks.length >= SESSION_WORKTREE_ENV_MAX_FILES) {
      break
    }
    const candidatePath = join(canonicalSource, name)
    let metadata
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 32 root dotfiles; lstat each before check-ignore.
      metadata = await lstat(candidatePath)
    } catch {
      continue
    }
    if (metadata.isSymbolicLink()) {
      skippedEnvSymlinks.push(name)
      continue
    }
    if (!metadata.isFile()) continue
    if (metadata.size > SESSION_WORKTREE_ENV_FILE_MAX_BYTES) continue
    regularCandidates.push({ name, size: metadata.size, fullPath: candidatePath })
  }

  if (regularCandidates.length === 0) {
    return { copiedEnvFiles: [], skippedEnvSymlinks }
  }

  // Ask Git which of the candidate root files are actively gitignored (tracked files are excluded automatically).
  const stdinPayload = `${regularCandidates.map((item) => item.name).join('\0')}\0`
  const checkResult = await workspaceGitBuffer(
    ['check-ignore', '--stdin', '-z'],
    canonicalSource,
    signal,
    {
      stdin: stdinPayload,
      allowedExitCodes: [0, 1],
      maxOutputBytes: 64 * 1024,
      timeoutMs: 3_000,
    },
  )
  if (checkResult.code !== 0 || checkResult.stdout.length === 0) {
    return { copiedEnvFiles: [], skippedEnvSymlinks }
  }

  const ignoredSet = new Set(
    checkResult.stdout
      .toString('utf8')
      .split('\0')
      .filter((item) => item.length > 0),
  )

  const copiedEnvFiles: string[] = []
  let totalCopiedBytes = 0
  for (const candidate of regularCandidates) {
    signal.throwIfAborted()
    if (!ignoredSet.has(candidate.name)) continue
    if (totalCopiedBytes + candidate.size > SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES) continue

    const destPath = join(canonicalTarget, candidate.name)
    if (!isPathInsideRoot(candidate.fullPath, canonicalSource)) continue
    if (!isPathInsideRoot(destPath, canonicalTarget)) continue

    try {
      // Re-verify non-symlink right before copy and refuse overwriting any existing destination file.
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 32 small dotfiles (<15ms total).
      const freshStat = await lstat(candidate.fullPath)
      if (freshStat.isSymbolicLink() || !freshStat.isFile()) {
        if (freshStat.isSymbolicLink()) skippedEnvSymlinks.push(candidate.name)
        continue
      }
      // oxlint-disable-next-line no-await-in-loop -- Sequential bounded copy avoids FD spikes.
      await copyFile(candidate.fullPath, destPath, fsConstants.COPYFILE_EXCL)
      copiedEnvFiles.push(candidate.name)
      totalCopiedBytes += freshStat.size
    } catch {
      // Skip if destination already exists (e.g. tracked file) or vanished concurrently.
    }
  }

  return { copiedEnvFiles, skippedEnvSymlinks }
}
