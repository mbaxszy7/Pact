import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  physicalState,
  protectsWorkspace,
  workspaceEffect,
  type ConversationPatch,
  type ExpectedBackgroundHandoff,
  isConcurrentReadDelegation,
  LEAD_ROLE_ID,
  MAX_DELEGATED_READ_ONLY_CONCURRENCY,
  type RoleDelegationDeclineCode,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { roleDelegations } from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import {
  liveLeadBackground,
  noNewerPersistentLead,
  synthesisBatchSql,
} from './native-control-queries.js'

/** Utility proves live ownership. SQLite independently checks every participant at claim time. */
export function synthesisPeerSql(scope: {
  parentRunId?: string | undefined
  fanoutBatchId?: string | null | undefined
  activeReaderIds?: readonly string[] | undefined
  liveSynthesisId?: string | undefined
}) {
  const { parentRunId, fanoutBatchId, activeReaderIds = [], liveSynthesisId } = scope
  if (
    !parentRunId ||
    !fanoutBatchId ||
    activeReaderIds.length > MAX_DELEGATED_READ_ONLY_CONCURRENCY
  )
    return sql`0`
  const lead = liveSynthesisId
    ? sql`agent_runs.id=${liveSynthesisId}
    AND ${noNewerPersistentLead} AND ${synthesisBatchSql}=${fanoutBatchId}
    AND (turn_write_access='read_only' OR EXISTS (
      SELECT 1 FROM workspace_write_leases l WHERE l.run_id=agent_runs.id
        AND l.session_id=agent_runs.session_id AND l.effect_run_id IS NULL))
    AND EXISTS(SELECT 1 FROM role_delegations linked WHERE linked.resume_lead_run_id=agent_runs.id
      AND linked.parent_run_id=${parentRunId} AND linked.fanout_batch_id=${fanoutBatchId})`
    : sql`0`
  const reader = activeReaderIds.length
    ? sql`agent_runs.id IN (${sql.join(
        activeReaderIds.map((id) => sql`${id}`),
        sql`,`,
      )})
    AND run_purpose='delegated_specialist' AND role_id<>'lead' AND role_persistence='ephemeral_cold'
    AND role_capability='read_only' AND turn_write_access='read_only' AND fanout_batch_id=${fanoutBatchId}
    AND EXISTS (SELECT 1 FROM role_delegations d JOIN agent_runs p ON p.id=d.parent_run_id
      WHERE d.id=agent_runs.delegation_id AND d.session_id=agent_runs.session_id
        AND d.parent_run_id=${parentRunId} AND d.fanout_batch_id=${fanoutBatchId}
        AND d.status='running' AND d.specialist_run_id=agent_runs.id
        AND d.capability='read_only' AND d.turn_write_access='read_only' AND d.role_persistence='ephemeral_cold'
        AND coalesce(json_extract(d.clarification_json,'$.status'),'') NOT IN ('pending_user','pending_lead')
        AND p.session_id=d.session_id AND p.status='completed' AND p.control_disposition='retained'
        AND p.role_id='lead' AND p.role_persistence='persistent' AND p.delegation_id IS NULL
        AND p.collaboration_task_id IS NULL AND p.collaboration_stage IS NULL AND p.fork_source_run_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id=p.id))`
    : sql`0`
  return sql`coalesce((status IN ('starting','running') AND native_effects_state<>'unknown'
    AND control_disposition='retained' AND fork_source_run_id IS NULL
    AND collaboration_task_id IS NULL AND collaboration_stage IS NULL
    AND EXISTS(SELECT 1 FROM sessions s WHERE s.id=agent_runs.session_id AND s.parent_session_id IS NULL)
    AND NOT EXISTS(SELECT 1 FROM agent_event_journal j WHERE j.run_id=agent_runs.id
      AND j.event_type IN ('run.interrupted','delegation.lead_stop_committed'))
    AND ((${lead}) OR (${reader}))),0)`
}

type Member = Parameters<typeof isConcurrentReadDelegation>[0] & {
  readonly sessionId: string
  readonly parentRunId: string
  readonly fanoutBatchId: string | null
}

