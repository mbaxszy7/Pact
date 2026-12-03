import { and, desc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'

import {
  nativeInitializationWitnessSchema,
  nativeProbeResultSchema,
  type AgentRun,
  type ConversationPatch,
  type NativeAgentContext,
  type NativeContinuationState,
  type NativeProbeResult,
  type RunFailureKind,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { outputSnapshotMetadata } from '../conversation-output-snapshots.js'
import * as scheduling from '../conversation-scheduling.js'
import {
  nativeSessionIssueMetadata,
  refreshNativeSessionMetadata,
} from '../native-presence-metadata.js'
import {
  agentRuns,
  collaborationActionReceipts,
  conversationBodyInputs,
  conversationMessages,
  nativeAgentContexts,
  nativeForkIntents,
  nativeRebuildOperations,
  runExecutionInputs,
  sessionForkOperations,
  sessions,
  sessionSettingsRevisions,
  workflowTurns,
} from '../schema/index.js'
import { syncMessageSearchDocTx } from '../search-index-mutations.js'
import { preserveMessagesBeforeCutoffMutation } from '../side-chat-persistence.js'
import { publicRunColumns, RunOperationConflictError } from './types.js'

export function nativeIssueMetadata(
  repo: ConversationRepositoryHost,
  sessionId: string,
): import('@pact/contracts').SessionIssues {
  return nativeSessionIssueMetadata(repo.database, sessionId).issues
}

export function nativeRunStatus(
  repo: ConversationRepositoryHost,
  runId: string,
): AgentRun['status'] | undefined {
  return repo.database
    .select({ status: agentRuns.status })
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .get()?.status
}

export function refreshNativeAttention(repo: ConversationRepositoryHost, sessionId: string): void {
  refreshNativeSessionMetadata(repo.database, sessionId)
}

export function nativeMetadataTransaction<T>(
  repo: ConversationRepositoryHost,
  sessionId: string,
  work: (transaction: PactDrizzleDatabase) => T,
): T {
  const result = repo.database.transaction((transaction) => {
    const value = work(transaction)
    refreshNativeSessionMetadata(transaction, sessionId)
    repo.refreshSchedulingRecoveryFacts(sessionId)
    return value
  })
  repo.schedulingChanged()
  return result
}

export function initializeNativeAttention(
  repo: ConversationRepositoryHost,
  sessionIds: string[],
): void {
  if (sessionIds.length > 25)
    throw new Error('Native metadata initialization page exceeds its bound.')
  repo.database.transaction(() => {
    for (const sessionId of sessionIds) refreshNativeAttention(repo, sessionId)
  })
}

export function nativeQuitUnsettled(
  repo: ConversationRepositoryHost,
  excludedIds: string[],
): { count: number; sessionIds: string[] } {
  if (excludedIds.length > 64) throw new Error('Native quit owner metadata exceeds its bound.')
  const excluded = excludedIds.length
    ? sql`WHERE session_id NOT IN (${sql.join(
        excludedIds.map((id) => sql`${id}`),
        sql`, `,
      )})`
    : sql``
  const work = sql`WITH work(session_id) AS (
      SELECT session_id FROM agent_runs WHERE fork_source_run_id IS NULL AND ((status IN ('starting', 'running', 'recovering') AND control_disposition <> 'abandoned') OR native_effects_state IN ('pending', 'unknown') OR (dispatch_phase IN ('possibly_sent', 'accepted', 'ended') AND native_outcome IS NULL))
      UNION SELECT session_id FROM native_agent_contexts WHERE continuation_state IN ('responding', 'waiting_user')
      UNION SELECT session_id FROM native_rebuild_operations WHERE native_work_state IN ('pending', 'unknown')
      UNION SELECT coalesce(f.session_id, f.source_session_id) FROM native_fork_intents i JOIN session_fork_operations f ON f.id=i.operation_id WHERE i.native_work_state IN ('pending', 'unknown')
    )`
  const count =
    repo.database.get<{ count: number }>(
      sql`${work} SELECT count(*) AS count FROM work ${excluded}`,
    )?.count ?? 0
  const rows = repo.database.all<{ sessionId: string }>(
    sql`${work} SELECT session_id AS sessionId FROM work ${excluded} ORDER BY session_id LIMIT 5`,
  )
  return { count, sessionIds: rows.map((row) => row.sessionId) }
}

export function recordNativeEffects(
  repo: ConversationRepositoryHost,
  runId: string,
  state: 'not_dispatched' | 'pending' | 'settled' | 'unknown',
  reason?: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The native observation owner is unavailable.')
  const updatedAt = new Date().toISOString()
  nativeMetadataTransaction(repo, run.sessionId, (transaction) => {
    transaction
      .update(agentRuns)
      .set({ nativeEffectsState: state, nativeEffectsReason: reason?.slice(0, 128) ?? null })
      .where(eq(agentRuns.id, runId))
      .run()
    const observed = repo.findRun(runId)!
    if (
      observed.dispatchPhase === 'ended' ||
      ['completed', 'failed', 'interrupted'].includes(observed.status)
    )
      repo.settleCollaborationAction(observed)

    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId,
      eventType: 'run.native_effects_observed',
      payload: JSON.stringify({ state, ...(reason ? { reason: reason.slice(0, 128) } : {}) }),
      createdAt: updatedAt,
    })
    repo.recordSchedulingBusinessActivity(runId, hasCompleteResponse(repo, runId))
  })
  return repo.createPatch(run.sessionId, { runs: [repo.findRun(runId)!] })
}

