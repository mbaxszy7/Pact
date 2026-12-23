import { sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  COLLABORATION_PAGE_ITEMS,
  MAX_TERMINAL_ATTACHMENTS_JSON_BYTES,
  collaborationDocumentSchema,
  projectAssistantDisplayText,
  storedCommentAnchor,
  terminalAttachmentSnapshotsSchema,
  type CollaborationSourceAnyRead,
} from '@pact/contracts'
import { visionImageSchema, type ConversationImage } from '@pact/contracts/images'

import type { ConversationRepositoryHost } from './context.js'

import { acceptedHistoryMessage, historyAllowed } from '../live-predicates.js'
import { sliceValidUtf8Window, trimToSurrogateSafePrefix } from '../side-chat-cutoff-storage.js'

/** Captured by the host, never parsed from tool arguments. */
export interface SessionHistoryScope {
  readonly sessionId: string
  readonly throughSequence: number
  readonly afterSequence?: number | undefined
  readonly workflowScope?: { readonly taskId: string; readonly inputSequence: number }
}

interface CatalogRow {
  messageId: string
  sequence: number
  revision: number
  speaker: string
  roleSlug: string | null
  preview: string
  hasComments: number
  terminalCount: number | null
  imageCount: number
  cutoffId: string | null
}

function terminalText(
  repo: ConversationRepositoryHost,
  sessionId: string,
  request: CollaborationSourceAnyRead,
  revision: number,
) {
  const row = repo.database.get<{
    snapshot: string | null
    document: string | null
    absent: number
  }>(sql`
    SELECT m.terminal_attachments_json IS NULL AS absent, CASE WHEN length(CAST(m.terminal_attachments_json AS BLOB)) <= ${MAX_TERMINAL_ATTACHMENTS_JSON_BYTES}
             THEN m.terminal_attachments_json END AS snapshot,
      (SELECT json_extract(j.value, '$.source') FROM conversation_run_source_refs r, json_each(r.documents_json) j
       WHERE r.run_id = ${request.runId} AND r.source_message_id = m.id AND r.source_revision = ${revision}
         AND json_extract(j.value, '$.key') = 'terminal_attachments' LIMIT 1) AS document
    FROM conversation_messages m WHERE m.id = ${request.messageId} AND m.session_id = ${sessionId}`)
  if (!row || (row.absent && !row.document)) throw Error('source_missing')
  let snapshots
  try {
    let text = row.snapshot
    if (row.document) {
      const ref = collaborationDocumentSchema.parse(JSON.parse(row.document))
      if (ref.bytes > MAX_TERMINAL_ATTACHMENTS_JSON_BYTES || ref.chars > ref.bytes) throw Error()
      text = repo.collaborationRawRange(sessionId, ref, 0, ref.chars)
      if (createHash('sha256').update(text).digest('hex') !== ref.sha256) throw Error()
    }
    if (!text) throw Error()
    snapshots = terminalAttachmentSnapshotsSchema.parse(JSON.parse(text))
    if (request.ordinal === undefined) return text
  } catch {
    throw Error('source_corrupt')
  }
  const value = snapshots[request.ordinal]
  if (!value) throw Error('source_missing')
  return JSON.stringify(value)
}

function textWindow(bytes: Buffer, total: number, offset: number, revision: number) {
  if (offset > total || (offset < total && !bytes.length)) throw Error('invalid_offset')
  const { text, leadSkip } = sliceValidUtf8Window(bytes, offset, total)
  if (leadSkip) throw Error('invalid_offset')
  return { kind: 'text' as const, text, total, revision }
}

