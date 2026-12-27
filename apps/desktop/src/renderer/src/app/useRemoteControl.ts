import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type {
  CollaborationSession,
  ConversationPatch,
  Project,
  RemoteActiveHostContext,
  RemoteControlStatus,
  RemoteHostCatalogEvent,
  RemoteHostCatalogSnapshot,
  RemoteHostConnectionState,
  RemoteRelaySettingsInput,
  RemoteTerminalAccessMode,
  RpcResult,
  SessionCatalogChange,
  SessionGroupMutation,
  SessionGroupPageCursor,
  SessionPageCursor,
  SessionPageScope,
  SessionSettingsEditorState,
  WriteApprovalGrant,
} from '@pact/contracts'

import { sessionWorkspaceQueryKeys } from '../query-client'
import { isRemoteConnectionFailure } from '../rpc-result'
import { clearRendererHostCaches } from './remote-host-scope'

const MAX_REMOTE_CATALOG_PROJECTS = 64
const MAX_REMOTE_CATALOG_SESSIONS = 256
const MAX_REMOTE_CATALOG_GROUPS = 256

export interface RemoteSessionDeletionFact {
  readonly sessionId: string
  readonly projectId: string
  readonly dissolvedGroupId?: string | null | undefined
  readonly groupRevision?: number | undefined
}

function sameRemotePageScope(left: SessionPageScope, right: SessionPageScope): boolean {
  return (
    left.kind === right.kind &&
    (left.kind !== 'group' || (right.kind === 'group' && left.groupId === right.groupId))
  )
}

function sortProjectUngroupedSessions(
  sessions: readonly CollaborationSession[],
  projectId: string,
): CollaborationSession[] {
  const ungrouped = sessions
    .filter((s) => s.projectId === projectId && !s.pinnedAt && !s.groupId)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  let uIdx = 0
  return sessions.map((s) =>
    s.projectId === projectId && !s.pinnedAt && !s.groupId ? ungrouped[uIdx++]! : s,
  )
}

function mergeRemoteSessionEntity(
  existing: CollaborationSession,
  incoming: CollaborationSession,
  incomingHasAuthoritativeOrg: boolean,
): CollaborationSession {
  const newerContent = incoming.updatedAt >= existing.updatedAt ? incoming : existing
  if (incomingHasAuthoritativeOrg) {
    const merged: CollaborationSession = {
      ...newerContent,
      groupId: incoming.groupId,
      ...(incoming.pinnedAt !== undefined ? { pinnedAt: incoming.pinnedAt } : {}),
      ...(incoming.sidebarHidden ? { sidebarHidden: true } : {}),
    }
    if (incoming.pinnedAt === undefined) delete merged.pinnedAt
    if (!incoming.sidebarHidden) delete merged.sidebarHidden
    return merged
  }
  const merged: CollaborationSession = {
    ...newerContent,
    groupId: existing.groupId,
    ...(existing.pinnedAt !== undefined ? { pinnedAt: existing.pinnedAt } : {}),
    ...(existing.sidebarHidden ? { sidebarHidden: true } : {}),
  }
  if (existing.pinnedAt === undefined) delete merged.pinnedAt
  if (!existing.sidebarHidden) delete merged.sidebarHidden
  return merged
}

function sameRemoteWriteGrants(
  a: readonly WriteApprovalGrant[] | undefined,
  b: readonly WriteApprovalGrant[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every(
    (entry, idx) =>
      entry.roleId === right[idx]?.roleId &&
      entry.definitionRevision === right[idx]?.definitionRevision &&
      entry.agentId === right[idx]?.agentId,
  )
}

function sameRemoteWorktree(
  a: CollaborationSession['worktree'],
  b: CollaborationSession['worktree'],
): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.branchName === b.branchName &&
    a.baseRef === b.baseRef &&
    a.canonicalPath === b.canonicalPath &&
    a.mergedCommitOid === b.mergedCommitOid &&
    a.mergedAt === b.mergedAt
  )
}

export function mergeRemoteSessionPatch(
  current: RemoteHostCatalogSnapshot | undefined,
  hostId: string,
  patch: ConversationPatch['session'],
): RemoteHostCatalogSnapshot | undefined {
  if (!current || current.hostId !== hostId) return current
  const index = current.sessions.findIndex((item) => item.id === patch.id)
  if (index < 0) return current
  const existing = current.sessions[index]
  if (!existing) return current
  if (patch.updatedAt && patch.updatedAt < existing.updatedAt) return current
  const unchanged =
    existing.activity.state === patch.activity.state &&
    existing.activity.agentId === patch.activity.agentId &&
    existing.activity.attemptCount === patch.activity.attemptCount &&
    existing.status === patch.status &&
    existing.title === patch.title &&
    existing.titleSource === patch.titleSource &&
    existing.titlePlaceholderKind === patch.titlePlaceholderKind &&
    existing.hasUnread === patch.hasUnread &&
    sameRemoteWorktree(existing.worktree, patch.worktree) &&
    Boolean(existing.autoApproveReadOnlyDelegations) ===
      Boolean(patch.autoApproveReadOnlyDelegations) &&
    Boolean(existing.delegationLimitDisabled) === Boolean(patch.delegationLimitDisabled) &&
    sameRemoteWriteGrants(existing.autoApproveWriteGrants, patch.autoApproveWriteGrants)
  if (unchanged) return current

  const nextSession: CollaborationSession = { ...existing, ...patch }
  if (patch.titlePlaceholderKind === undefined) {
    delete nextSession.titlePlaceholderKind
  }
  if (patch.worktree === undefined) {
    delete nextSession.worktree
  }
  if (patch.autoApproveReadOnlyDelegations !== true) {
    delete nextSession.autoApproveReadOnlyDelegations
  }
  if (patch.delegationLimitDisabled !== true) {
    delete nextSession.delegationLimitDisabled
  }
  if (!patch.autoApproveWriteGrants || patch.autoApproveWriteGrants.length === 0) {
    delete nextSession.autoApproveWriteGrants
  }
  const nextSessions = current.sessions.slice()
  nextSessions[index] = nextSession
  return { ...current, sessions: nextSessions }
}

function removeDissolvedGroupAndCompact(
  groups: readonly NonNullable<RemoteHostCatalogSnapshot['groups']>[number][],
  dissolvedGroupId: string,
): NonNullable<RemoteHostCatalogSnapshot['groups']>[number][] {
  const dissolved = groups.find((g) => g.id === dissolvedGroupId)
  const out: NonNullable<RemoteHostCatalogSnapshot['groups']>[number][] = []
  for (const g of groups) {
    if (g.id === dissolvedGroupId) continue
    if (dissolved && g.projectId === dissolved.projectId && g.position > dissolved.position) {
      out.push({ ...g, position: g.position - 1 })
    } else {
      out.push(g)
    }
  }
  return out
}

