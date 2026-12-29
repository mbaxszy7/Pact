import { and, asc, eq, getTableColumns, sql } from 'drizzle-orm'

import {
  CONVERSATION_MARKDOWN_BYTES,
  isConversationBackgroundReport,
  projectAssistantDisplayText,
  type ConversationMessage,
  type WorkflowHandoffMessageMeta,
} from '@pact/contracts'

import type { ProjectedSessionTitle } from '../session-projection.js'
import type { ConversationRepositoryHost } from './context.js'

import { segmentMetadata } from '../conversation-output-snapshots.js'
import {
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
} from '../schema/index.js'
import { liveOriginCrossSessionSources } from '../session-control-queries.js'
import { toConversationAttachments } from './conversation-attachment-helpers.js'
import { messageTail } from './fanout-delegation-queries.js'
import { liveWorkflowHandoffs } from './handoff-workflow-queries.js'
import {
  liveOriginSideChatTitles,
  liveProtectiveCheckpointIds,
  systemKindForMessage,
  toMessageRoute,
  toMessageSkills,
  toOriginCrossSession,
  toOriginSideChat,
  toTerminalAttachments,
  toWorkspaceRestore,
  truncateUtf16Safe,
} from './helpers.js'
import { streamRange, messageText, messageBytes } from './stream-chunks.js'
import {
  BODY_INTERNAL_READ_BYTES,
  BODY_PREVIEW_CHARS,
  INLINE_CONTENT_BYTES,
  OversizedConversationEntityError,
  RunOperationConflictError,
  TaskResultRangeError,
  StaleConversationCursorError,
} from './types.js'

function messageInSession(messageId: string, sessionId: string) {
  return and(eq(conversationMessages.id, messageId), eq(conversationMessages.sessionId, sessionId))
}

export function pageMessageQuery(repo: ConversationRepositoryHost) {
  return repo.database
    .select({
      id: conversationMessages.id,
      sessionId: conversationMessages.sessionId,
      runId: conversationMessages.runId,
      isVisible: conversationMessages.isVisible,
      replyToMessageId: conversationMessages.replyToMessageId,
      role: conversationMessages.role,
      agentId: conversationMessages.agentId,
      roleId: conversationMessages.roleId,
      roleSlug: conversationMessages.roleSlug,
      roleDisplayName: conversationMessages.roleDisplayName,
      roleCapability: conversationMessages.roleCapability,
      rolePersistence: conversationMessages.rolePersistence,
      contextMode: conversationMessages.contextMode,
      delegationId: conversationMessages.delegationId,
      fanoutBatchId: conversationMessages.fanoutBatchId,
      routeKind: conversationMessages.routeKind,
      routeAgentsJson: conversationMessages.routeAgentsJson,
      routePendingAgentId: conversationMessages.routePendingAgentId,
      sourceMessageId: conversationMessages.sourceMessageId,
      originSideChatJson: conversationMessages.originSideChatJson,
      originCrossSessionJson: conversationMessages.originCrossSessionJson,
      workspaceRestoreJson: conversationMessages.workspaceRestoreJson,
      terminalAttachmentsJson: conversationMessages.terminalAttachmentsJson,
      conversationAttachmentsJson: conversationMessages.conversationAttachmentsJson,
      skillsJson: sql<
        string | null
      >`json_extract(${conversationMessages.skillInvocationJson}, '$.selections')`,
      state: conversationMessages.state,
      sequence: conversationMessages.sequence,
      createdAt: conversationMessages.createdAt,
      updatedAt: conversationMessages.updatedAt,
      contentBytes: messageBytes,
      contentRevision: conversationMessages.contentRevision,
      // The outer column must remain qualified: a raw interpolated column here
      // renders unqualified and SQLite resolves it against the inner table.
      hasComments: sql<number>`EXISTS (SELECT 1 FROM anchored_comments c WHERE c.sent_with_message_id = "conversation_messages"."id" LIMIT 1)`,
      content: sql<string>`CASE WHEN ${messageBytes} <= ${INLINE_CONTENT_BYTES} THEN ${messageText} ELSE substr(${conversationMessages.content}, 1, ${BODY_PREVIEW_CHARS}) END`,
    })
    .from(conversationMessages)
}

