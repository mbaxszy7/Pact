import { and, asc, desc, eq, gt, isNotNull, isNull, lte, max, ne, or, sql } from 'drizzle-orm'

import {
  isConversationBackgroundReport,
  LEAD_ROLE_ID,
  SESSION_SEARCH_MAX_BYTES,
  SESSION_SEARCH_MAX_RESULTS,
  type RolePersistence,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'
import type { HandoffBundle, HandoffRow } from './types.js'

import {
  agentRunActivities,
  agentRuns,
  conversationBodyInputs,
  conversationMessages,
  nativeAgentContexts,
} from '../schema/index.js'
import {
  buildFts5MatchExpression,
  buildSearchSnippet,
  isShortTrigramQuery,
  tokenizeSearchQuery,
} from '../search-repository.js'
import { resolvePersistentRoleId } from './native-control-queries.js'
import {
  HANDOFF_SAFETY_BYTES,
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
} from './types.js'

export const EPHEMERAL_TAIL_MAX_ROWS = 48
export const EPHEMERAL_TAIL_SCAN_LIMIT = 96
export const EPHEMERAL_TAIL_MAX_BYTES = 1_536 * 1024
export const INITIAL_REQUEST_ANCHOR_MAX_BYTES = 2_048
export const RECENT_ACTIVITY_SUMMARY_MAX_BYTES = 2_048
const RECENT_ACTIVITY_SCAN_LIMIT = 24
const RECENT_ACTIVITY_MAX_ITEMS = 6
const RECENT_ACTIVITY_EXCERPT_MAX_BYTES = 240
const SESSION_SEARCH_RECENT_FALLBACK_LIMIT = 64

export interface InitialUserRequestAnchor {
  readonly messageId: string
  readonly sequence: number
  readonly content: string
  readonly truncated: boolean
}

export interface RecentActivitySummaryItem {
  readonly runId: string
  readonly sequence: number
  readonly toolName?: string
  readonly title: string
  readonly status: 'completed' | 'failed' | 'interrupted'
  readonly excerpt?: string
}

export interface RoleContextUsageMetrics {
  readonly contextUsedTokens: number
  readonly contextWindowTokens: number
}

export interface SessionSearchMessageHit {
  readonly messageId: string
  readonly sequence: number
  readonly role: 'user' | 'assistant' | 'system'
  readonly agentId?: RuntimeAgentId
  readonly roleSlug?: string
  readonly createdAt: string
  readonly snippet: string
}

export interface SessionSearchMessagesResult {
  readonly query: string
  readonly hits: SessionSearchMessageHit[]
  readonly truncated: boolean
}

export interface EphemeralColdHandoffRow extends HandoffRow {
  readonly runId: string | null
  readonly sourceMessageId: string | null
  readonly oversized?: boolean | undefined
}

export interface EphemeralColdHandoffSelection {
  readonly rows: EphemeralColdHandoffRow[]
  readonly omittedEarlierCount: number
}

export function handoffRange(
  repo: ConversationRepositoryHost,
  sessionId: string,
  targetAgentId: RuntimeAgentId,
  targetRoleId?: string,
  targetRolePersistence: RolePersistence = 'persistent',
): { afterSequence: number; throughSequence: number } {
  const latest = repo.database
    .select({ sequence: max(conversationMessages.sequence) })
    .from(conversationMessages)
    .where(eq(conversationMessages.sessionId, sessionId))
    .get()
  if (targetRolePersistence === 'ephemeral_cold') {
    return {
      afterSequence: -1,
      throughSequence: latest?.sequence ?? -1,
    }
  }
  const resolvedRoleId = resolvePersistentRoleId(
    repo.database,
    sessionId,
    targetAgentId,
    targetRoleId,
  )
  const rawContext = resolvedRoleId
    ? repo.database
        .select({
          state: nativeAgentContexts.state,
          nativeSessionId: nativeAgentContexts.nativeSessionId,
          bindingGeneration: nativeAgentContexts.bindingGeneration,
          sequence: nativeAgentContexts.rebuiltThroughSequence,
          forkSequence: nativeAgentContexts.forkThroughSequence,
        })
        .from(nativeAgentContexts)
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, resolvedRoleId),
          ),
        )
        .get()
    : undefined
  // A missing binding (including pre-upgrade legacy rows with a stale nativeSessionId)
  // must not truncate handoff history before beginRun clears it for automatic carryover.
  const context = rawContext?.state === 'missing' ? undefined : rawContext
  const lastAccepted =
    context && context.nativeSessionId && resolvedRoleId
      ? repo.database
          .select({ sequence: conversationMessages.sequence })
          .from(agentRuns)
          .innerJoin(conversationMessages, eq(conversationMessages.id, agentRuns.userMessageId))
          .where(
            and(
              eq(agentRuns.sessionId, sessionId),
              eq(agentRuns.roleId, resolvedRoleId),
              eq(agentRuns.rolePersistence, 'persistent'),
              isNull(agentRuns.forkSourceRunId),
              eq(agentRuns.nativeSessionId, context.nativeSessionId),
              eq(agentRuns.bindingGeneration, context.bindingGeneration),
              isNotNull(agentRuns.nativeTurnId),
              or(isNull(agentRuns.contextMode), ne(agentRuns.contextMode, 'clean_brief')),
              or(
                sql`${agentRuns.failureKind} IS NULL`,
                sql`${agentRuns.failureKind} NOT IN ('context_limit', 'unknown_delivery')`,
              ),
            ),
          )
          .orderBy(desc(agentRuns.createdAt), desc(conversationMessages.sequence))
          .limit(1)
          .get()
      : undefined
  return {
    afterSequence: Math.max(
      lastAccepted?.sequence ?? -1,
      context?.sequence ?? -1,
      context?.forkSequence ?? -1,
    ),
    throughSequence: latest?.sequence ?? -1,
  }
}

