import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  cancelTaskInputSchema,
  cancelTaskResultSchema,
  listActiveTasksResultSchema,
  listTaskResultsResultSchema,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  normalizeDelegationOutcomeKind,
  taskResultStatusSchema,
  TASK_CONTROL_LIMIT,
  TASK_LIST_MAX_BYTES,
  type ListTaskResultsResult,
  type ReadTaskResultInput,
  type TaskCursor,
  type CancelTaskInput,
  type CancelTaskResult,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { roleDelegations } from '../schema/index.js'
import { truncateUtf16Safe } from './helpers.js'
import {
  readAssistantSection,
  readAssistantSectionAsync,
  type AnswerCheckpoints,
} from './message-queries.js'
import { noNewerPersistentLead, synthesisBatchSql } from './native-control-queries.js'
import { RunOperationConflictError, TaskResultRangeError } from './types.js'

type DB = ConversationRepositoryHost['database']
const live = sql`status IN ('starting','running','recovering') AND control_disposition<>'abandoned' AND fork_source_run_id IS NULL`
const reader = sql`run_purpose='delegated_specialist' AND delegation_id IS NOT NULL AND role_id<>'lead'
  AND role_persistence='ephemeral_cold' AND coalesce(role_capability,'')='read_only' AND turn_write_access='read_only'
  AND collaboration_task_id IS NULL AND EXISTS (
    SELECT 1 FROM role_delegations d JOIN agent_runs p ON p.id=d.parent_run_id
    WHERE d.id=agent_runs.delegation_id AND d.session_id=agent_runs.session_id AND d.specialist_run_id=agent_runs.id
    AND p.collaboration_task_id IS NULL AND p.fork_source_run_id IS NULL)`
export function hasConflictingActiveRun(
  db: DB,
  sessionId: string,
  ordinaryLead: boolean,
  readOnly = false,
) {
  return !!db.get(sql`SELECT 1 FROM agent_runs WHERE session_id=${sessionId} AND ${live}
    ${ordinaryLead ? sql`AND (NOT (${reader} ${readOnly ? sql`OR (role_id<>'lead' AND role_capability='write' AND turn_write_access='write' AND collaboration_task_id IS NULL AND fanout_batch_id IS NULL AND run_purpose IN ('ordinary','delegated_specialist'))` : sql``}) OR status='recovering')` : sql``} LIMIT 1`)
}

export function hasActivePeer(db: DB, sessionId: string, id: string) {
  return !!db.get(
    sql`SELECT 1 FROM agent_runs WHERE session_id=${sessionId} AND id<>${id} AND ${live} LIMIT 1`,
  )
}

// Clarification can clear specialist_run_id before redispatch. A reader must
// own its current link to write, but synthesis only needs the reader's provenance.
export function ownsParallelRun(db: DB, sessionId: string, id: string, latestId?: string) {
  if (id === latestId)
    return !!db.get(sql`SELECT 1 FROM agent_runs WHERE id=${id} AND session_id=${sessionId}
      AND run_purpose='delegation_synthesis' AND ${noNewerPersistentLead}`)
  const latest =
    latestId ??
    sql`(SELECT id FROM agent_runs WHERE session_id=${sessionId}
    AND run_purpose<>'incremental_triage' ORDER BY created_at DESC,rowid DESC LIMIT 1)`
  return !!db.get(sql`SELECT 1 FROM agent_runs WHERE id=${id} AND session_id=${sessionId} AND ${live}
    AND (${reader} OR (role_id<>'lead' AND turn_write_access='write' AND role_capability='write' AND collaboration_task_id IS NULL AND run_purpose IN ('ordinary','delegated_specialist')) OR
      (role_id='lead' AND role_persistence='persistent' AND delegation_id IS NULL
       AND collaboration_task_id IS NULL AND ${noNewerPersistentLead} AND (
         run_purpose='ordinary' OR (run_purpose='delegation_synthesis' AND ${synthesisBatchSql} = (
             SELECT w.fanout_batch_id FROM agent_runs w
             JOIN role_delegations d ON d.id=w.delegation_id AND d.session_id=w.session_id
               AND d.fanout_batch_id=w.fanout_batch_id AND d.target_role_id=w.role_id
             JOIN role_delegations anchor ON anchor.resume_lead_run_id=agent_runs.id
               AND anchor.session_id=d.session_id AND anchor.parent_run_id=d.parent_run_id AND anchor.fanout_batch_id=d.fanout_batch_id
             WHERE w.id=${latest} AND w.session_id=agent_runs.session_id
               AND w.run_purpose='delegated_specialist' AND w.role_id<>'lead'
               AND w.role_persistence='ephemeral_cold' AND w.role_capability='read_only'
               AND w.turn_write_access='read_only' AND w.fork_source_run_id IS NULL
               AND w.collaboration_task_id IS NULL AND w.control_disposition='retained'
             LIMIT 1
         ))
       )) )`)
}

