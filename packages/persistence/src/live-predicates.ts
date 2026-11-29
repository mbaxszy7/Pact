import { and, eq, isNull, ne, type SQL } from 'drizzle-orm'

import { projects, sessions } from './schema/index.js'

/**
 * Shared Drizzle liveness predicates for Projects and Sessions (inspired by emdash ADR 0002).
 * Centralizes archived/parent/sidebar-visibility filters so catalog, native presence,
 * side-chat, archive, and run queries never drift or silently surface archived rows.
 */

export function liveProjects(): SQL {
  return isNull(projects.archivedAt)
}

export function liveSessions(): SQL {
  return and(isNull(sessions.archivedAt), ne(sessions.status, 'archived'))!
}

export function liveRootSessions(): SQL {
  return and(liveSessions(), isNull(sessions.parentSessionId))!
}

export function sidebarVisibleSessions(): SQL {
  return and(liveRootSessions(), eq(sessions.sidebarHidden, false))!
}

export function liveSideChatsOf(parentSessionId: string): SQL {
  return and(eq(sessions.parentSessionId, parentSessionId), liveSessions())!
}

export function isSessionArchived(session: {
  readonly archivedAt: string | null
  readonly status: string
}): boolean {
  return Boolean(session.archivedAt) || session.status === 'archived'
}

export function isSessionLive(
  session: { readonly archivedAt: string | null; readonly status: string } | undefined,
): boolean {
  return Boolean(session && !isSessionArchived(session))
}
