import { and, eq, sql, asc, isNull, inArray } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import {
  isDelegationResult,
  delegationPermissionMode,
  TRIAGE_LIMITS,
  triageDecisionSchema,
  isDelegationEntryUnsettled,
  type TriageDecision,
  type TriageBasis,
  type RunUsageMetrics,
  type IncrementalTriage,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import {
  agentRuns,
  sessionSettingsRevisions,
  workspaceReviewEvidence,
  incrementalTriages as attempts,
  roleDelegations as tasks,
  resultDeliveries,
} from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { handoffRange } from './context-engine-queries.js'
import { freezeReportRef } from './delegation-report-queries.js'
import { claimResultDeliveries } from './result-delivery.js'
import { toDelegationRecord } from './role-delegation-queries.js'
import {
  RunOperationConflictError,
  HandoffTooLargeError,
  HANDOFF_SOURCE_IDS_BYTES,
  type HandoffSourceRef,
} from './types.js'

type Attempt = typeof attempts.$inferSelect
type DB = ConversationRepositoryHost['database']
type Row = typeof tasks.$inferSelect
function members(db: DB, sessionId: string, batchId: string) {
  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.sessionId, sessionId), eq(tasks.fanoutBatchId, batchId)))
    .orderBy(asc(tasks.turnSequenceOrdinal))
    .limit(17)
    .all()
}
function unsettled(row: Row) {
  return isDelegationEntryUnsettled(toDelegationRecord(row))
}
function history(db: DB, sessionId: string, batchId: string) {
  return db
    .select()
    .from(attempts)
    .where(and(eq(attempts.sessionId, sessionId), eq(attempts.batchId, batchId)))
    .orderBy(asc(attempts.attempt))
    .limit(2)
    .all()
}
export function triageProjection(
  db: DB,
  sessionId: string,
  batchId: string,
  states: readonly { status: string }[],
): IncrementalTriage | undefined {
  const analyses = history(db, sessionId, batchId)
  const row = analyses.at(-1)
  if (!row || row.phase === 'failed' || row.phase === 'invalidated' || states.length < 2)
    return undefined
  const terminal = states.filter((r) =>
    ['completed', 'declined', 'failed', 'cancelled'].includes(r.status),
  ).length
  if (!terminal || terminal === states.length) return undefined
  const arrivedCount = new Set(analyses.flatMap((a) => Object.keys(JSON.parse(a.observedJson))))
    .size
  if (!arrivedCount || arrivedCount > states.length) return undefined
  const decision = row.decisionJson
    ? triageDecisionSchema.safeParse(JSON.parse(row.decisionJson)).data
    : undefined
  return {
    phase: row.phase,
    arrivedCount,
    totalCount: states.length,
    ...(decision ? { summary: decision.summary } : {}),
  }
}
export function claimTriageNotes(
  tx: DB,
  sessionId: string,
  batchId: string | null | undefined,
  leadRunId: string,
) {
  if (batchId)
    tx.run(
      sql`UPDATE incremental_triages SET lead_run_id=${leadRunId} WHERE session_id=${sessionId} AND batch_id=${batchId} AND lead_run_id IS NULL AND phase IN ('waiting','escalated')`,
    )
}
export class IncrementalTriageQueries {
  ready(sessionId: string) {
    // Keyset pages avoid holding the whole pending history when the first batch is ineligible.
    let after = ''
    for (;;) {
      const candidates = this.db.all<{
        batchId: string
      }>(sql`SELECT DISTINCT t.fanout_batch_id batchId FROM result_deliveries d JOIN role_delegations t ON t.id=d.task_id
        WHERE d.session_id=${sessionId} AND d.lead_delivery_state='pending' AND t.fanout_batch_id>${after} AND t.resume_claimed_at IS NULL
        ORDER BY t.fanout_batch_id LIMIT 16`)
      for (const { batchId } of candidates) {
        const state = this.readyBatch(sessionId, batchId)
        if (state) return state
        after = batchId
      }
      if (candidates.length < 16) return undefined
    }
  }
  private readyBatch(sessionId: string, batchId: string) {
    const state = this.snapshot(sessionId, batchId)
    if (
      !state ||
      state.unsettled ||
      state.rows.some(
        (r) =>
          isDelegationResult(r) &&
          (r.resumeClaimedAt ||
            !state.deliveries.some((d) => d.taskId === r.id && d.leadDeliveryState === 'pending')),
      )
    )
      return undefined
    if (
      this.db.get(
        sql`SELECT 1 FROM agent_runs WHERE session_id=${sessionId} AND fanout_batch_id=${batchId} AND native_effects_state IN ('pending','unknown') LIMIT 1`,
      )
    )
      return undefined
    return state
  }
  claimReady(runId: string, sessionId: string) {
    const ready = this.ready(sessionId)
    if (!ready) return undefined
    claimResultDeliveries(this.db, ready.rows, runId, ready.intentRevision)
    claimTriageNotes(this.db, sessionId, ready.batchId, runId)
    const now = new Date().toISOString()
    return ready.rows.map((r) => {
      if (isDelegationResult(r)) {
        this.db
          .update(tasks)
          .set({ resumeClaimedAt: now, updatedAt: now })
          .where(and(eq(tasks.id, r.id), isNull(tasks.resumeClaimedAt)))
          .run()
      }
      return {
        delegation: toDelegationRecord(r),
        reportRef: freezeReportRef(this.host, this.db, runId, r),
      }
    })
  }
  invalidateStale(
    sessionId: string,
    batchId: string,
    state: ReturnType<IncrementalTriageQueries['snapshot']>,
  ) {
    if (state) {
      const pending = state.attempts.filter((row) => row.phase === 'escalated' && !row.leadRunId)
      if (
        !pending.length ||
        (state.current && pending.every((row) => row.settingsRevision === state.settingsRevision))
      )
        return false
    } else if (
      !this.db.get(
        sql`SELECT 1 FROM incremental_triages WHERE session_id=${sessionId} AND batch_id=${batchId} AND phase='escalated' AND lead_run_id IS NULL LIMIT 1`,
      )
    )
      return false
    this.db.run(
      sql`UPDATE incremental_triages SET phase='invalidated' WHERE session_id=${sessionId} AND batch_id=${batchId} AND phase='escalated' AND lead_run_id IS NULL`,
    )
    return true
  }
  escalate(
    sessionId: string,
    batchId: string,
    attemptId: string,
    prepared: {
      agentId: Row['targetAgentId']
      settingsRevision: number
      sourceRefs: readonly HandoffSourceRef[]
      writeReserved: boolean
    },
  ) {
    return this.db.transaction((tx) => {
      const state = this.snapshot(sessionId, batchId)
      if (this.invalidateStale(sessionId, batchId, state)) return undefined
      const row = state?.attempts.find(
        (a) => a.id === attemptId && a.phase === 'escalated' && !a.leadRunId,
      )
      if (
        !state?.current ||
        !row ||
        !state.running ||
        !state.unsettled ||
        row.settingsRevision !== state.settingsRevision ||
        row.intentRevision !== state.intentRevision
      )
        return undefined
      const cfg = tx
        .select()
        .from(sessionSettingsRevisions)
        .where(
          and(
            eq(sessionSettingsRevisions.sessionId, sessionId),
            eq(sessionSettingsRevisions.revision, row.settingsRevision),
          ),
        )
        .get()
      if (
        !cfg ||
        prepared.settingsRevision !== cfg.revision ||
        cfg.leadAgentId !== prepared.agentId
      )
        return undefined
      const handoffSourceIds = JSON.stringify(prepared.sourceRefs)
      if (Buffer.byteLength(handoffSourceIds) > HANDOFF_SOURCE_IDS_BYTES)
        throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
      const parent = this.host.findRun(row.originRunId)
      if (
        !parent ||
        tx.get(
          sql`SELECT 1 FROM agent_runs WHERE session_id=${sessionId} AND status IN ('starting','running','recovering') AND (role_id='lead' OR turn_write_access<>'read_only') LIMIT 1`,
        )
      )
        return undefined
      const id = randomUUID(),
        now = new Date().toISOString()
      const changed = tx.run(
        sql`UPDATE incremental_triages SET lead_run_id=${id} WHERE id=${row.id} AND lead_run_id IS NULL AND phase='escalated'`,
      )
      if (changed.changes !== 1) return undefined
      tx.insert(agentRuns)
        .values({
          id,
          sessionId,
          userMessageId: parent.userMessageId,
          agentId: cfg.leadAgentId,
          roleId: 'lead',
          roleSlug: 'lead',
          roleDisplayName: 'Lead',
          roleCapability: cfg.leadCapability,
          rolePersistence: 'persistent',
          bindingGeneration: parent.bindingGeneration ?? 1,
          turnWriteAccess:
            cfg.leadCapability === 'write' && prepared.writeReserved ? 'write' : 'read_only',
          contextMode: 'incremental_handoff',
          nativeEffectsState: 'not_dispatched',
          status: 'starting',
          attemptCount: 1,
          permissionMode: delegationPermissionMode(cfg.leadPermissionMode, parent.permissionMode),
          handoffCursorSequence: handoffRange(this.host, sessionId, cfg.leadAgentId, 'lead')
            .afterSequence,
          handoffSourceIds,
          handoffMessageCount: prepared.sourceRefs.length,
          settingsRevision: row.settingsRevision,
          model: cfg.leadModel,
          effort: cfg.leadEffort,
          speed: cfg.leadSpeed,
          createdAt: now,
          updatedAt: now,
        })
        .run()
      this.host.freezeRunSources(id, prepared.sourceRefs)
      appendAgentEvent(tx, {
        runId: id,
        sessionId,
        eventType: 'delegation.triage_escalation',
        payload: JSON.stringify({ attemptId, batchId }),
        createdAt: now,
      })
      return this.host.findRun(id)
    })
  }

