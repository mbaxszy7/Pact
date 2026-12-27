import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'

import {
  CODE_REVIEW_MAX_DECISIONS_PER_SCOPE,
  codeReviewDecisionsClearInputSchema,
  codeReviewDecisionsClearResultSchema,
  codeReviewDecisionsListInputSchema,
  codeReviewDecisionsListResultSchema,
  codeReviewDecisionSetInputSchema,
  codeReviewDecisionSetResultSchema,
  workspaceReviewDecisionSchema,
  type CodeReviewDecisionsClearInput,
  type CodeReviewDecisionsClearResult,
  type CodeReviewDecisionsListInput,
  type CodeReviewDecisionsListResult,
  type CodeReviewDecisionSetInput,
  type CodeReviewDecisionSetResult,
  type WorkspaceReviewDecision,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { RunOperationConflictError } from './conversation-errors.js'
import { anchoredComments, workspaceReviewDecisions } from './schema/index.js'

interface ReviewVisibility {
  readonly isPathVisible?: ((filePath: string) => boolean) | undefined
}

function toDecisionRecord(
  row: typeof workspaceReviewDecisions.$inferSelect,
): WorkspaceReviewDecision {
  return workspaceReviewDecisionSchema.parse({
    sessionId: row.sessionId,
    scopeKey: row.scopeKey,
    filePath: row.filePath,
    hunkKey: row.hunkKey,
    decision: row.decision,
    baseHash: row.baseHash,
    modifiedHash: row.modifiedHash,
    updatedAt: row.updatedAt,
  })
}

export function listWorkspaceReviewDecisions(
  database: PactDrizzleDatabase,
  rawInput: CodeReviewDecisionsListInput,
  options?: ReviewVisibility,
): CodeReviewDecisionsListResult {
  const input = codeReviewDecisionsListInputSchema.parse(rawInput)
  const rows = database
    .select()
    .from(workspaceReviewDecisions)
    .where(
      and(
        eq(workspaceReviewDecisions.sessionId, input.sessionId),
        eq(workspaceReviewDecisions.scopeKey, input.scopeKey),
      ),
    )
    .orderBy(asc(workspaceReviewDecisions.filePath), asc(workspaceReviewDecisions.hunkKey))
    .limit(CODE_REVIEW_MAX_DECISIONS_PER_SCOPE)
    .all()
  const visible = options?.isPathVisible
  const decisions = visible ? rows.filter((row) => visible(row.filePath)) : rows
  // Match freezeDrafts across the whole Session, independent of the resident draft page.
  const { total, file } = database
    .select({
      total: sql<number>`count(*)`,
      file: sql<number>`count(*) filter (where case when json_valid(${anchoredComments.anchorJson})
        then json_extract(${anchoredComments.anchorJson}, '$.type') end = 'file')`,
    })
    .from(anchoredComments)
    .where(
      and(
        eq(anchoredComments.sessionId, input.sessionId),
        isNull(anchoredComments.sentWithMessageId),
        isNull(anchoredComments.pendingReceiptId),
      ),
    )
    .get()!
  return codeReviewDecisionsListResultSchema.parse({
    sessionId: input.sessionId,
    scopeKey: input.scopeKey,
    decisions: decisions.map(toDecisionRecord),
    unqueuedDraftCounts: { total, file, chat: total - file },
  })
}

export function setWorkspaceReviewDecisions(
  database: PactDrizzleDatabase,
  rawInput: CodeReviewDecisionSetInput,
): CodeReviewDecisionSetResult {
  const input = codeReviewDecisionSetInputSchema.parse(rawInput)
  const uniqueKeys = [...new Set(input.hunkKeys)]
  const now = new Date().toISOString()
  const scopeFilter = and(
    eq(workspaceReviewDecisions.sessionId, input.sessionId),
    eq(workspaceReviewDecisions.scopeKey, input.scopeKey),
  )
  const fileFilter = and(scopeFilter, eq(workspaceReviewDecisions.filePath, input.filePath))
  return database.transaction((tx) => {
    const wholeFile = uniqueKeys.includes('__file__')
    let upsertKeys = uniqueKeys
    if (wholeFile) {
      tx.delete(workspaceReviewDecisions).where(fileFilter).run()
      upsertKeys = input.decision === 'pending' ? [] : ['__file__']
    } else {
      const marker = tx
        .select()
        .from(workspaceReviewDecisions)
        .where(and(fileFilter, eq(workspaceReviewDecisions.hunkKey, '__file__')))
        .get()
      const fileAccepted =
        marker?.decision === 'accepted' &&
        marker.baseHash === input.baseHash &&
        marker.modifiedHash === input.modifiedHash
      // Only exceptions to this version's default need their own row.
      if (input.decision === (fileAccepted ? 'accepted' : 'pending')) {
        tx.delete(workspaceReviewDecisions)
          .where(and(fileFilter, inArray(workspaceReviewDecisions.hunkKey, uniqueKeys)))
          .run()
        upsertKeys = []
      }
    }
    for (const hunkKey of upsertKeys) {
      tx.insert(workspaceReviewDecisions)
        .values({
          sessionId: input.sessionId,
          scopeKey: input.scopeKey,
          filePath: input.filePath,
          hunkKey,
          decision: input.decision,
          baseHash: input.baseHash,
          modifiedHash: input.modifiedHash,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            workspaceReviewDecisions.sessionId,
            workspaceReviewDecisions.scopeKey,
            workspaceReviewDecisions.filePath,
            workspaceReviewDecisions.hunkKey,
          ],
          set: {
            decision: input.decision,
            baseHash: input.baseHash,
            modifiedHash: input.modifiedHash,
            updatedAt: now,
          },
        })
        .run()
    }
    // Probe at most one key past capacity, after deduplication and marker replacement.
    const overflow = tx
      .select({ key: workspaceReviewDecisions.hunkKey })
      .from(workspaceReviewDecisions)
      .where(scopeFilter)
      .limit(1)
      .offset(CODE_REVIEW_MAX_DECISIONS_PER_SCOPE)
      .get()
    if (overflow) {
      throw new RunOperationConflictError(
        'The review decision limit was reached. Clear decisions in this scope before adding more.',
      )
    }
    const remaining = tx
      .select()
      .from(workspaceReviewDecisions)
      .where(fileFilter)
      .orderBy(asc(workspaceReviewDecisions.hunkKey))
      .all()

    return codeReviewDecisionSetResultSchema.parse({
      sessionId: input.sessionId,
      scopeKey: input.scopeKey,
      filePath: input.filePath,
      decisions: remaining.map(toDecisionRecord),
    })
  })
}

