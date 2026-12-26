import { and, asc, desc, eq, gt, sql } from 'drizzle-orm'

import {
  collaborationTaskSchema,
  CONVERSATION_MENTION_SEARCH_WIRE_BUDGET_BYTES,
  conversationAttachmentSnapshotSchema,
  conversationAttachmentSnapshotsSchema,
  conversationMentionSearchResultSchema,
  LEAD_ROLE_ID,
  MAX_CONVERSATION_ATTACHMENT_EXCERPT_BYTES,
  MAX_CONVERSATION_ATTACHMENT_MESSAGES,
  MAX_CONVERSATION_ATTACHMENT_MESSAGES_BYTES,
  MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES,
  MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES,
  MAX_CONVERSATION_MENTION_GROUP_RESULTS,
  MAX_CONVERSATION_MENTION_TOTAL_RESULTS,
  projectAssistantDisplayText,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  type ConversationAttachmentMessageExcerpt,
  type ConversationAttachmentPlanExcerpt,
  type ConversationAttachmentSnapshot,
  type ConversationMentionHit,
  type ConversationMentionPreviewResult,
  type ConversationMentionSearchInput,
  type ConversationMentionSearchResult,
  type RuntimeAgentId,
  type SessionTitleSource,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { historyAllowed } from './live-predicates.js'
import {
  collaborationTasks,
  conversationBodyParts,
  projects,
  sessions,
  sessionSettingsRevisions,
} from './schema/index.js'
import { normalizeSingleLine, sliceCharsSafe } from './search-index-mutations.js'
import {
  buildFts5MatchExpression,
  buildSearchSnippet,
  isShortTrigramQuery,
  tokenizeSearchQuery,
} from './search-repository.js'
import { projectSessionTitle } from './session-projection.js'

const TITLE_SCAN_CURRENT_LIMIT = 200
const TITLE_SCAN_OTHER_LIMIT = 300
const FTS_GROUP_CANDIDATE_LIMIT = 80
const SHORT_DOC_SCAN_CURRENT_LIMIT = 1_200
const SHORT_DOC_SCAN_OTHER_LIMIT = 1_600
const SNAPSHOT_MESSAGE_SQL_CHARS = 8_192

interface SessionCandidateRow {
  sessionId: string
  projectId: string
  projectName: string
  title: string
  titleSource: SessionTitleSource
  leadAgentId: RuntimeAgentId
  updatedAt: string
  messageCount: number
}

interface SearchDocCandidateRow extends SessionCandidateRow {
  entityKind: string
  docTitle: string
  docSubtitle: string
  bodyText: string
  isAssistantMessage: number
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

function findFirstMatchRange(
  haystack: string,
  lowerTokens: readonly string[],
): { start: number; length: number } | undefined {
  const lower = haystack.toLowerCase()
  let bestStart = -1
  let bestLength = 0
  for (const token of lowerTokens) {
    if (!token) continue
    const idx = lower.indexOf(token)
    if (idx !== -1 && (bestStart === -1 || idx < bestStart)) {
      bestStart = idx
      bestLength = token.length
    }
  }
  if (bestStart < 0 || bestStart + bestLength > haystack.length) return undefined
  return { start: bestStart, length: bestLength }
}

function textMatchesAllTokens(text: string, lowerTokens: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return lowerTokens.every((token) => lower.includes(token))
}

function projectMentionHit(
  row: SessionCandidateRow,
  activeProjectId: string,
  lowerTokens: readonly string[],
  snippetSource?: { readonly bodyText: string },
): ConversationMentionHit {
  const projected = projectSessionTitle(
    normalizeSingleLine(row.title) || row.title,
    row.titleSource,
    'session',
  )
  const title = sliceCharsSafe(projected.title, WORKSPACE_SEARCH_MAX_TITLE_CHARS) || 'New session'
  const projectName =
    sliceCharsSafe(
      normalizeSingleLine(row.projectName) || row.projectName,
      WORKSPACE_SEARCH_MAX_TITLE_CHARS,
    ) || 'Project'
  const titleMatch =
    lowerTokens.length > 0 && !projected.titlePlaceholderKind
      ? findFirstMatchRange(title, lowerTokens)
      : undefined
  const snippetData =
    snippetSource && snippetSource.bodyText.trim().length > 0
      ? buildSearchSnippet(snippetSource.bodyText, title, lowerTokens)
      : undefined
  const includeSnippet = Boolean(snippetData && snippetData.snippet.trim().length > 0)

  return {
    sessionId: row.sessionId,
    projectId: row.projectId,
    projectName,
    isCurrentProject: row.projectId === activeProjectId,
    title,
    ...(projected.titlePlaceholderKind
      ? { titlePlaceholderKind: projected.titlePlaceholderKind }
      : {}),
    leadAgentId: row.leadAgentId,
    messageCount: Math.max(0, Math.trunc(row.messageCount)),
    updatedAt: row.updatedAt,
    ...(includeSnippet && snippetData
      ? {
          snippet: snippetData.snippet,
          ...(snippetData.matchStart !== undefined && snippetData.matchLength !== undefined
            ? { matchStart: snippetData.matchStart, matchLength: snippetData.matchLength }
            : {}),
        }
      : {}),
    ...(titleMatch
      ? { titleMatchStart: titleMatch.start, titleMatchLength: titleMatch.length }
      : {}),
  }
}

function hasVisibleHistoryExpr() {
  return sql`EXISTS (
    SELECT 1 FROM conversation_messages m
    WHERE m.session_id = s.id
      AND m.is_visible = 1
      AND m.state IN ('complete', 'incomplete')
      AND ${historyAllowed(sql`m`)}
    LIMIT 1
  )`
}

function visibleHistoryCountExpr() {
  return sql<number>`(
    SELECT count(*) FROM conversation_messages m
    WHERE m.session_id = s.id
      AND m.is_visible = 1
      AND m.state IN ('complete', 'incomplete')
      AND ${historyAllowed(sql`m`)}
  )`
}

function queryRecentSessionsByScope(
  database: PactDrizzleDatabase,
  projectId: string,
  activeSessionId: string,
  scope: 'current' | 'other',
  limit: number,
): SessionCandidateRow[] {
  const indexClause =
    scope === 'current'
      ? sql`sessions s INDEXED BY sessions_project_live_root_updated_idx`
      : sql`sessions s INDEXED BY sessions_live_root_updated_idx`
  const projectClause =
    scope === 'current' ? sql`s.project_id = ${projectId}` : sql`s.project_id <> ${projectId}`
  return database.all<SessionCandidateRow>(sql`
    SELECT
      s.id AS sessionId,
      s.project_id AS projectId,
      p.name AS projectName,
      s.title AS title,
      s.title_source AS titleSource,
      r.lead_agent_id AS leadAgentId,
      s.updated_at AS updatedAt,
      ${visibleHistoryCountExpr()} AS messageCount
    FROM ${indexClause}
    INNER JOIN projects p ON p.id = s.project_id
    INNER JOIN session_settings_revisions r
      ON r.session_id = s.id AND r.revision = s.settings_revision
    WHERE ${projectClause}
      AND s.parent_session_id IS NULL
      AND s.archived_at IS NULL
      AND s.status <> 'archived'
      AND p.archived_at IS NULL
      AND s.id <> ${activeSessionId}
      AND s.next_message_sequence > 0
      AND ${hasVisibleHistoryExpr()}
    ORDER BY s.updated_at DESC, s.id DESC
    LIMIT ${limit}
  `)
}

function queryFtsCandidatesByScope(
  database: PactDrizzleDatabase,
  ftsMatch: string,
  projectId: string,
  activeSessionId: string,
  scope: 'current' | 'other',
  limit: number,
): SearchDocCandidateRow[] {
  const projectClause =
    scope === 'current' ? sql`d.project_id = ${projectId}` : sql`d.project_id <> ${projectId}`
  return database.all<SearchDocCandidateRow>(sql`
    SELECT
      s.id AS sessionId,
      s.project_id AS projectId,
      p.name AS projectName,
      s.title AS title,
      s.title_source AS titleSource,
      r.lead_agent_id AS leadAgentId,
      s.updated_at AS updatedAt,
      ${visibleHistoryCountExpr()} AS messageCount,
      d.entity_kind AS entityKind,
      d.title AS docTitle,
      d.subtitle AS docSubtitle,
      d.body_text AS bodyText,
      CASE WHEN d.entity_kind = 'message' AND cm.role = 'assistant' THEN 1 ELSE 0 END AS isAssistantMessage
    FROM search_fts
    INNER JOIN search_documents d ON d.doc_id = search_fts.rowid
    INNER JOIN sessions s ON s.id = d.session_id
    INNER JOIN projects p ON p.id = s.project_id
    INNER JOIN session_settings_revisions r
      ON r.session_id = s.id AND r.revision = s.settings_revision
    LEFT JOIN conversation_messages cm
      ON d.entity_kind = 'message' AND cm.id = d.entity_id
    WHERE search_fts MATCH ${ftsMatch}
      AND ${projectClause}
      AND d.is_archived = 0
      AND d.entity_kind IN ('session', 'message', 'plan', 'review_finding', 'comment')
      AND (
        d.entity_kind <> 'message'
        OR (
          cm.id IS NOT NULL
          AND cm.is_visible = 1
          AND cm.state IN ('complete', 'incomplete')
          AND ${historyAllowed(sql`cm`)}
        )
      )
      AND s.parent_session_id IS NULL
      AND s.archived_at IS NULL
      AND s.status <> 'archived'
      AND p.archived_at IS NULL
      AND s.id <> ${activeSessionId}
      AND s.next_message_sequence > 0
      AND ${hasVisibleHistoryExpr()}
    ORDER BY bm25(search_fts) ASC, s.updated_at DESC, d.doc_id DESC
    LIMIT ${limit}
  `)
}

function queryShortDocCandidatesByScope(
  database: PactDrizzleDatabase,
  projectId: string,
  activeSessionId: string,
  scope: 'current' | 'other',
  lowerToken0: string,
  scanLimit: number,
  candidateLimit: number,
): SearchDocCandidateRow[] {
  const recentSubquery =
    scope === 'current'
      ? sql`(
          SELECT
            doc_id,
            entity_kind,
            entity_id,
            project_id,
            session_id,
            title,
            subtitle,
            body_text,
            updated_at
          FROM search_documents INDEXED BY search_documents_project_archived_updated_idx
          WHERE project_id = ${projectId}
            AND is_archived = 0
          ORDER BY updated_at DESC, doc_id DESC
          LIMIT ${scanLimit}
        )`
      : sql`(
          SELECT
            doc_id,
            entity_kind,
            entity_id,
            project_id,
            session_id,
            title,
            subtitle,
            body_text,
            updated_at
          FROM search_documents INDEXED BY search_documents_archived_updated_idx
          WHERE is_archived = 0
          ORDER BY updated_at DESC, doc_id DESC
          LIMIT ${scanLimit}
        )`
  const projectClause =
    scope === 'current' ? sql`d.project_id = ${projectId}` : sql`d.project_id <> ${projectId}`
  return database.all<SearchDocCandidateRow>(sql`
    SELECT
      s.id AS sessionId,
      s.project_id AS projectId,
      p.name AS projectName,
      s.title AS title,
      s.title_source AS titleSource,
      r.lead_agent_id AS leadAgentId,
      s.updated_at AS updatedAt,
      ${visibleHistoryCountExpr()} AS messageCount,
      d.entity_kind AS entityKind,
      d.title AS docTitle,
      d.subtitle AS docSubtitle,
      d.body_text AS bodyText,
      CASE WHEN d.entity_kind = 'message' AND cm.role = 'assistant' THEN 1 ELSE 0 END AS isAssistantMessage
    FROM ${recentSubquery} d
    INNER JOIN sessions s ON s.id = d.session_id
    INNER JOIN projects p ON p.id = s.project_id
    INNER JOIN session_settings_revisions r
      ON r.session_id = s.id AND r.revision = s.settings_revision
    LEFT JOIN conversation_messages cm
      ON d.entity_kind = 'message' AND cm.id = d.entity_id
    WHERE ${projectClause}
      AND d.entity_kind IN ('session', 'message', 'plan', 'review_finding', 'comment')
      AND (
        d.entity_kind <> 'message'
        OR (
          cm.id IS NOT NULL
          AND cm.is_visible = 1
          AND cm.state IN ('complete', 'incomplete')
          AND ${historyAllowed(sql`cm`)}
        )
      )
      AND (
        instr(lower(d.title), ${lowerToken0}) > 0
        OR instr(lower(d.subtitle), ${lowerToken0}) > 0
        OR instr(lower(d.body_text), ${lowerToken0}) > 0
      )
      AND s.parent_session_id IS NULL
      AND s.archived_at IS NULL
      AND s.status <> 'archived'
      AND p.archived_at IS NULL
      AND s.id <> ${activeSessionId}
      AND s.next_message_sequence > 0
      AND ${hasVisibleHistoryExpr()}
    ORDER BY d.updated_at DESC, d.doc_id DESC
    LIMIT ${candidateLimit}
  `)
}

function collectMatchedScopeHits(
  database: PactDrizzleDatabase,
  projectId: string,
  activeSessionId: string,
  scope: 'current' | 'other',
  tokens: readonly string[],
  lowerTokens: readonly string[],
  groupCap: number,
): { hits: ConversationMentionHit[]; truncated: boolean } {
  const hitsBySession = new Map<string, ConversationMentionHit>()
  let truncated = false

  // 1) Bounded title / project-name scan over recent live root sessions.
  const titleScanLimit = scope === 'current' ? TITLE_SCAN_CURRENT_LIMIT : TITLE_SCAN_OTHER_LIMIT
  const recentRows = queryRecentSessionsByScope(
    database,
    projectId,
    activeSessionId,
    scope,
    titleScanLimit,
  )
  for (const row of recentRows) {
    const searchable = `${row.title}\n${row.projectName}`
    if (!textMatchesAllTokens(searchable, lowerTokens)) continue
    if (hitsBySession.size >= groupCap) {
      truncated = true
      break
    }
    hitsBySession.set(row.sessionId, projectMentionHit(row, projectId, lowerTokens))
  }

  // 2) Content matches via FTS5 (tokens >= 3 codepoints) or bounded search_documents scan (< 3 codepoints).
  if (hitsBySession.size < groupCap) {
    const docRows = !isShortTrigramQuery(tokens)
      ? queryFtsCandidatesByScope(
          database,
          buildFts5MatchExpression(tokens),
          projectId,
          activeSessionId,
          scope,
          FTS_GROUP_CANDIDATE_LIMIT,
        )
      : queryShortDocCandidatesByScope(
          database,
          projectId,
          activeSessionId,
          scope,
          lowerTokens[0] ?? '',
          scope === 'current' ? SHORT_DOC_SCAN_CURRENT_LIMIT : SHORT_DOC_SCAN_OTHER_LIMIT,
          FTS_GROUP_CANDIDATE_LIMIT,
        )

    for (const row of docRows) {
      if (hitsBySession.has(row.sessionId)) continue
      const visibleBody = row.isAssistantMessage
        ? projectAssistantDisplayText(row.bodyText, { phase: 'preview' })
        : row.bodyText
      const combined = `${row.title}\n${row.projectName}\n${row.docTitle}\n${row.docSubtitle}\n${visibleBody}`
      if (!textMatchesAllTokens(combined, lowerTokens)) continue
      if (hitsBySession.size >= groupCap) {
        truncated = true
        break
      }
      hitsBySession.set(
        row.sessionId,
        projectMentionHit(row, projectId, lowerTokens, {
          bodyText: visibleBody,
        }),
      )
    }
  }

  return { hits: [...hitsBySession.values()], truncated }
}

function fitSearchResultToWireBudget(
  query: string,
  currentHits: readonly ConversationMentionHit[],
  otherHits: readonly ConversationMentionHit[],
  initialTruncated: boolean,
  totalLimit: number,
): ConversationMentionSearchResult {
  const keptCurrent: ConversationMentionHit[] = []
  const keptOther: ConversationMentionHit[] = []
  let truncated = initialTruncated

  // Prioritize current project hits first, then other projects, strictly respecting totalLimit and 24 KiB budget.
  const emptyShell: ConversationMentionSearchResult = {
    query,
    currentProjectHits: [],
    otherProjectHits: [],
    truncated: false,
  }
  let usedBytes = Buffer.byteLength(JSON.stringify(emptyShell), 'utf8') + 16

  const tryPush = (target: ConversationMentionHit[], hit: ConversationMentionHit): boolean => {
    if (keptCurrent.length + keptOther.length >= totalLimit) {
      truncated = true
      return false
    }
    const itemBytes = Buffer.byteLength(JSON.stringify(hit), 'utf8') + (target.length > 0 ? 1 : 0)
    if (usedBytes + itemBytes > CONVERSATION_MENTION_SEARCH_WIRE_BUDGET_BYTES) {
      truncated = true
      return false
    }
    target.push(hit)
    usedBytes += itemBytes
    return true
  }

  for (const hit of currentHits) {
    if (!tryPush(keptCurrent, hit)) break
  }
  for (const hit of otherHits) {
    if (!tryPush(keptOther, hit)) break
  }

  return conversationMentionSearchResultSchema.parse({
    query,
    currentProjectHits: keptCurrent,
    otherProjectHits: keptOther,
    truncated,
  })
}

/**
 * Searches live root Sessions across projects for the Composer `@ -> Conversations` subview.
 * Strictly bounded across 3 fixed SQL paths: empty query, FTS5 trigram (`>= 3` codepoints),
 * and short-token (`< 3` codepoints) index scans.
 */
export function searchConversationMentions(
  database: PactDrizzleDatabase,
  input: ConversationMentionSearchInput,
): ConversationMentionSearchResult {
  const totalLimit = Math.min(
    MAX_CONVERSATION_MENTION_TOTAL_RESULTS,
    Math.max(1, input.limit ?? MAX_CONVERSATION_MENTION_TOTAL_RESULTS),
  )
  const groupCap = Math.min(MAX_CONVERSATION_MENTION_GROUP_RESULTS, totalLimit)
  const tokens = tokenizeSearchQuery(input.query)

  if (tokens.length === 0) {
    const currentRows = queryRecentSessionsByScope(
      database,
      input.projectId,
      input.activeSessionId,
      'current',
      groupCap + 1,
    )
    const otherRows = queryRecentSessionsByScope(
      database,
      input.projectId,
      input.activeSessionId,
      'other',
      groupCap + 1,
    )
    const truncated = currentRows.length > groupCap || otherRows.length > groupCap
    const currentHits = currentRows
      .slice(0, groupCap)
      .map((row) => projectMentionHit(row, input.projectId, []))
    const otherHits = otherRows
      .slice(0, groupCap)
      .map((row) => projectMentionHit(row, input.projectId, []))
    return fitSearchResultToWireBudget(input.query, currentHits, otherHits, truncated, totalLimit)
  }

  const lowerTokens = tokens.map((token) => token.toLowerCase())
  const current = collectMatchedScopeHits(
    database,
    input.projectId,
    input.activeSessionId,
    'current',
    tokens,
    lowerTokens,
    groupCap,
  )
  const other = collectMatchedScopeHits(
    database,
    input.projectId,
    input.activeSessionId,
    'other',
    tokens,
    lowerTokens,
    groupCap,
  )
  return fitSearchResultToWireBudget(
    input.query,
    current.hits,
    other.hits,
    current.truncated || other.truncated,
    totalLimit,
  )
}

function readBoundedPlanExcerpt(
  database: PactDrizzleDatabase,
  sessionId: string,
): ConversationAttachmentPlanExcerpt | undefined {
  const row = database
    .select({ stateJson: collaborationTasks.stateJson })
    .from(collaborationTasks)
    .where(eq(collaborationTasks.sessionId, sessionId))
    .orderBy(desc(collaborationTasks.active), desc(collaborationTasks.updatedAt))
    .limit(1)
    .get()
  if (!row) return undefined
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(row.stateJson)
  } catch {
    return undefined
  }
  const parsedTask = collaborationTaskSchema.safeParse(parsedJson)
  if (!parsedTask.success) return undefined
  const task = parsedTask.data
  const planDocId = task.planReference?.document.id
  if (!planDocId) return undefined

  let collected = ''
  let collectedBytes = 0
  let truncated = false
  let lastOffset = -1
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
      const remaining = MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES - collectedBytes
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
        collectedBytes = MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES
        truncated = true
        exhausted = true
        break
      }
    }
    if (exhausted) break
  }

  if (!collected.trim()) return undefined
  const sliced = truncateUtf8Safely(collected, MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES)
  return {
    version: Math.max(1, task.planVersion ?? 1),
    stage: task.stage.slice(0, 64),
    excerpt: sliced.text,
    truncated: truncated || sliced.truncated,
  }
}

