import { and, asc, eq, inArray, gt, isNotNull, sql } from 'drizzle-orm'

import {
  projectAssistantDisplayText,
  SESSION_WORKTREE_BRANCH_LIMIT,
  WORKSPACE_SEARCH_MAX_RESULTS,
  WORKSPACE_SEARCH_MAX_SNIPPET_CHARS,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
  type SessionTitleSource,
  type WorkspaceSearchDbEntityKind,
  type WorkspaceSearchHit,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { isSilentClarification } from './live-predicates.js'
import {
  anchoredComments,
  conversationMessages,
  searchBackfillState,
  sessions,
  sessionWorktrees,
  workflowReviewFindings,
  workflowTurns,
} from './schema/index.js'
import {
  normalizeSingleLine,
  sliceCharsSafe,
  syncCommentSearchDocTx,
  syncMessageSearchDocTx,
  syncPlanSearchDocTx,
  syncReviewFindingsSearchDocTx,
  syncSessionSearchDocTx,
  syncWorktreeSearchDocTx,
} from './search-index-mutations.js'
import { projectSessionTitle } from './session-projection.js'

export const SEARCH_BACKFILL_SOURCES = [
  'session',
  'worktree',
  'plan',
  'review_finding',
  'comment',
  'message',
  'assistant_display',
] as const

export type SearchBackfillSourceKind = (typeof SEARCH_BACKFILL_SOURCES)[number]

export const SEARCH_BACKFILL_DEFAULT_MAX_ROWS = 50
export const SEARCH_BACKFILL_DEFAULT_MAX_BYTES = 256 * 1024

const SHORT_QUERY_ENTITY_SCAN_LIMIT = 500
const SHORT_QUERY_RECENT_SCAN_LIMIT = 2_000
const SHORT_QUERY_CANDIDATE_CAP = 80

interface RawSearchRow {
  docId: number
  entityKind: WorkspaceSearchDbEntityKind
  entityId: string
  projectId: string
  sessionId: string | null
  parentSessionId: string | null
  messageId: string | null
  messageSequence: number | null
  runId: string | null
  filePath: string | null
  lineNumber: number | null
  title: string
  subtitle: string
  bodyText: string
  assistant?: number
  updatedAt: string
  liveSessionTitle: string | null
  liveSessionTitleSource: SessionTitleSource | null
  liveSessionArchived: 0 | 1
  liveSessionParentId: string | null
}

export interface SearchDbQueryInput {
  projectId: string
  includeArchived?: boolean | undefined
  query: string
  limit?: number | undefined
}

export interface SearchDbQueryResult {
  hits: WorkspaceSearchHit[]
  truncated: boolean
}

export interface SearchBackfillBatchResult {
  done: boolean
  sourceKind: SearchBackfillSourceKind | null
  rowsProcessed: number
  bytesProcessed: number
}

/** Splits user query into non-empty whitespace-delimited tokens. */
export function tokenizeSearchQuery(query: string): string[] {
  return query
    .replaceAll('\0', '')
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0)
}

/** Returns true if any token is shorter than 3 Unicode code points (trigram minimum). */
export function isShortTrigramQuery(tokens: readonly string[]): boolean {
  return tokens.some((token) => Array.from(token).length < 3)
}

/**
 * Escapes user query tokens into safe double-quoted FTS5 phrase tokens so punctuation and
 * boolean keywords (`AND`/`OR`/`NOT`/`*`/`-`) are always matched as literal text.
 */
export function buildFts5MatchExpression(tokens: readonly string[]): string {
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ')
}

function findFirstMatchIndex(
  haystack: string,
  lowerTokens: readonly string[],
): { index: number; length: number } | null {
  const lower = haystack.toLowerCase()
  let bestIndex = -1
  let bestLength = 0
  for (const token of lowerTokens) {
    if (!token) continue
    const idx = lower.indexOf(token)
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx
      bestLength = token.length
    }
  }
  return bestIndex >= 0 ? { index: bestIndex, length: bestLength } : null
}

/**
 * Builds a bounded plain-text snippet (`<= 240` chars) with optional surrogate-safe UTF-16
 * highlight range (`matchStart`, `matchLength`). Never emits HTML.
 */
