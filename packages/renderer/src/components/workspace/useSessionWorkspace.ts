import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import type {
  SessionRestoreInput,
  AppError,
  CollaborationSession,
  DefaultSessionSettings,
  DefaultSessionSettingsEditorState,
  Project,
  RpcResult,
  SessionCatalogChange,
  SessionCatalogPushEvent,
  SessionCreateWorktreeInput,
  SessionSettingsEditorState,
  SessionLeadModelSaveInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SessionWorktreeArchiveDisposition,
  SessionWorktreeBindInput,
  SessionWorktreeMutationResult,
  SessionGroupPage,
  SessionGroupPageInput,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionMembership,
  SessionMembershipInput,
  SessionPage,
  SessionPageInput,
  LocateSessionNavigationInput,
  CreateSessionGroupInput,
  UpdateSessionGroupInput,
  MoveSessionGroupInput,
  DissolveSessionGroupInput,
  SetSessionGroupInput,
  SessionGroupMutation,
} from '@pact/contracts'

import { MAX_PINNED_SESSIONS_PER_PROJECT, SESSION_CATALOG_PAGE_ITEMS } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  conversationQueryKeys,
  projectCatalogQueryKeys,
  RpcError,
  sessionWorkspaceQueryKeys,
  unwrapRpcResult,
} from '../../query-client'
import { isRemoteConnectionFailure } from '../../rpc-result'
import { localizeAppError } from '../runtime-preparation/runtime-cli-format'
import {
  acceptSessionCatalogChange,
  applyGroupReceipt,
  boundNavigation,
  emptyNavigationCatalog,
  installNavigationPages,
  patchCatalogSession,
  PINNED,
  removeDeletedSession,
  scopeKey,
  UNGROUPED,
  type SessionCatalogCache,
} from './session-catalog-cache'
import { formatWorktreeEnvSkipNotice } from './worktree-ui-helpers'

const MAX_CATALOG_PROJECTS = 1_000
const INITIAL_CATALOG_BATCH_ITEMS = 20
const INITIAL_CATALOG_BATCH_MS = 100
const INITIAL_CATALOG_DEADLINE_MS = 30_000
const LOAD_MORE_DEADLINE_MS = 10_000
const MAX_LOAD_MORE_PAGES = Math.ceil(20_000 / SESSION_CATALOG_PAGE_ITEMS) + 1
const MAX_PINNED_PAGES = Math.ceil(MAX_PINNED_SESSIONS_PER_PROJECT / SESSION_CATALOG_PAGE_ITEMS) + 1
const MAX_PENDING_UNCONFIRMED_CREATES = 8

interface PendingUnconfirmedCreate {
  readonly hostKey: string
  readonly projectId: string
  readonly sessionId: string
  readonly groupId?: string | undefined
  readonly kind: 'quick' | 'explicit'
  readonly saveAsProjectDefaults?: boolean | undefined
  readonly intentSignature: string
}

type ReadPriority = 'startup' | 'visible' | 'explicit'
type QueuedRead = { run: () => void; cancel: () => void }

function navigationReader() {
  let active: { key: string; result: Promise<unknown> } | undefined
  let next: QueuedRead | undefined
  return {
    read<T>(key: string, priority: ReadPriority, read: () => Promise<T>): Promise<T | undefined> {
      // Identical keys are created by the same typed bridge operation.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      if (active?.key === key) return active.result as Promise<T>
      if (active && (priority === 'visible' || (next && priority === 'startup')))
        return Promise.resolve(undefined)
      if (active && next) next.cancel()
      return new Promise<T | undefined>((resolve, reject) => {
        const run = (): void => {
          const result = Promise.resolve().then(read)
          active = { key, result }
          void result.then(resolve, reject).finally(() => {
            active = undefined
            const queued = next
            next = undefined
            queued?.run()
          })
        }
        if (active) next = { run, cancel: () => resolve(undefined) }
        else run()
      })
    },
    waitForIdle(): Promise<void> {
      return active
        ? active.result.then(
            () => undefined,
            () => undefined,
          )
        : Promise.resolve()
    },
    cancel(): void {
      next?.cancel()
      next = undefined
    },
  }
}

const membership = async ({
  projectId,
  sessionId,
}: SessionMembershipInput): Promise<SessionMembership> =>
  unwrapRpcResult(await window.pact.getSessionMembership({ projectId, sessionId }))
const groupDetail = async (input: SessionGroupDetailInput): Promise<SessionGroupDetail> =>
  unwrapRpcResult(await window.pact.getSessionGroup(input))

type SessionPinOutcome =
  | { ok: true; session: CollaborationSession }
  | {
      ok: false
      error: {
        message: string
        messageKey?: AppError['messageKey']
        messageParams?: AppError['messageParams']
      }
    }

export interface SessionCreateOptions {
  saveAsProjectDefaults?: boolean | undefined
  confirmedFullAccess?: boolean | undefined
  targetHostKey?: string | undefined
  isCurrent?: (() => boolean) | undefined
}

export interface QuickCreatingTarget {
  readonly projectId: string
  readonly groupId?: string | undefined
  readonly hostKey: string
}

export interface PrepareCreationOptions {
  readonly preserveActionError?: boolean | undefined
  readonly isCurrent?: (() => boolean) | undefined
}

export interface QuickCreateSessionOptions {
  readonly targetHostKey?: string | undefined
  readonly isCurrent?: (() => boolean) | undefined
  readonly onPendingWrite?: (() => void) | undefined
}

export type SessionQuickCreateFailureReason =
  | 'busy'
  | 'legacy_remote_protocol'
  | 'host_switched'
  | 'conflict'
  | 'uncertain'
  | 'error'

class SwitchedHostReadbackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SwitchedHostReadbackError'
  }
}

export type SessionQuickCreateOutcome =
  | { readonly ok: true; readonly session: CollaborationSession }
  | {
      readonly ok: false
      readonly reason: SessionQuickCreateFailureReason
      readonly error?: AppError | Error | string | undefined
    }

export interface SessionWorkspaceFlow {
  savePermission(input: SessionPermissionSaveInput): Promise<boolean>
  saveSpeed(input: SessionSpeedSaveInput): Promise<boolean>
  saveLeadModel?: ((input: SessionLeadModelSaveInput) => Promise<boolean>) | undefined
  catalog: SessionCatalogCache | undefined
  loading: boolean
  creating: boolean
  writingOrganization: boolean
  checkingWrite: boolean
  savingSettings: boolean
  renamingSessionId: string | undefined
  archivingSessionId: string | undefined
  restoringSessionId: string | undefined
  pinningSessionId: string | undefined
  error: string | undefined
  settingsError?: string | undefined
  clearError?: (() => void) | undefined
  clearSettingsError?: (() => void) | undefined
  isWriteBusy?: (() => boolean) | undefined
  retry(): void
  setVisibleWindows(keys: ReadonlySet<string>): void
  retainSelected(sessionId: string | undefined): void
  loadPage(input: SessionPageInput, automatic?: boolean): Promise<boolean>
  loadGroups(input: SessionGroupPageInput, automatic?: boolean): Promise<boolean>
  browseGroups(input: SessionGroupPageInput): Promise<SessionGroupPage>
  locate(input: LocateSessionNavigationInput, current?: () => boolean): Promise<boolean>
  createGroup(
    input: Omit<CreateSessionGroupInput, 'expectedRevision'>,
  ): Promise<SessionGroupMutation | undefined>
  updateGroup(
    input: Omit<UpdateSessionGroupInput, 'expectedRevision'>,
  ): Promise<SessionGroupMutation | undefined>
  moveGroup(
    input: Omit<MoveSessionGroupInput, 'expectedRevision'>,
  ): Promise<SessionGroupMutation | undefined>
  dissolveGroup(
    input: Omit<DissolveSessionGroupInput, 'expectedRevision'>,
  ): Promise<SessionGroupMutation | undefined>
  setGroup(
    input: Omit<SetSessionGroupInput, 'expectedRevision'>,
  ): Promise<SessionGroupMutation | undefined>
  prepareCreation(
    projectId: string,
    targetHostKey?: string,
    options?: PrepareCreationOptions,
  ): Promise<DefaultSessionSettingsEditorState | undefined>
  create(
    projectId: string,
    settings: DefaultSessionSettings,
    groupId?: string,
    worktree?: SessionCreateWorktreeInput,
    onWorktreeNotice?: (message: string) => void,
    options?: SessionCreateOptions,
  ): Promise<CollaborationSession | undefined>
  createWithProjectDefaults(
    projectId: string,
    groupId?: string,
    options?: QuickCreateSessionOptions,
  ): Promise<SessionQuickCreateOutcome>
  setPinned(sessionId: string, pinned: boolean): Promise<SessionPinOutcome | undefined>
  rename(sessionId: string, title: string): Promise<boolean>
  archive(
    sessionId: string,
    operationId?: string,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
    targetHostKey?: string,
  ): Promise<boolean>
  restore(
    sessionId: string,
    targetHostKey?: string,
    onErrorCode?: (code: string, error: AppError) => boolean | void,
    searchCheckout?: SessionRestoreInput['searchCheckout'],
  ): Promise<CollaborationSession | undefined>
  bindWorktree(
    input: SessionWorktreeBindInput,
    onError?: (message: string) => void,
    onRemoteConnectionBlocked?: () => void,
  ): Promise<SessionWorktreeMutationResult | undefined>
  recreateWorktree(
    sessionId: string,
    onError?: (message: string) => void,
    onRemoteConnectionBlocked?: () => void,
  ): Promise<SessionWorktreeMutationResult | undefined>
  setSidebarHidden(
    sessionId: string,
    hidden: boolean,
    targetHostKey?: string,
  ): Promise<CollaborationSession>
  loadSettings(sessionId: string): Promise<SessionSettingsEditorState | undefined>
  saveSettings(
    sessionId: string,
    settings: DefaultSessionSettings,
    expectedRevision?: number,
    stopReadOnlyRoleIds?: string[],
  ): Promise<SessionSettingsEditorState | undefined>
}

