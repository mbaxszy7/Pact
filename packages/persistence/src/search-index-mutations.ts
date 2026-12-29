import { and, asc, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'

import {
  projectAssistantDisplayText,
  WORKSPACE_SEARCH_DOC_MAX_BYTES,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  type WorkspaceSearchDbEntityKind,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { isSilentClarification } from './live-predicates.js'
import {
  agentRuns,
  anchoredComments,
  conversationBodyParts,
  conversationMessages,
  searchBackfillState,
  searchDocuments,
  sessions,
  sessionWorktrees,
  workflowReviewFindings,
  workflowTurns,
} from './schema/index.js'

export type SearchMutationDb = Pick<PactDrizzleDatabase, 'select' | 'insert' | 'update' | 'delete'>

const PLAN_READ_OVERSCAN_BYTES = WORKSPACE_SEARCH_DOC_MAX_BYTES + 4096

/**
 * Truncates `input` so its UTF-8 byte length is `<= maxBytes` without splitting a UTF-16
 * surrogate pair or multi-byte UTF-8 character.
 */
export function truncateUtf8Bytes(
  input: string,
  maxBytes: number = WORKSPACE_SEARCH_DOC_MAX_BYTES,
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: input.length > 0 }
  }
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return { text: input, truncated: false }
  }
  let low = 0
  let high = input.length
  while (low < high) {
    let mid = Math.ceil((low + high) / 2)
    // Avoid landing on a trailing low surrogate (would split a surrogate pair).
    if (mid < input.length) {
      const code = input.charCodeAt(mid)
      if (code >= 0xdc00 && code <= 0xdfff) {
        mid -= 1
      }
    }
    if (mid <= low) break
    if (Buffer.byteLength(input.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  // Ensure the final boundary never ends on an unpaired leading high surrogate.
  if (low > 0) {
    const lastCode = input.charCodeAt(low - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      low -= 1
    }
  }
  return { text: input.slice(0, low), truncated: true }
}

/** Surrogate-safe UTF-16 length slice. */
export function sliceCharsSafe(input: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (input.length <= maxChars) return input
  let end = maxChars
  const lastCode = input.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return input.slice(0, end)
}

/** Collapses newlines/control whitespace into single spaces and caps UTF-16 length. */
export function normalizeSingleLine(
  input: string,
  maxChars: number = WORKSPACE_SEARCH_MAX_TITLE_CHARS,
): string {
  const collapsed = input
    .replace(/[\r\n\t\0]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  return sliceCharsSafe(collapsed, maxChars)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageRoleLabel(
  role: 'user' | 'assistant' | 'system',
  agentId: 'claude' | 'codex' | 'agy' | null,
  roleId?: string | null,
  roleDisplayName?: string | null,
): string {
  if (role === 'user') return 'You'
  if (role === 'system') return 'System'
  const agentLabel =
    agentId === 'claude'
      ? 'Claude'
      : agentId === 'codex'
        ? 'Codex'
        : agentId === 'agy'
          ? 'Antigravity'
          : 'Assistant'
  if (roleId && roleId !== 'lead' && roleDisplayName?.trim()) {
    return `${roleDisplayName.trim()} · ${agentLabel}`
  }
  return agentLabel
}

/**
 * Extracts only human-readable fields from `anchored_comments.anchor_json` + body,
 * deliberately dropping SHA-256 content hashes, JSON keys, and internal offset metadata.
 */
export function extractCommentSearchFields(
  body: string,
  anchorJson: string,
): {
  title: string
  bodyText: string
  messageId: string | null
  filePath: string | null
  lineNumber: number | null
} {
  let quote = ''
  let filePath: string | null = null
  let lineNumber: number | null = null
  let messageId: string | null = null
  try {
    const parsed: unknown = JSON.parse(anchorJson)
    if (isPlainRecord(parsed)) {
      if (typeof parsed['quote'] === 'string') quote = parsed['quote'].trim()
      const anchorType = parsed['type']
      if (anchorType === 'file') {
        if (typeof parsed['path'] === 'string' && parsed['path'].length > 0) {
          filePath = parsed['path']
        }
        if (
          typeof parsed['startLine'] === 'number' &&
          Number.isInteger(parsed['startLine']) &&
          parsed['startLine'] >= 1
        ) {
          lineNumber = parsed['startLine']
        }
      } else if (anchorType === 'message' || anchorType === 'cutoff_message') {
        if (typeof parsed['messageId'] === 'string' && parsed['messageId'].length > 0) {
          messageId = parsed['messageId']
        }
      }
    }
  } catch {
    // Ignore malformed anchor metadata; still index human comment body when present.
  }
  const cleanBody = body.trim()
  const parts = [cleanBody, quote].filter((part) => part.length > 0)
  const title = filePath
    ? normalizeSingleLine(filePath)
    : normalizeSingleLine(cleanBody || quote || 'Comment')
  return {
    title: title || 'Comment',
    bodyText: parts.join('\n'),
    messageId,
    filePath,
    lineNumber,
  }
}

/**
 * Extracts only human-readable fields from `workflow_review_findings.findings_json`,
 * deliberately omitting JSON keys, confidence scores, and internal status enums.
 */
export function extractReviewFindingsSearchFields(findingsJson: string): {
  title: string
  bodyText: string
  filePath: string | null
  lineNumber: number | null
} {
  try {
    const parsed: unknown = JSON.parse(findingsJson)
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return { title: '', bodyText: '', filePath: null, lineNumber: null }
    }
    let primaryTitle = ''
    let primaryFilePath: string | null = null
    let primaryLineNumber: number | null = null
    const chunks: string[] = []
    for (const entry of parsed) {
      if (!isPlainRecord(entry)) continue
      const title = typeof entry['title'] === 'string' ? entry['title'].trim() : ''
      const body = typeof entry['body'] === 'string' ? entry['body'].trim() : ''
      const recommendation =
        typeof entry['recommendation'] === 'string' ? entry['recommendation'].trim() : ''
      let locPath: string | null = null
      let locLine: number | null = null
      if (isPlainRecord(entry['location'])) {
        const rawPath =
          typeof entry['location']['file'] === 'string' && entry['location']['file'].length > 0
            ? entry['location']['file']
            : typeof entry['location']['path'] === 'string' && entry['location']['path'].length > 0
              ? entry['location']['path']
              : null
        if (rawPath) {
          locPath = rawPath
        }
        if (
          typeof entry['location']['startLine'] === 'number' &&
          Number.isInteger(entry['location']['startLine']) &&
          entry['location']['startLine'] >= 1
        ) {
          locLine = entry['location']['startLine']
        }
      }
      if (!primaryTitle && title) primaryTitle = title
      if (!primaryFilePath && locPath) {
        primaryFilePath = locPath
        primaryLineNumber = locLine
      }
      const lineParts = [locPath ?? '', title, body, recommendation].filter((s) => s.length > 0)
      if (lineParts.length > 0) chunks.push(lineParts.join('\n'))
    }
    return {
      title: normalizeSingleLine(primaryTitle || 'Review findings'),
      bodyText: chunks.join('\n\n'),
      filePath: primaryFilePath,
      lineNumber: primaryLineNumber,
    }
  } catch {
    return { title: '', bodyText: '', filePath: null, lineNumber: null }
  }
}

/** Extracts a concise human title from Markdown plan text (first heading or first line). */
export function extractPlanTitle(planText: string): string {
  const lines = planText.split(/\r?\n/u)
  let firstNonEmpty = ''
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!firstNonEmpty) firstNonEmpty = trimmed
    const headingMatch = /^#{1,6}\s+(.+)$/u.exec(trimmed)
    if (headingMatch?.[1]) {
      const candidate = normalizeSingleLine(headingMatch[1])
      if (candidate) return candidate
    }
  }
  return normalizeSingleLine(firstNonEmpty) || 'Plan'
}

interface SearchDocumentUpsertInput {
  assistant?: boolean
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
  isArchived: boolean
  updatedAt: string
}

export interface SearchSyncOptions {
  /** When true (background backfill), skips rows already indexed by live same-tx hooks. */
  insertOnly?: boolean | undefined
}

/**
 * Upserts one document into `search_documents`. Returns the UTF-8 byte length indexed.
 * Uses `ON CONFLICT(entity_kind, entity_id) DO UPDATE` (never `INSERT OR REPLACE`) so FTS5
 * rowids and triggers stay stable and pass `integrity-check`.
 */
function upsertSearchDocumentTx(
  db: SearchMutationDb,
  doc: SearchDocumentUpsertInput,
  options?: SearchSyncOptions,
): number {
  const title = normalizeSingleLine(doc.title)
  const subtitle = normalizeSingleLine(doc.subtitle)
  const { text, truncated } = truncateUtf8Bytes(doc.bodyText, WORKSPACE_SEARCH_DOC_MAX_BYTES)
  // Project the actual byte-bounded prefix so even a tag cut by the index cap is hidden.
  const bodyText = doc.assistant ? projectAssistantDisplayText(text, { phase: 'preview' }) : text
  if (doc.assistant && !bodyText.trim()) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, doc.entityKind, doc.entityId)
    return 0
  }
  const indexedBytes =
    Buffer.byteLength(title, 'utf8') +
    Buffer.byteLength(subtitle, 'utf8') +
    Buffer.byteLength(bodyText, 'utf8')

  const values = {
    entityKind: doc.entityKind,
    entityId: doc.entityId,
    projectId: doc.projectId,
    sessionId: doc.sessionId,
    parentSessionId: doc.parentSessionId,
    messageId: doc.messageId,
    messageSequence: doc.messageSequence,
    runId: doc.runId,
    filePath: doc.filePath,
    lineNumber: doc.lineNumber,
    title,
    subtitle,
    bodyText,
    truncated,
    isArchived: doc.isArchived,
    updatedAt: doc.updatedAt,
  }

  if (options?.insertOnly) {
    db.insert(searchDocuments)
      .values(values)
      .onConflictDoNothing({
        target: [searchDocuments.entityKind, searchDocuments.entityId],
      })
      .run()
    return indexedBytes
  }

  db.insert(searchDocuments)
    .values(values)
    .onConflictDoUpdate({
      target: [searchDocuments.entityKind, searchDocuments.entityId],
      set: {
        projectId: values.projectId,
        sessionId: values.sessionId,
        parentSessionId: values.parentSessionId,
        messageId: values.messageId,
        messageSequence: values.messageSequence,
        runId: values.runId,
        filePath: values.filePath,
        lineNumber: values.lineNumber,
        title: values.title,
        subtitle: values.subtitle,
        bodyText: values.bodyText,
        truncated: values.truncated,
        isArchived: values.isArchived,
        updatedAt: values.updatedAt,
      },
    })
    .run()
  return indexedBytes
}

