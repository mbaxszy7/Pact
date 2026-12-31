import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  CodeServerStatus,
  CodeSourceKind,
  ConfigureCodeIntelligenceServerInput,
  CustomCodeServer,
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
    // Authoritatively take engineKind & compatibilityIssue from `next` (clearing stale compatibilityIssue
    // when a newer push transitions to healthy/ready without one) while preserving push-omitted host paths.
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

function mergeSnapshotWithPushes(
  nextStatuses: readonly CodeServerStatus[],
  pushedStatuses: ReadonlyMap<string, { epoch: number; status: CodeServerStatus }>,
  snapshotPushEpoch: number,
): readonly CodeServerStatus[] {
  const snapshotById = new Map(nextStatuses.map((item) => [item.serverId, item]))
  const newerPushes = [...pushedStatuses.values()]
    .filter((entry) => {
      if (entry.epoch <= snapshotPushEpoch) return false
      const snap = snapshotById.get(entry.status.serverId)
      // Never let a stale runtime ready/starting push clobber a non-runnable authoritative snapshot.
      if (snap && snap.availability !== 'builtin' && snap.availability !== 'available') {
        return false
      }
      return true
    })
    .map((entry) => entry.status)
  return newerPushes.length > 0 ? mergeCodeServerStatuses(nextStatuses, newerPushes) : nextStatuses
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
      // Only show Angular status on .html files when Angular is detected or configured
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
  const [leaseState, setLeaseState] = useState<
    { readonly scopeKey: string; readonly leaseId: string } | undefined
  >(undefined)
  const [workspaceGeneration, setWorkspaceGeneration] = useState<string | undefined>(undefined)
  const [statuses, setStatuses] = useState<readonly CodeServerStatus[]>([])
  const [customServers, setCustomServers] = useState<readonly CustomCodeServer[]>([])
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [syncNonce, setSyncNonce] = useState(0)
  const [loading, setLoading] = useState(false)
  const [reprobing, setReprobing] = useState(false)
  const [dismissedToasts, setDismissedToasts] = useState<ReadonlySet<string>>(() => new Set())
  const leaseRef = useRef<string | undefined>(undefined)
  const workspaceGenRef = useRef<string | undefined>(undefined)
  const revisionRef = useRef(0)
  const revisionInitializedRef = useRef(false)
  const statusSeqRef = useRef(0)
  const pushEpochRef = useRef(0)
  const pushedStatusesRef = useRef<Map<string, { epoch: number; status: CodeServerStatus }>>(
    new Map(),
  )
  const reprobeInFlightRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const attachScopeKey = `${activeHostKey}:${sessionId}:${workspaceIdentity}:${recoveryGeneration}`
  const leaseId =
    enabled && sessionId && !remoteDisconnected && leaseState?.scopeKey === attachScopeKey
      ? leaseState.leaseId
      : undefined

  const applyRevision = useCallback((nextRev: number) => {
    revisionInitializedRef.current = true
    if (nextRev >= revisionRef.current) {
      revisionRef.current = nextRev
      setSettingsRevision(nextRev)
    }
  }, [])

  // Attach / release Code Intelligence lease across workbench open, session switch, and host switch
  useEffect(() => {
    if (!enabled || !sessionId || !activeHostKey || remoteDisconnected || !attachScopeKey) {
      leaseRef.current = undefined
      workspaceGenRef.current = undefined
      return undefined
    }
    let cancelled = false
    let activeLease: string | undefined
    const scopeKey = attachScopeKey
    revisionInitializedRef.current = false
    revisionRef.current = 0
    workspaceGenRef.current = undefined
    pushedStatusesRef.current.clear()

    void (async () => {
      setLoading(true)
      setLeaseState(undefined)
      try {
        const attachRes = await window.pact.attachCodeIntelligence?.({ sessionId })
        if (cancelled) {
          if (attachRes?.ok) {
            void window.pact.releaseCodeIntelligence?.({ leaseId: attachRes.value.leaseId })
          }
          return
        }
        if (!attachRes?.ok) {
          setLeaseState(undefined)
          return
        }
        activeLease = attachRes.value.leaseId
        leaseRef.current = activeLease
        workspaceGenRef.current = attachRes.value.workspaceGeneration
        setLeaseState({ scopeKey, leaseId: activeLease })
        setWorkspaceGeneration(attachRes.value.workspaceGeneration)
        setStatuses(attachRes.value.statuses)

        const reqSeq = ++statusSeqRef.current
        const snapshotPushEpoch = pushEpochRef.current
        const statusRes = await window.pact.getCodeIntelligenceStatus?.({
          sessionId,
          leaseId: activeLease,
        })
        if (!cancelled && statusRes?.ok && reqSeq === statusSeqRef.current) {
          workspaceGenRef.current = statusRes.value.workspaceGeneration
          setWorkspaceGeneration(statusRes.value.workspaceGeneration)
          if (statusRes.value.settingsRevision >= revisionRef.current) {
            revisionInitializedRef.current = true
            revisionRef.current = statusRes.value.settingsRevision
            setSettingsRevision(statusRes.value.settingsRevision)
            setStatuses(
              mergeSnapshotWithPushes(
                statusRes.value.statuses,
                pushedStatusesRef.current,
                snapshotPushEpoch,
              ),
            )
            setCustomServers(statusRes.value.customServers)
          }
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      statusSeqRef.current += 1
      const toRelease = activeLease ?? leaseRef.current
      leaseRef.current = undefined
      workspaceGenRef.current = undefined
      if (toRelease) {
        void window.pact.releaseCodeIntelligence?.({ leaseId: toRelease }).catch(() => undefined)
      }
    }
  }, [activeHostKey, attachScopeKey, enabled, remoteDisconnected, sessionId])

  // Subscribe to backend phase/settings change pushes
  useEffect(() => {
    if (!enabled || !sessionId) return undefined
    let cancelled = false
    const unsubscribe = window.pact.onCodeIntelligenceChanged?.((event) => {
      if (cancelled) return
      if (event.sessionId && event.sessionId !== sessionId) return
      if (event.projectId && event.projectId !== projectId) return
      if (event.workspaceGeneration) {
        if (!workspaceGenRef.current || event.workspaceGeneration !== workspaceGenRef.current) {
          return
        }
      }
      if (event.statuses && event.statuses.length > 0) {
        const nextEpoch = ++pushEpochRef.current
        for (const item of event.statuses) {
          pushedStatusesRef.current.set(item.serverId, { epoch: nextEpoch, status: item })
        }
        setStatuses((prev) => mergeCodeServerStatuses(prev, event.statuses!))
      }
      if (event.settingsRevision !== undefined && event.settingsRevision >= revisionRef.current) {
        applyRevision(event.settingsRevision)
        const reqSeq = ++statusSeqRef.current
        const snapshotPushEpoch = pushEpochRef.current
        // Refresh full status snapshot when settings revision changes
        void window.pact
          .getCodeIntelligenceStatus?.({ sessionId, leaseId: leaseRef.current })
          .then((res) => {
            if (cancelled || !res?.ok || reqSeq !== statusSeqRef.current) return undefined
            if (res.value.settingsRevision < revisionRef.current) return undefined
            applyRevision(res.value.settingsRevision)
            setStatuses(
              mergeSnapshotWithPushes(
                res.value.statuses,
                pushedStatusesRef.current,
                snapshotPushEpoch,
              ),
            )
            setCustomServers(res.value.customServers)
            setSyncNonce((n) => n + 1)
            return undefined
          })
          .catch(() => undefined)
      }
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [applyRevision, enabled, projectId, sessionId])

  // Keep Utility LSP document overlays synced to active open documents (deduplicated)
  useEffect(() => {
    if (!enabled || !leaseId || !sessionId || holdSync || syncNonce < 0) return undefined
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
          leaseId,
          documents: deduped,
        })
        .catch(() => undefined)
    }, 30)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [documents, enabled, holdSync, leaseId, sessionId, syncNonce])

  const reprobe = useCallback(
    async (options?: {
      readonly serverId?: string | undefined
      readonly refreshPath?: boolean | undefined
      readonly restart?: boolean | undefined
      readonly testHandshake?: boolean | undefined
    }): Promise<ReprobeCodeIntelligenceServerResult | undefined> => {
      if (!sessionId) return undefined
      const reqSeq = ++statusSeqRef.current
      const snapshotPushEpoch = pushEpochRef.current
      const startSessionId = sessionId
      reprobeInFlightRef.current += 1
      setReprobing(true)
      try {
        const res = await window.pact.reprobeCodeIntelligenceServer?.({
          sessionId: startSessionId,
          ...(options?.serverId ? { serverId: options.serverId } : {}),
          ...(options?.refreshPath ? { refreshPath: true } : {}),
          ...(options?.restart ? { restart: true } : {}),
          ...(options?.testHandshake ? { testHandshake: true } : {}),
        })
        if (res?.ok && mountedRef.current && reqSeq === statusSeqRef.current) {
          if (options?.restart || options?.refreshPath) {
            for (const item of res.value.statuses) {
              if (
                (!options.serverId || item.serverId === options.serverId) &&
                (item.phase === 'idle' ||
                  (item.availability !== 'builtin' && item.availability !== 'available'))
              ) {
                pushedStatusesRef.current.delete(item.serverId)
              }
            }
          }
          setStatuses(
            mergeSnapshotWithPushes(
              res.value.statuses,
              pushedStatusesRef.current,
              snapshotPushEpoch,
            ),
          )
          if (options?.restart || options?.refreshPath) {
            setSyncNonce((n) => n + 1)
          }
          return res.value
        }
        return undefined
      } finally {
        reprobeInFlightRef.current = Math.max(0, reprobeInFlightRef.current - 1)
        if (mountedRef.current && reprobeInFlightRef.current === 0) {
          setReprobing(false)
        }
      }
    },
    [sessionId],
  )

  const configure = useCallback(
    async (
      input: ConfigureCodeServerDraft,
    ): Promise<{ ok: boolean; message?: string | undefined }> => {
      if (!revisionInitializedRef.current && sessionId) {
        const preReqSeq = ++statusSeqRef.current
        const prePushEpoch = pushEpochRef.current
        const preStatus = await window.pact
          .getCodeIntelligenceStatus?.({ sessionId, leaseId: leaseRef.current })
          .catch(() => undefined)
        if (preStatus?.ok && mountedRef.current && preReqSeq === statusSeqRef.current) {
          applyRevision(preStatus.value.settingsRevision)
          setStatuses(
            mergeSnapshotWithPushes(
              preStatus.value.statuses,
              pushedStatusesRef.current,
              prePushEpoch,
            ),
          )
          setCustomServers(preStatus.value.customServers)
        }
      }
      const payload: ConfigureCodeIntelligenceServerInput = {
        ...input,
        expectedRevision: revisionRef.current,
      }
      const res = await window.pact.configureCodeIntelligenceServer?.(payload)
      if (res?.ok) {
        applyRevision(res.value.revision)
        const reqSeq = ++statusSeqRef.current
        const snapshotPushEpoch = pushEpochRef.current
        const refreshed = await window.pact
          .getCodeIntelligenceStatus?.({ sessionId, leaseId: leaseRef.current })
          .catch(() => undefined)
        if (refreshed?.ok && mountedRef.current && reqSeq === statusSeqRef.current) {
          if (refreshed.value.settingsRevision >= revisionRef.current) {
            applyRevision(refreshed.value.settingsRevision)
            setStatuses(
              mergeSnapshotWithPushes(
                refreshed.value.statuses,
                pushedStatusesRef.current,
                snapshotPushEpoch,
              ),
            )
            setCustomServers(refreshed.value.customServers)
          }
        }
        if (mountedRef.current) setSyncNonce((n) => n + 1)
        return { ok: true }
      }
      // Refresh revision on CAS conflict so next retry succeeds cleanly
      const reqSeq = ++statusSeqRef.current
      const snapshotPushEpoch = pushEpochRef.current
      const statusRes = await window.pact
        .getCodeIntelligenceStatus?.({ sessionId, leaseId: leaseRef.current })
        .catch(() => undefined)
      if (statusRes?.ok && mountedRef.current && reqSeq === statusSeqRef.current) {
        applyRevision(statusRes.value.settingsRevision)
        setStatuses(
          mergeSnapshotWithPushes(
            statusRes.value.statuses,
            pushedStatusesRef.current,
            snapshotPushEpoch,
          ),
        )
        setCustomServers(statusRes.value.customServers)
      }
      return {
        ok: false,
        message: res && !res.ok ? res.error.message : undefined,
      }
    },
    [applyRevision, sessionId],
  )

  const serverForPath = useCallback(
    (relativePath: string | undefined): CodeServerStatus | undefined => {
      const id = matchServerIdForPath(relativePath, customServers, statuses)
      if (!id) return undefined
      return statuses.find((s) => s.serverId === id)
    },
    [customServers, statuses],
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
    leaseId,
    projectId,
    workspaceGeneration,
    statuses,
    customServers,
    settingsRevision,
    loading,
    reprobing,
    reprobe,
    configure,
    serverForPath,
    isToastDismissed,
    dismissToast,
  }
}
