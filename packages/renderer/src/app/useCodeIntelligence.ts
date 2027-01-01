import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  CodeServerStatus,
  CodeSourceKind,
  ConfigureCodeIntelligenceServerInput,
  CustomCodeServer,
  DesktopBridge,
  ReprobeCodeIntelligenceServerResult,
} from '@pact/contracts'

export interface SyncedCodeDocument {
  readonly relativePath: string
  readonly expectedContentHash?: string | undefined
  readonly sourceKind: CodeSourceKind
}

export interface UseCodeIntelligenceOptions {
  readonly enabled: boolean
  readonly sessionId: string
  readonly projectId: string
  readonly activeHostKey?: string | undefined
  readonly remoteDisconnected?: boolean | undefined
  readonly workspaceIdentity?: string | undefined
  readonly recoveryGeneration?: number | undefined
  readonly documents: readonly SyncedCodeDocument[]
  readonly holdSync?: boolean | undefined
}

export type ConfigureCodeServerDraft = ConfigureCodeIntelligenceServerInput extends infer U
  ? U extends unknown
    ? Omit<U, 'expectedRevision'>
    : never
  : never

export interface CodeIntelligenceController {
  readonly leaseId: string | undefined
  readonly projectId: string
  readonly workspaceGeneration: string | undefined
  readonly statuses: readonly CodeServerStatus[]
  readonly customServers: readonly CustomCodeServer[]
  readonly settingsRevision: number
  readonly loading: boolean
  readonly reprobing: boolean
  readonly reprobe: (options?: {
    readonly serverId?: string | undefined
    readonly refreshPath?: boolean | undefined
    readonly restart?: boolean | undefined
    readonly testHandshake?: boolean | undefined
  }) => Promise<ReprobeCodeIntelligenceServerResult | undefined>
  readonly configure: (
    input: ConfigureCodeServerDraft,
  ) => Promise<{ ok: boolean; message?: string | undefined }>
  readonly serverForPath: (relativePath: string | undefined) => CodeServerStatus | undefined
  readonly isToastDismissed: (serverId: string) => boolean
  readonly dismissToast: (serverId: string) => void
}

interface ScopedCodeIntelligenceState {
  readonly scopeKey: string
  readonly leaseId: string | undefined
  readonly workspaceGeneration: string | undefined
  readonly statuses: readonly CodeServerStatus[]
  readonly customServers: readonly CustomCodeServer[]
  readonly settingsRevision: number
  readonly loading: boolean
}

const EMPTY_STATUSES: readonly CodeServerStatus[] = []
const EMPTY_CUSTOM_SERVERS: readonly CustomCodeServer[] = []

const BUILTIN_EXTENSIONS: ReadonlyArray<{
  readonly serverId: string
  readonly exts: readonly string[]
}> = [
  { serverId: 'typescript', exts: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] },
  { serverId: 'angular', exts: ['.html'] },
  { serverId: 'vue', exts: ['.vue'] },
  { serverId: 'python', exts: ['.py', '.pyi'] },
  { serverId: 'java', exts: ['.java'] },
  { serverId: 'go', exts: ['.go'] },
  { serverId: 'rust', exts: ['.rs'] },
  { serverId: 'cpp', exts: ['.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'] },
]

export function mergeCodeServerStatuses(
  current: readonly CodeServerStatus[],
  incoming: readonly CodeServerStatus[],
): CodeServerStatus[] {
  const map = new Map(current.map((item) => [item.serverId, item]))
  for (const next of incoming) {
    const prev = map.get(next.serverId)
    if (!prev) {
      map.set(next.serverId, next)
      continue
    }
    const displayName =
      next.displayName === next.serverId && prev.displayName !== prev.serverId
        ? prev.displayName
        : next.displayName
    const merged: CodeServerStatus = {
      ...(prev.executablePath !== undefined ? { executablePath: prev.executablePath } : {}),
      ...(prev.nodeExecutablePath !== undefined
        ? { nodeExecutablePath: prev.nodeExecutablePath }
        : {}),
      ...(prev.trustedWorkspace !== undefined ? { trustedWorkspace: prev.trustedWorkspace } : {}),
      ...next,
      displayName,
    }
    if (next.phase === 'idle' && !next.serverGeneration) {
      const { serverGeneration: _oldGen, ...withoutGen } = merged
      map.set(next.serverId, withoutGen)
    } else {
      map.set(next.serverId, merged)
    }
  }
  return [...map.values()]
}