function mergeRemoteSessionCatalogChange(
  current: RemoteHostCatalogSnapshot,
  change: SessionCatalogChange,
  options?: {
    readonly allowInsert?: boolean | undefined
    readonly deletedIds?: ReadonlySet<string> | undefined
  },
): RemoteHostCatalogSnapshot {
  const incoming = change.session
  if (incoming.parentSessionId) return current
  let nextGroups = current.groups
  if (change.dissolvedGroupId && nextGroups) {
    nextGroups = removeDissolvedGroupAndCompact(nextGroups, change.dissolvedGroupId)
  }
  const currentRev = current.groupRevisions?.[incoming.projectId]
  const hasAuthoritativeOrg =
    change.groupRevision !== undefined &&
    (currentRev === undefined || change.groupRevision >= currentRev)
  const nextGroupRevisions = hasAuthoritativeOrg
    ? { ...current.groupRevisions, [incoming.projectId]: change.groupRevision! }
    : current.groupRevisions

  const isArchived = incoming.status === 'archived'
  const idx = current.sessions.findIndex((item) => item.id === incoming.id)
  if (isArchived) {
    const nextSessions =
      idx >= 0 ? current.sessions.filter((item) => item.id !== incoming.id) : current.sessions
    if (
      nextSessions === current.sessions &&
      nextGroups === current.groups &&
      nextGroupRevisions === current.groupRevisions
    ) {
      return current
    }
    return {
      ...current,
      sessions: nextSessions,
      ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
      ...(nextGroupRevisions !== undefined ? { groupRevisions: nextGroupRevisions } : {}),
    }
  }
  if (idx >= 0) {
    const existing = current.sessions[idx]!
    const merged = mergeRemoteSessionEntity(existing, incoming, hasAuthoritativeOrg)
    const nextSessions = current.sessions.slice()
    nextSessions[idx] = merged
    const orderedSessions =
      hasAuthoritativeOrg && !merged.pinnedAt && !merged.groupId
        ? sortProjectUngroupedSessions(nextSessions, incoming.projectId)
        : nextSessions
    return {
      ...current,
      sessions: orderedSessions,
      ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
      ...(nextGroupRevisions !== undefined ? { groupRevisions: nextGroupRevisions } : {}),
    }
  }
  // Never resurrect an already-deleted or archived session from a late non-organization content writeback,
  // while permitting confirmed create / restore receipts and non-deleted push updates (which omit groupRevision when ungrouped).
  if (options?.deletedIds?.has(incoming.id) && !options?.allowInsert) return current
  if (!options?.allowInsert && change.groupRevision === undefined) return current
  if (!current.projects.some((project) => project.id === incoming.projectId)) return current
  const inserted = [incoming, ...current.sessions].slice(0, MAX_REMOTE_CATALOG_SESSIONS)
  const ordered =
    !incoming.pinnedAt && !incoming.groupId
      ? sortProjectUngroupedSessions(inserted, incoming.projectId)
      : inserted
  return {
    ...current,
    sessions: ordered,
    ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
    ...(nextGroupRevisions !== undefined ? { groupRevisions: nextGroupRevisions } : {}),
  }
}

function mergeRemoteGroupMutation(
  current: RemoteHostCatalogSnapshot,
  projectId: string,
  mutation: SessionGroupMutation,
): RemoteHostCatalogSnapshot {
  const currentRev = current.groupRevisions?.[projectId]
  if (currentRev !== undefined && mutation.revision < currentRev) {
    return current
  }
  let nextGroups = [...(current.groups ?? [])]
  if (mutation.dissolvedGroupId) {
    nextGroups = removeDissolvedGroupAndCompact(nextGroups, mutation.dissolvedGroupId)
  }
  if (mutation.group) {
    const updated = mutation.group
    const idx = nextGroups.findIndex((g) => g.id === updated.id)
    if (idx >= 0) {
      const oldPos = nextGroups[idx]!.position
      const newPos = updated.position
      if (oldPos !== newPos) {
        const shifted: typeof nextGroups = []
        for (let i = 0; i < nextGroups.length; i += 1) {
          const g = nextGroups[i]!
          if (i === idx) {
            shifted.push(updated)
          } else if (
            g.projectId === projectId &&
            oldPos < newPos &&
            g.position > oldPos &&
            g.position <= newPos
          ) {
            shifted.push({ ...g, position: g.position - 1 })
          } else if (
            g.projectId === projectId &&
            newPos < oldPos &&
            g.position >= newPos &&
            g.position < oldPos
          ) {
            shifted.push({ ...g, position: g.position + 1 })
          } else {
            shifted.push(g)
          }
        }
        nextGroups = shifted
      } else {
        nextGroups[idx] = updated
      }
    } else if (nextGroups.length < MAX_REMOTE_CATALOG_GROUPS) {
      nextGroups.push(updated)
    }
    nextGroups = nextGroups.toSorted((a, b) =>
      a.projectId === b.projectId
        ? a.position - b.position || a.creationOrdinal - b.creationOrdinal
        : 0,
    )
  }
  let nextSessions = current.sessions
  if (mutation.dissolvedGroupId) {
    nextSessions = sortProjectUngroupedSessions(
      nextSessions.map((s) =>
        s.groupId === mutation.dissolvedGroupId ? { ...s, groupId: null } : s,
      ),
      projectId,
    )
  }
  if (mutation.session && !mutation.session.parentSessionId) {
    const updatedSession = mutation.session
    const existing = nextSessions.find((s) => s.id === updatedSession.id)
    const mergedSession = existing
      ? mergeRemoteSessionEntity(existing, updatedSession, true)
      : updatedSession
    const withoutTarget = nextSessions.filter((s) => s.id !== mergedSession.id)
    if (mergedSession.groupId) {
      // SQLite `setSessionGroup` places moved members at position 0 and auto-expands the target group.
      nextSessions = [mergedSession, ...withoutTarget].slice(0, MAX_REMOTE_CATALOG_SESSIONS)
      nextGroups = nextGroups.map((g) =>
        g.id === mergedSession.groupId && g.collapsed ? { ...g, collapsed: false } : g,
      )
    } else {
      nextSessions = sortProjectUngroupedSessions(
        [mergedSession, ...withoutTarget].slice(0, MAX_REMOTE_CATALOG_SESSIONS),
        projectId,
      )
    }
  }
  return {
    ...current,
    groups: nextGroups,
    groupRevisions: { ...current.groupRevisions, [projectId]: mutation.revision },
    sessions: nextSessions,
  }
}

function mergeRemoteSessionDeletion(
  current: RemoteHostCatalogSnapshot,
  deletion: RemoteSessionDeletionFact,
): RemoteHostCatalogSnapshot {
  const { sessionId: deletedSessionId, projectId, dissolvedGroupId, groupRevision } = deletion
  const nextSessions = current.sessions.filter((item) => item.id !== deletedSessionId)
  let nextGroups = current.groups
  if (dissolvedGroupId && nextGroups) {
    nextGroups = removeDissolvedGroupAndCompact(nextGroups, dissolvedGroupId)
  }
  const currentRev = current.groupRevisions?.[projectId]
  const nextGroupRevisions =
    groupRevision !== undefined && (currentRev === undefined || groupRevision >= currentRev)
      ? { ...current.groupRevisions, [projectId]: groupRevision }
      : current.groupRevisions
  if (
    nextSessions.length === current.sessions.length &&
    nextGroups === current.groups &&
    nextGroupRevisions === current.groupRevisions
  ) {
    return current
  }
  return {
    ...current,
    sessions: nextSessions,
    ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
    ...(nextGroupRevisions !== undefined ? { groupRevisions: nextGroupRevisions } : {}),
  }
}