export function message(
  repo: ConversationRepositoryHost,
  messageId: string,
  sessionId: string,
): ConversationMessage | undefined {
  const row = repo.database
    .select({
      id: conversationMessages.id,
      sessionId: conversationMessages.sessionId,
      runId: conversationMessages.runId,
      replyToMessageId: conversationMessages.replyToMessageId,
      role: conversationMessages.role,
      agentId: conversationMessages.agentId,
      roleId: conversationMessages.roleId,
      roleSlug: conversationMessages.roleSlug,
      roleDisplayName: conversationMessages.roleDisplayName,
      roleCapability: conversationMessages.roleCapability,
      rolePersistence: conversationMessages.rolePersistence,
      contextMode: conversationMessages.contextMode,
      delegationId: conversationMessages.delegationId,
      fanoutBatchId: conversationMessages.fanoutBatchId,
      routeKind: conversationMessages.routeKind,
      routeAgentsJson: conversationMessages.routeAgentsJson,
      routePendingAgentId: conversationMessages.routePendingAgentId,
      sourceMessageId: conversationMessages.sourceMessageId,
      originSideChatJson: conversationMessages.originSideChatJson,
      originCrossSessionJson: conversationMessages.originCrossSessionJson,
      workspaceRestoreJson: conversationMessages.workspaceRestoreJson,
      terminalAttachmentsJson: conversationMessages.terminalAttachmentsJson,
      conversationAttachmentsJson: conversationMessages.conversationAttachmentsJson,
      skillsJson: sql<
        string | null
      >`json_extract(${conversationMessages.skillInvocationJson}, '$.selections')`,
      state: conversationMessages.state,
      sequence: conversationMessages.sequence,
      createdAt: conversationMessages.createdAt,
      updatedAt: conversationMessages.updatedAt,
      contentBytes: messageBytes,
      contentRevision: conversationMessages.contentRevision,
      content: sql<
        string | null
      >`CASE WHEN ${messageBytes} <= ${CONVERSATION_MARKDOWN_BYTES} THEN ${messageText} ELSE NULL END`,
    })
    .from(conversationMessages)
    .where(messageInSession(messageId, sessionId))
    .get()
  if (!row) return undefined
  if (row.content === null) throw new OversizedConversationEntityError()
  return toMessage(repo, { ...row, content: row.content })
}

/** Internal consumers may hydrate one complete body within the existing 8 MiB work budget. */
export function internalMessage(
  repo: ConversationRepositoryHost,
  messageId: string,
  sessionId: string,
): ConversationMessage | undefined {
  const row = repo.database
    .select({
      ...getTableColumns(conversationMessages),
      content: sql<
        string | null
      >`CASE WHEN ${messageBytes} <= ${BODY_INTERNAL_READ_BYTES} THEN ${messageText} ELSE NULL END`,
    })
    .from(conversationMessages)
    .where(messageInSession(messageId, sessionId))
    .get()
  if (!row) return undefined
  if (row.content === null)
    throw new RunOperationConflictError(
      'This body exceeds the 8 MiB internal working capacity. Its original content was preserved.',
    )
  return toMessage(repo, { ...row, content: row.content })
}

export function messageMetadata(
  repo: ConversationRepositoryHost,
  messageId: string,
  sessionId: string,
): { contentRevision: number; contentBytes: number; sequence: number } | undefined {
  return repo.database
    .select({
      sequence: conversationMessages.sequence,
      contentRevision: conversationMessages.contentRevision,
      contentBytes: messageBytes,
    })
    .from(conversationMessages)
    .where(messageInSession(messageId, sessionId))
    .get()
}

type SectionRequest = {
  sessionId: string
  runId: string
  messageId: string
  section: 'full' | 'conclusion'
  offset?: number
  maxChars?: number
}
type Checkpoint = { utf16Offset: number; byteOffset: number }
export type AnswerCheckpoints = Map<string, Checkpoint>
const SCAN_CHUNK_BYTES = 8192
const MAX_CHECKPOINTS = 32

/** Offsets are UTF-16 units relative to the selected section of a visible answer. */
export function readAssistantSection(repo: ConversationRepositoryHost, input: SectionRequest) {
  const reader = sectionSteps(repo, input)
  let step = reader.next()
  while (!step.done) step = reader.next()
  return step.value
}

