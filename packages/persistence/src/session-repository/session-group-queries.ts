import { and, asc, desc, eq, gt, gte, inArray, lt, lte, or, sql } from 'drizzle-orm'

import type {
  CollaborationSession,
  CreateSessionGroupInput,
  DissolveSessionGroupInput,
  LocatedSessionNavigation,
  LocateSessionNavigationInput,
  MoveSessionGroupInput,
  SessionCreationState,
  SessionCreationStateInput,
  SessionGroup,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionGroupMutation,
  SessionGroupPage,
  SessionGroupPageCursor,
  SessionGroupPageInput,
  SessionMembership,
  SessionMembershipInput,
  SessionPageCursor,
  SessionPageScope,
  SetSessionGroupInput,
  UpdateSessionGroupInput,
} from '@pact/contracts'

import {
  SESSION_CATALOG_PAGE_BYTES,
  SESSION_CATALOG_PAGE_ITEMS,
  SESSION_GROUP_PAGE_BYTES,
  SESSION_GROUP_PAGE_ITEMS,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import {
  isSessionArchived,
  liveProjects,
  liveSessions,
  sidebarVisibleSessions,
} from '../live-predicates.js'
import {
  projects,
  sessionCatalogRevisions,
  sessionGroupMembers,
  sessionGroups,
  sessions,
} from '../schema/index.js'
import { assertProjectAvailable } from '../workspace-archive-repository.js'

type SessionDrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]
type SessionNavigationAnchor = {
  id: string
  createdAt: string
  groupPosition?: number | undefined
  pinnedAt?: string | undefined
}
export type SessionNavigationEntry = {
  session: CollaborationSession
  groupPosition: number | null
}
type SessionGroupRow = typeof sessionGroups.$inferSelect
type DrizzleTransaction = SessionDrizzleTransaction

export class StaleSessionGroupError extends Error {
  constructor() {
    super('Session groups changed while this operation was being saved. Reload and retry.')
  }
}

export interface SessionGroupHost {
  readonly database: PactDrizzleDatabase
  readonly find: (sessionId: string) => CollaborationSession | undefined
  readonly hasPinnedSessions: (transaction: SessionDrizzleTransaction, projectId: string) => boolean
  readonly readNavigationWindow: (
    transaction: SessionDrizzleTransaction,
    projectId: string,
    scope: SessionPageScope,
    direction: 'older' | 'newer',
    limit: number,
    anchor?: SessionNavigationAnchor,
    inclusive?: boolean,
  ) => SessionNavigationEntry[]
}

export function navigationCursor(
  projectId: string,
  scope: SessionPageScope,
  revision: number,
  direction: SessionPageCursor['direction'],
  entry: SessionNavigationEntry,
): SessionPageCursor {
  return {
    projectId,
    scope,
    revision,
    direction,
    id: entry.session.id,
    createdAt: entry.session.createdAt,
    ...(scope.kind === 'group' ? { groupPosition: entry.groupPosition ?? undefined } : {}),
    ...(scope.kind === 'pinned' && entry.session.pinnedAt
      ? { pinnedAt: entry.session.pinnedAt }
      : {}),
  }
}

function toSessionGroup(row: SessionGroupRow): SessionGroup {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    color: row.color,
    creationOrdinal: row.creationOrdinal,
    position: row.position,
    collapsed: row.collapsed,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function sameScope(left: SessionPageScope, right: SessionPageScope): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'ungrouped' || left.kind === 'pinned') return true
  return right.kind === 'group' && left.groupId === right.groupId
}

function scopeOf(groupId: string | null): SessionPageScope {
  return groupId ? { kind: 'group', groupId } : { kind: 'ungrouped' }
}

