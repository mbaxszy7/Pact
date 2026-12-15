import { sql } from 'drizzle-orm'

import {
  CONVERSATION_TIMELINE_MAX_ITEMS,
  CONVERSATION_TIMELINE_PAGE_BYTES,
  CONVERSATION_TIMELINE_PROMPT_CHARS,
  CONVERSATION_TIMELINE_REPLY_CHARS,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  roleIdSchema,
  runtimeAgentIdSchema,
  type ConversationGetInput,
  type ConversationObservation,
  type ConversationPage,
  type ConversationTimelineTurn,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { truncateUtf16Safe } from './helpers.js'
import { INLINE_CONTENT_BYTES } from './types.js'

const TIMELINE_PROMPT_SQL_CHARS = 360
const TIMELINE_REPLY_SQL_CHARS = 520
const TIMELINE_USER_SCAN_LIMIT = 800
const TIMELINE_TURN_SCAN_LIMIT = 32
const MAX_SQL_SEQUENCE = Number.MAX_SAFE_INTEGER

interface TimelineSqlRow {
  readonly user_message_id: string | null
  readonly sequence: number | null
  readonly created_at: string | null
  readonly prompt_raw: string | null
  readonly has_images: number | null
  readonly has_terminal: number | null
  readonly has_comments: number | null
  readonly next_user_sequence: number | null
  readonly has_later_same_run_user: number | null
  readonly candidate_exhausted: number
  readonly reply_message_id: string | null
  readonly reply_raw: string | null
  readonly reply_message_state: string | null
  readonly agent_id: string | null
  readonly role_id: string | null
  readonly role_slug: string | null
  readonly role_display_name: string | null
  readonly run_status: string | null
  readonly run_disposition: string | null
  readonly run_failure_kind: string | null
  readonly run_native_outcome: string | null
}

function normalizeTimelinePreview(raw: string | null | undefined, maxChars: number): string {
  if (!raw) return ''
  const sample = raw.trimStart().slice(0, maxChars * 4 + 64)
  if (!sample) return ''
  const collapsed = sample.replace(/\s+/gu, ' ').trim()
  if (!collapsed) return ''
  return truncateUtf16Safe(collapsed, maxChars)
}

function derivePromptKind(
  promptPreview: string,
  row: Pick<TimelineSqlRow, 'has_images' | 'has_terminal' | 'has_comments'>,
): ConversationTimelineTurn['promptKind'] {
  if (promptPreview.length > 0) return 'text'
  if (row.has_images) return 'image'
  if (row.has_terminal) return 'terminal'
  if (row.has_comments) return 'comment'
  return 'empty'
}

function isUserStoppedRun(
  row: Pick<TimelineSqlRow, 'run_status' | 'run_failure_kind' | 'run_native_outcome'>,
): boolean {
  return (
    row.run_status === 'interrupted' &&
    (row.run_failure_kind === 'user_stopped' || row.run_native_outcome === 'interrupted')
  )
}

function deriveReplyState(
  row: Pick<
    TimelineSqlRow,
    | 'next_user_sequence'
    | 'has_later_same_run_user'
    | 'reply_message_state'
    | 'run_status'
    | 'run_disposition'
    | 'run_failure_kind'
    | 'run_native_outcome'
  >,
  replyPreview: string,
): ConversationTimelineTurn['replyState'] {
  if (row.reply_message_state === 'streaming') return 'streaming'
  const stopped = isUserStoppedRun(row)
  if (replyPreview.length > 0) {
    if (row.reply_message_state === 'incomplete') return stopped ? 'stopped' : 'interrupted'
    return 'complete'
  }
  if (row.has_later_same_run_user) return 'none'
  const isActiveRun =
    row.next_user_sequence === null &&
    row.run_disposition !== 'abandoned' &&
    (row.run_status === 'starting' ||
      row.run_status === 'running' ||
      row.run_status === 'recovering')
  if (isActiveRun) return 'streaming'
  if (row.run_status === 'failed') return 'failed'
  if (row.run_status === 'interrupted') return stopped ? 'stopped' : 'interrupted'
  if (row.run_status === 'completed') return 'complete'
  return 'none'
}

function trimTurnsToByteBudget(
  sessionId: string,
  observation: ConversationObservation,
  turns: readonly ConversationTimelineTurn[],
  initialHasOlderTurns: boolean,
): Extract<ConversationPage, { scope: 'timeline' }> {
  const emptyPage: Extract<ConversationPage, { scope: 'timeline' }> = {
    scope: 'timeline',
    sessionId,
    observation,
    turns: [],
    hasOlderTurns: true,
  }
  const envelopeBytes = Buffer.byteLength(JSON.stringify(emptyPage), 'utf8') + 16
  let usedBytes = envelopeBytes
  let startIndex = turns.length
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const itemBytes = Buffer.byteLength(JSON.stringify(turns[i]), 'utf8') + 1
    if (startIndex < turns.length && usedBytes + itemBytes > CONVERSATION_TIMELINE_PAGE_BYTES) {
      break
    }
    usedBytes += itemBytes
    startIndex = i
  }
  const retained = startIndex > 0 ? turns.slice(startIndex) : [...turns]
  const page: Extract<ConversationPage, { scope: 'timeline' }> = {
    scope: 'timeline',
    sessionId,
    observation,
    turns: retained,
    hasOlderTurns: initialHasOlderTurns || startIndex > 0,
  }
  while (
    page.turns.length > 1 &&
    Buffer.byteLength(JSON.stringify(page), 'utf8') > CONVERSATION_TIMELINE_PAGE_BYTES
  ) {
    page.turns.shift()
    page.hasOlderTurns = true
  }
  return page
}

