import { and, asc, desc, eq, gt, gte, inArray, isNull, or, sql } from 'drizzle-orm'
import { createHash } from 'node:crypto'

import {
  collaborationTaskSchema,
  LEAD_HANDOFF_PROPOSAL_MAX_BYTES,
  LEAD_ROLE_ID,
  leadHandoffProposalSchema,
  originCrossSessionSchema,
  projectAssistantDisplayText,
  sanitizeDiagnosticFailureText,
  SESSION_CONTROL_ACTION_SUMMARY_MAX_BYTES,
  SESSION_CONTROL_FAILURE_SUMMARY_MAX_CHARS,
  SESSION_CONTROL_LIST_MAX_BYTES,
  SESSION_CONTROL_LIST_MAX_ITEMS,
  SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS,
  SESSION_CONTROL_READ_MAX_BYTES,
  SESSION_CONTROL_READ_MAX_MESSAGES,
  SESSION_CONTROL_READ_PLAN_MAX_BYTES,
  SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
  SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE,
  sessionControlActionSummaryPayloadSchema,
  type LeadHandoffProposal,
  type ListSessionsToolInput,
  type ListSessionsToolResult,
  type ReadPactLogsToolInput,
  type ReadParentSessionMessageExcerpt,
  type ReadParentSessionToolInput,
  type ReadParentSessionToolResult,
  type ReadSessionMessageExcerpt,
  type ReadSessionPlanExcerpt,
  type ReadSessionToolInput,
  type ReadSessionToolResult,
  type ResolveLeadHandoffProposalInput,
  type SanitizedRunFailureSummary,
  type SessionControlActionKind,
  type SessionControlActionStatus,
  type SessionControlActionSummary,
  type SessionControlActionSummaryPayload,
  type SessionControlListItem,
  type ConversationPage,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { hydrateLinkedTargetStates } from './conversation-repository/cross-session-inbox-queries.js'
import { RunOperationConflictError } from './conversation-repository/types.js'
import { historyAllowed, liveProjects, liveRootSessions } from './live-predicates.js'
import {
  agentEventJournal,
  agentRuns,
  collaborationTasks,
  conversationBodyInputs,
  conversationBodyParts,
  conversationCutoffRevisions,
  conversationCutoffs,
  conversationMessages,
  projects,
  sessionControlActions,
  sessionGroupMembers,
  sessionGroups,
  sessions,
  sessionSettingsRevisions,
} from './schema/index.js'
import { hasUnreadSessionMessage, projectSessionTitle } from './session-projection.js'

function escapeSqlLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

function truncateUtf8Safely(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  const suffix = '…'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  let usedBytes = 0
  let out = ''
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (usedBytes + chBytes > budget) break
    out += ch
    usedBytes += chBytes
  }
  return { text: budget > 0 ? `${out}${suffix}` : '', truncated: true }
}

export function canonicalizeSessionControlCallId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 128) return trimmed
  return `sha256:${createHash('sha256').update(`pact-session-control-call-v1:${trimmed}`, 'utf8').digest('hex')}`
}

function sanitizeFailureSummary(
  raw: string | null | undefined,
  failureKind?: string | null,
): string | null {
  if (!raw) return failureKind ? `Run failed (${failureKind}).` : null
  const cleaned = sanitizeDiagnosticFailureText(
    raw,
    SESSION_CONTROL_FAILURE_SUMMARY_MAX_CHARS,
    '[REDACTED]',
  )
  if (!cleaned) return failureKind ? `Run failed (${failureKind}).` : null
  return cleaned
}

function formatMessageAuthorLabel(row: {
  readonly role: 'user' | 'assistant' | 'system'
  readonly roleId: string | null
  readonly roleSlug: string | null
  readonly roleDisplayName: string | null
}): string {
  if (row.role === 'user') return 'user'
  if (row.role === 'system') return 'system'
  if (!row.roleId || row.roleId === LEAD_ROLE_ID) return 'lead'
  if (row.roleSlug) return `@${row.roleSlug}`
  if (row.roleDisplayName) return row.roleDisplayName.slice(0, 120)
  return 'assistant'
}

/**
 * Lists Pact root sessions for `list_sessions` with strict item/byte bounds.
 * NEVER selects or exposes `permissionMode`.
 */
export function querySessionControlList(
  database: PactDrizzleDatabase,
  input: ListSessionsToolInput,
): ListSessionsToolResult {
  const limit = Math.min(
    input.limit ?? SESSION_CONTROL_LIST_MAX_ITEMS,
    SESSION_CONTROL_LIST_MAX_ITEMS,
  )
  const includeArchived = input.includeArchived === true
  const trimmedSearch = input.search?.trim().toLowerCase()

  const activeRunExpr = sql<number>`EXISTS (
    SELECT 1 FROM agent_runs r
    WHERE r.session_id = ${sessions.id}
      AND r.status IN ('starting', 'running', 'recovering')
      AND r.control_disposition <> 'abandoned'
  )`
  const latestCompletedSequenceExpr = sql<number | null>`(
    SELECT sequence FROM conversation_messages
    WHERE session_id = ${sessions.id}
      AND role = 'assistant'
      AND state = 'complete'
      AND is_visible = 1
    ORDER BY sequence DESC
    LIMIT 1
  )`

  const conditions = includeArchived
    ? [isNull(sessions.parentSessionId)]
    : [liveRootSessions(), liveProjects()]
  if (input.projectId) {
    conditions.push(eq(sessions.projectId, input.projectId))
  }
  if (trimmedSearch) {
    const pattern = `%${escapeSqlLikePattern(trimmedSearch)}%`
    conditions.push(
      or(
        sql`lower(${sessions.title}) LIKE ${pattern} ESCAPE '\\'`,
        sql`lower(${projects.name}) LIKE ${pattern} ESCAPE '\\'`,
      )!,
    )
  }

  const rows = database
    .select({
      sessionId: sessions.id,
      projectId: sessions.projectId,
      projectName: projects.name,
      title: sessions.title,
      status: sessions.status,
      pinnedAt: sessions.pinnedAt,
      lastSeenMessageSequence: sessions.lastSeenMessageSequence,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      archivedAt: sessions.archivedAt,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      groupId: sessionGroupMembers.groupId,
      groupName: sessionGroups.name,
      hasActiveRun: activeRunExpr,
      latestCompletedSequence: latestCompletedSequenceExpr,
    })
    .from(sessions)
    .innerJoin(projects, eq(projects.id, sessions.projectId))
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessionSettingsRevisions.sessionId, sessions.id),
        eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
      ),
    )
    .leftJoin(sessionGroupMembers, eq(sessionGroupMembers.sessionId, sessions.id))
    .leftJoin(sessionGroups, eq(sessionGroups.id, sessionGroupMembers.groupId))
    .where(and(...conditions))
    .orderBy(desc(sessions.updatedAt), desc(sessions.id))
    .limit(limit + 1)
    .all()

  let truncated = rows.length > limit
  const boundedRows = rows.slice(0, limit)
  const items: SessionControlListItem[] = []
  // Size envelope with `truncated: false` (longer than `true`) so final JSON never overflows by 1 byte.
  let bytes = Buffer.byteLength(
    JSON.stringify({ ok: true, sessions: [], truncated: false }),
    'utf8',
  )

  for (const row of boundedRows) {
    const item: SessionControlListItem = {
      sessionId: row.sessionId,
      projectId: row.projectId,
      projectName: row.projectName.slice(0, 200),
      title: row.title.slice(0, 240),
      status: row.archivedAt ? 'archived' : row.status,
      pinned: row.pinnedAt !== null,
      groupId: row.groupId ?? null,
      groupName: row.groupName ? row.groupName.slice(0, 120) : null,
      leadAgentId: row.leadAgentId,
      hasActiveRun: Boolean(row.hasActiveRun),
      unread: hasUnreadSessionMessage(
        row.lastSeenMessageSequence,
        row.latestCompletedSequence ?? undefined,
      ),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      archivedAt: row.archivedAt ?? null,
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (items.length > 0 ? 1 : 0)
    if (bytes + itemBytes > SESSION_CONTROL_LIST_MAX_BYTES) {
      truncated = true
      break
    }
    items.push(item)
    bytes += itemBytes
  }

  return {
    ok: true,
    sessions: items,
    truncated,
  }
}

