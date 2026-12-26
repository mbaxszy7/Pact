import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import { isPathInsideRoot } from '../workspace-changes/workspace-git'

export interface SessionWorkspaceSessionRef {
  readonly id: string
  readonly projectId: string
  readonly parentSessionId?: string | null | undefined
}

export interface SessionWorkspaceProjectRef {
  readonly id: string
  readonly directoryPath: string
}

export interface ResolvedSessionWorkspace {
  readonly projectId: string
  readonly projectRoot: string
  readonly effectiveCwd: string
  readonly worktreeId: string | null
  readonly worktreeBranch: string | null
  readonly isIsolatedWorktree: boolean
}

/**
 * Resolves a Session's effective checkout root.
 *
 * Contract: `effectiveCwd` MUST be a pre-canonicalized `realpath` directory path without symlink
 * aliases or trailing separators (matching `Project.directoryPath`), because Git root identity
 * checks (`WorkspaceChanges.resolveCanonicalGitRoot`) reject non-canonical paths fail-closed.
 */
export type SessionWorkspaceRootResolver = (
  session: SessionWorkspaceSessionRef,
  project: SessionWorkspaceProjectRef,
) => ResolvedSessionWorkspace

/**
 * Default resolver binding every Session to its Project's main directory.
 * Phase 1 plugs in SQLite `session_worktrees` lookup through this exact seam.
 */
export function defaultResolveSessionWorkspaceRoot(
  _session: SessionWorkspaceSessionRef,
  project: SessionWorkspaceProjectRef,
): ResolvedSessionWorkspace {
  return {
    projectId: project.id,
    projectRoot: project.directoryPath,
    effectiveCwd: project.directoryPath,
    worktreeId: null,
    worktreeBranch: null,
    isIsolatedWorktree: false,
  }
}

/**
 * Synchronously resolves a path to its physical realpath when present on disk,
 * falling back to normalized `path.resolve` if the directory does not exist.
 */
export function canonicalizePathSync(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/** Returns true when two directory paths are equal or one is nested inside the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const normA = resolve(a)
  const normB = resolve(b)
  return isPathInsideRoot(normA, normB) || isPathInsideRoot(normB, normA)
}
