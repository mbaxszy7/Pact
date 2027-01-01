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

import { useI18n } from '../i18n/LocaleProvider'
import { sessionWorkspaceQueryKeys } from '../query-client'
import { formatLocalizedError, isRemoteConnectionFailure } from '../rpc-result'
import { isWebClientEnvironment, normalizeActiveHostKey } from './client-environment'
import { clearTransientHostSwitchCaches, evictHostConversationQueries } from './remote-host-scope'

const MAX_REMOTE_CATALOG_PROJECTS = 64
const MAX_REMOTE_CATALOG_SESSIONS = 256
const MAX_REMOTE_CATALOG_GROUPS = 256
const EXPANDED_HOSTS_STORAGE_KEY = 'pact-web:expanded-hosts'
const MAX_AUTO_EXPAND_HOSTS = 4
const INITIAL_CATALOG_FETCH_CONCURRENCY = 2

export interface RemoteHostCatalogViewState {
  readonly snapshot?: RemoteHostCatalogSnapshot | undefined
  readonly loading: boolean
  readonly error?: string | undefined
  readonly errorIsConnection?: boolean | undefined
}

function readStoredExpandedHostIds(): readonly string[] | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(EXPANDED_HOSTS_STORAGE_KEY)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch {
    return null
  }
}