export function ownsNativeControl(repo: ConversationRepositoryHost, runId: string): boolean {
  const run = repo.findRun(runId)
  if (!run || run.forkSourceRunId || run.controlDisposition === 'abandoned') return false
  const context = nativeContext(repo, run.sessionId, run.agentId)
  return (
    (!context || context.bindingGeneration === run.bindingGeneration) &&
    latestAgentRun(repo, run.sessionId, run.agentId)?.id === run.id &&
    !repo.pendingNativeRebuild(run.sessionId, run.agentId)
  )
}

/** Current durable work may need recovery even when no executor can be controlled. */
export function isCurrentBackgroundCursor(
  repo: ConversationRepositoryHost,
  runId: string,
): boolean {
  const run = repo.findRun(runId)
  if (!run || run.forkSourceRunId || !run.nativeSessionId) return false
  const context = nativeContext(repo, run.sessionId, run.agentId)
  return Boolean(context && isCurrentNativeCursor(repo, run, context))
}

/** Exact background control; later definitely-unsent attempts own no native work. */
export function ownsBackgroundControl(repo: ConversationRepositoryHost, runId: string): boolean {
  const run = repo.findRun(runId)
  if (!run || run.forkSourceRunId || !run.nativeSessionId || !run.executorId) return false
  const context = nativeContext(repo, run.sessionId, run.agentId)
  return Boolean(
    context && context.executorId === run.executorId && isCurrentNativeCursor(repo, run, context),
  )
}

export function mayProjectNativeBody(repo: ConversationRepositoryHost, run: AgentRun): boolean {
  if (repo.hasCommittedUserStop(run.id)) return false
  const context = nativeContext(repo, run.sessionId, run.agentId)
  return (
    ownsNativeControl(repo, run.id) ||
    (context !== undefined && isCurrentNativeCursor(repo, run, context))
  )
}

export function nativeFact(
  repo: ConversationRepositoryHost,
  runId: string,
  eventType: string,
  payload: object,
): void {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The native fact has no Run.')

  appendAgentEvent(repo.database, {
    sessionId: run.sessionId,
    runId,
    eventType,
    payload: JSON.stringify(payload),
    createdAt: new Date().toISOString(),
  })
}

export function setContinuation(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  state: NativeContinuationState,
  reason?: string,
  generation?: number,
  failure?: { kind: RunFailureKind; message: string; action?: 'retry' | 'rebuild' | 'none' },
): ConversationPatch {
  let retired: string | undefined
  nativeMetadataTransaction(repo, sessionId, () => {
    const current = nativeContext(repo, sessionId, agentId)
    if (generation !== undefined && current && current.bindingGeneration !== generation) return
    if (state === 'recovery_required')
      retired = repo.retirePendingRoute(sessionId, 'native_recovery_required')
    repo.database
      .update(nativeAgentContexts)
      .set({
        continuationState: state,
        recoveryReason: reason?.slice(0, 240) ?? null,
        ...(failure
          ? {
              recoveryFailureKind: failure.kind,
              recoveryFailureMessage: failure.message,
              recoveryAction: failure.action ?? 'retry',
            }
          : {}),
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, sessionId),
          eq(nativeAgentContexts.agentId, agentId),
          ...(generation === undefined
            ? []
            : [eq(nativeAgentContexts.bindingGeneration, generation)]),
        ),
      )
      .run()
  })
  return repo.createPatch(sessionId, {
    messages: retired ? [repo.messageChange(retired, 'metadata')] : [],
  })
}

