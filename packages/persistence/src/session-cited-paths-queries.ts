import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  hasMessageChunks,
  messageBytes,
  messageText,
  readMessageByteWindow,
} from './conversation-repository/stream-chunks.js'
import { conversationMessages, sessions } from './schema/index.js'

export const SESSION_CITATION_SLICE_BYTES = 64 * 1024
export const SESSION_CITATION_SLICE_OVERLAP_BYTES = 16 * 1024
export const SESSION_CITATION_BATCH_HEAD_BYTES = 32 * 1024
export const SESSION_CITATION_SINGLE_READ_MAX_BYTES = 32 * 1024 * 1024
export const SESSION_CITATION_GIANT_SLICE_BYTES = 4 * 1024 * 1024
const CURSOR_PAGE_SIZE = 16
const MAX_STREAMING_SIGNATURE_ROWS = 4

/**
 * Decodes a raw UTF-8 slice returned by SQLite `substr(CAST(content AS BLOB), offset, len)`
 * without introducing `U+FFFD` replacement characters when slice boundaries fall mid-codepoint.
 */
function decodeUtf8SliceSafely(
  rawBuf: Buffer,
  options: { readonly trimLeading: boolean; readonly trimTrailing: boolean },
): string {
  let start = 0
  if (options.trimLeading) {
    // Skip at most 3 leading UTF-8 continuation bytes (10xxxxxx).
    while (start < rawBuf.length && start < 3 && (rawBuf[start]! & 0xc0) === 0x80) {
      start += 1
    }
  }
  let end = rawBuf.length
  if (options.trimTrailing && end > start) {
    // Inspect at most the final 3 bytes for an incomplete trailing multi-byte UTF-8 sequence.
    let leadIdx = end - 1
    const minLeadIdx = Math.max(start, end - 3)
    while (leadIdx > minLeadIdx && (rawBuf[leadIdx]! & 0xc0) === 0x80) {
      leadIdx -= 1
    }
    const lead = rawBuf[leadIdx]!
    let expectedLen = 1
    if ((lead & 0xe0) === 0xc0) expectedLen = 2
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4
    if (leadIdx + expectedLen > end) {
      end = leadIdx
    }
  }
  if (end <= start) return ''
  return rawBuf.subarray(start, end).toString('utf8')
}

function toBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8')
  return Buffer.alloc(0)
}

/**
 * Resolves the authorized Host session IDs for external path citation checks:
 * `[sessionId]` for a top-level Session, or `[sessionId, parentSessionId]` for a Side Chat.
 */
