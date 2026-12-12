import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  resolveConfiguredAgents,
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
  SessionCreateOptions,
  SessionWorkspaceFlow,
} from '../components/workspace/useSessionWorkspace'

import { useDefaultSessionSettings } from '../components/settings/session/useDefaultSessionSettings'
import { sessionScope } from '../components/workspace/session-catalog-cache'
import { foundationQueryKeys, projectCatalogQueryKeys, unwrapRpcResult } from '../query-client'

export interface RuntimePreparationFlow {
  appInfo: AppInfo | undefined
  preparation: RuntimePreparation | undefined
  localPreparation: RuntimePreparation | undefined
  workspaceBootstrapped: boolean
  loading: boolean
  preparationError: string | undefined
  readyAgentSet: Set<RuntimeAgentId>
  isRuntimePreparationOpen: boolean
  setIsRuntimePreparationOpen: React.Dispatch<React.SetStateAction<boolean>>
  showFirstUseDefaults: boolean
  setShowFirstUseDefaults: React.Dispatch<React.SetStateAction<boolean>>
  choosingAgent: RuntimeAgentId | undefined
  chooseRuntimeExecutable: (agentId: RuntimeAgentId) => Promise<void>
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
  getFocusRelevantAgents,
}: {
  settingsPage: SettingsPage
  activeHostKey?: string | undefined
  hostResolved?: boolean | undefined
  getFocusRelevantAgents?: (() => readonly RuntimeAgentId[] | undefined) | undefined
}): RuntimePreparationFlow {
  const queryClient = useQueryClient()
  const [isRuntimePreparationOpen, setIsRuntimePreparationOpen] = useState(false)
  const [showFirstUseDefaults, setShowFirstUseDefaults] = useState(false)
  const [choosingAgent, setChoosingAgent] = useState<RuntimeAgentId | undefined>()
  const forceNextRuntimeRefreshRef = useRef(false)
  const pendingFocusScopeRef = useRef<readonly RuntimeAgentId[] | undefined>(undefined)
  const lastHostKeyRef = useRef(activeHostKey)
  const hostEpochRef = useRef(0)
  useLayoutEffect(() => {
    if (lastHostKeyRef.current !== activeHostKey) {
      lastHostKeyRef.current = activeHostKey
      hostEpochRef.current += 1
      forceNextRuntimeRefreshRef.current = false
      pendingFocusScopeRef.current = undefined
    }
  }, [activeHostKey])
  const getFocusRelevantAgentsRef = useRef(getFocusRelevantAgents)
  useEffect(() => {
    getFocusRelevantAgentsRef.current = getFocusRelevantAgents
  }, [getFocusRelevantAgents])
  const isRemoteHost = activeHostKey !== 'local'
  const runtimePreparationQueryKey = useMemo(
    () =>
      isRemoteHost
        ? ([...foundationQueryKeys.runtimePreparation, activeHostKey] as const)
        : foundationQueryKeys.runtimePreparation,
    [activeHostKey, isRemoteHost],
  )

  const appInfoQuery = useQuery({
    queryKey: foundationQueryKeys.appInfo,
    queryFn: async () => unwrapRpcResult(await window.pact.getAppInfo()),
    staleTime: Number.POSITIVE_INFINITY,
  })

  const runtimePreparationQuery = useQuery({
    queryKey: runtimePreparationQueryKey,
    enabled: hostResolved,
    queryFn: async () => {
      const startEpoch = hostEpochRef.current
      const expectedHostKey = activeHostKey
      const forceRefresh = forceNextRuntimeRefreshRef.current
      forceNextRuntimeRefreshRef.current = false
      const focusScope = pendingFocusScopeRef.current
      pendingFocusScopeRef.current = undefined
      const result = await window.pact.getRuntimePreparation(
        forceRefresh
          ? { forceRefresh: true, expectedHostKey }
          : focusScope && focusScope.length > 0
            ? { scopeAgents: [...focusScope], expectedHostKey }
            : { expectedHostKey },
      )
      if (hostEpochRef.current !== startEpoch) {
        throw new Error('Active host changed during readiness read.')
      }
      return unwrapRpcResult(result)
    },
    retry: 0,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: isRemoteHost ? 5 * 60_000 : Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchInterval: false,
  })

  const prevRemoteHostRef = useRef(isRemoteHost)

  // Deterministic local readiness resync when returning from a remote host across any open window:
  // guarantees local readiness reflects invalidations that occurred while viewing remote regardless
  // of Main IPC / React effect mount ordering.
  useEffect(() => {
    const returnedToLocal = prevRemoteHostRef.current && !isRemoteHost
    prevRemoteHostRef.current = isRemoteHost
    if (returnedToLocal && hostResolved) {
      void queryClient.invalidateQueries({ queryKey: foundationQueryKeys.runtimePreparation })
    }
  }, [hostResolved, isRemoteHost, queryClient])

  // Zero-polling readiness sync: invalidate the active host's RuntimePreparation query immediately
  // when local Utility or the active remote Host pushes a readiness invalidation. (Remote catalog
  // summaries are updated in parallel by useRemoteControl; switching hosts cleanly re-subscribes.)
  useEffect(() => {
    if (!hostResolved || typeof window.pact?.onRuntimePreparationInvalidated !== 'function') {
      return undefined
    }
    return window.pact.onRuntimePreparationInvalidated(() => {
      void queryClient.invalidateQueries({ queryKey: runtimePreparationQueryKey })
    })
  }, [hostResolved, queryClient, runtimePreparationQueryKey])

  // Event-driven focus recovery: on window focus, pass `scopeAgents` for the active workspace's
  // required agents (or defaultConfiguredAgents when no session is open) so Utility performs O(1)
  // fs.stat fingerprint checks on ready CLIs (catching binary downgrades/upgrades) and re-probes
  // only degraded active-workspace CLIs — spawning ZERO cold subprocesses for idle uninstalled CLIs.
  useEffect(() => {
    const onFocus = (): void => {
      if (document.hidden || isRemoteHost || !hostResolved) return
      const state = queryClient.getQueryState<RuntimePreparation>(runtimePreparationQueryKey)
      const data = state?.data
      if (isRuntimePreparationOpen || state?.status === 'error' || data?.firstUse === true) {
        pendingFocusScopeRef.current = undefined
      } else {
        const focusScope = getFocusRelevantAgentsRef.current?.() ?? data?.defaultConfiguredAgents
        if (!focusScope || focusScope.length === 0) return
        pendingFocusScopeRef.current = focusScope
      }
      void queryClient.refetchQueries(
        { queryKey: runtimePreparationQueryKey, type: 'active' },
        { cancelRefetch: false },
      )
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [
    hostResolved,
    isRemoteHost,
    isRuntimePreparationOpen,
    queryClient,
    runtimePreparationQueryKey,
  ])

  const localPreparation = isRemoteHost
    ? queryClient.getQueryData<RuntimePreparation>(foundationQueryKeys.runtimePreparation)
    : runtimePreparationQuery.data
  const workspaceBootstrapped = localPreparation?.firstUse === false

  const defaultSessionSettings = useDefaultSessionSettings(
    showFirstUseDefaults || settingsPage === 'session-defaults',
  )

  const chooseRuntimeExecutable = async (agentId: RuntimeAgentId): Promise<void> => {
    if (choosingAgent) return
    setChoosingAgent(agentId)
    try {
      const result = await window.pact.chooseRuntimeExecutable(agentId)
      if (result.ok) {
        queryClient.setQueryData<RuntimePreparation>(
          foundationQueryKeys.runtimePreparation,
          result.value,
        )
      } else {
        await queryClient.invalidateQueries({ queryKey: foundationQueryKeys.runtimePreparation })
      }
    } finally {
      setChoosingAgent(undefined)
    }
  }

  const preparation = runtimePreparationQuery.data
  const readyAgentSet = new Set<RuntimeAgentId>(
    preparation?.agents.filter((agent) => agent.state === 'ready').map((agent) => agent.agentId) ??
      [],
  )
  const preparationError =
    runtimePreparationQuery.error instanceof Error
      ? runtimePreparationQuery.error.message
      : undefined

  const saveDefaultSessionSettings = async (
    nextSettings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ): Promise<void> => {
    if (!(await defaultSessionSettings.save(nextSettings, options))) return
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
    workspaceBootstrapped,
    loading: !hostResolved || runtimePreparationQuery.isFetching,
    preparationError,
    readyAgentSet,
    isRuntimePreparationOpen,
    setIsRuntimePreparationOpen,
    showFirstUseDefaults,
    setShowFirstUseDefaults,
    choosingAgent,
    chooseRuntimeExecutable,
    refetchRuntimePreparation: () => {
      forceNextRuntimeRefreshRef.current = true
      return runtimePreparationQuery.refetch()
    },
    defaultSessionSettings,
    saveDefaultSessionSettings,
  }
}

interface StartSessionCreationOptions {
  forceForm?: boolean | undefined
}

export interface SessionSettingsFlow {
  creatingProjectId: string | undefined
  creatingGroupId: string | undefined
  quickCreatingProjectId: string | undefined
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
  saveSessionSettings: (sessionId: string, nextSettings: DefaultSessionSettings) => Promise<void>
  clearCreationState: () => void
  clearSessionSettingsState: () => void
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
    readonly isRemoteActive: boolean
    readonly remoteProjects: readonly Project[]
    readonly onRemoteSessionCreated: (session: CollaborationSession) => void
  }
}): SessionSettingsFlow {
  const queryClient = useQueryClient()
  const [creatingProjectId, setCreatingProjectId] = useState<string | undefined>()
  const [creatingGroupId, setCreatingGroupId] = useState<string | undefined>()
  const [quickCreatingProjectId, setQuickCreatingProjectId] = useState<string | undefined>()
  const quickCreatingRef = useRef(false)
  const [creationEditorState, setCreationEditorState] = useState<
    DefaultSessionSettingsEditorState | undefined
  >()
  const [creationLoading, setCreationLoading] = useState(false)
  const [sessionSettingsEditorState, setSessionSettingsEditorState] = useState<
    SessionSettingsEditorState | undefined
  >()
  const [sessionSettingsLoading, setSessionSettingsLoading] = useState(false)
  const [sessionSettingsOpen, setSessionSettingsOpen] = useState(false)
  const [sessionSettingsNavigationToken, setSessionSettingsNavigationToken] = useState(0)

  const clearCreationState = (): void => {
    setCreatingProjectId(undefined)
    setCreatingGroupId(undefined)
    setCreationEditorState(undefined)
    setCreationLoading(false)
  }

  const clearSessionSettingsState = (): void => {
    setSessionSettingsEditorState(undefined)
    setSessionSettingsOpen(false)
  }

  const commitCreateSession = async (
    projectId: string,
    nextSettings: DefaultSessionSettings,
    groupId: string | undefined,
    worktree: SessionCreateWorktreeInput | undefined,
    options: SessionCreateOptions | undefined,
    selectionEpoch: number,
  ): Promise<boolean> => {
    const openingId = crypto.randomUUID()
    const created = await sessionWorkspace.create(
      projectId,
      nextSettings,
      groupId,
      worktree,
      onNotice,
      options,
    )
    if (!created || created.status === 'archived') return false
    const isRemote = Boolean(remoteContext?.isRemoteActive)
    if (isRemote) {
      if (!remoteContext?.remoteProjects.some((project) => project.id === projectId)) return false
      remoteContext.onRemoteSessionCreated(created)
    } else {
      const currentProjects = queryClient.getQueryData<ProjectCatalogState>(
        projectCatalogQueryKeys.catalog,
      )
      if (!currentProjects?.projects.some((project) => project.id === projectId)) return false
    }
    if (selectionEpoch !== userSelectionEpochRef.current) {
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
    setCreationEditorState(undefined)
    onPrepareCreation()
    setSelectedProjectId(projectId)
    sessionWorkspace.retainSelected(created.id)
    setSelectedSessionId(created.id)
    if (!isRemote) {
      requestSessionLocation(projectId, created.id)
      recordSessionOpened(created.id, openingId)
    }
    return true
  }

  const openCreationForm = (
    projectId: string,
    groupId: string | undefined,
    prepared?: DefaultSessionSettingsEditorState,
  ): void => {
    setNativeAttentionOpen(false)
    onPrepareCreation()
    setSettingsPage(null)
    setSelectedSessionId(undefined)
    setSelectedProjectId(projectId)
    setCreatingProjectId(projectId)
    setCreatingGroupId(groupId)
    setCreationEditorState(prepared)
    setSessionSettingsOpen(false)
  }

  const startSessionCreation = async (
    projectId: string,
    groupId?: string,
    options?: StartSessionCreationOptions,
  ): Promise<void> => {
    if (quickCreatingRef.current) return
    const selectionEpoch = beginUserSelection()
    const project = remoteContext?.isRemoteActive
      ? remoteContext.remoteProjects.find((item) => item.id === projectId)
      : queryClient
          .getQueryData<ProjectCatalogState>(projectCatalogQueryKeys.catalog)
          ?.projects.find((item) => item.id === projectId)

    // Projects with saved custom session defaults create a session directly in one click;
    // any load/validation error falls back cleanly to the SessionCreationView form.
    if (!options?.forceForm && project?.hasCustomSessionDefaults) {
      quickCreatingRef.current = true
      setQuickCreatingProjectId(projectId)
      try {
        const prepared = await sessionWorkspace.prepareCreation(projectId)
        if (selectionEpoch !== userSelectionEpochRef.current) return
        if (prepared?.defaultsSource === 'project' && prepared.current?.settings) {
          const created = await commitCreateSession(
            projectId,
            prepared.current.settings,
            groupId,
            undefined,
            undefined,
            selectionEpoch,
          )
          if (created || selectionEpoch !== userSelectionEpochRef.current) return
        }
        openCreationForm(projectId, groupId, prepared)
      } finally {
        quickCreatingRef.current = false
        setQuickCreatingProjectId(undefined)
      }
      return
    }

    openCreationForm(projectId, groupId, undefined)
    setCreationLoading(true)
    try {
      const prepared = await sessionWorkspace.prepareCreation(projectId)
      if (selectionEpoch === userSelectionEpochRef.current) setCreationEditorState(prepared)
    } finally {
      if (selectionEpoch === userSelectionEpochRef.current) setCreationLoading(false)
    }
  }

  const cancelSessionCreation = (): void => {
    beginUserSelection()
    setCreatingProjectId(undefined)
    setCreatingGroupId(undefined)
    setCreationEditorState(undefined)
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
    )
  }

  const openSessionSettings = async (sessionId: string): Promise<void> => {
    const selectionEpoch = beginUserSelection()
    onPrepareSessionSettings()
    setSessionSettingsEditorState(undefined)
    setSessionSettingsLoading(true)
    setSessionSettingsOpen(true)
    setSessionSettingsNavigationToken((current) => current + 1)
    try {
      const editor = await sessionWorkspace.loadSettings(sessionId)
      if (selectionEpoch === userSelectionEpochRef.current) setSessionSettingsEditorState(editor)
    } finally {
      if (selectionEpoch === userSelectionEpochRef.current) setSessionSettingsLoading(false)
    }
  }

  const saveSessionSettings = async (
    sessionId: string,
    nextSettings: DefaultSessionSettings,
  ): Promise<void> => {
    const selectionEpoch = userSelectionEpochRef.current
    const expectedRevision =
      sessionSettingsEditorState?.session.id === sessionId
        ? sessionSettingsEditorState.session.settingsRevision
        : undefined
    const editor = await sessionWorkspace.saveSettings(sessionId, nextSettings, expectedRevision)
    if (editor && selectionEpoch === userSelectionEpochRef.current)
      setSessionSettingsEditorState(editor)
  }

  return {
    creatingProjectId,
    creatingGroupId,
    quickCreatingProjectId,
    creationEditorState,
    creationLoading,
    sessionSettingsEditorState,
    setSessionSettingsEditorState,
    sessionSettingsLoading,
    sessionSettingsOpen,
    sessionSettingsNavigationToken,
    setSessionSettingsOpen,
    startSessionCreation,
    cancelSessionCreation,
    createSession,
    openSessionSettings,
    saveSessionSettings,
    clearCreationState,
    clearSessionSettingsState,
  }
}