function deleteSearchDocumentTx(
  db: SearchMutationDb,
  entityKind: WorkspaceSearchDbEntityKind,
  entityId: string,
): void {
  db.delete(searchDocuments)
    .where(and(eq(searchDocuments.entityKind, entityKind), eq(searchDocuments.entityId, entityId)))
    .run()
}

export function syncSessionSearchDocTx(
  db: SearchMutationDb,
  sessionId: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      title: sessions.title,
      anchorQuote: sessions.anchorQuote,
      anchorQuotePreview: sessions.anchorQuotePreview,
      status: sessions.status,
      archivedAt: sessions.archivedAt,
      updatedAt: sessions.updatedAt,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'session', sessionId)
    return 0
  }
  const isArchived = Boolean(row.archivedAt || row.status === 'archived')
  const subtitle = row.parentSessionId ? row.anchorQuotePreview || 'Side chat' : ''
  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'session',
      entityId: row.id,
      projectId: row.projectId,
      sessionId: row.id,
      parentSessionId: row.parentSessionId,
      messageId: null,
      messageSequence: null,
      runId: null,
      filePath: null,
      lineNumber: null,
      title: row.title,
      subtitle,
      bodyText: row.anchorQuote ?? '',
      isArchived,
      updatedAt: row.updatedAt,
    },
    options,
  )
}

