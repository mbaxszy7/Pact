import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'

import {
  LEAD_ROLE_ID,
  MAX_DELEGATION_PATCH_ITEMS,
  MAX_READ_ONLY_DELEGATIONS_PER_TURN,
  supersededDelegationsSchema,
  type DelegateRoleResult,
  type CollaborationReceivedMetadata,
  type ExpectedBackgroundHandoff,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  hasCompletedBackgroundReport,
  hasCompletedLeadDelegationHandoffForSessionIssue,
  hasCompletedRunOutput,
} from '../conversation-output-snapshots.js'
import { roleDelegations } from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
import { strictFrozenResumeSql } from './native-control-queries.js'
import { RunOperationConflictError } from './types.js'

type Transaction = ConversationRepositoryHost['database']

// Shared with targeted parent Stop. A specialist claim is irreversible even if
// the delegation later returns to an approval or clarification state.
export function unstartedWriteFilter(sessionId: string, parentRunId?: string) {
  return and(
    eq(roleDelegations.sessionId, sessionId),
    parentRunId !== undefined ? eq(roleDelegations.parentRunId, parentRunId) : undefined,
    eq(roleDelegations.capability, 'write'),
    inArray(roleDelegations.status, ['queued_on_turn', 'awaiting_approval', 'approved']),
    isNull(roleDelegations.specialistRunId),
    sql`coalesce(json_extract(${roleDelegations.clarificationJson}, '$.status'), '') NOT IN ('pending_user','pending_lead')`,
  )
}

export function supersedeUnstartedWriteDelegationsForUserInputTx(
  host: ConversationRepositoryHost,
  tx: Transaction,
  sessionId: string,
  now: string,
  scope?: { parentRunId?: string; anchorRunId?: string | undefined },
) {
  const filter = unstartedWriteFilter(sessionId, scope?.parentRunId)
  // Revoke every matching grant. Bound only the presentation of those grants,
  // prioritizing the queue anchor even if historical rows span several turns.
  const rows = tx
    .select({ id: roleDelegations.id, roleSlug: roleDelegations.targetRoleSlug })
    .from(roleDelegations)
    .where(filter)
    .orderBy(
      sql`${roleDelegations.parentRunId} IS ${scope?.anchorRunId ?? null} DESC`,
      sql`${roleDelegations.createdAt} DESC`,
      roleDelegations.id,
    )
    .limit(MAX_DELEGATION_PATCH_ITEMS)
    .all()
  if (!rows.length) return undefined
  const cancelledRows = tx
    .update(roleDelegations)
    .set({
      approvalPromptJson: null,
      status: 'cancelled',
      declineCode: 'superseded_by_user_input',
      resumeClaimedAt: now,
      updatedAt: now,
    })
    .where(filter)
    .returning({ id: roleDelegations.id })
    .all()
  if (cancelledRows.length < rows.length)
    throw new RunOperationConflictError('Write delegation authorization changed.')
  const task = collaboration(host, sessionId)
  if (
    task?.awaitingDelegationId &&
    cancelledRows.some((row) => row.id === task.awaitingDelegationId)
  ) {
    saveCollaboration(host, {
      ...task,
      awaitingDelegationId: undefined,
      revision: task.revision + 1,
    })
  }
  return {
    supersededWriteDelegationIds: rows.map((row) => row.id),
    supersededDelegations: supersededDelegationsSchema.parse(
      rows.map(({ roleSlug }) => ({
        roleSlug,
        status: 'cancelled',
        reason: 'superseded_by_user_input',
        started: false,
      })),
    ),
  }
}

function pendingMainInputExistsSql(sessionId: string | SQL) {
  return sql`EXISTS (
    SELECT 1 FROM collaboration_inputs i
    WHERE i.session_id = ${sessionId} AND i.state IN ('accepted','blocked')
      AND i.queue_state IN ('queued','paused','dispatching','unknown')
      AND json_extract(i.metadata_json,'$.originCrossSession') IS NULL
      AND json_extract(i.metadata_json,'$.replyToDecision') IS NULL
      AND coalesce(json_extract(i.metadata_json,'$.replyIntentBasis.kind'),'') <> 'ask_only'
      AND coalesce(json_extract(i.metadata_json,'$.inTaskReview'),0) = 0
  )`
}

export function hasPendingMainInputTx(tx: Transaction, sessionId: string): boolean {
  return Boolean(tx.get(sql`SELECT 1 WHERE ${pendingMainInputExistsSql(sessionId)}`))
}

type LeadBinding = { bindingGeneration: number; nativeSessionId: string }