export function runSettingsAt(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  revision: number,
): {
  permissionMode: (typeof sessionSettingsRevisions.$inferSelect)['claudePermissionMode']
  speed: (typeof sessionSettingsRevisions.$inferSelect)['claudeSpeed']
} {
  const settings = repo.database
    .select()
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, sessionId),
        eq(sessionSettingsRevisions.revision, revision),
      ),
    )
    .get()
  if (!settings)
    throw new RunOperationConflictError('The task permission settings are unavailable.')
  return agentId === 'claude'
    ? { permissionMode: settings.claudePermissionMode, speed: settings.claudeSpeed }
    : agentId === 'codex'
      ? { permissionMode: settings.codexPermissionMode, speed: settings.codexSpeed }
      : { permissionMode: settings.agyPermissionMode, speed: settings.agySpeed }
}

export function recordExecutor(
  repo: ConversationRepositoryHost,
  runId: string,
  executorId: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (
    !run ||
    !ownsNativeControl(repo, runId) ||
    !['not_sent', 'rejected'].includes(run.dispatchPhase ?? 'not_sent')
  )
    throw new RunOperationConflictError('The initializing executor no longer owns this Run.')
  repo.database.update(agentRuns).set({ executorId }).where(eq(agentRuns.id, runId)).run()
  return repo.runPatch(runId)
}

export function recordDispatch(
  repo: ConversationRepositoryHost,
  runId: string,
  phase: 'possibly_sent' | 'accepted' | 'rejected',
  nativeSessionId?: string,
  executorId?: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('Dispatch owner is unavailable.')
  if (run.dispatchPhase === 'ended') return repo.runPatch(runId)
  nativeMetadataTransaction(repo, run.sessionId, () => {
    repo.database
      .update(agentRuns)
      .set({
        dispatchPhase: phase,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(executorId ? { executorId } : {}),
      })
      .where(eq(agentRuns.id, runId))
      .run()
    nativeFact(repo, runId, 'native.dispatch_observed', { phase, nativeSessionId, executorId })
    repo.recordSchedulingBusinessActivity(runId, hasCompleteResponse(repo, runId))
    if (phase === 'possibly_sent' || phase === 'accepted') {
      // A later delivery attempt supersedes the exact earlier negative receipt.
      repo.database
        .update(runExecutionInputs)
        .set({ proofJson: null })
        .where(eq(runExecutionInputs.runId, runId))
        .run()
      const receipt = repo.database
        .select({ reservationId: collaborationActionReceipts.budgetReservationId })
        .from(collaborationActionReceipts)
        .where(eq(collaborationActionReceipts.boundRunId, runId))
        .get()
      if (receipt?.reservationId)
        scheduling.settleBudget(repo.database, receipt.reservationId, 'possibly_sent')
    }
  })
  return repo.runPatch(runId)
}