/**
 * Updates `is_archived` across all search documents belonging to `sessionId` (excluding project
 * worktree rows). Does NOT touch `title`/`subtitle`/`body_text`, so the FTS5 update trigger does
 * not fire (zero FTS write amplification on archive/restore).
 */
export function syncSessionArchiveFlagTx(
  db: SearchMutationDb,
  sessionId: string,
  isArchived: boolean,
): void {
  db.update(searchDocuments)
    .set({ isArchived })
    .where(
      and(eq(searchDocuments.sessionId, sessionId), ne(searchDocuments.entityKind, 'worktree')),
    )
    .run()
}

export function syncMessageSearchDocTx(
  db: SearchMutationDb,
  messageId: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      id: conversationMessages.id,
      sessionId: conversationMessages.sessionId,
      runId: conversationMessages.runId,
      isVisible: conversationMessages.isVisible,
      role: conversationMessages.role,
      agentId: conversationMessages.agentId,
      roleId: conversationMessages.roleId,
      roleDisplayName: conversationMessages.roleDisplayName,
      silent: isSilentClarification(),
      content: sql<string>`substr(${conversationMessages.content}, 1, ${WORKSPACE_SEARCH_DOC_MAX_BYTES + 1})`,
      state: conversationMessages.state,
      sequence: conversationMessages.sequence,
      updatedAt: conversationMessages.updatedAt,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      sessionTitle: sessions.title,
      sessionStatus: sessions.status,
      sessionArchivedAt: sessions.archivedAt,
    })
    .from(conversationMessages)
    .innerJoin(sessions, eq(sessions.id, conversationMessages.sessionId))
    .where(eq(conversationMessages.id, messageId))
    .get()

  if (
    !row ||
    !row.isVisible ||
    row.silent ||
    (row.state !== 'complete' && row.state !== 'incomplete') ||
    !row.content.trim()
  ) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'message', messageId)
    return 0
  }

  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'message',
      entityId: row.id,
      projectId: row.projectId,
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      messageId: row.id,
      messageSequence: row.sequence,
      runId: row.runId,
      filePath: null,
      lineNumber: null,
      title: row.sessionTitle,
      subtitle: messageRoleLabel(row.role, row.agentId, row.roleId, row.roleDisplayName),
      assistant: row.role === 'assistant',
      bodyText: row.content,
      isArchived: Boolean(row.sessionArchivedAt || row.sessionStatus === 'archived'),
      updatedAt: row.updatedAt,
    },
    options,
  )
}

