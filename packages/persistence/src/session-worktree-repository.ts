import { and, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm'

import {
  PROJECT_WORKTREE_LIST_LIMIT,
  type SessionWorktreeStatus,
  type SessionWorktreeSummary,
  type TitlePlaceholderKind,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  agentRuns,
  anchoredComments,
  collaborationInputs,
  conversationInputBatches,
  conversationMessages,
  nativeAgentContexts,
  sessionCatalogRevisions,
  sessionCheckpoints,
  sessions,
  sessionWorktrees,
} from './schema/index.js'
import { deleteWorktreeSearchDocTx, syncWorktreeSearchDocTx } from './search-index-mutations.js'
import { projectSessionTitle } from './session-projection.js'
import { assertProjectAvailable, assertSessionAvailable } from './workspace-archive-repository.js'

export class SessionWorktreeConflictError extends Error {
  constructor(
    message: string,
    readonly presentation?: {
      messageKey: string
      messageParams?: Record<string, string>
    },
  ) {
    super(message)
    this.name = 'SessionWorktreeConflictError'
  }
}

export interface SessionWorktreeMergeReceipt {
  preMergeBaseOid: string
  mergedCommitOid: string
  mergedWorktreeHeadOid: string | null
  mergedAt: string
}

export interface SessionWorktreePendingDelivery {
  operationId: string
  kind: 'squash' | 'undo'
  targetRef: string
  baseRef: string
  oldOid: string
  newOid: string
  mainRoot: string
  mainGitDir: string
  worktreeHeadOid: string | null
  previousMerge: SessionWorktreeMergeReceipt | null
  startedAt: string
}

export interface SessionWorktreeRecord {
  id: string
  projectId: string
  canonicalPath: string
  branchName: string
  baseRef: string
  baseCommitOid: string | null
  preMergeBaseOid: string | null
  mergedCommitOid: string | null
  mergedWorktreeHeadOid: string | null
  mergedAt: string | null
  lastMainDeliveryAt: string | null
  previousMerge: SessionWorktreeMergeReceipt | null
  pendingDelivery: SessionWorktreePendingDelivery | null
  status: SessionWorktreeStatus
  createdAt: string
  updatedAt: string
  removedAt: string | null
}

export interface ProjectWorktreeOwnershipRecord extends SessionWorktreeRecord {
  activeSessionId: string | null
  activeSessionTitle: string | null
  activeSessionTitlePlaceholderKind?: TitlePlaceholderKind | undefined
}

export interface CreateSessionWorktreeRecordInput {
  id: string
  projectId: string
  canonicalPath: string
  branchName: string
  baseRef: string
  baseCommitOid: string | null
  createdAt: string
}

export function toSessionWorktreeSummary(row: {
  id: string
  branchName: string
  baseRef: string
  canonicalPath: string
  status: SessionWorktreeStatus
  mergedCommitOid?: string | null | undefined
  mergedAt?: string | null | undefined
}): SessionWorktreeSummary {
  return {
    id: row.id,
    branchName: row.branchName,
    baseRef: row.baseRef,
    canonicalPath: row.canonicalPath,
    status: row.status,
    ...(row.mergedCommitOid ? { mergedCommitOid: row.mergedCommitOid } : {}),
    ...(row.mergedAt ? { mergedAt: row.mergedAt } : {}),
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function maxIsoTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): string | null {
  if (!a) return b ?? null
  if (!b) return a
  return a >= b ? a : b
}

function parseMergeReceipt(raw: unknown): SessionWorktreeMergeReceipt | null {
  if (!isPlainRecord(raw)) return null
  if (
    typeof raw['preMergeBaseOid'] !== 'string' ||
    typeof raw['mergedCommitOid'] !== 'string' ||
    typeof raw['mergedAt'] !== 'string'
  ) {
    return null
  }
  const wtHead = raw['mergedWorktreeHeadOid']
  return {
    preMergeBaseOid: raw['preMergeBaseOid'],
    mergedCommitOid: raw['mergedCommitOid'],
    mergedWorktreeHeadOid: typeof wtHead === 'string' ? wtHead : null,
    mergedAt: raw['mergedAt'],
  }
}

function parseMergeReceiptJson(raw: string | null | undefined): SessionWorktreeMergeReceipt | null {
  if (!raw) return null
  try {
    return parseMergeReceipt(JSON.parse(raw))
  } catch {
    return null
  }
}

function parsePendingDeliveryJson(
  raw: string | null | undefined,
): SessionWorktreePendingDelivery | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) return null
    const kind = parsed['kind']
    if (kind !== 'squash' && kind !== 'undo') return null
    if (
      typeof parsed['targetRef'] !== 'string' ||
      typeof parsed['baseRef'] !== 'string' ||
      typeof parsed['oldOid'] !== 'string' ||
      typeof parsed['newOid'] !== 'string' ||
      typeof parsed['mainRoot'] !== 'string' ||
      typeof parsed['mainGitDir'] !== 'string' ||
      typeof parsed['startedAt'] !== 'string'
    ) {
      return null
    }
    const wtHead = parsed['worktreeHeadOid']
    const opId =
      typeof parsed['operationId'] === 'string' ? parsed['operationId'] : parsed['startedAt']
    return {
      operationId: opId,
      kind,
      targetRef: parsed['targetRef'],
      baseRef: parsed['baseRef'],
      oldOid: parsed['oldOid'],
      newOid: parsed['newOid'],
      mainRoot: parsed['mainRoot'],
      mainGitDir: parsed['mainGitDir'],
      worktreeHeadOid: typeof wtHead === 'string' ? wtHead : null,
      previousMerge: parseMergeReceipt(parsed['previousMerge']),
      startedAt: parsed['startedAt'],
    }
  } catch {
    return null
  }
}

