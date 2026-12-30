import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm'
import { randomUUID } from 'node:crypto'

import type {
  CollaborationSession,
  ConversationMentionPreviewResult,
  ConversationMentionSearchInput,
  ConversationMentionSearchResult,
  DefaultSessionSettings,
  ListSessionsToolInput,
  ListSessionsToolResult,
  ReadParentSessionToolInput,
  ReadParentSessionToolResult,
  ReadSessionToolInput,
  ReadSessionToolResult,
  SessionRole,
  SessionSettings,
  SessionSettingsSavePayload,
  SessionTitleSource,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  LeadSwitchBlockReason,
  SessionLeadModelSaveInput,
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
  projectAssistantDisplayText,
  SESSION_CATALOG_PAGE_BYTES,
  SESSION_CATALOG_PAGE_ITEMS,
  sessionPermissionModeSchema,
  sessionSettingsSavePayloadSchema,
  SIDE_CHAT_LIST_PAGE_BYTES,
  SIDE_CHAT_LIST_PAGE_ITEMS,
  sideChatAnchorSchema,
  writeApprovalGrantSchema,
} from '@pact/contracts'

import {
  buildConversationAttachmentSnapshot,
  searchConversationMentions,
} from './conversation-mention-queries.js'
import { isAutomaticWorkflowHandoffSql } from './conversation-repository/helpers.js'
import { revokeOrdinaryDeliveries } from './conversation-repository/result-delivery.js'
import {
  readEffectiveDefaultPermissionModeTx,
  saveProjectOverrideTx,
  SessionPermissionConfirmationError,
} from './default-session-settings-repository.js'
import { lazyStatement, type PactDrizzleDatabase } from './drizzle-database.js'
import { effectiveSessionSettings } from './effective-session-settings.js'
import { liveRootSessions, liveSideChatsOf, sidebarVisibleSessions } from './live-predicates.js'
import { updateSessionNativeMetadata } from './native-presence-metadata.js'
import { readPinnedSkills, pinnedSkillsJson } from './pinned-skills.js'
import {
  agentRuns,
  conversationMessages,
  nativeForkIntents,
  resultDeliveries,
  roleDelegations,
  sessionCatalogRevisions,
  sessionRoles,
  sessionSettingsRevisions,
  sessionWorktrees,
  sessions,
  sessionForkOperations,
  nativeAgentContexts,
  projects,
  sessionGroups,
  sessionGroupMembers,
} from './schema/index.js'
import {
  syncSessionArchiveFlagTx,
  syncSessionSearchDocTx,
  syncWorktreeSearchDocTx,
} from './search-index-mutations.js'
import {
  queryParentSessionIncrementalRead,
  querySessionControlList,
  querySessionControlRead,
  supersedePendingLeadHandoffProposalsTx,
} from './session-control-queries.js'
import {
  countAllChildSideChats,
  deleteSessionPermanently,
  hasActiveForkOperation,
  hasActiveWorkspaceRecovery,
  listAllChildSideChatIds,
  type DeleteSessionPermanentlyInput,
  type DeleteSessionPermanentlyResult,
} from './session-delete-queries.js'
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
  findNativeRow as findNativeRowQuery,
  finishNativeInitialization as finishNativeInitializationQuery,
  nativeAttention as nativeAttentionQuery,
  nativeAttentionTotal as nativeAttentionTotalQuery,
  nativeInitializationPage as nativeInitializationPageQuery,
  nativeInitialized as nativeInitializedQuery,
  nativeNeedsAttention as nativeNeedsAttentionQuery,
  nativeQuitRecent as nativeQuitRecentQuery,
  nativeRecent as nativeRecentQuery,
  recordNativeOpened as recordNativeOpenedQuery,
  resolveNativeSession as resolveNativeSessionQuery,
  updateNativeJumpListSuppression as updateNativeJumpListSuppressionQuery,
} from './session-repository/session-native-queries.js'
import {
  hasPinnedSessionsTx,
  pinnedRootSessionsPredicate,
  SessionPinLimitError,
  setSessionPinned as setSessionPinnedQuery,
} from './session-repository/session-pin-queries.js'
import {
  parseWriteApprovalGrants,
  readActiveSessionRolesMapTx,
  toSessionRole,
} from './session-repository/session-role-queries.js'
import {
  buildReplacementGateQueries,
  buildSessionSettingsRevisionValues,
  saveSessionPermission as saveSessionPermissionMutation,
  saveSessionSettings as saveSessionSettingsMutation,
  saveSessionSpeed as saveSessionSpeedMutation,
  getLeadSwitchBlockReason,
  saveSessionLeadModel,
  SessionSettingsConflictError,
  type SessionSettingsHost,
} from './session-repository/session-settings-mutations.js'
import {
  SessionWorktreeConflictError,
  toSessionWorktreeSummary,
} from './session-worktree-repository.js'
import { trimToSurrogateSafePrefix } from './side-chat-persistence.js'

