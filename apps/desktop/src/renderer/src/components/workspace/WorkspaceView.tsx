import { FolderClosed, SquareTerminal } from 'lucide-react'
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type {
  AgentRun,
  CollaborationSession,
  CollaborationTask,
  AnchoredComment,
  FileCommentAnchor,
  DefaultSessionSettings,
  DefaultSessionSettingsEditorState,
  Project,
  ProjectScript,
  RuntimePreparation,
  SessionSettingsEditorState,
  SessionLeadModelSaveInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SessionCatalogChange,
  SessionControlActionSummary,
  SessionBindWorktreeTarget,
  SessionCreateWorktreeInput,
  ProjectNameChange,
  RpcResult,
  ComposerSkillSelection,
  TerminalSummary,
  WorkspaceSearchHit,
} from '@pact/contracts'

import type { RemoteControlFlow } from '../../app/useRemoteControl'
import type {
  CreateFileCommentOptions,
  PreviewWorkbenchFlow,
  WorkspaceChangesNavigationGuard,
  WorkspaceChangesNavigationTarget,
  WorkspaceProjectFilePanelState,
} from '../../app/useWorkspacePanels'
import type { ComposerDocument } from '../conversation/composer-document'
import type { ArchiveRestoreAction } from '../conversation/ComposerIsland'
import type { ConversationViewProjection } from '../conversation/conversation-window'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { MessageTextSelection } from '../conversation/MessageSelectionSurface'
import type { RichPreviewPayload } from '../conversation/rich-media/rich-media-types'
import type { SessionForkOpening } from '../conversation/SessionFork'
import type { SpecialistInteractionHandlers } from '../conversation/SpecialistDetailPanel'
import type {
  CommentDraftSaveOutcome,
  ConversationComposerMention,
  ConversationHistoryControls,
  ConversationFlow,
} from '../conversation/useConversation'
import type { RenderWorkspaceChangesFn } from '../conversation/useConversationWorkspaceChanges'
import type { NavigationIntent } from './ProjectNavigation'
import type {
  QuickCreatingTarget,
  SessionCreateOptions,
  SessionWorkspaceFlow,
} from './useSessionWorkspace'

import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  CheckpointRestoreModal,
  type CheckpointRestoreRequest,
} from '../conversation/CheckpointRestoreModal'
import { resolveActiveConversationRun } from '../conversation/conversation-view-helpers'
import { nativeRecoveryTargets } from '../conversation/conversation-window'
import { LinkedWorktreeDetailPanel } from '../conversation/LinkedWorktreeDetailPanel'
import {
  RichPreviewInspectorPanel,
  richPreviewPayloadKey,
} from '../conversation/rich-media/RichPreviewInspectorPanel'
import {
  SkillDocumentPanel,
  type SkillDocumentPanelState,
} from '../conversation/SkillDocumentPanel'
import {
  formatSpecialistRoleLabel,
  SpecialistInspectorPane,
  useInspectedSpecialistState,
  type SpecialistSelectionOptions,
} from '../conversation/SpecialistDetailPanel'
import { useConversationWorkspaceChanges } from '../conversation/useConversationWorkspaceChanges'
import { PreviewTabStrip } from '../project-file/PreviewTabStrip'
import { ProjectFilePanel } from '../project-file/ProjectFilePanel'
import {
  WorkspaceChangesPanel,
  type WorkspaceChangesPanelState,
} from '../project-file/WorkspaceChangesPanel'
import {
  useWorktreeDelivery,
  WorktreeDeliveryModal,
  type WorktreeDeliveryController,
} from '../project-file/WorktreeDeliveryModals'
import { WorkspaceSearchModal } from '../search/WorkspaceSearchModal'
import { SessionSettingsPanel } from '../settings/session/SessionSettingsPanel'
import {
  ProjectScriptsModal,
  useProjectScripts,
  type ProjectScriptsController,
} from '../terminal/ProjectScriptsControl'
import { focusTerminalView } from '../terminal/terminal-view-cache'
import { TerminalPanel } from '../terminal/TerminalPanel'
import {
  useRemoteTerminalAccess,
  useTerminalComposerActions,
  useWorkspaceTerminals,
  type TerminalScriptRunInfo,
  type WorkspaceTerminalsState,
} from '../terminal/useWorkspaceTerminals'
import { ContextInspector, type ContextInspectorTab } from './ContextInspector'
import { ProjectNavigation } from './ProjectNavigation'
import { SessionHeader } from './SessionHeader'
import { SettingsNavigation, type SettingsPage } from './SettingsNavigation'
import {
  SideChatsInspectorContext,
  SideChatsPanel,
  type SideChatsPanelProps,
} from './SideChatsPanel'
import { MemoizedWorkspaceContent } from './WorkspaceContent'
import { WorkspaceShell } from './WorkspaceShell'

export interface ActiveWorkspaceDiffTarget {
  sessionId: string
  changeSetId: string
  path: string
}

export interface WorkspaceViewProps {
  runtimePreparation?: RuntimePreparation | undefined
  onForkSessionCreated: (
    change: SessionCatalogChange,
    enter: boolean,
    opening?: SessionForkOpening,
  ) => void
  onForkSessionStarted?: (() => SessionForkOpening) | undefined
  nativePresentationSuspended?: boolean | undefined
  platform?: string | undefined
  onSaveSessionPermission: (input: SessionPermissionSaveInput) => Promise<boolean>
  onSaveSessionSpeed: (input: SessionSpeedSaveInput) => Promise<boolean>
  onSaveSessionLeadModel?: ((input: SessionLeadModelSaveInput) => Promise<boolean>) | undefined
  projects: Project[]
  sessions: CollaborationSession[]
  sessionWorkspace: SessionWorkspaceFlow
  navigationIntent?: NavigationIntent | undefined
  loading: boolean
  sessionsLoading: boolean
  adding: boolean
  creatingSession: boolean
  savingSessionSettings: boolean
  renamingSessionId?: string | undefined
  archivingSessionId?: string | undefined
  archivingProjectId?: string | undefined
  renamingProjectId?: string | undefined
  error?: string | undefined
  sessionError?: string | undefined
  sessionSettingsError?: string | undefined
  updateAvailable?: boolean
  agentClisAttention?: boolean
  remoteControlActive?: boolean
  localTelemetryEnabled?: boolean
  localTelemetryAnalyzingCount?: number
  remoteControl?: RemoteControlFlow | undefined
  onSelectRemoteSession?:
    | ((hostId: string, projectId: string, sessionId: string) => void)
    | undefined
  onStartRemoteSession?:
    | ((
        hostId: string,
        projectId: string,
        groupId?: string,
        options?: { forceForm?: boolean },
      ) => void)
    | undefined
  onSwitchToLocalHost?: (() => void) | undefined
  settingsPage: SettingsPage
  settingsView?: ReactNode
  projectDefaultsView?: ReactNode
  runtimeNotice?: ReactNode
  runtimeRecoveryBar?: ReactNode
  archiveNotice?: ReactNode
  toastNotice?: ReactNode
  sessionReminderNotice?: ReactNode
  agentActionsEnabled: boolean
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>
  archivedSession?: CollaborationSession | undefined
  archiveRestore?: ArchiveRestoreAction | undefined
  selectedSessionId?: string | undefined
  selectedProjectId?: string | undefined
  creatingProjectId?: string | undefined
  quickCreating?: QuickCreatingTarget | undefined
  creatingGroupId?: string | undefined
  creationEditorState?: DefaultSessionSettingsEditorState | undefined
  creationLoading: boolean
  sessionSettingsEditorState?: SessionSettingsEditorState | undefined
  sessionSettingsLoading: boolean
  sessionSettingsOpen: boolean
  sessionSettingsNavigationToken?: number | undefined
  collaborationTask?: CollaborationTask | null | undefined
  sideChatsOpen?: boolean | undefined
  sideChatNavigationToken?: number | undefined
  changesNavigationToken?: number | undefined
  fileNavigationToken?: number | undefined
  inspectorNavigationEpoch?: number | undefined
  overlayCloseToken?: number | undefined
  inspectionResetToken?: number | undefined
  sideChatActiveCount?: number | undefined
  sideChatAttentionCount?: number | undefined
  sideChatUnreadCount?: number | undefined
  sideChatsPanel?: ReactNode | undefined
  onInspectorStateChange?:
    | ((state: { open: boolean; activeTab: ContextInspectorTab }) => void)
    | undefined
  onInspectorNavigate?: (() => void) | undefined
  onRegisterChangesNavigationGuard?:
    | ((guard: WorkspaceChangesNavigationGuard | undefined) => void)
    | undefined
  onConfirmExternalWorkspaceChanges?:
    | ((target: WorkspaceChangesNavigationTarget) => void)
    | undefined
  onFocusChangesTab?: (() => void) | undefined
  onOpenSideChats?: (() => void) | undefined
  onBackToSideChat?: (() => void) | undefined
  onOpenBtwSideChat?: ((draft: ComposerDocument) => Promise<boolean>) | undefined
  onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  onOpenSideChat?: ((sideChatId: string) => void) | undefined
  resolveSideChatTitle?: ((sideChatId: string, fallbackTitle: string) => string) | undefined
  projectFilePanel?: WorkspaceProjectFilePanelState | undefined
  projectFileSessionId?: string | undefined
  richPreviewPanel?: RichPreviewPayload | undefined
  previewWorkbench?: PreviewWorkbenchFlow | undefined
  workspaceChangesPanel?: WorkspaceChangesPanelState | undefined
  projectFilePanelExpanded: boolean
  conversation?: ConversationViewProjection | undefined
  sideChatConversation?: ConversationViewProjection | undefined
  conversationVisible: boolean
  conversationHistory: ConversationHistoryControls
  choosingConversationImages?: boolean | undefined
  conversationComposerImages?: ConversationFlow['composerImages'] | undefined
  onAddConversationImages?: ConversationFlow['addComposerImages'] | undefined
  onChooseConversationImages?: ConversationFlow['chooseComposerImages'] | undefined
  onRemoveConversationImage?: ConversationFlow['removeComposerImage'] | undefined
  conversationComposerTerminals?: ConversationFlow['composerTerminals'] | undefined
  onAddConversationTerminalAttachment?:
    | ConversationFlow['addComposerTerminalAttachment']
    | undefined
  onUpdateConversationTerminalAttachment?:
    | ConversationFlow['updateComposerTerminalAttachment']
    | undefined
  onRemoveConversationTerminalAttachment?:
    | ConversationFlow['removeComposerTerminalAttachment']
    | undefined
  conversationComposer: string
  conversationComposerMention?: ConversationComposerMention | undefined
  conversationComposerRoute?: import('../conversation/composer-document').ComposerDocument['route']
  conversationComposerReturnedInputOperationId?: string | undefined
  conversationComposerUserInformation?:
    | import('@pact/contracts').UserInformationDeclaration
    | undefined
  conversationComposerRevision?: number | undefined
  onClearSubmittedConversationDraft?: ((expectedRevision: number) => void) | undefined
  conversationLoading: boolean
  sendingMessage: boolean
  stoppingMessage: boolean
  conversationError?: string | undefined
  onAddProject: () => void
  onArchiveProject: (projectId: string, targetHostKey?: string) => void
  onRenameProject: (projectId: string, name: string) => Promise<RpcResult<ProjectNameChange>>
  onRetry: () => void
  onRetrySessions: () => void
  onOpenSettings: (page: Exclude<SettingsPage, null>) => void
  onOpenProjectDefaults?:
    | ((projectId: string, options?: { returnToCreate?: boolean; targetHostKey?: string }) => void)
    | undefined
  onBackToApp: () => void
  onStartSession: (
    projectId: string,
    groupId?: string,
    options?: { forceForm?: boolean | undefined },
  ) => void
  onCancelSessionCreation: () => void
  onCreateSession: (
    projectId: string,
    settings: DefaultSessionSettings,
    worktree?: SessionCreateWorktreeInput,
    options?: SessionCreateOptions,
  ) => void
  onBindSessionWorktree?: (
    sessionId: string,
    target: SessionBindWorktreeTarget,
    options?: { dirtyTransferMode?: 'clean' | 'copy'; expectedMainHeadOid?: string },
  ) => Promise<boolean>
  onRecreateSessionWorktree?: (sessionId: string) => Promise<void>
  onSelectSession: (sessionId: string) => void
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  onOpenSessionSettings: (sessionId: string) => void
  onSessionSettingsOpenChange: (open: boolean) => void
  onRetrySessionSettings: (sessionId: string) => void
  onSaveSessionSettings: (
    sessionId: string,
    settings: DefaultSessionSettings,
    stopReadOnlyRoleIds?: string[],
  ) => void
  onArchiveSession: (
    sessionId: string,
    options?: {
      defaultWorktreeDisposition?: import('@pact/contracts').SessionWorktreeArchiveDisposition
      targetHostKey?: string
    },
  ) => void
  onDeleteSession?: ((sessionId: string, targetHostKey?: string) => void) | undefined
  onCopyNotice?: ((message: string) => void) | undefined
  onRenameSession: (sessionId: string, title: string) => Promise<boolean>
  onSendMessage: ConversationFlow['send']
  onSaveCommentDraft: ConversationFlow['saveCommentDraft']
  onRemoveCommentDraft: (commentId: string) => Promise<boolean>
  onOpenComment: (comment: AnchoredComment) => void
  onNotice: (message: string) => void
  onConversationComposerChange: (value: string) => void
  onConversationComposerDocumentChange: (value: ComposerDocument) => boolean | void
  onOpenSkillDocument: (
    skill: import('../conversation/SkillDocumentPanel').SkillDocumentTarget,
  ) => void
  skillDocumentPanel?: SkillDocumentPanelState | undefined
  onRetrySkillDocument: () => void
  onSelectSkillDocumentFile?: ((relativePath: string) => void) | undefined
  conversationComposerSkills: ComposerSkillSelection[]
  onConversationComposerSkillsChange: (skills: ComposerSkillSelection[]) => void
  onConversationComposerMentionChange: (value: ConversationComposerMention | undefined) => void
  onCreateFileComment: (
    anchor: FileCommentAnchor,
    body: string,
    options?: CreateFileCommentOptions,
  ) => Promise<CommentDraftSaveOutcome>
  messageNavigation?:
    | {
        navigationId?: string
        messageId: string
        startOffset: number
        endOffset: number
        textBasis?: import('@pact/contracts').MessageCommentAnchor['textBasis']
        plan?: import('@pact/contracts').MessageCommentAnchor['plan']
        report?: import('@pact/contracts').MessageCommentAnchor['report']
      }
    | undefined
  onStopRun: ConversationFlow['stop']
  onStopSpecialistRun?: ((runId: string) => Promise<boolean>) | undefined
  onOpenSetup?: (() => void) | undefined
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  activeWorkspaceDiff?: ActiveWorkspaceDiffTarget | undefined
  activeWorkspaceFilePath?: string | undefined
  onRespondNativeInput: (input: import('@pact/contracts').NativeInputRespond) => Promise<boolean>
  nativeInputDrafts: ConversationFlow['nativeInputDrafts']
  onNativeInputDraftChange: ConversationFlow['setNativeInputDraft']
  onRespondNativePermission: (
    operationId: string,
    permissionId: string,
    decision: import('@pact/contracts').NativePermissionDecision,
  ) => Promise<boolean>
  onRespondRoleDelegation?:
    | ((input: import('@pact/contracts').SessionRoleDelegationRespondInput) => Promise<boolean>)
    | undefined
  onRevokeDelegationPolicy?:
    | ((
        input: Omit<import('@pact/contracts').RevokeDelegationPolicyInput, 'sessionId'>,
      ) => Promise<boolean>)
    | undefined
  onOpenWorkspaceChanges: (
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
    sessionId?: string,
  ) => void
  onPrepareWorkspaceChanges: () => number
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onOpenRichPreview?: ((payload: RichPreviewPayload) => void) | undefined
  onProjectFilePanelExpandedChange: (expanded: boolean) => void
  onRetryProjectFile: () => void
  onSelectSearchHit?: ((hit: WorkspaceSearchHit) => void) | undefined
}

