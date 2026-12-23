import { sql, type SQL } from 'drizzle-orm'

import { LEAD_ROLE_ID, type ExpectedBackgroundHandoff } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { forkBlocksInput } from '../conversation-fork.js'
import { isPersistentTurnNotSupersededSql } from '../native-presence-metadata.js'
import { agentRuns } from '../schema/index.js'
import { confirmedWriteRisk } from './delegation-approval-prompt.js'
import {
  ordinaryHandedOffLiveOwner,
  provenBackgroundReader,
  synthesisPeerSql,
} from './delegation-background.js'
import { liveLeadBackground } from './native-control-queries.js'

export type NativeRecoveryBlockMode =
  | 'strict'
  | 'interactive_send'
  | 'live_background_queue'
  | 'delegated_read_only'
  | 'delegated_write'
  | 'delegation_lead_resume'

export interface NativeRecoveryScope {
  readonly activeReaderIds?: readonly string[] | undefined
  readonly liveSynthesisId?: string | undefined
  readonly liveWriterId?: string | undefined
  readonly liveReaderIds?: readonly string[] | undefined
  readonly ignoreFanoutBatchId?: string | null | undefined
  readonly parentRunId?: string | undefined
  readonly fanoutBatchId?: string | null | undefined
  readonly expectedHandoff?: ExpectedBackgroundHandoff | undefined
  readonly readOnlyLead?: boolean | undefined
  readonly approvedDelegationId?: string | undefined
}

// Keep the outer candidate set identical to agent_runs_native_quit_unsettled_idx.
// Each consumer narrows it without losing possibly delivered turns with no outcome.
export function unsettledNativeRunSql(sessionId: string) {
  return sql`${agentRuns.sessionId} = ${sessionId} AND ${agentRuns.forkSourceRunId} IS NULL
    AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
      OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
      OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))`
}

// Cold specialists and clarification turns can inherit a workflow through their
// delegation parent without carrying collaboration_task_id on the child row.
function isolatedColdHistorySql(scope: NativeRecoveryScope) {
  return sql`(
    role_persistence = 'ephemeral_cold' AND turn_write_access = 'read_only'
    AND status IN ('completed','failed','interrupted') AND coalesce(native_effects_state, 'settled') <> 'pending'
    AND id IS NOT ${scope.parentRunId ?? null}
    AND (${scope.fanoutBatchId ?? null} IS NULL OR fanout_batch_id IS NOT ${scope.fanoutBatchId ?? null})
    AND NOT EXISTS (
      SELECT 1 FROM collaboration_tasks t
      WHERE t.session_id = agent_runs.session_id AND t.active = 1
        AND coalesce(json_extract(t.state_json, '$.status'), '') <> 'complete'
        AND json_extract(t.state_json, '$.ending') IS NULL
        AND t.id = agent_runs.collaboration_task_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM role_delegations d
      LEFT JOIN agent_runs parent ON parent.id = d.parent_run_id
      WHERE d.session_id = agent_runs.session_id
        AND d.id IN (agent_runs.delegation_id, (
          SELECT linked.id FROM role_delegations linked
          WHERE linked.specialist_run_id = agent_runs.id LIMIT 1
        ))
        AND (d.parent_run_id = ${scope.parentRunId ?? null}
          OR d.fanout_batch_id = ${scope.fanoutBatchId ?? null}
          OR EXISTS (
            SELECT 1 FROM collaboration_tasks t
            WHERE t.session_id = d.session_id AND t.active = 1
              AND coalesce(json_extract(t.state_json, '$.status'), '') <> 'complete'
              AND json_extract(t.state_json, '$.ending') IS NULL
              AND t.id = parent.collaboration_task_id
          ))
    )
  )`
}