export function resolveSessionCitationScopes(
  database: PactDrizzleDatabase,
  sessionId: string,
): readonly string[] {
  const row = database
    .select({ parentSessionId: sessions.parentSessionId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row) return []
  return row.parentSessionId ? [sessionId, row.parentSessionId] : [sessionId]
}

export interface SessionAssistantStreamingHeader {
  readonly scopeId: string
  readonly id: string
  readonly sequence: number
  readonly contentRevision: number
  readonly byteLength: number
}

export interface SessionAssistantCitationSnapshot {
  readonly signature: string
  /**
   * Non-empty when active streaming assistant row(s) exist and all historical messages with
   * `sequence < minStreamingSeq` are bounded by `(nextMessageSequence, minStreamingSeq,
   * latestStableRow, streamingRowIds)`. When unchanged across streaming revisions, historical
   * query results remain valid without rescanning stable messages.
   */
  readonly stableSignature: string | undefined
  readonly streamingRows: readonly SessionAssistantStreamingHeader[]
  readonly stableBeforeSequenceByScope: Readonly<Record<string, number | undefined>>
}

/**
 * Strictly O(1) bounded metadata snapshot over visible assistant messages in `sessionId` (and its
 * immediate parent when `sessionId` is a Side Chat). Uses only index seeks (`sessions` PK,
 * `LIMIT 1` / `LIMIT 4`, zero `count(*)`) so streaming updates never force full-history rescans.
 */
export function readSessionAssistantCitationSnapshot(
  database: PactDrizzleDatabase,
  sessionId: string,
): SessionAssistantCitationSnapshot {
  const scopeIds = resolveSessionCitationScopes(database, sessionId)
  if (scopeIds.length === 0) {
    return {
      signature: '',
      stableSignature: undefined,
      streamingRows: [],
      stableBeforeSequenceByScope: {},
    }
  }
  const fullParts: string[] = []
  const stableParts: string[] = []
  const streamingRows: SessionAssistantStreamingHeader[] = []
  const stableBeforeSequenceByScope: Record<string, number | undefined> = {}
  let anyStreaming = false

  for (const id of scopeIds) {
    const sess = database
      .select({
        nextMessageSequence: sessions.nextMessageSequence,
        mutationSeq: sessions.mutationSeq,
        updatedAt: sessions.updatedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, id))
      .get()
    const latest = database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        contentRevision: conversationMessages.contentRevision,
        state: conversationMessages.state,
        updatedAt: conversationMessages.updatedAt,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, id),
          eq(conversationMessages.isVisible, true),
          eq(conversationMessages.role, 'assistant'),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
    const streaming = database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        contentRevision: conversationMessages.contentRevision,
        updatedAt: conversationMessages.updatedAt,
        byteLength: messageBytes,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, id),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.state, 'streaming'),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(MAX_STREAMING_SIGNATURE_ROWS)
      .all()

    const streamingSig = streaming
      .map((row) => `${row.id}@${row.sequence}:${row.contentRevision}:${row.updatedAt}`)
      .join(',')
    fullParts.push(
      `${id}:${sess?.nextMessageSequence ?? 0}:${sess?.mutationSeq ?? 0}:${sess?.updatedAt ?? ''}:${latest?.id ?? ''}:${latest?.sequence ?? -1}:${latest?.contentRevision ?? 0}:${latest?.state ?? ''}:${latest?.updatedAt ?? ''}:[${streamingSig}]`,
    )

    if (streaming.length > 0) {
      anyStreaming = true
      let minStreamingSeq = streaming[0]!.sequence
      for (const row of streaming) {
        if (row.sequence < minStreamingSeq) minStreamingSeq = row.sequence
        streamingRows.push({
          scopeId: id,
          id: row.id,
          sequence: row.sequence,
          contentRevision: row.contentRevision,
          byteLength: row.byteLength ?? 0,
        })
      }
      stableBeforeSequenceByScope[id] = minStreamingSeq
      const latestStable = database
        .select({
          id: conversationMessages.id,
          sequence: conversationMessages.sequence,
          contentRevision: conversationMessages.contentRevision,
          updatedAt: conversationMessages.updatedAt,
        })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.sessionId, id),
            eq(conversationMessages.isVisible, true),
            eq(conversationMessages.role, 'assistant'),
            lt(conversationMessages.sequence, minStreamingSeq),
          ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .limit(1)
        .get()
      // Strictly O(1) metadata boundary (`sessions.nextMessageSequence` + `LIMIT 1` index seek):
      // streaming text deltas do not change `nextMessageSequence`, `latestStable`, or `streamingIds`,
      // while any new message or history mutation invalidates `stableSignature` immediately.
      const streamingIds = streaming.map((row) => `${row.id}@${row.sequence}`).join(',')
      stableParts.push(
        `${id}:${sess?.nextMessageSequence ?? 0}:${minStreamingSeq}:${latestStable?.id ?? ''}:${latestStable?.sequence ?? -1}:${latestStable?.contentRevision ?? 0}:${latestStable?.updatedAt ?? ''}:[${streamingIds}]`,
      )
    } else {
      stableBeforeSequenceByScope[id] = undefined
      stableParts.push(
        `${id}:${sess?.nextMessageSequence ?? 0}:${sess?.mutationSeq ?? 0}:${sess?.updatedAt ?? ''}:${latest?.id ?? ''}:${latest?.sequence ?? -1}:${latest?.contentRevision ?? 0}:${latest?.state ?? ''}:${latest?.updatedAt ?? ''}`,
      )
    }
  }

  return {
    signature: fullParts.join('|'),
    stableSignature: anyStreaming ? stableParts.join('|') : undefined,
    streamingRows,
    stableBeforeSequenceByScope,
  }
}

