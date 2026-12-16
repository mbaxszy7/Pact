import { lstat, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

import type { AppError } from '@pact/contracts'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'

export class SessionWorktreeError extends Error {
  constructor(
    readonly code: AppError['code'],
    message: string,
    readonly presentation?: Pick<AppError, 'messageKey' | 'messageParams'>,
  ) {
    super(message)
    this.name = 'SessionWorktreeError'
  }
}

export interface ManagedWorktreeCheckoutState {
  readonly worktreeTopLevel: string
  readonly topLevelState: 'missing' | 'valid' | 'invalid'
  readonly dotGitState: 'missing' | 'valid' | 'invalid'
  readonly scopeState: 'missing' | 'valid' | 'invalid'
}

export function slugifySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32)
  return cleaned || fallback
}

export function defaultBranchName(worktreeId: string): string {
  const now = new Date()
  const stamp = [
    now.getUTCFullYear().toString(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
  ].join('')
  return `pact/wt-${stamp}-${worktreeId.slice(0, 6)}`
}

export function parsePorcelainV1ZCount(stdout: Buffer): number {
  if (stdout.length === 0) return 0
  const tokens = stdout.toString('utf8').split('\0')
  let count = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i]
    if (!entry) continue
    count += 1
    // Porcelain v1 -z emits an extra source-path NUL token for renames and copies.
    const x = entry[0]
    const y = entry[1]
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1
    }
  }
  return count
}

export function resolveManagedWorktreeTopLevel(managedRoot: string, canonicalPath: string): string {
  const normalized = resolve(canonicalPath)
  if (normalized === managedRoot || !isPathInsideRoot(normalized, managedRoot)) {
    throw new SessionWorktreeError(
      'VALIDATION',
      'Worktree path lies outside Pact’s managed worktrees directory.',
    )
  }
  const rel = relative(managedRoot, normalized)
  const segments = rel.split(process.platform === 'win32' ? /[/\\]/u : '/').filter(Boolean)
  if (segments.length >= 2) {
    return join(managedRoot, segments[0]!, segments[1]!)
  }
  if (segments.length === 1) {
    return join(managedRoot, segments[0]!)
  }
  throw new SessionWorktreeError(
    'VALIDATION',
    'Worktree path lies outside Pact’s managed worktrees directory.',
  )
}

export function repoPrefixSegments(repoPrefix: string): string[] {
  if (!repoPrefix) return []
  return (repoPrefix.endsWith('/') ? repoPrefix.slice(0, -1) : repoPrefix)
    .split('/')
    .filter(Boolean)
}

export function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

export async function pathMissing(targetPath: string): Promise<boolean> {
  try {
    await lstat(targetPath)
    return false
  } catch (error) {
    return isEnoent(error)
  }
}

async function hasInvalidIntermediateSegment(root: string, targetPath: string): Promise<boolean> {
  const rel = relative(root, targetPath)
  const parts = rel.split(process.platform === 'win32' ? /[/\\]/u : '/').filter(Boolean)
  let current = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = join(current, parts[i]!)
    try {
      // oxlint-disable-next-line no-await-in-loop -- Bounded path depth inside managed worktree.
      const st = await lstat(current)
      if (st.isSymbolicLink() || !st.isDirectory()) return true
    } catch (error) {
      if (isEnoent(error)) return false
      return true
    }
  }
  return false
}

/**
 * Confirms bidirectional linked-worktree ownership: `<wtGitDir>/gitdir` MUST resolve back to
 * `<worktreeTopLevel>/.git`, preventing a tampered `.git` file from masquerading as another
 * linked worktree in the same repository.
 */
export async function verifyWorktreeBidirectionalOwnership(
  worktreeTopLevel: string,
  wtGitDir: string,
): Promise<boolean> {
  try {
    const backPointerRaw = (await readFile(join(wtGitDir, 'gitdir'), 'utf8')).trim()
    if (!backPointerRaw) return false
    const resolvedBackPointer = await realpath(
      isAbsolute(backPointerRaw) ? backPointerRaw : resolve(wtGitDir, backPointerRaw),
    )
    const expectedDotGit = await realpath(join(worktreeTopLevel, '.git'))
    return resolvedBackPointer === expectedDotGit
  } catch {
    return false
  }
}

/**
 * Inspects a managed worktree checkout without following symlinks, keeping three invariants
 * separate: (1) managed top-level directory existence & canonical path, (2) `.git` worktree
 * pointer presence, and (3) registered subdirectory realpath inside `worktreeTopLevel`.
 */
export async function inspectManagedWorktreeCheckout(
  managedRoot: string,
  canonicalPath: string,
): Promise<ManagedWorktreeCheckoutState> {
  const worktreeTopLevel = resolveManagedWorktreeTopLevel(managedRoot, canonicalPath)
  const invalid = (): ManagedWorktreeCheckoutState => ({
    worktreeTopLevel,
    topLevelState: 'invalid',
    dotGitState: 'invalid',
    scopeState: 'invalid',
  })
  let topStat
  try {
    topStat = await lstat(worktreeTopLevel)
  } catch (error) {
    return isEnoent(error)
      ? {
          worktreeTopLevel,
          topLevelState: 'missing',
          dotGitState: 'missing',
          scopeState: 'missing',
        }
      : invalid()
  }
  if (topStat.isSymbolicLink() || !topStat.isDirectory()) return invalid()
  let topReal: string
  try {
    topReal = await realpath(worktreeTopLevel)
  } catch {
    return invalid()
  }
  if (topReal !== worktreeTopLevel || !isPathInsideRoot(topReal, managedRoot)) return invalid()

  let dotGitState: 'missing' | 'valid' | 'invalid' = 'invalid'
  const dotGitPath = join(worktreeTopLevel, '.git')
  try {
    const dotGitStat = await lstat(dotGitPath)
    if (!dotGitStat.isSymbolicLink() && dotGitStat.isFile() && dotGitStat.size <= 16_384) {
      const content = await readFile(dotGitPath, 'utf8')
      dotGitState = /^\s*gitdir:\s+\S/u.test(content) ? 'valid' : 'invalid'
    }
  } catch (error) {
    if (isEnoent(error)) dotGitState = 'missing'
  }

  if (canonicalPath === worktreeTopLevel) {
    return { worktreeTopLevel, topLevelState: 'valid', dotGitState, scopeState: 'valid' }
  }

  let scopeState: 'missing' | 'valid' | 'invalid' = 'invalid'
  try {
    const scopeStat = await lstat(canonicalPath)
    if (!scopeStat.isSymbolicLink() && scopeStat.isDirectory()) {
      const scopeReal = await realpath(canonicalPath)
      if (scopeReal === canonicalPath && isPathInsideRoot(scopeReal, worktreeTopLevel)) {
        scopeState = 'valid'
      }
    }
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      scopeState = (await hasInvalidIntermediateSegment(worktreeTopLevel, canonicalPath))
        ? 'invalid'
        : 'missing'
    }
  }

  return { worktreeTopLevel, topLevelState: 'valid', dotGitState, scopeState }
}
