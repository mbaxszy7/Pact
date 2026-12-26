import { and, eq, isNull, ne, sql, type SQL, type SQLWrapper } from 'drizzle-orm'

import { LEAD_ROLE_ID } from '@pact/contracts'

import { conversationMessages, projects, sessions } from './schema/index.js'

/**
 * Shared Drizzle liveness predicates for Projects and Sessions (inspired by emdash ADR 0002).
 * Centralizes archived/parent/sidebar-visibility filters so catalog, native presence,
 * side-chat, archive, and run queries never drift or silently surface archived rows.
 */

// Match the transcript's silent Lead micro-turn identity, including historical null role IDs.
export function isSilentClarification(message: SQLWrapper = conversationMessages): SQL {
  return sql`(coalesce(${message}.role,'')='assistant' AND ${message}.delegation_id IS NOT NULL AND
    coalesce(${message}.role_id,(SELECT coalesce(r.role_id,'lead') FROM agent_runs r WHERE r.id=${message}.run_id
      AND r.session_id=${message}.session_id AND r.role_persistence='ephemeral_cold'),'')=${LEAD_ROLE_ID})`
}

export function workspaceGenerationFor(sessionId: string | SQLWrapper): SQL<number> {
  return sql<number>`(SELECT s.workspace_generation FROM sessions s WHERE s.id=${sessionId})`
}

// A later ordinary tip cannot launder a workflow-scoped native review thread.
export function ordinaryReviewThread(run: SQLWrapper = sql`agent_runs`): SQL {
  return sql`${run}.workspace_generation=${workspaceGenerationFor(sql`${run}.session_id`)} AND NOT EXISTS (SELECT 1 FROM agent_runs origin
    WHERE origin.session_id=${run}.session_id AND origin.agent_id=${run}.agent_id
      AND origin.native_session_id=${run}.native_session_id
      AND (origin.collaboration_stage IS NOT NULL OR EXISTS(
        SELECT 1 FROM workflow_turns w WHERE w.run_id=origin.id
        OR w.run_id=(SELECT d.parent_run_id FROM role_delegations d WHERE d.id=origin.delegation_id))))`
}

export function askOnlyAuthorization(auth: SQLWrapper): SQL {
  return sql`(coalesce(json_extract(${auth}, '$.replyIntentBasis.kind'),'') = 'ask_only'
    OR coalesce(json_extract(${auth}, '$.historicalInputKind'),'') = 'ask_only')`
}

// Use the originating User turn for detached background reports.
function historyRunId(m: SQLWrapper): SQL {
  return sql`coalesce(${m}.run_id, CASE WHEN ${m}.role = 'assistant' THEN (
      SELECT origin.run_id FROM conversation_messages origin
      WHERE origin.id = ${m}.source_message_id AND origin.session_id = ${m}.session_id AND origin.role = 'user'
    ) END)`
}

export function askOnlySource(m: SQLWrapper = conversationMessages): SQL {
  return sql`EXISTS (SELECT 1 FROM workflow_turns question
    WHERE question.run_id = ${historyRunId(m)}
    AND ${askOnlyAuthorization(sql`question.authorization_json`)})`
}

export function historyAllowed(m: SQLWrapper = conversationMessages): SQL {
  return sql`(NOT ${isSilentClarification(m)} AND NOT ${askOnlySource(m)}
    AND NOT EXISTS (SELECT 1 FROM conversation_input_batches b
      WHERE b.session_id = ${m}.session_id AND b.client_message_id = ${m}.id AND b.body_state = 'withdrawn')
    AND NOT EXISTS (SELECT 1 FROM conversation_input_batches b INDEXED BY conversation_input_batches_run_idx
      WHERE b.run_id = ${historyRunId(m)} AND b.body_state = 'withdrawn'))`
}

export function acceptedHistoryRun(run: SQLWrapper): SQL {
  return sql`${run}.native_turn_id IS NOT NULL
    AND (${run}.failure_kind IS NULL OR ${run}.failure_kind NOT IN ('context_limit', 'unknown_delivery'))`
}

export function acceptedHistoryUser(message: SQLWrapper, uncovered?: SQL): SQL {
  // Keep both lookups keyed. Combining the two with OR can scan every Run in the Session.
  const accepted = sql`accepted.session_id = ${message}.session_id
    AND ${acceptedHistoryRun(sql`accepted`)}
    ${uncovered ? sql`AND (${uncovered})` : sql``}`
  return sql`EXISTS (
    SELECT 1 FROM agent_runs AS accepted INDEXED BY agent_runs_user_created_idx
    WHERE accepted.user_message_id = ${message}.id AND ${accepted}
    UNION ALL
    SELECT 1 FROM agent_runs AS accepted WHERE accepted.id = ${message}.run_id AND ${accepted}
  )`
}

// Retried and steered inputs can be accepted by a Run other than their original owner.
export function acceptedHistoryMessage(m: SQLWrapper = conversationMessages): SQL {
  return sql`(${m}.state = 'complete' AND (
    (${m}.role = 'user' AND ${acceptedHistoryUser(m)})
    OR (${m}.role = 'assistant' AND (
      (${m}.run_id IS NULL AND ${m}.source_message_id IS NOT NULL)
      OR EXISTS (SELECT 1 FROM agent_runs accepted WHERE accepted.id = ${m}.run_id
        AND accepted.session_id = ${m}.session_id AND ${acceptedHistoryRun(sql`accepted`)})
    ))
  ))`
}

export function liveProjects(): SQL {
  return isNull(projects.archivedAt)
}

export function liveSessions(): SQL {
  return and(isNull(sessions.archivedAt), ne(sessions.status, 'archived'))!
}

export function liveRootSessions(): SQL {
  return and(liveSessions(), isNull(sessions.parentSessionId))!
}

export function sidebarVisibleSessions(): SQL {
  return and(liveRootSessions(), eq(sessions.sidebarHidden, false))!
}

export function liveSideChatsOf(parentSessionId: string): SQL {
  return and(eq(sessions.parentSessionId, parentSessionId), liveSessions())!
}

export function isSessionArchived(session: {
  readonly archivedAt: string | null
  readonly status: string
}): boolean {
  return Boolean(session.archivedAt) || session.status === 'archived'
}

export function isSessionLive(
  session: { readonly archivedAt: string | null; readonly status: string } | undefined,
): boolean {
  return Boolean(session && !isSessionArchived(session))
}