function completedLeadSql(
  leadAgentId: string,
  lead: LeadBinding,
  verifiedLiveOwner?: ExpectedBackgroundHandoff,
) {
  const liveOwner = verifiedLiveOwner
    ? sql`OR (r.id=${verifiedLiveOwner.runId} AND r.native_effects_state='pending'
        AND r.executor_id=${verifiedLiveOwner.executorId}
        AND r.native_session_id=${verifiedLiveOwner.nativeSessionId}
        AND r.binding_generation=${verifiedLiveOwner.bindingGeneration})`
    : sql``
  return sql`r.role_id=${LEAD_ROLE_ID} AND r.role_persistence='persistent'
    AND r.control_disposition='retained' AND r.status='completed'
    AND r.failure_kind IS NULL AND NOT EXISTS (
      SELECT 1 FROM agent_event_journal e WHERE e.run_id=r.id AND e.event_type='pact.output_unavailable'
    )
    AND r.dispatch_phase='ended' AND r.native_outcome='completed'
    AND r.native_turn_id IS NOT NULL AND (r.native_effects_state='settled' ${liveOwner})
    AND r.agent_id=${leadAgentId} AND r.binding_generation=${lead.bindingGeneration}
    AND r.native_session_id=${lead.nativeSessionId}`
}

function hasHandledDelegationHandoffTx(
  tx: Transaction,
  sessionId: string,
  rootRunId: string,
  completedLead: SQL,
  depth = 0,
  seen = new Set<string>(),
): boolean {
  if (depth >= 4 || seen.has(rootRunId)) return false
  seen.add(rootRunId)
  if (!hasCompletedLeadDelegationHandoffForSessionIssue(tx, rootRunId)) return false
  const rows = tx.all<{ status: string; resumeLeadRunId: string | null }>(sql`
    SELECT status, resume_lead_run_id resumeLeadRunId FROM role_delegations
    WHERE session_id=${sessionId} AND parent_run_id=${rootRunId}
    LIMIT ${MAX_READ_ONLY_DELEGATIONS_PER_TURN + 1}`)
  if (!rows.length || rows.length > MAX_READ_ONLY_DELEGATIONS_PER_TURN) return false
  const resumedIds = new Set<string>()
  let pending = false
  let unclaimedFailure = false
  for (const { status, resumeLeadRunId } of rows) {
    if (resumeLeadRunId) resumedIds.add(resumeLeadRunId)
    if (
      ['queued_on_turn', 'awaiting_approval', 'approved', 'running'].includes(status) ||
      (status === 'completed' && resumeLeadRunId === null)
    )
      pending = true
    if ((status === 'failed' || status === 'declined') && resumeLeadRunId === null)
      unclaimedFailure = true
  }
  if (!resumedIds.size) return pending
  if (unclaimedFailure && !pending) return false

  for (const nextRunId of resumedIds) {
    if (
      !tx.get(sql`SELECT 1 FROM agent_runs r
      WHERE r.session_id=${sessionId} AND r.id=${nextRunId}
        AND ${completedLead}`)
    )
      return false
    if (
      !hasCompletedRunOutput(tx, nextRunId) &&
      !hasCompletedBackgroundReport(tx, nextRunId) &&
      !hasHandledDelegationHandoffTx(tx, sessionId, nextRunId, completedLead, depth + 1, seen)
    )
      return false
  }
  return true
}