export async function readAssistantSectionAsync(
  repo: ConversationRepositoryHost,
  input: SectionRequest,
  checkpoints: AnswerCheckpoints,
  signal: AbortSignal | undefined,
  assertActive: () => void,
) {
  const deadline = performance.now() + 5000
  const check = () => {
    signal?.throwIfAborted()
    if (performance.now() >= deadline)
      throw new RunOperationConflictError('Reading the task result timed out.')
  }
  check()
  const reader = sectionSteps(repo, input, { check, checkpoints })
  for (;;) {
    const step = reader.next()
    check()
    if (step.done) return step.value
    // oxlint-disable-next-line no-await-in-loop -- Revalidate the live Lead before resuming the next 32 KiB.
    await new Promise<void>((resolve) => setImmediate(resolve))
    check()
    assertActive()
  }
}

function* sectionSteps(
  repo: ConversationRepositoryHost,
  input: SectionRequest,
  scan?: { check: () => void; checkpoints: AnswerCheckpoints },
) {
  const { sessionId, runId, messageId, section, offset = 0, maxChars = 4096 } = input
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > 4096
  )
    throw new TaskResultRangeError('Invalid answer range.')
  const row = repo.database.get<{
    contentRevision: number
    inlineBytes: number
    finalSegmentOffset: number | null
    content: string | null
    id: string | null
    sha256: string | null
    bytes: number
    chars: number
  }>(sql`
    SELECT m.content_revision contentRevision, m.final_segment_offset finalSegmentOffset,octet_length(m.content) inlineBytes,
      CASE WHEN b.id IS NULL AND octet_length(m.content) <= ${INLINE_CONTENT_BYTES}
        THEN m.content END content, b.id, b.hash sha256, b.bytes, b.chars
    FROM conversation_messages m LEFT JOIN conversation_body_inputs b
      ON b.committed_message_id=m.id AND b.session_id=m.session_id AND b.source_run_id=m.run_id
      AND b.purpose='answer' AND b.sealed=1
      AND (m.content='' OR b.bytes=octet_length(m.content))
    WHERE m.id=${messageId} AND m.session_id=${sessionId} AND m.run_id=${runId}
      AND m.role='assistant' AND m.is_visible=1 AND m.state='complete'
    ORDER BY b.rowid DESC LIMIT 1`)
  if (!row && section === 'full') {
    // A live range is a revisioned preview, never a settled conclusion or a sealed document.
    const live = repo.database.get<{ prefix: string; chars: number; revision: number }>(sql`
      SELECT content prefix,content_chars chars,content_revision revision FROM conversation_messages
      WHERE id=${messageId} AND session_id=${sessionId} AND run_id=${runId}
        AND role='assistant' AND is_visible=1 AND state='streaming' AND octet_length(content)<=${BODY_INTERNAL_READ_BYTES}`)
    if (!live) return undefined
    if (offset > live.chars) throw new TaskResultRangeError('Answer offset is out of range.')
    const range = streamRange(
      repo.database,
      'message',
      messageId,
      live.prefix,
      offset,
      maxChars + 2,
    )
    return answerPage(range.text, offset, maxChars, live.revision)
  }
  if (!row) return undefined
  const document =
    row.id && row.sha256
      ? { id: row.id, sha256: row.sha256, bytes: row.bytes, chars: row.chars }
      : undefined
  if (!document && row.content === null && section === 'full') {
    if (row.inlineBytes <= BODY_INTERNAL_READ_BYTES) {
      scan?.check()
      const source = repo.database.get<{ body: Buffer }>(sql`SELECT CAST(content AS BLOB) AS body
        FROM conversation_messages WHERE id=${messageId} AND session_id=${sessionId} AND run_id=${runId}
        AND content_revision=${row.contentRevision} AND octet_length(content)=${row.inlineBytes}
        AND role='assistant' AND is_visible=1 AND state='complete'`)
      if (!source) throw new RunOperationConflictError('The answer changed during reading.')
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source.body)
      if (offset > text.length) throw new TaskResultRangeError('Answer offset is out of range.')
      return answerPage(
        text.slice(offset, offset + maxChars + 1),
        offset,
        maxChars,
        row.contentRevision,
      )
    }
    // Larger inline answers have no UTF-16 index. SQLite text substr counts code
    // points, so decode bounded byte slices and count JS units, including NULs.
    if (offset > row.inlineBytes) throw new TaskResultRangeError('Answer offset is out of range.')
    // For BMP-only text, scalar offsets and UTF-16 offsets coincide. Avoid
    // copying a long prefix through JS when seeking in such reports.
    const key = `${sessionId}:${messageId}:${row.contentRevision}`
    const cache = scan?.checkpoints
    const prior = cache?.get(key)
    const direct = prior
      ? undefined
      : repo.database.get<{
          text: string
          units: number
        }>(sql`SELECT substr(content,${offset + 1},${maxChars + 1}) text,length(content) units
      FROM conversation_messages WHERE id=${messageId} AND session_id=${sessionId} AND run_id=${runId}
        AND content_revision=${row.contentRevision} AND instr(content,char(0))=0
        AND content NOT GLOB ('*['||char(65536)||'-'||char(1114111)||']*')`)
    if (direct) {
      if (offset > direct.units) throw new TaskResultRangeError('Answer offset is out of range.')
      return answerPage(direct.text, offset, maxChars, row.contentRevision)
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const start = prior && prior.utf16Offset <= offset ? prior : { utf16Offset: 0, byteOffset: 0 }
    let skip = offset - start.utf16Offset,
      range = '',
      decodedBytes = start.byteOffset
    let checkpoint: Checkpoint | undefined
    let chunks = 0
    for (let pos = start.byteOffset; pos < row.inlineBytes && range.length <= maxChars;) {
      if (scan && chunks && chunks % 4 === 0) yield
      scan?.check()
      const part = repo.database.get<{
        chunk: Buffer
      }>(sql`SELECT substr(CAST(content AS BLOB),${pos + 1},${SCAN_CHUNK_BYTES}) chunk
        FROM conversation_messages WHERE id=${messageId} AND session_id=${sessionId} AND run_id=${runId}
          AND content_revision=${row.contentRevision} AND role='assistant' AND is_visible=1 AND state='complete'`)
      if (!part?.chunk.length)
        throw new RunOperationConflictError('The answer changed during reading.')
      chunks++
      pos += part.chunk.length
      const chunk = decoder.decode(part.chunk, { stream: pos < row.inlineBytes })
      if (skip >= chunk.length) {
        skip -= chunk.length
        // The streaming decoder may still own an incomplete UTF-8 scalar.
        decodedBytes += Buffer.byteLength(chunk)
        continue
      }
      // The tool can shorten the excerpt for its JSON budget. Save the requested
      // start, which is never ahead of the actual next offset.
      if (cache && !checkpoint)
        checkpoint = {
          utf16Offset: offset,
          byteOffset: decodedBytes + Buffer.byteLength(chunk.slice(0, skip)),
        }
      range += chunk.slice(skip, skip + maxChars + 1 - range.length)
      skip = 0
    }
    if (skip) throw new TaskResultRangeError('Answer offset is out of range.')
    const page = answerPage(range, offset, maxChars, row.contentRevision)
    if (cache && checkpoint) {
      scan?.check()
      cache.delete(key)
      cache.set(key, checkpoint)
      if (cache.size > MAX_CHECKPOINTS) cache.delete(cache.keys().next().value!)
    }
    return page
  }
  const inline =
    row.content ??
    (!document && section === 'conclusion'
      ? messageTail(repo, messageId, sessionId, 8192)
      : undefined)
  if (!document && inline === undefined) return undefined
  const readRange = (start: number, end: number) =>
    document
      ? repo.collaborationRawRange(sessionId, document, start, end)
      : inline!.slice(start, end)
  let end = document?.chars ?? inline!.length
  const tailStart = Math.max(0, end - 8192)
  let tail: string | undefined
  let start = 0
  if (section === 'conclusion') {
    // Strip only the actual suffix, never a protocol example at an intermediate page boundary.
    tail = readRange(tailStart, end)
    end =
      tailStart +
      projectAssistantDisplayText(tail, {
        audience: 'delegated',
        hasPrefix: tailStart > 0 || (!document && row.content === null),
      }).trimEnd().length
    const boundary = row.finalSegmentOffset
    if (
      (document || row.content !== null) &&
      boundary !== null &&
      Number.isSafeInteger(boundary) &&
      boundary >= 0 &&
      boundary < end
    ) {
      start = boundary
    } else {
      start = Math.max(0, end - BODY_PREVIEW_CHARS)
      if (start && /[\uDC00-\uDFFF]/u.test(readRange(start, start + 1))) start++
    }
  }
  const cursor = start + offset
  if (cursor > end) throw new TaskResultRangeError('Answer offset is out of range.')
  const limit = Math.min(cursor + maxChars + 1, end)
  const range =
    tail !== undefined && cursor >= tailStart
      ? tail.slice(cursor - tailStart, limit - tailStart)
      : readRange(cursor, limit)
  return answerPage(range, offset, maxChars, row.contentRevision)
}