function preserveNewerRuntimePushes(
  snapshot: readonly CodeServerStatus[],
  pushed: ReadonlyMap<string, CodeServerStatus>,
): readonly CodeServerStatus[] {
  if (pushed.size === 0) return snapshot
  const byId = new Map(snapshot.map((item) => [item.serverId, item]))
  const overlay: CodeServerStatus[] = []
  for (const item of pushed.values()) {
    const snap = byId.get(item.serverId)
    if (!snap || (snap.availability !== 'builtin' && snap.availability !== 'available')) continue
    overlay.push(item)
  }
  return overlay.length > 0 ? mergeCodeServerStatuses(snapshot, overlay) : snapshot
}

export function matchServerIdForPath(
  relativePath: string | undefined,
  customServers: readonly CustomCodeServer[],
  statuses: readonly CodeServerStatus[],
): string | undefined {
  if (!relativePath) return undefined
  const lower = relativePath.toLowerCase()
  for (const custom of customServers) {
    if (
      custom.enabled &&
      custom.fileExtensions.some((ext) => {
        const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
        return lower.endsWith(normalized)
      })
    ) {
      return custom.id
    }
  }
  for (const entry of BUILTIN_EXTENSIONS) {
    if (entry.exts.some((ext) => lower.endsWith(ext))) {
      if (entry.serverId === 'angular') {
        const ng = statuses.find((s) => s.serverId === 'angular')
        if (!ng || ng.availability === 'missing' || ng.availability === 'dependencies_missing') {
          return undefined
        }
      }
      return entry.serverId
    }
  }
  return undefined
}

function emptyScopedState(scopeKey: string): ScopedCodeIntelligenceState {
  return {
    scopeKey,
    leaseId: undefined,
    workspaceGeneration: undefined,
    statuses: EMPTY_STATUSES,
    customServers: EMPTY_CUSTOM_SERVERS,
    settingsRevision: 0,
    loading: false,
  }
}

