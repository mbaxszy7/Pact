import type {
  WorkspaceArchiveScope,
  SessionControlActionSummary,
  SessionWorktreeBindInput,
} from '@pact/contracts'

import type { SessionWorktreeManagerOptions } from './session-worktree-manager'
import type { ExitSource } from './worktree-exit'

import { canonicalizePathSync, pathsOverlap } from '../session-workspace/session-workspace-root'
import { rootsOverlap } from '../session-workspace/workspace-identity'
import { SessionWorktreeError } from './worktree-path-inspection'

// Utility-only options. The public RPC accepts only SessionWorktreeBindInput.
export interface WorktreeBindingOptions {
  remoteRestricted?: boolean
  promotionSource?: 'user' | 'agent'
  allowBranchCollisionSuffix?: boolean
  queued?: { id: string; queueRevision: number }
  inspectionFingerprint?: string
  assertCurrent?: () => void
  readonly assertPostCommitRemovalAllowed?: (() => void) | undefined
  onPromotedInTx?: (branch: string) => void
}

interface ActiveExternalWorktreeOp {
  readonly rootSessionId: string
  readonly projectId: string
  readonly worktreeId: string
  readonly roots: readonly string[]
}

// The lifecycle reservation blocks new work. Recheck pre-existing native and
// recorder owners independently so the reservation never conflicts with itself.
export function switchRootsBusy(
  options: Pick<SessionWorktreeManagerOptions, 'hasActiveWriteWorkInRoot'>,
  projectId: string,
  ...roots: (string | undefined)[]
) {
  return [...new Set(roots)].some(
    (root) => root && options.hasActiveWriteWorkInRoot?.(projectId, canonicalizePathSync(root)),
  )
}

export function assertSwitchRootsIdle(
  options: Pick<SessionWorktreeManagerOptions, 'hasActiveWriteWorkInRoot'>,
  projectId: string,
  ...roots: (string | undefined)[]
) {
  if (switchRootsBusy(options, projectId, ...roots))
    throw new SessionWorktreeError('WORKSPACE_BUSY', 'Wait for workspace writes to finish.')
}

export class WorktreeOperations {
  readonly switchingSessions = new Set<string>()
  readonly activeWorktreeOps = new Set<string>()
  readonly activeExternalOps = new Map<symbol, ActiveExternalWorktreeOp>()
  private readonly lifecycleRoots = new Set<string[]>()
  constructor(
    private readonly options: Pick<
      SessionWorktreeManagerOptions,
      | 'projects'
      | 'sessions'
      | 'worktrees'
      | 'workspaceChanges'
      | 'assertSessionIdleForWorkspaceSwitch'
      | 'onSessionWorkspaceSwitched'
      | 'onWorktreeStatusChanged'
      | 'onWorkspacePromoted'
      | 'hasActiveWorkInWorktree'
      | 'hasActiveWriteWorkInRoot'
    >,
  ) {}

  isSessionWorkspaceBusy(
    sessionId: string,
    excludeToken?: symbol,
    allowDeliveryRead = false,
  ): boolean {
    if (this.switchingSessions.has(sessionId)) return true
    const session = this.options.sessions.find(sessionId)
    const rootSessionId = session?.parentSessionId ?? sessionId
    if (this.switchingSessions.has(rootSessionId)) return true
    const worktree = this.options.worktrees.findForSession(rootSessionId, { includeRemoved: true })
    if (allowDeliveryRead) return Boolean(worktree && this.activeWorktreeOps.has(worktree.id))
    if (worktree)
      return (
        this.isWorktreeBusy(worktree.id, excludeToken) ||
        this.hasActiveOperationOverlappingRoot(worktree.canonicalPath, excludeToken)
      )
    const project = session && this.options.projects.find(session.projectId)
    return Boolean(
      project && this.hasActiveOperationOverlappingRoot(project.directoryPath, excludeToken),
    )
  }

  isWorktreeBusy(worktreeId: string, excludeToken?: symbol): boolean {
    if (this.activeWorktreeOps.has(worktreeId)) return true
    for (const [token, op] of this.activeExternalOps) {
      if (excludeToken && token === excludeToken) continue
      if (op.worktreeId === worktreeId) return true
    }
    return false
  }