export function readSessionAssistantCitationSignature(
  database: PactDrizzleDatabase,
  sessionId: string,
): string {
  return readSessionAssistantCitationSnapshot(database, sessionId).signature
}

export interface SessionAssistantMessageHeader {
  readonly id: string
  readonly sequence: number
  readonly contentRevision: number
  /** Logical UTF-8 length, including any live streaming tail. */
  readonly byteLength: number
}

export interface SessionAssistantBatchedHeadRow {
  readonly id: string
  readonly byteLength: number
  /** Complete text when `complete === true` (guaranteed <= 32 KiB). */
  readonly text: string
  readonly complete: boolean
}

/**
 * Fetches a metadata-only keyset page of visible `role = 'assistant'` messages using
 * `conversation_messages_session_visible_sequence_idx` and logical byte counts without loading overflow pages.
 */
export function readSessionAssistantMessageHeaderPage(
  database: PactDrizzleDatabase,
  scopeSessionId: string,
  beforeSequence: number | undefined,
  limit = CURSOR_PAGE_SIZE,
): readonly SessionAssistantMessageHeader[] {
  const safeLimit = Math.max(1, Math.min(CURSOR_PAGE_SIZE, Math.trunc(limit)))
  const whereClause =
    beforeSequence !== undefined
      ? and(
          eq(conversationMessages.sessionId, scopeSessionId),
          eq(conversationMessages.isVisible, true),
          eq(conversationMessages.role, 'assistant'),
          lt(conversationMessages.sequence, beforeSequence),
        )
      : and(
          eq(conversationMessages.sessionId, scopeSessionId),
          eq(conversationMessages.isVisible, true),
          eq(conversationMessages.role, 'assistant'),
        )
  return database
    .select({
      id: conversationMessages.id,
      sequence: conversationMessages.sequence,
      contentRevision: conversationMessages.contentRevision,
      byteLength: messageBytes,
    })
    .from(conversationMessages)
    .where(whereClause)
    .orderBy(desc(conversationMessages.sequence))
    .limit(safeLimit)
    .all()
}

/**
 * Read up to 16 messages in one batch (512 KiB aggregate). Check the logical
 * 32 KiB limit before joining any live tail.
 */
export function readSessionAssistantBatchedHeads(
  database: PactDrizzleDatabase,
  messageIds: readonly string[],
): ReadonlyMap<string, SessionAssistantBatchedHeadRow> {
  const result = new Map<string, SessionAssistantBatchedHeadRow>()
  if (messageIds.length === 0) return result
  const batchIds = messageIds.slice(0, CURSOR_PAGE_SIZE)
  const rows = database
    .select({
      id: conversationMessages.id,
      byteLength: messageBytes,
      content: messageText,
    })
    .from(conversationMessages)
    .where(
      and(
        inArray(conversationMessages.id, batchIds),
        sql`${messageBytes} <= ${SESSION_CITATION_BATCH_HEAD_BYTES}`,
      ),
    )
    .all()
  for (const row of rows) {
    const text = row.content ?? ''
    const byteLength = row.byteLength ?? Buffer.byteLength(text, 'utf8')
    result.set(row.id, {
      id: row.id,
      byteLength,
      text,
      complete: true,
    })
  }
  return result
}

/**
 * Read one logical message up to 32 MiB in a single query.
 */
export function readSessionAssistantFullMessageText(
  database: PactDrizzleDatabase,
  messageId: string,
): string | undefined {
  const row = database
    .select({
      content: messageText,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, messageId),
        sql`${messageBytes}<=${SESSION_CITATION_SINGLE_READ_MAX_BYTES}`,
      ),
    )
    .get()
  return row?.content
}

/**
 * Reads the leading and trailing 2 MiB slices of an extreme (`> 32 MiB`) assistant message using one
 * inline query plus indexed tail windows for live chunked messages.
 */
