import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'

import {
  MAX_COMMENTS_PER_MESSAGE,
  anchoredCommentSchema,
  extractFileCommentQuote,
  fileCommentAnchorSchema,
  type AgentRun,
  type AnchoredComment,
  type ConversationPatch,
  type FileCommentAnchor,
  type WorkspaceHunkOverlapComment,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { ConversationRepositoryHost } from './context.js'

import { RunOperationConflictError } from '../conversation-errors.js'
import { anchoredComments, sessions, workspaceReviewDecisions } from '../schema/index.js'
import { deleteCommentSearchDocTx, syncCommentSearchDocTx } from '../search-index-mutations.js'
import { findRun, invalidateAcceptedCodeReviewInTx } from './run-lifecycle-queries.js'

interface UnqueuedFileDraftRow {
  readonly id: string
  readonly body: string
  readonly anchor: FileCommentAnchor
  readonly draftRevision: number
}

export function readCommentsRevision(
  database: Pick<PactDrizzleDatabase, 'select'>,
  sessionId: string,
): number {
  const row = database
    .select({ commentsRevision: sessions.commentsRevision })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row) throw new Error('The Session is unavailable.')
  return row.commentsRevision
}

function* listUnqueuedFileDrafts(
  database: Pick<PactDrizzleDatabase, 'select'>,
  sessionId: string,
  filePath: string,
): Generator<UnqueuedFileDraftRow> {
  // Page by immutable position so updating anchors cannot move the cursor.
  let after: number | undefined
  for (;;) {
    const rows = database
      .select({
        id: anchoredComments.id,
        position: anchoredComments.position,
        body: anchoredComments.body,
        anchorJson: anchoredComments.anchorJson,
        draftRevision: anchoredComments.draftRevision,
      })
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, sessionId),
          isNull(anchoredComments.sentWithMessageId),
          isNull(anchoredComments.pendingReceiptId),
          after === undefined ? undefined : gt(anchoredComments.position, after),
          sql`case when json_valid(${anchoredComments.anchorJson})
            then json_extract(${anchoredComments.anchorJson}, '$.path') end = ${filePath}`,
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .limit(MAX_COMMENTS_PER_MESSAGE)
      .all()
    for (const row of rows) {
      const parsed = fileCommentAnchorSchema.safeParse(JSON.parse(row.anchorJson))
      if (parsed.success && parsed.data.path === filePath) {
        yield { id: row.id, body: row.body, anchor: parsed.data, draftRevision: row.draftRevision }
      }
    }
    if (rows.length < MAX_COMMENTS_PER_MESSAGE) return
    after = rows.at(-1)!.position
  }
}

/**
 * Returns the actual covered line span `[startLine, endLine]` of a file comment anchor,
 * accounting for empty-line 2-line quote expansion when `quote` contains a newline.
 */
function effectiveAnchorLineSpan(anchor: FileCommentAnchor): {
  startLine: number
  endLine: number
} {
  const quoteLineCount = anchor.quote.split('\n').length
  const effectiveEnd = Math.max(anchor.endLine, anchor.startLine + quoteLineCount - 1)
  return { startLine: anchor.startLine, endLine: effectiveEnd }
}

/**
 * Finds unqueued draft comments (`sent_with_message_id IS NULL AND pending_receipt_id IS NULL`)
 * on `filePath` whose anchor span overlaps the rejected hunk (or any unqueued draft on `filePath`
 * for whole-file reject).
 */
export function findOverlappingUnqueuedFileDrafts(
  database: Pick<PactDrizzleDatabase, 'select'>,
  input: {
    sessionId: string
    filePath: string
    modStartLine: number
    modLineCount: number
    wholeFile: boolean
  },
): WorkspaceHunkOverlapComment[] {
  const drafts = listUnqueuedFileDrafts(database, input.sessionId, input.filePath)
  const modEndLine = input.modLineCount > 0 ? input.modStartLine + input.modLineCount - 1 : -1

  const overlapping: WorkspaceHunkOverlapComment[] = []
  for (const draft of drafts) {
    const span = effectiveAnchorLineSpan(draft.anchor)
    const overlaps =
      input.wholeFile ||
      (input.modLineCount > 0
        ? span.startLine <= modEndLine && span.endLine >= input.modStartLine
        : span.startLine < input.modStartLine && span.endLine >= input.modStartLine)
    if (!overlaps) continue
    if (overlapping.length >= 128) {
      throw new RunOperationConflictError(
        'More than 128 draft comments overlap this change. Send or clear draft comments before rejecting it.',
      )
    }
    overlapping.push({
      id: draft.id,
      startLine: span.startLine,
      endLine: span.endLine,
      bodyPreview: draft.body.trim().slice(0, 160),
    })
  }
  return overlapping
}