function formatSnapshotAuthorLabel(row: {
  readonly role: 'user' | 'assistant' | 'system'
  readonly roleId: string | null
  readonly roleSlug: string | null
  readonly roleDisplayName: string | null
}): string {
  if (row.role === 'user') return 'user'
  if (row.role === 'system') return 'system'
  if (!row.roleId || row.roleId === LEAD_ROLE_ID) return 'lead'
  if (row.roleSlug) return `@${row.roleSlug}`.slice(0, 64)
  if (row.roleDisplayName) return row.roleDisplayName.slice(0, 64)
  return 'assistant'
}

/**
 * Builds an authoritative depth-1 bounded snapshot of a live root Session for preview or send.
 * Strictly omits `permissionMode`, `directoryPath`, `worktree.canonicalPath`, and never
 * recursively reads the target session's `conversation_attachments_json` or `terminal_attachments_json`.
 */
export function buildConversationAttachmentSnapshot(
  database: PactDrizzleDatabase,
  input: {
    readonly activeProjectId: string
    readonly activeSessionId: string
    readonly targetSessionId: string
  },
): ConversationMentionPreviewResult {
  if (input.targetSessionId === input.activeSessionId) {
    return { status: 'unavailable', reason: 'self_reference' }
  }

  const header = database
    .select({
      sessionId: sessions.id,
      projectId: sessions.projectId,
      projectName: projects.name,
      projectArchivedAt: projects.archivedAt,
      title: sessions.title,
      titleSource: sessions.titleSource,
      status: sessions.status,
      archivedAt: sessions.archivedAt,
      parentSessionId: sessions.parentSessionId,
      updatedAt: sessions.updatedAt,
      leadAgentId: sessionSettingsRevisions.leadAgentId,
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
    .where(eq(sessions.id, input.targetSessionId))
    .get()

  if (!header) return { status: 'unavailable', reason: 'not_found' }
  if (header.parentSessionId !== null) return { status: 'unavailable', reason: 'side_chat' }
  if (
    header.archivedAt !== null ||
    header.status === 'archived' ||
    header.projectArchivedAt !== null
  ) {
    return { status: 'unavailable', reason: 'archived' }
  }

  const countRow = database.get<{ total: number }>(sql`
    SELECT count(*) AS total
    FROM conversation_messages m
    WHERE m.session_id = ${header.sessionId}
      AND m.is_visible = 1
      AND m.state IN ('complete', 'incomplete')
      AND ${historyAllowed(sql`m`)}
  `)
  const totalMessageCount = countRow?.total ?? 0
  if (totalMessageCount <= 0) {
    return { status: 'unavailable', reason: 'empty' }
  }

  const plan = readBoundedPlanExcerpt(database, header.sessionId)
  const planBytes = plan ? Buffer.byteLength(plan.excerpt, 'utf8') : 0

  const newestRows = database.all<{
    sequence: number
    role: 'user' | 'assistant' | 'system'
    roleId: string | null
    roleSlug: string | null
    roleDisplayName: string | null
    content: string
    preClipped: number
  }>(sql`
    SELECT
      m.sequence AS sequence,
      m.role AS role,
      m.role_id AS roleId,
      m.role_slug AS roleSlug,
      m.role_display_name AS roleDisplayName,
      substr(m.content, 1, ${SNAPSHOT_MESSAGE_SQL_CHARS}) AS content,
      CASE WHEN length(m.content) > ${SNAPSHOT_MESSAGE_SQL_CHARS} THEN 1 ELSE 0 END AS preClipped
    FROM conversation_messages m INDEXED BY conversation_messages_session_visible_sequence_idx
    WHERE m.session_id = ${header.sessionId}
      AND m.is_visible = 1
      AND m.state IN ('complete', 'incomplete')
      AND ${historyAllowed(sql`m`)}
    ORDER BY m.sequence DESC
    LIMIT ${MAX_CONVERSATION_ATTACHMENT_MESSAGES}
  `)

  let remainingMessageBytes = Math.min(
    MAX_CONVERSATION_ATTACHMENT_MESSAGES_BYTES,
    Math.max(0, MAX_CONVERSATION_ATTACHMENT_EXCERPT_BYTES - planBytes),
  )
  const selectedNewest: ConversationAttachmentMessageExcerpt[] = []
  let anyTruncated = Boolean(plan?.truncated) || totalMessageCount > newestRows.length

  for (const row of newestRows) {
    if (remainingMessageBytes <= 16) {
      anyTruncated = true
      break
    }
    const rawVisible =
      row.role === 'assistant'
        ? projectAssistantDisplayText(row.content, { phase: 'preview' })
        : row.content
    const normalized = rawVisible.trim()
    if (!normalized) continue
    const preClipped = row.preClipped === 1
    const sliced = truncateUtf8Safely(normalized, remainingMessageBytes)
    const contentBytes = Buffer.byteLength(sliced.text, 'utf8')
    if (contentBytes === 0) {
      anyTruncated = true
      break
    }
    const msgTruncated = preClipped || sliced.truncated
    if (msgTruncated) anyTruncated = true
    selectedNewest.push({
      sequence: row.sequence,
      role: row.role,
      authorLabel: formatSnapshotAuthorLabel(row),
      content: sliced.text,
      truncated: msgTruncated,
    })
    remainingMessageBytes -= contentBytes
  }

  const messages = selectedNewest.toReversed()
  const omittedMessageCount = Math.max(0, totalMessageCount - messages.length)
  if (omittedMessageCount > 0) anyTruncated = true

  const projectedTitle = projectSessionTitle(
    normalizeSingleLine(header.title) || header.title,
    header.titleSource,
    'session',
  )
  const title =
    sliceCharsSafe(projectedTitle.title, WORKSPACE_SEARCH_MAX_TITLE_CHARS) || 'New session'
  const projectName =
    sliceCharsSafe(
      normalizeSingleLine(header.projectName) || header.projectName,
      WORKSPACE_SEARCH_MAX_TITLE_CHARS,
    ) || 'Project'

  const snapshot = conversationAttachmentSnapshotSchema.parse({
    sessionId: header.sessionId,
    projectId: header.projectId,
    projectName,
    isCurrentProject: header.projectId === input.activeProjectId,
    title,
    ...(projectedTitle.titlePlaceholderKind
      ? { titlePlaceholderKind: projectedTitle.titlePlaceholderKind }
      : {}),
    leadAgentId: header.leadAgentId,
    updatedAt: header.updatedAt,
    messageCount: totalMessageCount,
    includedMessageCount: messages.length,
    omittedMessageCount,
    ...(plan ? { plan } : {}),
    messages,
    truncated: anyTruncated,
    capturedAt: new Date().toISOString(),
  })

  return { status: 'available', snapshot }
}

/**
 * Deterministically trims a list of 1..3 conversation snapshots so their serialized JSON
 * strictly fits within `MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES` (24 KiB) even under heavy
 * JSON escaping (e.g., quotes/backslashes/newlines).
 */
export function fitConversationSnapshotsJsonBudget(
  snapshots: readonly ConversationAttachmentSnapshot[],
): ConversationAttachmentSnapshot[] {
  const cloned = snapshots.map((snap) => ({
    ...snap,
    ...(snap.plan ? { plan: { ...snap.plan } } : {}),
    messages: snap.messages.map((msg) => ({ ...msg })),
  }))

  let guard = 0
  while (
    Buffer.byteLength(JSON.stringify(cloned), 'utf8') > MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES &&
    guard++ < 128
  ) {
    // Pick the snapshot with the largest serialized size and drop its oldest message or halve its largest text field.
    let targetIdx = 0
    let maxBytes = -1
    for (let i = 0; i < cloned.length; i += 1) {
      const size = Buffer.byteLength(JSON.stringify(cloned[i]), 'utf8')
      if (size > maxBytes) {
        maxBytes = size
        targetIdx = i
      }
    }
    const target = cloned[targetIdx]!
    if (target.messages.length > 1) {
      target.messages.shift()
      target.includedMessageCount = target.messages.length
      target.omittedMessageCount = Math.max(0, target.messageCount - target.messages.length)
      target.truncated = true
      continue
    }
    const singleMsg = target.messages[0]
    if (singleMsg && Buffer.byteLength(singleMsg.content, 'utf8') > 128) {
      const nextBudget = Math.max(64, Math.floor(Buffer.byteLength(singleMsg.content, 'utf8') / 2))
      const sliced = truncateUtf8Safely(singleMsg.content, nextBudget)
      singleMsg.content = sliced.text
      singleMsg.truncated = true
      target.truncated = true
      continue
    }
    if (target.plan && Buffer.byteLength(target.plan.excerpt, 'utf8') > 128) {
      const nextBudget = Math.max(
        64,
        Math.floor(Buffer.byteLength(target.plan.excerpt, 'utf8') / 2),
      )
      const sliced = truncateUtf8Safely(target.plan.excerpt, nextBudget)
      target.plan.excerpt = sliced.text
      target.plan.truncated = true
      target.truncated = true
      continue
    }
    if (target.messages.length === 1) {
      target.messages.pop()
      target.includedMessageCount = 0
      target.omittedMessageCount = target.messageCount
      target.truncated = true
      continue
    }
    if (target.plan) {
      delete target.plan
      target.truncated = true
      continue
    }
    break
  }

  return conversationAttachmentSnapshotsSchema.parse(cloned)
}