export function readSessionGroups(
  database: PactDrizzleDatabase,
  input: SessionGroupPageInput,
): SessionGroupPage {
  return database.transaction((transaction) => {
    const { revision } = readGroupRevision(transaction, input.projectId, 'visible')
    const direction = input.cursor?.direction ?? 'older'
    if (
      input.cursor &&
      (input.cursor.projectId !== input.projectId || input.cursor.revision !== revision)
    ) {
      throw new StaleSessionGroupError()
    }
    if (input.aroundGroupId) {
      const target = transaction
        .select()
        .from(sessionGroups)
        .where(
          and(
            eq(sessionGroups.projectId, input.projectId),
            eq(sessionGroups.id, input.aroundGroupId),
          ),
        )
        .get()
      if (!target) throw new Error('This Session group no longer exists.')
      const project = eq(sessionGroups.projectId, input.projectId)
      const before = transaction
        .select()
        .from(sessionGroups)
        .where(and(project, lt(sessionGroups.position, target.position)))
        .orderBy(desc(sessionGroups.position))
        .limit(10)
        .all()
      const after = transaction
        .select()
        .from(sessionGroups)
        .where(and(project, gt(sessionGroups.position, target.position)))
        .orderBy(asc(sessionGroups.position))
        .limit(11)
        .all()
      const groups = [...before.slice(0, 9).toReversed(), target, ...after.slice(0, 10)].map(
        toSessionGroup,
      )
      const cursor = (
        group: SessionGroup,
        cursorDirection: 'older' | 'newer',
      ): SessionGroupPageCursor => ({
        projectId: input.projectId,
        revision,
        direction: cursorDirection,
        position: group.position,
        id: group.id,
      })
      return {
        kind: 'groups',
        projectId: input.projectId,
        revision,
        groups,
        previousCursor: before.length > 9 ? cursor(groups[0]!, 'newer') : undefined,
        nextCursor: after.length > 10 ? cursor(groups.at(-1)!, 'older') : undefined,
      }
    }
    const after = input.cursor
      ? direction === 'older'
        ? or(
            gt(sessionGroups.position, input.cursor.position),
            and(
              eq(sessionGroups.position, input.cursor.position),
              gt(sessionGroups.id, input.cursor.id),
            ),
          )
        : or(
            lt(sessionGroups.position, input.cursor.position),
            and(
              eq(sessionGroups.position, input.cursor.position),
              lt(sessionGroups.id, input.cursor.id),
            ),
          )
      : undefined
    const rows = transaction
      .select()
      .from(sessionGroups)
      .where(and(eq(sessionGroups.projectId, input.projectId), after))
      .orderBy(
        direction === 'older' ? asc(sessionGroups.position) : desc(sessionGroups.position),
        direction === 'older' ? asc(sessionGroups.id) : desc(sessionGroups.id),
      )
      .limit(SESSION_GROUP_PAGE_ITEMS + 1)
      .all()
    const groups = rows.slice(0, SESSION_GROUP_PAGE_ITEMS).map(toSessionGroup)
    if (direction === 'newer') groups.reverse()
    if (Buffer.byteLength(JSON.stringify(groups), 'utf8') > SESSION_GROUP_PAGE_BYTES) {
      throw new Error('Session group page exceeded its byte budget.')
    }
    const hasMore = rows.length > groups.length
    const last = groups.at(-1)
    const first = groups[0]
    const nextCursor: SessionGroupPageCursor | undefined =
      (direction === 'older' ? hasMore : Boolean(input.cursor)) && last
        ? {
            projectId: input.projectId,
            revision,
            direction: 'older',
            position: last.position,
            id: last.id,
          }
        : undefined
    const previousCursor: SessionGroupPageCursor | undefined =
      (direction === 'newer' ? hasMore : Boolean(input.cursor)) && first
        ? {
            projectId: input.projectId,
            revision,
            direction: 'newer',
            position: first.position,
            id: first.id,
          }
        : undefined
    return {
      kind: 'groups',
      projectId: input.projectId,
      revision,
      groups,
      ...(nextCursor ? { nextCursor } : {}),
      ...(previousCursor ? { previousCursor } : {}),
    }
  })
}