export function deleteMessageSearchDocTx(db: SearchMutationDb, messageId: string): void {
  deleteSearchDocumentTx(db, 'message', messageId)
}

const ROLE_SEARCH_REFRESH_PAGE_SIZE = 200

/**
 * Refreshes indexed `search_documents.subtitle` author labels in bounded keyset pages
 * when an active role's displayName is edited without mutating immutable message snapshots.
 */
export function refreshRoleMessageSearchDocsTx(
  db: SearchMutationDb,
  sessionId: string,
  roleId: string,
  displayName: string,
): number {
  let updated = 0
  let afterSequence = -1
  for (;;) {
    const batch = db
      .select({
        id: conversationMessages.id,
        role: conversationMessages.role,
        agentId: conversationMessages.agentId,
        sequence: conversationMessages.sequence,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          eq(conversationMessages.roleId, roleId),
          gt(conversationMessages.sequence, afterSequence),
        ),
      )
      .orderBy(asc(conversationMessages.sequence))
      .limit(ROLE_SEARCH_REFRESH_PAGE_SIZE)
      .all()
    if (batch.length === 0) break
    const groups = new Map<string, string[]>()
    for (const row of batch) {
      const subtitle = normalizeSingleLine(
        messageRoleLabel(row.role, row.agentId, roleId, displayName),
      )
      const ids = groups.get(subtitle) ?? []
      ids.push(row.id)
      groups.set(subtitle, ids)
    }
    for (const [subtitle, ids] of groups) {
      db.update(searchDocuments)
        .set({ subtitle })
        .where(
          and(eq(searchDocuments.entityKind, 'message'), inArray(searchDocuments.entityId, ids)),
        )
        .run()
    }
    updated += batch.length
    afterSequence = batch.at(-1)!.sequence
    if (batch.length < ROLE_SEARCH_REFRESH_PAGE_SIZE) break
  }
  return updated
}

