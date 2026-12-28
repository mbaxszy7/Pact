import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { win32 } from 'node:path'

import {
  LEAD_ROLE_ID,
  type SessionControlActionSummary,
  type SessionCheckpoint,
  type WorkspaceTransitionAvailability,
  PROJECT_WORKTREE_LIST_LIMIT,
  type SessionWorktreeStatus,
  type SessionWorktreeSummary,
  type TitlePlaceholderKind,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { refreshNativeSessionMetadata } from './native-presence-metadata.js'
import {
  agentRuns,
  anchoredComments,
  collaborationInputs,
  conversationInputBatches,
  conversationMessages,
  managedWorktreeRoots,
  nativeAgentContexts,
  sessionCatalogRevisions,
  sessionCheckpoints,
  sessions,
  sessionWorktrees,
} from './schema/index.js'
import { deleteWorktreeSearchDocTx, syncWorktreeSearchDocTx } from './search-index-mutations.js'
import {
  recordSessionControlAction,
  updateSessionControlActionSummary,
} from './session-control-queries.js'
import {
  hasActiveForkOperation,
  hasActiveWorkspaceRecovery,
  listAllChildSideChatIds,
} from './session-delete-queries.js'
import { projectSessionTitle } from './session-projection.js'
import { buildResetRoleNativeContextValues } from './session-repository/session-role-queries.js'
import { roleReplacementBlock } from './session-repository/session-settings-mutations.js'
import {
  assertProjectAvailable,
  assertSessionAvailable,
  workspaceArchiveBlocked,
} from './workspace-archive-repository.js'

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

export interface SessionWorktreeLocation {
  layoutVersion: 'legacy' | 'compact-v1' | 'flat-v2'
  managedRoot: string
  checkoutTopLevel: string
}

// Only the unique lookup key is folded. canonical_path retains the exact casing of the scope.
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export interface SessionWorktreeRecord {
  layoutVersion: SessionWorktreeLocation['layoutVersion'] | null
  managedRoot: string | null
  checkoutTopLevel: string | null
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
  location?: SessionWorktreeLocation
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

// The Windows uniqueness key is folded. Recover spelling only from a matching ancestor.
function checkoutSpelling(key: string | null, canonicalPath: string) {
  if (process.platform !== 'win32' || !key) return key
  let path = canonicalPath
  while (pathKey(path) !== key) {
    const parent = win32.dirname(path)
    if (parent === path) return key
    path = parent
  }
  return path
}

function toRecord(row: typeof sessionWorktrees.$inferSelect): SessionWorktreeRecord {
  return {
    id: row.id,
    projectId: row.projectId,
    canonicalPath: row.canonicalPath,
    layoutVersion: row.layoutVersion,
    managedRoot: row.managedRoot,
    checkoutTopLevel: checkoutSpelling(row.checkoutTopLevel, row.canonicalPath),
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

interface WorkspaceTransitionInput {
  sessionId: string
  family: readonly string[]
  generation: number
  assertIdleInTx: () => void
  promotionSource?: 'user' | 'agent' | undefined
  queued?: { id: string; queueRevision: number } | undefined
  onPromotedInTx?: ((branch: string) => void) | undefined
  saveBaseline: () => SessionCheckpoint
}

interface PromotionInput extends WorkspaceTransitionInput {
  target: SessionWorktreeRecord
  copiedDirtyFileCount?: number
}

interface ExitToMainInput extends WorkspaceTransitionInput {
  previous: SessionWorktreeRecord
  projectName: string
  mainBranch: string | null
}

export class SessionWorktreeRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  countActiveProjectWorktrees(projectId: string): number {
    return (
      this.database
        .select({ count: sql<number>`count(*)` })
        .from(sessionWorktrees)
        .where(
          and(eq(sessionWorktrees.projectId, projectId), eq(sessionWorktrees.status, 'active')),
        )
        .get()?.count ?? 0
    )
  }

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

  // Keyset pages include missing/removed rows: their former roots still protect external previews.
  listUnlocatedWorktrees(afterId: string) {
    return this.database
      .select({
        id: sessionWorktrees.id,
        projectId: sessionWorktrees.projectId,
        canonicalPath: sessionWorktrees.canonicalPath,
      })
      .from(sessionWorktrees)
      .where(and(isNull(sessionWorktrees.layoutVersion), gt(sessionWorktrees.id, afterId)))
      .orderBy(sessionWorktrees.id)
      .limit(128)
      .all()
  }

  saveHistoricalLocations(rows: { id: string; location: SessionWorktreeLocation }[]): void {
    this.database.transaction((tx) => {
      for (const { id, location } of rows) {
        tx.update(sessionWorktrees)
          .set({ ...location, checkoutTopLevel: pathKey(location.checkoutTopLevel) })
          .where(and(eq(sessionWorktrees.id, id), isNull(sessionWorktrees.layoutVersion)))
          .run()
      }
    })
  }

  registerManagedRoot(
    rawPath: string,
    canonicalPath: string,
    layoutFamily: SessionWorktreeLocation['layoutVersion'],
  ): void {
    const now = new Date().toISOString()
    // Keep each alias independently so a retargeted junction never drops its earlier destination.
    const rows = [...new Set([pathKey(rawPath), pathKey(canonicalPath)])].map((rootKey) => ({
      rootKey,
      rawPath,
      canonicalPath,
      layoutFamily,
      createdAt: now,
      updatedAt: now,
    }))
    this.database
      .insert(managedWorktreeRoots)
      .values(rows)
      .onConflictDoUpdate({
        target: managedWorktreeRoots.rootKey,
        set: { updatedAt: now },
      })
      .run()
  }

  // One extra row signals that an external worker cannot carry the entire denylist.
  listManagedRoots() {
    return this.database.select().from(managedWorktreeRoots).limit(17).all()
  }

  hasManagedRoot(paths: string[]): boolean {
    return Boolean(
      this.database
        .select({ key: managedWorktreeRoots.rootKey })
        .from(managedWorktreeRoots)
        .where(inArray(managedWorktreeRoots.rootKey, paths.map(pathKey)))
        .limit(1)
        .get(),
    )
  }

  isCheckoutReserved(topLevel: string): boolean {
    return Boolean(
      this.database
        .select({ id: sessionWorktrees.id })
        .from(sessionWorktrees)
        .where(
          and(
            eq(sessionWorktrees.checkoutTopLevel, pathKey(topLevel)),
            sql`${sessionWorktrees.status} <> 'removed'`,
          ),
        )
        .limit(1)
        .get(),
    )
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

  /** Reused for menu projection, admission and the final transaction fence. */
  hasLiveBranch(
    projectId: string,
    branchName: string,
    exceptId: string,
    includeDescendants = false,
  ): boolean {
    return Boolean(
      this.database
        .select({ id: sessionWorktrees.id })
        .from(sessionWorktrees)
        .where(
          and(
            eq(sessionWorktrees.projectId, projectId),
            includeDescendants
              ? sql`(${sessionWorktrees.branchName} = ${branchName} OR instr(${sessionWorktrees.branchName}, ${branchName + '/'}) = 1)`
              : eq(sessionWorktrees.branchName, branchName),
            ne(sessionWorktrees.id, exceptId),
            inArray(sessionWorktrees.status, ['active', 'preserved']),
          ),
        )
        .limit(1)
        .get(),
    )
  }

  renameCreatingBranch(id: string, branchName: string): void {
    if (
      this.database
        .update(sessionWorktrees)
        .set({ branchName })
        .where(and(eq(sessionWorktrees.id, id), eq(sessionWorktrees.status, 'creating')))
        .run().changes !== 1
    )
      throw new SessionWorktreeConflictError('The worktree reservation changed.')
  }

  transitionScope(
    sessionId: string,
    queued?: { id: string; queueRevision: number },
  ): {
    availability: WorkspaceTransitionAvailability
    family: string[]
    generation: number
  } {
    const db = this.database
    const session = db
      .select({
        projectId: sessions.projectId,
        parent: sessions.parentSessionId,
        worktree: sessions.worktreeId,
        generation: sessions.workspaceGeneration,
        status: sessions.status,
        archived: sessions.archivedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    const family = [sessionId]
    const result = (availability: WorkspaceTransitionAvailability) => ({
      availability,
      family,
      generation: session?.generation ?? 0,
    })
    if (!session || session.archived || session.status === 'archived')
      return result('blocked_active_work')
    if (session.parent) return result('blocked_side_chat')
    if (workspaceArchiveBlocked(db, session.projectId, sessionId))
      return result('blocked_active_work')
    if (
      queued &&
      !db.get(sql`SELECT 1 FROM collaboration_inputs WHERE session_id=${sessionId} AND id=${queued.id}
      AND queue_revision=${queued.queueRevision} AND task_id IS NULL AND state='accepted' AND queue_state='queued'`)
    )
      return result('blocked_active_work')
    const empty = this.isSessionEmptyForSwitch(sessionId)
    if (!empty && session.worktree) {
      const wt = db
        .select({ status: sessionWorktrees.status, pending: sessionWorktrees.pendingDeliveryJson })
        .from(sessionWorktrees)
        .where(
          and(
            eq(sessionWorktrees.id, session.worktree),
            eq(sessionWorktrees.projectId, session.projectId),
          ),
        )
        .get()
      if (!wt || wt.status !== 'active' || wt.pending !== null) return result('locked_in_worktree')
    }
    family.push(...listAllChildSideChatIds(db, sessionId))
    if (hasActiveForkOperation(db, sessionId) || hasActiveWorkspaceRecovery(db, sessionId))
      return result('blocked_active_work')
    for (const id of family) {
      if (
        db.get(sql`SELECT 1 FROM collaboration_tasks WHERE session_id=${id} AND active=1
        AND json_extract(state_json,'$.status') IS NOT 'complete' LIMIT 1`)
      )
        return result('blocked_collaboration_task')
      const roles = db
        .select({ id: nativeAgentContexts.roleId })
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, id))
        .all()
      if (
        roleReplacementBlock(
          db,
          id,
          [...new Set([LEAD_ROLE_ID, ...roles.map((r) => r.id)])],
          id === sessionId ? queued?.id : undefined,
        ) ||
        db.get(sql`SELECT 1 FROM agent_runs INDEXED BY agent_runs_native_quit_unsettled_idx
            WHERE session_id=${id} AND fork_source_run_id IS NULL
            AND ((status IN ('starting','running','recovering') AND control_disposition <> 'abandoned')
              OR native_effects_state IN ('pending','unknown')
              OR (dispatch_phase IN ('possibly_sent','accepted','ended') AND native_outcome IS NULL)) LIMIT 1`) ||
        db.get(sql`SELECT 1 FROM native_rebuild_operations WHERE session_id=${id} AND
            (stage IN ('preparing','creating','seeding','unconfirmed') OR native_work_state IN ('pending','unknown')) LIMIT 1`) ||
        db.get(sql`SELECT 1 FROM workspace_write_leases WHERE session_id=${id} LIMIT 1`) ||
        db.get(
          sql`SELECT 1 FROM workspace_change_sets WHERE session_id=${id} AND state='recording' LIMIT 1`,
        ) ||
        db.get(sql`SELECT 1 FROM role_delegations WHERE session_id=${id}
            AND (status IN ('queued_on_turn','approved','awaiting_approval','running')
              OR (status IN ('completed','declined','failed') AND resume_claimed_at IS NULL)) LIMIT 1`)
      )
        return result('blocked_active_work')
    }
    return result(empty ? 'empty_switch' : session.worktree ? 'exit_to_main' : 'promote_from_main')
  }

  promoteFromMain(input: PromotionInput): SessionControlActionSummary {
    return this.database.transaction((tx) => {
      const { sessionId, target } = input
      assertSessionAvailable(tx, sessionId)
      input.assertIdleInTx()
      const scope = this.transitionScope(sessionId, input.queued)
      const current = this.findById(target.id)
      if (
        scope.availability !== 'promote_from_main' ||
        scope.generation !== input.generation ||
        scope.family.length !== input.family.length ||
        scope.family.some((id, i) => id !== input.family[i]) ||
        !current ||
        current.status !== target.status ||
        current.canonicalPath !== target.canonicalPath ||
        current.branchName !== target.branchName ||
        current.baseRef !== target.baseRef ||
        current.baseCommitOid !== target.baseCommitOid ||
        current.pendingDelivery ||
        (current.status !== 'creating' && current.status !== 'preserved') ||
        this.findActiveOwnerSession(target.id)
      )
        throw new SessionWorktreeConflictError(
          'The Session or its workspace changed during promotion.',
        )
      if (current.status === 'creating')
        this.activateAndBindToSession({
          sessionId,
          worktreeId: target.id,
          canonicalPath: target.canonicalPath,
          branchName: target.branchName,
          baseCommitOid: target.baseCommitOid,
          requireEmptySession: false,
        })
      else
        this.attachPreservedToSession({
          sessionId,
          worktreeId: target.id,
          requireEmptySession: false,
        })
      return this.finishWorkspaceTransition(tx, input)
    })
  }

  hasOtherSessionReference(worktreeId: string, excludeSessionId: string): boolean {
    return Boolean(
      this.database
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.worktreeId, worktreeId), ne(sessions.id, excludeSessionId)))
        .limit(1)
        .get(),
    )
  }

  exitToMain(input: ExitToMainInput): SessionControlActionSummary {
    return this.database.transaction((tx) => {
      const { sessionId, previous } = input
      assertSessionAvailable(tx, sessionId)
      input.assertIdleInTx()
      const scope = this.transitionScope(sessionId, input.queued)
      const current = this.findForSession(sessionId)
      if (
        scope.availability !== 'exit_to_main' ||
        scope.generation !== input.generation ||
        scope.family.length !== input.family.length ||
        scope.family.some((id, i) => id !== input.family[i]) ||
        !current ||
        current.id !== previous.id ||
        current.projectId !== previous.projectId ||
        current.canonicalPath !== previous.canonicalPath ||
        current.checkoutTopLevel !== previous.checkoutTopLevel ||
        current.layoutVersion !== previous.layoutVersion ||
        current.managedRoot !== previous.managedRoot ||
        current.branchName !== previous.branchName ||
        current.baseCommitOid !== previous.baseCommitOid ||
        current.baseRef !== previous.baseRef
      )
        throw new SessionWorktreeConflictError('The Session or its worktree changed during exit.')
      const now = new Date().toISOString()
      tx.update(sessions)
        .set({ worktreeId: null, updatedAt: now })
        .where(eq(sessions.id, sessionId))
        .run()
      tx.update(sessionWorktrees)
        .set({ status: 'preserved', updatedAt: now })
        .where(eq(sessionWorktrees.id, previous.id))
        .run()
      syncWorktreeSearchDocTx(tx, previous.id)
      bumpRevision(tx)
      return this.finishWorkspaceTransition(tx, input)
    })
  }

  finalizeRemovedExitWorktree(
    worktreeId: string,
    actionId: string,
  ): SessionControlActionSummary | undefined {
    return this.database.transaction((tx) => {
      const record = this.findById(worktreeId)
      if (record?.status !== 'preserved' || this.hasBoundSession(worktreeId)) return undefined
      const updated = updateSessionControlActionSummary(tx, actionId, ({ kind, summary }) =>
        kind === 'exit_worktree' &&
        summary.worktreeId === worktreeId &&
        summary.worktreeExitDisposition === 'kept'
          ? { ...summary, worktreeExitDisposition: 'removed' }
          : undefined,
      )
      if (!updated) return undefined
      this.updateStatus(worktreeId, 'removed', {
        removedAt: new Date().toISOString(),
        bumpCatalog: true,
      })
      return updated
    })
  }

  private finishWorkspaceTransition(
    tx: PactDrizzleDatabase,
    input: PromotionInput | ExitToMainInput,
  ): SessionControlActionSummary {
    const exit = 'previous' in input ? input : undefined
    const target = 'target' in input ? input.target : input.previous
    const { sessionId } = input
    const now = new Date().toISOString()
    for (const id of input.family) {
      tx.update(sessions)
        .set({ workspaceGeneration: sql`${sessions.workspaceGeneration}+1`, updatedAt: now })
        .where(eq(sessions.id, id))
        .run()
      // Keep monotonic binding generations so late callbacks cannot revive a thread in the previous workspace.
      const contexts = tx
        .select({
          roleId: nativeAgentContexts.roleId,
          agentId: nativeAgentContexts.agentId,
          generation: nativeAgentContexts.bindingGeneration,
        })
        .from(nativeAgentContexts)
        .where(eq(nativeAgentContexts.sessionId, id))
        .all()
      for (const ctx of contexts)
        tx.update(nativeAgentContexts)
          .set(buildResetRoleNativeContextValues(ctx.agentId, ctx.generation + 1, now))
          .where(
            and(eq(nativeAgentContexts.sessionId, id), eq(nativeAgentContexts.roleId, ctx.roleId)),
          )
          .run()
      refreshNativeSessionMetadata(tx, id)
    }
    const baseline = input.saveBaseline()
    if (
      baseline.sessionId !== sessionId ||
      baseline.workspaceGeneration !== input.generation + 1 ||
      baseline.kind !== 'task_baseline'
    )
      throw new SessionWorktreeConflictError(
        'The destination baseline does not match the new workspace.',
      )
    const latestVisible = (leadOnly: boolean) =>
      tx
        .select({ id: conversationMessages.id, runId: conversationMessages.runId })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.sessionId, sessionId),
            eq(conversationMessages.isVisible, true),
            leadOnly
              ? and(
                  eq(conversationMessages.role, 'assistant'),
                  isNull(conversationMessages.delegationId),
                  isNull(conversationMessages.fanoutBatchId),
                  sql`coalesce(${conversationMessages.roleId}, ${LEAD_ROLE_ID}) = ${LEAD_ROLE_ID}`,
                )
              : inArray(conversationMessages.role, ['user', 'assistant']),
          ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .limit(1)
        .get()
    const lead = latestVisible(true)
    const anchor = lead ?? latestVisible(false)
    const title = exit ? (exit.mainBranch ?? exit.projectName) : target.branchName
    input.onPromotedInTx?.(title)
    const actionId = randomUUID()
    return recordSessionControlAction(tx, {
      id: actionId,
      sourceSessionId: sessionId,
      sourceRunId: lead?.runId ?? null,
      sourceMessageId: anchor?.id ?? null,
      nativeCallId: actionId,
      kind: exit ? 'exit_worktree' : 'enter_worktree',
      status: 'completed',
      targetProjectId: target.projectId,
      targetSessionId: null,
      targetSessionTitle: title,
      crossProject: false,
      hopDepth: 0,
      createdAt: now,
      summary: {
        worktreeId: target.id,
        worktreeAttached: !exit,
        ...(exit ? { mainBranch: exit.mainBranch, worktreeExitDisposition: 'kept' as const } : {}),
        worktreeBranch: target.branchName,
        worktreeBaseRef: target.baseRef,
        ...('copiedDirtyFileCount' in input &&
        input.copiedDirtyFileCount &&
        input.copiedDirtyFileCount > 0
          ? { copiedDirtyFileCount: input.copiedDirtyFileCount }
          : {}),
        promotionSource: input.promotionSource ?? 'user',
      },
    })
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
          ...(input.location
            ? { ...input.location, checkoutTopLevel: pathKey(input.location.checkoutTopLevel) }
            : {}),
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