export function areInterveningMainInputsHandledByCurrentLeadTx(
  tx: Transaction,
  {
    sessionId,
    parentRunId,
    rootUserMessageId,
    leadAgentId,
    expectedHandoff,
  }: {
    sessionId: string
    parentRunId: string
    rootUserMessageId: string
    leadAgentId: string
    expectedHandoff?: ExpectedBackgroundHandoff | undefined
  },
): boolean {
  const lead = tx.get<
    LeadBinding & { rootSequence: number; parentRowid: number }
  >(sql`SELECT m.sequence rootSequence, p.rowid parentRowid,
      n.binding_generation bindingGeneration, n.native_session_id nativeSessionId
    FROM conversation_messages m
    JOIN agent_runs p ON p.id=${parentRunId} AND p.session_id=m.session_id
    JOIN native_agent_contexts n ON n.session_id=m.session_id AND n.role_id=${LEAD_ROLE_ID}
    WHERE m.id=${rootUserMessageId} AND m.session_id=${sessionId}
      AND n.state='active' AND n.continuation_state='ready'
      AND n.agent_id=${leadAgentId} AND n.native_session_id IS NOT NULL`)
  if (!lead) return false
  // Resume already proved this owner in this transaction. Reuse the same proof at every depth.
  const completedLead = completedLeadSql(leadAgentId, lead, expectedHandoff)

  // Bound the message window before classifying it. A hidden message or missing Run
  // must remain in the window even when an earlier turn was handled successfully.
  const messages = tx.all<{
    runId: string | null
    skipped: number | null
    verified: number | null
    afterParent: number | null
  }>(sql`
    SELECT r.id runId, (r.user_message_id=m.id AND (
      (r.collaboration_task_id IS NOT NULL AND (r.collaboration_stage IN ('reply','plan_review')
        OR (r.collaboration_stage='code_review' AND NOT EXISTS (
          SELECT 1 FROM collaboration_tasks t WHERE t.id=r.collaboration_task_id
            AND json_extract(t.state_json,'$.taskMessageId')=m.id
        ))))
      OR r.reexecuted_from_run_id IS NOT NULL OR r.fork_source_run_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM agent_event_journal j
        WHERE j.run_id=r.id AND j.session_id=r.session_id AND j.event_type='user.message'
          AND (json_extract(j.payload,'$.resendFreshFromRunId') IS NOT NULL
            OR json_extract(j.payload,'$.askOnly') IS 1
            OR json_extract(j.payload,'$.replyToDecision') IS NOT NULL))
    )) skipped,
    (r.rowid>=${lead.parentRowid}) afterParent,
    (coalesce(m.route_kind,'primary')<>'all' AND m.route_pending_agent_id IS NULL
      AND r.run_purpose='ordinary' AND r.collaboration_task_id IS NULL
      AND r.delegation_id IS NULL AND r.fork_source_run_id IS NULL
      AND ${completedLead}
      AND (r.user_message_id=m.id OR EXISTS (
        SELECT 1 FROM conversation_queue_operations o INDEXED BY conversation_queue_operations_run_idx
        WHERE o.target_run_id=r.id
          AND o.message_id=m.id AND o.kind='steer' AND o.state='consumed'
      ))) verified
    FROM (
      SELECT id, run_id, is_visible, state, route_kind, route_pending_agent_id FROM conversation_messages
      WHERE session_id=${sessionId} AND role='user' AND sequence>${lead.rootSequence}
        AND id<>${rootUserMessageId}
        AND origin_cross_session_json IS NULL AND source_message_id IS NULL
      ORDER BY sequence ASC LIMIT 65
    ) m LEFT JOIN agent_runs r ON r.id=m.run_id AND r.session_id=${sessionId}
      AND m.is_visible=1 AND m.state='complete' AND m.run_id<>''`)
  if (!messages.length || messages.length > 64) return false
  // A primary message and its consumed steers share one completion proof.
  const verifiedRuns = new Set<string>()
  let afterParentCount = 0
  for (const { runId, skipped, verified, afterParent } of messages) {
    if (skipped === 1) continue
    if (verified !== 1 || !runId) return false
    if (verifiedRuns.has(runId)) continue
    if (
      !hasCompletedRunOutput(tx, runId) &&
      !hasCompletedBackgroundReport(tx, runId) &&
      !hasHandledDelegationHandoffTx(tx, sessionId, runId, completedLead)
    )
      return false
    verifiedRuns.add(runId)
    if (afterParent === 1) afterParentCount++
  }
  return verifiedRuns.size > 0 && afterParentCount > 0
}

export function hasSupersedingUserInputTx(
  tx: Transaction,
  sessionId: string,
  parentRunId: string,
): boolean {
  if (tx.get(supersedingUserInputQuery(sessionId, parentRunId))) return true
  const bound = sql`rd.delivery_run_id=${parentRunId} AND rd.session_id=${sessionId}`
  return Boolean(
    tx.get(sql`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM result_deliveries rd JOIN sessions s ON s.id=rd.session_id
      WHERE ${bound} AND rd.delivery_intent_revision IS NOT s.intent_revision)
    OR (EXISTS (SELECT 1 FROM agent_runs WHERE id=${parentRunId}
          AND session_id=${sessionId} AND run_purpose='delegation_synthesis')
      AND (NOT EXISTS (SELECT 1 FROM result_deliveries rd WHERE ${bound})
        OR coalesce((SELECT ${strictFrozenResumeSql} FROM agent_event_journal j
          WHERE j.run_id=${parentRunId} AND j.session_id=${sessionId}
            AND j.event_type='delegation.lead_resumed' LIMIT 1),1)))`),
  )
}