export interface SessionWorkspaceRemoteRouting {
  readonly isRemoteActive: boolean
  readonly activeHostKey: string
  readonly getActiveHostKey?: (() => string) | undefined
  readonly onRemoteSessionChange: (session: CollaborationSession, targetHostId?: string) => void
  readonly onRemoteCatalogChange?: (
    change: SessionCatalogChange,
    targetHostId?: string,
    options?: { readonly allowInsert?: boolean | undefined },
  ) => void
  readonly onRemoteSessionDeleted: (sessionId: string, targetHostId?: string) => void
  readonly onRemoteProjectDefaultsSaved?: (hostId: string, projectId: string) => void
  readonly getRemoteGroupRevision?: (hostId: string, projectId: string) => number | undefined
  readonly onRefreshRemoteCatalog?: (hostId: string) => Promise<unknown>
}

function mergeMonotonicSettingsEditor(
  previous: SessionSettingsEditorState | undefined,
  incoming: SessionSettingsEditorState,
): SessionSettingsEditorState {
  if (!previous || previous.session.id !== incoming.session.id) return incoming
  const preservedEffectiveMode =
    incoming.effectiveDefaultPermissionMode ??
    (previous.session.projectId === incoming.session.projectId
      ? previous.effectiveDefaultPermissionMode
      : undefined)
  if (incoming.session.settingsRevision >= previous.session.settingsRevision) {
    return {
      ...incoming,
      ...(preservedEffectiveMode ? { effectiveDefaultPermissionMode: preservedEffectiveMode } : {}),
    }
  }
  return {
    ...incoming,
    session: previous.session,
    ...(previous.leadSwitchBlockReason !== undefined
      ? { leadSwitchBlockReason: previous.leadSwitchBlockReason }
      : {}),
    ...(preservedEffectiveMode ? { effectiveDefaultPermissionMode: preservedEffectiveMode } : {}),
  }
}