function answerPage(range: string, offset: number, maxChars: number, contentRevision: number) {
  const text = truncateUtf16Safe(range, maxChars)
  if ((range.length > 0 && !text) || /^[\uDC00-\uDFFF]/u.test(text))
    throw new TaskResultRangeError('Answer range splits a Unicode character.')
  return {
    text,
    contentRevision,
    nextOffset: text.length < range.length ? offset + text.length : null,
  }
}

/** Reads a bounded leading text preview directly in SQLite without hydrating >8 MiB bodies. */
export function messagePreview(
  repo: ConversationRepositoryHost,
  messageId: string,
  sessionId: string,
  maxChars = 240,
): string | undefined {
  const limit = Math.max(1, Math.min(2048, Math.trunc(maxChars)))
  const row = repo.database
    .select({
      preview: sql<string>`substr(${conversationMessages.content}, 1, ${limit})`,
    })
    .from(conversationMessages)
    .where(messageInSession(messageId, sessionId))
    .get()
  if (row?.preview && row.preview.trim().length > 0) return row.preview
  const part = repo.database
    .select({
      preview: sql<string>`substr(${conversationBodyParts.text}, 1, ${limit})`,
    })
    .from(conversationBodyInputs)
    .innerJoin(conversationBodyParts, eq(conversationBodyParts.inputId, conversationBodyInputs.id))
    .where(
      and(
        eq(conversationBodyInputs.sessionId, sessionId),
        eq(conversationBodyInputs.committedMessageId, messageId),
      ),
    )
    .orderBy(asc(conversationBodyParts.offset))
    .limit(1)
    .get()
  return part?.preview ?? row?.preview
}