export function readSessionGroup(
  database: PactDrizzleDatabase,
  input: SessionGroupDetailInput,
): SessionGroupDetail {
  return database.transaction((transaction) => {
    const { revision } = readGroupRevision(transaction, input.projectId)
    const row = transaction
      .select()
      .from(sessionGroups)
      .where(and(eq(sessionGroups.projectId, input.projectId), eq(sessionGroups.id, input.groupId)))
      .get()
    if (!row) return { exists: false, revision }
    const previous = transaction
      .select({ id: sessionGroups.id })
      .from(sessionGroups)
      .where(
        and(
          eq(sessionGroups.projectId, input.projectId),
          or(
            lt(sessionGroups.position, row.position),
            and(eq(sessionGroups.position, row.position), lt(sessionGroups.id, row.id)),
          ),
        ),
      )
      .orderBy(desc(sessionGroups.position), desc(sessionGroups.id))
      .limit(1)
      .get()
    const next = transaction
      .select({ id: sessionGroups.id })
      .from(sessionGroups)
      .where(
        and(
          eq(sessionGroups.projectId, input.projectId),
          or(
            gt(sessionGroups.position, row.position),
            and(eq(sessionGroups.position, row.position), gt(sessionGroups.id, row.id)),
          ),
        ),
      )
      .orderBy(asc(sessionGroups.position), asc(sessionGroups.id))
      .limit(1)
      .get()
    return {
      exists: true,
      group: toSessionGroup(row),
      revision,
      ...(previous ? { previousGroupId: previous.id } : {}),
      ...(next ? { nextGroupId: next.id } : {}),
    }
  })
}

export function readSessionMembership(
  database: PactDrizzleDatabase,
  input: SessionMembershipInput,
): SessionMembership {
  return database.transaction((transaction) => {
    const { revision } = readGroupRevision(transaction, input.projectId)
    return readMembership(transaction, input, revision)
  })
}

export function locateSessionNavigation(
  host: SessionGroupHost,
  input: LocateSessionNavigationInput,
): LocatedSessionNavigation {
  return host.database.transaction((transaction) => {
    const { revision } = readGroupRevision(transaction, input.projectId, 'visible')
    const catalogRevision = readCatalogRevision(transaction)
    const membership = readMembership(transaction, input, revision)
    if (!membership.exists || membership.archived) {
      return {
        membership,
        catalogRevision,
        sessions: [],
        groups: [],
        hasGroups: false,
        hasPinned: false,
      }
    }
    if (!membership.createdAt) throw new Error('The Session is unavailable for navigation.')
    const isPinned = Boolean(membership.pinnedAt)
    const scope: SessionPageScope = isPinned ? { kind: 'pinned' } : scopeOf(membership.groupId)
    const anchor = {
      id: input.sessionId,
      createdAt: membership.createdAt,
      ...(isPinned ? { pinnedAt: membership.pinnedAt ?? undefined } : {}),
      ...(!isPinned ? { groupPosition: membership.groupPosition } : {}),
    }
    const olderRows = host.readNavigationWindow(
      transaction,
      input.projectId,
      scope,
      'older',
      SESSION_CATALOG_PAGE_ITEMS + 1,
      anchor,
      true,
    )
    const newerRows = host.readNavigationWindow(
      transaction,
      input.projectId,
      scope,
      'newer',
      SESSION_CATALOG_PAGE_ITEMS + 1,
      anchor,
    )
    const idealNewer = Math.floor((SESSION_CATALOG_PAGE_ITEMS - 1) / 2)
    const idealOlder = SESSION_CATALOG_PAGE_ITEMS - idealNewer
    let takeNewer = Math.min(newerRows.length, idealNewer)
    let takeOlder = Math.min(olderRows.length, idealOlder)
    if (takeNewer + takeOlder < SESSION_CATALOG_PAGE_ITEMS) {
      takeOlder += Math.min(
        olderRows.length - takeOlder,
        SESSION_CATALOG_PAGE_ITEMS - (takeNewer + takeOlder),
      )
    }
    if (takeNewer + takeOlder < SESSION_CATALOG_PAGE_ITEMS) {
      takeNewer += Math.min(
        newerRows.length - takeNewer,
        SESSION_CATALOG_PAGE_ITEMS - (takeNewer + takeOlder),
      )
    }
    const window = [...newerRows.slice(0, takeNewer).toReversed(), ...olderRows.slice(0, takeOlder)]
    const groupPage =
      !isPinned && membership.groupId
        ? readSessionGroups(host.database, {
            projectId: input.projectId,
            aroundGroupId: membership.groupId,
          })
        : undefined
    const hasGroups = Boolean(
      groupPage ||
      transaction
        .select({ id: sessionGroups.id })
        .from(sessionGroups)
        .where(eq(sessionGroups.projectId, input.projectId))
        .limit(1)
        .get(),
    )
    const hasPinned = isPinned || host.hasPinnedSessions(transaction, input.projectId)
    const lastSession = window.at(-1)
    const firstSession = window[0]
    const result: LocatedSessionNavigation = {
      membership,
      catalogRevision,
      sessions: window.map((entry) => entry.session),
      groups: groupPage?.groups ?? [],
      hasGroups,
      hasPinned,
      ...(lastSession && olderRows.length > takeOlder
        ? {
            nextCursor: navigationCursor(
              input.projectId,
              scope,
              catalogRevision,
              'older',
              lastSession,
            ),
          }
        : {}),
      ...(firstSession && newerRows.length > takeNewer
        ? {
            previousCursor: navigationCursor(
              input.projectId,
              scope,
              catalogRevision,
              'newer',
              firstSession,
            ),
          }
        : {}),
      nextGroupCursor: groupPage?.nextCursor,
      previousGroupCursor: groupPage?.previousCursor,
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > SESSION_CATALOG_PAGE_BYTES) {
      throw new Error('Session navigation exceeds its byte budget.')
    }
    return result
  })
}

