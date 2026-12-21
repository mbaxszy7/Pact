import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm'

import {
  NATIVE_RECENT_CANDIDATES,
  NATIVE_ATTENTION_CANDIDATES,
  SESSION_CATALOG_PAGE_BYTES,
  type CollaborationSession,
  type NativeJumpListSuppressionInput,
  type NativeSessionOpenInput,
  type NativeSessionRow,
  type SessionCatalogChange,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import { liveProjects, liveSessions } from '../live-predicates.js'
import {
  nativePresenceMetadata,
  projects,
  sessionOpenOperations,
  sessions,
} from '../schema/index.js'
import { hasUnreadSessionMessage, projectSessionTitle } from '../session-projection.js'
import { readGroupRevision } from './session-group-queries.js'

export interface SessionNativeHost {
  readonly database: PactDrizzleDatabase
  readonly find: (sessionId: string) => CollaborationSession | undefined
  readonly change: (sessionId: string) => SessionCatalogChange
  readonly responseBytes: (value: SessionCatalogChange) => number
  readonly oversizedError: (session?: Pick<CollaborationSession, 'id' | 'title'>) => Error
}

function nativeMenuText(value: string): string {
  // Native menu labels must not retain control characters from user-owned titles.
  return (
    value
      .replace(/\p{Cc}/gu, ' ')
      .trim()
      .slice(0, 120) || 'Untitled'
  )
}

export function nativeInitialized(database: PactDrizzleDatabase): boolean {
  return (
    database
      .select({ initialized: nativePresenceMetadata.initialized })
      .from(nativePresenceMetadata)
      .where(eq(nativePresenceMetadata.id, 1))
      .get()?.initialized === true
  )
}

export function nativeInitializationPage(database: PactDrizzleDatabase, after?: string): string[] {
  return database
    .select({ id: sessions.id })
    .from(sessions)
    .where(after ? gt(sessions.id, after) : undefined)
    .orderBy(asc(sessions.id))
    .limit(25)
    .all()
    .map((row) => row.id)
}

export function finishNativeInitialization(database: PactDrizzleDatabase): void {
  database
    .update(nativePresenceMetadata)
    .set({ initialized: true })
    .where(eq(nativePresenceMetadata.id, 1))
    .run()
}

export function nativeAttentionTotal(database: PactDrizzleDatabase): number {
  return (
    database
      .select({ total: nativePresenceMetadata.attentionTotal })
      .from(nativePresenceMetadata)
      .where(eq(nativePresenceMetadata.id, 1))
      .get()?.total ?? 0
  )
}

export function nativeNeedsAttention(database: PactDrizzleDatabase, sessionId: string): boolean {
  return (
    database
      .select({ attention: sessions.needsAttention })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()?.attention === true
  )
}

/** Metadata only: no directory probe, native connection, body read, or task admission. */
export function findNativeRow(
  database: PactDrizzleDatabase,
  sessionId: string,
): NativeSessionRow | undefined {
  const row = database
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

export function nativeRecent(database: PactDrizzleDatabase): NativeSessionRow[] {
  const ids = database.all<{ id: string }>(sql`
    SELECT ${sessions.id} AS id
    FROM ${sessions} INDEXED BY sessions_native_recent_idx
    WHERE ${sessions.workspaceVisible} = 1
      AND ${sessions.needsAttention} = 0
      AND ${sessions.lastOpenedOrdinal} IS NOT NULL
      AND ${sessions.parentSessionId} IS NULL
    ORDER BY ${sessions.lastOpenedOrdinal} DESC, ${sessions.id} DESC
    LIMIT ${NATIVE_RECENT_CANDIDATES}
  `)
  return ids.flatMap((row) => {
    const item = findNativeRow(database, row.id)
    return item ? [item] : []
  })
}

export function nativeQuitRecent(database: PactDrizzleDatabase): NativeSessionRow[] {
  // The two indexed partitions cover every visible opened Session. Their top
  // five can contribute at most ten candidates to the final five.
  const select = (attention: boolean) =>
    database.all<{ id: string; ordinal: number | null }>(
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
      const row = findNativeRow(database, item.id)
      return row ? [row] : []
    })
}

export function nativeAttention(
  database: PactDrizzleDatabase,
  after?: { ordinal: number; id: string },
): Array<{ row: NativeSessionRow; ordinal: number }> {
  const read = (tail: SQL | undefined, limit: number) =>
    database
      .select({ id: sessions.id, ordinal: sessions.lastOpenedOrdinal })
      .from(sessions)
      .where(and(sql`${sessions.workspaceVisible} = 1 AND ${sessions.needsAttention} = 1`, tail))
      .orderBy(desc(sessions.lastOpenedOrdinal), desc(sessions.id))
      .limit(limit)
      .all()
  const ids =
    after?.ordinal === 0
      ? read(
          and(isNull(sessions.lastOpenedOrdinal), lt(sessions.id, after.id)),
          NATIVE_ATTENTION_CANDIDATES,
        )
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
          NATIVE_ATTENTION_CANDIDATES,
        )
  // Seek opened and never-opened partitions independently. A nullable OR tail
  // otherwise scans every earlier attention entry before reaching this page.
  if (after && after.ordinal > 0 && ids.length < NATIVE_ATTENTION_CANDIDATES)
    ids.push(...read(isNull(sessions.lastOpenedOrdinal), NATIVE_ATTENTION_CANDIDATES - ids.length))
  return ids.flatMap((item) => {
    const row = findNativeRow(database, item.id)
    return row ? [{ row, ordinal: item.ordinal ?? 0 }] : []
  })
}

export function resolveNativeSession(
  host: SessionNativeHost,
  sessionId: string,
): SessionCatalogChange {
  return host.database.transaction((transaction) => {
    const row = findNativeRow(host.database, sessionId)
    if (!row) throw new Error('This Session or its Project is archived or no longer available.')
    const meta = transaction
      .select({ parentSessionId: sessions.parentSessionId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .get()
    if (meta?.parentSessionId) {
      if (!findNativeRow(host.database, meta.parentSessionId))
        throw new Error('This Session or its Project is archived or no longer available.')
      const resolvedSideChat = host.find(sessionId)
      const result: SessionCatalogChange = {
        ...host.change(meta.parentSessionId),
        groupRevision: readGroupRevision(transaction, row.projectId).revision,
        ...(resolvedSideChat ? { resolvedSideChat } : {}),
      }
      if (host.responseBytes(result) > SESSION_CATALOG_PAGE_BYTES) {
        throw host.oversizedError(result.session)
      }
      return result
    }
    return {
      ...host.change(sessionId),
      groupRevision: readGroupRevision(transaction, row.projectId).revision,
    }
  })
}

export function recordNativeOpened(
  database: PactDrizzleDatabase,
  input: NativeSessionOpenInput,
): boolean {
  return database.transaction((transaction) => {
    if (!findNativeRow(database, input.sessionId)) throw new Error('This Session is unavailable.')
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

export function updateNativeJumpListSuppression(
  database: PactDrizzleDatabase,
  input: NativeJumpListSuppressionInput,
): boolean {
  return database.transaction((transaction) => {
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