export {
  SessionPermissionConfirmationError,
  SessionPinLimitError,
  SessionSettingsConflictError,
  StaleSessionGroupError,
}
import {
  assertArchiveCommit,
  assertProjectAvailable,
  WorkspaceArchiveConflictError,
  archiveScopeHasNativeWork,
  workspaceArchiveBlocked,
} from './workspace-archive-repository.js'

type SessionRow = typeof sessions.$inferSelect
type SettingsRevisionRow = typeof sessionSettingsRevisions.$inferSelect
type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]

type NavigationAnchor = {
  id: string
  createdAt: string
  groupPosition?: number | undefined
  pinnedAt?: string | undefined
}
type NavigationEntry = { session: CollaborationSession; groupPosition: number | null }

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

export const latestUserPromptRaw = sql<string | null>`(
  SELECT substr(m.content, 1, 512)
  FROM conversation_messages m INDEXED BY conversation_messages_session_role_state_sequence_idx
  WHERE m.session_id = ${sessions.id} AND m.role = 'user' AND m.state = 'complete' AND m.is_visible = 1
    AND NOT ${isAutomaticWorkflowHandoffSql()}
  ORDER BY m.sequence DESC LIMIT 1
)`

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

// The partial index is sparse but unordered. Probe it first so inactive sessions
// never walk their history. The created index also supplies the rowid tie-break.
function latestEligibleRunId(sessionId: ReturnType<typeof sql>) {
  const eligible = sql`session_id = ${sessionId} AND control_disposition <> 'abandoned' AND run_purpose <> 'incremental_triage' AND fork_source_run_id IS NULL
          AND (role_persistence = 'ephemeral_cold' OR NOT EXISTS (SELECT 1 FROM native_agent_contexts n WHERE n.session_id=agent_runs.session_id AND n.role_id=agent_runs.role_id AND n.binding_generation<>agent_runs.binding_generation))`
  const active = sql`status IN ('starting', 'running', 'recovering')`
  return sql<string>`coalesce(
    (SELECT id FROM agent_runs INDEXED BY agent_runs_session_created_idx
      WHERE ${eligible} AND ${active}
        AND created_at = (SELECT max(created_at) FROM agent_runs INDEXED BY agent_runs_active_per_session_idx
          WHERE ${eligible} AND ${active})
      ORDER BY created_at DESC, rowid DESC LIMIT 1),
    (SELECT id FROM agent_runs INDEXED BY agent_runs_session_created_idx
      WHERE ${eligible} ORDER BY created_at DESC, rowid DESC LIMIT 1))`
}

export class SessionRepository {
  private readonly catalogRevision
  private readonly firstPage
  private readonly nextPage
  private readonly latestRun

  constructor(private readonly database: PactDrizzleDatabase) {
    this.catalogRevision = lazyStatement(() =>
      database
        .select({ revision: sessionCatalogRevisions.revision })
        .from(sessionCatalogRevisions)
        .where(eq(sessionCatalogRevisions.id, 1)),
    )
    this.firstPage = lazyStatement(() => this.pageQuery(false))
    this.nextPage = lazyStatement(() => this.pageQuery(true))
    this.latestRun = lazyStatement(() =>
      this.database
        .select({
          agentId: agentRuns.agentId,
          status: agentRuns.status,
          attemptCount: agentRuns.attemptCount,
        })
        .from(agentRuns)
        .where(eq(agentRuns.id, latestEligibleRunId(sql`${sql.placeholder('sessionId')}`))),
    )
  }

