import { and, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm'

import {
  agentDisplayName,
  FROZEN_EXECUTION_INPUT_ITEMS,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  runtimeAgentIdSchema,
  type WorkflowHandoffMessageMeta,
  type AgentRun,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { workspaceGenerationFor } from '../live-predicates.js'
import { agentRuns, conversationMessages, workflowTurns } from '../schema/index.js'
import { truncateUtf16Safe } from './helpers.js'
import { HANDOFF_SOURCE_IDS_BYTES } from './types.js'

// A resume is anchored to the start of the reviewed Turn so concurrent writes are included.
// Persistent roles acknowledge this independent journal cursor only after native acceptance.
export function workspaceDelivery(repo: ConversationRepositoryHost, run: AgentRun) {
  const { sessionId, resumeFromRunId } = run
  const generation = workspaceGenerationFor(sessionId)
  const through = repo.database.get<{ seq: number }>(
    sql`SELECT coalesce(max(sequence),-1) seq FROM agent_event_journal WHERE session_id=${sessionId}`,
  ).seq
  const binding =
    !resumeFromRunId && run.rolePersistence === 'persistent' && run.roleId
      ? repo.sourceQueries.nativeContext().get({ sessionId, roleId: run.roleId })
      : undefined
  const bound =
    binding?.nativeSessionId &&
    binding.bindingGeneration === run.bindingGeneration &&
    binding.state !== 'missing'
      ? binding
      : undefined
  // No accepted physical watermark means no proven coverage. Never infer it from a chat turn.
  const source = resumeFromRunId
  const after = source
    ? repo.database.get<{ seq: number }>(sql`SELECT sequence seq FROM agent_event_journal
    WHERE run_id=${source} AND session_id=${sessionId} AND event_type='turn.started' ORDER BY sequence LIMIT 1`)
        ?.seq
    : (bound?.workspaceSyncJournalSeq ?? -1)
  const basis =
    after === undefined
      ? 'missing'
      : resumeFromRunId
        ? 'resume_run'
        : bound
          ? 'role_session'
          : 'initial'
  // Bound work even when a long-running session has a large journal or no new changes.
  const peerWindow = sql`FROM agent_event_journal j JOIN agent_runs r ON r.id=j.run_id AND r.session_id=j.session_id
    WHERE j.session_id=${sessionId} AND r.workspace_generation=${generation} AND j.sequence>${after ?? -1} AND j.sequence<=${through}
      AND r.id<>${run.id} AND r.id<>${source ?? ''}
      AND NOT (coalesce(r.role_id,'lead')=${run.roleId ?? 'lead'} AND r.agent_id=${run.agentId} AND r.binding_generation=${run.bindingGeneration ?? 1} AND r.role_persistence='persistent')`
  // A historical warning is deliverable. An unfinished recording still needs its files.
  const gaps = repo.database.get<{ historical: number; pending: number }>(sql`SELECT
    EXISTS(SELECT 1 ${peerWindow} AND (
      j.event_type='workspace.recording_unavailable'
      OR (j.event_type='run.readonly_audit_result' AND json_extract(j.payload,'$.status')='modified')
      OR (j.event_type IN ('workspace.changes_updated','turn.completed','turn.failed','turn.interrupted') AND EXISTS (
        SELECT 1 FROM workspace_change_sets w WHERE w.run_id=r.id AND (w.effects_uncertain=1 OR (w.file_count=0 AND w.undo_unavailable_reason IS NOT NULL)))))) historical,
    EXISTS(SELECT 1 ${peerWindow} AND j.event_type IN ('workspace.changes_updated','turn.started','turn.completed','turn.failed','turn.interrupted')
      AND EXISTS (SELECT 1 FROM workspace_change_sets w WHERE w.run_id=r.id AND w.state IN ('recording','recovery_required'))) pending`)
  const rows = repo.database.all<PeerWorkspaceChangeCandidate>(sql`
    SELECT w.id changeSetId,w.run_id runId,r.user_message_id messageId,
      (SELECT max(j.sequence) FROM agent_event_journal j WHERE j.run_id=w.run_id AND j.session_id=${sessionId}
        AND j.event_type IN ('workspace.changes_updated','turn.completed') AND j.sequence<=${through}) AS sequence
    FROM workspace_change_sets w INDEXED BY workspace_change_sets_generation_idx
    CROSS JOIN agent_runs r ON r.id=w.run_id
    WHERE w.session_id=${sessionId} AND w.workspace_generation=${generation} AND r.workspace_generation=w.workspace_generation AND w.state!='undone' AND w.file_count>0 AND r.session_id=w.session_id
      AND NOT (coalesce(r.role_id,'lead')=${run.roleId ?? 'lead'} AND r.agent_id=${run.agentId} AND r.binding_generation=${run.bindingGeneration ?? 1} AND r.role_persistence='persistent')
      AND w.run_id<>${run.id} AND w.run_id<>${source ?? ''}
      AND EXISTS (SELECT 1 FROM workspace_file_changes f WHERE f.change_set_id=w.id AND f.hidden=0 AND f.undone=0)
    ORDER BY w.created_at DESC LIMIT 65`)
  const candidates = rows
    .filter((row) => row.sequence !== null && row.sequence > (after ?? -1))
    .toSorted((a, b) => b.sequence - a.sequence)
  return {
    basis,
    after,
    through,
    candidates,
    recordingGap: Boolean(gaps.historical),
    truncated:
      Boolean(gaps.pending) || candidates.length > 64 || rows.some((row) => row.sequence === null),
  } as const
}

export interface PeerWorkspaceChangeCandidate {
  messageId: string
  sequence: number
  runId: string
  changeSetId: string
}

/** Validated frozen handoff message IDs within throughSequence that carry a Side Chat origin cutoff. */
export function frozenRunHandoffMessageIdsWithOriginCutoffs(
  repo: ConversationRepositoryHost,
  runId: string,
  sessionId: string,
): string[] {
  const run = repo.database
    .select({
      id: agentRuns.id,
      userMessageId: agentRuns.userMessageId,
      handoffSourceIds: agentRuns.handoffSourceIds,
    })
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.sessionId, sessionId)))
    .get()
  if (
    !run?.handoffSourceIds ||
    Buffer.byteLength(run.handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES
  ) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(run.handoffSourceIds)
  } catch {
    return []
  }
  if (!Array.isArray(parsed) || !parsed.length) return []
  const refsById = new Map<string, number>()
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const refId = Reflect.get(item, 'id')
    const revision = Reflect.get(item, 'revision')
    if (
      typeof refId === 'string' &&
      typeof revision === 'number' &&
      Number.isInteger(revision) &&
      !refsById.has(refId)
    ) {
      refsById.set(refId, revision)
      if (refsById.size >= FROZEN_EXECUTION_INPUT_ITEMS) break
    }
  }
  const refIds = [...refsById.keys()]
  if (!refIds.length) return []
  const userMessage = repo.database
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, run.userMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  const throughSequence = userMessage?.sequence
  const matched: Array<{ id: string; sequence: number }> = []
  for (let start = 0; start < refIds.length; start += 256) {
    const chunk = refIds.slice(start, start + 256)
    const rows = repo.database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        contentRevision: conversationMessages.contentRevision,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          inArray(conversationMessages.id, chunk),
          isNotNull(conversationMessages.originSideChatJson),
          ...(throughSequence !== undefined
            ? [lte(conversationMessages.sequence, throughSequence)]
            : []),
        ),
      )
      .all()
    for (const row of rows) {
      if (refsById.get(row.id) === row.contentRevision) {
        matched.push({ id: row.id, sequence: row.sequence })
      }
    }
  }
  matched.sort((left, right) => left.sequence - right.sequence)
  return matched.map((item) => item.id)
}

