import { useQueryClient } from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import type {
  AppError,
  CollaborationSession,
  Project,
  WorkspaceSearchResolution,
} from '@pact/contracts'

import {
  isConfirmedHardRuntimeFailure,
  isRuntimeAgentEnabled,
  LEAD_ROLE_ID,
  type AppearanceConversationWidth,
  type AppearanceTextSize,
  type AppearanceTheme,
  type ProjectCatalogState,
  type RuntimeAgentId,
  type SessionCatalogChange,
  type WindowMaterial,
} from '@pact/contracts'

import type { WorkspaceChangesPanelState } from './components/project-file/WorkspaceChangesPanel'
import type { ContextInspectorTab } from './components/workspace/ContextInspector'
import type { SessionCatalogCache } from './components/workspace/session-catalog-cache'
import type { SettingsPage } from './components/workspace/SettingsNavigation'

import { openCrossSessionTarget } from './app/open-cross-session'
import { requiredAgentsForSession } from './app/session-issues'
import { SideChatDetailView } from './app/SideChatDetailView'
import { useAppearanceSettings } from './app/useAppearanceSettings'
import { useAppNotifications, useAutoDismissSessionReminder } from './app/useAppNotifications'
import { useArchiveFlow } from './app/useArchiveFlow'
import { useNativeNavigation, useWindowPresence } from './app/useNativePresenceFlow'
import { useProjectDefaultsFlow } from './app/useProjectDefaultsFlow'
import { useRemoteControl } from './app/useRemoteControl'
import { useRuntimePreparationFlow, useSessionSettingsFlow } from './app/useSessionSettingsFlow'
import { useSideChatFlow } from './app/useSideChatFlow'
import { useWorkspacePanels, type MessageNavigationState } from './app/useWorkspacePanels'
import { useWorkspaceSearchNavigation } from './app/useWorkspaceSearchNavigation'
import { isStableIdleWarmWindow } from './components/conversation/conversation-draft-helpers'
import { useConversation } from './components/conversation/useConversation'
import { LocalTelemetryOverlay } from './components/local-telemetry/LocalTelemetryOverlay'
import { useLocalTelemetry } from './components/local-telemetry/useLocalTelemetry'
import { NativeAttentionView } from './components/native-presence/NativeAttentionView'
import { NativeQuitConfirmation } from './components/native-presence/NativeQuitConfirmation'
import { localizeAppError } from './components/runtime-preparation/runtime-cli-format'
import {
  RuntimeDegradedNotice,
  RuntimeInlineRecoveryBar,
  RuntimePreparationView,
} from './components/runtime-preparation/RuntimePreparationView'
import { AgentClisSettingsView } from './components/settings/agent-clis/AgentClisSettingsView'
import { AppearanceSettingsView } from './components/settings/appearance/AppearanceSettingsView'
import { LocalTelemetrySettingsView } from './components/settings/local-telemetry/LocalTelemetrySettingsView'
import { RemoteControlSettingsView } from './components/settings/remote-control/RemoteControlSettingsView'
import {
  DefaultSessionOnboardingView,
  DefaultSessionSettingsView,
} from './components/settings/session/DefaultSessionSettingsView'
import { AboutUpdatesView } from './components/settings/updates/AboutUpdatesView'
import { useAppUpdates } from './components/settings/updates/useAppUpdates'
import { ScrollArea } from './components/ui/ScrollArea'
import { AppToast } from './components/workspace/AppToast'
import { ArchiveConfirmation } from './components/workspace/ArchiveConfirmation'
import { ArchiveNotice } from './components/workspace/ArchiveNotice'
import { DeleteSessionConfirmation } from './components/workspace/DeleteSessionConfirmation'
import { ProjectDefaultsView } from './components/workspace/ProjectDefaultsView'
import {
  acceptSessionCatalogChange,
  sessionScope,
} from './components/workspace/session-catalog-cache'
import { SessionReminder } from './components/workspace/SessionReminder'
import { SideChatsPanel } from './components/workspace/SideChatsPanel'
import { useProjectCatalog } from './components/workspace/useProjectCatalog'
import { useSessionWorkspace } from './components/workspace/useSessionWorkspace'
import { useActiveSessionInterest } from './components/workspace/useSideChats'
import { WorkspaceView } from './components/workspace/WorkspaceView'
import { formatWorktreeEnvSkipNotice } from './components/workspace/worktree-ui-helpers'
import { useI18n } from './i18n/LocaleProvider'
import {
  conversationQueryKeys,
  foundationQueryKeys,
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
} from './query-client'

export { requiredAgentsForSession } from './app/session-issues'

const MAIN_SESSION_WARM_WINDOWS = 4
const disallowWarmStash = (): boolean => false

interface SelectSessionOptions {
  readonly projectId?: string
  readonly openingId?: string
  readonly native?: boolean
  readonly sidebarHidden?: boolean | undefined
  readonly skipOpenedRecord?: boolean
  readonly onCommitted?: (() => void) | undefined
}

type PendingHostTarget =
  | {
      readonly kind: 'session'
      readonly switchId: number
      readonly epoch: number
      readonly targetHostKey: string
      readonly projectId: string | undefined
      readonly sessionId: string
      readonly options?: SelectSessionOptions | undefined
    }
  | {
      readonly kind: 'create'
      readonly switchId: number
      readonly epoch: number
      readonly targetHostKey: string
      readonly projectId: string | undefined
    }