export function syncCommentSearchDocTx(
  db: SearchMutationDb,
  commentId: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      id: anchoredComments.id,
      sessionId: anchoredComments.sessionId,
      body: anchoredComments.body,
      anchorJson: anchoredComments.anchorJson,
      updatedAt: anchoredComments.updatedAt,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      sessionTitle: sessions.title,
      sessionStatus: sessions.status,
      sessionArchivedAt: sessions.archivedAt,
    })
    .from(anchoredComments)
    .innerJoin(sessions, eq(sessions.id, anchoredComments.sessionId))
    .where(eq(anchoredComments.id, commentId))
    .get()
  if (!row) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'comment', commentId)
    return 0
  }
  const extracted = extractCommentSearchFields(row.body, row.anchorJson)
  if (!extracted.bodyText) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'comment', commentId)
    return 0
  }
  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'comment',
      entityId: row.id,
      projectId: row.projectId,
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      messageId: extracted.messageId,
      messageSequence: null,
      runId: null,
      filePath: extracted.filePath,
      lineNumber: extracted.lineNumber,
      title: extracted.title,
      subtitle: row.sessionTitle,
      bodyText: extracted.bodyText,
      isArchived: Boolean(row.sessionArchivedAt || row.sessionStatus === 'archived'),
      updatedAt: row.updatedAt,
    },
    options,
  )
}

export function deleteCommentSearchDocTx(db: SearchMutationDb, commentId: string): void {
  deleteSearchDocumentTx(db, 'comment', commentId)
}

function readBoundedBodyInputTextTx(db: SearchMutationDb, inputId: string): string {
  const parts = db
    .select({ text: conversationBodyParts.text })
    .from(conversationBodyParts)
    .where(eq(conversationBodyParts.inputId, inputId))
    .orderBy(asc(conversationBodyParts.offset))
    .limit(64)
    .all()
  const chunks: string[] = []
  let bytes = 0
  for (const part of parts) {
    chunks.push(part.text)
    bytes += Buffer.byteLength(part.text, 'utf8')
    if (bytes >= PLAN_READ_OVERSCAN_BYTES) break
  }
  return chunks.join('')
}

export function syncPlanSearchDocTx(
  db: SearchMutationDb,
  runId: string,
  planTextOverride?: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      runId: workflowTurns.runId,
      planBodyId: workflowTurns.planBodyId,
      createdAt: workflowTurns.createdAt,
      sessionId: agentRuns.sessionId,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      sessionTitle: sessions.title,
      sessionStatus: sessions.status,
      sessionArchivedAt: sessions.archivedAt,
    })
    .from(workflowTurns)
    .innerJoin(agentRuns, eq(agentRuns.id, workflowTurns.runId))
    .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
    .where(eq(workflowTurns.runId, runId))
    .get()
  if (!row || !row.planBodyId) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'plan', runId)
    return 0
  }
  const text = planTextOverride ?? readBoundedBodyInputTextTx(db, row.planBodyId)
  if (text.trim().length === 0) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'plan', runId)
    return 0
  }
  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'plan',
      entityId: row.runId,
      projectId: row.projectId,
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      messageId: null,
      messageSequence: null,
      runId: row.runId,
      filePath: null,
      lineNumber: null,
      title: extractPlanTitle(text),
      subtitle: row.sessionTitle,
      bodyText: text,
      isArchived: Boolean(row.sessionArchivedAt || row.sessionStatus === 'archived'),
      updatedAt: row.createdAt,
    },
    options,
  )
}

export function syncReviewFindingsSearchDocTx(
  db: SearchMutationDb,
  runId: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      runId: workflowReviewFindings.runId,
      findingsJson: workflowReviewFindings.findingsJson,
      createdAt: workflowReviewFindings.createdAt,
      sessionId: agentRuns.sessionId,
      projectId: sessions.projectId,
      parentSessionId: sessions.parentSessionId,
      sessionTitle: sessions.title,
      sessionStatus: sessions.status,
      sessionArchivedAt: sessions.archivedAt,
    })
    .from(workflowReviewFindings)
    .innerJoin(agentRuns, eq(agentRuns.id, workflowReviewFindings.runId))
    .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
    .where(eq(workflowReviewFindings.runId, runId))
    .get()
  if (!row) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'review_finding', runId)
    return 0
  }
  const extracted = extractReviewFindingsSearchFields(row.findingsJson)
  if (!extracted.bodyText) {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'review_finding', runId)
    return 0
  }
  const replyMessage = db
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.runId, row.runId),
        eq(conversationMessages.role, 'assistant'),
        eq(conversationMessages.isVisible, true),
        inArray(conversationMessages.state, ['complete', 'incomplete']),
      ),
    )
    .orderBy(desc(conversationMessages.sequence))
    .limit(1)
    .get()
  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'review_finding',
      entityId: row.runId,
      projectId: row.projectId,
      sessionId: row.sessionId,
      parentSessionId: row.parentSessionId,
      messageId: replyMessage?.id ?? null,
      messageSequence: null,
      runId: row.runId,
      filePath: extracted.filePath,
      lineNumber: extracted.lineNumber,
      title: extracted.title,
      subtitle: row.sessionTitle,
      bodyText: extracted.bodyText,
      isArchived: Boolean(row.sessionArchivedAt || row.sessionStatus === 'archived'),
      updatedAt: row.createdAt,
    },
    options,
  )
}

