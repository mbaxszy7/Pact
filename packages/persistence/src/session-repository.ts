import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import type {
  CollaborationSession,
  DefaultSessionSettings,
  SessionRole,
  SessionSettings,
  SessionSettingsSavePayload,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SessionCatalogChange,
  SessionCatalogCursor,
  SessionCatalogPage,
  SessionPinInput,
  SessionSidebarHiddenInput,
  NativeSessionRow,
  NativeSessionOpenInput,
  NativeJumpListSuppressionInput,
  SessionPage,
  SessionPageInput,
  SessionPageScope,
  SessionPageCursor,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionMembership,
  SessionMembershipInput,
  LocateSessionNavigationInput,
  LocatedSessionNavigation,
  SessionCreationState,
  SessionCreationStateInput,
  CreateSessionGroupInput,
  UpdateSessionGroupInput,
  MoveSessionGroupInput,
  DissolveSessionGroupInput,
  SetSessionGroupInput,
  SessionGroupMutation,
  ListSideChatsInput,
  ListSideChatsPage,
  SideChatCursor,
  SideChatSummary,
  SessionWorktreeSummary,
  WriteApprovalGrant,
} from '@pact/contracts'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInSessionAdvisorRole,
  defaultLeadPermissionMode,
  LEAD_ROLE_ID,
  SESSION_CATALOG_PAGE_BYTES,
  SESSION_CATALOG_PAGE_ITEMS,
  sessionPermissionModeSchema,
  sessionSettingsSavePayloadSchema,
  SIDE_CHAT_LIST_PAGE_BYTES,
  SIDE_CHAT_LIST_PAGE_ITEMS,
  sideChatAnchorSchema,
  writeApprovalGrantSchema,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import {
  readEffectiveDefaultPermissionModeTx,
  saveProjectOverrideTx,
  SessionPermissionConfirmationError,
} from './default-session-settings-repository.js'
import {
  liveProjects,
  liveRootSessions,
  liveSessions,
  liveSideChatsOf,
  sidebarVisibleSessions,
} from './live-predicates.js'
import {
  refreshNativeSessionMetadata,
  updateSessionNativeMetadata,
} from './native-presence-metadata.js'
import {
  agentRuns,
  collaborationInputs,
  collaborationTasks,
  conversationInputBatches,
  conversationMessages,
  nativeForkIntents,
  nativeRebuildOperations,
  roleDelegations,
  sessionCatalogRevisions,
  sessionRoles,
  sessionSettingsRevisions,
  sessionWorktrees,
  sessions,
  sessionForkOperations,
  nativeAgentContexts,
  projects,
  nativePresenceMetadata,
  sessionOpenOperations,
  sessionGroups,
  sessionGroupMembers,
} from './schema/index.js'
import {
  syncSessionArchiveFlagTx,
  syncSessionSearchDocTx,
  syncWorktreeSearchDocTx,
} from './search-index-mutations.js'
import { isRetiredAgentRecoverySettled } from './session-issues.js'
import {
  deriveSessionActivity,
  hasUnreadSessionMessage,
  projectSessionTitle,
  type LatestRunActivity,
} from './session-projection.js'
import {
  bumpCatalogRevision,
  createSessionGroup as createSessionGroupQuery,
  dissolveIfSidebarEmpty,
  dissolveSessionGroup as dissolveSessionGroupQuery,
  locateSessionNavigation as locateSessionNavigationQuery,
  moveSessionGroup as moveSessionGroupQuery,
  navigationCursor,
  readCatalogRevision,
  readGroupRevision,
  readSessionCreationState as readSessionCreationStateQuery,
  readSessionGroup as readSessionGroupQuery,
  readSessionGroups as readSessionGroupsQuery,
  readSessionMembership as readSessionMembershipQuery,
  sameScope,
  setSessionGroup as setSessionGroupQuery,
  shiftMembers,
  StaleSessionGroupError,
  type SessionGroupHost,
  updateSessionGroup as updateSessionGroupQuery,
} from './session-repository/session-group-queries.js'
import {
  hasPinnedSessionsTx,
  pinnedRootSessionsPredicate,
  SessionPinLimitError,
  setSessionPinned as setSessionPinnedQuery,
} from './session-repository/session-pin-queries.js'
import {
  applySessionRoleReconciliationTx,
  parseWriteApprovalGrants,
  planSessionRoleReconciliation,
  readActiveSessionRolesMapTx,
  resetRoleNativeContextForCliSwitch,
  toSessionRole,
} from './session-repository/session-role-queries.js'
import {
  SessionWorktreeConflictError,
  toSessionWorktreeSummary,
} from './session-worktree-repository.js'
import { trimToSurrogateSafePrefix } from './side-chat-persistence.js'

export {
  SessionPermissionConfirmationError,
  SessionPinLimitError,
  StaleSessionGroupError,
  toSessionRole,
}
import {
  assertArchiveCommit,
  assertProjectAvailable,
  workspaceArchiveBlocked,
} from './workspace-archive-repository.js'

type SessionRow = typeof sessions.$inferSelect
type SettingsRevisionRow = typeof sessionSettingsRevisions.$inferSelect
type SettingsRevisionValues = typeof sessionSettingsRevisions.$inferInsert
type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]

type NavigationAnchor = {
  id: string
  createdAt: string
  groupPosition?: number | undefined
  pinnedAt?: string | undefined
}
type NavigationEntry = { session: CollaborationSession; groupPosition: number | null }

function nativeMenuText(value: string): string {
  // Native menu labels must not retain control characters from user-owned titles.
  return (
    value
      .replace(/\p{Cc}/gu, ' ')
      .trim()
      .slice(0, 120) || 'Untitled'
  )
}

export interface NewSessionRecord {
  id: string
  projectId: string
  title: string
  createdAt: string
}

export class StaleCatalogCursorError extends Error {
  constructor() {
    super('The Session Catalog changed while loading. Restart from its first page.')
  }
}

export class OversizedCatalogSessionError extends Error {
  constructor(session?: Pick<CollaborationSession, 'id' | 'title'>) {
    const identity = session
      ? `Session “${session.title.slice(0, 60)}” (${session.id.slice(0, 8)})`
      : 'A Session'
    super(`${identity} exceeds the 1 MiB Catalog limit. Its saved data was not truncated.`)
  }
}

export class SessionSettingsConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionSettingsConflictError'
  }
}

const sessionForkErrorExpr = sql<number>`EXISTS (
  SELECT 1 FROM ${sessionForkOperations} f
  WHERE f.session_id=${sessions.id}
    AND (
      f.ready=0
      OR NOT EXISTS (SELECT 1 FROM ${nativeForkIntents} i WHERE i.operation_id=f.id)
      OR EXISTS (
        SELECT 1 FROM ${nativeForkIntents} i
        WHERE i.operation_id=f.id
          AND NOT EXISTS (
            SELECT 1 FROM ${nativeAgentContexts} c
            WHERE c.session_id=f.session_id
              AND (
                (c.agent_id=i.agent_id AND c.native_session_id IS NOT NULL)
                OR (c.role_id=${LEAD_ROLE_ID} AND c.binding_generation > 1)
              )
          )
      )
    )
)`

export class SessionRepository {
  constructor(private readonly database: PactDrizzleDatabase) {}

  nativeInitialized(): boolean {
    return (
      this.database
        .select({ initialized: nativePresenceMetadata.initialized })
        .from(nativePresenceMetadata)
        .where(eq(nativePresenceMetadata.id, 1))
        .get()?.initialized === true
    )
  }

  nativeInitializationPage(after?: string): string[] {
    return this.database
      .select({ id: sessions.id })
      .from(sessions)
      .where(after ? gt(sessions.id, after) : undefined)
      .orderBy(asc(sessions.id))
      .limit(25)
      .all()
      .map((row) => row.id)
  }

  finishNativeInitialization(): void {
    this.database
      .update(nativePresenceMetadata)
      .set({ initialized: true })
      .where(eq(nativePresenceMetadata.id, 1))
      .run()
  }

  nativeAttentionTotal(): number {
    return (
      this.database
        .select({ total: nativePresenceMetadata.attentionTotal })
        .from(nativePresenceMetadata)
        .where(eq(nativePresenceMetadata.id, 1))
        .get()?.total ?? 0
    )
  }

  nativeNeedsAttention(sessionId: string): boolean {
    return (
      this.database
        .select({ attention: sessions.needsAttention })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()?.attention === true
    )
  }

  nativeRecent(): NativeSessionRow[] {
    const ids = this.database.all<{ id: string }>(sql`
      SELECT ${sessions.id} AS id
      FROM ${sessions} INDEXED BY sessions_native_recent_idx
      WHERE ${sessions.workspaceVisible} = 1
        AND ${sessions.needsAttention} = 0
        AND ${sessions.lastOpenedOrdinal} IS NOT NULL
        AND ${sessions.parentSessionId} IS NULL
      ORDER BY ${sessions.lastOpenedOrdinal} DESC, ${sessions.id} DESC
      LIMIT 18
    `)
    return ids.flatMap((row) => {
      const item = this.findNativeRow(row.id)
      return item ? [item] : []
    })
  }