export function useCodeIntelligence({
  enabled,
  sessionId,
  projectId,
  activeHostKey = 'local',
  remoteDisconnected = false,
  workspaceIdentity = '',
  recoveryGeneration = 0,
  documents,
  holdSync = false,
}: UseCodeIntelligenceOptions): CodeIntelligenceController {
  const attachScopeKey = `${activeHostKey}:${sessionId}:${workspaceIdentity}:${recoveryGeneration}`
  const activeScope = Boolean(enabled && sessionId && activeHostKey && !remoteDisconnected)

  const [scoped, setScoped] = useState<ScopedCodeIntelligenceState>(() =>
    emptyScopedState(attachScopeKey),
  )
  const [syncNonce, setSyncNonce] = useState(0)
  const [reprobing, setReprobing] = useState(false)
  const [dismissedToasts, setDismissedToasts] = useState<ReadonlySet<string>>(() => new Set())

  const contextTokenRef = useRef(0)
  const leaseRef = useRef<string | undefined>(undefined)
  const workspaceGenRef = useRef<string | undefined>(undefined)
  const revisionRef = useRef(0)
  const revisionReadyRef = useRef(false)
  const refreshInFlightRef = useRef<
    | {
        readonly promise: Promise<boolean>
        dirty: boolean
      }
    | undefined
  >(undefined)
  const pushWatchersRef = useRef<Set<Map<string, CodeServerStatus>>>(new Set())
  const snapshotEpochRef = useRef(0)
  const reprobeInFlightRef = useRef(0)

  const current =
    activeScope && scoped.scopeKey === attachScopeKey ? scoped : emptyScopedState(attachScopeKey)

  const refreshStatus = useCallback(
    async (
      expectedToken = contextTokenRef.current,
      scopeKey = attachScopeKey,
    ): Promise<boolean> => {
      if (!sessionId || expectedToken !== contextTokenRef.current) return false
      if (refreshInFlightRef.current) {
        refreshInFlightRef.current.dirty = true
        return refreshInFlightRef.current.promise
      }
      const flight: {
        promise: Promise<boolean>
        dirty: boolean
      } = {
        promise: Promise.resolve(false),
        dirty: false,
      }
      const runPass = async (pass: number): Promise<boolean> => {
        flight.dirty = false
        const pushed = new Map<string, CodeServerStatus>()
        const startEpoch = snapshotEpochRef.current
        pushWatchersRef.current.add(pushed)
        let res:
          | Awaited<ReturnType<NonNullable<DesktopBridge['getCodeIntelligenceStatus']>>>
          | undefined
        try {
          res = await window.pact
            .getCodeIntelligenceStatus?.({ sessionId, leaseId: leaseRef.current })
            .catch(() => undefined)
        } finally {
          pushWatchersRef.current.delete(pushed)
        }
        if (expectedToken !== contextTokenRef.current) return false
        let updated = false
        if (res?.ok && res.value.settingsRevision >= revisionRef.current) {
          if (snapshotEpochRef.current !== startEpoch) {
            flight.dirty = true
          } else {
            snapshotEpochRef.current += 1
            workspaceGenRef.current = res.value.workspaceGeneration
            revisionReadyRef.current = true
            revisionRef.current = res.value.settingsRevision
            const nextStatuses = preserveNewerRuntimePushes(res.value.statuses, pushed)
            setScoped((prev) => ({
              ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
              workspaceGeneration: res.value.workspaceGeneration,
              settingsRevision: res.value.settingsRevision,
              statuses: nextStatuses,
              customServers: res.value.customServers,
            }))
            updated = true
          }
        }
        if (flight.dirty && pass < 8 && expectedToken === contextTokenRef.current) {
          return (await runPass(pass + 1)) || updated
        }
        return updated
      }
      flight.promise = runPass(0)
      refreshInFlightRef.current = flight
      try {
        return await flight.promise
      } finally {
        if (refreshInFlightRef.current === flight) {
          refreshInFlightRef.current = undefined
        }
      }
    },
    [attachScopeKey, sessionId],
  )

  const refreshStatusRef = useRef(refreshStatus)
  const scopeKeyRef = useRef(attachScopeKey)
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    refreshStatusRef.current = refreshStatus
    scopeKeyRef.current = attachScopeKey
    sessionIdRef.current = sessionId
  }, [attachScopeKey, refreshStatus, sessionId])

  // Attach / release Code Intelligence lease across workbench open, session switch, and host/worktree switch
  useEffect(() => {
    const token = ++contextTokenRef.current
    const pushWatchers = pushWatchersRef.current
    leaseRef.current = undefined
    workspaceGenRef.current = undefined
    revisionRef.current = 0
    revisionReadyRef.current = false
    refreshInFlightRef.current = undefined
    pushWatchers.clear()
    snapshotEpochRef.current = 0

    if (!activeScope) return undefined

    let cancelled = false
    let activeLease: string | undefined
    const scopeKey = attachScopeKey
    const activeSessionId = sessionIdRef.current

    void (async () => {
      setScoped({ ...emptyScopedState(scopeKey), loading: true })
      try {
        const attachRes = await window.pact.attachCodeIntelligence?.({ sessionId: activeSessionId })
        if (cancelled || token !== contextTokenRef.current) {
          if (attachRes?.ok) {
            void window.pact.releaseCodeIntelligence?.({ leaseId: attachRes.value.leaseId })
          }
          return
        }
        if (!attachRes?.ok) return
        activeLease = attachRes.value.leaseId
        leaseRef.current = activeLease
        workspaceGenRef.current = attachRes.value.workspaceGeneration
        setScoped((prev) => ({
          ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
          leaseId: activeLease,
          workspaceGeneration: attachRes.value.workspaceGeneration,
          statuses:
            attachRes.value.statuses.length > 0
              ? mergeCodeServerStatuses(
                  prev.scopeKey === scopeKey ? prev.statuses : EMPTY_STATUSES,
                  attachRes.value.statuses,
                )
              : prev.scopeKey === scopeKey
                ? prev.statuses
                : EMPTY_STATUSES,
          loading: true,
        }))
        await refreshStatusRef.current(token, scopeKey)
      } finally {
        if (!cancelled && token === contextTokenRef.current) {
          setScoped((prev) => (prev.scopeKey === scopeKey ? { ...prev, loading: false } : prev))
        }
      }
    })()

    return () => {
      cancelled = true
      contextTokenRef.current += 1
      const toRelease = activeLease ?? leaseRef.current
      leaseRef.current = undefined
      workspaceGenRef.current = undefined
      refreshInFlightRef.current = undefined
      pushWatchers.clear()
      if (toRelease) {
        void window.pact.releaseCodeIntelligence?.({ leaseId: toRelease }).catch(() => undefined)
      }
    }
  }, [activeScope, attachScopeKey])

  // Subscribe to backend runtime phase and settings revision pushes
  useEffect(() => {
    if (!activeScope) return undefined
    const token = contextTokenRef.current
    const scopeKey = attachScopeKey
    const unsubscribe = window.pact.onCodeIntelligenceChanged?.((event) => {
      if (token !== contextTokenRef.current) return
      if (event.sessionId && event.sessionId !== sessionId) return
      if (event.projectId && event.projectId !== projectId) return
      if (event.workspaceGeneration) {
        if (!workspaceGenRef.current || event.workspaceGeneration !== workspaceGenRef.current) {
          return
        }
      }
      if (event.statuses && event.statuses.length > 0) {
        for (const watcher of pushWatchersRef.current) {
          for (const item of event.statuses) {
            watcher.set(item.serverId, item)
          }
        }
        setScoped((prev) => ({
          ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
          statuses: mergeCodeServerStatuses(
            prev.scopeKey === scopeKey ? prev.statuses : EMPTY_STATUSES,
            event.statuses!,
          ),
        }))
      }
      if (event.settingsRevision !== undefined && event.settingsRevision >= revisionRef.current) {
        revisionReadyRef.current = true
        revisionRef.current = event.settingsRevision
        setScoped((prev) => ({
          ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
          settingsRevision: event.settingsRevision!,
        }))
        void refreshStatusRef.current(token, scopeKey).then((ok) => {
          if (ok && token === contextTokenRef.current) setSyncNonce((n) => n + 1)
          return undefined
        })
      }
    })
    return () => {
      unsubscribe?.()
    }
  }, [activeScope, attachScopeKey, projectId, sessionId])

  // Keep Utility LSP document overlays synced to active open documents (deduplicated)
  useEffect(() => {
    if (!activeScope || !current.leaseId || holdSync || syncNonce < 0) return undefined
    const activeLeaseId = current.leaseId
    const deduped: SyncedCodeDocument[] = []
    const seen = new Set<string>()
    for (const doc of documents) {
      if (!doc.relativePath || seen.has(doc.relativePath)) continue
      seen.add(doc.relativePath)
      deduped.push(doc)
      if (deduped.length >= 16) break
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled) return
      void window.pact
        .syncCodeIntelligenceDocuments?.({
          sessionId,
          leaseId: activeLeaseId,
          documents: deduped,
        })
        .catch(() => undefined)
    }, 30)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [activeScope, current.leaseId, documents, holdSync, sessionId, syncNonce])

  const reprobe = useCallback(
    async (options?: {
      readonly serverId?: string | undefined
      readonly refreshPath?: boolean | undefined
      readonly restart?: boolean | undefined
      readonly testHandshake?: boolean | undefined
    }): Promise<ReprobeCodeIntelligenceServerResult | undefined> => {
      if (!sessionId) return undefined
      const startToken = contextTokenRef.current
      const scopeKey = scopeKeyRef.current
      const startRevision = revisionRef.current
      const pushed = new Map<string, CodeServerStatus>()
      pushWatchersRef.current.add(pushed)
      reprobeInFlightRef.current += 1
      setReprobing(true)
      try {
        const res = await window.pact.reprobeCodeIntelligenceServer?.({
          sessionId,
          ...(options?.serverId ? { serverId: options.serverId } : {}),
          ...(options?.refreshPath ? { refreshPath: true } : {}),
          ...(options?.restart ? { restart: true } : {}),
          ...(options?.testHandshake ? { testHandshake: true } : {}),
        })
        if (res?.ok && startToken === contextTokenRef.current) {
          if (revisionRef.current === startRevision) {
            snapshotEpochRef.current += 1
            const nextStatuses = preserveNewerRuntimePushes(res.value.statuses, pushed)
            setScoped((prev) => ({
              ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
              statuses: nextStatuses,
            }))
          }
          if (options?.restart || options?.refreshPath) {
            setSyncNonce((n) => n + 1)
          }
          return res.value
        }
        return undefined
      } finally {
        pushWatchersRef.current.delete(pushed)
        reprobeInFlightRef.current = Math.max(0, reprobeInFlightRef.current - 1)
        if (reprobeInFlightRef.current === 0) setReprobing(false)
      }
    },
    [sessionId],
  )

  const configure = useCallback(
    async (
      input: ConfigureCodeServerDraft,
    ): Promise<{ ok: boolean; message?: string | undefined }> => {
      const startToken = contextTokenRef.current
      const scopeKey = attachScopeKey
      if (!revisionReadyRef.current && sessionId) {
        await refreshStatus(startToken, scopeKey)
        if (startToken !== contextTokenRef.current) return { ok: false }
      }
      const payload: ConfigureCodeIntelligenceServerInput = {
        ...input,
        expectedRevision: revisionRef.current,
      }
      const res = await window.pact.configureCodeIntelligenceServer?.(payload)
      if (startToken !== contextTokenRef.current) return { ok: false }
      if (res?.ok) {
        if (res.value.revision >= revisionRef.current) {
          revisionReadyRef.current = true
          revisionRef.current = res.value.revision
          setScoped((prev) => ({
            ...(prev.scopeKey === scopeKey ? prev : emptyScopedState(scopeKey)),
            settingsRevision: res.value.revision,
          }))
        }
        await refreshStatus(startToken, scopeKey)
        if (startToken === contextTokenRef.current) setSyncNonce((n) => n + 1)
        return { ok: true }
      }
      await refreshStatus(startToken, scopeKey)
      return {
        ok: false,
        message: res && !res.ok ? res.error.message : undefined,
      }
    },
    [attachScopeKey, refreshStatus, sessionId],
  )

  const serverForPath = useCallback(
    (relativePath: string | undefined): CodeServerStatus | undefined => {
      const id = matchServerIdForPath(relativePath, current.customServers, current.statuses)
      if (!id) return undefined
      return current.statuses.find((s) => s.serverId === id)
    },
    [current.customServers, current.statuses],
  )

  const isToastDismissed = useCallback(
    (serverId: string) => dismissedToasts.has(`${sessionId}:${serverId}`),
    [dismissedToasts, sessionId],
  )

  const dismissToast = useCallback(
    (serverId: string) => {
      setDismissedToasts((prev) => {
        const next = new Set(prev)
        next.add(`${sessionId}:${serverId}`)
        return next
      })
    },
    [sessionId],
  )

  return {
    leaseId: current.leaseId,
    projectId,
    workspaceGeneration: current.workspaceGeneration,
    statuses: current.statuses,
    customServers: current.customServers,
    settingsRevision: current.settingsRevision,
    loading: current.loading,
    reprobing,
    reprobe,
    configure,
    serverForPath,
    isToastDismissed,
    dismissToast,
  }
}