/** Bounded current-version reads. Only cutoff/document sources retain prior revisions. */
export function readSessionHistory(
  repo: ConversationRepositoryHost,
  scope: SessionHistoryScope,
  request: CollaborationSourceAnyRead,
  ids?: string[],
) {
  const { sessionId, throughSequence, afterSequence = -1, workflowScope } = scope
  const { offset, part, messageId, commentId } = request
  if (
    !Number.isSafeInteger(throughSequence) ||
    !Number.isSafeInteger(afterSequence) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (ids && ids.length > COLLABORATION_PAGE_ITEMS)
  )
    throw Error('invalid_scope')
  const db = repo.database
  const upper =
    part === 'catalog' && request.source === 'session_history'
      ? throughSequence - offset
      : throughSequence
  const eligible = sql`m.session_id = ${sessionId} AND m.is_visible = 1
    AND m.sequence > ${afterSequence} AND m.sequence <= ${upper}
    AND ${historyAllowed(sql`m`)}
    AND ${
      workflowScope
        ? sql`m.state = 'complete' AND m.role IN ('user','assistant') AND EXISTS (
          SELECT 1 FROM workflow_turns w WHERE w.run_id = m.run_id
            AND w.task_id = ${workflowScope.taskId} AND w.input_sequence <= ${workflowScope.inputSequence})`
        : acceptedHistoryMessage(sql`m`)
    }`
  const origin = sql`(SELECT c.id FROM conversation_cutoffs c
    WHERE c.id = json_extract(m.origin_side_chat_json, '$.cutoffId') AND c.owner_kind = 'sync_main'
      AND c.source_session_id = json_extract(m.origin_side_chat_json, '$.sideChatId')
      AND c.max_message_sequence >= 0)`
  if (request.source === 'cutoff') {
    if (
      workflowScope ||
      !request.originMessageId ||
      !db.get(sql`
      SELECT 1 FROM conversation_messages m WHERE m.id = ${request.originMessageId}
        AND ${eligible} AND m.role = 'user' AND ${origin} = ${request.cutoffId}`)
    )
      throw Error('unauthorized')
    return { kind: 'cutoff' as const }
  }
  if (part === 'catalog' || ids) {
    const selection = ids
      ? sql`json_each(${JSON.stringify(ids)}) wanted CROSS JOIN conversation_messages m ON m.id = wanted.value`
      : sql`conversation_messages m INDEXED BY conversation_messages_session_visible_sequence_idx`
    const rows = db.all<CatalogRow>(sql`
      SELECT m.id AS messageId, m.sequence, m.content_revision AS revision, m.role_slug AS roleSlug,
        CASE WHEN m.role = 'assistant' THEN coalesce(m.agent_id, 'assistant')
          WHEN m.origin_cross_session_json IS NOT NULL THEN 'cross_session_peer' ELSE 'user' END AS speaker,
        substr(m.content, 1, 256) AS preview,
        EXISTS (SELECT 1 FROM anchored_comments a WHERE a.sent_with_message_id = m.id AND a.session_id = m.session_id) AS hasComments,
        CASE WHEN m.terminal_attachments_json IS NULL THEN 0
          WHEN length(CAST(m.terminal_attachments_json AS BLOB)) > ${MAX_TERMINAL_ATTACHMENTS_JSON_BYTES} THEN NULL
          WHEN json_valid(m.terminal_attachments_json) THEN CASE WHEN json_type(m.terminal_attachments_json)='array'
            THEN json_array_length(m.terminal_attachments_json) END END AS terminalCount,
        (SELECT count(*) FROM conversation_message_images i JOIN conversation_image_assets a ON a.id = i.image_id
          WHERE i.message_id = m.id AND a.committed = 1 AND a.ready = 1) AS imageCount,
        ${workflowScope ? sql`NULL` : origin} AS cutoffId
      FROM ${selection}
      WHERE ${eligible}
      ORDER BY m.sequence DESC LIMIT ${COLLABORATION_PAGE_ITEMS + 1}`)
    return {
      kind: 'catalog' as const,
      rows: rows.map(({ preview, hasComments, roleSlug, ...row }) =>
        Object.assign(row, {
          ...(roleSlug ? { roleSlug } : {}),
          hasComments: Boolean(hasComments),
          preview: trimToSurrogateSafePrefix(
            row.speaker === 'user' || row.speaker === 'cross_session_peer'
              ? preview
              : projectAssistantDisplayText(preview, { phase: 'preview' }),
            160,
          ),
        }),
      ),
    }
  }

  const target = db.get<{ revision: number }>(sql`SELECT m.content_revision AS revision
    FROM conversation_messages m WHERE m.id = ${messageId} AND ${eligible}`)
  if (!target) throw Error('unauthorized')
  if (request.revision !== undefined && target.revision !== request.revision)
    throw Error('revision_changed')
  if (part === 'images' || part === 'image') {
    const linked = sql`FROM conversation_message_images i
      JOIN conversation_image_assets a ON a.id = i.image_id
      WHERE i.message_id = ${messageId} AND a.committed = 1 AND a.ready = 1`
    if (part === 'images') {
      const rows = db.all<
        Pick<ConversationImage, 'name' | 'width' | 'height' | 'mediaType'> & {
          imageId: string
          ordinal: number
        }
      >(sql`
        SELECT a.id AS imageId,i.ordinal,a.name,a.width,a.height,a.media_type AS mediaType
        ${linked} AND i.ordinal >= ${offset} ORDER BY i.ordinal LIMIT ${COLLABORATION_PAGE_ITEMS + 1}`)
      return { kind: 'images' as const, rows, revision: target.revision }
    }
    const row = db.get(sql`SELECT a.id,coalesce(a.storage_object_id,a.id) AS storageObjectId,
      a.bytes,a.width,a.height,a.media_type AS mediaType,a.sha256 ${linked} AND a.id = ${request.imageId}`)
    if (!row) throw Error('unauthorized')
    return {
      kind: 'image' as const,
      image: visionImageSchema.parse(row),
      revision: target.revision,
    }
  }
  if (part === 'message') {
    // Pull a bounded suffix, even for a multi-MiB body. Apply the same visible byte
    // boundary to every page, including when a control crosses a page boundary.
    const row = db.get<{ bytes: Buffer | null; total: number; tail: Buffer | null }>(sql`
      SELECT substr(CAST(content AS BLOB), ${offset + 1}, 32768) AS bytes, length(CAST(content AS BLOB)) AS total,
        CASE WHEN role='assistant' THEN substr(CAST(content AS BLOB),-32768) END AS tail
      FROM conversation_messages WHERE id = ${messageId} AND session_id = ${sessionId} AND content_revision = ${target.revision}`)
    if (!row) throw Error('revision_changed')
    const tail = row.tail?.toString('utf8') ?? ''
    const visible = projectAssistantDisplayText(tail, { phase: 'complete' })
    const total = row.total - Buffer.byteLength(tail.slice(visible.length))
    return textWindow(
      row.bytes?.subarray(0, Math.max(0, total - offset)) ?? Buffer.alloc(0),
      total,
      offset,
      target.revision,
    )
  }
  const sentComments = sql`FROM anchored_comments a JOIN conversation_messages m ON m.id = a.sent_with_message_id
      LEFT JOIN conversation_input_batches b ON b.session_id = m.session_id AND b.message_id = m.id
      LEFT JOIN conversation_input_batch_members bm ON bm.batch_id = b.id AND bm.comment_id = a.id
      WHERE a.sent_with_message_id = ${messageId} AND a.session_id = ${sessionId}
        AND (b.id IS NULL OR bm.state <> 'withdrawn')`
  if (part === 'comments') {
    const rows = db.all<{ commentId: string; position: number }>(sql`
      SELECT a.id AS commentId, a.position ${sentComments} AND a.position >= ${offset}
      ORDER BY a.position LIMIT ${COLLABORATION_PAGE_ITEMS + 1}`)
    return { kind: 'comments' as const, rows, revision: target.revision }
  }
  let text: string
  if (part === 'comment') {
    const comment = db.get<{
      body: string
      anchor: string
      digest: string | null
      revision: number
      frozen: number | null
    }>(sql`
      SELECT a.body, coalesce(bm.anchor_json,a.anchor_json) AS anchor, bm.body_sha256 AS digest,
        a.draft_revision AS revision, bm.comment_revision AS frozen
      ${sentComments} AND a.id = ${commentId}`)
    if (!comment) throw Error('unauthorized')
    if (
      comment.digest &&
      (comment.frozen !== comment.revision ||
        createHash('sha256').update(comment.body).digest('hex') !== comment.digest)
    )
      throw Error('revision_changed')
    try {
      text = JSON.stringify({
        commentId,
        messageId,
        body: comment.body,
        anchor: storedCommentAnchor(JSON.parse(comment.anchor)),
      })
    } catch {
      throw Error('source_corrupt')
    }
  } else if (part === 'terminal') {
    text = terminalText(repo, sessionId, request, target.revision)
  } else throw Error('invalid_selection')
  const bytes = Buffer.from(text)
  return textWindow(bytes.subarray(offset, offset + 32768), bytes.length, offset, target.revision)
}
