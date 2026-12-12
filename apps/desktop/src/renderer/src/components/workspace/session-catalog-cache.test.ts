import { QueryClient } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'

import type { CollaborationSession, SessionCatalogCursor } from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import { sessionWorkspaceQueryKeys } from '../../query-client'
import {
  acceptSessionCatalogChange,
  applyGroupReceipt,
  installNavigationPages,
  mergeSessionCatalogPage,
  mergeSessionCatalogPages,
  patchCatalogSession,
  UNGROUPED,
  type SessionCatalogCache,
} from './session-catalog-cache'

const projectId = '00000000-0000-4000-8000-000000000001'
const settings: CollaborationSession['settings'] = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInSessionAdvisorRole('claude')],
}

function session(index: number): CollaborationSession {
  const createdAt = new Date(Date.parse('2026-09-24T00:00:00.000Z') + index).toISOString()
  return {
    id: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
    projectId,
    title: `Session ${index}`,
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settings,
    settingsRevision: 1,
    createdAt,
    updatedAt: createdAt,
  }
}

function cursor(last: CollaborationSession, revision: number): SessionCatalogCursor {
  return { projectId, revision, createdAt: last.createdAt, id: last.id }
}

function cached(sessions: CollaborationSession[], revision = 1): SessionCatalogCache {
  const last = sessions.at(-1)
  return {
    sessions,
    projectPages: {
      [projectId]: {
        revision,
        ...(last ? { nextCursor: cursor(last, revision) } : {}),
      },
    },
  }
}