export function recordNativeEvidence(
  repo: ConversationRepositoryHost,
  result: NativeProbeResult,
  unavailableAction: 'retry' | 'rebuild' = 'rebuild',
): ConversationPatch {
  const evidence = nativeProbeResultSchema.parse(result)
  if (evidence.kind === 'binding_ready') {
    nativeMetadataTransaction(repo, evidence.identity.sessionId, () => {
      const receipt = confirmedNativeInitialization(
        repo,
        evidence.identity.sessionId,
        evidence.identity.agentId,
      )
      if (
        !receipt ||
        evidence.identity.runId ||
        evidence.identity.nativeTurnId ||
        evidence.identity.executorId ||
        evidence.identity.requestId !== evidence.rebuildId ||
        receipt.rebuildId !== evidence.rebuildId ||
        receipt.sourceHash !== evidence.sourceHash ||
        receipt.nativeSessionId !== evidence.identity.nativeSessionId ||
        receipt.bindingGeneration !== evidence.identity.bindingGeneration ||
        JSON.stringify(receipt.witness) !== JSON.stringify(evidence.witness)
      )
        throw new RunOperationConflictError(
          'The checked initialization no longer owns this binding.',
        )
      repo.database
        .update(nativeAgentContexts)
        .set({
          continuationState: 'ready',
          state: 'active',
          recoveryReason: null,
          recoveryAction: null,
          recoveryFailureKind: null,
          recoveryFailureMessage: null,
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, evidence.identity.sessionId),
            eq(nativeAgentContexts.agentId, evidence.identity.agentId),
            eq(nativeAgentContexts.bindingGeneration, receipt.bindingGeneration),
            eq(nativeAgentContexts.nativeSessionId, receipt.nativeSessionId),
          ),
        )
        .run()

      appendAgentEvent(repo.database, {
        sessionId: evidence.identity.sessionId,
        runId: evidence.rebuildId,
        eventType: 'native.initialization_checked',
        payload: JSON.stringify({
          rebuildId: receipt.rebuildId,
          bindingGeneration: receipt.bindingGeneration,
          source: evidence.source,
        }),
        createdAt: new Date().toISOString(),
      })
    })
    return repo.createPatch(evidence.identity.sessionId)
  }
  const id = evidence.identity
  const run = id.runId ? repo.findRun(id.runId) : undefined
  const context = nativeContext(repo, id.sessionId, id.agentId)
  if (id.runId && !run)
    throw new RunOperationConflictError('Native evidence has no recorded Run owner.')
  if (
    run &&
    (run.sessionId !== id.sessionId ||
      run.agentId !== id.agentId ||
      run.id !== id.requestId ||
      run.bindingGeneration !== id.bindingGeneration ||
      (run.nativeSessionId && run.nativeSessionId !== id.nativeSessionId) ||
      (run.nativeTurnId && id.nativeTurnId && run.nativeTurnId !== id.nativeTurnId) ||
      ('source' in evidence &&
        evidence.source.startsWith('live_') &&
        run.executorId &&
        run.executorId !== id.executorId))
  )
    throw new RunOperationConflictError('Native evidence identity does not match its Run.')
  let retired: string | undefined
  nativeMetadataTransaction(repo, id.sessionId, () => {
    const currentContext = nativeContext(repo, id.sessionId, id.agentId)
    const controls =
      currentContext?.bindingGeneration === id.bindingGeneration &&
      currentContext.nativeSessionId === id.nativeSessionId &&
      (!run || ownsNativeControl(repo, run.id) || isCurrentNativeCursor(repo, run, currentContext))
    if (run && !run.nativeTurnId && id.nativeTurnId)
      repo.database
        .update(agentRuns)
        .set({ nativeTurnId: id.nativeTurnId })
        .where(and(eq(agentRuns.id, run.id), sql`${agentRuns.nativeTurnId} IS NULL`))
        .run()
    if (run)
      nativeFact(repo, run.id, 'native.state_evidence', {
        kind: evidence.kind,
        identity: id,
        ...('source' in evidence ? { source: evidence.source } : {}),
        ...(evidence.kind === 'ended' ? { outcome: evidence.outcome } : {}),
        ...(evidence.kind === 'no_evidence' ? { reason: evidence.reason } : {}),
      })
    if (run && evidence.kind === 'ended') {
      const outcome =
        run.dispatchPhase === 'ended' && run.nativeOutcome === 'completed'
          ? 'completed'
          : evidence.outcome
      const patch = outcome
        ? { nativeOutcome: outcome, dispatchPhase: 'ended' as const }
        : { dispatchPhase: 'ended' as const }
      repo.database.update(agentRuns).set(patch).where(eq(agentRuns.id, run.id)).run()
    }
    if (
      run &&
      ((evidence.kind === 'ended' && evidence.planUnavailable) ||
        ('output' in evidence && evidence.output?.planUnavailable))
    )
      repo.recordWorkflowPlanUnavailable(run.id)
    else if (run && 'output' in evidence && evidence.output?.plan)
      repo.recordWorkflowPlan(run.id, evidence.output.plan)
    else if (run && 'output' in evidence && evidence.output?.retainedPlan)
      repo.recordWorkflowPlanRetained(run.id, evidence.output.retainedPlan)
    if (run) repo.recordSchedulingBusinessActivity(run.id, hasCompleteResponse(repo, run.id))
    if (
      run &&
      'output' in evidence &&
      (evidence.output?.reviewResult || evidence.output?.reviewVerdict)
    )
      repo.recordWorkflowReview(
        run.id,
        evidence.output.reviewResult ?? { verdict: evidence.output.reviewVerdict! },
      )
    if (
      run &&
      'output' in evidence &&
      (evidence.output?.inputResult || evidence.output?.inputOutcome)
    )
      repo.recordWorkflowInputResult(
        run.id,
        evidence.output.inputResult ?? { outcome: evidence.output.inputOutcome! },
      )
    if (!controls) return
    const state: NativeContinuationState =
      evidence.kind === 'ended' &&
      currentContext?.recoveryFailureKind === 'native_session_occupied' &&
      evidence.source !== 'live_terminal'
        ? 'recovery_required'
        : evidence.kind === 'ended'
          ? 'ready'
          : evidence.kind === 'running'
            ? 'responding'
            : evidence.kind === 'waiting_user'
              ? 'waiting_user'
              : 'recovery_required'
    if (state === 'recovery_required')
      retired = repo.retirePendingRoute(id.sessionId, 'native_evidence_unavailable')
    repo.database
      .update(nativeAgentContexts)
      .set({
        continuationState: state,
        recoveryAction:
          state === 'recovery_required'
            ? evidence.kind === 'missing' ||
              currentContext?.recoveryFailureKind === 'native_session_occupied' ||
              currentContext?.recoveryAction === 'rebuild'
              ? 'rebuild'
              : unavailableAction
            : null,
        recoveryFailureKind:
          evidence.kind === 'missing'
            ? 'context_resume_failed'
            : state === 'recovery_required' &&
                currentContext?.recoveryFailureKind === 'native_session_occupied'
              ? 'native_session_occupied'
              : null,
        recoveryFailureMessage: null,
        executorId: id.executorId ?? context?.executorId ?? null,
        recoveryReason:
          state === 'recovery_required' && evidence.kind === 'ended'
            ? 'Saved history is readable, but it does not confirm that another client released the native writer.'
            : evidence.kind === 'missing'
              ? 'The native session could not be found.'
              : evidence.kind === 'no_evidence'
                ? evidence.reason
                : null,
        ...(evidence.kind === 'missing'
          ? { state: 'missing' as const }
          : state !== 'recovery_required'
            ? { state: 'active' as const }
            : {}),
      })
      .where(
        and(
          eq(nativeAgentContexts.sessionId, id.sessionId),
          eq(nativeAgentContexts.agentId, id.agentId),
          eq(nativeAgentContexts.bindingGeneration, id.bindingGeneration),
        ),
      )
      .run()
  })
  return repo.createPatch(id.sessionId, {
    ...(run ? { runs: [repo.findRun(run.id)!] } : {}),
    messages: retired ? [repo.messageChange(retired, 'metadata')] : [],
  })
}