  nativeQuitRecent(): NativeSessionRow[] {
    // The two indexed partitions cover every visible opened Session. Their top
    // five can contribute at most ten candidates to the final five.
    const select = (attention: boolean) =>
      this.database.all<{ id: string; ordinal: number | null }>(
        attention
          ? sql`
              SELECT ${sessions.id} AS id, ${sessions.lastOpenedOrdinal} AS ordinal
              FROM ${sessions} INDEXED BY sessions_native_attention_idx
              WHERE ${sessions.workspaceVisible} = 1
                AND ${sessions.needsAttention} = 1
                AND ${sessions.lastOpenedOrdinal} IS NOT NULL
              ORDER BY ${sessions.lastOpenedOrdinal} DESC, ${sessions.id} DESC
              LIMIT 5
            `
          : sql`
              SELECT ${sessions.id} AS id, ${sessions.lastOpenedOrdinal} AS ordinal
              FROM ${sessions} INDEXED BY sessions_native_recent_idx
              WHERE ${sessions.workspaceVisible} = 1
                AND ${sessions.needsAttention} = 0
                AND ${sessions.lastOpenedOrdinal} IS NOT NULL
                AND ${sessions.parentSessionId} IS NULL
              ORDER BY ${sessions.lastOpenedOrdinal} DESC, ${sessions.id} DESC
              LIMIT 5
            `,
      )
    return [...select(false), ...select(true)]
      .toSorted(
        (a, b) => (b.ordinal ?? 0) - (a.ordinal ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
      )
      .slice(0, 5)
      .flatMap((item) => {
        const row = this.findNativeRow(item.id)
        return row ? [row] : []
      })
  }

  nativeAttention(after?: {
    ordinal: number
    id: string
  }): Array<{ row: NativeSessionRow; ordinal: number }> {
    const read = (tail: SQL | undefined, limit: number) =>
      this.database
        .select({ id: sessions.id, ordinal: sessions.lastOpenedOrdinal })
        .from(sessions)
        .where(and(sql`${sessions.workspaceVisible} = 1 AND ${sessions.needsAttention} = 1`, tail))
        .orderBy(desc(sessions.lastOpenedOrdinal), desc(sessions.id))
        .limit(limit)
        .all()
    const ids =
      after?.ordinal === 0
        ? read(and(isNull(sessions.lastOpenedOrdinal), lt(sessions.id, after.id)), 14)
        : read(
            after
              ? and(
                  lte(sessions.lastOpenedOrdinal, after.ordinal),
                  or(
                    lt(sessions.lastOpenedOrdinal, after.ordinal),
                    and(eq(sessions.lastOpenedOrdinal, after.ordinal), lt(sessions.id, after.id)),
                  ),
                )
              : undefined,
            14,
          )
    // Seek opened and never-opened partitions independently. A nullable OR tail
    // otherwise scans every earlier attention entry before reaching this page.
    if (after && after.ordinal > 0 && ids.length < 14)
      ids.push(...read(isNull(sessions.lastOpenedOrdinal), 14 - ids.length))
    return ids.flatMap((item) => {
      const row = this.findNativeRow(item.id)
      return row ? [{ row, ordinal: item.ordinal ?? 0 }] : []
    })
  }

  /** Metadata only: no directory probe, native connection, body read, or task admission. */
  findNativeRow(sessionId: string): NativeSessionRow | undefined {
    const row = this.database
      .select({
        session: {
          id: sessions.id,
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          title: sessions.title,
          titleSource: sessions.titleSource,
          lastSeen: sessions.lastSeenMessageSequence,
          attention: sessions.needsAttention,
          suppressed: sessions.jumpListSuppressed,
          removalObserved: sessions.jumpListRemovalObserved,
        },
        projectName: projects.name,
        completedSequence: sql<
          number | null
        >`(SELECT sequence FROM conversation_messages WHERE session_id=${sessions.id} AND role='assistant' AND state='complete' AND is_visible=1 ORDER BY sequence DESC LIMIT 1)`,
      })
      .from(sessions)
      .innerJoin(projects, eq(projects.id, sessions.projectId))
      .where(and(eq(sessions.id, sessionId), liveSessions(), liveProjects()))
      .get()
    if (!row) return undefined
    const projectedTitle = projectSessionTitle(
      row.session.title,
      row.session.titleSource,
      row.session.parentSessionId ? 'side_chat' : 'session',
    )
    return {
      sessionId: row.session.id,
      projectId: row.session.projectId,
      title: nativeMenuText(projectedTitle.title),
      ...(projectedTitle.titlePlaceholderKind
        ? { titlePlaceholderKind: projectedTitle.titlePlaceholderKind }
        : {}),
      projectName: nativeMenuText(row.projectName),
      state: row.session.attention ? 'attention' : 'idle',
      unread: hasUnreadSessionMessage(row.session.lastSeen, row.completedSequence ?? undefined),
      jumpListSuppressed: row.session.suppressed,
      jumpListRemovalObserved: row.session.removalObserved,
    }
  }

  resolveNativeSession(sessionId: string): SessionCatalogChange {
    return this.database.transaction((transaction) => {
      const row = this.findNativeRow(sessionId)
      if (!row) throw new Error('This Session or its Project is archived or no longer available.')
      const meta = transaction
        .select({ parentSessionId: sessions.parentSessionId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      if (meta?.parentSessionId) {
        if (!this.findNativeRow(meta.parentSessionId))
          throw new Error('This Session or its Project is archived or no longer available.')
        const resolvedSideChat = this.find(sessionId)
        const result: SessionCatalogChange = {
          ...this.change(meta.parentSessionId),
          groupRevision: readGroupRevision(transaction, row.projectId).revision,
          ...(resolvedSideChat ? { resolvedSideChat } : {}),
        }
        if (SessionRepository.responseBytes(result) > SESSION_CATALOG_PAGE_BYTES) {
          throw new OversizedCatalogSessionError(result.session)
        }
        return result
      }
      return {
        ...this.change(sessionId),
        groupRevision: readGroupRevision(transaction, row.projectId).revision,
      }
    })
  }

  recordNativeOpened(input: NativeSessionOpenInput): boolean {
    return this.database.transaction((transaction) => {
      if (!this.findNativeRow(input.sessionId)) throw new Error('This Session is unavailable.')
      const target = transaction
        .select({ parentSessionId: sessions.parentSessionId })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (target?.parentSessionId) return false
      const prior = transaction
        .select()
        .from(sessionOpenOperations)
        .where(eq(sessionOpenOperations.openingId, input.openingId))
        .get()
      if (prior) {
        if (prior.sessionId !== input.sessionId)
          throw new Error('This opening already belongs to another Session.')
        return false
      }
      const ordinal = transaction
        .update(nativePresenceMetadata)
        .set({ openingOrdinal: sql`${nativePresenceMetadata.openingOrdinal} + 1` })
        .where(eq(nativePresenceMetadata.id, 1))
        .returning({ value: nativePresenceMetadata.openingOrdinal })
        .get().value
      transaction
        .insert(sessionOpenOperations)
        .values({ ...input, ordinal })
        .run()
      transaction
        .update(sessions)
        .set({ lastOpenedOrdinal: ordinal, jumpListSuppressed: false })
        .where(eq(sessions.id, input.sessionId))
        .run()
      return true
    })
  }

  updateNativeJumpListSuppression(input: NativeJumpListSuppressionInput): boolean {
    return this.database.transaction((transaction) => {
      let changed = 0
      if (input.clearedSessionIds.length)
        changed += transaction
          .update(sessions)
          .set({ jumpListRemovalObserved: false })
          .where(
            and(
              inArray(sessions.id, input.clearedSessionIds),
              eq(sessions.jumpListRemovalObserved, true),
            ),
          )
          .run().changes
      if (input.removedSessionIds.length)
        changed += transaction
          .update(sessions)
          .set({ jumpListSuppressed: true, jumpListRemovalObserved: true })
          .where(
            and(
              inArray(sessions.id, input.removedSessionIds),
              eq(sessions.jumpListRemovalObserved, false),
            ),
          )
          .run().changes
      return changed > 0
    })
  }

  readPage(projectId: string, cursor?: SessionCatalogCursor): SessionCatalogPage {
    return this.database.transaction((transaction) => {
      const revision = transaction
        .select({ revision: sessionCatalogRevisions.revision })
        .from(sessionCatalogRevisions)
        .where(eq(sessionCatalogRevisions.id, 1))
        .get()?.revision
      if (revision === undefined) throw new Error('Session Catalog revision is unavailable.')
      if (cursor && (cursor.revision !== revision || cursor.projectId !== projectId)) {
        throw new StaleCatalogCursorError()
      }

      const latestRunId = sql<string>`(
        SELECT id FROM agent_runs
        WHERE session_id = ${sessions.id} AND control_disposition <> 'abandoned' AND fork_source_run_id IS NULL
          AND (role_persistence = 'ephemeral_cold' OR NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=agent_runs.session_id AND n.role_id=agent_runs.role_id AND n.binding_generation<>agent_runs.binding_generation))
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      )`
      const latestCompletedSequence = sql<number | null>`(
        SELECT sequence FROM conversation_messages
        WHERE session_id = ${sessions.id} AND role = 'assistant' AND state = 'complete' AND is_visible = 1
        ORDER BY sequence DESC
        LIMIT 1
      )`.as('latest_completed_message_sequence')
      const after = cursor
        ? or(
            lt(sessions.createdAt, cursor.createdAt),
            and(eq(sessions.createdAt, cursor.createdAt), lt(sessions.id, cursor.id)),
          )
        : undefined
      const rows = transaction
        .select({
          session: sessions,
          forkError: sessionForkErrorExpr,
          settings: sessionSettingsRevisions,
          worktree: sessionWorktrees,
          latestRun: {
            agentId: agentRuns.agentId,
            status: agentRuns.status,
            attemptCount: agentRuns.attemptCount,
          },
          latestCompletedMessageSequence: latestCompletedSequence,
          groupId: sql<
            string | null
          >`(SELECT group_id FROM session_group_members m WHERE m.session_id = ${sessions.id})`.as(
            'session_group_id',
          ),
        })
        .from(sessions)
        .innerJoin(
          sessionSettingsRevisions,
          and(
            eq(sessionSettingsRevisions.sessionId, sessions.id),
            eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
          ),
        )
        .leftJoin(sessionWorktrees, eq(sessionWorktrees.id, sessions.worktreeId))
        .leftJoin(agentRuns, eq(agentRuns.id, latestRunId))
        .where(and(eq(sessions.projectId, projectId), liveRootSessions(), after))
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(SESSION_CATALOG_PAGE_ITEMS + 1)
        .all()

      const rolesBySession = readActiveSessionRolesMapTx(
        transaction,
        rows.map((row) => row.session.id),
      )
      const pageSessions: CollaborationSession[] = []
      let usedBytes = 256 // RPC envelope, cursor and JSON punctuation reserve.
      for (const row of rows) {
        if (pageSessions.length === SESSION_CATALOG_PAGE_ITEMS) break
        const projected = SessionRepository.toSession(
          row.session,
          row.settings,
          rolesBySession.get(row.session.id),
          row.latestRun ?? undefined,
          row.latestCompletedMessageSequence ?? undefined,
          row.groupId,
          undefined,
          row.worktree
            ? row.worktree.status === 'removed'
              ? row.session.status === 'archived'
                ? undefined
                : { ...toSessionWorktreeSummary(row.worktree), status: 'missing' as const }
              : toSessionWorktreeSummary(row.worktree)
            : undefined,
        )
        if (row.forkError) projected.activity = { state: 'error' }
        const entityBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1
        if (entityBytes + 256 > SESSION_CATALOG_PAGE_BYTES) {
          throw new OversizedCatalogSessionError(projected)
        }
        if (usedBytes + entityBytes > SESSION_CATALOG_PAGE_BYTES) break
        pageSessions.push(projected)
        usedBytes += entityBytes
      }
      const last = pageSessions.at(-1)
      const nextCursor =
        rows.length > pageSessions.length && last
          ? { projectId, revision, createdAt: last.createdAt, id: last.id }
          : undefined
      const page: SessionCatalogPage = {
        kind: 'page',
        projectId,
        revision,
        sessions: pageSessions,
        ...(nextCursor ? { nextCursor } : {}),
      }
      if (SessionRepository.responseBytes(page) > SESSION_CATALOG_PAGE_BYTES) {
        throw new Error('Session Catalog page exceeded its byte budget.')
      }
      return page
    })
  }

  /** Keyset-paginated list of non-archived side chats under a parent Session (<=5 items / <=64 KiB). */
  listSideChatsPage(input: ListSideChatsInput): ListSideChatsPage {
    const limit = Math.min(
      Math.max(1, input.limit ?? SIDE_CHAT_LIST_PAGE_ITEMS),
      SIDE_CHAT_LIST_PAGE_ITEMS,
    )
    const direction = input.direction ?? 'older'
    return this.database.transaction((transaction) => {
      const parent = transaction
        .select({ id: sessions.id, parentSessionId: sessions.parentSessionId })
        .from(sessions)
        .where(eq(sessions.id, input.parentSessionId))
        .get()
      if (!parent) throw new Error('Session does not exist.')
      if (parent.parentSessionId) throw new Error('Side chats cannot contain nested side chats.')

      const scopeFilter = and(liveSideChatsOf(input.parentSessionId))
      const counts = transaction
        .select({
          activeCount: sql<number>`coalesce(sum(CASE WHEN (${sessions.needsAttention} = 1 OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = "sessions"."id" AND r.fork_source_run_id IS NULL AND r.control_disposition <> 'abandoned' AND r.status IN ('starting', 'running', 'recovering') LIMIT 1)) THEN 1 ELSE 0 END), 0)`,
          attentionCount: sql<number>`coalesce(sum(CASE WHEN ${sessions.needsAttention} = 1 THEN 1 ELSE 0 END), 0)`,
          unreadCount: sql<number>`coalesce(sum(CASE WHEN (${sessions.lastSeenMessageSequence} IS NOT NULL AND (SELECT max(m.sequence) FROM conversation_messages m WHERE m.session_id = "sessions"."id" AND m.role = 'assistant' AND m.state = 'complete' AND m.is_visible = 1) > ${sessions.lastSeenMessageSequence}) THEN 1 ELSE 0 END), 0)`,
        })
        .from(sessions)
        .where(scopeFilter)
        .get()!

      const cursorBoundary = input.cursor
        ? direction === 'older'
          ? or(
              lt(sessions.createdAt, input.cursor.createdAt),
              and(eq(sessions.createdAt, input.cursor.createdAt), lt(sessions.id, input.cursor.id)),
            )
          : or(
              gt(sessions.createdAt, input.cursor.createdAt),
              and(eq(sessions.createdAt, input.cursor.createdAt), gt(sessions.id, input.cursor.id)),
            )
        : undefined

      const rows = transaction
        .select({
          id: sessions.id,
          parentSessionId: sessions.parentSessionId,
          projectId: sessions.projectId,
          title: sessions.title,
          titleSource: sessions.titleSource,
          sideChatOrigin: sessions.sideChatOrigin,
          anchorQuotePreview: sessions.anchorQuotePreview,
          status: sessions.status,
          needsAttention: sessions.needsAttention,
          lastSeenMessageSequence: sessions.lastSeenMessageSequence,
          latestCompleteAssistantSequence: sql<number | null>`(
            SELECT max(m.sequence)
            FROM conversation_messages m
            WHERE m.session_id = "sessions"."id"
              AND m.role = 'assistant'
              AND m.state = 'complete'
              AND m.is_visible = 1
          )`,
          createdAt: sessions.createdAt,
          updatedAt: sessions.updatedAt,
          isRunning: sql<number>`EXISTS (
            SELECT 1 FROM agent_runs r
            WHERE r.session_id = "sessions"."id"
              AND r.fork_source_run_id IS NULL
              AND r.control_disposition <> 'abandoned'
              AND r.status IN ('starting', 'running', 'recovering')
            LIMIT 1
          )`,
          previewRaw: sql<string | null>`(
            SELECT substr(m.content, 1, 512)
            FROM conversation_messages m
            WHERE m.session_id = "sessions"."id"
              AND m.is_visible = 1
              AND length(trim(m.content)) > 0
            ORDER BY m.sequence DESC
            LIMIT 1
          )`,
        })
        .from(sessions)
        .where(and(scopeFilter, cursorBoundary))
        .orderBy(
          direction === 'older' ? desc(sessions.createdAt) : asc(sessions.createdAt),
          direction === 'older' ? desc(sessions.id) : asc(sessions.id),
        )
        .limit(limit + 1)
        .all()

      const sliced = rows.slice(0, limit)
      const ordered = direction === 'newer' ? sliced.toReversed() : sliced
      const items: SideChatSummary[] = ordered.map((row) => {
        const title = projectSessionTitle(row.title, row.titleSource, 'side_chat')
        const normalizedPreview = row.previewRaw
          ? trimToSurrogateSafePrefix(row.previewRaw.replace(/\s+/gu, ' ').trim(), 240)
          : ''
        const summary: SideChatSummary = {
          id: row.id,
          parentSessionId: row.parentSessionId ?? input.parentSessionId,
          projectId: row.projectId,
          title: title.title,
          origin: row.sideChatOrigin ?? 'btw',
          anchorQuotePreview: row.anchorQuotePreview ?? null,
          previewText: normalizedPreview || null,
          status: row.status,
          isRunning: Boolean(row.isRunning),
          needsAttention: row.needsAttention,
          hasUnread: hasUnreadSessionMessage(
            row.lastSeenMessageSequence,
            row.latestCompleteAssistantSequence ?? undefined,
          ),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }
        if (title.titlePlaceholderKind) {
          summary.titlePlaceholderKind = title.titlePlaceholderKind
        }
        return summary
      })

      const pagePayload = (
        entries: SideChatSummary[],
        older: boolean,
        newer: boolean,
      ): ListSideChatsPage => ({
        parentSessionId: input.parentSessionId,
        items: entries,
        nextCursor:
          older && entries.length
            ? { createdAt: entries.at(-1)!.createdAt, id: entries.at(-1)!.id }
            : null,
        prevCursor:
          newer && entries.length ? { createdAt: entries[0]!.createdAt, id: entries[0]!.id } : null,
        hasMoreOlder: older,
        hasMoreNewer: newer,
        activeCount: counts.activeCount,
        attentionCount: counts.attentionCount,
        unreadCount: counts.unreadCount,
      })

      const existsEdge = (dir: 'older' | 'newer', edge: SideChatCursor): boolean =>
        Boolean(
          transaction
            .select({ id: sessions.id })
            .from(sessions)
            .where(
              and(
                scopeFilter,
                dir === 'older'
                  ? or(
                      lt(sessions.createdAt, edge.createdAt),
                      and(eq(sessions.createdAt, edge.createdAt), lt(sessions.id, edge.id)),
                    )
                  : or(
                      gt(sessions.createdAt, edge.createdAt),
                      and(eq(sessions.createdAt, edge.createdAt), gt(sessions.id, edge.id)),
                    ),
              ),
            )
            .limit(1)
            .get(),
        )

      let hasMoreOlder = items.length
        ? direction === 'older' && rows.length > items.length
          ? true
          : existsEdge('older', items.at(-1)!)
        : input.cursor
          ? existsEdge('older', input.cursor)
          : false
      let hasMoreNewer = items.length
        ? direction === 'newer' && rows.length > items.length
          ? true
          : input.cursor
            ? existsEdge('newer', items[0]!)
            : false
        : input.cursor
          ? existsEdge('newer', input.cursor)
          : false

      let page = pagePayload(items, hasMoreOlder, hasMoreNewer)
      while (Buffer.byteLength(JSON.stringify(page), 'utf8') > SIDE_CHAT_LIST_PAGE_BYTES) {
        if (items.length <= 1) {
          throw new Error('Side chat summary exceeded the 64 KiB page budget.')
        }
        if (direction === 'newer') items.shift()
        else items.pop()
        hasMoreOlder = existsEdge('older', items.at(-1)!)
        hasMoreNewer = existsEdge('newer', items[0]!)
        page = pagePayload(items, hasMoreOlder, hasMoreNewer)
      }
      return page
    })
  }

  readSessionPage(input: SessionPageInput): SessionPage {
    return this.database.transaction((transaction) => {
      const revision = readCatalogRevision(transaction)
      const { revision: groupRevision } = readGroupRevision(transaction, input.projectId, 'visible')
      if (input.scope.kind === 'group') {
        const group = transaction
          .select({ id: sessionGroups.id })
          .from(sessionGroups)
          .where(
            and(
              eq(sessionGroups.projectId, input.projectId),
              eq(sessionGroups.id, input.scope.groupId),
            ),
          )
          .get()
        if (!group) throw new Error('The target Session group no longer exists.')
      }
      const direction = input.cursor?.direction ?? 'older'
      if (
        input.cursor &&
        (input.cursor.projectId !== input.projectId ||
          input.cursor.revision !== revision ||
          !sameScope(input.cursor.scope, input.scope))
      ) {
        throw new StaleCatalogCursorError()
      }
      const rows = SessionRepository.readNavigationWindow(
        transaction,
        input.projectId,
        input.scope,
        direction,
        SESSION_CATALOG_PAGE_ITEMS + 1,
        input.cursor,
      )
      const entries: NavigationEntry[] = []
      let usedBytes = 1024
      for (const entry of rows) {
        if (entries.length === SESSION_CATALOG_PAGE_ITEMS) break
        const entityBytes = Buffer.byteLength(JSON.stringify(entry.session), 'utf8') + 1
        if (entityBytes + 1024 > SESSION_CATALOG_PAGE_BYTES)
          throw new OversizedCatalogSessionError(entry.session)
        if (usedBytes + entityBytes > SESSION_CATALOG_PAGE_BYTES) break
        entries.push(entry)
        usedBytes += entityBytes
      }
      const hasMore = rows.length > entries.length
      const page = direction === 'newer' ? entries.toReversed() : entries
      const last = page.at(-1)
      const first = page[0]
      const nextCursor =
        (direction === 'older' ? hasMore : Boolean(input.cursor)) && last
          ? navigationCursor(input.projectId, input.scope, revision, 'older', last)
          : undefined
      const previousCursor =
        (direction === 'newer' ? hasMore : Boolean(input.cursor)) && first
          ? navigationCursor(input.projectId, input.scope, revision, 'newer', first)
          : undefined
      const hasGroups = Boolean(
        transaction
          .select({ id: sessionGroups.id })
          .from(sessionGroups)
          .where(eq(sessionGroups.projectId, input.projectId))
          .limit(1)
          .get(),
      )
      const hasPinned = hasPinnedSessionsTx(transaction, input.projectId)
      return {
        kind: 'page',
        projectId: input.projectId,
        scope: input.scope,
        revision,
        groupRevision,
        sessions: page.map((entry) => entry.session),
        hasGroups,
        hasPinned,
        ...(nextCursor ? { nextCursor } : {}),
        ...(previousCursor ? { previousCursor } : {}),
      }
    })
  }

  private static readNavigationWindow(
    transaction: DrizzleTransaction,
    projectId: string,
    scope: SessionPageScope,
    direction: SessionPageCursor['direction'],
    limit: number,
    anchor?: NavigationAnchor,
    inclusive = false,
  ): NavigationEntry[] {
    const forward = direction === 'older'
    const settingsJoin = and(
      eq(sessionSettingsRevisions.sessionId, sessions.id),
      eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
    )
    const groupPosition = anchor?.groupPosition
    if (scope.kind === 'group' && anchor && groupPosition === undefined)
      throw new StaleCatalogCursorError()
    if (scope.kind === 'pinned' && anchor && !anchor.pinnedAt) throw new StaleCatalogCursorError()
    const timestampBoundary =
      scope.kind === 'ungrouped' && anchor
        ? or(
            forward
              ? lt(sessions.createdAt, anchor.createdAt)
              : gt(sessions.createdAt, anchor.createdAt),
            and(
              eq(sessions.createdAt, anchor.createdAt),
              forward
                ? inclusive
                  ? lte(sessions.id, anchor.id)
                  : lt(sessions.id, anchor.id)
                : gt(sessions.id, anchor.id),
            ),
          )
        : undefined
    const pinnedBoundary =
      scope.kind === 'pinned' && anchor?.pinnedAt
        ? or(
            forward
              ? lt(sessions.pinnedAt, anchor.pinnedAt)
              : gt(sessions.pinnedAt, anchor.pinnedAt),
            and(
              eq(sessions.pinnedAt, anchor.pinnedAt),
              forward
                ? inclusive
                  ? lte(sessions.id, anchor.id)
                  : lt(sessions.id, anchor.id)
                : gt(sessions.id, anchor.id),
            ),
          )
        : undefined
    // Limit the indexed membership range before deriving activity for any Session.
    const candidates =
      scope.kind === 'group'
        ? transaction
            .select({
              id: sessionGroupMembers.sessionId,
              position: sessionGroupMembers.position,
            })
            .from(sessionGroupMembers)
            .innerJoin(sessions, eq(sessions.id, sessionGroupMembers.sessionId))
            .innerJoin(sessionSettingsRevisions, settingsJoin)
            .where(
              and(
                eq(sessionGroupMembers.groupId, scope.groupId),
                eq(sessionGroupMembers.projectId, projectId),
                sidebarVisibleSessions(),
                isNull(sessions.pinnedAt),
                groupPosition === undefined
                  ? undefined
                  : forward
                    ? inclusive
                      ? gte(sessionGroupMembers.position, groupPosition)
                      : gt(sessionGroupMembers.position, groupPosition)
                    : lt(sessionGroupMembers.position, groupPosition),
              ),
            )
            .orderBy(
              forward ? asc(sessionGroupMembers.position) : desc(sessionGroupMembers.position),
            )
            .limit(limit)
            .all()
        : undefined
    if (candidates && !candidates.length) return []
    const latestRunId = sql<string>`(
      SELECT id FROM agent_runs
      WHERE session_id = ${sessions.id} AND control_disposition <> 'abandoned' AND fork_source_run_id IS NULL
        AND (role_persistence = 'ephemeral_cold' OR NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=agent_runs.session_id AND n.role_id=agent_runs.role_id AND n.binding_generation<>agent_runs.binding_generation))
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    )`
    const projection = transaction
      .select({
        session: sessions,
        settings: sessionSettingsRevisions,
        worktree: sessionWorktrees,
        forkError: sessionForkErrorExpr,
        groupId: sql<
          string | null
        >`(SELECT group_id FROM session_group_members m WHERE m.session_id = ${sessions.id})`.as(
          'nav_session_group_id',
        ),
        latestRun: {
          agentId: agentRuns.agentId,
          status: agentRuns.status,
          attemptCount: agentRuns.attemptCount,
        },
        latestCompletedMessageSequence: sql<number | null>`(
        SELECT sequence FROM conversation_messages
        WHERE session_id = ${sessions.id} AND role = 'assistant' AND state = 'complete' AND is_visible = 1
        ORDER BY sequence DESC LIMIT 1
      )`,
      })
      .from(sessions)
      .innerJoin(sessionSettingsRevisions, settingsJoin)
      .leftJoin(sessionWorktrees, eq(sessionWorktrees.id, sessions.worktreeId))
      .leftJoin(agentRuns, eq(agentRuns.id, latestRunId))
    const rows = candidates
      ? projection
          .where(
            inArray(
              sessions.id,
              candidates.map((candidate) => candidate.id),
            ),
          )
          .all()
      : scope.kind === 'pinned'
        ? projection
            .where(
              and(eq(sessions.projectId, projectId), pinnedRootSessionsPredicate(), pinnedBoundary),
            )
            .orderBy(
              forward ? desc(sessions.pinnedAt) : asc(sessions.pinnedAt),
              forward ? desc(sessions.id) : asc(sessions.id),
            )
            .limit(limit)
            .all()
        : projection
            .where(
              and(
                eq(sessions.projectId, projectId),
                sidebarVisibleSessions(),
                isNull(sessions.pinnedAt),
                sql`NOT EXISTS (SELECT 1 FROM session_group_members m WHERE m.session_id = ${sessions.id})`,
                timestampBoundary,
              ),
            )
            .orderBy(
              forward ? desc(sessions.createdAt) : asc(sessions.createdAt),
              forward ? desc(sessions.id) : asc(sessions.id),
            )
            .limit(limit)
            .all()
    const rolesBySession = readActiveSessionRolesMapTx(
      transaction,
      rows.map((row) => row.session.id),
    )
    const project = (row: (typeof rows)[number], position: number | null): NavigationEntry => {
      const session = SessionRepository.toSession(
        row.session,
        row.settings,
        rolesBySession.get(row.session.id),
        row.latestRun ?? undefined,
        row.latestCompletedMessageSequence ?? undefined,
        scope.kind === 'group' ? scope.groupId : scope.kind === 'pinned' ? row.groupId : null,
        undefined,
        row.worktree
          ? row.worktree.status === 'removed'
            ? row.session.status === 'archived'
              ? undefined
              : { ...toSessionWorktreeSummary(row.worktree), status: 'missing' as const }
            : toSessionWorktreeSummary(row.worktree)
          : undefined,
      )
      if (row.forkError) session.activity = { state: 'error' }
      return { session, groupPosition: position }
    }
    if (!candidates) return rows.map((row) => project(row, null))
    const byId = new Map(rows.map((row) => [row.session.id, row]))
    return candidates.map((candidate) => {
      const row = byId.get(candidate.id)
      if (!row) throw new Error('The Session navigation window changed.')
      return project(row, candidate.position)
    })
  }

  private groupHost(): SessionGroupHost {
    return {
      database: this.database,
      find: (sessionId) => this.find(sessionId),
      hasPinnedSessions: (transaction, projectId) => hasPinnedSessionsTx(transaction, projectId),
      readNavigationWindow: (...args) => SessionRepository.readNavigationWindow(...args),
    }
  }

  readSessionGroups(input: SessionGroupPageInput): SessionGroupPage {
    return readSessionGroupsQuery(this.database, input)
  }

  readSessionGroup(input: SessionGroupDetailInput): SessionGroupDetail {
    return readSessionGroupQuery(this.database, input)
  }

  readSessionMembership(input: SessionMembershipInput): SessionMembership {
    return readSessionMembershipQuery(this.database, input)
  }

  locateSessionNavigation(input: LocateSessionNavigationInput): LocatedSessionNavigation {
    return locateSessionNavigationQuery(this.groupHost(), input)
  }

  readSessionCreationState(input: SessionCreationStateInput): SessionCreationState {
    return readSessionCreationStateQuery(this.groupHost(), input)
  }

  createSessionGroup(input: CreateSessionGroupInput): SessionGroupMutation {
    return createSessionGroupQuery(this.groupHost(), input)
  }

  updateSessionGroup(input: UpdateSessionGroupInput): SessionGroupMutation {
    return updateSessionGroupQuery(this.database, input)
  }

  moveSessionGroup(input: MoveSessionGroupInput): SessionGroupMutation {
    return moveSessionGroupQuery(this.database, input)
  }

  dissolveSessionGroup(input: DissolveSessionGroupInput): SessionGroupMutation {
    return dissolveSessionGroupQuery(this.database, input)
  }

  setSessionGroup(input: SetSessionGroupInput): SessionGroupMutation {
    return setSessionGroupQuery(this.groupHost(), input)
  }

  find(sessionId: string): CollaborationSession | undefined {
    const row = this.database
      .select({
        session: sessions,
        settings: sessionSettingsRevisions,
        forkError: sessionForkErrorExpr,
        sideChatHasContext: sql<
          number | null
        >`CASE WHEN ${sessions.parentSessionId} IS NOT NULL THEN EXISTS (SELECT 1 FROM conversation_cutoffs c WHERE c.id = ${sessions.anchorCutoffId} AND c.max_message_sequence >= 0) ELSE NULL END`,
      })
      .from(sessions)
      .innerJoin(
        sessionSettingsRevisions,
        and(
          eq(sessionSettingsRevisions.sessionId, sessions.id),
          eq(sessionSettingsRevisions.revision, sessions.settingsRevision),
        ),
      )
      .where(eq(sessions.id, sessionId))
      .get()

    const latestRun = this.database
      .select({
        agentId: agentRuns.agentId,
        status: agentRuns.status,
        attemptCount: agentRuns.attemptCount,
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, sessionId),
          ne(agentRuns.controlDisposition, 'abandoned'),
          sql`${agentRuns.forkSourceRunId} IS NULL`,
          sql`(${agentRuns.rolePersistence} = 'ephemeral_cold' OR NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=${agentRuns.sessionId} AND n.role_id=${agentRuns.roleId} AND n.binding_generation<>${agentRuns.bindingGeneration}))`,
        ),
      )
      .orderBy(desc(agentRuns.createdAt), sql`agent_runs.rowid DESC`)
      .get()
    const latestCompletedMessage = this.database
      .select({ sequence: conversationMessages.sequence })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          eq(conversationMessages.role, 'assistant'),
          eq(conversationMessages.state, 'complete'),
          eq(conversationMessages.isVisible, true),
        ),
      )
      .orderBy(desc(conversationMessages.sequence))
      .get()

    const membership = this.database
      .select({ groupId: sessionGroupMembers.groupId })
      .from(sessionGroupMembers)
      .where(eq(sessionGroupMembers.sessionId, sessionId))
      .get()
    let worktreeSummary: SessionWorktreeSummary | undefined
    if (row) {
      let effectiveWorktreeId = row.session.worktreeId
      if (!effectiveWorktreeId && row.session.parentSessionId) {
        effectiveWorktreeId =
          this.database
            .select({ worktreeId: sessions.worktreeId })
            .from(sessions)
            .where(eq(sessions.id, row.session.parentSessionId))
            .get()?.worktreeId ?? null
      }
      if (effectiveWorktreeId) {
        const wt = this.database
          .select()
          .from(sessionWorktrees)
          .where(eq(sessionWorktrees.id, effectiveWorktreeId))
          .get()
        if (wt) {
          if (wt.status === 'removed') {
            if (row.session.status !== 'archived') {
              worktreeSummary = { ...toSessionWorktreeSummary(wt), status: 'missing' }
            }
          } else {
            worktreeSummary = toSessionWorktreeSummary(wt)
          }
        }
      }
    }
    const activeRoles = row
      ? readActiveSessionRolesMapTx(this.database, [row.session.id]).get(row.session.id)
      : undefined
    const projected = row
      ? SessionRepository.toSession(
          row.session,
          row.settings,
          activeRoles,
          latestRun,
          latestCompletedMessage?.sequence,
          membership?.groupId ?? null,
          row.session.parentSessionId ? Boolean(row.sideChatHasContext) : undefined,
          worktreeSummary,
        )
      : undefined
    if (projected && row?.forkError) projected.activity = { state: 'error' }
    return projected
  }

