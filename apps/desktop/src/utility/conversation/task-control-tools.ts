import { createRunStopAbortReason, type RunTaskControlPort } from '@pact/agent-runtime'
import {
  readTaskResultInputSchema,
  readTaskResultOutputSchema,
  cancelTaskInputSchema,
  listActiveTasksInputSchema,
  LEAD_ROLE_ID,
  type AgentRun,
  type ConversationPatch,
} from '@pact/contracts'

import type { ConversationRuntimeCore } from './conversation-runtime-core'
import type { ActiveExecution } from './conversation-types'

export { isStopFailure } from '@pact/contracts'

export function buildTaskControl(
  core: ConversationRuntimeCore,
  run: AgentRun,
  current: () => boolean,
): RunTaskControlPort | undefined {
  if (
    (run.runPurpose !== undefined && run.runPurpose !== 'ordinary') ||
    run.roleId !== LEAD_ROLE_ID ||
    run.delegationId ||
    run.rolePersistence !== 'persistent' ||
    run.collaboration ||
    run.forkSourceRunId ||
    core.sessions.find(run.sessionId)?.parentSessionId ||
    core.conversations.hasDelegationsForResumeLeadRun(run.id)
  )
    return undefined
  const observed = new Map<string, { version: string; changed: boolean }>()
  const check = (signal?: AbortSignal) => {
    if (
      signal?.aborted ||
      core.disposed ||
      !current() ||
      core.activeExecutions.getActiveLead(run.sessionId)?.run.id !== run.id
    )
      throw Error('The Lead turn has ended.')
  }
  return {
    async readTaskResult(raw, signal) {
      check(signal)
      const { taskId } = readTaskResultInputSchema.parse(raw)
      const read = () => core.conversations.tasks.result(run.id, run.sessionId, taskId)
      const row = read()
      if (!row) return { ok: false, code: 'not_found_or_forbidden' }
      if (!row.resultRevision) return { ok: false, code: 'not_ready', status: 'not_ready' }
      const cwd = core.writes.location(run.sessionId)?.cwd
      if (!cwd) throw Error('Workspace unavailable')
      const { data } = await core.freshness.inspect(
        run,
        cwd,
        [{ delegationId: taskId, index: 0 }],
        signal,
      )
      check(signal)
      const latest = read()
      if (latest?.status !== row.status || latest.resultRevision !== row.resultRevision)
        return { ok: false, code: 'not_ready', status: 'not_ready' }
      let excerpt = '',
        bytes = 2
      for (const char of row.excerpt) {
        bytes += Buffer.byteLength(JSON.stringify(char)) - 2
        if (bytes > 4096) break
        excerpt += char
      }
      return readTaskResultOutputSchema.parse({
        ...row,
        ok: true,
        excerpt,
        truncated: row.truncated || excerpt.length !== row.excerpt.length,
        freshness: data,
      })
    },
    listActiveTasks(raw, signal) {
      check(signal)
      const { cursor } = listActiveTasksInputSchema.parse(raw)
      const result = core.conversations.tasks.list(run.id, run.sessionId, cursor)
      // Keep earlier pages and never forget version drift on refresh.
      for (const { taskId, executionVersion } of result.tasks) {
        const prior = observed.get(taskId)
        if (!prior && observed.size >= 2048) throw Error('Turn task observation budget exhausted.')
        observed.set(taskId, {
          version: executionVersion,
          changed: !!prior && (prior.changed || prior.version !== executionVersion),
        })
      }
      return result
    },
    cancelTask(raw, { nativeCallId, signal }) {
      check(signal)
      const input = cancelTaskInputSchema.parse(raw)
      const listed = observed.get(input.taskId)
      const decision = core.conversations.tasks.cancel(
        run.id,
        run.sessionId,
        nativeCallId,
        input,
        listed?.changed && !input.executionVersion ? undefined : listed?.version,
        (id) => core.activeExecutions.getByRunId(id)?.run.delegationId === input.taskId,
      )
      if (decision.cancelledId) {
        core.delegations.abortCancelledPreparation(run.sessionId, decision.cancelledId)
        const target = decision.runId && core.activeExecutions.getByRunId(decision.runId)
        if (target && target.run.delegationId === decision.cancelledId)
          core.recovery.stopSpecialist(target, true, true)
        core.publish(
          core.conversations.metadataPatch(run.sessionId, {
            fanoutBatchId: decision.fanoutBatchId,
          }),
        )
        core.collaboration.schedulePendingRoutedContinuations()
      }
      return decision.result
    },
  }
}

// Role-save cancellation has already committed the delegation decision.
// The same Run still needs its output frozen and a durable terminal state.
export function stopSpecialist(
  core: ConversationRuntimeCore,
  target: ActiveExecution,
  alreadyCancelled: boolean,
  byLead = false,
): ConversationPatch {
  const beforeStop = core.conversations.findRun(target.run.id)
  const alreadyCompleted =
    !beforeStop ||
    beforeStop.status === 'completed' ||
    beforeStop.status === 'failed' ||
    beforeStop.status === 'interrupted' ||
    (beforeStop.dispatchPhase === 'ended' && beforeStop.nativeOutcome === 'completed')
  if (alreadyCompleted) {
    const patch = core.conversations.metadataPatch(target.run.sessionId)
    return patch
  }
  let streamSaved = true
  try {
    streamSaved = target.lastArchiver
      ? target.lastArchiver.freezeForeground()
      : (target.streamBuffer?.dispose() ?? true)
  } finally {
    target.streamBuffer = undefined
    target.stopRequested = true
    target.abortController.abort(createRunStopAbortReason(byLead ? 'lead_cancelled' : 'user_stop'))
  }
  if (!alreadyCancelled)
    core.delegations.cancelDelegationsForStop(target.run.sessionId, {
      scope: 'specialist',
      runId: target.run.id,
    })
  const current = core.conversations.findRun(target.run.id)
  if (current && ['starting', 'running', 'recovering'].includes(current.status)) {
    const outputFailure = target.lastArchiver?.outputFailure
    const patch = !streamSaved
      ? core.conversations.failRun(
          current.id,
          outputFailure?.kind ?? 'protocol_error',
          outputFailure?.message ??
            'The specialist stopped, but its latest output could not be saved.',
          true,
          { userStopped: !byLead },
        )
      : core.conversations.failRun(
          current.id,
          byLead ? 'lead_cancelled' : 'user_stopped',
          byLead ? 'Cancelled by Lead.' : 'Stopped by the user.',
          true,
        )
    core.publish(patch)
    return patch
  }
  const patch = core.conversations.metadataPatch(target.run.sessionId)
  core.publish(patch)
  return patch
}