const managed = sql`d.session_id=caller.session_id AND p.session_id=d.session_id
  AND p.role_id='lead' AND p.role_persistence='persistent' AND p.delegation_id IS NULL
  AND p.fork_source_run_id IS NULL AND p.control_disposition='retained'
  AND p.collaboration_task_id IS NULL AND p.collaboration_stage IS NULL
  AND p.agent_id=caller.agent_id AND p.binding_generation=caller.binding_generation
  AND p.status='completed'
  AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id=p.id)`
const nonReader = sql`(d.capability IS NOT 'read_only' OR d.turn_write_access IS NOT 'read_only' OR d.role_persistence IS NOT 'ephemeral_cold')`
const blockingWake = sql`d.specialist_run_id IS NULL AND d.native_call_id LIKE 'claude:wake:%' AND ${nonReader}`
const active = sql`d.status IN ('queued_on_turn','approved','awaiting_approval','running')`
const latestResult = sql`rd.task_id=d.id AND rd.session_id=d.session_id AND rd.origin_run_id=d.parent_run_id
  AND rd.result_revision=(SELECT max(v.result_revision) FROM result_deliveries v WHERE v.task_id=d.id)`
const reportSequence = sql`(SELECT max(msg.sequence) FROM conversation_messages msg INDEXED BY conversation_messages_run_role_idx
  WHERE msg.run_id=d.specialist_run_id AND msg.session_id=d.session_id AND msg.role='assistant'
    AND msg.is_visible=1 AND msg.state='complete')`
type TaskRow = {
  createdAt: string
  taskId: string
  targetRoleSlug: string
  capability: 'read_only' | 'write'
  status: string
  goal: string
  runId: string | null
  updatedAt: string
  parked: number | null
  runStatus: string | null
  nativeOutcome: string | null
  effects: string | null
  fanoutBatchId: string | null
}
const selection = sql`SELECT d.id taskId,d.created_at createdAt,d.target_role_slug targetRoleSlug,d.capability,d.status,d.goal,
  d.specialist_run_id runId,d.updated_at updatedAt,d.fanout_batch_id fanoutBatchId,
  json_extract(d.clarification_json,'$.status') IN ('pending_lead','pending_user') parked,
  r.status runStatus,r.native_outcome nativeOutcome,r.native_effects_state effects
  FROM agent_runs caller JOIN role_delegations d ON d.session_id=caller.session_id
  JOIN agent_runs p ON p.id=d.parent_run_id
  LEFT JOIN agent_runs r ON r.id=d.specialist_run_id AND r.delegation_id=d.id
    AND r.session_id=d.session_id AND r.role_id=d.target_role_id AND r.fork_source_run_id IS NULL`
function digest(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}
function version(row: TaskRow) {
  return digest([row.taskId, row.runId, row.status, row.updatedAt])
}

