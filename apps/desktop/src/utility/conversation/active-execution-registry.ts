import { MAX_DELEGATED_READ_ONLY_CONCURRENCY, type AgentRun } from '@pact/contracts'

import type { ActiveExecution } from './conversation-types'

/**
 * Multi-run execution registry keyed by `run.id`, supporting up to
 * `MAX_DELEGATED_READ_ONLY_CONCURRENCY` (6) concurrent read-only fan-out runs per session while
 * preserving strict 1:1 exclusivity for Lead and write runs and full compatibility with
 * session-scoped callers.
 */
export class ActiveExecutionRegistry {
  private readonly byRunId = new Map<string, ActiveExecution>()

  get size(): number {
    return this.byRunId.size
  }

  values(): IterableIterator<ActiveExecution> {
    return this.byRunId.values()
  }

  has(sessionId: string): boolean {
    for (const execution of this.byRunId.values()) {
      if (execution.run.sessionId === sessionId) return true
    }
    return false
  }

  /** Returns the primary/first active execution for `sessionId` (or `undefined`). */
  get(sessionId: string): ActiveExecution | undefined {
    for (const execution of this.byRunId.values()) {
      if (execution.run.sessionId === sessionId) return execution
    }
    return undefined
  }

  getByRunId(runId: string): ActiveExecution | undefined {
    return this.byRunId.get(runId)
  }

  forSession(sessionId: string): ActiveExecution[] {
    const out: ActiveExecution[] = []
    for (const execution of this.byRunId.values()) {
      if (execution.run.sessionId === sessionId) out.push(execution)
    }
    return out
  }

  /**
   * Returns true if starting `run` would violate per-session exclusivity or fan-out concurrency:
   * - Exclusive / write / non-fanout runs require 0 active runs in `run.sessionId`.
   * - Read-only fan-out runs allow up to `MAX_DELEGATED_READ_ONLY_CONCURRENCY` siblings sharing
   *   the exact same `fanoutBatchId` and `turnWriteAccess === 'read_only'`.
   */
  hasConflictForRun(
    run: Pick<AgentRun, 'id' | 'sessionId' | 'fanoutBatchId' | 'turnWriteAccess'>,
  ): boolean {
    if (this.byRunId.has(run.id)) return true
    const sessionRuns = this.forSession(run.sessionId)
    if (sessionRuns.length === 0) return false
    if (!run.fanoutBatchId || run.turnWriteAccess !== 'read_only') return true
    if (sessionRuns.length >= MAX_DELEGATED_READ_ONLY_CONCURRENCY) return true
    return sessionRuns.some(
      (existing) =>
        existing.run.fanoutBatchId !== run.fanoutBatchId ||
        existing.run.turnWriteAccess !== 'read_only',
    )
  }

  add(execution: ActiveExecution): void {
    this.byRunId.set(execution.run.id, execution)
  }

  deleteByRunId(runId: string): boolean {
    return this.byRunId.delete(runId)
  }

  clear(): void {
    this.byRunId.clear()
  }

  *[Symbol.iterator](): IterableIterator<[string, ActiveExecution]> {
    for (const execution of this.byRunId.values()) {
      yield [execution.run.sessionId, execution]
    }
  }
}