export function readSessionCreationState(
  host: SessionGroupHost,
  input: SessionCreationStateInput,
): SessionCreationState {
  return host.database.transaction((transaction) => {
    const { revision } = readGroupRevision(transaction, input.projectId)
    const catalogRevision = readCatalogRevision(transaction)
    const row = transaction
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.id, input.sessionId), eq(sessions.projectId, input.projectId)))
      .get()
    if (!row) return { state: 'absent', revision, catalogRevision }
    const session = host.find(input.sessionId)
    if (!session) return { state: 'absent', revision, catalogRevision }
    return {
      state: 'present',
      session,
      groupId: session.groupId ?? null,
      revision,
      catalogRevision,
    }
  })
}

export function createSessionGroup(
  host: SessionGroupHost,
  input: CreateSessionGroupInput,
): SessionGroupMutation {
  const result = host.database.transaction((transaction) => {
    assertProjectAvailable(transaction, input.projectId)
    const project = readGroupRevision(transaction, input.projectId)
    if (project.revision !== input.expectedRevision) throw new StaleSessionGroupError()
    if (
      transaction
        .select({ id: sessionGroups.id })
        .from(sessionGroups)
        .where(eq(sessionGroups.id, input.groupId))
        .get()
    ) {
      throw new Error('This Session group already exists.')
    }
    if (input.sessionId) {
      const session = transaction
        .select({
          projectId: sessions.projectId,
          parentSessionId: sessions.parentSessionId,
          archivedAt: sessions.archivedAt,
          status: sessions.status,
        })
        .from(sessions)
        .where(eq(sessions.id, input.sessionId))
        .get()
      if (
        !session ||
        session.parentSessionId !== null ||
        session.projectId !== input.projectId ||
        session.archivedAt ||
        session.status === 'archived'
      ) {
        throw new Error('The Session no longer belongs to this Project.')
      }
      const membership = transaction
        .select({ groupId: sessionGroupMembers.groupId })
        .from(sessionGroupMembers)
        .where(eq(sessionGroupMembers.sessionId, input.sessionId))
        .get()
      if (membership)
        throw new Error('Move the Session out of its group before creating a group with it.')
    }
    const maxPosition =
      transaction
        .select({ value: sql<number>`coalesce(max(${sessionGroups.position}), -1)` })
        .from(sessionGroups)
        .where(eq(sessionGroups.projectId, input.projectId))
        .get()?.value ?? -1
    const createdAt = new Date().toISOString()
    transaction
      .insert(sessionGroups)
      .values({
        id: input.groupId,
        projectId: input.projectId,
        creationOrdinal: project.nextOrdinal,
        name: input.name,
        color: input.color,
        position: maxPosition + 1,
        collapsed: false,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    const revision = project.revision + 1
    transaction
      .update(projects)
      .set({
        sessionGroupRevision: revision,
        nextSessionGroupOrdinal: project.nextOrdinal + 1,
      })
      .where(eq(projects.id, input.projectId))
      .run()
    if (input.sessionId) {
      transaction
        .insert(sessionGroupMembers)
        .values({
          sessionId: input.sessionId,
          projectId: input.projectId,
          groupId: input.groupId,
        })
        .run()
      bumpCatalogRevision(transaction)
    }
    const group = transaction
      .select()
      .from(sessionGroups)
      .where(eq(sessionGroups.id, input.groupId))
      .get()
    if (!group) throw new Error('The Session group could not be saved.')
    return { group: toSessionGroup(group), revision }
  })
  return {
    kind: 'group-change',
    revision: result.revision,
    group: result.group,
    ...(input.sessionId
      ? {
          session: host.find(input.sessionId),
          sourceScope: scopeOf(null),
          targetScope: { kind: 'group', groupId: input.groupId } as const,
        }
      : {}),
  }
}

export function updateSessionGroup(
  database: PactDrizzleDatabase,
  input: UpdateSessionGroupInput,
): SessionGroupMutation {
  return database.transaction((transaction) => {
    assertProjectAvailable(transaction, input.projectId)
    const project = readGroupRevision(transaction, input.projectId)
    if (project.revision !== input.expectedRevision) throw new StaleSessionGroupError()
    const row = transaction
      .select()
      .from(sessionGroups)
      .where(and(eq(sessionGroups.projectId, input.projectId), eq(sessionGroups.id, input.groupId)))
      .get()
    if (!row) throw new Error('This Session group no longer exists.')
    const updatedAt = new Date().toISOString()
    transaction
      .update(sessionGroups)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.collapsed !== undefined ? { collapsed: input.collapsed } : {}),
        updatedAt,
      })
      .where(eq(sessionGroups.id, input.groupId))
      .run()
    const revision = project.revision + 1
    transaction
      .update(projects)
      .set({ sessionGroupRevision: revision })
      .where(eq(projects.id, input.projectId))
      .run()
    const group = transaction
      .select()
      .from(sessionGroups)
      .where(eq(sessionGroups.id, input.groupId))
      .get()
    if (!group) throw new Error('This Session group no longer exists.')
    return { kind: 'group-change' as const, revision, group: toSessionGroup(group) }
  })
}