export class TaskControlQueries {
  private readonly checkpoints: AnswerCheckpoints = new Map()
  constructor(private readonly host: ConversationRepositoryHost) {}
  private checkCaller(db: DB, caller: string, sessionId: string, allowCompletedBackground = false) {
    const row = db.get<{
      status: string
    }>(sql`SELECT r.status FROM agent_runs r JOIN sessions s ON s.id=r.session_id
      WHERE r.id=${caller} AND r.session_id=${sessionId} AND s.parent_session_id IS NULL AND s.archived_at IS NULL
      AND r.role_id='lead' AND r.role_persistence='persistent' AND r.run_purpose='ordinary'
      AND r.delegation_id IS NULL AND r.fork_source_run_id IS NULL AND r.collaboration_task_id IS NULL
      AND r.collaboration_stage IS NULL AND (
        (r.status='running' AND r.dispatch_phase='accepted') OR
        (${allowCompletedBackground ? 1 : 0}=1 AND r.agent_id='claude' AND r.status='completed'
          AND r.dispatch_phase='ended' AND r.native_outcome='completed' AND r.native_effects_state='pending')
      )
      AND r.control_disposition='retained' AND NOT EXISTS(SELECT 1 FROM workflow_turns w WHERE w.run_id=r.id)`)
    if (
      !row ||
      !(row.status === 'completed'
        ? this.host.ownsBackgroundControl(caller)
        : this.host.ownsNativeControl(caller)) ||
      this.host.hasCommittedUserStop(caller)
    )
      throw new RunOperationConflictError('Task control requires the active main Lead turn.')
  }
  hasReaders(sessionId: string, scope: 'all' | 'started' = 'all') {
    return !!this.host.database
      .get(sql`SELECT 1 FROM role_delegations d JOIN agent_runs p ON p.id=d.parent_run_id
        WHERE d.session_id=${sessionId} AND ${active} AND d.capability='read_only'
        ${scope === 'started' ? sql`AND d.specialist_run_id IS NOT NULL` : sql``}
        AND d.turn_write_access='read_only' AND d.role_persistence='ephemeral_cold' AND p.collaboration_task_id IS NULL
        AND p.status='completed' AND p.control_disposition='retained' LIMIT 1`)
  }
  hasBlockingUnstartedWake(sessionId: string) {
    return !!this.host.database.get(sql`SELECT 1 FROM role_delegations d
      WHERE d.session_id=${sessionId} AND ${active}
        AND ${blockingWake} LIMIT 1`)
  }
  hasNonReaderPending(sessionId: string, includeUnstartedWrites: boolean) {
    return !!this.host.database.get(sql`SELECT 1 FROM role_delegations d
      WHERE d.session_id=${sessionId} AND ${nonReader} AND (
        (d.status IN ('completed','declined','failed') AND d.resume_claimed_at IS NULL AND d.resume_failed_at IS NULL)
        ${includeUnstartedWrites ? sql`OR (d.status IN ('queued_on_turn','approved','awaiting_approval') AND d.specialist_run_id IS NULL)` : sql``}
      ) LIMIT 1`)
  }
  hasReadySingleReader(sessionId: string) {
    return !!this.host.database.get(sql`SELECT 1 FROM result_deliveries rd
      JOIN role_delegations d ON d.id=rd.task_id JOIN agent_runs parent ON parent.id=d.parent_run_id
      WHERE rd.session_id=${sessionId} AND rd.lead_delivery_state='pending' AND d.fanout_batch_id IS NULL
        AND d.resume_claimed_at IS NULL AND d.resume_failed_at IS NULL AND parent.collaboration_task_id IS NULL
        AND d.status IN ('completed','declined','failed') AND d.capability='read_only' AND d.turn_write_access='read_only' LIMIT 1`)
  }
  hasParkedQuestion(sessionId: string) {
    return !!this.host.database.get(sql`SELECT 1 FROM role_delegations WHERE session_id=${sessionId}
    AND status IN ('running','awaiting_approval') AND json_extract(clarification_json,'$.status') IN ('pending_user','pending_lead') LIMIT 1`)
  }
  blocksReaderOverlap(sessionId: string) {
    return !!this.host.database.get(sql`SELECT 1 FROM role_delegations d
      WHERE d.session_id=${sessionId} AND ${active} AND (
        json_extract(d.clarification_json,'$.status') IN ('pending_lead','pending_user')
        OR (${blockingWake})
        OR ((d.status='running' OR d.specialist_run_id IS NOT NULL)
          AND ${nonReader})
      ) LIMIT 1`)
  }
  listResults(caller: string, sessionId: string, cursor?: TaskCursor): ListTaskResultsResult {
    const db = this.host.database
    this.checkCaller(db, caller, sessionId, true)
    // Let SQLite merge four ordered (session, status, created_at) index ranges.
    const branches = taskResultStatusSchema.options.map(
      (status) => sql`
      SELECT d.id taskId, d.created_at createdAt, d.updated_at updatedAt, d.status,
        d.target_role_slug roleSlug, d.target_role_display_name roleName, d.goal,
        d.outcome_kind outcomeKind,
        CASE WHEN d.outcome_kind='blocked' AND d.capability='write' AND d.turn_write_access='write'
          THEN d.outcome_code END outcomeCode, d.fanout_batch_id fanoutBatchId,
        rd.result_revision resultRevision, rd.lead_delivery_state deliveryState,
        ${reportSequence} IS NOT NULL hasReport
      FROM agent_runs caller CROSS JOIN role_delegations d INDEXED BY role_delegations_session_status_created_idx
      CROSS JOIN agent_runs p ON p.id=d.parent_run_id
      CROSS JOIN result_deliveries rd ON ${latestResult}
      WHERE caller.id=${caller} AND ${managed} AND d.status=${status}
      ${cursor ? sql`AND (d.created_at,d.id)<(${cursor.createdAt},${cursor.id})` : sql``}`,
    )
    type Result = ListTaskResultsResult['results'][number]
    const rows = db.all<
      Omit<Result, 'hasReport' | 'outcomeKind' | 'outcomeCode' | 'fanoutBatchId'> & {
        hasReport: number
        outcomeKind: string | null
        outcomeCode: string | null
        fanoutBatchId: string | null
      }
    >(sql`${sql.join(branches, sql` UNION ALL `)}
      ORDER BY createdAt DESC, taskId DESC LIMIT ${TASK_CONTROL_LIMIT + 1}`)
    const results: Result[] = []
    let bytes = 0
    for (const row of rows.slice(0, TASK_CONTROL_LIMIT)) {
      const item = {
        ...row,
        roleName: truncateUtf16Safe(row.roleName, MAX_ROLE_DISPLAY_NAME_CHARS) || row.roleSlug,
        goal: truncateUtf16Safe(row.goal, 180),
        hasReport: Boolean(row.hasReport),
        outcomeKind:
          row.status === 'completed' ? normalizeDelegationOutcomeKind(row.outcomeKind) : undefined,
        outcomeCode:
          row.status === 'completed' && row.outcomeCode === 'brief_conflict'
            ? ('brief_conflict' as const)
            : undefined,
        fanoutBatchId: row.fanoutBatchId ?? undefined,
      }
      const hasMore = results.length + 1 < rows.length
      const nextCursor = hasMore ? { createdAt: item.createdAt, id: item.taskId } : undefined
      const envelope = { ok: true, results: [], hasMore, nextCursor }
      bytes += Buffer.byteLength(JSON.stringify(item)) + Number(results.length > 0)
      if (bytes + Buffer.byteLength(JSON.stringify(envelope)) > TASK_LIST_MAX_BYTES) break
      results.push(item)
    }
    const last = results.at(-1)
    const hasMore = results.length < rows.length
    return listTaskResultsResultSchema.parse({
      ok: true,
      results,
      hasMore,
      nextCursor: hasMore && last ? { createdAt: last.createdAt, id: last.taskId } : undefined,
    })
  }
  resultHead(caller: string, sessionId: string, id: string) {
    const db = this.host.database
    this.checkCaller(db, caller, sessionId, true)
    return db.get<{
      taskId: string
      targetRoleSlug: string
      status: string
      resultRevision: number | null
      runId: string | null
      messageId: string | null
      contentRevision: number | null
      fallback: string
    }>(sql`SELECT d.id taskId,d.target_role_slug targetRoleSlug,d.status,rd.result_revision resultRevision,
      d.specialist_run_id runId, m.id messageId, m.content_revision contentRevision,
      coalesce(d.result_summary,d.decline_reason,'') fallback
      FROM agent_runs caller JOIN role_delegations d ON d.session_id=caller.session_id JOIN agent_runs p ON p.id=d.parent_run_id
      LEFT JOIN result_deliveries rd ON ${latestResult} AND d.status IN ('completed','failed','cancelled','declined')
      LEFT JOIN conversation_messages m ON rd.result_revision IS NOT NULL
        AND m.session_id=d.session_id AND m.sequence=${reportSequence}
      WHERE caller.id=${caller} AND d.id=${id} AND ${managed}`)
  }
  private resultSource(
    caller: string,
    sessionId: string,
    id: string,
    input: Omit<ReadTaskResultInput, 'taskId'> = {},
  ) {
    const row = this.resultHead(caller, sessionId, id)
    const { section = 'full', offset = 0, resultRevision } = input
    if (
      !row?.resultRevision ||
      (resultRevision !== undefined && resultRevision !== row.resultRevision) ||
      (offset > 0 && resultRevision === undefined)
    )
      return undefined
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new TaskResultRangeError('Invalid task result offset.')
    const { messageId, runId } = row
    return {
      row,
      offset,
      request: messageId && runId ? { sessionId, runId, messageId, section, offset } : undefined,
    }
  }
  private resultPage(
    { row, offset }: NonNullable<ReturnType<TaskControlQueries['resultSource']>>,
    page: ReturnType<typeof readAssistantSection>,
  ) {
    const { fallback } = row
    if (!page && (offset > fallback.length || /[\uDC00-\uDFFF]/u.test(fallback.charAt(offset))))
      throw new TaskResultRangeError('Invalid task result offset.')
    const excerpt = page?.text ?? truncateUtf16Safe(fallback.slice(offset), 4096)
    return {
      ...row,
      excerpt,
      truncated: page ? page.nextOffset !== null : offset + excerpt.length < fallback.length,
    }
  }
  result(
    caller: string,
    sessionId: string,
    id: string,
    input: Omit<ReadTaskResultInput, 'taskId'> = {},
  ) {
    const source = this.resultSource(caller, sessionId, id, input)
    if (!source) return undefined
    return this.resultPage(
      source,
      source.request ? readAssistantSection(this.host, source.request) : undefined,
    )
  }
  async resultAsync(
    caller: string,
    sessionId: string,
    id: string,
    input: Omit<ReadTaskResultInput, 'taskId'> = {},
    signal?: AbortSignal,
    assertActive?: () => void,
  ) {
    signal?.throwIfAborted()
    assertActive?.()
    const source = this.resultSource(caller, sessionId, id, input)
    if (!source) return undefined
    if (!source.request) return this.resultPage(source, undefined)
    const page = await readAssistantSectionAsync(
      this.host,
      source.request,
      this.checkpoints,
      signal,
      () => {
        assertActive?.()
        this.checkCaller(this.host.database, caller, sessionId, true)
      },
    )
    signal?.throwIfAborted()
    assertActive?.()
    const latest = this.resultHead(caller, sessionId, id)
    if (
      !latest ||
      latest.resultRevision !== source.row.resultRevision ||
      latest.messageId !== source.row.messageId ||
      latest.runId !== source.row.runId ||
      latest.contentRevision !== source.row.contentRevision ||
      latest.status !== source.row.status
    )
      return undefined
    return this.resultPage(source, page)
  }
  list(caller: string, sessionId: string, cursor?: TaskCursor) {
    const db = this.host.database
    this.checkCaller(db, caller, sessionId, true)
    const rows =
      db.all<TaskRow>(sql`${selection} WHERE caller.id=${caller} AND ${managed} AND ${active}
      ${cursor ? sql`AND (d.created_at,d.id)>(${cursor.createdAt},${cursor.id})` : sql``}
      ORDER BY d.created_at,d.id LIMIT ${TASK_CONTROL_LIMIT + 1}`)
    const last = rows[TASK_CONTROL_LIMIT - 1]
    return listActiveTasksResultSchema.parse({
      ok: true,
      hasMore: rows.length > TASK_CONTROL_LIMIT,
      nextCursor:
        rows.length > TASK_CONTROL_LIMIT && last
          ? { createdAt: last.createdAt, id: last.taskId }
          : undefined,
      tasks: rows.slice(0, TASK_CONTROL_LIMIT).map((row) => ({
        taskId: row.taskId,
        targetRoleSlug: row.targetRoleSlug,
        capability: row.capability,
        status: row.status,
        goal: row.goal.slice(0, 180),
        executionVersion: version(row),
      })),
    })
  }
  cancel(
    caller: string,
    sessionId: string,
    nativeCallId: string,
    request: CancelTaskInput,
    observed?: string,
    ownsRun?: (id: string) => boolean,
  ) {
    const input = cancelTaskInputSchema.parse(request)
    if (!nativeCallId.trim() || nativeCallId.length > 1024)
      throw new RunOperationConflictError('Invalid task control call.')
    const callKey = digest([caller, nativeCallId])
    const fingerprint = digest([input.taskId, input.reason, input.executionVersion ?? null])
    return this.host.database.transaction((tx) => {
      this.checkCaller(tx, caller, sessionId)
      const receipts = tx.all<{
        payload: string
      }>(sql`SELECT payload FROM agent_event_journal WHERE run_id=${caller}
        AND event_type='delegation.cancel_task' ORDER BY sequence LIMIT 64`)
      for (const item of receipts) {
        const stored = JSON.parse(item.payload)
        if (stored.callKey !== callKey) continue
        if (stored.fingerprint !== fingerprint)
          throw new RunOperationConflictError('Changed task control call.')
        return { result: cancelTaskResultSchema.parse(stored.result) }
      }
      if (receipts.length >= 64)
        throw new RunOperationConflictError('Task control call limit reached.')
      const row = tx.get<TaskRow>(
        sql`${selection} WHERE caller.id=${caller} AND d.id=${input.taskId} AND ${managed}`,
      )
      let status: CancelTaskResult['status'] = 'not_found_or_forbidden'
      let runId: string | undefined
      if (row) {
        if (row.status === 'cancelled')
          status =
            row.effects === 'unknown'
              ? 'stop_unconfirmed'
              : row.effects === 'pending'
                ? 'cancelling'
                : 'already_cancelled'
        else if (
          ['completed', 'declined', 'failed'].includes(row.status) ||
          (row.status === 'running' &&
            !row.parked &&
            (row.runStatus === 'completed' || row.nativeOutcome === 'completed'))
        )
          status = 'already_completed'
        else if (
          observed === version(row) &&
          (!input.executionVersion || input.executionVersion === observed)
        ) {
          if (
            row.runId &&
            ((row.capability === 'write' &&
              (row.status !== 'running' ||
                row.parked ||
                !tx.get(
                  sql`SELECT 1 FROM workspace_write_leases WHERE run_id=${row.runId} AND session_id=${sessionId}`,
                ))) ||
              !row.runStatus ||
              row.runStatus === 'failed' ||
              row.runStatus === 'interrupted' ||
              (row.effects === 'pending' && (row.parked || row.status !== 'running')) ||
              row.effects === 'unknown' ||
              row.runStatus === 'recovering' ||
              (row.status === 'running' && !row.parked && !ownsRun?.(row.runId)))
          )
            status = 'stop_unconfirmed'
          else {
            const changed = tx
              .update(roleDelegations)
              .set({
                status: 'cancelled',
                waitingForWriteLease: false,
                declineCode: 'lead_cancelled',
                declineReason: input.reason,
                clarificationJson: null,
                approvalPromptJson: null,
                resumeClaimedAt: new Date().toISOString(),
                resumeFailedAt: null,
                resumeFailureReason: null,
                updatedAt: new Date().toISOString(),
              })
              .where(
                and(
                  eq(roleDelegations.id, row.taskId),
                  eq(roleDelegations.sessionId, sessionId),
                  eq(roleDelegations.updatedAt, row.updatedAt),
                  isNull(roleDelegations.resumeLeadRunId),
                  row.runId
                    ? eq(roleDelegations.specialistRunId, row.runId)
                    : isNull(roleDelegations.specialistRunId),
                  inArray(roleDelegations.status, [
                    'queued_on_turn',
                    'approved',
                    'awaiting_approval',
                    'running',
                  ]),
                ),
              )
              .run()
            if (changed.changes === 1) {
              runId = row.status === 'running' && !row.parked ? (row.runId ?? undefined) : undefined
              status = runId ? 'cancelling' : 'cancelled'
            }
          }
        }
      }
      if (runId)
        appendAgentEvent(tx, {
          sessionId,
          runId,
          eventType: 'delegation.lead_stop_committed',
          createdAt: new Date().toISOString(),
          payload: JSON.stringify({ caller, taskId: input.taskId }),
        })
      const result = cancelTaskResultSchema.parse({ ok: true, taskId: input.taskId, status })
      const changed = status === 'cancelled' || (status === 'cancelling' && !!runId)
      appendAgentEvent(tx, {
        sessionId,
        runId: caller,
        eventType: 'delegation.cancel_task',
        createdAt: new Date().toISOString(),
        payload: JSON.stringify({
          callKey,
          fingerprint,
          result,
          ...(changed
            ? {
                cancelledBy: 'lead',
                cancelReason: input.reason,
                executionVersion: observed,
                specialistRunId: runId,
              }
            : {}),
        }),
      })
      return {
        result,
        ...(changed
          ? { cancelledId: input.taskId, runId, fanoutBatchId: row?.fanoutBatchId ?? undefined }
          : {}),
      }
    })
  }
}