export function ordinaryLiveParent(
  host: ConversationRepositoryHost,
  sessionId: string,
  parentRunId: string,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  const task = collaboration(host, sessionId)
  if (task && task.status !== 'complete') return false
  const ordinary = host.database.get(sql`
    SELECT 1 FROM agent_runs r JOIN sessions s ON s.id=r.session_id
    WHERE r.id=${parentRunId} AND s.id=${sessionId} AND s.parent_session_id IS NULL
      AND r.collaboration_stage IS NULL AND r.collaboration_task_id IS NULL
  `)
  return Boolean(ordinary) && liveLeadBackground(host, sessionId, parentRunId, expected)
}

function hasUnbrokenHandoffChain(
  host: ConversationRepositoryHost,
  sessionId: string,
  parentRunId: string,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  if (!expected || expected.runId === parentRunId) return false
  const task = collaboration(host, sessionId)
  if (task && task.status !== 'complete') return false
  if (host.hasCommittedStop(parentRunId)) return false
  return Boolean(
    host.database.get(sql`
      SELECT 1 FROM agent_runs p
      JOIN sessions s ON s.id=p.session_id
      JOIN agent_runs o ON o.id=${expected.runId} AND o.session_id=p.session_id
      WHERE p.id=${parentRunId} AND p.session_id=${sessionId}
        AND s.parent_session_id IS NULL AND s.status<>'archived'
        AND p.agent_id='claude' AND p.role_id='lead' AND p.role_persistence='persistent'
        AND p.delegation_id IS NULL AND p.collaboration_task_id IS NULL
        AND p.collaboration_stage IS NULL AND p.fork_source_run_id IS NULL
        AND p.status='completed' AND p.dispatch_phase='ended' AND p.native_outcome='completed'
        AND p.control_disposition='retained' AND p.native_effects_state='settled'
        AND p.native_effects_reason='background_handed_off'
        AND p.executor_id=${expected.executorId}
        AND p.native_session_id=${expected.nativeSessionId}
        AND p.binding_generation=${expected.bindingGeneration}
        AND o.rowid>p.rowid
        AND o.executor_id=${expected.executorId}
        AND o.native_session_id=${expected.nativeSessionId}
        AND o.binding_generation=${expected.bindingGeneration}
        AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id IN (p.id, o.id))
        AND NOT EXISTS(
          SELECT 1 FROM agent_runs x INDEXED BY agent_runs_native_role_latest_idx
          WHERE x.session_id=p.session_id AND x.role_id='lead'
            AND x.role_persistence='persistent' AND x.rowid>p.rowid AND x.rowid<o.rowid
            AND NOT (
              (
                x.agent_id='claude' AND x.delegation_id IS NULL
                AND x.collaboration_task_id IS NULL AND x.collaboration_stage IS NULL
                AND x.fork_source_run_id IS NULL AND x.status='completed'
                AND x.dispatch_phase='ended' AND x.native_outcome='completed'
                AND x.control_disposition='retained'
                AND x.native_effects_state='settled'
                AND x.native_effects_reason='background_handed_off'
                AND x.executor_id=${expected.executorId}
                AND x.native_session_id=${expected.nativeSessionId}
                AND x.binding_generation=${expected.bindingGeneration}
                AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id=x.id)
                AND NOT EXISTS(
                  SELECT 1 FROM agent_event_journal j
                  WHERE j.run_id=x.id AND j.event_type IN ('run.interrupted','delegation.lead_stop_committed')
                )
              )
              OR (
                x.status IN ('failed','interrupted')
                AND x.dispatch_phase IN ('not_sent','rejected')
                AND x.native_turn_id IS NULL AND x.native_outcome IS NULL
                AND coalesce(x.failure_kind, '') NOT IN ('user_stopped', 'lead_cancelled', 'unknown_delivery')
                AND (
                  (x.native_effects_state='not_dispatched'
                    AND coalesce(x.native_effects_reason, '')<>'background_inherited')
                  OR (
                    x.native_effects_state='settled'
                    AND x.native_effects_reason IN ('native_turn_not_started', 'workflow_input_withheld')
                  )
                )
                AND NOT EXISTS(
                  SELECT 1 FROM agent_event_journal j
                  WHERE j.run_id=x.id AND j.event_type IN ('run.interrupted','delegation.lead_stop_committed')
                )
              )
            )
        )
    `),
  )
}