export function observationUnavailable(
  repo: ConversationRepositoryHost,
  runId: string,
  reason: string,
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The observed Run is unavailable.')
  let retired: string | undefined
  nativeMetadataTransaction(repo, run.sessionId, () => {
    if (ownsNativeControl(repo, runId))
      retired = repo.retirePendingRoute(run.sessionId, 'native_observation_unavailable')
    if (
      run.dispatchPhase !== 'ended' &&
      !run.nativeOutcome &&
      run.controlDisposition !== 'abandoned'
    ) {
      repo.database
        .update(agentRuns)
        .set({
          status: 'interrupted',
          failureKind: run.failureKind ?? 'transient_transport',
          failureMessage: run.failureMessage ?? reason.slice(0, 240),
        })
        .where(eq(agentRuns.id, runId))
        .run()
      const affected = repo.database
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.runId, runId),
            eq(conversationMessages.role, 'assistant'),
            ne(conversationMessages.state, 'complete'),
          ),
        )
        .all()
      preserveMessagesBeforeCutoffMutation(
        repo.database,
        affected.map((item) => item.id),
      )
      repo.database
        .update(conversationMessages)
        .set({ state: 'incomplete' })
        .where(
          and(
            eq(conversationMessages.runId, runId),
            eq(conversationMessages.role, 'assistant'),
            ne(conversationMessages.state, 'complete'),
          ),
        )
        .run()
      for (const item of affected) syncMessageSearchDocTx(repo.database, item.id)
    }
    if (ownsNativeControl(repo, runId))
      repo.database
        .update(nativeAgentContexts)
        .set({
          continuationState:
            run.nativeOutcome || ['ended', 'not_sent', 'rejected'].includes(run.dispatchPhase ?? '')
              ? 'ready'
              : 'recovery_required',
          recoveryReason:
            run.nativeOutcome || ['ended', 'not_sent', 'rejected'].includes(run.dispatchPhase ?? '')
              ? null
              : reason.slice(0, 240),
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, run.sessionId),
            eq(nativeAgentContexts.agentId, run.agentId),
            eq(nativeAgentContexts.bindingGeneration, run.bindingGeneration ?? 1),
          ),
        )
        .run()
    nativeFact(repo, runId, 'pact.observation_unavailable', { reason: reason.slice(0, 240) })
    repo.recordSchedulingRecoveryOrigin({ kind: 'run', id: runId })
  })
  return repo.createPatch(run.sessionId, {
    runs: [repo.findRun(runId)!],
    messages: retired ? [repo.messageChange(retired, 'metadata')] : [],
  })
}