function writeStoredExpandedHostIds(hostIds: readonly string[]): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(EXPANDED_HOSTS_STORAGE_KEY, JSON.stringify(hostIds))
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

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
  readonly reconnectGenerationByHost: Readonly<Record<string, number>>
  readonly loading: boolean
  readonly busy: boolean
  readonly loadError: string | undefined
  readonly actionError: string | undefined
  readonly expandedRemoteHostId: string | undefined
  readonly expandedRemoteHostIds: readonly string[]
  readonly isRemoteHostExpanded: (hostId: string) => boolean
  readonly catalogStateByHostId: Readonly<Record<string, RemoteHostCatalogViewState>>
  readonly getRemoteCatalog: (hostId: string | undefined) => RemoteHostCatalogSnapshot | undefined
  readonly remoteCatalog: RemoteHostCatalogSnapshot | undefined
  readonly remoteCatalogLoading: boolean
  readonly remoteCatalogError: string | undefined
  readonly remoteCatalogErrorHostId?: string | undefined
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
  readonly selectedSessionOwnerRef?:
    | {
        readonly current: {
          readonly hostKey: string
          readonly sessionId: string | undefined
        }
      }
    | undefined
  readonly onRemoteSessionDeleted?: (hostId: string, sessionId: string, projectId: string) => void
  readonly onRemoteSessionChanged?: (hostId: string, session: CollaborationSession) => void
  readonly onActiveHostChanged?: (nextHostKey: string, prevHostKey: string) => void
  readonly onHostHardInvalidated?: (
    hostKey: string,
    kind: 'disconnect' | 'remove' | 'clear_relay',
  ) => void
}): RemoteControlFlow {
  const queryClient = useQueryClient()
  const { tKey } = useI18n()
  const selectedSessionIdRef = useRef(options?.selectedSessionId)
  const selectedSessionOwnerRefRef = useRef(options?.selectedSessionOwnerRef)
  const onRemoteSessionDeletedRef = useRef(options?.onRemoteSessionDeleted)
  const onRemoteSessionChangedRef = useRef(options?.onRemoteSessionChanged)
  const onActiveHostChangedRef = useRef(options?.onActiveHostChanged)
  const onHostHardInvalidatedRef = useRef(options?.onHostHardInvalidated)
  useLayoutEffect(() => {
    selectedSessionIdRef.current = options?.selectedSessionId
    selectedSessionOwnerRefRef.current = options?.selectedSessionOwnerRef
    onRemoteSessionDeletedRef.current = options?.onRemoteSessionDeleted
    onRemoteSessionChangedRef.current = options?.onRemoteSessionChanged
    onActiveHostChangedRef.current = options?.onActiveHostChanged
    onHostHardInvalidatedRef.current = options?.onHostHardInvalidated
  }, [
    options?.onActiveHostChanged,
    options?.onHostHardInvalidated,
    options?.onRemoteSessionChanged,
    options?.onRemoteSessionDeleted,
    options?.selectedSessionId,
    options?.selectedSessionOwnerRef,
  ])
  const [status, setStatus] = useState<RemoteControlStatus | undefined>(undefined)
  const statusRef = useRef<RemoteControlStatus | undefined>(undefined)
  useLayoutEffect(() => {
    statusRef.current = status
  }, [status])
  const [hostResolved, setHostResolved] = useState(
    () => typeof window.pact?.getRemoteControlStatus !== 'function',
  )
  const [loading, setLoading] = useState(
    () => typeof window.pact?.getRemoteControlStatus === 'function',
  )
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [initialStoredExpanded] = useState<readonly string[] | null>(() =>
    isWebClientEnvironment() ? readStoredExpandedHostIds() : null,
  )
  const initialAutoExpandDoneRef = useRef(false)
  const [expandedRemoteHostIds, setExpandedRemoteHostIdsState] = useState<readonly string[]>(
    () => initialStoredExpanded ?? [],
  )
  const expandedRemoteHostIdsRef = useRef(expandedRemoteHostIds)
  useLayoutEffect(() => {
    expandedRemoteHostIdsRef.current = expandedRemoteHostIds
  }, [expandedRemoteHostIds])
  const setExpandedRemoteHostIds = useCallback(
    (
      updater: readonly string[] | ((current: readonly string[]) => readonly string[]),
      persist = true,
    ): void => {
      const current = expandedRemoteHostIdsRef.current
      const rawNext = typeof updater === 'function' ? updater(current) : updater
      const deduped = [...new Set(rawNext)]
      const unchanged =
        deduped.length === current.length && deduped.every((id, i) => id === current[i])
      if (unchanged) {
        if (persist && isWebClientEnvironment()) {
          writeStoredExpandedHostIds(deduped)
        }
        return
      }
      expandedRemoteHostIdsRef.current = deduped
      setExpandedRemoteHostIdsState(deduped)
      if (persist && isWebClientEnvironment()) {
        writeStoredExpandedHostIds(deduped)
      }
    },
    [],
  )
  const [catalogStateByHostId, setCatalogStateByHostId] = useState<
    Record<string, RemoteHostCatalogViewState>
  >({})
  const catalogStateByHostIdRef = useRef(catalogStateByHostId)
  useLayoutEffect(() => {
    catalogStateByHostIdRef.current = catalogStateByHostId
  }, [catalogStateByHostId])
  const updateHostCatalogSnapshot = useCallback(
    (
      hostId: string,
      updater: (
        current: RemoteHostCatalogSnapshot | undefined,
      ) => RemoteHostCatalogSnapshot | undefined,
    ): void => {
      setCatalogStateByHostId((prev) => {
        const entry = prev[hostId]
        const nextSnapshot = updater(entry?.snapshot)
        if (nextSnapshot === entry?.snapshot) return prev
        const nextEntry: RemoteHostCatalogViewState = {
          loading: entry?.loading ?? false,
          ...(nextSnapshot ? { snapshot: nextSnapshot } : {}),
          ...(entry?.error ? { error: entry.error } : {}),
          ...(entry?.errorIsConnection ? { errorIsConnection: entry.errorIsConnection } : {}),
        }
        const next = { ...prev, [hostId]: nextEntry }
        catalogStateByHostIdRef.current = next
        return next
      })
    },
    [],
  )
  const deletedRemoteSessionsByHostRef = useRef(new Map<string, Set<string>>())
  const recordDeletedRemoteSession = useCallback((hostId: string, sessionId: string): void => {
    let ids = deletedRemoteSessionsByHostRef.current.get(hostId)
    if (!ids) {
      ids = new Set()
      deletedRemoteSessionsByHostRef.current.set(hostId, ids)
    }
    if (ids.size >= MAX_REMOTE_CATALOG_SESSIONS) {
      const oldest = ids.values().next().value
      if (oldest !== undefined) ids.delete(oldest)
    }
    ids.add(sessionId)
  }, [])
  const clearDeletedRemoteSession = useCallback((hostId: string, sessionId: string): void => {
    deletedRemoteSessionsByHostRef.current.get(hostId)?.delete(sessionId)
  }, [])
  const lastHostKeyRef = useRef<string>(isWebClientEnvironment() ? 'none' : 'local')
  const nextLoadReqIdRef = useRef(0)
  const activeLoadsByHostRef = useRef(
    new Map<string, { reqId: number; hostId: string; dirty: boolean; depth: number }>(),
  )

  const markHostLoadDirty = useCallback((targetHostId?: string): void => {
    if (targetHostId !== undefined) {
      const activeLoad = activeLoadsByHostRef.current.get(targetHostId)
      if (activeLoad) activeLoad.dirty = true
      return
    }
    for (const activeLoad of activeLoadsByHostRef.current.values()) {
      activeLoad.dirty = true
    }
  }, [])

  const cancelActiveLoad = useCallback((targetHostId?: string): void => {
    if (targetHostId !== undefined) {
      if (!activeLoadsByHostRef.current.delete(targetHostId)) return
      setCatalogStateByHostId((prev) => {
        const entry = prev[targetHostId]
        if (!entry?.loading) return prev
        const next = { ...prev, [targetHostId]: { ...entry, loading: false } }
        catalogStateByHostIdRef.current = next
        return next
      })
      return
    }
    if (activeLoadsByHostRef.current.size === 0) return
    activeLoadsByHostRef.current.clear()
    setCatalogStateByHostId((prev) => {
      let changed = false
      const next: Record<string, RemoteHostCatalogViewState> = {}
      for (const [hostId, entry] of Object.entries(prev)) {
        if (entry.loading) {
          changed = true
          next[hostId] = { ...entry, loading: false }
        } else {
          next[hostId] = entry
        }
      }
      if (!changed) return prev
      catalogStateByHostIdRef.current = next
      return next
    })
  }, [])

  const activeHostKey = normalizeActiveHostKey(status?.activeHost)
  const activeHostKeyRef = useRef<string>(activeHostKey)
  const refreshRemoteHostCatalogRef = useRef<((hostId: string) => Promise<unknown>) | undefined>(
    undefined,
  )
  useLayoutEffect(() => {
    activeHostKeyRef.current = activeHostKey
  }, [activeHostKey])
  const applyStatus = useCallback(
    (next: RemoteControlStatus): void => {
      const prevStatus = statusRef.current
      const nextKey = normalizeActiveHostKey(next.activeHost)
      statusRef.current = next
      activeHostKeyRef.current = nextKey
      setStatus(next)
      const validIds = new Set(next.addedHosts.map((host) => host.hostId))
      const prevIds = new Set((prevStatus?.addedHosts ?? []).map((host) => host.hostId))
      const newlyAddedIds =
        prevStatus && isWebClientEnvironment()
          ? next.addedHosts
              .filter((host) => !prevIds.has(host.hostId) && host.connectionState !== 'error')
              .map((host) => host.hostId)
          : []
      const removedIds = (prevStatus?.addedHosts ?? [])
        .map((host) => host.hostId)
        .filter((id) => !validIds.has(id))
      if (removedIds.length > 0) {
        for (const removedId of removedIds) {
          cancelActiveLoad(removedId)
          deletedRemoteSessionsByHostRef.current.delete(removedId)
          standbyConnStatesRef.current.delete(removedId)
          const removedKey = `remote:${removedId}`
          evictHostConversationQueries(queryClient, removedKey)
          onHostHardInvalidatedRef.current?.(removedKey, 'remove')
        }
        setCatalogStateByHostId((prev) => {
          let changed = false
          const nextMap: Record<string, RemoteHostCatalogViewState> = {}
          for (const [id, entry] of Object.entries(prev)) {
            if (!validIds.has(id)) {
              changed = true
            } else {
              nextMap[id] = entry
            }
          }
          if (!changed) return prev
          catalogStateByHostIdRef.current = nextMap
          return nextMap
        })
      }
      setExpandedRemoteHostIds(
        (cur) => [...cur.filter((id) => validIds.has(id)), ...newlyAddedIds],
        (removedIds.length > 0 || newlyAddedIds.length > 0) && initialAutoExpandDoneRef.current,
      )
      for (const addedId of newlyAddedIds) {
        if (
          !catalogStateByHostIdRef.current[addedId]?.snapshot &&
          !activeLoadsByHostRef.current.has(addedId)
        ) {
          void refreshRemoteHostCatalogRef.current?.(addedId)
        }
      }
      if (lastHostKeyRef.current !== nextKey) {
        const prevKey = lastHostKeyRef.current
        lastHostKeyRef.current = nextKey
        if (
          next.activeHost.kind === 'remote' &&
          next.activeHost.hostId &&
          (!isWebClientEnvironment() || initialAutoExpandDoneRef.current)
        ) {
          const activeId = next.activeHost.hostId
          setExpandedRemoteHostIds(
            (cur) => (cur.includes(activeId) ? cur : [...cur, activeId]),
            initialAutoExpandDoneRef.current,
          )
        }
        clearTransientHostSwitchCaches(queryClient)
        onActiveHostChangedRef.current?.(nextKey, prevKey)
      }
    },
    [cancelActiveLoad, queryClient, setExpandedRemoteHostIds],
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
      const deletedSet = deletedRemoteSessionsByHostRef.current.get(hostId)
      const deletedSnapshot = deletedSet ? new Set(deletedSet) : undefined
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [updateHostCatalogSnapshot],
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
        const prevIds = Object.keys(catalogStateByHostIdRef.current)
        cancelActiveLoad()
        for (const id of prevIds) {
          const hostKey = `remote:${id}`
          evictHostConversationQueries(queryClient, hostKey)
          onHostHardInvalidatedRef.current?.(hostKey, 'clear_relay')
        }
        deletedRemoteSessionsByHostRef.current.clear()
        setExpandedRemoteHostIds([], false)
        setCatalogStateByHostId({})
        catalogStateByHostIdRef.current = {}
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
        const prevCat = catalogStateByHostIdRef.current[event.hostId]?.snapshot
        if (prevCat) {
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
      const deletedSet = deletedRemoteSessionsByHostRef.current.get(event.hostId)
      const deletedIds = deletedSet ? new Set(deletedSet) : undefined
      updateHostCatalogSnapshot(event.hostId, (current) =>
        applyRemoteHostCatalogEvent(current, event, deletedIds),
      )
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
    setExpandedRemoteHostIds,
    updateHostCatalogSnapshot,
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
        setActionError(formatLocalizedError(res.error, tKey, res.error.message))
        return false
      } catch (error) {
        setActionError(error instanceof Error ? error.message : 'Remote control operation failed.')
        return false
      } finally {
        setBusy(false)
      }
    },
    [applyStatus, tKey],
  )

  const refreshRemoteHostCatalog = useCallback(async function runCatalogRefresh(
    hostId: string,
    depth = 0,
  ): Promise<RemoteHostCatalogSnapshot | undefined> {
    if (!window.pact.readRemoteHostCatalog) {
      activeLoadsByHostRef.current.delete(hostId)
      setCatalogStateByHostId((prev) => {
        const next = {
          ...prev,
          [hostId]: {
            ...(prev[hostId]?.snapshot ? { snapshot: prev[hostId].snapshot } : {}),
            loading: false,
            error: 'Failed to load remote host projects.',
          },
        }
        catalogStateByHostIdRef.current = next
        return next
      })
      return undefined
    }
    const load = { reqId: ++nextLoadReqIdRef.current, hostId, dirty: false, depth }
    activeLoadsByHostRef.current.set(hostId, load)
    setCatalogStateByHostId((prev) => {
      const next = {
        ...prev,
        [hostId]: {
          ...(prev[hostId]?.snapshot ? { snapshot: prev[hostId].snapshot } : {}),
          loading: true,
        },
      }
      catalogStateByHostIdRef.current = next
      return next
    })
    try {
      const res = await window.pact.readRemoteHostCatalog({ deviceId: hostId })
      if (activeLoadsByHostRef.current.get(hostId)?.reqId !== load.reqId) return undefined
      if (res.ok) {
        if (load.dirty) {
          if (depth < 1) {
            return await runCatalogRefresh(hostId, depth + 1)
          }
          if (catalogStateByHostIdRef.current[hostId]?.snapshot) {
            setCatalogStateByHostId((prev) => {
              const cur = prev[hostId]
              if (!cur?.loading) return prev
              const next = { ...prev, [hostId]: { ...cur, loading: false } }
              catalogStateByHostIdRef.current = next
              return next
            })
            activeLoadsByHostRef.current.delete(hostId)
            return undefined
          }
        }
        setCatalogStateByHostId((prev) => {
          const prevSnap = prev[hostId]?.snapshot
          let nextSnap = res.value
          if (prevSnap && prevSnap.hostId === hostId) {
            const liveProjectIds = new Set(
              res.value.projects.filter((p) => !p.archivedAt).map((p) => p.id),
            )
            const fetchedIds = new Set(res.value.sessions.map((s) => s.id))
            const retainedHidden = prevSnap.sessions.filter(
              (s) =>
                s.sidebarHidden &&
                s.status !== 'archived' &&
                liveProjectIds.has(s.projectId) &&
                !fetchedIds.has(s.id),
            )
            const activeHost = statusRef.current?.activeHost
            const owner = selectedSessionOwnerRefRef.current?.current
            const selectedId =
              activeHost?.kind === 'remote' &&
              activeHost.hostId === hostId &&
              (!owner || owner.hostKey === `remote:${hostId}`)
                ? owner
                  ? owner.sessionId
                  : selectedSessionIdRef.current
                : undefined
            const deletedIds = deletedRemoteSessionsByHostRef.current.get(hostId)
            const retainedSelected = selectedId
              ? prevSnap.sessions
                  .filter(
                    (s) =>
                      s.id === selectedId &&
                      !s.sidebarHidden &&
                      s.status !== 'archived' &&
                      liveProjectIds.has(s.projectId) &&
                      !fetchedIds.has(s.id) &&
                      !deletedIds?.has(s.id),
                  )
                  .slice(0, 1)
              : []
            if (retainedHidden.length > 0 || retainedSelected.length > 0) {
              const budget = Math.max(0, MAX_REMOTE_CATALOG_SESSIONS - retainedSelected.length)
              nextSnap = {
                ...res.value,
                sessions: [...res.value.sessions, ...retainedHidden]
                  .slice(0, budget)
                  .concat(retainedSelected),
              }
            }
          }
          const next = { ...prev, [hostId]: { snapshot: nextSnap, loading: false } }
          catalogStateByHostIdRef.current = next
          return next
        })
        activeLoadsByHostRef.current.delete(hostId)
        return res.value
      }
      const normalizedError = res.error.message.trim() || 'Failed to load remote host projects.'
      const errorIsConnection = isRemoteConnectionFailure(res.error)
      setCatalogStateByHostId((prev) => {
        const next = {
          ...prev,
          [hostId]: {
            ...(prev[hostId]?.snapshot ? { snapshot: prev[hostId].snapshot } : {}),
            loading: false,
            error: normalizedError,
            errorIsConnection,
          },
        }
        catalogStateByHostIdRef.current = next
        return next
      })
      activeLoadsByHostRef.current.delete(hostId)
      return undefined
    } catch (error) {
      if (activeLoadsByHostRef.current.get(hostId)?.reqId !== load.reqId) return undefined
      const rawMessage = error instanceof Error ? error.message.trim() : ''
      const errorIsConnection = isRemoteConnectionFailure(error)
      setCatalogStateByHostId((prev) => {
        const next = {
          ...prev,
          [hostId]: {
            ...(prev[hostId]?.snapshot ? { snapshot: prev[hostId].snapshot } : {}),
            loading: false,
            error: rawMessage || 'Failed to load remote host projects.',
            errorIsConnection,
          },
        }
        catalogStateByHostIdRef.current = next
        return next
      })
      activeLoadsByHostRef.current.delete(hostId)
      return undefined
    }
  }, [])
  useLayoutEffect(() => {
    refreshRemoteHostCatalogRef.current = refreshRemoteHostCatalog
  }, [refreshRemoteHostCatalog])

  // One-shot Web boot auto-expand (up to 4 non-error hosts, concurrency 2) or restore from localStorage.
  useEffect(() => {
    if (!status || !status.relayConfigured || initialAutoExpandDoneRef.current) return
    if (!isWebClientEnvironment()) {
      initialAutoExpandDoneRef.current = true
      return
    }
    if (status.addedHosts.length === 0) return
    initialAutoExpandDoneRef.current = true
    const stored = initialStoredExpanded
    const validIds = new Set(status.addedHosts.map((h) => h.hostId))
    const targetIds =
      stored !== null
        ? stored.filter((id) => validIds.has(id))
        : status.addedHosts
            .filter((h) => h.connectionState !== 'error')
            .slice(0, MAX_AUTO_EXPAND_HOSTS)
            .map((h) => h.hostId)
    if (targetIds.length === 0) return
    setExpandedRemoteHostIds(targetIds, stored === null)
    const toFetch = targetIds.filter((hostId) => {
      const host = status.addedHosts.find((h) => h.hostId === hostId)
      return (
        host &&
        host.connectionState !== 'error' &&
        !catalogStateByHostIdRef.current[hostId]?.snapshot &&
        !activeLoadsByHostRef.current.has(hostId)
      )
    })
    if (toFetch.length === 0) return
    let idx = 0
    const worker = async (): Promise<void> => {
      while (idx < toFetch.length) {
        const hostId = toFetch[idx++]!
        if (
          !mountedRef.current ||
          !expandedRemoteHostIdsRef.current.includes(hostId) ||
          !statusRef.current?.addedHosts.some((h) => h.hostId === hostId)
        ) {
          continue
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded 2-slot initial catalog concurrency.
        await refreshRemoteHostCatalog(hostId)
      }
    }
    const slots = Math.min(INITIAL_CATALOG_FETCH_CONCURRENCY, toFetch.length)
    for (let i = 0; i < slots; i += 1) void worker()
  }, [initialStoredExpanded, refreshRemoteHostCatalog, setExpandedRemoteHostIds, status])

  const standbyConnStatesRef = useRef(
    new Map<
      string,
      { state: RemoteHostConnectionState | undefined; needsRefreshOnConnect: boolean }
    >(),
  )
  const activePrevConnRef = useRef<
    { hostId: string; state: RemoteHostConnectionState | undefined } | undefined
  >(undefined)
  const activeRemoteKind = status?.activeHost.kind
  const activeRemoteId = activeRemoteKind === 'remote' ? status?.activeHost.hostId : undefined
  const activeRemoteConnState =
    activeRemoteKind === 'remote' ? status?.activeHost.connectionState : undefined

  useEffect(() => {
    if (activeRemoteKind !== 'remote' || !activeRemoteId) {
      activePrevConnRef.current = undefined
      return
    }
    const prev = activePrevConnRef.current
    activePrevConnRef.current = { hostId: activeRemoteId, state: activeRemoteConnState }
    if (activeRemoteConnState !== 'connected') return
    const reconnected =
      prev?.hostId === activeRemoteId && prev.state !== undefined && prev.state !== 'connected'
    const entry = catalogStateByHostIdRef.current[activeRemoteId]
    if (
      reconnected ||
      (!entry?.error && !entry?.snapshot && !activeLoadsByHostRef.current.has(activeRemoteId))
    ) {
      void refreshRemoteHostCatalog(activeRemoteId)
    }
  }, [activeRemoteConnState, activeRemoteId, activeRemoteKind, refreshRemoteHostCatalog])

  useEffect(() => {
    if (!status) {
      standbyConnStatesRef.current.clear()
      return
    }
    const watched = new Set(expandedRemoteHostIds)
    for (const host of status.addedHosts) {
      const prev = standbyConnStatesRef.current.get(host.hostId)
      const lostLink =
        host.connectionState === 'reconnecting' ||
        host.connectionState === 'offline' ||
        (prev?.state === 'connected' && host.connectionState === 'disconnected')
      const shouldTriggerStandbyRefresh =
        watched.has(host.hostId) &&
        host.hostId !== activeRemoteId &&
        Boolean(prev?.needsRefreshOnConnect) &&
        host.connectionState === 'connected' &&
        !activeLoadsByHostRef.current.has(host.hostId)
      const needsRefresh = lostLink
        ? true
        : host.connectionState === 'connected'
          ? host.hostId === activeRemoteId || shouldTriggerStandbyRefresh
            ? false
            : (prev?.needsRefreshOnConnect ?? false)
          : (prev?.needsRefreshOnConnect ?? false)
      standbyConnStatesRef.current.set(host.hostId, {
        state: host.connectionState,
        needsRefreshOnConnect: needsRefresh,
      })
      if (shouldTriggerStandbyRefresh) {
        void refreshRemoteHostCatalog(host.hostId)
      }
    }
  }, [activeRemoteId, expandedRemoteHostIds, refreshRemoteHostCatalog, status])

  const toggleRemoteHost = useCallback(
    async (hostId: string): Promise<void> => {
      if (expandedRemoteHostIdsRef.current.includes(hostId)) {
        setExpandedRemoteHostIds((cur) => cur.filter((id) => id !== hostId))
        return
      }
      setExpandedRemoteHostIds((cur) => (cur.includes(hostId) ? cur : [...cur, hostId]))
      const tracked = standbyConnStatesRef.current.get(hostId)
      if (!catalogStateByHostIdRef.current[hostId]?.snapshot || tracked?.needsRefreshOnConnect) {
        if (tracked?.needsRefreshOnConnect) {
          standbyConnStatesRef.current.set(hostId, { ...tracked, needsRefreshOnConnect: false })
        }
        await refreshRemoteHostCatalog(hostId)
      }
    },
    [refreshRemoteHostCatalog, setExpandedRemoteHostIds],
  )

  const reconnectHost = useCallback(
    async (hostId: string): Promise<void> => {
      const activeIsTarget =
        status?.activeHost.kind === 'remote' && status.activeHost.hostId === hostId
      setExpandedRemoteHostIds((cur) => (cur.includes(hostId) ? cur : [...cur, hostId]))
      if (activeIsTarget) {
        await runAction(
          window.pact.activateRemoteHost
            ? () => window.pact.activateRemoteHost!({ hostId })
            : undefined,
        )
      }
      await refreshRemoteHostCatalog(hostId)
    },
    [refreshRemoteHostCatalog, runAction, setExpandedRemoteHostIds, status],
  )

  const activateHost = useCallback(
    async (hostId: string | null): Promise<boolean> => {
      if (!window.pact.activateRemoteHost) return false
      const isWarmTarget =
        hostId === null ||
        Boolean(
          statusRef.current?.addedHosts.some(
            (host) => host.hostId === hostId && host.connectionState === 'connected',
          ),
        )
      if (!isWarmTarget) {
        return runAction(() => window.pact.activateRemoteHost!({ hostId }))
      }
      setActionError(undefined)
      try {
        const res = await window.pact.activateRemoteHost({ hostId })
        if (res.ok) {
          applyStatus(res.value)
          return true
        }
        setActionError(formatLocalizedError(res.error, tKey, res.error.message))
        return false
      } catch (error) {
        setActionError(error instanceof Error ? error.message : 'Remote control operation failed.')
        return false
      }
    },
    [applyStatus, runAction, tKey],
  )

  const resolveMutationHostId = useCallback(
    (explicitHostId?: string): string | undefined =>
      explicitHostId ?? activeRemoteId ?? expandedRemoteHostIdsRef.current[0],
    [activeRemoteId],
  )

  const upsertRemoteSession = useCallback(
    (session: CollaborationSession, hostId?: string): void => {
      const resolvedHostId = resolveMutationHostId(hostId)
      if (!resolvedHostId) return
      markHostLoadDirty(resolvedHostId)
      updateHostCatalogSnapshot(resolvedHostId, (current) => {
        if (!current || current.hostId !== resolvedHostId) return current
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
    [markHostLoadDirty, resolveMutationHostId, updateHostCatalogSnapshot],
  )

  const applyRemoteSessionCatalogChange = useCallback(
    (
      change: SessionCatalogChange,
      hostId?: string,
      applyOptions?: { readonly allowInsert?: boolean | undefined },
    ): void => {
      const resolvedHostId = resolveMutationHostId(hostId)
      if (!resolvedHostId) return
      markHostLoadDirty(resolvedHostId)
      if (change.session.status === 'archived') {
        recordDeletedRemoteSession(resolvedHostId, change.session.id)
      } else if (applyOptions?.allowInsert) {
        clearDeletedRemoteSession(resolvedHostId, change.session.id)
      }
      const prevCat = catalogStateByHostIdRef.current[resolvedHostId]?.snapshot
      const prevSession = prevCat?.sessions.find((s) => s.id === change.session.id)
      const shouldReloadGroup =
        prevCat &&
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
      const deletedSet = deletedRemoteSessionsByHostRef.current.get(resolvedHostId)
      const deletedSnapshot = deletedSet ? new Set(deletedSet) : undefined
      updateHostCatalogSnapshot(resolvedHostId, (current) => {
        if (!current || current.hostId !== resolvedHostId) return current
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
      resolveMutationHostId,
      updateHostCatalogSnapshot,
    ],
  )

  const patchRemoteSession = useCallback(
    (hostId: string, session: ConversationPatch['session']): void => {
      markHostLoadDirty(hostId)
      updateHostCatalogSnapshot(hostId, (current) =>
        mergeRemoteSessionPatch(current, hostId, session),
      )
    },
    [markHostLoadDirty, updateHostCatalogSnapshot],
  )

  const removeRemoteSession = useCallback(
    (deletion: string | RemoteSessionDeletionFact, hostId?: string): void => {
      const resolvedHostId = resolveMutationHostId(hostId)
      if (!resolvedHostId) return
      markHostLoadDirty(resolvedHostId)
      recordDeletedRemoteSession(
        resolvedHostId,
        typeof deletion === 'string' ? deletion : deletion.sessionId,
      )
      updateHostCatalogSnapshot(resolvedHostId, (current) => {
        if (!current || current.hostId !== resolvedHostId) return current
        if (typeof deletion === 'string') {
          const nextSessions = current.sessions.filter((item) => item.id !== deletion)
          return nextSessions.length === current.sessions.length
            ? current
            : { ...current, sessions: nextSessions }
        }
        return mergeRemoteSessionDeletion(current, deletion)
      })
    },
    [
      markHostLoadDirty,
      recordDeletedRemoteSession,
      resolveMutationHostId,
      updateHostCatalogSnapshot,
    ],
  )

  const replaceRemoteProjects = useCallback(
    (hostId: string, projects: readonly Project[]): void => {
      markHostLoadDirty(hostId)
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [markHostLoadDirty, updateHostCatalogSnapshot],
  )

  const renameRemoteProject = useCallback(
    (hostId: string, projectId: string, name: string): void => {
      markHostLoadDirty(hostId)
      updateHostCatalogSnapshot(hostId, (current) => {
        if (!current || current.hostId !== hostId) return current
        return {
          ...current,
          projects: current.projects.map((p) => (p.id === projectId ? { ...p, name } : p)),
        }
      })
    },
    [markHostLoadDirty, updateHostCatalogSnapshot],
  )

  const setRemoteProjectCustomDefaults = useCallback(
    (hostId: string, projectId: string, customized: boolean): void => {
      markHostLoadDirty(hostId)
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [markHostLoadDirty, updateHostCatalogSnapshot],
  )

  const applyRemoteGroupMutation = useCallback(
    (hostId: string, projectId: string, mutation: SessionGroupMutation): void => {
      markHostLoadDirty(hostId)
      updateHostCatalogSnapshot(hostId, (current) => {
        if (!current || current.hostId !== hostId) return current
        return mergeRemoteGroupMutation(current, projectId, mutation)
      })
    },
    [markHostLoadDirty, updateHostCatalogSnapshot],
  )

  const revealRemoteGroup = useCallback(
    (hostId: string, projectId: string, groupId: string): void => {
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [updateHostCatalogSnapshot],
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
      const curCat = catalogStateByHostIdRef.current[hostId]?.snapshot
      if (
        curCat?.hostId === hostId &&
        curCat.groupRevisions?.[input.projectId] !== undefined &&
        page.groupRevision !== curCat.groupRevisions[input.projectId]
      ) {
        await refreshRemoteHostCatalog(hostId)
        return true
      }
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [refreshRemoteHostCatalog, updateHostCatalogSnapshot],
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
      const curCat = catalogStateByHostIdRef.current[hostId]?.snapshot
      if (
        curCat?.hostId === hostId &&
        curCat.groupRevisions?.[input.projectId] !== undefined &&
        page.revision !== curCat.groupRevisions[input.projectId]
      ) {
        await refreshRemoteHostCatalog(hostId)
        return true
      }
      updateHostCatalogSnapshot(hostId, (current) => {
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
    [refreshRemoteHostCatalog, updateHostCatalogSnapshot],
  )

  const getRemoteCatalog = useCallback(
    (hostId: string | undefined): RemoteHostCatalogSnapshot | undefined =>
      hostId ? catalogStateByHostIdRef.current[hostId]?.snapshot : undefined,
    [],
  )
  const isRemoteHostExpanded = useCallback(
    (hostId: string): boolean => expandedRemoteHostIdsRef.current.includes(hostId),
    [],
  )
  const primaryCatalogHostId = activeRemoteId ?? expandedRemoteHostIds[0]
  const primaryCatalogEntry = primaryCatalogHostId
    ? catalogStateByHostId[primaryCatalogHostId]
    : undefined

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

  // Per-host remote reconnect generation (covers both active and standby host disconnects so
  // reconnecting Remote B never invalidates Remote A, and a standby disconnect on A is caught).
  const currentHostConnStates: Record<string, RemoteHostConnectionState> = {}
  if (status) {
    for (const host of status.addedHosts) {
      if (host.connectionState) {
        currentHostConnStates[`remote:${host.hostId}`] = host.connectionState
      }
    }
    if (status.activeHost.kind === 'remote' && status.activeHost.connectionState) {
      currentHostConnStates[activeHostKey] = status.activeHost.connectionState
    }
  }
  const [prevHostConnStates, setPrevHostConnStates] = useState<
    Readonly<Record<string, RemoteHostConnectionState>>
  >({})
  const [reconnectGenerationByHost, setReconnectGenerationByHost] = useState<
    Readonly<Record<string, number>>
  >({})
  let hostStatesChanged =
    Object.keys(prevHostConnStates).length !== Object.keys(currentHostConnStates).length
  if (!hostStatesChanged) {
    for (const [hk, nextState] of Object.entries(currentHostConnStates)) {
      if (prevHostConnStates[hk] !== nextState) {
        hostStatesChanged = true
        break
      }
    }
  }
  if (hostStatesChanged) {
    setPrevHostConnStates(currentHostConnStates)
    let nextGens: Record<string, number> | undefined
    for (const [hk, nextState] of Object.entries(currentHostConnStates)) {
      const prevState = prevHostConnStates[hk]
      if (prevState !== undefined && prevState !== 'connected' && nextState === 'connected') {
        nextGens ??= { ...reconnectGenerationByHost }
        nextGens[hk] = (nextGens[hk] ?? 0) + 1
      }
    }
    for (const existingKey of Object.keys(reconnectGenerationByHost)) {
      if (!(existingKey in currentHostConnStates)) {
        nextGens ??= { ...reconnectGenerationByHost }
        delete nextGens[existingKey]
      }
    }
    if (nextGens) {
      setReconnectGenerationByHost(nextGens)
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
    reconnectGenerationByHost,
    loading,
    busy,
    loadError,
    actionError,
    expandedRemoteHostId: expandedRemoteHostIds[0],
    expandedRemoteHostIds,
    isRemoteHostExpanded,
    catalogStateByHostId,
    getRemoteCatalog,
    remoteCatalog: primaryCatalogEntry?.snapshot,
    remoteCatalogLoading: Boolean(primaryCatalogEntry?.loading),
    remoteCatalogError: primaryCatalogEntry?.error,
    remoteCatalogErrorHostId: primaryCatalogEntry?.error ? primaryCatalogHostId : undefined,
    remoteCatalogErrorIsConnection: Boolean(primaryCatalogEntry?.errorIsConnection),
    clearActionError: () => setActionError(undefined),
    retry,
    saveRelay: (input) =>
      runAction(
        window.pact.saveRemoteRelaySettings
          ? () => window.pact.saveRemoteRelaySettings!(input)
          : undefined,
      ),
    clearRelay: async () => {
      const hostIdsToEvict = new Set<string>([
        ...Object.keys(catalogStateByHostIdRef.current),
        ...(statusRef.current?.addedHosts.map((h) => h.hostId) ?? []),
      ])
      const ok = await runAction(
        window.pact.clearRemoteRelaySettings
          ? () => window.pact.clearRemoteRelaySettings!()
          : undefined,
      )
      if (!ok) return false
      cancelActiveLoad()
      for (const id of hostIdsToEvict) {
        const hostKey = `remote:${id}`
        evictHostConversationQueries(queryClient, hostKey)
        onHostHardInvalidatedRef.current?.(hostKey, 'clear_relay')
      }
      deletedRemoteSessionsByHostRef.current.clear()
      setExpandedRemoteHostIds([], true)
      setCatalogStateByHostId({})
      catalogStateByHostIdRef.current = {}
      return true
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
      const ok = await runAction(
        window.pact.disconnectRemoteHost
          ? () => window.pact.disconnectRemoteHost!({ deviceId: hostId })
          : undefined,
      )
      if (!ok) return
      cancelActiveLoad(hostId)
      const hostKey = `remote:${hostId}`
      evictHostConversationQueries(queryClient, hostKey)
      onHostHardInvalidatedRef.current?.(hostKey, 'disconnect')
      setCatalogStateByHostId((prev) => {
        if (!(hostId in prev)) return prev
        const { [hostId]: _removed, ...rest } = prev
        catalogStateByHostIdRef.current = rest
        return rest
      })
    },
    removeHost: async (hostId) => {
      const ok = await runAction(
        window.pact.removeRemoteHost
          ? () => window.pact.removeRemoteHost!({ deviceId: hostId })
          : undefined,
      )
      if (!ok) return
      cancelActiveLoad(hostId)
      const hostKey = `remote:${hostId}`
      evictHostConversationQueries(queryClient, hostKey)
      onHostHardInvalidatedRef.current?.(hostKey, 'remove')
      setExpandedRemoteHostIds((cur) => cur.filter((id) => id !== hostId))
      setCatalogStateByHostId((prev) => {
        if (!(hostId in prev)) return prev
        const { [hostId]: _removed, ...rest } = prev
        catalogStateByHostIdRef.current = rest
        return rest
      })
      deletedRemoteSessionsByHostRef.current.delete(hostId)
    },
    activateHost,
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