function readLatestPlanExcerpt(
  database: PactDrizzleDatabase,
  sessionId: string,
): ReadSessionPlanExcerpt | null {
  const row = database
    .select({ stateJson: collaborationTasks.stateJson })
    .from(collaborationTasks)
    .where(eq(collaborationTasks.sessionId, sessionId))
    .orderBy(desc(collaborationTasks.active), desc(collaborationTasks.updatedAt))
    .limit(1)
    .get()
  if (!row) return null
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(row.stateJson)
  } catch {
    return null
  }
  const parsedTask = collaborationTaskSchema.safeParse(parsedJson)
  if (!parsedTask.success) return null
  const task = parsedTask.data
  const planDocId = task.planReference?.document.id
  if (!planDocId) return null

  let collected = ''
  let collectedBytes = 0
  let truncated = false
  let lastOffset = -1
  // Stream plan body parts in bounded 4-part pages so multi-MiB plans never materialize in full.
  for (;;) {
    const parts = database
      .select({ offset: conversationBodyParts.offset, text: conversationBodyParts.text })
      .from(conversationBodyParts)
      .where(
        and(
          eq(conversationBodyParts.inputId, planDocId),
          gt(conversationBodyParts.offset, lastOffset),
        ),
      )
      .orderBy(asc(conversationBodyParts.offset))
      .limit(4)
      .all()
    if (parts.length === 0) break
    let exhausted = false
    for (const part of parts) {
      lastOffset = part.offset
      const remaining = SESSION_CONTROL_READ_PLAN_MAX_BYTES - collectedBytes
      if (remaining <= 0) {
        if (part.text.length > 0) truncated = true
        exhausted = true
        break
      }
      const partBytes = Buffer.byteLength(part.text, 'utf8')
      if (partBytes <= remaining) {
        collected += part.text
        collectedBytes += partBytes
      } else {
        const sliced = truncateUtf8Safely(part.text, remaining)
        collected += sliced.text
        collectedBytes = SESSION_CONTROL_READ_PLAN_MAX_BYTES
        truncated = true
        exhausted = true
        break
      }
    }
    if (exhausted) break
  }

  const planExcerpt: ReadSessionPlanExcerpt = {
    version: Math.max(1, task.planVersion ?? 1),
    stage: task.stage,
    status: task.status,
    excerpt: collected,
    truncated,
  }
  // Account for JSON escaping inflation (e.g. quotes/backslashes/control chars) so the serialized
  // plan object itself never exceeds SESSION_CONTROL_READ_PLAN_MAX_BYTES.
  let planBudget = SESSION_CONTROL_READ_PLAN_MAX_BYTES
  while (
    Buffer.byteLength(JSON.stringify(planExcerpt), 'utf8') > SESSION_CONTROL_READ_PLAN_MAX_BYTES &&
    planExcerpt.excerpt.length > 0
  ) {
    const currentRawBytes = Buffer.byteLength(planExcerpt.excerpt, 'utf8')
    const nextBudget = Math.min(planBudget - 1, Math.floor((currentRawBytes * 3) / 4))
    planBudget = Math.max(0, nextBudget)
    const sliced = truncateUtf8Safely(collected, planBudget)
    planExcerpt.excerpt = sliced.text
    planExcerpt.truncated = true
    if (planBudget === 0) break
  }

  return planExcerpt
}

interface RawVisibleSessionMessageRow {
  readonly id: string
  readonly sequence: number
  readonly role: 'user' | 'assistant' | 'system'
  readonly roleId: string | null
  readonly roleSlug: string | null
  readonly roleDisplayName: string | null
  readonly state: 'complete' | 'streaming' | 'incomplete'
  readonly content: string
  readonly fullLength: number
  readonly createdAt: string
}

function collectBudgetedSessionMessages<TEntry extends ReadSessionMessageExcerpt>(
  newestSlice: readonly RawVisibleSessionMessageRow[],
  baseEnvelopeBytes: number,
  initialTruncated: boolean,
  buildEntry: (
    row: RawVisibleSessionMessageRow,
    authorLabel: string,
    content: string,
    truncated: boolean,
  ) => TEntry,
): { readonly messages: TEntry[]; readonly truncated: boolean } {
  let truncated = initialTruncated
  let remainingBytes = Math.max(0, SESSION_CONTROL_READ_MAX_BYTES - baseEnvelopeBytes)
  const selected: TEntry[] = []

  for (const row of newestSlice) {
    const authorLabel = formatMessageAuthorLabel(row)
    const emptyShell = buildEntry(row, authorLabel, '', true)
    const shellOverhead =
      Buffer.byteLength(JSON.stringify(emptyShell), 'utf8') + (selected.length > 0 ? 1 : 0)
    if (remainingBytes < shellOverhead + 16) {
      truncated = true
      break
    }

    // Reserve conservative JSON escaping headroom for message content.
    const preClipped = row.fullLength > row.content.length
    const rawBudget = Math.max(16, remainingBytes - shellOverhead)
    const visible =
      row.role === 'assistant'
        ? projectAssistantDisplayText(row.content, { phase: 'preview' })
        : row.content
    let contentSlice = truncateUtf8Safely(visible, rawBudget)
    let entry = buildEntry(
      row,
      authorLabel,
      contentSlice.text,
      preClipped || contentSlice.truncated,
    )
    let encodedEntryBytes =
      Buffer.byteLength(JSON.stringify(entry), 'utf8') + (selected.length > 0 ? 1 : 0)
    while (encodedEntryBytes > remainingBytes && contentSlice.text.length > 0) {
      const nextBudget = Math.floor((Buffer.byteLength(contentSlice.text, 'utf8') * 3) / 4)
      contentSlice = truncateUtf8Safely(visible, nextBudget)
      entry = buildEntry(row, authorLabel, contentSlice.text, true)
      encodedEntryBytes =
        Buffer.byteLength(JSON.stringify(entry), 'utf8') + (selected.length > 0 ? 1 : 0)
    }
    if (encodedEntryBytes > remainingBytes) {
      truncated = true
      break
    }
    if (entry.truncated) truncated = true
    selected.push(entry)
    remainingBytes -= encodedEntryBytes
  }

  return {
    messages: selected.toReversed(),
    truncated,
  }
}

function querySessionHeaderForControl(database: PactDrizzleDatabase, sessionId: string) {
  const activeRunExpr = sql<number>`EXISTS (
    SELECT 1 FROM agent_runs r
    WHERE r.session_id = ${sessions.id}
      AND r.status IN ('starting', 'running', 'recovering')
      AND r.control_disposition <> 'abandoned'
  )`
  return database
    .select({
      sessionId: sessions.id,
      projectId: sessions.projectId,
      projectName: projects.name,
      title: sessions.title,
      status: sessions.status,
      parentSessionId: sessions.parentSessionId,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
      hasActiveRun: activeRunExpr,
      createdAt: sessions.createdAt,
      updatedAt: sessions.updatedAt,
      archivedAt: sessions.archivedAt,
    })
    .from(sessions)
    .innerJoin(projects, eq(projects.id, sessions.projectId))
    .innerJoin(
      sessionSettingsRevisions,
      and(
        eq(sessionSettingsRevisions.sessionId, sessions.id),
        eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
      ),
    )
    .where(eq(sessions.id, sessionId))
    .get()
}