export function ordinaryHandedOffLiveOwner(
  host: ConversationRepositoryHost,
  sessionId: string,
  parentRunId: string,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  return (
    hasUnbrokenHandoffChain(host, sessionId, parentRunId, expected) &&
    ordinaryLiveParent(host, sessionId, expected!.runId, expected)
  )
}

export function isDrainingHandedOffSuccessor(
  host: ConversationRepositoryHost,
  sessionId: string,
  parentRunId: string,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  if (!hasUnbrokenHandoffChain(host, sessionId, parentRunId, expected)) return false
  if (ordinaryLiveParent(host, sessionId, expected!.runId, expected)) return true
  return Boolean(
    host.database.get(sql`
      SELECT 1 FROM agent_runs o
      WHERE o.id=${expected!.runId} AND o.session_id=${sessionId}
        AND o.agent_id='claude' AND o.role_id='lead' AND o.role_persistence='persistent'
        AND o.delegation_id IS NULL AND o.collaboration_task_id IS NULL
        AND o.collaboration_stage IS NULL AND o.fork_source_run_id IS NULL
        AND o.dispatch_phase='rejected' AND o.native_effects_state='pending'
        AND o.native_effects_reason='background_inherited'
        AND o.control_disposition<>'abandoned'
    `),
  )
}

export function provenBackgroundReader(
  host: ConversationRepositoryHost,
  sessionId: string,
  id: string,
) {
  const run = host.findRun(id)
  return (
    run?.sessionId === sessionId &&
    run.roleId === LEAD_ROLE_ID &&
    !run.delegationId &&
    !run.collaboration &&
    run.status === 'completed' &&
    run.nativeEffectsState === 'pending' &&
    run.controlDisposition === 'retained' &&
    !protectsWorkspace(
      workspaceEffect(
        run,
        !!host.database.get(
          sql`SELECT 1 FROM workspace_write_leases WHERE effect_run_id=${id} LIMIT 1`,
        ),
      ),
      physicalState(run.nativeEffectsState),
    )
  )
}

/** Recheck the observation supplied by Utility at the SQLite claim boundary. */
export function admitsDelegationBackground(
  host: ConversationRepositoryHost,
  member: Member,
  launchingWriter: boolean,
  expected?: ExpectedBackgroundHandoff,
): boolean {
  const { sessionId, parentRunId, fanoutBatchId } = member
  const parent = host.findRun(parentRunId)
  if (!parent || parent.nativeEffectsState === 'unknown') return false
  if (parent.nativeEffectsState !== 'pending') {
    if (!expected) return true
    if (
      launchingWriter ||
      !isConcurrentReadDelegation(member) ||
      !ordinaryHandedOffLiveOwner(host, sessionId, parentRunId, expected)
    )
      return false
    return !host.database.get(sql`
      SELECT 1 FROM agent_runs INDEXED BY agent_runs_session_unsettled_work_idx
      WHERE session_id=${sessionId} AND id<>${expected.runId}
        AND native_effects_state IN ('pending', 'unknown')
        AND fork_source_run_id IS NULL AND native_effects_state='pending'
        AND NOT (fanout_batch_id IS ${fanoutBatchId} AND fanout_batch_id IS NOT NULL
          AND turn_write_access='read_only' AND role_persistence='ephemeral_cold'
          AND status IN ('starting','running','recovering','completed'))
      LIMIT 1
    `)
  }
  if (launchingWriter) return !expected && provenBackgroundReader(host, sessionId, parentRunId)
  if (
    !expected ||
    !isConcurrentReadDelegation(member) ||
    !ordinaryLiveParent(host, sessionId, parentRunId, expected)
  )
    return false
  return !host.database.get(sql`
    SELECT 1 FROM agent_runs INDEXED BY agent_runs_session_unsettled_work_idx
    WHERE session_id=${sessionId} AND id<>${parentRunId}
      AND native_effects_state IN ('pending', 'unknown')
      AND fork_source_run_id IS NULL AND native_effects_state='pending'
      AND NOT (fanout_batch_id IS ${fanoutBatchId} AND fanout_batch_id IS NOT NULL
        AND turn_write_access='read_only' AND role_persistence='ephemeral_cold'
        AND status IN ('starting','running','recovering','completed'))
    LIMIT 1
  `)
}