export function recoveryBlockingRunQuery(
  sessionId: string,
  mode: NativeRecoveryBlockMode,
  scope: NativeRecoveryScope,
  handoffRunId?: string,
  confirmed?: { readonly roleId: string; readonly generation: number },
) {
  const retired = sql`role_id <> ${LEAD_ROLE_ID} AND NOT EXISTS (
    SELECT 1 FROM session_roles r WHERE r.session_id = agent_runs.session_id
      AND r.id = agent_runs.role_id AND r.retired_at IS NULL
  )`
  const live = sql`(native_effects_state = 'pending' OR status IN ('starting','running','recovering'))`
  let blocker: SQL
  switch (mode) {
    case 'live_background_queue':
      blocker = sql`(${retired}) AND ${live}`
      break
    case 'interactive_send':
      blocker = sql`((${retired}) AND ${live}) OR (
        role_persistence = 'ephemeral_cold' AND native_effects_state = 'pending'
        AND status IN ('completed', 'failed', 'interrupted', 'recovering')
      )`
      break
    case 'delegated_read_only': {
      const batch = scope.ignoreFanoutBatchId ?? scope.fanoutBatchId
      blocker = sql`((${retired}) AND ${live}) OR (
        native_effects_state = 'pending'
        ${handoffRunId ? sql`AND id <> ${handoffRunId}` : sql``}
        ${
          scope.parentRunId
            ? sql`AND NOT (role_id='lead' AND role_persistence='persistent' AND run_purpose='ordinary'
          AND collaboration_task_id IS NULL AND delegation_id IS NULL AND status IN ('starting','running')
          AND EXISTS(SELECT 1 FROM agent_runs parent WHERE parent.id=${scope.parentRunId} AND parent.session_id=${sessionId} AND parent.collaboration_task_id IS NULL))`
            : sql``
        }
        ${batch ? sql`AND (fanout_batch_id IS NOT ${batch} OR turn_write_access <> 'read_only' OR role_persistence <> 'ephemeral_cold')` : sql``}
      )`
      break
    }
    case 'strict':
    case 'delegated_write':
    case 'delegation_lead_resume': {
      const allowHistoricalPersistentUnknown =
        mode === 'delegation_lead_resume' && Boolean(scope.readOnlyLead) && !handoffRunId
      blocker = sql`(
        role_persistence = 'ephemeral_cold'
        ${mode === 'strict' ? sql`` : sql`AND NOT ${isolatedColdHistorySql(scope)}`}
      ) OR (
        role_persistence = 'persistent'
        ${handoffRunId ? sql`AND id <> ${handoffRunId}` : sql``}
        AND (${live} ${
          allowHistoricalPersistentUnknown
            ? sql``
            : sql`OR (
          ${
            confirmed
              ? sql`NOT (role_id = ${confirmed.roleId} AND binding_generation = ${confirmed.generation}) AND`
              : sql``
          }
          NOT EXISTS (
            SELECT 1 FROM native_agent_contexts c WHERE c.session_id = agent_runs.session_id
              AND c.role_id = agent_runs.role_id AND c.binding_generation > agent_runs.binding_generation
          )
          AND ${isPersistentTurnNotSupersededSql()}
        )`
        })
      )`
      break
    }
  }
  if (
    (mode === 'delegation_lead_resume' && scope.activeReaderIds?.length) ||
    (mode === 'delegated_read_only' && scope.liveSynthesisId)
  ) {
    blocker = sql`((${blocker}) OR ${live} OR (fanout_batch_id=${scope.fanoutBatchId ?? null}
      AND native_effects_state='unknown')) AND NOT (${synthesisPeerSql(scope)} AND NOT (${retired}))`
  }
  return sql`
    SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
    WHERE ${unsettledNativeRunSql(sessionId)}
      AND (control_disposition <> 'abandoned' OR native_effects_state = 'pending')
      ${
        mode === 'delegated_read_only' && !scope.liveSynthesisId && scope.liveWriterId
          ? sql`AND NOT (
        id=${scope.liveWriterId} AND role_id<>'lead' AND role_capability='write' AND turn_write_access='write'
        AND status IN ('starting','running') AND native_effects_state<>'unknown' AND control_disposition='retained'
        AND collaboration_task_id IS NULL AND fanout_batch_id IS NULL
        AND EXISTS(SELECT 1 FROM workspace_write_leases l WHERE l.run_id=agent_runs.id AND l.session_id=agent_runs.session_id AND l.effect_run_id IS NULL))`
          : sql``
      }
      ${mode === 'delegated_write' ? sql`AND NOT (run_purpose='delegated_specialist' AND role_persistence='ephemeral_cold' AND turn_write_access='read_only' AND role_capability IS 'read_only' AND status IN ('starting','running') AND collaboration_task_id IS NULL)` : sql``}
      ${
        (mode === 'interactive_send' || mode === 'delegated_write') && scope.liveReaderIds?.length
          ? sql`AND NOT (
        id IN (${sql.join(
          scope.liveReaderIds.map((id) => sql`${id}`),
          sql`, `,
        )})
        AND run_purpose='delegated_specialist' AND delegation_id IS NOT NULL AND role_id<>'lead'
        AND role_persistence='ephemeral_cold' AND turn_write_access='read_only' AND role_capability IS 'read_only'
        AND status='completed' AND dispatch_phase='ended' AND native_outcome IS 'completed'
        AND native_effects_state='pending' AND control_disposition='retained' AND collaboration_task_id IS NULL
        AND NOT (${retired})
      )`
          : sql``
      }
      AND (${blocker})
    LIMIT 1
  `
}