interface InspectorSyncSignals {
  sessionId: string
  hasChanges: boolean
  changesNavigationToken: number | undefined
  changesFallbackSignal: string
  hasFile: boolean
  fileNavigationToken: number | undefined
  fileFallbackSignal: string
  sideChats: boolean
  sideChatNavigationToken: number
  settings: boolean
  sessionSettingsNavigationToken: number
  overlayCloseToken: number
  inspectionResetToken: number
}

export function WorkspaceView(props: WorkspaceViewProps): React.JSX.Element {
  const { t } = useI18n()
  const remoteActive = Boolean(props.remoteControl?.isRemoteActive)
  const activeRemoteHostId = remoteActive ? props.remoteControl?.activeHost?.hostId : undefined
  const matchingRemoteCatalog =
    remoteActive &&
    activeRemoteHostId &&
    props.remoteControl?.remoteCatalog?.hostId === activeRemoteHostId
      ? props.remoteControl.remoteCatalog
      : undefined
  const remoteCatalogProjects = matchingRemoteCatalog?.projects
  const visibleSessions = remoteActive ? (matchingRemoteCatalog?.sessions ?? []) : props.sessions
  const visibleProjects = remoteActive ? (remoteCatalogProjects ?? []) : props.projects
  const selectedSession =
    props.archivedSession ??
    visibleSessions.find(
      (session) => session.id === props.selectedSessionId && session.status !== 'archived',
    )
  const selectedProject = visibleProjects.find(
    (project) => project.id === selectedSession?.projectId,
  )
  const creatingProject = visibleProjects.find((project) => project.id === props.creatingProjectId)
  const activeProject =
    visibleProjects.find(
      (project) => project.id === props.selectedProjectId && !project.archivedAt,
    ) ??
    selectedProject ??
    visibleProjects.find((project) => !project.archivedAt)

  const [planPane, setPlanPane] = useState<{
    sessionId: string
    taskId: string
    open: boolean
    expanded: boolean
  }>()
  const [planHost, setPlanHost] = useState<HTMLDivElement | null>(null)
  const [requestedTab, setRequestedTab] = useState<ContextInspectorTab>('plan')
  const [inspectedSpecialist, setInspectedSpecialist] = useState<
    | ({ readonly sessionId: string; readonly runId: string } & SpecialistSelectionOptions)
    | undefined
  >()
  const [specialistReturnOrigin, setSpecialistReturnOrigin] = useState<
    | {
        readonly sessionId: string
        readonly runId: string
        readonly roleLabel: string
        readonly targetKind: 'changes'
        readonly changeSetId: string
      }
    | {
        readonly sessionId: string
        readonly runId: string
        readonly roleLabel: string
        readonly targetKind: 'file'
        readonly filePath: string
      }
    | undefined
  >()
  const [pendingSpecialistChangesOrigin, setPendingSpecialistChangesOrigin] = useState<
    | {
        readonly sessionId: string
        readonly runId: string
        readonly roleLabel: string
        readonly changeSetId: string
      }
    | undefined
  >()
  const [specialistSelectionEpoch, setSpecialistSelectionEpoch] = useState(0)
  const specialistSelectionEpochRef = useRef(0)
  useLayoutEffect(() => {
    specialistSelectionEpochRef.current = specialistSelectionEpoch
  }, [specialistSelectionEpoch])
  const [specialistInteractions, setSpecialistInteractions] = useState<
    SpecialistInteractionHandlers | undefined
  >()
  const handleRegisterSpecialistInteractions = useCallback(
    (next: SpecialistInteractionHandlers | undefined): void => {
      setSpecialistInteractions((prev) =>
        prev?.createMessageComment === next?.createMessageComment &&
        prev?.independentCheckRoleSlug === next?.independentCheckRoleSlug &&
        prev?.onIndependentCheck === next?.onIndependentCheck &&
        prev?.activeReadOnlyRoleAgentById === next?.activeReadOnlyRoleAgentById &&
        prev?.selectedResumeRunId === next?.selectedResumeRunId &&
        prev?.onFollowUpSpecialistRun === next?.onFollowUpSpecialistRun
          ? prev
          : next,
      )
    },
    [],
  )
  const [inspectedLinkedAction, setInspectedLinkedAction] = useState<
    { readonly sessionId: string; readonly actionId: string } | undefined
  >()
  const [sideChatsMountedSessionId, setSideChatsMountedSessionId] = useState<string | undefined>()
  const [restoreRequest, setRestoreRequest] = useState<CheckpointRestoreRequest | undefined>()
  const [sessionDiffRefreshToken, setSessionDiffRefreshToken] = useState(0)
  const [uncommittedChangesSessionId, setUncommittedChangesSessionId] = useState<string>()
  const [searchOpen, setSearchOpen] = useState(false)
  const [manageScriptsProjectId, setManageScriptsProjectId] = useState<string | undefined>()
  const searchButtonRef = useRef<HTMLButtonElement>(null)

  const runsChangesSignature = useMemo(
    () =>
      (props.conversation?.runs ?? [])
        .filter((run) => Boolean(run.workspaceChanges))
        .map(
          (run) =>
            `${run.workspaceChanges!.id}:${run.workspaceChanges!.state}:${run.workspaceChanges!.revision ?? 0}:${run.workspaceChanges!.postCheckpointId ?? ''}`,
        )
        .join('|'),
    [props.conversation?.runs],
  )
  const latestRun = props.conversationHistory.window?.latestRun
  const effectiveSession =
    selectedSession &&
    props.conversation?.session.id === selectedSession.id &&
    (props.conversation.session.workspaceGeneration ?? 0) >=
      (selectedSession.workspaceGeneration ?? 0)
      ? props.conversation.session
      : selectedSession
  const wholeSessionRefreshKey = `${sessionDiffRefreshToken}:${effectiveSession?.workspaceGeneration ?? 0}:${effectiveSession?.worktree?.id ?? 'main'}:${runsChangesSignature}`
  const activeWorktreeSession =
    selectedSession &&
    selectedSession.status !== 'archived' &&
    !selectedSession.parentSessionId &&
    effectiveSession?.worktree?.status === 'active'
      ? effectiveSession
      : undefined
  const worktreeDelivery = useWorktreeDelivery({
    sessionId: activeWorktreeSession?.id,
    worktreeId: activeWorktreeSession?.worktree?.id,
    workspaceGeneration: activeWorktreeSession?.workspaceGeneration,
    enabled: Boolean(activeWorktreeSession && !props.settingsPage),
    refreshKey: `${wholeSessionRefreshKey}:${activeWorktreeSession?.worktree?.mergedCommitOid ?? ''}:${Boolean(props.workspaceChangesPanel || uncommittedChangesSessionId === activeWorktreeSession?.id)}:${latestRun?.id ?? ''}:${latestRun?.status ?? ''}:${latestRun?.nativeEffectsState ?? ''}`,
  })
  const activeWorktreeSessionId = activeWorktreeSession?.id
  const handleArchiveAndCleanWorktree = useCallback((): void => {
    if (!activeWorktreeSessionId) return
    props.onArchiveSession(activeWorktreeSessionId, { defaultWorktreeDisposition: 'remove' })
  }, [activeWorktreeSessionId, props])

  const { onUndoWorkspaceChanges, onUndoWorkspaceFile } = props
  const handleUndoWorkspaceChangesWithRefresh = useCallback(
    async (changeSetId: string): Promise<boolean> => {
      const ok = await onUndoWorkspaceChanges(changeSetId)
      if (ok) setSessionDiffRefreshToken((value) => value + 1)
      return ok
    },
    [onUndoWorkspaceChanges],
  )
  const handleUndoWorkspaceFileWithRefresh = useMemo(
    () =>
      onUndoWorkspaceFile
        ? async (changeSetId: string, path: string): Promise<boolean> => {
            const ok = await onUndoWorkspaceFile(changeSetId, path)
            if (ok) setSessionDiffRefreshToken((value) => value + 1)
            return ok
          }
        : undefined,
    [onUndoWorkspaceFile],
  )

  const handleRequestRestoreCheckpoint = useCallback(
    (checkpointId: string, options?: { fromForkedDivider?: boolean }): void => {
      if (!selectedSession) return
      setRestoreRequest({
        sessionId: selectedSession.id,
        checkpointId,
        fromForkedDivider: options?.fromForkedDivider,
      })
    },
    [selectedSession],
  )

  const handleRequestRevertAll = useCallback(
    (baselineCheckpointId: string): void => {
      if (!selectedSession) return
      setRestoreRequest({
        sessionId: selectedSession.id,
        checkpointId: baselineCheckpointId,
      })
    },
    [selectedSession],
  )

  const planRestoreFocusRef = useRef<HTMLButtonElement>(null)
  const sessionSettingsFocusRef = useRef<HTMLButtonElement>(null)
  const sideChatsButtonRef = useRef<HTMLButtonElement>(null)
  const terminalButtonRef = useRef<HTMLButtonElement>(null)
  const terminalRestoreFocusRef = useRef<HTMLElement | null>(null)
  const terminalHostContainerRef = useRef<HTMLDivElement>(null)
  const showCurrentPlanHandlerRef = useRef<(() => void) | undefined>(undefined)
  const registerShowCurrentPlan = useCallback((fn: (() => void) | undefined): void => {
    showCurrentPlanHandlerRef.current = fn
  }, [])
  const canAttachTerminalRef = useRef<(() => boolean) | undefined>(undefined)
  const registerCanAttachTerminal = useCallback((fn: (() => boolean) | undefined): void => {
    canAttachTerminalRef.current = fn
  }, [])
  const sideChatsHostRef = useRef<HTMLDivElement>(null)
  const prePreviewFocusRef = useRef<HTMLElement | null>(null)
  const wasPreviewOpenRef = useRef(false)

  const sessionId = selectedSession?.id ?? ''
  const isSideChatPreview = Boolean(props.sideChatsOpen && props.onBackToSideChat)
  const canShowUncommittedChanges = Boolean(
    selectedSession &&
    selectedSession.status !== 'archived' &&
    selectedProject?.kind === 'git' &&
    !isSideChatPreview &&
    typeof window.pact?.readWorkingTreeDiff === 'function',
  )
  const uncommittedChangesOpen =
    canShowUncommittedChanges && uncommittedChangesSessionId === selectedSession?.id
  const previewOpen = Boolean(
    props.skillDocumentPanel ||
    props.richPreviewPanel ||
    props.workspaceChangesPanel ||
    uncommittedChangesOpen ||
    props.projectFilePanel,
  )
  const hasSideChatsTab = Boolean(
    selectedSession && !selectedSession.parentSessionId && props.sideChatsPanel,
  )
  const planAvailable = Boolean(selectedSession && planPane?.sessionId === selectedSession.id)
  const {
    run: activeSpecialistRun,
    isHydratingRun: activeSpecialistHydrating,
    message: activeSpecialistMessage,
    segmentOrdinal: activeSpecialistSegmentOrdinal,
    incarnation: activeSpecialistIncarnation,
  } = useInspectedSpecialistState(
    selectedSession?.id,
    inspectedSpecialist,
    props.conversation,
    props.conversationHistory,
  )
  const activeSpecialistRunId = activeSpecialistRun?.id
  const activeLinkedAction =
    selectedSession && inspectedLinkedAction?.sessionId === selectedSession.id
      ? props.conversation?.sessionControlActions?.find(
          (entry) => entry.id === inspectedLinkedAction.actionId,
        )
      : undefined
  const hasSpecialistPanel = Boolean(activeSpecialistRun)
  const hasWorktreePanel = Boolean(activeLinkedAction)
  const rightContextOpen =
    props.sessionSettingsOpen ||
    Boolean(props.sideChatsOpen) ||
    previewOpen ||
    hasSpecialistPanel ||
    hasWorktreePanel

  // Track external panel arrivals synchronously during render so the sliding-pill tab follows immediately.
  const hasChangesPanel = Boolean(props.workspaceChangesPanel || uncommittedChangesOpen)
  const hasFilePanel = Boolean(
    props.skillDocumentPanel || props.richPreviewPanel || props.projectFilePanel,
  )
  const changesNavigationToken = props.changesNavigationToken
  const fileNavigationToken = props.fileNavigationToken
  const changesFallbackSignal =
    changesNavigationToken === undefined && props.workspaceChangesPanel
      ? `${props.workspaceChangesPanel.sessionId}:${props.workspaceChangesPanel.changeSetId}:${props.workspaceChangesPanel.path}`
      : ''
  const fileFallbackSignal =
    fileNavigationToken === undefined
      ? props.skillDocumentPanel
        ? `skill:${props.skillDocumentPanel.sessionId}:${props.skillDocumentPanel.skill.id}`
        : props.richPreviewPanel
          ? `rich:${props.richPreviewPanel.kind}:${props.richPreviewPanel.title ?? ''}`
          : props.projectFilePanel
            ? `file:${props.projectFilePanel.target.path}:${props.projectFilePanel.target.lineStart ?? ''}:${props.projectFilePanel.target.lineEnd ?? ''}`
            : ''
      : ''
  const sideChatNavigationToken = props.sideChatNavigationToken ?? 0
  const sessionSettingsNavigationToken = props.sessionSettingsNavigationToken ?? 0
  const overlayCloseToken = props.overlayCloseToken ?? 0
  const inspectionResetToken = props.inspectionResetToken ?? 0
  const [prevSignals, setPrevSignals] = useState<InspectorSyncSignals>({
    sessionId,
    hasChanges: hasChangesPanel,
    changesNavigationToken,
    changesFallbackSignal,
    hasFile: hasFilePanel,
    fileNavigationToken,
    fileFallbackSignal,
    sideChats: Boolean(props.sideChatsOpen),
    sideChatNavigationToken,
    settings: props.sessionSettingsOpen,
    sessionSettingsNavigationToken,
    overlayCloseToken,
    inspectionResetToken,
  })

  if (
    prevSignals.sessionId !== sessionId ||
    prevSignals.hasChanges !== hasChangesPanel ||
    prevSignals.changesNavigationToken !== changesNavigationToken ||
    prevSignals.changesFallbackSignal !== changesFallbackSignal ||
    prevSignals.hasFile !== hasFilePanel ||
    prevSignals.fileNavigationToken !== fileNavigationToken ||
    prevSignals.fileFallbackSignal !== fileFallbackSignal ||
    prevSignals.sideChats !== Boolean(props.sideChatsOpen) ||
    prevSignals.sideChatNavigationToken !== sideChatNavigationToken ||
    prevSignals.settings !== props.sessionSettingsOpen ||
    prevSignals.sessionSettingsNavigationToken !== sessionSettingsNavigationToken ||
    prevSignals.overlayCloseToken !== overlayCloseToken ||
    prevSignals.inspectionResetToken !== inspectionResetToken
  ) {
    const sessionChanged = prevSignals.sessionId !== sessionId
    const changesRequested =
      hasChangesPanel &&
      (changesNavigationToken !== undefined
        ? prevSignals.changesNavigationToken !== changesNavigationToken ||
          !prevSignals.hasChanges ||
          sessionChanged
        : Boolean(
            changesFallbackSignal && changesFallbackSignal !== prevSignals.changesFallbackSignal,
          ))
    const fileRequested =
      hasFilePanel &&
      (fileNavigationToken !== undefined
        ? prevSignals.fileNavigationToken !== fileNavigationToken ||
          !prevSignals.hasFile ||
          sessionChanged
        : Boolean(fileFallbackSignal && fileFallbackSignal !== prevSignals.fileFallbackSignal))
    const sideChatRequested =
      prevSignals.sideChatNavigationToken !== sideChatNavigationToken ||
      !prevSignals.sideChats ||
      sessionChanged
    const settingsRequested =
      prevSignals.sessionSettingsNavigationToken !== sessionSettingsNavigationToken ||
      !prevSignals.settings ||
      sessionChanged
    const overlayClosed = prevSignals.overlayCloseToken !== overlayCloseToken
    const inspectionReset = prevSignals.inspectionResetToken !== inspectionResetToken
    setPrevSignals({
      sessionId,
      hasChanges: hasChangesPanel,
      changesNavigationToken,
      changesFallbackSignal,
      hasFile: hasFilePanel,
      fileNavigationToken,
      fileFallbackSignal,
      sideChats: Boolean(props.sideChatsOpen),
      sideChatNavigationToken,
      settings: props.sessionSettingsOpen,
      sessionSettingsNavigationToken,
      overlayCloseToken,
      inspectionResetToken,
    })
    if (sessionChanged) {
      setSideChatsMountedSessionId(props.sideChatsOpen && sessionId ? sessionId : undefined)
      setPlanPane((current) => (current?.expanded ? { ...current, expanded: false } : current))
    }
    if (overlayClosed) {
      setPlanPane((current) => (current ? { ...current, open: false, expanded: false } : current))
      setUncommittedChangesSessionId(undefined)
    }
    if (sessionChanged || overlayClosed || inspectionReset) {
      setSpecialistSelectionEpoch((n) => n + 1)
      setInspectedSpecialist(undefined)
      setSpecialistReturnOrigin(undefined)
      setPendingSpecialistChangesOrigin(undefined)
      setInspectedLinkedAction(undefined)
    }
    if (changesRequested) {
      if (
        pendingSpecialistChangesOrigin &&
        pendingSpecialistChangesOrigin.sessionId === sessionId &&
        props.workspaceChangesPanel?.changeSetId === pendingSpecialistChangesOrigin.changeSetId
      ) {
        setSpecialistReturnOrigin({
          ...pendingSpecialistChangesOrigin,
          targetKind: 'changes',
        })
        setPendingSpecialistChangesOrigin(undefined)
      } else {
        setSpecialistReturnOrigin((current) =>
          current?.targetKind === 'changes' &&
          props.workspaceChangesPanel?.changeSetId === current.changeSetId
            ? current
            : undefined,
        )
      }
      setRequestedTab('changes')
    } else if (fileRequested) {
      setPendingSpecialistChangesOrigin(undefined)
      setSpecialistReturnOrigin((current) =>
        current?.targetKind === 'file' &&
        !props.skillDocumentPanel &&
        !props.richPreviewPanel &&
        props.projectFilePanel?.target.path === current.filePath
          ? current
          : undefined,
      )
      setRequestedTab('file')
    } else if (props.sideChatsOpen && sideChatRequested) {
      setRequestedTab('sidechats')
      if (sessionId) setSideChatsMountedSessionId(sessionId)
    } else if (props.sessionSettingsOpen && settingsRequested) {
      setRequestedTab('settings')
    } else if (
      !hasChangesPanel &&
      !hasFilePanel &&
      (prevSignals.hasChanges || prevSignals.hasFile) &&
      props.sideChatsOpen
    ) {
      setRequestedTab('sidechats')
    }
  }

  if (props.sideChatsOpen && sessionId && sideChatsMountedSessionId !== sessionId) {
    setSideChatsMountedSessionId(sessionId)
  }

  useEffect(() => {
    if (previewOpen && !wasPreviewOpenRef.current) {
      const active = document.activeElement
      prePreviewFocusRef.current =
        active instanceof HTMLElement && sideChatsHostRef.current?.contains(active) ? active : null
    } else if (!previewOpen && wasPreviewOpenRef.current && props.sideChatsOpen) {
      const target =
        prePreviewFocusRef.current?.isConnected &&
        sideChatsHostRef.current?.contains(prePreviewFocusRef.current)
          ? prePreviewFocusRef.current
          : sideChatsHostRef.current?.querySelector<HTMLElement>(
              'textarea, [contenteditable="true"], button:not([disabled])',
            )
      target?.focus()
      prePreviewFocusRef.current = null
    }
    wasPreviewOpenRef.current = previewOpen
  }, [previewOpen, props.sideChatsOpen])

  const activePlanVersion =
    props.collaborationTask &&
    !props.collaborationTask.ending &&
    props.collaborationTask.planVersion > 0
      ? props.collaborationTask.planVersion
      : undefined

  const availableTabIds = useMemo<ContextInspectorTab[]>(() => {
    if (!selectedSession || props.settingsPage || props.projectDefaultsView) return []
    const ids: ContextInspectorTab[] = []
    if (planAvailable) ids.push('plan')
    if (hasSideChatsTab) ids.push('sidechats')
    if (props.workspaceChangesPanel || uncommittedChangesOpen) ids.push('changes')
    if (props.projectFilePanel || props.skillDocumentPanel || props.richPreviewPanel)
      ids.push('file')
    if (props.sessionSettingsOpen) ids.push('settings')
    if (hasSpecialistPanel) ids.push('specialist')
    if (hasWorktreePanel) ids.push('worktree')
    return ids
  }, [
    selectedSession,
    props.settingsPage,
    props.projectDefaultsView,
    planAvailable,
    hasSideChatsTab,
    props.workspaceChangesPanel,
    uncommittedChangesOpen,
    props.projectFilePanel,
    props.skillDocumentPanel,
    props.richPreviewPanel,
    props.sessionSettingsOpen,
    hasSpecialistPanel,
    hasWorktreePanel,
  ])

  const effectiveActiveTab: ContextInspectorTab = useMemo(() => {
    if (availableTabIds.includes(requestedTab)) return requestedTab
    if (hasWorktreePanel) return 'worktree'
    if (hasSpecialistPanel) return 'specialist'
    if (props.skillDocumentPanel || props.richPreviewPanel || props.projectFilePanel) return 'file'
    if (props.workspaceChangesPanel || uncommittedChangesOpen) return 'changes'
    if (props.sessionSettingsOpen) return 'settings'
    if (props.sideChatsOpen && hasSideChatsTab) return 'sidechats'
    if (planAvailable) return 'plan'
    return availableTabIds[0] ?? 'sidechats'
  }, [
    availableTabIds,
    requestedTab,
    hasWorktreePanel,
    hasSpecialistPanel,
    props.skillDocumentPanel,
    props.richPreviewPanel,
    props.projectFilePanel,
    props.workspaceChangesPanel,
    uncommittedChangesOpen,
    props.sessionSettingsOpen,
    props.sideChatsOpen,
    hasSideChatsTab,
    planAvailable,
  ])

  const planOpen = Boolean(planAvailable && planPane?.open)
  const isInspectorOpen = Boolean(
    selectedSession &&
    !props.settingsPage &&
    !props.projectDefaultsView &&
    (rightContextOpen || planOpen),
  )
  const activeSpecialistCanLoad = Boolean(
    activeSpecialistRunId &&
    props.conversationVisible &&
    isInspectorOpen &&
    effectiveActiveTab === 'specialist',
  )
  const isPlanActive = isInspectorOpen && effectiveActiveTab === 'plan'
  const isContextExpanded =
    (isPlanActive && (planPane?.expanded ?? false)) ||
    ((effectiveActiveTab === 'file' || effectiveActiveTab === 'changes') &&
      props.projectFilePanelExpanded)

  const restoreFocusAfterTerminalCollapse = useCallback((): void => {
    window.requestAnimationFrame(() => {
      const previous = terminalRestoreFocusRef.current
      terminalRestoreFocusRef.current = null
      if (
        previous &&
        previous.isConnected &&
        !previous.closest('[hidden]') &&
        !previous.closest('[inert]')
      ) {
        previous.focus({ preventScroll: true })
        return
      }
      const composer = document.querySelector<HTMLElement>('.pact-composer-editor')
      if (
        composer &&
        composer.isConnected &&
        !composer.closest('[hidden]') &&
        !composer.closest('[inert]')
      ) {
        composer.focus({ preventScroll: true })
        return
      }
      terminalButtonRef.current?.focus({ preventScroll: true })
    })
  }, [])

  const remoteTerminalAccess = useRemoteTerminalAccess({
    remoteActive,
    activeHostKey: props.remoteControl?.activeHostKey ?? 'local',
    connectionState: props.remoteControl?.activeHost?.connectionState,
    conversationComposerTerminals: props.conversationComposerTerminals,
    onRemoveConversationTerminalAttachment: props.onRemoveConversationTerminalAttachment,
    selectedSessionId: selectedSession?.id,
  })
  const {
    canView: remoteTerminalCanView,
    canRunSavedScripts: remoteTerminalCanRunSavedScripts,
    readOnly: remoteTerminalReadOnly,
    scopeKey: remoteTerminalScopeKey,
    handlePermissionDenied: handleRemoteTerminalPermissionDenied,
  } = remoteTerminalAccess

  const scopedActiveProjectId = props.archivedSession ? undefined : activeProject?.id
  const localScopedProjectId = remoteActive ? undefined : scopedActiveProjectId
  const terminalScopedProjectId =
    remoteActive && !remoteTerminalCanView ? undefined : scopedActiveProjectId
  const scriptsScopedProjectId =
    remoteActive && !remoteTerminalCanRunSavedScripts ? undefined : scopedActiveProjectId
  const workspaceTerminals = useWorkspaceTerminals(
    terminalScopedProjectId,
    restoreFocusAfterTerminalCollapse,
    {
      remoteMode: remoteActive,
      readOnly: remoteTerminalReadOnly,
      scopeKey: remoteTerminalScopeKey,
      onPermissionDenied: handleRemoteTerminalPermissionDenied,
    },
  )
  const projectScripts = useProjectScripts(scriptsScopedProjectId, remoteTerminalScopeKey)
  const canEditConversationComposer = Boolean(
    selectedSession &&
    props.agentActionsEnabled &&
    (props.conversation?.sessionIssues?.inputGate ?? 'read_only') !== 'read_only',
  )
  const { fixingErrorTerminalId, handleRunProjectScript, handleFixTerminalError } =
    useTerminalComposerActions({
      selectedSessionId: selectedSession?.id,
      selectedSessionProjectId: selectedSession?.projectId,
      remoteActive,
      workspaceTerminals,
      projectScripts,
      canAttachTerminalRef,
      onAddConversationTerminalAttachment: props.onAddConversationTerminalAttachment,
      onRemotePermissionDenied: handleRemoteTerminalPermissionDenied,
      onNotice: props.onNotice,
      t,
    })

  const manageScriptsOpen = Boolean(
    !remoteActive &&
    activeProject &&
    manageScriptsProjectId === activeProject.id &&
    !props.settingsPage &&
    !creatingProject &&
    !props.projectDefaultsView,
  )

  const terminalProjects = useMemo(
    () =>
      remoteActive ? (remoteTerminalCanView ? (remoteCatalogProjects ?? []) : []) : props.projects,
    [props.projects, remoteActive, remoteCatalogProjects, remoteTerminalCanView],
  )
  useEffect(() => {
    const activeProjectIds = new Set(terminalProjects.map((p) => p.id))
    for (const cachedProjectId of Object.keys(workspaceTerminals.terminalsByProject)) {
      if (!activeProjectIds.has(cachedProjectId)) {
        workspaceTerminals.disposeProject(cachedProjectId)
      }
    }
  }, [terminalProjects, workspaceTerminals])

  const activeTerminalProjectId = terminalScopedProjectId
  const activeTerminalList = activeTerminalProjectId
    ? (workspaceTerminals.terminalsByProject[activeTerminalProjectId] ?? [])
    : []
  const activeTerminalUi = activeTerminalProjectId
    ? workspaceTerminals.uiByProject[activeTerminalProjectId]
    : undefined
  const activeTerminalOpen = Boolean(
    activeTerminalProjectId &&
    !props.settingsPage &&
    !creatingProject &&
    !props.projectDefaultsView &&
    !props.nativePresentationSuspended &&
    activeTerminalUi?.open,
  )

  const handleToggleActiveProjectTerminal = useCallback((): void => {
    if (!activeTerminalProjectId) return
    const isCurrentlyOpen = Boolean(workspaceTerminals.uiByProject[activeTerminalProjectId]?.open)
    if (!isCurrentlyOpen) {
      terminalRestoreFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    void workspaceTerminals.toggleProjectTerminal(activeTerminalProjectId, {
      sessionId:
        selectedSession?.projectId === activeTerminalProjectId ? selectedSession.id : undefined,
    })
  }, [activeTerminalProjectId, selectedSession, workspaceTerminals])

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.isComposing ||
        !event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        (event.code !== 'Backquote' && event.key !== '`')
      ) {
        return
      }
      if (
        !activeTerminalProjectId ||
        props.settingsPage ||
        creatingProject ||
        props.projectDefaultsView ||
        props.nativePresentationSuspended ||
        isContextExpanded
      ) {
        return
      }
      if (document.querySelector('dialog[open]')) return
      if (
        document.querySelector(
          '[data-workspace-viewport="narrow"] #workspace-navigation[data-open="true"]',
        ) ||
        document.querySelector('.workspace-context-overlay[data-open="true"]')
      ) {
        return
      }
      event.preventDefault()
      handleToggleActiveProjectTerminal()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    activeTerminalProjectId,
    props.settingsPage,
    creatingProject,
    props.projectDefaultsView,
    props.nativePresentationSuspended,
    isContextExpanded,
    handleToggleActiveProjectTerminal,
  ])
  const sideChatsMounted = Boolean(
    hasSideChatsTab &&
    selectedSession &&
    (sideChatsMountedSessionId === selectedSession.id ||
      props.sideChatsOpen ||
      (isInspectorOpen && effectiveActiveTab === 'sidechats')),
  )

  const { onInspectorStateChange } = props
  useLayoutEffect(() => {
    onInspectorStateChange?.({ open: isInspectorOpen, activeTab: effectiveActiveTab })
  }, [isInspectorOpen, effectiveActiveTab, onInspectorStateChange])

  const acceptedPlanTaskRef = useRef<{ sessionId: string; taskId: string } | undefined>(undefined)
  const rightContextOpenRef = useRef(rightContextOpen)
  const prevSessionIdForPlanRef = useRef(sessionId)
  const initialPlanSettledSessionRef = useRef<string | undefined>(undefined)
  const prevOverlayCloseTokenRef = useRef(overlayCloseToken)
  const suppressedPlanAutoOpenSessionRef = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    rightContextOpenRef.current = rightContextOpen
  }, [rightContextOpen])
  useLayoutEffect(() => {
    if (prevSessionIdForPlanRef.current !== sessionId) {
      prevSessionIdForPlanRef.current = sessionId
      initialPlanSettledSessionRef.current = undefined
    }
    if (overlayCloseToken !== prevOverlayCloseTokenRef.current) {
      prevOverlayCloseTokenRef.current = overlayCloseToken
      if (sessionId && initialPlanSettledSessionRef.current !== sessionId) {
        suppressedPlanAutoOpenSessionRef.current = sessionId
      }
    } else if (
      suppressedPlanAutoOpenSessionRef.current &&
      sessionId &&
      suppressedPlanAutoOpenSessionRef.current !== sessionId
    ) {
      suppressedPlanAutoOpenSessionRef.current = undefined
    }
  }, [overlayCloseToken, sessionId])

  const acceptPlanTask = useCallback((nextSessionId: string, taskId?: string): void => {
    initialPlanSettledSessionRef.current = nextSessionId
    const suppressAutoOpen = suppressedPlanAutoOpenSessionRef.current === nextSessionId
    if (suppressAutoOpen) {
      suppressedPlanAutoOpenSessionRef.current = undefined
    }
    if (!taskId) {
      if (acceptedPlanTaskRef.current?.sessionId === nextSessionId) {
        acceptedPlanTaskRef.current = undefined
      }
      setPlanPane((current) => (current?.sessionId === nextSessionId ? undefined : current))
      return
    }
    const previous = acceptedPlanTaskRef.current
    if (previous?.sessionId === nextSessionId && previous.taskId === taskId) {
      return
    }
    acceptedPlanTaskRef.current = { sessionId: nextSessionId, taskId }
    const open = !suppressAutoOpen
    setPlanPane((current) =>
      current?.sessionId === nextSessionId && current.taskId === taskId
        ? current
        : { sessionId: nextSessionId, taskId, open, expanded: false },
    )
    if (open && !rightContextOpenRef.current) {
      setRequestedTab('plan')
    }
  }, [])

  const openPlan = useCallback((): void => {
    setSpecialistSelectionEpoch((n) => n + 1)
    setPendingSpecialistChangesOrigin(undefined)
    setPlanPane((current) => (current ? { ...current, open: true } : current))
    setRequestedTab('plan')
  }, [])

  const searchSuspended = Boolean(
    !activeProject || props.nativePresentationSuspended || props.settingsPage,
  )
  if (searchSuspended && searchOpen) {
    setSearchOpen(false)
  }

  const isMacPlatform = props.platform === 'darwin'
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.altKey) {
        return
      }
      const matchesShortcut = isMacPlatform
        ? event.metaKey && !event.ctrlKey && event.key.toLowerCase() === 'k'
        : event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'k'
      if (!matchesShortcut) return
      if (!activeProject || props.settingsPage || props.nativePresentationSuspended) return
      if (
        !searchOpen &&
        document.querySelector(
          'dialog[open]:not(.workspace-context-dialog):not([data-provider-usage-popover])',
        )
      ) {
        return
      }
      event.preventDefault()
      setSearchOpen((current) => !current)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    isMacPlatform,
    activeProject,
    props.settingsPage,
    props.nativePresentationSuspended,
    searchOpen,
  ])

  const { onSelectSearchHit } = props
  const activeProjectIdForSearch = activeProject?.id
  const handleSelectSearchHit = useCallback(
    (hit: WorkspaceSearchHit): void => {
      if (hit.kind === 'plan') {
        suppressedPlanAutoOpenSessionRef.current = undefined
      } else if (
        hit.kind !== 'file' &&
        !hit.parentSessionId &&
        hit.sessionId &&
        initialPlanSettledSessionRef.current !== hit.sessionId
      ) {
        suppressedPlanAutoOpenSessionRef.current = hit.sessionId
      }
      if (
        activeProjectIdForSearch &&
        workspaceTerminals.uiByProject[activeProjectIdForSearch]?.maximized
      ) {
        workspaceTerminals.setProjectMaximized(activeProjectIdForSearch, false)
      }
      if (
        hit.projectId &&
        hit.projectId !== activeProjectIdForSearch &&
        workspaceTerminals.uiByProject[hit.projectId]?.maximized
      ) {
        workspaceTerminals.setProjectMaximized(hit.projectId, false)
      }
      onSelectSearchHit?.(hit)
    },
    [activeProjectIdForSearch, onSelectSearchHit, workspaceTerminals],
  )

  const setPlanExpanded = useCallback((expanded: boolean): void => {
    setPlanPane((current) => (current ? { ...current, expanded } : current))
  }, [])

  const {
    onSessionSettingsOpenChange,
    onOpenSideChats,
    onOpenSessionSettings,
    onInspectorNavigate,
    sessionSettingsEditorState,
    sessionSettingsLoading,
    settingsPage,
    sideChatsOpen,
  } = props

  const closeInspector = useCallback((): void => {
    setSpecialistSelectionEpoch((n) => n + 1)
    setUncommittedChangesSessionId(undefined)
    setInspectedSpecialist(undefined)
    setSpecialistReturnOrigin(undefined)
    setPendingSpecialistChangesOrigin(undefined)
    setInspectedLinkedAction(undefined)
    setPlanPane((current) => (current ? { ...current, open: false, expanded: false } : current))
    onInspectorNavigate?.()
    onInspectorStateChange?.({ open: false, activeTab: effectiveActiveTab })
    onSessionSettingsOpenChange(false)
  }, [onSessionSettingsOpenChange, onInspectorNavigate, onInspectorStateChange, effectiveActiveTab])

  const handleSelectSpecialistRun = useCallback(
    (runId: string, options?: SpecialistSelectionOptions): void => {
      if (!selectedSession) return
      setSpecialistSelectionEpoch((n) => n + 1)
      onInspectorNavigate?.()
      setSpecialistReturnOrigin(undefined)
      setPendingSpecialistChangesOrigin(undefined)
      setInspectedLinkedAction(undefined)
      setInspectedSpecialist({
        sessionId: selectedSession.id,
        runId,
        ...(options?.messageId ? { messageId: options.messageId } : {}),
        ...(options?.navigation ? { navigation: options.navigation } : {}),
        ...(options?.onNavigationApplied
          ? { onNavigationApplied: options.onNavigationApplied }
          : {}),
      })
      setRequestedTab('specialist')
      onInspectorStateChange?.({ open: true, activeTab: 'specialist' })
    },
    [selectedSession, onInspectorNavigate, onInspectorStateChange],
  )

  const rememberSpecialistFileOrigin = useCallback(
    (run: AgentRun, filePath: string): void => {
      if (!selectedSession) return
      setPendingSpecialistChangesOrigin(undefined)
      setSpecialistReturnOrigin({
        sessionId: selectedSession.id,
        runId: run.id,
        roleLabel: formatSpecialistRoleLabel(run),
        targetKind: 'file',
        filePath,
      })
    },
    [selectedSession],
  )

  const { onOpenWorkspaceChanges, onOpenProjectFile, onPrepareWorkspaceChanges } = props
  const latestMainRun = props.conversationHistory.window?.latestRun
  const activeWorkspaceChangesRun = resolveActiveConversationRun(props.conversation, latestMainRun)
  const isChangesTabActive = isInspectorOpen && effectiveActiveTab === 'changes'
  const sharedActiveWorkspaceDiff = isChangesTabActive
    ? (props.activeWorkspaceDiff ??
      (props.workspaceChangesPanel
        ? {
            sessionId: props.workspaceChangesPanel.sessionId,
            changeSetId: props.workspaceChangesPanel.changeSetId,
            path: props.workspaceChangesPanel.path,
          }
        : undefined))
    : undefined
  const sharedActiveWorkspaceFilePath = isChangesTabActive
    ? (props.activeWorkspaceFilePath ??
      (selectedSession && props.workspaceChangesPanel?.sessionId === selectedSession.id
        ? props.workspaceChangesPanel.path
        : undefined))
    : undefined
  const { renderWorkspaceChanges: sharedRenderWorkspaceChanges } = useConversationWorkspaceChanges({
    enabled: Boolean(
      selectedSession && !props.settingsPage && !creatingProject && !props.projectDefaultsView,
    ),
    sessionId: selectedSession?.id ?? '',
    isSideChat: Boolean(selectedSession?.parentSessionId),
    visible: Boolean(
      selectedSession &&
      !props.settingsPage &&
      !creatingProject &&
      !props.projectDefaultsView &&
      (props.conversationVisible ||
        (activeSpecialistRun && isInspectorOpen && effectiveActiveTab === 'specialist')),
    ),
    snapshot: props.conversation,
    latestChangesRun: latestMainRun,
    hasNewerHistory: Boolean(props.conversationHistory.window?.hasNewer),
    activeRun: activeWorkspaceChangesRun,
    activeWorkspaceDiff: sharedActiveWorkspaceDiff,
    activeWorkspaceFilePath: sharedActiveWorkspaceFilePath,
    onUndoWorkspaceChanges: handleUndoWorkspaceChangesWithRefresh,
    onUndoWorkspaceFile: handleUndoWorkspaceFileWithRefresh,
    onRequestRestoreCheckpoint: handleRequestRestoreCheckpoint,
    onPrepareWorkspaceChanges,
    onOpenWorkspaceChanges,
    onNotice: props.onNotice,
  })

  const activeSpecialistBackOrigin =
    !isSideChatPreview &&
    specialistReturnOrigin &&
    selectedSession &&
    specialistReturnOrigin.sessionId === selectedSession.id &&
    Boolean(props.conversation?.runs.some((run) => run.id === specialistReturnOrigin.runId))
      ? specialistReturnOrigin
      : undefined
  const activeSpecialistChangesBackOrigin =
    activeSpecialistBackOrigin?.targetKind === 'changes' &&
    props.workspaceChangesPanel?.changeSetId === activeSpecialistBackOrigin.changeSetId
      ? activeSpecialistBackOrigin
      : undefined
  const activeSpecialistFileBackOrigin =
    activeSpecialistBackOrigin?.targetKind === 'file' &&
    !props.skillDocumentPanel &&
    !props.richPreviewPanel &&
    props.projectFilePanel?.target.path === activeSpecialistBackOrigin.filePath
      ? activeSpecialistBackOrigin
      : undefined
  const handleBackToSpecialist = useCallback((): void => {
    if (!activeSpecialistBackOrigin) return
    setSpecialistSelectionEpoch((n) => n + 1)
    setInspectedSpecialist({
      sessionId: activeSpecialistBackOrigin.sessionId,
      runId: activeSpecialistBackOrigin.runId,
    })
    setRequestedTab('specialist')
    setSpecialistReturnOrigin(undefined)
    setPendingSpecialistChangesOrigin(undefined)
    onInspectorNavigate?.()
    onInspectorStateChange?.({ open: true, activeTab: 'specialist' })
  }, [activeSpecialistBackOrigin, onInspectorNavigate, onInspectorStateChange])

  const handleInspectLinkedWorktree = useCallback(
    (action: import('@pact/contracts').SessionControlActionSummary): void => {
      if (!selectedSession) return
      setSpecialistSelectionEpoch((n) => n + 1)
      onInspectorNavigate?.()
      setInspectedSpecialist(undefined)
      setPendingSpecialistChangesOrigin(undefined)
      setInspectedLinkedAction({ sessionId: selectedSession.id, actionId: action.id })
      setRequestedTab('worktree')
      onInspectorStateChange?.({ open: true, activeTab: 'worktree' })
    },
    [selectedSession, onInspectorNavigate, onInspectorStateChange],
  )

  const openInspector = useCallback((): void => {
    if (!selectedSession || settingsPage) return
    onInspectorNavigate?.()
    if (planAvailable && (requestedTab === 'plan' || !hasSideChatsTab)) {
      setPlanPane((current) => (current ? { ...current, open: true } : current))
      setRequestedTab('plan')
      onInspectorStateChange?.({ open: true, activeTab: 'plan' })
      return
    }
    if (hasSideChatsTab) {
      setSideChatsMountedSessionId(selectedSession.id)
      setRequestedTab('sidechats')
      onInspectorStateChange?.({ open: true, activeTab: 'sidechats' })
      if (!sideChatsOpen) onOpenSideChats?.()
      return
    }
    if (planAvailable) {
      setPlanPane((current) => (current ? { ...current, open: true } : current))
      setRequestedTab('plan')
      onInspectorStateChange?.({ open: true, activeTab: 'plan' })
      return
    }
    onOpenSessionSettings(selectedSession.id)
  }, [
    selectedSession,
    settingsPage,
    planAvailable,
    requestedTab,
    hasSideChatsTab,
    sideChatsOpen,
    onOpenSideChats,
    onOpenSessionSettings,
    onInspectorNavigate,
    onInspectorStateChange,
  ])

  const handleSelectInspectorTab = useCallback(
    (tab: ContextInspectorTab): void => {
      if (tab !== 'specialist') {
        setSpecialistSelectionEpoch((n) => n + 1)
        setPendingSpecialistChangesOrigin(undefined)
      }
      setRequestedTab(tab)
      onInspectorNavigate?.()
      onInspectorStateChange?.({ open: true, activeTab: tab })
      if (tab === 'sidechats' && selectedSession) {
        setSideChatsMountedSessionId(selectedSession.id)
        if (!sideChatsOpen) onOpenSideChats?.()
      } else if (tab === 'plan') {
        setPlanPane((current) => (current ? { ...current, open: true } : current))
      } else if (
        tab === 'settings' &&
        selectedSession &&
        !sessionSettingsEditorState &&
        !sessionSettingsLoading
      ) {
        onOpenSessionSettings(selectedSession.id)
      }
    },
    [
      selectedSession,
      sideChatsOpen,
      onOpenSideChats,
      onOpenSessionSettings,
      sessionSettingsEditorState,
      sessionSettingsLoading,
      onInspectorNavigate,
      onInspectorStateChange,
    ],
  )

  const navigationAvailable = Boolean(
    props.settingsPage ||
    props.projects.length > 0 ||
    (props.remoteControl?.status?.relayConfigured &&
      props.remoteControl.status.addedHosts.length > 0),
  )
  const [navigationVisible, setNavigationVisible] = useState(navigationAvailable)

  const isSessionNativeRecoveryLocked = (ownerSessionId: string | undefined): boolean => {
    if (!ownerSessionId) return false
    if (props.sideChatConversation?.sessionId === ownerSessionId) {
      return nativeRecoveryTargets(props.sideChatConversation).length > 0
    }
    if (props.conversation?.sessionId === ownerSessionId) {
      return nativeRecoveryTargets(props.conversation).length > 0
    }
    return false
  }
  let changesPanelNode: ReactNode
  let changesStageKey: string | undefined
  if (
    selectedSession &&
    !props.settingsPage &&
    (props.workspaceChangesPanel || uncommittedChangesOpen)
  ) {
    const state = props.workspaceChangesPanel
    if (state && isSideChatPreview) {
      changesStageKey = `changes:${state.sessionId}:${state.changeSetId}`
    }
    changesPanelNode = (
      <WorkspaceChangesPanel
        key={
          state ? `${state.sessionId}:${state.changeSetId}` : `uncommitted:${selectedSession.id}`
        }
        state={state}
        sessionId={state?.sessionId ?? selectedSession.id}
        projectId={selectedSession.projectId}
        worktreeId={selectedSession.worktree?.id}
        sessionWorkspaceGeneration={selectedSession.workspaceGeneration ?? 0}
        platform={props.platform}
        expanded={props.projectFilePanelExpanded}
        onClose={closeInspector}
        onBackToSideChat={
          activeSpecialistChangesBackOrigin ? handleBackToSpecialist : props.onBackToSideChat
        }
        backLabel={
          activeSpecialistChangesBackOrigin
            ? t('file.back_to_specialist', { role: activeSpecialistChangesBackOrigin.roleLabel })
            : undefined
        }
        isSideChatPreview={isSideChatPreview}
        onExpandedChange={props.onProjectFilePanelExpandedChange}
        onSelectFile={
          state
            ? (path) =>
                props.onOpenWorkspaceChanges(
                  state.changeSetId,
                  path,
                  undefined,
                  state.revision,
                  state.sessionId,
                )
            : undefined
        }
        onUndoFile={handleUndoWorkspaceFileWithRefresh}
        navigationEpoch={props.inspectorNavigationEpoch}
        changesNavigationToken={props.changesNavigationToken}
        onRegisterNavigationGuard={props.onRegisterChangesNavigationGuard}
        onConfirmExternalNavigation={props.onConfirmExternalWorkspaceChanges}
        onFocusChanges={props.onFocusChangesTab}
        onCreateComment={props.onCreateFileComment}
        commentingDisabled={isSessionNativeRecoveryLocked(state?.sessionId ?? selectedSession.id)}
        canShowWholeSession={!isSideChatPreview && Boolean(state)}
        canShowUncommitted={canShowUncommittedChanges}
        sessionDiffRefreshToken={wholeSessionRefreshKey}
        onRequestRevertAll={!isSideChatPreview ? handleRequestRevertAll : undefined}
        onNotice={props.onNotice}
        worktreeDelivery={
          !isSideChatPreview && activeWorktreeSession
            ? {
                status: worktreeDelivery.status,
                loading: worktreeDelivery.loading,
                error: worktreeDelivery.error,
                onRefresh: () => worktreeDelivery.refresh({ force: true }),
                onOpenModal: worktreeDelivery.openModal,
                onArchiveAndClean: handleArchiveAndCleanWorktree,
              }
            : undefined
        }
      />
    )
  }

  let filePanelNode: ReactNode
  let fileStageKey: string | undefined
  const previewTabStrip = props.previewWorkbench?.tabs.length ? (
    <PreviewTabStrip {...props.previewWorkbench} />
  ) : undefined
  if (selectedSession && !props.settingsPage) {
    if (props.skillDocumentPanel) {
      if (isSideChatPreview) {
        fileStageKey = `skill:${props.skillDocumentPanel.sessionId}:${props.skillDocumentPanel.skill.id}`
      }
      filePanelNode = (
        <SkillDocumentPanel
          state={props.skillDocumentPanel}
          expanded={props.projectFilePanelExpanded}
          onExpandedChange={props.onProjectFilePanelExpandedChange}
          onClose={closeInspector}
          onBackToSideChat={props.onBackToSideChat}
          onRetry={props.onRetrySkillDocument}
          onSelectFile={props.onSelectSkillDocumentFile}
        />
      )
    } else if (props.richPreviewPanel) {
      if (isSideChatPreview) {
        fileStageKey = `rich:${props.richPreviewPanel.kind}:${props.richPreviewPanel.title ?? ''}`
      }
      filePanelNode = (
        <RichPreviewInspectorPanel
          payload={props.richPreviewPanel}
          expanded={props.projectFilePanelExpanded}
          tabStrip={previewTabStrip}
          onExpandedChange={props.onProjectFilePanelExpandedChange}
          onClose={closeInspector}
          onBackToSideChat={props.onBackToSideChat}
        />
      )
    } else if (props.projectFilePanel) {
      if (isSideChatPreview) {
        fileStageKey = `file:${props.projectFilePanel.target.path}`
      }
      const activeTab = props.previewWorkbench?.activeTab
      filePanelNode = (
        <ProjectFilePanel
          state={props.projectFilePanel}
          expanded={props.projectFilePanelExpanded}
          projectId={selectedSession.projectId}
          sessionId={props.projectFileSessionId ?? selectedSession.id}
          worktreeId={selectedSession.worktree?.id}
          platform={props.platform}
          tabStrip={previewTabStrip}
          viewMode={activeTab?.viewMode}
          onViewModeChange={props.previewWorkbench?.onViewModeChange}
          htmlViewport={activeTab?.htmlViewport}
          onHtmlViewportChange={props.previewWorkbench?.onHtmlViewportChange}
          dirtyOnDisk={activeTab?.dirtyOnDisk}
          reloadNonce={activeTab?.reloadNonce}
          onOpenProjectFile={props.onOpenProjectFile}
          onStartComment={props.previewWorkbench?.onStartComment}
          onClose={closeInspector}
          onBackToSideChat={
            activeSpecialistFileBackOrigin ? handleBackToSpecialist : props.onBackToSideChat
          }
          backLabel={
            activeSpecialistFileBackOrigin
              ? t('file.back_to_specialist', { role: activeSpecialistFileBackOrigin.roleLabel })
              : undefined
          }
          onExpandedChange={props.onProjectFilePanelExpandedChange}
          onRetry={props.onRetryProjectFile}
          onCreateComment={props.onCreateFileComment}
          onNotice={props.onNotice}
          commentingDisabled={isSessionNativeRecoveryLocked(
            props.projectFileSessionId ?? selectedSession.id,
          )}
        />
      )
    }
  }

  const settingsPanelNode =
    selectedSession && !props.settingsPage && props.sessionSettingsOpen ? (
      <SessionSettingsPanel
        key={selectedSession.id}
        editorState={props.sessionSettingsEditorState}
        runtimePreparation={props.runtimePreparation}
        conversation={
          props.conversation && props.collaborationTask !== undefined
            ? { ...props.conversation, collaborationTask: props.collaborationTask }
            : props.conversation
        }
        loading={props.sessionSettingsLoading}
        saving={props.savingSessionSettings}
        error={props.sessionSettingsError}
        isGitProject={selectedProject?.kind === 'git'}
        liveLeadPermissionMode={selectedSession.settings.lead.permissionMode}
        onClose={closeInspector}
        onRetry={() => props.onRetrySessionSettings(selectedSession.id)}
        onSave={(settings, stop) => props.onSaveSessionSettings(selectedSession.id, settings, stop)}
        onRevokeDelegationPolicy={props.onRevokeDelegationPolicy}
      />
    ) : undefined

  let specialistPanelNode: ReactNode
  if (activeSpecialistRun) {
    const specialistRun = activeSpecialistRun
    const specialistClickEpoch = specialistSelectionEpoch
    specialistPanelNode = (
      <SpecialistInspectorPane
        key={specialistRun.id}
        canLoadActivities={activeSpecialistCanLoad}
        run={specialistRun}
        isHydratingRun={activeSpecialistHydrating}
        selectionEpoch={specialistClickEpoch}
        message={activeSpecialistMessage}
        segmentOrdinal={activeSpecialistSegmentOrdinal}
        incarnation={activeSpecialistIncarnation}
        conversation={props.conversation}
        conversationHistory={props.conversationHistory}
        navigation={inspectedSpecialist?.navigation}
        onNavigationApplied={inspectedSpecialist?.onNavigationApplied}
        disabled={!props.agentActionsEnabled || props.stoppingMessage}
        followUpDisabled={props.sendingMessage}
        renderWorkspaceChanges={(changeSet) =>
          sharedRenderWorkspaceChanges(changeSet, {
            allowRestore: false,
            onOpenChanges: (changeSetId, path, expectedGeneration, revision) => {
              if (specialistSelectionEpochRef.current !== specialistClickEpoch) return
              if (selectedSession) {
                setPendingSpecialistChangesOrigin({
                  sessionId: selectedSession.id,
                  runId: specialistRun.id,
                  roleLabel: formatSpecialistRoleLabel(specialistRun),
                  changeSetId,
                })
              }
              onOpenWorkspaceChanges(changeSetId, path, expectedGeneration, revision)
            },
          })
        }
        onClose={() => {
          setSpecialistSelectionEpoch((n) => n + 1)
          setInspectedSpecialist(undefined)
        }}
        onSelectSpecialistRun={handleSelectSpecialistRun}
        onOpenProjectFile={(target) => {
          rememberSpecialistFileOrigin(specialistRun, target.path)
          onOpenProjectFile(target)
        }}
        onOpenSkillDocument={props.onOpenSkillDocument}
        onCreateComment={specialistInteractions?.createMessageComment}
        onAskInSideChat={!selectedSession?.parentSessionId ? props.onAskInSideChat : undefined}
        independentCheckRoleSlug={specialistInteractions?.independentCheckRoleSlug}
        onIndependentCheck={specialistInteractions?.onIndependentCheck}
        activeReadOnlyRoleAgentById={specialistInteractions?.activeReadOnlyRoleAgentById}
        selectedResumeRunId={specialistInteractions?.selectedResumeRunId}
        onFollowUpSpecialistRun={specialistInteractions?.onFollowUpSpecialistRun}
        onStopSpecialist={props.onStopSpecialistRun}
      />
    )
  }

  const embeddedSideChatsPanel = useMemo<ReactNode>(() => {
    if (!props.sideChatsPanel) return undefined
    if (
      isValidElement<SideChatsPanelProps>(props.sideChatsPanel) &&
      props.sideChatsPanel.type === SideChatsPanel
    ) {
      return cloneElement(props.sideChatsPanel, {
        embeddedInInspector: props.sideChatsPanel.props.embeddedInInspector ?? false,
        onClose: closeInspector,
      })
    }
    return (
      <SideChatsInspectorContext.Provider value={false}>
        {props.sideChatsPanel}
      </SideChatsInspectorContext.Provider>
    )
  }, [props.sideChatsPanel, closeInspector])

  const canRenderInspector = Boolean(
    selectedSession &&
    !props.settingsPage &&
    !props.projectDefaultsView &&
    (availableTabIds.length > 0 || isInspectorOpen),
  )

  const planPaneValue = useMemo(
    () => ({
      host: planHost,
      available: planAvailable,
      open: isPlanActive,
      expanded: Boolean(isPlanActive && planPane?.expanded),
      onExpandedChange: setPlanExpanded,
      onAvailable: acceptPlanTask,
      onOpen: openPlan,
      onClose: closeInspector,
      restoreFocusRef: planRestoreFocusRef,
    }),
    [
      planHost,
      planAvailable,
      isPlanActive,
      planPane?.expanded,
      setPlanExpanded,
      acceptPlanTask,
      openPlan,
      closeInspector,
    ],
  )

  return (
    <WorkspaceHostKeyProvider hostKey={props.remoteControl?.activeHostKey ?? 'local'}>
      <WorkspaceShell
        workspaceTitle={null}
        workspaceSubtitle={null}
        navigationAvailable={navigationAvailable}
        initialState={{ navigationPanel: 'open', contextPanel: 'closed' }}
        onNavigationVisibilityChange={setNavigationVisible}
        navigation={
          props.settingsPage ? (
            <SettingsNavigation
              updateAvailable={props.updateAvailable ?? false}
              agentClisAttention={props.agentClisAttention ?? false}
              remoteControlActive={props.remoteControlActive ?? false}
              localTelemetryEnabled={props.localTelemetryEnabled ?? false}
              localTelemetryAnalyzingCount={props.localTelemetryAnalyzingCount ?? 0}
              settingsPage={props.settingsPage}
              onBackToApp={props.onBackToApp}
              onOpenSettings={props.onOpenSettings}
            />
          ) : (
            <ProjectNavigation
              updateAvailable={props.updateAvailable ?? false}
              agentClisAttention={props.agentClisAttention ?? false}
              navigationVisible={
                navigationAvailable && navigationVisible && !props.nativePresentationSuspended
              }
              projects={props.projects}
              sessions={props.sessions}
              workspace={props.sessionWorkspace}
              navigationIntent={props.navigationIntent}
              loading={props.loading || props.sessionsLoading}
              adding={props.adding}
              archivingProjectId={props.archivingProjectId}
              renamingProjectId={props.renamingProjectId}
              quickCreating={props.quickCreating}
              archivingSessionId={props.archivingSessionId}
              selectedSessionId={props.selectedSessionId}
              platform={props.platform}
              searchButtonRef={searchButtonRef}
              settingsButtonRef={props.settingsButtonRef}
              onOpenSearch={activeProject ? () => setSearchOpen(true) : undefined}
              onAddProject={props.onAddProject}
              onArchiveProject={props.onArchiveProject}
              onRenameProject={props.onRenameProject}
              onOpenSettings={props.onOpenSettings}
              onOpenProjectDefaults={props.onOpenProjectDefaults}
              onPinNotice={props.onNotice}
              onCopyNotice={props.onCopyNotice}
              onStartSession={props.onStartSession}
              onSelectSession={props.onSelectSession}
              onArchiveSession={props.onArchiveSession}
              onDeleteSession={props.onDeleteSession}
              remoteControl={props.remoteControl}
              onSelectRemoteSession={props.onSelectRemoteSession}
              onStartRemoteSession={props.onStartRemoteSession}
            />
          )
        }
        workspaceHeader={
          selectedSession &&
          !props.settingsPage &&
          !creatingProject &&
          !props.projectDefaultsView ? (
            <div className="flex h-full min-w-0 items-center gap-group">
              <div className="min-w-0 flex-1">
                <SessionHeader
                  session={selectedSession}
                  collaborationTask={props.collaborationTask}
                  projectName={selectedProject?.name}
                  remoteHost={remoteActive ? props.remoteControl?.activeHost : undefined}
                  saving={props.renamingSessionId === selectedSession.id}
                  onSave={(title) => props.onRenameSession(selectedSession.id, title)}
                  settingsOpen={isInspectorOpen && effectiveActiveTab === 'settings'}
                  onOpenSettings={
                    props.archivedSession
                      ? undefined
                      : () => {
                          if (isInspectorOpen && effectiveActiveTab === 'settings') closeInspector()
                          else if (props.sessionSettingsOpen) handleSelectInspectorTab('settings')
                          else props.onOpenSessionSettings(selectedSession.id)
                        }
                  }
                  settingsButtonRef={sessionSettingsFocusRef}
                  planAvailable={planAvailable}
                  planOpen={isPlanActive}
                  planVersion={activePlanVersion}
                  onTogglePlan={() => {
                    if (isPlanActive) closeInspector()
                    else if (showCurrentPlanHandlerRef.current) showCurrentPlanHandlerRef.current()
                    else handleSelectInspectorTab('plan')
                  }}
                  planButtonRef={planRestoreFocusRef}
                  changesAvailable={Boolean(
                    props.workspaceChangesPanel || canShowUncommittedChanges,
                  )}
                  changesOpen={isInspectorOpen && effectiveActiveTab === 'changes'}
                  onToggleChanges={() => {
                    if (isInspectorOpen && effectiveActiveTab === 'changes') {
                      closeInspector()
                    } else {
                      if (
                        !props.workspaceChangesPanel &&
                        canShowUncommittedChanges &&
                        selectedSession
                      ) {
                        setSpecialistReturnOrigin(undefined)
                        setUncommittedChangesSessionId(selectedSession.id)
                      }
                      handleSelectInspectorTab('changes')
                    }
                  }}
                  fileAvailable={Boolean(
                    props.projectFilePanel || props.skillDocumentPanel || props.richPreviewPanel,
                  )}
                  fileOpen={isInspectorOpen && effectiveActiveTab === 'file'}
                  fileLabel={
                    props.skillDocumentPanel
                      ? t('workspace.shell.tab_skill')
                      : props.richPreviewPanel
                        ? t('workspace.shell.tab_preview')
                        : t('workspace.shell.tab_file')
                  }
                  onToggleFile={() => {
                    if (isInspectorOpen && effectiveActiveTab === 'file') closeInspector()
                    else handleSelectInspectorTab('file')
                  }}
                  sideChatsOpen={isInspectorOpen && effectiveActiveTab === 'sidechats'}
                  sideChatActiveCount={props.sideChatActiveCount}
                  sideChatAttentionCount={props.sideChatAttentionCount}
                  sideChatUnreadCount={props.sideChatUnreadCount}
                  onOpenSideChats={
                    props.onOpenSideChats
                      ? () => {
                          if (isInspectorOpen && effectiveActiveTab === 'sidechats')
                            closeInspector()
                          else handleSelectInspectorTab('sidechats')
                        }
                      : undefined
                  }
                  sideChatsButtonRef={sideChatsButtonRef}
                  terminalOpen={activeTerminalOpen}
                  terminalCount={activeTerminalList.length}
                  onToggleTerminal={
                    activeTerminalProjectId ? handleToggleActiveProjectTerminal : undefined
                  }
                  terminalButtonRef={terminalButtonRef}
                  projectScripts={scriptsScopedProjectId ? projectScripts.scripts : undefined}
                  primaryScript={scriptsScopedProjectId ? projectScripts.primaryScript : undefined}
                  runningScriptId={
                    scriptsScopedProjectId ? projectScripts.runningScriptId : undefined
                  }
                  nativePresentationSuspended={props.nativePresentationSuspended}
                  onRunProjectScript={
                    scriptsScopedProjectId
                      ? (script) => void handleRunProjectScript(script)
                      : undefined
                  }
                  onOpenManageScripts={
                    localScopedProjectId
                      ? () => setManageScriptsProjectId(localScopedProjectId)
                      : undefined
                  }
                />
              </div>
            </div>
          ) : activeProject &&
            !props.settingsPage &&
            !creatingProject &&
            !props.projectDefaultsView ? (
            <div className="flex h-full min-w-0 items-center justify-between gap-group">
              <div className="flex min-w-0 items-center gap-2">
                <span className="grid size-7 shrink-0 place-items-center text-secondary">
                  <FolderClosed aria-hidden="true" className="size-4" strokeWidth={1.75} />
                </span>
                <span
                  className="truncate text-body font-medium text-primary"
                  title={activeProject.name}
                >
                  {activeProject.name}
                </span>
              </div>
              {activeTerminalProjectId ? (
                <button
                  ref={terminalButtonRef}
                  type="button"
                  aria-label={t('workspace.shell.terminal')}
                  aria-expanded={activeTerminalOpen}
                  title={t('workspace.shell.terminal_tooltip')}
                  onClick={handleToggleActiveProjectTerminal}
                  data-titlebar-interactive
                  className={`pact-pressable relative inline-flex h-8 shrink-0 items-center justify-center rounded-xl border text-caption font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                    activeTerminalOpen
                      ? 'border-border bg-surface text-primary shadow-sheet'
                      : 'border-transparent text-secondary hover:bg-row-hover hover:text-primary'
                  } ${activeTerminalList.length > 0 ? 'gap-1.5 px-2' : 'w-8'}`}
                >
                  <SquareTerminal
                    aria-hidden="true"
                    className="size-4 shrink-0"
                    strokeWidth={1.75}
                  />
                  {activeTerminalList.length > 0 ? (
                    <span className="text-caption font-medium text-secondary">
                      {activeTerminalList.length}
                    </span>
                  ) : null}
                </button>
              ) : null}
            </div>
          ) : undefined
        }
        workspaceNotice={
          <>
            {props.runtimeNotice}
            {props.archiveNotice}
            {props.sessionReminderNotice}
            {props.toastNotice}
          </>
        }
        agentActionsEnabled={props.agentActionsEnabled}
        isSettingsView={Boolean(props.settingsPage)}
        nativePresentationSuspended={props.nativePresentationSuspended}
        contextPanelOpen={isInspectorOpen}
        contextPanelExpanded={
          isPlanActive
            ? planPane?.expanded
            : effectiveActiveTab === 'file' || effectiveActiveTab === 'changes'
              ? props.projectFilePanelExpanded
              : false
        }
        contextPanelWidthLimited={!isPlanActive}
        contextPanelRestoreFocusRef={
          isPlanActive
            ? planRestoreFocusRef
            : effectiveActiveTab === 'sidechats'
              ? sideChatsButtonRef
              : effectiveActiveTab === 'settings'
                ? sessionSettingsFocusRef
                : undefined
        }
        onContextPanelOpenChange={(open) => {
          if (open === isInspectorOpen) return
          if (open) openInspector()
          else closeInspector()
        }}
        showContextToggle={false}
        centerSheetManaged
        contextPanel={
          canRenderInspector ? (
            <ContextInspector
              key={props.remoteControl?.activeHostKey ?? 'local'}
              activeTab={effectiveActiveTab}
              sessionId={sessionId}
              inspectorOpen={isInspectorOpen}
              onClosePanel={closeInspector}
              planAvailable={planAvailable}
              onPlanHostRef={setPlanHost}
              sideChatsMounted={sideChatsMounted}
              sideChatsHostRef={sideChatsHostRef}
              sideChatsPanel={embeddedSideChatsPanel}
              sideChatsResetKey={
                isValidElement<SideChatsPanelProps>(props.sideChatsPanel) &&
                props.sideChatsPanel.type === SideChatsPanel
                  ? props.sideChatsPanel.props.activeSideChatId
                    ? `detail:${props.sideChatsPanel.props.activeSideChatId}`
                    : 'list'
                  : undefined
              }
              changesPanel={changesPanelNode}
              filePanel={filePanelNode}
              settingsPanel={settingsPanelNode}
              specialistResetKey={activeSpecialistRun?.id}
              specialistPanel={specialistPanelNode}
              worktreeResetKey={activeLinkedAction?.id}
              worktreePanel={
                activeLinkedAction ? (
                  <LinkedWorktreeDetailPanel
                    key={activeLinkedAction.id}
                    action={activeLinkedAction}
                    onClose={() => setInspectedLinkedAction(undefined)}
                    onOpenSession={props.onOpenSession}
                    onArchiveSession={(childId) =>
                      props.onArchiveSession(childId, { defaultWorktreeDisposition: 'remove' })
                    }
                    onDeliveryCompleted={() => {
                      props.conversationHistory.retryRead()
                      props.sessionWorkspace.retry()
                    }}
                    onNotice={props.onNotice}
                  />
                ) : undefined
              }
              changesResetKey={
                props.workspaceChangesPanel
                  ? `${props.workspaceChangesPanel.sessionId}:${props.workspaceChangesPanel.changeSetId}:${props.workspaceChangesPanel.path}`
                  : uncommittedChangesOpen
                    ? 'uncommitted'
                    : undefined
              }
              fileResetKey={
                props.skillDocumentPanel
                  ? `skill:${props.skillDocumentPanel.sessionId}:${props.skillDocumentPanel.skill.id}:${props.skillDocumentPanel.activeFile ?? 'SKILL.md'}`
                  : props.richPreviewPanel
                    ? `rich:${richPreviewPayloadKey(props.richPreviewPanel)}`
                    : props.projectFilePanel
                      ? `file:${props.projectFileSessionId ?? sessionId}:${props.projectFilePanel.target.path}`
                      : undefined
              }
              changesStageKey={changesStageKey}
              fileStageKey={fileStageKey}
            />
          ) : undefined
        }
        workspace={
          <WorkspaceContentWithTerminals
            props={props}
            selectedSession={selectedSession}
            creatingProject={creatingProject}
            activeProject={activeProject}
            isChangesActive={isInspectorOpen && effectiveActiveTab === 'changes'}
            onRegisterShowCurrentPlan={registerShowCurrentPlan}
            onRegisterCanAttachTerminal={registerCanAttachTerminal}
            onRegisterSpecialistInteractions={handleRegisterSpecialistInteractions}
            sharedRenderWorkspaceChanges={sharedRenderWorkspaceChanges}
            onRequestRestoreCheckpoint={handleRequestRestoreCheckpoint}
            onUndoWorkspaceChanges={handleUndoWorkspaceChangesWithRefresh}
            onUndoWorkspaceFile={handleUndoWorkspaceFileWithRefresh}
            terminalProjects={terminalProjects}
            activeTerminalProjectId={activeTerminalProjectId}
            terminalReadOnly={remoteTerminalReadOnly}
            remoteTerminalScopeKey={remoteActive ? remoteTerminalScopeKey : undefined}
            onRemoteTerminalPermissionDenied={
              remoteActive ? handleRemoteTerminalPermissionDenied : undefined
            }
            workspaceTerminals={workspaceTerminals}
            projectScripts={projectScripts}
            onRunProjectScript={
              scriptsScopedProjectId ? (script) => void handleRunProjectScript(script) : undefined
            }
            onOpenManageScripts={
              localScopedProjectId ? (projectId) => setManageScriptsProjectId(projectId) : undefined
            }
            onFixTerminalError={
              canEditConversationComposer
                ? (terminal, scriptRun) => void handleFixTerminalError(terminal, scriptRun)
                : undefined
            }
            fixingErrorTerminalId={fixingErrorTerminalId}
            terminalHostContainerRef={terminalHostContainerRef}
            restoreFocusAfterTerminalCollapse={restoreFocusAfterTerminalCollapse}
            planPane={planPaneValue}
            selectedSpecialistRunId={activeSpecialistRun?.id}
            onSelectSpecialistRun={handleSelectSpecialistRun}
            selectedLinkedActionId={activeLinkedAction?.id}
            onInspectLinkedWorktree={handleInspectLinkedWorktree}
            worktreeDelivery={activeWorktreeSession ? worktreeDelivery : undefined}
            onArchiveAndCleanWorktree={handleArchiveAndCleanWorktree}
          />
        }
      />
      {selectedSession && restoreRequest?.sessionId === selectedSession.id ? (
        <CheckpointRestoreModal
          key={`${props.remoteControl?.activeHostKey ?? 'local'}:${restoreRequest.sessionId}:${restoreRequest.checkpointId}`}
          request={restoreRequest}
          suspended={props.nativePresentationSuspended}
          onClose={() => setRestoreRequest(undefined)}
          onSwitchTarget={setRestoreRequest}
          onForkStarted={props.onForkSessionStarted}
          onForkCreated={props.onForkSessionCreated}
          onRestored={() => {
            setSessionDiffRefreshToken((value) => value + 1)
            props.conversationHistory.retryRead()
          }}
        />
      ) : null}
      {activeWorktreeSession && worktreeDelivery.modalMode ? (
        <WorktreeDeliveryModal
          key={`${props.remoteControl?.activeHostKey ?? 'local'}:${activeWorktreeSession.id}:${worktreeDelivery.modalMode}`}
          sessionId={activeWorktreeSession.id}
          mode={worktreeDelivery.modalMode}
          status={worktreeDelivery.status}
          loading={worktreeDelivery.loading}
          inspectError={worktreeDelivery.error}
          suspended={props.nativePresentationSuspended}
          onClose={worktreeDelivery.closeModal}
          onRefresh={() => worktreeDelivery.refresh({ force: true })}
          onCompleted={(nextStatus) => {
            worktreeDelivery.acceptStatus(nextStatus)
            setSessionDiffRefreshToken((value) => value + 1)
            props.sessionWorkspace.retry()
          }}
          onOpenTerminal={
            remoteActive
              ? undefined
              : () => {
                  const pid = selectedSession?.projectId
                  if (!pid) return
                  const targetMain =
                    worktreeDelivery.status?.mergeBlockCode === 'main_dirty' ||
                    worktreeDelivery.status?.mergeBlockCode === 'main_wrong_branch'
                  void workspaceTerminals.openProjectTerminal(
                    pid,
                    targetMain ? undefined : { sessionId: activeWorktreeSession.id },
                  )
                }
          }
        />
      ) : null}
      <WorkspaceSearchModal
        key={props.remoteControl?.activeHostKey ?? 'local'}
        open={searchOpen && !props.nativePresentationSuspended && !props.settingsPage}
        projectId={activeProject?.id}
        activeSessionId={selectedSession?.id}
        sessions={visibleSessions}
        onClose={() => setSearchOpen(false)}
        onSelectHit={handleSelectSearchHit}
      />
      {manageScriptsOpen && activeProject ? (
        <ProjectScriptsModal
          key={activeProject.id}
          open
          suspended={props.nativePresentationSuspended}
          controller={projectScripts}
          onClose={() => setManageScriptsProjectId(undefined)}
        />
      ) : null}
    </WorkspaceHostKeyProvider>
  )
}

