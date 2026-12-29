import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import { isStopFailure } from '@pact/contracts'
import {
  LEAD_ROLE_ID,
  type AgentRun,
  type ConversationPatch,
  type RunFailureKind,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { refreshNativeSessionMetadata } from '../native-presence-metadata.js'
import {
  agentEventJournal,
  agentRunActivities,
  agentRuns,
  conversationMessages,
  nativeAgentContexts,
  nativeRebuildOperations,
  roleDelegations,
  sessions,
} from '../schema/index.js'
import { syncMessageSearchDocTx } from '../search-index-mutations.js'
import { supersedePendingLeadHandoffProposalsTx } from '../session-control-queries.js'
import { allocateSessionMessageSequence } from '../side-chat-persistence.js'
import { confirmedNativeInitialization, recordOutputFailure } from './native-control-queries.js'
import { recoverUnsentOrdinaryClaimReadyDeliveries } from './result-delivery.js'
import { inlineMessage, materializeRun } from './stream-chunks.js'
import { activeRunStatuses, RunOperationConflictError } from './types.js'

export function hasOutputUnavailable(repo: ConversationRepositoryHost, runId: string): boolean {
  return Boolean(
    repo.database
      .select({ sequence: agentEventJournal.sequence })
      .from(agentEventJournal)
      .where(
        and(
          eq(agentEventJournal.runId, runId),
          eq(agentEventJournal.eventType, 'pact.output_unavailable'),
        ),
      )
      .limit(1)
      .get(),
  )
}

export function hasCommittedUserStop(repo: ConversationRepositoryHost, runId: string): boolean {
  return hasCommittedStop(repo, runId, true)
}
export function hasCommittedStop(
  repo: ConversationRepositoryHost,
  runId: string,
  userOnly = false,
): boolean {
  const recorded = repo.database.get(sql`SELECT 1 FROM agent_event_journal
    WHERE run_id=${runId} AND event_type IN ('run.interrupted','delegation.lead_stop_committed') AND (
      (event_type='run.interrupted' AND (json_extract(payload,'$.userStopped')=1 OR json_extract(payload,'$.failureKind')='user_stopped'))
      OR (${userOnly ? 0 : 1}=1 AND (event_type='delegation.lead_stop_committed' OR json_extract(payload,'$.failureKind')='lead_cancelled'))
    ) LIMIT 1`)
  if (recorded) return true
  const run = repo.findRun(runId)
  return (
    run?.status === 'interrupted' &&
    (userOnly ? run.failureKind === 'user_stopped' : isStopFailure(run.failureKind))
  )
}

export function settleKnownNativeEnding(
  repo: ConversationRepositoryHost,
  runId: string,
  failure?: { kind: RunFailureKind; message: string },
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run || run.dispatchPhase !== 'ended')
    throw new RunOperationConflictError('The native ending has no evidence.')
  const userStopped = hasCommittedStop(repo, runId)
  const outputFailure =
    failure && failure.kind !== 'user_stopped' && failure.kind !== 'lead_cancelled'
      ? failure
      : undefined
  if (outputFailure) recordOutputFailure(repo, runId, outputFailure)
  const hasFail = Boolean(outputFailure) || hasOutputUnavailable(repo, runId)
  const isColdRun = run.rolePersistence === 'ephemeral_cold'
  const runRoleId = run.roleId ?? LEAD_ROLE_ID
  const currentContext = isColdRun
    ? undefined
    : repo.nativeContext(run.sessionId, run.agentId, runRoleId)
  const bindingHealthy =
    !currentContext ||
    (currentContext.bindingGeneration === (run.bindingGeneration ?? 1) &&
      currentContext.state !== 'missing' &&
      currentContext.recoveryFailureKind !== 'native_session_occupied' &&
      currentContext.recoveryAction !== 'rebuild')
  const nativeFailedAfterStop = userStopped && run.nativeOutcome === 'failed'
  const cleanUserStopped =
    userStopped &&
    (run.failureKind === 'user_stopped' || run.failureKind === 'lead_cancelled') &&
    !hasFail &&
    bindingHealthy &&
    (run.nativeOutcome === 'interrupted' || run.nativeOutcome === 'completed') &&
    (!run.nativeEffectsState ||
      run.nativeEffectsState === 'settled' ||
      run.nativeEffectsState === 'not_dispatched')
  const complete = repo.hasCompleteResponse(runId)
  // Keep crash-interrupted cold runs with confirmed native completion but no recovered output yet
  // in `status = 'interrupted'` so `agent_runs_cold_output_recovery_idx` rediscovers them later.
  const coldMissingOutput =
    isColdRun &&
    run.status === 'interrupted' &&
    run.nativeOutcome === 'completed' &&
    !userStopped &&
    !complete &&
    !repo.hasCompleteBackgroundReport(runId) &&
    !repo.workflowPlanSettled(runId) &&
    !hasFail
  const status: AgentRun['status'] =
    userStopped && !nativeFailedAfterStop
      ? 'interrupted'
      : run.status === 'failed' && !complete
        ? 'failed'
        : coldMissingOutput
          ? 'interrupted'
          : (run.nativeOutcome ?? 'interrupted')
  const ok = !userStopped && status === 'completed' && complete
  let supersededHandoffRunIds: string[] = []
  repo.nativeMetadataTransaction(run.sessionId, () => {
    materializeRun(repo.database, runId)
    repo.database
      .update(agentRuns)
      .set({
        status,
        failureKind: ok
          ? null
          : nativeFailedAfterStop
            ? (outputFailure?.kind ?? 'agent_process_crash')
            : (outputFailure?.kind ?? run.failureKind ?? null),
        failureMessage: !run.nativeOutcome
          ? 'The Turn ended, but its outcome was not recorded.'
          : ok
            ? null
            : nativeFailedAfterStop
              ? (outputFailure?.message ?? 'The native Turn failed before Stop settled.')
              : (outputFailure?.message ?? run.failureMessage ?? null),
      })
      .where(eq(agentRuns.id, runId))
      .run()
    if (status !== 'completed') {
      const updated = repo.database
        .update(agentRuns)
        .set({ leadHandoffState: 'superseded', updatedAt: new Date().toISOString() })
        .where(and(eq(agentRuns.id, runId), eq(agentRuns.leadHandoffState, 'pending')))
        .returning({ id: agentRuns.id })
        .all()
      supersededHandoffRunIds = updated.map((row) => row.id)
    }
    if (cleanUserStopped)
      repo.database
        .update(agentRunActivities)
        .set({ status: 'interrupted', updatedAt: new Date().toISOString() })
        .where(and(eq(agentRunActivities.runId, runId), eq(agentRunActivities.status, 'running')))
        .run()
    if (!isColdRun && repo.ownsNativeControl(runId) && (!userStopped || cleanUserStopped))
      repo.database
        .update(nativeAgentContexts)
        .set({
          ...(cleanUserStopped ? { state: 'active' as const } : {}),
          continuationState: 'ready',
          recoveryReason: null,
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, run.sessionId),
            eq(nativeAgentContexts.roleId, runRoleId),
            eq(nativeAgentContexts.bindingGeneration, run.bindingGeneration ?? 1),
          ),
        )
        .run()
  })
  repo.finishCollaboration(
    runId,
    (status === 'completed' || coldMissingOutput) && (complete || !hasFail),
    outputFailure?.message ?? run.failureMessage,
  )
  const settledRun = repo.findRun(runId)!
  const supersededHandoffRuns = supersededHandoffRunIds
    .filter((id) => id !== settledRun.id)
    .map((id) => repo.findRun(id))
    .filter((entry): entry is AgentRun => Boolean(entry))
  const settledRuns = [settledRun, ...supersededHandoffRuns]
  return cleanUserStopped
    ? repo.createPatch(run.sessionId, {
        runs: settledRuns,
        activityStates: [{ runId, status: 'interrupted' }],
      })
    : supersededHandoffRuns.length > 0
      ? repo.createPatch(run.sessionId, { runs: settledRuns })
      : repo.runPatch(runId)
}