  private pageQuery(cursor: boolean) {
    const latestRunId = latestEligibleRunId(sql`${sessions.id}`)
    const latestCompletedSequence = sql<number | null>`(
        SELECT sequence FROM conversation_messages
        WHERE session_id = ${sessions.id} AND role = 'assistant' AND state = 'complete' AND is_visible = 1
        ORDER BY sequence DESC
        LIMIT 1
      )`.as('latest_completed_message_sequence')
    const after = cursor
      ? or(
          lt(sessions.createdAt, sql.placeholder('createdAt')),
          and(
            eq(sessions.createdAt, sql.placeholder('createdAt')),
            lt(sessions.id, sql.placeholder('id')),
          ),
        )
      : undefined
    return this.database
      .select({
        session: sessions,
        latestUserPromptRaw,
        forkError: sessionForkErrorExpr,
        settings: effectiveSessionSettings,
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
      .where(and(eq(sessions.projectId, sql.placeholder('projectId')), liveRootSessions(), after))
      .orderBy(desc(sessions.createdAt), desc(sessions.id))
      .limit(SESSION_CATALOG_PAGE_ITEMS + 1)
  }

  private settingsHost(): SessionSettingsHost {
    return {
      database: this.database,
      find: (id) => this.find(id),
      change: (id) => this.change(id),
    }
  }

  nativeInitialized(): boolean {
    return nativeInitializedQuery(this.database)
  }

  nativeAttentionRefreshPage(after = ''): string[] {
    return this.database
      .all<{ id: string }>(sql`SELECT id FROM sessions WHERE needs_attention=1
       AND id > ${after} ORDER BY id LIMIT 25`)
      .map((row) => row.id)
  }

  nativeInitializationPage(after?: string): string[] {
    return nativeInitializationPageQuery(this.database, after)
  }

  finishNativeInitialization(): void {
    finishNativeInitializationQuery(this.database)
  }

  nativeAttentionTotal(): number {
    return nativeAttentionTotalQuery(this.database)
  }

  nativeNeedsAttention(sessionId: string): boolean {
    return nativeNeedsAttentionQuery(this.database, sessionId)
  }

  nativeRecent(): NativeSessionRow[] {
    return nativeRecentQuery(this.database)
  }

  nativeQuitRecent(): NativeSessionRow[] {
    return nativeQuitRecentQuery(this.database)
  }

  nativeAttention(after?: {
    ordinal: number
    id: string
  }): Array<{ row: NativeSessionRow; ordinal: number }> {
    return nativeAttentionQuery(this.database, after)
  }

  /** Metadata only: no directory probe, native connection, body read, or task admission. */
  findNativeRow(sessionId: string): NativeSessionRow | undefined {
    return findNativeRowQuery(this.database, sessionId)
  }

  resolveNativeSession(sessionId: string): SessionCatalogChange {
    return resolveNativeSessionQuery(
      {
        database: this.database,
        find: (id) => this.find(id),
        change: (id) => this.change(id),
        responseBytes: (value) => SessionRepository.responseBytes(value),
        oversizedError: (session) => new OversizedCatalogSessionError(session),
      },
      sessionId,
    )
  }

  recordNativeOpened(input: NativeSessionOpenInput): boolean {
    return recordNativeOpenedQuery(this.database, input)
  }

  updateNativeJumpListSuppression(input: NativeJumpListSuppressionInput): boolean {
    return updateNativeJumpListSuppressionQuery(this.database, input)
  }

  readPage(projectId: string, cursor?: SessionCatalogCursor): SessionCatalogPage {
    return this.database.transaction((transaction) => {
      const revision = this.catalogRevision().get()?.revision
      if (revision === undefined) throw new Error('Session Catalog revision is unavailable.')
      if (cursor && (cursor.revision !== revision || cursor.projectId !== projectId)) {
        throw new StaleCatalogCursorError()
      }

      const rows = cursor
        ? this.nextPage().all({ projectId, createdAt: cursor.createdAt, id: cursor.id })
        : this.firstPage().all({ projectId })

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
          row.latestUserPromptRaw,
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
  listSideChatsPage(
    input: ListSideChatsInput,
    liveProjection?: {
      readonly liveBackgroundIds: ReadonlySet<string>
      readonly clearBackgroundAttentionIds: ReadonlySet<string>
    },
  ): ListSideChatsPage {
    const limit = Math.min(
      Math.max(1, input.limit ?? SIDE_CHAT_LIST_PAGE_ITEMS),
      SIDE_CHAT_LIST_PAGE_ITEMS,
    )
    const direction = input.direction ?? 'older'
    const liveIds = liveProjection?.liveBackgroundIds.size
      ? [...liveProjection.liveBackgroundIds].slice(0, 64)
      : []
    const clearAttentionIds = liveProjection?.clearBackgroundAttentionIds.size
      ? [...liveProjection.clearBackgroundAttentionIds].slice(0, 64)
      : []
    return this.database.transaction((transaction) => {
      const parent = transaction
        .select({ id: sessions.id, parentSessionId: sessions.parentSessionId })
        .from(sessions)
        .where(eq(sessions.id, input.parentSessionId))
        .get()
      if (!parent) throw new Error('Session does not exist.')
      if (parent.parentSessionId) throw new Error('Side chats cannot contain nested side chats.')

      const scopeFilter = and(liveSideChatsOf(input.parentSessionId))
      const effectiveAttentionSql =
        clearAttentionIds.length > 0
          ? sql`(${sessions.needsAttention} = 1 AND NOT ${inArray(sessions.id, clearAttentionIds)})`
          : sql`(${sessions.needsAttention} = 1)`
      const extraActiveExpr = liveIds.length > 0 ? sql` OR ${inArray(sessions.id, liveIds)}` : sql``
      const counts = transaction
        .select({
          activeCount: sql<number>`coalesce(sum(CASE WHEN (${effectiveAttentionSql} OR EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = "sessions"."id" AND r.fork_source_run_id IS NULL AND r.control_disposition <> 'abandoned' AND r.status IN ('starting', 'running', 'recovering') LIMIT 1)${extraActiveExpr}) THEN 1 ELSE 0 END), 0)`,
          attentionCount: sql<number>`coalesce(sum(CASE WHEN ${effectiveAttentionSql} THEN 1 ELSE 0 END), 0)`,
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
          previewRole: conversationMessages.role,
          previewRaw: sql<string | null>`substr(${conversationMessages.content}, 1, 512)`,
        })
        .from(sessions)
        .leftJoin(
          conversationMessages,
          sql`${conversationMessages.id} = (
            SELECT m.id
            FROM conversation_messages m
            WHERE m.session_id = "sessions"."id"
              AND m.is_visible = 1
              AND length(trim(m.content)) > 0
            ORDER BY m.sequence DESC
            LIMIT 1
          )`,
        )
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
        const preview =
          row.previewRole === 'assistant'
            ? projectAssistantDisplayText(row.previewRaw ?? '', { phase: 'preview' })
            : row.previewRaw
        const normalizedPreview = preview
          ? trimToSurrogateSafePrefix(preview.replace(/\s+/gu, ' ').trim(), 240)
          : ''
        const effectiveNeedsAttention =
          row.needsAttention && !liveProjection?.clearBackgroundAttentionIds.has(row.id)
        const summary: SideChatSummary = {
          id: row.id,
          parentSessionId: row.parentSessionId ?? input.parentSessionId,
          projectId: row.projectId,
          title: title.title,
          origin: row.sideChatOrigin ?? 'btw',
          anchorQuotePreview: row.anchorQuotePreview ?? null,
          previewText: normalizedPreview || null,
          status: row.status,
          isRunning:
            Boolean(row.isRunning) ||
            (!effectiveNeedsAttention && Boolean(liveProjection?.liveBackgroundIds.has(row.id))),
          needsAttention: effectiveNeedsAttention,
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
    const latestRunId = latestEligibleRunId(sql`${sessions.id}`)
    const projection = transaction
      .select({
        session: sessions,
        latestUserPromptRaw,
        settings: effectiveSessionSettings,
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
        row.latestUserPromptRaw,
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
        latestUserPromptRaw,
        settings: effectiveSessionSettings,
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

    const latestRun = this.latestRun().get({ sessionId })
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
          row.latestUserPromptRaw,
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
      .select(effectiveSessionSettings)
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
      readonly titleSource?: SessionTitleSource | undefined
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
          titleSource: options?.titleSource ?? 'placeholder',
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
                instructions: (parsedSettings.lead.instructions ?? '').trim(),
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
            pinnedSkillsJson: pinnedSkillsJson(role.pinnedSkills),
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
    stopReadOnlyRoleIds: readonly string[] = [],
    onBatches?: (ids: readonly string[]) => void,
  ): SessionCatalogChange {
    return saveSessionSettingsMutation(
      this.settingsHost(),
      sessionId,
      rawSettings,
      expectedRevision,
      stopReadOnlyRoleIds,
      onBatches,
    )
  }

  static replacementGateQueries(sessionId: string, retiredRoleIds: readonly string[]) {
    return buildReplacementGateQueries(sessionId, retiredRoleIds)
  }

  savePermission(input: SessionPermissionSaveInput): SessionCatalogChange {
    return saveSessionPermissionMutation(this.settingsHost(), input)
  }

  getLeadSwitchBlockReason(sessionId: string): LeadSwitchBlockReason | null {
    return getLeadSwitchBlockReason(this.database, sessionId)
  }

  saveLeadModel(input: SessionLeadModelSaveInput): SessionCatalogChange {
    return saveSessionLeadModel(this.settingsHost(), input)
  }

  saveSpeed(input: SessionSpeedSaveInput): SessionCatalogChange {
    return saveSessionSpeedMutation(this.settingsHost(), input)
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
        assertArchiveCommit(transaction, { kind: 'session', sessionId }, operationId, {
          destructive: Boolean(options?.removeWorktree),
        })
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
      supersedePendingLeadHandoffProposalsTx(transaction, archivedSessionIds)
      for (const id of archivedSessionIds) revokeOrdinaryDeliveries(transaction, id)
      transaction
        .update(resultDeliveries)
        .set({ leadDeliveryState: 'superseded' })
        .where(
          and(
            inArray(resultDeliveries.sessionId, archivedSessionIds),
            eq(resultDeliveries.leadDeliveryState, 'pending'),
          ),
        )
        .run()
      transaction
        .update(roleDelegations)
        .set({
          resumeClaimedAt: archivedAt,
          resumeFailedAt: null,
          resumeFailureReason: null,
          updatedAt: archivedAt,
        })
        .where(
          and(
            inArray(roleDelegations.sessionId, archivedSessionIds),
            inArray(roleDelegations.status, ['completed', 'declined', 'failed']),
            isNull(roleDelegations.resumeLeadRunId),
            or(isNull(roleDelegations.resumeClaimedAt), isNotNull(roleDelegations.resumeFailedAt)),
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

  assertRestoreAvailable(sessionId: string): void {
    const target = this.find(sessionId)
    if (!target) throw new WorkspaceArchiveConflictError('Session does not exist.')
    if (workspaceArchiveBlocked(this.database, target.projectId, sessionId)) {
      throw new WorkspaceArchiveConflictError(
        'This archive is still settling. Check its result before restoring.',
        'conversation.archive.settling',
      )
    }
    if (
      target.status === 'archived' &&
      archiveScopeHasNativeWork(this.database, { kind: 'session', sessionId }, [], {
        destructive: false,
      })
    ) {
      throw new WorkspaceArchiveConflictError(
        'This archive is still settling. Check its result before restoring.',
        'conversation.archive.settling',
      )
    }
    assertProjectAvailable(
      this.database,
      target.projectId,
      'conversation.archive.project_unavailable',
    )
    if (target.parentSessionId && this.find(target.parentSessionId)?.status !== 'archived') return
    if (target.parentSessionId) {
      throw new WorkspaceArchiveConflictError('Restore the parent Session first.')
    }
  }

  restore(sessionId: string, verifiedWorktreeId?: string): SessionCatalogChange {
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
      if (workspaceArchiveBlocked(transaction, target.projectId, sessionId)) {
        throw new WorkspaceArchiveConflictError(
          'This archive is still settling. Check its result before restoring.',
          'conversation.archive.settling',
        )
      }
      assertProjectAvailable(
        transaction,
        target.projectId,
        'conversation.archive.project_unavailable',
      )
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
        if (
          !worktree ||
          worktree.status === 'removed' ||
          worktree.status === 'removing' ||
          worktree.status === 'creating'
        ) {
          throw new SessionWorktreeConflictError(
            'This Session’s worktree needs verification before it can be restored.',
            { messageKey: 'conversation.archive.worktree_unavailable' },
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
            {
              messageKey: 'conversation.archive.worktree_owned',
              messageParams: { title: activeOwner.title },
            },
          )
        }
        if (worktree.status === 'preserved' || verifiedWorktreeId === worktree.id) {
          transaction
            .update(sessionWorktrees)
            .set({ status: 'active', removedAt: null, updatedAt: restoredAt })
            .where(eq(sessionWorktrees.id, target.worktreeId))
            .run()
        }
      }
      if (verifiedWorktreeId && target.worktreeId !== verifiedWorktreeId) {
        throw new SessionWorktreeConflictError(
          'This Session’s worktree binding changed during restore.',
        )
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
    const revision = this.catalogRevision().get()?.revision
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
  ) {
    return buildSessionSettingsRevisionValues(sessionId, revision, settings, createdAt)
  }

  private static toSession(
    session: SessionRow,
    settings: SettingsRevisionRow,
    promptRaw: string | null,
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
      workspaceGeneration: session.workspaceGeneration,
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
    const preview = trimToSurrogateSafePrefix((promptRaw ?? '').replace(/\s+/gu, ' ').trim(), 240)
    if (preview) result.latestUserPromptPreview = preview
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

  listForSessionControl(input: ListSessionsToolInput): ListSessionsToolResult {
    return querySessionControlList(this.database, input)
  }

  readForSessionControl(
    input: ReadSessionToolInput,
    throughSequence?: number,
  ): ReadSessionToolResult | undefined {
    return querySessionControlRead(this.database, input, throughSequence)
  }

  readParentForSideChat(
    input: ReadParentSessionToolInput & { readonly sideChatSessionId: string },
  ): ReadParentSessionToolResult | undefined {
    return queryParentSessionIncrementalRead(this.database, input)
  }

  searchConversationMentions(
    input: ConversationMentionSearchInput,
  ): ConversationMentionSearchResult {
    return searchConversationMentions(this.database, input)
  }

  buildConversationAttachmentSnapshot(input: {
    readonly activeProjectId: string
    readonly activeSessionId: string
    readonly targetSessionId: string
  }): ConversationMentionPreviewResult {
    return buildConversationAttachmentSnapshot(this.database, input)
  }

  countAllChildSideChats(sessionId: string): number {
    return countAllChildSideChats(this.database, sessionId)
  }

  listAllChildSideChatIds(sessionId: string): string[] {
    return listAllChildSideChatIds(this.database, sessionId)
  }

  hasActiveForkOperation(sessionId: string): boolean {
    return hasActiveForkOperation(this.database, sessionId)
  }

  hasActiveWorkspaceRecovery(sessionId: string): boolean {
    return hasActiveWorkspaceRecovery(this.database, sessionId)
  }

  deletePermanently(input: DeleteSessionPermanentlyInput): DeleteSessionPermanentlyResult {
    return deleteSessionPermanently(this.database, input)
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
        instructions: settings.leadInstructions,
        ...readPinnedSkills(settings.pinnedSkillsJson),
        permissionMode: settings.leadPermissionMode,
      },
      roles,
    }
  }
}
