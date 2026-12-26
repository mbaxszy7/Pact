import { constants as fsConstants } from 'node:fs'
import { lstat, open, readdir, realpath, unlink, type FileHandle } from 'node:fs/promises'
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

export interface EnvCopyBudget {
  remainingFiles: number
  remainingBytes: number
  remainingSkippedSymlinks: number
}

export function createEnvCopyBudget(): EnvCopyBudget {
  return {
    remainingFiles: SESSION_WORKTREE_ENV_MAX_FILES,
    remainingBytes: SESSION_WORKTREE_ENV_TOTAL_MAX_BYTES,
    remainingSkippedSymlinks: SESSION_WORKTREE_ENV_MAX_FILES,
  }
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
  budget: EnvCopyBudget = createEnvCopyBudget(),
): Promise<EnvCopyResult> {
  signal.throwIfAborted()
  if (budget.remainingFiles <= 0 && budget.remainingSkippedSymlinks <= 0) {
    return { copiedEnvFiles: [], skippedEnvSymlinks: [] }
  }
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
      if (budget.remainingSkippedSymlinks > 0) {
        budget.remainingSkippedSymlinks -= 1
        skippedEnvSymlinks.push(name)
      }
      continue
    }
    if (!metadata.isFile()) continue
    if (metadata.size > SESSION_WORKTREE_ENV_FILE_MAX_BYTES) continue
    if (budget.remainingFiles > 0) {
      regularCandidates.push({ name, size: metadata.size, fullPath: candidatePath })
    }
  }

  if (regularCandidates.length === 0 || budget.remainingFiles <= 0 || budget.remainingBytes <= 0) {
    return { copiedEnvFiles: [], skippedEnvSymlinks }
  }

  // Ask Git which of the candidate root files are actively gitignored (tracked files are excluded automatically).
  const stdinPayload = `${regularCandidates.map((item) => item.name).join('\0')}\0`
  const ignoredAt = async (cwd: string) => {
    const result = await workspaceGitBuffer(['check-ignore', '--stdin', '-z'], cwd, signal, {
      stdin: stdinPayload,
      allowedExitCodes: [0, 1],
      maxOutputBytes: 64 * 1024,
      timeoutMs: 3000,
    })
    return new Set(result.stdout.toString('utf8').split('\0').filter(Boolean))
  }
  // Default check-ignore consults each checkout's actual index, excluding tracked paths.
  const [sourceIgnored, targetIgnored] = await Promise.all([
    ignoredAt(canonicalSource),
    ignoredAt(canonicalTarget),
  ])

  const copiedEnvFiles: string[] = []
  for (const candidate of regularCandidates) {
    signal.throwIfAborted()
    if (!sourceIgnored.has(candidate.name) || !targetIgnored.has(candidate.name)) continue
    if (budget.remainingFiles <= 0 || candidate.size > budget.remainingBytes) continue

    const destPath = join(canonicalTarget, candidate.name)
    if (!isPathInsideRoot(candidate.fullPath, canonicalSource)) continue
    if (!isPathInsideRoot(destPath, canonicalTarget)) continue

    let srcHandle: FileHandle | undefined
    let dstHandle: FileHandle | undefined
    let dstCreated = false
    try {
      // Open source without following symlinks and enforce exact size/budget on the open fd itself.
      const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
      // oxlint-disable-next-line no-await-in-loop -- Bounded <= 32 small dotfiles (<15ms total).
      srcHandle = await open(candidate.fullPath, fsConstants.O_RDONLY | noFollow)
      // oxlint-disable-next-line no-await-in-loop
      const [linkStat, fdStat] = await Promise.all([lstat(candidate.fullPath), srcHandle.stat()])
      if (
        linkStat.isSymbolicLink() ||
        !fdStat.isFile() ||
        linkStat.dev !== fdStat.dev ||
        linkStat.ino !== fdStat.ino
      ) {
        if (linkStat.isSymbolicLink() && budget.remainingSkippedSymlinks > 0) {
          budget.remainingSkippedSymlinks -= 1
          skippedEnvSymlinks.push(candidate.name)
        }
        continue
      }
      const maxAllowed = Math.min(SESSION_WORKTREE_ENV_FILE_MAX_BYTES, budget.remainingBytes)
      if (maxAllowed <= 0 || fdStat.size > maxAllowed) {
        continue
      }
      const buf = Buffer.allocUnsafe(maxAllowed + 1)
      let totalRead = 0
      while (totalRead <= maxAllowed) {
        signal.throwIfAborted()
        // oxlint-disable-next-line no-await-in-loop -- Bounded read up to <= 1 MiB + 1 byte.
        const { bytesRead } = await srcHandle.read(buf, totalRead, buf.length - totalRead, null)
        if (bytesRead === 0) break
        totalRead += bytesRead
      }
      if (totalRead > maxAllowed) {
        continue
      }
      // Exclusive non-following create refuses overwriting any existing tracked or symlinked file.
      // oxlint-disable-next-line no-await-in-loop
      dstHandle = await open(
        destPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
        0o600,
      )
      dstCreated = true
      let written = 0
      while (written < totalRead) {
        signal.throwIfAborted()
        // oxlint-disable-next-line no-await-in-loop -- Bounded write up to <= 1 MiB.
        const { bytesWritten } = await dstHandle.write(buf, written, totalRead - written)
        if (bytesWritten <= 0) throw new Error('Short write while copying env file.')
        written += bytesWritten
      }
      // oxlint-disable-next-line no-await-in-loop
      await dstHandle.close()
      dstHandle = undefined
      copiedEnvFiles.push(candidate.name)
      budget.remainingFiles -= 1
      budget.remainingBytes -= totalRead
    } catch (error) {
      if (dstHandle) {
        // oxlint-disable-next-line no-await-in-loop
        await dstHandle.close().catch(() => undefined)
        dstHandle = undefined
      }
      if (dstCreated) {
        // oxlint-disable-next-line no-await-in-loop
        await unlink(destPath).catch(() => undefined)
      }
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : undefined
      if (code === 'ELOOP' && budget.remainingSkippedSymlinks > 0) {
        budget.remainingSkippedSymlinks -= 1
        skippedEnvSymlinks.push(candidate.name)
      }
    } finally {
      if (srcHandle) {
        // oxlint-disable-next-line no-await-in-loop
        await srcHandle.close().catch(() => undefined)
      }
      if (dstHandle) {
        // oxlint-disable-next-line no-await-in-loop
        await dstHandle.close().catch(() => undefined)
      }
    }
  }

  return { copiedEnvFiles, skippedEnvSymlinks }
}