/**
 * Reads bounded visible prose messages + optional latest official Plan excerpt for `read_session`.
 * Wraps the response with `SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE` and strictly omits
 * `permissionMode`.
 */
export function querySessionControlRead(
  database: PactDrizzleDatabase,
  input: ReadSessionToolInput,
  throughSequence?: number,
): ReadSessionToolResult | undefined {
  const header = querySessionHeaderForControl(database, input.sessionId)
  if (!header) return undefined

  const limit = Math.min(
    input.limit ?? SESSION_CONTROL_READ_MAX_MESSAGES,
    SESSION_CONTROL_READ_MAX_MESSAGES,
  )

  const visible = and(
    eq(conversationMessages.sessionId, input.sessionId),
    eq(conversationMessages.isVisible, true),
    historyAllowed(),
    throughSequence === undefined
      ? undefined
      : and(
          eq(conversationMessages.state, 'complete'),
          sql`${conversationMessages.sequence} <= ${throughSequence}`,
        ),
  )
  const countRow = database
    .select({ count: sql<number>`COUNT(*)` })
    .from(conversationMessages)
    .where(visible)
    .get()
  const totalVisibleMessages = countRow?.count ?? 0

  // Project bounded prefixes directly in SQLite so multi-MiB messages never materialize in full.
  const rawMessages = database
    .select({
      id: conversationMessages.id,
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      roleId: conversationMessages.roleId,
      roleSlug: conversationMessages.roleSlug,
      roleDisplayName: conversationMessages.roleDisplayName,
      state: conversationMessages.state,
      content: sql<string>`substr(${conversationMessages.content}, 1, ${SESSION_CONTROL_READ_MAX_BYTES})`,
      fullLength: sql<number>`length(${conversationMessages.content})`,
      createdAt: conversationMessages.createdAt,
    })
    .from(conversationMessages)
    .where(visible)
    .orderBy(desc(conversationMessages.sequence))
    .limit(limit + 1)
    .all()

  const latestPlan =
    throughSequence !== undefined || input.includePlan === false
      ? null
      : readLatestPlanExcerpt(database, input.sessionId)

  const sessionMeta: ReadSessionToolResult['session'] = {
    sessionId: header.sessionId,
    projectId: header.projectId,
    projectName: header.projectName.slice(0, 200),
    title: header.title.slice(0, 240),
    status: header.archivedAt ? 'archived' : header.status,
    isSideChat: header.parentSessionId !== null,
    parentSessionId: header.parentSessionId ?? null,
    leadAgentId: header.leadAgentId,
    hasActiveRun: Boolean(header.hasActiveRun),
    createdAt: header.createdAt,
    updatedAt: header.updatedAt,
    archivedAt: header.archivedAt ?? null,
  }

  const baseEnvelopeBytes = Buffer.byteLength(
    JSON.stringify({
      ok: true,
      untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE,
      session: sessionMeta,
      latestPlan,
      messages: [],
      totalVisibleMessages,
      truncated: false,
    }),
    'utf8',
  )

  const collected = collectBudgetedSessionMessages<ReadSessionMessageExcerpt>(
    rawMessages.slice(0, limit),
    baseEnvelopeBytes,
    rawMessages.length > limit || Boolean(latestPlan?.truncated),
    (row, authorLabel, content, truncated) => ({
      messageId: row.id,
      sequence: row.sequence,
      role: row.role,
      authorLabel,
      content,
      createdAt: row.createdAt,
      truncated,
    }),
  )

  return {
    ok: true,
    untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE,
    session: sessionMeta,
    latestPlan,
    messages: collected.messages,
    totalVisibleMessages,
    truncated: collected.truncated,
  }
}

/**
 * Reads bounded incremental visible messages (and optional latest official Plan) from a side chat's
 * bound `parentSessionId`, defaulting `effectiveAfterSequence` to the side chat's `anchorCutoff`.
 * Never advances cursors past active `streaming` messages and strictly omits `permissionMode`.
 */
