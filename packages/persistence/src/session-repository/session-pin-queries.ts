import { and, eq, isNull, sql } from 'drizzle-orm'

import {
  MAX_PINNED_SESSIONS_PER_PROJECT,
  type SessionCatalogChange,
  type SessionPinInput,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from '../drizzle-database.js'

import { projects, sessions } from '../schema/index.js'
import { assertProjectAvailable } from '../workspace-archive-repository.js'
import { bumpCatalogRevision, readGroupRevision } from './session-group-queries.js'

type DrizzleTransaction = Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0]

export class SessionPinLimitError extends Error {
  readonly max = MAX_PINNED_SESSIONS_PER_PROJECT

  constructor() {
    super(`Up to ${MAX_PINNED_SESSIONS_PER_PROJECT} pinned sessions per project.`)
    this.name = 'SessionPinLimitError'
  }
}

export interface SessionPinHost {
  readonly database: PactDrizzleDatabase
  readonly change: (sessionId: string, groupRevision?: number) => SessionCatalogChange
  readonly conflictError: (message: string) => Error
}

/**
 * Literal partial-index predicate matching `sessions_project_pinned_idx` so SQLite's planner
 * proves index eligibility without bound-parameter ambiguity.
 */
export function pinnedRootSessionsPredicate() {
  return and(
    sql`${sessions.pinnedAt} IS NOT NULL AND ${sessions.parentSessionId} IS NULL AND ${sessions.status} <> 'archived'`,
    isNull(sessions.archivedAt),
    eq(sessions.sidebarHidden, false),
  )!
}

export function hasPinnedSessionsTx(transaction: DrizzleTransaction, projectId: string): boolean {
  return Boolean(
    transaction
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), pinnedRootSessionsPredicate()))
      .limit(1)
      .get(),
  )
}

export function setSessionPinned(
  host: SessionPinHost,
  input: SessionPinInput,
): SessionCatalogChange {
  return host.database.transaction((transaction) => {
    const row = transaction
      .select({
        id: sessions.id,
        projectId: sessions.projectId,
        parentSessionId: sessions.parentSessionId,
        archivedAt: sessions.archivedAt,
        status: sessions.status,
        sidebarHidden: sessions.sidebarHidden,
        pinnedAt: sessions.pinnedAt,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!row) throw new Error('Session does not exist.')
    if (row.archivedAt || row.status === 'archived') {
      throw host.conflictError('Archived sessions cannot be pinned.')
    }
    if (row.parentSessionId !== null) {
      throw host.conflictError('Side chats cannot be pinned.')
    }
    assertProjectAvailable(transaction, row.projectId)
    if (input.pinned && row.sidebarHidden) {
      throw host.conflictError('Hidden sessions cannot be pinned.')
    }

    const { revision } = readGroupRevision(transaction, row.projectId)
    if (input.pinned && row.pinnedAt !== null) return host.change(input.sessionId, revision)
    if (!input.pinned && row.pinnedAt === null) return host.change(input.sessionId, revision)

    if (input.pinned) {
      const pinnedCount =
        transaction
          .select({ count: sql<number>`count(*)` })
          .from(sessions)
          .where(and(eq(sessions.projectId, row.projectId), pinnedRootSessionsPredicate()))
          .get()?.count ?? 0
      if (pinnedCount >= MAX_PINNED_SESSIONS_PER_PROJECT) {
        throw new SessionPinLimitError()
      }
      transaction
        .update(sessions)
        .set({ pinnedAt: new Date().toISOString() })
        .where(eq(sessions.id, input.sessionId))
        .run()
    } else {
      transaction
        .update(sessions)
        .set({ pinnedAt: null })
        .where(eq(sessions.id, input.sessionId))
        .run()
    }

    const nextRevision = revision + 1
    transaction
      .update(projects)
      .set({ sessionGroupRevision: nextRevision })
      .where(eq(projects.id, row.projectId))
      .run()
    bumpCatalogRevision(transaction)
    return host.change(input.sessionId, nextRevision)
  })
}