/** Batched lookup projecting automatic workflow handoff provenance onto agent-triggered user prompts. */
export function liveWorkflowHandoffs(
  repo: ConversationRepositoryHost,
  rows: ReadonlyArray<{
    id: string
    role: string
    runId?: string | null
    originSideChatJson?: string | null
    originCrossSessionJson?: string | null
    skillInvocationJson?: string | null
    skillsJson?: string | null
  }>,
): Map<string, WorkflowHandoffMessageMeta> {
  const handoffs = new Map<string, WorkflowHandoffMessageMeta>()
  const messageIdByRunId = new Map<string, string>()
  for (const row of rows) {
    if (
      row.role !== 'user' ||
      !row.runId ||
      row.originSideChatJson ||
      row.originCrossSessionJson ||
      row.skillInvocationJson ||
      row.skillsJson
    ) {
      continue
    }
    messageIdByRunId.set(row.runId, row.id)
  }
  const runIds = [...messageIdByRunId.keys()]
  for (let start = 0; start < runIds.length; start += 200) {
    const chunk = runIds.slice(start, start + 200)
    const fetched = repo.database
      .select({
        runId: workflowTurns.runId,
        stage: workflowTurns.stage,
        taskMessageId: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.taskMessageId')`,
        owner: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.owner')`,
        planAuthor: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.planAuthor')`,
        planRefAuthor: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.planReference.author')`,
        reviewer: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.reviewer')`,
        reviewActor: sql<string | null>`json_extract(${workflowTurns.stateJson}, '$.review.actor')`,
        reviewerDisplayName: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.reviewerRoleDisplayName')`,
        reviewerSlug: sql<
          string | null
        >`json_extract(${workflowTurns.stateJson}, '$.reviewerRoleSlug')`,
        hasUserAuthority: sql<number>`json_extract(${workflowTurns.authorizationJson}, '$.userAuthority') IS NOT NULL`,
        hasReceipt: sql<number>`EXISTS (SELECT 1 FROM collaboration_action_receipts r WHERE r.bound_run_id = ${workflowTurns.runId} LIMIT 1)`,
      })
      .from(workflowTurns)
      .where(inArray(workflowTurns.runId, chunk))
      .all()
    for (const entry of fetched) {
      const messageId = messageIdByRunId.get(entry.runId)
      if (!messageId) continue
      if (
        entry.taskMessageId === messageId ||
        entry.hasUserAuthority ||
        entry.hasReceipt ||
        entry.stage === 'reply' ||
        entry.stage === 'collaborate'
      ) {
        continue
      }
      const fromLead = entry.stage === 'plan_review' || entry.stage === 'code_review'
      const fromReviewer = entry.stage === 'plan' || entry.stage === 'repair'
      const rawAgentId = fromLead
        ? (entry.planRefAuthor ?? entry.planAuthor ?? entry.owner)
        : fromReviewer
          ? (entry.reviewActor ?? entry.reviewer ?? entry.owner)
          : entry.owner
      const parsedAgent = runtimeAgentIdSchema.safeParse(rawAgentId)
      if (!parsedAgent.success) continue
      const fromAgentId = parsedAgent.data
      const rawLabel = fromReviewer
        ? entry.reviewerDisplayName?.trim() ||
          (entry.reviewerSlug?.trim()
            ? `@${entry.reviewerSlug.trim()}`
            : agentDisplayName(fromAgentId))
        : 'Lead'
      const fromLabel = truncateUtf16Safe(rawLabel, MAX_ROLE_DISPLAY_NAME_CHARS) || 'Lead'
      handoffs.set(messageId, { fromAgentId, fromLabel })
    }
  }
  return handoffs
}