function toRecord(row: typeof sessionWorktrees.$inferSelect): SessionWorktreeRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    canonicalPath: row.canonicalPath,
    branchName: row.branchName,
    baseRef: row.baseRef,
    baseCommitOid: row.baseCommitOid ?? null,
    preMergeBaseOid: row.preMergeBaseOid ?? null,
    mergedCommitOid: row.mergedCommitOid ?? null,
    mergedWorktreeHeadOid: row.mergedWorktreeHeadOid ?? null,
    mergedAt: row.mergedAt ?? null,
    lastMainDeliveryAt: row.lastMainDeliveryAt ?? null,
    previousMerge: parseMergeReceiptJson(row.previousMergeJson),
    pendingDelivery: parsePendingDeliveryJson(row.pendingDeliveryJson),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    removedAt: row.removedAt ?? null,
  }
}

function bumpRevision(tx: Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]): void {
  tx.update(sessionCatalogRevisions)
    .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
    .where(eq(sessionCatalogRevisions.id, 1))
    .run()
}

function assertSessionEmptyTx(
  tx: Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0],
  sessionId: string,
): void {
  const hasMessage = tx
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(eq(conversationMessages.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasMessage) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after messages have been sent in this Session.',
    )
  }
  const hasRun = tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(eq(agentRuns.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasRun) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after an agent task has started in this Session.',
    )
  }
  const hasNativeContext = tx
    .select({ sessionId: nativeAgentContexts.sessionId })
    .from(nativeAgentContexts)
    .where(eq(nativeAgentContexts.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasNativeContext) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after native agent context has been initialized.',
    )
  }
  const hasCheckpoint = tx
    .select({ id: sessionCheckpoints.id })
    .from(sessionCheckpoints)
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasCheckpoint) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after workspace checkpoints exist for this Session.',
    )
  }
  const hasSideChat = tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.parentSessionId, sessionId))
    .limit(1)
    .get()
  if (hasSideChat) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after side chats have been created for this Session.',
    )
  }
  const hasInput = tx
    .select({ id: collaborationInputs.id })
    .from(collaborationInputs)
    .where(eq(collaborationInputs.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasInput) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed while inputs exist for this Session.',
    )
  }
  const hasInputBatch = tx
    .select({ id: conversationInputBatches.id })
    .from(conversationInputBatches)
    .where(eq(conversationInputBatches.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasInputBatch) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed while input batches exist for this Session.',
    )
  }
  const hasComment = tx
    .select({ id: anchoredComments.id })
    .from(anchoredComments)
    .where(eq(anchoredComments.sessionId, sessionId))
    .limit(1)
    .get()
  if (hasComment) {
    throw new SessionWorktreeConflictError(
      'Workspace cannot be changed after anchored comments exist for this Session.',
    )
  }
}

