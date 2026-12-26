import type { AgentRun, ExecutionActor } from '@pact/contracts'

import { decideAdmission, resolveTargetExecution } from '@pact/agent-runtime'

import type { ActiveExecution } from './conversation-types'

export function admissionActor(entry: {
  readonly run: ExecutionActor
  readonly synthesisFanoutBatchId?: string | undefined
  readonly isSideChat?: boolean | undefined
  readonly stopRequested?: boolean | undefined
  readonly abortController?: AbortController
}): ExecutionActor {
  return {
    ...entry.run,
    synthesisFanoutBatchId: entry.synthesisFanoutBatchId ?? entry.run.synthesisFanoutBatchId,
    isSideChat: entry.isSideChat || entry.run.isSideChat,
    stopRequested:
      entry.stopRequested || entry.abortController?.signal.aborted || entry.run.stopRequested,
  }
}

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

  hasConflictForRun(
    run: AgentRun,
    scope?: Pick<ActiveExecution, 'synthesisFanoutBatchId' | 'isSideChat'>,
    findRun?: (id: string) => AgentRun | undefined,
  ): boolean {
    if (this.byRunId.has(run.id)) return true
    const active = this.forSession(run.sessionId)
    const next = admissionActor({ run, ...scope })
    if (decideAdmission(active.map(admissionActor), next) === 'busy') return true
    if (
      !findRun ||
      !active.length ||
      !(
        run.runPurpose === 'delegation_synthesis' ||
        active.some((entry) => entry.run.runPurpose === 'delegation_synthesis')
      )
    )
      return false
    // An active execution can still hold its original "starting" Run after a durable transition.
    const incoming = findRun(run.id)
    if (incoming?.id !== run.id || incoming.runPurpose !== run.runPurpose) return true
    const live: ExecutionActor[] = []
    for (const entry of active) {
      const current = findRun(entry.run.id)
      if (current?.id !== entry.run.id || current.runPurpose !== entry.run.runPurpose) return true
      live.push(admissionActor({ ...entry, run: current }))
    }
    return decideAdmission(live, admissionActor({ run: incoming, ...scope })) === 'busy'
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