/** Surrogate-pair-safe UTF-8 byte truncation returning `{ text, truncated }`. */
export function truncateUtf8Safe(
  value: string,
  maxBytes: number,
  ellipsis = '…',
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) {
    return { text: value, truncated: false }
  }
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8')
  const budget = Math.max(0, maxBytes - ellipsisBytes)
  if (budget === 0) return { text: '', truncated: true }
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let end = mid
    if (end > 0 && end < value.length) {
      const code = value.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) end -= 1
    }
    if (Buffer.byteLength(value.slice(0, end), 'utf8') <= budget) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  let end = low
  if (end > 0 && end < value.length) {
    const code = value.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return { text: `${value.slice(0, end)}${ellipsis}`, truncated: true }
}

/**
 * Selects a bounded chronological tail of visible handoff rows for `ephemeral_cold` roles by
 * scanning newest-first so long sessions (>8 MiB cumulative history) never fail with
 * `HandoffTooLargeError` before L1 folding runs.
 */
export function selectBoundedEphemeralColdHandoffRows(
  repo: ConversationRepositoryHost,
  sessionId: string,
  afterSequence: number,
  throughSequence: number,
  excludeMessageId?: string,
): EphemeralColdHandoffSelection {
  if (throughSequence <= afterSequence) {
    return { rows: [], omittedEarlierCount: 0 }
  }
  const candidates = repo.database
    .select({
      id: conversationMessages.id,
      runId: conversationMessages.runId,
      sourceMessageId: conversationMessages.sourceMessageId,
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      contentBytes: sql<number>`coalesce((SELECT b.bytes FROM ${conversationBodyInputs} b WHERE b.committed_message_id = ${conversationMessages.id} ORDER BY b.created_at DESC LIMIT 1), length(CAST(${conversationMessages.content} AS BLOB)))`,
      attachmentBytes: sql<number>`coalesce(length(CAST(${conversationMessages.terminalAttachmentsJson} AS BLOB)), 0)`,
      contentRevision: conversationMessages.contentRevision,
      handledBy: sql<RuntimeAgentId>`coalesce(${agentRuns.agentId}, ${conversationMessages.agentId})`,
    })
    .from(conversationMessages)
    .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.isVisible, true),
        ...(excludeMessageId ? [ne(conversationMessages.id, excludeMessageId)] : []),
        gt(conversationMessages.sequence, afterSequence),
        lte(conversationMessages.sequence, throughSequence),
        or(
          and(
            eq(conversationMessages.role, 'user'),
            isNotNull(agentRuns.id),
            sql`EXISTS (
              SELECT 1 FROM agent_runs AS accepted
              WHERE (accepted.user_message_id = ${conversationMessages.id}
                OR accepted.id = ${conversationMessages.runId})
                AND accepted.native_turn_id IS NOT NULL
                AND (accepted.failure_kind IS NULL OR accepted.failure_kind NOT IN ('context_limit', 'unknown_delivery'))
            )`,
          ),
          and(
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            isNotNull(agentRuns.nativeTurnId),
            or(
              sql`${agentRuns.failureKind} IS NULL`,
              sql`${agentRuns.failureKind} NOT IN ('context_limit', 'unknown_delivery')`,
            ),
          ),
          and(
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            isNull(conversationMessages.runId),
            isNotNull(conversationMessages.sourceMessageId),
          ),
        ),
      ),
    )
    .orderBy(desc(conversationMessages.sequence))
    .limit(EPHEMERAL_TAIL_SCAN_LIMIT)
    .all()

  if (candidates.length === 0) {
    return { rows: [], omittedEarlierCount: 0 }
  }

  const pickedDesc: EphemeralColdHandoffRow[] = []
  let estimatedBytes = 0
  let truncatedByBudget = false

  for (const row of candidates) {
    const rowBytes = Math.max(0, row.contentBytes) + Math.max(0, row.attachmentBytes) + 512
    if (pickedDesc.length >= EPHEMERAL_TAIL_MAX_ROWS) {
      truncatedByBudget = true
      break
    }
    if (estimatedBytes + rowBytes > EPHEMERAL_TAIL_MAX_BYTES) {
      truncatedByBudget = true
      if (pickedDesc.length > 0) break
      // Include a single oversized newest message only as a bounded preview without invoking the
      // full-body hydrator (prevents >8 MiB HandoffTooLargeError on sealed large outputs).
      pickedDesc.push({ ...row, oversized: true })
      estimatedBytes += Math.min(rowBytes, EPHEMERAL_TAIL_MAX_BYTES)
      break
    }
    pickedDesc.push(row)
    estimatedBytes += rowBytes
  }

  const rows = pickedDesc.toReversed()
  let omittedEarlierCount = 0
  if (truncatedByBudget || candidates.length >= EPHEMERAL_TAIL_SCAN_LIMIT) {
    const oldestIncluded = rows[0]?.sequence
    if (oldestIncluded !== undefined && oldestIncluded > afterSequence + 1) {
      const cappedRows = repo.database
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.sessionId, sessionId),
            eq(conversationMessages.isVisible, true),
            ...(excludeMessageId ? [ne(conversationMessages.id, excludeMessageId)] : []),
            gt(conversationMessages.sequence, afterSequence),
            sql`${conversationMessages.sequence} < ${oldestIncluded}`,
          ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .limit(1_000)
        .all()
      omittedEarlierCount = cappedRows.length
    }
  }

  return { rows, omittedEarlierCount }
}