export function buildSearchSnippet(
  bodyText: string,
  fallbackTitle: string,
  lowerTokens: readonly string[],
): {
  snippet: string
  matchStart?: number | undefined
  matchLength?: number | undefined
} {
  const source = bodyText
    .replace(/[\r\n\t\0]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  const text = source || fallbackTitle
  if (!text) return { snippet: '' }

  const match = findFirstMatchIndex(text, lowerTokens)
  const maxChars = WORKSPACE_SEARCH_MAX_SNIPPET_CHARS
  if (text.length <= maxChars) {
    if (!match || match.index + match.length > text.length) {
      return { snippet: text }
    }
    return {
      snippet: text,
      matchStart: match.index,
      matchLength: match.length,
    }
  }

  const leadContext = 64
  let windowStart = match ? Math.max(0, match.index - leadContext) : 0
  if (windowStart > 0) {
    const code = text.charCodeAt(windowStart)
    if (code >= 0xdc00 && code <= 0xdfff) windowStart += 1
  }
  const hasPrefix = windowStart > 0
  const prefix = hasPrefix ? '…' : ''
  const available = maxChars - prefix.length
  const remaining = text.length - windowStart
  const hasSuffix = remaining > available
  const contentBudget = hasSuffix ? available - 1 : available
  const slice = sliceCharsSafe(text.slice(windowStart), contentBudget)
  const snippet = `${prefix}${slice}${hasSuffix ? '…' : ''}`

  if (!match) return { snippet }
  const relStart = match.index - windowStart
  if (relStart < 0 || relStart >= slice.length) return { snippet }
  const clampedLen = Math.min(match.length, slice.length - relStart)
  if (clampedLen <= 0) return { snippet }
  const matchStart = prefix.length + relStart
  if (matchStart + clampedLen > snippet.length) return { snippet }
  return { snippet, matchStart, matchLength: clampedLen }
}

/**
 * Trims hits so the serialized JSON representation stays strictly within `maxBytes`.
 */
export function trimHitsToWireBudget(
  hits: readonly WorkspaceSearchHit[],
  maxBytes: number = WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
  overheadBytes = 512,
): { hits: WorkspaceSearchHit[]; truncated: boolean } {
  const budget = Math.max(1024, maxBytes - overheadBytes)
  const kept: WorkspaceSearchHit[] = []
  let usedBytes = 2
  let truncated = false
  for (const hit of hits) {
    const serializedBytes =
      Buffer.byteLength(JSON.stringify(hit), 'utf8') + (kept.length > 0 ? 1 : 0)
    if (usedBytes + serializedBytes > budget) {
      truncated = true
      break
    }
    kept.push(hit)
    usedBytes += serializedBytes
  }
  return { hits: kept, truncated }
}

function projectRawRowToHit(row: RawSearchRow, lowerTokens: readonly string[]): WorkspaceSearchHit {
  const liveTitle = row.liveSessionTitle ? normalizeSingleLine(row.liveSessionTitle) : ''
  const liveTitleProjection =
    liveTitle && row.liveSessionTitleSource
      ? projectSessionTitle(
          liveTitle,
          row.liveSessionTitleSource,
          row.liveSessionParentId ? 'side_chat' : 'session',
        )
      : undefined
  const usesLiveSessionTitle =
    Boolean(liveTitle) && (row.entityKind === 'session' || row.entityKind === 'message')
  const title =
    row.entityKind === 'session' || row.entityKind === 'message'
      ? liveTitle || normalizeSingleLine(row.title) || 'Untitled session'
      : normalizeSingleLine(row.title) || liveTitle || 'Result'

  let subtitle: string | undefined
  if (row.entityKind === 'message') {
    subtitle = normalizeSingleLine(row.subtitle) || undefined
  } else if (
    row.entityKind === 'plan' ||
    row.entityKind === 'review_finding' ||
    row.entityKind === 'comment'
  ) {
    subtitle = liveTitle || normalizeSingleLine(row.subtitle) || undefined
  } else {
    subtitle = normalizeSingleLine(row.subtitle) || undefined
  }

  let worktreeBaseRef: string | undefined
  let worktreeOwnerTitle: string | undefined
  let worktreeOwnerPlaceholderKind =
    row.entityKind === 'worktree' ? liveTitleProjection?.titlePlaceholderKind : undefined
  if (row.entityKind === 'worktree' && subtitle && liveTitle) {
    const sepIndex = subtitle.indexOf(' · ')
    if (sepIndex > 0) {
      const candidateBaseRef = subtitle.slice(0, sepIndex).trim()
      if (candidateBaseRef && candidateBaseRef.length <= SESSION_WORKTREE_BRANCH_LIMIT) {
        worktreeBaseRef = candidateBaseRef
        worktreeOwnerTitle = sliceCharsSafe(liveTitle, WORKSPACE_SEARCH_MAX_TITLE_CHARS)
      }
    }
  }
  if (!worktreeOwnerTitle) {
    worktreeOwnerPlaceholderKind = undefined
  }

  const fallbackSnippetText = subtitle ? `${title} · ${subtitle}` : title
  const snippetData = buildSearchSnippet(row.bodyText, fallbackSnippetText, lowerTokens)

  return {
    id: `${row.entityKind}:${row.entityId}`,
    kind: row.entityKind,
    projectId: row.projectId,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.liveSessionArchived ? { archived: true as const } : {}),
    ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
    ...(row.messageId ? { messageId: row.messageId } : {}),
    ...(row.messageSequence !== null && row.messageSequence >= 0
      ? { messageSequence: row.messageSequence }
      : {}),
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.entityKind === 'worktree' ? { worktreeId: row.entityId } : {}),
    ...(row.filePath ? { filePath: row.filePath } : {}),
    ...(row.lineNumber !== null && row.lineNumber >= 1 ? { line: row.lineNumber } : {}),
    title: sliceCharsSafe(title, WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    ...(usesLiveSessionTitle && liveTitleProjection?.titlePlaceholderKind
      ? { titlePlaceholderKind: liveTitleProjection.titlePlaceholderKind }
      : {}),
    ...(subtitle ? { subtitle: sliceCharsSafe(subtitle, WORKSPACE_SEARCH_MAX_TITLE_CHARS) } : {}),
    ...(worktreeBaseRef ? { worktreeBaseRef } : {}),
    ...(worktreeOwnerTitle ? { worktreeOwnerTitle } : {}),
    ...(worktreeOwnerPlaceholderKind ? { worktreeOwnerPlaceholderKind } : {}),
    snippet: snippetData.snippet,
    ...(snippetData.matchStart !== undefined && snippetData.matchLength !== undefined
      ? { matchStart: snippetData.matchStart, matchLength: snippetData.matchLength }
      : {}),
    updatedAt: row.updatedAt,
  }
}

