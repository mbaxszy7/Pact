import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { agentRuns, sessions, worktreePromotionOperations as ops } from './schema/index.js'

export type WorktreePromotion = typeof ops.$inferSelect
type ScheduleInput = Omit<
  typeof ops.$inferInsert,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'status'
  | 'failureMessage'
  | 'resolvedBranchName'
  | 'continuationRunId'
>
const active = sql`${ops.status} IN ('pending_cutover','promoting','promoted')`

/** A claim consumes the only automatic continuation, even if dispatch subsequently fails. */
export class WorktreePromotionRepository {
  constructor(private readonly db: PactDrizzleDatabase) {}

  findActiveForSession(sessionId: string) {
    return this.db
      .select()
      .from(ops)
      .where(and(eq(ops.sessionId, sessionId), active))
      .get()
  }

  listActiveSessionIds() {
    return this.db
      .select({ id: ops.sessionId })
      .from(ops)
      .where(active)
      .orderBy(ops.sessionId)
      .all()
      .map((row) => row.id)
  }

  isContinuationUserMessage(sessionId: string, userMessageId: string | null | undefined): boolean {
    if (!userMessageId) return false
    return Boolean(
      this.db.get(
        sql`SELECT 1 FROM worktree_promotion_operations WHERE session_id=${sessionId} AND id=${userMessageId} LIMIT 1`,
      ),
    )
  }

  hasSteerSince(sessionId: string, runId: string, sinceIso: string): boolean {
    return Boolean(
      this.db.get(
        sql`SELECT 1 FROM conversation_queue_operations WHERE session_id=${sessionId}
          AND target_run_id=${runId} AND kind='steer' AND state IN ('accepted','consumed','unknown')
          AND updated_at>=${sinceIso} LIMIT 1`,
      ),
    )
  }

  schedulePending({
    callStartedAt,
    ...input
  }: ScheduleInput & { callStartedAt?: string }): WorktreePromotion {
    return this.db.transaction((tx) => {
      if (callStartedAt && this.hasSteerSince(input.sessionId, input.triggerRunId, callStartedAt))
        throw new Error('A newer user instruction superseded this workspace switch.')
      const kind = input.operationKind ?? 'enter'
      if (kind === 'exit' && !input.sourceWorktreeId) throw Error('Missing worktree to exit.')
      const prior = tx.select().from(ops).where(eq(ops.triggerRunId, input.triggerRunId)).get()
      if (
        prior?.status === 'pending_cutover' &&
        prior.sessionId === input.sessionId &&
        prior.nativeCallId === input.nativeCallId
      ) {
        if (
          prior.operationKind !== kind ||
          prior.expectedWorkspaceGeneration !== input.expectedWorkspaceGeneration ||
          prior.sourceWorktreeId !== (input.sourceWorktreeId ?? null) ||
          prior.exitAction !== (input.exitAction ?? null) ||
          prior.discardChanges !== (input.discardChanges ?? false) ||
          prior.inspectionFingerprint !== (input.inspectionFingerprint ?? null) ||
          prior.expectedMainHeadOid !== (input.expectedMainHeadOid ?? null) ||
          prior.branchSlug !== (input.branchSlug ?? null) ||
          prior.baseRef !== (input.baseRef ?? null) ||
          prior.requestedDirtyMode !== (input.requestedDirtyMode ?? null) ||
          prior.dirtyMode !== (input.dirtyMode ?? null) ||
          prior.summary !== (input.summary ?? null)
        )
          throw Error('Conflicting worktree call.')
        return prior
      }
      if (prior) throw Error('A worktree switch has already been scheduled.')
      const live = tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .innerJoin(sessions, eq(sessions.id, agentRuns.sessionId))
        .where(
          and(
            eq(agentRuns.id, input.triggerRunId),
            eq(sessions.id, input.sessionId),
            eq(agentRuns.workspaceGeneration, input.expectedWorkspaceGeneration),
            eq(sessions.workspaceGeneration, input.expectedWorkspaceGeneration),
            kind === 'exit'
              ? eq(sessions.worktreeId, input.sourceWorktreeId!)
              : isNull(sessions.worktreeId),
            isNull(sessions.parentSessionId),
            isNull(sessions.archivedAt),
          ),
        )
        .get()
      if (!live) throw Error('The source workspace changed.')
      const now = new Date().toISOString()
      return tx
        .insert(ops)
        .values({
          ...input,
          id: randomUUID(),
          status: 'pending_cutover',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get()
    })
  }

  private transition(
    id: string,
    from: WorktreePromotion['status'][],
    status: WorktreePromotion['status'],
    fields: Partial<Pick<WorktreePromotion, 'resolvedBranchName' | 'failureMessage'>> = {},
  ) {
    return (
      this.db
        .update(ops)
        .set({ status, ...fields, updatedAt: new Date().toISOString() })
        .where(and(eq(ops.id, id), inArray(ops.status, from)))
        .run().changes === 1
    )
  }

  hasWriteLease(sessionId: string) {
    return Boolean(
      this.db.get(sql`SELECT 1 FROM workspace_write_leases WHERE session_id=${sessionId} LIMIT 1`),
    )
  }

  superseded(op: WorktreePromotion) {
    return Boolean(
      this.hasSteerSince(op.sessionId, op.triggerRunId, op.createdAt) ||
      this.db
        .get(sql`SELECT 1 FROM agent_runs WHERE session_id=${op.sessionId} AND rowid>(SELECT rowid FROM agent_runs WHERE id=${op.triggerRunId})
        AND run_purpose='ordinary' AND delegation_id IS NULL LIMIT 1`),
    )
  }

  tryStartPromoting(id: string) {
    return this.transition(id, ['pending_cutover'], 'promoting')
  }
  deferPromoting(id: string) {
    return this.transition(id, ['promoting'], 'pending_cutover')
  }
  markPromoted(id: string, resolvedBranchName: string) {
    return this.transition(id, ['promoting'], 'promoted', { resolvedBranchName })
  }
  tryClaimContinuation(id: string) {
    return this.transition(id, ['promoted'], 'continued')
  }
  recordContinuationRun(id: string, runId: string) {
    return (
      this.db
        .update(ops)
        .set({ continuationRunId: runId, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(ops.id, id),
            eq(ops.status, 'continued'),
            isNull(ops.continuationRunId),
            sql`EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=${runId} AND r.session_id=${ops.sessionId} AND r.workspace_generation=${ops.expectedWorkspaceGeneration}+1)`,
          ),
        )
        .run().changes === 1
    )
  }
  markCancelled(id: string, reason?: string) {
    return this.transition(id, ['pending_cutover', 'promoting', 'promoted'], 'cancelled', {
      failureMessage: reason?.slice(0, 512) ?? null,
    })
  }
  markFailed(id: string, message: string) {
    return this.transition(id, ['pending_cutover', 'promoting', 'promoted'], 'failed', {
      failureMessage: message.slice(0, 512),
    })
  }
  reconcileInterruptedOnBoot() {
    return this.db
      .update(ops)
      .set({
        status: 'cancelled',
        failureMessage: 'interrupted_on_restart',
        updatedAt: new Date().toISOString(),
      })
      .where(active)
      .run().changes
  }
}