export type ResumeRevertDisposition =
  | 'manual_retry'
  | 'defer_handoff'
  | 'defer_freshness'
  | 'yield_user'

export function handoffKey(target: ExpectedBackgroundHandoff): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.runId,
        target.executorId,
        target.nativeSessionId,
        target.bindingGeneration,
      ]),
    )
    .digest('hex')
}

/** The parent journal survives release, retry and changes of the selected batch member. */
export function claimHandoffDeferral(
  host: ConversationRepositoryHost,
  run: {
    id: string
    sessionId: string
    dispatchPhase: string | null
    nativeEffectsState: string | null
  },
  parentRunId: string,
  batchId: string,
  now: string,
): boolean {
  if (
    run.dispatchPhase !== 'not_sent' ||
    run.nativeEffectsState !== 'not_dispatched' ||
    host.hasCommittedUserStop(parentRunId)
  )
    return false
  const key = host.database.get<{ key: string | null }>(sql`
    SELECT json_extract(payload,'$.handoffKey') AS key FROM agent_event_journal
    WHERE run_id=${run.id} AND event_type='delegation.lead_resumed' LIMIT 1
  `)?.key
  if (!key) return false
  const previous = host.database.get(sql`
    SELECT 1 FROM agent_event_journal WHERE run_id=${parentRunId}
      AND event_type='delegation.handoff_deferred'
      AND json_extract(payload,'$.batchId')=${batchId}
      AND json_extract(payload,'$.handoffKey')=${key} LIMIT 1
  `)
  if (previous) return false
  appendAgentEvent(host.database, {
    sessionId: run.sessionId,
    runId: parentRunId,
    eventType: 'delegation.handoff_deferred',
    payload: JSON.stringify({ batchId, handoffKey: key, resumeRunId: run.id }),
    createdAt: now,
  })
  return true
}

export function listLiveBackgroundDelegationRoles(
  host: ConversationRepositoryHost,
  sessionId: string,
): {
  readonly waitingWriteRoleSlugs: string[]
  readonly runningReadOnlyRoleSlugs: string[]
} {
  const waitingRows = host.database.all<{ slug: string }>(sql`
    SELECT target_role_slug AS slug
    FROM role_delegations
    WHERE session_id = ${sessionId}
      AND capability = 'write'
      AND status IN ('queued_on_turn', 'approved')
      AND specialist_run_id IS NULL
    GROUP BY target_role_slug
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT 4
  `)
  const runningRows = host.database.all<{ slug: string }>(sql`
    SELECT target_role_slug AS slug
    FROM role_delegations
    WHERE session_id = ${sessionId}
      AND capability = 'read_only'
      AND status = 'running'
    GROUP BY target_role_slug
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT 16
  `)
  return {
    waitingWriteRoleSlugs: waitingRows.map((row) => row.slug),
    runningReadOnlyRoleSlugs: runningRows.map((row) => row.slug),
  }
}

/**
 * Converges unclaimed terminal delegation results whose parent Run lost live handoff authority
 * (e.g. parent background became `unknown` or was abandoned) so they cannot pin `pending_delegation`
 * permanently after unstarted siblings are cancelled.
 */