function rowMatchesAllTokens(row: RawSearchRow, lowerTokens: readonly string[]): boolean {
  const combined =
    `${row.title}\n${row.liveSessionTitle ?? ''}\n${row.subtitle}\n${row.bodyText}`.toLowerCase()
  return lowerTokens.every((token) => combined.includes(token))
}

export class SearchRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  /** O(1) check used by `SearchBackfillCoordinator` to know whether historical backfill remains. */
  hasPendingBackfill(): boolean {
    const row = this.database.get<{ pending: number }>(sql`
      SELECT 1 AS pending
      FROM search_backfill_state
      WHERE completed = 0
      UNION ALL SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM search_backfill_state WHERE source_kind = 'assistant_display'
      )
      LIMIT 1
    `)
    return Boolean(row)
  }

  /**
   * Executes an active project-scoped search using 3 fixed-parameter SQL templates
   * (zero dynamic SQL, zero `.iterate()`/`.bind()`, zero full-table scans):
   * - Tokens >= 3 Unicode codepoints: FTS5 trigram `MATCH` with safe literal quoting.
   * - Any token < 3 Unicode codepoints: bounded composite-index lookup across sessions, branches,
   *   and the most recent 2,000 indexed documents in the project.
   */
  search(input: SearchDbQueryInput): SearchDbQueryResult {
    const limit = Math.min(
      WORKSPACE_SEARCH_MAX_RESULTS,
      Math.max(1, input.limit ?? WORKSPACE_SEARCH_MAX_RESULTS),
    )
    const tokens = tokenizeSearchQuery(input.query)
    if (tokens.length === 0) {
      return { hits: [], truncated: false }
    }

    const lowerTokens = tokens.map((token) => token.toLowerCase())
    let rawRows: RawSearchRow[]
    let truncated = false

    if (!isShortTrigramQuery(tokens)) {
      const ftsMatch = buildFts5MatchExpression(tokens)
      const fetchLimit = limit + 1
      rawRows = this.queryFts(ftsMatch, input.projectId, fetchLimit, input.includeArchived === true)
      if (rawRows.length > limit) {
        truncated = true
        rawRows = rawRows.slice(0, limit)
      }
    } else {
      const shortResult = this.searchShortQuery(
        input.projectId,
        lowerTokens,
        limit,
        input.includeArchived === true,
      )
      rawRows = shortResult.rows
      truncated = shortResult.truncated
    }

    // Old indexed excerpts can still be returned while the repair cursor is advancing.
    const projected: WorkspaceSearchHit[] = []
    for (const row of rawRows) {
      if (row.assistant) {
        const body = projectAssistantDisplayText(row.bodyText, { phase: 'preview' })
        if (body !== row.bodyText) {
          row.bodyText = body
          if (!body.trim() || !rowMatchesAllTokens(row, lowerTokens)) continue
        }
      }
      projected.push(projectRawRowToHit(row, lowerTokens))
    }
    const budgeted = trimHitsToWireBudget(projected)
    return {
      hits: budgeted.hits,
      truncated: truncated || budgeted.truncated,
    }
  }

  private queryFts(
    ftsMatch: string,
    projectId: string,
    fetchLimit: number,
    includeArchived: boolean,
  ): RawSearchRow[] {
    return this.database.all<RawSearchRow>(sql`
      SELECT
        d.doc_id AS docId,
        d.entity_kind AS entityKind,
        d.entity_id AS entityId,
        d.project_id AS projectId,
        d.session_id AS sessionId,
        d.parent_session_id AS parentSessionId,
        d.message_id AS messageId,
        d.message_sequence AS messageSequence,
        d.run_id AS runId,
        d.file_path AS filePath,
        d.line_number AS lineNumber,
        d.title AS title,
        d.subtitle AS subtitle,
        d.body_text AS bodyText,
        m.role = 'assistant' AS assistant,
        d.updated_at AS updatedAt,
        s.title AS liveSessionTitle,
        s.title_source AS liveSessionTitleSource,
        s.parent_session_id AS liveSessionParentId,
        CASE WHEN s.archived_at IS NOT NULL OR s.status = 'archived'
          OR parent.archived_at IS NOT NULL OR parent.status = 'archived'
          THEN 1 ELSE 0 END AS liveSessionArchived
      FROM search_fts
      INNER JOIN search_documents d ON d.doc_id = search_fts.rowid
      LEFT JOIN sessions s ON s.id = d.session_id
      LEFT JOIN sessions parent ON parent.id = s.parent_session_id
      LEFT JOIN conversation_messages m ON d.entity_kind = 'message' AND m.id = d.entity_id
      WHERE search_fts MATCH ${ftsMatch}
        AND NOT ${isSilentClarification(sql`m`)}
        AND d.project_id = ${projectId}
        AND (${includeArchived ? 1 : 0} OR d.is_archived = 0)
      ORDER BY bm25(search_fts, 4.0, 2.0, 1.0) ASC, d.updated_at DESC, d.doc_id DESC
      LIMIT ${fetchLimit}
    `)
  }

  private queryShortByKind(
    projectId: string,
    entityKind: WorkspaceSearchDbEntityKind,
    lowerToken0: string,
    archived = false,
  ): RawSearchRow[] {
    return this.database.all<RawSearchRow>(sql`
      SELECT
        recent.doc_id AS docId,
        recent.entity_kind AS entityKind,
        recent.entity_id AS entityId,
        recent.project_id AS projectId,
        recent.session_id AS sessionId,
        recent.parent_session_id AS parentSessionId,
        recent.message_id AS messageId,
        recent.message_sequence AS messageSequence,
        recent.run_id AS runId,
        recent.file_path AS filePath,
        recent.line_number AS lineNumber,
        recent.title AS title,
        recent.subtitle AS subtitle,
        recent.body_text AS bodyText,
        recent.updated_at AS updatedAt,
        s.title AS liveSessionTitle,
        s.title_source AS liveSessionTitleSource,
        s.parent_session_id AS liveSessionParentId,
        CASE WHEN s.archived_at IS NOT NULL OR s.status = 'archived'
          OR parent.archived_at IS NOT NULL OR parent.status = 'archived'
          THEN 1 ELSE 0 END AS liveSessionArchived
      FROM (
        SELECT *
        FROM search_documents INDEXED BY search_documents_project_kind_archived_updated_idx
        WHERE project_id = ${projectId}
          AND entity_kind = ${entityKind}
          AND is_archived = ${archived ? 1 : 0}
        ORDER BY updated_at DESC, doc_id DESC
        LIMIT ${SHORT_QUERY_ENTITY_SCAN_LIMIT}
      ) recent
      LEFT JOIN sessions s ON s.id = recent.session_id
      LEFT JOIN sessions parent ON parent.id = s.parent_session_id
      WHERE instr(lower(recent.title), ${lowerToken0}) > 0
        OR instr(lower(recent.subtitle), ${lowerToken0}) > 0
        OR instr(lower(recent.body_text), ${lowerToken0}) > 0
      LIMIT ${SHORT_QUERY_CANDIDATE_CAP}
    `)
  }

  private queryShortRecent(
    projectId: string,
    lowerToken0: string,
    archived = false,
  ): RawSearchRow[] {
    return this.database.all<RawSearchRow>(sql`
      SELECT
        recent.doc_id AS docId,
        recent.entity_kind AS entityKind,
        recent.entity_id AS entityId,
        recent.project_id AS projectId,
        recent.session_id AS sessionId,
        recent.parent_session_id AS parentSessionId,
        recent.message_id AS messageId,
        recent.message_sequence AS messageSequence,
        recent.run_id AS runId,
        recent.file_path AS filePath,
        recent.line_number AS lineNumber,
        recent.title AS title,
        recent.subtitle AS subtitle,
        recent.body_text AS bodyText,
        m.role = 'assistant' AS assistant,
        recent.updated_at AS updatedAt,
        s.title AS liveSessionTitle,
        s.title_source AS liveSessionTitleSource,
        s.parent_session_id AS liveSessionParentId,
        CASE WHEN s.archived_at IS NOT NULL OR s.status = 'archived'
          OR parent.archived_at IS NOT NULL OR parent.status = 'archived'
          THEN 1 ELSE 0 END AS liveSessionArchived
      FROM (
        SELECT *
        FROM search_documents INDEXED BY search_documents_project_archived_updated_idx
        WHERE project_id = ${projectId}
          AND is_archived = ${archived ? 1 : 0}
        ORDER BY updated_at DESC, doc_id DESC
        LIMIT ${SHORT_QUERY_RECENT_SCAN_LIMIT}
      ) recent
      LEFT JOIN sessions s ON s.id = recent.session_id
      LEFT JOIN sessions parent ON parent.id = s.parent_session_id
      LEFT JOIN conversation_messages m ON recent.entity_kind = 'message' AND m.id = recent.entity_id
      WHERE NOT ${isSilentClarification(sql`m`)}
        AND (instr(lower(recent.title), ${lowerToken0}) > 0
        OR instr(lower(recent.subtitle), ${lowerToken0}) > 0
        OR instr(lower(recent.body_text), ${lowerToken0}) > 0)
      LIMIT ${SHORT_QUERY_CANDIDATE_CAP}
    `)
  }

  private searchShortQuery(
    projectId: string,
    lowerTokens: readonly string[],
    limit: number,
    includeArchived: boolean,
  ): { rows: RawSearchRow[]; truncated: boolean } {
    const lowerToken0 = lowerTokens[0] ?? ''
    const seen = new Set<number>()
    const merged: RawSearchRow[] = []

    const appendMatches = (rows: readonly RawSearchRow[]): void => {
      for (const row of rows) {
        if (seen.has(row.docId)) continue
        if (!rowMatchesAllTokens(row, lowerTokens)) continue
        seen.add(row.docId)
        merged.push(row)
      }
    }

    appendMatches(this.queryShortByKind(projectId, 'session', lowerToken0))
    appendMatches(this.queryShortByKind(projectId, 'worktree', lowerToken0))
    appendMatches(this.queryShortRecent(projectId, lowerToken0))

    if (includeArchived && merged.length <= limit) {
      appendMatches(this.queryShortByKind(projectId, 'session', lowerToken0, true))
      appendMatches(this.queryShortRecent(projectId, lowerToken0, true))
    }

    const truncated = merged.length > limit
    return {
      rows: truncated ? merged.slice(0, limit) : merged,
      truncated,
    }
  }

  /**
   * Advances crash-resumable background indexing by at most one short bounded transaction
   * (`<= maxRows` rows and `<= maxBytes` indexed UTF-8 text).
   */
  runBackfillBatch(options?: {
    maxRows?: number | undefined
    maxBytes?: number | undefined
  }): SearchBackfillBatchResult {
    const maxRows = Math.max(1, options?.maxRows ?? SEARCH_BACKFILL_DEFAULT_MAX_ROWS)
    const maxBytes = Math.max(4096, options?.maxBytes ?? SEARCH_BACKFILL_DEFAULT_MAX_BYTES)
    const now = new Date().toISOString()

    return this.database.transaction((tx) => {
      const states = tx
        .select({
          sourceKind: searchBackfillState.sourceKind,
          cursorKey: searchBackfillState.cursorKey,
          completed: searchBackfillState.completed,
        })
        .from(searchBackfillState)
        .where(inArray(searchBackfillState.sourceKind, [...SEARCH_BACKFILL_SOURCES]))
        .all()
      const stateByKind = new Map(states.map((row) => [row.sourceKind, row]))

      let targetSource: SearchBackfillSourceKind | null = null
      let cursorKey = ''
      for (const kind of SEARCH_BACKFILL_SOURCES) {
        const state = stateByKind.get(kind)
        if (!state || !state.completed) {
          targetSource = kind
          cursorKey = state?.cursorKey ?? ''
          break
        }
      }

      const fork = tx.get<{
        key: string
        ids: string
      }>(sql`SELECT source_kind AS key,cursor_key AS ids
        FROM search_backfill_state WHERE source_kind GLOB 'fork:*' ORDER BY source_kind LIMIT 1`)
      let forkIds: string[] | undefined
      if (fork) {
        const kind = fork.key.split(':')[1]
        const ids: unknown = JSON.parse(fork.ids)
        if (
          (kind !== 'message' &&
            kind !== 'comment' &&
            kind !== 'plan' &&
            kind !== 'review_finding') ||
          !Array.isArray(ids) ||
          ids.length > 100 ||
          !ids.every((id) => typeof id === 'string')
        )
          throw new Error('Invalid fork search page.')
        targetSource = kind
        forkIds = ids
      }
      if (!targetSource) {
        return { done: true, sourceKind: null, rowsProcessed: 0, bytesProcessed: 0 }
      }

      let candidateIds: string[]
      const repairIds = new Set<string>()
      if (forkIds) candidateIds = forkIds.slice(0, maxRows)
      else
        switch (targetSource) {
          case 'assistant_display': {
            // Limit the index walk BEFORE filtering so a sparse repair never scans a whole table.
            const page = tx.all<{ id: string; dirty: number }>(sql`
            SELECT d.entity_id AS id, m.role = 'assistant' AND
              (${isSilentClarification(sql`m`)} OR instr(d.body_text, '<pact_') > 0) AS dirty
            FROM search_documents d INDEXED BY search_documents_entity_unique
            LEFT JOIN conversation_messages m ON m.id = d.entity_id
            WHERE d.entity_kind = 'message' AND d.entity_id > ${cursorKey}
            ORDER BY d.entity_id LIMIT ${maxRows}
          `)
            candidateIds = page.map((row) => row.id)
            for (const row of page) if (row.dirty) repairIds.add(row.id)
            break
          }
          case 'session':
            candidateIds = tx
              .select({ id: sessions.id })
              .from(sessions)
              .where(gt(sessions.id, cursorKey))
              .orderBy(asc(sessions.id))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
          case 'worktree':
            candidateIds = tx
              .select({ id: sessionWorktrees.id })
              .from(sessionWorktrees)
              .where(gt(sessionWorktrees.id, cursorKey))
              .orderBy(asc(sessionWorktrees.id))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
          case 'plan':
            candidateIds = tx
              .select({ id: workflowTurns.runId })
              .from(workflowTurns)
              .where(and(isNotNull(workflowTurns.planBodyId), gt(workflowTurns.runId, cursorKey)))
              .orderBy(asc(workflowTurns.runId))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
          case 'review_finding':
            candidateIds = tx
              .select({ id: workflowReviewFindings.runId })
              .from(workflowReviewFindings)
              .where(gt(workflowReviewFindings.runId, cursorKey))
              .orderBy(asc(workflowReviewFindings.runId))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
          case 'comment':
            candidateIds = tx
              .select({ id: anchoredComments.id })
              .from(anchoredComments)
              .where(gt(anchoredComments.id, cursorKey))
              .orderBy(asc(anchoredComments.id))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
          case 'message':
            candidateIds = tx
              .select({ id: conversationMessages.id })
              .from(conversationMessages)
              .where(gt(conversationMessages.id, cursorKey))
              .orderBy(asc(conversationMessages.id))
              .limit(maxRows)
              .all()
              .map((r) => r.id)
            break
        }

      let rowsProcessed = 0
      let bytesProcessed = 0
      let nextCursor = cursorKey
      let exhaustedBatch = true

      for (const id of candidateIds) {
        let bytes = 0
        switch (targetSource) {
          case 'assistant_display':
            if (repairIds.has(id)) bytes = syncMessageSearchDocTx(tx, id)
            break
          case 'session':
            bytes = syncSessionSearchDocTx(tx, id, { insertOnly: true })
            break
          case 'worktree':
            bytes = syncWorktreeSearchDocTx(tx, id, { insertOnly: true })
            break
          case 'plan':
            bytes = syncPlanSearchDocTx(tx, id, undefined, { insertOnly: true })
            break
          case 'review_finding':
            bytes = syncReviewFindingsSearchDocTx(tx, id, { insertOnly: true })
            break
          case 'comment':
            bytes = syncCommentSearchDocTx(tx, id, { insertOnly: true })
            break
          case 'message':
            bytes = syncMessageSearchDocTx(tx, id, { insertOnly: true })
            break
        }
        nextCursor = id
        rowsProcessed += 1
        bytesProcessed += bytes
        if (bytesProcessed >= maxBytes && rowsProcessed < candidateIds.length) {
          exhaustedBatch = false
          break
        }
      }

      if (fork && forkIds) {
        const match = eq(searchBackfillState.sourceKind, sql`${fork.key}`)
        if (rowsProcessed === forkIds.length) tx.delete(searchBackfillState).where(match).run()
        else
          tx.update(searchBackfillState)
            .set({ cursorKey: JSON.stringify(forkIds.slice(rowsProcessed)), updatedAt: now })
            .where(match)
            .run()
        return { done: false, sourceKind: targetSource, rowsProcessed, bytesProcessed }
      }
      const sourceCompleted = exhaustedBatch && candidateIds.length < maxRows
      tx.insert(searchBackfillState)
        .values({
          sourceKind: targetSource,
          cursorKey: nextCursor,
          completed: sourceCompleted,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: searchBackfillState.sourceKind,
          set: {
            cursorKey: nextCursor,
            completed: sourceCompleted,
            updatedAt: now,
          },
        })
        .run()

      let allDone = sourceCompleted
      if (allDone) {
        for (const kind of SEARCH_BACKFILL_SOURCES) {
          if (kind === targetSource) continue
          if (!stateByKind.get(kind)?.completed) {
            allDone = false
            break
          }
        }
      }

      return {
        done: allDone,
        sourceKind: targetSource,
        rowsProcessed,
        bytesProcessed,
      }
    })
  }
}