/**
 * Re-anchors or discards ONLY unqueued draft comments (`sent_with_message_id IS NULL AND
 * pending_receipt_id IS NULL`) on `filePath` inside an existing SQLite transaction after
 * a hunk/file reject has been applied to disk. Never touches sent or queued-batch comments.
 */
export function syncUnqueuedFileDraftsAfterHunkRejectTx(
  tx: Pick<PactDrizzleDatabase, 'select' | 'insert' | 'update' | 'delete'>,
  input: {
    sessionId: string
    filePath: string
    origLineCount: number
    modStartLine: number
    modLineCount: number
    wholeFile: boolean
    preRejectLiveSha256: string | null
    expectedCommentsRevision?: number | undefined
    newLiveContent: string | null
    newLiveSha256: string | null
    discardCommentIds: readonly string[]
    now: string
  },
): {
  discardedCommentIds: string[]
  updatedCommentIds: string[]
  reanchoredCommentCount: number
  commentsRevision: number | undefined
} {
  const requestedDiscard = new Set(input.discardCommentIds)
  const canDiscard =
    requestedDiscard.size > 0 &&
    input.expectedCommentsRevision !== undefined &&
    readCommentsRevision(tx, input.sessionId) === input.expectedCommentsRevision
  const toDeleteIds: string[] = []
  const updatedCommentIds: string[] = []
  const modEndLine = input.modStartLine + input.modLineCount - 1
  const delta = input.origLineCount - input.modLineCount

  for (const draft of listUnqueuedFileDrafts(tx, input.sessionId, input.filePath)) {
    if (canDiscard && requestedDiscard.has(draft.id)) {
      toDeleteIds.push(draft.id)
      continue
    }
    if (
      input.newLiveContent === null ||
      input.newLiveSha256 === null ||
      input.preRejectLiveSha256 === null ||
      draft.anchor.contentHash !== input.preRejectLiveSha256
    )
      continue

    const shift = !input.wholeFile && draft.anchor.startLine > modEndLine ? delta : 0
    const candidateAnchor: FileCommentAnchor = {
      ...draft.anchor,
      startLine: draft.anchor.startLine + shift,
      endLine: draft.anchor.endLine + shift,
      contentHash: input.newLiveSha256,
    }
    if (extractFileCommentQuote(input.newLiveContent, candidateAnchor) !== draft.anchor.quote)
      continue
    if (shift === 0 && draft.anchor.contentHash === candidateAnchor.contentHash) continue
    tx.update(anchoredComments)
      .set({
        anchorJson: JSON.stringify(candidateAnchor),
        draftRevision: draft.draftRevision + 1,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(anchoredComments.sessionId, input.sessionId),
          eq(anchoredComments.id, draft.id),
          isNull(anchoredComments.sentWithMessageId),
          isNull(anchoredComments.pendingReceiptId),
        ),
      )
      .run()
    syncCommentSearchDocTx(tx, draft.id)
    updatedCommentIds.push(draft.id)
  }

  if (toDeleteIds.length > 0) {
    tx.delete(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, input.sessionId),
          inArray(anchoredComments.id, toDeleteIds),
          isNull(anchoredComments.sentWithMessageId),
          isNull(anchoredComments.pendingReceiptId),
        ),
      )
      .run()
    for (const deletedId of toDeleteIds) {
      deleteCommentSearchDocTx(tx, deletedId)
    }
  }

  let commentsRevision: number | undefined
  if (toDeleteIds.length > 0 || updatedCommentIds.length > 0) {
    tx.update(sessions)
      .set({ commentsRevision: sql`${sessions.commentsRevision} + 1` })
      .where(eq(sessions.id, input.sessionId))
      .run()
    commentsRevision = readCommentsRevision(tx, input.sessionId)
  }

  return {
    discardedCommentIds: toDeleteIds,
    updatedCommentIds,
    reanchoredCommentCount: updatedCommentIds.length,
    commentsRevision,
  }
}