export function readSessionAssistantGiantMessageHeadAndTail(
  database: PactDrizzleDatabase,
  messageId: string,
  windowBytes = 2 * 1024 * 1024,
): { readonly head: string; readonly tail: string } {
  const safeWindow = Math.max(64, Math.min(2 * 1024 * 1024, Math.trunc(windowBytes)))
  const row = database
    .select({
      hasChunks: hasMessageChunks,
      byteLength: messageBytes,
      headChunk: sql<Uint8Array>`substr(CAST(${conversationMessages.content} AS BLOB), 1, ${safeWindow})`,
      tailChunk: sql<Uint8Array>`substr(CAST(${conversationMessages.content} AS BLOB), max(1, ${messageBytes} - ${safeWindow} + 1), ${safeWindow})`,
    })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, messageId))
    .get()
  const head = toBuffer(row?.headChunk),
    tail = toBuffer(row?.tailChunk)
  const headBuf = row?.hasChunks
    ? readMessageByteWindow(database, messageId, 0, safeWindow, head)
    : head
  const tailBuf = row?.hasChunks
    ? readMessageByteWindow(
        database,
        messageId,
        Math.max(0, row.byteLength - safeWindow),
        safeWindow,
        tail,
      )
    : tail
  return {
    head:
      headBuf.byteLength > 0
        ? decodeUtf8SliceSafely(headBuf, { trimLeading: false, trimTrailing: true })
        : '',
    tail:
      tailBuf.byteLength > 0
        ? decodeUtf8SliceSafely(tailBuf, { trimLeading: true, trimTrailing: false })
        : '',
  }
}

/**
 * Reads one bounded UTF-8 byte slice (`<= 4 MiB`) of a giant (`> 32 MiB`) assistant message
 * without introducing `U+FFFD` replacement characters at slice edges.
 */
export function readSessionAssistantGiantMessageSlice(
  database: PactDrizzleDatabase,
  messageId: string,
  byteOffset: number,
  requestBytes = SESSION_CITATION_GIANT_SLICE_BYTES,
): { readonly text: string; readonly fetchedBytes: number; readonly hitEof: boolean } {
  const safeOffset = Math.max(1, Math.trunc(byteOffset))
  const safeRequest = Math.max(
    64,
    Math.min(SESSION_CITATION_GIANT_SLICE_BYTES, Math.trunc(requestBytes)),
  )
  const rawBuf = readCitationSlice(database, messageId, safeOffset, safeRequest)
  const fetchedBytes = rawBuf.byteLength
  const hitEof = fetchedBytes < safeRequest
  const text =
    fetchedBytes > 0
      ? decodeUtf8SliceSafely(rawBuf, { trimLeading: safeOffset > 1, trimTrailing: !hitEof })
      : ''
  return { text, fetchedBytes, hitEof }
}

function readCitationSlice(
  database: PactDrizzleDatabase,
  messageId: string,
  offset: number,
  count: number,
) {
  const row = database
    .select({
      hasChunks: hasMessageChunks,
      chunk: sql<Uint8Array>`substr(CAST(${conversationMessages.content} AS BLOB),${offset},${count})`,
    })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, messageId))
    .get()
  const inline = toBuffer(row?.chunk)
  return row?.hasChunks
    ? readMessageByteWindow(database, messageId, offset - 1, count, inline)
    : inline
}

export interface SessionAssistantCitationCursor {
  /** Keyset sequence boundary: next page scans assistant messages with `sequence < beforeSequence`. */
  readonly beforeSequence: number
  /** Optional partially scanned message to resume before moving to older messages. */
  readonly resumeMessageId?: string | undefined
  /** 1-based UTF-8 byte offset within `resumeMessageId` for resumption. */
  readonly resumeByteOffset?: number | undefined
}

export interface SessionAssistantCitationScanOptions {
  /** Keyset + intra-message byte cursor returned by a previous batch. */
  readonly cursor?: SessionAssistantCitationCursor | undefined
  readonly maxMessages: number
  /** Cumulative UTF-8 byte budget for this batch (floored to at least one `sliceBytes` chunk). */
  readonly maxBytes: number
  /** Max UTF-8 bytes read per SQLite `substr(CAST(content AS BLOB), ...)` slice (capped at 64 KiB). */
  readonly sliceBytes?: number | undefined
  /** UTF-8 byte overlap retained across adjacent slices of the same message (default 16 KiB). */
  readonly overlapBytes?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly deadlineAt?: number | undefined
}

