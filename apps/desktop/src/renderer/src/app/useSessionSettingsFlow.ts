import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'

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
  documentVisible,
  settingsPage,
  activeHostKey = 'local',
}: {
  documentVisible: boolean
  settingsPage: SettingsPage
  activeHostKey?: string | undefined
}): RuntimePreparationFlow {
  const queryClient = useQueryClient()
  const [isRuntimePreparationOpen, setIsRuntimePreparationOpen] = useState(false)
  const [showFirstUseDefaults, setShowFirstUseDefaults] = useState(false)
  const [choosingAgent, setChoosingAgent] = useState<RuntimeAgentId | undefined>()
  const forceNextRuntimeRefreshRef = useRef(false)
  const isRemoteHost = activeHostKey !== 'local'
  const runtimePreparationQueryKey = isRemoteHost
    ? ([...foundationQueryKeys.runtimePreparation, activeHostKey] as const)
    : foundationQueryKeys.runtimePreparation

  const appInfoQuery = useQuery({
    queryKey: foundationQueryKeys.appInfo,
    queryFn: async () => unwrapRpcResult(await window.pact.getAppInfo()),
    staleTime: Number.POSITIVE_INFINITY,
  })

  const runtimePreparationQuery = useQuery({
    queryKey: runtimePreparationQueryKey,
    queryFn: async () => {
      const forceRefresh = forceNextRuntimeRefreshRef.current
      forceNextRuntimeRefreshRef.current = false
      return unwrapRpcResult(
        forceRefresh
          ? await window.pact.getRuntimePreparation({ forceRefresh: true })
          : await window.pact.getRuntimePreparation(),
      )
    },
    retry: 0,
    staleTime: 15_000,
    gcTime: isRemoteHost ? 5 * 60_000 : Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: true,
    refetchInterval: documentVisible ? 60_000 : false,
  })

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
        queryClient.setQueryData<RuntimePreparation>(runtimePreparationQueryKey, result.value)
      } else {
        await runtimePreparationQuery.refetch()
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
    if (preparation?.firstUse) {
      await runtimePreparationQuery.refetch()
      setShowFirstUseDefaults(false)
    } else {
      queryClient.setQueryData<RuntimePreparation>(runtimePreparationQueryKey, (current) =>
        current
          ? { ...current, defaultConfiguredAgents: resolveConfiguredAgents(nextSettings) }
          : current,
      )
    }
  }

  return {
    appInfo: appInfoQuery.data,
    preparation,
    workspaceBootstrapped,
    loading: runtimePreparationQuery.isFetching,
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
