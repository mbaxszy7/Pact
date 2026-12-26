import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm'

import {
  LEAD_ROLE_ID,
  projectAssistantDisplayText,
  SESSION_SEARCH_MAX_BYTES,
  SESSION_SEARCH_MAX_RESULTS,
  type RolePersistence,
  type RuntimeAgentId,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import {
  acceptedHistoryMessage,
  acceptedHistoryUser,
  acceptedHistoryRun,
  historyAllowed,
  askOnlyAuthorization,
} from '../live-predicates.js'
import {
  agentRunActivities,
  agentRuns,
  nativeForkIntents,
  sessionForkOperations,
  conversationMessages,
  nativeAgentContexts,
} from '../schema/index.js'
import {
  buildFts5MatchExpression,
  buildSearchSnippet,
  isShortTrigramQuery,
  tokenizeSearchQuery,
} from '../search-repository.js'
import { excludeDeliveredReports } from './delegation-report-queries.js'
import { resolvePersistentRoleId } from './native-control-queries.js'
import {
  HANDOFF_READ_DEADLINE_MS,
  HandoffSourceUnavailableError,
  type HandoffRow,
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
  readonly omittedCountPages?: () => Generator<number>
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
          .select({
            sequence: sql<number>`max(${conversationMessages.sequence},coalesce(${agentRuns.handoffCursorSequence},-1))`,
          })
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
              eq(agentRuns.contextMode, 'incremental_handoff'),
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

interface PersistentHandoffTarget {
  agentId: RuntimeAgentId
  roleId?: string | undefined
  resumeParentRunId?: string | undefined
  verifyCoverage?: boolean
}

export const handoffRowFields = {
  id: sql<string>`${conversationMessages.id}`,
  runId: sql<string | null>`${conversationMessages.runId}`,
  sourceMessageId: sql<string | null>`${conversationMessages.sourceMessageId}`,
  sequence: sql<number>`${conversationMessages.sequence}`,
  role: sql<HandoffRow['role']>`${conversationMessages.role}`,
  contentBytes: sql<number>`octet_length(${conversationMessages.content})`,
  attachmentBytes: sql<number>`coalesce(octet_length(${conversationMessages.terminalAttachmentsJson}), 0) + coalesce(octet_length(${conversationMessages.conversationAttachmentsJson}), 0)`,
  contentRevision: sql<number>`${conversationMessages.contentRevision}`,
  handledBy: sql<RuntimeAgentId>`coalesce(${agentRuns.agentId}, ${conversationMessages.agentId})`,
}

// Forward pages, reverse tails and resume coverage must agree on native binding ownership.
export function handoffEligibility(
  repo: ConversationRepositoryHost,
  sessionId: string,
  target?: PersistentHandoffTarget,
) {
  const resolvedRoleId = target
    ? (resolvePersistentRoleId(repo.database, sessionId, target.agentId, target.roleId) ??
      LEAD_ROLE_ID)
    : LEAD_ROLE_ID
  const rawTargetContext = !target
    ? undefined
    : repo.database
        .select({
          state: nativeAgentContexts.state,
          nativeSessionId: nativeAgentContexts.nativeSessionId,
          bindingGeneration: nativeAgentContexts.bindingGeneration,
          rebuiltThroughSequence: nativeAgentContexts.rebuiltThroughSequence,
          forkThroughSequence: nativeAgentContexts.forkThroughSequence,
          occupiedFromGeneration: nativeAgentContexts.occupiedFromGeneration,
        })
        .from(nativeAgentContexts)
        .where(
          and(
            eq(nativeAgentContexts.sessionId, sessionId),
            eq(nativeAgentContexts.roleId, resolvedRoleId),
          ),
        )
        .get()
  const isMissingTargetContext = rawTargetContext?.state === 'missing'
  const targetContext = isMissingTargetContext ? undefined : rawTargetContext
  const forkOperation = !target
    ? undefined
    : repo.database
        .select({
          id: sessionForkOperations.id,
          sourceSequence: sessionForkOperations.sourceSequence,
        })
        .from(sessionForkOperations)
        .where(eq(sessionForkOperations.sessionId, sessionId))
        .get()
  const targetForkIntent =
    target && forkOperation
      ? repo.database
          .select({
            state: nativeForkIntents.state,
            nativeSessionId: nativeForkIntents.nativeSessionId,
          })
          .from(nativeForkIntents)
          .where(
            and(
              eq(nativeForkIntents.operationId, forkOperation.id),
              eq(nativeForkIntents.agentId, target.agentId),
            ),
          )
          .get()
      : undefined
  const targetForkedNativeSessionId =
    targetForkIntent?.state === 'ready' &&
    targetForkIntent.nativeSessionId &&
    targetContext?.nativeSessionId === targetForkIntent.nativeSessionId
      ? targetForkIntent.nativeSessionId
      : undefined
  const rebuiltThrough = targetContext?.rebuiltThroughSequence ?? -1
  const forkThrough = targetForkedNativeSessionId ? (targetContext?.forkThroughSequence ?? -1) : -1
  const staleGenerationUncovered = (runTable: SQLWrapper) =>
    isMissingTargetContext
      ? sql`1`
      : targetContext
        ? sql`(${runTable}.binding_generation <> ${targetContext.bindingGeneration} AND ${conversationMessages.sequence} > ${rebuiltThrough})`
        : sql`0`
  const inheritedSameAgentRunUncovered = (runTable: SQLWrapper) =>
    targetForkedNativeSessionId && targetContext
      ? sql`(${runTable}.fork_source_run_id IS NOT NULL
            AND NOT (${runTable}.native_session_id = ${targetForkedNativeSessionId}
              AND ${runTable}.binding_generation = ${targetContext.bindingGeneration})
            AND ${conversationMessages.sequence} > ${rebuiltThrough})`
      : forkOperation
        ? sql`(${runTable}.fork_source_run_id IS NOT NULL AND ${conversationMessages.sequence} > ${rebuiltThrough})`
        : sql`0`
  // Delivery evidence is binding-specific. A missing binding must receive
  // history again, even if a previous generation acknowledged a report.
  const includeReport =
    resolvedRoleId === LEAD_ROLE_ID && target && !target.verifyCoverage
      ? excludeDeliveredReports(sessionId, target.agentId, target.resumeParentRunId, targetContext)
      : undefined
  const uncovered = target
    ? sql`accepted.role_id <> ${resolvedRoleId}
        OR accepted.agent_id <> ${target.agentId}
        OR accepted.role_persistence = 'ephemeral_cold'
        OR ${staleGenerationUncovered(sql`accepted`)}
        OR ${inheritedSameAgentRunUncovered(sql`accepted`)}`
    : undefined
  return and(
    historyAllowed(),
    eq(conversationMessages.state, 'complete'),
    or(
      and(
        eq(conversationMessages.role, 'user'),
        isNotNull(agentRuns.id),
        acceptedHistoryUser(conversationMessages, uncovered),
      ),
      and(
        eq(conversationMessages.role, 'assistant'),
        includeReport,
        !target
          ? undefined
          : or(
              ne(agentRuns.roleId, resolvedRoleId),
              ne(agentRuns.agentId, target.agentId),
              eq(agentRuns.rolePersistence, 'ephemeral_cold'),
              // Occupied recovery inherits the native outputs, never the skipped chat.
              targetContext?.occupiedFromGeneration != null
                ? and(
                    staleGenerationUncovered(agentRuns),
                    sql`${agentRuns.bindingGeneration} NOT BETWEEN ${targetContext.occupiedFromGeneration} AND ${targetContext.bindingGeneration}`,
                  )
                : staleGenerationUncovered(agentRuns),
              inheritedSameAgentRunUncovered(agentRuns),
            ),
        acceptedHistoryRun(agentRuns),
      ),
      and(
        eq(conversationMessages.role, 'assistant'),
        isNull(conversationMessages.runId),
        isNotNull(conversationMessages.sourceMessageId),
        !target
          ? undefined
          : or(
              isNull(conversationMessages.roleId),
              ne(conversationMessages.roleId, resolvedRoleId),
              ne(conversationMessages.agentId, target.agentId),
              isMissingTargetContext ||
                (targetContext !== undefined && targetContext.nativeSessionId === null)
                ? sql`1`
                : sql`0`,
              forkOperation
                ? and(
                    lte(conversationMessages.sequence, forkOperation.sourceSequence),
                    gt(conversationMessages.sequence, Math.max(rebuiltThrough, forkThrough)),
                  )
                : sql`0`,
            ),
      ),
    ),
  )!
}

// Project eligibility instead of filtering by it: LIMIT must bound physical candidates,
// even across a long stretch of turns already covered by the same binding.
export function selectBoundedHandoffRows(
  repo: ConversationRepositoryHost,
  sessionId: string,
  afterSequence: number,
  throughSequence: number,
  excludeMessageId?: string,
  target?: PersistentHandoffTarget,
): EphemeralColdHandoffSelection {
  if (throughSequence <= afterSequence) return { rows: [], omittedEarlierCount: 0 }
  const eligible = handoffEligibility(repo, sessionId, target)
  const picked: EphemeralColdHandoffRow[] = []
  let estimatedBytes = 0
  let upper = throughSequence
  let truncated = false
  for (let page = 0; page < 2 && upper > afterSequence; page++) {
    const candidates = repo.database
      .select({
        ...handoffRowFields,
        eligible: sql<number>`CASE WHEN ${eligible} THEN 1 ELSE 0 END`,
      })
      .from(
        sql`${conversationMessages} INDEXED BY conversation_messages_session_visible_sequence_idx`,
      )
      .leftJoin(agentRuns, eq(agentRuns.id, conversationMessages.runId))
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          eq(conversationMessages.isVisible, true),
          gt(conversationMessages.sequence, afterSequence),
          lte(conversationMessages.sequence, upper),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .limit(EPHEMERAL_TAIL_SCAN_LIMIT)
      .all()
    for (const { eligible: allowed, ...row } of candidates) {
      if (!allowed || row.id === excludeMessageId) continue
      const bytes = row.contentBytes + row.attachmentBytes + 512
      if (estimatedBytes + bytes > EPHEMERAL_TAIL_MAX_BYTES) {
        if (!picked.length) picked.push({ ...row, oversized: true })
        truncated = true
        break
      }
      estimatedBytes += bytes
      picked.push(row)
      if (picked.length === EPHEMERAL_TAIL_MAX_ROWS) {
        truncated = true
        break
      }
    }
    if (truncated || candidates.length < EPHEMERAL_TAIL_SCAN_LIMIT) break
    upper = candidates.at(-1)!.sequence - 1
    truncated = page === 1 && upper > afterSequence
  }
  const oldest = picked.at(-1)?.sequence ?? upper + 1
  const rows = picked.toReversed()
  if (!truncated || oldest <= afterSequence + 1) return { rows, omittedEarlierCount: 0 }

  // LIMIT the physical window before counting. A page with zero eligible rows still advances.
  function* omittedCountPages() {
    const deadline = Date.now() + HANDOFF_READ_DEADLINE_MS
    let before = oldest
    while (before > afterSequence + 1) {
      if (Date.now() >= deadline)
        throw new HandoffSourceUnavailableError('Reading the Agent context timed out.')
      const page = repo.database.get<{
        oldest: number | null
        scanned: number
        omitted: number
      }>(sql`
        SELECT min(sequence) AS oldest, count(*) AS scanned, count(included) AS omitted FROM (
          SELECT ${conversationMessages.sequence} AS sequence,
            CASE WHEN ${eligible} ${excludeMessageId ? sql`AND ${conversationMessages.id} <> ${excludeMessageId}` : sql``} THEN 1 END AS included
          FROM ${conversationMessages} INDEXED BY conversation_messages_session_visible_sequence_idx
          LEFT JOIN ${agentRuns} ON ${agentRuns.id} = ${conversationMessages.runId}
          WHERE ${conversationMessages.sessionId} = ${sessionId} AND ${conversationMessages.isVisible} = 1
            AND ${conversationMessages.sequence} > ${afterSequence} AND ${conversationMessages.sequence} < ${before}
          ORDER BY ${conversationMessages.sequence} DESC LIMIT 256
        )`)
      yield page.omitted
      if (page.scanned < 256 || page.oldest === null) return
      before = page.oldest
    }
  }
  return {
    rows,
    omittedCountPages,
    get omittedEarlierCount() {
      let total = 0
      for (const count of omittedCountPages()) total += count
      return total
    },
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
        historyAllowed(),
        eq(conversationMessages.role, 'user'),
        isNull(conversationMessages.originCrossSessionJson),
        eq(conversationMessages.state, 'complete'),
        acceptedHistoryUser(conversationMessages),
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
    .innerJoin(conversationMessages, eq(conversationMessages.id, agentRuns.userMessageId))
    .where(
      and(
        eq(agentRunActivities.sessionId, sessionId),
        eq(agentRunActivities.kind, 'tool'),
        historyAllowed(),
        sql`NOT EXISTS (SELECT 1 FROM workflow_turns w WHERE w.run_id=${agentRuns.id} AND ${askOnlyAuthorization(sql`w.authorization_json`)})`,
        sql`NOT (${agentRuns.delegationId} IS NOT NULL AND coalesce(${agentRuns.roleId},'lead')='lead')`,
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
    readonly afterSequence?: number | undefined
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
  const maxSeq = options?.maxSequence ?? Number.MAX_SAFE_INTEGER
  const after = options?.afterSequence ?? -1

  const seenIds = new Set<string>()
  const collected: RawSessionSearchRow[] = []
  let truncated = false

  if (!isShortTrigramQuery(tokens)) {
    const ftsMatch = `body_text : (${buildFts5MatchExpression(tokens)})`
    const ftsRows = repo.database.all<RawSessionSearchRow>(
      sql`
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
              AND ${historyAllowed(sql`m`)}
              AND ${acceptedHistoryMessage(sql`m`)}
              AND m.sequence <= ${maxSeq} AND m.sequence > ${after}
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
      sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND ${historyAllowed()}
                AND ${acceptedHistoryMessage()}
                AND sequence <= ${maxSeq} AND sequence > ${after}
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
      sql`
            WITH recent_msgs AS (
              SELECT id, sequence, role, agent_id, role_slug, created_at, substr(content, 1, 32768) AS bodyText
              FROM conversation_messages
              WHERE session_id = ${sessionId}
                AND is_visible = 1
                AND ${historyAllowed()}
                AND ${acceptedHistoryMessage()}
                AND sequence <= ${maxSeq} AND sequence > ${after}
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
    const body =
      row.role === 'assistant'
        ? projectAssistantDisplayText(row.bodyText, { phase: 'preview' })
        : row.bodyText
    if (body !== row.bodyText && !lowerTokens.every((token) => body.toLowerCase().includes(token)))
      continue
    const { snippet } = buildSearchSnippet(body, '', lowerTokens)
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