export function queryParentSessionIncrementalRead(
  database: PactDrizzleDatabase,
  input: ReadParentSessionToolInput & { readonly sideChatSessionId: string },
): ReadParentSessionToolResult | undefined {
  const sideChat = database
    .select({
      id: sessions.id,
      parentSessionId: sessions.parentSessionId,
      anchorCutoffId: sessions.anchorCutoffId,
      archivedAt: sessions.archivedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, input.sideChatSessionId))
    .get()
  if (!sideChat || sideChat.archivedAt || !sideChat.parentSessionId) {
    return undefined
  }

  const header = querySessionHeaderForControl(database, sideChat.parentSessionId)
  if (!header || header.archivedAt) {
    return undefined
  }

  const anchorCutoff = sideChat.anchorCutoffId
    ? database
        .select({
          maxMessageSequence: conversationCutoffs.maxMessageSequence,
          sessionMutationSeq: conversationCutoffs.sessionMutationSeq,
          streamingMessageId: conversationCutoffs.streamingMessageId,
        })
        .from(conversationCutoffs)
        .where(
          and(
            eq(conversationCutoffs.id, sideChat.anchorCutoffId),
            eq(conversationCutoffs.sourceSessionId, sideChat.parentSessionId),
          ),
        )
        .get()
    : undefined
  const anchorMaxSequence = anchorCutoff?.maxMessageSequence ?? -1
  const effectiveAfterSequence = input.afterSequence ?? anchorMaxSequence
  const limit = Math.min(
    input.limit ?? SESSION_CONTROL_READ_MAX_MESSAGES,
    SESSION_CONTROL_READ_MAX_MESSAGES,
  )

  const visibleFilter = and(
    eq(conversationMessages.sessionId, header.sessionId),
    eq(conversationMessages.isVisible, true),
    historyAllowed(),
  )
  const nonEmptyVisibleFilter = and(
    visibleFilter,
    sql`NOT (${conversationMessages.state} = 'streaming' AND trim(${conversationMessages.content}) = '')`,
  )
  const latestRow = database
    .select({ latest: sql<number>`coalesce(max(${conversationMessages.sequence}), -1)` })
    .from(conversationMessages)
    .where(nonEmptyVisibleFilter)
    .get()
  const latestVisibleSequence = latestRow?.latest ?? -1

  // Cover messages that were still streaming, sealing as background reports, or updated in place
  // at/after cutoff (including multiple parallel streaming roles), and allow pagination across
  // anchor-completion candidates whenever afterSequence < anchorMaxSequence without re-reading
  // already-frozen history.
  const anchorCompletionPredicate = anchorCutoff
    ? and(
        sql`${conversationMessages.sequence} <= ${anchorMaxSequence}`,
        ...(input.afterSequence !== undefined
          ? [gt(conversationMessages.sequence, input.afterSequence)]
          : []),
        or(
          eq(conversationMessages.state, 'streaming'),
          ...(anchorCutoff.streamingMessageId
            ? [eq(conversationMessages.id, anchorCutoff.streamingMessageId)]
            : []),
          sql`EXISTS (
            SELECT 1 FROM ${conversationCutoffRevisions} r
            WHERE r.source_session_id = ${header.sessionId}
              AND r.preserved_message_id = "conversation_messages"."id"
              AND r.valid_up_to_mutation_seq >= ${anchorCutoff.sessionMutationSeq}
              AND r.state <> 'complete'
          )`,
          sql`(${conversationMessages.state} = 'incomplete' AND ${conversationMessages.runId} IS NULL AND EXISTS (
            SELECT 1 FROM ${conversationBodyInputs} bi
            WHERE bi.id = "conversation_messages"."id"
              AND bi.session_id = "conversation_messages"."session_id"
              AND bi.purpose = 'answer'
              AND bi.committed_message_id IS NULL
          ))`,
        ),
      )
    : undefined

  const sequenceCursorFilter =
    anchorCompletionPredicate &&
    (input.afterSequence === undefined || input.afterSequence < anchorMaxSequence)
      ? or(gt(conversationMessages.sequence, anchorMaxSequence), anchorCompletionPredicate)
      : gt(conversationMessages.sequence, effectiveAfterSequence)

  const countRow = database
    .select({ count: sql<number>`COUNT(*)` })
    .from(conversationMessages)
    .where(and(nonEmptyVisibleFilter, sequenceCursorFilter))
    .get()
  const newMessageCount = countRow?.count ?? 0

  // Scan visible rows including empty streaming placeholders so empty in-flight rows still anchor
  // the unsettled cursor boundary without emitting blank messages. Outer columns inside correlated
  // EXISTS subqueries stay explicitly table-qualified so Drizzle's single-table SELECT dialect
  // never strips the prefix against inner columns of the same name.
  const rawMessages = database
    .select({
      id: conversationMessages.id,
      sequence: conversationMessages.sequence,
      role: conversationMessages.role,
      roleId: conversationMessages.roleId,
      roleSlug: conversationMessages.roleSlug,
      roleDisplayName: conversationMessages.roleDisplayName,
      state: conversationMessages.state,
      content: sql<string>`substr(${conversationMessages.content}, 1, ${SESSION_CONTROL_READ_MAX_BYTES})`,
      fullLength: sql<number>`length(${conversationMessages.content})`,
      createdAt: conversationMessages.createdAt,
      isUnsettled: sql<number>`CASE
        WHEN ${conversationMessages.state} = 'streaming' THEN 1
        WHEN ${conversationMessages.state} = 'incomplete' AND ${conversationMessages.runId} IS NOT NULL THEN EXISTS (
          SELECT 1 FROM ${agentRuns} r
          WHERE r.id = "conversation_messages"."run_id"
            AND r.status IN ('starting', 'running', 'recovering')
            AND r.control_disposition <> 'abandoned'
        )
        WHEN ${conversationMessages.state} = 'incomplete' AND ${conversationMessages.runId} IS NULL THEN EXISTS (
          SELECT 1 FROM ${conversationBodyInputs} bi
          WHERE bi.id = "conversation_messages"."id"
            AND bi.session_id = "conversation_messages"."session_id"
            AND bi.purpose = 'answer'
            AND bi.committed_message_id IS NULL
        )
        ELSE 0
      END`,
      isEmptyStreaming: sql<number>`CASE
        WHEN ${conversationMessages.state} = 'streaming' AND trim(${conversationMessages.content}) = '' THEN 1
        ELSE 0
      END`,
    })
    .from(conversationMessages)
    .where(and(visibleFilter, sequenceCursorFilter))
    .orderBy(asc(conversationMessages.sequence))
    .limit(limit + 8)
    .all()

  const latestPlan =
    input.includePlan === false ? null : readLatestPlanExcerpt(database, header.sessionId)

  const sessionMeta: ReadParentSessionToolResult['session'] = {
    sessionId: header.sessionId,
    projectId: header.projectId,
    projectName: header.projectName.slice(0, 200),
    title: header.title.slice(0, 240),
    status: header.status,
    leadAgentId: header.leadAgentId,
    hasActiveRun: Boolean(header.hasActiveRun),
    createdAt: header.createdAt,
    updatedAt: header.updatedAt,
    archivedAt: null,
  }

  // Reserve 24 bytes of integer width headroom so final `nextAfterSequence` never pushes past 64 KiB.
  const baseEnvelopeBytes =
    Buffer.byteLength(
      JSON.stringify({
        ok: true,
        untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE,
        session: sessionMeta,
        anchorMaxSequence,
        effectiveAfterSequence,
        latestVisibleSequence,
        nextAfterSequence: effectiveAfterSequence,
        newMessageCount,
        latestPlan,
        messages: [],
        truncated: false,
      }),
      'utf8',
    ) + 24

  let truncated = Boolean(latestPlan?.truncated)
  let remainingBytes = Math.max(0, SESSION_CONTROL_READ_MAX_BYTES - baseEnvelopeBytes)
  const messages: ReadParentSessionMessageExcerpt[] = []
  let scannedCount = 0

  for (const row of rawMessages) {
    if (row.isEmptyStreaming !== 0) {
      scannedCount += 1
      continue
    }
    if (messages.length >= limit) {
      truncated = true
      break
    }
    const authorLabel = formatMessageAuthorLabel(row)
    const emptyShell: ReadParentSessionMessageExcerpt = {
      messageId: row.id,
      sequence: row.sequence,
      role: row.role,
      authorLabel,
      content: '',
      createdAt: row.createdAt,
      truncated: true,
      state: row.state,
    }
    const shellOverhead =
      Buffer.byteLength(JSON.stringify(emptyShell), 'utf8') + (messages.length > 0 ? 1 : 0)
    if (remainingBytes < shellOverhead + 16) {
      truncated = true
      break
    }
    const preClipped = row.fullLength > row.content.length
    const rawBudget = Math.max(16, remainingBytes - shellOverhead)
    const visible =
      row.role === 'assistant'
        ? projectAssistantDisplayText(row.content, { phase: 'preview' })
        : row.content
    let contentSlice = truncateUtf8Safely(visible, rawBudget)
    // Defer a second+ message intact to the next page when it would only be clipped due to
    // remaining page budget rather than exceeding a single-page excerpt cap.
    if (messages.length > 0 && contentSlice.truncated && !preClipped) {
      truncated = true
      break
    }
    const entry: {
      -readonly [K in keyof ReadParentSessionMessageExcerpt]: ReadParentSessionMessageExcerpt[K]
    } = {
      messageId: row.id,
      sequence: row.sequence,
      role: row.role,
      authorLabel,
      content: contentSlice.text,
      createdAt: row.createdAt,
      truncated: preClipped || contentSlice.truncated,
      state: row.state,
    }
    let encodedEntryBytes =
      Buffer.byteLength(JSON.stringify(entry), 'utf8') + (messages.length > 0 ? 1 : 0)
    if (messages.length > 0 && encodedEntryBytes > remainingBytes && !preClipped) {
      truncated = true
      break
    }
    while (encodedEntryBytes > remainingBytes && contentSlice.text.length > 0) {
      const nextBudget = Math.floor((Buffer.byteLength(contentSlice.text, 'utf8') * 3) / 4)
      contentSlice = truncateUtf8Safely(visible, nextBudget)
      entry.content = contentSlice.text
      entry.truncated = true
      encodedEntryBytes =
        Buffer.byteLength(JSON.stringify(entry), 'utf8') + (messages.length > 0 ? 1 : 0)
    }
    if (encodedEntryBytes > remainingBytes) {
      truncated = true
      break
    }
    if (entry.truncated) truncated = true
    messages.push(entry)
    remainingBytes -= encodedEntryBytes
    scannedCount += 1
  }

  // Advance cursor strictly across the contiguous settled prefix of scanned rows using each row's
  // own run / background-report sealing lifecycle (never session-wide hasActiveRun), and cap
  // strictly before any undelivered candidate deferred by limit or byte budget.
  let nextAfterSequence = effectiveAfterSequence
  let hitUnsettled = false
  for (let index = 0; index < scannedCount; index += 1) {
    const row = rawMessages[index]!
    if (row.isUnsettled !== 0) {
      hitUnsettled = true
      if (row.sequence <= nextAfterSequence) {
        nextAfterSequence = Math.max(-1, row.sequence - 1)
      }
      break
    }
    if (row.sequence > nextAfterSequence) {
      nextAfterSequence = row.sequence
    }
  }
  if (!hitUnsettled && scannedCount < rawMessages.length) {
    const firstDeferred = rawMessages[scannedCount]!
    if (firstDeferred.sequence <= nextAfterSequence) {
      nextAfterSequence = Math.max(-1, firstDeferred.sequence - 1)
    }
  }

  return {
    ok: true,
    untrustedDataNotice: SESSION_CONTROL_UNTRUSTED_EXCERPT_NOTICE,
    session: sessionMeta,
    anchorMaxSequence,
    effectiveAfterSequence,
    latestVisibleSequence,
    nextAfterSequence,
    newMessageCount,
    latestPlan,
    messages,
    truncated,
  }
}