function WorkspaceContentWithTerminals({
  props,
  selectedSession,
  creatingProject,
  activeProject,
  isChangesActive,
  onRegisterShowCurrentPlan,
  onRegisterCanAttachTerminal,
  onRegisterSpecialistInteractions,
  sharedRenderWorkspaceChanges,
  onRequestRestoreCheckpoint,
  onUndoWorkspaceChanges,
  onUndoWorkspaceFile,
  terminalProjects,
  activeTerminalProjectId,
  terminalReadOnly,
  remoteTerminalScopeKey,
  onRemoteTerminalPermissionDenied,
  workspaceTerminals,
  projectScripts,
  onRunProjectScript,
  onOpenManageScripts,
  onFixTerminalError,
  fixingErrorTerminalId,
  terminalHostContainerRef,
  restoreFocusAfterTerminalCollapse,
  planPane,
  selectedSpecialistRunId,
  onSelectSpecialistRun,
  selectedLinkedActionId,
  onInspectLinkedWorktree,
  worktreeDelivery,
  onArchiveAndCleanWorktree,
}: {
  props: WorkspaceViewProps
  selectedSession: CollaborationSession | undefined
  creatingProject: Project | undefined
  activeProject: Project | undefined
  isChangesActive: boolean
  onRegisterShowCurrentPlan: (fn: (() => void) | undefined) => void
  onRegisterCanAttachTerminal: (fn: (() => boolean) | undefined) => void
  onRegisterSpecialistInteractions: (handlers: SpecialistInteractionHandlers | undefined) => void
  sharedRenderWorkspaceChanges: RenderWorkspaceChangesFn
  onRequestRestoreCheckpoint: (
    checkpointId: string,
    options?: { fromForkedDivider?: boolean },
  ) => void
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  terminalProjects: Project[]
  activeTerminalProjectId?: string | undefined
  terminalReadOnly: boolean
  remoteTerminalScopeKey?: string | undefined
  onRemoteTerminalPermissionDenied?: ((source?: 'view' | 'control') => void) | undefined
  workspaceTerminals: WorkspaceTerminalsState
  projectScripts: ProjectScriptsController
  onRunProjectScript?: ((script: ProjectScript) => void) | undefined
  onOpenManageScripts?: ((projectId: string) => void) | undefined
  onFixTerminalError?:
    | ((terminal: TerminalSummary, scriptRun?: TerminalScriptRunInfo) => void)
    | undefined
  fixingErrorTerminalId?: string | undefined
  terminalHostContainerRef: React.RefObject<HTMLDivElement | null>
  restoreFocusAfterTerminalCollapse: () => void
  planPane: {
    host: HTMLElement | null
    available: boolean
    open: boolean
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    onAvailable: (sessionId: string, taskId?: string) => void
    onOpen: () => void
    onClose: () => void
    restoreFocusRef: React.RefObject<HTMLButtonElement | null>
  }
  selectedSpecialistRunId?: string | undefined
  onSelectSpecialistRun?:
    | ((runId: string, options?: SpecialistSelectionOptions) => void)
    | undefined
  selectedLinkedActionId?: string | undefined
  onInspectLinkedWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  worktreeDelivery?: WorktreeDeliveryController | undefined
  onArchiveAndCleanWorktree: () => void
}): ReactNode {
  const activeProjectId = activeTerminalProjectId
  const activeUi = activeProjectId ? workspaceTerminals.uiByProject[activeProjectId] : undefined
  const activeTerminalVisible = Boolean(
    activeProjectId &&
    !props.settingsPage &&
    !creatingProject &&
    !props.projectDefaultsView &&
    !props.nativePresentationSuspended &&
    activeUi?.open,
  )
  const activeTerminalMaximized = Boolean(activeTerminalVisible && activeUi?.maximized)
  const mountedProjectIds = useMemo(() => {
    if (!activeProjectId) return []
    if (!terminalProjects.some((project) => project.id === activeProjectId)) return []
    const shouldMount =
      Boolean(workspaceTerminals.uiByProject[activeProjectId]?.open) ||
      (workspaceTerminals.terminalsByProject[activeProjectId]?.length ?? 0) > 0
    return shouldMount ? [activeProjectId] : []
  }, [
    activeProjectId,
    terminalProjects,
    workspaceTerminals.uiByProject,
    workspaceTerminals.terminalsByProject,
  ])

  const activeTerminalOpenRef = useRef(activeTerminalVisible)
  useLayoutEffect(() => {
    activeTerminalOpenRef.current = activeTerminalVisible
  }, [activeTerminalVisible])
  const handleFocusTerminal = useCallback(
    (terminalId: string) => {
      if (!activeProjectId) return
      workspaceTerminals.selectTerminalTab(activeProjectId, terminalId)
      if (!activeTerminalOpenRef.current) {
        void workspaceTerminals.openProjectTerminal(activeProjectId)
      } else {
        window.requestAnimationFrame(() => {
          focusTerminalView(terminalId)
        })
      }
    },
    [activeProjectId, workspaceTerminals],
  )
  const activeProjectTerminals =
    selectedSession && activeProjectId && selectedSession.projectId === activeProjectId
      ? workspaceTerminals.terminalsByProject[activeProjectId]
      : undefined

  return (
    <div ref={terminalHostContainerRef} className="flex h-full min-h-0 flex-col overflow-hidden">
      <div
        className="pact-center-sheet-frame flex-1 min-h-0"
        hidden={activeTerminalMaximized}
        inert={activeTerminalMaximized || undefined}
      >
        <div className="workspace-sheet pact-workspace-chat-sheet flex h-full min-h-0 flex-col overflow-hidden">
          <div className="min-h-0 flex-1 overflow-hidden">
            <MemoizedWorkspaceContent
              props={props}
              selectedSession={selectedSession}
              creatingProject={creatingProject}
              activeProject={activeProject}
              isChangesActive={isChangesActive}
              terminalMaximized={activeTerminalMaximized}
              onRegisterShowCurrentPlan={onRegisterShowCurrentPlan}
              onRegisterCanAttachTerminal={onRegisterCanAttachTerminal}
              onRegisterSpecialistInteractions={onRegisterSpecialistInteractions}
              sharedRenderWorkspaceChanges={sharedRenderWorkspaceChanges}
              projectTerminals={activeProjectTerminals}
              onFocusTerminal={activeProjectId ? handleFocusTerminal : undefined}
              onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
              onUndoWorkspaceChanges={onUndoWorkspaceChanges}
              onUndoWorkspaceFile={onUndoWorkspaceFile}
              planPane={planPane}
              selectedSpecialistRunId={selectedSpecialistRunId}
              onSelectSpecialistRun={onSelectSpecialistRun}
              selectedLinkedActionId={selectedLinkedActionId}
              onInspectLinkedWorktree={onInspectLinkedWorktree}
              worktreeDelivery={worktreeDelivery}
              onArchiveAndCleanWorktree={onArchiveAndCleanWorktree}
            />
          </div>
        </div>
      </div>
      {mountedProjectIds.map((projectId) => {
        const list = workspaceTerminals.terminalsByProject[projectId] ?? []
        const ui = workspaceTerminals.uiByProject[projectId] ?? {
          open: false,
          maximized: false,
          height: 248,
        }
        const isCurrentProject =
          activeProjectId === projectId &&
          !props.settingsPage &&
          !creatingProject &&
          !props.projectDefaultsView &&
          !props.nativePresentationSuspended
        const activeTerminalForProject =
          list.find((item) => item.id === ui.activeTerminalId) ?? list[0]
        const pendingForProject =
          workspaceTerminals.pendingClose &&
          list.some((item) => item.id === workspaceTerminals.pendingClose?.terminalId)
            ? workspaceTerminals.pendingClose
            : undefined
        const canRunScripts = isCurrentProject && !terminalReadOnly && Boolean(onRunProjectScript)
        const currentSession =
          selectedSession?.projectId === projectId ? selectedSession : undefined
        const canFixTerminal = Boolean(isCurrentProject && onFixTerminalError && currentSession)
        return (
          <TerminalPanel
            key={projectId}
            projectId={projectId}
            active={isCurrentProject}
            platform={props.platform}
            workspaceContainerRef={terminalHostContainerRef}
            terminals={list}
            uiState={ui}
            busy={Boolean(workspaceTerminals.busyByProject[projectId])}
            error={workspaceTerminals.errorByProject[projectId]}
            inputError={
              activeTerminalForProject
                ? workspaceTerminals.inputErrorByTerminal[activeTerminalForProject.id]
                : undefined
            }
            pendingClose={pendingForProject}
            onSelectTab={(terminalId) =>
              workspaceTerminals.selectTerminalTab(projectId, terminalId)
            }
            activeWorktreeBranch={
              isCurrentProject ? currentSession?.worktree?.branchName : undefined
            }
            onCreateTab={() =>
              void workspaceTerminals.createTab(projectId, {
                sessionId: currentSession?.id,
                target: 'session_workspace',
              })
            }
            onCreateMainTab={() =>
              void workspaceTerminals.createTab(projectId, { target: 'main_directory' })
            }
            onRequestCloseTab={(terminalId) =>
              void workspaceTerminals.requestCloseTab(projectId, terminalId)
            }
            onConfirmCloseTab={() => void workspaceTerminals.confirmPendingClose()}
            onCancelCloseTab={() => workspaceTerminals.cancelPendingClose()}
            onToggleMaximize={() =>
              workspaceTerminals.setProjectMaximized(projectId, !ui.maximized)
            }
            onCollapse={() => {
              workspaceTerminals.collapseProjectTerminal(projectId)
              restoreFocusAfterTerminalCollapse()
            }}
            onHeightChange={(height) => workspaceTerminals.setProjectHeight(projectId, height)}
            onInputError={(terminalId, message) =>
              workspaceTerminals.setTerminalInputError(terminalId, message)
            }
            onManualInput={(terminalId) => workspaceTerminals.clearTerminalScriptRun(terminalId)}
            nativePresentationSuspended={props.nativePresentationSuspended}
            scripts={canRunScripts ? projectScripts.scripts : undefined}
            primaryScript={canRunScripts ? projectScripts.primaryScript : undefined}
            runningScriptId={canRunScripts ? projectScripts.runningScriptId : undefined}
            onRunScript={isCurrentProject && !terminalReadOnly ? onRunProjectScript : undefined}
            onOpenManageScripts={
              isCurrentProject && !terminalReadOnly && onOpenManageScripts
                ? () => onOpenManageScripts(projectId)
                : undefined
            }
            activeScriptRun={
              activeTerminalForProject
                ? workspaceTerminals.scriptRunsByTerminal[activeTerminalForProject.id]
                : undefined
            }
            onFixError={canFixTerminal ? onFixTerminalError : undefined}
            onAttachContext={
              canFixTerminal && onFixTerminalError
                ? (terminal) => onFixTerminalError(terminal)
                : undefined
            }
            fixingError={Boolean(fixingErrorTerminalId)}
            readOnly={terminalReadOnly}
            remoteScopeKey={remoteTerminalScopeKey}
            onRemoteSummaryUpdated={
              remoteTerminalScopeKey
                ? (summary) => workspaceTerminals.updateRemoteTerminalSummary(summary)
                : undefined
            }
            onRemotePermissionDenied={onRemoteTerminalPermissionDenied}
            onTakeOverControl={(terminalId) =>
              void workspaceTerminals.claimControl(projectId, terminalId)
            }
            takingOverControl={Boolean(
              activeTerminalForProject &&
              workspaceTerminals.claimingTerminalId === activeTerminalForProject.id,
            )}
          />
        )
      })}
    </div>
  )
}
