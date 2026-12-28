import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  isRuntimeAgentEnabled,
  resolveConfiguredAgents,
  type AppError,
  type AppInfo,
  type CollaborationSession,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type Project,
  type ProjectCatalogState,
  type RuntimeAgentId,
  type RuntimePreparation,
  type SessionCreateWorktreeInput,
  type SessionSettingsEditorState,
} from '@pact/contracts'

import type { SettingsPage } from '../components/workspace/SettingsNavigation'
import type {
  QuickCreatingTarget,
  SessionCreateOptions,
  SessionWorkspaceFlow,
} from '../components/workspace/useSessionWorkspace'

export type { QuickCreatingTarget }

import { localizeAppError } from '../components/runtime-preparation/runtime-cli-format'
import { useDefaultSessionSettings } from '../components/settings/session/useDefaultSessionSettings'
import { sessionScope } from '../components/workspace/session-catalog-cache'
import { useI18n } from '../i18n/LocaleProvider'
import {
  defaultSessionSettingsQueryKeys,
  foundationQueryKeys,
  projectCatalogQueryKeys,
  unwrapRpcResult,
} from '../query-client'
import { isWebClientEnvironment } from './client-environment'

export interface RuntimePreparationFlow {
  appInfo: AppInfo | undefined
  preparation: RuntimePreparation | undefined
  localPreparation: RuntimePreparation | undefined
  localLoading: boolean
  localLoadError: string | undefined
  activeRemoteLoading: boolean
  activeRemoteLoadError: string | undefined
  workspaceBootstrapped: boolean
  loading: boolean
  preparationError: string | undefined
  actionError: AppError | undefined
  clearActionError: () => void
  readyAgentSet: Set<RuntimeAgentId>
  showFirstUseDefaults: boolean
  setShowFirstUseDefaults: React.Dispatch<React.SetStateAction<boolean>>
  choosingAgent: RuntimeAgentId | undefined
  togglingAgent: RuntimeAgentId | undefined
  resettingAgent: RuntimeAgentId | undefined
  checkingAgents: ReadonlySet<RuntimeAgentId>
  refreshingAll: boolean
  recheckSinceIso: string | undefined
  chooseRuntimeExecutable: (agentId: RuntimeAgentId) => Promise<void>
  resetRuntimeExecutablePath: (agentId: RuntimeAgentId) => Promise<void>
  setRuntimeAgentEnabled: (agentId: RuntimeAgentId, enabled: boolean) => Promise<void>
  recheckLocalAgents: (options?: {
    agentIds?: RuntimeAgentId[] | undefined
    refreshShellPath?: boolean | undefined
  }) => Promise<void>
  retryLocalHydration: () => Promise<unknown>
  refetchRuntimePreparation: () => Promise<unknown>
  defaultSessionSettings: ReturnType<typeof useDefaultSessionSettings>
  saveDefaultSessionSettings: (
    nextSettings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ) => Promise<void>
}