/**
 * Returns bounded, redacted recent failed/interrupted `agent_runs` summaries for `read_pact_logs`.
 */
export function querySanitizedRunFailures(
  database: PactDrizzleDatabase,
  input: Pick<ReadPactLogsToolInput, 'sessionId' | 'runId' | 'agentId' | 'since'>,
  maxItems = SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS,
): { readonly failures: SanitizedRunFailureSummary[]; readonly truncated: boolean } {
  const limit = Math.max(1, Math.min(maxItems, SESSION_CONTROL_RUN_FAILURES_MAX_ITEMS))
  const conditions = [inArray(agentRuns.status, ['failed', 'interrupted'])]
  if (input.sessionId) conditions.push(eq(agentRuns.sessionId, input.sessionId))
  if (input.runId) conditions.push(eq(agentRuns.id, input.runId))
  if (input.agentId) conditions.push(eq(agentRuns.agentId, input.agentId))
  if (input.since) conditions.push(gte(agentRuns.updatedAt, input.since))

  const rows = database
    .select({
      runId: agentRuns.id,
      sessionId: agentRuns.sessionId,
      agentId: agentRuns.agentId,
      roleId: agentRuns.roleId,
      status: agentRuns.status,
      failureKind: agentRuns.failureKind,
      failureMessage: agentRuns.failureMessage,
      createdAt: agentRuns.createdAt,
      updatedAt: agentRuns.updatedAt,
    })
    .from(agentRuns)
    .where(and(...conditions))
    .orderBy(desc(agentRuns.updatedAt), desc(agentRuns.id))
    .limit(limit + 1)
    .all()

  const truncated = rows.length > limit
  const failures: SanitizedRunFailureSummary[] = rows.slice(0, limit).map((row) => ({
    runId: row.runId,
    sessionId: row.sessionId,
    agentId: row.agentId,
    roleId: row.roleId.slice(0, 120),
    status: row.status === 'interrupted' ? 'interrupted' : 'failed',
    failureKind: row.failureKind ?? null,
    failureSummary: sanitizeFailureSummary(row.failureMessage, row.failureKind),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }))

  return { failures, truncated }
}

export interface RecordSessionControlActionInput {
  readonly id: string
  readonly sourceSessionId: string
  readonly sourceRunId: string | null
  readonly sourceMessageId?: string | null | undefined
  readonly nativeCallId: string
  readonly kind: SessionControlActionKind
  readonly status: SessionControlActionStatus
  readonly targetProjectId: string
  readonly targetSessionId: string | null
  readonly targetSessionTitle: string
  readonly crossProject: boolean
  readonly summary: SessionControlActionSummaryPayload
  readonly hopDepth: number
  readonly deliveredMessageId?: string | null | undefined
  readonly replyToCaller?: boolean | undefined
  readonly createdAt?: string | undefined
}

function hydrateSessionControlActionRows(
  database: PactDrizzleDatabase,
  rows: ReadonlyArray<typeof sessionControlActions.$inferSelect>,
): SessionControlActionSummary[] {
  if (rows.length === 0) return []
  const projectIds = [...new Set(rows.map((r) => r.targetProjectId))]
  const sessionIds = [
    ...new Set(rows.flatMap((r) => (r.targetSessionId ? [r.targetSessionId] : []))),
  ]
  const projectNames = new Map<string, string>()
  if (projectIds.length > 0) {
    for (const row of database
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, projectIds))
      .all()) {
      projectNames.set(row.id, row.name.slice(0, 200))
    }
  }
  const liveSessions = new Map<string, { title: string }>()
  if (sessionIds.length > 0) {
    for (const row of database
      .select({ id: sessions.id, title: sessions.title, titleSource: sessions.titleSource })
      .from(sessions)
      .where(inArray(sessions.id, sessionIds))
      .all()) {
      const projected = projectSessionTitle(row.title, row.titleSource, 'session')
      liveSessions.set(row.id, { title: projected.title.slice(0, 240) })
    }
  }
  const liveTargetStates = hydrateLinkedTargetStates(
    database,
    rows
      .filter((r) => r.kind !== 'organize_session' && r.targetSessionId !== null)
      .map((r) => r.targetSessionId!),
  )
  const results: SessionControlActionSummary[] = []
  for (const row of rows) {
    let summary: SessionControlActionSummaryPayload = {}
    try {
      const parsed = sessionControlActionSummaryPayloadSchema.safeParse(JSON.parse(row.summaryJson))
      if (parsed.success) summary = parsed.data
    } catch {
      /* Ignore malformed summary payloads defensively. */
    }
    const liveTarget = row.targetSessionId ? liveSessions.get(row.targetSessionId) : undefined
    const targetDeleted = row.targetSessionId !== null && liveTarget === undefined
    const liveState =
      !targetDeleted && row.kind !== 'organize_session' && row.targetSessionId
        ? liveTargetStates.get(row.targetSessionId)
        : undefined
    results.push({
      id: row.id,
      sourceSessionId: row.sourceSessionId,
      sourceRunId: row.sourceRunId,
      sourceMessageId: row.sourceMessageId,
      kind: row.kind,
      status: row.status,
      targetProjectId: row.targetProjectId,
      targetProjectName: projectNames.get(row.targetProjectId) ?? 'Project',
      targetSessionId: row.targetSessionId,
      targetSessionTitle: liveTarget?.title ?? row.targetSessionTitle.slice(0, 240),
      ...(targetDeleted ? { targetDeleted: true } : {}),
      crossProject: row.crossProject,
      summary,
      hopDepth: row.hopDepth,
      deliveredMessageId: row.deliveredMessageId,
      ...(row.replyToCaller ? { replyToCaller: true } : {}),
      ...(row.replyDeliveredAt !== null ? { replyDeliveredAt: row.replyDeliveredAt } : {}),
      ...(liveState ? { liveTarget: liveState } : {}),
      createdAt: row.createdAt,
    })
  }
  return results
}