export function toMessage(
  repo: ConversationRepositoryHost,
  row: Omit<
    typeof conversationMessages.$inferSelect,
    | 'contentChars'
    | 'isVisible'
    | 'finalSegmentOffset'
    | 'skillInvocationJson'
    | 'originSideChatJson'
    | 'originCrossSessionJson'
    | 'workspaceRestoreJson'
    | 'terminalAttachmentsJson'
    | 'conversationAttachmentsJson'
  > & {
    isVisible?: boolean
    skillInvocationJson?: string | null
    originSideChatJson?: string | null
    originCrossSessionJson?: string | null
    workspaceRestoreJson?: string | null
    terminalAttachmentsJson?: string | null
    conversationAttachmentsJson?: string | null
    skillsJson?: string | null
  },
  liveSideChatTitles?: ReadonlyMap<string, ProjectedSessionTitle>,
  liveProtectiveIds?: ReadonlySet<string>,
  liveHandoffs?: ReadonlyMap<string, WorkflowHandoffMessageMeta>,
): ConversationMessage {
  const resolvedTitles = liveSideChatTitles ?? liveOriginSideChatTitles(repo, [row])
  const resolvedCrossSessionSources = liveOriginCrossSessionSources(repo.database, [row])
  const resolvedProtectiveIds = liveProtectiveIds ?? liveProtectiveCheckpointIds(repo, [row])
  const resolvedHandoffs = liveHandoffs ?? liveWorkflowHandoffs(repo, [row])
  const segMeta = row.role === 'assistant' ? segmentMetadata(repo.database, row.id) : undefined
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    content: row.content,
    ...(segMeta ? segMeta : {}),
    ...repo.messageImageMetadata(row.id),
    contentRevision: row.contentRevision,
    state: row.state,
    sequence: row.sequence,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.replyToMessageId ? { replyToMessageId: row.replyToMessageId } : {}),
    ...(row.agentId ? { agentId: row.agentId } : {}),
    ...(row.roleId ? { roleId: row.roleId } : {}),
    ...(row.roleSlug ? { roleSlug: row.roleSlug } : {}),
    ...(row.roleDisplayName ? { roleDisplayName: row.roleDisplayName } : {}),
    ...(row.roleCapability ? { roleCapability: row.roleCapability } : {}),
    ...(row.rolePersistence ? { rolePersistence: row.rolePersistence } : {}),
    ...(row.contextMode ? { contextMode: row.contextMode } : {}),
    ...(row.delegationId ? { delegationId: row.delegationId } : {}),
    ...(row.fanoutBatchId ? { fanoutBatchId: row.fanoutBatchId } : {}),
    ...(row.sourceMessageId ? { sourceMessageId: row.sourceMessageId } : {}),
    ...(row.isVisible === false && isConversationBackgroundReport(row)
      ? { historicalBackgroundReport: true as const }
      : {}),
    ...(row.routePendingAgentId ? { pendingAgentId: row.routePendingAgentId } : {}),
    ...toMessageRoute(row),
    ...toMessageSkills(row),
    ...toOriginSideChat(row, resolvedTitles),
    ...toOriginCrossSession(row, resolvedCrossSessionSources),
    ...toWorkspaceRestore(row, resolvedProtectiveIds),
    ...(systemKindForMessage(row.role, row.content)
      ? { systemKind: systemKindForMessage(row.role, row.content)! }
      : {}),
    ...toTerminalAttachments(row),
    ...toConversationAttachments(row),
    ...(resolvedHandoffs.get(row.id) ? { workflowHandoff: resolvedHandoffs.get(row.id)! } : {}),
  }
}

