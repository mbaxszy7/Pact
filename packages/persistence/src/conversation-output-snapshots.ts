import { and, asc, desc, eq, inArray, lt, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'

import type { AgentRun, ConversationDisplayOrder } from '@pact/contracts'

import { agentRunSchema, CONVERSATION_MARKDOWN_BYTES } from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { materializeRun } from './conversation-repository/stream-chunks.js'
import {
  agentRunActivities,
  agentRuns,
  conversationBodyInputs,
  conversationBodyParts,
  conversationMessages,
  conversationOutputSnapshots,
} from './schema/index.js'

type Reader = Pick<PactDrizzleDatabase, 'select' | 'all' | 'get'>

const SEGMENT_BODY_PART_UNITS = 8_192

// Match String.trim()/the transcript filter, including Unicode whitespace.
const BODY_WHITESPACE =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'

export function outputHasBodySql(content: SQLWrapper): SQL<boolean> {
  return sql<boolean>`length(CAST(trim(${content},${BODY_WHITESPACE}) AS BLOB))>0`
}

const SEAM_BUFFER = Buffer.from('\n\n', 'utf8')

/** Exact UTF-8 byte length matching SQLite `length(CAST(text AS BLOB))` (NUL- and astral-safe). */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Slice a string by exact UTF-8 byte offsets matching SQLite BLOB `substr` (NUL- and astral-safe). */
export function sliceUtf8Bytes(text: string, startByte: number, endByte?: number): string {
  if (startByte <= 0 && endByte === undefined) return text
  const buf = Buffer.from(text, 'utf8')
  const start = Math.max(0, startByte)
  if (start >= buf.byteLength) return ''
  const end = endByte === undefined ? buf.byteLength : Math.min(buf.byteLength, endByte)
  if (end <= start) return ''
  return buf.subarray(start, end).toString('utf8')
}

/**
 * Slices a post-steer cumulative text verifying the optional `\n\n` boundary directly against
 * the incoming UTF-8 bytes rather than trusting a previously latched delta seam.
 */
export function sliceVerifiedPostSteerBytes(text: string, prefixBytes: number): string {
  if (prefixBytes <= 0) return text
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= prefixBytes) return ''
  const seamBytes =
    buf.byteLength >= prefixBytes + 2 &&
    buf.subarray(prefixBytes, prefixBytes + 2).equals(SEAM_BUFFER)
      ? 2
      : 0
  return buf.subarray(prefixBytes + seamBytes).toString('utf8')
}

/**
 * Persists a message-scoped sealed body document chunked strictly at `BODY_PART_UNITS` (8192 UTF-16
 * units without splitting surrogate pairs) so >128 KiB frozen M1 and steered M2 segments resolve
 * cleanly through `messageDocument` and `quotedSource`.
 */
/**
 * Detaches `committedMessageId` from superseded sealed body documents while keeping their
 * immutable IDs readable via `pendingReceiptId`, so `messageDocument` / `commitFork` never
 * resolve stale >128 KiB revisions after an in-place revision shrinks inline.
 */
export function detachMessageDocumentTx(
  transaction: Pick<PactDrizzleDatabase, 'update'>,
  sessionId: string,
  runId: string,
  messageId: string,
): void {
  transaction
    .update(conversationBodyInputs)
    .set({ committedMessageId: null, pendingReceiptId: `superseded-segment:${runId}` })
    .where(
      and(
        eq(conversationBodyInputs.sessionId, sessionId),
        eq(conversationBodyInputs.committedMessageId, messageId),
        eq(conversationBodyInputs.sourceRunId, runId),
      ),
    )
    .run()
}