function encodeBoundedActionSummary(summary: SessionControlActionSummaryPayload): string {
  const validated = sessionControlActionSummaryPayloadSchema.parse(summary)
  let serialized = JSON.stringify(validated)
  if (Buffer.byteLength(serialized, 'utf8') <= SESSION_CONTROL_ACTION_SUMMARY_MAX_BYTES) {
    return serialized
  }
  const trimmed: SessionControlActionSummaryPayload = {
    ...validated,
    ...(validated.messageFull
      ? { messageFull: truncateUtf8Safely(validated.messageFull, 4_000).text }
      : {}),
  }
  serialized = JSON.stringify(trimmed)
  if (Buffer.byteLength(serialized, 'utf8') <= SESSION_CONTROL_ACTION_SUMMARY_MAX_BYTES) {
    return serialized
  }
  const minimal: SessionControlActionSummaryPayload = {
    ...(validated.messagePreview ? { messagePreview: validated.messagePreview.slice(0, 200) } : {}),
    ...(validated.worktreeAttached !== undefined
      ? { worktreeAttached: validated.worktreeAttached }
      : {}),
    ...(validated.changes ? { changes: validated.changes } : {}),
    ...(validated.pinned !== undefined ? { pinned: validated.pinned } : {}),
    ...(validated.groupId !== undefined ? { groupId: validated.groupId } : {}),
    ...(validated.groupName !== undefined ? { groupName: validated.groupName } : {}),
    ...(validated.pausedReason ? { pausedReason: validated.pausedReason.slice(0, 200) } : {}),
  }
  return JSON.stringify(minimal)
}

export function findActiveRunIdForSession(
  database: PactDrizzleDatabase,
  sessionId: string,
): string | undefined {
  const row = database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, sessionId),
        inArray(agentRuns.status, ['starting', 'running', 'recovering']),
        sql`${agentRuns.controlDisposition} <> 'abandoned'`,
      ),
    )
    .orderBy(desc(agentRuns.createdAt), sql`agent_runs.rowid DESC`)
    .limit(1)
    .get()
  return row?.id
}

export function findSessionControlActionByCall(
  database: PactDrizzleDatabase,
  sourceRunId: string,
  nativeCallId: string,
): SessionControlActionSummary | undefined {
  const canonicalCallId = canonicalizeSessionControlCallId(nativeCallId)
  const row = database
    .select()
    .from(sessionControlActions)
    .where(
      and(
        eq(sessionControlActions.sourceRunId, sourceRunId),
        eq(sessionControlActions.nativeCallId, canonicalCallId),
      ),
    )
    .get()
  if (!row) return undefined
  return hydrateSessionControlActionRows(database, [row])[0]
}

function statusForDeliveryStatus(
  deliveryStatus: SessionControlActionSummaryPayload['deliveryStatus'] | undefined,
  fallback: SessionControlActionStatus,
): SessionControlActionStatus {
  if (fallback === 'failed') return fallback
  if (deliveryStatus === 'queued_paused') return 'queued_paused'
  if (
    deliveryStatus === 'steered' ||
    deliveryStatus === 'queued' ||
    deliveryStatus === 'coalesced'
  ) {
    return 'completed'
  }
  return fallback
}

export function recordSessionControlAction(
  database: PactDrizzleDatabase,
  input: RecordSessionControlActionInput,
): SessionControlActionSummary {
  const createdAt = input.createdAt ?? new Date().toISOString()
  const summaryJson = encodeBoundedActionSummary(input.summary)
  const canonicalCallId = canonicalizeSessionControlCallId(input.nativeCallId)
  const effectiveStatus = statusForDeliveryStatus(input.summary.deliveryStatus, input.status)
  database
    .insert(sessionControlActions)
    .values({
      id: input.id,
      sourceSessionId: input.sourceSessionId,
      sourceRunId: input.sourceRunId,
      sourceMessageId: input.sourceMessageId ?? null,
      nativeCallId: canonicalCallId,
      kind: input.kind,
      status: effectiveStatus,
      targetProjectId: input.targetProjectId,
      targetSessionId: input.targetSessionId,
      targetSessionTitle: input.targetSessionTitle.slice(0, 240),
      crossProject: input.crossProject,
      summaryJson,
      hopDepth: Math.max(0, Math.min(2, Math.trunc(input.hopDepth))),
      deliveredMessageId: input.deliveredMessageId ?? null,
      replyToCaller: Boolean(input.replyToCaller),
      createdAt,
    })
    .run()
  const inserted = database
    .select()
    .from(sessionControlActions)
    .where(eq(sessionControlActions.id, input.id))
    .get()!
  return hydrateSessionControlActionRows(database, [inserted])[0]!
}

export function updateSessionControlActionSummary(
  database: PactDrizzleDatabase,
  actionId: string,
  update: (action: SessionControlActionSummary) => SessionControlActionSummaryPayload | undefined,
): SessionControlActionSummary | undefined {
  const row = database
    .select()
    .from(sessionControlActions)
    .where(eq(sessionControlActions.id, actionId))
    .get()
  if (!row) return undefined
  const action = hydrateSessionControlActionRows(database, [row])[0]!
  const summary = update(action)
  if (!summary) return undefined
  const updated = database
    .update(sessionControlActions)
    .set({ summaryJson: encodeBoundedActionSummary(summary) })
    .where(eq(sessionControlActions.id, actionId))
    .returning()
    .get()
  return updated ? hydrateSessionControlActionRows(database, [updated])[0] : undefined
}

export function updateSessionControlActionDeliveryStatus(
  database: PactDrizzleDatabase,
  actionId: string,
  deliveryStatus: NonNullable<SessionControlActionSummaryPayload['deliveryStatus']>,
): SessionControlActionSummary | undefined {
  const row = database
    .select()
    .from(sessionControlActions)
    .where(eq(sessionControlActions.id, actionId))
    .get()
  if (!row) return undefined
  let summary: SessionControlActionSummaryPayload = {}
  try {
    const parsed = sessionControlActionSummaryPayloadSchema.safeParse(JSON.parse(row.summaryJson))
    if (parsed.success) summary = parsed.data
  } catch {
    /* Ignore malformed summary payloads defensively. */
  }
  const updatedJson = encodeBoundedActionSummary({ ...summary, deliveryStatus })
  const nextStatus = statusForDeliveryStatus(deliveryStatus, row.status)
  database
    .update(sessionControlActions)
    .set({ summaryJson: updatedJson, status: nextStatus })
    .where(eq(sessionControlActions.id, actionId))
    .run()
  const refreshed = database
    .select()
    .from(sessionControlActions)
    .where(eq(sessionControlActions.id, actionId))
    .get()
  return refreshed ? hydrateSessionControlActionRows(database, [refreshed])[0] : undefined
}

export function deleteSessionControlAction(database: PactDrizzleDatabase, actionId: string): void {
  database.delete(sessionControlActions).where(eq(sessionControlActions.id, actionId)).run()
}

export function countSessionControlActionsForRun(
  database: PactDrizzleDatabase,
  sourceRunId: string,
  kind: SessionControlActionKind,
): number {
  const row = database
    .select({ value: sql<number>`count(*)` })
    .from(sessionControlActions)
    .where(
      and(
        eq(sessionControlActions.sourceRunId, sourceRunId),
        eq(sessionControlActions.kind, kind),
        sql`${sessionControlActions.status} <> 'failed'`,
      ),
    )
    .get()
  return row?.value ?? 0
}

export function countRecentCrossSessionSends(
  database: PactDrizzleDatabase,
  sourceSessionId: string,
  targetSessionId: string,
  sinceIso: string,
): number {
  const row = database
    .select({ value: sql<number>`count(*)` })
    .from(sessionControlActions)
    .where(
      and(
        eq(sessionControlActions.sourceSessionId, sourceSessionId),
        eq(sessionControlActions.targetSessionId, targetSessionId),
        eq(sessionControlActions.kind, 'send_session_message'),
        sql`${sessionControlActions.status} <> 'failed'`,
        gte(sessionControlActions.createdAt, sinceIso),
      ),
    )
    .get()
  return row?.value ?? 0
}