export class SessionWorktreeRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  findById(worktreeId: string): SessionWorktreeRecord | undefined {
    const row = this.database
      .select()
      .from(sessionWorktrees)
      .where(eq(sessionWorktrees.id, worktreeId))
      .get()
    return row ? toRecord(row) : undefined
  }

  /** Resolves the worktree for a main session or inherited from its parent session for a side chat. */
  findForSession(
    sessionId: string,
    options?: { includeRemoved?: boolean },
  ): SessionWorktreeRecord | undefined {
    const session = this.database
      .select({
        parentSessionId: sessions.parentSessionId,
        worktreeId: sessions.worktreeId,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!session) return undefined
    let worktreeId = session.worktreeId
    if (!worktreeId && session.parentSessionId) {
      worktreeId =
        this.database
          .select({ worktreeId: sessions.worktreeId })
          .from(sessions)
          .where(eq(sessions.id, session.parentSessionId))
          .get()?.worktreeId ?? null
    }
    if (!worktreeId) return undefined
    const row = this.database
      .select()
      .from(sessionWorktrees)
      .where(
        options?.includeRemoved
          ? eq(sessionWorktrees.id, worktreeId)
          : and(eq(sessionWorktrees.id, worktreeId), ne(sessionWorktrees.status, 'removed')),
      )
      .get()
    return row ? toRecord(row) : undefined
  }

  findActiveOwnerSession(worktreeId: string): { sessionId: string; title: string } | undefined {
    const row = this.database
      .select({ sessionId: sessions.id, title: sessions.title })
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
    return row ? { sessionId: row.sessionId, title: row.title } : undefined
  }

  listForProject(projectId: string): ProjectWorktreeOwnershipRecord[] {
    const rows = this.database
      .select({
        worktree: sessionWorktrees,
        activeSessionId: sessions.id,
        activeSessionTitle: sessions.title,
        activeSessionTitleSource: sessions.titleSource,
      })
      .from(sessionWorktrees)
      .leftJoin(
        sessions,
        and(
          eq(sessions.worktreeId, sessionWorktrees.id),
          isNull(sessions.parentSessionId),
          isNull(sessions.archivedAt),
          ne(sessions.status, 'archived'),
        ),
      )
      .where(
        and(
          eq(sessionWorktrees.projectId, projectId),
          inArray(sessionWorktrees.status, [
            'active',
            'preserved',
            'missing',
            'creating',
            'removing',
          ]),
        ),
      )
      .orderBy(
        sql`CASE WHEN ${sessionWorktrees.status} IN ('active', 'preserved') THEN 0 WHEN ${sessionWorktrees.status} = 'missing' THEN 1 ELSE 2 END`,
        desc(sessionWorktrees.updatedAt),
        desc(sessionWorktrees.id),
      )
      .limit(PROJECT_WORKTREE_LIST_LIMIT)
      .all()

    return rows.map((row) => {
      const projected =
        row.activeSessionTitle && row.activeSessionTitleSource
          ? projectSessionTitle(row.activeSessionTitle, row.activeSessionTitleSource, 'session')
          : undefined
      return Object.assign(toRecord(row.worktree), {
        activeSessionId: row.activeSessionId ?? null,
        activeSessionTitle: projected?.title ?? row.activeSessionTitle ?? null,
        ...(projected?.titlePlaceholderKind
          ? { activeSessionTitlePlaceholderKind: projected.titlePlaceholderKind }
          : {}),
      })
    })
  }

  listReconcileCandidates(): SessionWorktreeRecord[] {
    return this.database
      .select()
      .from(sessionWorktrees)
      .where(inArray(sessionWorktrees.status, ['creating', 'active', 'preserved', 'removing']))
      .limit(512)
      .all()
      .map(toRecord)
  }

  isSessionEmptyForSwitch(sessionId: string): boolean {
    try {
      this.database.transaction((tx) => {
        assertSessionAvailable(tx, sessionId)
        const target = tx
          .select({ parentSessionId: sessions.parentSessionId })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .get()
        if (!target || target.parentSessionId) {
          throw new SessionWorktreeConflictError(
            'Side chats inherit their parent session workspace.',
          )
        }
        assertSessionEmptyTx(tx, sessionId)
      })
      return true
    } catch {
      return false
    }
  }

  /** Persists a `'creating'` reservation before touching Git/filesystem so crash recovery can clean it up. */
  beginCreate(input: CreateSessionWorktreeRecordInput): SessionWorktreeRecord {
    return this.database.transaction((tx) => {
      assertProjectAvailable(tx, input.projectId)
      tx.insert(sessionWorktrees)
        .values({
          id: input.id,
          projectId: input.projectId,
          canonicalPath: input.canonicalPath,
          branchName: input.branchName,
          baseRef: input.baseRef,
          baseCommitOid: input.baseCommitOid,
          status: 'creating',
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
          removedAt: null,
        })
        .run()
      const created = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, input.id))
        .get()
      if (!created) throw new Error('Worktree reservation could not be saved.')
      return toRecord(created)
    })
  }

  /** Deletes an unreferenced `'creating'` row after a failed Git creation attempt. */
  hasBoundSession(worktreeId: string): boolean {
    return Boolean(
      this.database
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.worktreeId, worktreeId))
        .limit(1)
        .get(),
    )
  }

  abortUnboundCreating(worktreeId: string): void {
    this.database.transaction((tx) => {
      const bound = tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.worktreeId, worktreeId))
        .limit(1)
        .get()
      if (bound) return
      tx.delete(sessionWorktrees)
        .where(and(eq(sessionWorktrees.id, worktreeId), eq(sessionWorktrees.status, 'creating')))
        .run()
      deleteWorktreeSearchDocTx(tx, worktreeId)
    })
  }

  /**
   * Atomically activates a newly created worktree (`creating` -> `active`), binds it to an empty
   * root session (releasing any previously bound worktree on that empty session to `preserved`),
   * and updates canonical path / branch metadata if finalized after checkout.
   */
  activateAndBindToSession(input: {
    worktreeId: string
    sessionId: string
    canonicalPath: string
    branchName: string
    baseCommitOid: string | null
    requireEmptySession: boolean
    assertIdleInTx?: (() => void) | undefined
  }): SessionWorktreeRecord {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      assertSessionAvailable(tx, input.sessionId)
      const session = tx
        .select({
          id: sessions.id,
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          worktreeId: sessions.worktreeId,
        })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (!session) throw new SessionWorktreeConflictError('Session does not exist.')
      if (session.parentSessionId) {
        throw new SessionWorktreeConflictError('Side chats inherit their parent session workspace.')
      }
      if (input.requireEmptySession) {
        assertSessionEmptyTx(tx, input.sessionId)
        input.assertIdleInTx?.()
      }

      const worktree = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .get()
      if (!worktree || worktree.projectId !== session.projectId) {
        throw new SessionWorktreeConflictError(
          'This worktree does not belong to the Session’s Project.',
        )
      }
      if (worktree.status !== 'creating') {
        throw new SessionWorktreeConflictError('This worktree is no longer available to activate.')
      }

      const previousWorktreeId = session.worktreeId
      if (previousWorktreeId && previousWorktreeId !== input.worktreeId) {
        tx.update(sessionWorktrees)
          .set({ status: 'preserved', updatedAt: now })
          .where(
            and(eq(sessionWorktrees.id, previousWorktreeId), eq(sessionWorktrees.status, 'active')),
          )
          .run()
      }

      tx.update(sessionWorktrees)
        .set({
          canonicalPath: input.canonicalPath,
          branchName: input.branchName,
          baseCommitOid: input.baseCommitOid,
          status: 'active',
          updatedAt: now,
        })
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .run()

      tx.update(sessions)
        .set({ worktreeId: input.worktreeId, updatedAt: now })
        .where(eq(sessions.id, input.sessionId))
        .run()

      if (previousWorktreeId && previousWorktreeId !== input.worktreeId) {
        syncWorktreeSearchDocTx(tx, previousWorktreeId)
      }
      syncWorktreeSearchDocTx(tx, input.worktreeId)
      bumpRevision(tx)
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .get()
      if (!updated) throw new Error('Activated worktree could not be reloaded.')
      return toRecord(updated)
    })
  }

  /**
   * Atomically attaches a `preserved` worktree to an empty root session while enforcing 1:1 active
   * worktree exclusivity.
   */
  attachPreservedToSession(input: {
    worktreeId: string
    sessionId: string
    requireEmptySession: boolean
    assertIdleInTx?: (() => void) | undefined
  }): SessionWorktreeRecord {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      assertSessionAvailable(tx, input.sessionId)
      const session = tx
        .select({
          id: sessions.id,
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          worktreeId: sessions.worktreeId,
        })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (!session) throw new SessionWorktreeConflictError('Session does not exist.')
      if (session.parentSessionId) {
        throw new SessionWorktreeConflictError('Side chats inherit their parent session workspace.')
      }
      if (input.requireEmptySession) {
        assertSessionEmptyTx(tx, input.sessionId)
        input.assertIdleInTx?.()
      }

      const worktree = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .get()
      if (!worktree || worktree.projectId !== session.projectId) {
        throw new SessionWorktreeConflictError(
          'This worktree does not belong to the Session’s Project.',
        )
      }

      const activeOwner = tx
        .select({ id: sessions.id, title: sessions.title })
        .from(sessions)
        .where(
          and(
            eq(sessions.worktreeId, input.worktreeId),
            isNull(sessions.parentSessionId),
            isNull(sessions.archivedAt),
            ne(sessions.status, 'archived'),
            ne(sessions.id, input.sessionId),
          ),
        )
        .limit(1)
        .get()
      if (activeOwner) {
        throw new SessionWorktreeConflictError(
          `This worktree is currently in use by “${activeOwner.title}”.`,
        )
      }
      if (
        worktree.status !== 'preserved' &&
        !(worktree.status === 'active' && session.worktreeId === worktree.id)
      ) {
        throw new SessionWorktreeConflictError(
          worktree.status === 'missing'
            ? 'This worktree directory is missing on disk and cannot be reused.'
            : 'This worktree is not available for reuse.',
        )
      }

      const previousWorktreeId = session.worktreeId
      if (previousWorktreeId && previousWorktreeId !== input.worktreeId) {
        tx.update(sessionWorktrees)
          .set({ status: 'preserved', updatedAt: now })
          .where(
            and(eq(sessionWorktrees.id, previousWorktreeId), eq(sessionWorktrees.status, 'active')),
          )
          .run()
      }

      tx.update(sessionWorktrees)
        .set({ status: 'active', updatedAt: now })
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .run()

      tx.update(sessions)
        .set({ worktreeId: input.worktreeId, updatedAt: now })
        .where(eq(sessions.id, input.sessionId))
        .run()

      if (previousWorktreeId && previousWorktreeId !== input.worktreeId) {
        syncWorktreeSearchDocTx(tx, previousWorktreeId)
      }
      syncWorktreeSearchDocTx(tx, input.worktreeId)
      bumpRevision(tx)
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, input.worktreeId))
        .get()
      if (!updated) throw new Error('Attached worktree could not be reloaded.')
      return toRecord(updated)
    })
  }

  /** Switches an empty root session back to the Project's main directory, marking any bound worktree `preserved`. */
  unbindEmptySessionToMain(
    sessionId: string,
    assertIdleInTx?: () => void,
  ): SessionWorktreeRecord | undefined {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      assertSessionAvailable(tx, sessionId)
      const session = tx
        .select({
          id: sessions.id,
          parentSessionId: sessions.parentSessionId,
          worktreeId: sessions.worktreeId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      if (!session) throw new SessionWorktreeConflictError('Session does not exist.')
      if (session.parentSessionId) {
        throw new SessionWorktreeConflictError('Side chats inherit their parent session workspace.')
      }
      assertSessionEmptyTx(tx, sessionId)
      assertIdleInTx?.()
      if (!session.worktreeId) return undefined

      const previous = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, session.worktreeId))
        .get()

      tx.update(sessions)
        .set({ worktreeId: null, updatedAt: now })
        .where(eq(sessions.id, sessionId))
        .run()

      if (previous && previous.status === 'active') {
        tx.update(sessionWorktrees)
          .set({ status: 'preserved', updatedAt: now })
          .where(eq(sessionWorktrees.id, previous.id))
          .run()
      }
      if (previous) syncWorktreeSearchDocTx(tx, previous.id)
      bumpRevision(tx)
      return previous ? toRecord(previous) : undefined
    })
  }

  updateStatus(
    worktreeId: string,
    status: SessionWorktreeStatus,
    options?: {
      canonicalPath?: string
      branchName?: string
      removedAt?: string | null
      bumpCatalog?: boolean
    },
  ): SessionWorktreeRecord | undefined {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      const existing = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      if (!existing) return undefined
      tx.update(sessionWorktrees)
        .set({
          status,
          ...(options?.canonicalPath !== undefined ? { canonicalPath: options.canonicalPath } : {}),
          ...(options?.branchName !== undefined ? { branchName: options.branchName } : {}),
          ...(options?.removedAt !== undefined ? { removedAt: options.removedAt } : {}),
          updatedAt: now,
        })
        .where(eq(sessionWorktrees.id, worktreeId))
        .run()
      syncWorktreeSearchDocTx(tx, worktreeId)
      if (options?.bumpCatalog) bumpRevision(tx)
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      return updated ? toRecord(updated) : undefined
    })
  }

  setPendingDelivery(
    worktreeId: string,
    pending: SessionWorktreePendingDelivery | null,
    expectedOperationId?: string,
  ): SessionWorktreeRecord | undefined {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      const existing = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      if (!existing) return undefined
      if (expectedOperationId !== undefined) {
        const currentPending = parsePendingDeliveryJson(existing.pendingDeliveryJson)
        if (!currentPending || currentPending.operationId !== expectedOperationId) {
          return toRecord(existing)
        }
      }
      tx.update(sessionWorktrees)
        .set({
          pendingDeliveryJson: pending ? JSON.stringify(pending) : null,
          updatedAt: now,
        })
        .where(eq(sessionWorktrees.id, worktreeId))
        .run()
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      return updated ? toRecord(updated) : undefined
    })
  }

  recordMergeResult(
    worktreeId: string,
    merge: {
      preMergeBaseOid: string
      mergedCommitOid: string
      mergedWorktreeHeadOid: string | null
      mergedAt: string
      previousMerge?: SessionWorktreeMergeReceipt | null
      expectedPendingOperationId?: string
    },
  ): SessionWorktreeRecord | undefined {
    return this.database.transaction((tx) => {
      const existing = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      if (!existing) return undefined
      if (merge.expectedPendingOperationId !== undefined) {
        const currentPending = parsePendingDeliveryJson(existing.pendingDeliveryJson)
        if (!currentPending || currentPending.operationId !== merge.expectedPendingOperationId) {
          return toRecord(existing)
        }
      }
      const priorReceipt: SessionWorktreeMergeReceipt | null =
        merge.previousMerge !== undefined
          ? merge.previousMerge
          : existing.preMergeBaseOid && existing.mergedCommitOid && existing.mergedAt
            ? {
                preMergeBaseOid: existing.preMergeBaseOid,
                mergedCommitOid: existing.mergedCommitOid,
                mergedWorktreeHeadOid: existing.mergedWorktreeHeadOid ?? null,
                mergedAt: existing.mergedAt,
              }
            : null
      const lastMainDeliveryAt = maxIsoTimestamp(
        maxIsoTimestamp(existing.lastMainDeliveryAt, existing.mergedAt),
        merge.mergedAt,
      )
      tx.update(sessionWorktrees)
        .set({
          preMergeBaseOid: merge.preMergeBaseOid,
          mergedCommitOid: merge.mergedCommitOid,
          mergedWorktreeHeadOid: merge.mergedWorktreeHeadOid,
          mergedAt: merge.mergedAt,
          lastMainDeliveryAt,
          previousMergeJson: priorReceipt ? JSON.stringify(priorReceipt) : null,
          pendingDeliveryJson: null,
          updatedAt: merge.mergedAt,
        })
        .where(eq(sessionWorktrees.id, worktreeId))
        .run()
      bumpRevision(tx)
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      return updated ? toRecord(updated) : undefined
    })
  }

  clearMergeResult(
    worktreeId: string,
    options?: {
      restorePreviousMerge?: SessionWorktreeMergeReceipt | null
      expectedPendingOperationId?: string
      deliveredAt?: string
    },
  ): SessionWorktreeRecord | undefined {
    const now = new Date().toISOString()
    return this.database.transaction((tx) => {
      const existing = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      if (!existing) return undefined
      if (options?.expectedPendingOperationId !== undefined) {
        const currentPending = parsePendingDeliveryJson(existing.pendingDeliveryJson)
        if (!currentPending || currentPending.operationId !== options.expectedPendingOperationId) {
          return toRecord(existing)
        }
      }
      const restored =
        options?.restorePreviousMerge !== undefined
          ? options.restorePreviousMerge
          : parseMergeReceiptJson(existing.previousMergeJson)
      const lastMainDeliveryAt = maxIsoTimestamp(
        maxIsoTimestamp(existing.lastMainDeliveryAt, existing.mergedAt),
        options?.deliveredAt ?? now,
      )
      tx.update(sessionWorktrees)
        .set({
          preMergeBaseOid: restored?.preMergeBaseOid ?? null,
          mergedCommitOid: restored?.mergedCommitOid ?? null,
          mergedWorktreeHeadOid: restored?.mergedWorktreeHeadOid ?? null,
          mergedAt: restored?.mergedAt ?? null,
          lastMainDeliveryAt,
          previousMergeJson: null,
          pendingDeliveryJson: null,
          updatedAt: now,
        })
        .where(eq(sessionWorktrees.id, worktreeId))
        .run()
      bumpRevision(tx)
      const updated = tx
        .select()
        .from(sessionWorktrees)
        .where(eq(sessionWorktrees.id, worktreeId))
        .get()
      return updated ? toRecord(updated) : undefined
    })
  }
}