/**
 * Hydrates a bounded newest-first tail for `ephemeral_cold` roles and yields it in chronological
 * ascending order, stopping cleanly before exceeding `EPHEMERAL_TAIL_MAX_BYTES` instead of failing
 * with `HandoffTooLargeError` on long sessions (>8 MiB cumulative history).
 */
export async function* readEphemeralColdTailSources(
  repo: ConversationRepositoryHost,
  sessionId: string,
  afterSequence: number,
  throughSequence: number,
  signal: AbortSignal,
  deadline: number,
  excludeMessageId: string | undefined,
  deps: {
    readonly hydrateRow: (
      repo: ConversationRepositoryHost,
      row: HandoffRow,
      signal: AbortSignal,
      deadline: number,
    ) => Promise<HandoffBundle>
    readonly checkBackgroundReport: (
      repo: ConversationRepositoryHost,
      sessionId: string,
      messageId: string,
    ) => void
  },
): AsyncIterable<HandoffBundle> {
  const { rows } = selectBoundedEphemeralColdHandoffRows(
    repo,
    sessionId,
    afterSequence,
    throughSequence,
    excludeMessageId,
  )
  if (rows.length === 0) return
  const hydratedDesc: HandoffBundle[] = []
  let totalBytes = 0
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (signal.aborted || Date.now() >= deadline) {
      throw new HandoffSourceUnavailableError('Reading the Agent context timed out.')
    }
    const row = rows[index]!
    if (isConversationBackgroundReport(row)) {
      deps.checkBackgroundReport(repo, sessionId, row.id)
    }
    if (row.oversized) {
      if (hydratedDesc.length > 0) break
      const boundedRow = repo.database
        .select({
          content: sql<string>`substr(${conversationMessages.content}, 1, 32768)`,
          role: conversationMessages.role,
        })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, row.id))
        .get()
      if (boundedRow) {
        const preview = truncateUtf8Safe(boundedRow.content, 32 * 1024).text
        hydratedDesc.push({
          messageId: row.id,
          sequence: row.sequence,
          contentRevision: row.contentRevision,
          digest: 'oversized-preview',
          speaker: boundedRow.role === 'user' ? 'user' : row.handledBy,
          handledBy: row.handledBy,
          content: preview,
          comments: [],
        })
      }
      break
    }
    // oxlint-disable-next-line no-await-in-loop -- Hydrate bounded tail newest-first to enforce tail byte cap.
    const message = await deps.hydrateRow(repo, row, signal, deadline)
    const msgBytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
    if (msgBytes > HANDOFF_SAFETY_BYTES) {
      throw new HandoffTooLargeError('A required Message exceeds the context working budget.')
    }
    if (totalBytes + msgBytes > EPHEMERAL_TAIL_MAX_BYTES) {
      if (hydratedDesc.length > 0) break
      const boundedPreview = truncateUtf8Safe(message.content, 32 * 1024)
      hydratedDesc.push({ ...message, content: boundedPreview.text })
      break
    }
    hydratedDesc.push(message)
    totalBytes += msgBytes
  }
  for (let index = hydratedDesc.length - 1; index >= 0; index -= 1) {
    yield hydratedDesc[index]!
  }
}