export function syncWorktreeSearchDocTx(
  db: SearchMutationDb,
  worktreeId: string,
  options?: SearchSyncOptions,
): number {
  const row = db
    .select({
      id: sessionWorktrees.id,
      projectId: sessionWorktrees.projectId,
      canonicalPath: sessionWorktrees.canonicalPath,
      branchName: sessionWorktrees.branchName,
      baseRef: sessionWorktrees.baseRef,
      status: sessionWorktrees.status,
      updatedAt: sessionWorktrees.updatedAt,
    })
    .from(sessionWorktrees)
    .where(eq(sessionWorktrees.id, worktreeId))
    .get()
  if (!row || row.status === 'removed' || row.status === 'creating') {
    if (!options?.insertOnly) deleteSearchDocumentTx(db, 'worktree', worktreeId)
    return 0
  }
  const activeOwner = db
    .select({ id: sessions.id, title: sessions.title })
    .from(sessions)
    .where(
      and(
        eq(sessions.worktreeId, worktreeId),
        isNull(sessions.parentSessionId),
        isNull(sessions.archivedAt),
        ne(sessions.status, 'archived'),
      ),
    )
    .limit(1)
    .get()
  const subtitle = activeOwner
    ? `${row.baseRef} · ${activeOwner.title}`
    : `${row.baseRef} · ${row.status}`
  return upsertSearchDocumentTx(
    db,
    {
      entityKind: 'worktree',
      entityId: row.id,
      projectId: row.projectId,
      sessionId: activeOwner?.id ?? null,
      parentSessionId: null,
      messageId: null,
      messageSequence: null,
      runId: null,
      filePath: null,
      lineNumber: null,
      title: row.branchName,
      subtitle,
      bodyText: [row.branchName, row.baseRef, row.canonicalPath].filter(Boolean).join('\n'),
      isArchived: false,
      updatedAt: row.updatedAt,
    },
    options,
  )
}

export function deleteWorktreeSearchDocTx(db: SearchMutationDb, worktreeId: string): void {
  deleteSearchDocumentTx(db, 'worktree', worktreeId)
}

// Fork UUIDs can precede any global cursor. Queue only the new identities, in
// bounded pages owned by the same transaction as the clone. No bodies are copied.
export function markBackfillPendingForForkTx(
  db: SearchMutationDb,
  now: string,
  scope?: {
    sessionId: string
    message: string[]
    comment: string[]
    plan: string[]
    review_finding: string[]
  },
): void {
  if (!scope) {
    // An unscoped notification can wake the session scan but never rewind it.
    db.insert(searchBackfillState)
      .values({ sourceKind: 'session', updatedAt: now })
      .onConflictDoUpdate({
        target: searchBackfillState.sourceKind,
        set: { completed: false, updatedAt: now },
      })
      .run()
    return
  }
  syncSessionSearchDocTx(db, scope.sessionId)
  for (const kind of ['message', 'comment', 'plan', 'review_finding'] as const) {
    const ids = scope[kind]
    for (let i = 0; i < ids.length; i += 100) {
      const key = 'fork:' + kind + ':' + scope.sessionId + ':' + i
      db.insert(searchBackfillState)
        .values({
          sourceKind: sql`${key}`,
          cursorKey: JSON.stringify(ids.slice(i, i + 100)),
          completed: false,
          updatedAt: now,
        })
        .run()
    }
  }
}

export function deleteCommentSearchDocsByIdsTx(
  db: SearchMutationDb,
  commentIds: readonly string[],
): void {
  if (commentIds.length === 0) return
  for (const id of commentIds) {
    deleteSearchDocumentTx(db, 'comment', id)
  }
}
