import { sql } from 'drizzle-orm'

import type { CollaborationDocument, RuntimeAgentId } from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { agentRuns, conversationMessages } from '../schema/index.js'

// Suppress only a sealed plain-text reply supplied by this resume or already
// received by the exact persistent Lead. Retain all other handoff evidence.
export function excludeDeliveredReports(
  sessionId: string,
  agentId: RuntimeAgentId,
  parentId: string | undefined,
  context: { nativeSessionId: string | null; bindingGeneration: number } | undefined,
) {
  const received = context?.nativeSessionId
    ? sql`EXISTS (
   SELECT 1 FROM agent_runs receipt
   JOIN conversation_run_source_refs ref ON ref.run_id=receipt.id AND ref.source_message_id=${conversationMessages.id}
   WHERE receipt.id=d.resume_lead_run_id AND receipt.session_id=d.session_id
    AND receipt.role_id='lead' AND receipt.agent_id=${agentId} AND receipt.native_turn_id IS NOT NULL
    AND receipt.binding_generation=${context.bindingGeneration} AND receipt.native_session_id=${context.nativeSessionId}
    AND receipt.status='completed' AND receipt.native_outcome='completed' AND receipt.control_disposition<>'abandoned'
    AND receipt.fork_source_run_id IS NULL AND receipt.user_message_id=d.root_user_message_id
    AND ref.batch_id IS NULL)`
    : sql`0`
  if (!parentId && !context?.nativeSessionId) return undefined
  return sql`NOT EXISTS (
     SELECT 1 FROM role_delegations d
     WHERE d.id=${agentRuns.delegationId} AND d.specialist_run_id=${agentRuns.id}
       AND d.session_id=${sessionId} AND d.status='completed'
       AND (d.parent_run_id=${parentId ?? null} OR ${received})
       AND ${conversationMessages.id}=(SELECT m.id FROM conversation_messages m
         WHERE m.run_id=d.specialist_run_id AND m.role='assistant' AND m.is_visible=1
         ORDER BY m.sequence DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM conversation_message_images img WHERE img.message_id=${conversationMessages.id})
       AND NOT EXISTS (SELECT 1 FROM workflow_turns w WHERE w.run_id=d.specialist_run_id)
       AND NOT EXISTS (SELECT 1 FROM workspace_change_sets changes WHERE changes.run_id=d.specialist_run_id
         AND (changes.file_count>0 OR changes.effects_uncertain=1))
   )`
}

// Each report stays on its original delivery Run. A later resume can use the
// earlier grants on the same root, up to (but excluding) its own first ordinal.
// No grants flow to ordinary turns, delegated runs, forked runs or other bindings.
function previousReports(runId: string, specialistId?: string, firstOrdinal = 1) {
  return sql`SELECT ref.source_message_id AS sourceMessageId,ref.source_revision AS sourceRevision,
    ref.batch_id AS batchId,ref.documents_json AS documentsJson,m.sequence,m.role,
    specialist.agent_id AS handledBy,d.turn_sequence_ordinal AS ordinal
 FROM agent_runs current
 CROSS JOIN role_delegations d ${specialistId ? sql`INDEXED BY role_delegations_specialist_run_idx` : sql`INDEXED BY role_delegations_session_root_ordinal_idx`}
   ON d.session_id=current.session_id AND d.root_user_message_id=current.user_message_id
 CROSS JOIN agent_runs previous ON previous.id=d.resume_lead_run_id AND previous.session_id=d.session_id
 CROSS JOIN agent_runs specialist ON specialist.id=d.specialist_run_id AND specialist.delegation_id=d.id AND specialist.session_id=d.session_id
 CROSS JOIN conversation_messages m ON m.session_id=d.session_id AND m.run_id=specialist.id
 CROSS JOIN conversation_run_source_refs ref ON ref.run_id=previous.id AND ref.batch_id IS NULL AND ref.source_message_id=m.id
 WHERE current.id=${runId} AND current.role_id='lead' AND current.delegation_id IS NULL AND current.fork_source_run_id IS NULL
   AND previous.role_id='lead' AND previous.user_message_id=current.user_message_id
   AND previous.agent_id=current.agent_id AND previous.binding_generation=current.binding_generation
   AND previous.status='completed' AND previous.native_outcome='completed' AND previous.native_turn_id IS NOT NULL
   AND previous.control_disposition<>'abandoned' AND previous.fork_source_run_id IS NULL
   AND previous.rowid<current.rowid AND d.status='completed' AND m.is_visible=1 AND m.state='complete' AND m.role='assistant'
   AND m.id=(SELECT last.id FROM conversation_messages last WHERE last.run_id=specialist.id AND last.role='assistant' AND last.is_visible=1 ORDER BY last.sequence DESC LIMIT 1)
   AND d.turn_sequence_ordinal >= ${firstOrdinal}
   AND d.turn_sequence_ordinal < (SELECT min(anchor.turn_sequence_ordinal) FROM role_delegations anchor INDEXED BY role_delegations_resume_ordinal_idx
      WHERE anchor.session_id=current.session_id AND anchor.root_user_message_id=current.user_message_id AND anchor.resume_lead_run_id=current.id)
   AND NOT EXISTS(SELECT 1 FROM conversation_run_source_refs direct WHERE direct.run_id=current.id AND direct.source_message_id=m.id)
   ${specialistId ? sql`AND d.specialist_run_id=${specialistId}` : sql``}`
}