/**
 * Atomically settles a pre-dispatch (`not_sent`/`rejected`) context after clean Stop or withheld input:
 * discards an unmaterialized 0-turn fresh binding so the next Send starts cleanly without hitting
 * `context_resume_failed`, or restores a genuinely established binding back to `ready`.
 */
export function restorePreDispatchContext(
  repo: ConversationRepositoryHost,
  runId: string,
): ConversationPatch | undefined {
  const run = repo.findRun(runId)
  if (
    !run ||
    run.rolePersistence === 'ephemeral_cold' ||
    run.nativeTurnId ||
    run.nativeOutcome ||
    !['not_sent', 'rejected'].includes(run.dispatchPhase ?? '')
  ) {
    return undefined
  }
  const runRoleId = run.roleId ?? LEAD_ROLE_ID
  const generation = run.bindingGeneration ?? 1
  let mutated = false
  repo.nativeMetadataTransaction(run.sessionId, (transaction) => {
    const current = transaction
      .select()
      .from(nativeAgentContexts)
      .where(
        and(
          eq(nativeAgentContexts.sessionId, run.sessionId),
          eq(nativeAgentContexts.roleId, runRoleId),
        ),
      )
      .get()
    if (!current || current.bindingGeneration !== generation) {
      return
    }
    const recoverableWithheldContext =
      current.lastRunId === run.id &&
      isStopFailure(run.failureKind) &&
      (current.state === 'active' || current.state === 'interrupted') &&
      (!current.recoveryFailureKind || isStopFailure(current.recoveryFailureKind)) &&
      (!current.recoveryAction ||
        current.recoveryAction === 'none' ||
        current.recoveryAction === 'retry')
    if (
      !recoverableWithheldContext &&
      (current.state !== 'active' ||
        current.recoveryFailureKind ||
        (current.recoveryAction && current.recoveryAction !== 'none'))
    ) {
      return
    }
    const dispatchedInGeneration = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, run.sessionId),
          eq(agentRuns.roleId, runRoleId),
          eq(agentRuns.rolePersistence, 'persistent'),
          eq(agentRuns.bindingGeneration, generation),
          or(
            sql`${agentRuns.dispatchPhase} NOT IN ('not_sent', 'rejected')`,
            isNotNull(agentRuns.nativeTurnId),
          ),
        ),
      )
      .limit(1)
      .get()
    const unmaterializedFreshContext =
      current.lastRunId === run.id &&
      current.rebuiltThroughSequence === null &&
      current.forkThroughSequence === null &&
      !confirmedNativeInitialization(repo, run.sessionId, run.agentId, runRoleId) &&
      !dispatchedInGeneration
    if (unmaterializedFreshContext) {
      if (generation === 1) {
        transaction
          .delete(nativeAgentContexts)
          .where(
            and(
              eq(nativeAgentContexts.sessionId, run.sessionId),
              eq(nativeAgentContexts.roleId, runRoleId),
              eq(nativeAgentContexts.bindingGeneration, generation),
            ),
          )
          .run()
      } else {
        transaction
          .update(nativeAgentContexts)
          .set({
            nativeSessionId: null,
            state: 'superseded',
            continuationState: 'ready',
            lastRunId: null,
            executorId: null,
            recoveryReason: null,
            recoveryFailureKind: null,
            recoveryFailureMessage: null,
            recoveryAction: null,
            deliveredInstructionsSha256: null,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(nativeAgentContexts.sessionId, run.sessionId),
              eq(nativeAgentContexts.roleId, runRoleId),
              eq(nativeAgentContexts.bindingGeneration, generation),
            ),
          )
          .run()
      }
      mutated = true
    } else if (
      current.continuationState === 'responding' ||
      current.continuationState === 'waiting_user' ||
      (recoverableWithheldContext &&
        (current.continuationState !== 'ready' ||
          current.state !== 'active' ||
          current.recoveryFailureKind !== null ||
          current.recoveryAction !== null))
    ) {
      transaction
        .update(nativeAgentContexts)
        .set({
          state: 'active',
          continuationState: 'ready',
          recoveryReason: null,
          recoveryFailureKind: null,
          recoveryFailureMessage: null,
          recoveryAction: null,
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, run.sessionId),
            eq(nativeAgentContexts.roleId, runRoleId),
            eq(nativeAgentContexts.bindingGeneration, generation),
          ),
        )
        .run()
      mutated = true
    }
  })
  return mutated ? repo.createPatch(run.sessionId, { runs: [repo.findRun(runId)!] }) : undefined
}