export interface HunkRejectTxSyncResult {
  readonly discardedCommentIds: string[]
  readonly updatedCommentIds: string[]
  readonly reanchoredCommentCount: number
  readonly commentsRevision: number | undefined
  readonly invalidatedRunIds: string[]
}

export function applyHunkRejectPostCommitInTx(
  repo: ConversationRepositoryHost,
  tx: Pick<PactDrizzleDatabase, 'select' | 'insert' | 'update' | 'delete'>,
  input: {
    sessionId: string
    scopeKey: string
    filePath: string
    hunkKey?: string | undefined
    origLineCount: number
    modStartLine: number
    modLineCount: number
    wholeFile: boolean
    preRejectLiveSha256?: string | null | undefined
    expectedCommentsRevision?: number | undefined
    newLiveContent: string | null
    newLiveSha256: string | null
    discardCommentIds: readonly string[]
    now: string
  },
): HunkRejectTxSyncResult {
  const commentSync = syncUnqueuedFileDraftsAfterHunkRejectTx(tx, {
    ...input,
    preRejectLiveSha256: input.preRejectLiveSha256 ?? null,
  })
  const invalidatedRunIds = invalidateAcceptedCodeReviewInTx(repo, input.sessionId, 'undo')

  // Clear all persisted review decisions for the mutated file across scopes since live bytes changed.
  tx.delete(workspaceReviewDecisions)
    .where(
      and(
        eq(workspaceReviewDecisions.sessionId, input.sessionId),
        eq(workspaceReviewDecisions.filePath, input.filePath),
      ),
    )
    .run()

  return {
    ...commentSync,
    invalidatedRunIds,
  }
}

export function createHunkRejectSyncPatch(
  repo: ConversationRepositoryHost,
  sessionId: string,
  sync: HunkRejectTxSyncResult,
): ConversationPatch | undefined {
  const hasCommentChanges =
    sync.commentsRevision !== undefined &&
    (sync.discardedCommentIds.length > 0 || sync.updatedCommentIds.length > 0)
  if (!hasCommentChanges && sync.invalidatedRunIds.length === 0) return undefined

  const runs: AgentRun[] = []
  for (const runId of new Set(sync.invalidatedRunIds)) {
    const run = findRun(repo, runId)
    if (run) runs.push(run)
  }

  // Pruning can yield after commit. Never replay the old delta over a newer draft projection.
  const revision = hasCommentChanges ? readCommentsRevision(repo.database, sessionId) : undefined
  const resyncRequired =
    revision !== sync.commentsRevision ||
    sync.updatedCommentIds.length > MAX_COMMENTS_PER_MESSAGE ||
    sync.discardedCommentIds.length > MAX_COMMENTS_PER_MESSAGE
  const upserts: AnchoredComment[] = []
  if (!resyncRequired && sync.updatedCommentIds.length > 0) {
    const rows = repo.database
      .select()
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, sessionId),
          inArray(anchoredComments.id, sync.updatedCommentIds),
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .all()
    for (const row of rows) {
      let anchor: unknown
      try {
        anchor = JSON.parse(row.anchorJson)
      } catch {
        continue
      }
      const parsed = anchoredCommentSchema.safeParse({
        id: row.id,
        sessionId: row.sessionId,
        body: row.body,
        anchor,
        status: row.sentWithMessageId ? 'sent' : 'draft',
        position: row.position,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.sentWithMessageId ? { sentWithMessageId: row.sentWithMessageId } : {}),
      })
      if (parsed.success) upserts.push(parsed.data)
    }
  }

  return repo.createPatch(sessionId, {
    runs,
    ...(revision !== undefined
      ? {
          comments: {
            revision,
            upserts,
            removedIds: resyncRequired ? [] : sync.discardedCommentIds,
          },
        }
      : {}),
    ...(resyncRequired
      ? {
          resync: {
            messages: false,
            drafts: true,
            activityRunIds: [],
          },
        }
      : {}),
  })
}
