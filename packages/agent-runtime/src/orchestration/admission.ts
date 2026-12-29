import {
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
} from '@pact/contracts/execution-limits'
import {
  synthesisParticipant,
  type ExecutionActor,
  isOrdinaryLeadActor,
  isIncrementalTriage,
  isCoordinatingLead,
  isWorkspaceWriter,
  isDelegatedReader,
} from '@pact/contracts/orchestration'
import {
  canJoinFanout,
  fanoutParticipant,
  LEAD_ROLE_ID,
  MAX_DELEGATED_READ_ONLY_CONCURRENCY,
} from '@pact/contracts/roles'

export type OperationClass = 'foreground' | 'background'
type Actor = ExecutionActor
export function decideAdmission(active: readonly Actor[], next: Actor): 'start' | 'busy' {
  if (!active.length) return 'start'
  const synthesis =
    next.runPurpose === 'delegation_synthesis'
      ? next
      : active.find((actor) => actor.runPurpose === 'delegation_synthesis')
  if (synthesis) {
    const { sessionId, synthesisFanoutBatchId: batchId } = synthesis
    if (!sessionId || !batchId || active.length > MAX_DELEGATED_READ_ONLY_CONCURRENCY) return 'busy'
    let leads = 0
    for (const actor of [...active, next]) {
      const kind = synthesisParticipant(actor, sessionId, batchId)
      if (!kind) return 'busy'
      if (kind === 'synthesis') leads++
    }
    return leads === 1 ? 'start' : 'busy'
  }
  if (
    isCoordinatingLead(next) &&
    active.filter(isWorkspaceWriter).length === 1 &&
    active.every((a) => isDelegatedReader(a) || isWorkspaceWriter(a))
  )
    return 'start'
  if (isWorkspaceWriter(next) && next.delegationId && active.every(isDelegatedReader))
    return 'start'
  if (isOrdinaryLeadActor(next)) return active.every(isDelegatedReader) ? 'start' : 'busy'
  const others = isDelegatedReader(next)
    ? active.filter((a) => !isOrdinaryLeadActor(a) && !isWorkspaceWriter(a))
    : active
  return canJoinFanout(others.map(fanoutParticipant), fanoutParticipant(next)) ? 'start' : 'busy'
}

export function resolveInteractiveLeadState(active: readonly Actor[]) {
  return {
    leadBusy: active.some(isInteractiveLead),
    workersActive: active.some(isDelegatedReader),
    onlyDelegatedReaders: active.length > 0 && active.every(isDelegatedReader),
  }
}

export function resolveTargetExecution<T extends { run: Actor & { id: string } }>(
  active: readonly T[],
  runId?: string,
): T | undefined {
  return runId
    ? active.find((entry) => entry.run.id === runId)
    : active.find((entry) => isInteractiveLead(entry.run))
}

export const MAX_SESSION_OPERATIONS = 8
export function availableOperationSlots(
  kind: OperationClass,
  total: number,
  background: number,
  session?: { total: number; leadActive: boolean },
): number {
  const reserve = kind === 'background' && !session?.leadActive ? 1 : 0
  const room = Math.min(
    MAX_AGENT_OPERATIONS - total,
    session ? MAX_SESSION_OPERATIONS - session.total - reserve : Infinity,
  )
  return Math.max(
    0,
    kind === 'foreground' ? room : Math.min(room, MAX_BACKGROUND_READ_ONLY_OPERATIONS - background),
  )
}

export function isInteractiveLead(actor: Actor): boolean {
  return (
    !isIncrementalTriage(actor) &&
    (actor.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    !actor.delegationId &&
    actor.rolePersistence !== 'ephemeral_cold'
  )
}

// Shared with SQLite claim validation, which cannot depend on the runtime package.
export { physicalState, workspaceEffect, protectsWorkspace } from '@pact/contracts/orchestration'