  constructor(private readonly host: ConversationRepositoryHost) {}
  private get db() {
    return this.host.database
  }
  snapshot(sessionId: string, batchId: string) {
    const rows = members(this.db, sessionId, batchId)
    const first = rows[0]
    if (
      !first ||
      rows.length < 2 ||
      rows.length > 16 ||
      rows.some(
        (r) =>
          r.parentRunId !== first.parentRunId ||
          r.capability !== 'read_only' ||
          r.turnWriteAccess !== 'read_only' ||
          r.rolePersistence !== 'ephemeral_cold' ||
          r.resumeLeadRunId ||
          r.resumeFailedAt,
      )
    )
      return undefined
    const origin = this.db.get<{
      intent: number
      settings: number
      goal: string
      agentId: Row['targetAgentId']
    }>(sql`
    SELECT s.intent_revision intent,s.settings_revision settings,substr(m.content,1,2049) goal,p.agent_id agentId
    FROM agent_runs p JOIN sessions s ON s.id=p.session_id JOIN conversation_messages m ON m.id=p.user_message_id AND m.session_id=s.id
    JOIN session_settings_revisions cfg ON cfg.session_id=s.id AND cfg.revision=s.settings_revision
    WHERE p.id=${first.parentRunId} AND s.id=${sessionId} AND s.archived_at IS NULL AND s.parent_session_id IS NULL
    AND p.role_id='lead' AND p.role_persistence='persistent' AND p.status='completed' AND p.control_disposition='retained'
    AND p.collaboration_task_id IS NULL AND p.fork_source_run_id IS NULL AND p.native_effects_state='settled'
    AND cfg.lead_agent_id=p.agent_id AND NOT EXISTS(SELECT 1 FROM workflow_turns WHERE run_id=p.id)
    AND NOT EXISTS(SELECT 1 FROM native_agent_contexts n WHERE n.session_id=s.id AND n.role_id='lead' AND (n.binding_generation<>p.binding_generation OR n.agent_id<>p.agent_id))`)
    if (!origin || this.host.hasCommittedUserStop(first.parentRunId)) return undefined
    const workflow = collaboration(this.host, sessionId)
    if (workflow && workflow.status !== 'complete') return undefined
    if (
      this.db.get(
        sql`SELECT 1 FROM agent_event_journal WHERE run_id=${first.parentRunId} AND event_type='delegation.triage_stopped' LIMIT 1`,
      )
    )
      return undefined
    // Two indexed batch reads instead of a query per member on every scheduler pass.
    const deliveries = this.db
      .select()
      .from(resultDeliveries)
      .where(
        and(
          eq(resultDeliveries.sessionId, sessionId),
          inArray(
            resultDeliveries.taskId,
            rows.map((r) => r.id),
          ),
          sql`${resultDeliveries.resultRevision}=(SELECT max(d.result_revision) FROM result_deliveries d WHERE d.task_id=${resultDeliveries.taskId})`,
        ),
      )
      .all()
    const ids = rows.flatMap((r) => (r.specialistRunId ? [r.specialistRunId] : []))
    const reviews = this.db
      .select({ runId: workspaceReviewEvidence.runId, verified: workspaceReviewEvidence.verified })
      .from(workspaceReviewEvidence)
      .where(inArray(workspaceReviewEvidence.runId, ids))
      .all()
    const membersData = rows.map((r) => {
      const evidence = reviews.find((e) => e.runId === r.specialistRunId)
      return {
        id: r.id,
        role: r.targetRoleSlug,
        status: r.status,
        goal: r.goal,
        doneCriteria: r.doneCriteria,
        summary: r.resultSummary ?? r.declineReason ?? '',
        outcome: r.outcomeKind,
        verified: evidence?.verified ?? null,
        reason: r.declineCode ?? r.outcomeCode ?? (r.repoModifiedPathsJson ? 'reader_audit' : ''),
        revision: deliveries.find((d) => d.taskId === r.id)?.resultRevision ?? 0,
      }
    })
    return {
      sessionId,
      batchId,
      originRunId: first.parentRunId,
      intentRevision: origin.intent,
      settingsRevision: origin.settings,
      goal: origin.goal,
      agentId: origin.agentId,
      members: membersData,
      deliveries,
      attempts: history(this.db, sessionId, batchId),
      unsettled: rows.some(unsettled),
      running: rows.some(
        (r) => ['running', 'queued_on_turn', 'approved'].includes(r.status) && !r.clarificationJson,
      ),
      current: rows.every((r) => r.intentRevision === origin.intent),
      rows,
    }
  }
  begin(basis: TriageBasis, runId: string, settingsRevision: number, now: number) {
    return this.db.transaction((tx) => {
      const state = this.snapshot(basis.sessionId, basis.batchId)
      if (
        !state?.current ||
        !state.running ||
        !state.unsettled ||
        state.settingsRevision !== settingsRevision ||
        state.intentRevision !== basis.intentRevision ||
        state.originRunId !== basis.originRunId ||
        state.attempts.length >= TRIAGE_LIMITS.batch ||
        state.attempts.some(
          (a) =>
            a.phase === 'failed' ||
            a.phase === 'invalidated' ||
            a.phase === 'analyzing' ||
            (a.phase === 'escalated' && !a.leadRunId) ||
            now - a.startedMs < TRIAGE_LIMITS.spacingMs,
        )
      )
        return false
      if (
        !Object.keys(basis.observed).length ||
        !this.validRevisions(state.deliveries, basis.observed)
      )
        return false
      const active = tx.all<{ id: string }>(
        sql`SELECT session_id id FROM incremental_triages WHERE phase='analyzing' LIMIT 2`,
      )
      if (active.length >= TRIAGE_LIMITS.global || active.some((r) => r.id === basis.sessionId))
        return false
      tx.insert(attempts)
        .values({
          id: runId,
          sessionId: basis.sessionId,
          batchId: basis.batchId,
          originRunId: basis.originRunId,
          settingsRevision,
          startedMs: now,
          intentRevision: basis.intentRevision,
          attempt: state.attempts.length + 1,
          observedJson: JSON.stringify(basis.observed),
          phase: 'analyzing',
        })
        .run()
      return true
    })
  }
  private validRevisions(
    deliveries: readonly (typeof resultDeliveries.$inferSelect)[],
    observed: Record<string, number>,
  ) {
    return Object.entries(observed).every(([id, v]) =>
      deliveries.some(
        (r) =>
          r.taskId === id &&
          r.leadDeliveryState === 'pending' &&
          r.resultRevision === v &&
          r.triagedRevision < v,
      ),
    )
  }
  private account(
    tx: DB,
    row: Attempt,
    usage: RunUsageMetrics,
    phase: Attempt['phase'],
    decision?: TriageDecision,
  ) {
    const parent = this.host.findRun(row.originRunId)
    const model = tx.get<{ model: string | null; effort: string | null }>(
      sql`SELECT lead_model model,lead_effort effort FROM session_settings_revisions WHERE session_id=${row.sessionId} AND revision=${row.settingsRevision}`,
    )
    if (!parent) throw new RunOperationConflictError('Missing triage origin.')
    const status =
      phase === 'failed' ? 'failed' : phase === 'invalidated' ? 'interrupted' : 'completed'
    const now = new Date().toISOString()
    const durationMs = Math.min(86400000, Math.max(0, Date.now() - row.startedMs))
    tx.insert(agentRuns)
      .values({
        id: row.id,
        sessionId: row.sessionId,
        userMessageId: parent.userMessageId,
        agentId: parent.agentId,
        roleId: 'lead',
        roleSlug: 'lead',
        roleDisplayName: 'Lead',
        roleCapability: 'read_only',
        rolePersistence: 'ephemeral_cold',
        contextMode: 'clean_brief',
        turnWriteAccess: 'read_only',
        runPurpose: 'incremental_triage',
        fanoutBatchId: row.batchId,
        status,
        attemptCount: 1,
        settingsRevision: row.settingsRevision,
        permissionMode: 'ask',
        model: model ? model.model : parent.model,
        effort: model ? model.effort : parent.effort,
        dispatchPhase: 'ended',
        nativeOutcome: status,
        nativeEffectsState: 'settled',
        ...usage,
        durationMs: usage.durationMs ?? durationMs,
        createdAt: new Date(row.startedMs).toISOString(),
        updatedAt: now,
      })
      .run()
    appendAgentEvent(tx, {
      sessionId: row.sessionId,
      runId: row.id,
      eventType: 'delegation.incremental_triage',
      createdAt: now,
      payload: JSON.stringify({
        batchId: row.batchId,
        phase,
        decision,
        attempt: row.attempt,
        observed: JSON.parse(row.observedJson),
        usage,
        durationMs,
      }),
    })
  }
  finish(
    id: string,
    proposal: TriageDecision | undefined,
    usage: RunUsageMetrics,
    authorized: boolean,
  ) {
    return this.db.transaction((tx) => {
      const row = tx.select().from(attempts).where(eq(attempts.id, id)).get()
      if (!row || row.phase !== 'analyzing') return undefined
      const state = this.snapshot(row.sessionId, row.batchId)
      const observed: Record<string, number> = JSON.parse(row.observedJson)
      let decision =
        Date.now() - row.startedMs >= TRIAGE_LIMITS.deadlineMs
          ? undefined
          : triageDecisionSchema.safeParse(proposal).data
      const valid =
        authorized &&
        state?.current &&
        state.unsettled &&
        state.originRunId === row.originRunId &&
        state.intentRevision === row.intentRevision &&
        state.settingsRevision === row.settingsRevision &&
        this.validRevisions(state.deliveries, observed)
      if (valid && state && decision) {
        if (
          decision.action !== 'wait' &&
          decision.evidenceIds.some((key) => !Object.hasOwn(observed, key))
        )
          decision = undefined
        // Native call IDs are unique. Equal prompts cannot prove an unrequested duplicate.
        if (decision?.action === 'cancel_redundant')
          decision = {
            action: 'escalate_to_lead',
            summary: decision.summary,
            evidenceIds: decision.evidenceIds,
          }
        if (decision)
          for (const [key, v] of Object.entries(observed)) {
            const changed =
              tx.run(sql`UPDATE result_deliveries SET triaged_revision=${v} WHERE session_id=${row.sessionId} AND task_id=${key}
         AND result_revision=${v} AND triaged_revision<${v} AND lead_delivery_state='pending'`)
            if (changed.changes !== 1)
              throw new RunOperationConflictError('Triage delivery changed.')
          }
      }
      if (!valid) decision = undefined
      const phase = !valid
        ? 'invalidated'
        : !decision
          ? 'failed'
          : decision.action === 'escalate_to_lead'
            ? 'escalated'
            : 'waiting'
      tx.update(attempts)
        .set({ phase, decisionJson: decision ? JSON.stringify(decision) : null })
        .where(and(eq(attempts.id, id), eq(attempts.phase, 'analyzing')))
        .run()
      this.account(tx, row, usage, phase, decision)
      return { phase, decision }
    })
  }
  recover() {
    for (const row of this.db
      .select()
      .from(attempts)
      .where(eq(attempts.phase, 'analyzing'))
      .limit(2)
      .all())
      this.finish(row.id, undefined, {}, false)
  }
  stop(sessionId: string) {
    const origins = this.db.all<{ id: string }>(
      sql`SELECT DISTINCT parent_run_id id FROM role_delegations WHERE session_id=${sessionId} AND fanout_batch_id IS NOT NULL AND status IN ('approved','queued_on_turn','running')
        AND NOT EXISTS(SELECT 1 FROM agent_event_journal e WHERE e.run_id=role_delegations.parent_run_id AND e.event_type='delegation.triage_stopped') LIMIT 16`,
    )
    for (const { id } of origins)
      appendAgentEvent(this.db, {
        runId: id,
        sessionId,
        eventType: 'delegation.triage_stopped',
        payload: '{}',
        createdAt: new Date().toISOString(),
      })
    this.db
      .update(attempts)
      .set({ phase: 'invalidated' })
      .where(
        and(
          eq(attempts.sessionId, sessionId),
          eq(attempts.phase, 'escalated'),
          isNull(attempts.leadRunId),
        ),
      )
      .run()
  }
  notes(runId: string) {
    return this.db
      .select()
      .from(attempts)
      .where(
        and(
          eq(attempts.sessionId, sql`(SELECT session_id FROM agent_runs WHERE id=${runId})`),
          eq(attempts.leadRunId, runId),
        ),
      )
      .orderBy(asc(attempts.attempt))
      .limit(2)
      .all()
      .flatMap((r) =>
        r.decisionJson ? [triageDecisionSchema.parse(JSON.parse(r.decisionJson))] : [],
      )
  }
}