/** Preserve the durable prefix without promoting it to a complete native answer. */
export function recordOutputFailure(
  repo: ConversationRepositoryHost,
  runId: string,
  failure: { kind: RunFailureKind; message: string },
): ConversationPatch {
  const run = repo.findRun(runId)
  if (!run) throw new RunOperationConflictError('The failed output has no Run owner.')
  return repo.database.transaction(() => {
    const current = repo.database
      .select({ id: conversationMessages.id, state: conversationMessages.state })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.runId, runId),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.isVisible, true),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
    const frozen = current && outputSnapshotMetadata(repo.database, current.id)?.frozen
    // A completed current answer is immutable; an earlier frozen snapshot is
    // not the response to a newer accepted input.
    const completedRun =
      run.status === 'completed' &&
      run.dispatchPhase === 'ended' &&
      run.nativeOutcome === 'completed'
    if (
      current?.state === 'complete' &&
      (completedRun || !frozen || !mayProjectNativeBody(repo, run))
    )
      return repo.runPatch(runId)
    repo.database
      .update(agentRuns)
      .set({ failureKind: failure.kind, failureMessage: failure.message.slice(0, 240) })
      .where(eq(agentRuns.id, runId))
      .run()
    nativeFact(repo, runId, 'pact.output_unavailable', {
      kind: failure.kind,
      reason: failure.message.slice(0, 240),
    })
    if ((!current || frozen) && run.nativeTurnId)
      return repo.commitEvents(
        run.sessionId,
        runId,
        [
          {
            agentId: run.agentId,
            type: 'text.completed',
            turnId: run.nativeTurnId,
            outputId: `${run.id}:assistant`,
            text: '',
          },
        ],
        true,
        'incomplete',
      )
    if (current && current.state !== 'complete') {
      preserveMessagesBeforeCutoffMutation(repo.database, [current.id])
      repo.database
        .update(conversationMessages)
        .set({ state: 'incomplete' })
        .where(eq(conversationMessages.id, current.id))
        .run()
      syncMessageSearchDocTx(repo.database, current.id)
    }
    return repo.createPatch(run.sessionId, {
      runs: [repo.findRun(runId)!],
      messages: current ? [repo.messageChange(current.id, 'metadata')] : [],
    })
  })
}

/** Binding projection only: a refused local attempt cannot erase the actual native cursor. */
export function isCurrentNativeCursor(
  repo: ConversationRepositoryHost,
  run: AgentRun,
  context: NativeAgentContext,
): boolean {
  return (
    !repo.pendingNativeRebuild(run.sessionId, run.agentId) &&
    matchesDurableNativeCursor(repo, run, context)
  )
}

/** Durable identity only. A pending candidate fences live control, not its recovery source. */
function matchesDurableNativeCursor(
  repo: ConversationRepositoryHost,
  run: AgentRun,
  context: NativeAgentContext,
): boolean {
  if (
    run.controlDisposition === 'abandoned' ||
    context.lastRunId !== run.id ||
    context.sessionId !== run.sessionId ||
    context.agentId !== run.agentId ||
    context.nativeSessionId !== run.nativeSessionId ||
    context.bindingGeneration !== run.bindingGeneration
  )
    return false
  const blocker = repo.database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, run.sessionId),
        eq(agentRuns.agentId, run.agentId),
        eq(agentRuns.bindingGeneration, run.bindingGeneration ?? 1),
        sql`${agentRuns}.rowid > (SELECT rowid FROM agent_runs WHERE id=${run.id})`,
        sql`(${agentRuns.status} NOT IN ('failed','interrupted') OR ${agentRuns.dispatchPhase} NOT IN ('not_sent','rejected'))`,
      ),
    )
    .limit(1)
    .get()
  return blocker === undefined
}

/** The same recovery owner is used by UI scope, explicit Rebuild and Relay. */
export function nativeRecoveryRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
): AgentRun | undefined {
  const context = nativeContext(repo, sessionId, agentId)
  const cursor = context?.lastRunId ? repo.findRun(context.lastRunId) : undefined
  if (
    cursor &&
    context &&
    !cursor.forkSourceRunId &&
    cursor.nativeSessionId &&
    cursor.dispatchPhase === 'ended' &&
    ['pending', 'unknown'].includes(cursor.nativeEffectsState ?? '') &&
    matchesDurableNativeCursor(repo, cursor, context)
  )
    return cursor
  return (
    (!context ? unacknowledgedNativeRun(repo, sessionId, agentId) : undefined) ??
    latestAgentRun(repo, sessionId, agentId, context?.bindingGeneration)
  )
}

export function latestAgentRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  generation?: number,
): AgentRun | undefined {
  const row =
    generation === undefined
      ? repo.sourceQueries.latestRun().get({ sessionId, agentId })
      : repo.sourceQueries.latestGenerationRun().get({ sessionId, agentId, generation })
  return row ? repo.toRun(row) : undefined
}

