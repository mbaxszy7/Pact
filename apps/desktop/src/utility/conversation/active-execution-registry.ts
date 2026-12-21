import type { AgentRun } from '@pact/contracts'

import { decideAdmission, resolveTargetExecution } from '@pact/agent-runtime'

import type { ActiveExecution } from './conversation-types'

// A cold clarification is never the persistent foreground input owner.
export class ActiveExecutionRegistry {
  private readonly byRunId = new Map<string, ActiveExecution>()

  get size(): number {
    return this.byRunId.size
  }

  values(): IterableIterator<ActiveExecution> {
    return this.byRunId.values()
  }

  hasAnyExecution(sessionId: string): boolean {
    for (const execution of this.byRunId.values()) {
      if (execution.run.sessionId === sessionId) return true
    }
    return false
  }

  getActiveLead(sessionId: string): ActiveExecution | undefined {
    return resolveTargetExecution(this.forSession(sessionId))
  }

  foregroundForSession(sessionId: string) {
    return this.getActiveLead(sessionId) ?? this.firstForSession(sessionId)
  }

  firstForSession(sessionId: string): ActiveExecution | undefined {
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

  hasConflictForRun(run: AgentRun): boolean {
    return (
      this.byRunId.has(run.id) ||
      decideAdmission(
        this.forSession(run.sessionId).map((entry) => entry.run),
        run,
      ) === 'busy'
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