export function moveSessionGroup(
  database: PactDrizzleDatabase,
  input: MoveSessionGroupInput,
): SessionGroupMutation {
  return database.transaction((transaction) => {
    assertProjectAvailable(transaction, input.projectId)
    const project = readGroupRevision(transaction, input.projectId)
    if (project.revision !== input.expectedRevision) throw new StaleSessionGroupError()
    const moving = transaction
      .select()
      .from(sessionGroups)
      .where(and(eq(sessionGroups.projectId, input.projectId), eq(sessionGroups.id, input.groupId)))
      .get()
    if (!moving) throw new Error('This Session group no longer exists.')
    const target = transaction
      .select({ position: sessionGroups.position })
      .from(sessionGroups)
      .where(
        and(
          eq(sessionGroups.projectId, input.projectId),
          input.direction
            ? eq(sessionGroups.position, moving.position + (input.direction === 'up' ? -1 : 1))
            : eq(sessionGroups.id, input.targetGroupId!),
        ),
      )
      .get()
    if (!target && !input.direction) throw new Error('The target Session group no longer exists.')
    const position =
      !target || target.position === moving.position
        ? moving.position
        : input.direction
          ? target.position
          : target.position +
            (input.placement === 'after' ? 1 : 0) -
            (moving.position < target.position ? 1 : 0)
    if (position === moving.position) {
      return {
        kind: 'group-change' as const,
        revision: project.revision,
        group: toSessionGroup(moving),
      }
    }
    const first = Math.min(position, moving.position)
    const last = Math.max(position, moving.position)
    transaction
      .update(sessionGroups)
      .set({ position: sql`-1 - ${sessionGroups.position}` })
      .where(
        and(
          eq(sessionGroups.projectId, input.projectId),
          gte(sessionGroups.position, first),
          lte(sessionGroups.position, last),
        ),
      )
      .run()
    const shift = position < moving.position ? 1 : -1
    transaction
      .update(sessionGroups)
      .set({
        position: sql`case when ${sessionGroups.id} = ${moving.id}
          then ${position} else -1 - ${sessionGroups.position} + ${shift} end`,
      })
      .where(and(eq(sessionGroups.projectId, input.projectId), lt(sessionGroups.position, 0)))
      .run()
    const revision = project.revision + 1
    transaction
      .update(projects)
      .set({ sessionGroupRevision: revision })
      .where(eq(projects.id, input.projectId))
      .run()
    const group = transaction
      .select()
      .from(sessionGroups)
      .where(eq(sessionGroups.id, input.groupId))
      .get()
    if (!group) throw new Error('This Session group no longer exists.')
    return { kind: 'group-change' as const, revision, group: toSessionGroup(group) }
  })
}