/**
 * Reads the earliest visible user message in a session as a bounded task-goal anchor
 * (`<= 2 KiB` UTF-8), preventing long sessions from drifting away from the initial request.
 */
export function readInitialUserRequestAnchor(
  repo: ConversationRepositoryHost,
  sessionId: string,
  options?: {
    readonly excludeMessageId?: string | undefined
    readonly maxSequence?: number | undefined
    readonly maxBytes?: number | undefined
  },
): InitialUserRequestAnchor | undefined {
  const row = repo.database
    .select({
      id: conversationMessages.id,
      sequence: conversationMessages.sequence,
      content: sql<string>`substr(${conversationMessages.content}, 1, 4096)`,
    })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        eq(conversationMessages.isVisible, true),
        eq(conversationMessages.role, 'user'),
        isNull(conversationMessages.originCrossSessionJson),
        ...(options?.excludeMessageId
          ? [ne(conversationMessages.id, options.excludeMessageId)]
          : []),
        ...(options?.maxSequence !== undefined
          ? [lte(conversationMessages.sequence, options.maxSequence)]
          : []),
      ),
    )
    .orderBy(asc(conversationMessages.sequence))
    .limit(1)
    .get()
  if (!row) return undefined
  const trimmed = row.content.trim()
  if (!trimmed) return undefined
  const maxBytes = Math.min(
    INITIAL_REQUEST_ANCHOR_MAX_BYTES,
    Math.max(128, options?.maxBytes ?? INITIAL_REQUEST_ANCHOR_MAX_BYTES),
  )
  const bounded = truncateUtf8Safe(trimmed, maxBytes)
  return {
    messageId: row.id,
    sequence: row.sequence,
    content: bounded.text,
    truncated: bounded.truncated,
  }
}

export function latestActivitySequence(
  repo: ConversationRepositoryHost,
  sessionId: string,
): number {
  const row = repo.database
    .select({ value: max(agentRunActivities.sequence) })
    .from(agentRunActivities)
    .where(eq(agentRunActivities.sessionId, sessionId))
    .get()
  return row?.value ?? -1
}

/**
 * Summarizes recent tool/command failures and key tool steps in `agent_run_activities`
 * strictly within `<= 2 KiB` UTF-8 so cross-agent handoffs see recent command/error state.
 */