export function recoverInterruptedRuns(repo: ConversationRepositoryHost): string[] {
  // T1 capture is process-local. A crash cannot turn an abandoned capture into approval.
  repo.database.run(
    sql`UPDATE workspace_review_evidence SET completion='null' WHERE formal=1 AND completion IS NULL AND verified=0`,
  )
  const recovered = new Set<string>()
  while (true) {
    const page = repo.database.all<{ sessionId: string }>(sql`WITH pending(session_id) AS (
        SELECT session_id FROM agent_runs WHERE status IN ('starting', 'running', 'recovering') AND control_disposition <> 'abandoned' AND fork_source_run_id IS NULL
        UNION SELECT session_id FROM agent_runs WHERE native_effects_state IN ('pending', 'unknown') AND native_effects_state='pending' AND fork_source_run_id IS NULL
        UNION SELECT session_id FROM native_agent_contexts WHERE continuation_state IN ('responding','waiting_user','checking','rebuilding')
        UNION SELECT session_id FROM native_rebuild_operations WHERE native_work_state IN ('pending','unknown') AND native_work_state='pending'
        UNION SELECT session_id FROM native_rebuild_operations WHERE stage IN ('preparing','creating','seeding','unconfirmed') AND stage IN ('preparing','creating','seeding')
      ) SELECT session_id AS sessionId FROM pending ORDER BY session_id LIMIT 25`)
    if (!page.length) break
    const sessionIds = page.map((row) => row.sessionId)
    repo.database.transaction(() => {
      repo.database
        .update(nativeRebuildOperations)
        .set({ nativeWorkState: 'unknown' })
        .where(
          and(
            inArray(nativeRebuildOperations.sessionId, sessionIds),
            eq(nativeRebuildOperations.nativeWorkState, 'pending'),
          ),
        )
        .run()
      repo.database
        .update(agentRuns)
        .set({ nativeEffectsState: 'unknown', nativeEffectsReason: 'pact_restarted' })
        .where(
          and(
            inArray(agentRuns.sessionId, sessionIds),
            eq(agentRuns.nativeEffectsState, 'pending'),
            isNull(agentRuns.forkSourceRunId),
          ),
        )
        .run()
      repo.database
        .update(nativeRebuildOperations)
        .set({
          stage: 'unconfirmed',
          failureReason: 'Pact restarted before the Native rebuild was confirmed.',
        })
        .where(
          and(
            inArray(nativeRebuildOperations.sessionId, sessionIds),
            inArray(nativeRebuildOperations.stage, ['creating', 'seeding']),
          ),
        )
        .run()
      repo.database
        .update(nativeRebuildOperations)
        .set({
          stage: 'failed',
          failureReason: 'Pact restarted before Native creation was dispatched.',
        })
        .where(
          and(
            inArray(nativeRebuildOperations.sessionId, sessionIds),
            eq(nativeRebuildOperations.stage, 'preparing'),
          ),
        )
        .run()
      repo.database
        .update(nativeAgentContexts)
        .set({
          continuationState: 'recovery_required',
          recoveryReason: 'Pact restarted before the native state was confirmed.',
        })
        .where(
          and(
            inArray(nativeAgentContexts.sessionId, sessionIds),
            inArray(nativeAgentContexts.continuationState, [
              'responding',
              'waiting_user',
              'checking',
              'rebuilding',
            ]),
          ),
        )
        .run()
      const active = repo.database
        .select({
          id: agentRuns.id,
          nativeOutcome: agentRuns.nativeOutcome,
          dispatchPhase: agentRuns.dispatchPhase,
          sessionId: agentRuns.sessionId,
        })
        .from(agentRuns)
        .where(
          and(
            inArray(agentRuns.sessionId, sessionIds),
            inArray(agentRuns.status, [...activeRunStatuses]),
            ne(agentRuns.controlDisposition, 'abandoned'),
            isNull(agentRuns.forkSourceRunId),
          ),
        )
        .limit(25)
        .all()
      for (const run of active) {
        recovered.add(run.sessionId)
        if (run.nativeOutcome || run.dispatchPhase === 'ended') {
          repo.database
            .update(agentRuns)
            .set({ dispatchPhase: 'ended' })
            .where(eq(agentRuns.id, run.id))
            .run()
          repo.settleKnownNativeEnding(run.id)
        } else {
          repo.observationUnavailable(
            run.id,
            'Pact lost observation before the native Turn was confirmed.',
          )
        }
      }
      const now = new Date().toISOString()
      repo.database
        .update(roleDelegations)
        .set({
          approvalPromptJson: null,
          status: 'cancelled',
          declineCode: 'pact_restarted',
          resumeClaimedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            inArray(roleDelegations.sessionId, sessionIds),
            eq(roleDelegations.status, 'queued_on_turn'),
            sql`EXISTS (
              SELECT 1 FROM agent_runs r
              WHERE r.id = ${roleDelegations.parentRunId}
                AND (r.native_effects_state = 'unknown' OR r.status IN ('interrupted', 'failed'))
            )`,
          ),
        )
        .run()
      for (const sessionId of sessionIds) refreshNativeSessionMetadata(repo.database, sessionId)
    })
  }
  repo.database
    .update(conversationMessages)
    .set({ routePendingAgentId: null })
    .where(
      and(
        isNotNull(conversationMessages.routePendingAgentId),
        or(
          sql`NOT EXISTS (SELECT 1 FROM agent_runs AS first WHERE first.id=${conversationMessages.runId} AND first.status='completed' AND first.control_disposition<>'abandoned')`,
          sql`EXISTS (SELECT 1 FROM agent_runs AS second WHERE second.user_message_id=${conversationMessages.id} AND second.agent_id=${conversationMessages.routePendingAgentId})`,
        ),
      ),
    )
    .run()
  // Supersede any pending non-Lead handoff proposals across cold restarts.
  supersedePendingLeadHandoffProposalsTx(repo.database)
  recoverUnsentOrdinaryClaimReadyDeliveries(repo)
  return [...recovered]
}

export function recordSystemMessage(
  repo: ConversationRepositoryHost,
  sessionId: string,
  runId: string,
  content: string,
  eventType:
    | 'context_rebuilt'
    | 'worktree.promotion_failed'
    | 'worktree.continuation_unavailable' = 'context_rebuilt',
): ConversationPatch {
  const now = new Date().toISOString()
  const messageId = randomUUID()
  repo.database.transaction((transaction) => {
    const messageSequence = allocateSessionMessageSequence(transaction, sessionId)

    transaction
      .insert(conversationMessages)
      .values({
        id: messageId,
        sessionId,
        runId,
        role: 'system',
        ...inlineMessage(content),
        state: 'complete',
        sequence: messageSequence,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    syncMessageSearchDocTx(transaction, messageId)
    appendAgentEvent(transaction, {
      sessionId,
      runId,
      eventType,
      payload: JSON.stringify({ content }),
      createdAt: now,
    })
    transaction.update(sessions).set({ updatedAt: now }).where(eq(sessions.id, sessionId)).run()
  })
  return repo.createPatch(sessionId, {
    messages: [repo.messageChange(messageId, 'replace', content)],
  })
}
