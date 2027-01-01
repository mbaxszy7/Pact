import {
  cloneElement,
  isValidElement,
  lazy,
  memo,
  Suspense,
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
  AnchoredComment,
  CollaborationSession,
  CollaborationTask,
  DefaultSessionSettings,
  DefaultSessionSettingsEditorState,
  FileCommentAnchor,
  MessageCommentAnchor,
  NativeInputRespond,
  NativePermissionDecision,
  Project,
  ProjectNameChange,
  RevokeDelegationPolicyInput,
  RpcResult,
  RuntimeAgentId,
  RuntimePreparation,
  SessionBindWorktreeTarget,
  SessionCatalogChange,
  SessionControlActionSummary,
  SessionCreateWorktreeInput,
  ComposerSkillSelection,
  SessionLeadModelSaveInput,
  SessionPermissionSaveInput,
  SessionRoleDelegationRespondInput,
  SessionSettingsEditorState,
  SessionSpeedSaveInput,
  SessionWorktreeArchiveDisposition,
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
import type { CheckpointRestoreRequest } from '../conversation/CheckpointRestoreModal'
import type { ComposerDocument } from '../conversation/composer-document'
import type { ArchiveRestoreAction } from '../conversation/ComposerIsland'
import type { ConversationViewProjection } from '../conversation/conversation-window'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'
import type { MessageTextSelection } from '../conversation/MessageSelectionSurface'
import type { RichPreviewPayload } from '../conversation/rich-media/rich-media-types'
import type { SessionForkOpening } from '../conversation/SessionFork'
import type { SkillDocumentPanelState } from '../conversation/SkillDocumentPanel'
import type { SpecialistInteractionHandlers } from '../conversation/SpecialistDetailPanel'
import type {
  CommentDraftSaveOutcome,
  ConversationComposerMention,
  ConversationHistoryControls,
  ConversationFlow,
} from '../conversation/useConversation'
import type { WorkspaceChangesPanelState } from '../project-file/WorkspaceChangesPanel'
import type { NavigationIntent } from './ProjectNavigation'
import type {
  QuickCreatingTarget,
  SessionCreateOptions,
  SessionWorkspaceFlow,
} from './useSessionWorkspace'

import { isWebClientEnvironment } from '../../app/client-environment'
import { useWorkspaceKeybindings } from '../../app/keybindings/useWorkspaceKeybindings'
import { WorkspaceHostKeyProvider } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { resolveActiveConversationRun } from '../conversation/conversation-view-helpers'
import { nativeRecoveryTargets } from '../conversation/conversation-window'
import {
  RichPreviewInspectorPanel,
  richPreviewPayloadKey,
} from '../conversation/rich-media/RichPreviewInspectorPanel'
import {
  formatSpecialistRoleLabel,
  SpecialistInspectorPane,
  useInspectedSpecialistState,
  type SpecialistSelectionOptions,
} from '../conversation/SpecialistDetailPanel'
import { useConversationWorkspaceChanges } from '../conversation/useConversationWorkspaceChanges'
import { PreviewTabStrip } from '../project-file/PreviewTabStrip'
import { useWorktreeDelivery, WorktreeDeliveryModal } from '../project-file/WorktreeDeliveryModals'
import { WorkspaceSearchModal } from '../search/WorkspaceSearchModal'
import { ProjectScriptsModal, useProjectScripts } from '../terminal/ProjectScriptsControl'

const CheckpointRestoreModal = lazy(async () => {
  const m = await import('../conversation/CheckpointRestoreModal')
  return { default: m.CheckpointRestoreModal }
})
const LinkedWorktreeDetailPanel = lazy(async () => {
  const m = await import('../conversation/LinkedWorktreeDetailPanel')
  return { default: m.LinkedWorktreeDetailPanel }
})
const SkillDocumentPanel = lazy(async () => {
  const m = await import('../conversation/SkillDocumentPanel')
  return { default: m.SkillDocumentPanel }
})
const ProjectFilePanel = lazy(async () => {
  const m = await import('../project-file/ProjectFilePanel')
  return { default: m.ProjectFilePanel }
})
const WorkspaceChangesPanel = lazy(async () => {
  const m = await import('../project-file/WorkspaceChangesPanel')
  return { default: m.WorkspaceChangesPanel }
})
const SessionSettingsPanel = lazy(async () => {
  const m = await import('../settings/session/SessionSettingsPanel')
  return { default: m.SessionSettingsPanel }
})

import { LazySurfaceSkeleton } from '../ui/LazySurfaceSkeleton'

const LAZY_INSPECTOR_FALLBACK = <LazySurfaceSkeleton variant="inspector" />
const LAZY_MODAL_FALLBACK = <LazySurfaceSkeleton variant="modal" />
import {
  useRemoteTerminalAccess,
  useTerminalComposerActions,
  useWorkspaceTerminals,
} from '../terminal/useWorkspaceTerminals'
import { ContextInspector, type ContextInspectorTab } from './ContextInspector'
import { ProjectNavigation } from './ProjectNavigation'
import { ProjectTitlebarHeader, SessionHeader } from './SessionHeader'
import { MobileSettingsHeader, SettingsNavigation, type SettingsPage } from './SettingsNavigation'
import {
  SideChatsInspectorContext,
  SideChatsPanel,
  type SideChatsPanelProps,
} from './SideChatsPanel'
import { WorkspaceContentWithTerminals } from './WorkspaceContent'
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
  runtimeRecoveryBar?: ReactNode
  runtimeRecoveryAuthAgentIds?: ReadonlySet<RuntimeAgentId> | undefined
  archiveNotice?: ReactNode
  toastNotice?: ReactNode
  sessionReminderNotice?: ReactNode
  agentActionsEnabled: boolean
  sendTargetBlocked?: boolean | undefined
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
  conversationComposerRoute?: ComposerDocument['route']
  conversationComposerReturnedInputOperationId?: string | undefined
  conversationComposerQueueReturnOperationId?: string | undefined
  conversationComposerRevision?: number | undefined
  onClearSubmittedConversationDraft?: ((expectedRevision: number) => void) | undefined
  conversationLoading: boolean
  sendingMessage: boolean
  stoppingMessage: boolean
  conversationError?: string | undefined
  onClearConversationError?: (() => void) | undefined
  recoveryGeneration?: number | undefined
  remoteImmediateRevealToken?: number | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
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
  onSelectSession: (sessionId: string, options?: { targetHostKey?: string }) => void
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
      defaultWorktreeDisposition?: SessionWorktreeArchiveDisposition
      targetHostKey?: string
    },
  ) => void
  onDeleteSession?: ((sessionId: string, targetHostKey?: string) => void) | undefined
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
        textBasis?: MessageCommentAnchor['textBasis']
        plan?: MessageCommentAnchor['plan']
        report?: MessageCommentAnchor['report']
      }
    | undefined
  onJumpToMessage?: ((messageId: string) => void) | undefined
  onStopRun: ConversationFlow['stop']
  onStopSpecialistRun?: ((runId: string) => Promise<boolean>) | undefined
  onOpenSetup?: (() => void) | undefined
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  activeWorkspaceDiff?: ActiveWorkspaceDiffTarget | undefined
  activeWorkspaceFilePath?: string | undefined
  onRespondNativeInput: (input: NativeInputRespond) => Promise<boolean>
  nativeInputDrafts: ConversationFlow['nativeInputDrafts']
  onNativeInputDraftChange: ConversationFlow['setNativeInputDraft']
  onRespondNativePermission: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
  onRespondRoleDelegation?:
    | ((input: SessionRoleDelegationRespondInput) => Promise<boolean>)
    | undefined
  onRevokeDelegationPolicy?:
    | ((input: Omit<RevokeDelegationPolicyInput, 'sessionId'>) => Promise<boolean>)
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