export function sealMessageSegmentBody(
  transaction: Pick<PactDrizzleDatabase, 'select' | 'insert' | 'update'>,
  input: {
    sessionId: string
    runId: string
    messageId: string
    content: string
    now: string
  },
): void {
  const segBytes = Buffer.byteLength(input.content, 'utf8')
  const segHash = createHash('sha256').update(input.content, 'utf8').digest('hex')
  const existing = transaction
    .select({ id: conversationBodyInputs.id, hash: conversationBodyInputs.hash })
    .from(conversationBodyInputs)
    .where(
      and(
        eq(conversationBodyInputs.sessionId, input.sessionId),
        eq(conversationBodyInputs.committedMessageId, input.messageId),
        eq(conversationBodyInputs.sourceRunId, input.runId),
        eq(conversationBodyInputs.sealed, true),
      ),
    )
    .orderBy(desc(conversationBodyInputs.updatedAt), desc(conversationBodyInputs.createdAt))
    .limit(1)
    .get()
  if (existing?.hash === segHash) return
  if (existing) {
    // Retain any earlier revision as an immutable document by ID while detaching
    // committedMessageId so messageDocument resolves uniquely to the latest revision.
    detachMessageDocumentTx(transaction, input.sessionId, input.runId, input.messageId)
  }
  const bodyId = randomUUID()
  let parts = 0
  let endBytes = 0
  transaction
    .insert(conversationBodyInputs)
    .values({
      id: bodyId,
      sessionId: input.sessionId,
      clientMessageId: `${input.messageId}:segment:${segHash.slice(0, 12)}`,
      ownerKey: `segment:${input.runId}:${input.messageId}`,
      purpose: 'answer',
      sourceRunId: input.runId,
      committedMessageId: input.messageId,
      bytes: segBytes,
      chars: input.content.length,
      parts: 0,
      sealed: true,
      hash: segHash,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .run()
  for (let offset = 0; offset < input.content.length;) {
    let end = Math.min(input.content.length, offset + SEGMENT_BODY_PART_UNITS)
    if (end < input.content.length && /[\uD800-\uDBFF]/u.test(input.content.charAt(end - 1))) {
      end -= 1
    }
    const slice = input.content.slice(offset, end)
    endBytes += Buffer.byteLength(slice, 'utf8')
    transaction
      .insert(conversationBodyParts)
      .values({
        inputId: bodyId,
        offset,
        text: slice,
        endBytes,
      })
      .run()
    offset = end
    parts += 1
  }
  transaction
    .update(conversationBodyInputs)
    .set({ parts })
    .where(eq(conversationBodyInputs.id, bodyId))
    .run()
}

/** A normal ending alone cannot certify an uncommitted or uncertain answer. */
function settled(runId: SQLWrapper): SQL<number> {
  return sql<number>`EXISTS (
    SELECT 1 FROM agent_runs r
    WHERE r.id=${runId} AND r.status='completed' AND r.native_outcome='completed'
      AND r.dispatch_phase='ended' AND r.control_disposition='retained'
      AND r.native_effects_state='settled'
      AND NOT EXISTS (SELECT 1 FROM conversation_messages m
        WHERE m.run_id=r.id AND m.role='assistant' AND m.is_visible=1 AND m.state<>'complete')
      AND EXISTS (SELECT 1 FROM conversation_messages c
        JOIN conversation_output_snapshots body ON body.source_message_id=c.id AND body.has_body=1
        WHERE c.run_id=r.id AND c.role='assistant' AND c.is_visible=1 AND c.state='complete')
      AND NOT EXISTS (
        SELECT 1 FROM conversation_output_snapshots latest
        WHERE latest.run_id=r.id
          AND latest.ordinal=(SELECT MAX(ordinal) FROM conversation_output_snapshots WHERE run_id=r.id)
          AND latest.source_message_id IS NULL
          AND latest.frozen=0
      )
      AND NOT EXISTS (SELECT 1 FROM conversation_queue_operations q
        WHERE q.target_run_id=r.id AND q.kind='steer'
          AND q.state IN ('prepared','possibly_sent','accepted','unknown'))
      AND NOT EXISTS (SELECT 1 FROM native_agent_contexts n
        WHERE n.session_id=r.session_id AND n.agent_id=r.agent_id AND n.last_run_id=r.id
          AND (n.state<>'active' OR n.continuation_state<>'ready'))
  )`
}

export function steerSummarySql(runId: SQLWrapper): SQL<string | null> {
  return sql<string | null>`(SELECT json_object(
    'settled',json(CASE WHEN ${settled(sql`s.run_id`)} THEN 'true' ELSE 'false' END),
    'lastInputMessageId',s.after_message_id,
    'lastInputSequence',u.sequence,
    'activeSegmentOrdinal',s.ordinal,
    'hasActiveSegmentBody',json(CASE WHEN s.source_message_id IS NOT NULL AND s.has_body=1 THEN 'true' ELSE 'false' END))
    FROM conversation_output_snapshots s JOIN conversation_messages u ON u.id=s.after_message_id
    WHERE s.run_id=${runId} ORDER BY s.ordinal DESC LIMIT 1)`
}

export function parseSteerSummary(json: string | null | undefined): AgentRun['steerSummary'] {
  if (!json) return undefined
  return agentRunSchema.shape.steerSummary.parse(JSON.parse(json))
}

export function latestOutputCut(
  database: Pick<PactDrizzleDatabase, 'select'>,
  runId: string,
): typeof conversationOutputSnapshots.$inferSelect | undefined {
  return database
    .select()
    .from(conversationOutputSnapshots)
    .where(eq(conversationOutputSnapshots.runId, runId))
    .orderBy(desc(conversationOutputSnapshots.ordinal))
    .limit(1)
    .get()
}

/**
 * Checks whether a Run has a complete visible answer covering its latest active segment.
 * For steered runs where `M1` was frozen as `complete` before `U2`, an open/unfinished
 * post-steer segment (`source_message_id IS NULL`) returns `false` while recovery is still open
 * so cold `Check status` can project `M2` below `U2`.
 */
export function hasCompletedRunOutput(database: Reader, runId: string): boolean {
  const hasIncompleteVisible = Boolean(
    database.get(sql`
      SELECT id FROM conversation_messages
      WHERE run_id=${runId} AND role='assistant' AND is_visible=1 AND state<>'complete'
      LIMIT 1
    `),
  )
  if (hasIncompleteVisible) return false
  const hasSealedPlanArtifact = (): boolean =>
    Boolean(
      database.get(sql`
        SELECT wt.run_id FROM workflow_turns wt
        INNER JOIN agent_runs r ON r.id = wt.run_id
        INNER JOIN conversation_body_inputs b ON b.id = wt.plan_body_id
        WHERE wt.run_id = ${runId}
          AND wt.plan_native_id IS NOT NULL
          AND r.dispatch_phase = 'ended'
          AND r.native_outcome = 'completed'
          AND b.sealed = 1
          AND b.chars > 0
        LIMIT 1
      `),
    )
  const latestCut = database
    .select({
      sourceMessageId: conversationOutputSnapshots.sourceMessageId,
      frozen: conversationOutputSnapshots.frozen,
    })
    .from(conversationOutputSnapshots)
    .where(eq(conversationOutputSnapshots.runId, runId))
    .orderBy(desc(conversationOutputSnapshots.ordinal))
    .limit(1)
    .get()
  if (latestCut) {
    if (latestCut.sourceMessageId) {
      const latestRow = database.get<{ len: number }>(sql`
        SELECT length(CAST(content AS BLOB)) AS len FROM conversation_messages
        WHERE id=${latestCut.sourceMessageId}
          AND role='assistant' AND is_visible=1 AND state='complete'
        LIMIT 1
      `)
      if (!latestRow) return false
      return latestRow.len > 0 || hasSealedPlanArtifact()
    }
    // Only an explicitly sealed empty final cut (`frozen = 1`) proves no M2 body is pending.
    // Restart settlement of a completed native outcome leaves `frozen = 0` until authoritative
    // readback confirms either real M2 text or an empty post-steer tail.
    const sealedWithoutTail = Boolean(
      latestCut.frozen &&
      database.get(sql`
          SELECT r.id FROM agent_runs r
          WHERE r.id=${runId}
            AND r.native_outcome='completed' AND r.dispatch_phase='ended'
          LIMIT 1
        `),
    )
    if (!sealedWithoutTail) return false
    const hasEarlierCompleteBody = Boolean(
      database.get(sql`
        SELECT m.id FROM conversation_messages m
        WHERE m.run_id=${runId} AND m.role='assistant' AND m.is_visible=1
          AND m.state='complete' AND length(CAST(m.content AS BLOB))>0
        LIMIT 1
      `),
    )
    return hasEarlierCompleteBody || hasSealedPlanArtifact()
  }
  const latestVisible = database.get<{ len: number }>(sql`
    SELECT length(CAST(content AS BLOB)) AS len FROM conversation_messages
    WHERE run_id=${runId} AND role='assistant' AND is_visible=1 AND state='complete'
    ORDER BY length(CAST(content AS BLOB)) DESC
    LIMIT 1
  `)
  if (!latestVisible) return false
  return latestVisible.len > 0 || hasSealedPlanArtifact()
}

export function hasCompletedBackgroundReport(database: Reader, runId: string): boolean {
  // An independent background report only fills a legitimate zero-body completion; it must never
  // mask an unfrozen Steer tail cut or an unrecovered primary output failure.
  const latestCut = latestOutputCut(database, runId)
  if (latestCut && !latestCut.frozen) return false
  const hasOutputUnavailable = Boolean(
    database.get(sql`
      SELECT sequence FROM agent_event_journal
      WHERE run_id = ${runId} AND event_type = 'pact.output_unavailable'
      LIMIT 1
    `),
  )
  if (hasOutputUnavailable) return false
  const hasIncompleteVisible = Boolean(
    database.get(sql`
      SELECT id FROM conversation_messages
      WHERE run_id=${runId} AND role='assistant' AND is_visible=1 AND state<>'complete'
      LIMIT 1
    `),
  )
  if (hasIncompleteVisible) return false
  const hasIncompleteBackgroundReport = Boolean(
    database.get(sql`
      SELECT m.id FROM agent_event_journal e
      INNER JOIN conversation_messages m ON m.id = json_extract(e.payload, '$.messageId')
      WHERE e.run_id = ${runId}
        AND e.event_type IN ('background.report', 'background.report_pending', 'background.report_unavailable')
        AND m.role = 'assistant'
        AND m.is_visible = 1
        AND m.state <> 'complete'
      LIMIT 1
    `),
  )
  if (hasIncompleteBackgroundReport) return false
  return Boolean(
    database.get(sql`
      SELECT b.id FROM agent_event_journal e
      INNER JOIN conversation_body_inputs b
        ON b.id = COALESCE(json_extract(e.payload, '$.source.inputId'), json_extract(e.payload, '$.messageId'))
      INNER JOIN conversation_messages m ON m.id = b.committed_message_id
      WHERE e.run_id = ${runId}
        AND e.event_type = 'background.report'
        AND b.source_run_id = ${runId}
        AND b.sealed = 1
        AND b.chars > 0
        AND m.run_id IS NULL
        AND m.role = 'assistant'
        AND m.is_visible = 1
        AND m.state = 'complete'
        AND length(CAST(m.content AS BLOB)) > 0
      LIMIT 1
    `),
  )
}

export function hasCompletedLeadDelegationHandoffForSessionIssue(
  database: Reader,
  runId: string,
): boolean {
  const hasIncompleteVisible = Boolean(
    database.get(sql`
      SELECT 1 FROM conversation_messages
      WHERE run_id=${runId} AND role='assistant' AND is_visible=1 AND state<>'complete'
      LIMIT 1
    `),
  )
  if (hasIncompleteVisible) return false
  const hasOutputUnavailable = Boolean(
    database.get(sql`
      SELECT 1 FROM agent_event_journal
      WHERE run_id=${runId} AND event_type='pact.output_unavailable'
      LIMIT 1
    `),
  )
  if (hasOutputUnavailable) return false
  const hasUnfrozenCut = Boolean(
    database.get(sql`
      SELECT 1 FROM conversation_output_snapshots
      WHERE run_id=${runId} AND frozen=0
      LIMIT 1
    `),
  )
  if (hasUnfrozenCut) return false
  return Boolean(
    database.get(sql`
      SELECT 1 FROM role_delegations d
      INNER JOIN agent_runs r ON r.id = d.parent_run_id
      WHERE r.id = ${runId}
        AND r.role_id = 'lead'
        AND r.status = 'completed'
        AND r.dispatch_phase = 'ended'
        AND r.native_outcome = 'completed'
        AND r.failure_kind IS NULL
      LIMIT 1
    `),
  )
}

export function hasIncompleteVisibleOutputForSessionIssue(
  database: Reader,
  runId: string,
): boolean {
  return Boolean(
    database.get(sql`
    SELECT 1 FROM conversation_messages m
    WHERE m.run_id=${runId} AND m.role='assistant' AND m.is_visible=1 AND m.state='incomplete'
      AND (NOT EXISTS (SELECT 1 FROM conversation_output_snapshots WHERE run_id=${runId})
        OR m.id=(SELECT source_message_id FROM conversation_output_snapshots
          WHERE run_id=${runId} ORDER BY ordinal DESC LIMIT 1))
      AND ${outputHasBodySql(sql`m.content`)}
    LIMIT 1`),
  )
}

export function hasCompleteOutputForSessionIssue(database: Reader, runId: string): boolean {
  return (
    hasCompletedRunOutput(database, runId) ||
    hasCompletedBackgroundReport(database, runId) ||
    hasCompletedLeadDelegationHandoffForSessionIssue(database, runId)
  )
}

/**
 * Seals the active pre-steer segment in place (keeping `M_k` visible and immutable so comment
 * anchors and FTS5 stay intact) and opens the next segment boundary after `inputMessageId`.
 * Runs only inside the same transaction that materializes the accepted User input.
 */
export function freezeOutputAtSteer(
  database: PactDrizzleDatabase,
  run: AgentRun,
  inputMessageId: string,
  now = new Date().toISOString(),
  hooks?: {
    preserveCutoff?: (messageId: string) => void
    syncSearchDoc?: (messageId: string) => void
  },
): { frozenSourceId: string | undefined; movedActivities: boolean } {
  materializeRun(database, run.id)
  const previous = database
    .select()
    .from(conversationOutputSnapshots)
    .where(eq(conversationOutputSnapshots.runId, run.id))
    .orderBy(desc(conversationOutputSnapshots.ordinal))
    .limit(1)
    .get()
  if (previous?.ordinal === 63)
    throw new Error('This Run has reached its 64 output snapshot boundaries.')
  let sourceId = previous?.sourceMessageId ?? undefined
  let sourceHasVisibleBody = false
  let nextPrefixChars = 0
  if (!previous) {
    const source = database
      .select({
        id: conversationMessages.id,
        sequence: conversationMessages.sequence,
        state: conversationMessages.state,
        hasBody: outputHasBodySql(conversationMessages.content),
        chars: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.runId, run.id),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.isVisible, true),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(1)
      .get()
    const root = database
      .select({ sequence: conversationMessages.sequence })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, run.userMessageId))
      .get()!
    sourceId = source?.id
    sourceHasVisibleBody = Boolean(source?.hasBody)
    nextPrefixChars = source?.chars ?? 0
    if (source && source.state === 'streaming' && source.chars > 0) {
      hooks?.preserveCutoff?.(source.id)
      database
        .update(conversationMessages)
        .set({ state: 'complete', updatedAt: now })
        .where(eq(conversationMessages.id, source.id))
        .run()
      hooks?.syncSearchDoc?.(source.id)
      if (source.chars > CONVERSATION_MARKDOWN_BYTES) {
        const bodyRow = database
          .select({ content: conversationMessages.content })
          .from(conversationMessages)
          .where(eq(conversationMessages.id, source.id))
          .get()
        if (bodyRow) {
          sealMessageSegmentBody(database, {
            sessionId: run.sessionId,
            runId: run.id,
            messageId: source.id,
            content: bodyRow.content,
            now,
          })
        }
      }
    }
    database
      .insert(conversationOutputSnapshots)
      .values({
        sessionId: run.sessionId,
        runId: run.id,
        ordinal: 0,
        afterMessageId: run.userMessageId,
        sourceMessageId: source?.id ?? null,
        sourceSequence: source?.sequence ?? null,
        afterSequence: root.sequence,
        hasBody: Boolean(source?.hasBody),
        frozen: true,
        prefixChars: 0,
        seamChars: 0,
        frozenAt: now,
        // @deprecated Retained non-null legacy columns for zero-rebuild SQLite schema compatibility.
        contextSequence: source?.sequence ?? root.sequence,
        contextRank: 1,
      })
      .run()
  } else {
    const prevMsg = previous.sourceMessageId
      ? database
          .select({
            id: conversationMessages.id,
            state: conversationMessages.state,
            hasBody: outputHasBodySql(conversationMessages.content),
            chars: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
          })
          .from(conversationMessages)
          .where(eq(conversationMessages.id, previous.sourceMessageId))
          .get()
      : undefined
    sourceHasVisibleBody = Boolean(prevMsg?.hasBody)
    nextPrefixChars =
      (previous.prefixChars > 0 ? previous.prefixChars : 0) +
      previous.seamChars +
      (prevMsg?.chars ?? 0)
    if (prevMsg && prevMsg.state === 'streaming' && prevMsg.chars > 0) {
      hooks?.preserveCutoff?.(prevMsg.id)
      database
        .update(conversationMessages)
        .set({ state: 'complete', updatedAt: now })
        .where(eq(conversationMessages.id, prevMsg.id))
        .run()
      hooks?.syncSearchDoc?.(prevMsg.id)
      if (prevMsg.chars > CONVERSATION_MARKDOWN_BYTES) {
        const bodyRow = database
          .select({ content: conversationMessages.content })
          .from(conversationMessages)
          .where(eq(conversationMessages.id, prevMsg.id))
          .get()
        if (bodyRow) {
          sealMessageSegmentBody(database, {
            sessionId: run.sessionId,
            runId: run.id,
            messageId: prevMsg.id,
            content: bodyRow.content,
            now,
          })
        }
      }
    }
    database
      .update(conversationOutputSnapshots)
      .set({ frozen: true, frozenAt: now })
      .where(
        and(
          eq(conversationOutputSnapshots.runId, run.id),
          eq(conversationOutputSnapshots.ordinal, previous.ordinal),
        ),
      )
      .run()
  }
  const root = database
    .select({ contextSequence: conversationOutputSnapshots.contextSequence })
    .from(conversationOutputSnapshots)
    .where(
      and(
        eq(conversationOutputSnapshots.runId, run.id),
        eq(conversationOutputSnapshots.ordinal, 0),
      ),
    )
    .get()!
  const after = database
    .select({ sequence: conversationMessages.sequence })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, inputMessageId))
    .get()!
  const nextOrdinal = (previous?.ordinal ?? 0) + 1
  let movedActivities = false
  if (!sourceHasVisibleBody) {
    // When steer arrived before any visible non-whitespace assistant prose existed in the
    // frozen segment, carry those pre-text activities forward into the active segment so no
    // Work Log step is orphaned without a rendered assistant anchor.
    const result = database
      .update(agentRunActivities)
      .set({ segmentOrdinal: nextOrdinal })
      .where(
        and(
          eq(agentRunActivities.runId, run.id),
          eq(agentRunActivities.segmentOrdinal, previous?.ordinal ?? 0),
        ),
      )
      .run()
    movedActivities = result.changes > 0
    database
      .update(agentRuns)
      .set({
        codeTrailJson: sql`json_set(${agentRuns.codeTrailJson}, '$.segmentOrdinal', ${nextOrdinal})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentRuns.id, run.id),
          sql`CASE WHEN json_valid(${agentRuns.codeTrailJson}) THEN json_extract(${agentRuns.codeTrailJson}, '$.segmentOrdinal') END = ${nextOrdinal - 1}`,
        ),
      )
      .run()
  }
  database
    .insert(conversationOutputSnapshots)
    .values({
      sessionId: run.sessionId,
      runId: run.id,
      ordinal: nextOrdinal,
      afterMessageId: inputMessageId,
      afterSequence: after.sequence,
      frozen: false,
      prefixChars: nextPrefixChars,
      seamChars: 0,
      frozenAt: null,
      contextSequence: root.contextSequence,
      contextRank: 1,
    })
    .run()
  return { frozenSourceId: sourceId, movedActivities }
}

export interface MessageSegmentMeta {
  segmentOrdinal: number
  segmentFrozen?: boolean | undefined
}

export function segmentMetadata(
  database: Reader,
  messageId: string,
): MessageSegmentMeta | undefined {
  const row = database
    .select({
      ordinal: conversationOutputSnapshots.ordinal,
      frozen: conversationOutputSnapshots.frozen,
    })
    .from(conversationOutputSnapshots)
    .where(eq(conversationOutputSnapshots.sourceMessageId, messageId))
    .get()
  if (!row) return undefined
  return {
    segmentOrdinal: row.ordinal,
    ...(row.frozen ? { segmentFrozen: true } : {}),
  }
}

export function segmentMetadataBatch(
  database: Reader,
  messageIds: readonly string[],
): Map<string, MessageSegmentMeta> {
  const result = new Map<string, MessageSegmentMeta>()
  if (messageIds.length === 0) return result
  const rows = database
    .select({
      sourceMessageId: conversationOutputSnapshots.sourceMessageId,
      ordinal: conversationOutputSnapshots.ordinal,
      frozen: conversationOutputSnapshots.frozen,
    })
    .from(conversationOutputSnapshots)
    .where(inArray(conversationOutputSnapshots.sourceMessageId, messageIds))
    .all()
  for (const row of rows) {
    if (!row.sourceMessageId) continue
    result.set(row.sourceMessageId, {
      segmentOrdinal: row.ordinal,
      ...(row.frozen ? { segmentFrozen: true } : {}),
    })
  }
  return result
}

export interface OutputTimelineItem {
  id: string
  kind: 'message'
  runId: string | null
  sequence: number
  rank: number
}

/** The descriptor and bodies share one keyset and LIMIT; collapsed rows cost no page slots. */
export function hasArchivedBackgroundReports(database: Reader, sessionId: string): boolean {
  return Boolean(
    database.get(sql`
    SELECT id FROM conversation_messages INDEXED BY conversation_messages_archived_background_idx
    WHERE session_id=${sessionId} AND is_visible=0 AND role='assistant'
      AND run_id IS NULL AND source_message_id IS NOT NULL LIMIT 1`),
  )
}

export function outputTimelineSql(
  sessionId: string,
  options: {
    filter: SQL
    newer: boolean
    archivedBackground?: boolean
  } = {
    filter: sql`1=1`,
    newer: false,
  },
): SQL {
  if (!options.archivedBackground) {
    return sql`WITH timeline AS (
      SELECT id,'message' AS kind,run_id AS runId,sequence,1 AS rank
      FROM conversation_messages INDEXED BY conversation_messages_session_visible_sequence_idx
      WHERE session_id=${sessionId} AND is_visible=1)`
  }
  const direction = options.newer ? sql`ASC` : sql`DESC`
  return sql`WITH normal_candidates AS MATERIALIZED (
      SELECT * FROM (
        SELECT id,'message' AS kind,run_id AS runId,sequence,1 AS rank
        FROM conversation_messages INDEXED BY conversation_messages_session_visible_sequence_idx
        WHERE session_id=${sessionId} AND is_visible=1
      ) WHERE ${options.filter}
      ORDER BY sequence ${direction},id ${direction} LIMIT 26
    ),
    archived_background_candidates AS MATERIALIZED (
      SELECT * FROM (
        SELECT id,'message' AS kind,run_id AS runId,sequence,1 AS rank
        FROM conversation_messages INDEXED BY conversation_messages_archived_background_idx
        WHERE session_id=${sessionId} AND is_visible=0 AND role='assistant'
          AND run_id IS NULL AND source_message_id IS NOT NULL
      ) WHERE ${options.filter}
      ORDER BY sequence ${direction},id ${direction} LIMIT 26
    ),
    timeline AS (SELECT * FROM normal_candidates UNION ALL SELECT * FROM archived_background_candidates)`
}

export function beforeOutputOrder(order: ConversationDisplayOrder, inclusive = false): SQL {
  return inclusive
    ? sql`(sequence,rank,id)<=(${order.sequence},${order.rank},${order.id})`
    : sql`(sequence,rank,id)<(${order.sequence},${order.rank},${order.id})`
}
export function afterOutputOrder(order: ConversationDisplayOrder, inclusive = false): SQL {
  return inclusive
    ? sql`(sequence,rank,id)>=(${order.sequence},${order.rank},${order.id})`
    : sql`(sequence,rank,id)>(${order.sequence},${order.rank},${order.id})`
}

export type SteerSegmentContentResolution =
  | { kind: 'empty'; seamChars: number }
  | {
      kind: 'content'
      skipChars?: number
      seamChars: number
      deltaText: string
      nextContent: string | ReturnType<typeof sql<string>>
    }
  | {
      kind: 'prefix_mismatch'
      seamChars: 0
      deltaText: string
      nextContent: string | ReturnType<typeof sql<string>>
    }

export function verifyFrozenPrefixBytes(
  transaction: Pick<PactDrizzleDatabase, 'select'>,
  cut: typeof conversationOutputSnapshots.$inferSelect,
  readSlice: (byteStart: number, byteLen: number) => Buffer,
): boolean {
  if (cut.prefixChars <= 0) return true
  const priorCuts = transaction
    .select({
      ordinal: conversationOutputSnapshots.ordinal,
      sourceMessageId: conversationOutputSnapshots.sourceMessageId,
      prefixChars: conversationOutputSnapshots.prefixChars,
      seamChars: conversationOutputSnapshots.seamChars,
    })
    .from(conversationOutputSnapshots)
    .where(
      and(
        eq(conversationOutputSnapshots.runId, cut.runId),
        lt(conversationOutputSnapshots.ordinal, cut.ordinal),
      ),
    )
    .orderBy(asc(conversationOutputSnapshots.ordinal))
    .all()
  // Start from the most recent reset boundary (if an earlier segment had prefix_mismatch)
  let startIdx = 0
  for (let i = priorCuts.length - 1; i >= 0; i -= 1) {
    if (priorCuts[i]!.prefixChars < 0) {
      startIdx = i
      break
    }
  }
  let cursor = 0
  for (let i = startIdx; i < priorCuts.length; i += 1) {
    const prior = priorCuts[i]!
    if (prior.seamChars > 0) {
      const expectedSeam = Buffer.from('\n'.repeat(prior.seamChars), 'utf8')
      const actualSeam = readSlice(cursor, expectedSeam.byteLength)
      if (!actualSeam.equals(expectedSeam)) return false
      cursor += expectedSeam.byteLength
    }
    if (!prior.sourceMessageId) continue
    const msg = transaction
      .select({ content: conversationMessages.content, isVisible: conversationMessages.isVisible })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, prior.sourceMessageId))
      .get()
    if (!msg) return false
    // Pre-0128 legacy hidden cumulative snapshots were not counted in visible prefix_chars.
    if (!msg.isVisible) continue
    const expected = Buffer.from(msg.content, 'utf8')
    if (expected.byteLength > 0) {
      const actual = readSlice(cursor, expected.byteLength)
      if (!actual.equals(expected)) return false
      cursor += expected.byteLength
    }
  }
  return cursor === cut.prefixChars
}

/**
 * Extracts only the post-steer segment suffix from incremental deltas, inline cumulative
 * completions, or >128 KiB sealed `conversation_body_parts` using exact UTF-8 byte offsets
 * (NUL-safe and astral-safe) and verifies that cumulative completions still match frozen prefixes.
 */
export function resolveSteerSegmentContent(
  transaction: Pick<PactDrizzleDatabase, 'select' | 'update'>,
  cut: typeof conversationOutputSnapshots.$inferSelect,
  input: {
    eventType: 'text.delta' | 'text.completed'
    text: string
    previousBytes: number
    hasPrevious: boolean
    sealedBodyInputId?: string | undefined
  },
): SteerSegmentContentResolution {
  let seamChars = cut.seamChars
  const prefixBytes = cut.prefixChars > 0 ? cut.prefixChars : 0
  const mayStripSeam = prefixBytes > 0 && seamChars === 0
  if (input.eventType === 'text.delta') {
    let deltaText = input.text
    if (
      mayStripSeam &&
      (!input.hasPrevious || !input.previousBytes) &&
      deltaText.startsWith('\n\n')
    ) {
      deltaText = deltaText.slice(2)
      seamChars = 2
      if (!deltaText) {
        transaction
          .update(conversationOutputSnapshots)
          .set({ seamChars: 2 })
          .where(
            and(
              eq(conversationOutputSnapshots.runId, cut.runId),
              eq(conversationOutputSnapshots.ordinal, cut.ordinal),
            ),
          )
          .run()
        return { kind: 'empty', seamChars }
      }
    }
    return {
      kind: 'content',
      seamChars,
      deltaText,
      nextContent: deltaText,
    }
  }
  if (input.sealedBodyInputId) {
    const sealedInputId = input.sealedBodyInputId
    const chunks = transaction
      .select({
        offset: conversationBodyParts.offset,
        byteLen: sql<number>`length(CAST(${conversationBodyParts.text} AS BLOB))`,
        hasNul: sql<number>`instr(CAST(${conversationBodyParts.text} AS BLOB), X'00')`,
      })
      .from(conversationBodyParts)
      .where(eq(conversationBodyParts.inputId, sealedInputId))
      .orderBy(asc(conversationBodyParts.offset))
      .all()
    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLen, 0)
    const containsNul = chunks.some((chunk) => chunk.hasNul > 0)
    const readSealedSlice = (byteStart: number, byteLen: number): Buffer => {
      if (byteLen <= 0 || byteStart >= totalBytes) return Buffer.alloc(0)
      const pieces: Buffer[] = []
      let seen = 0
      let remaining = byteLen
      for (const chunk of chunks) {
        if (seen + chunk.byteLen <= byteStart) {
          seen += chunk.byteLen
          continue
        }
        const start = Math.max(0, byteStart - seen)
        const take = Math.min(remaining, chunk.byteLen - start)
        const part = transaction
          .select({
            bytes: sql<Buffer>`substr(CAST(${conversationBodyParts.text} AS BLOB), ${start + 1}, ${take})`,
          })
          .from(conversationBodyParts)
          .where(
            and(
              eq(conversationBodyParts.inputId, sealedInputId),
              eq(conversationBodyParts.offset, chunk.offset),
            ),
          )
          .get()?.bytes
        if (part) {
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
          pieces.push(buf)
          remaining -= buf.byteLength
        }
        seen += chunk.byteLen
        if (remaining <= 0) break
      }
      return pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces)
    }
    const fullSealedContent = containsNul
      ? readSealedSlice(0, totalBytes).toString('utf8')
      : sql<string>`(SELECT group_concat(text, '') FROM (SELECT text FROM conversation_body_parts WHERE input_id=${sealedInputId} ORDER BY offset))`
    if (
      prefixBytes > 0 &&
      (totalBytes < prefixBytes || !verifyFrozenPrefixBytes(transaction, cut, readSealedSlice))
    ) {
      return {
        kind: 'prefix_mismatch',
        seamChars: 0,
        deltaText: '',
        nextContent: fullSealedContent,
      }
    }
    // Always verify actual seam bytes against this authoritative completion (never blindly trust
    // a previously latched delta seam that could slice mid-character if the final text revised it).
    seamChars =
      prefixBytes > 0 &&
      totalBytes >= prefixBytes + 2 &&
      readSealedSlice(prefixBytes, 2).equals(SEAM_BUFFER)
        ? 2
        : 0
    const skipBytes = prefixBytes + seamChars
    if (totalBytes <= skipBytes) {
      return { kind: 'empty', seamChars }
    }
    if (containsNul) {
      return {
        kind: 'content',
        seamChars,
        deltaText: '',
        nextContent: readSealedSlice(skipBytes, totalBytes - skipBytes).toString('utf8'),
      }
    }
    let seen = 0
    for (const chunk of chunks) {
      if (seen + chunk.byteLen > skipBytes) {
        const startOffset = chunk.offset
        const intraSkip = skipBytes - seen
        return {
          kind: 'content',
          seamChars,
          deltaText: '',
          skipChars: startOffset + readSealedSlice(seen, intraSkip).toString('utf8').length,
          nextContent: sql<string>`(SELECT group_concat(chunk_text, '') FROM (
            SELECT CASE WHEN offset = ${startOffset} THEN CAST(substr(CAST(text AS BLOB), ${intraSkip + 1}) AS TEXT) ELSE text END AS chunk_text
            FROM conversation_body_parts
            WHERE input_id = ${sealedInputId} AND offset >= ${startOffset}
            ORDER BY offset
          ))`,
        }
      }
      seen += chunk.byteLen
    }
    return { kind: 'empty', seamChars }
  }
  const fullBuf = Buffer.from(input.text, 'utf8')
  if (
    prefixBytes > 0 &&
    (fullBuf.byteLength < prefixBytes ||
      !verifyFrozenPrefixBytes(transaction, cut, (s, n) => fullBuf.subarray(s, s + n)))
  ) {
    return {
      kind: 'prefix_mismatch',
      seamChars: 0,
      deltaText: input.text,
      nextContent: input.text,
    }
  }
  seamChars =
    prefixBytes > 0 &&
    fullBuf.byteLength >= prefixBytes + 2 &&
    fullBuf.subarray(prefixBytes, prefixBytes + 2).equals(SEAM_BUFFER)
      ? 2
      : 0
  const skipBytes = prefixBytes + seamChars
  if (fullBuf.byteLength <= skipBytes) {
    return { kind: 'empty', seamChars }
  }
  return {
    kind: 'content',
    seamChars,
    deltaText: input.text,
    nextContent: fullBuf.subarray(skipBytes).toString('utf8'),
  }
}

export function sealOutputCut(
  transaction: Pick<PactDrizzleDatabase, 'update'>,
  runId: string,
  ordinal: number,
  now: string,
  seamChars?: number,
): void {
  transaction
    .update(conversationOutputSnapshots)
    .set({
      frozen: true,
      frozenAt: now,
      ...(seamChars === undefined ? {} : { seamChars }),
    })
    .where(
      and(
        eq(conversationOutputSnapshots.runId, runId),
        eq(conversationOutputSnapshots.ordinal, ordinal),
      ),
    )
    .run()
}

export function syncOutputCutAfterWrite(
  transaction: Pick<PactDrizzleDatabase, 'update'>,
  cut: NonNullable<ReturnType<typeof latestOutputCut>>,
  input: {
    messageId: string
    messageSequence?: number | undefined
    seamChars: number
    prefixChars?: number | undefined
    isAppend?: boolean | undefined
    mayProjectBody: boolean
    sealedBody: boolean
    nextContent: string | ReturnType<typeof sql<string>>
  },
): void {
  const computedHasBody = input.mayProjectBody
    ? input.sealedBody
      ? sql<boolean>`(SELECT ${outputHasBodySql(conversationMessages.content)} FROM conversation_messages WHERE id=${input.messageId})`
      : typeof input.nextContent === 'string' && input.nextContent.trim().length > 0
    : cut.hasBody
  transaction
    .update(conversationOutputSnapshots)
    .set({
      ...(input.messageSequence === undefined
        ? {}
        : { sourceMessageId: input.messageId, sourceSequence: input.messageSequence }),
      ...(input.prefixChars === undefined ? {} : { prefixChars: input.prefixChars }),
      ...(input.mayProjectBody ? { frozen: false, frozenAt: null } : {}),
      seamChars: input.seamChars,
      hasBody: input.isAppend ? cut.hasBody || computedHasBody : computedHasBody,
    })
    .where(
      and(
        eq(conversationOutputSnapshots.runId, cut.runId),
        eq(conversationOutputSnapshots.ordinal, cut.ordinal),
      ),
    )
    .run()
}
