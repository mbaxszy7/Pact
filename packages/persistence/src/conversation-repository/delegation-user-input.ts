import { and, eq, inArray, isNull, sql } from 'drizzle-orm'

import {
  MAX_DELEGATION_PATCH_ITEMS,
  supersededDelegationsSchema,
  type DelegateRoleResult,
  type CollaborationReceivedMetadata,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { conversationMessages, roleDelegations } from '../schema/index.js'
import { collaboration } from './collaboration-document-queries.js'
import { saveCollaboration } from './collaboration-stage-queries.js'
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

// Use the single pending receipt and the indexed message sequence, not wall time.
// The primary user-message identity excludes steering and hidden continuation turns.
export function hasSupersedingUserInputTx(
  tx: Transaction,
  sessionId: string,
  parentRunId: string,
): boolean {
  return Boolean(
    tx.get(supersedingUserInputQuery(sessionId, parentRunId)) ||
    tx.get(sql`SELECT 1 FROM result_deliveries rd JOIN sessions s ON s.id=rd.session_id
      JOIN agent_runs consumer ON consumer.id=rd.delivery_run_id
      WHERE rd.delivery_run_id=${parentRunId} AND rd.session_id=${sessionId}
        AND (rd.delivery_intent_revision<>s.intent_revision OR
          (consumer.run_purpose='delegation_synthesis' AND rd.intent_revision<>rd.delivery_intent_revision))
      LIMIT 1`),
  )
}

export function supersedingUserInputQuery(sessionId: string, parentRunId: string) {
  return sql`
    SELECT 1 FROM sessions s WHERE s.id = ${sessionId} AND s.parent_session_id IS NULL AND (
      EXISTS (
        SELECT 1 FROM collaboration_inputs i
        WHERE i.session_id = s.id AND i.state IN ('accepted','blocked')
          AND i.queue_state IN ('queued','paused','dispatching','unknown')
          AND json_extract(i.metadata_json,'$.originSideChat') IS NULL
          AND json_extract(i.metadata_json,'$.originCrossSession') IS NULL
          AND json_extract(i.metadata_json,'$.replyToDecision') IS NULL
          AND coalesce(json_extract(i.metadata_json,'$.replyIntentBasis.kind'),'') <> 'ask_only'
          AND coalesce(json_extract(i.metadata_json,'$.inTaskReview'),0) = 0
      ) OR EXISTS (
        SELECT 1 FROM agent_runs parent
        JOIN conversation_messages root ON root.id = parent.user_message_id
        JOIN conversation_messages m ON m.session_id = parent.session_id
          AND m.role = 'user' AND m.state = 'complete' AND m.sequence > root.sequence
        JOIN agent_runs r ON r.id = m.run_id AND r.user_message_id = m.id
        WHERE parent.id = ${parentRunId} AND parent.session_id = s.id
          AND r.session_id = s.id AND r.rowid > parent.rowid AND m.is_visible = 1
          AND m.origin_side_chat_json IS NULL AND m.origin_cross_session_json IS NULL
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

export function hasNewerIndependentUserTurnTx(
  transaction: Transaction,
  sessionId: string,
  rootUserMessageId: string,
  visibleOnly = false,
): boolean {
  const rootMsg = transaction
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, rootUserMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  if (!rootMsg) return false
  const newer = transaction
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.role, 'user'),
        ...(visibleOnly ? [eq(conversationMessages.isVisible, true)] : []),
        sql`${conversationMessages.sequence} > ${rootMsg.sequence}`,
        sql`(${conversationMessages.runId} IS NULL OR NOT EXISTS (
          SELECT 1 FROM agent_runs r_steer
          WHERE r_steer.id = ${conversationMessages.runId}
            AND r_steer.session_id = ${sessionId}
            AND r_steer.user_message_id = ${rootUserMessageId}
        ))`,
      ),
    )
    .limit(1)
    .get()
  return Boolean(newer)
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