  /** Includes external delivery writes and internal lifecycle operations. */
  isArchiveScopeBusy(scope: WorkspaceArchiveScope): boolean {
    if (scope.kind === 'session') {
      return this.isSessionWorkspaceBusy(scope.sessionId)
    }
    for (const sessionId of this.switchingSessions) {
      if (this.options.sessions.find(sessionId)?.projectId === scope.projectId) return true
    }
    for (const worktreeId of this.activeWorktreeOps) {
      if (this.options.worktrees.findById(worktreeId)?.projectId === scope.projectId) return true
    }
    const project = this.options.projects.find(scope.projectId)
    const projectCanonical = project ? canonicalizePathSync(project.directoryPath) : undefined
    for (const op of this.activeExternalOps.values()) {
      if (op.projectId === scope.projectId) return true
      if (projectCanonical && op.roots.some((root) => pathsOverlap(root, projectCanonical))) {
        return true
      }
    }
    return false
  }

  /** Lists Session IDs currently executing worktree lifecycle or delivery mutations. */
  busySessionIds(): string[] {
    const ids = new Set<string>(this.switchingSessions)
    for (const worktreeId of this.activeWorktreeOps) {
      const owner = this.options.worktrees.findActiveOwnerSession(worktreeId)
      if (owner) ids.add(owner.sessionId)
    }
    for (const op of this.activeExternalOps.values()) {
      ids.add(op.rootSessionId)
    }
    return [...ids]
  }

  bindingRoot(sessionId: string) {
    const session = this.options.sessions.find(sessionId)
    if (!session || session.status === 'archived')
      throw new SessionWorktreeError('VALIDATION', 'This Session is no longer available.')
    if (session.parentSessionId)
      throw new SessionWorktreeError(
        'CONFLICT',
        'Side chats inherit their parent Session’s workspace.',
      )
    const project = this.options.projects.find(session.projectId)
    if (!project || project.archivedAt || project.kind !== 'git')
      throw new SessionWorktreeError('VALIDATION', 'Isolated worktrees require a Git Project.')
    const previous = this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
    return { session, project, previous }
  }

