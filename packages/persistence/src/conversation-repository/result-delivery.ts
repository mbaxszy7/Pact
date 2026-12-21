import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'

import { isDelegationResult, type ResultDelivery } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { resultDeliveries, roleDelegations, sessions } from '../schema/index.js'
import { RunOperationConflictError } from './types.js'

type Tx = ConversationRepositoryHost['database']
type Member = Pick<
  typeof roleDelegations.$inferSelect,
  'sessionId' | 'parentRunId' | 'id' | 'status'
>

export function advanceIntent(tx: Tx, sessionId: string): void {
  tx.update(sessions)
    .set({ intentRevision: sql`${sessions.intentRevision}+1` })
    .where(eq(sessions.id, sessionId))
    .run()
}

export function getResultDelivery(tx: Tx, taskId: string): ResultDelivery | undefined {
  const result = tx
    .select()
    .from(resultDeliveries)
    .where(eq(resultDeliveries.taskId, taskId))
    .orderBy(desc(resultDeliveries.resultRevision))
    .limit(1)
    .get()
  if (result?.leadDeliveryState !== 'superseded') return result
  const partial = tx.get<{ paths: string }>(sql`SELECT e.partial_paths paths FROM role_delegations d
    JOIN workspace_review_evidence e ON e.run_id=d.specialist_run_id
    WHERE d.id=${taskId} AND d.status='cancelled' AND d.capability='write' AND e.partial_paths IS NOT NULL`)
  return partial ? { ...result, partialModifiedPaths: JSON.parse(partial.paths) } : result
}

// 0139 publishes new revisions at every terminal transition and confirms native receipts.
// Serialized wait-all selection still owns pauses. Only these exact revisions may move to a Run.
export function claimResultDeliveries(
  tx: Tx,
  members: readonly Member[],
  runId: string,
  intentRevision: number,
) {
  const results = members.filter(isDelegationResult)
  const first = results[0]
  if (!first) throw new RunOperationConflictError('No result is available for this Lead.')
  const claimed = tx
    .update(resultDeliveries)
    .set({
      leadDeliveryState: 'claimed',
      deliveryRunId: runId,
      deliveryIntentRevision: intentRevision,
    })
    .where(
      and(
        eq(resultDeliveries.sessionId, first.sessionId),
        eq(resultDeliveries.originRunId, first.parentRunId),
        inArray(
          resultDeliveries.taskId,
          results.map((r) => r.id),
        ),
        eq(resultDeliveries.leadDeliveryState, 'pending'),
        isNull(resultDeliveries.deliveryRunId),
      ),
    )
    .returning()
    .all()
  if (
    claimed.length !== results.length ||
    new Set(claimed.map((row) => row.taskId)).size !== results.length
  )
    throw new RunOperationConflictError('The selected delegation results are no longer pending.')
  return claimed
}

export function supersedeResults(tx: Tx, members: readonly Pick<Member, 'id'>[]) {
  if (!members.length) return
  tx.update(resultDeliveries)
    .set({ leadDeliveryState: 'superseded' })
    .where(
      and(
        inArray(
          resultDeliveries.taskId,
          members.map((row) => row.id),
        ),
        eq(resultDeliveries.leadDeliveryState, 'pending'),
      ),
    )
    .run()
}

// A whole-session stop revokes automatic delivery, including a claim made by a
// user turn. Accepted reports are immutable; a later native rejection cannot rearm a revoked row.
export function revokeOrdinaryDeliveries(tx: Tx, sessionId: string) {
  // Preserve the receipt owner while dispatch is uncertain. Later acceptance still wins.
  tx.run(sql`UPDATE result_deliveries SET revoked_at=${new Date().toISOString()}
    WHERE session_id=${sessionId} AND lead_delivery_state='unknown' AND revoked_at IS NULL AND delivery_run_id IN
      (SELECT id FROM agent_runs WHERE session_id=${sessionId} AND run_purpose='ordinary' AND role_id='lead'
       AND role_persistence='persistent' AND (status IN ('starting','running','recovering') OR native_effects_state='pending'
         OR (failure_kind='user_stopped' AND native_turn_id IS NULL AND native_outcome IS NULL
           AND id=(SELECT id FROM agent_runs WHERE session_id=${sessionId} AND role_id='lead' AND role_persistence='persistent'
             AND run_purpose='ordinary' ORDER BY rowid DESC LIMIT 1))))`)
  tx.run(sql`UPDATE result_deliveries SET lead_delivery_state='superseded',delivery_run_id=NULL,delivery_intent_revision=NULL
    WHERE session_id=${sessionId} AND lead_delivery_state='claimed' AND delivery_run_id IN
      (SELECT id FROM agent_runs WHERE session_id=${sessionId} AND run_purpose='ordinary' AND role_id='lead' AND role_persistence='persistent')`)
}

// Call only after the existing native unsent proof and Stop revocation checks.
export function recoverResultDeliveries(tx: Tx, runId: string, retryable: readonly string[]) {
  const eligible = retryable.length ? inArray(resultDeliveries.taskId, [...retryable]) : sql`0`
  tx.update(resultDeliveries)
    .set({
      deliveryRunId: null,
      deliveryIntentRevision: null,
      leadDeliveryState: sql`CASE WHEN revoked_at IS NULL AND ${eligible} THEN 'pending' ELSE 'superseded' END`,
    })
    .where(
      and(
        eq(resultDeliveries.deliveryRunId, runId),
        inArray(resultDeliveries.leadDeliveryState, ['claimed', 'unknown']),
      ),
    )
    .run()
}

export function hasAcceptedDelivery(tx: Tx, runId: string) {
  return !!tx
    .select({ id: resultDeliveries.taskId })
    .from(resultDeliveries)
    .where(
      and(
        eq(resultDeliveries.deliveryRunId, runId),
        eq(resultDeliveries.leadDeliveryState, 'accepted'),
      ),
    )
    .limit(1)
    .get()
}