export function hasCompleteResponse(repo: ConversationRepositoryHost, runId: string): boolean {
  const message = repo.database
    .select({
      id: conversationMessages.id,
      hasBody: sql<boolean>`length(${conversationMessages.content}) > 0`,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.runId, runId),
        eq(conversationMessages.role, 'assistant'),
        eq(conversationMessages.isVisible, true),
        eq(conversationMessages.state, 'complete'),
      ),
    )
    .limit(1)
    .get()
  if (!message) return false
  if (message.hasBody) return true
  // A native Plan-only ending has a real empty canonical answer, plus its separate complete artifact.
  return Boolean(
    repo.database
      .select({ id: workflowTurns.runId })
      .from(workflowTurns)
      .innerJoin(agentRuns, eq(agentRuns.id, workflowTurns.runId))
      .innerJoin(conversationBodyInputs, eq(conversationBodyInputs.id, workflowTurns.planBodyId))
      .where(
        and(
          eq(workflowTurns.runId, runId),
          isNotNull(workflowTurns.planNativeId),
          eq(agentRuns.dispatchPhase, 'ended'),
          eq(agentRuns.nativeOutcome, 'completed'),
          eq(conversationBodyInputs.sealed, true),
          gt(conversationBodyInputs.chars, 0),
        ),
      )
      .limit(1)
      .get(),
  )
}

export function bindingHasUnsettledWork(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
  generation: number,
): boolean {
  return Boolean(
    repo.database.get<{ id: string }>(sql`
      SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.sessionId} = ${sessionId} AND ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        AND ${agentRuns.agentId} = ${agentId} AND ${agentRuns.bindingGeneration} = ${generation}
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND (${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.nativeOutcome} IS NULL AND ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')))
      LIMIT 1
    `),
  )
}

export function verifyRebuildReceipt(
  repo: ConversationRepositoryHost,
  id: string,
  sessionId: string,
  agentId: RuntimeAgentId,
  expectedRunId?: string | null,
): void {
  const row = repo.database
    .select({
      sessionId: nativeRebuildOperations.sessionId,
      agentId: nativeRebuildOperations.agentId,
      oldRunId: nativeRebuildOperations.oldRunId,
    })
    .from(nativeRebuildOperations)
    .where(eq(nativeRebuildOperations.id, id))
    .get()
  if (!row || row.sessionId !== sessionId || row.agentId !== agentId)
    throw new RunOperationConflictError('The rebuild receipt belongs to another binding.')
  if (expectedRunId !== undefined && row.oldRunId !== expectedRunId)
    throw new RunOperationConflictError('The rebuild receipt belongs to another recovery target.')
}

/**
 * Bounded indexed query returning distinct Session IDs that currently have unsettled native
 * work across the database (active runs, pending/unknown effects, native rebuilds, or fork intents).
 * Callers check `truncated` and fail closed when more than `limit` sessions have unsettled work.
 */
export function listSessionIdsWithNativeWork(
  repo: ConversationRepositoryHost,
  limit = 128,
): { sessionIds: string[]; truncated: boolean } {
  const safeLimit = Math.max(1, Math.min(limit, 256))
  const fetchLimit = safeLimit + 1
  const sessionIds = new Set<string>()
  let truncated = false
  const addId = (id: string | null | undefined): void => {
    if (!id) return
    if (sessionIds.size >= safeLimit && !sessionIds.has(id)) {
      truncated = true
      return
    }
    sessionIds.add(id)
  }

  const runRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${agentRuns.sessionId} AS sessionId
      FROM ${agentRuns} INDEXED BY agent_runs_session_unsettled_work_idx
      WHERE ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown'))
      LIMIT ${fetchLimit}`,
  )
  if (runRows.length > safeLimit) truncated = true
  for (const row of runRows) addId(row.sessionId)
  if (truncated) return { sessionIds: [...sessionIds], truncated: true }

  const rebuildRows = repo.database.all<{ sessionId: string }>(
    sql`SELECT DISTINCT ${nativeRebuildOperations.sessionId} AS sessionId
      FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx
      WHERE ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown')
      LIMIT ${fetchLimit}`,
  )
  if (rebuildRows.length > safeLimit) truncated = true
  for (const row of rebuildRows) addId(row.sessionId)
  if (truncated) return { sessionIds: [...sessionIds], truncated: true }

  const forkRows = repo.database.all<{ sessionId: string | null }>(
    sql`SELECT DISTINCT ${sessionForkOperations.sessionId} AS sessionId
      FROM ${nativeForkIntents} INDEXED BY native_fork_intents_work_idx
      INNER JOIN ${sessionForkOperations}
        ON ${sessionForkOperations.id} = ${nativeForkIntents.operationId}
      WHERE ${nativeForkIntents.nativeWorkState} IN ('pending', 'unknown')
      LIMIT ${fetchLimit}`,
  )
  if (forkRows.length > safeLimit) truncated = true
  for (const row of forkRows) {
    addId(row.sessionId)
  }
  return { sessionIds: [...sessionIds], truncated }
}

/** Indexed Project-wide facts, including old bindings whose native work is not settled. */
export function projectHasNativeWork(repo: ConversationRepositoryHost, projectId: string): boolean {
  if (
    repo.database
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(sessionForkOperations, eq(sessionForkOperations.sessionId, sessions.id))
      .innerJoin(nativeForkIntents, eq(nativeForkIntents.operationId, sessionForkOperations.id))
      .where(
        and(
          eq(sessions.projectId, projectId),
          inArray(nativeForkIntents.nativeWorkState, ['pending', 'unknown']),
        ),
      )
      .limit(1)
      .get()
  )
    return true
  const run = repo.database
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        sql`EXISTS (SELECT 1 FROM ${agentRuns} INDEXED BY agent_runs_session_unsettled_work_idx WHERE ${agentRuns.sessionId} = ${sessions.id} AND ${agentRuns.forkSourceRunId} IS NULL AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned') OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')))`,
      ),
    )
    .limit(1)
    .get()
  if (run) return true
  return Boolean(
    repo.database
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          sql`EXISTS (SELECT 1 FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx WHERE ${nativeRebuildOperations.sessionId} = ${sessions.id} AND ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown'))`,
        ),
      )
      .limit(1)
      .get(),
  )
}