export function readActivityBody(
  db: ConversationRepositoryHost['database'],
  input: { activityId: string; sessionId: string; offset: number; detailRevision: number },
  count: number,
) {
  const row = db.get<{
    revision: number
    prefix: string | null
    text: string | null
    chars: number | null
    hasNul: number
  }>(sql`
 SELECT detail_revision revision,
 CASE WHEN detail_bytes<=octet_length(CAST(detail AS BLOB)) THEN instr(CAST(detail AS BLOB), X'00') ELSE 0 END hasNul,
 CASE WHEN detail_bytes>octet_length(CAST(detail AS BLOB)) THEN detail END prefix,
 CASE WHEN detail_bytes<=octet_length(CAST(detail AS BLOB)) THEN substr(detail,${input.offset + 1},${count}) END text,
 CASE WHEN detail_bytes<=octet_length(CAST(detail AS BLOB)) THEN length(detail) END chars
 FROM agent_run_activities WHERE id=${input.activityId} AND session_id=${input.sessionId}`)
  if (!row) throw new Error('The selected Conversation item is unavailable.')
  if (row.revision !== input.detailRevision) throw new StaleConversationCursorError()
  if (row.hasNul > 0) {
    const raw = db.get<{ body: Buffer }>(
      sql`SELECT CAST(detail AS BLOB) body FROM agent_run_activities WHERE id=${input.activityId} AND session_id=${input.sessionId} AND detail_revision=${input.detailRevision}`,
    )
    if (!raw) throw new StaleConversationCursorError()
    const units = Array.from(Buffer.from(raw.body).toString('utf8'))
    if (input.offset > units.length) throw new Error('Body offset is invalid.')
    const end = input.offset + count
    return {
      text: units.slice(input.offset, end).join(''),
      nextOffset: end < units.length ? end : undefined,
    }
  }
  if (row.prefix === null && input.offset > (row.chars ?? 0))
    throw new Error('Body offset is invalid.')
  const page =
    row.prefix === null
      ? { text: row.text ?? '', more: input.offset + count < (row.chars ?? 0) }
      : streamRange(db, 'activity', input.activityId, row.prefix, input.offset, count)
  return {
    text: page.text,
    nextOffset: page.more ? input.offset + Array.from(page.text).length : undefined,
  }
}