  findSettingsRevision(sessionId: string, revision: number): SessionSettings | undefined {
    const row = this.database
      .select()
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, sessionId),
          eq(sessionSettingsRevisions.revision, revision),
        ),
      )
      .get()
    if (!row) return undefined
    const activeRoles = readActiveSessionRolesMapTx(this.database, [sessionId]).get(sessionId)
    return SessionRepository.toSettings(row, activeRoles)
  }

  readRoles(sessionId: string, options?: { includeRetired?: boolean }): SessionRole[] {
    const rows = this.database
      .select()
      .from(sessionRoles)
      .where(
        options?.includeRetired
          ? eq(sessionRoles.sessionId, sessionId)
          : and(eq(sessionRoles.sessionId, sessionId), isNull(sessionRoles.retiredAt)),
      )
      .orderBy(asc(sessionRoles.position), asc(sessionRoles.id))
      .all()
    return rows.map(toSessionRole)
  }

  readDelegationPolicy(sessionId: string): {
    autoApproveReadOnlyDelegations: boolean
    autoApproveWriteGrants: WriteApprovalGrant[]
    delegationLimitDisabled: boolean
  } {
    const row = this.database
      .select({
        autoApproveReadOnlyDelegations: sessions.autoApproveReadOnlyDelegations,
        autoApproveWriteGrantsJson: sessions.autoApproveWriteGrantsJson,
        delegationLimitDisabled: sessions.delegationLimitDisabled,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (!row) throw new Error('Session does not exist.')
    return {
      autoApproveReadOnlyDelegations: row.autoApproveReadOnlyDelegations,
      autoApproveWriteGrants: parseWriteApprovalGrants(row.autoApproveWriteGrantsJson),
      delegationLimitDisabled: row.delegationLimitDisabled,
    }
  }

  setDelegationPolicy(
    sessionId: string,
    patch: {
      autoApproveReadOnlyDelegations?: boolean
      autoApproveWriteGrants?: WriteApprovalGrant[]
      delegationLimitDisabled?: boolean
    },
  ): SessionCatalogChange {
    this.database.transaction((transaction) => {
      const current = transaction.select().from(sessions).where(eq(sessions.id, sessionId)).get()
      if (!current) throw new Error('Session does not exist.')
      if (current.archivedAt || current.status === 'archived') {
        throw new SessionSettingsConflictError('This Session is archived.')
      }
      const nextGrants = patch.autoApproveWriteGrants
        ? patch.autoApproveWriteGrants.map((grant) => writeApprovalGrantSchema.parse(grant))
        : undefined
      const updatedAt = new Date().toISOString()
      transaction
        .update(sessions)
        .set({
          ...(patch.autoApproveReadOnlyDelegations !== undefined
            ? { autoApproveReadOnlyDelegations: patch.autoApproveReadOnlyDelegations }
            : {}),
          ...(nextGrants !== undefined
            ? { autoApproveWriteGrantsJson: JSON.stringify(nextGrants) }
            : {}),
          ...(patch.delegationLimitDisabled !== undefined
            ? { delegationLimitDisabled: patch.delegationLimitDisabled }
            : {}),
          updatedAt,
        })
        .where(eq(sessions.id, sessionId))
        .run()
      bumpCatalogRevision(transaction)
    })
    return this.change(sessionId)
  }

  create(
    record: NewSessionRecord,
    settings: DefaultSessionSettings,
    groupId: string | null = null,
    expectedGroupRevision?: number,
    worktree?: {
      mode: 'new' | 'reuse'
      worktreeId: string
      canonicalPath?: string
      branchName?: string
      baseCommitOid?: string | null
    },
    options?: {
      readonly confirmedFullAccess?: boolean | undefined
      readonly saveAsProjectDefaults?: boolean | undefined
    },
  ): SessionCatalogChange {
    const groupRevision = this.database.transaction((transaction) => {
      assertProjectAvailable(transaction, record.projectId)
      const grouping = groupId ? readGroupRevision(transaction, record.projectId) : undefined
      if (grouping && grouping.revision !== expectedGroupRevision) {
        throw new StaleSessionGroupError()
      }
      if (groupId) {
        const group = transaction
          .select({ id: sessionGroups.id })
          .from(sessionGroups)
          .where(and(eq(sessionGroups.projectId, record.projectId), eq(sessionGroups.id, groupId)))
          .get()
        if (!group) throw new Error('The target Session group no longer exists.')
      }
      if (worktree) {
        const wt = transaction
          .select()
          .from(sessionWorktrees)
          .where(eq(sessionWorktrees.id, worktree.worktreeId))
          .get()
        if (!wt || wt.projectId !== record.projectId) {
          throw new SessionWorktreeConflictError('This worktree does not belong to this Project.')
        }
        if (worktree.mode === 'new') {
          if (wt.status !== 'creating') {
            throw new SessionWorktreeConflictError('This worktree is no longer available to bind.')
          }
          transaction
            .update(sessionWorktrees)
            .set({
              status: 'active',
              ...(worktree.canonicalPath !== undefined
                ? { canonicalPath: worktree.canonicalPath }
                : {}),
              ...(worktree.branchName !== undefined ? { branchName: worktree.branchName } : {}),
              ...(worktree.baseCommitOid !== undefined
                ? { baseCommitOid: worktree.baseCommitOid }
                : {}),
              updatedAt: record.createdAt,
            })
            .where(eq(sessionWorktrees.id, worktree.worktreeId))
            .run()
        } else {
          const activeOwner = transaction
            .select({ id: sessions.id, title: sessions.title })
            .from(sessions)
            .where(
              and(
                eq(sessions.worktreeId, worktree.worktreeId),
                isNull(sessions.parentSessionId),
                isNull(sessions.archivedAt),
                ne(sessions.status, 'archived'),
              ),
            )
            .limit(1)
            .get()
          if (activeOwner) {
            throw new SessionWorktreeConflictError(
              `This worktree is currently in use by “${activeOwner.title}”.`,
            )
          }
          if (wt.status !== 'preserved') {
            throw new SessionWorktreeConflictError('This worktree is not available for reuse.')
          }
          transaction
            .update(sessionWorktrees)
            .set({ status: 'active', updatedAt: record.createdAt })
            .where(eq(sessionWorktrees.id, worktree.worktreeId))
            .run()
        }
      }
      const rawTopPermission =
        'permissionMode' in settings
          ? sessionPermissionModeSchema.optional().parse(settings.permissionMode)
          : undefined
      const { permissionMode: _ignoredTopPermission, ...sessionPayload } = settings
      const parsedSettings = sessionSettingsSavePayloadSchema.parse(sessionPayload)
      if (options?.saveAsProjectDefaults) {
        // Persist the project override before resolving effective defaults so the new session
        // strictly follows the newly saved two-state override (never inheriting a prior App/project 'full').
        saveProjectOverrideTx(transaction, record.projectId, settings, {
          confirmedFullAccess: options.confirmedFullAccess,
          now: record.createdAt,
        })
      }
      const effectiveDefaultPermission = readEffectiveDefaultPermissionModeTx(
        transaction,
        record.projectId,
      ).permissionMode
      const inheritedPermissionMode =
        rawTopPermission ??
        parsedSettings.lead.permissionMode ??
        effectiveDefaultPermission ??
        defaultLeadPermissionMode(parsedSettings.lead.agentId)
      if (
        inheritedPermissionMode === 'full' &&
        options?.confirmedFullAccess !== true &&
        effectiveDefaultPermission !== 'full'
      ) {
        throw new SessionPermissionConfirmationError()
      }
      transaction
        .insert(sessions)
        .values({
          ...record,
          ...(worktree ? { worktreeId: worktree.worktreeId } : {}),
          titleSource: 'placeholder',
          status: 'draft',
          settingsRevision: 1,
          lastSeenMessageSequence: -1,
          autoApproveReadOnlyDelegations: false,
          autoApproveWriteGrantsJson: '[]',
          delegationLimitDisabled: false,
          updatedAt: record.createdAt,
        })
        .run()
      syncSessionSearchDocTx(transaction, record.id)
      if (worktree) syncWorktreeSearchDocTx(transaction, worktree.worktreeId)
      transaction
        .insert(sessionSettingsRevisions)
        .values(
          SessionRepository.settingsValues(
            record.id,
            1,
            {
              lead: {
                ...parsedSettings.lead,
                speed: parsedSettings.lead.speed ?? 'native',
                capability: parsedSettings.lead.capability ?? 'write',
                permissionMode: inheritedPermissionMode,
              },
            },
            record.createdAt,
          ),
        )
        .run()
      for (const [index, role] of parsedSettings.roles.entries()) {
        const sessionRoleId = role.isBuiltin ? BUILTIN_ADVISOR_ROLE_ID : randomUUID()
        transaction
          .insert(sessionRoles)
          .values({
            id: sessionRoleId,
            sessionId: record.id,
            slug: role.slug,
            isBuiltin: role.isBuiltin,
            definitionRevision: 1,
            displayName: role.displayName,
            specialty: role.specialty,
            capability: role.capability,
            writeScopeJson:
              role.capability === 'write' && role.writeScope && role.writeScope.length > 0
                ? JSON.stringify(role.writeScope)
                : null,
            agentId: role.agentId,
            model: role.model,
            effort: role.effort,
            speed: role.speed ?? 'native',
            instructions: role.instructions,
            position: index,
            retiredAt: null,
            createdAt: record.createdAt,
            updatedAt: record.createdAt,
          })
          .run()
      }
      if (groupId) {
        shiftMembers(transaction, record.projectId, groupId, 0, 1)
        transaction
          .insert(sessionGroupMembers)
          .values({ sessionId: record.id, projectId: record.projectId, groupId, position: 0 })
          .run()
        if (grouping) {
          transaction
            .update(projects)
            .set({ sessionGroupRevision: grouping.revision + 1 })
            .where(eq(projects.id, record.projectId))
            .run()
        }
      }
      bumpCatalogRevision(transaction)
      return grouping ? grouping.revision + 1 : undefined
    })
    return { ...this.change(record.id), groupRevision }
  }

  saveSettings(
    sessionId: string,
    rawSettings: SessionSettingsSavePayload | SessionSettings,
    expectedRevision?: number,
  ): SessionCatalogChange {
    return this.saveSettingsInternal(sessionId, rawSettings, {
      allowPermissionMutation: false,
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    })
  }

  private saveSettingsInternal(
    sessionId: string,
    rawSettings: SessionSettingsSavePayload | SessionSettings,
    options: { allowPermissionMutation: boolean; expectedRevision?: number },
  ): SessionCatalogChange {
    let topologyChanged = false
    this.database.transaction((transaction) => {
      const current = transaction.select().from(sessions).where(eq(sessions.id, sessionId)).get()
      if (!current) throw new Error('Session does not exist.')
      if (current.archivedAt || current.status === 'archived') {
        throw new SessionSettingsConflictError('This Session is archived.')
      }
      if (current.parentSessionId) {
        throw new SessionSettingsConflictError(
          'Side chat settings are inherited from the parent Session.',
        )
      }
      if (
        options.expectedRevision !== undefined &&
        current.settingsRevision !== options.expectedRevision
      ) {
        throw new SessionSettingsConflictError(
          'Session settings changed while editing. Reload settings and try again.',
        )
      }
      const validated = sessionSettingsSavePayloadSchema.safeParse(rawSettings)
      if (!validated.success) {
        throw new SessionSettingsConflictError(
          validated.error.issues[0]?.message ?? 'Session settings are invalid.',
        )
      }
      const next = validated.data

      const currentSettingsRow = transaction
        .select()
        .from(sessionSettingsRevisions)
        .where(
          and(
            eq(sessionSettingsRevisions.sessionId, sessionId),
            eq(sessionSettingsRevisions.revision, current.settingsRevision),
          ),
        )
        .get()
      if (!currentSettingsRow) {
        throw new Error('Current Session settings revision is missing.')
      }

      const updatedAt = new Date().toISOString()
      const leadAgentChanged = currentSettingsRow.leadAgentId !== next.lead.agentId
      const nextLeadCapability = next.lead.capability ?? currentSettingsRow.leadCapability
      const leadCapabilityChanged = currentSettingsRow.leadCapability !== nextLeadCapability
      let nextLeadPermissionMode = options.allowPermissionMutation
        ? (next.lead.permissionMode ?? currentSettingsRow.leadPermissionMode)
        : currentSettingsRow.leadPermissionMode

      const rolePlan = planSessionRoleReconciliation(transaction, sessionId, next.roles)
      const gatedRoleIds = leadAgentChanged
        ? [LEAD_ROLE_ID, ...rolePlan.gatedRoleIds]
        : rolePlan.gatedRoleIds

      if (gatedRoleIds.length > 0) {
        topologyChanged = true
        SessionRepository.assertSafeRoleReplacement(transaction, sessionId, gatedRoleIds)
      } else if (leadCapabilityChanged) {
        SessionRepository.assertSafeLeadCapabilityChange(transaction, sessionId)
      }

      if (leadAgentChanged) {
        if (nextLeadPermissionMode === 'full') {
          nextLeadPermissionMode = 'ask'
        }
        resetRoleNativeContextForCliSwitch(
          transaction,
          sessionId,
          LEAD_ROLE_ID,
          next.lead.agentId,
          updatedAt,
        )
      }

      const { nextGrantsJson } = applySessionRoleReconciliationTx(
        transaction,
        sessionId,
        rolePlan,
        current.autoApproveWriteGrantsJson,
        updatedAt,
      )

      // Atomically bump sessions.settings_revision so concurrent Fork confirmations fail cleanly (I9).
      const revision = current.settingsRevision + 1
      transaction
        .insert(sessionSettingsRevisions)
        .values(
          SessionRepository.settingsValues(
            sessionId,
            revision,
            {
              lead: {
                agentId: next.lead.agentId,
                model: next.lead.model,
                effort: next.lead.effort,
                speed: leadAgentChanged
                  ? 'native'
                  : (next.lead.speed ?? currentSettingsRow.leadSpeed ?? 'native'),
                capability: nextLeadCapability,
                permissionMode: nextLeadPermissionMode,
              },
            },
            updatedAt,
          ),
        )
        .run()
      transaction
        .update(sessions)
        .set({
          settingsRevision: revision,
          autoApproveWriteGrantsJson: nextGrantsJson,
          updatedAt,
        })
        .where(eq(sessions.id, sessionId))
        .run()
      if (topologyChanged) {
        refreshNativeSessionMetadata(transaction, sessionId)
      }
      transaction
        .update(sessionCatalogRevisions)
        .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
        .where(eq(sessionCatalogRevisions.id, 1))
        .run()
    })

    return this.change(sessionId)
  }

  static replacementGateQueries(sessionId: string, retiredRoleIds: readonly string[]) {
    return {
      activeRun: sql`
        SELECT id FROM ${agentRuns} INDEXED BY agent_runs_one_active_per_session
        WHERE ${agentRuns.sessionId} = ${sessionId}
          AND ${agentRuns.forkSourceRunId} IS NULL
          AND ${agentRuns.controlDisposition} <> 'abandoned'
          AND ${agentRuns.status} IN ('starting', 'running', 'recovering')
        LIMIT 1
      `,
      unreadyFork: sql`
        SELECT id FROM ${sessionForkOperations}
        WHERE ${sessionForkOperations.sessionId} = ${sessionId}
          AND ${sessionForkOperations.ready} = 0
        LIMIT 1
      `,
      queuedInput: sql`
        SELECT id FROM ${collaborationInputs} INDEXED BY collaboration_inputs_pending_session
        WHERE ${collaborationInputs.sessionId} = ${sessionId}
          AND ${collaborationInputs.state} IN ('accepted', 'blocked')
        LIMIT 1
      `,
      pendingRoute: sql`
        SELECT id FROM ${conversationMessages} INDEXED BY conversation_messages_pending_route_idx
        WHERE ${conversationMessages.routePendingAgentId} IN ('claude', 'codex', 'agy')
          AND ${conversationMessages.sessionId} = ${sessionId}
          AND ${conversationMessages.routePendingAgentId} IS NOT NULL
        LIMIT 1
      `,
      pendingPreparedBatch: sql`
        SELECT id FROM ${conversationInputBatches} INDEXED BY conversation_input_batches_preparing_session_idx
        WHERE ${conversationInputBatches.sessionId} = ${sessionId}
          AND ${conversationInputBatches.dispatchState} = 'prepared'
        LIMIT 1
      `,
      pendingPausedBatch: sql`
        SELECT id FROM ${conversationInputBatches} INDEXED BY conversation_input_batches_paused_session_idx
        WHERE ${conversationInputBatches.sessionId} = ${sessionId}
          AND ${conversationInputBatches.dispatchState} = 'paused'
        LIMIT 1
      `,
      activeTask: sql`
        SELECT state_json AS stateJson FROM ${collaborationTasks} INDEXED BY collaboration_tasks_active_session
        WHERE ${collaborationTasks.sessionId} = ${sessionId}
          AND ${collaborationTasks.active} = 1
        LIMIT 1
      `,
      retired: retiredRoleIds.map((retiredRoleId) => ({
        retiredRoleId,
        unsettledRun: sql`
          SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
          WHERE ${agentRuns.sessionId} = ${sessionId}
            AND ${agentRuns.forkSourceRunId} IS NULL
            AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
              OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
              OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
            AND ${agentRuns.roleId} = ${retiredRoleId}
            AND (${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
              OR (${agentRuns.controlDisposition} <> 'abandoned'
                AND ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')
                AND ${agentRuns.nativeOutcome} IS NULL))
          LIMIT 1
        `,
        pendingRebuildStage: sql`
          SELECT id FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_one_pending_idx
          WHERE ${nativeRebuildOperations.sessionId} = ${sessionId}
            AND ${nativeRebuildOperations.roleId} = ${retiredRoleId}
            AND ${nativeRebuildOperations.stage} IN ('preparing', 'creating', 'seeding', 'unconfirmed')
          LIMIT 1
        `,
        pendingRebuildWork: sql`
          SELECT id FROM ${nativeRebuildOperations} INDEXED BY native_rebuild_operations_unsettled_work_idx
          WHERE ${nativeRebuildOperations.sessionId} = ${sessionId}
            AND ${nativeRebuildOperations.roleId} = ${retiredRoleId}
            AND ${nativeRebuildOperations.nativeWorkState} IN ('pending', 'unknown')
          LIMIT 1
        `,
        context: sql`
          SELECT
            continuation_state AS continuationState,
            recovery_action AS recoveryAction,
            recovery_failure_kind AS recoveryFailureKind,
            permission_requests_json AS permissionRequestsJson
          FROM ${nativeAgentContexts}
          WHERE ${nativeAgentContexts.sessionId} = ${sessionId}
            AND ${nativeAgentContexts.roleId} = ${retiredRoleId}
          LIMIT 1
        `,
      })),
    }
  }

  private static assertSafeLeadCapabilityChange(
    transaction: DrizzleTransaction,
    sessionId: string,
  ): void {
    const activeLeadRun = transaction.get<{ id: string }>(sql`
      SELECT id FROM ${agentRuns} INDEXED BY agent_runs_one_active_per_session
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ${agentRuns.controlDisposition} <> 'abandoned'
        AND ${agentRuns.status} IN ('starting', 'running', 'recovering')
        AND ${agentRuns.roleId} = ${LEAD_ROLE_ID}
      LIMIT 1
    `)
    if (activeLeadRun) {
      throw new SessionSettingsConflictError(
        'Wait until the current Lead Agent turn finishes before changing Lead access level.',
      )
    }

    const unsettledLeadWrite = transaction.get<{ id: string }>(sql`
      SELECT id FROM ${agentRuns} INDEXED BY agent_runs_native_quit_unsettled_idx
      WHERE ${agentRuns.sessionId} = ${sessionId}
        AND ${agentRuns.forkSourceRunId} IS NULL
        AND ((${agentRuns.status} IN ('starting', 'running', 'recovering') AND ${agentRuns.controlDisposition} <> 'abandoned')
          OR ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted', 'ended') AND ${agentRuns.nativeOutcome} IS NULL))
        AND ${agentRuns.roleId} = ${LEAD_ROLE_ID}
        AND ${agentRuns.turnWriteAccess} = 'write'
        AND (
          ${agentRuns.nativeEffectsState} IN ('pending', 'unknown')
          OR (
            ${agentRuns.controlDisposition} <> 'abandoned'
            AND ${agentRuns.dispatchPhase} IN ('possibly_sent', 'accepted')
            AND ${agentRuns.nativeOutcome} IS NULL
          )
        )
      LIMIT 1
    `)
    if (unsettledLeadWrite) {
      throw new SessionSettingsConflictError(
        'Wait for the Lead Agent’s pending file-edit effects to settle before changing Lead access level.',
      )
    }
  }

  private static assertSafeRoleReplacement(
    transaction: DrizzleTransaction,
    sessionId: string,
    retiredRoleIds: readonly string[],
  ): void {
    const queries = SessionRepository.replacementGateQueries(sessionId, retiredRoleIds)
    const replacingLead = retiredRoleIds.includes(LEAD_ROLE_ID)
    if (transaction.get<{ id: string }>(queries.activeRun)) {
      throw new SessionSettingsConflictError(
        'Wait until the current Agent turn finishes before replacing an Agent in this Session.',
      )
    }

    if (transaction.get<{ id: string }>(queries.unreadyFork)) {
      throw new SessionSettingsConflictError(
        'Finish initializing the forked Session before replacing an Agent.',
      )
    }

    if (replacingLead && transaction.get<{ id: string }>(queries.queuedInput)) {
      throw new SessionSettingsConflictError(
        'Send, return, or remove the queued message before replacing an Agent in this Session.',
      )
    }

    if (replacingLead && transaction.get<{ id: string }>(queries.pendingRoute)) {
      throw new SessionSettingsConflictError(
        'Wait for the pending message sequence to finish before replacing an Agent in this Session.',
      )
    }

    if (
      replacingLead &&
      (transaction.get<{ id: string }>(queries.pendingPreparedBatch) ||
        transaction.get<{ id: string }>(queries.pendingPausedBatch))
    ) {
      throw new SessionSettingsConflictError(
        'Finish or cancel the pending message preparation before replacing an Agent in this Session.',
      )
    }

    if (replacingLead) {
      const activeTask = transaction.get<{ stateJson: string }>(queries.activeTask)
      if (activeTask) {
        const parsedTask: unknown = JSON.parse(activeTask.stateJson)
        const status =
          typeof parsedTask === 'object' && parsedTask !== null
            ? Reflect.get(parsedTask, 'status')
            : undefined
        const ending =
          typeof parsedTask === 'object' && parsedTask !== null
            ? Reflect.get(parsedTask, 'ending')
            : undefined
        if (status !== 'complete' && !ending) {
          throw new SessionSettingsConflictError(
            'Finish or end the current collaboration task before replacing the Lead Agent in this Session.',
          )
        }
      }
    }

    for (const retired of queries.retired) {
      if (transaction.get<{ id: string }>(retired.unsettledRun)) {
        throw new SessionSettingsConflictError(
          'Wait for the retiring role’s background effects and turn status to settle before replacing it.',
        )
      }

      if (
        transaction.get<{ id: string }>(retired.pendingRebuildStage) ||
        transaction.get<{ id: string }>(retired.pendingRebuildWork)
      ) {
        throw new SessionSettingsConflictError(
          'Finish or resolve the retiring role’s session rebuild before replacing it.',
        )
      }

      const context = transaction.get<{
        continuationState: string
        recoveryAction: string | null
        recoveryFailureKind: string | null
        permissionRequestsJson: string | null
      }>(retired.context)
      if (context) {
        const hasPendingPermission =
          context.permissionRequestsJson !== null && context.permissionRequestsJson !== '[]'
        if (
          !isRetiredAgentRecoverySettled({
            continuationState: context.continuationState,
            recoveryAction: context.recoveryAction,
            recoveryFailureKind: context.recoveryFailureKind,
            hasPendingPermission,
          })
        ) {
          throw new SessionSettingsConflictError(
            'Resolve the retiring role’s pending approval, question, or recovery check before replacing it.',
          )
        }
      }
    }
  }

  savePermission(input: SessionPermissionSaveInput): SessionCatalogChange {
    return this.database.transaction(() => {
      const current = this.find(input.sessionId)
      if (current?.parentSessionId) {
        throw new SessionSettingsConflictError(
          'Side chat settings are inherited from the parent Session.',
        )
      }
      if (
        !current ||
        current.status === 'archived' ||
        current.settingsRevision !== input.expectedRevision
      )
        throw new Error('Session settings changed. Reopen the permissions menu and try again.')
      if (input.mode === 'full' && !input.confirmedFullAccess)
        throw new Error('Full access requires explicit confirmation.')
      if (input.agentId !== current.settings.lead.agentId) {
        throw new SessionSettingsConflictError(
          'Permissions can only be changed for the Session’s Lead Agent.',
        )
      }
      const currentMode =
        current.settings.lead.permissionMode ??
        defaultLeadPermissionMode(current.settings.lead.agentId)
      if (currentMode === input.mode) return this.change(input.sessionId)
      return this.saveSettingsInternal(
        input.sessionId,
        {
          lead: { ...current.settings.lead, permissionMode: input.mode },
          roles: current.settings.roles.filter((role) => !role.retiredAt),
        },
        { allowPermissionMutation: true },
      )
    })
  }

  saveSpeed(input: SessionSpeedSaveInput): SessionCatalogChange {
    return this.database.transaction(() => {
      const current = this.find(input.sessionId)
      if (current?.parentSessionId) {
        throw new SessionSettingsConflictError(
          'Side chat settings are inherited from the parent Session.',
        )
      }
      if (
        !current ||
        current.status === 'archived' ||
        current.settingsRevision !== input.expectedRevision
      )
        throw new Error('Session settings changed. Reopen the Speed menu and try again.')
      if (input.agentId !== current.settings.lead.agentId) {
        throw new SessionSettingsConflictError(
          'Speed can only be changed for the Session’s Lead Agent.',
        )
      }
      if ((current.settings.lead.speed ?? 'native') === input.speed)
        return this.change(input.sessionId)
      return this.saveSettings(input.sessionId, {
        lead: { ...current.settings.lead, speed: input.speed },
        roles: current.settings.roles.filter((role) => !role.retiredAt),
      })
    })
  }

  rename(sessionId: string, title: string): SessionCatalogChange {
    const updatedAt = new Date().toISOString()
    this.database.transaction((transaction) => {
      const result = transaction
        .update(sessions)
        .set({ title, titleSource: 'user', updatedAt })
        .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'archived')))
        .run()
      if (result.changes === 0) throw new Error('Session does not exist.')
      syncSessionSearchDocTx(transaction, sessionId)
      transaction
        .update(sessionCatalogRevisions)
        .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
        .where(eq(sessionCatalogRevisions.id, 1))
        .run()
    })
    return this.change(sessionId)
  }

  markRead(sessionId: string, throughSequence: number): SessionCatalogChange {
    this.database.transaction((transaction) => {
      const session = transaction
        .select({ lastSeenMessageSequence: sessions.lastSeenMessageSequence })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), ne(sessions.status, 'archived')))
        .get()
      if (!session) throw new Error('Session does not exist.')

      const message = transaction
        .select({ sequence: conversationMessages.sequence })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.sessionId, sessionId),
            eq(conversationMessages.role, 'assistant'),
            eq(conversationMessages.state, 'complete'),
            eq(conversationMessages.isVisible, true),
            lte(conversationMessages.sequence, throughSequence),
          ),
        )
        .orderBy(desc(conversationMessages.sequence))
        .get()
      const lastSeen = session.lastSeenMessageSequence ?? -1
      if (!message || message.sequence <= lastSeen) return
      transaction
        .update(sessions)
        .set({ lastSeenMessageSequence: message.sequence })
        .where(eq(sessions.id, sessionId))
        .run()
      transaction
        .update(sessionCatalogRevisions)
        .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
        .where(eq(sessionCatalogRevisions.id, 1))
        .run()
    })
    return this.change(sessionId)
  }

  archive(
    sessionId: string,
    operationId?: string,
    options?: { removeWorktree?: boolean },
  ): SessionCatalogChange {
    const archivedAt = new Date().toISOString()
    this.database.transaction((transaction) => {
      const target = transaction
        .select({
          id: sessions.id,
          parentSessionId: sessions.parentSessionId,
          archivedAt: sessions.archivedAt,
          worktreeId: sessions.worktreeId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      if (!target) throw new Error('Session does not exist.')
      if (!target.archivedAt)
        assertArchiveCommit(transaction, { kind: 'session', sessionId }, operationId)
      const cascadeScope = target.parentSessionId
        ? eq(sessions.id, sessionId)
        : or(eq(sessions.id, sessionId), eq(sessions.parentSessionId, sessionId))
      const updated = transaction
        .update(sessions)
        .set({ status: 'archived', archivedAt, pinnedAt: null, updatedAt: archivedAt })
        .where(and(cascadeScope, ne(sessions.status, 'archived')))
        .returning({ id: sessions.id })
        .all()
      if (updated.length === 0) return
      if (!target.parentSessionId && target.worktreeId) {
        if (options?.removeWorktree) {
          transaction
            .update(sessionWorktrees)
            .set({ status: 'removed', removedAt: archivedAt, updatedAt: archivedAt })
            .where(eq(sessionWorktrees.id, target.worktreeId))
            .run()
        } else {
          transaction
            .update(sessionWorktrees)
            .set({ status: 'preserved', updatedAt: archivedAt })
            .where(
              and(
                eq(sessionWorktrees.id, target.worktreeId),
                eq(sessionWorktrees.status, 'active'),
              ),
            )
            .run()
        }
      }
      const archivedSessionIds = updated.map((row) => row.id)
      transaction
        .update(roleDelegations)
        .set({ resumeClaimedAt: archivedAt, updatedAt: archivedAt })
        .where(
          and(
            inArray(roleDelegations.sessionId, archivedSessionIds),
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
            isNull(roleDelegations.resumeClaimedAt),
          ),
        )
        .run()
      for (const row of updated) {
        updateSessionNativeMetadata(transaction, row.id)
        syncSessionArchiveFlagTx(transaction, row.id, true)
      }
      if (!target.parentSessionId && target.worktreeId) {
        syncWorktreeSearchDocTx(transaction, target.worktreeId)
      }
      transaction
        .update(sessionCatalogRevisions)
        .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
        .where(eq(sessionCatalogRevisions.id, 1))
        .run()
    })
    const change = this.change(sessionId)
    return options?.removeWorktree ? { ...change, worktreeRemoved: true } : change
  }

  restore(sessionId: string): SessionCatalogChange {
    const restoredAt = new Date().toISOString()
    this.database.transaction((transaction) => {
      const target = transaction
        .select({
          id: sessions.id,
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          status: sessions.status,
          archivedAt: sessions.archivedAt,
          worktreeId: sessions.worktreeId,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .get()
      if (!target) throw new Error('Session does not exist.')
      if (workspaceArchiveBlocked(transaction, target.projectId, sessionId))
        throw new Error('This archive is still settling. Check its result before restoring.')
      if (target.parentSessionId) {
        const parent = transaction
          .select({ archivedAt: sessions.archivedAt, status: sessions.status })
          .from(sessions)
          .where(eq(sessions.id, target.parentSessionId))
          .get()
        if (!parent || parent.archivedAt || parent.status === 'archived')
          throw new Error('Restore the parent Session before restoring a side chat.')
      }
      const archivedFilter = sql`(${sessions.archivedAt} IS NOT NULL OR ${sessions.status} = 'archived')`
      if (!target.archivedAt && target.status !== 'archived') return
      if (!target.parentSessionId && target.worktreeId) {
        const worktree = transaction
          .select()
          .from(sessionWorktrees)
          .where(eq(sessionWorktrees.id, target.worktreeId))
          .get()
        if (!worktree || worktree.status === 'removed' || worktree.status === 'removing') {
          throw new SessionWorktreeConflictError(
            'This Session’s worktree was removed and cannot be restored.',
          )
        }
        const activeOwner = transaction
          .select({ id: sessions.id, title: sessions.title })
          .from(sessions)
          .where(
            and(
              eq(sessions.worktreeId, target.worktreeId),
              isNull(sessions.parentSessionId),
              isNull(sessions.archivedAt),
              ne(sessions.status, 'archived'),
              ne(sessions.id, sessionId),
            ),
          )
          .limit(1)
          .get()
        if (activeOwner) {
          throw new SessionWorktreeConflictError(
            `This Session’s worktree is now in use by “${activeOwner.title}”.`,
          )
        }
        if (worktree.status === 'preserved') {
          transaction
            .update(sessionWorktrees)
            .set({ status: 'active', updatedAt: restoredAt })
            .where(eq(sessionWorktrees.id, target.worktreeId))
            .run()
        }
      }
      const cascadeScope = target.parentSessionId
        ? and(eq(sessions.id, sessionId), archivedFilter)
        : or(
            and(eq(sessions.id, sessionId), archivedFilter),
            and(
              eq(sessions.parentSessionId, sessionId),
              target.archivedAt ? eq(sessions.archivedAt, target.archivedAt) : sql`0`,
            ),
          )
      const restored = transaction
        .update(sessions)
        .set({
          status: 'draft',
          archivedAt: null,
          sidebarHidden: sql<boolean>`CASE WHEN ${sessions.parentSessionId} IS NOT NULL THEN 1 ELSE 0 END`,
          updatedAt: restoredAt,
        })
        .where(cascadeScope)
        .returning({ id: sessions.id })
        .all()
      if (restored.length === 0) return
      for (const row of restored) {
        updateSessionNativeMetadata(transaction, row.id)
        syncSessionArchiveFlagTx(transaction, row.id, false)
      }
      if (!target.parentSessionId && target.worktreeId) {
        syncWorktreeSearchDocTx(transaction, target.worktreeId)
      }
      transaction
        .update(sessionCatalogRevisions)
        .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
        .where(eq(sessionCatalogRevisions.id, 1))
        .run()
    })
    return this.change(sessionId)
  }

  setSidebarHidden(input: SessionSidebarHiddenInput): SessionCatalogChange {
    return this.database.transaction((transaction) => {
      const row = transaction
        .select({
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          groupId: sessionGroupMembers.groupId,
        })
        .from(sessions)
        .leftJoin(sessionGroupMembers, eq(sessionGroupMembers.sessionId, sessions.id))
        .where(
          and(
            eq(sessions.id, input.sessionId),
            isNull(sessions.archivedAt),
            ne(sessions.status, 'archived'),
          ),
        )
        .get()
      if (!row) throw new Error('This Session is no longer available.')
      if (row.parentSessionId)
        throw new Error('Side chats do not appear in the main Session sidebar.')
      assertProjectAvailable(transaction, row.projectId)
      let { revision } = readGroupRevision(transaction, row.projectId)
      const updated = transaction
        .update(sessions)
        .set(input.hidden ? { sidebarHidden: true, pinnedAt: null } : { sidebarHidden: false })
        .where(
          and(
            eq(sessions.id, input.sessionId),
            or(
              ne(sessions.sidebarHidden, input.hidden),
              input.hidden ? sql`${sessions.pinnedAt} IS NOT NULL` : sql`0`,
            ),
          ),
        )
        .run()
      const dissolvedGroupId =
        updated.changes && input.hidden && row.groupId
          ? dissolveIfSidebarEmpty(transaction, row.projectId, row.groupId)
          : undefined
      if (updated.changes) {
        revision += 1
        transaction
          .update(projects)
          .set({ sessionGroupRevision: revision })
          .where(eq(projects.id, row.projectId))
          .run()
        bumpCatalogRevision(transaction)
      }
      return this.change(input.sessionId, {
        groupRevision: revision,
        ...(dissolvedGroupId ? { dissolvedGroupId } : {}),
      })
    })
  }

  setPinned(input: SessionPinInput): SessionCatalogChange {
    return setSessionPinnedQuery(
      {
        database: this.database,
        change: (sessionId, groupRevision) => this.change(sessionId, { groupRevision }),
        conflictError: (message) => new SessionSettingsConflictError(message),
      },
      input,
    )
  }

  change(
    sessionId: string,
    extra?: { groupRevision?: number | undefined; dissolvedGroupId?: string | undefined },
  ): SessionCatalogChange {
    const session = this.find(sessionId)
    if (!session) throw new Error('Session does not exist.')
    const revision = this.database
      .select({ revision: sessionCatalogRevisions.revision })
      .from(sessionCatalogRevisions)
      .where(eq(sessionCatalogRevisions.id, 1))
      .get()?.revision
    if (revision === undefined) throw new Error('Session Catalog revision is unavailable.')
    let worktreeRemoved = false
    if (session.status === 'archived') {
      const bound = this.database
        .select({ status: sessionWorktrees.status })
        .from(sessions)
        .innerJoin(sessionWorktrees, eq(sessions.worktreeId, sessionWorktrees.id))
        .where(eq(sessions.id, sessionId))
        .get()
      worktreeRemoved = bound?.status === 'removed'
    }
    const result: SessionCatalogChange = {
      kind: 'change',
      revision,
      session,
      ...(worktreeRemoved ? { worktreeRemoved: true } : {}),
      ...(extra?.groupRevision !== undefined ? { groupRevision: extra.groupRevision } : {}),
      ...(extra?.dissolvedGroupId ? { dissolvedGroupId: extra.dissolvedGroupId } : {}),
    }
    if (SessionRepository.responseBytes(result) > SESSION_CATALOG_PAGE_BYTES) {
      throw new OversizedCatalogSessionError(session)
    }
    return result
  }

  private static responseBytes(value: SessionCatalogPage | SessionCatalogChange): number {
    return Buffer.byteLength(
      JSON.stringify({
        type: 'session-catalog.response',
        requestId: '00000000-0000-0000-0000-000000000000',
        result: { ok: true, value },
      }),
      'utf8',
    )
  }

  private static settingsValues(
    sessionId: string,
    revision: number,
    settings: Pick<SessionSettings, 'lead'>,
    createdAt: string,
  ): SettingsRevisionValues {
    return {
      sessionId,
      revision,
      leadAgentId: settings.lead.agentId,
      leadModel: settings.lead.model,
      leadEffort: settings.lead.effort,
      leadSpeed: settings.lead.speed ?? 'native',
      leadCapability: settings.lead.capability ?? 'write',
      leadPermissionMode:
        settings.lead.permissionMode ?? defaultLeadPermissionMode(settings.lead.agentId),
      runningMessagePolicy: 'next_round',
      createdAt,
    }
  }

  private static toSession(
    session: SessionRow,
    settings: SettingsRevisionRow,
    activeRoles?: SessionRole[],
    latestRun?: LatestRunActivity,
    latestCompletedMessageSequence?: number,
    groupId: string | null = null,
    sideChatHasContext?: boolean,
    worktree?: SessionWorktreeSummary,
  ): CollaborationSession {
    const title = projectSessionTitle(
      session.title,
      session.titleSource,
      session.parentSessionId ? 'side_chat' : 'session',
    )
    const writeGrants = parseWriteApprovalGrants(session.autoApproveWriteGrantsJson)
    const result: CollaborationSession = {
      id: session.id,
      projectId: session.projectId,
      title: title.title,
      titleSource: title.titleSource,
      ...(title.titlePlaceholderKind ? { titlePlaceholderKind: title.titlePlaceholderKind } : {}),
      status: session.archivedAt ? 'archived' : session.status,
      activity: deriveSessionActivity(session.archivedAt ? 'archived' : session.status, latestRun),
      hasUnread: hasUnreadSessionMessage(
        session.lastSeenMessageSequence,
        latestCompletedMessageSequence,
      ),
      settingsRevision: session.settingsRevision,
      settings: SessionRepository.toSettings(settings, activeRoles),
      ...(session.autoApproveReadOnlyDelegations ? { autoApproveReadOnlyDelegations: true } : {}),
      ...(writeGrants.length > 0 ? { autoApproveWriteGrants: writeGrants } : {}),
      ...(session.delegationLimitDisabled ? { delegationLimitDisabled: true } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
    }
    if (groupId) result.groupId = groupId
    if (session.archivedAt) result.archivedAt = session.archivedAt
    if (session.pinnedAt) result.pinnedAt = session.pinnedAt
    if (session.sidebarHidden) result.sidebarHidden = true
    if (worktree) result.worktree = worktree
    if (session.parentSessionId) {
      result.parentSessionId = session.parentSessionId
      if (sideChatHasContext !== undefined) result.sideChatHasContext = sideChatHasContext
    }
    if (session.sideChatOrigin) result.sideChatOrigin = session.sideChatOrigin
    if (
      session.sideChatOrigin === 'selection' &&
      session.anchorMessageId &&
      session.anchorQuote !== null &&
      session.anchorQuotePreview !== null &&
      session.anchorStartOffset !== null &&
      session.anchorEndOffset !== null
    ) {
      result.sideChatAnchor = sideChatAnchorSchema.parse({
        messageId: session.anchorMessageId,
        quote: session.anchorQuote,
        quotePreview: session.anchorQuotePreview,
        startOffset: session.anchorStartOffset,
        endOffset: session.anchorEndOffset,
      })
    }
    return result
  }

  private static toSettings(
    settings: SettingsRevisionRow,
    activeRoles?: SessionRole[],
  ): SessionSettings {
    const roles =
      activeRoles && activeRoles.length > 0
        ? activeRoles
        : [defaultBuiltInSessionAdvisorRole(settings.leadAgentId)]
    return {
      lead: {
        agentId: settings.leadAgentId,
        model: settings.leadModel,
        effort: settings.leadEffort,
        speed: settings.leadSpeed,
        capability: settings.leadCapability,
        permissionMode: settings.leadPermissionMode,
      },
      roles,
    }
  }
}