export function nativeRecoveryBlocksInput(
  repo: ConversationRepositoryHost,
  sessionId: string,
  mode: NativeRecoveryBlockMode,
  scope: NativeRecoveryScope = {},
): boolean {
  const db = repo.database
  if (forkBlocksInput(db, sessionId)) return true
  const confirmed =
    mode === 'delegated_write' && scope.approvedDelegationId && scope.parentRunId
      ? confirmedWriteRisk(repo, sessionId, scope.approvedDelegationId, scope.parentRunId)
      : undefined
  const conservative =
    mode === 'strict' || mode === 'delegated_write' || mode === 'delegation_lead_resume'
  // A retired role may retain a passive recovery card. Its live operations,
  // permissions and durable run evidence are independent barriers.
  if (
    db.get(sql`
    SELECT 1 FROM native_agent_contexts c
    LEFT JOIN session_roles r ON r.session_id = c.session_id AND r.id = c.role_id AND r.retired_at IS NULL
    WHERE c.session_id = ${sessionId} AND (
      c.continuation_state IN ('checking','rebuilding')
      OR (c.role_id <> ${LEAD_ROLE_ID} AND r.id IS NULL AND (
        c.continuation_state IN ('responding','waiting_user')
        OR coalesce(c.permission_requests_json, '[]') <> '[]'
      ))
      ${
        conservative
          ? sql`OR (c.continuation_state = 'recovery_required'
        AND (c.role_id = ${LEAD_ROLE_ID} OR r.id IS NOT NULL)
        ${
          confirmed
            ? sql`AND NOT (c.role_id = ${confirmed.roleId}
          AND c.binding_generation = ${confirmed.generation} AND c.state <> 'missing'
          AND coalesce(c.permission_requests_json, '[]') = '[]')`
            : sql``
        })`
          : sql``
      }
    ) LIMIT 1
  `)
  )
    return true
  if (
    db.get(sql`
    SELECT 1 FROM native_rebuild_operations INDEXED BY native_rebuild_operations_one_pending_idx
    WHERE session_id = ${sessionId} AND stage IN ('preparing','creating','seeding','unconfirmed')
      ${conservative ? sql`` : sql`AND stage <> 'unconfirmed'`}
    UNION ALL
    SELECT 1 FROM native_rebuild_operations INDEXED BY native_rebuild_operations_unsettled_work_idx
    WHERE session_id = ${sessionId} AND native_work_state IN ('pending','unknown')
      ${conservative ? sql`AND (native_work_state = 'pending' OR stage <> 'superseded')` : sql`AND native_work_state = 'pending'`}
    LIMIT 1
  `)
  )
    return true
  const handoff = scope.expectedHandoff
  const handoffRunId =
    mode === 'delegated_write' &&
    scope.parentRunId &&
    provenBackgroundReader(repo, sessionId, scope.parentRunId)
      ? scope.parentRunId
      : mode === 'delegated_read_only' &&
          handoff &&
          scope.parentRunId &&
          ((handoff.runId === scope.parentRunId &&
            liveLeadBackground(repo, sessionId, handoff.runId, handoff)) ||
            ordinaryHandedOffLiveOwner(repo, sessionId, scope.parentRunId, handoff))
        ? handoff.runId
        : mode === 'delegation_lead_resume' &&
            handoff &&
            handoff.runId === scope.parentRunId &&
            liveLeadBackground(repo, sessionId, handoff.runId, handoff)
          ? handoff.runId
          : undefined
  return Boolean(db.get(recoveryBlockingRunQuery(sessionId, mode, scope, handoffRunId, confirmed)))
}

export function clearPassiveLeadRecoveryForManualResumeTx(
  db: ConversationRepositoryHost['database'],
  sessionId: string,
  now: string,
): void {
  db.run(sql`
    UPDATE native_agent_contexts
    SET continuation_state = 'ready', recovery_reason = NULL, recovery_action = NULL,
        recovery_failure_kind = NULL, recovery_failure_message = NULL, updated_at = ${now}
    WHERE session_id = ${sessionId} AND role_id = ${LEAD_ROLE_ID}
      AND state = 'active' AND continuation_state = 'recovery_required'
  `)
}