function queryRunTriggerOriginCrossSessions(
  database: PactDrizzleDatabase,
  sourceRunId: string,
): string[] {
  const trigger = database
    .select({ sessionId: agentRuns.sessionId, userMessageId: agentRuns.userMessageId })
    .from(agentRuns)
    .where(eq(agentRuns.id, sourceRunId))
    .get()
  if (!trigger) return []
  // Include all runs sharing this logical root user message so delegation auto-resumes inherit
  // the origin metadata of any cross-session Steer delivered to earlier runs in the same task.
  const relatedRunsSubquery = database
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.sessionId, trigger.sessionId),
        eq(agentRuns.userMessageId, trigger.userMessageId),
      ),
    )
  return database
    .select({ originCrossSessionJson: conversationMessages.originCrossSessionJson })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.sessionId, trigger.sessionId),
        eq(conversationMessages.role, 'user'),
        or(
          eq(conversationMessages.id, trigger.userMessageId),
          eq(conversationMessages.runId, sourceRunId),
          inArray(conversationMessages.runId, relatedRunsSubquery),
        ),
      ),
    )
    .all()
    .flatMap((row) => (row.originCrossSessionJson ? [row.originCrossSessionJson] : []))
}

/** Continuations sharing a user message inherit its trusted admission receipt. */
export function readRunRemoteRestricted(database: PactDrizzleDatabase, runId: string): boolean {
  const row = database
    .select({
      restricted: sql<number>`json_extract(${agentEventJournal.payload}, '$.remoteRestricted')`,
    })
    .from(agentRuns)
    .innerJoin(
      conversationMessages,
      and(
        eq(conversationMessages.id, agentRuns.userMessageId),
        eq(conversationMessages.sessionId, agentRuns.sessionId),
      ),
    )
    .innerJoin(
      agentEventJournal,
      and(
        eq(agentEventJournal.runId, conversationMessages.runId),
        eq(agentEventJournal.eventType, 'user.message'),
        eq(agentEventJournal.sessionId, agentRuns.sessionId),
      ),
    )
    .where(eq(agentRuns.id, runId))
    .limit(1)
    .get()
  // Missing origin evidence must not grant access to host-global skills.
  return !row || row.restricted === 1
}

export function readRunTriggerOriginHopDepth(
  database: PactDrizzleDatabase,
  sourceRunId: string,
): number {
  let maxHopDepth = 0
  for (const raw of queryRunTriggerOriginCrossSessions(database, sourceRunId)) {
    try {
      const parsed = originCrossSessionSchema.safeParse(JSON.parse(raw))
      if (parsed.success && parsed.data.hopDepth > maxHopDepth) {
        maxHopDepth = parsed.data.hopDepth
      }
    } catch {
      // Ignore malformed historical origin payload.
    }
  }
  return maxHopDepth
}

export function readRunTriggerOriginReadOnly(
  database: PactDrizzleDatabase,
  sourceRunId: string,
): boolean {
  for (const raw of queryRunTriggerOriginCrossSessions(database, sourceRunId)) {
    try {
      const parsed = originCrossSessionSchema.safeParse(JSON.parse(raw))
      if (parsed.success && parsed.data.sourceReadOnly === true) {
        return true
      }
    } catch {
      // Ignore malformed historical origin payload.
    }
  }
  return false
}

export function listSessionControlActionsForRuns(
  database: PactDrizzleDatabase,
  sourceSessionId: string,
  runIds?: readonly string[],
  limit = SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS,
  messageIds: readonly string[] = [],
): SessionControlActionSummary[] {
  const uniqueRunIds = runIds && [...new Set(runIds)].filter(Boolean)
  const maxItems = Math.max(1, Math.min(limit, SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS))
  const rows = database
    .select()
    .from(sessionControlActions)
    .where(
      and(
        eq(sessionControlActions.sourceSessionId, sourceSessionId),
        uniqueRunIds &&
          or(
            inArray(sessionControlActions.sourceRunId, uniqueRunIds),
            and(
              inArray(sessionControlActions.kind, ['enter_worktree', 'exit_worktree']),
              or(
                inArray(sessionControlActions.sourceMessageId, messageIds),
                and(
                  isNull(sessionControlActions.sourceRunId),
                  isNull(sessionControlActions.sourceMessageId),
                ),
              ),
            ),
          ),
      ),
    )
    .orderBy(desc(sessionControlActions.createdAt), desc(sessionControlActions.id))
    .limit(maxItems)
    .all()
  return hydrateSessionControlActionRows(database, rows.toReversed())
}

export function listSessionControlActionsTargetingChild(
  database: PactDrizzleDatabase,
  sourceSessionId: string,
  targetSessionId: string,
  limit = 8,
): SessionControlActionSummary[] {
  const rows = database
    .select()
    .from(sessionControlActions)
    .where(
      and(
        eq(sessionControlActions.sourceSessionId, sourceSessionId),
        eq(sessionControlActions.targetSessionId, targetSessionId),
      ),
    )
    .orderBy(desc(sessionControlActions.createdAt), desc(sessionControlActions.id))
    .limit(Math.max(1, Math.min(limit, 8)))
    .all()
  return hydrateSessionControlActionRows(database, rows.toReversed())
}

export function liveOriginCrossSessionSources(
  database: PactDrizzleDatabase,
  rows: ReadonlyArray<{ originCrossSessionJson?: string | null }>,
): Map<string, { readonly title: string }> {
  const ids = new Set<string>()
  for (const row of rows) {
    if (!row.originCrossSessionJson) continue
    try {
      const parsed = originCrossSessionSchema.safeParse(JSON.parse(row.originCrossSessionJson))
      if (parsed.success) ids.add(parsed.data.sourceSessionId)
    } catch {
      /* Ignore malformed metadata rows. */
    }
  }
  const sources = new Map<string, { readonly title: string }>()
  if (ids.size === 0) return sources
  const uniqueIds = [...ids]
  for (let start = 0; start < uniqueIds.length; start += 200) {
    const chunk = uniqueIds.slice(start, start + 200)
    const fetched = database
      .select({
        id: sessions.id,
        title: sessions.title,
        titleSource: sessions.titleSource,
      })
      .from(sessions)
      .where(inArray(sessions.id, chunk))
      .all()
    for (const entry of fetched) {
      const projected = projectSessionTitle(entry.title, entry.titleSource, 'session')
      sources.set(entry.id, { title: projected.title.slice(0, 240) })
    }
  }
  return sources
}

export function attachFittedSessionControlActions(
  database: PactDrizzleDatabase,
  sessionId: string,
  page: Extract<ConversationPage, { scope: 'messages' }>,
  fitsPage: (candidate: ConversationPage) => boolean,
): void {
  const pageRunIds = [
    ...new Set([
      ...page.runs.map((r) => r.id),
      ...page.messages.flatMap((m) => (m.message.runId ? [m.message.runId] : [])),
    ]),
  ]
  const actions = listSessionControlActionsForRuns(
    database,
    sessionId,
    pageRunIds,
    SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS,
    page.messages.map(({ message }) => message.id),
  )
  if (actions.length === 0) return
  const fitted: SessionControlActionSummary[] = []
  for (const action of actions) {
    fitted.push(action)
    page.sessionControlActions = fitted
    if (fitsPage(page)) continue
    if (action.summary.messageFull !== undefined) {
      const { messageFull: _full, ...compactSummary } = action.summary
      fitted[fitted.length - 1] = { ...action, summary: compactSummary }
      if (fitsPage(page)) continue
    }
    fitted.pop()
    break
  }
  if (fitted.length === 0) {
    delete page.sessionControlActions
  } else {
    page.sessionControlActions = fitted
  }
}