  beginBinding(
    { sessionId, target, dirtyTransferMode, expectedMainHeadOid }: SessionWorktreeBindInput,
    options: WorktreeBindingOptions,
    exitSource?: ExitSource,
  ) {
    const { session, project, previous } = this.bindingRoot(sessionId)
    if (target.mode === 'main' && target.discardChanges && !target.inspectionFingerprint)
      throw new SessionWorktreeError('CONFLICT', 'Inspect the worktree before discarding changes.')
    const reuseId = target.mode === 'reuse' ? target.worktreeId : undefined
    if (reuseId && this.isWorktreeBusy(reuseId))
      throw new SessionWorktreeError('WORKSPACE_BUSY', 'The workspace is busy.')
    if (exitSource && previous)
      this.assertExitIdle(previous.id, previous.canonicalPath, exitSource.topLevel)
    const scope = this.transitionScope(sessionId, options.queued)
    if (scope.availability === 'blocked_active_work')
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'Wait for all Session and side chat work to settle.',
      )
    const exit = scope.availability === 'exit_to_main'
    if (
      target.mode === 'main' &&
      ((target.expectedWorktreeId !== undefined && target.expectedWorktreeId !== previous?.id) ||
        (target.expectedWorkspaceGeneration !== undefined &&
          target.expectedWorkspaceGeneration !== scope.generation) ||
        (target.discardChanges && target.exitAction !== 'remove') ||
        (!exit && (target.exitAction === 'remove' || target.inspectionFingerprint)))
    )
      throw new SessionWorktreeError(
        'CONFLICT',
        'The requested worktree exit no longer matches this Session.',
      )
    const promote = scope.availability === 'promote_from_main'
    if (
      (!promote && !exit && scope.availability !== 'empty_switch') ||
      (exit &&
        (target.mode !== 'main' ||
          !target.exitAction ||
          !exitSource ||
          previous?.id !== exitSource.record.id ||
          scope.generation !== exitSource.generation)) ||
      (promote && target.mode === 'main') ||
      (options.promotionSource === 'agent' && !promote && !exit) ||
      (!promote && dirtyTransferMode === 'copy') ||
      (expectedMainHeadOid && (previous || target.mode === 'main'))
    )
      throw new SessionWorktreeError(
        'CONFLICT',
        'This Session cannot switch to the requested workspace.',
      )
    if (promote || exit) {
      const worktree =
        exitSource?.record ?? (reuseId ? this.options.worktrees.findById(reuseId) : undefined)
      const roots = [
        project.directoryPath,
        worktree?.canonicalPath,
        exitSource?.topLevel ?? worktree?.checkoutTopLevel ?? undefined,
      ]
      if (roots.some((root) => root && this.hasActiveOperationOverlappingRoot(root)))
        throw new SessionWorktreeError('WORKSPACE_BUSY', 'The workspace is busy.')
      assertSwitchRootsIdle(this.options, project.id, ...roots)
    }
    const release =
      exit && exitSource
        ? this.beginLifecycle(
            sessionId,
            exitSource.record.id,
            exitSource.topLevel,
            scope.family,
            project.directoryPath,
          )
        : this.beginLifecycle(sessionId, reuseId, undefined, scope.family)
    return { session, project, previous, scope, promote, release }
  }

  assertExitIdle(worktreeId: string, path: string, topLevel: string) {
    const busy = this.options.hasActiveWorkInWorktree
    if (busy?.(worktreeId, path) || (topLevel !== path && busy?.(worktreeId, topLevel)))
      throw new SessionWorktreeError(
        'WORKSPACE_BUSY',
        'Close open terminals in this worktree before switching back to Main.',
      )
  }

  assertFamilyIdle(family: readonly string[]) {
    for (const id of family) {
      this.options.assertSessionIdleForWorkspaceSwitch?.(id)
      if (this.options.workspaceChanges?.hasSessionWork(id))
        throw new SessionWorktreeError(
          'WORKSPACE_BUSY',
          'Wait for workspace recording or restore to finish.',
        )
    }
  }

  transitionScope(sessionId: string, queued?: WorktreeBindingOptions['queued']) {
    const scope = this.options.worktrees.transitionScope(sessionId, queued)
    if (
      scope.availability === 'empty_switch' ||
      scope.availability === 'promote_from_main' ||
      scope.availability === 'exit_to_main'
    ) {
      if (
        this.isSessionWorkspaceBusy(sessionId) ||
        scope.family.some((id) => this.switchingSessions.has(id))
      )
        scope.availability = 'blocked_active_work'
      try {
        this.assertFamilyIdle(scope.family)
      } catch {
        scope.availability = 'blocked_active_work'
      }
    }
    return scope
  }

  async publishSwitch(
    family: readonly string[],
    previous: string | undefined,
    action: SessionControlActionSummary | undefined,
  ) {
    const root = family[0]!
    // Completion is durable. A failed projection must not roll it back or suppress other notifications.
    if (action) {
      try {
        await this.options.onWorkspacePromoted?.(family)
      } catch {
        /* resync from SQLite */
      }
    }
    try {
      this.options.onSessionWorkspaceSwitched?.(root, previous)
    } catch {
      /* resync from SQLite */
    }
    try {
      if (action) this.options.onWorktreeStatusChanged?.(root, action)
      else this.options.onWorktreeStatusChanged?.(root)
    } catch {
      /* resync from SQLite */
    }
  }

  private notify(roots: readonly string[]) {
    for (const root of roots) {
      try {
        this.onMutationChanged?.(root)
      } catch {
        /* Never strand a reservation on a failed wake. */
      }
    }
  }
  // Keep the source and destination stable across detach, removal and DB changes.
  beginLifecycle(
    sessionId?: string,
    worktreeId?: string,
    extraRoot?: string,
    family: readonly string[] = sessionId ? [sessionId] : [],
    destinationRoot?: string,
  ) {
    const session = sessionId ? this.options.sessions.find(sessionId) : undefined
    const source = sessionId
      ? this.options.worktrees.findForSession(sessionId, { includeRemoved: true })
      : undefined
    const target = worktreeId ? this.options.worktrees.findById(worktreeId) : undefined
    const main = session ? this.options.projects.find(session.projectId)?.directoryPath : undefined
    const roots = [
      ...new Set(
        [source?.canonicalPath ?? main, target?.canonicalPath ?? main, extraRoot, destinationRoot]
          .filter((root): root is string => !!root)
          .map(canonicalizePathSync),
      ),
    ]
    for (const id of family) this.switchingSessions.add(id)
    if (worktreeId) this.activeWorktreeOps.add(worktreeId)
    this.lifecycleRoots.add(roots)
    this.notify(roots)
    return () => {
      if (!this.lifecycleRoots.delete(roots)) return
      for (const id of family) this.switchingSessions.delete(id)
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