export function applyRemoteHostCatalogEvent(
  current: RemoteHostCatalogSnapshot | undefined,
  event: RemoteHostCatalogEvent,
  deletedIds?: ReadonlySet<string>,
): RemoteHostCatalogSnapshot | undefined {
  if (!current || current.hostId !== event.hostId) return current
  if (event.kind === 'session-patch') {
    return mergeRemoteSessionPatch(current, event.hostId, event.session)
  }
  if (event.event.kind === 'session-deleted') {
    return mergeRemoteSessionDeletion(current, event.event)
  }
  if (event.event.kind === 'session-change') {
    return mergeRemoteSessionCatalogChange(current, event.event.change, {
      allowInsert: event.event.created || !deletedIds?.has(event.event.change.session.id),
      deletedIds,
    })
  }
  if (event.event.kind === 'group-mutation') {
    return mergeRemoteGroupMutation(current, event.event.projectId, event.event.mutation)
  }
  return current
}

export interface RemoteControlFlow {
  readonly status: RemoteControlStatus | undefined
  readonly activeHostKey: string
  readonly getActiveHostKey: () => string
  readonly hostResolved: boolean
  readonly activeHost: RemoteActiveHostContext | undefined
  readonly isRemoteActive: boolean
  readonly reconnectGeneration: number
  readonly loading: boolean
  readonly busy: boolean
  readonly loadError: string | undefined
  readonly actionError: string | undefined
  readonly expandedRemoteHostId: string | undefined
  readonly remoteCatalog: RemoteHostCatalogSnapshot | undefined
  readonly remoteCatalogLoading: boolean
  readonly remoteCatalogError: string | undefined
  readonly remoteCatalogErrorIsConnection: boolean
  readonly clearActionError: () => void
  readonly retry: () => void
  readonly saveRelay: (input: RemoteRelaySettingsInput) => Promise<boolean>
  readonly clearRelay: () => Promise<boolean>
  readonly setHostEnabled: (enabled: boolean) => Promise<boolean>
  readonly setTerminalAccess: (access: RemoteTerminalAccessMode) => Promise<boolean>
  readonly startPairing: () => Promise<boolean>
  readonly cancelPairing: () => Promise<void>
  readonly confirmPairingSas: (sasCode: string) => Promise<boolean>
  readonly disconnectClient: (deviceId: string) => Promise<void>
  readonly revokeClient: (deviceId: string) => Promise<void>
  readonly pairWithHost: (code: string) => Promise<boolean>
  readonly cancelClientPairing: () => Promise<void>
  readonly disconnectHost: (hostId: string) => Promise<void>
  readonly removeHost: (hostId: string) => Promise<void>
  readonly activateHost: (hostId: string | null) => Promise<boolean>
  readonly setSidebarOrder: (order: string[]) => Promise<void>
  readonly toggleRemoteHost: (hostId: string) => Promise<void>
  readonly reconnectHost: (hostId: string) => Promise<void>
  readonly refreshRemoteHostCatalog: (
    hostId: string,
  ) => Promise<RemoteHostCatalogSnapshot | undefined>
  readonly upsertRemoteSession: (session: CollaborationSession, hostId?: string) => void
  readonly applyRemoteSessionCatalogChange: (
    change: SessionCatalogChange,
    hostId?: string,
    options?: { readonly allowInsert?: boolean | undefined },
  ) => void
  readonly patchRemoteSession: (hostId: string, session: ConversationPatch['session']) => void
  readonly removeRemoteSession: (
    deletion: string | RemoteSessionDeletionFact,
    hostId?: string,
  ) => void
  readonly replaceRemoteProjects: (hostId: string, projects: readonly Project[]) => void
  readonly renameRemoteProject: (hostId: string, projectId: string, name: string) => void
  readonly setRemoteProjectCustomDefaults: (
    hostId: string,
    projectId: string,
    customized: boolean,
  ) => void
  readonly applyRemoteGroupMutation: (
    hostId: string,
    projectId: string,
    mutation: SessionGroupMutation,
  ) => void
  readonly revealRemoteGroup: (hostId: string, projectId: string, groupId: string) => void
  readonly loadRemoteSessionPage: (
    hostId: string,
    input: {
      readonly projectId: string
      readonly scope: SessionPageScope
      readonly cursor?: SessionPageCursor | undefined
    },
  ) => Promise<boolean>
  readonly loadRemoteGroupPage: (
    hostId: string,
    input: { readonly projectId: string; readonly cursor?: SessionGroupPageCursor | undefined },
  ) => Promise<boolean>
}