export function parseStoredLeadHandoffProposal(
  rawJson: string | null | undefined,
): LeadHandoffProposal | undefined {
  if (!rawJson) return undefined
  try {
    const parsedJson: unknown = JSON.parse(rawJson)
    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      return undefined
    }
    const candidate = { ...parsedJson }
    Reflect.deleteProperty(candidate, 'nativeCallId')
    const parsed = leadHandoffProposalSchema.safeParse(candidate)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function supersedePendingLeadHandoffProposalsTx(
  tx: Pick<PactDrizzleDatabase, 'update'>,
  sessionId?: string | readonly string[],
): string[] {
  const now = new Date().toISOString()
  const scope =
    sessionId === undefined
      ? eq(agentRuns.leadHandoffState, 'pending')
      : typeof sessionId === 'string'
        ? and(eq(agentRuns.sessionId, sessionId), eq(agentRuns.leadHandoffState, 'pending'))
        : sessionId.length > 0
          ? and(
              inArray(agentRuns.sessionId, [...sessionId]),
              eq(agentRuns.leadHandoffState, 'pending'),
            )
          : undefined
  if (!scope) return []
  const updated = tx
    .update(agentRuns)
    .set({ leadHandoffState: 'superseded', updatedAt: now })
    .where(scope)
    .returning({ id: agentRuns.id })
    .all()
  return updated.map((row) => row.id)
}

export function handOffLeadHandoffProposalTx(
  tx: Pick<PactDrizzleDatabase, 'update'>,
  sessionId: string,
  runId: string,
): string[] {
  const now = new Date().toISOString()
  const handedOff = tx
    .update(agentRuns)
    .set({ leadHandoffState: 'handed_off', updatedAt: now })
    .where(
      and(
        eq(agentRuns.id, runId),
        eq(agentRuns.sessionId, sessionId),
        eq(agentRuns.leadHandoffState, 'pending'),
      ),
    )
    .returning({ id: agentRuns.id })
    .all()
    .map((row) => row.id)
  if (handedOff.length !== 1) {
    throw new RunOperationConflictError('This Lead handoff proposal is no longer pending.')
  }
  const superseded = supersedePendingLeadHandoffProposalsTx(tx, sessionId)
  return [...new Set([...handedOff, ...superseded])]
}

export type SaveLeadHandoffProposalResult =
  | {
      readonly ok: true
      readonly proposalId: string
      readonly deduplicated: boolean
      readonly supersededRunIds: readonly string[]
    }
  | {
      readonly ok: false
      readonly code: 'unauthorized_caller' | 'invalid_arguments' | 'rate_limited' | 'not_found'
      readonly message: string
    }

export function saveLeadHandoffProposal(
  database: PactDrizzleDatabase,
  input: {
    readonly sessionId: string
    readonly runId: string
    readonly nativeCallId: string
    readonly proposal: LeadHandoffProposal
  },
): SaveLeadHandoffProposalResult {
  const validated = leadHandoffProposalSchema.safeParse(input.proposal)
  if (!validated.success) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: validated.error.issues[0]?.message ?? 'Invalid Lead handoff proposal.',
    }
  }
  const storedPayload = JSON.stringify({
    ...validated.data,
    nativeCallId: input.nativeCallId.slice(0, 256),
  })
  if (Buffer.byteLength(storedPayload, 'utf8') > LEAD_HANDOFF_PROPOSAL_MAX_BYTES) {
    return {
      ok: false,
      code: 'invalid_arguments',
      message: `Lead handoff proposal exceeds ${LEAD_HANDOFF_PROPOSAL_MAX_BYTES} bytes.`,
    }
  }
  return database.transaction((tx) => {
    const run = tx
      .select({
        id: agentRuns.id,
        sessionId: agentRuns.sessionId,
        roleId: agentRuns.roleId,
        delegationId: agentRuns.delegationId,
        leadHandoffProposalJson: agentRuns.leadHandoffProposalJson,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
      .get()
    if (!run) {
      return { ok: false, code: 'not_found', message: 'Target agent run was not found.' }
    }
    if (run.roleId === LEAD_ROLE_ID || run.delegationId !== null) {
      return {
        ok: false,
        code: 'unauthorized_caller',
        message: 'propose_lead_session_action is restricted to user-direct non-Lead roles.',
      }
    }
    if (run.leadHandoffProposalJson) {
      const normalizedCallId = input.nativeCallId.slice(0, 256)
      try {
        const existingJson: unknown = JSON.parse(run.leadHandoffProposalJson)
        if (
          existingJson &&
          typeof existingJson === 'object' &&
          Reflect.get(existingJson, 'nativeCallId') === normalizedCallId &&
          typeof Reflect.get(existingJson, 'id') === 'string'
        ) {
          const sameArgs =
            Reflect.get(existingJson, 'actionKind') === validated.data.actionKind &&
            Reflect.get(existingJson, 'targetLabel') === validated.data.targetLabel &&
            Reflect.get(existingJson, 'draftInstruction') === validated.data.draftInstruction &&
            (Reflect.get(existingJson, 'targetSessionId') ?? undefined) ===
              validated.data.targetSessionId &&
            (Reflect.get(existingJson, 'targetProjectId') ?? undefined) ===
              validated.data.targetProjectId
          if (!sameArgs) {
            return {
              ok: false,
              code: 'invalid_arguments',
              message: 'Conflicting arguments for repeated propose_lead_session_action call.',
            }
          }
          return {
            ok: true,
            proposalId: String(Reflect.get(existingJson, 'id')),
            deduplicated: true,
            supersededRunIds: [],
          }
        }
      } catch {
        /* Fall through to single-slot rejection. */
      }
      return {
        ok: false,
        code: 'rate_limited',
        message: 'Only one Lead handoff proposal is allowed per turn.',
      }
    }
    const supersededRunIds = supersedePendingLeadHandoffProposalsTx(tx, input.sessionId)
    const now = new Date().toISOString()
    tx.update(agentRuns)
      .set({
        leadHandoffProposalJson: storedPayload,
        leadHandoffState: 'pending',
        updatedAt: now,
      })
      .where(eq(agentRuns.id, input.runId))
      .run()
    return {
      ok: true,
      proposalId: validated.data.id,
      deduplicated: false,
      supersededRunIds,
    }
  })
}

export function resolveLeadHandoffProposalRow(
  database: PactDrizzleDatabase,
  input: ResolveLeadHandoffProposalInput,
): { readonly updated: boolean } {
  if (input.state !== 'dismissed') {
    throw new RunOperationConflictError('Only pending proposal dismissal is supported here.')
  }
  return database.transaction((tx) => {
    const run = tx
      .select({
        id: agentRuns.id,
        leadHandoffState: agentRuns.leadHandoffState,
      })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.sessionId, input.sessionId)))
      .get()
    if (!run || !run.leadHandoffState) {
      return { updated: false }
    }
    if (run.leadHandoffState !== 'pending') {
      return { updated: false }
    }
    tx.update(agentRuns)
      .set({ leadHandoffState: input.state, updatedAt: new Date().toISOString() })
      .where(and(eq(agentRuns.id, input.runId), eq(agentRuns.leadHandoffState, 'pending')))
      .run()
    return { updated: true }
  })
}