/**
 * Bounded O(1) read-only projection of a session's visible user turns and their owning visible
 * assistant reply summaries. Candidate user rows (<= 800) and per-turn visible intervals (<= 32)
 * are hard-capped before post-index filtering so work stays independent of session history length.
 */
export function readConversationTimelinePage(
  repo: ConversationRepositoryHost,
  input: Extract<ConversationGetInput, { scope: 'timeline' }>,
  observation: ConversationObservation,
): Extract<ConversationPage, { scope: 'timeline' }> {
  const rows = repo.database.all<TimelineSqlRow>(sql`
    WITH candidate_users AS MATERIALIZED (
      SELECT
        m.id,
        m.session_id,
        m.run_id,
        m.is_visible,
        m.sequence,
        m.created_at,
        CASE
          WHEN m.is_visible = 1
            AND m.terminal_attachments_json IS NOT NULL
            AND m.terminal_attachments_json <> '[]'
          THEN 1 ELSE 0
        END AS has_terminal,
        CASE
          WHEN m.is_visible = 1
            AND m.run_id IS NOT NULL
            AND m.origin_side_chat_json IS NULL
            AND m.origin_cross_session_json IS NULL
            AND m.skill_invocation_json IS NULL
            AND m.terminal_attachments_json IS NULL
            AND length(CAST(m.content AS BLOB)) <= ${INLINE_CONTENT_BYTES}
          THEN 1 ELSE 0
        END AS maybe_handoff,
        CASE
          WHEN m.is_visible = 1 THEN substr(m.content, 1, ${TIMELINE_PROMPT_SQL_CHARS})
          ELSE NULL
        END AS prompt_raw
      FROM conversation_messages m INDEXED BY conversation_messages_session_role_state_sequence_idx
      WHERE m.session_id = ${input.sessionId}
        AND m.role = 'user'
        AND m.state = 'complete'
      ORDER BY m.sequence DESC
      LIMIT ${TIMELINE_USER_SCAN_LIMIT + 1}
    ),
    candidate_meta AS MATERIALIZED (
      SELECT
        CASE WHEN COUNT(*) > ${TIMELINE_USER_SCAN_LIMIT} THEN 1 ELSE 0 END AS candidate_exhausted
      FROM candidate_users
    ),
    recent_users AS MATERIALIZED (
      SELECT
        m.id,
        m.session_id,
        m.run_id,
        m.sequence,
        m.created_at,
        m.prompt_raw,
        m.has_terminal,
        EXISTS (
          SELECT 1 FROM conversation_message_images img WHERE img.message_id = m.id
        ) AS has_images,
        EXISTS (
          SELECT 1 FROM anchored_comments c WHERE c.sent_with_message_id = m.id
        ) AS has_comments
      FROM (
        SELECT * FROM candidate_users ORDER BY sequence DESC LIMIT ${TIMELINE_USER_SCAN_LIMIT}
      ) m
      WHERE m.is_visible = 1
        AND NOT (
          m.maybe_handoff = 1
          AND EXISTS (
            SELECT 1 FROM workflow_turns wt
            WHERE wt.run_id = m.run_id
              AND wt.stage NOT IN ('reply', 'collaborate')
              AND COALESCE(json_extract(wt.state_json, '$.taskMessageId'), '') <> m.id
              AND json_extract(wt.authorization_json, '$.userAuthority') IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM collaboration_action_receipts r WHERE r.bound_run_id = wt.run_id
              )
              AND (
                CASE
                  WHEN wt.stage IN ('plan_review', 'code_review') THEN COALESCE(
                    json_extract(wt.state_json, '$.planReference.author'),
                    json_extract(wt.state_json, '$.planAuthor'),
                    json_extract(wt.state_json, '$.owner')
                  )
                  WHEN wt.stage IN ('plan', 'repair') THEN COALESCE(
                    json_extract(wt.state_json, '$.review.actor'),
                    json_extract(wt.state_json, '$.reviewer'),
                    json_extract(wt.state_json, '$.owner')
                  )
                  ELSE json_extract(wt.state_json, '$.owner')
                END
              ) IN ('claude', 'codex', 'agy')
          )
          AND NOT EXISTS (
            SELECT 1 FROM anchored_comments c2 WHERE c2.sent_with_message_id = m.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM conversation_message_images img2 WHERE img2.message_id = m.id
          )
        )
      ORDER BY m.sequence DESC
      LIMIT ${CONVERSATION_TIMELINE_MAX_ITEMS + 1}
    ),
    windowed_users AS MATERIALIZED (
      SELECT
        u.*,
        LAG(u.sequence) OVER (ORDER BY u.sequence DESC) AS next_user_sequence,
        COALESCE(
          (
            SELECT r.id
            FROM agent_runs r INDEXED BY agent_runs_user_created_idx
            WHERE r.user_message_id = u.id
              AND r.control_disposition <> 'abandoned'
              AND r.delegation_id IS NULL
            ORDER BY r.created_at DESC, r.id DESC
            LIMIT 1
          ),
          (
            SELECT r2.id
            FROM agent_runs r2 INDEXED BY agent_runs_user_created_idx
            WHERE r2.user_message_id = u.id
              AND r2.control_disposition <> 'abandoned'
            ORDER BY r2.created_at DESC, r2.id DESC
            LIMIT 1
          ),
          u.run_id
        ) AS primary_run_id
      FROM recent_users u
    ),
    resolved_turns AS MATERIALIZED (
      SELECT
        u.*,
        CASE
          WHEN u.primary_run_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM windowed_users u2
              WHERE u2.sequence > u.sequence
                AND COALESCE(u2.primary_run_id, u2.run_id) = u.primary_run_id
            )
          THEN 1 ELSE 0
        END AS has_later_same_run_user,
        COALESCE(
          (
            SELECT iv.id
            FROM (
              SELECT
                a.id,
                a.sequence,
                a.role,
                a.run_id,
                a.source_message_id,
                a.reply_to_message_id,
                a.delegation_id,
                CASE
                  WHEN a.role = 'assistant' AND length(trim(substr(a.content, 1, 512))) > 0
                  THEN 1 ELSE 0
                END AS has_reply_text
              FROM conversation_messages a INDEXED BY conversation_messages_session_visible_sequence_idx
              WHERE a.session_id = u.session_id
                AND a.is_visible = 1
                AND a.sequence > u.sequence
                AND a.sequence < COALESCE(u.next_user_sequence, ${MAX_SQL_SEQUENCE})
              ORDER BY a.sequence DESC
              LIMIT ${TIMELINE_TURN_SCAN_LIMIT}
            ) iv
            WHERE iv.role = 'assistant'
              AND iv.has_reply_text = 1
              AND NOT (iv.run_id IS NULL AND iv.source_message_id IS NOT NULL)
              AND (
                iv.reply_to_message_id IS NULL
                OR iv.reply_to_message_id = u.id
                OR EXISTS (
                  SELECT 1 FROM conversation_messages target
                  WHERE target.id = iv.reply_to_message_id
                    AND target.session_id = u.session_id
                    AND target.sequence > u.sequence
                    AND target.sequence < COALESCE(u.next_user_sequence, ${MAX_SQL_SEQUENCE})
                )
              )
            ORDER BY (CASE WHEN iv.delegation_id IS NULL THEN 0 ELSE 1 END) ASC, iv.sequence DESC
            LIMIT 1
          ),
          (
            SELECT a0.id
            FROM conversation_messages a0 INDEXED BY conversation_messages_visible_segment_reply_unique
            WHERE u.primary_run_id IS NOT NULL
              AND a0.run_id = u.primary_run_id
              AND a0.reply_to_message_id = u.id
              AND a0.role = 'assistant'
              AND a0.is_visible = 1
              AND length(trim(substr(a0.content, 1, 512))) > 0
            LIMIT 1
          )
        ) AS reply_message_id
      FROM windowed_users u
    )
    SELECT
      t.id AS user_message_id,
      t.sequence,
      t.created_at,
      t.prompt_raw,
      t.has_images,
      t.has_terminal,
      t.has_comments,
      t.next_user_sequence,
      t.has_later_same_run_user,
      cm.candidate_exhausted,
      t.reply_message_id,
      substr(reply.content, 1, ${TIMELINE_REPLY_SQL_CHARS}) AS reply_raw,
      reply.state AS reply_message_state,
      COALESCE(reply.agent_id, pr.agent_id) AS agent_id,
      COALESCE(reply.role_id, pr.role_id) AS role_id,
      COALESCE(reply.role_slug, pr.role_slug) AS role_slug,
      COALESCE(reply.role_display_name, pr.role_display_name) AS role_display_name,
      pr.status AS run_status,
      pr.control_disposition AS run_disposition,
      pr.failure_kind AS run_failure_kind,
      pr.native_outcome AS run_native_outcome
    FROM candidate_meta cm
    LEFT JOIN resolved_turns t ON 1 = 1
    LEFT JOIN conversation_messages reply ON reply.id = t.reply_message_id
    LEFT JOIN agent_runs pr ON pr.id = t.primary_run_id
    ORDER BY t.sequence DESC
  `)

  const turnRows = rows.filter(
    (
      row,
    ): row is TimelineSqlRow & {
      readonly user_message_id: string
      readonly sequence: number
      readonly created_at: string
    } => row.user_message_id !== null && row.sequence !== null && row.created_at !== null,
  )
  const hasOlderTurns =
    turnRows.length > CONVERSATION_TIMELINE_MAX_ITEMS || Boolean(rows[0]?.candidate_exhausted)
  const boundedRows = turnRows.slice(0, CONVERSATION_TIMELINE_MAX_ITEMS).toReversed()
  const turns: ConversationTimelineTurn[] = []
  for (const row of boundedRows) {
    const promptPreview = normalizeTimelinePreview(
      row.prompt_raw,
      CONVERSATION_TIMELINE_PROMPT_CHARS,
    )
    const replyPreview = normalizeTimelinePreview(row.reply_raw, CONVERSATION_TIMELINE_REPLY_CHARS)
    const parsedAgent = row.agent_id ? runtimeAgentIdSchema.safeParse(row.agent_id) : undefined
    const parsedRoleId = row.role_id ? roleIdSchema.safeParse(row.role_id) : undefined
    const normalizedSlug = row.role_slug?.trim()
    const normalizedDisplayName = row.role_display_name?.trim()
    const roleSlug = normalizedSlug && normalizedSlug.length <= 32 ? normalizedSlug : undefined
    const roleDisplayName = normalizedDisplayName
      ? truncateUtf16Safe(normalizedDisplayName, MAX_ROLE_DISPLAY_NAME_CHARS)
      : undefined
    const turn: ConversationTimelineTurn = {
      userMessageId: row.user_message_id,
      sequence: row.sequence,
      createdAt: row.created_at,
      promptPreview,
      promptKind: derivePromptKind(promptPreview, row),
      replyState: deriveReplyState(row, replyPreview),
    }
    if (row.reply_message_id) turn.replyMessageId = row.reply_message_id
    if (replyPreview) turn.replyPreview = replyPreview
    if (parsedAgent?.success) turn.agentId = parsedAgent.data
    if (parsedRoleId?.success) turn.roleId = parsedRoleId.data
    if (roleSlug) turn.roleSlug = roleSlug
    if (roleDisplayName) turn.roleDisplayName = roleDisplayName
    turns.push(turn)
  }

  return trimTurnsToByteBudget(input.sessionId, observation, turns, hasOlderTurns)
}