export function convergeInvalidatedParentDelegations(
  host: ConversationRepositoryHost,
  parentRunId: string,
  declineCode: RoleDelegationDeclineCode,
  pauseOnResumeFailure: (input: {
    readonly delegationId: string
    readonly reason: string
  }) => ConversationPatch | undefined,
): ConversationPatch | undefined {
  const parent = host.findRun(parentRunId)
  const shouldConverge =
    declineCode === 'background_effects_uncertain' || parent?.controlDisposition === 'abandoned'
  if (!shouldConverge) return undefined
  let lastPatch: ConversationPatch | undefined
  const cancelledClarification = host.database.transaction((transaction) => {
    const parkedLeadRows = transaction
      .select({
        id: roleDelegations.id,
        sessionId: roleDelegations.sessionId,
        fanoutBatchId: roleDelegations.fanoutBatchId,
      })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.parentRunId, parentRunId),
          eq(roleDelegations.status, 'running'),
          isNull(roleDelegations.resumeClaimedAt),
          sql`json_extract(${roleDelegations.clarificationJson}, '$.status') = 'pending_lead'`,
          sql`NOT EXISTS (
            SELECT 1 FROM agent_runs lr
            WHERE lr.session_id = ${roleDelegations.sessionId}
              AND lr.delegation_id = ${roleDelegations.id}
              AND lr.role_id = ${LEAD_ROLE_ID}
              AND (lr.status IN ('starting', 'running', 'recovering')
                OR coalesce(lr.native_effects_state, 'settled') = 'pending')
              AND lr.control_disposition <> 'abandoned'
          )`,
          sql`(
            ${roleDelegations.specialistRunId} IS NULL
            OR EXISTS (
              SELECT 1 FROM agent_runs sr
              WHERE sr.id = ${roleDelegations.specialistRunId}
                AND sr.status IN ('completed', 'failed', 'interrupted')
                AND coalesce(sr.native_effects_state, 'settled') NOT IN ('pending', 'unknown')
            )
          )`,
        ),
      )
      .all()
    if (parkedLeadRows.length === 0) return undefined
    const now = new Date().toISOString()
    const targetSessionId = parkedLeadRows[0]!.sessionId
    const affectedFanoutBatchId =
      parkedLeadRows.find((row) => row.fanoutBatchId !== null)?.fanoutBatchId ?? undefined
    const cancelledIds: string[] = []
    for (const row of parkedLeadRows) {
      const updated = transaction
        .update(roleDelegations)
        .set({
          approvalPromptJson: null,
          status: 'cancelled',
          clarificationJson: null,
          declineCode,
          resumeClaimedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(roleDelegations.id, row.id),
            ne(roleDelegations.status, 'cancelled'),
            isNull(roleDelegations.resumeClaimedAt),
          ),
        )
        .returning({ id: roleDelegations.id })
        .get()
      if (updated) cancelledIds.push(updated.id)
    }
    if (cancelledIds.length === 0) return undefined
    const currentTask = collaboration(host, targetSessionId)
    if (
      currentTask?.awaitingDelegationId &&
      cancelledIds.includes(currentTask.awaitingDelegationId)
    ) {
      currentTask.awaitingDelegationId = undefined
      currentTask.revision += 1
      saveCollaboration(host, currentTask)
    }
    return { sessionId: targetSessionId, fanoutBatchId: affectedFanoutBatchId }
  })
  if (cancelledClarification) {
    lastPatch = host.metadataPatch(cancelledClarification.sessionId, {
      fanoutBatchId: cancelledClarification.fanoutBatchId,
    })
  }
  const unclaimed = host.database
    .select({
      id: roleDelegations.id,
      sessionId: roleDelegations.sessionId,
      fanoutBatchId: roleDelegations.fanoutBatchId,
    })
    .from(roleDelegations)
    .where(
      and(
        eq(roleDelegations.parentRunId, parentRunId),
        inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
        isNull(roleDelegations.resumeClaimedAt),
        isNull(roleDelegations.resumeLeadRunId),
      ),
    )
    .all()
  if (unclaimed.length === 0) return lastPatch
  const reason =
    declineCode === 'background_effects_uncertain' ? 'background_work_unconfirmed' : declineCode
  const seenGroups = new Set<string>()
  for (const row of unclaimed) {
    const groupKey = row.fanoutBatchId ?? row.id
    if (seenGroups.has(groupKey)) continue
    seenGroups.add(groupKey)
    const patch = pauseOnResumeFailure({ delegationId: row.id, reason })
    if (patch) lastPatch = patch
  }
  return lastPatch
}