export function dissolveSessionGroup(
  database: PactDrizzleDatabase,
  input: DissolveSessionGroupInput,
): SessionGroupMutation {
  return database.transaction((transaction) => {
    assertProjectAvailable(transaction, input.projectId)
    const project = readGroupRevision(transaction, input.projectId)
    if (project.revision !== input.expectedRevision) throw new StaleSessionGroupError()
    deleteGroupAndCompact(transaction, input.projectId, input.groupId)
    const revision = project.revision + 1
    transaction
      .update(projects)
      .set({ sessionGroupRevision: revision })
      .where(eq(projects.id, input.projectId))
      .run()
    bumpCatalogRevision(transaction)
    return {
      kind: 'group-change' as const,
      revision,
      dissolvedGroupId: input.groupId,
      sourceScope: { kind: 'group', groupId: input.groupId } as const,
      targetScope: { kind: 'ungrouped' } as const,
    }
  })
}

export function setSessionGroup(
  host: SessionGroupHost,
  input: SetSessionGroupInput,
): SessionGroupMutation {
  const result = host.database.transaction((transaction) => {
    assertProjectAvailable(transaction, input.projectId)
    const project = readGroupRevision(transaction, input.projectId)
    if (project.revision !== input.expectedRevision) throw new StaleSessionGroupError()
    const session = transaction
      .select({
        projectId: sessions.projectId,
        parentSessionId: sessions.parentSessionId,
        archivedAt: sessions.archivedAt,
        status: sessions.status,
        sidebarHidden: sessions.sidebarHidden,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (
      !session ||
      session.parentSessionId !== null ||
      session.projectId !== input.projectId ||
      session.archivedAt ||
      session.status === 'archived'
    ) {
      throw new Error('The Session no longer belongs to this Project.')
    }
    if (input.groupId) {
      const group = transaction
        .select({ id: sessionGroups.id })
        .from(sessionGroups)
        .where(
          and(eq(sessionGroups.projectId, input.projectId), eq(sessionGroups.id, input.groupId)),
        )
        .get()
      if (!group) throw new Error('The target Session group no longer exists.')
    }
    const member = transaction
      .select({ groupId: sessionGroupMembers.groupId, position: sessionGroupMembers.position })
      .from(sessionGroupMembers)
      .where(eq(sessionGroupMembers.sessionId, input.sessionId))
      .get()
    const previous = member?.groupId ?? null
    const sameGroup = previous === input.groupId
    const placement = input.placement
    let destination = 0
    if (placement && placement.kind !== 'first' && input.groupId) {
      const anchor = transaction
        .select({ position: sessionGroupMembers.position })
        .from(sessionGroupMembers)
        .innerJoin(sessions, eq(sessions.id, sessionGroupMembers.sessionId))
        .where(
          and(
            eq(sessionGroupMembers.groupId, input.groupId),
            eq(sessionGroupMembers.projectId, input.projectId),
            eq(sessionGroupMembers.sessionId, placement.sessionId),
            liveSessions(),
          ),
        )
        .get()
      if (!anchor || placement.sessionId === input.sessionId) throw new StaleSessionGroupError()
      destination = anchor.position + Number(placement.kind === 'after')
      if (sameGroup && member && member.position < destination) destination--
    }
    if (sameGroup && (!placement || member?.position === destination)) {
      return {
        revision: project.revision,
        sourceGroupId: previous,
        targetGroupId: input.groupId,
      }
    }

    if (member) {
      transaction
        .delete(sessionGroupMembers)
        .where(eq(sessionGroupMembers.sessionId, input.sessionId))
        .run()
      if (sameGroup && member.position > destination)
        shiftMembers(
          transaction,
          input.projectId,
          member.groupId,
          destination,
          1,
          member.position - 1,
        )
      else
        shiftMembers(
          transaction,
          input.projectId,
          member.groupId,
          member.position + 1,
          -1,
          sameGroup ? destination : undefined,
        )
    }
    if (input.groupId) {
      if (!sameGroup) shiftMembers(transaction, input.projectId, input.groupId, destination, 1)
      transaction
        .insert(sessionGroupMembers)
        .values({
          sessionId: input.sessionId,
          projectId: input.projectId,
          groupId: input.groupId,
          position: destination,
        })
        .run()
      transaction
        .update(sessionGroups)
        .set({ collapsed: false })
        .where(and(eq(sessionGroups.id, input.groupId), eq(sessionGroups.collapsed, true)))
        .run()
    }
    const dissolvedGroupId =
      previous && !sameGroup && !session.sidebarHidden
        ? dissolveIfSidebarEmpty(transaction, input.projectId, previous)
        : undefined
    const revision = project.revision + 1
    transaction
      .update(projects)
      .set({ sessionGroupRevision: revision })
      .where(eq(projects.id, input.projectId))
      .run()
    bumpCatalogRevision(transaction)
    return {
      revision,
      dissolvedGroupId,
      sourceGroupId: previous,
      targetGroupId: input.groupId,
    }
  })
  return {
    kind: 'group-change',
    revision: result.revision,
    dissolvedGroupId: result.dissolvedGroupId,
    session: host.find(input.sessionId),
    sourceScope: scopeOf(result.sourceGroupId),
    targetScope: scopeOf(result.targetGroupId),
  }
}

export function shiftMembers(
  transaction: DrizzleTransaction,
  projectId: string,
  groupId: string,
  from: number,
  offset: -1 | 1,
  to?: number,
): void {
  const scope = and(
    eq(sessionGroupMembers.projectId, projectId),
    eq(sessionGroupMembers.groupId, groupId),
  )
  // The negative range lets SQLite enforce uniqueness throughout both updates.
  transaction
    .update(sessionGroupMembers)
    .set({ position: sql`-1 - ${sessionGroupMembers.position}` })
    .where(
      and(
        scope,
        gte(sessionGroupMembers.position, from),
        to === undefined ? undefined : lte(sessionGroupMembers.position, to),
      ),
    )
    .run()
  transaction
    .update(sessionGroupMembers)
    .set({ position: sql`-1 - ${sessionGroupMembers.position} + ${offset}` })
    .where(and(scope, lt(sessionGroupMembers.position, 0)))
    .run()
}

export function dissolveIfSidebarEmpty(
  transaction: DrizzleTransaction,
  projectId: string,
  groupId: string,
): string | undefined {
  const visibleMember = transaction
    .select({ id: sessionGroupMembers.sessionId })
    .from(sessionGroupMembers)
    .innerJoin(sessions, eq(sessions.id, sessionGroupMembers.sessionId))
    .where(
      and(
        eq(sessionGroupMembers.groupId, groupId),
        eq(sessionGroupMembers.projectId, projectId),
        sidebarVisibleSessions(),
      ),
    )
    .limit(1)
    .get()
  if (visibleMember) return undefined
  deleteGroupAndCompact(transaction, projectId, groupId)
  return groupId
}

function deleteGroupAndCompact(
  transaction: DrizzleTransaction,
  projectId: string,
  groupId: string,
): void {
  const row = transaction
    .select()
    .from(sessionGroups)
    .where(and(eq(sessionGroups.projectId, projectId), eq(sessionGroups.id, groupId)))
    .get()
  if (!row) throw new Error('This Session group no longer exists.')
  transaction.delete(sessionGroups).where(eq(sessionGroups.id, groupId)).run()
  transaction
    .update(sessionGroups)
    .set({ position: sql`-1 - ${sessionGroups.position}` })
    .where(and(eq(sessionGroups.projectId, projectId), gt(sessionGroups.position, row.position)))
    .run()
  transaction
    .update(sessionGroups)
    .set({ position: sql`-2 - ${sessionGroups.position}` })
    .where(and(eq(sessionGroups.projectId, projectId), lt(sessionGroups.position, 0)))
    .run()
}

export function readCatalogRevision(transaction: DrizzleTransaction): number {
  const row = transaction
    .select({ revision: sessionCatalogRevisions.revision })
    .from(sessionCatalogRevisions)
    .where(eq(sessionCatalogRevisions.id, 1))
    .get()
  if (!row) throw new Error('Session Catalog revision is unavailable.')
  return row.revision
}

export function bumpCatalogRevision(transaction: DrizzleTransaction): void {
  transaction
    .update(sessionCatalogRevisions)
    .set({ revision: sql`${sessionCatalogRevisions.revision} + 1` })
    .where(eq(sessionCatalogRevisions.id, 1))
    .run()
}

export function readGroupRevision(
  transaction: DrizzleTransaction,
  projectId: string,
  scope: 'all' | 'visible' = 'all',
): { revision: number; nextOrdinal: number } {
  const row = transaction
    .select({
      revision: projects.sessionGroupRevision,
      nextOrdinal: projects.nextSessionGroupOrdinal,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), scope === 'visible' ? liveProjects() : undefined))
    .get()
  if (!row) throw new Error('Project no longer exists.')
  return row
}

function readMembership(
  transaction: DrizzleTransaction,
  input: SessionMembershipInput,
  revision: number,
): SessionMembership {
  const session = transaction
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      status: sessions.status,
      archivedAt: sessions.archivedAt,
      pinnedAt: sessions.pinnedAt,
      createdAt: sessions.createdAt,
    })
    .from(sessions)
    .where(and(eq(sessions.id, input.sessionId), eq(sessions.projectId, input.projectId)))
    .get()
  if (!session) {
    return {
      exists: false,
      sessionId: input.sessionId,
      projectId: input.projectId,
      groupId: null,
      archived: false,
      revision,
    }
  }
  const membership = transaction
    .select({ groupId: sessionGroupMembers.groupId, position: sessionGroupMembers.position })
    .from(sessionGroupMembers)
    .where(eq(sessionGroupMembers.sessionId, input.sessionId))
    .get()
  const neighbors = membership
    ? transaction
        .select({ id: sessionGroupMembers.sessionId, position: sessionGroupMembers.position })
        .from(sessionGroupMembers)
        .where(
          and(
            eq(sessionGroupMembers.projectId, input.projectId),
            eq(sessionGroupMembers.groupId, membership.groupId),
            inArray(sessionGroupMembers.position, [
              membership.position - 1,
              membership.position + 1,
            ]),
          ),
        )
        .all()
    : []
  return {
    exists: true,
    sessionId: input.sessionId,
    projectId: input.projectId,
    groupId: membership?.groupId ?? null,
    ...(session.pinnedAt ? { pinnedAt: session.pinnedAt } : {}),
    archived: isSessionArchived(session),
    createdAt: session.createdAt,
    groupPosition: membership?.position,
    previousSessionId:
      membership && neighbors.find((row) => row.position < membership.position)?.id,
    nextSessionId: membership && neighbors.find((row) => row.position > membership.position)?.id,
    revision,
  }
}