export function readRecentActivityErrorSummary(
  repo: ConversationRepositoryHost,
  sessionId: string,
  options?: {
    readonly maxBytes?: number | undefined
    readonly throughSequence?: number | undefined
  },
): RecentActivitySummaryItem[] {
  if (options?.throughSequence !== undefined && options.throughSequence < 0) return []
  const maxBytes = Math.min(
    RECENT_ACTIVITY_SUMMARY_MAX_BYTES,
    Math.max(256, options?.maxBytes ?? RECENT_ACTIVITY_SUMMARY_MAX_BYTES),
  )
  const rows = repo.database
    .select({
      runId: agentRunActivities.runId,
      sequence: agentRunActivities.sequence,
      toolName: agentRunActivities.toolName,
      title: agentRunActivities.title,
      detail: agentRunActivities.detail,
      status: agentRunActivities.status,
    })
    .from(agentRunActivities)
    .innerJoin(agentRuns, eq(agentRuns.id, agentRunActivities.runId))
    .where(
      and(
        eq(agentRunActivities.sessionId, sessionId),
        eq(agentRunActivities.kind, 'tool'),
        ne(agentRunActivities.status, 'running'),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
        ...(options?.throughSequence !== undefined
          ? [lte(agentRunActivities.sequence, options.throughSequence)]
          : []),
      ),
    )
    .orderBy(desc(agentRunActivities.sequence))
    .limit(RECENT_ACTIVITY_SCAN_LIMIT)
    .all()

  if (rows.length === 0) return []

  // Prioritize failed/interrupted tool runs first, then recent completed command/tool steps.
  const failed = rows.filter((row) => row.status === 'failed' || row.status === 'interrupted')
  const completed = rows.filter((row) => row.status === 'completed')
  const prioritized = [...failed.slice(0, 4), ...completed.slice(0, 2)].slice(
    0,
    RECENT_ACTIVITY_MAX_ITEMS,
  )
  // Present in chronological order for readability.
  prioritized.sort((left, right) => left.sequence - right.sequence)

  const items: RecentActivitySummaryItem[] = []
  let usedBytes = 2 // JSON array brackets overhead
  for (const row of prioritized) {
    const status = row.status === 'running' ? 'interrupted' : row.status
    const title = truncateUtf8Safe(row.title.replace(/\s+/gu, ' ').trim(), 160).text
    const rawDetail = row.detail?.trim()
    const excerpt =
      rawDetail && (status === 'failed' || status === 'interrupted')
        ? truncateUtf8Safe(
            rawDetail.split(/\r?\n/u).slice(-4).join(' | ').replace(/\s+/gu, ' ').trim(),
            RECENT_ACTIVITY_EXCERPT_MAX_BYTES,
          ).text
        : undefined
    const entry: RecentActivitySummaryItem = {
      runId: row.runId,
      sequence: row.sequence,
      ...(row.toolName ? { toolName: row.toolName } : {}),
      title,
      status,
      ...(excerpt ? { excerpt } : {}),
    }
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
    if (usedBytes + entryBytes > maxBytes) break
    items.push(entry)
    usedBytes += entryBytes
  }
  return items
}

/** Reads the most recent reported context window usage for a role in a session. */
export function readLatestRoleContextUsage(
  repo: ConversationRepositoryHost,
  sessionId: string,
  roleId?: string,
): RoleContextUsageMetrics | undefined {
  const effectiveRoleId = roleId ?? LEAD_ROLE_ID
  const nativeCtx = repo.database
    .select({
      agentId: nativeAgentContexts.agentId,
      bindingGeneration: nativeAgentContexts.bindingGeneration,
      nativeSessionId: nativeAgentContexts.nativeSessionId,
    })
    .from(nativeAgentContexts)
    .where(
      and(
        eq(nativeAgentContexts.sessionId, sessionId),
        eq(nativeAgentContexts.roleId, effectiveRoleId),
      ),
    )
    .get()
  const row = repo.database
    .select({
      contextUsedTokens: agentRuns.contextUsedTokens,
      contextWindowTokens: agentRuns.contextWindowTokens,
    })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.roleId, effectiveRoleId),
        eq(agentRuns.rolePersistence, 'persistent'),
        ne(agentRuns.controlDisposition, 'abandoned'),
        isNull(agentRuns.forkSourceRunId),
        ...(nativeCtx
          ? [
              eq(agentRuns.agentId, nativeCtx.agentId),
              eq(agentRuns.bindingGeneration, nativeCtx.bindingGeneration),
              ...(nativeCtx.nativeSessionId
                ? [eq(agentRuns.nativeSessionId, nativeCtx.nativeSessionId)]
                : []),
            ]
          : []),
        isNotNull(agentRuns.contextUsedTokens),
        isNotNull(agentRuns.contextWindowTokens),
      ),
    )
    .orderBy(desc(agentRuns.createdAt))
    .limit(1)
    .get()
  if (
    !row ||
    row.contextUsedTokens === null ||
    row.contextWindowTokens === null ||
    row.contextWindowTokens <= 0
  ) {
    return undefined
  }
  return {
    contextUsedTokens: row.contextUsedTokens,
    contextWindowTokens: row.contextWindowTokens,
  }
}

