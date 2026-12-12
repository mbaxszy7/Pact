import { CancellableSemaphore, type GitOperationPriority } from './workspace-git'

const MAX_LOCK_WAITERS_PER_CHECKOUT = 16
const MAX_LOCK_WAITERS_PER_SHARED_GIT_DIR = 32

/**
 * Shared two-tier Git lock hierarchy owned by the Utility process and shared between
 * `WorkspaceChanges` and `SessionWorktreeManager`:
 *
 *   checkoutSemaphores (per canonical checkout root)
 *     -> sharedGitCommonDirSemaphores (per canonical `gitCommonDir`, leaf lock)
 *       -> gitChildSemaphore (global 5-child Git process budget)
 *
 * INVARIANT: Callers MUST NEVER acquire `withCheckoutLock` while holding `withSharedGitCommonDirLock`.
 */
export class GitLockPool {
  private readonly checkoutSemaphores = new Map<string, CancellableSemaphore>()
  private readonly sharedGitCommonDirSemaphores = new Map<string, CancellableSemaphore>()

  constructor(private readonly createBusyError: (message: string) => Error) {}

  async withCheckoutLock<T>(
    canonicalRoot: string,
    task: () => Promise<T>,
    signal: AbortSignal,
    priority: GitOperationPriority = 'interactive',
  ): Promise<T> {
    let semaphore = this.checkoutSemaphores.get(canonicalRoot)
    if (!semaphore) {
      semaphore = new CancellableSemaphore(
        1,
        MAX_LOCK_WAITERS_PER_CHECKOUT,
        () =>
          this.createBusyError(
            'Too many workspace operations are already queued for this checkout.',
          ),
        () =>
          this.createBusyError(
            'Workspace operation was cancelled while waiting for the checkout lock.',
          ),
      )
      this.checkoutSemaphores.set(canonicalRoot, semaphore)
    }
    try {
      return await semaphore.run(signal, task, priority)
    } finally {
      if (semaphore.isIdle() && this.checkoutSemaphores.get(canonicalRoot) === semaphore) {
        this.checkoutSemaphores.delete(canonicalRoot)
      }
    }
  }

  /**
   * Leaf lock serializing shared Git common-dir metadata & ref mutations (`refs/pact/checkpoints/*`,
   * `packed-refs.lock`, `git worktree add/remove/prune/repair`) across a repository and all linked worktrees.
   */
  async withSharedGitCommonDirLock<T>(
    gitCommonDir: string,
    task: () => Promise<T>,
    signal: AbortSignal,
    priority: GitOperationPriority = 'interactive',
  ): Promise<T> {
    let semaphore = this.sharedGitCommonDirSemaphores.get(gitCommonDir)
    if (!semaphore) {
      semaphore = new CancellableSemaphore(
        1,
        MAX_LOCK_WAITERS_PER_SHARED_GIT_DIR,
        () =>
          this.createBusyError(
            'Too many Git ref operations are already queued for this repository.',
          ),
        () =>
          this.createBusyError(
            'Git ref operation was cancelled while waiting for the repository lock.',
          ),
      )
      this.sharedGitCommonDirSemaphores.set(gitCommonDir, semaphore)
    }
    try {
      return await semaphore.run(signal, task, priority)
    } finally {
      if (semaphore.isIdle() && this.sharedGitCommonDirSemaphores.get(gitCommonDir) === semaphore) {
        this.sharedGitCommonDirSemaphores.delete(gitCommonDir)
      }
    }
  }

  async drainAll(): Promise<void> {
    await Promise.all([
      ...[...this.checkoutSemaphores.values()].map((semaphore) => semaphore.drain()),
      ...[...this.sharedGitCommonDirSemaphores.values()].map((semaphore) => semaphore.drain()),
    ])
  }
}