export const WorkspaceView = memo(function WorkspaceView(
  props: WorkspaceViewProps,
): React.JSX.Element {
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
  const remoteConnected =
    !props.remoteControl?.isRemoteActive ||
    props.remoteControl.activeHost?.connectionState === 'connected'
  const worktreeDelivery = useWorktreeDelivery({
    sessionId: activeWorktreeSession?.id,
    hostKey: props.remoteControl?.activeHostKey ?? 'local',
    worktreeId: activeWorktreeSession?.worktree?.id,
    workspaceGeneration: activeWorktreeSession?.workspaceGeneration,
    recoveryGeneration: props.recoveryGeneration ?? 0,
    remoteConnected,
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
    (action: SessionControlActionSummary): void => {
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

  const activePreviewFilePath =
    props.projectFilePanel?.target.path ??
    (isInspectorOpen && effectiveActiveTab === 'changes'
      ? props.workspaceChangesPanel?.path
      : undefined)
  const showingHtmlFilePreview = Boolean(
    (props.richPreviewPanel && props.richPreviewPanel.kind === 'html') ||
    (props.projectFilePanel &&
      /\.html?$/iu.test(props.projectFilePanel.target.path) &&
      !props.skillDocumentPanel),
  )

  const workspaceRootRef = useRef<HTMLDivElement>(null)
  const handleCloseActivePreviewOrInspector = (): void => {
    if (effectiveActiveTab !== 'file') return
    if (props.previewWorkbench?.activeTabId) {
      props.previewWorkbench.onCloseTab(props.previewWorkbench.activeTabId)
    } else if (props.skillDocumentPanel || props.richPreviewPanel || props.projectFilePanel) {
      closeInspector()
    }
  }

  useWorkspaceKeybindings({
    platform: props.platform,
    workspaceRootRef,
    settingsPage: props.settingsPage,
    creatingProject: Boolean(creatingProject),
    projectDefaultsOpen: Boolean(props.projectDefaultsView),
    nativePresentationSuspended: Boolean(props.nativePresentationSuspended),
    remoteActive,
    activeRemoteHostId,
    activeProject,
    selectedSession,
    archivedSession: Boolean(props.archivedSession),
    visibleSessions,
    sessionWorkspace: props.sessionWorkspace,
    searchOpen,
    onToggleSearch: () => setSearchOpen((current) => !current),
    activeTerminalProjectId,
    activeTerminalOpen,
    terminalReadOnly: remoteTerminalReadOnly,
    isContextExpanded,
    workspaceTerminals,
    onToggleTerminal: handleToggleActiveProjectTerminal,
    scriptsAvailable: Boolean(scriptsScopedProjectId && projectScripts.scripts.length > 0),
    primaryScript: scriptsScopedProjectId ? projectScripts.primaryScript : undefined,
    runningScriptId: scriptsScopedProjectId ? projectScripts.runningScriptId : undefined,
    onRunPrimaryScript: scriptsScopedProjectId
      ? (script) => void handleRunProjectScript(script)
      : undefined,
    onOpenManageScripts: localScopedProjectId
      ? () => setManageScriptsProjectId(localScopedProjectId)
      : undefined,
    isInspectorOpen,
    effectiveActiveTab,
    isPlanActive,
    planAvailable,
    changesAvailable: Boolean(props.workspaceChangesPanel || canShowUncommittedChanges),
    fileAvailable: Boolean(
      props.projectFilePanel || props.skillDocumentPanel || props.richPreviewPanel,
    ),
    sideChatsAvailable: Boolean(hasSideChatsTab && props.onOpenSideChats),
    sessionSettingsAvailable: !props.archivedSession,
    activePreviewFilePath,
    showingHtmlFilePreview,
    onTogglePlan: () => {
      if (isPlanActive) closeInspector()
      else if (showCurrentPlanHandlerRef.current) showCurrentPlanHandlerRef.current()
      else handleSelectInspectorTab('plan')
    },
    onToggleChanges: () => {
      if (isInspectorOpen && effectiveActiveTab === 'changes') {
        closeInspector()
      } else {
        if (!props.workspaceChangesPanel && canShowUncommittedChanges && selectedSession) {
          setSpecialistReturnOrigin(undefined)
          setUncommittedChangesSessionId(selectedSession.id)
        }
        handleSelectInspectorTab('changes')
      }
    },
    onToggleFile: () => {
      if (isInspectorOpen && effectiveActiveTab === 'file') closeInspector()
      else handleSelectInspectorTab('file')
    },
    onToggleSideChats: props.onOpenSideChats
      ? () => {
          if (isInspectorOpen && effectiveActiveTab === 'sidechats') closeInspector()
          else handleSelectInspectorTab('sidechats')
        }
      : undefined,
    onNewSideChat: hasSideChatsTab
      ? () => {
          const panel = props.sideChatsPanel
          if (!isValidElement(panel)) return
          const panelProps: unknown = panel.props
          const createFn =
            panelProps && typeof panelProps === 'object'
              ? Reflect.get(panelProps, 'onNewSideChat')
              : undefined
          if (typeof createFn === 'function') {
            handleSelectInspectorTab('sidechats')
            createFn()
          }
        }
      : undefined,
    onToggleSessionSettings: props.archivedSession
      ? undefined
      : () => {
          if (isInspectorOpen && effectiveActiveTab === 'settings') closeInspector()
          else if (props.sessionSettingsOpen) handleSelectInspectorTab('settings')
          else if (selectedSession) props.onOpenSessionSettings(selectedSession.id)
        },
    onToggleExpandInspector: () => {
      if (isPlanActive) {
        setPlanExpanded(!(planPane?.expanded ?? false))
      } else if (effectiveActiveTab === 'file' || effectiveActiveTab === 'changes') {
        props.onProjectFilePanelExpandedChange(!props.projectFilePanelExpanded)
      }
    },
    onCloseActivePreview: handleCloseActivePreviewOrInspector,
    onCloseInspector: closeInspector,
    onStartSession: props.onStartSession,
    onStartRemoteSession: props.onStartRemoteSession,
    onSelectSession: props.onSelectSession,
    onSelectRemoteSession: props.onSelectRemoteSession,
    onArchiveSession: props.onArchiveSession,
    onNotice: props.onNotice,
  })

  const navigationAvailable = Boolean(
    isWebClientEnvironment() ||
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
  const isSessionWorkspaceMutationBlocked = (ownerSessionId: string | undefined): boolean => {
    if (!ownerSessionId) return false
    if (props.sideChatConversation?.sessionId === ownerSessionId) {
      return Boolean(props.sideChatConversation.workspaceMutationBlocked)
    }
    if (props.conversation?.sessionId === ownerSessionId) {
      return Boolean(props.conversation.workspaceMutationBlocked)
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
      <Suspense fallback={LAZY_INSPECTOR_FALLBACK}>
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
          workspaceMutationBlocked={isSessionWorkspaceMutationBlocked(
            state?.sessionId ?? selectedSession.id,
          )}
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
          onJumpToMessage={!isSideChatPreview ? props.onJumpToMessage : undefined}
          onNotice={props.onNotice}
          worktreeDelivery={
            !isSideChatPreview && activeWorktreeSession
              ? {
                  status: worktreeDelivery.status,
                  loading: worktreeDelivery.loading,
                  error: worktreeDelivery.error,
                  actionsVerified: worktreeDelivery.actionsVerified,
                  onRefresh: () => worktreeDelivery.refresh({ force: true }),
                  onOpenModal: worktreeDelivery.openModal,
                  onArchiveAndClean: handleArchiveAndCleanWorktree,
                }
              : undefined
          }
        />
      </Suspense>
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
        <Suspense fallback={LAZY_INSPECTOR_FALLBACK}>
          <SkillDocumentPanel
            state={props.skillDocumentPanel}
            expanded={props.projectFilePanelExpanded}
            onExpandedChange={props.onProjectFilePanelExpandedChange}
            onClose={closeInspector}
            onBackToSideChat={props.onBackToSideChat}
            onRetry={props.onRetrySkillDocument}
            onSelectFile={props.onSelectSkillDocumentFile}
          />
        </Suspense>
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
          onCloseTab={handleCloseActivePreviewOrInspector}
          onBackToSideChat={props.onBackToSideChat}
        />
      )
    } else if (props.projectFilePanel) {
      if (isSideChatPreview) {
        fileStageKey = `file:${props.projectFilePanel.target.path}`
      }
      const activeTab = props.previewWorkbench?.activeTab
      filePanelNode = (
        <Suspense fallback={LAZY_INSPECTOR_FALLBACK}>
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
            onCloseTab={handleCloseActivePreviewOrInspector}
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
        </Suspense>
      )
    }
  }

  const settingsPanelNode =
    selectedSession && !props.settingsPage && props.sessionSettingsOpen ? (
      <Suspense fallback={LAZY_INSPECTOR_FALLBACK}>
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
          onSave={(settings, stop) =>
            props.onSaveSessionSettings(selectedSession.id, settings, stop)
          }
          onRevokeDelegationPolicy={props.onRevokeDelegationPolicy}
        />
      </Suspense>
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

  const [mobileNavCommitNonce, setMobileNavCommitNonce] = useState(0)
  function wrapMobileNav<T extends unknown[]>(fn: (...args: T) => void): (...args: T) => void
  function wrapMobileNav<T extends unknown[]>(
    fn: ((...args: T) => void) | undefined,
  ): ((...args: T) => void) | undefined
  function wrapMobileNav<T extends unknown[]>(
    fn: ((...args: T) => void) | undefined,
  ): ((...args: T) => void) | undefined {
    if (!fn) return undefined
    return (...args: T): void => {
      setMobileNavCommitNonce((count) => count + 1)
      fn(...args)
    }
  }

  return (
    <WorkspaceHostKeyProvider hostKey={props.remoteControl?.activeHostKey ?? 'local'}>
      <div ref={workspaceRootRef} className="contents">
        <WorkspaceShell
          workspaceTitle={null}
          workspaceSubtitle={null}
          navigationAvailable={navigationAvailable}
          initialState={{ navigationPanel: 'open', contextPanel: 'closed' }}
          onNavigationVisibilityChange={setNavigationVisible}
          mobileAutoCloseNavKey={`${props.selectedSessionId ?? ''}|${props.settingsPage ?? ''}|${creatingProject?.id ?? ''}|${props.projectDefaultsView ? '1' : '0'}|${mobileNavCommitNonce}`}
          mobileShouldInitialOpenNav={
            isWebClientEnvironment() &&
            (props.remoteControl?.status?.addedHosts.length ?? 0) > 0 &&
            !props.selectedSessionId &&
            !props.settingsPage &&
            !creatingProject &&
            !props.projectDefaultsView
          }
          navigation={
            props.settingsPage ? (
              <SettingsNavigation
                updateAvailable={props.updateAvailable ?? false}
                agentClisAttention={props.agentClisAttention ?? false}
                remoteControlActive={props.remoteControlActive ?? false}
                localTelemetryEnabled={props.localTelemetryEnabled ?? false}
                localTelemetryAnalyzingCount={props.localTelemetryAnalyzingCount ?? 0}
                settingsPage={props.settingsPage}
                onBackToApp={wrapMobileNav(props.onBackToApp)}
                onOpenSettings={wrapMobileNav(props.onOpenSettings)}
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
                onOpenSearch={activeProject ? wrapMobileNav(() => setSearchOpen(true)) : undefined}
                onAddProject={props.onAddProject}
                onArchiveProject={props.onArchiveProject}
                onRenameProject={props.onRenameProject}
                onOpenSettings={wrapMobileNav(props.onOpenSettings)}
                onOpenProjectDefaults={wrapMobileNav(props.onOpenProjectDefaults)}
                onPinNotice={props.onNotice}
                onCopyNotice={props.onNotice}
                onStartSession={wrapMobileNav(props.onStartSession)}
                onSelectSession={wrapMobileNav(props.onSelectSession)}
                onArchiveSession={props.onArchiveSession}
                onDeleteSession={props.onDeleteSession}
                remoteControl={props.remoteControl}
                onSelectRemoteSession={wrapMobileNav(props.onSelectRemoteSession)}
                onStartRemoteSession={wrapMobileNav(props.onStartRemoteSession)}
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
                            if (isInspectorOpen && effectiveActiveTab === 'settings')
                              closeInspector()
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
                      else if (showCurrentPlanHandlerRef.current)
                        showCurrentPlanHandlerRef.current()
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
                    primaryScript={
                      scriptsScopedProjectId ? projectScripts.primaryScript : undefined
                    }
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
              <ProjectTitlebarHeader
                projectName={activeProject.name}
                showTerminal={Boolean(activeTerminalProjectId)}
                terminalOpen={activeTerminalOpen}
                terminalCount={activeTerminalList.length}
                terminalButtonRef={terminalButtonRef}
                onToggleTerminal={handleToggleActiveProjectTerminal}
              />
            ) : undefined
          }
          mobileSettingsHeader={
            props.settingsPage ? (
              <MobileSettingsHeader
                settingsPage={props.settingsPage}
                localTelemetryEnabled={props.localTelemetryEnabled ?? false}
                onBackToApp={props.onBackToApp}
                onOpenSettings={props.onOpenSettings}
              />
            ) : undefined
          }
          workspaceNotice={
            <>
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
                    <Suspense fallback={LAZY_INSPECTOR_FALLBACK}>
                      <LinkedWorktreeDetailPanel
                        key={activeLinkedAction.id}
                        action={activeLinkedAction}
                        recoveryGeneration={props.recoveryGeneration ?? 0}
                        remoteConnected={remoteConnected}
                        onRemoteConnectionBlocked={props.onRemoteConnectionBlocked}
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
                    </Suspense>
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
                localScopedProjectId
                  ? (projectId) => setManageScriptsProjectId(projectId)
                  : undefined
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
          <Suspense fallback={LAZY_MODAL_FALLBACK}>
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
          </Suspense>
        ) : null}
        {activeWorktreeSession && worktreeDelivery.modalMode ? (
          <WorktreeDeliveryModal
            key={`${props.remoteControl?.activeHostKey ?? 'local'}:${activeWorktreeSession.id}:${worktreeDelivery.modalMode}`}
            sessionId={activeWorktreeSession.id}
            mode={worktreeDelivery.modalMode}
            status={worktreeDelivery.status}
            loading={worktreeDelivery.loading}
            inspectError={worktreeDelivery.error}
            actionsVerified={worktreeDelivery.actionsVerified}
            remoteConnected={remoteConnected}
            suspended={props.nativePresentationSuspended}
            onRemoteConnectionBlocked={props.onRemoteConnectionBlocked}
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
        {searchOpen && !props.nativePresentationSuspended && !props.settingsPage ? (
          <WorkspaceSearchModal
            key={props.remoteControl?.activeHostKey ?? 'local'}
            open
            projectId={activeProject?.id}
            activeSessionId={selectedSession?.id}
            sessions={visibleSessions}
            onClose={() => setSearchOpen(false)}
            onSelectHit={handleSelectSearchHit}
          />
        ) : null}
        {manageScriptsOpen && activeProject ? (
          <ProjectScriptsModal
            key={activeProject.id}
            open
            suspended={props.nativePresentationSuspended}
            controller={projectScripts}
            onClose={() => setManageScriptsProjectId(undefined)}
          />
        ) : null}
      </div>
    </WorkspaceHostKeyProvider>
  )
})