export function canReadPreviousReport(
  repo: ConversationRepositoryHost,
  runId: string,
  specialistId: string,
  doc: CollaborationDocument,
) {
  return Boolean(
    repo.database.get(sql`SELECT 1 FROM (${previousReports(runId, specialistId)}) ref
   JOIN json_each(ref.documentsJson) j WHERE json_extract(j.value,'$.source.id')=${doc.id}
   AND json_extract(j.value,'$.source.sha256')=${doc.sha256} LIMIT 1`),
  )
}

export function readSourceRows(
  repo: ConversationRepositoryHost,
  runId: string,
  offset: number,
  limit: number,
  includeHistory: boolean,
) {
  type Row = {
    sourceMessageId: string
    sourceRevision: number
    batchId: string | null
    documentsJson: string
    sequence: number
    role: 'user' | 'assistant' | 'system'
    handledBy: RuntimeAgentId | null
  }
  // Direct sources use their existing offsets. The remaining cursor space
  // addresses original delegation ordinals, so a late page never sorts or
  // skips through the entire history of report grants.
  const direct = repo.database.all<Row>(sql`
    SELECT ref.source_message_id AS sourceMessageId,ref.source_revision AS sourceRevision,
      ref.batch_id AS batchId,ref.documents_json AS documentsJson,m.sequence,m.role,coalesce(a.agent_id,m.agent_id) AS handledBy
    FROM conversation_run_source_refs ref CROSS JOIN conversation_messages m ON m.id=ref.source_message_id
    CROSS JOIN agent_runs owner ON owner.id=ref.run_id AND owner.session_id=m.session_id
    LEFT JOIN agent_runs a ON a.id=m.run_id
    WHERE ref.run_id=${runId}
    ORDER BY m.sequence,ref.source_message_id LIMIT ${limit} OFFSET ${offset}`)
  const rows = direct.map((row, i) => Object.assign(row, { cursor: offset + i }))
  if (!includeHistory || rows.length === limit) return { rows, nextWindow: null }
  const cutoff = repo.database.get<{ ordinal: number | null }>(sql`
    SELECT min(turn_sequence_ordinal) AS ordinal FROM role_delegations INDEXED BY role_delegations_resume_ordinal_idx
    WHERE resume_lead_run_id=${runId}`).ordinal
  if (!cutoff) return { rows, nextWindow: null }
  const base =
    direct.length || !offset
      ? offset + direct.length
      : repo.database.get<{ n: number }>(
          sql`SELECT count(*) AS n FROM conversation_run_source_refs WHERE run_id=${runId}`,
        ).n
  // Bound the scan even when every earlier report is hidden or unavailable.
  // nextWindow is an opaque continuation, including across empty index pages.
  const first = Math.max(1, offset - base)
  if (first >= cutoff) return { rows, nextWindow: null }
  const end = Math.min(cutoff, first + 128)
  const reports = repo.database.all<Row & { ordinal: number }>(sql`
    ${previousReports(runId, undefined, first)} AND d.turn_sequence_ordinal < ${end}
    ORDER BY d.turn_sequence_ordinal LIMIT ${limit - rows.length}`)
  for (const row of reports) rows.push(Object.assign(row, { cursor: base + row.ordinal }))
  return { rows, nextWindow: end < cutoff ? base + end : null }
}