interface RawSessionSearchRow {
  messageId: string
  sequence: number
  role: 'user' | 'assistant' | 'system'
  agentId: RuntimeAgentId | null
  roleSlug: string | null
  createdAt: string
  bodyText: string
}

/**
 * Session-scoped FTS5 keyword search over visible session messages (plus bounded fallback for
 * brand-new unbackfilled rows), strictly isolated to `sessionId` and `<= maxSequence`.
 */
export function searchSessionMessages(
  repo: ConversationRepositoryHost,
  sessionId: string,
  query: string,
  options?: {
    readonly maxSequence?: number | undefined
    readonly limit?: number | undefined
    readonly maxBytes?: number | undefined
  },
): SessionSearchMessagesResult {
  const trimmedQuery = query.trim()
  const tokens = tokenizeSearchQuery(trimmedQuery)
  if (tokens.length === 0) {
    return { query: trimmedQuery, hits: [], truncated: false }
  }
  const limit = Math.min(SESSION_SEARCH_MAX_RESULTS, Math.max(1, options?.limit ?? 8))
  const maxBytes = Math.min(
    SESSION_SEARCH_MAX_BYTES,
    Math.max(1024, options?.maxBytes ?? SESSION_SEARCH_MAX_BYTES),
  )
  const lowerTokens = tokens.map((token) => token.toLowerCase())
  const maxSeq = options?.maxSequence

  const seenIds = new Set<string>()
  const collected: RawSessionSearchRow[] = []
  let truncated = false

  if (!isShortTrigramQuery(tokens)) {
    const ftsMatch = `body_text : (${buildFts5MatchExpression(tokens)})`
    const ftsRows = repo.database.all<RawSessionSearchRow>(
      maxSeq !== undefined
        ? sql`
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              d.body_text AS bodyText
            FROM search_fts
            INNER JOIN search_documents d ON d.doc_id = search_fts.rowid
            INNER JOIN conversation_messages m ON m.id = d.message_id
            WHERE search_fts MATCH ${ftsMatch}
              AND d.session_id = ${sessionId}
              AND d.entity_kind = 'message'
              AND m.session_id = ${sessionId}
              AND m.is_visible = 1
              AND m.state = 'complete'
              AND m.sequence <= ${maxSeq}
            ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) ASC, m.sequence DESC
            LIMIT ${limit + 1}
          `
        : sql`
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              d.body_text AS bodyText
            FROM search_fts
            INNER JOIN search_documents d ON d.doc_id = search_fts.rowid
            INNER JOIN conversation_messages m ON m.id = d.message_id
            WHERE search_fts MATCH ${ftsMatch}
              AND d.session_id = ${sessionId}
              AND d.entity_kind = 'message'
              AND m.session_id = ${sessionId}
              AND m.is_visible = 1
              AND m.state = 'complete'
            ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) ASC, m.sequence DESC
            LIMIT ${limit + 1}
          `,
    )
    if (ftsRows.length > limit) {
      truncated = true
    }
    for (const row of ftsRows.slice(0, limit)) {
      if (seenIds.has(row.messageId)) continue
      seenIds.add(row.messageId)
      collected.push(row)
    }
  } else {
    const firstToken = lowerTokens[0] ?? ''
    const shortRows = repo.database.all<RawSessionSearchRow>(
      maxSeq !== undefined
        ? sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND state = 'complete'
                AND sequence <= ${maxSeq}
              ORDER BY sequence DESC
              LIMIT ${SESSION_SEARCH_RECENT_FALLBACK_LIMIT}
            )
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              d.body_text AS bodyText
            FROM recent_msgs m
            INNER JOIN search_documents d
              ON d.entity_kind = 'message' AND d.entity_id = m.id
            WHERE instr(lower(d.body_text), ${firstToken}) > 0
            ORDER BY m.sequence DESC
          `
        : sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND state = 'complete'
              ORDER BY sequence DESC
              LIMIT ${SESSION_SEARCH_RECENT_FALLBACK_LIMIT}
            )
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              d.body_text AS bodyText
            FROM recent_msgs m
            INNER JOIN search_documents d
              ON d.entity_kind = 'message' AND d.entity_id = m.id
            WHERE instr(lower(d.body_text), ${firstToken}) > 0
            ORDER BY m.sequence DESC
          `,
    )
    for (const row of shortRows) {
      const lower = row.bodyText.toLowerCase()
      if (!lowerTokens.every((token) => lower.includes(token))) continue
      if (seenIds.has(row.messageId)) continue
      if (collected.length >= limit) {
        truncated = true
        break
      }
      seenIds.add(row.messageId)
      collected.push(row)
    }
  }

  // Freshness guarantee: inspect at most the newest bounded message window using the unique
  // `(entity_kind, entity_id)` index so long fully-backfilled sessions stay O(1) bounded.
  if (collected.length < limit) {
    const recentRows = repo.database.all<RawSessionSearchRow>(
      maxSeq !== undefined
        ? sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at, substr(content, 1, 32768) AS bodyText
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND state = 'complete'
                AND sequence <= ${maxSeq}
              ORDER BY sequence DESC
              LIMIT ${SESSION_SEARCH_RECENT_FALLBACK_LIMIT}
            )
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              m.bodyText AS bodyText
            FROM recent_msgs m
            WHERE NOT EXISTS (
              SELECT 1 FROM search_documents d
              WHERE d.entity_kind = 'message' AND d.entity_id = m.id
            )
            ORDER BY m.sequence DESC
          `
        : sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at, substr(content, 1, 32768) AS bodyText
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND state = 'complete'
              ORDER BY sequence DESC
              LIMIT ${SESSION_SEARCH_RECENT_FALLBACK_LIMIT}
            )
            SELECT
              m.id AS messageId,
              m.sequence AS sequence,
              m.role AS role,
              m.agent_id AS agentId,
              m.role_slug AS roleSlug,
              m.created_at AS createdAt,
              m.bodyText AS bodyText
            FROM recent_msgs m
            WHERE NOT EXISTS (
              SELECT 1 FROM search_documents d
              WHERE d.entity_kind = 'message' AND d.entity_id = m.id
            )
            ORDER BY m.sequence DESC
          `,
    )

    for (const row of recentRows) {
      if (seenIds.has(row.messageId)) continue
      // Enforce the exact same 32 KiB UTF-8 byte boundary as search-index-mutations.ts so
      // pre-backfill and post-backfill search results never diverge on multi-byte text.
      const boundedBody = truncateUtf8Safe(row.bodyText, 32 * 1024).text
      const lower = boundedBody.toLowerCase()
      if (!lowerTokens.every((token) => lower.includes(token))) continue
      if (collected.length >= limit) {
        truncated = true
        break
      }
      seenIds.add(row.messageId)
      collected.push({ ...row, bodyText: boundedBody })
    }
  }

  const hits: SessionSearchMessageHit[] = []
  let byteCount = Buffer.byteLength(
    JSON.stringify({ query: trimmedQuery, hits: [], truncated: false }),
    'utf8',
  )
  for (const row of collected) {
    const { snippet } = buildSearchSnippet(row.bodyText, '', lowerTokens)
    const hit: SessionSearchMessageHit = {
      messageId: row.messageId,
      sequence: row.sequence,
      role: row.role,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      ...(row.roleSlug ? { roleSlug: row.roleSlug } : {}),
      createdAt: row.createdAt,
      snippet,
    }
    const hitBytes = Buffer.byteLength(JSON.stringify(hit), 'utf8') + 1
    if (byteCount + hitBytes > maxBytes) {
      truncated = true
      break
    }
    hits.push(hit)
    byteCount += hitBytes
  }

  return { query: trimmedQuery, hits, truncated }
}