export function useRemoteControl(options?: {
  readonly selectedSessionId?: string | undefined
  readonly onRemoteSessionDeleted?: (hostId: string, sessionId: string, projectId: string) => void
  readonly onRemoteSessionChanged?: (hostId: string, session: CollaborationSession) => void
  readonly onActiveHostChanged?: (nextHostKey: string, prevHostKey: string) => void
}): RemoteControlFlow {
  const queryClient = useQueryClient()
  const selectedSessionIdRef = useRef(options?.selectedSessionId)
  const onRemoteSessionDeletedRef = useRef(options?.onRemoteSessionDeleted)
  const onRemoteSessionChangedRef = useRef(options?.onRemoteSessionChanged)
  const onActiveHostChangedRef = useRef(options?.onActiveHostChanged)
  useLayoutEffect(() => {
    selectedSessionIdRef.current = options?.selectedSessionId
    onRemoteSessionDeletedRef.current = options?.onRemoteSessionDeleted
    onRemoteSessionChangedRef.current = options?.onRemoteSessionChanged
    onActiveHostChangedRef.current = options?.onActiveHostChanged
  }, [
    options?.onActiveHostChanged,
    options?.onRemoteSessionChanged,
    options?.onRemoteSessionDeleted,
    options?.selectedSessionId,
  ])
  const [status, setStatus] = useState<RemoteControlStatus | undefined>(undefined)
  const [hostResolved, setHostResolved] = useState(
    () => typeof window.pact?.getRemoteControlStatus !== 'function',
  )
  const [loading, setLoading] = useState(
    () => typeof window.pact?.getRemoteControlStatus === 'function',
  )
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [expandedRemoteHostId, setExpandedRemoteHostId] = useState<string | undefined>(undefined)
  const [remoteCatalog, setRemoteCatalog] = useState<RemoteHostCatalogSnapshot | undefined>(
    undefined,
  )
  const remoteCatalogRef = useRef(remoteCatalog)
  useLayoutEffect(() => {
    remoteCatalogRef.current = remoteCatalog
  }, [remoteCatalog])
  const deletedRemoteSessionsRef = useRef<{ hostId: string; ids: Set<string> }>({
    hostId: '',
    ids: new Set(),
  })
  const recordDeletedRemoteSession = useCallback((hostId: string, sessionId: string): void => {
    if (deletedRemoteSessionsRef.current.hostId !== hostId) {
      deletedRemoteSessionsRef.current = { hostId, ids: new Set([sessionId]) }
      return
    }
    const ids = deletedRemoteSessionsRef.current.ids
    if (ids.size >= MAX_REMOTE_CATALOG_SESSIONS) {
      const oldest = ids.values().next().value
      if (oldest !== undefined) ids.delete(oldest)
    }
    ids.add(sessionId)
  }, [])
  const clearDeletedRemoteSession = useCallback((hostId: string, sessionId: string): void => {
    if (deletedRemoteSessionsRef.current.hostId === hostId) {
      deletedRemoteSessionsRef.current.ids.delete(sessionId)
    }
  }, [])
  const [remoteCatalogLoading, setRemoteCatalogLoading] = useState(false)
  const [remoteCatalogError, setRemoteCatalogError] = useState<string | undefined>(undefined)
  const [remoteCatalogErrorIsConnection, setRemoteCatalogErrorIsConnection] = useState(false)
  const lastHostKeyRef = useRef<string>('local')
  const nextLoadReqIdRef = useRef(0)
  const activeLoadRef = useRef<
    { reqId: number; hostId: string; dirty: boolean; depth: number } | undefined
  >(undefined)

  const markHostLoadDirty = useCallback((targetHostId?: string): void => {
    const activeLoad = activeLoadRef.current
    if (activeLoad && (targetHostId === undefined || activeLoad.hostId === targetHostId)) {
      activeLoad.dirty = true
    }
  }, [])

  const cancelActiveLoad = useCallback((targetHostId?: string): void => {
    const activeLoad = activeLoadRef.current
    if (activeLoad && (targetHostId === undefined || activeLoad.hostId === targetHostId)) {
      activeLoadRef.current = undefined
      setRemoteCatalogLoading(false)
    }
  }, [])

  const activeHostKey = status?.activeHost.hostKey ?? 'local'
  const activeHostKeyRef = useRef<string>(activeHostKey)
  useLayoutEffect(() => {
    activeHostKeyRef.current = activeHostKey
  }, [activeHostKey])
  const applyStatus = useCallback(
    (next: RemoteControlStatus): void => {
      const nextKey = next.activeHost.hostKey
      activeHostKeyRef.current = nextKey
      setStatus(next)
      if (lastHostKeyRef.current !== nextKey) {
        const prevKey = lastHostKeyRef.current
        lastHostKeyRef.current = nextKey
        clearRendererHostCaches(queryClient)
        onActiveHostChangedRef.current?.(nextKey, prevKey)
      }
    },
    [queryClient],
  )
  const getActiveHostKey = useCallback((): string => activeHostKeyRef.current, [])

  const reloadRemoteGroupScope = useCallback(
    async (hostId: string, projectId: string, groupId: string): Promise<void> => {
      if (typeof window.pact?.getSessionPage !== 'function') return
      const scope: SessionPageScope = { kind: 'group', groupId }
      const collected: CollaborationSession[] = []
      let cursor: SessionPageCursor | undefined
      let nextOut: SessionPageCursor | undefined
      let groupRev: number | undefined
      for (let pageIdx = 0; pageIdx < 8; pageIdx += 1) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded single-group member order resync.
        const res = await window.pact.getSessionPage({
          projectId,
          scope,
          ...(cursor ? { cursor } : {}),
          targetHostKey: `remote:${hostId}`,
        })
        if (!res.ok) return
        if (groupRev !== undefined && res.value.groupRevision !== groupRev) return
        groupRev = res.value.groupRevision
        for (const s of res.value.sessions) collected.push(s)
        if (!res.value.nextCursor) {
          nextOut = undefined
          break
        }
        cursor = res.value.nextCursor
        nextOut = res.value.nextCursor
      }
      const deletedSnapshot =
        deletedRemoteSessionsRef.current.hostId === hostId
          ? new Set(deletedRemoteSessionsRef.current.ids)
          : undefined
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        const curRev = current.groupRevisions?.[projectId]
        if (groupRev !== undefined && curRev !== undefined && groupRev < curRev) return current
        const safeCollected = deletedSnapshot
          ? collected.filter((s) => !deletedSnapshot.has(s.id))
          : collected
        const fetchedIds = new Set(safeCollected.map((s) => s.id))
        const others = current.sessions.filter(
          (s) =>
            !(
              s.projectId === projectId &&
              !s.pinnedAt &&
              !s.sidebarHidden &&
              s.groupId === groupId
            ) && !fetchedIds.has(s.id),
        )
        const nextCursors = (current.nextSessionCursors ?? []).filter(
          (c) => !(c.projectId === projectId && sameRemotePageScope(c.scope, scope)),
        )
        if (nextOut && nextCursors.length < 256) nextCursors.push(nextOut)
        return {
          ...current,
          sessions: [...safeCollected, ...others].slice(0, MAX_REMOTE_CATALOG_SESSIONS),
          ...(nextCursors.length > 0
            ? { nextSessionCursors: nextCursors }
            : { nextSessionCursors: undefined }),
        }
      })
    },
    [],
  )

  useEffect(() => {
    let active = true
    const load = async (): Promise<void> => {
      if (!window.pact.getRemoteControlStatus) {
        if (active) {
          setHostResolved(true)
          setLoading(false)
        }
        return
      }
      try {
        const res = await window.pact.getRemoteControlStatus()
        if (!active) return
        if (res.ok) {
          applyStatus(res.value)
          setLoadError(undefined)
          setHostResolved(true)
        } else {
          setLoadError(res.error.message)
        }
      } catch (error) {
        if (!active) return
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load remote control state.',
        )
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    }
    void load()
    const unsubscribe = window.pact.onRemoteControlChanged?.((next) => {
      if (!active) return
      applyStatus(next)
      setHostResolved(true)
      setLoadError(undefined)
      if (!next.relayConfigured) {
        cancelActiveLoad()
        setExpandedRemoteHostId(undefined)
        setRemoteCatalog(undefined)
      }
    })
    const unsubscribeHostCatalog = window.pact.onRemoteHostCatalogChanged?.((event) => {
      if (!active) return
      markHostLoadDirty(event.hostId)
      if (event.kind === 'catalog-push' && event.event.kind === 'session-deleted') {
        recordDeletedRemoteSession(event.hostId, event.event.sessionId)
        onRemoteSessionDeletedRef.current?.(
          event.hostId,
          event.event.sessionId,
          event.event.projectId,
        )
      } else if (event.kind === 'catalog-push' && event.event.kind === 'session-change') {
        const chg = event.event.change.session
        if (chg.status === 'archived') {
          recordDeletedRemoteSession(event.hostId, chg.id)
        } else {
          if (event.event.created) {
            clearDeletedRemoteSession(event.hostId, chg.id)
          }
          if (activeHostKeyRef.current === `remote:${event.hostId}`) {
            queryClient.setQueryData<SessionSettingsEditorState>(
              sessionWorkspaceQueryKeys.settings(chg.id),
              (previous) => {
                if (!previous) return undefined
                if (chg.settingsRevision < previous.session.settingsRevision) return previous
                return { ...previous, session: chg }
              },
            )
          }
          onRemoteSessionChangedRef.current?.(event.hostId, chg)
        }
        const prevCat = remoteCatalogRef.current
        if (prevCat?.hostId === event.hostId) {
          const prevSession = prevCat.sessions.find((s) => s.id === chg.id)
          if (
            chg.status !== 'archived' &&
            Boolean(prevSession?.pinnedAt) &&
            !chg.pinnedAt &&
            chg.groupId
          ) {
            void reloadRemoteGroupScope(event.hostId, chg.projectId, chg.groupId)
          }
        }
      }
      const deletedIds =
        deletedRemoteSessionsRef.current.hostId === event.hostId
          ? new Set(deletedRemoteSessionsRef.current.ids)
          : undefined
      setRemoteCatalog((current) => applyRemoteHostCatalogEvent(current, event, deletedIds))
    })
    return () => {
      active = false
      unsubscribe?.()
      unsubscribeHostCatalog?.()
    }
  }, [
    applyStatus,
    cancelActiveLoad,
    clearDeletedRemoteSession,
    markHostLoadDirty,
    queryClient,
    recordDeletedRemoteSession,
    reloadRemoteGroupScope,
  ])

  const retry = useCallback(() => {
    void (async () => {
      if (!window.pact.getRemoteControlStatus) return
      setLoading(true)
      setLoadError(undefined)
      try {
        const res = await window.pact.getRemoteControlStatus()
        if (res.ok) {
          applyStatus(res.value)
          setHostResolved(true)
        } else setLoadError(res.error.message)
      } catch (error) {
        setLoadError(
          error instanceof Error ? error.message : 'Failed to load remote control state.',
        )
      } finally {
        setLoading(false)
      }
    })()
  }, [applyStatus])

  const runAction = useCallback(
    async (fn: (() => Promise<RpcResult<RemoteControlStatus>>) | undefined): Promise<boolean> => {
      if (!fn) return false
      setBusy(true)
      setActionError(undefined)
      try {
        const res = await fn()
        if (res.ok) {
          applyStatus(res.value)
          return true
        }
        setActionError(res.error.message)
        return false
      } catch (error) {
        setActionError(error instanceof Error ? error.message : 'Remote control operation failed.')
        return false
      } finally {
        setBusy(false)
      }
    },
    [applyStatus],
  )

  const refreshRemoteHostCatalog = useCallback(async function runCatalogRefresh(
    hostId: string,
    depth = 0,
  ): Promise<RemoteHostCatalogSnapshot | undefined> {
    if (!window.pact.readRemoteHostCatalog) return undefined
    const load = { reqId: ++nextLoadReqIdRef.current, hostId, dirty: false, depth }
    activeLoadRef.current = load
    setRemoteCatalogLoading(true)
    setRemoteCatalogError(undefined)
    setRemoteCatalogErrorIsConnection(false)
    try {
      const res = await window.pact.readRemoteHostCatalog({ deviceId: hostId })
      if (activeLoadRef.current?.reqId !== load.reqId) return undefined
      if (res.ok) {
        if (load.dirty && depth < 1) {
          const retried = await runCatalogRefresh(hostId, depth + 1)
          if (retried) return retried
          if (remoteCatalogRef.current?.hostId === hostId) return remoteCatalogRef.current
        }
        setRemoteCatalog((prev) => {
          if (!prev || prev.hostId !== hostId) return res.value
          const liveProjectIds = new Set(
            res.value.projects.filter((p) => !p.archivedAt).map((p) => p.id),
          )
          const fetchedIds = new Set(res.value.sessions.map((s) => s.id))
          const retainedHidden = prev.sessions.filter(
            (s) =>
              s.sidebarHidden &&
              s.status !== 'archived' &&
              liveProjectIds.has(s.projectId) &&
              !fetchedIds.has(s.id),
          )
          const selectedId = selectedSessionIdRef.current
          const retainedSelected = selectedId
            ? prev.sessions
                .filter(
                  (s) =>
                    s.id === selectedId &&
                    !s.sidebarHidden &&
                    s.status !== 'archived' &&
                    liveProjectIds.has(s.projectId) &&
                    !fetchedIds.has(s.id) &&
                    !(
                      deletedRemoteSessionsRef.current.hostId === hostId &&
                      deletedRemoteSessionsRef.current.ids.has(s.id)
                    ),
                )
                .slice(0, 1)
            : []
          if (retainedHidden.length === 0 && retainedSelected.length === 0) return res.value
          const budget = Math.max(0, MAX_REMOTE_CATALOG_SESSIONS - retainedSelected.length)
          return {
            ...res.value,
            sessions: [...res.value.sessions, ...retainedHidden]
              .slice(0, budget)
              .concat(retainedSelected),
          }
        })
        activeLoadRef.current = undefined
        setRemoteCatalogLoading(false)
        return res.value
      }
      setRemoteCatalogError(res.error.message)
      setRemoteCatalogErrorIsConnection(isRemoteConnectionFailure(res.error))
      activeLoadRef.current = undefined
      setRemoteCatalogLoading(false)
      return undefined
    } catch (error) {
      if (activeLoadRef.current?.reqId !== load.reqId) return undefined
      setRemoteCatalogError(
        error instanceof Error ? error.message : 'Failed to load remote host projects.',
      )
      setRemoteCatalogErrorIsConnection(isRemoteConnectionFailure(error))
      activeLoadRef.current = undefined
      setRemoteCatalogLoading(false)
      return undefined
    }
  }, [])

  const standbyConnStateRef = useRef<
    { hostId: string; state: RemoteHostConnectionState | undefined } | undefined
  >(undefined)

  useEffect(() => {
    const watchedHostId = expandedRemoteHostId ?? remoteCatalog?.hostId
    if (!status || !watchedHostId) {
      standbyConnStateRef.current = undefined
      return
    }
    const nextState = status.addedHosts.find(
      (host) => host.hostId === watchedHostId,
    )?.connectionState
    const prev = standbyConnStateRef.current
    standbyConnStateRef.current = { hostId: watchedHostId, state: nextState }
    if (
      status.activeHost.kind === 'local' &&
      prev?.hostId === watchedHostId &&
      (prev.state === 'reconnecting' || prev.state === 'offline') &&
      nextState === 'connected' &&
      activeLoadRef.current?.hostId !== watchedHostId
    ) {
      void refreshRemoteHostCatalog(watchedHostId)
    }
  }, [expandedRemoteHostId, refreshRemoteHostCatalog, remoteCatalog?.hostId, status])

  const toggleRemoteHost = useCallback(
    async (hostId: string): Promise<void> => {
      if (expandedRemoteHostId === hostId) {
        setExpandedRemoteHostId(undefined)
        return
      }
      setExpandedRemoteHostId(hostId)
      if (remoteCatalog?.hostId !== hostId) {
        setRemoteCatalog(undefined)
      }
      await refreshRemoteHostCatalog(hostId)
    },
    [expandedRemoteHostId, refreshRemoteHostCatalog, remoteCatalog?.hostId],
  )

  const reconnectHost = useCallback(
    async (hostId: string): Promise<void> => {
      const activeIsTarget =
        status?.activeHost.kind === 'remote' && status.activeHost.hostId === hostId
      if (activeIsTarget) {
        await runAction(
          window.pact.activateRemoteHost
            ? () => window.pact.activateRemoteHost!({ hostId })
            : undefined,
        )
      } else {
        setExpandedRemoteHostId(hostId)
      }
      await refreshRemoteHostCatalog(hostId)
    },
    [refreshRemoteHostCatalog, runAction, status],
  )

  const upsertRemoteSession = useCallback(
    (session: CollaborationSession, hostId?: string): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => {
        if (!current || (hostId !== undefined && current.hostId !== hostId)) return current
        if (session.parentSessionId) return current
        if (session.status === 'archived') {
          const next = current.sessions.filter((item) => item.id !== session.id)
          return next.length === current.sessions.length ? current : { ...current, sessions: next }
        }
        const idx = current.sessions.findIndex((item) => item.id === session.id)
        if (idx >= 0) {
          const existing = current.sessions[idx]!
          const merged = mergeRemoteSessionEntity(existing, session, false)
          const nextSessions = current.sessions.slice()
          nextSessions[idx] = merged
          return { ...current, sessions: nextSessions }
        }
        if (!current.projects.some((p) => p.id === session.projectId)) return current
        const nextSessions = [session, ...current.sessions].slice(0, MAX_REMOTE_CATALOG_SESSIONS)
        return {
          ...current,
          sessions:
            !session.pinnedAt && !session.groupId
              ? sortProjectUngroupedSessions(nextSessions, session.projectId)
              : nextSessions,
        }
      })
    },
    [markHostLoadDirty],
  )

  const applyRemoteSessionCatalogChange = useCallback(
    (
      change: SessionCatalogChange,
      hostId?: string,
      applyOptions?: { readonly allowInsert?: boolean | undefined },
    ): void => {
      markHostLoadDirty(hostId)
      const prevCat = remoteCatalogRef.current
      const resolvedHostId = hostId ?? prevCat?.hostId
      if (resolvedHostId) {
        if (change.session.status === 'archived') {
          recordDeletedRemoteSession(resolvedHostId, change.session.id)
        } else if (applyOptions?.allowInsert) {
          clearDeletedRemoteSession(resolvedHostId, change.session.id)
        }
      }
      const prevSession =
        prevCat && (hostId === undefined || prevCat.hostId === hostId)
          ? prevCat.sessions.find((s) => s.id === change.session.id)
          : undefined
      const shouldReloadGroup =
        prevCat &&
        (hostId === undefined || prevCat.hostId === hostId) &&
        change.session.status !== 'archived' &&
        !change.session.pinnedAt &&
        Boolean(change.session.groupId) &&
        (Boolean(prevSession?.pinnedAt) || (!prevSession && Boolean(applyOptions?.allowInsert)))
          ? {
              hostId: prevCat.hostId,
              projectId: change.session.projectId,
              groupId: change.session.groupId!,
            }
          : undefined
      const deletedSnapshot =
        resolvedHostId && deletedRemoteSessionsRef.current.hostId === resolvedHostId
          ? new Set(deletedRemoteSessionsRef.current.ids)
          : undefined
      setRemoteCatalog((current) => {
        if (!current || (hostId !== undefined && current.hostId !== hostId)) return current
        return mergeRemoteSessionCatalogChange(current, change, {
          allowInsert: applyOptions?.allowInsert,
          deletedIds: deletedSnapshot,
        })
      })
      if (shouldReloadGroup) {
        void reloadRemoteGroupScope(
          shouldReloadGroup.hostId,
          shouldReloadGroup.projectId,
          shouldReloadGroup.groupId,
        )
      }
    },
    [
      clearDeletedRemoteSession,
      markHostLoadDirty,
      recordDeletedRemoteSession,
      reloadRemoteGroupScope,
    ],
  )

  const patchRemoteSession = useCallback(
    (hostId: string, session: ConversationPatch['session']): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => mergeRemoteSessionPatch(current, hostId, session))
    },
    [markHostLoadDirty],
  )

  const removeRemoteSession = useCallback(
    (deletion: string | RemoteSessionDeletionFact, hostId?: string): void => {
      markHostLoadDirty(hostId)
      const resolvedHostId = hostId ?? remoteCatalogRef.current?.hostId
      if (resolvedHostId) {
        recordDeletedRemoteSession(
          resolvedHostId,
          typeof deletion === 'string' ? deletion : deletion.sessionId,
        )
      }
      setRemoteCatalog((current) => {
        if (!current || (hostId !== undefined && current.hostId !== hostId)) return current
        if (typeof deletion === 'string') {
          const nextSessions = current.sessions.filter((item) => item.id !== deletion)
          return nextSessions.length === current.sessions.length
            ? current
            : { ...current, sessions: nextSessions }
        }
        return mergeRemoteSessionDeletion(current, deletion)
      })
    },
    [markHostLoadDirty, recordDeletedRemoteSession],
  )

  const replaceRemoteProjects = useCallback(
    (hostId: string, projects: readonly Project[]): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        const boundedProjects = projects.slice(0, MAX_REMOTE_CATALOG_PROJECTS)
        const liveProjectIds = new Set(
          boundedProjects.filter((p) => !p.archivedAt).map((p) => p.id),
        )
        const nextSessions = current.sessions.filter((s) => liveProjectIds.has(s.projectId))
        const nextGroups = current.groups?.filter((g) => liveProjectIds.has(g.projectId))
        const nextGroupRevisions = current.groupRevisions
          ? Object.fromEntries(
              Object.entries(current.groupRevisions).filter(([pid]) => liveProjectIds.has(pid)),
            )
          : undefined
        const nextSessionCursors = current.nextSessionCursors?.filter((c) =>
          liveProjectIds.has(c.projectId),
        )
        const unloadedSessionScopes = current.unloadedSessionScopes?.filter((u) =>
          liveProjectIds.has(u.projectId),
        )
        const nextGroupCursors = current.nextGroupCursors?.filter((c) =>
          liveProjectIds.has(c.projectId),
        )
        return {
          ...current,
          projects: boundedProjects,
          sessions: nextSessions,
          ...(nextGroups !== undefined ? { groups: nextGroups } : {}),
          ...(nextGroupRevisions !== undefined ? { groupRevisions: nextGroupRevisions } : {}),
          ...(nextSessionCursors && nextSessionCursors.length > 0
            ? { nextSessionCursors }
            : { nextSessionCursors: undefined }),
          ...(unloadedSessionScopes && unloadedSessionScopes.length > 0
            ? { unloadedSessionScopes }
            : { unloadedSessionScopes: undefined }),
          ...(nextGroupCursors && nextGroupCursors.length > 0
            ? { nextGroupCursors }
            : { nextGroupCursors: undefined }),
        }
      })
    },
    [markHostLoadDirty],
  )

  const renameRemoteProject = useCallback(
    (hostId: string, projectId: string, name: string): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        return {
          ...current,
          projects: current.projects.map((p) => (p.id === projectId ? { ...p, name } : p)),
        }
      })
    },
    [markHostLoadDirty],
  )

  const setRemoteProjectCustomDefaults = useCallback(
    (hostId: string, projectId: string, customized: boolean): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        return {
          ...current,
          projects: current.projects.map((p) => {
            if (p.id !== projectId) return p
            const { hasCustomSessionDefaults: _prev, ...rest } = p
            return customized ? { ...rest, hasCustomSessionDefaults: true as const } : rest
          }),
        }
      })
    },
    [markHostLoadDirty],
  )

  const applyRemoteGroupMutation = useCallback(
    (hostId: string, projectId: string, mutation: SessionGroupMutation): void => {
      markHostLoadDirty(hostId)
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        return mergeRemoteGroupMutation(current, projectId, mutation)
      })
    },
    [markHostLoadDirty],
  )

  const revealRemoteGroup = useCallback(
    (hostId: string, projectId: string, groupId: string): void => {
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId || !current.groups) return current
        const target = current.groups.find((g) => g.id === groupId && g.projectId === projectId)
        if (!target || !target.collapsed) return current
        return {
          ...current,
          groups: current.groups.map((g) =>
            g.id === groupId && g.projectId === projectId ? { ...g, collapsed: false } : g,
          ),
        }
      })
    },
    [],
  )

  const loadRemoteSessionPage = useCallback(
    async (
      hostId: string,
      input: {
        readonly projectId: string
        readonly scope: SessionPageScope
        readonly cursor?: SessionPageCursor | undefined
      },
    ): Promise<boolean> => {
      if (typeof window.pact?.getSessionPage !== 'function') return false
      const res = await window.pact.getSessionPage({
        projectId: input.projectId,
        scope: input.scope,
        ...(input.cursor ? { cursor: input.cursor } : {}),
        targetHostKey: `remote:${hostId}`,
      })
      if (!res.ok) {
        if (res.error.code === 'CONFLICT') {
          await refreshRemoteHostCatalog(hostId)
          return true
        }
        return false
      }
      const page = res.value
      const curCat = remoteCatalogRef.current
      if (
        curCat?.hostId === hostId &&
        curCat.groupRevisions?.[input.projectId] !== undefined &&
        page.groupRevision !== curCat.groupRevisions[input.projectId]
      ) {
        await refreshRemoteHostCatalog(hostId)
        return true
      }
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        const currentRev = current.groupRevisions?.[input.projectId]
        if (currentRev !== undefined && page.groupRevision !== currentRev) {
          return current
        }
        const existingById = new Map(current.sessions.map((s) => [s.id, s]))
        const incomingNew: CollaborationSession[] = []
        const updatedExisting = current.sessions.map((s) => {
          const match = page.sessions.find((p) => p.id === s.id)
          return match ? mergeRemoteSessionEntity(s, match, true) : s
        })
        for (const item of page.sessions) {
          if (!existingById.has(item.id)) incomingNew.push(item)
        }
        let mergedSessions = [...updatedExisting, ...incomingNew]
        if (mergedSessions.length > MAX_REMOTE_CATALOG_SESSIONS) {
          const overflow = mergedSessions.length - MAX_REMOTE_CATALOG_SESSIONS
          let evicted = 0
          mergedSessions = mergedSessions.filter((s) => {
            if (evicted >= overflow) return true
            const inCurrentScope =
              s.projectId === input.projectId &&
              (input.scope.kind === 'pinned'
                ? Boolean(s.pinnedAt)
                : input.scope.kind === 'group'
                  ? !s.pinnedAt && s.groupId === input.scope.groupId
                  : !s.pinnedAt && !s.groupId)
            if (!inCurrentScope && !s.pinnedAt && !s.sidebarHidden) {
              evicted += 1
              return false
            }
            return true
          })
          if (mergedSessions.length > MAX_REMOTE_CATALOG_SESSIONS) {
            const pinned = mergedSessions.filter((s) => Boolean(s.pinnedAt || s.sidebarHidden))
            const rest = mergedSessions.filter((s) => !s.pinnedAt && !s.sidebarHidden)
            mergedSessions = [
              ...pinned,
              ...rest.slice(-(MAX_REMOTE_CATALOG_SESSIONS - pinned.length)),
            ].slice(0, MAX_REMOTE_CATALOG_SESSIONS)
          }
        }
        if (input.scope.kind === 'ungrouped') {
          mergedSessions = sortProjectUngroupedSessions(mergedSessions, input.projectId)
        }
        const nextCursors = (current.nextSessionCursors ?? []).filter(
          (c) => !(c.projectId === input.projectId && sameRemotePageScope(c.scope, input.scope)),
        )
        if (page.nextCursor && nextCursors.length < 256) nextCursors.push(page.nextCursor)
        const nextUnloaded = (current.unloadedSessionScopes ?? []).filter(
          (u) => !(u.projectId === input.projectId && sameRemotePageScope(u.scope, input.scope)),
        )
        return {
          ...current,
          sessions: mergedSessions,
          groupRevisions: { ...current.groupRevisions, [input.projectId]: page.groupRevision },
          ...(nextCursors.length > 0
            ? { nextSessionCursors: nextCursors }
            : { nextSessionCursors: undefined }),
          ...(nextUnloaded.length > 0
            ? { unloadedSessionScopes: nextUnloaded }
            : { unloadedSessionScopes: undefined }),
        }
      })
      return true
    },
    [refreshRemoteHostCatalog],
  )

  const loadRemoteGroupPage = useCallback(
    async (
      hostId: string,
      input: { readonly projectId: string; readonly cursor?: SessionGroupPageCursor | undefined },
    ): Promise<boolean> => {
      if (typeof window.pact?.getSessionGroups !== 'function') return false
      const res = await window.pact.getSessionGroups({
        projectId: input.projectId,
        ...(input.cursor ? { cursor: input.cursor } : {}),
        targetHostKey: `remote:${hostId}`,
      })
      if (!res.ok) {
        if (res.error.code === 'CONFLICT') {
          await refreshRemoteHostCatalog(hostId)
          return true
        }
        return false
      }
      const page = res.value
      const curCat = remoteCatalogRef.current
      if (
        curCat?.hostId === hostId &&
        curCat.groupRevisions?.[input.projectId] !== undefined &&
        page.revision !== curCat.groupRevisions[input.projectId]
      ) {
        await refreshRemoteHostCatalog(hostId)
        return true
      }
      setRemoteCatalog((current) => {
        if (!current || current.hostId !== hostId) return current
        const currentRev = current.groupRevisions?.[input.projectId]
        if (currentRev !== undefined && page.revision !== currentRev) {
          return current
        }
        const existingIds = new Set((current.groups ?? []).map((g) => g.id))
        const addedGroups = page.groups.filter((g) => !existingIds.has(g.id))
        const mergedGroups = [...(current.groups ?? []), ...addedGroups].slice(
          0,
          MAX_REMOTE_CATALOG_GROUPS,
        )
        const nextGroupCursors = (current.nextGroupCursors ?? []).filter(
          (c) => c.projectId !== input.projectId,
        )
        if (page.nextCursor && nextGroupCursors.length < 64) {
          nextGroupCursors.push(page.nextCursor)
        }
        const nextUnloaded = [...(current.unloadedSessionScopes ?? [])]
        for (const g of addedGroups) {
          if (nextUnloaded.length < 256) {
            nextUnloaded.push({
              projectId: input.projectId,
              scope: { kind: 'group', groupId: g.id },
            })
          }
        }
        return {
          ...current,
          groups: mergedGroups,
          groupRevisions: { ...current.groupRevisions, [input.projectId]: page.revision },
          ...(nextGroupCursors.length > 0 ? { nextGroupCursors } : { nextGroupCursors: undefined }),
          ...(nextUnloaded.length > 0
            ? { unloadedSessionScopes: nextUnloaded }
            : { unloadedSessionScopes: undefined }),
        }
      })
      return true
    },
    [refreshRemoteHostCatalog],
  )

  const isRemoteActive = status?.activeHost.kind === 'remote'
  const remoteConnState = isRemoteActive ? status?.activeHost.connectionState : undefined
  const [prevRemoteConn, setPrevRemoteConn] = useState<{
    readonly hostKey: string
    readonly state: RemoteHostConnectionState | undefined
  }>({ hostKey: activeHostKey, state: remoteConnState })
  const [reconnectGeneration, setReconnectGeneration] = useState(0)
  if (prevRemoteConn.hostKey !== activeHostKey || prevRemoteConn.state !== remoteConnState) {
    setPrevRemoteConn({ hostKey: activeHostKey, state: remoteConnState })
    if (
      prevRemoteConn.hostKey === activeHostKey &&
      isRemoteActive &&
      remoteConnState === 'connected' &&
      prevRemoteConn.state !== undefined &&
      prevRemoteConn.state !== 'connected'
    ) {
      setReconnectGeneration((n) => n + 1)
    }
  }

  return {
    status,
    activeHostKey,
    getActiveHostKey,
    hostResolved,
    activeHost: status?.activeHost,
    isRemoteActive,
    reconnectGeneration,
    loading,
    busy,
    loadError,
    actionError,
    expandedRemoteHostId,
    remoteCatalog,
    remoteCatalogLoading,
    remoteCatalogError,
    remoteCatalogErrorIsConnection,
    clearActionError: () => setActionError(undefined),
    retry,
    saveRelay: (input) =>
      runAction(
        window.pact.saveRemoteRelaySettings
          ? () => window.pact.saveRemoteRelaySettings!(input)
          : undefined,
      ),
    clearRelay: () => {
      cancelActiveLoad()
      return runAction(
        window.pact.clearRemoteRelaySettings
          ? () => window.pact.clearRemoteRelaySettings!()
          : undefined,
      )
    },
    setHostEnabled: (enabled) =>
      runAction(
        window.pact.setRemoteHostEnabled
          ? () => window.pact.setRemoteHostEnabled!({ enabled })
          : undefined,
      ),
    setTerminalAccess: (access) =>
      runAction(
        window.pact.setRemoteTerminalAccess
          ? () => window.pact.setRemoteTerminalAccess!({ access })
          : undefined,
      ),
    startPairing: () =>
      runAction(
        window.pact.startRemotePairing ? () => window.pact.startRemotePairing!() : undefined,
      ),
    cancelPairing: async () => {
      await runAction(
        window.pact.cancelRemotePairing ? () => window.pact.cancelRemotePairing!() : undefined,
      )
    },
    confirmPairingSas: (sasCode) =>
      runAction(
        window.pact.confirmRemotePairingSas
          ? () => window.pact.confirmRemotePairingSas!({ sasCode })
          : undefined,
      ),
    disconnectClient: async (deviceId) => {
      await runAction(
        window.pact.disconnectRemoteClient
          ? () => window.pact.disconnectRemoteClient!({ deviceId })
          : undefined,
      )
    },
    revokeClient: async (deviceId) => {
      await runAction(
        window.pact.revokeRemoteClient
          ? () => window.pact.revokeRemoteClient!({ deviceId })
          : undefined,
      )
    },
    pairWithHost: (code) =>
      runAction(
        window.pact.pairWithRemoteHost
          ? () => window.pact.pairWithRemoteHost!({ code })
          : undefined,
      ),
    cancelClientPairing: async () => {
      await runAction(
        window.pact.cancelRemoteClientPairing
          ? () => window.pact.cancelRemoteClientPairing!()
          : undefined,
      )
    },
    disconnectHost: async (hostId) => {
      cancelActiveLoad(hostId)
      if (expandedRemoteHostId === hostId) setExpandedRemoteHostId(undefined)
      if (remoteCatalog?.hostId === hostId) setRemoteCatalog(undefined)
      await runAction(
        window.pact.disconnectRemoteHost
          ? () => window.pact.disconnectRemoteHost!({ deviceId: hostId })
          : undefined,
      )
    },
    removeHost: async (hostId) => {
      cancelActiveLoad(hostId)
      if (expandedRemoteHostId === hostId) setExpandedRemoteHostId(undefined)
      if (remoteCatalog?.hostId === hostId) setRemoteCatalog(undefined)
      await runAction(
        window.pact.removeRemoteHost
          ? () => window.pact.removeRemoteHost!({ deviceId: hostId })
          : undefined,
      )
    },
    activateHost: (hostId) =>
      runAction(
        window.pact.activateRemoteHost
          ? () => window.pact.activateRemoteHost!({ hostId })
          : undefined,
      ),
    setSidebarOrder: async (order) => {
      await runAction(
        window.pact.setRemoteSidebarOrder
          ? () => window.pact.setRemoteSidebarOrder!({ order })
          : undefined,
      )
    },
    toggleRemoteHost,
    reconnectHost,
    refreshRemoteHostCatalog,
    upsertRemoteSession,
    applyRemoteSessionCatalogChange,
    patchRemoteSession,
    removeRemoteSession,
    replaceRemoteProjects,
    renameRemoteProject,
    setRemoteProjectCustomDefaults,
    applyRemoteGroupMutation,
    revealRemoteGroup,
    loadRemoteSessionPage,
    loadRemoteGroupPage,
  }
}