describe('Session Catalog cache', () => {
  it('merges pages by Session id and creation order without accepting an older revision', () => {
    const older = session(1)
    const newer = session(2)
    const initial = cached([newer], 2)
    const merged = mergeSessionCatalogPage(initial, {
      kind: 'page',
      projectId,
      revision: 2,
      sessions: [older, { ...newer, title: 'Updated' }],
    })
    expect(merged.sessions.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: newer.id, title: 'Updated' },
      { id: older.id, title: older.title },
    ])
    expect(
      mergeSessionCatalogPage(merged, {
        kind: 'page',
        projectId,
        revision: 1,
        sessions: [session(3)],
      }),
    ).toBe(merged)
  })

  it('publishes several Project first pages with one sorted cache merge', () => {
    const otherProjectId = '00000000-0000-4000-8000-000000000002'
    const first = session(1)
    const second = { ...session(2), projectId: otherProjectId }
    const merged = mergeSessionCatalogPages(undefined, [
      { kind: 'page', projectId, revision: 3, sessions: [first] },
      { kind: 'page', projectId: otherProjectId, revision: 3, sessions: [second] },
    ])
    expect(merged.sessions.map(({ id }) => id)).toEqual([second.id, first.id])
    expect(merged.projectPages).toEqual({
      [projectId]: { revision: 3 },
      [otherProjectId]: { revision: 3 },
    })
  })

  it('keeps a loaded five-row window after a new Session enters at the front', () => {
    const rows = [4, 3, 2, 1, 0].map(session)
    const added = session(5)
    const queryClient = new QueryClient()
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, cached(rows))
    acceptSessionCatalogChange(queryClient, { kind: 'change', revision: 2, session: added })
    const next = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
    expect(next?.sessions.map(({ id }) => id)).toEqual([
      added.id,
      rows[0]?.id,
      rows[1]?.id,
      rows[2]?.id,
      rows[3]?.id,
    ])
    expect(next?.projectPages[projectId]?.nextCursor).toEqual(cursor(rows[3]!, 2))
  })

  it('adds to a partial page, updates an existing row, and removes an archived row', () => {
    const rows = [session(2), session(1)]
    const queryClient = new QueryClient()
    queryClient.setQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog, {
      sessions: rows,
      projectPages: { [projectId]: { revision: 1 } },
    })
    const added = session(3)
    acceptSessionCatalogChange(queryClient, { kind: 'change', revision: 2, session: added })
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 3,
      session: { ...rows[0]!, title: 'Renamed' },
    })
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 4,
      session: { ...rows[1]!, status: 'archived' },
    })
    const next = queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
    expect(next?.sessions.map(({ title }) => title)).toEqual(['Session 3', 'Renamed'])
    expect(next?.projectPages[projectId]).toEqual({ revision: 4 })
  })

  it('ignores an old receipt and patches only changed Snapshot fields', () => {
    const row = session(1)
    const queryClient = new QueryClient()
    const initial = cached([row], 2)
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 1,
      session: { ...row, title: 'Stale' },
    })
    expect(queryClient.getQueryData(sessionWorkspaceQueryKeys.catalog)).toBe(initial)
    patchCatalogSession(queryClient, { id: row.id, title: row.title })
    expect(queryClient.getQueryData(sessionWorkspaceQueryKeys.catalog)).toBe(initial)
    patchCatalogSession(queryClient, { id: row.id, title: 'Snapshot title' })
    expect(
      queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)?.sessions[0],
    ).toMatchObject({ title: 'Snapshot title', settingsRevision: 1 })
  })

  it('does not republish the Catalog for a stream timestamp and equivalent Activity', () => {
    const row = session(1)
    const queryClient = new QueryClient()
    const initial = cached([row])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, initial)
    let cacheUpdates = 0
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated') cacheUpdates += 1
    })

    patchCatalogSession(queryClient, {
      id: row.id,
      title: row.title,
      titleSource: row.titleSource,
      status: row.status,
      activity: { state: 'idle' },
      hasUnread: row.hasUnread,
      updatedAt: new Date(Date.parse(row.updatedAt) + 1).toISOString(),
    })
    unsubscribe()

    expect(queryClient.getQueryData(sessionWorkspaceQueryKeys.catalog)).toBe(initial)
    expect(cacheUpdates).toBe(0)
  })

  it('publishes a changed Activity state or attempt count exactly once per change', () => {
    const row = session(1)
    const queryClient = new QueryClient()
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, cached([row]))
    let cacheUpdates = 0
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated') cacheUpdates += 1
    })

    patchCatalogSession(queryClient, {
      id: row.id,
      activity: { state: 'recovering', agentId: 'codex', attemptCount: 1 },
    })
    expect(cacheUpdates).toBe(1)
    patchCatalogSession(queryClient, {
      id: row.id,
      activity: { state: 'recovering', agentId: 'codex', attemptCount: 1 },
      updatedAt: '2026-09-24T00:00:01.000Z',
    })
    expect(cacheUpdates).toBe(1)
    patchCatalogSession(queryClient, {
      id: row.id,
      activity: { state: 'recovering', agentId: 'codex', attemptCount: 2 },
    })
    unsubscribe()

    expect(cacheUpdates).toBe(2)
    expect(
      queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)?.sessions[0]
        ?.activity,
    ).toEqual({ state: 'recovering', agentId: 'codex', attemptCount: 2 })
  })

  it('prepends brand-new create-only sessions into head-loaded navigation windows and marks scrolled windows for refresh', () => {
    const queryClient = new QueryClient()
    const existing = session(1)
    const brandNew = session(2)
    const headNav = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          hasGroups: false,
          hasPinned: false,
          sessions: [existing],
        },
      },
    ])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, headNav)

    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 2,
      groupRevision: 0,
      session: brandNew,
    })
    const afterHead = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(afterHead?.navigation?.projects[projectId]?.windows.ungrouped?.ids).toEqual([
      brandNew.id,
      existing.id,
    ])
    expect(afterHead?.navigation?.projects[projectId]?.windows.ungrouped?.refresh).toBeUndefined()

    // When scrolled away from head (previousCursor set), mark the window for refresh instead of splicing out of order
    const scrolled = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 0,
          hasGroups: false,
          hasPinned: false,
          sessions: [existing],
          previousCursor: {
            projectId,
            scope: UNGROUPED,
            direction: 'newer',
            revision: 1,
            createdAt: existing.createdAt,
            id: existing.id,
          },
        },
      },
    ])
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, scrolled)
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 2,
      groupRevision: 0,
      session: brandNew,
    })
    const afterScrolled = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )
    expect(afterScrolled?.navigation?.projects[projectId]?.windows.ungrouped?.ids).toEqual([
      existing.id,
    ])
    expect(afterScrolled?.navigation?.projects[projectId]?.windows.ungrouped?.refresh).toBe(true)
  })

  it('tracks groupRevision on create-session pushes and leaves groups stale when reloadGroups is requested for created/reordered groups', () => {
    const queryClient = new QueryClient()
    const existingGroupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const newGroupId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    const existing = session(1)
    const groupedNew = { ...session(2), groupId: existingGroupId }
    const baseNav = installNavigationPages(undefined, [
      {
        page: {
          kind: 'page',
          projectId,
          scope: UNGROUPED,
          revision: 1,
          groupRevision: 2,
          hasGroups: true,
          hasPinned: false,
          sessions: [existing],
        },
      },
    ])
    const withLoadedGroups: SessionCatalogCache = {
      ...baseNav,
      navigation: {
        ...baseNav.navigation,
        projects: {
          ...baseNav.navigation.projects,
          [projectId]: {
            ...baseNav.navigation.projects[projectId]!,
            groups: {
              kind: 'groups',
              projectId,
              revision: 2,
              touched: 1,
              groups: [
                {
                  id: existingGroupId,
                  projectId,
                  name: 'Group 1',
                  color: 'blue',
                  creationOrdinal: 1,
                  position: 0,
                  collapsed: false,
                  createdAt: '2026-12-08T10:00:00.000Z',
                  updatedAt: '2026-12-08T10:00:00.000Z',
                },
              ],
            },
          },
        },
      },
    }
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, withLoadedGroups)

    // 1. create_session with groupRevision increments navProject.revision so group metadata stays monotonic
    acceptSessionCatalogChange(queryClient, {
      kind: 'change',
      revision: 2,
      groupRevision: 3,
      session: groupedNew,
    })
    const afterGroupedCreate = queryClient.getQueryData<SessionCatalogCache>(
      sessionWorkspaceQueryKeys.catalog,
    )!
    expect(afterGroupedCreate.navigation?.projects[projectId]?.revision).toBe(3)
    expect(afterGroupedCreate.navigation?.projects[projectId]?.groups?.revision).toBe(2)

    // 2. applyGroupReceipt with reloadGroups=true for a brand-new group keeps groups.revision < project.revision
    const afterNewGroup = applyGroupReceipt(
      { ...afterGroupedCreate, navigation: afterGroupedCreate.navigation! },
      projectId,
      {
        kind: 'group-change',
        revision: 4,
        group: {
          id: newGroupId,
          projectId,
          name: 'Group 2',
          color: 'green',
          creationOrdinal: 2,
          position: 1,
          collapsed: false,
          createdAt: '2026-12-08T10:05:00.000Z',
          updatedAt: '2026-12-08T10:05:00.000Z',
        },
      },
      true,
    )
    expect(afterNewGroup.navigation.projects[projectId]?.revision).toBe(4)
    expect(afterNewGroup.navigation.projects[projectId]?.groups?.revision).toBe(2)
  })
})