export function clearWorkspaceReviewDecisions(
  database: PactDrizzleDatabase,
  rawInput: CodeReviewDecisionsClearInput,
  options?: ReviewVisibility,
): CodeReviewDecisionsClearResult {
  const input = codeReviewDecisionsClearInputSchema.parse(rawInput)
  const predicates = [eq(workspaceReviewDecisions.sessionId, input.sessionId)]
  if (input.scopeKey !== undefined) {
    predicates.push(eq(workspaceReviewDecisions.scopeKey, input.scopeKey))
  }
  if (input.filePath !== undefined) {
    predicates.push(eq(workspaceReviewDecisions.filePath, input.filePath))
  }
  const visible = options?.isPathVisible
  if (visible) {
    return database.transaction((tx) => {
      // A session-wide clear can span more paths than a single scope or SQL parameter list.
      const { filePath } = workspaceReviewDecisions
      let after: string | undefined
      let clearedCount = 0
      for (;;) {
        const rows = tx
          .selectDistinct({ filePath })
          .from(workspaceReviewDecisions)
          .where(and(...predicates, after === undefined ? undefined : gt(filePath, after)))
          .orderBy(asc(filePath))
          .limit(CODE_REVIEW_MAX_DECISIONS_PER_SCOPE)
          .all()
        const paths = rows.map((row) => row.filePath).filter(visible)
        if (paths.length) {
          clearedCount += tx
            .delete(workspaceReviewDecisions)
            .where(and(...predicates, inArray(filePath, paths)))
            .run().changes
        }
        if (rows.length < CODE_REVIEW_MAX_DECISIONS_PER_SCOPE) break
        after = rows.at(-1)!.filePath
      }
      return codeReviewDecisionsClearResultSchema.parse({ clearedCount })
    })
  }
  const result = database
    .delete(workspaceReviewDecisions)
    .where(and(...predicates))
    .run()
  return codeReviewDecisionsClearResultSchema.parse({ clearedCount: result.changes })
}