export function supersedingUserInputQuery(sessionId: string, parentRunId: string) {
  return sql`
    SELECT 1 FROM sessions s WHERE s.id = ${sessionId} AND s.parent_session_id IS NULL AND (
      ${pendingMainInputExistsSql(sql`s.id`)} OR EXISTS (
        SELECT 1 FROM agent_runs parent
        JOIN conversation_messages root ON root.id = parent.user_message_id
        JOIN conversation_messages m ON m.session_id = parent.session_id
          AND m.role = 'user' AND m.state = 'complete' AND m.sequence > root.sequence
        JOIN agent_runs r ON r.id = m.run_id AND r.user_message_id = m.id
        WHERE parent.id = ${parentRunId} AND parent.session_id = s.id
          AND r.session_id = s.id AND r.rowid > parent.rowid AND m.is_visible = 1
          AND m.origin_cross_session_json IS NULL
          AND m.source_message_id IS NULL AND r.delegation_id IS NULL
          AND (r.collaboration_task_id IS NULL OR coalesce(r.collaboration_stage,'') NOT IN ('reply','plan_review','code_review'))
          AND r.reexecuted_from_run_id IS NULL
          AND r.fork_source_run_id IS NULL AND NOT EXISTS (
            SELECT 1 FROM agent_event_journal ev WHERE ev.run_id = r.id AND ev.event_type = 'user.message'
              AND json_extract(ev.payload, '$.resendFreshFromRunId') IS NOT NULL
          )
      )
    )`
}

export const supersededWriteRejection = {
  ok: false,
  code: 'turn_superseded',
  declineCode: 'superseded_by_user_input',
  message: 'A newer user instruction superseded this write delegation.',
  nextStep: 'Wait for the new instruction before proposing changes.',
} as const satisfies DelegateRoleResult

export function newerIndependentUserTurnSql(
  sessionId: string | SQL,
  rootUserMessageId: string | SQL,
  visibleOnly: boolean,
) {
  return sql`EXISTS (
    SELECT 1 FROM conversation_messages root
    JOIN conversation_messages m ON m.session_id=root.session_id AND m.sequence>root.sequence
    WHERE root.id=${rootUserMessageId} AND root.session_id=${sessionId} AND m.role='user'
      ${visibleOnly ? sql`AND m.is_visible=1` : sql``}
      AND NOT EXISTS (SELECT 1 FROM agent_runs r_steer WHERE r_steer.id=m.run_id
        AND r_steer.session_id=root.session_id AND r_steer.user_message_id=root.id)
  )`
}

export function hasNewerIndependentUserTurnTx(
  transaction: Transaction,
  sessionId: string,
  rootUserMessageId: string,
  visibleOnly = false,
): boolean {
  return Boolean(
    transaction.get(
      sql`SELECT 1 WHERE ${newerIndependentUserTurnSql(sessionId, rootUserMessageId, visibleOnly)}`,
    ),
  )
}

// Only host-confirmed cancellations can enter the trusted Lead prompt. Dispatch
// may follow a restart, so verify the stored receipt against the original rows.
export function verifiedSupersededDelegationsTx(
  tx: Transaction,
  sessionId: string,
  metadata: CollaborationReceivedMetadata | undefined,
) {
  const ids = metadata?.supersededWriteDelegationIds
  const facts = metadata?.supersededDelegations
  if (!ids && !facts) return undefined
  if (ids?.length && facts?.length === ids.length) {
    const rows = tx
      .select({ id: roleDelegations.id, slug: roleDelegations.targetRoleSlug })
      .from(roleDelegations)
      .where(
        and(
          eq(roleDelegations.sessionId, sessionId),
          inArray(roleDelegations.id, ids),
          eq(roleDelegations.capability, 'write'),
          eq(roleDelegations.status, 'cancelled'),
          eq(roleDelegations.declineCode, 'superseded_by_user_input'),
          isNull(roleDelegations.specialistRunId),
        ),
      )
      .all()
    if (
      rows.length === ids.length &&
      ids.every((id, index) =>
        rows.some((row) => row.id === id && row.slug === facts[index]?.roleSlug),
      )
    )
      return facts
  }
  throw new RunOperationConflictError('The queued delegation receipt could not be confirmed.')
}

export function cancelSupersededWriteTx(
  host: ConversationRepositoryHost,
  tx: Transaction,
  row: typeof roleDelegations.$inferSelect,
) {
  if (
    row.capability !== 'write' ||
    row.specialistRunId !== null ||
    (!hasSupersedingUserInputTx(tx, row.sessionId, row.parentRunId) &&
      !tx.get(
        sql`SELECT 1 FROM sessions WHERE id=${row.sessionId} AND intent_revision<>${row.intentRevision}`,
      ))
  )
    return undefined
  const cancelled = supersedeUnstartedWriteDelegationsForUserInputTx(
    host,
    tx,
    row.sessionId,
    new Date().toISOString(),
    { parentRunId: row.parentRunId },
  )
  if (!cancelled?.supersededWriteDelegationIds.includes(row.id)) return undefined
  return tx.select().from(roleDelegations).where(eq(roleDelegations.id, row.id)).get()
}