export function useSessionWorkspace(
  enabled: boolean,
  projects: Project[] | undefined,
  onUtilityRecovered: () => void,
  onSessionDeleted?: (event: Extract<SessionCatalogPushEvent, { kind: 'session-deleted' }>) => void,
  remoteRouting?: SessionWorkspaceRemoteRouting,
  onAgentSettingSaved?: (hostKey: string, session: CollaborationSession) => void,
  onNotice?: (message: string) => void,
): SessionWorkspaceFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const onSessionDeletedRef = useRef(onSessionDeleted)
  useLayoutEffect(() => {
    onSessionDeletedRef.current = onSessionDeleted
  }, [onSessionDeleted])
  const onAgentSettingSavedRef = useRef(onAgentSettingSaved)
  useLayoutEffect(() => {
    onAgentSettingSavedRef.current = onAgentSettingSaved
  }, [onAgentSettingSaved])
  const onNoticeRef = useRef(onNotice)
  useLayoutEffect(() => {
    onNoticeRef.current = onNotice
  }, [onNotice])
  const notifyError = (error: AppError | Error | string | undefined, fallback: string): void => {
    const message = localizeAppError(error ?? fallback, tKey, t) ?? fallback
    onNoticeRef.current?.(message)
  }
  const remoteRoutingRef = useRef(remoteRouting)
  useLayoutEffect(() => {
    remoteRoutingRef.current = remoteRouting
  }, [remoteRouting])
  const currentHostKey = (): string =>
    remoteRoutingRef.current?.getActiveHostKey?.() ??
    remoteRoutingRef.current?.activeHostKey ??
    'local'
  const applyCatalogChange = (
    change: SessionCatalogChange,
    originHostKey?: string,
    options?: { readonly allowInsert?: boolean | undefined },
  ): void => {
    const targetHostKey = originHostKey ?? currentHostKey()
    if (targetHostKey.startsWith('remote:')) {
      const targetHostId = targetHostKey.slice('remote:'.length)
      if (remoteRoutingRef.current?.onRemoteCatalogChange) {
        remoteRoutingRef.current.onRemoteCatalogChange(change, targetHostId, options)
      } else {
        remoteRoutingRef.current?.onRemoteSessionChange(change.session, targetHostId)
      }
      return
    }
    acceptSessionCatalogChange(queryClient, change)
  }
  const [creating, setCreating] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)
  const settingsMutationPending = useRef(false)
  const [renamingSessionId, setRenamingSessionId] = useState<string | undefined>()
  const [archivingSessionId, setArchivingSessionId] = useState<string | undefined>()
  const [restoringSessionId, setRestoringSessionId] = useState<string | undefined>()
  const [pinningSessionId, setPinningSessionId] = useState<string | undefined>()
  const [actionError, setActionError] = useState<AppError | Error | string | undefined>()
  const [rawSettingsError, setRawSettingsError] = useState<AppError | Error | string | undefined>()
  const settingsErrorEpochRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      activeReadbackCancelRef.current?.()
    }
  }, [])
  const pendingRefreshProjectsRef = useRef<Set<string>>(new Set())
  const drainingRefreshRef = useRef(false)
  const [writingOrganization, setWritingOrganization] = useState(false)
  const [checkingWrite, setCheckingWrite] = useState(false)
  const [reader] = useState(navigationReader)
  const visible = useRef<ReadonlySet<string>>(new Set())
  const writePending = useRef(false)
  const checkWrite = useRef<(() => void) | undefined>(undefined)
  const readbackSeqRef = useRef(0)
  const activeReadbackIdRef = useRef<number | undefined>(undefined)
  const activeReadbackHostKeyRef = useRef<string | undefined>(undefined)
  const activeReadbackCancelRef = useRef<(() => void) | undefined>(undefined)
  const pendingUnconfirmedCreatesRef = useRef<Map<string, PendingUnconfirmedCreate>>(new Map())
  const observedActiveHostKey = remoteRouting?.activeHostKey ?? 'local'
  useEffect(() => {
    if (
      activeReadbackHostKeyRef.current !== undefined &&
      activeReadbackHostKeyRef.current !== observedActiveHostKey
    ) {
      activeReadbackCancelRef.current?.()
    }
  }, [observedActiveHostKey])
  const recordUnconfirmedCreate = (entry: PendingUnconfirmedCreate): void => {
    const key = `${entry.hostKey}\0${entry.projectId}`
    pendingUnconfirmedCreatesRef.current.set(key, entry)
  }
  const syncSavedProjectDefaults = (projectId: string, originHostKey: string): void => {
    if (originHostKey.startsWith('remote:')) {
      remoteRoutingRef.current?.onRemoteProjectDefaultsSaved?.(
        originHostKey.slice('remote:'.length),
        projectId,
      )
    } else {
      void queryClient.invalidateQueries({ queryKey: projectCatalogQueryKeys.catalog })
      void queryClient.invalidateQueries({
        queryKey: sessionWorkspaceQueryKeys.creation(projectId),
      })
    }
  }
  const projectSignatureRef = useRef<string | undefined>(undefined)
  const projectSignature = projects?.map((project) => project.id).join(':')
  const activeProjects = useRef(new Set<string>())
  useLayoutEffect(() => {
    activeProjects.current = new Set(projects?.map((project) => project.id))
  }, [projects])
  const getCache = () =>
    queryClient.getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
  const publish = (
    cache: SessionCatalogCache & { navigation: NonNullable<SessionCatalogCache['navigation']> },
    projectId?: string,
  ): SessionCatalogCache => {
    const next = boundNavigation(cache, visible.current, projectId)
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, next)
    return next
  }
  const catalogQuery = useQuery({
    queryKey: sessionWorkspaceQueryKeys.catalog,
    queryFn: async ({ signal }) => {
      if ((projects?.length ?? 0) > MAX_CATALOG_PROJECTS)
        throw new Error('Too many Projects to load.')
      const start = performance.now()
      const cached = getCache()
      const cache = cached?.navigation ? cached : emptyNavigationCatalog()
      const projectIds = new Set(projects?.map((project) => project.id))
      const known = Object.fromEntries(
        Object.entries(cache.navigation!.projects).filter(([id]) => projectIds.has(id)),
      )
      let snapshot = publish({
        ...cache,
        navigation: { ...cache.navigation!, projects: known },
      })
      const pending: { page: SessionPage; direction?: 'newer' | 'older' | undefined }[] = []
      let publishedAt = start
      const flush = (): void => {
        if (!pending.length) return
        snapshot = publish(installNavigationPages(getCache(), pending.splice(0)))
        publishedAt = performance.now()
      }
      const startupReadPage = async (
        input: SessionPageInput,
      ): Promise<RpcResult<SessionPage> | undefined> => {
        let result: RpcResult<SessionPage> | undefined
        while (!signal.aborted && !result) {
          if (performance.now() - start >= INITIAL_CATALOG_DEADLINE_MS) {
            throw new Error('Session navigation loading timed out. Retry to continue.')
          }
          // The physical slot is shared with explicit requests during startup.
          // oxlint-disable-next-line eslint/no-await-in-loop
          result = await reader.read(JSON.stringify(input), 'startup', () =>
            window.pact.getSessionPage(input),
          )
          if (!result && !signal.aborted) {
            // One queued explicit read may briefly own admission.
            // oxlint-disable-next-line eslint/no-await-in-loop
            await new Promise<void>((resolve) => window.setTimeout(resolve, 16))
          }
        }
        if (signal.aborted || !result) return undefined
        if (performance.now() - start >= INITIAL_CATALOG_DEADLINE_MS)
          throw new Error('Session navigation loading timed out. Retry to continue.')
        return result
      }
      try {
        for (const project of projects ?? []) {
          if (signal.aborted) break
          if (known[project.id]?.windows.ungrouped) continue
          // oxlint-disable-next-line eslint/no-await-in-loop
          const result = await startupReadPage({ projectId: project.id, scope: UNGROUPED })
          if (!result) break
          const ungroupedPage = unwrapRpcResult(result)
          pending.push({ page: ungroupedPage })
          if (ungroupedPage.hasPinned && !known[project.id]?.windows.pinned) {
            let cursor: SessionPageInput['cursor']
            let pinnedRevision: number | undefined
            for (let pageIdx = 0; pageIdx < MAX_PINNED_PAGES; pageIdx++) {
              if (signal.aborted) break
              // oxlint-disable-next-line eslint/no-await-in-loop
              const pinnedResult = await startupReadPage({
                projectId: project.id,
                scope: PINNED,
                ...(cursor ? { cursor } : {}),
              })
              if (!pinnedResult) break
              const pinnedPage = unwrapRpcResult(pinnedResult)
              if (pinnedRevision !== undefined && pinnedPage.revision !== pinnedRevision) break
              pinnedRevision = pinnedPage.revision
              pending.push({ page: pinnedPage, direction: pageIdx > 0 ? 'older' : undefined })
              if (!pinnedPage.nextCursor) break
              cursor = pinnedPage.nextCursor
            }
          }
          if (
            pending.length >= INITIAL_CATALOG_BATCH_ITEMS ||
            performance.now() - publishedAt >= INITIAL_CATALOG_BATCH_MS
          )
            flush()
        }
      } finally {
        if (!signal.aborted) flush()
      }
      return getCache() ?? snapshot
    },
    enabled: enabled && projects !== undefined,
    retry: 0,
    staleTime: Number.POSITIVE_INFINITY,
  })

  useEffect(() => {
    if (!enabled || !projects || projectSignature === undefined) return
    const previous = projectSignatureRef.current
    projectSignatureRef.current = projectSignature
    if (previous !== undefined && previous !== projectSignature) void catalogQuery.refetch()
  }, [catalogQuery, enabled, projectSignature, projects])

  useEffect(() => () => reader.cancel(), [reader])

  const readPage = async <T>(
    input: { projectId: string },
    priority: ReadPriority,
    key: string,
    read: () => Promise<RpcResult<T>>,
  ): Promise<T | undefined> => {
    if (!activeProjects.current.has(input.projectId)) return undefined
    const value = await reader.read(key, priority, read)
    if (!value || !activeProjects.current.has(input.projectId)) return undefined
    return unwrapRpcResult(value)
  }

  const loadPage = async (input: SessionPageInput, automatic = false): Promise<boolean> => {
    let request = input
    const deadline = performance.now() + LOAD_MORE_DEADLINE_MS
    const priorIds =
      !automatic && input.cursor?.direction === 'older'
        ? new Set(
            getCache()?.navigation?.projects[input.projectId]?.windows[scopeKey(input.scope)]
              ?.ids ?? [],
          )
        : undefined
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop
        const page = await readPage(
          request,
          automatic ? 'visible' : 'explicit',
          JSON.stringify(request),
          () => window.pact.getSessionPage(request),
        )
        if (!page) return false
        if (performance.now() >= deadline) throw new Error('Loading Sessions timed out.')
        const pages: { page: SessionPage; direction?: 'newer' | 'older' | undefined }[] = [
          { page, direction: request.cursor?.direction },
        ]
        if (priorIds && priorIds.size > 0 && !request.cursor) {
          const seen = new Set(priorIds)
          let unseen = 0
          for (const session of page.sessions) {
            if (!seen.has(session.id)) {
              seen.add(session.id)
              unseen++
            }
          }
          let cursor = page.nextCursor
          for (
            let pageIndex = 0;
            unseen < SESSION_CATALOG_PAGE_ITEMS && cursor && pageIndex < MAX_LOAD_MORE_PAGES;
            pageIndex++
          ) {
            if (performance.now() >= deadline) throw new Error('Loading Sessions timed out.')
            const nextRequest: SessionPageInput = {
              projectId: input.projectId,
              scope: input.scope,
              cursor,
            }
            // oxlint-disable-next-line eslint/no-await-in-loop
            const older = await readPage(nextRequest, 'explicit', JSON.stringify(nextRequest), () =>
              window.pact.getSessionPage(nextRequest),
            )
            if (!older) return false
            if (performance.now() >= deadline) throw new Error('Loading Sessions timed out.')
            if (older.revision !== page.revision || older.groupRevision !== page.groupRevision)
              throw new RpcError({
                code: 'CONFLICT',
                message: 'Session catalog changed while loading.',
              })
            pages.push({ page: older, direction: 'older' })
            for (const session of older.sessions) {
              if (!seen.has(session.id)) {
                seen.add(session.id)
                unseen++
              }
            }
            cursor = older.nextCursor
            if (
              unseen < SESSION_CATALOG_PAGE_ITEMS &&
              cursor &&
              pageIndex === MAX_LOAD_MORE_PAGES - 1
            )
              throw new Error('Too many Session pages were needed to load more.')
          }
        }
        const current = getCache()
        const existing = current?.navigation?.projects[input.projectId]
        if (existing && existing.revision > page.groupRevision)
          throw new RpcError({ code: 'CONFLICT', message: 'Session groups changed while loading.' })
        publish(installNavigationPages(current, pages), input.projectId)
        return true
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== 'CONFLICT' || attempt === 2) throw error
        request = { projectId: input.projectId, scope: input.scope }
      }
    }
    return false
  }

  const loadGroups = async (input: SessionGroupPageInput, automatic = false): Promise<boolean> => {
    let request = input
    const deadline = performance.now() + LOAD_MORE_DEADLINE_MS
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop
        const groups = await readPage(
          request,
          automatic ? 'visible' : 'explicit',
          JSON.stringify({ groups: request }),
          () => window.pact.getSessionGroups(request),
        )
        if (!groups) return false
        if (performance.now() >= deadline) throw new Error('Loading groups timed out.')
        const current = getCache()
        const project = current?.navigation?.projects[input.projectId]
        if (project && project.revision > groups.revision)
          throw new RpcError({ code: 'CONFLICT', message: 'Session groups changed while loading.' })
        publish(installNavigationPages(current, [], groups), input.projectId)
        return true
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== 'CONFLICT' || attempt === 2) throw error
        request = { projectId: input.projectId }
      }
    }
    return false
  }

  const loadAllPinned = async (projectId: string, deadline?: number): Promise<boolean> => {
    const pages: { page: SessionPage; direction?: 'newer' | 'older' | undefined }[] = []
    let cursor: SessionPageInput['cursor']
    let revision: number | undefined
    for (let pageIdx = 0; pageIdx < MAX_PINNED_PAGES; pageIdx++) {
      if (deadline !== undefined && performance.now() >= deadline) return false
      const request: SessionPageInput = {
        projectId,
        scope: PINNED,
        ...(cursor ? { cursor } : {}),
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      const page = await readPage(request, 'explicit', JSON.stringify(request), () =>
        window.pact.getSessionPage(request),
      )
      if (!page) return false
      if (revision !== undefined && page.revision !== revision) return false
      revision = page.revision
      pages.push({ page, direction: pageIdx > 0 ? 'older' : undefined })
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    if (pages.length === 0) return false
    publish(installNavigationPages(getCache(), pages), projectId)
    return true
  }

  const locate = async (
    input: LocateSessionNavigationInput,
    current = () => true,
  ): Promise<boolean> => {
    const initialCache = getCache()
    const cachedSession = initialCache?.sessions.find(
      (item) =>
        item.id === input.sessionId &&
        item.projectId === input.projectId &&
        item.status !== 'archived' &&
        !item.sidebarHidden,
    )
    if (cachedSession && initialCache?.navigation) {
      const cachedProject = initialCache.navigation.projects[input.projectId]
      const cachedIsPinned = Boolean(cachedSession.pinnedAt)
      const cachedScope = cachedIsPinned
        ? PINNED
        : cachedSession.groupId
          ? ({ kind: 'group', groupId: cachedSession.groupId } as const)
          : UNGROUPED
      const cachedWindow = cachedProject?.windows[scopeKey(cachedScope)]
      const groupReady =
        cachedIsPinned ||
        !cachedSession.groupId ||
        Boolean(
          cachedProject?.groups &&
          cachedProject.groups.revision >= cachedProject.revision &&
          cachedProject.groups.groups.some((group) => group.id === cachedSession.groupId),
        )
      if (
        cachedWindow &&
        !cachedWindow.refresh &&
        groupReady &&
        cachedWindow.ids.includes(input.sessionId)
      ) {
        return current()
      }
    }
    const deadline = performance.now() + LOAD_MORE_DEADLINE_MS
    for (let attempt = 0; attempt <= 2; attempt++) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const located = await readPage(input, 'explicit', JSON.stringify({ locate: input }), () =>
        window.pact.locateSessionNavigation(input),
      )
      if (!current()) return false
      if (
        !located ||
        !located.membership.exists ||
        located.membership.archived ||
        !located.sessions.some((session) => session.id === input.sessionId)
      )
        throw new Error('The Session could not be located.')
      if (performance.now() >= deadline) throw new Error('Locating the Session timed out.')
      const cache = getCache()
      const project = cache?.navigation?.projects[input.projectId]
      const { groupId, revision, pinnedAt } = located.membership
      const isPinned = Boolean(pinnedAt)
      const scope = isPinned ? PINNED : groupId ? ({ kind: 'group', groupId } as const) : UNGROUPED
      if (
        (project && project.revision > revision) ||
        (project?.windows[scopeKey(scope)]?.revision ?? -1) > located.catalogRevision
      )
        continue
      if (isPinned && (located.previousCursor || located.nextCursor)) {
        // Pinned sessions are capped at MAX_PINNED_SESSIONS_PER_PROJECT (12); load the full pinned
        // list instead of replacing it with a truncated 3-row window that hides newer pinned rows.
        // oxlint-disable-next-line eslint/no-await-in-loop
        const loadedAll = await loadAllPinned(input.projectId, deadline)
        if (!current()) return false
        if (
          loadedAll &&
          getCache()?.navigation?.projects[input.projectId]?.windows.pinned?.ids.includes(
            input.sessionId,
          )
        ) {
          return true
        }
      }
      publish(
        installNavigationPages(
          cache,
          [
            {
              page: {
                kind: 'page',
                projectId: input.projectId,
                scope,
                groupRevision: revision,
                revision: located.catalogRevision,
                sessions: located.sessions,
                hasGroups: located.hasGroups,
                ...(located.hasPinned !== undefined ? { hasPinned: located.hasPinned } : {}),
                nextCursor: located.nextCursor,
                previousCursor: located.previousCursor,
              },
            },
          ],
          !isPinned && groupId
            ? {
                kind: 'groups',
                projectId: input.projectId,
                revision,
                groups: located.groups,
                nextCursor: located.nextGroupCursor,
                previousCursor: located.previousGroupCursor,
              }
            : undefined,
        ),
        input.projectId,
      )
      return true
    }
    throw new Error('The Session changed while locating it. Try again.')
  }

  const retainSelected = (sessionId: string | undefined): void => {
    const cache = getCache()
    if (!cache || cache.navigation?.selectedId === sessionId) return
    const navigation = cache.navigation ?? emptyNavigationCatalog().navigation
    queryClient.setQueryData(sessionWorkspaceQueryKeys.catalog, {
      ...cache,
      navigation: { ...navigation, selectedId: sessionId },
    })
  }

  const waitForReadback = <T>(
    readback: () => Promise<T | undefined>,
    originHostKey?: string,
    options?: {
      readonly onPendingError?: ((message: string) => void) | undefined
      readonly onPending?: (() => void) | undefined
      readonly bounded?: { readonly maxAttempts: number; readonly retryDelayMs: number } | undefined
    },
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const startedHostKey = originHostKey ?? currentHostKey()
      const startedRemote = startedHostKey.startsWith('remote:')
      const enforceHostOwnership = startedRemote || originHostKey !== undefined
      const readbackId = ++readbackSeqRef.current
      let settled = false
      let checking = false
      let recoverRuntime = false
      let attempts = 0
      let retryTimer: number | undefined
      const clearRetryTimer = (): void => {
        if (retryTimer !== undefined) {
          window.clearTimeout(retryTimer)
          retryTimer = undefined
        }
      }
      const clearOwnerRefs = (): void => {
        clearRetryTimer()
        if (activeReadbackIdRef.current !== readbackId) return
        activeReadbackIdRef.current = undefined
        activeReadbackHostKeyRef.current = undefined
        activeReadbackCancelRef.current = undefined
        checkWrite.current = undefined
      }
      const isOwner = (): boolean =>
        !settled &&
        mountedRef.current &&
        activeReadbackIdRef.current === readbackId &&
        (!enforceHostOwnership || currentHostKey() === startedHostKey)
      const cancelForHostSwitch = (): void => {
        if (settled) return
        settled = true
        if (activeReadbackIdRef.current === readbackId) {
          clearOwnerRefs()
          setCheckingWrite(false)
          if (!options?.onPendingError) setActionError(undefined)
        } else {
          clearRetryTimer()
        }
        reject(new SwitchedHostReadbackError(t('remote_control.error.switched_host')))
      }
      const reportPendingError = (message: string): void => {
        if (options?.onPendingError) options.onPendingError(message)
        else setActionError(message)
      }
      const settleBoundedFailure = (error: unknown, fallbackMessage: string): void => {
        settled = true
        clearOwnerRefs()
        setCheckingWrite(false)
        reject(error instanceof Error ? error : new Error(fallbackMessage))
      }
      const check = (): void => {
        if (settled || checking) return
        clearRetryTimer()
        // A write's readback MUST NEVER query a different host or trigger local recovery for a remote write.
        if (!isOwner()) {
          cancelForHostSwitch()
          return
        }
        checking = true
        attempts += 1
        const inspect = async (): Promise<T | undefined> => {
          if (recoverRuntime && !startedRemote) {
            unwrapRpcResult(await window.pact.recoverSessionOrganization())
            if (!isOwner()) return undefined
            onUtilityRecovered()
          }
          recoverRuntime = false
          if (!isOwner()) return undefined
          return readback()
        }
        void inspect()
          .then(
            (value) => {
              if (!isOwner()) {
                cancelForHostSwitch()
                return undefined
              }
              if (value === undefined) {
                const pendingMessage =
                  'The save result is pending. Check the saved state before another change.'
                if (options?.bounded) {
                  if (attempts < options.bounded.maxAttempts) {
                    retryTimer = window.setTimeout(check, options.bounded.retryDelayMs)
                  } else {
                    settleBoundedFailure(undefined, pendingMessage)
                  }
                  return undefined
                }
                setCheckingWrite(true)
                reportPendingError(pendingMessage)
                options?.onPending?.()
              } else {
                settled = true
                clearOwnerRefs()
                setCheckingWrite(false)
                if (!options?.onPendingError) setActionError(undefined)
                resolve(value)
              }
              return undefined
            },
            (failure: unknown) => {
              if (!isOwner()) {
                cancelForHostSwitch()
                return
              }
              recoverRuntime =
                !startedRemote &&
                failure instanceof RpcError &&
                failure.code === 'RUNTIME_UNAVAILABLE'
              const message = recoverRuntime
                ? 'Pact’s local runtime stopped. Check saved state to recover it and inspect the write.'
                : 'The save could not be confirmed. Check the saved state before another change.'
              if (options?.bounded) {
                if (attempts < options.bounded.maxAttempts) {
                  retryTimer = window.setTimeout(check, options.bounded.retryDelayMs)
                } else {
                  settleBoundedFailure(failure, message)
                }
                return
              }
              setCheckingWrite(true)
              reportPendingError(message)
              options?.onPending?.()
            },
          )
          .finally(() => {
            checking = false
          })
      }
      activeReadbackIdRef.current = readbackId
      activeReadbackHostKeyRef.current = enforceHostOwnership ? startedHostKey : undefined
      activeReadbackCancelRef.current = cancelForHostSwitch
      checkWrite.current = check
      check()
    })

  const prepareCreation = async (
    projectId: string,
    targetHostKey?: string,
    options?: PrepareCreationOptions,
  ): Promise<DefaultSessionSettingsEditorState | undefined> => {
    if (!options?.preserveActionError) {
      setActionError(undefined)
    }
    const isRemote = Boolean(targetHostKey?.startsWith('remote:'))
    try {
      const prepared = unwrapRpcResult(
        targetHostKey !== undefined
          ? await window.pact.prepareSessionCreation(projectId, undefined, targetHostKey)
          : await window.pact.prepareSessionCreation(projectId),
      )
      if (!isRemote) {
        queryClient.setQueryData(sessionWorkspaceQueryKeys.creation(projectId), prepared)
      }
      return prepared
    } catch (error) {
      if (options?.isCurrent && !options.isCurrent()) {
        return undefined
      }
      const nextError = error instanceof Error ? error : 'Session settings could not be loaded.'
      if (options?.preserveActionError) {
        setActionError((current) => current ?? nextError)
      } else {
        setActionError(nextError)
      }
      return undefined
    }
  }

  const runCreateSession = async (
    mode:
      | { readonly kind: 'quick'; readonly options?: QuickCreateSessionOptions | undefined }
      | {
          readonly kind: 'explicit'
          readonly settings: DefaultSessionSettings
          readonly worktree?: SessionCreateWorktreeInput | undefined
          readonly onWorktreeNotice?: ((message: string) => void) | undefined
          readonly options?: SessionCreateOptions | undefined
        },
    projectId: string,
    groupId?: string,
  ): Promise<SessionQuickCreateOutcome> => {
    if (writePending.current) return { ok: false, reason: 'busy' }
    writePending.current = true
    setCreating(true)
    setActionError(undefined)
    const originHostKey =
      (mode.kind === 'quick' ? mode.options?.targetHostKey : mode.options?.targetHostKey) ?? 'local'
    const isRemoteTarget = originHostKey.startsWith('remote:')
    const remoteHostId = isRemoteTarget ? originHostKey.slice('remote:'.length) : undefined
    const isCurrent = mode.kind === 'quick' ? mode.options?.isCurrent : mode.options?.isCurrent
    const saveAsProjectDefaults =
      mode.kind === 'explicit' ? Boolean(mode.options?.saveAsProjectDefaults) : false
    const currentIntentSignature =
      mode.kind === 'quick'
        ? `quick:${groupId ?? ''}`
        : `explicit:${groupId ?? ''}:${JSON.stringify(mode.settings)}:${JSON.stringify(mode.worktree ?? null)}:${Boolean(mode.options?.confirmedFullAccess)}:${saveAsProjectDefaults}`
    const unconfirmedKey = `${originHostKey}\0${projectId}`
    let failureReason: SessionQuickCreateFailureReason = 'error'
    try {
      const priorUnconfirmed = pendingUnconfirmedCreatesRef.current.get(unconfirmedKey)
      if (priorUnconfirmed) {
        failureReason = 'uncertain'
        const verified = await waitForReadback(
          async () => {
            const value = unwrapRpcResult(
              await window.pact.getSessionCreationState({
                projectId,
                sessionId: priorUnconfirmed.sessionId,
                ...(isRemoteTarget ? { targetHostKey: originHostKey } : {}),
              }),
            )
            return value.state === 'pending' ? undefined : value
          },
          originHostKey,
          mode.kind === 'quick' ? { onPending: mode.options?.onPendingWrite } : undefined,
        )
        pendingUnconfirmedCreatesRef.current.delete(unconfirmedKey)
        if (verified.state === 'present') {
          if (
            verified.session.id !== priorUnconfirmed.sessionId ||
            verified.session.projectId !== projectId
          ) {
            throw new Error('The saved Session does not match the requested identity.')
          }
          const recoveredChange: SessionCatalogChange = {
            kind: 'change',
            revision: verified.catalogRevision,
            groupRevision: verified.revision,
            session: verified.session,
          }
          applyCatalogChange(recoveredChange, originHostKey, { allowInsert: true })
          if (priorUnconfirmed.saveAsProjectDefaults) {
            syncSavedProjectDefaults(projectId, originHostKey)
          }
          if (priorUnconfirmed.intentSignature === currentIntentSignature) {
            return { ok: true, session: recoveredChange.session }
          }
          throw new RpcError({
            code: 'CONFLICT',
            message:
              'A previous unconfirmed Session was recovered and added to the sidebar. Review it or try creating again.',
            messageKey: 'session_create.error.previous_create_recovered',
          })
        }
        if (originHostKey !== currentHostKey()) {
          return { ok: false, reason: 'host_switched' }
        }
        if (isCurrent && !isCurrent()) {
          return { ok: false, reason: 'uncertain' }
        }
        failureReason = 'error'
      }
      if (
        !pendingUnconfirmedCreatesRef.current.has(unconfirmedKey) &&
        pendingUnconfirmedCreatesRef.current.size >= MAX_PENDING_UNCONFIRMED_CREATES
      ) {
        failureReason = 'uncertain'
        throw new RpcError({
          code: 'CONFLICT',
          message:
            'Too many unconfirmed Session creations are pending verification. Check an existing project before creating another Session.',
          messageKey: 'session_create.error.unconfirmed_capacity_reached',
        })
      }
      const sessionId = crypto.randomUUID()
      let expectedGroupRevision: number | undefined
      if (groupId) {
        if (isRemoteTarget && remoteHostId) {
          expectedGroupRevision = remoteRoutingRef.current?.getRemoteGroupRevision?.(
            remoteHostId,
            projectId,
          )
          if (expectedGroupRevision === undefined) {
            const page = await window.pact.getSessionGroups({
              projectId,
              targetHostKey: originHostKey,
            })
            if (originHostKey !== currentHostKey()) {
              return { ok: false, reason: 'host_switched' }
            }
            if (isCurrent && !isCurrent()) {
              return { ok: false, reason: 'uncertain' }
            }
            if (page.ok) expectedGroupRevision = page.value.revision
          }
        } else {
          expectedGroupRevision = getCache()?.navigation?.projects[projectId]?.revision
        }
        if (expectedGroupRevision === undefined) {
          throw new Error('Load the group before creating a Session.')
        }
      }
      const result = await window.pact.createSession(
        mode.kind === 'quick'
          ? {
              projectId,
              sessionId,
              useProjectDefaults: true,
              groupId,
              expectedGroupRevision,
              ...(isRemoteTarget ? { targetHostKey: originHostKey } : {}),
            }
          : {
              projectId,
              sessionId,
              settings: mode.settings,
              groupId,
              expectedGroupRevision,
              ...(isRemoteTarget ? { targetHostKey: originHostKey } : {}),
              ...(mode.options?.confirmedFullAccess ? { confirmedFullAccess: true } : {}),
              ...(mode.options?.saveAsProjectDefaults ? { saveAsProjectDefaults: true } : {}),
              ...(mode.worktree ? { worktree: mode.worktree } : {}),
            },
      )
      let change: SessionCatalogChange
      if (result.ok) change = result.value
      else {
        if (result.error.code === 'UNCERTAIN' || result.error.code === 'CONFLICT') {
          recordUnconfirmedCreate({
            hostKey: originHostKey,
            projectId,
            sessionId,
            groupId,
            kind: mode.kind,
            ...(saveAsProjectDefaults ? { saveAsProjectDefaults: true } : {}),
            intentSignature: currentIntentSignature,
          })
        }
        if (originHostKey !== currentHostKey()) {
          return { ok: false, reason: 'host_switched' }
        }
        if (
          mode.kind === 'quick' &&
          isRemoteTarget &&
          result.error.code === 'VALIDATION' &&
          result.error.message === 'Invalid create session input.'
        ) {
          return { ok: false, reason: 'legacy_remote_protocol', error: result.error }
        }
        if (result.error.code !== 'UNCERTAIN' && result.error.code !== 'CONFLICT') {
          failureReason = 'error'
          throw new RpcError(result.error)
        }
        failureReason = result.error.code === 'UNCERTAIN' ? 'uncertain' : 'conflict'
        const state = await waitForReadback(
          async () => {
            const value = unwrapRpcResult(
              await window.pact.getSessionCreationState({
                projectId,
                sessionId,
                ...(isRemoteTarget ? { targetHostKey: originHostKey } : {}),
              }),
            )
            return value.state === 'pending' ? undefined : value
          },
          originHostKey,
          mode.kind === 'quick' ? { onPending: mode.options?.onPendingWrite } : undefined,
        )
        pendingUnconfirmedCreatesRef.current.delete(unconfirmedKey)
        if (state.state !== 'present') {
          if (groupId && result.error.code === 'CONFLICT' && originHostKey === currentHostKey()) {
            if (isRemoteTarget && remoteHostId) {
              await remoteRoutingRef.current
                ?.onRefreshRemoteCatalog?.(remoteHostId)
                .catch(() => undefined)
            } else {
              await loadGroups({ projectId, aroundGroupId: groupId }).catch(() => false)
            }
          }
          throw new RpcError(result.error)
        }
        if (state.session.id !== sessionId || state.session.projectId !== projectId)
          throw new Error('The saved Session does not match the requested identity.')
        change = {
          kind: 'change',
          revision: state.catalogRevision,
          groupRevision: state.revision,
          session: state.session,
        }
      }
      applyCatalogChange(change, originHostKey, { allowInsert: true })
      if (saveAsProjectDefaults) {
        syncSavedProjectDefaults(projectId, originHostKey)
      }
      if (
        mode.kind === 'explicit' &&
        originHostKey === currentHostKey() &&
        change.session.worktree &&
        mode.worktree?.mode === 'new' &&
        mode.onWorktreeNotice
      ) {
        const notice = formatWorktreeEnvSkipNotice(change.skippedEnvSymlinks)
        if (notice) mode.onWorktreeNotice(notice)
      }
      return { ok: true, session: change.session }
    } catch (error) {
      if (error instanceof SwitchedHostReadbackError) {
        return { ok: false, reason: 'host_switched', error }
      }
      const normalizedError = error instanceof Error ? error : 'Session could not be created.'
      if (originHostKey !== currentHostKey()) {
        return { ok: false, reason: 'host_switched', error: normalizedError }
      }
      if (!isCurrent || isCurrent()) {
        setActionError(normalizedError)
      }
      return {
        ok: false,
        reason: failureReason,
        error: normalizedError,
      }
    } finally {
      writePending.current = false
      setCreating(false)
      refreshAllMarkedProjects()
    }
  }

  const create = async (
    projectId: string,
    settings: DefaultSessionSettings,
    groupId?: string,
    worktree?: SessionCreateWorktreeInput,
    onWorktreeNotice?: (message: string) => void,
    options?: SessionCreateOptions,
  ): Promise<CollaborationSession | undefined> => {
    const outcome = await runCreateSession(
      { kind: 'explicit', settings, worktree, onWorktreeNotice, options },
      projectId,
      groupId,
    )
    return outcome.ok ? outcome.session : undefined
  }

  const createWithProjectDefaults = (
    projectId: string,
    groupId?: string,
    options?: QuickCreateSessionOptions,
  ): Promise<SessionQuickCreateOutcome> =>
    runCreateSession({ kind: 'quick', options }, projectId, groupId)

  const writeGroup = async (
    projectId: string,
    send: (revision: number) => Promise<RpcResult<SessionGroupMutation>>,
    reconcile: (revision: number) => Promise<SessionGroupMutation | null | undefined>,
    reloadGroups = false,
  ): Promise<SessionGroupMutation | undefined> => {
    if (writePending.current) return undefined
    writePending.current = true
    setWritingOrganization(true)
    try {
      let revision = getCache()?.navigation?.projects[projectId]?.revision
      if (revision === undefined) {
        await loadPage({ projectId, scope: UNGROUPED })
        revision = getCache()?.navigation?.projects[projectId]?.revision
      }
      if (revision === undefined) throw new Error('The Project’s organization is still loading.')
      const result = await send(revision)
      let change: SessionGroupMutation
      if (result.ok) change = result.value
      else if (result.error.code === 'UNCERTAIN') {
        let settled: SessionGroupMutation | null
        try {
          settled = await waitForReadback(() => reconcile(revision), undefined, {
            onPendingError: (message) => notifyError(message, message),
            bounded: { maxAttempts: 3, retryDelayMs: 150 },
          })
        } catch (readbackError) {
          await loadGroups({ projectId }).catch(() => false)
          throw readbackError
        }
        if (!settled) {
          await loadGroups({ projectId })
          throw new RpcError(result.error)
        }
        change = settled
      } else {
        if (result.error.code === 'CONFLICT') await loadGroups({ projectId })
        throw new RpcError(result.error)
      }
      const cache = getCache()
      if (cache?.navigation && activeProjects.current.has(projectId)) {
        const next = applyGroupReceipt(
          { ...cache, navigation: cache.navigation },
          projectId,
          change,
          reloadGroups,
        )
        publish(next, projectId)
      }
      return change
    } catch (error) {
      notifyError(
        error instanceof Error ? error : undefined,
        'The organization change could not be saved.',
      )
      return undefined
    } finally {
      writePending.current = false
      setWritingOrganization(false)
      refreshAllMarkedProjects()
    }
  }

  const createGroup = (input: Omit<CreateSessionGroupInput, 'expectedRevision'>) =>
    writeGroup(
      input.projectId,
      (expectedRevision) => window.pact.createSessionGroup({ ...input, expectedRevision }),
      async () => {
        const detail = await groupDetail({ projectId: input.projectId, groupId: input.groupId })
        if (!detail.exists) return null
        const existing = input.sessionId
          ? getCache()?.sessions.find((session) => session.id === input.sessionId)
          : undefined
        const state = input.sessionId
          ? await membership({ projectId: input.projectId, sessionId: input.sessionId })
          : undefined
        if (state && (!state.exists || state.groupId !== input.groupId)) return null
        return {
          kind: 'group-change',
          revision: detail.revision,
          group: detail.group,
          ...(existing
            ? {
                session: { ...existing, groupId: input.groupId },
                sourceScope: UNGROUPED,
                targetScope: { kind: 'group', groupId: input.groupId } as const,
              }
            : {}),
        }
      },
      true,
    )

  const updateGroup = (input: Omit<UpdateSessionGroupInput, 'expectedRevision'>) =>
    writeGroup(
      input.projectId,
      (expectedRevision) => window.pact.updateSessionGroup({ ...input, expectedRevision }),
      async () => {
        const detail = await groupDetail({ projectId: input.projectId, groupId: input.groupId })
        if (
          !detail.exists ||
          (input.name !== undefined && detail.group.name !== input.name) ||
          (input.color !== undefined && detail.group.color !== input.color) ||
          (input.collapsed !== undefined && detail.group.collapsed !== input.collapsed)
        )
          return null
        return { kind: 'group-change', revision: detail.revision, group: detail.group }
      },
    )

  const moveGroup = (input: Omit<MoveSessionGroupInput, 'expectedRevision'>) => {
    let previous: number | undefined
    return writeGroup(
      input.projectId,
      async (expectedRevision) => {
        const page = getCache()?.navigation?.projects[input.projectId]?.groups
        previous = page?.groups.find((group) => group.id === input.groupId)?.position
        if (page?.revision !== expectedRevision || previous === undefined)
          return {
            ok: false,
            error: { code: 'CONFLICT', message: 'The group list changed. Try again.' },
          }
        return window.pact.moveSessionGroup({ ...input, expectedRevision })
      },
      async (revision) => {
        const detail = await groupDetail({ projectId: input.projectId, groupId: input.groupId })
        if (!detail.exists || detail.revision <= revision) return null
        if (
          input.targetGroupId &&
          (input.placement === 'before' ? detail.nextGroupId : detail.previousGroupId) !==
            input.targetGroupId
        )
          return null
        if (
          input.direction &&
          (previous === undefined ||
            detail.group.position !== previous + (input.direction === 'up' ? -1 : 1))
        )
          return null
        return { kind: 'group-change', revision: detail.revision, group: detail.group }
      },
      true,
    )
  }

  const dissolveGroup = (input: Omit<DissolveSessionGroupInput, 'expectedRevision'>) =>
    writeGroup(
      input.projectId,
      (expectedRevision) => window.pact.dissolveSessionGroup({ ...input, expectedRevision }),
      async () => {
        const detail = await groupDetail({ projectId: input.projectId, groupId: input.groupId })
        return detail.exists
          ? null
          : {
              kind: 'group-change',
              revision: detail.revision,
              dissolvedGroupId: input.groupId,
              sourceScope: { kind: 'group', groupId: input.groupId },
              targetScope: UNGROUPED,
            }
      },
      true,
    )

  const setGroup = (input: Omit<SetSessionGroupInput, 'expectedRevision'>) => {
    const previous = getCache()?.sessions.find((session) => session.id === input.sessionId)
    return writeGroup(
      input.projectId,
      (expectedRevision) => window.pact.setSessionGroup({ ...input, expectedRevision }),
      async () => {
        if (!previous) return null
        const sourceGroupId = previous.groupId
        const source =
          sourceGroupId && sourceGroupId !== input.groupId
            ? await groupDetail({ projectId: input.projectId, groupId: sourceGroupId })
            : undefined
        const state = await membership(input)
        if (!state.exists || state.groupId !== input.groupId) return null
        const placement = input.placement
        if (
          placement &&
          (placement.kind === 'first'
            ? state.groupPosition !== 0
            : (placement.kind === 'before' ? state.nextSessionId : state.previousSessionId) !==
              placement.sessionId)
        )
          return null
        if (source && source.revision !== state.revision) return undefined
        return {
          kind: 'group-change',
          revision: state.revision,
          dissolvedGroupId: source?.exists === false ? (sourceGroupId ?? undefined) : undefined,
          session: { ...previous, groupId: state.groupId },
          sourceScope: previous.groupId ? { kind: 'group', groupId: previous.groupId } : UNGROUPED,
          targetScope: state.groupId ? { kind: 'group', groupId: state.groupId } : UNGROUPED,
        }
      },
    )
  }

  const loadSettings = async (
    sessionId: string,
  ): Promise<SessionSettingsEditorState | undefined> => {
    const originHostKey = currentHostKey()
    const errorEpoch = ++settingsErrorEpochRef.current
    setRawSettingsError(undefined)
    try {
      const editor = unwrapRpcResult(await window.pact.getSessionSettings(sessionId))
      if (originHostKey !== currentHostKey()) return undefined
      let merged = editor
      queryClient.setQueryData<SessionSettingsEditorState>(
        sessionWorkspaceQueryKeys.settings(sessionId),
        (previous) => {
          merged = mergeMonotonicSettingsEditor(previous, editor)
          return merged
        },
      )
      return merged
    } catch (error) {
      if (originHostKey !== currentHostKey() || errorEpoch !== settingsErrorEpochRef.current) {
        return undefined
      }
      setRawSettingsError(error instanceof Error ? error : 'Session settings could not be loaded.')
      return undefined
    }
  }

  const setPinned = async (
    sessionId: string,
    pinned: boolean,
  ): Promise<SessionPinOutcome | undefined> => {
    if (writePending.current || pinningSessionId) return undefined
    if (typeof window.pact?.setSessionPinned !== 'function') return undefined
    writePending.current = true
    setPinningSessionId(sessionId)
    try {
      const result = await window.pact.setSessionPinned({ sessionId, pinned })
      if (!result.ok) {
        return {
          ok: false,
          error: {
            message: result.error.message,
            messageKey: result.error.messageKey,
            messageParams: result.error.messageParams,
          },
        }
      }
      const change = result.value
      const projectId = change.session.projectId
      const previousScope = change.session.groupId
        ? ({ kind: 'group', groupId: change.session.groupId } as const)
        : UNGROUPED
      const previousWindow =
        getCache()?.navigation?.projects[projectId]?.windows[scopeKey(previousScope)]
      // Pinning is always local-sidebar bound in ActiveHostRouter.
      acceptSessionCatalogChange(queryClient, change)
      if (pinned) {
        await loadAllPinned(projectId).catch(() => undefined)
        if (previousWindow?.nextCursor || previousWindow?.previousCursor) {
          await loadPage({ projectId, scope: previousScope }).catch(() => undefined)
        }
      } else {
        await loadPage({ projectId, scope: previousScope }).catch(() => undefined)
        const navProject = getCache()?.navigation?.projects[projectId]
        if (navProject?.hasPinned) {
          await loadAllPinned(projectId).catch(() => undefined)
        }
      }
      return { ok: true, session: change.session }
    } catch (error) {
      return {
        ok: false,
        error: {
          message:
            error instanceof Error ? error.message : 'Couldn’t update pinned status. Try again.',
        },
      }
    } finally {
      writePending.current = false
      setPinningSessionId(undefined)
      refreshAllMarkedProjects()
    }
  }

  const rename = async (sessionId: string, title: string): Promise<boolean> => {
    if (renamingSessionId) return false
    const originHostKey = currentHostKey()
    setRenamingSessionId(sessionId)
    try {
      const change = unwrapRpcResult(await window.pact.renameSession({ sessionId, title }))
      applyCatalogChange(change, originHostKey)
      return true
    } catch (error) {
      notifyError(error instanceof Error ? error : undefined, 'Session could not be renamed.')
      return false
    } finally {
      setRenamingSessionId(undefined)
    }
  }

  const drainMarkedWindows = async (): Promise<void> => {
    if (drainingRefreshRef.current) return
    drainingRefreshRef.current = true
    try {
      const attemptsByWindow = new Map<string, number>()
      while (mountedRef.current && pendingRefreshProjectsRef.current.size > 0) {
        const [projectId] = pendingRefreshProjectsRef.current
        if (!projectId) break
        pendingRefreshProjectsRef.current.delete(projectId)
        if (!activeProjects.current.has(projectId)) continue
        while (mountedRef.current && activeProjects.current.has(projectId)) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Serialized single-slot reader drain must await each marked window in order.
          await reader.waitForIdle()
          if (!mountedRef.current || !activeProjects.current.has(projectId)) break
          if (writePending.current) break
          const navProject = getCache()?.navigation?.projects[projectId]
          if (!navProject) break
          const nextEntry = Object.entries(navProject.windows).find(
            ([key, win]) =>
              win.refresh &&
              (attemptsByWindow.get(`${projectId}\0${key}\0${win.refreshRevision ?? 0}`) ?? 0) < 3,
          )
          if (!nextEntry) break
          const [key, win] = nextEntry
          const attemptKey = `${projectId}\0${key}\0${win.refreshRevision ?? 0}`
          attemptsByWindow.set(attemptKey, (attemptsByWindow.get(attemptKey) ?? 0) + 1)
          const scope =
            key === 'pinned'
              ? PINNED
              : key === 'ungrouped'
                ? UNGROUPED
                : ({ kind: 'group', groupId: key } as const)
          // oxlint-disable-next-line eslint/no-await-in-loop -- Serialized single-slot reader drain must await each marked window in order.
          await loadPage({ projectId, scope }, true).catch(() => false)
        }
      }
    } finally {
      drainingRefreshRef.current = false
      if (mountedRef.current && pendingRefreshProjectsRef.current.size > 0) {
        void drainMarkedWindows()
      }
    }
  }

  const refreshMarkedWindows = (projectId: string): void => {
    if (!activeProjects.current.has(projectId)) return
    const navProject = getCache()?.navigation?.projects[projectId]
    if (!navProject || !Object.values(navProject.windows).some((win) => win.refresh)) return
    pendingRefreshProjectsRef.current.add(projectId)
    void drainMarkedWindows()
  }

  const refreshAllMarkedProjects = (): void => {
    const navProjects = getCache()?.navigation?.projects
    if (!navProjects) return
    for (const projectId of activeProjects.current) {
      const navProject = navProjects[projectId]
      if (navProject && Object.values(navProject.windows).some((win) => win.refresh)) {
        pendingRefreshProjectsRef.current.add(projectId)
      }
    }
    if (pendingRefreshProjectsRef.current.size > 0) {
      void drainMarkedWindows()
    }
  }

  const archive = async (
    sessionId: string,
    operationId?: string,
    worktreeDisposition?: SessionWorktreeArchiveDisposition,
    targetHostKey?: string,
  ): Promise<boolean> => {
    if (archivingSessionId) return false
    const originHostKey = targetHostKey ?? currentHostKey()
    const remoteHostKey = originHostKey.startsWith('remote:') ? originHostKey : undefined
    const callArchive = () =>
      remoteHostKey !== undefined
        ? window.pact.archiveSession(sessionId, operationId, worktreeDisposition, remoteHostKey)
        : worktreeDisposition
          ? window.pact.archiveSession(sessionId, operationId, worktreeDisposition)
          : window.pact.archiveSession(sessionId, operationId)
    setArchivingSessionId(sessionId)
    try {
      let result = await callArchive()
      if (!result.ok && result.error.code === 'UNCERTAIN' && operationId) {
        const receipt = await window.pact.readWorkspaceArchive({
          operationId,
          ...(remoteHostKey !== undefined ? { targetHostKey: remoteHostKey } : {}),
        })
        // Only a durable success matching this operation and session permits the same-nonce catalog read, never another Stop.
        if (
          receipt.ok &&
          receipt.value.state === 'archived' &&
          receipt.value.preview.operationId === operationId &&
          receipt.value.preview.scope.kind === 'session' &&
          receipt.value.preview.scope.sessionId === sessionId
        ) {
          result = await callArchive()
        }
      }
      const change = unwrapRpcResult(result)
      applyCatalogChange(change, originHostKey)
      if (!remoteHostKey) {
        refreshMarkedWindows(change.session.projectId)
      }
      if (!remoteHostKey || currentHostKey() === remoteHostKey) {
        queryClient.removeQueries({ queryKey: sessionWorkspaceQueryKeys.settings(sessionId) })
      }
      return true
    } catch (error) {
      notifyError(error instanceof Error ? error : undefined, 'Session could not be archived.')
      return false
    } finally {
      setArchivingSessionId(undefined)
    }
  }

  const bindWorktree = async (
    input: SessionWorktreeBindInput,
    onError?: (message: string) => void,
    onRemoteConnectionBlocked?: () => void,
  ): Promise<SessionWorktreeMutationResult | undefined> => {
    if (typeof window.pact?.bindSessionWorktree !== 'function') return undefined
    const originHostKey = currentHostKey()
    try {
      const result = unwrapRpcResult(await window.pact.bindSessionWorktree(input))
      applyCatalogChange(result.change, originHostKey)
      return result
    } catch (error) {
      const isUncertain = error instanceof RpcError && error.code === 'UNCERTAIN'
      if (isRemoteConnectionFailure(error)) {
        onRemoteConnectionBlocked?.()
      }
      if (isUncertain) {
        if (originHostKey.startsWith('remote:')) {
          void remoteRoutingRef.current?.onRefreshRemoteCatalog?.(
            originHostKey.slice('remote:'.length),
          )
        } else {
          void catalogQuery.refetch()
        }
      }
      const fallback = isUncertain
        ? t('worktree.error.switch_uncertain')
        : t('worktree.error.update_failed')
      const message = isUncertain
        ? fallback
        : (localizeAppError(error instanceof Error ? error : fallback, tKey, t) ?? fallback)
      if (onError) onError(message)
      else onNoticeRef.current?.(message)
      return undefined
    }
  }

  const recreateWorktree = async (
    sessionId: string,
    onError?: (message: string) => void,
    onRemoteConnectionBlocked?: () => void,
  ): Promise<SessionWorktreeMutationResult | undefined> => {
    if (typeof window.pact?.recreateSessionWorktree !== 'function') return undefined
    const originHostKey = currentHostKey()
    try {
      const result = unwrapRpcResult(await window.pact.recreateSessionWorktree({ sessionId }))
      applyCatalogChange(result.change, originHostKey)
      return result
    } catch (error) {
      const isUncertain = error instanceof RpcError && error.code === 'UNCERTAIN'
      if (isRemoteConnectionFailure(error)) {
        onRemoteConnectionBlocked?.()
      }
      if (isUncertain) {
        if (originHostKey.startsWith('remote:')) {
          void remoteRoutingRef.current?.onRefreshRemoteCatalog?.(
            originHostKey.slice('remote:'.length),
          )
        } else {
          void catalogQuery.refetch()
        }
      }
      const fallback = isUncertain
        ? t('worktree.error.switch_uncertain')
        : t('worktree.error.recreate_failed')
      const message = isUncertain
        ? fallback
        : (localizeAppError(error instanceof Error ? error : fallback, tKey, t) ?? fallback)
      if (onError) onError(message)
      else onNoticeRef.current?.(message)
      return undefined
    }
  }

  const restore = async (
    sessionId: string,
    targetHostKey?: string,
    onErrorCode?: (code: string, error: AppError) => boolean | void,
    searchCheckout?: SessionRestoreInput['searchCheckout'],
  ): Promise<CollaborationSession | undefined> => {
    if (restoringSessionId) return undefined
    const originHostKey = targetHostKey ?? currentHostKey()
    const remoteHostKey = originHostKey.startsWith('remote:') ? originHostKey : undefined
    setRestoringSessionId(sessionId)
    try {
      const res = await (searchCheckout
        ? window.pact.restoreSession(sessionId, 'local', searchCheckout)
        : remoteHostKey !== undefined
          ? window.pact.restoreSession(sessionId, remoteHostKey)
          : window.pact.restoreSession(sessionId))
      if (!res.ok) {
        if (onErrorCode?.(res.error.code, res.error) !== true) {
          notifyError(res.error, 'Session could not be restored.')
        }
        return undefined
      }
      const change = res.value
      if (!change.session.parentSessionId)
        applyCatalogChange(change, originHostKey, { allowInsert: true })
      return change.session
    } catch (error) {
      notifyError(error instanceof Error ? error : undefined, 'Session could not be restored.')
      return undefined
    } finally {
      setRestoringSessionId(undefined)
    }
  }

  const setSidebarHidden = async (
    sessionId: string,
    hidden: boolean,
    targetHostKey?: string,
  ): Promise<CollaborationSession> => {
    if (writePending.current) throw new Error('Another Session organization change is pending.')
    const originHostKey = targetHostKey ?? currentHostKey()
    const remoteHostKey = originHostKey.startsWith('remote:') ? originHostKey : undefined
    writePending.current = true
    setWritingOrganization(true)
    const read = async (): Promise<SessionCatalogChange> =>
      unwrapRpcResult(
        await window.pact.resolveNativeSession({
          sessionId,
          ...(remoteHostKey !== undefined ? { targetHostKey: remoteHostKey } : {}),
        }),
      )
    const matches = (change: SessionCatalogChange): boolean =>
      change.session.id === sessionId && Boolean(change.session.sidebarHidden) === hidden
    try {
      // A fresh read also settles the previous attempt before the user can retry a write.
      let change = await read()
      if (change.session.id !== sessionId) throw new Error('The Session could not be verified.')
      const priorGroupId =
        change.session.groupId ??
        (!remoteHostKey
          ? getCache()?.sessions.find((item) => item.id === sessionId)?.groupId
          : undefined)
      if (!matches(change)) {
        const saved = await window.pact.setSessionSidebarHidden({
          sessionId,
          hidden,
          ...(remoteHostKey !== undefined ? { targetHostKey: remoteHostKey } : {}),
        })
        if (!saved.ok && saved.error.code === 'UNCERTAIN') {
          change = await read()
          if (!matches(change)) throw new RpcError(saved.error)
        } else {
          change = unwrapRpcResult(saved)
        }
      }
      if (!matches(change)) throw new Error('The saved sidebar visibility could not be verified.')
      if (hidden && priorGroupId && !change.session.groupId && !change.dissolvedGroupId) {
        const prior = await groupDetail({
          projectId: change.session.projectId,
          groupId: priorGroupId,
          ...(remoteHostKey !== undefined ? { targetHostKey: remoteHostKey } : {}),
        })
        if (prior.revision !== change.groupRevision)
          throw new Error('The saved Session group could not be verified.')
        if (!prior.exists) change = { ...change, dissolvedGroupId: priorGroupId }
      }
      applyCatalogChange(change, originHostKey, { allowInsert: !hidden })
      return change.session
    } finally {
      writePending.current = false
      setWritingOrganization(false)
      refreshAllMarkedProjects()
    }
  }

  const saveSettings = async (
    sessionId: string,
    settings: DefaultSessionSettings,
    expectedRevision?: number,
    stopReadOnlyRoleIds?: string[],
  ): Promise<SessionSettingsEditorState | undefined> => {
    if (settingsMutationPending.current) return undefined
    const originHostKey = currentHostKey()
    const errorEpoch = ++settingsErrorEpochRef.current
    settingsMutationPending.current = true
    setSavingSettings(true)
    setRawSettingsError(undefined)
    try {
      const cachedEditor = queryClient.getQueryData<SessionSettingsEditorState>(
        sessionWorkspaceQueryKeys.settings(sessionId),
      )
      const resolvedExpectedRevision =
        expectedRevision ??
        (cachedEditor?.session.id === sessionId ? cachedEditor.session.settingsRevision : undefined)
      // Session projections also carry permissions; only Lead model/effort/speed and active roles cross this contract.
      const saved = unwrapRpcResult(
        await window.pact.saveSessionSettings({
          sessionId,
          ...(stopReadOnlyRoleIds ? { stopReadOnlyRoleIds } : {}),
          ...(resolvedExpectedRevision !== undefined
            ? { expectedRevision: resolvedExpectedRevision }
            : {}),
          settings: {
            lead: {
              agentId: settings.lead.agentId,
              model: settings.lead.model,
              effort: settings.lead.effort,
              capability: settings.lead.capability ?? 'write',
              ...(settings.lead.instructions !== undefined
                ? { instructions: settings.lead.instructions.trim() }
                : {}),
            },
            roles: settings.roles
              .filter((role) => !('retiredAt' in role && role.retiredAt))
              .map((role) => {
                const base = {
                  id: role.id,
                  slug: role.slug,
                  isBuiltin: role.isBuiltin,
                  displayName: role.displayName,
                  specialty: role.specialty,
                  capability: role.capability,
                  agentId: role.agentId,
                  model: role.model,
                  effort: role.effort,
                  instructions: role.instructions,
                  position: role.position,
                }
                const next: {
                  id: string
                  slug: string
                  isBuiltin: boolean
                  displayName: string
                  specialty: string
                  capability: typeof role.capability
                  writeScope?: typeof role.writeScope
                  agentId: typeof role.agentId
                  model: string | null
                  effort: typeof role.effort
                  speed?: typeof role.speed
                  instructions: string
                  position: number
                  definitionRevision?: number
                } = base
                if (role.writeScope !== undefined) next.writeScope = role.writeScope
                if (role.speed !== undefined) next.speed = role.speed
                if ('definitionRevision' in role && typeof role.definitionRevision === 'number') {
                  next.definitionRevision = role.definitionRevision
                }
                return next
              }),
          },
        }),
      )
      const sameHost = originHostKey === currentHostKey()
      const preservedEffectiveMode =
        sameHost && cachedEditor?.session.projectId === saved.catalogChange.session.projectId
          ? cachedEditor.effectiveDefaultPermissionMode
          : undefined
      const editor: SessionSettingsEditorState = {
        session: saved.catalogChange.session,
        modelCatalogs: saved.modelCatalogs,
        ...(preservedEffectiveMode
          ? { effectiveDefaultPermissionMode: preservedEffectiveMode }
          : {}),
      }
      let merged = editor
      if (sameHost) {
        queryClient.setQueryData<SessionSettingsEditorState>(
          sessionWorkspaceQueryKeys.settings(sessionId),
          (previous) => {
            merged = mergeMonotonicSettingsEditor(previous, editor)
            return merged
          },
        )
      }
      applyCatalogChange(saved.catalogChange, originHostKey)
      return sameHost ? merged : undefined
    } catch (error) {
      if (originHostKey === currentHostKey() && errorEpoch === settingsErrorEpochRef.current) {
        setRawSettingsError(error instanceof Error ? error : 'Session settings could not be saved.')
      }
      return undefined
    } finally {
      settingsMutationPending.current = false
      setSavingSettings(false)
    }
  }

  const saveAgentSetting = async (
    input: SessionPermissionSaveInput | SessionSpeedSaveInput | SessionLeadModelSaveInput,
  ): Promise<boolean> => {
    if (settingsMutationPending.current) return false
    const originHostKey = currentHostKey()
    settingsMutationPending.current = true
    setSavingSettings(true)
    try {
      const saved = unwrapRpcResult(
        await ('model' in input
          ? window.pact.saveSessionLeadModel(input)
          : 'speed' in input
            ? window.pact.saveSessionSpeed(input)
            : window.pact.saveSessionPermission(input)),
      )
      applyCatalogChange(saved, originHostKey)
      if (currentHostKey() === originHostKey) {
        queryClient.setQueryData<SessionSettingsEditorState>(
          sessionWorkspaceQueryKeys.settings(input.sessionId),
          (previous) => {
            if (!previous) return undefined
            if (saved.session.settingsRevision < previous.session.settingsRevision) return previous
            return { ...previous, session: saved.session }
          },
        )
        onAgentSettingSavedRef.current?.(originHostKey, saved.session)
      }
      return true
    } catch (error) {
      notifyError(error instanceof Error ? error : undefined, 'Agent settings could not be saved.')
      // A lost reply may follow a committed setting. Read this exact Session back ONLY if still on originHostKey.
      if (currentHostKey() === originHostKey) {
        try {
          const editor = unwrapRpcResult(await window.pact.getSessionSettings(input.sessionId))
          if (currentHostKey() !== originHostKey) return false
          if (editor.session.id !== input.sessionId)
            throw new Error('Agent settings readback returned another Session.', { cause: error })
          if (originHostKey.startsWith('remote:')) {
            remoteRoutingRef.current?.onRemoteSessionChange(editor.session)
          } else {
            patchCatalogSession(queryClient, {
              id: editor.session.id,
              settings: editor.session.settings,
              settingsRevision: editor.session.settingsRevision,
              updatedAt: editor.session.updatedAt,
            })
          }
          let merged = editor
          queryClient.setQueryData<SessionSettingsEditorState>(
            sessionWorkspaceQueryKeys.settings(input.sessionId),
            (previous) => {
              merged = mergeMonotonicSettingsEditor(previous, editor)
              return merged
            },
          )
          onAgentSettingSavedRef.current?.(originHostKey, merged.session)
        } catch {
          // Keep the original failure visible; never resend an uncertain mutation.
        }
      }
      return false
    } finally {
      settingsMutationPending.current = false
      setSavingSettings(false)
    }
  }

  const catalogPushHandlerRef = useRef<(event: SessionCatalogPushEvent) => void>(() => undefined)
  useLayoutEffect(() => {
    catalogPushHandlerRef.current = (event: SessionCatalogPushEvent): void => {
      // `onSessionCatalogChanged` exclusively carries local Utility push events (remote catalog
      // pushes are isolated in ActiveHostRouter), so ALWAYS apply them to the local catalog.
      if (event.kind === 'session-change') {
        acceptSessionCatalogChange(queryClient, event.change)
        if (currentHostKey() === 'local') {
          queryClient.setQueryData<SessionSettingsEditorState>(
            sessionWorkspaceQueryKeys.settings(event.change.session.id),
            (previous) => {
              if (!previous) return undefined
              if (event.change.session.settingsRevision < previous.session.settingsRevision) {
                return previous
              }
              return { ...previous, session: event.change.session }
            },
          )
          onAgentSettingSavedRef.current?.('local', event.change.session)
        }
        if (writePending.current) return
        const projectId = event.change.session.projectId
        if (!activeProjects.current.has(projectId)) return
        const navProject = getCache()?.navigation?.projects[projectId]
        if (!navProject) return
        if (event.change.session.pinnedAt && !navProject.windows.pinned) {
          void loadAllPinned(projectId).catch(() => undefined)
        }
        if (
          event.change.groupRevision !== undefined &&
          navProject.hasGroups &&
          (!navProject.groups || navProject.groups.revision < navProject.revision)
        ) {
          void loadGroups({ projectId }, true).catch(() => undefined)
        }
        refreshMarkedWindows(projectId)
        return
      }
      if (event.kind === 'group-mutation') {
        const cache = getCache()
        if (!cache?.navigation || !activeProjects.current.has(event.projectId)) return
        const existingGroup = cache.navigation.projects[event.projectId]?.groups?.groups.find(
          (group) => group.id === event.mutation.group?.id,
        )
        const reloadGroups = Boolean(
          event.mutation.group &&
          (!existingGroup || existingGroup.position !== event.mutation.group.position),
        )
        const next = applyGroupReceipt(
          { ...cache, navigation: cache.navigation },
          event.projectId,
          event.mutation,
          reloadGroups,
        )
        publish(next, event.projectId)
        if (writePending.current) return
        const navProject = next.navigation.projects[event.projectId]
        if (!navProject) return
        if (
          navProject.hasGroups &&
          (!navProject.groups || navProject.groups.revision < navProject.revision)
        ) {
          void loadGroups({ projectId: event.projectId }, true).catch(() => undefined)
        }
        refreshMarkedWindows(event.projectId)
        return
      }
      if (event.kind === 'session-deleted') {
        removeDeletedSession(queryClient, event)
        queryClient.removeQueries({ queryKey: conversationQueryKeys.session(event.sessionId) })
        queryClient.removeQueries({ queryKey: sessionWorkspaceQueryKeys.settings(event.sessionId) })
        onSessionDeletedRef.current?.(event)
        if (writePending.current || !activeProjects.current.has(event.projectId)) return
        const navProject = getCache()?.navigation?.projects[event.projectId]
        if (!navProject) return
        if (
          event.groupRevision !== undefined &&
          navProject.hasGroups &&
          (!navProject.groups || navProject.groups.revision < navProject.revision)
        ) {
          void loadGroups({ projectId: event.projectId }, true).catch(() => undefined)
        }
        refreshMarkedWindows(event.projectId)
      }
    }
  })

  useEffect(() => {
    if (!enabled || typeof window.pact?.onSessionCatalogChanged !== 'function') return undefined
    return window.pact.onSessionCatalogChanged((event) => {
      catalogPushHandlerRef.current(event)
    })
  }, [enabled])

  return {
    catalog: catalogQuery.data,
    savePermission: saveAgentSetting,
    saveSpeed: saveAgentSetting,
    saveLeadModel: saveAgentSetting,
    loading: catalogQuery.isFetching,
    creating,
    writingOrganization,
    checkingWrite,
    savingSettings,
    renamingSessionId,
    archivingSessionId,
    restoringSessionId,
    pinningSessionId,
    error: localizeAppError(actionError ?? catalogQuery.error ?? undefined, tKey, t),
    settingsError: localizeAppError(rawSettingsError, tKey, t),
    clearError: () => setActionError(undefined),
    clearSettingsError: () => {
      settingsErrorEpochRef.current += 1
      setRawSettingsError(undefined)
    },
    isWriteBusy: () => writePending.current,
    retry: () => {
      if (checkWrite.current) checkWrite.current()
      else {
        setActionError(undefined)
        void catalogQuery.refetch()
      }
    },
    setVisibleWindows: (keys) => {
      visible.current = keys
    },
    retainSelected,
    loadPage,
    loadGroups,
    browseGroups: async (input) => {
      try {
        const groups = await readPage(
          input,
          'explicit',
          JSON.stringify({ browseGroups: input }),
          () => window.pact.getSessionGroups(input),
        )
        if (groups) return groups
      } catch (error) {
        if (input.cursor && error instanceof RpcError && error.code === 'CONFLICT') {
          const fresh = { projectId: input.projectId }
          const groups = await readPage(
            fresh,
            'explicit',
            JSON.stringify({ browseGroups: fresh }),
            () => window.pact.getSessionGroups(fresh),
          )
          if (groups) return groups
        }
        throw error
      }
      throw new Error('The navigation reader is busy. Try again.')
    },
    locate,
    createGroup,
    updateGroup,
    moveGroup,
    dissolveGroup,
    setGroup,
    prepareCreation,
    create,
    createWithProjectDefaults,
    setPinned,
    rename,
    archive,
    restore,
    bindWorktree,
    recreateWorktree,
    setSidebarHidden,
    loadSettings,
    saveSettings,
  }
}