export interface SessionAssistantCitationScanResult {
  readonly exhausted: boolean
  readonly stoppedEarly: boolean
  readonly aborted: boolean
  readonly timedOut: boolean
  readonly nextCursor: SessionAssistantCitationCursor | undefined
  readonly messagesScanned: number
  readonly bytesScanned: number
}

/**
 * Streams visible `role = 'assistant'` message content for a single `scopeSessionId` using
 * metadata-only keyset pagination (`conversation_messages_session_visible_sequence_idx`) and
 * byte-bounded SQLite `substr(CAST(content AS BLOB), offset, len)` slices with safe UTF-8 edge
 * decoding. Strictly ignores `role = 'user'` messages.
 */
export function scanSessionAssistantCitationSlices(
  database: PactDrizzleDatabase,
  scopeSessionId: string,
  options: SessionAssistantCitationScanOptions,
  onSlice: (slice: string, sliceBytes: number) => 'continue' | 'stop',
): SessionAssistantCitationScanResult {
  const maxMessages = Math.max(1, Math.trunc(options.maxMessages))
  const sliceBytes = Math.max(
    64,
    Math.min(
      SESSION_CITATION_SLICE_BYTES,
      Math.trunc(options.sliceBytes ?? SESSION_CITATION_SLICE_BYTES),
    ),
  )
  const overlapBytes = Math.max(
    0,
    Math.min(
      Math.floor(sliceBytes / 2),
      Math.trunc(options.overlapBytes ?? SESSION_CITATION_SLICE_OVERLAP_BYTES),
    ),
  )
  const maxBytes = Math.max(sliceBytes, Math.trunc(options.maxBytes))

  let beforeSequence = options.cursor?.beforeSequence
  let messagesScanned = 0
  let bytesScanned = 0

  const checkInterruption = (): 'aborted' | 'timed_out' | undefined => {
    if (options.signal?.aborted) return 'aborted'
    if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) return 'timed_out'
    return undefined
  }

  const scanMessageFromByteOffset = (
    messageId: string,
    sequence: number,
    initialByteOffset: number,
  ):
    | { readonly status: 'completed' }
    | {
        readonly status: 'stopped' | 'budget_exhausted' | 'aborted' | 'timed_out'
        readonly nextCursor: SessionAssistantCitationCursor
      } => {
    let byteOffset = Math.max(1, Math.trunc(initialByteOffset))
    while (true) {
      const interrupted = checkInterruption()
      if (interrupted) {
        return {
          status: interrupted,
          nextCursor: {
            beforeSequence: sequence,
            resumeMessageId: messageId,
            resumeByteOffset: byteOffset,
          },
        }
      }
      const remainingBytes = maxBytes - bytesScanned
      if (remainingBytes <= overlapBytes) {
        return {
          status: 'budget_exhausted',
          nextCursor: {
            beforeSequence: sequence,
            resumeMessageId: messageId,
            resumeByteOffset: byteOffset,
          },
        }
      }
      const requestBytes = Math.min(sliceBytes, remainingBytes)
      const rawBuf = readCitationSlice(database, messageId, byteOffset, requestBytes)
      const fetchedBytes = rawBuf.byteLength
      bytesScanned += fetchedBytes
      const hitEof = fetchedBytes < requestBytes

      if (fetchedBytes > 0) {
        const textSlice = decodeUtf8SliceSafely(rawBuf, {
          trimLeading: byteOffset > 1,
          trimTrailing: !hitEof,
        })
        if (textSlice.length > 0 && onSlice(textSlice, fetchedBytes) === 'stop') {
          return {
            status: 'stopped',
            nextCursor: hitEof
              ? { beforeSequence: sequence }
              : {
                  beforeSequence: sequence,
                  resumeMessageId: messageId,
                  resumeByteOffset: byteOffset,
                },
          }
        }
      }

      if (hitEof) {
        return { status: 'completed' }
      }
      byteOffset += fetchedBytes - overlapBytes
    }
  }

  if (options.cursor?.resumeMessageId && options.cursor.beforeSequence !== undefined) {
    messagesScanned += 1
    const resumed = scanMessageFromByteOffset(
      options.cursor.resumeMessageId,
      options.cursor.beforeSequence,
      options.cursor.resumeByteOffset ?? 1,
    )
    if (resumed.status === 'aborted' || resumed.status === 'timed_out') {
      return {
        exhausted: false,
        stoppedEarly: false,
        aborted: true,
        timedOut: resumed.status === 'timed_out',
        nextCursor: resumed.nextCursor,
        messagesScanned,
        bytesScanned,
      }
    }
    if (resumed.status === 'stopped' || resumed.status === 'budget_exhausted') {
      return {
        exhausted: false,
        stoppedEarly: resumed.status === 'stopped',
        aborted: false,
        timedOut: false,
        nextCursor: resumed.nextCursor,
        messagesScanned,
        bytesScanned,
      }
    }
  }

  while (messagesScanned < maxMessages) {
    if (maxBytes - bytesScanned <= overlapBytes) break
    const interrupted = checkInterruption()
    if (interrupted) {
      return {
        exhausted: false,
        stoppedEarly: false,
        aborted: true,
        timedOut: interrupted === 'timed_out',
        nextCursor: beforeSequence !== undefined ? { beforeSequence } : undefined,
        messagesScanned,
        bytesScanned,
      }
    }
    const pageLimit = Math.min(CURSOR_PAGE_SIZE, maxMessages - messagesScanned)
    const headers = readSessionAssistantMessageHeaderPage(
      database,
      scopeSessionId,
      beforeSequence,
      pageLimit,
    )
    if (headers.length === 0) {
      return {
        exhausted: true,
        stoppedEarly: false,
        aborted: false,
        timedOut: false,
        nextCursor: undefined,
        messagesScanned,
        bytesScanned,
      }
    }

    for (let headerIdx = 0; headerIdx < headers.length; headerIdx += 1) {
      const header = headers[headerIdx]!
      if (maxBytes - bytesScanned <= overlapBytes) {
        return {
          exhausted: false,
          stoppedEarly: false,
          aborted: false,
          timedOut: false,
          nextCursor: {
            beforeSequence: header.sequence,
            resumeMessageId: header.id,
            resumeByteOffset: 1,
          },
          messagesScanned,
          bytesScanned,
        }
      }
      beforeSequence = header.sequence
      messagesScanned += 1

      const outcome = scanMessageFromByteOffset(header.id, header.sequence, 1)
      if (outcome.status === 'aborted' || outcome.status === 'timed_out') {
        return {
          exhausted: false,
          stoppedEarly: false,
          aborted: true,
          timedOut: outcome.status === 'timed_out',
          nextCursor: outcome.nextCursor,
          messagesScanned,
          bytesScanned,
        }
      }
      if (outcome.status === 'stopped' || outcome.status === 'budget_exhausted') {
        return {
          exhausted: false,
          stoppedEarly: outcome.status === 'stopped',
          aborted: false,
          timedOut: false,
          nextCursor: outcome.nextCursor,
          messagesScanned,
          bytesScanned,
        }
      }

      const isFinalShortPageRow = headerIdx === headers.length - 1 && headers.length < pageLimit
      if (!isFinalShortPageRow && (messagesScanned >= maxMessages || bytesScanned >= maxBytes)) {
        return {
          exhausted: false,
          stoppedEarly: false,
          aborted: false,
          timedOut: false,
          nextCursor: { beforeSequence: header.sequence },
          messagesScanned,
          bytesScanned,
        }
      }
    }

    if (headers.length < pageLimit) {
      return {
        exhausted: true,
        stoppedEarly: false,
        aborted: false,
        timedOut: false,
        nextCursor: undefined,
        messagesScanned,
        bytesScanned,
      }
    }
  }

  return {
    exhausted: false,
    stoppedEarly: false,
    aborted: false,
    timedOut: false,
    nextCursor: beforeSequence !== undefined ? { beforeSequence } : undefined,
    messagesScanned,
    bytesScanned,
  }
}