export function useRuntimePreparationFlow({
  settingsPage,
  activeHostKey = 'local',
  hostResolved = true,
  editingLocalProjectDefaults = false,
  getFocusRelevantAgents,
}: {
  settingsPage: SettingsPage
  activeHostKey?: string | undefined
  hostResolved?: boolean | undefined
  editingLocalProjectDefaults?: boolean | undefined
  getFocusRelevantAgents?: (() => readonly RuntimeAgentId[] | undefined) | undefined
}): RuntimePreparationFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const [showFirstUseDefaults, setShowFirstUseDefaults] = useState(false)
  const [choosingAgent, setChoosingAgent] = useState<RuntimeAgentId | undefined>()
  const [togglingAgent, setTogglingAgent] = useState<RuntimeAgentId | undefined>()
  const [resettingAgent, setResettingAgent] = useState<RuntimeAgentId | undefined>()
  const [checkingAgents, setCheckingAgents] = useState<ReadonlySet<RuntimeAgentId>>(() => new Set())
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [recheckSinceIso, setRecheckSinceIso] = useState<string | undefined>()
  const [firstUseProbing, setFirstUseProbing] = useState(false)
  const [firstUseProbeError, setFirstUseProbeError] = useState<AppError | undefined>()
  const [actionError, setActionError] = useState<AppError | undefined>()
  const forceNextRuntimeRefreshRef = useRef(false)
  const focusLiveCheckRef = useRef(false)
  const pendingFocusScopeRef = useRef<readonly RuntimeAgentId[] | undefined>(undefined)
  const firstUseProbeLaunchedRef = useRef(false)
  const showFirstUseDefaultsRef = useRef(showFirstUseDefaults)
  const firstUseProbingRef = useRef(firstUseProbing)
  const explicitLocalOpActiveRef = useRef(false)
  const localWriteSeqRef = useRef(0)
  const isWeb = isWebClientEnvironment()
  const lastHostKeyRef = useRef(activeHostKey)
  const hostEpochRef = useRef(0)
  const isRemoteHost = activeHostKey.startsWith('remote:')
  const isRemoteHostRef = useRef(isRemoteHost)
  useLayoutEffect(() => {
    showFirstUseDefaultsRef.current = showFirstUseDefaults
    firstUseProbingRef.current = firstUseProbing
    isRemoteHostRef.current = isRemoteHost
    explicitLocalOpActiveRef.current = Boolean(
      refreshingAll || checkingAgents.size > 0 || choosingAgent || togglingAgent || resettingAgent,
    )
  }, [
    checkingAgents.size,
    choosingAgent,
    firstUseProbing,
    isRemoteHost,
    refreshingAll,
    resettingAgent,
    showFirstUseDefaults,
    togglingAgent,
  ])
  useLayoutEffect(() => {
    if (lastHostKeyRef.current !== activeHostKey) {
      lastHostKeyRef.current = activeHostKey
      hostEpochRef.current += 1
      forceNextRuntimeRefreshRef.current = false
      focusLiveCheckRef.current = false
      pendingFocusScopeRef.current = undefined
      firstUseProbeLaunchedRef.current = false
    }
  }, [activeHostKey])
  const getFocusRelevantAgentsRef = useRef(getFocusRelevantAgents)
  useEffect(() => {
    getFocusRelevantAgentsRef.current = getFocusRelevantAgents
  }, [getFocusRelevantAgents])
  const remotePreparationQueryKey = useMemo(
    () =>
      isRemoteHost
        ? ([...foundationQueryKeys.runtimePreparation, activeHostKey] as const)
        : ([...foundationQueryKeys.runtimePreparation, '__inactive_remote__'] as const),
    [activeHostKey, isRemoteHost],
  )
  const activePreparationQueryKey = isRemoteHost
    ? remotePreparationQueryKey
    : foundationQueryKeys.runtimePreparation

  const commitLocalPreparation = useCallback(
    (seq: number, value: RuntimePreparation): void => {
      if (seq === localWriteSeqRef.current) {
        queryClient.setQueryData<RuntimePreparation>(foundationQueryKeys.runtimePreparation, value)
      } else {
        void queryClient.invalidateQueries({
          queryKey: foundationQueryKeys.runtimePreparation,
          exact: true,
        })
      }
    },
    [queryClient],
  )

  const appInfoQuery = useQuery({
    queryKey: foundationQueryKeys.appInfo,
    queryFn: async () => unwrapRpcResult(await window.pact.getAppInfo()),
    staleTime: Number.POSITIVE_INFINITY,
  })

  // Sole TanStack Query owner for local readiness (`foundationQueryKeys.runtimePreparation`).
  // Never mounts a second observer on this key so `query.options.queryFn` is never overwritten.
  const localPreparationQuery = useQuery({
    queryKey: foundationQueryKeys.runtimePreparation,
    enabled:
      !isWeb &&
      hostResolved &&
      (!isRemoteHost ||
        settingsPage === 'agent-clis' ||
        settingsPage === 'session-defaults' ||
        editingLocalProjectDefaults),
    queryFn: async () => {
      if (isRemoteHostRef.current) {
        return unwrapRpcResult(
          await window.pact.getRuntimePreparation({ cachedOnly: true, targetHostKey: 'local' }),
        )
      }
      const startEpoch = hostEpochRef.current
      const forceRefresh = forceNextRuntimeRefreshRef.current
      forceNextRuntimeRefreshRef.current = false
      const focusLiveCheck = focusLiveCheckRef.current
      focusLiveCheckRef.current = false
      const focusScope = pendingFocusScopeRef.current
      pendingFocusScopeRef.current = undefined
      const result = await window.pact.getRuntimePreparation(
        forceRefresh
          ? { forceRefresh: true, refreshShellPath: true, expectedHostKey: 'local' }
          : focusLiveCheck
            ? { expectedHostKey: 'local' }
            : focusScope && focusScope.length > 0
              ? { scopeAgents: [...focusScope], expectedHostKey: 'local' }
              : { cachedOnly: true, expectedHostKey: 'local' },
      )
      if (hostEpochRef.current !== startEpoch) {
        throw new Error('Active host changed during readiness read.')
      }
      return unwrapRpcResult(result)
    },
    retry: 0,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  })

  // Sole TanStack Query owner for the active remote host's readiness (`[..., activeHostKey]`).
  const remotePreparationQuery = useQuery({
    queryKey: remotePreparationQueryKey,
    enabled: hostResolved && isRemoteHost,
    queryFn: async () => {
      const startEpoch = hostEpochRef.current
      const expectedHostKey = activeHostKey
      const forceRefresh = forceNextRuntimeRefreshRef.current
      forceNextRuntimeRefreshRef.current = false
      const result = await window.pact.getRuntimePreparation(
        forceRefresh ? { forceRefresh: true, expectedHostKey } : { expectedHostKey },
      )
      if (hostEpochRef.current !== startEpoch) {
        throw new Error('Active host changed during readiness read.')
      }
      return unwrapRpcResult(result)
    },
    retry: 0,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  })

  const prevRemoteHostRef = useRef(isRemoteHost)

  // Deterministic local readiness resync when returning from a remote host across any open window,
  // or when opening local Agent CLIs settings while viewing a remote workspace (whose Main router
  // buffers local invalidation pushes until local becomes active again).
  useEffect(() => {
    const returnedToLocal = prevRemoteHostRef.current && !isRemoteHost
    prevRemoteHostRef.current = isRemoteHost
    if (!isWeb && returnedToLocal && hostResolved) {
      void queryClient.invalidateQueries({
        queryKey: foundationQueryKeys.runtimePreparation,
        exact: true,
      })
    }
  }, [hostResolved, isRemoteHost, isWeb, queryClient])

  useEffect(() => {
    if (!isWeb && isRemoteHost && hostResolved && settingsPage === 'agent-clis') {
      void queryClient.invalidateQueries({
        queryKey: foundationQueryKeys.runtimePreparation,
        exact: true,
      })
    }
  }, [hostResolved, isRemoteHost, isWeb, queryClient, settingsPage])

  // Zero-polling readiness sync: invalidate ONLY the active host's exact RuntimePreparation query
  // when local Utility or the active remote Host pushes a readiness invalidation. On local host,
  // re-reading uses cachedOnly:true (0ms) so streaming per-CLI updates arrive without spawning extra probes.
  useEffect(() => {
    if (!hostResolved || typeof window.pact?.onRuntimePreparationInvalidated !== 'function') {
      return undefined
    }
    return window.pact.onRuntimePreparationInvalidated(() => {
      void queryClient.invalidateQueries({ queryKey: activePreparationQueryKey, exact: true })
    })
  }, [activePreparationQueryKey, hostResolved, queryClient])

  const localPreparation = localPreparationQuery.data
  const workspaceBootstrapped = isWeb ? hostResolved : localPreparation?.firstUse === false

  // Streaming first-use onboarding: initial cachedOnly read opens onboarding instantly with stale
  // placeholders; launch one non-blocking live probe whose per-CLI completions stream via
  // onRuntimePreparationInvalidated so Continue unlocks as soon as any single CLI is ready.
  const needsFirstUseLiveProbe =
    !isWeb &&
    !isRemoteHost &&
    hostResolved &&
    localPreparation?.firstUse === true &&
    localPreparation.agents.some((agent) => agent.stale === true || agent.checking === true)
  useEffect(() => {
    if (localPreparation?.firstUse === false) {
      firstUseProbeLaunchedRef.current = false
      return
    }
    if (!needsFirstUseLiveProbe || firstUseProbeLaunchedRef.current) return
    firstUseProbeLaunchedRef.current = true
    const startEpoch = hostEpochRef.current
    const seq = ++localWriteSeqRef.current
    void (async () => {
      await Promise.resolve()
      if (hostEpochRef.current !== startEpoch) {
        firstUseProbeLaunchedRef.current = false
        return
      }
      setFirstUseProbing(true)
      setFirstUseProbeError(undefined)
      try {
        const result = await window.pact.getRuntimePreparation({ expectedHostKey: 'local' })
        if (hostEpochRef.current !== startEpoch) {
          firstUseProbeLaunchedRef.current = false
          return
        }
        if (result.ok) {
          commitLocalPreparation(seq, result.value)
        } else {
          setFirstUseProbeError(result.error)
        }
      } catch (error) {
        if (hostEpochRef.current !== startEpoch) {
          firstUseProbeLaunchedRef.current = false
          return
        }
        setFirstUseProbeError({
          code: 'INTERNAL',
          message:
            error instanceof Error ? error.message : 'Runtime preparation could not be completed.',
          ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
        })
      } finally {
        setFirstUseProbing(false)
      }
    })()
  }, [commitLocalPreparation, localPreparation?.firstUse, needsFirstUseLiveProbe])

  // Event-driven focus recovery: on window focus, pass `scopeAgents` for the active workspace's
  // required agents (or defaultConfiguredAgents when no session is open) so Utility performs O(1)
  // fs.stat fingerprint checks on ready CLIs (catching binary downgrades/upgrades) and re-probes
  // only degraded active-workspace CLIs — spawning ZERO cold subprocesses for disabled or idle CLIs.
  useEffect(() => {
    if (isWeb) return undefined
    const onFocus = (): void => {
      if (document.hidden || isRemoteHost || !hostResolved) return
      if (
        showFirstUseDefaultsRef.current ||
        firstUseProbingRef.current ||
        explicitLocalOpActiveRef.current
      ) {
        return
      }
      if (
        queryClient.isFetching({
          queryKey: foundationQueryKeys.runtimePreparation,
          exact: true,
        }) > 0
      ) {
        return
      }
      const state = queryClient.getQueryState<RuntimePreparation>(
        foundationQueryKeys.runtimePreparation,
      )
      const data = state?.data
      if (state?.status === 'error' || data?.firstUse === true) {
        pendingFocusScopeRef.current = undefined
        focusLiveCheckRef.current = true
      } else {
        const focusScope = getFocusRelevantAgentsRef.current?.() ?? data?.defaultConfiguredAgents
        if (!focusScope || focusScope.length === 0) return
        pendingFocusScopeRef.current = focusScope
      }
      void queryClient.refetchQueries(
        { queryKey: foundationQueryKeys.runtimePreparation, exact: true, type: 'active' },
        { cancelRefetch: false },
      )
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [hostResolved, isRemoteHost, isWeb, queryClient])

  const firstUseReadyAgents = useMemo(() => {
    if (!showFirstUseDefaults || !localPreparation?.firstUse) return undefined
    const ready = localPreparation.agents
      .filter((agent) => isRuntimeAgentEnabled(agent) && agent.state === 'ready')
      .map((agent) => agent.agentId)
    return ready.length > 0 ? ready : undefined
  }, [localPreparation, showFirstUseDefaults])

  const defaultSessionSettings = useDefaultSessionSettings(
    !isWeb && (showFirstUseDefaults || settingsPage === 'session-defaults'),
    firstUseReadyAgents,
  )

  const chooseRuntimeExecutable = async (agentId: RuntimeAgentId): Promise<void> => {
    if (choosingAgent) return
    setChoosingAgent(agentId)
    setActionError(undefined)
    await queryClient.cancelQueries({
      queryKey: foundationQueryKeys.runtimePreparation,
      exact: true,
    })
    const seq = ++localWriteSeqRef.current
    try {
      const result = await window.pact.chooseRuntimeExecutable(agentId)
      if (result.ok) {
        commitLocalPreparation(seq, result.value)
      } else {
        setActionError(result.error)
        await queryClient.invalidateQueries({
          queryKey: foundationQueryKeys.runtimePreparation,
          exact: true,
        })
      }
    } catch (error) {
      setActionError({
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : 'Failed to choose executable.',
        ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
      })
    } finally {
      setChoosingAgent(undefined)
    }
  }

  const resetRuntimeExecutablePath = async (agentId: RuntimeAgentId): Promise<void> => {
    if (resettingAgent || typeof window.pact.resetRuntimeExecutablePath !== 'function') return
    setResettingAgent(agentId)
    setActionError(undefined)
    await queryClient.cancelQueries({
      queryKey: foundationQueryKeys.runtimePreparation,
      exact: true,
    })
    const seq = ++localWriteSeqRef.current
    try {
      const result = await window.pact.resetRuntimeExecutablePath({ agentId })
      if (result.ok) {
        commitLocalPreparation(seq, result.value)
      } else {
        setActionError(result.error)
      }
    } catch (error) {
      setActionError({
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : 'Failed to reset executable path.',
        ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
      })
    } finally {
      setResettingAgent(undefined)
    }
  }

  const recheckLocalAgents = async (options?: {
    agentIds?: RuntimeAgentId[] | undefined
    refreshShellPath?: boolean | undefined
  }): Promise<void> => {
    const targetIds = options?.agentIds
    const isSubset = Boolean(targetIds && targetIds.length > 0)
    if (isSubset) {
      if (refreshingAll || targetIds!.some((id) => checkingAgents.has(id))) return
      setCheckingAgents((current) => new Set([...current, ...targetIds!]))
    } else {
      if (refreshingAll) return
      setRefreshingAll(true)
      setRecheckSinceIso(new Date().toISOString())
    }
    setActionError(undefined)
    setFirstUseProbeError(undefined)
    await queryClient.cancelQueries({
      queryKey: foundationQueryKeys.runtimePreparation,
      exact: true,
    })
    const seq = ++localWriteSeqRef.current
    try {
      const result = await window.pact.getRuntimePreparation({
        targetHostKey: 'local',
        forceRefresh: true,
        refreshShellPath: options?.refreshShellPath ?? true,
        ...(isSubset ? { agentIds: targetIds } : {}),
      })
      if (result.ok) {
        commitLocalPreparation(seq, result.value)
      } else {
        setActionError(result.error)
      }
    } catch (error) {
      setActionError({
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : 'Failed to recheck Agent CLIs.',
        ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
      })
    } finally {
      if (isSubset) {
        setCheckingAgents((current) => {
          const next = new Set(current)
          for (const id of targetIds!) next.delete(id)
          return next
        })
      } else {
        setRefreshingAll(false)
        setRecheckSinceIso(undefined)
      }
    }
  }

  const setRuntimeAgentEnabled = async (
    agentId: RuntimeAgentId,
    enabled: boolean,
  ): Promise<void> => {
    if (togglingAgent || typeof window.pact.setRuntimeAgentEnabled !== 'function') return
    setTogglingAgent(agentId)
    setActionError(undefined)
    await queryClient.cancelQueries({
      queryKey: foundationQueryKeys.runtimePreparation,
      exact: true,
    })
    const seq = ++localWriteSeqRef.current
    let needsRemoteScopeConvergence = false
    try {
      const result = await window.pact.setRuntimeAgentEnabled({ agentId, enabled })
      if (result.ok) {
        commitLocalPreparation(seq, result.value)
        void queryClient.invalidateQueries({
          queryKey: defaultSessionSettingsQueryKeys.editor,
        })
        // While a remote workspace is active (including if the user switched to remote while this
        // toggle was in flight), ActiveHostRouter buffers local invalidation pushes; converge a
        // newly re-enabled local CLI directly so the settings card never stays stuck at Checking.
        if (
          isRemoteHostRef.current &&
          enabled &&
          result.value.agents.some((agent) => agent.agentId === agentId && agent.checking === true)
        ) {
          needsRemoteScopeConvergence = true
        }
      } else {
        setActionError(result.error)
      }
    } catch (error) {
      setActionError({
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : 'Failed to update Agent CLI setting.',
        ...(error instanceof Error ? {} : { messageKey: 'agent_clis.err.action_failed' }),
      })
    } finally {
      setTogglingAgent(undefined)
    }
    if (needsRemoteScopeConvergence) {
      await recheckLocalAgents({ agentIds: [agentId], refreshShellPath: false })
    }
  }

  const activeQuery = isRemoteHost ? remotePreparationQuery : localPreparationQuery
  const preparation = activeQuery.data
  const readyAgentSet = new Set<RuntimeAgentId>(
    preparation?.agents
      .filter((agent) => isRuntimeAgentEnabled(agent) && agent.state === 'ready')
      .map((agent) => agent.agentId) ?? [],
  )
  const effectiveFirstUseProbing = localPreparation?.firstUse === true && firstUseProbing
  const effectiveFirstUseProbeError =
    localPreparation?.firstUse === true ? firstUseProbeError : undefined
  const activeRemoteLoading = isRemoteHost && remotePreparationQuery.isFetching
  const activeRemoteLoadError = isRemoteHost
    ? localizeAppError(remotePreparationQuery.error ?? undefined, tKey, t)
    : undefined
  const preparationError = isRemoteHost
    ? activeRemoteLoadError
    : (localizeAppError(effectiveFirstUseProbeError, tKey, t) ??
      localizeAppError(localPreparationQuery.error ?? undefined, tKey, t))
  const effectiveActionError = actionError ?? effectiveFirstUseProbeError
  const localLoading = localPreparationQuery.isFetching
  const localLoadError = localizeAppError(localPreparationQuery.error ?? undefined, tKey, t)

  const saveDefaultSessionSettings = async (
    nextSettings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ): Promise<void> => {
    if (!(await defaultSessionSettings.save(nextSettings, options))) return
    ++localWriteSeqRef.current
    const currentLocal = queryClient.getQueryData<RuntimePreparation>(
      foundationQueryKeys.runtimePreparation,
    )
    if (currentLocal?.firstUse) {
      await queryClient.refetchQueries({
        queryKey: foundationQueryKeys.runtimePreparation,
        exact: true,
      })
      setShowFirstUseDefaults(false)
    } else {
      queryClient.setQueryData<RuntimePreparation>(
        foundationQueryKeys.runtimePreparation,
        (current) =>
          current
            ? { ...current, defaultConfiguredAgents: resolveConfiguredAgents(nextSettings) }
            : current,
      )
    }
  }

  return {
    appInfo: appInfoQuery.data,
    preparation,
    localPreparation,
    localLoading,
    localLoadError,
    activeRemoteLoading,
    activeRemoteLoadError,
    workspaceBootstrapped,
    loading: !hostResolved || activeQuery.isFetching || effectiveFirstUseProbing || refreshingAll,
    preparationError,
    actionError: effectiveActionError,
    clearActionError: () => {
      setActionError(undefined)
      setFirstUseProbeError(undefined)
    },
    readyAgentSet,
    showFirstUseDefaults,
    setShowFirstUseDefaults,
    choosingAgent,
    togglingAgent,
    resettingAgent,
    checkingAgents,
    refreshingAll,
    recheckSinceIso,
    chooseRuntimeExecutable,
    resetRuntimeExecutablePath,
    setRuntimeAgentEnabled,
    recheckLocalAgents,
    retryLocalHydration: () =>
      isWeb ? Promise.resolve(undefined) : localPreparationQuery.refetch(),
    refetchRuntimePreparation: () => {
      if (!isRemoteHost) {
        return isWeb ? Promise.resolve(undefined) : recheckLocalAgents({ refreshShellPath: true })
      }
      forceNextRuntimeRefreshRef.current = true
      return remotePreparationQuery.refetch()
    },
    defaultSessionSettings,
    saveDefaultSessionSettings,
  }
}

interface StartSessionCreationOptions {
  forceForm?: boolean | undefined
  targetHostKey?: string | undefined
  targetProject?: Project | undefined
  preAcquiredEpoch?: number | undefined
  preAcquiredQuickLock?: boolean | undefined
  releaseAdmission?: (() => void) | undefined
}

export interface SessionSettingsFlow {
  creatingProjectId: string | undefined
  creatingGroupId: string | undefined
  creatingTargetHostKey: string
  quickCreating: QuickCreatingTarget | undefined
  creationEditorState: DefaultSessionSettingsEditorState | undefined
  creationLoading: boolean
  sessionSettingsEditorState: SessionSettingsEditorState | undefined
  setSessionSettingsEditorState: React.Dispatch<
    React.SetStateAction<SessionSettingsEditorState | undefined>
  >
  sessionSettingsLoading: boolean
  sessionSettingsOpen: boolean
  sessionSettingsNavigationToken: number
  setSessionSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>
  acquireRemoteCreationAdmission: (
    target: QuickCreatingTarget,
    isQuickCreate: boolean,
  ) => { readonly epoch: number; readonly release: () => void } | undefined
  startSessionCreation: (
    projectId: string,
    groupId?: string,
    options?: StartSessionCreationOptions,
  ) => Promise<void>
  cancelSessionCreation: () => void
  createSession: (
    projectId: string,
    nextSettings: DefaultSessionSettings,
    worktree?: SessionCreateWorktreeInput,
    options?: SessionCreateOptions,
  ) => Promise<void>
  openSessionSettings: (sessionId: string) => Promise<void>
  saveSessionSettings: (
    sessionId: string,
    nextSettings: DefaultSessionSettings,
    stopReadOnlyRoleIds?: string[],
  ) => Promise<void>
  clearCreationState: () => void
  clearSessionSettingsState: () => void
  syncOpenSession: (hostKey: string, updated: CollaborationSession) => void
}

export function useSessionSettingsFlow({
  sessionWorkspace,
  userSelectionEpochRef,
  beginUserSelection,
  requestSessionLocation,
  recordSessionOpened,
  setSelectedProjectId,
  setSelectedSessionId,
  setSettingsPage,
  setNativeAttentionOpen,
  onPrepareCreation,
  onPrepareSessionSettings,
  onNotice,
  remoteContext,
}: {
  sessionWorkspace: SessionWorkspaceFlow
  userSelectionEpochRef: React.RefObject<number>
  beginUserSelection: () => number
  requestSessionLocation: (projectId: string, sessionId: string) => void
  recordSessionOpened: (sessionId: string, openingId: string) => void
  setSelectedProjectId: React.Dispatch<React.SetStateAction<string | undefined>>
  setSelectedSessionId: React.Dispatch<React.SetStateAction<string | undefined>>
  setSettingsPage: React.Dispatch<React.SetStateAction<SettingsPage>>
  setNativeAttentionOpen: React.Dispatch<React.SetStateAction<boolean>>
  onPrepareCreation: () => void
  onPrepareSessionSettings: () => void
  onNotice?: (message: string) => void
  remoteContext?: {
    readonly activeHostKey: string
    readonly getActiveHostKey?: (() => string) | undefined
    readonly isRemoteActive: boolean
    readonly remoteProjects: readonly Project[]
    readonly onRemoteSessionCreated: (session: CollaborationSession, hostId?: string) => void
    readonly onRemoteGroupReveal?: (hostId: string, projectId: string, groupId: string) => void
    readonly onRemoteProjectDefaultsReset?: (hostId: string, projectId: string) => void
  }
}): SessionSettingsFlow {
  const queryClient = useQueryClient()
  const remoteContextRef = useRef(remoteContext)
  useLayoutEffect(() => {
    remoteContextRef.current = remoteContext
  }, [remoteContext])
  const [creatingProjectId, setCreatingProjectId] = useState<string | undefined>()
  const [creatingGroupId, setCreatingGroupId] = useState<string | undefined>()
  const [creatingTargetHostKey, setCreatingTargetHostKey] = useState<string>('local')
  const [quickCreating, setQuickCreating] = useState<QuickCreatingTarget | undefined>()
  const quickCreatingRef = useRef(false)
  const [creationEditorState, setCreationEditorState] = useState<
    DefaultSessionSettingsEditorState | undefined
  >()
  const [creationLoading, setCreationLoading] = useState(false)
  const [sessionSettingsEditorState, setSessionSettingsEditorState] = useState<
    SessionSettingsEditorState | undefined
  >()
  const [sessionSettingsLoading, setSessionSettingsLoading] = useState(false)
  const [sessionSettingsOpen, setSessionSettingsOpenState] = useState(false)
  const setSessionSettingsOpen: React.Dispatch<React.SetStateAction<boolean>> = (next) => {
    setSessionSettingsOpenState((previous) => {
      const resolved = typeof next === 'function' ? next(previous) : next
      if (!resolved) sessionWorkspace.clearSettingsError?.()
      return resolved
    })
  }
  const [sessionSettingsNavigationToken, setSessionSettingsNavigationToken] = useState(0)
  const activeSettingsTargetRef = useRef<
    { hostKey: string; sessionId: string; selectionEpoch: number } | undefined
  >(undefined)
  const latestKnownSessionRef = useRef<
    { hostKey: string; session: CollaborationSession } | undefined
  >(undefined)

  const clearCreationState = (): void => {
    sessionWorkspace.clearError?.()
    setCreatingProjectId(undefined)
    setCreatingGroupId(undefined)
    setCreatingTargetHostKey('local')
    setCreationEditorState(undefined)
    setCreationLoading(false)
  }

  const clearSessionSettingsState = (): void => {
    sessionWorkspace.clearSettingsError?.()
    setSessionSettingsEditorState(undefined)
    setSessionSettingsOpen(false)
  }

  const finalizeCreatedSession = (
    projectId: string,
    created: CollaborationSession | undefined,
    openingId: string,
    selectionEpoch: number,
    targetHostKey: string,
    explicitTargetProject?: Project,
  ): boolean => {
    const isRemote = targetHostKey.startsWith('remote:')
    if (!created || created.status === 'archived') return false
    if (isRemote) {
      const liveRemoteProjects = remoteContextRef.current?.remoteProjects ?? []
      if (
        !explicitTargetProject &&
        liveRemoteProjects.length > 0 &&
        !liveRemoteProjects.some((project) => project.id === projectId)
      ) {
        return false
      }
    } else {
      const currentProjects = queryClient.getQueryData<ProjectCatalogState>(
        projectCatalogQueryKeys.catalog,
      )
      if (!currentProjects?.projects.some((project) => project.id === projectId)) return false
    }
    const activeHostKey =
      remoteContextRef.current?.getActiveHostKey?.() ??
      remoteContextRef.current?.activeHostKey ??
      'local'
    if (selectionEpoch !== userSelectionEpochRef.current || targetHostKey !== activeHostKey) {
      if (!isRemote) {
        void sessionWorkspace
          .loadPage({ projectId, scope: sessionScope(created) })
          .catch(() => undefined)
      }
      return true
    }
    setNativeAttentionOpen(false)
    setSettingsPage(null)
    setSessionSettingsOpen(false)
    setCreatingProjectId(undefined)
    setCreatingGroupId(undefined)
    setCreatingTargetHostKey('local')
    setCreationEditorState(undefined)
    setCreationLoading(false)
    onPrepareCreation()
    setSelectedProjectId(projectId)
    sessionWorkspace.retainSelected(created.id)
    setSelectedSessionId(created.id)
    if (isRemote) {
      if (created.groupId) {
        const remoteHostId = targetHostKey.slice('remote:'.length)
        remoteContextRef.current?.onRemoteGroupReveal?.(remoteHostId, projectId, created.groupId)
      }
    } else {
      requestSessionLocation(projectId, created.id)
      recordSessionOpened(created.id, openingId)
    }
    return true
  }

  const commitCreateSession = async (
    projectId: string,
    nextSettings: DefaultSessionSettings,
    groupId: string | undefined,
    worktree: SessionCreateWorktreeInput | undefined,
    options: SessionCreateOptions | undefined,
    selectionEpoch: number,
    explicitTargetHostKey?: string,
    explicitTargetProject?: Project,
  ): Promise<boolean> => {
    const openingId = crypto.randomUUID()
    const targetHostKey =
      explicitTargetHostKey ??
      options?.targetHostKey ??
      remoteContextRef.current?.activeHostKey ??
      'local'
    const isRemote = targetHostKey.startsWith('remote:')
    const resolveActiveHostKey = (): string =>
      remoteContextRef.current?.getActiveHostKey?.() ??
      remoteContextRef.current?.activeHostKey ??
      'local'
    const isCurrent = (): boolean =>
      selectionEpoch === userSelectionEpochRef.current && targetHostKey === resolveActiveHostKey()
    const createOptions = isRemote
      ? { ...options, targetHostKey, isCurrent }
      : { ...options, isCurrent }
    const created = await sessionWorkspace.create(
      projectId,
      nextSettings,
      groupId,
      worktree,
      onNotice,
      createOptions,
    )
    return finalizeCreatedSession(
      projectId,
      created,
      openingId,
      selectionEpoch,
      targetHostKey,
      explicitTargetProject,
    )
  }

  const openCreationForm = (
    projectId: string,
    groupId: string | undefined,
    targetHostKey: string,
    prepared?: DefaultSessionSettingsEditorState,
    loading = false,
  ): void => {
    setNativeAttentionOpen(false)
    onPrepareCreation()
    setSettingsPage(null)
    setSelectedSessionId(undefined)
    setSelectedProjectId(projectId)
    setCreatingProjectId(projectId)
    setCreatingGroupId(groupId)
    setCreatingTargetHostKey(targetHostKey)
    setCreationEditorState(prepared)
    setCreationLoading(loading)
    setSessionSettingsOpen(false)
  }

  const isCreationWriteBusy = (): boolean =>
    quickCreatingRef.current ||
    Boolean(sessionWorkspace.isWriteBusy?.()) ||
    sessionWorkspace.creating

  const acquireRemoteCreationAdmission = (
    target: QuickCreatingTarget,
    isQuickCreate: boolean,
  ): { readonly epoch: number; readonly release: () => void } | undefined => {
    if (isCreationWriteBusy()) return undefined
    let held = isQuickCreate
    if (held) {
      quickCreatingRef.current = true
      setQuickCreating(target)
    }
    const epoch = beginUserSelection()
    return {
      epoch,
      release: () => {
        if (!held) return
        held = false
        quickCreatingRef.current = false
        setQuickCreating(undefined)
      },
    }
  }

  const startSessionCreation = async (
    projectId: string,
    groupId?: string,
    options?: StartSessionCreationOptions,
  ): Promise<void> => {
    const preAcquired = options?.preAcquiredEpoch !== undefined
    if (!preAcquired && isCreationWriteBusy()) return
    const selectionEpoch = options?.preAcquiredEpoch ?? beginUserSelection()
    const resolveActiveHostKey = (): string =>
      remoteContextRef.current?.getActiveHostKey?.() ??
      remoteContextRef.current?.activeHostKey ??
      'local'
    const targetHostKey =
      options?.targetHostKey ??
      (remoteContextRef.current?.isRemoteActive ? resolveActiveHostKey() : 'local')
    const isHostActive = (): boolean => targetHostKey === resolveActiveHostKey()
    const isCurrent = (): boolean =>
      selectionEpoch === userSelectionEpochRef.current && isHostActive()
    const isRemote = targetHostKey.startsWith('remote:')
    const prepareTargetKey = remoteContextRef.current ? targetHostKey : undefined
    const project =
      options?.targetProject ??
      (isRemote
        ? remoteContextRef.current?.remoteProjects.find((item) => item.id === projectId)
        : queryClient
            .getQueryData<ProjectCatalogState>(projectCatalogQueryKeys.catalog)
            ?.projects.find((item) => item.id === projectId))

    const openAndLoadCreationForm = async (preserveActionError: boolean): Promise<void> => {
      openCreationForm(projectId, groupId, targetHostKey, undefined, true)
      try {
        const prepared =
          prepareTargetKey !== undefined
            ? await sessionWorkspace.prepareCreation(projectId, prepareTargetKey, {
                preserveActionError,
                isCurrent,
              })
            : await sessionWorkspace.prepareCreation(projectId, undefined, {
                preserveActionError,
                isCurrent,
              })
        if (prepared?.defaultsSource === 'app' && project?.hasCustomSessionDefaults) {
          if (isRemote) {
            remoteContextRef.current?.onRemoteProjectDefaultsReset?.(
              targetHostKey.slice('remote:'.length),
              projectId,
            )
          } else {
            void queryClient.invalidateQueries({ queryKey: projectCatalogQueryKeys.catalog })
          }
        }
        if (isCurrent()) setCreationEditorState(prepared)
      } finally {
        if (isCurrent()) setCreationLoading(false)
      }
    }

    // Projects with saved custom session defaults create a session directly in one RPC
    // (`useProjectDefaults: true`) without fetching CLI model catalogs; business/conflict failures
    // fall back to SessionCreationView while preserving the creation error.
    if (!options?.forceForm && project?.hasCustomSessionDefaults) {
      const hasPreAcquiredQuickLock = Boolean(options?.preAcquiredQuickLock)
      let ownHeld = !hasPreAcquiredQuickLock
      if (ownHeld) {
        if (quickCreatingRef.current) return
        quickCreatingRef.current = true
        setQuickCreating({ projectId, groupId, hostKey: targetHostKey })
      }
      const releaseQuickCreating = (): void => {
        if (hasPreAcquiredQuickLock) {
          options?.releaseAdmission?.()
          return
        }
        if (!ownHeld) return
        ownHeld = false
        quickCreatingRef.current = false
        setQuickCreating(undefined)
      }
      let openedForPending = false
      try {
        const openingId = crypto.randomUUID()
        const outcome = await sessionWorkspace.createWithProjectDefaults(projectId, groupId, {
          targetHostKey,
          isCurrent,
          onPendingWrite: () => {
            if (!isCurrent()) return
            openedForPending = true
            openCreationForm(projectId, groupId, targetHostKey, undefined, false)
          },
        })
        if (outcome.ok) {
          finalizeCreatedSession(
            projectId,
            outcome.session,
            openingId,
            selectionEpoch,
            targetHostKey,
            project,
          )
          return
        }
        if (outcome.reason === 'host_switched') {
          if (openedForPending && selectionEpoch === userSelectionEpochRef.current) {
            clearCreationState()
          }
          return
        }
        if (outcome.reason === 'uncertain') {
          if (isCurrent()) {
            releaseQuickCreating()
            openCreationForm(projectId, groupId, targetHostKey, undefined, false)
          }
          return
        }
        if (outcome.reason === 'busy' || !isCurrent()) {
          return
        }
        if (outcome.reason === 'legacy_remote_protocol') {
          const prepared =
            prepareTargetKey !== undefined
              ? await sessionWorkspace.prepareCreation(projectId, prepareTargetKey, { isCurrent })
              : await sessionWorkspace.prepareCreation(projectId, undefined, { isCurrent })
          if (prepared?.defaultsSource === 'app' && project?.hasCustomSessionDefaults && isRemote) {
            remoteContextRef.current?.onRemoteProjectDefaultsReset?.(
              targetHostKey.slice('remote:'.length),
              projectId,
            )
          }
          if (!isCurrent()) return
          if (prepared?.defaultsSource === 'project' && prepared.current?.settings) {
            const created = await commitCreateSession(
              projectId,
              prepared.current.settings,
              groupId,
              undefined,
              undefined,
              selectionEpoch,
              targetHostKey,
              project,
            )
            if (created || !isCurrent()) return
          }
          releaseQuickCreating()
          openCreationForm(projectId, groupId, targetHostKey, prepared, false)
          return
        }
        releaseQuickCreating()
        await openAndLoadCreationForm(true)
      } finally {
        releaseQuickCreating()
      }
      return
    }

    await openAndLoadCreationForm(false)
  }

  const cancelSessionCreation = (): void => {
    beginUserSelection()
    sessionWorkspace.clearError?.()
    setCreatingProjectId(undefined)
    setCreatingGroupId(undefined)
    setCreatingTargetHostKey('local')
    setCreationEditorState(undefined)
    setCreationLoading(false)
  }

  const createSession = async (
    projectId: string,
    nextSettings: DefaultSessionSettings,
    worktree?: SessionCreateWorktreeInput,
    options?: SessionCreateOptions,
  ): Promise<void> => {
    const selectionEpoch = beginUserSelection()
    await commitCreateSession(
      projectId,
      nextSettings,
      creatingGroupId,
      worktree,
      options,
      selectionEpoch,
      creatingTargetHostKey,
    )
  }

  const readActiveHostKey = (): string =>
    remoteContextRef.current?.getActiveHostKey?.() ??
    remoteContextRef.current?.activeHostKey ??
    'local'

  const syncOpenSession = (hostKey: string, updated: CollaborationSession): void => {
    const activeHostKey = readActiveHostKey()
    if (hostKey !== activeHostKey) return
    const target = activeSettingsTargetRef.current
    if (target && target.hostKey === hostKey && target.sessionId === updated.id) {
      const prevKnown = latestKnownSessionRef.current
      if (
        !prevKnown ||
        prevKnown.hostKey !== hostKey ||
        prevKnown.session.id !== updated.id ||
        updated.settingsRevision >= prevKnown.session.settingsRevision
      ) {
        latestKnownSessionRef.current = { hostKey, session: updated }
      }
    }
    setSessionSettingsEditorState((current) => {
      if (!current || current.session.id !== updated.id) return current
      if (updated.settingsRevision < current.session.settingsRevision) return current
      return { ...current, session: updated }
    })
  }

  const readLatestKnownSession = ():
    | { hostKey: string; session: CollaborationSession }
    | undefined => latestKnownSessionRef.current

  const openSessionSettings = async (sessionId: string): Promise<void> => {
    const selectionEpoch = beginUserSelection()
    const originHostKey = readActiveHostKey()
    activeSettingsTargetRef.current = { hostKey: originHostKey, sessionId, selectionEpoch }
    latestKnownSessionRef.current = undefined
    onPrepareSessionSettings()
    setSessionSettingsEditorState(undefined)
    setSessionSettingsLoading(true)
    setSessionSettingsOpen(true)
    setSessionSettingsNavigationToken((current) => current + 1)
    try {
      const editor = await sessionWorkspace.loadSettings(sessionId)
      const currentHostKey = readActiveHostKey()
      if (selectionEpoch === userSelectionEpochRef.current && currentHostKey === originHostKey) {
        if (!editor) {
          setSessionSettingsEditorState(undefined)
        } else {
          const latestKnown = readLatestKnownSession()
          const mergedSession =
            latestKnown &&
            latestKnown.hostKey === originHostKey &&
            latestKnown.session.id === editor.session.id &&
            latestKnown.session.settingsRevision > editor.session.settingsRevision
              ? latestKnown.session
              : editor.session
          setSessionSettingsEditorState({ ...editor, session: mergedSession })
        }
      }
    } finally {
      if (selectionEpoch === userSelectionEpochRef.current) setSessionSettingsLoading(false)
    }
  }

  const saveSessionSettings = async (
    sessionId: string,
    nextSettings: DefaultSessionSettings,
    stopReadOnlyRoleIds?: string[],
  ): Promise<void> => {
    const selectionEpoch = userSelectionEpochRef.current
    const originHostKey = readActiveHostKey()
    const expectedRevision =
      sessionSettingsEditorState?.session.id === sessionId
        ? sessionSettingsEditorState.session.settingsRevision
        : undefined
    const editor = await sessionWorkspace.saveSettings(
      sessionId,
      nextSettings,
      expectedRevision,
      stopReadOnlyRoleIds,
    )
    const currentHostKey = readActiveHostKey()
    if (
      editor &&
      selectionEpoch === userSelectionEpochRef.current &&
      currentHostKey === originHostKey
    ) {
      const latestKnown = readLatestKnownSession()
      const mergedFromKnown =
        latestKnown &&
        latestKnown.hostKey === originHostKey &&
        latestKnown.session.id === editor.session.id &&
        latestKnown.session.settingsRevision > editor.session.settingsRevision
          ? latestKnown.session
          : editor.session
      latestKnownSessionRef.current = { hostKey: originHostKey, session: mergedFromKnown }
      setSessionSettingsEditorState((current) => {
        const chosenSession =
          current &&
          current.session.id === editor.session.id &&
          current.session.settingsRevision > mergedFromKnown.settingsRevision
            ? current.session
            : mergedFromKnown
        return { ...editor, session: chosenSession }
      })
    }
  }

  return {
    creatingProjectId,
    creatingGroupId,
    creatingTargetHostKey,
    quickCreating,
    creationEditorState,
    creationLoading,
    sessionSettingsEditorState,
    setSessionSettingsEditorState,
    sessionSettingsLoading,
    sessionSettingsOpen,
    sessionSettingsNavigationToken,
    setSessionSettingsOpen,
    acquireRemoteCreationAdmission,
    startSessionCreation,
    cancelSessionCreation,
    createSession,
    openSessionSettings,
    saveSessionSettings,
    clearCreationState,
    clearSessionSettingsState,
    syncOpenSession,
  }
}