/** Same durable blocker used by the send gate and recovery card, including older attempts. */
export function unacknowledgedNativeRun(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId?: RuntimeAgentId,
): AgentRun | undefined {
  const row = repo.database
    .select(publicRunColumns)
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        ...(agentId ? [eq(agentRuns.agentId, agentId)] : []),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
        inArray(agentRuns.dispatchPhase, ['possibly_sent', 'accepted']),
        inArray(agentRuns.status, ['failed', 'interrupted', 'recovering']),
        sql`${agentRuns.nativeOutcome} IS NULL`,
        sql`NOT EXISTS (SELECT 1 FROM native_agent_contexts c
              WHERE c.session_id = ${agentRuns.sessionId} AND c.agent_id = ${agentRuns.agentId})`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt), desc(sql`${agentRuns}.rowid`))
    .limit(1)
    .get()
  return row ? repo.toRun(row) : undefined
}

export function nativeContext(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
): NativeAgentContext | undefined {
  const context = repo.sourceQueries.nativeContext().get({ sessionId, agentId })
  return context ? repo.projectNativeContext(context) : undefined
}

export function confirmedNativeInitialization(
  repo: ConversationRepositoryHost,
  sessionId: string,
  agentId: RuntimeAgentId,
) {
  const context = nativeContext(repo, sessionId, agentId)
  const operation = repo.lastNativeRebuild(sessionId, agentId)
  if (
    !context ||
    !operation ||
    operation.stage !== 'completed' ||
    !operation.sourceHash ||
    operation.provisionalNativeSessionId !== context.nativeSessionId ||
    operation.oldGeneration + 1 !== context.bindingGeneration ||
    repo.pendingNativeRebuild(sessionId, agentId)
  )
    return undefined
  const laterRun = repo.database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.agentId, agentId),
        eq(agentRuns.bindingGeneration, context.bindingGeneration ?? 1),
      ),
    )
    .limit(1)
    .get()
  const witnessRow = repo.database
    .select({ value: nativeRebuildOperations.initializationWitnessJson })
    .from(nativeRebuildOperations)
    .where(eq(nativeRebuildOperations.id, operation.id))
    .get()
  const parsedWitness = witnessRow?.value
    ? nativeInitializationWitnessSchema.safeParse(JSON.parse(witnessRow.value))
    : undefined
  if (parsedWitness && !parsedWitness.success) return undefined
  const witness = parsedWitness?.data
  if (
    ((agentId === 'codex' || agentId === 'agy') && !witness) ||
    (witness &&
      (agentId === 'claude' ||
        witness.nativeSessionId !== context.nativeSessionId ||
        (agentId === 'codex' && witness.kind !== 'codex_rollout_v1') ||
        (agentId === 'agy' &&
          (witness.kind !== 'agy_rebuild_v1' ||
            witness.sourceHash !== operation.sourceHash ||
            witness.stepCount !== 2 ||
            !witness.coldLoadVerifiedAt))))
  )
    return undefined
  return laterRun
    ? undefined
    : {
        rebuildId: operation.id,
        sourceHash: operation.sourceHash,
        nativeSessionId: context.nativeSessionId,
        bindingGeneration: context.bindingGeneration ?? 1,
        ...(witness ? { witness } : {}),
      }
}