function App(): React.JSX.Element {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const [settingsPage, setSettingsPage] = useState<SettingsPage>(null)
  const [returningFromRemote, setReturningFromRemote] = useState(false)
  const [searchArchiveSelection, setArchiveSearchSelection] = useState<WorkspaceSearchResolution>()
  const [archiveRestoreError, setArchiveRestoreError] = useState<string>()
  const archiveRestoreInFlight = useRef(false)
  const [selectedSessionId, setSelectedSessionId] = useState<string | undefined>()
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>()
  const [dismissedRuntimeNoticeKey, setDismissedRuntimeNoticeKey] = useState<string | undefined>()
  const cannotVerifyRunBaselineRef = useRef<{
    scopeKey: string
    statuses: Map<string, string>
  }>({ scopeKey: '', statuses: new Map() })
  const cannotVerifyLastCheckedAtRef = useRef<Map<string, string>>(new Map())
  const [sideChatsOpen, setSideChatsOpen] = useState(false)
  const [activeSideChatId, setActiveSideChatId] = useState<string | undefined>()
  const [previewBackToSideChatId, setPreviewBackToSideChatId] = useState<string | undefined>()
  const [workspaceChangesPanel, setWorkspaceChangesPanel] = useState<WorkspaceChangesPanelState>()
  const [projectFileSessionId, setProjectFileSessionId] = useState<string | undefined>()
  const [messageNavigation, setMessageNavigation] = useState<MessageNavigationState | undefined>()
  const [inspectorState, setInspectorState] = useState<
    { open: boolean; activeTab: ContextInspectorTab } | undefined
  >()
  const [utilityRecovery, setUtilityRecovery] = useState(0)
  const inspectorNavigationEpochRef = useRef(0)
  const [inspectorNavigationEpoch, setInspectorNavigationEpoch] = useState(0)
  const bumpInspectorNavigationEpoch = useCallback((): void => {
    inspectorNavigationEpochRef.current += 1
    setInspectorNavigationEpoch(inspectorNavigationEpochRef.current)
  }, [])
  const ensureSessionInterestRef = useRef<(sessionId?: string) => Promise<boolean>>(
    async () => true,
  )
  const getInterestFailureCodeRef = useRef<(sessionId?: string) => AppError['code'] | undefined>(
    () => undefined,
  )
  const ensureSessionInterest = useCallback(
    (sessionId?: string): Promise<boolean> => ensureSessionInterestRef.current(sessionId),
    [],
  )
  const getInterestFailureCode = useCallback(
    (sessionId?: string): AppError['code'] | undefined =>
      getInterestFailureCodeRef.current(sessionId),
    [],
  )
  const waitForInterest = useCallback(
    (): Promise<boolean> => ensureSessionInterestRef.current(),
    [],
  )

  const handleInspectorStateChange = useCallback(
    (next: { open: boolean; activeTab: ContextInspectorTab }): void => {
      setInspectorState((current) =>
        current && current.open === next.open && current.activeTab === next.activeTab
          ? current
          : next,
      )
    },
    [],
  )

  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const selectedSessionIdRef = useRef<string | undefined>(selectedSessionId)
  useLayoutEffect(() => {
    selectedSessionIdRef.current = selectedSessionId
  }, [selectedSessionId])

  const handleSessionDeletedPushRef = useRef<
    (sessionId: string, projectId: string, hostKey?: string) => void
  >(() => undefined)
  const syncOpenSessionSettingsRef = useRef<
    (hostKey: string, session: CollaborationSession) => void
  >(() => undefined)
  const handleActiveHostChangedRef = useRef<(nextHostKey: string, prevHostKey: string) => void>(
    () => undefined,
  )
  const pendingHostTargetRef = useRef<PendingHostTarget | undefined>(undefined)
  const hostSwitchSeqRef = useRef(0)
  const inFlightHostActivationsRef = useRef(0)
  const notifications = useAppNotifications()
  const appearance = useAppearanceSettings()
  const remoteControl = useRemoteControl({
    onRemoteSessionDeleted: (hostId, sessionId, projectId) =>
      handleSessionDeletedPushRef.current(sessionId, projectId, `remote:${hostId}`),
    onRemoteSessionChanged: (hostId, updated) =>
      syncOpenSessionSettingsRef.current(`remote:${hostId}`, updated),
    onActiveHostChanged: (nextHostKey, prevHostKey) =>
      handleActiveHostChangedRef.current(nextHostKey, prevHostKey),
  })
  const presence = useWindowPresence({ showWarning: notifications.showWarning })
  const focusRelevantAgentsRef = useRef<readonly RuntimeAgentId[] | undefined>(undefined)
  const projectDefaults = useProjectDefaultsFlow({
    onNotice: notifications.showToast,
    onRemoteProjectDefaultsChanged: remoteControl.setRemoteProjectCustomDefaults,
  })
  const runtime = useRuntimePreparationFlow({
    settingsPage,
    activeHostKey: remoteControl.activeHostKey,
    hostResolved: remoteControl.hostResolved,
    editingLocalProjectDefaults: Boolean(
      projectDefaults.editingProjectId && projectDefaults.editingTargetHostKey === 'local',
    ),
    getFocusRelevantAgents: () => focusRelevantAgentsRef.current,
  })
  const localSidebarEnabled =
    runtime.workspaceBootstrapped || (remoteControl.hostResolved && remoteControl.isRemoteActive)
  const projectCatalog = useProjectCatalog(localSidebarEnabled)
  const sessionWorkspace = useSessionWorkspace(
    localSidebarEnabled,
    projectCatalog.catalog?.projects,
    () => setUtilityRecovery((current) => current + 1),
    (event) => handleSessionDeletedPushRef.current(event.sessionId, event.projectId, 'local'),
    {
      isRemoteActive: remoteControl.isRemoteActive,
      activeHostKey: remoteControl.activeHostKey,
      getActiveHostKey: remoteControl.getActiveHostKey,
      onRemoteSessionChange: remoteControl.upsertRemoteSession,
      onRemoteCatalogChange: remoteControl.applyRemoteSessionCatalogChange,
      onRemoteSessionDeleted: remoteControl.removeRemoteSession,
      onRemoteProjectDefaultsSaved: (hostId, projectId) =>
        remoteControl.setRemoteProjectCustomDefaults(hostId, projectId, true),
      getRemoteGroupRevision: (hostId, projectId) =>
        remoteControl.remoteCatalog?.hostId === hostId
          ? remoteControl.remoteCatalog.groupRevisions?.[projectId]
          : undefined,
      onRefreshRemoteCatalog: remoteControl.refreshRemoteHostCatalog,
    },
    (hostKey, updated) => syncOpenSessionSettingsRef.current(hostKey, updated),
    notifications.showWarning,
  )

  const retainSelectedNavigation = useEffectEvent((id: string | undefined) => {
    sessionWorkspace.retainSelected(id)
  })

  const prepareCreationRef = useRef<() => void>(() => undefined)
  const prepareSessionSettingsRef = useRef<() => void>(() => undefined)
  const clearPanelsForSideChatRef = useRef<() => void>(() => undefined)
  const selectParentSessionRef = useRef<(sessionId: string, projectId: string) => void>(
    () => undefined,
  )

  const sessionSettings = useSessionSettingsFlow({
    sessionWorkspace,
    userSelectionEpochRef: presence.userSelectionEpochRef,
    beginUserSelection: presence.beginUserSelection,
    requestSessionLocation: presence.requestSessionLocation,
    recordSessionOpened: presence.recordSessionOpened,
    setSelectedProjectId,
    setSelectedSessionId,
    setSettingsPage,
    setNativeAttentionOpen: presence.setNativeAttentionOpen,
    onPrepareCreation: () => prepareCreationRef.current(),
    onPrepareSessionSettings: () => prepareSessionSettingsRef.current(),
    onNotice: notifications.showToast,
    remoteContext: {
      activeHostKey: remoteControl.activeHostKey,
      getActiveHostKey: remoteControl.getActiveHostKey,
      isRemoteActive: remoteControl.isRemoteActive,
      remoteProjects: remoteControl.remoteCatalog?.projects ?? [],
      onRemoteSessionCreated: remoteControl.upsertRemoteSession,
      onRemoteGroupReveal: remoteControl.revealRemoteGroup,
      onRemoteProjectDefaultsReset: (hostId, projectId) =>
        remoteControl.setRemoteProjectCustomDefaults(hostId, projectId, false),
    },
  })

  const { syncOpenSession } = sessionSettings
  useLayoutEffect(() => {
    syncOpenSessionSettingsRef.current = syncOpenSession
  }, [syncOpenSession])

  const conversationVisible =
    presence.documentVisible &&
    !settingsPage &&
    !projectDefaults.editingProjectId &&
    !sessionSettings.creatingProjectId &&
    !presence.nativeAttentionOpen &&
    !presence.nativeQuitState &&
    !runtime.showFirstUseDefaults

  useAutoDismissSessionReminder({
    sessionReminder: notifications.sessionReminder,
    selectedSessionId,
    conversationVisible,
    windowFocused: presence.windowFocused,
    dismissSessionReminder: notifications.dismissSessionReminder,
  })

  const localSelectedSessionId = remoteControl.isRemoteActive ? undefined : selectedSessionId
  useEffect(() => {
    retainSelectedNavigation(localSelectedSessionId)
  }, [localSelectedSessionId])

  const activeRemoteHostId =
    remoteControl.activeHost?.kind === 'remote' ? remoteControl.activeHost.hostId : undefined
  const matchingActiveRemoteCatalog =
    activeRemoteHostId && remoteControl.remoteCatalog?.hostId === activeRemoteHostId
      ? remoteControl.remoteCatalog
      : undefined
  const remoteSelectedSession = matchingActiveRemoteCatalog?.sessions.find(
    (session) => session.id === selectedSessionId && session.status !== 'archived',
  )
  const archiveSearchContext =
    !remoteControl.isRemoteActive &&
    searchArchiveSelection &&
    searchArchiveSelection.change.session.id === selectedSessionId &&
    projectCatalog.catalog?.projects.some(
      (p) => p.id === searchArchiveSelection.change.session.projectId,
    )
      ? searchArchiveSelection
      : undefined
  const archivedMainSession =
    archiveSearchContext?.change.session.status === 'archived'
      ? archiveSearchContext.change.session
      : undefined
  const selectedMainSession = remoteControl.isRemoteActive
    ? remoteSelectedSession
    : (archivedMainSession ??
      sessionWorkspace.catalog?.sessions.find(
        (session) => session.id === selectedSessionId && session.status !== 'archived',
      ))
  const mainParentSessionId =
    selectedMainSession && !selectedMainSession.parentSessionId ? selectedMainSession.id : undefined

  const sideChatsTabVisible = inspectorState
    ? inspectorState.open && inspectorState.activeTab === 'sidechats'
    : sideChatsOpen && !previewBackToSideChatId
  const changesTabVisible = inspectorState
    ? inspectorState.open && inspectorState.activeTab === 'changes'
    : Boolean(workspaceChangesPanel)
  const fileTabVisible = inspectorState
    ? inspectorState.open && inspectorState.activeTab === 'file'
    : Boolean(projectFileSessionId)
  const sideChatPreviewVisible = Boolean(
    previewBackToSideChatId &&
    ((changesTabVisible &&
      activeSideChatId === previewBackToSideChatId &&
      workspaceChangesPanel?.sessionId === previewBackToSideChatId) ||
      (fileTabVisible && projectFileSessionId === previewBackToSideChatId)),
  )

  const skipMainWarmRestore =
    Boolean(archivedMainSession) ||
    remoteControl.isRemoteActive ||
    Boolean(
      selectedSessionId &&
      messageNavigation &&
      !messageNavigation.plan &&
      messageNavigation.sessionId === selectedSessionId,
    ) ||
    Boolean(
      selectedMainSession &&
      selectedMainSession.activity.state !== 'idle' &&
      selectedMainSession.activity.state !== 'completed',
    )

  const conversation = useConversation(
    selectedSessionId,
    notifications.showWarning,
    conversationVisible,
    notifications.showError,
    notifications.showToast,
    {
      disableAutoInterest: true,
      ensureSessionInterest,
      getInterestFailureCode,
      maxWarmWindows: MAIN_SESSION_WARM_WINDOWS,
      warmCacheScopeKey: remoteControl.activeHostKey,
      skipWarmRestore: skipMainWarmRestore,
      canStashWarmWindow: remoteControl.isRemoteActive ? disallowWarmStash : isStableIdleWarmWindow,
      onCatalogSessionPatch: activeRemoteHostId
        ? (session) => remoteControl.patchRemoteSession(activeRemoteHostId, session)
        : undefined,
      onCatalogSessionRead: activeRemoteHostId
        ? (change) => remoteControl.patchRemoteSession(activeRemoteHostId, change.session)
        : undefined,
    },
  )

  const sideChatFlow = useSideChatFlow({
    selectedSessionIdRef,
    selectedMainSession,
    mainParentSessionId,
    sideChatVisible: Boolean(
      conversationVisible && sideChatsOpen && sideChatsTabVisible && activeSideChatId,
    ),
    previewActive: conversationVisible && sideChatPreviewVisible,
    sideChatsListVisible: sideChatsOpen && sideChatsTabVisible && !activeSideChatId,
    mainConversation: conversation,
    sessionSettingsOpen: sessionSettings.sessionSettingsOpen,
    ensureSessionInterest,
    getInterestFailureCode,
    sideChatsOpen,
    setSideChatsOpen,
    activeSideChatId,
    setActiveSideChatId,
    previewBackToSideChatId,
    setPreviewBackToSideChatId,
    sessionWorkspace,
    userSelectionEpochRef: presence.userSelectionEpochRef,
    inspectorNavigationEpochRef,
    showWarning: notifications.showWarning,
    showError: notifications.showError,
    showToast: notifications.showToast,
    onClearPanelsForSideChat: () => clearPanelsForSideChatRef.current(),
    onInspectorNavigate: bumpInspectorNavigationEpoch,
    onSelectParentSession: (sessionId, projectId) =>
      selectParentSessionRef.current(sessionId, projectId),
  })

  const panels = useWorkspacePanels({
    selectedSessionId,
    selectedSessionIdRef,
    activeSideChatId,
    previewBackToSideChatId,
    workspaceChangesPanel,
    setWorkspaceChangesPanel,
    projectFileSessionId,
    setProjectFileSessionId,
    messageNavigation,
    setMessageNavigation,
    changesTabVisible: conversationVisible && changesTabVisible,
    fileTabVisible: conversationVisible && fileTabVisible,
    activeHostKey: remoteControl.activeHostKey,
    isRemoteDisconnected:
      remoteControl.isRemoteActive && remoteControl.activeHost?.connectionState !== 'connected',
    waitForInterest,
    utilityRecovery,
    inspectorNavigationEpochRef,
    onInspectorNavigate: bumpInspectorNavigationEpoch,
    conversation,
    sideChatConversation: sideChatFlow.conversation,
    setSessionSettingsOpen: sessionSettings.setSessionSettingsOpen,
    setSessionSettingsEditorState: sessionSettings.setSessionSettingsEditorState,
    setSideChatsOpen,
    setActiveSideChatId,
    setPreviewBackToSideChatId,
    maybeDiscardEmptySideChat: sideChatFlow.maybeDiscardEmptySideChat,
    openSideChatDetail: sideChatFlow.openSideChatDetail,
    showToast: notifications.showToast,
  })

  const activeSideChatSession = activeSideChatId
    ? sideChatFlow.resolveSideChatSession(activeSideChatId)
    : undefined
  const subscribedSideChatId = sideChatFlow.subscribedSideChatId

  const [remoteReconnectRecovery, setRemoteReconnectRecovery] = useState(0)

  const mainInterest = useActiveSessionInterest(
    [selectedSessionId, subscribedSideChatId],
    conversationVisible && Boolean(selectedSessionId),
    utilityRecovery + remoteReconnectRecovery,
  )
  useLayoutEffect(() => {
    ensureSessionInterestRef.current = mainInterest.ensureSessionInterest
    getInterestFailureCodeRef.current = mainInterest.getInterestFailureCode
  }, [mainInterest.ensureSessionInterest, mainInterest.getInterestFailureCode])

  const refreshAfterUtilityRecovery = useEffectEvent(() => {
    void runtime.refetchRuntimePreparation()
    conversation.history.retryRead()
    if (activeSideChatId) sideChatFlow.conversation.history.retryRead()
  })
  useEffect(() => {
    if (utilityRecovery > 0) refreshAfterUtilityRecovery()
  }, [utilityRecovery])

  const prevRemoteConnStateRef = useRef<string | undefined>(
    remoteControl.activeHost?.connectionState,
  )
  const retryAfterRemoteReconnect = useEffectEvent(() => {
    conversation.history.retryRead()
    if (activeSideChatId) sideChatFlow.conversation.history.retryRead()
    if (activeRemoteHostId) {
      void remoteControl.refreshRemoteHostCatalog(activeRemoteHostId)
    }
  })
  const recoverRemoteMediaOnReconnect = useEffectEvent(() => {
    panels.invalidateRemoteStreamedImages({ phase: 'reconnected', rehydrateActive: true })
  })
  const invalidateRemoteMediaOnDisconnect = useEffectEvent(() => {
    panels.invalidateRemoteStreamedImages({ phase: 'disconnected', rehydrateActive: false })
  })
  const clearRemoteSelectionOnExit = (nextHostKey: string): void => {
    panels.clearContextPanels({ clearMessageNavigation: true })
    const keepingCreation = Boolean(
      sessionSettings.creatingProjectId && sessionSettings.creatingTargetHostKey === nextHostKey,
    )
    if (!keepingCreation) {
      sessionSettings.clearCreationState()
    }
    sessionSettings.clearSessionSettingsState()
    setSideChatsOpen(false)
    setActiveSideChatId(undefined)
    setPreviewBackToSideChatId(undefined)
    selectedSessionIdRef.current = undefined
    setSelectedSessionId(undefined)
    if (!keepingCreation) {
      setSelectedProjectId(undefined)
    }
  }
  useEffect(() => {
    const nextState = remoteControl.isRemoteActive
      ? remoteControl.activeHost?.connectionState
      : undefined
    const prevState = prevRemoteConnStateRef.current
    prevRemoteConnStateRef.current = nextState
    if (remoteControl.isRemoteActive && prevState === 'connected' && nextState !== 'connected') {
      invalidateRemoteMediaOnDisconnect()
    }
    if (
      remoteControl.isRemoteActive &&
      nextState === 'connected' &&
      prevState !== undefined &&
      prevState !== 'connected'
    ) {
      recoverRemoteMediaOnReconnect()
      setRemoteReconnectRecovery((n) => n + 1)
    }
  }, [remoteControl.isRemoteActive, remoteControl.activeHost?.connectionState])
  useEffect(() => {
    if (remoteReconnectRecovery > 0) retryAfterRemoteReconnect()
  }, [remoteReconnectRecovery])

  const exitNoticeCheckedRef = useRef(false)
  useEffect(() => {
    if (exitNoticeCheckedRef.current || !runtime.preparation || runtime.preparation.firstUse) {
      return
    }
    exitNoticeCheckedRef.current = true
    void window.pact
      .consumeTerminalLastExitNotice?.()
      .then((result) => {
        if (!result?.ok || !result.value) return undefined
        const { unconfirmedCount } = result.value
        notifications.showWarning(t('app.notice.terminal_last_exit', { count: unconfirmedCount }))
        return undefined
      })
      .catch(() => undefined)
  }, [runtime.preparation, notifications, t])

  const updates = useAppUpdates(
    () => {
      presence.setNativeAttentionOpen(false)
      setSettingsPage('updates')
    },
    notifications.showToast,
    !notifications.toast &&
      !notifications.sessionReminder &&
      !presence.nativeQuitState &&
      runtime.preparation?.firstUse === false,
  )

  const showWorkspace = (): void => {
    const returningFromSettings = settingsPage !== null
    presence.beginUserSelection()
    presence.setNativeAttentionOpen(false)
    projectDefaults.clear()
    setSettingsPage(null)
    if (returningFromSettings && sessionSettings.creatingProjectId) {
      void sessionSettings.startSessionCreation(
        sessionSettings.creatingProjectId,
        sessionSettings.creatingGroupId,
        { forceForm: true },
      )
    }
  }

  const openProjectDefaults = (
    projectId: string,
    options?: { returnToCreate?: boolean; targetHostKey?: string },
  ): void => {
    const resolvedHostKey =
      options?.targetHostKey ??
      (remoteControl.isRemoteActive ? remoteControl.activeHostKey : 'local')
    const targetProject = resolvedHostKey.startsWith('remote:')
      ? remoteControl.remoteCatalog?.hostId === resolvedHostKey.slice('remote:'.length)
        ? remoteControl.remoteCatalog.projects.find((item) => item.id === projectId)
        : undefined
      : projectCatalog.catalog?.projects.find((item) => item.id === projectId)
    presence.beginUserSelection()
    bumpInspectorNavigationEpoch()
    presence.setNativeAttentionOpen(false)
    panels.clearContextPanels({ clearMessageNavigation: true })
    sessionSettings.setSessionSettingsOpen(false)
    setSideChatsOpen(false)
    setPreviewBackToSideChatId(undefined)
    setSettingsPage(null)
    if (!options?.returnToCreate) {
      sessionSettings.clearCreationState()
    }
    if (resolvedHostKey === remoteControl.activeHostKey) {
      setSelectedProjectId(projectId)
    }
    projectDefaults.open(projectId, {
      ...options,
      targetHostKey: resolvedHostKey,
      ...(targetProject ? { project: targetProject } : {}),
    })
  }

  const closeProjectDefaults = (): void => {
    const { returnToCreateProjectId, returnToCreateHostKey } = projectDefaults.close()
    if (returnToCreateProjectId) {
      const targetHostKey = returnToCreateHostKey ?? 'local'
      if (targetHostKey === remoteControl.activeHostKey) {
        void sessionSettings.startSessionCreation(
          returnToCreateProjectId,
          sessionSettings.creatingGroupId,
          { forceForm: true },
        )
      }
    }
  }

  const backToWorkspace = (): void => {
    const returningFromAttention = presence.nativeAttentionOpen
    showWorkspace()
    window.requestAnimationFrame(() => {
      const restoredContext = document.querySelector<HTMLDialogElement>(
        '.workspace-context-dialog[open]',
      )
      if (restoredContext) restoredContext.focus({ preventScroll: true })
      else if (
        !returningFromAttention ||
        !document.activeElement ||
        document.activeElement === document.body
      )
        settingsButtonRef.current?.focus({ preventScroll: true })
    })
  }

  const resetWorkspacePanelsForSelection = (): void => {
    setArchiveSearchSelection(undefined)
    setArchiveRestoreError(undefined)
    bumpInspectorNavigationEpoch()
    presence.setNativeAttentionOpen(false)
    panels.clearContextPanels({ clearMessageNavigation: true })
    setSettingsPage(null)
    projectDefaults.clear()
    sessionSettings.clearCreationState()
    sessionSettings.clearSessionSettingsState()
    if (activeSideChatId && !previewBackToSideChatId) {
      sideChatFlow.maybeDiscardEmptySideChat(activeSideChatId)
    }
    setSideChatsOpen(false)
    setActiveSideChatId(undefined)
    setPreviewBackToSideChatId(undefined)
    sideChatFlow.setSideChatHandoffKey(undefined)
  }

  const commitPendingHostTarget = (target: PendingHostTarget): void => {
    pendingHostTargetRef.current = undefined
    resetWorkspacePanelsForSelection()
    if (target.kind === 'create') {
      selectedSessionIdRef.current = undefined
      setSelectedSessionId(undefined)
      setSelectedProjectId(target.projectId)
      return
    }
    setSelectedProjectId(target.projectId)
    selectedSessionIdRef.current = target.sessionId
    setSelectedSessionId(target.sessionId)
    if (target.targetHostKey === 'local') {
      sessionWorkspace.retainSelected(target.sessionId)
      if (
        target.options?.projectId &&
        !target.options.sidebarHidden &&
        !target.options?.skipOpenedRecord
      ) {
        presence.requestSessionLocation(target.options.projectId, target.sessionId)
      }
      if (!target.options?.skipOpenedRecord) {
        presence.recordSessionOpened(
          target.sessionId,
          target.options?.openingId ?? crypto.randomUUID(),
        )
      }
    }
    target.options?.onCommitted?.()
  }

  useLayoutEffect(() => {
    handleActiveHostChangedRef.current = (nextKey: string, prevKey: string) => {
      if (prevKey.startsWith('remote:') && nextKey === 'local') {
        setReturningFromRemote(true)
      } else if (nextKey.startsWith('remote:')) {
        setReturningFromRemote(false)
      }
      const target = pendingHostTargetRef.current
      if (
        target &&
        target.switchId === hostSwitchSeqRef.current &&
        target.epoch === presence.userSelectionEpochRef.current
      ) {
        if (target.targetHostKey === nextKey) {
          commitPendingHostTarget(target)
        } else {
          clearRemoteSelectionOnExit(nextKey)
        }
        return
      }
      pendingHostTargetRef.current = undefined
      if (nextKey === 'local') {
        const isCurrentLocal = selectedSessionIdRef.current
          ? Boolean(
              sessionWorkspace.catalog?.sessions.some((s) => s.id === selectedSessionIdRef.current),
            )
          : Boolean(
              selectedProjectId &&
              projectCatalog.catalog?.projects.some((p) => p.id === selectedProjectId),
            )
        if (!isCurrentLocal) clearRemoteSelectionOnExit(nextKey)
      } else {
        const nextHostId = nextKey.slice('remote:'.length)
        const matchingCatalog =
          remoteControl.remoteCatalog?.hostId === nextHostId
            ? remoteControl.remoteCatalog
            : undefined
        const isCurrentOnNextRemote = selectedSessionIdRef.current
          ? Boolean(matchingCatalog?.sessions.some((s) => s.id === selectedSessionIdRef.current))
          : Boolean(
              selectedProjectId &&
              matchingCatalog?.projects.some((p) => p.id === selectedProjectId && !p.archivedAt),
            )
        if (!isCurrentOnNextRemote) clearRemoteSelectionOnExit(nextKey)
      }
    }
  })

  const runHostActivation = async (hostId: string | null): Promise<boolean> => {
    inFlightHostActivationsRef.current += 1
    try {
      return await remoteControl.activateHost(hostId)
    } finally {
      inFlightHostActivationsRef.current -= 1
    }
  }

  const activateHostForTarget = (
    hostId: string | null,
    target: PendingHostTarget,
    onActivated?: () => Promise<void> | void,
    onFinally?: () => void,
  ): void => {
    pendingHostTargetRef.current = target
    void (async () => {
      try {
        const activated = await runHostActivation(hostId)
        const pending = pendingHostTargetRef.current
        const epochCurrent = target.epoch === presence.userSelectionEpochRef.current
        if (pending?.switchId === target.switchId) {
          pendingHostTargetRef.current = undefined
          if (
            activated &&
            epochCurrent &&
            remoteControl.getActiveHostKey() === target.targetHostKey
          ) {
            commitPendingHostTarget(pending)
          }
        }
        if (target.switchId !== hostSwitchSeqRef.current || !epochCurrent) return
        if (!activated) {
          notifications.showWarning(t('app.notice.session_unavailable'))
          return
        }
        await onActivated?.()
      } finally {
        if (pendingHostTargetRef.current?.switchId === target.switchId) {
          pendingHostTargetRef.current = undefined
        }
        onFinally?.()
      }
    })()
  }

  const selectSession = (sessionId: string, options?: SelectSessionOptions): void => {
    const selectionEpoch = options?.native
      ? presence.userSelectionEpochRef.current
      : presence.beginUserSelection()
    const activeKey = remoteControl.getActiveHostKey()
    const currentRemoteId = activeKey.startsWith('remote:')
      ? activeKey.slice('remote:'.length)
      : undefined
    const matchingRemote =
      currentRemoteId && remoteControl.remoteCatalog?.hostId === currentRemoteId
        ? remoteControl.remoteCatalog
        : undefined
    const isRemoteTarget =
      Boolean(currentRemoteId) &&
      ((!options?.native && Boolean(options?.skipOpenedRecord)) ||
        Boolean(matchingRemote?.sessions.some((item) => item.id === sessionId)) ||
        Boolean(
          options?.projectId &&
          matchingRemote?.projects.some((project) => project.id === options.projectId),
        ))
    const session = (
      isRemoteTarget ? matchingRemote?.sessions : sessionWorkspace.catalog?.sessions
    )?.find((item) => item.id === sessionId)
    const projectId = options?.projectId ?? session?.projectId
    const targetHostKey = isRemoteTarget ? activeKey : 'local'
    const target: PendingHostTarget = {
      kind: 'session',
      switchId: ++hostSwitchSeqRef.current,
      epoch: selectionEpoch,
      targetHostKey,
      projectId,
      sessionId,
      options,
    }
    if (!isRemoteTarget && (activeKey !== 'local' || inFlightHostActivationsRef.current > 0)) {
      activateHostForTarget(null, target)
      return
    }
    if (isRemoteTarget && currentRemoteId && inFlightHostActivationsRef.current > 0) {
      activateHostForTarget(currentRemoteId, target)
      return
    }
    commitPendingHostTarget(target)
  }

  const selectRemoteSession = (hostId: string, projectId: string, sessionId: string): void => {
    const selectionEpoch = presence.beginUserSelection()
    const switchId = ++hostSwitchSeqRef.current
    const nextHostKey = `remote:${hostId}`
    const target: PendingHostTarget = {
      kind: 'session',
      switchId,
      epoch: selectionEpoch,
      targetHostKey: nextHostKey,
      projectId,
      sessionId,
    }
    if (
      remoteControl.getActiveHostKey() === nextHostKey &&
      inFlightHostActivationsRef.current === 0
    ) {
      commitPendingHostTarget(target)
      void runHostActivation(hostId)
      return
    }
    activateHostForTarget(hostId, target)
  }

  const startSessionAcrossHost = (
    hostId: string | null,
    targetProject: Project | undefined,
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean | undefined },
  ): void => {
    const targetHostKey = hostId === null ? 'local' : `remote:${hostId}`
    const isQuickCreate = Boolean(!options?.forceForm && targetProject?.hasCustomSessionDefaults)
    const admission = sessionSettings.acquireRemoteCreationAdmission(
      { projectId, groupId, hostKey: targetHostKey },
      isQuickCreate,
    )
    if (!admission) return
    activateHostForTarget(
      hostId,
      {
        kind: 'create',
        switchId: ++hostSwitchSeqRef.current,
        epoch: admission.epoch,
        targetHostKey,
        projectId,
      },
      () =>
        sessionSettings.startSessionCreation(projectId, groupId, {
          ...options,
          targetHostKey,
          preAcquiredEpoch: admission.epoch,
          preAcquiredQuickLock: isQuickCreate,
          releaseAdmission: admission.release,
          ...(targetProject ? { targetProject } : {}),
        }),
      admission.release,
    )
  }

  const startRemoteSession = (
    hostId: string,
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean | undefined },
  ): void => {
    const targetProject =
      remoteControl.remoteCatalog?.hostId === hostId
        ? remoteControl.remoteCatalog.projects.find((item) => item.id === projectId)
        : undefined
    startSessionAcrossHost(hostId, targetProject, projectId, groupId, options)
  }

  const startSession = (
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean | undefined },
  ): void => {
    const localProject = projectCatalog.catalog?.projects.find(
      (project) => project.id === projectId,
    )
    const isLocalProject = Boolean(localProject)
    const activeKey = remoteControl.getActiveHostKey()
    if (isLocalProject && (activeKey !== 'local' || inFlightHostActivationsRef.current > 0)) {
      startSessionAcrossHost(null, localProject, projectId, groupId, options)
      return
    }
    if (
      !isLocalProject &&
      activeKey.startsWith('remote:') &&
      inFlightHostActivationsRef.current > 0
    ) {
      const hostId = activeKey.slice('remote:'.length)
      const remoteProject =
        remoteControl.remoteCatalog?.hostId === hostId
          ? remoteControl.remoteCatalog.projects.find((item) => item.id === projectId)
          : undefined
      startSessionAcrossHost(hostId, remoteProject, projectId, groupId, options)
      return
    }
    void sessionSettings.startSessionCreation(
      projectId,
      groupId,
      isLocalProject ? { ...options, targetHostKey: 'local' } : options,
    )
  }

  const switchToLocalHost = (): void => {
    const selectionEpoch = presence.beginUserSelection()
    const target: PendingHostTarget = {
      kind: 'create',
      switchId: ++hostSwitchSeqRef.current,
      epoch: selectionEpoch,
      targetHostKey: 'local',
      projectId: undefined,
    }
    if (remoteControl.getActiveHostKey() !== 'local' || inFlightHostActivationsRef.current > 0) {
      activateHostForTarget(null, target)
      return
    }
    commitPendingHostTarget(target)
  }

  const enterResolvedSession = (change: SessionCatalogChange, openingId: string): void => {
    acceptSessionCatalogChange(queryClient, change)
    const accepted = queryClient
      .getQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog)
      ?.sessions.find((session) => session.id === change.session.id)
    const projects = queryClient.getQueryData<ProjectCatalogState>(projectCatalogQueryKeys.catalog)
    if (
      !accepted ||
      accepted.status === 'archived' ||
      (projects && !projects.projects.some((project) => project.id === accepted.projectId))
    ) {
      notifications.showWarning(t('app.notice.session_unavailable'))
      return
    }
    const sideChat =
      change.resolvedSideChat && change.resolvedSideChat.status !== 'archived'
        ? change.resolvedSideChat
        : undefined
    selectSession(accepted.id, {
      projectId: accepted.projectId,
      openingId,
      native: true,
      sidebarHidden: accepted.sidebarHidden,
      skipOpenedRecord: Boolean(change.resolvedSideChat),
      ...(sideChat ? { onCommitted: () => sideChatFlow.applyResolvedSideChat(sideChat) } : {}),
    })
  }

  useLayoutEffect(() => {
    prepareCreationRef.current = () => {
      bumpInspectorNavigationEpoch()
      projectDefaults.clear()
      panels.clearContextPanels({ clearMessageNavigation: true })
      if (activeSideChatId) {
        sideChatFlow.maybeDiscardEmptySideChat(activeSideChatId)
      }
      setActiveSideChatId(undefined)
      setSideChatsOpen(false)
      setPreviewBackToSideChatId(undefined)
      sideChatFlow.setSideChatHandoffKey(undefined)
    }
    prepareSessionSettingsRef.current = () => {
      bumpInspectorNavigationEpoch()
      panels.clearContextPanels()
      if (activeSideChatId) {
        sideChatFlow.maybeDiscardEmptySideChat(activeSideChatId)
      }
      setSideChatsOpen(false)
      setPreviewBackToSideChatId(undefined)
    }
    clearPanelsForSideChatRef.current = () => {
      panels.clearContextPanels()
      sessionSettings.clearSessionSettingsState()
    }
    selectParentSessionRef.current = (sessionId, projectId) => {
      selectSession(sessionId, {
        projectId,
        ...(remoteControl.isRemoteActive ? { skipOpenedRecord: true } : {}),
      })
    }
  })

  const { openAttentionSession } = useNativeNavigation({
    presence,
    showWarning: notifications.showWarning,
    onEnterResolvedSession: enterResolvedSession,
    onBackToWorkspace: backToWorkspace,
  })

  const openCrossSession = (sessionId: string, projectId?: string): void => {
    openCrossSessionTarget(
      {
        isRemoteActive: remoteControl.isRemoteActive,
        activeSessions: remoteControl.isRemoteActive
          ? remoteControl.remoteCatalog?.sessions
          : sessionWorkspace.catalog?.sessions,
        selectSession,
        openAttentionSession,
        showWarning: notifications.showWarning,
        unavailableMessage: t('app.notice.session_unavailable'),
        captureNavigationGuard: () => {
          const epoch = presence.userSelectionEpochRef.current
          const hostKey = remoteControl.getActiveHostKey()
          return () =>
            presence.userSelectionEpochRef.current === epoch &&
            remoteControl.getActiveHostKey() === hostKey
        },
      },
      sessionId,
      projectId,
    )
  }

  const clearSelectedSessionState = (): void => {
    bumpInspectorNavigationEpoch()
    panels.clearContextPanels()
    selectedSessionIdRef.current = undefined
    setSelectedSessionId(undefined)
    sessionSettings.clearSessionSettingsState()
    setSideChatsOpen(false)
    setActiveSideChatId(undefined)
    setPreviewBackToSideChatId(undefined)
    sideChatFlow.setSideChatHandoffKey(undefined)
  }

  const handleSessionRemovedFromWorkspace = (
    sessionId: string,
    projectId: string,
    hostKey = 'local',
  ): void => {
    const sameActiveHost = hostKey === remoteControl.activeHostKey
    if (sameActiveHost) {
      conversation.evictWarmWindows?.({ sessionId })
    }
    const wasSelected = sameActiveHost && selectedSessionIdRef.current === sessionId
    if (wasSelected) {
      clearSelectedSessionState()
      setSelectedProjectId(projectId)
      return
    }
    if (
      sameActiveHost &&
      (activeSideChatId === sessionId || previewBackToSideChatId === sessionId)
    ) {
      if (activeSideChatId === sessionId) setActiveSideChatId(undefined)
      if (previewBackToSideChatId === sessionId) setPreviewBackToSideChatId(undefined)
      sideChatFlow.setSideChatHandoffKey(undefined)
    }
  }

  useLayoutEffect(() => {
    handleSessionDeletedPushRef.current = (sessionId, projectId, hostKey = 'local') => {
      if (hostKey === remoteControl.activeHostKey) {
        queryClient.removeQueries({ queryKey: conversationQueryKeys.session(sessionId) })
        queryClient.removeQueries({
          queryKey: sessionWorkspaceQueryKeys.settings(sessionId),
        })
        sideChatFlow.purgeSideChatCaches({ sessionId })
      }
      handleSessionRemovedFromWorkspace(sessionId, projectId, hostKey)
    }
  })

  const archive = useArchiveFlow({
    queryClient,
    projectCatalog,
    sessionWorkspace,
    userSelectionEpochRef: presence.userSelectionEpochRef,
    beginUserSelection: presence.beginUserSelection,
    requestSessionLocation: presence.requestSessionLocation,
    settingsButtonRef,
    showToast: notifications.showToast,
    showWarning: notifications.showWarning,
    showError: notifications.showError,
    purgeSideChatCaches: sideChatFlow.purgeSideChatCaches,
    onSessionArchived: handleSessionRemovedFromWorkspace,
    onProjectArchived: (projectId, hostKey) => {
      if (hostKey === remoteControl.activeHostKey) {
        conversation.evictWarmWindows?.({ projectId })
      }
      if (hostKey === 'local') {
        void import('./components/terminal/terminal-view-cache')
          .then((module) => module.disposeProjectTerminalViews(projectId))
          .catch(() => undefined)
      }
      const sourceSessions = hostKey.startsWith('remote:')
        ? remoteControl.remoteCatalog?.sessions
        : sessionWorkspace.catalog?.sessions
      const selectedSession = sourceSessions?.find(
        (session) => session.id === selectedSessionIdRef.current,
      )
      if (hostKey === remoteControl.activeHostKey && selectedSession?.projectId === projectId) {
        clearSelectedSessionState()
      }
      if (
        hostKey === remoteControl.activeHostKey &&
        sessionSettings.creatingProjectId === projectId
      ) {
        sessionSettings.cancelSessionCreation()
      }
      if (
        projectDefaults.editingTargetHostKey === hostKey &&
        projectDefaults.editingProjectId === projectId
      ) {
        projectDefaults.clear()
      }
      if (hostKey === remoteControl.activeHostKey && selectedProjectId === projectId) {
        setSelectedProjectId(undefined)
      }
    },
    onProjectRestored: (projectId, hostKey) => {
      if (hostKey !== remoteControl.activeHostKey) {
        return
      }
      panels.clearContextPanels()
      projectDefaults.clear()
      sessionSettings.clearCreationState()
      sessionSettings.setSessionSettingsOpen(false)
      setSettingsPage(null)
      setSelectedProjectId(projectId)
      setSelectedSessionId(undefined)
    },
    remoteContext: {
      activeHostKey: remoteControl.activeHostKey,
      isRemoteActive: remoteControl.isRemoteActive,
      remoteHostId: remoteControl.remoteCatalog?.hostId,
      remoteProjects: remoteControl.remoteCatalog?.projects ?? [],
      remoteSessions: remoteControl.remoteCatalog?.sessions ?? [],
      onRemoteSessionDeleted: remoteControl.removeRemoteSession,
      onRemoteProjectsChanged: remoteControl.replaceRemoteProjects,
      onRefreshRemoteCatalog: remoteControl.refreshRemoteHostCatalog,
    },
  })

  const undoMainWorkspaceChanges = async (changeSetId: string, path?: string): Promise<boolean> => {
    try {
      return await conversation.undoWorkspaceChanges(changeSetId, path)
    } catch {
      notifications.showError(t('app.notice.undo_changes_failed'))
      return false
    }
  }

  const undoSideChatWorkspaceChanges = async (
    changeSetId: string,
    path?: string,
  ): Promise<boolean> => {
    try {
      return await sideChatFlow.conversation.undoWorkspaceChanges(changeSetId, path)
    } catch {
      notifications.showError(t('app.notice.undo_changes_failed'))
      return false
    }
  }

  const undoWorkspaceFile = async (changeSetId: string, path: string): Promise<boolean> => {
    if (
      activeSideChatId &&
      panels.visibleWorkspaceChangesPanel?.sessionId === activeSideChatId &&
      panels.visibleWorkspaceChangesPanel.changeSetId === changeSetId
    ) {
      return undoSideChatWorkspaceChanges(changeSetId, path)
    }
    return undoMainWorkspaceChanges(changeSetId, path)
  }

  const { syncWorktreeForParentSession } = sideChatFlow
  const liveSnapshotSession = conversation.snapshot?.session
  useEffect(() => {
    if (!liveSnapshotSession || conversation.history.warmUnverified) return
    const liveWorktree = liveSnapshotSession.worktree
    syncWorktreeForParentSession(liveSnapshotSession.id, liveWorktree)
    if (remoteControl.isRemoteActive) return
    queryClient.setQueryData<SessionCatalogCache>(sessionWorkspaceQueryKeys.catalog, (cache) => {
      if (!cache) return cache
      const idx = cache.sessions.findIndex((item) => item.id === liveSnapshotSession.id)
      if (idx < 0) return cache
      const existing = cache.sessions[idx]!
      const worktreeUnchanged =
        existing.worktree?.id === liveWorktree?.id &&
        existing.worktree?.status === liveWorktree?.status &&
        existing.worktree?.canonicalPath === liveWorktree?.canonicalPath &&
        existing.worktree?.branchName === liveWorktree?.branchName &&
        existing.worktree?.mergedCommitOid === liveWorktree?.mergedCommitOid &&
        existing.worktree?.mergedAt === liveWorktree?.mergedAt
      const roUnchanged =
        liveSnapshotSession.autoApproveReadOnlyDelegations === undefined ||
        Boolean(existing.autoApproveReadOnlyDelegations) ===
          liveSnapshotSession.autoApproveReadOnlyDelegations
      const limitUnchanged =
        liveSnapshotSession.delegationLimitDisabled === undefined ||
        Boolean(existing.delegationLimitDisabled) === liveSnapshotSession.delegationLimitDisabled
      const existingGrants = existing.autoApproveWriteGrants ?? []
      const liveGrants = liveSnapshotSession.autoApproveWriteGrants
      const grantsUnchanged =
        liveGrants === undefined ||
        (existingGrants.length === liveGrants.length &&
          existingGrants.every(
            (grant, i) =>
              grant.roleId === liveGrants[i]?.roleId &&
              grant.definitionRevision === liveGrants[i]?.definitionRevision &&
              grant.agentId === liveGrants[i]?.agentId,
          ))
      if (worktreeUnchanged && roUnchanged && limitUnchanged && grantsUnchanged) {
        return cache
      }
      const nextSession = { ...existing, worktree: liveWorktree }
      if (liveSnapshotSession.autoApproveReadOnlyDelegations !== undefined) {
        if (liveSnapshotSession.autoApproveReadOnlyDelegations) {
          nextSession.autoApproveReadOnlyDelegations = true
        } else {
          delete nextSession.autoApproveReadOnlyDelegations
        }
      }
      if (liveSnapshotSession.delegationLimitDisabled !== undefined) {
        if (liveSnapshotSession.delegationLimitDisabled) {
          nextSession.delegationLimitDisabled = true
        } else {
          delete nextSession.delegationLimitDisabled
        }
      }
      if (liveGrants !== undefined) {
        if (liveGrants.length > 0) {
          nextSession.autoApproveWriteGrants = liveGrants
        } else {
          delete nextSession.autoApproveWriteGrants
        }
      }
      const nextSessions = [...cache.sessions]
      nextSessions[idx] = nextSession
      return { ...cache, sessions: nextSessions }
    })
  }, [
    conversation.history.warmUnverified,
    liveSnapshotSession,
    queryClient,
    remoteControl.isRemoteActive,
    syncWorktreeForParentSession,
  ])

  const handleSelectSearchHit = useWorkspaceSearchNavigation({
    queryClient,
    selectedSessionId,
    selectedSessionIdRef,
    catalogSessions: remoteControl.isRemoteActive
      ? (remoteControl.remoteCatalog?.sessions ?? [])
      : (sessionWorkspace.catalog?.sessions ?? []),
    isRemoteActive: remoteControl.isRemoteActive,
    setArchiveSearchSelection: (value) => {
      setArchiveSearchSelection(value)
      setArchiveRestoreError(undefined)
    },
    residentMessages: conversation.snapshot?.messages,
    userSelectionEpochRef: presence.userSelectionEpochRef,
    inspectorNavigationEpochRef,
    beginUserSelection: presence.beginUserSelection,
    bumpInspectorNavigationEpoch,
    selectSession,
    panels,
    clearSessionSettingsState: sessionSettings.clearSessionSettingsState,
    setPreviewBackToSideChatId,
    applyResolvedSideChat: sideChatFlow.applyResolvedSideChat,
    showWarning: notifications.showWarning,
    showToast: notifications.showToast,
  })

  const restoreSearchArchive = async (): Promise<void> => {
    if (
      !archiveSearchContext ||
      archiveRestoreInFlight.current ||
      !window.pact.resolveWorkspaceSearchHit
    )
      return
    const { change, recreateWorktree } = archiveSearchContext
    const sideChat =
      change.resolvedSideChat?.id === activeSideChatId ? change.resolvedSideChat : undefined
    const restoreTarget = archivedMainSession ?? sideChat
    if (!restoreTarget) return
    const epoch = presence.userSelectionEpochRef.current
    const isCurrent = () =>
      selectedSessionIdRef.current === change.session.id &&
      presence.userSelectionEpochRef.current === epoch
    const resolve = (sessionId: string) =>
      window.pact
        .resolveWorkspaceSearchHit?.({
          projectId: change.session.projectId,
          sessionId,
        })
        .catch(() => undefined)
    archiveRestoreInFlight.current = true
    setArchiveRestoreError(undefined)
    try {
      // Verify the saved state before any retry following an uncertain delivery.
      const targetId = sideChat?.id ?? restoreTarget.id
      const prior = await resolve(targetId)
      if (!isCurrent()) return
      if (!prior?.ok) {
        setArchiveRestoreError(t('conversation.archive.restore_unconfirmed'))
        return
      }
      const priorChange = prior.value.change
      if (
        priorChange.session.status !== 'archived' &&
        priorChange.resolvedSideChat?.status !== 'archived'
      ) {
        acceptSessionCatalogChange(queryClient, priorChange)
        if (priorChange.resolvedSideChat)
          sideChatFlow.applyResolvedSideChat(priorChange.resolvedSideChat)
        setArchiveSearchSelection(undefined)
        conversation.history.retryRead()
        if (priorChange.resolvedSideChat) sideChatFlow.conversation.history.retryRead()
        return
      }
      if (recreateWorktree !== prior.value.recreateWorktree) {
        setArchiveSearchSelection(prior.value)
        return
      }
      let failure: AppError | undefined
      const restored = await sessionWorkspace.restore(
        priorChange.session.status === 'archived' ? priorChange.session.id : targetId,
        'local',
        (_code, error) => {
          failure = error
          return true
        },
        recreateWorktree ? 'rebuild' : 'verify',
      )
      const saved = await resolve(targetId)
      if (!isCurrent()) return
      if (saved?.ok) {
        const current = saved.value.change
        if (current.session.status !== 'archived') {
          acceptSessionCatalogChange(queryClient, current)
          if (current.resolvedSideChat) sideChatFlow.applyResolvedSideChat(current.resolvedSideChat)
          conversation.history.retryRead()
          if (current.resolvedSideChat) sideChatFlow.conversation.history.retryRead()
        }
        if (
          current.session.status !== 'archived' &&
          current.resolvedSideChat?.status !== 'archived'
        ) {
          setArchiveSearchSelection(undefined)
          return
        }
        setArchiveSearchSelection(saved.value)
      } else if (restored && !sideChat) {
        setArchiveSearchSelection(undefined)
        conversation.history.retryRead()
        return
      }
      setArchiveRestoreError(
        failure?.messageKey
          ? localizeAppError(failure, tKey, t)
          : !saved?.ok || failure?.code === 'UNCERTAIN' || restored
            ? t('conversation.archive.restore_unconfirmed')
            : t('conversation.archive.restore_failed'),
      )
    } finally {
      archiveRestoreInFlight.current = false
    }
  }
  const archiveRestore = archiveSearchContext
    ? {
        recreateWorktree: archiveSearchContext.recreateWorktree,
        busy: Boolean(sessionWorkspace.restoringSessionId),
        error: archiveRestoreError,
        onRestore: () => void restoreSearchArchive(),
      }
    : undefined

  const toastNotice = notifications.toast ? (
    <AppToast
      key={notifications.toast.id}
      message={notifications.toast.message}
      tone={notifications.toast.tone}
      onDismiss={notifications.dismissToast}
    />
  ) : undefined
  const currentReminder = notifications.sessionReminder?.current
  const sessionReminderNotice =
    currentReminder &&
    presence.documentVisible &&
    presence.windowFocused &&
    !notifications.toast &&
    !presence.nativeQuitState &&
    !(selectedSessionId === currentReminder.sessionId && conversationVisible) ? (
      <SessionReminder
        key={currentReminder.id}
        reminder={currentReminder}
        pendingCount={notifications.sessionReminder?.pending ?? 1}
        aboveComposer={
          Boolean(selectedSessionId) && conversationVisible && !presence.nativeAttentionOpen
        }
        onView={() => notifications.viewSessionReminder(currentReminder)}
        onDismiss={() => notifications.dismissSessionReminder(currentReminder)}
      />
    ) : undefined
  const quitConfirmation = presence.nativeQuitState ? (
    <NativeQuitConfirmation
      key={presence.nativeQuitState.operationId}
      state={presence.nativeQuitState}
    />
  ) : null
  const activeLocalTelemetrySessionId = remoteControl.isRemoteActive
    ? null
    : sideChatsTabVisible && activeSideChatId
      ? activeSideChatId
      : (selectedSessionId ?? null)
  const rawRemoteTelemetrySessionId = remoteControl.isRemoteActive
    ? sideChatsTabVisible && activeSideChatId
      ? activeSideChatId
      : (selectedSessionId ?? null)
    : null
  const remoteTelemetryView = remoteControl.isRemoteActive
    ? {
        hostKey: remoteControl.activeHost?.hostKey ?? remoteControl.activeHostKey,
        ...(remoteControl.activeHost?.hostName
          ? { hostLabel: remoteControl.activeHost.hostName }
          : {}),
        remoteSessionId:
          rawRemoteTelemetrySessionId &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(
            rawRemoteTelemetrySessionId,
          )
            ? rawRemoteTelemetrySessionId
            : null,
      }
    : undefined
  const localTelemetry = useLocalTelemetry(activeLocalTelemetrySessionId, remoteTelemetryView)
  const effectiveSettingsPage: SettingsPage =
    settingsPage === 'local-telemetry' && !localTelemetry.enabled
      ? 'session-defaults'
      : settingsPage
  const renderWithLocalTelemetry = (screen: React.JSX.Element): React.JSX.Element => (
    <>
      {screen}
      <LocalTelemetryOverlay
        sessionId={activeLocalTelemetrySessionId}
        suspended={Boolean(presence.nativeQuitState)}
        telemetry={localTelemetry}
      />
    </>
  )

  const { preparation, readyAgentSet } = runtime
  useEffect(() => {
    const scopeKey = `${remoteControl.activeHostKey}:${selectedSessionId ?? ''}:${activeSideChatId ?? ''}`
    const mainLoaded = !selectedSessionId || conversation.snapshot?.session.id === selectedSessionId
    const sideLoaded =
      !activeSideChatId || sideChatFlow.conversation.snapshot?.session.id === activeSideChatId
    if (!mainLoaded || !sideLoaded) return
    const runs = [
      ...(conversation.snapshot?.runs ?? []),
      ...(sideChatFlow.conversation.snapshot?.runs ?? []),
    ]
    const currentStatuses = new Map<string, string>()
    for (const run of runs) {
      currentStatuses.set(run.id, run.status)
    }
    const prev = cannotVerifyRunBaselineRef.current
    if (prev.scopeKey !== scopeKey) {
      // Initial hydration or session/host switch establishes baseline only — never replay historical runs.
      cannotVerifyRunBaselineRef.current = { scopeKey, statuses: currentStatuses }
      return
    }
    const progressedRuns = runs.filter((run) => {
      const priorStatus = prev.statuses.get(run.id)
      if (run.status === 'running') return priorStatus !== 'running'
      if (run.status === 'completed') {
        return priorStatus !== undefined && priorStatus !== 'completed'
      }
      return false
    })
    // Keep baseline synced strictly to currently resident run IDs (bounded by resident windows).
    cannotVerifyRunBaselineRef.current = { scopeKey, statuses: currentStatuses }
    if (remoteControl.isRemoteActive || !preparation || progressedRuns.length === 0) return
    const cannotVerifyByAgent = new Map(
      preparation.agents
        .filter((agent) => agent.state === 'cannot_verify')
        .map((agent) => [agent.agentId, agent.checkedAt] as const),
    )
    if (cannotVerifyByAgent.size === 0) return
    let shouldInvalidate = false
    for (const run of progressedRuns) {
      const checkedAt = cannotVerifyByAgent.get(run.agentId)
      if (!checkedAt) continue
      const agentScopeKey = `${remoteControl.activeHostKey}:${run.agentId}`
      if (cannotVerifyLastCheckedAtRef.current.get(agentScopeKey) === checkedAt) continue
      cannotVerifyLastCheckedAtRef.current.set(agentScopeKey, checkedAt)
      shouldInvalidate = true
    }
    if (shouldInvalidate) {
      void queryClient.invalidateQueries({
        queryKey: foundationQueryKeys.runtimePreparation,
        exact: true,
      })
    }
  }, [
    activeSideChatId,
    conversation.snapshot?.runs,
    conversation.snapshot?.session.id,
    sideChatFlow.conversation.snapshot?.runs,
    sideChatFlow.conversation.snapshot?.session.id,
    preparation,
    queryClient,
    remoteControl.activeHostKey,
    remoteControl.isRemoteActive,
    selectedSessionId,
  ])

  const focusRelevantAgents = useMemo<readonly RuntimeAgentId[] | undefined>(() => {
    const mainReq = selectedMainSession
      ? requiredAgentsForSession(selectedMainSession, conversation.snapshot?.sessionIssues)
      : preparation?.defaultConfiguredAgents
    const sideReq =
      sideChatsOpen && activeSideChatSession
        ? requiredAgentsForSession(
            activeSideChatSession,
            sideChatFlow.conversation.snapshot?.sessionIssues,
          )
        : undefined
    if (!mainReq && !sideReq) return undefined
    return [...new Set([...(mainReq ?? []), ...(sideReq ?? [])])]
  }, [
    activeSideChatSession,
    conversation.snapshot?.sessionIssues,
    preparation?.defaultConfiguredAgents,
    selectedMainSession,
    sideChatFlow.conversation.snapshot?.sessionIssues,
    sideChatsOpen,
  ])
  useLayoutEffect(() => {
    focusRelevantAgentsRef.current = focusRelevantAgents
  }, [focusRelevantAgents])

  const hostStatusFailed = !remoteControl.hostResolved && Boolean(remoteControl.loadError)
  if (
    returningFromRemote &&
    !remoteControl.isRemoteActive &&
    (Boolean(preparation) || Boolean(runtime.preparationError) || hostStatusFailed)
  ) {
    setReturningFromRemote(false)
  }
  const awaitingInitialBootstrap =
    !remoteControl.isRemoteActive &&
    !returningFromRemote &&
    !runtime.workspaceBootstrapped &&
    !preparation &&
    !runtime.preparationError &&
    !hostStatusFailed

  if (settingsPage !== 'updates' && awaitingInitialBootstrap) {
    return renderWithLocalTelemetry(
      <>
        <div className="h-full w-full bg-canvas" aria-busy="true" />
        {quitConfirmation}
      </>,
    )
  }

  const showStartupLoadError =
    !remoteControl.isRemoteActive &&
    !runtime.workspaceBootstrapped &&
    !preparation &&
    (Boolean(runtime.preparationError) || hostStatusFailed)

  if (settingsPage !== 'updates' && showStartupLoadError) {
    return renderWithLocalTelemetry(
      <>
        <section className="flex h-full min-h-0 w-full flex-col bg-canvas text-primary">
          <header className="pact-titlebar h-12 shrink-0 bg-canvas">
            <div className="pact-titlebar-content flex h-full items-center px-section">
              <span className="text-body font-medium tracking-[-0.015em]">Pact</span>
            </div>
          </header>
          <main className="flex flex-1 items-center justify-center p-section">
            <div
              role="alert"
              data-pact-startup-load-error
              className="flex w-full max-w-md flex-col gap-3 rounded-card border border-danger/30 bg-surface-raised p-section shadow-xs"
            >
              <h1 className="text-subtitle font-medium text-primary">
                {t('agent_clis.startup_load_error_title')}
              </h1>
              <ScrollArea
                as="p"
                inset="compact"
                className="max-h-48"
                viewportClassName="m-0 break-words text-caption leading-relaxed text-secondary"
              >
                {hostStatusFailed
                  ? (remoteControl.loadError ?? t('agent_clis.local_load_error'))
                  : (localizeAppError(runtime.actionError, tKey, t) ??
                    runtime.preparationError ??
                    t('agent_clis.local_load_error'))}
              </ScrollArea>
              <div className="flex justify-end">
                <button
                  type="button"
                  className="primary-action-button"
                  disabled={hostStatusFailed ? remoteControl.loading : runtime.loading}
                  onClick={() => {
                    if (hostStatusFailed) remoteControl.retry()
                    else void runtime.retryLocalHydration()
                  }}
                >
                  {t('common.retry')}
                </button>
              </div>
            </div>
          </main>
        </section>
        {toastNotice}
        {quitConfirmation}
      </>,
    )
  }

  const showOnboardingGate =
    !remoteControl.isRemoteActive &&
    !runtime.workspaceBootstrapped &&
    Boolean(preparation?.firstUse && !runtime.showFirstUseDefaults)

  if (settingsPage !== 'updates' && showOnboardingGate) {
    return renderWithLocalTelemetry(
      <>
        <RuntimePreparationView
          preparation={preparation}
          loading={runtime.loading}
          explicitRecheck={runtime.refreshingAll}
          recheckSinceIso={runtime.recheckSinceIso}
          choosingAgent={runtime.choosingAgent}
          error={localizeAppError(runtime.actionError, tKey, t) ?? runtime.preparationError}
          canReturnToWorkspace={false}
          onBack={() => undefined}
          onRetry={() => {
            void runtime.recheckLocalAgents({ refreshShellPath: true })
          }}
          onContinue={() => {
            runtime.clearActionError()
            if (preparation?.firstUse) runtime.setShowFirstUseDefaults(true)
          }}
          onChooseExecutable={(agentId) => void runtime.chooseRuntimeExecutable(agentId)}
        />
        {toastNotice}
        {quitConfirmation}
      </>,
    )
  }

  if (
    settingsPage !== 'updates' &&
    !remoteControl.isRemoteActive &&
    !runtime.workspaceBootstrapped &&
    preparation?.firstUse &&
    runtime.showFirstUseDefaults
  ) {
    return renderWithLocalTelemetry(
      <>
        <DefaultSessionOnboardingView
          editorState={runtime.defaultSessionSettings.editorState}
          runtimePreparation={preparation}
          loading={runtime.defaultSessionSettings.loading}
          saving={runtime.defaultSessionSettings.saving}
          saveError={runtime.defaultSessionSettings.saveError}
          loadError={runtime.defaultSessionSettings.loadError}
          onRetry={() => runtime.defaultSessionSettings.retry()}
          onBackToRuntimeSetup={() => runtime.setShowFirstUseDefaults(false)}
          onSave={(nextSettings, options) =>
            void runtime.saveDefaultSessionSettings(nextSettings, options)
          }
        />
        {toastNotice}
        {quitConfirmation}
      </>,
    )
  }

  const mainRequiredAgents = selectedMainSession
    ? requiredAgentsForSession(selectedMainSession, conversation.snapshot?.sessionIssues)
    : preparation?.defaultConfiguredAgents?.filter((agentId) => {
        const entry = preparation.agents.find((agent) => agent.agentId === agentId)
        return !entry || isRuntimeAgentEnabled(entry)
      })
  const activeWorkspaceDiff =
    changesTabVisible && panels.visibleWorkspaceChangesPanel
      ? {
          sessionId: panels.visibleWorkspaceChangesPanel.sessionId,
          changeSetId: panels.visibleWorkspaceChangesPanel.changeSetId,
          path: panels.visibleWorkspaceChangesPanel.path,
        }
      : undefined
  const closeRightContext = (): void => {
    bumpInspectorNavigationEpoch()
    panels.clearContextPanels()
    setPreviewBackToSideChatId(undefined)
    sessionSettings.setSessionSettingsOpen(false)
    if (activeSideChatId && sideChatFlow.maybeDiscardEmptySideChat(activeSideChatId)) {
      setActiveSideChatId(undefined)
    }
    setSideChatsOpen(false)
  }
  const relevantWorkspaceAgents = mainRequiredAgents
  const matchingRemoteCatalogReadyAgents =
    remoteControl.isRemoteActive &&
    activeRemoteHostId &&
    remoteControl.remoteCatalog?.hostId === activeRemoteHostId
      ? remoteControl.remoteCatalog.readyAgents
      : undefined
  // Derive active-host action permissions uniformly from the active host's readiness snapshot
  // via `isRuntimeAgentEnabled && !isConfirmedHardRuntimeFailure`, falling back to matching
  // sidebar catalog summary only while the active remote host's snapshot is still loading.
  const activeSnapshotAllowedAgents = preparation
    ? new Set<RuntimeAgentId>(
        preparation.agents
          .filter((agent) => isRuntimeAgentEnabled(agent) && !isConfirmedHardRuntimeFailure(agent))
          .map((agent) => agent.agentId),
      )
    : undefined
  const remoteAgentReadinessKnown = remoteControl.isRemoteActive
    ? Boolean(activeSnapshotAllowedAgents || matchingRemoteCatalogReadyAgents)
    : true
  const effectiveReadyAgentSet = remoteControl.isRemoteActive
    ? (activeSnapshotAllowedAgents ??
      (matchingRemoteCatalogReadyAgents
        ? new Set<RuntimeAgentId>(matchingRemoteCatalogReadyAgents)
        : readyAgentSet))
    : (activeSnapshotAllowedAgents ?? readyAgentSet)
  const mainActionsEnabled = remoteControl.isRemoteActive
    ? !remoteAgentReadinessKnown ||
      (mainRequiredAgents
        ? mainRequiredAgents.every((agentId) => effectiveReadyAgentSet.has(agentId))
        : effectiveReadyAgentSet.size >= 1)
    : Boolean(
        activeSnapshotAllowedAgents &&
        (mainRequiredAgents
          ? mainRequiredAgents.every((agentId) => activeSnapshotAllowedAgents.has(agentId))
          : activeSnapshotAllowedAgents.size >= 1),
      )
  const handleRecreateSessionWorktree = async (sessionId: string): Promise<void> => {
    const recreated = await sessionWorkspace.recreateWorktree(sessionId, notifications.showWarning)
    if (!recreated?.change.session.worktree) return
    sideChatFlow.syncWorktreeForParentSession(
      recreated.change.session.id,
      recreated.change.session.worktree,
    )
    const notice = formatWorktreeEnvSkipNotice(recreated.skippedEnvSymlinks, t)
    if (notice) notifications.showToast(notice)
  }

  const hardFailedRelevantAgents =
    !remoteControl.isRemoteActive && preparation
      ? preparation.agents.filter(
          (agent) =>
            isConfirmedHardRuntimeFailure(agent) &&
            (!relevantWorkspaceAgents || relevantWorkspaceAgents.includes(agent.agentId)),
        )
      : []
  const failingLeadHasRunningForegroundTurn = Boolean(
    selectedMainSession &&
    hardFailedRelevantAgents.some(
      (agent) => agent.agentId === selectedMainSession.settings.lead.agentId,
    ) &&
    conversation.snapshot?.runs.some(
      (run) =>
        run.status === 'running' &&
        run.agentId === selectedMainSession.settings.lead.agentId &&
        (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
    ),
  )
  const runtimeNoticeVerdictKey =
    hardFailedRelevantAgents.length > 0
      ? `${selectedMainSession?.id ?? '__empty__'}|${hardFailedRelevantAgents
          .map((agent) => `${agent.agentId}:${agent.state}`)
          .toSorted()
          .join(',')}`
      : undefined
  const runtimeNoticeDismissed = Boolean(
    runtimeNoticeVerdictKey && dismissedRuntimeNoticeKey === runtimeNoticeVerdictKey,
  )
  if (dismissedRuntimeNoticeKey !== undefined && !runtimeNoticeVerdictKey) {
    setDismissedRuntimeNoticeKey(undefined)
  }
  const disabledRelevantAgents =
    preparation && selectedMainSession
      ? preparation.agents.filter(
          (agent) =>
            !isRuntimeAgentEnabled(agent) &&
            (!relevantWorkspaceAgents || relevantWorkspaceAgents.includes(agent.agentId)),
        )
      : []
  const localAgentClisAttention = Boolean(
    runtime.localPreparation?.agents.some(
      (agent) => isRuntimeAgentEnabled(agent) && isConfirmedHardRuntimeFailure(agent),
    ),
  )
  const showRuntimeNotice = Boolean(
    !archivedMainSession &&
    !remoteControl.isRemoteActive &&
    settingsPage !== 'agent-clis' &&
    preparation &&
    hardFailedRelevantAgents.length > 0 &&
    !failingLeadHasRunningForegroundTurn &&
    !runtimeNoticeDismissed,
  )
  const showInlineRuntimeRecovery = Boolean(
    !archivedMainSession &&
    preparation &&
    !failingLeadHasRunningForegroundTurn &&
    (disabledRelevantAgents.length > 0 ||
      (!remoteControl.isRemoteActive &&
        !mainActionsEnabled &&
        hardFailedRelevantAgents.length > 0 &&
        runtimeNoticeDismissed)),
  )
  const openSettingsPage = (page: Exclude<SettingsPage, null>): void => {
    presence.beginUserSelection()
    bumpInspectorNavigationEpoch()
    presence.setNativeAttentionOpen(false)
    panels.clearContextPanels()
    projectDefaults.clear()
    sessionSettings.setSessionSettingsOpen(false)
    setSideChatsOpen(false)
    setPreviewBackToSideChatId(undefined)
    setSettingsPage(page)
  }
  const openRuntimeSetup = (): void => openSettingsPage('agent-clis')

  const editingProjectDefaults = projectDefaults.editingProjectId
    ? ((projectDefaults.editingTargetHostKey.startsWith('remote:')
        ? remoteControl.remoteCatalog?.hostId ===
          projectDefaults.editingTargetHostKey.slice('remote:'.length)
          ? remoteControl.remoteCatalog.projects
          : undefined
        : projectCatalog.catalog?.projects
      )?.find((project) => project.id === projectDefaults.editingProjectId) ??
      (projectDefaults.editingProjectSnapshot?.id === projectDefaults.editingProjectId
        ? projectDefaults.editingProjectSnapshot
        : undefined))
    : undefined

  return renderWithLocalTelemetry(
    <div className="relative h-full min-h-0">
      <div
        className="h-full min-h-0"
        inert={presence.nativeAttentionOpen || Boolean(presence.nativeQuitState)}
        aria-hidden={presence.nativeAttentionOpen || undefined}
        style={{ visibility: presence.nativeAttentionOpen ? 'hidden' : 'visible' }}
      >
        <WorkspaceView
          runtimePreparation={preparation}
          onForkSessionStarted={() => ({
            selectionEpoch: presence.beginUserSelection(),
            openingId: crypto.randomUUID(),
          })}
          nativePresentationSuspended={
            presence.nativeAttentionOpen || Boolean(presence.nativeQuitState)
          }
          platform={runtime.appInfo?.platform}
          onForkSessionCreated={(change, enter, opening) => {
            if (remoteControl.isRemoteActive) {
              remoteControl.upsertRemoteSession(change.session)
            } else {
              acceptSessionCatalogChange(queryClient, change)
            }
            if (enter && opening?.selectionEpoch === presence.userSelectionEpochRef.current) {
              selectSession(change.session.id, {
                projectId: change.session.projectId,
                openingId: opening.openingId,
                skipOpenedRecord: remoteControl.isRemoteActive,
              })
            } else if (!remoteControl.isRemoteActive) {
              void sessionWorkspace
                .loadPage({
                  projectId: change.session.projectId,
                  scope: sessionScope(change.session),
                })
                .catch(() => undefined)
            }
          }}
          onSaveSessionPermission={(input) => sessionWorkspace.savePermission(input)}
          onSaveSessionSpeed={(input) => sessionWorkspace.saveSpeed(input)}
          onSaveSessionLeadModel={(input) =>
            sessionWorkspace.saveLeadModel
              ? sessionWorkspace.saveLeadModel(input)
              : Promise.resolve(false)
          }
          projects={projectCatalog.catalog?.projects ?? []}
          sessions={sessionWorkspace.catalog?.sessions ?? []}
          sessionWorkspace={sessionWorkspace}
          navigationIntent={presence.navigationIntent}
          loading={projectCatalog.loading}
          sessionsLoading={sessionWorkspace.loading}
          adding={projectCatalog.adding}
          creatingSession={sessionWorkspace.creating}
          savingSessionSettings={sessionWorkspace.savingSettings}
          renamingSessionId={sessionWorkspace.renamingSessionId}
          archivingSessionId={sessionWorkspace.archivingSessionId}
          archivingProjectId={projectCatalog.archivingProjectId}
          renamingProjectId={projectCatalog.renamingProjectId}
          error={projectCatalog.error}
          sessionError={sessionWorkspace.error}
          sessionSettingsError={sessionWorkspace.settingsError}
          updateAvailable={updates.state?.updateAvailable ?? false}
          agentClisAttention={localAgentClisAttention}
          remoteControlActive={Boolean(
            remoteControl.status?.relayConfigured && remoteControl.status?.hostEnabled,
          )}
          localTelemetryEnabled={localTelemetry.enabled}
          localTelemetryAnalyzingCount={localTelemetry.activeCount + localTelemetry.queuedCount}
          remoteControl={remoteControl}
          onSelectRemoteSession={selectRemoteSession}
          onStartRemoteSession={startRemoteSession}
          onSwitchToLocalHost={switchToLocalHost}
          settingsPage={effectiveSettingsPage}
          onOpenSettings={openSettingsPage}
          onOpenProjectDefaults={openProjectDefaults}
          onBackToApp={backToWorkspace}
          onAddProject={() => void projectCatalog.chooseAndAdd()}
          onArchiveProject={(projectId, targetHostKey) =>
            void archive.requestArchive(
              { kind: 'project', projectId },
              undefined,
              undefined,
              targetHostKey,
            )
          }
          onRenameProject={(projectId, name) => projectCatalog.rename(projectId, name)}
          onRetry={() => projectCatalog.retry()}
          onRetrySessions={() => sessionWorkspace.retry()}
          archivedSession={archivedMainSession}
          archiveRestore={archivedMainSession ? archiveRestore : undefined}
          selectedSessionId={selectedSessionId}
          selectedProjectId={selectedProjectId}
          creatingProjectId={sessionSettings.creatingProjectId}
          quickCreating={sessionSettings.quickCreating}
          creatingGroupId={sessionSettings.creatingGroupId}
          creationEditorState={sessionSettings.creationEditorState}
          creationLoading={sessionSettings.creationLoading}
          sessionSettingsEditorState={sessionSettings.sessionSettingsEditorState}
          sessionSettingsLoading={sessionSettings.sessionSettingsLoading}
          sessionSettingsOpen={sessionSettings.sessionSettingsOpen}
          sessionSettingsNavigationToken={sessionSettings.sessionSettingsNavigationToken}
          collaborationTask={sideChatFlow.collaborationTask}
          sideChatsOpen={sideChatsOpen}
          sideChatNavigationToken={sideChatFlow.sideChatNavigationToken}
          changesNavigationToken={panels.changesNavigationToken}
          fileNavigationToken={panels.fileNavigationToken}
          inspectorNavigationEpoch={inspectorNavigationEpoch}
          overlayCloseToken={panels.overlayCloseToken}
          inspectionResetToken={panels.inspectionResetToken}
          sideChatActiveCount={sideChatFlow.sideChats.activeCount}
          sideChatAttentionCount={sideChatFlow.sideChats.attentionCount}
          sideChatUnreadCount={sideChatFlow.sideChats.unreadCount}
          onInspectorStateChange={handleInspectorStateChange}
          onInspectorNavigate={bumpInspectorNavigationEpoch}
          onRegisterChangesNavigationGuard={panels.registerChangesNavigationGuard}
          onConfirmExternalWorkspaceChanges={panels.confirmExternalWorkspaceChanges}
          onFocusChangesTab={panels.focusChangesTab}
          onOpenSideChats={mainParentSessionId ? () => sideChatFlow.openSideChatsList() : undefined}
          onBackToSideChat={sideChatFlow.backToSideChat}
          onOpenBtwSideChat={mainParentSessionId ? sideChatFlow.openBtwSideChat : undefined}
          onAskInSideChat={mainParentSessionId ? sideChatFlow.askInSideChat : undefined}
          onOpenSideChat={mainParentSessionId ? sideChatFlow.openOriginSideChat : undefined}
          resolveSideChatTitle={mainParentSessionId ? sideChatFlow.resolveSideChatTitle : undefined}
          sideChatsPanel={
            mainParentSessionId ? (
              <SideChatsPanel
                parentSessionId={mainParentSessionId}
                activeSideChatId={activeSideChatId}
                activeSideChatTitle={activeSideChatSession?.title}
                activeSideChatTitlePlaceholderKind={activeSideChatSession?.titlePlaceholderKind}
                sideChats={sideChatFlow.sideChats}
                panelOpen={sideChatsOpen && sideChatsTabVisible}
                creatingSideChat={sideChatFlow.creatingSideChat}
                onNewSideChat={archivedMainSession ? undefined : sideChatFlow.createBlankSideChat}
                onSelectSideChat={(sideChatId) => sideChatFlow.openSideChatDetail(sideChatId)}
                onBackToList={() => {
                  if (activeSideChatId) sideChatFlow.maybeDiscardEmptySideChat(activeSideChatId)
                  panels.invalidateContextRead()
                  setActiveSideChatId(undefined)
                }}
                onClose={closeRightContext}
                renderDetail={(sideChatId) => (
                  <SideChatDetailView
                    sideChatId={sideChatId}
                    mainParentSessionId={mainParentSessionId}
                    activeSideChatId={activeSideChatId}
                    sideSession={sideChatFlow.resolveSideChatSession(sideChatId)}
                    archiveRestore={
                      archivedMainSession ||
                      archiveSearchContext?.change.resolvedSideChat?.id === sideChatId
                        ? archiveRestore
                        : undefined
                    }
                    lockedSettingsLoaded={sideChatFlow.hasLockedSideChatSettings(sideChatId)}
                    sideChatSettingsState={sideChatFlow.sideChatSettingsState}
                    onRetrySideChatSettings={sideChatFlow.retrySideChatSettings}
                    sideChatConversation={sideChatFlow.conversation}
                    sideChatVisible={sideChatFlow.sideChatVisible}
                    sideChatHandoffKey={sideChatFlow.sideChatHandoffKey}
                    mainTargetAgentId={sideChatFlow.mainTargetAgentId}
                    mainActionsEnabled={mainActionsEnabled}
                    preparation={preparation}
                    readyAgentSet={effectiveReadyAgentSet}
                    isRemoteActive={remoteControl.isRemoteActive}
                    remoteAgentReadinessKnown={remoteAgentReadinessKnown}
                    nativePresentationSuspended={
                      presence.nativeAttentionOpen || Boolean(presence.nativeQuitState)
                    }
                    platform={runtime.appInfo?.platform}
                    messageNavigation={panels.messageNavigation}
                    onViewMainMessage={panels.viewSyncedMainMessage}
                    onOpenComment={panels.openSentComment}
                    onNotice={notifications.showWarning}
                    onOpenSkillDocument={panels.openSideChatSkillDocument}
                    onOpenWorkspaceChanges={panels.openSideChatWorkspaceChanges}
                    onPrepareWorkspaceChanges={panels.invalidateContextRead}
                    onOpenProjectFile={panels.openSideChatProjectFile}
                    onOpenRichPreview={panels.openSideChatRichPreview}
                    onUndoWorkspaceChanges={undoSideChatWorkspaceChanges}
                    onOpenSetup={remoteControl.isRemoteActive ? undefined : openRuntimeSetup}
                    onUndoWorkspaceFile={(changeSetId, path) =>
                      undoSideChatWorkspaceChanges(changeSetId, path)
                    }
                    onRecreateWorktree={handleRecreateSessionWorktree}
                    activeWorkspaceDiff={activeWorkspaceDiff}
                    activeWorkspaceFilePath={
                      changesTabVisible &&
                      activeSideChatId &&
                      panels.visibleWorkspaceChangesPanel?.sessionId === activeSideChatId
                        ? panels.visibleWorkspaceChangesPanel.path
                        : undefined
                    }
                  />
                )}
              />
            ) : undefined
          }
          projectFilePanel={panels.projectFilePanel}
          projectFileSessionId={panels.projectFileSessionId}
          richPreviewPanel={panels.richPreviewPanel}
          previewWorkbench={panels.previewWorkbench}
          workspaceChangesPanel={panels.visibleWorkspaceChangesPanel}
          activeWorkspaceDiff={activeWorkspaceDiff}
          activeWorkspaceFilePath={
            changesTabVisible &&
            selectedSessionId &&
            panels.visibleWorkspaceChangesPanel?.sessionId === selectedSessionId
              ? panels.visibleWorkspaceChangesPanel.path
              : undefined
          }
          projectFilePanelExpanded={panels.projectFilePanelExpanded}
          conversation={conversation.snapshot}
          sideChatConversation={sideChatFlow.conversation.snapshot}
          conversationVisible={conversationVisible}
          conversationHistory={conversation.history}
          conversationComposer={conversation.composer}
          conversationComposerImages={conversation.composerImages}
          choosingConversationImages={conversation.choosingImages}
          onAddConversationImages={conversation.addComposerImages}
          onChooseConversationImages={conversation.chooseComposerImages}
          onRemoveConversationImage={conversation.removeComposerImage}
          conversationComposerTerminals={conversation.composerTerminals}
          onAddConversationTerminalAttachment={conversation.addComposerTerminalAttachment}
          onUpdateConversationTerminalAttachment={conversation.updateComposerTerminalAttachment}
          onRemoveConversationTerminalAttachment={conversation.removeComposerTerminalAttachment}
          conversationComposerSkills={conversation.composerSkills}
          onConversationComposerSkillsChange={(values) => conversation.setComposerSkills(values)}
          conversationComposerMention={conversation.composerMention}
          conversationComposerRoute={conversation.composerRoute}
          conversationComposerReturnedInputOperationId={
            conversation.composerReturnedInputOperationId
          }
          conversationComposerUserInformation={conversation.composerUserInformation}
          conversationComposerRevision={conversation.composerRevision}
          onClearSubmittedConversationDraft={(expectedRevision) => {
            if (selectedSessionId) {
              conversation.clearSubmittedComposerDraft(selectedSessionId, expectedRevision)
            }
          }}
          conversationLoading={conversation.loading}
          sendingMessage={conversation.sending}
          stoppingMessage={conversation.stopping}
          conversationError={conversation.error}
          messageNavigation={
            panels.messageNavigation?.sessionId === selectedSessionId
              ? panels.messageNavigation
              : undefined
          }
          onSessionSettingsOpenChange={(open) => {
            if (!open) {
              sessionWorkspace.clearSettingsError?.()
              closeRightContext()
            } else {
              sessionSettings.setSessionSettingsOpen(true)
            }
          }}
          onStartSession={startSession}
          onCancelSessionCreation={sessionSettings.cancelSessionCreation}
          onCreateSession={(projectId, nextSettings, worktree, options) =>
            void sessionSettings.createSession(projectId, nextSettings, worktree, options)
          }
          onBindSessionWorktree={async (sessionId, target) => {
            const bound = await sessionWorkspace.bindWorktree(
              { sessionId, target },
              notifications.showWarning,
            )
            if (!bound) return
            const notice = formatWorktreeEnvSkipNotice(bound.skippedEnvSymlinks, t)
            if (notice) notifications.showToast(notice)
          }}
          onRecreateSessionWorktree={handleRecreateSessionWorktree}
          onSelectSession={selectSession}
          onOpenSession={openCrossSession}
          onOpenSessionSettings={(sessionId) => void sessionSettings.openSessionSettings(sessionId)}
          onRetrySessionSettings={(sessionId) =>
            void sessionSettings.openSessionSettings(sessionId)
          }
          onSaveSessionSettings={(sessionId, nextSettings, stop) =>
            void sessionSettings.saveSessionSettings(sessionId, nextSettings, stop)
          }
          onArchiveSession={(sessionId, options) =>
            void archive.requestArchive(
              { kind: 'session', sessionId },
              undefined,
              options?.defaultWorktreeDisposition,
              options?.targetHostKey,
            )
          }
          onDeleteSession={(sessionId, targetHostKey) =>
            void archive.requestDeleteSession(sessionId, targetHostKey)
          }
          onCopyNotice={notifications.showToast}
          onRenameSession={(sessionId, title) => sessionWorkspace.rename(sessionId, title)}
          onSendMessage={(...args) => conversation.send(...args)}
          onSaveCommentDraft={(input) => conversation.saveCommentDraft(input)}
          onRemoveCommentDraft={(commentId) => conversation.removeCommentDraft(commentId)}
          onOpenComment={panels.openSentComment}
          onNotice={notifications.showWarning}
          onConversationComposerChange={(value) => conversation.setComposer(value)}
          onConversationComposerDocumentChange={(value) => conversation.setComposerDocument(value)}
          onOpenSkillDocument={(skill) => {
            if (selectedSessionId) void panels.readSkillDocument(selectedSessionId, skill)
          }}
          skillDocumentPanel={panels.skillDocumentPanel}
          onRetrySkillDocument={() => {
            if (panels.skillDocumentPanel)
              void panels.readSkillDocument(
                panels.skillDocumentPanel.sessionId,
                panels.skillDocumentPanel.skill,
              )
          }}
          onConversationComposerMentionChange={(value) => conversation.setComposerMention(value)}
          onCreateFileComment={panels.createFileComment}
          onStopRun={(background, dispatchQueuedInput) =>
            conversation.stop(background, dispatchQueuedInput)
          }
          onStopSpecialistRun={(runId) =>
            conversation.stopSpecialistRun?.(runId) ?? Promise.resolve(false)
          }
          onOpenSetup={remoteControl.isRemoteActive ? undefined : openRuntimeSetup}
          onRespondNativePermission={(operationId, permissionId, decision) =>
            conversation.respondNativePermission(operationId, permissionId, decision)
          }
          onRespondNativeInput={(input) => conversation.respondNativeInput(input)}
          onRespondRoleDelegation={(input) =>
            conversation.respondRoleDelegation?.(input) ?? Promise.resolve(false)
          }
          onRevokeDelegationPolicy={(input) =>
            conversation.revokeDelegationPolicy?.(input) ?? Promise.resolve(false)
          }
          nativeInputDrafts={conversation.nativeInputDrafts}
          onNativeInputDraftChange={conversation.setNativeInputDraft}
          onUndoWorkspaceChanges={undoMainWorkspaceChanges}
          onUndoWorkspaceFile={undoWorkspaceFile}
          onOpenWorkspaceChanges={panels.openWorkspaceChanges}
          onPrepareWorkspaceChanges={panels.invalidateContextRead}
          onOpenProjectFile={panels.openProjectFile}
          onOpenRichPreview={panels.openRichPreview}
          onProjectFilePanelExpandedChange={panels.setProjectFilePanelExpanded}
          onRetryProjectFile={panels.retryProjectFile}
          onSelectSearchHit={handleSelectSearchHit}
          archiveNotice={
            <>
              {archive.archiveResults.length ? (
                <ArchiveNotice
                  results={archive.archiveResults}
                  action={archive.archiveAction}
                  blocked={Boolean(archive.archivePreview || archive.archiveAction)}
                  onUndo={(result) => void archive.restoreArchived(result)}
                  onCheck={(result) => void archive.checkArchiveResult(result)}
                  onReview={(result) =>
                    void archive.requestArchive(
                      result.preview?.scope ??
                        (result.item.kind === 'session'
                          ? { kind: 'session', sessionId: result.item.id }
                          : { kind: 'project', projectId: result.item.id }),
                      result.id,
                      undefined,
                      result.hostKey,
                    )
                  }
                  onDismiss={archive.dismissArchiveResults}
                />
              ) : null}
              {archive.archivePreview &&
              !presence.nativeQuitState &&
              !presence.nativeAttentionOpen ? (
                <ArchiveConfirmation
                  preview={archive.archivePreview}
                  busy={archive.archiveStopping}
                  {...(archive.archiveDefaultWorktreeDisposition
                    ? { defaultWorktreeDisposition: archive.archiveDefaultWorktreeDisposition }
                    : {})}
                  {...(archive.archiveReceipt ? { receipt: archive.archiveReceipt } : {})}
                  {...(archive.archiveError ? { error: archive.archiveError } : {})}
                  uncertain={archive.archiveResults.some(
                    (result) =>
                      result.id === archive.archiveResultId && result.state === 'unresolved',
                  )}
                  onCancel={archive.closeArchive}
                  onConfirm={(worktreeDisposition) =>
                    void archive.confirmArchive(worktreeDisposition)
                  }
                  onCheck={() => void archive.checkArchive()}
                  onReview={archive.reviewArchive}
                  {...(archive.archivePreview.scope.kind === 'session'
                    ? { onRemove: () => void archive.removeFromSidebar() }
                    : {})}
                  removing={archive.archiveAction?.kind === 'removing'}
                />
              ) : null}
              {archive.deletePreview &&
              !presence.nativeQuitState &&
              !presence.nativeAttentionOpen ? (
                <DeleteSessionConfirmation
                  preview={archive.deletePreview}
                  busy={archive.deleteBusy}
                  error={archive.deleteError}
                  onCancel={archive.closeDeleteSession}
                  onConfirm={(worktreeDisposition) =>
                    void archive.confirmDeleteSession(worktreeDisposition)
                  }
                />
              ) : null}
            </>
          }
          toastNotice={toastNotice}
          sessionReminderNotice={sessionReminderNotice}
          settingsButtonRef={settingsButtonRef}
          agentActionsEnabled={!archivedMainSession && mainActionsEnabled}
          runtimeNotice={
            !showRuntimeNotice || !preparation ? undefined : (
              <RuntimeDegradedNotice
                preparation={preparation}
                relevantAgentIds={relevantWorkspaceAgents}
                onReview={openRuntimeSetup}
                onRetry={() => {
                  setDismissedRuntimeNoticeKey(undefined)
                  void runtime.refetchRuntimePreparation()
                }}
                onDismiss={
                  selectedMainSession && runtimeNoticeVerdictKey
                    ? () => setDismissedRuntimeNoticeKey(runtimeNoticeVerdictKey)
                    : undefined
                }
              />
            )
          }
          runtimeRecoveryBar={
            !showInlineRuntimeRecovery || !preparation ? undefined : (
              <RuntimeInlineRecoveryBar
                preparation={preparation}
                relevantAgentIds={relevantWorkspaceAgents}
                includeHardFailed={!showRuntimeNotice}
                readOnlyRemote={remoteControl.isRemoteActive}
                onReview={remoteControl.isRemoteActive ? undefined : openRuntimeSetup}
                onRetry={
                  remoteControl.isRemoteActive
                    ? undefined
                    : () => {
                        setDismissedRuntimeNoticeKey(undefined)
                        void runtime.refetchRuntimePreparation()
                      }
                }
              />
            )
          }
          projectDefaultsView={
            editingProjectDefaults ? (
              <ProjectDefaultsView
                key={`${projectDefaults.editingTargetHostKey}:${editingProjectDefaults.id}:${projectDefaults.editorState?.mode ?? 'loading'}:${projectDefaults.editorState?.projectOverride?.updatedAt ?? ''}`}
                project={editingProjectDefaults}
                targetHostKey={projectDefaults.editingTargetHostKey}
                editorState={projectDefaults.editorState}
                runtimePreparation={
                  projectDefaults.editingTargetHostKey === 'local'
                    ? runtime.localPreparation
                    : (projectDefaults.targetRuntimePreparation ??
                      (remoteControl.activeHostKey === projectDefaults.editingTargetHostKey
                        ? preparation
                        : undefined))
                }
                loading={projectDefaults.loading}
                saving={projectDefaults.saving}
                resetting={projectDefaults.resetting}
                loadError={projectDefaults.loadError}
                saveError={projectDefaults.saveError}
                onBack={closeProjectDefaults}
                onRetry={projectDefaults.retry}
                onOpenAppDefaults={
                  projectDefaults.editingTargetHostKey === 'local'
                    ? () => {
                        projectDefaults.clear()
                        setSettingsPage('session-defaults')
                      }
                    : undefined
                }
                onSave={(nextSettings, options) =>
                  void projectDefaults.save(
                    editingProjectDefaults.id,
                    editingProjectDefaults.name,
                    nextSettings,
                    options,
                  )
                }
                onReset={() =>
                  void projectDefaults.reset(editingProjectDefaults.id, editingProjectDefaults.name)
                }
              />
            ) : undefined
          }
          settingsView={
            effectiveSettingsPage === 'updates' ? (
              <AboutUpdatesView
                appInfo={runtime.appInfo}
                state={updates.state}
                busy={updates.busy}
                error={updates.error}
                onCheck={() => void updates.check()}
                onRetry={() => void updates.retry()}
                onAutoCheckChange={(value) => void updates.setAutoCheck(value)}
              />
            ) : effectiveSettingsPage === 'appearance' ? (
              <AppearanceSettingsView
                settings={appearance.settings}
                effective={appearance.snapshot?.effective}
                loading={appearance.loading}
                saving={appearance.saving}
                loadError={appearance.loadError}
                saveError={appearance.saveError}
                onThemeChange={(theme: AppearanceTheme) =>
                  void appearance.save('update', { theme })
                }
                onTextSizeChange={(textSize: AppearanceTextSize) =>
                  void appearance.save('update', { textSize })
                }
                onConversationWidthChange={(conversationWidth: AppearanceConversationWidth) =>
                  void appearance.save('update', { conversationWidth })
                }
                onMaterialChange={(windowMaterial: WindowMaterial) =>
                  void appearance.save('update', { windowMaterial })
                }
                onMaterialOpacityPreview={(materialOpacity) =>
                  appearance.setPreview({ materialOpacity })
                }
                onMaterialOpacityCommit={appearance.saveMaterialOpacity}
                onReset={() => void appearance.save('reset')}
                onRetry={appearance.retry}
                platform={runtime.appInfo?.platform}
              />
            ) : effectiveSettingsPage === 'remote-control' ? (
              <RemoteControlSettingsView flow={remoteControl} />
            ) : effectiveSettingsPage === 'local-telemetry' && localTelemetry.enabled ? (
              <LocalTelemetrySettingsView telemetry={localTelemetry} />
            ) : effectiveSettingsPage === 'agent-clis' ? (
              <AgentClisSettingsView
                localPreparation={runtime.localPreparation}
                localLoading={runtime.localLoading}
                localLoadError={runtime.localLoadError}
                activeHostKey={remoteControl.activeHostKey}
                activeRemotePreparation={
                  remoteControl.isRemoteActive ? runtime.preparation : undefined
                }
                activeRemoteLoading={runtime.activeRemoteLoading}
                activeRemoteLoadError={runtime.activeRemoteLoadError}
                addedHosts={
                  remoteControl.status?.relayConfigured ? remoteControl.status.addedHosts : []
                }
                choosingAgent={runtime.choosingAgent}
                togglingAgent={runtime.togglingAgent}
                resettingAgent={runtime.resettingAgent}
                checkingAgents={runtime.checkingAgents}
                refreshingAll={runtime.refreshingAll}
                actionError={runtime.actionError}
                onClearActionError={runtime.clearActionError}
                onRetryLocalHydration={runtime.retryLocalHydration}
                onRetryActiveRemote={runtime.refetchRuntimePreparation}
                onCheckAllLocal={() => runtime.recheckLocalAgents({ refreshShellPath: true })}
                onCheckOneLocal={(agentId) =>
                  runtime.recheckLocalAgents({ agentIds: [agentId], refreshShellPath: true })
                }
                onSetAgentEnabled={(agentId, enabled) =>
                  runtime.setRuntimeAgentEnabled(agentId, enabled)
                }
                onChooseExecutable={(agentId) => runtime.chooseRuntimeExecutable(agentId)}
                onResetExecutablePath={(agentId) => runtime.resetRuntimeExecutablePath(agentId)}
              />
            ) : effectiveSettingsPage === 'session-defaults' ? (
              <DefaultSessionSettingsView
                key={
                  runtime.defaultSessionSettings.editorState?.current?.updatedAt ??
                  'default-session-new'
                }
                editorState={runtime.defaultSessionSettings.editorState}
                runtimePreparation={runtime.localPreparation}
                loading={runtime.defaultSessionSettings.loading}
                saving={runtime.defaultSessionSettings.saving}
                saveError={runtime.defaultSessionSettings.saveError}
                loadError={runtime.defaultSessionSettings.loadError}
                firstUse={false}
                onRetry={() => runtime.defaultSessionSettings.retry()}
                onSave={(nextSettings, options) =>
                  void runtime.saveDefaultSessionSettings(nextSettings, options)
                }
              />
            ) : undefined
          }
        />
      </div>
      {presence.nativeAttentionOpen ? (
        <>
          <NativeAttentionView onBack={backToWorkspace} onOpenSession={openAttentionSession} />
          {sessionReminderNotice}
          {toastNotice}
        </>
      ) : null}
      {quitConfirmation}
    </div>,
  )
}

export default App
