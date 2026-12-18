import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { ProjectPreviewRootScope } from '@pact/contracts'

export type ProjectRootKind = 'current' | 'main' | 'worktree'

export interface ProjectWorktreeRootDescriptor {
  readonly id: string
  readonly canonicalPath: string
  readonly branchName?: string | undefined
}

export interface VerifiedProjectRoot {
  readonly kind: ProjectRootKind
  readonly rootPath: string
  readonly dev: string
  readonly ino: string
  readonly worktreeId?: string | undefined
  readonly branchName?: string | undefined
}

export interface SameProjectRootMatch {
  readonly root: VerifiedProjectRoot
  readonly rootRelativePath: string
  readonly displayRelativePath: string
}

interface CandidateProjectRoot {
  readonly kind: ProjectRootKind
  readonly rootPath: string
  readonly verified?: VerifiedProjectRoot | undefined
  readonly worktreeId?: string | undefined
  readonly branchName?: string | undefined
}

const isWin32 = process.platform === 'win32'

export function isContainedRelativePath(rel: string): boolean {
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function toForwardSlashes(value: string): string {
  return sep === '\\' ? value.split('\\').join('/') : value
}

function normalizedRootKey(rootPath: string): string {
  const resolved = resolve(rootPath)
  return isWin32 ? resolved.toLowerCase() : resolved
}

export function formatCrossRootDisplayPath(
  root: Pick<VerifiedProjectRoot, 'kind' | 'branchName'>,
  rootRelativePath: string,
): string {
  const cleanRel = toForwardSlashes(rootRelativePath)
  if (root.kind === 'current') return cleanRel
  if (root.kind === 'main') return `[main] ${cleanRel}`
  const rawBranch = (root.branchName ?? '')
    .replace(/^refs\/heads\//u, '')
    .replace(/[\0\r\n[\]]+/gu, '')
    .trim()
    .slice(0, 48)
  const label = rawBranch ? `wt-${rawBranch}` : 'worktree'
  return `[${label}] ${cleanRel}`
}

export async function verifyCanonicalDirectory(
  dirPath: string,
  signal: AbortSignal,
): Promise<{ readonly rootPath: string; readonly dev: string; readonly ino: string } | undefined> {
  const resolvedDir = resolve(dirPath)
  const dirStat = await lstat(resolvedDir, { bigint: true })
  signal.throwIfAborted()
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return undefined
  const canonicalDir = await realpath(resolvedDir)
  signal.throwIfAborted()
  if (canonicalDir !== resolvedDir) return undefined
  return {
    rootPath: resolvedDir,
    dev: dirStat.dev.toString(),
    ino: dirStat.ino.toString(),
  }
}

/**
 * Matches `localPath` lexically against the Session's current workspace root and same-Project
 * sibling roots (main repo + non-removed worktrees).
 *
 * Security invariant: for absolute paths that do NOT lexically match any allowlisted root,
 * this helper returns `undefined` with ZERO filesystem probes (`lstat`/`realpath`) on `localPath`.
 */
export async function matchPathAgainstSameProjectRoots(options: {
  readonly localPath: string
  readonly currentRoot: VerifiedProjectRoot
  readonly projectDirectoryPath: string
  readonly worktrees: readonly ProjectWorktreeRootDescriptor[]
  readonly rootScope?: ProjectPreviewRootScope | undefined
  readonly signal: AbortSignal
}): Promise<SameProjectRootMatch | undefined> {
  const { localPath, currentRoot, projectDirectoryPath, worktrees, rootScope, signal } = options

  if (!isAbsolute(localPath)) {
    let targetRoot: VerifiedProjectRoot = currentRoot
    if (rootScope) {
      if (rootScope.kind === 'main') {
        const mainResolved = resolve(projectDirectoryPath)
        if (normalizedRootKey(mainResolved) !== normalizedRootKey(currentRoot.rootPath)) {
          try {
            const checked = await verifyCanonicalDirectory(mainResolved, signal)
            if (!checked) return undefined
            targetRoot = {
              kind: 'main',
              rootPath: checked.rootPath,
              dev: checked.dev,
              ino: checked.ino,
            }
          } catch {
            return undefined
          }
        }
      } else {
        const wt = worktrees.find((item) => item.id === rootScope.worktreeId)
        if (!wt?.canonicalPath) return undefined
        const wtResolved = resolve(wt.canonicalPath)
        if (normalizedRootKey(wtResolved) !== normalizedRootKey(currentRoot.rootPath)) {
          try {
            const checked = await verifyCanonicalDirectory(wtResolved, signal)
            if (!checked) return undefined
            targetRoot = {
              kind: 'worktree',
              rootPath: checked.rootPath,
              dev: checked.dev,
              ino: checked.ino,
              worktreeId: wt.id,
              ...(wt.branchName ? { branchName: wt.branchName } : {}),
            }
          } catch {
            return undefined
          }
        }
      }
    }
    const resolvedLocal = resolve(targetRoot.rootPath, localPath)
    const rel = relative(targetRoot.rootPath, resolvedLocal)
    if (!isContainedRelativePath(rel)) return undefined
    const rootRelativePath = toForwardSlashes(rel)
    return {
      root: targetRoot,
      rootRelativePath,
      displayRelativePath: formatCrossRootDisplayPath(targetRoot, rootRelativePath),
    }
  }

  const resolvedLocal = resolve(localPath)
  // Single O(W) linear pass picking the longest lexically matching root (current root wins ties).
  let bestCandidate: CandidateProjectRoot | undefined
  let bestRel: string | undefined

  const considerCandidate = (candidate: CandidateProjectRoot): void => {
    if (!candidate.rootPath) return
    const resolvedRoot = resolve(candidate.rootPath)
    const rel = relative(resolvedRoot, resolvedLocal)
    if (!isContainedRelativePath(rel)) return
    if (
      !bestCandidate ||
      resolvedRoot.length > bestCandidate.rootPath.length ||
      (resolvedRoot.length === bestCandidate.rootPath.length &&
        candidate.kind === 'current' &&
        bestCandidate.kind !== 'current')
    ) {
      bestCandidate = { ...candidate, rootPath: resolvedRoot }
      bestRel = rel
    }
  }

  considerCandidate({
    kind: 'current',
    rootPath: currentRoot.rootPath,
    verified: currentRoot,
    worktreeId: currentRoot.worktreeId,
    branchName: currentRoot.branchName,
  })
  for (const wt of worktrees) {
    considerCandidate({
      kind: 'worktree',
      rootPath: wt.canonicalPath,
      worktreeId: wt.id,
      branchName: wt.branchName,
    })
  }
  considerCandidate({
    kind: 'main',
    rootPath: projectDirectoryPath,
  })

  if (!bestCandidate || !bestRel) return undefined
  let verified = bestCandidate.verified
  if (!verified) {
    try {
      const checked = await verifyCanonicalDirectory(bestCandidate.rootPath, signal)
      if (!checked) return undefined
      verified = {
        kind: bestCandidate.kind,
        rootPath: checked.rootPath,
        dev: checked.dev,
        ino: checked.ino,
        ...(bestCandidate.worktreeId ? { worktreeId: bestCandidate.worktreeId } : {}),
        ...(bestCandidate.branchName ? { branchName: bestCandidate.branchName } : {}),
      }
    } catch (error) {
      if (signal.aborted) throw error
      return undefined
    }
  }
  const rootRelativePath = toForwardSlashes(bestRel)
  return {
    root: verified,
    rootRelativePath,
    displayRelativePath: formatCrossRootDisplayPath(verified, rootRelativePath),
  }
}
