import type { SessionWorktreeManagerOptions } from './session-worktree-manager'

import { canonicalizePathSync } from '../session-workspace/session-workspace-root'
import { rootsOverlap } from '../session-workspace/workspace-identity'

interface ActiveExternalWorktreeOp {
  readonly rootSessionId: string
  readonly projectId: string
  readonly worktreeId: string
  readonly roots: readonly string[]
}

export class WorktreeOperations {
  readonly switchingSessions = new Set<string>()
  readonly activeWorktreeOps = new Set<string>()
  readonly activeExternalOps = new Map<symbol, ActiveExternalWorktreeOp>()
  private readonly lifecycleRoots = new Set<string[]>()
  constructor(
    private readonly options: Pick<
      SessionWorktreeManagerOptions,
      'projects' | 'sessions' | 'worktrees'
    >,
  ) {}
  private notify(roots: readonly string[]) {
    for (const root of roots) this.onMutationChanged?.(root)
  }
  // Keep the source and destination stable across detach, removal and DB changes.
  beginLifecycle(sessionId?: string, worktreeId?: string, extraRoot?: string) {
    const session = sessionId ? this.options.sessions.find(sessionId) : undefined
    const source = sessionId
      ? this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
      : undefined
    const target = worktreeId ? this.options.worktrees.findById(worktreeId) : undefined
    const main = session ? this.options.projects.find(session.projectId)?.directoryPath : undefined
    const roots = [
      ...new Set(
        [source?.canonicalPath ?? main, target?.canonicalPath ?? main, extraRoot]
          .filter((root): root is string => !!root)
          .map(canonicalizePathSync),
      ),
    ]
    if (sessionId) this.switchingSessions.add(sessionId)
    if (worktreeId) this.activeWorktreeOps.add(worktreeId)
    this.lifecycleRoots.add(roots)
    this.notify(roots)
    return () => {
      if (!this.lifecycleRoots.delete(roots)) return
      if (sessionId) this.switchingSessions.delete(sessionId)
      if (worktreeId) this.activeWorktreeOps.delete(worktreeId)
      this.notify(roots)
    }
  }
  /**
   * Registers an active external write operation (e.g. `WorktreeDeliveryService` commit/merge/undo)
   * with its session, project, worktree, and canonical affected roots so Archive (Keep/Remove/Project),
   * Native Quit, WorkspaceChanges, and overlapping Agent Runs stay symmetrically mutually exclusive.
   */
  beginExternalOperation(input: {
    rootSessionId: string
    projectId: string
    worktreeId: string
    affectedRoots: readonly string[]
  }): { token: symbol; release: () => void } {
    const token = Symbol('worktree-delivery-op')
    const normalizedRoots = [
      ...new Set(
        input.affectedRoots
          .filter((root) => root.length > 0)
          .map((root) => canonicalizePathSync(root)),
      ),
    ]
    this.activeExternalOps.set(token, {
      rootSessionId: input.rootSessionId,
      projectId: input.projectId,
      worktreeId: input.worktreeId,
      roots: normalizedRoots,
    })
    this.notify(normalizedRoots)
    let released = false
    return {
      token,
      release: () => {
        if (released) return
        released = true
        this.activeExternalOps.delete(token)
        this.notify(normalizedRoots)
      },
    }
  }

  onMutationChanged?: ((canonicalRoot: string) => void) | undefined
  hasActiveOperationOverlappingRoot(canonicalRoot: string, excludeToken?: symbol): boolean {
    const target = canonicalizePathSync(canonicalRoot)
    for (const roots of this.lifecycleRoots)
      if (roots.some((root) => rootsOverlap(root, target))) return true
    for (const [token, op] of this.activeExternalOps) {
      if (excludeToken && token === excludeToken) continue
      if (op.roots.some((root) => rootsOverlap(root, target))) return true
    }
    return false
  }
}
