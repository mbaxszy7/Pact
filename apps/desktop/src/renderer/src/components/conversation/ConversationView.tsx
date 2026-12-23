import { BookOpen, Info } from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type {
  AnchoredComment,
  CollaborationSession,
  RuntimeAgentId,
  SessionCatalogChange,
  SessionCreateWorktreeInput,
  SessionLeadModelSaveInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SideChatSyncMainReceipt,
  SkillSelection,
  TerminalSummary,
  UserInformationDeclaration,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import {
  collaborationActor,
  isRuntimeAgentEnabled,
  LEAD_ROLE_ID,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
} from '@pact/contracts'

import type { ComposerEditorHandle } from './ComposerEditor'
import type { ArchiveRestoreAction } from './ComposerIsland'
import type { ConversationViewProjection } from './conversation-window'
import type { DraftImage } from './image-client'
import type { ProjectFileTarget } from './MessageMarkdown'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type {
  ComposerTerminalAttachmentDraft,
  ConversationComposerMention,
  ConversationFlow,
  ConversationHistoryControls,
  DecisionReplyContext,
} from './useConversation'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { CollaborationActionBar, PlanRecoveryTakeoverCard } from './CollaborationActionBar'
import {
  composerHasContent,
  resolveComposerRoute,
  type ComposerDocument,
} from './composer-document'
import { CommentDraftChips, CommentEditorCard, ComposerIsland } from './ComposerIsland'
import {
  agentName,
  buildLastAssistantMessageIdByRun,
  buildMentionOptions,
  buildTurnFooterPlacements,
  canAnswerIncompleteDecisionRun,
  CONVERSATION_WIDTH,
  EMPTY_COMMENTS,
  EMPTY_IMAGES,
  EMPTY_SKILLS,
  findLatestForkableMessageId,
  ignoreSkillChanges,
  isDelegatedSpecialistMessage,
  resolveActiveConversationRun,
  resolveSessionRoleLabel,
  transcriptRowSpacing,
  type MentionQuery,
} from './conversation-view-helpers'
import {
  activitySegmentKey,
  conversationWindowStartOrder,
  nativeInputRequests,
} from './conversation-window'
import {
  ConversationOverlays,
  ConversationPlanPanelPortal,
  ConversationTranscriptEmptyState,
} from './ConversationOverlays'
import { ConversationPendingDock, useUnifiedPendingDock } from './ConversationPendingDock'
import { ConversationTurnTimeline } from './ConversationTurnTimeline'
import { EditorialMessageItem } from './EditorialMessageItem'
import { LeadHandoffBar } from './LeadHandoffBar'
import { useLoopBreakerControl } from './LoopBreakerBar'
import { ActiveReviewDock } from './ReviewFindingsCard'
import { RichPreviewProvider, type RichPreviewPayload } from './rich-media/WorkspaceImageEmbed'
import { NativeForkRecovery, type SessionForkOpening } from './SessionFork'
import { useSessionUsage } from './SessionUsageControl'
import {
  useSpecialistInspectorRegistration,
  type SpecialistInteractionHandlers,
  type SpecialistSelectionOptions,
} from './SpecialistDetailPanel'
import { filterProjectTerminalsForMention } from './TerminalAttachments'
import { hasDecisionAnswers, sameDecision } from './useConversation'
import { useConversationCommentComposer } from './useConversationCommentComposer'
import { useConversationComposerController } from './useConversationComposerController'
import {
  useConversationPlanPreview,
  type ConversationMessageNavigation,
} from './useConversationPlanPreview'
import { useConversationReviewRepair } from './useConversationReviewRepair'
import { useConversationTranscriptVirtualizer } from './useConversationTranscriptVirtualizer'
import {
  useConversationWorkspaceChanges,
  type RenderWorkspaceChangesFn,
} from './useConversationWorkspaceChanges'
import { useSkillComposer } from './useSkillComposer'
import {
  recordWorkspaceRecentFile,
  useWorkspaceFileMentionSearch,
} from './useWorkspaceFileMentionSearch'

const EMPTY_TERMINAL_DRAFTS: readonly ComposerTerminalAttachmentDraft[] = []
const EMPTY_PROJECT_TERMINALS: readonly TerminalSummary[] = []
const REMOTE_INVALID_RESPONSE_PATTERN = /^Remote host returned an invalid response for /i

function isRemoteSchemaMismatchError(
  readError: string | undefined,
  isRemoteHost: boolean,
): boolean {
  return Boolean(isRemoteHost && readError && REMOTE_INVALID_RESPONSE_PATTERN.test(readError))
}

export interface ConversationViewProps {
  archiveRestore?: ArchiveRestoreAction | undefined
  planPanelHost?: HTMLElement | null | undefined
  planPanelOpen?: boolean | undefined
  planPanelExpanded?: boolean | undefined
  onPlanPanelExpandedChange?: ((expanded: boolean) => void) | undefined
  planAvailable?: boolean | undefined
  planRestoreFocusRef?: React.RefObject<HTMLButtonElement | null> | undefined
  showPlanHeaderButton?: boolean | undefined
  onRegisterShowCurrentPlan?: ((fn: (() => void) | undefined) => void) | undefined
  onRegisterCanAttachTerminal?: ((fn: (() => boolean) | undefined) => void) | undefined
  onRegisterSpecialistInteractions?:
    | ((handlers: SpecialistInteractionHandlers | undefined) => void)
    | undefined
  sharedRenderWorkspaceChanges?: RenderWorkspaceChangesFn | undefined
  onPlanAvailable?: ((sessionId: string, taskId?: string) => void) | undefined
  onOpenPlan?: (() => void) | undefined
  onClosePlan?: (() => void) | undefined
  onForkSessionCreated?:
    | ((change: SessionCatalogChange, enter: boolean, opening?: SessionForkOpening) => void)
    | undefined
  onForkSessionStarted?: (() => SessionForkOpening) | undefined
  nativePresentationSuspended?: boolean | undefined
  platform?: string | undefined
  sessionSettingsSaving?: boolean | undefined
  onSaveSessionPermission?: ((input: SessionPermissionSaveInput) => Promise<boolean>) | undefined
  onSaveSessionSpeed?: ((input: SessionSpeedSaveInput) => Promise<boolean>) | undefined
  onSaveSessionLeadModel?: ((input: SessionLeadModelSaveInput) => Promise<boolean>) | undefined
  onOpenSessionSettings?: (() => void) | undefined
  visible: boolean
  session: CollaborationSession
  snapshot?: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  composer: string
  choosingImages?: boolean | undefined
  composerImages?: readonly DraftImage[] | undefined
  onAddComposerImages?: ConversationFlow['addComposerImages'] | undefined
  onChooseComposerImages?: ConversationFlow['chooseComposerImages'] | undefined
  onRemoveComposerImage?: ConversationFlow['removeComposerImage'] | undefined
  composerTerminals?: readonly ComposerTerminalAttachmentDraft[] | undefined
  onAddComposerTerminalAttachment?: ConversationFlow['addComposerTerminalAttachment'] | undefined
  onUpdateComposerTerminalAttachment?:
    | ConversationFlow['updateComposerTerminalAttachment']
    | undefined
  onRemoveComposerTerminalAttachment?:
    | ConversationFlow['removeComposerTerminalAttachment']
    | undefined
  projectTerminals?: readonly TerminalSummary[] | undefined
  onFocusTerminal?: ((terminalId: string) => void) | undefined
  onComposerChange: (value: string) => void
  onComposerDocumentChange?: ((value: ComposerDocument) => boolean | void) | undefined
  onOpenSkillDocument?: ((skill: SkillSelection) => void) | undefined
  composerSkills?: SkillSelection[] | undefined
  onComposerSkillsChange?: ((value: SkillSelection[]) => void) | undefined
  composerMention?: ConversationComposerMention | undefined
  composerRoute?: ComposerDocument['route']
  composerReturnedInputOperationId?: string | undefined
  composerUserInformation?: UserInformationDeclaration | undefined
  composerRevision?: number | undefined
  onClearSubmittedDraft?: ((expectedRevision: number) => void) | undefined
  handoffArriveKey?: string | number | undefined
  mainTargetAgentId?: RuntimeAgentId | undefined
  onOpenBtwSideChat?: ((draft: ComposerDocument) => Promise<boolean>) | undefined
  onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  onOpenSideChat?: ((sideChatId: string) => void) | undefined
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  resolveSideChatTitle?: ((sideChatId: string, fallbackTitle: string) => string) | undefined
  onSyncToMain?: ConversationFlow['syncToMain'] | undefined
  onViewMainMessage?: ((receipt: SideChatSyncMainReceipt) => void) | undefined
  onComposerMentionChange: (value: ConversationComposerMention | undefined) => void
  loading: boolean
  sending: boolean
  stopping: boolean
  agentActionsEnabled: boolean
  mainSyncEnabled?: boolean | undefined
  sideChatSettingsState?: 'loading' | 'error' | undefined
  error?: string | undefined
  onSend: ConversationFlow['send']
  onSaveCommentDraft: ConversationFlow['saveCommentDraft']
  onRemoveCommentDraft: (commentId: string) => Promise<boolean>
  onStop: ConversationFlow['stop']
  onStopSpecialistRun?: ((runId: string) => Promise<boolean>) | undefined
  selectedSpecialistRunId?: string | undefined
  onSelectSpecialistRun?:
    | ((runId: string, options?: SpecialistSelectionOptions) => void)
    | undefined
  selectedLinkedActionId?: string | undefined
  onInspectLinkedWorktree?:
    | ((action: import('@pact/contracts').SessionControlActionSummary) => void)
    | undefined
  onOpenSetup?: (() => void) | undefined
  onUndoWorkspaceChanges: (changeSetId: string) => Promise<boolean>
  onUndoWorkspaceFile?: ((changeSetId: string, path: string) => Promise<boolean>) | undefined
  onRequestRestoreCheckpoint?:
    | ((checkpointId: string, options?: { fromForkedDivider?: boolean }) => void)
    | undefined
  activeWorkspaceDiff?: { sessionId: string; changeSetId: string; path: string } | undefined
  activeWorkspaceFilePath?: string | undefined
  onRespondNativeInput: (input: import('@pact/contracts').NativeInputRespond) => Promise<boolean>
  nativeInputDrafts: ConversationFlow['nativeInputDrafts']
  onNativeInputDraftChange: ConversationFlow['setNativeInputDraft']
  onRespondNativePermission: (
    operationId: string,
    permissionId: string,
    decision: import('@pact/contracts').NativePermissionDecision,
  ) => Promise<boolean>
  onRespondRoleDelegation?: ConversationFlow['respondRoleDelegation']
  onOpenWorkspaceChanges: (
    changeSetId: string,
    path: string,
    expectedGeneration?: number,
    revision?: number,
  ) => void
  onPrepareWorkspaceChanges: () => number
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onExpandPreview?: ((payload: RichPreviewPayload) => void) | undefined
  onOpenComment: (comment: AnchoredComment) => void
  onNotice: (message: string) => void
  projectName?: string | undefined
  onBindWorktree?:
    | ((sessionId: string, target: SessionCreateWorktreeInput) => Promise<void>)
    | undefined
  onRecreateWorktree?: ((sessionId: string) => Promise<void>) | undefined
  onArchiveSession?: ((sessionId: string) => void) | undefined
  onJumpToSession?: ((sessionId: string) => void) | undefined
  worktreeDelivery?:
    | {
        status?: import('@pact/contracts').WorktreeDeliveryStatus | undefined
        onRefresh?: (() => Promise<unknown>) | undefined
        onOpenModal: (
          mode: import('../project-file/WorktreeDeliveryBar').WorktreeDeliveryModalMode,
        ) => void
        onArchiveAndClean: () => void
      }
    | undefined
  messageNavigation?: ConversationMessageNavigation | undefined
  remoteHostName?: string | undefined
  remoteConnectionNotice?: React.ReactNode | undefined
  runtimePreparation?: import('@pact/contracts').RuntimePreparation | undefined
  runtimeRecoveryBar?: React.ReactNode | undefined
}

export function ConversationView({
  archiveRestore,
  planPanelHost,
  planPanelOpen,
  planPanelExpanded = false,
  onPlanPanelExpandedChange,
  planAvailable,
  planRestoreFocusRef,
  showPlanHeaderButton = true,
  onRegisterShowCurrentPlan,
  onRegisterCanAttachTerminal,
  onRegisterSpecialistInteractions,
  sharedRenderWorkspaceChanges,
  onPlanAvailable,
  onOpenPlan,
  onClosePlan,
  onForkSessionCreated,
  onForkSessionStarted,
  nativePresentationSuspended = false,
  platform,
  sessionSettingsSaving,
  onSaveSessionPermission,
  onSaveSessionSpeed,
  onSaveSessionLeadModel,
  visible,
  onOpenSessionSettings,
  session,
  snapshot,
  history,
  composer,
  composerImages = EMPTY_IMAGES,
  choosingImages = false,
  onAddComposerImages,
  onChooseComposerImages,
  onRemoveComposerImage,
  composerTerminals = EMPTY_TERMINAL_DRAFTS,
  onAddComposerTerminalAttachment,
  onUpdateComposerTerminalAttachment,
  onRemoveComposerTerminalAttachment,
  projectTerminals = EMPTY_PROJECT_TERMINALS,
  onFocusTerminal,
  onComposerChange,
  onComposerDocumentChange,
  onOpenSkillDocument,
  composerSkills = EMPTY_SKILLS,
  onComposerSkillsChange = ignoreSkillChanges,
  composerMention,
  composerRoute,
  composerReturnedInputOperationId,
  composerUserInformation,
  composerRevision = 0,
  onClearSubmittedDraft,
  handoffArriveKey,
  mainTargetAgentId,
  onOpenBtwSideChat,
  onAskInSideChat,
  onOpenSideChat,
  onOpenSession,
  resolveSideChatTitle,
  onSyncToMain,
  onViewMainMessage,
  onComposerMentionChange,
  loading,
  sending,
  stopping: stopRequested,
  agentActionsEnabled,
  mainSyncEnabled,
  sideChatSettingsState,
  error,
  onSend,
  onSaveCommentDraft,
  onRemoveCommentDraft,
  onStop,
  onStopSpecialistRun,
  selectedSpecialistRunId,
  onSelectSpecialistRun,
  selectedLinkedActionId,
  onInspectLinkedWorktree,
  onOpenSetup,
  onUndoWorkspaceChanges,
  onUndoWorkspaceFile,
  onRequestRestoreCheckpoint,
  activeWorkspaceDiff,
  activeWorkspaceFilePath,
  onRespondNativePermission,
  onRespondNativeInput,
  onRespondRoleDelegation,
  nativeInputDrafts,
  onNativeInputDraftChange,
  onOpenWorkspaceChanges,
  onPrepareWorkspaceChanges,
  onOpenProjectFile,
  onExpandPreview,
  onOpenComment,
  onNotice,
  projectName,
  onBindWorktree,
  onRecreateWorktree,
  onArchiveSession,
  onJumpToSession,
  worktreeDelivery,
  messageNavigation,
  remoteHostName,
  remoteConnectionNotice,
  runtimePreparation,
  runtimeRecoveryBar,
}: ConversationViewProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const isRemoteSchemaMismatch = isRemoteSchemaMismatchError(history.readError, isRemoteHost)
  const [prevSessionId, setPrevSessionId] = useState(session.id)
  const archived = Boolean(archiveRestore) || session.status === 'archived'
  const [forkPoint, setForkPoint] = useState<{
    sourceSessionId: string
    messageId: string
    opening?: SessionForkOpening | undefined
  }>()

  const composerRef = useRef<ComposerEditorHandle>(null)
  const [gallery, setGallery] = useState<{ images: ConversationImage[]; initialId: string }>()
  const openImageGallery = useCallback(
    (images: readonly DraftImage[], image: ConversationImage): void =>
      setGallery({
        images: images.flatMap((entry) => (entry.image ? [entry.image] : [])),
        initialId: image.id,
      }),
    [],
  )
  const openMessageGallery = useCallback(
    (images: ConversationImage[], initialId: string): void => setGallery({ images, initialId }),
    [],
  )
  const [mentionState, setMentionState] = useState<{
    sessionId: string
    query: MentionQuery | undefined
    activeIndex: number
  }>({ sessionId: session.id, query: undefined, activeIndex: 0 })
  const [turnHoverState, setTurnHoverState] = useState<{
    sessionId: string
    turnKey: string
  }>()
  const [turnFocusState, setTurnFocusState] = useState<{
    sessionId: string
    turnKey: string
  }>()
  const turnLeaveTimerRef = useRef<number | undefined>(undefined)
  if (prevSessionId !== session.id) {
    setPrevSessionId(session.id)
    if (forkPoint !== undefined) setForkPoint(undefined)
    if (turnHoverState !== undefined) setTurnHoverState(undefined)
    if (turnFocusState !== undefined) setTurnFocusState(undefined)
    if (
      mentionState.sessionId !== session.id ||
      mentionState.query !== undefined ||
      mentionState.activeIndex !== 0
    ) {
      setMentionState({ sessionId: session.id, query: undefined, activeIndex: 0 })
    }
  }
  const hoveredTurnKey =
    turnHoverState?.sessionId === session.id ? turnHoverState.turnKey : undefined
  const focusedTurnKey =
    turnFocusState?.sessionId === session.id ? turnFocusState.turnKey : undefined
  useEffect(() => {
    return () => {
      if (turnLeaveTimerRef.current !== undefined) {
        window.clearTimeout(turnLeaveTimerRef.current)
        turnLeaveTimerRef.current = undefined
      }
    }
  }, [])
  const handleTurnPointerEnter = useCallback(
    (turnKey: string): void => {
      if (turnLeaveTimerRef.current !== undefined) {
        window.clearTimeout(turnLeaveTimerRef.current)
        turnLeaveTimerRef.current = undefined
      }
      setTurnHoverState({ sessionId: session.id, turnKey })
    },
    [session.id],
  )
  const handleTurnPointerLeave = useCallback(
    (turnKey: string): void => {
      if (turnLeaveTimerRef.current !== undefined) {
        window.clearTimeout(turnLeaveTimerRef.current)
      }
      const leavingSessionId = session.id
      turnLeaveTimerRef.current = window.setTimeout(() => {
        turnLeaveTimerRef.current = undefined
        setTurnHoverState((current) =>
          current?.sessionId === leavingSessionId && current.turnKey === turnKey
            ? undefined
            : current,
        )
      }, 40)
    },
    [session.id],
  )
  const handleTurnFocusCapture = useCallback(
    (turnKey: string, event: React.FocusEvent<HTMLElement>): void => {
      if (event.target instanceof Element) {
        try {
          if (!event.target.matches(':focus-visible')) return
        } catch {
          // Environments without :focus-visible fall back to revealing on focus.
        }
      }
      setTurnFocusState({ sessionId: session.id, turnKey })
    },
    [session.id],
  )
  const handleTurnBlurCapture = useCallback(
    (turnKey: string, event: React.FocusEvent<HTMLElement>): void => {
      const nextTurnKey =
        event.relatedTarget instanceof Element
          ? event.relatedTarget.closest<HTMLElement>('[data-pact-turn-key]')?.dataset.pactTurnKey
          : undefined
      if (nextTurnKey === turnKey) return
      const leavingSessionId = session.id
      setTurnFocusState((current) =>
        current?.sessionId === leavingSessionId && current.turnKey === turnKey
          ? undefined
          : current,
      )
    },
    [session.id],
  )
  const mentionQuery = mentionState.sessionId === session.id ? mentionState.query : undefined
  const activeMentionIndex = mentionState.sessionId === session.id ? mentionState.activeIndex : 0
  const setMentionQuery = useCallback<
    React.Dispatch<React.SetStateAction<MentionQuery | undefined>>
  >(
    (next) => {
      setMentionState((current) => {
        const prevQuery = current.sessionId === session.id ? current.query : undefined
        const resolved = typeof next === 'function' ? next(prevQuery) : next
        const prevIndex = current.sessionId === session.id ? current.activeIndex : 0
        return { sessionId: session.id, query: resolved, activeIndex: prevIndex }
      })
    },
    [session.id],
  )
  const setActiveMentionIndex = useCallback<React.Dispatch<React.SetStateAction<number>>>(
    (next) => {
      setMentionState((current) => {
        const prevQuery = current.sessionId === session.id ? current.query : undefined
        const prevIndex = current.sessionId === session.id ? current.activeIndex : 0
        const resolved = typeof next === 'function' ? next(prevIndex) : next
        return { sessionId: session.id, query: prevQuery, activeIndex: resolved }
      })
    },
    [session.id],
  )
  // Completed Markdown can skip Composer/stream renders; its stable event
  // handlers read the latest projection only when the user acts.
  const messageInteractionRef = useRef({
    snapshot,
    messageMeta: history.window?.messageMeta,
    onNotice,
    onOpenProjectFile,
  })

  const runsById = useMemo(
    () => new Map((snapshot?.runs ?? []).map((run) => [run.id, run])),
    [snapshot?.runs],
  )
  const activitiesBySegment = useMemo(() => {
    const grouped = new Map<string, ConversationViewProjection['activities']>()
    for (const activity of snapshot?.activities ?? []) {
      const key = activitySegmentKey(activity.runId, activity.segmentOrdinal ?? 0)
      const current = grouped.get(key)
      if (current) current.push(activity)
      else grouped.set(key, [activity])
    }
    return grouped
  }, [snapshot?.activities])
  const activityOwnerMessageByRun = useMemo(
    () => buildLastAssistantMessageIdByRun(snapshot?.messages),
    [snapshot?.messages],
  )
  const latestRun = history.window?.latestRun

  const {
    dismissedNavigation,
    dismissCommentNavigation,
    isNavigationApplied,
    markNavigationApplied,
    openRecordedPlan,
    currentPlan,
    currentPlanLoadedForSession,
    planningTask,
    unfinishedTask,
    inputGateState,
    planRecovery,
    decisionSource,
    decisionKey,
    decisionTakeover,
    planSourcePreview,
    planSourceKey,
    handlePanelPlanReady,
    handlePlanRevealApplied,
    handleClosePlanPanel,
    refreshTaskPlan,
    latestPlanVersion,
    showCurrentPlan,
  } = useConversationPlanPreview({
    sessionId: session.id,
    visible,
    planPanelOpen,
    latestRun,
    settingsRevision: session.settingsRevision,
    collaborationRevision: snapshot?.collaborationRevision,
    queueRevision: snapshot?.queue?.revision,
    messageNavigation,
    onPlanAvailable,
    onOpenPlan,
    onClosePlan,
    onRegisterShowCurrentPlan,
  })

  const [answeredDecisionKey, setAnsweredDecisionKey] = useState<string>()
  const nativeRequests = nativeInputRequests(snapshot)
  const nativeQuestions = nativeRequests.filter(
    ({ request }) => request.kind && request.kind !== 'approval',
  )
  const inputTakeover = decisionTakeover || nativeQuestions.length > 0

  const showDecisionNotice = Boolean(
    decisionSource &&
    !planRecovery &&
    decisionKey !== answeredDecisionKey &&
    (inputGateState === 'needs_reply' || inputGateState === 'incomplete'),
  )
  const decisionMessageId =
    decisionSource?.messageId ??
    (decisionSource ? runsById.get(decisionSource.runId)?.responseMessageId : undefined)
  const decisionReply: DecisionReplyContext | undefined =
    showDecisionNotice && decisionSource && unfinishedTask
      ? {
          reference: {
            taskId: unfinishedTask.id,
            runId: decisionSource.runId,
            decisionInputSequence: decisionSource.inputSequence,
            expectedInputSequence: unfinishedTask.inputSequence,
          },
          questions: decisionSource.questions ?? [],
        }
      : undefined
  const decisionAnswersReady = Boolean(
    decisionReply &&
    sameDecision(history.decisionDraft?.reference, decisionReply.reference) &&
    hasDecisionAnswers(history.decisionDraft),
  )
  const activeRun = resolveActiveConversationRun(snapshot, latestRun)

  const sessionIssues = snapshot?.sessionIssues
  const warmError = Boolean(history.warmUnverified && history.readError)
  const inputGate = archived || warmError ? 'read_only' : (sessionIssues?.inputGate ?? 'read_only')
  const recoveryLocked = inputGate === 'read_only'
  const pendingRoutedMessage = snapshot?.messages.find(
    (message) => message.role === 'user' && message.pendingAgentId,
  )
  const pendingRoutedAgentId = pendingRoutedMessage?.pendingAgentId
  const respondingAgentId =
    (snapshot?.nativeContexts ?? []).find(
      (context) =>
        (context.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
        (context.continuationState === 'responding' ||
          context.continuationState === 'waiting_user'),
    )?.agentId ??
    activeRun?.agentId ??
    sessionIssues?.stoppingAgentId ??
    (!recoveryLocked ? pendingRoutedAgentId : undefined)
  // An accepted edit may be waiting for a slot without an active specialist Run.
  const queuedEdit = snapshot?.delegations?.find(
    (item) =>
      item.capability === 'write' &&
      item.status === 'approved' &&
      !item.specialistRunId &&
      !item.fanoutBatchId &&
      !item.waitingForWriteLease,
  )
  const foregroundBusy = Boolean(respondingAgentId || queuedEdit)
  const stopping = Boolean(sessionIssues?.stoppingAgentId) || (stopRequested && foregroundBusy)
  const backgroundIssues = sessionIssues?.agents ?? []
  const backgroundWorking = backgroundIssues.some((issue) => issue.phase === 'background_working')
  const backgroundStopping = backgroundIssues.some((issue) => issue.phase === 'background_stopping')
  const backgroundCheckNeeded = backgroundIssues.some(
    (issue) => issue.phase === 'background_check' || issue.phase === 'background_checking',
  )
  const backgroundStopIssue = backgroundIssues.find((issue) => issue.backgroundStop)
  const responseInProgress = foregroundBusy || stopping
  const showStop = stopping || (!recoveryLocked && foregroundBusy)
  const respondingRoleLabel = activeRun
    ? resolveSessionRoleLabel(session.settings, activeRun, { t })
    : queuedEdit
      ? queuedEdit.targetRoleDisplayName
      : respondingAgentId
        ? resolveSessionRoleLabel(session.settings, { agentId: respondingAgentId }, { t })
        : undefined
  const stopLabel = stopping
    ? t('conversation.stop.stopping')
    : respondingRoleLabel
      ? t('conversation.stop.role', { role: respondingRoleLabel })
      : t('conversation.stop.background')
  const requestStop = (): Promise<boolean> => onStop()
  const requestStopBackground = (
    target: import('@pact/contracts').BackgroundStopTarget,
    dispatchQueuedInput?: import('@pact/contracts').ConversationStopInput['dispatchQueuedInput'],
  ): Promise<boolean> => onStop(target, dispatchQueuedInput)
  const continuationBlocked =
    inputGate !== 'open' ||
    backgroundWorking ||
    backgroundStopping ||
    backgroundCheckNeeded ||
    stopping
  const activeRunHasMessage = Boolean(
    activeRun &&
    snapshot?.messages.some((message) => {
      if (message.role !== 'assistant') return false
      if (!(message.content.trim() || history.window?.messageMeta[message.id]?.oversized))
        return false
      if (activeRun.steerSummary) {
        return (
          message.runId === activeRun.id &&
          message.replyToMessageId === activeRun.steerSummary.lastInputMessageId
        )
      }
      return (
        message.runId === activeRun.id ||
        (!message.segmentFrozen &&
          !activeRun.delegationId &&
          !message.delegationId &&
          message.state !== 'complete' &&
          message.replyToMessageId === activeRun.userMessageId &&
          message.agentId === activeRun.agentId &&
          (message.roleId ?? LEAD_ROLE_ID) === (activeRun.roleId ?? LEAD_ROLE_ID) &&
          history.window?.sourceMessageId !== message.id)
      )
    }),
  )

  const isSideChat = Boolean(session.parentSessionId)
  const effectiveMainSyncEnabled = !archived && (mainSyncEnabled ?? agentActionsEnabled)
  const anyComposerActionEnabled =
    agentActionsEnabled || (isSideChat && effectiveMainSyncEnabled && Boolean(onSyncToMain))
  const composerDisabled =
    !anyComposerActionEnabled || recoveryLocked || Boolean(history.restoringInput)
  const composerContentReady = useMemo(() => composerHasContent(composer), [composer])
  const composerPrefix = parseComposerCommandPrefix(composer, composerSkills)
  const isBtwReady = !isSideChat && Boolean(composerPrefix.btw && !composerPrefix.error)
  const activePair = useMemo<readonly [RuntimeAgentId, RuntimeAgentId]>(() => {
    const advisorAgentId =
      resolveAdvisorRole(session.settings.roles)?.agentId ?? session.settings.lead.agentId
    return [session.settings.lead.agentId, advisorAgentId]
  }, [session.settings])
  const resolvedComposerRoute = resolveComposerRoute(
    {
      text: composer,
      skills: composerSkills,
      mention: composerMention,
      route: composerRoute,
      returnedInputOperationId: composerReturnedInputOperationId,
    },
    activePair[0],
    {
      allowMainRoute: isSideChat,
      secondaryAgentId: activePair[1],
      roles: session.settings.roles,
    },
  ).route
  const isMainRoute = isSideChat && resolvedComposerRoute.type === 'main'
  const skillComposerDisabled =
    composerDisabled || inputTakeover || (!agentActionsEnabled && !isMainRoute)
  const skillComposer = useSkillComposer({
    session,
    text: composer,
    selections: composerSkills,
    route: composerRoute,
    mention: composerMention,
    returnedInputOperationId: composerReturnedInputOperationId,
    mainTargetAgentId,
    disabled: skillComposerDisabled,
  })
  const activeSkillId = skillComposer.query
    ? skillComposer.options[skillComposer.active]?.id
    : undefined
  const skillMenuOpen = Boolean(skillComposer.query) && visible && !skillComposerDisabled
  const returnedInput = history.window?.view.rebuildInputRecovery
  const queue = snapshot?.queue
  const queueEnabled = queue?.enabled ?? true
  const queuedInput = queue?.input
  const canSteerQueuedInput = Boolean(
    queuedInput &&
    queuedInput.recipient !== 'all' &&
    queuedInput.recipient === activeRun?.agentId &&
    (activeRun?.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    activeRun.status === 'running' &&
    activeRun.dispatchPhase === 'accepted' &&
    !activeRun.collaboration &&
    !queuedInput.workflowCommand,
  )
  const steerUnavailableReason = queuedInput?.workflowCommand
    ? t('conversation.steer.workflow_wait')
    : activeRun && (activeRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
      ? t('conversation.steer.lead_only')
      : t('conversation.steer.current_only')
  const sharedComposerBlocked =
    recoveryLocked ||
    Boolean(history.restoringInput) ||
    choosingImages ||
    composerImages.some((image) => image.status !== 'ready') ||
    Boolean(skillComposer.warning) ||
    skillComposer.checking ||
    sending ||
    history.draftsLoading
  const mainSyncComposerBlocked = !effectiveMainSyncEnabled || sharedComposerBlocked
  const commonComposerBlocked = !agentActionsEnabled || sharedComposerBlocked
  const sendGateBlocked =
    inputGate === 'send_blocked' && (!activeRun?.collaboration || backgroundCheckNeeded)
  const disabled = commonComposerBlocked || stopping || sendGateBlocked
  const resendFreshBlocked =
    !agentActionsEnabled ||
    recoveryLocked ||
    stopping ||
    Boolean(activeRun) ||
    Boolean(history.restoringInput) ||
    sendGateBlocked
  const previousDecisionRun = unfinishedTask ? runsById.get(unfinishedTask.runId) : undefined
  const incompleteCanAnswer = canAnswerIncompleteDecisionRun(inputGateState, previousDecisionRun)
  const questionDisabled =
    !agentActionsEnabled ||
    composerDisabled ||
    sending ||
    stopping ||
    Boolean(activeRun) ||
    inputGate !== 'open' ||
    Boolean(history.restoringInput) ||
    !incompleteCanAnswer
  const draftComments = snapshot?.draftComments ?? EMPTY_COMMENTS
  const hasDraft =
    composerContentReady ||
    draftComments.length > 0 ||
    Boolean(history.draftPage?.hasMore || history.draftPage?.hasEarlier) ||
    composerImages.length > 0 ||
    composerTerminals.length > 0
  const workingIssues = backgroundIssues.filter((issue) => issue.phase === 'background_working')
  const stoppingBgIssues = backgroundIssues.filter((issue) => issue.phase === 'background_stopping')
  const waitingBackgroundIssue = (() => {
    if (
      queuedInput?.state !== 'queued' ||
      queuedInput.waitingForWriteLease ||
      (!queuedInput.waitingForBackground && workingIssues.length === 0)
    ) {
      return undefined
    }
    if (queuedInput.dispatchAfterStopTarget) {
      return workingIssues.find(
        (issue) =>
          issue.backgroundStop?.runId === queuedInput.dispatchAfterStopTarget?.runId &&
          issue.backgroundStop?.executorId === queuedInput.dispatchAfterStopTarget?.executorId &&
          issue.backgroundStop?.bindingGeneration ===
            queuedInput.dispatchAfterStopTarget?.bindingGeneration,
      )
    }
    if (queuedInput.anchorRunId) {
      const anchorIssue = backgroundIssues.find((issue) => issue.runId === queuedInput.anchorRunId)
      if (anchorIssue) {
        return anchorIssue.phase === 'background_working' ? anchorIssue : undefined
      }
      return workingIssues.length === 1
        ? workingIssues[0]
        : workingIssues.find((issue) => Boolean(issue.backgroundStop))
    }
    return workingIssues.length === 1
      ? workingIssues[0]
      : workingIssues.find(
          (issue) =>
            issue.agentId === queuedInput.recipient &&
            (issue.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID,
        )
  })()
  const stoppingBackgroundRunId =
    stoppingBgIssues[0]?.runId ??
    (stopRequested && !respondingAgentId ? backgroundStopIssue?.runId : undefined)
  const stoppingBackgroundInQueue = Boolean(
    queuedInput &&
    queuedInput.state !== 'unknown' &&
    queuedInput.state !== 'dispatching' &&
    stoppingBgIssues.length > 0,
  )
  const {
    commentEditor,
    setCommentEditor,
    savingComment,
    commentTextareaRef,
    handleCreateMessageComment,
    handleCreatePlanComment,
    saveComment,
    editDraftComment,
  } = useConversationCommentComposer({
    sessionId: session.id,
    visible,
    planPanelExpanded,
    recoveryLocked,
    disabled,
    messageInteractionRef,
    onSaveCommentDraft,
  })
  const feedbackDraft = Boolean(
    unfinishedTask &&
    (composerContentReady ||
      draftComments.length ||
      history.draftPage?.hasMore ||
      history.draftPage?.hasEarlier ||
      composerImages.length ||
      composerTerminals.length ||
      commentEditor?.body.trim()),
  )

  const defaultRecipient =
    unfinishedTask && !composerPrefix.pact
      ? collaborationActor(unfinishedTask, 'reply')
      : session.settings.lead.agentId
  const primaryName = agentName(activePair[0])
  const disabledAgentSet = useMemo(
    () =>
      new Set<RuntimeAgentId>(
        runtimePreparation?.agents
          .filter((agent) => !isRuntimeAgentEnabled(agent))
          .map((agent) => agent.agentId) ?? [],
      ),
    [runtimePreparation],
  )
  const availableMentionOptions = useMemo(
    () => buildMentionOptions(session.settings.roles, isSideChat, t),
    [session.settings.roles, isSideChat, t],
  )
  const filteredMentionOptions = availableMentionOptions.filter((option) => {
    const allowed = option.token === '@Main' ? effectiveMainSyncEnabled : agentActionsEnabled
    if (!allowed) return false
    if (option.token === '@Main' && mainTargetAgentId && disabledAgentSet.has(mainTargetAgentId)) {
      return false
    }
    if (option.agentId && disabledAgentSet.has(option.agentId)) return false
    const queryText = (mentionQuery?.query ?? '').toLowerCase()
    if (!queryText) return mentionQuery?.atLineStart || !composerMention
    return (
      option.token.slice(1).toLowerCase().startsWith(queryText) ||
      option.label.toLowerCase().includes(queryText)
    )
  })
  const filteredTerminalMentions = useMemo(
    () =>
      isSideChat || !agentActionsEnabled
        ? []
        : filterProjectTerminalsForMention(projectTerminals, mentionQuery?.query ?? '', t),
    [agentActionsEnabled, isSideChat, mentionQuery?.query, projectTerminals, t],
  )
  const fileMentionSearch = useWorkspaceFileMentionSearch({
    open: Boolean(mentionQuery && visible && !composerDisabled && !inputTakeover),
    projectId: session.projectId,
    sessionId: session.id,
    query: mentionQuery?.query ?? '',
  })
  const totalMentionItems =
    filteredMentionOptions.length + filteredTerminalMentions.length + fileMentionSearch.hits.length
  const clampedMentionIndex =
    totalMentionItems > 0 ? Math.min(activeMentionIndex, totalMentionItems - 1) : 0
  const mentionListOpen = Boolean(
    mentionQuery &&
    visible &&
    !composerDisabled &&
    !inputTakeover &&
    (totalMentionItems > 0 ||
      fileMentionSearch.loading ||
      (fileMentionSearch.settled && Boolean(mentionQuery.query))),
  )
  const mentionListId = `message-recipients-${session.id}`
  const activeMentionId = mentionListOpen
    ? clampedMentionIndex < filteredMentionOptions.length
      ? `${mentionListId}-${filteredMentionOptions[clampedMentionIndex]?.token.slice(1) ?? 'none'}`
      : clampedMentionIndex < filteredMentionOptions.length + filteredTerminalMentions.length
        ? `${mentionListId}-terminal-${clampedMentionIndex - filteredMentionOptions.length}`
        : `${mentionListId}-file-${clampedMentionIndex - filteredMentionOptions.length - filteredTerminalMentions.length}`
    : undefined

  useLayoutEffect(() => {
    messageInteractionRef.current = {
      snapshot,
      messageMeta: history.window?.messageMeta,
      onNotice,
      onOpenProjectFile,
    }
  }, [snapshot, history.window?.messageMeta, onNotice, onOpenProjectFile])

  const openProjectFile = useCallback(
    (target: ProjectFileTarget): void => {
      if (archived) return
      recordWorkspaceRecentFile(session.id, target.path)
      messageInteractionRef.current.onOpenProjectFile(target)
    },
    [archived, session.id],
  )

  const { renderWorkspaceChanges: internalRenderWorkspaceChanges } =
    useConversationWorkspaceChanges({
      enabled: !archived && !sharedRenderWorkspaceChanges,
      sessionId: session.id,
      isSideChat,
      visible,
      snapshot,
      latestChangesRun: latestRun,
      hasNewerHistory: Boolean(history.window?.hasNewer),
      activeRun,
      activeWorkspaceDiff,
      activeWorkspaceFilePath,
      onUndoWorkspaceChanges,
      onUndoWorkspaceFile,
      onRequestRestoreCheckpoint,
      onPrepareWorkspaceChanges,
      onOpenWorkspaceChanges,
      onNotice,
    })
  const workspaceRecoveryRequired = Boolean(
    !isSideChat &&
    onRequestRestoreCheckpoint &&
    snapshot?.runs.some((run) => run.workspaceChanges?.state === 'recovery_required'),
  )
  const [recoveringSessionId, setRecoveringSessionId] = useState<string | undefined>()
  const recoveringWorkspace = recoveringSessionId === session.id
  const recoveryMountedRef = useRef(true)
  const recoverySessionIdRef = useRef(session.id)
  useLayoutEffect(() => {
    recoverySessionIdRef.current = session.id
  }, [session.id])
  useEffect(() => {
    recoveryMountedRef.current = true
    return () => {
      recoveryMountedRef.current = false
    }
  }, [])
  const handleRecoverWorkspace = useCallback((): void => {
    if (
      !onRequestRestoreCheckpoint ||
      recoveringWorkspace ||
      typeof window.pact?.listSessionCheckpoints !== 'function'
    ) {
      return
    }
    const requestedSessionId = session.id
    setRecoveringSessionId(requestedSessionId)
    const lookupRecovery = async (): Promise<void> => {
      try {
        const MAX_CHECKPOINT_PAGES = 32
        let afterSequence: number | undefined
        let latestProtective: { id: string; sequence: number } | undefined
        let latestFallback: { id: string; sequence: number } | undefined

        for (let pageIndex = 0; pageIndex < MAX_CHECKPOINT_PAGES; pageIndex += 1) {
          // oxlint-disable-next-line no-await-in-loop -- Cursor pagination follows ascending sequence pages to reach the newest checkpoint.
          const result = await window.pact.listSessionCheckpoints?.({
            sessionId: requestedSessionId,
            ...(afterSequence !== undefined ? { afterSequence } : {}),
          })
          if (!recoveryMountedRef.current || recoverySessionIdRef.current !== requestedSessionId) {
            return
          }
          if (!result) return
          if (!result.ok) {
            onNotice(result.error.message)
            return
          }
          for (const item of result.value.checkpoints) {
            if (!latestFallback || item.sequence > latestFallback.sequence) {
              latestFallback = { id: item.id, sequence: item.sequence }
            }
            if (
              item.kind === 'protective_restore' &&
              (!latestProtective || item.sequence > latestProtective.sequence)
            ) {
              latestProtective = { id: item.id, sequence: item.sequence }
            }
          }
          const nextSequence = result.value.nextSequence
          if (
            nextSequence === null ||
            nextSequence === undefined ||
            (afterSequence !== undefined && nextSequence <= afterSequence)
          ) {
            break
          }
          afterSequence = nextSequence
        }

        const target = latestProtective ?? latestFallback
        if (!target) {
          onNotice(t('conversation.recovery.none_found'))
          return
        }
        onRequestRestoreCheckpoint(target.id)
      } catch {
        if (recoveryMountedRef.current && recoverySessionIdRef.current === requestedSessionId) {
          onNotice(t('conversation.recovery.lookup_failed'))
        }
      } finally {
        if (recoveryMountedRef.current) {
          setRecoveringSessionId((current) =>
            current === requestedSessionId ? undefined : current,
          )
        }
      }
    }
    void lookupRecovery()
  }, [onNotice, onRequestRestoreCheckpoint, recoveringWorkspace, session.id, t])

  const workflowRestartPaused = Boolean(
    unfinishedTask &&
    !unfinishedTask.ending &&
    unfinishedTask.status !== 'complete' &&
    unfinishedTask.automation === 'paused' &&
    unfinishedTask.pauseReason === 'restart',
  )

  const {
    transcriptRef,
    transcriptContentRef,
    messageListRef,
    queueDockRef,
    listOffset,
    rows,
    transcriptHandoff,
    virtualizer,
    virtualRows,
    measureRow,
    hasOlderHistory,
    hasNewerHistory,
    copyFeedback,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    registerMessageElement,
    copyMessage,
    loadLatest,
    handlePlanReady,
    beginDetailRead,
    viewSavedResponse,
    timelineBindings,
    handleInputHeightDelta,
    resetScrollForSubmit,
    handleTranscriptFocusCapture,
    handleTranscriptBlurCapture,
    handleTranscriptPointerDown,
    handleTranscriptWheel,
    handleTranscriptKeyDown,
    handleTranscriptScroll,
    handleRetryHistoryPage,
  } = useConversationTranscriptVirtualizer({
    visible,
    loading,
    isSideChat,
    workflowRestartPaused,
    snapshot,
    history,
    activeRun,
    activeRunHasMessage,
    runsById,
    activityOwnerMessageByRun,
    queuedInputId: queuedInput?.id,
    messageNavigation,
    dismissedNavigation,
    dismissCommentNavigation,
    isNavigationApplied,
    markNavigationApplied,
  })
  const turnFooterPlacements = useMemo(
    () => buildTurnFooterPlacements(rows, runsById),
    [rows, runsById],
  )

  const reviewRepair = useConversationReviewRepair({
    session,
    snapshot,
    history,
    latestRun,
    currentPlan,
    isSideChat,
    planPanelExpanded,
    responseInProgress,
    inputTakeover,
    disabled,
    draftComments,
    composerRevision,
    defaultRecipient,
    secondaryAgentId: activePair[1],
    hasImages: composerImages.length > 0 || composerTerminals.length > 0,
    hasReturnedOrSavedInput: Boolean(
      composerReturnedInputOperationId ||
      returnedInput?.state === 'installed' ||
      composerUserInformation,
    ),
    hasUnsavedCommentEditor: Boolean(commentEditor?.body.trim()),
    getComposerDocument: () =>
      composerRef.current?.document() ?? {
        text: composer,
        skills: composerSkills,
        mention: composerMention,
        route: composerRoute,
        returnedInputOperationId: composerReturnedInputOperationId,
      },
    resetScrollForSubmit,
    onClearComposerText: (submittedRevision) => {
      if (onClearSubmittedDraft) onClearSubmittedDraft(submittedRevision)
      else if (onComposerDocumentChange) onComposerDocumentChange({ text: '', skills: [] })
      else onComposerChange('')
    },
    onAfterFixSubmitted: () => {
      skillComposer.close()
      setMentionQuery(undefined)
    },
    onNotice,
    refreshTaskPlan,
  })

  const {
    btwSubmitting,
    lastMainSync,
    setLastMainSync,
    replacement,
    replacementTask,
    replacementBusy,
    replacementFailed,
    editorValue,
    pactCommandHint,
    readOnlyThreadControl,
    activeReadOnlyRoleAgentById,
    selectedResumeRunId,
    startFollowUpOnRun,
    resendFreshDisabled,
    resendInFreshThread,
    startIndependentCheck,
    dismissMentionMenu,
    acceptComposerDocument,
    cursorChanged,
    updateComposer,
    chooseSkill,
    chooseMention,
    chooseTerminalMention,
    chooseFileMention,
    triggerMentionButton,
    submitAnswers,
    submit,
    cancelReplacement,
    confirmReplacement,
    returnQueueMessageToComposer,
  } = useConversationComposerController({
    session,
    snapshot,
    history,
    isSideChat,
    activePair,
    defaultRecipient,
    disabledAgentSet,
    mainTargetAgentId,
    unfinishedTask,
    composer,
    composerSkills,
    composerMention,
    composerRoute,
    composerReturnedInputOperationId,
    composerUserInformation,
    composerRevision,
    composerImages,
    composerTerminals,
    draftComments,
    composerDisabled,
    disabled,
    resendFreshBlocked,
    commonComposerBlocked,
    mainSyncComposerBlocked,
    sending,
    responseInProgress,
    backgroundWorking,
    queueEnabled,
    inputTakeover,
    decisionKey,
    decisionReply,
    decisionAnswersReady,
    questionDisabled,
    hasStagedReviewSelection: Boolean(reviewRepair.activeReviewSelection),
    submitStagedReviewFix: reviewRepair.submitStagedReviewFix,
    composerRef,
    skillComposer,
    mentionQuery,
    setMentionQuery,
    setActiveMentionIndex,
    setAnsweredDecisionKey,
    setCommentEditorUndefined: () => setCommentEditor(undefined),
    resetScrollForSubmit,
    refreshTaskPlan,
    onComposerChange,
    onComposerDocumentChange,
    onComposerSkillsChange,
    onComposerMentionChange,
    onAddComposerTerminalAttachment,
    onUpdateComposerTerminalAttachment,
    onClearSubmittedDraft,
    onOpenBtwSideChat,
    onSyncToMain,
    onSend,
    onNotice,
    t,
  })
  const replacementDetails =
    replacementTask && currentPlan?.sessionId === session.id ? currentPlan.replacement : undefined
  const showSend = !showStop || hasDraft || Boolean(reviewRepair.activeReviewSelection)

  const onForkSessionStartedRef = useRef(onForkSessionStarted)
  useLayoutEffect(() => {
    onForkSessionStartedRef.current = onForkSessionStarted
  }, [onForkSessionStarted])
  const requestForkForMessage = useCallback(
    (messageId: string): void => {
      setForkPoint({
        sourceSessionId: session.id,
        messageId,
        opening: onForkSessionStartedRef.current?.(),
      })
    },
    [session.id],
  )

  const sessionUsage = useSessionUsage({
    session,
    latestRun,
    activeRun,
  })
  const loopBreaker = useLoopBreakerControl({
    sessionId: session.id,
    snapshotState: snapshot?.loopBreaker,
    onNotice,
  })
  const canAttachTerminalRef = useRef<() => boolean>(() => false)
  useLayoutEffect(() => {
    canAttachTerminalRef.current = () => visible && !composerDisabled && !inputTakeover && !sending
  }, [visible, composerDisabled, inputTakeover, sending])
  useEffect(() => {
    if (!onRegisterCanAttachTerminal) return undefined
    const forward = (): boolean => canAttachTerminalRef.current()
    onRegisterCanAttachTerminal(forward)
    return () => onRegisterCanAttachTerminal(undefined)
  }, [onRegisterCanAttachTerminal])
  const latestForkableMessageId = findLatestForkableMessageId({
    isSideChat,
    canFork: !archived && Boolean(onForkSessionCreated),
    forkBlocked: snapshot?.forkBlocked,
    busy: sending || stopping || responseInProgress || loading,
    hasNewer: Boolean(history.window?.hasNewer),
    messages: snapshot?.messages,
    runsById,
  })

  const commentEditorView = commentEditor ? (
    <CommentEditorCard
      editor={commentEditor}
      session={session}
      textareaRef={commentTextareaRef}
      recoveryLocked={recoveryLocked}
      disabled={disabled}
      saving={savingComment}
      onChange={setCommentEditor}
      onSave={saveComment}
      onClose={() => setCommentEditor(undefined)}
    />
  ) : null

  const commentDraftsView = (
    <CommentDraftChips
      draftComments={draftComments}
      session={session}
      history={history}
      recoveryLocked={recoveryLocked}
      disabled={disabled}
      onEditComment={editDraftComment}
      onOpenComment={onOpenComment}
      onRemoveCommentDraft={onRemoveCommentDraft}
    />
  )

  const {
    pendingApprovalRunIds,
    unifiedDockItems,
    activeDockIndex,
    activeDockItem,
    setSelectedDockKey,
    handleFocusPendingForRun,
  } = useUnifiedPendingDock({
    isSideChat,
    nativeRequests,
    snapshot,
    onRespondRoleDelegation,
  })

  const liveStepByRunId = useMemo(() => {
    const map = new Map<string, string>()
    for (const activity of snapshot?.activities ?? []) {
      const title = activity.title?.trim()
      if (title) map.set(activity.runId, title)
    }
    for (const run of snapshot?.runs ?? []) {
      const step =
        run.steerSummary?.workLogSummary?.latestTitle ??
        (run.preparing ? t('conversation.run.preparing') : undefined)
      if (!map.has(run.id) && step) map.set(run.id, step)
    }
    return map
  }, [snapshot?.activities, snapshot?.runs, t])

  const delegationActions = useMemo(
    () =>
      onRespondRoleDelegation
        ? {
            retryResume: (delegationId: string) =>
              onRespondRoleDelegation({ delegationId, decision: 'retry_resume' }),
            skipQueued: (delegationId: string) =>
              onRespondRoleDelegation({ delegationId, decision: 'skip_queued' }),
            cancelWaitingWrite: (delegationId: string) =>
              onRespondRoleDelegation({ delegationId, decision: 'cancel_waiting_write' }),
          }
        : undefined,
    [onRespondRoleDelegation],
  )

  const independentCheckRoleSlug = useMemo(() => {
    if (isSideChat || unfinishedTask) return undefined
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const advisor = resolveAdvisorRole(activeRoles)
    if (advisor && advisor.capability === 'read_only') return advisor.slug
    return activeRoles.find((role) => role.capability === 'read_only')?.slug
  }, [isSideChat, session.settings.roles, unfinishedTask])

  const handleIndependentCheck = useCallback(
    (selection: MessageTextSelection): void => {
      if (!independentCheckRoleSlug) return
      startIndependentCheck(selection, independentCheckRoleSlug)
    },
    [independentCheckRoleSlug, startIndependentCheck],
  )

  const canSpecialistComment = !(recoveryLocked || inputTakeover)
  useSpecialistInspectorRegistration({
    onRegister: onRegisterSpecialistInteractions,
    canComment: canSpecialistComment,
    independentCheckRoleSlug:
      !isSideChat && canSpecialistComment ? independentCheckRoleSlug : undefined,
    createMessageComment: handleCreateMessageComment,
    onIndependentCheck: handleIndependentCheck,
    activeReadOnlyRoleAgentById:
      !isSideChat && canSpecialistComment ? activeReadOnlyRoleAgentById : undefined,
    selectedResumeRunId,
    onFollowUpSpecialistRun: !isSideChat && canSpecialistComment ? startFollowUpOnRun : undefined,
  })

  const lastAutoOpenedSpecialistNavRef = useRef<ConversationMessageNavigation | undefined>(
    undefined,
  )
  useEffect(() => {
    if (
      isSideChat ||
      !onSelectSpecialistRun ||
      !messageNavigation ||
      dismissedNavigation === messageNavigation ||
      messageNavigation.plan ||
      snapshot?.session.id !== session.id ||
      lastAutoOpenedSpecialistNavRef.current === messageNavigation
    ) {
      return
    }
    const targetMsg = snapshot.messages.find((m) => m.id === messageNavigation.messageId)
    if (!targetMsg) return
    const targetRun = targetMsg.runId ? runsById.get(targetMsg.runId) : undefined
    if (!isDelegatedSpecialistMessage(targetMsg, targetRun)) return
    const targetRunId = targetRun?.id ?? targetMsg.runId
    if (!targetRunId) return
    lastAutoOpenedSpecialistNavRef.current = messageNavigation
    onSelectSpecialistRun(targetRunId, {
      messageId: targetMsg.id,
      navigation: messageNavigation,
      onNavigationApplied: markNavigationApplied,
    })
  }, [
    isSideChat,
    onSelectSpecialistRun,
    messageNavigation,
    dismissedNavigation,
    session.id,
    snapshot,
    runsById,
    markNavigationApplied,
  ])

  const pendingLeadHandoffRun = useMemo(() => {
    if (isSideChat || session.status === 'archived') return undefined
    const runs = snapshot?.runs ?? []
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const candidate = runs[index]
      if (candidate?.leadHandoffState === 'pending' && candidate.leadHandoffProposal) {
        return candidate
      }
    }
    return undefined
  }, [isSideChat, session.status, snapshot?.runs])

  const handleDismissLeadHandoff = useCallback(
    async (runId: string): Promise<boolean> => {
      if (typeof window.pact?.resolveLeadHandoffProposal !== 'function') return false
      const result = await window.pact.resolveLeadHandoffProposal({
        sessionId: session.id,
        runId,
        state: 'dismissed',
      })
      if (!result.ok) {
        onNotice(result.error.message)
        return false
      }
      history.cachePatch?.(result.value)
      return true
    },
    [history, onNotice, session.id],
  )

  const handleAcceptLeadHandoff = useCallback(
    async (runId: string, visibleMessage: string): Promise<boolean> => {
      if (sending || history.restoringInput) return false
      return onSend(visibleMessage, [], { type: 'primary' }, undefined, undefined, undefined, {
        standalone: true,
        leadHandoffRunId: runId,
      })
    },
    [history.restoringInput, onSend, sending],
  )

  return (
    <RichPreviewProvider
      session={session}
      cacheVersion={snapshot?.runs.length}
      onExpandPreview={onExpandPreview}
      onOpenProjectFile={(path) => onOpenProjectFile({ path })}
      suspended={nativePresentationSuspended}
    >
      <main className="@container/conversation relative flex h-full min-h-0 flex-col">
        {planPanelHost ? (
          <ConversationPlanPanelPortal
            planPanelHost={planPanelHost}
            sessionId={session.id}
            planPanelOpen={Boolean(planPanelOpen)}
            planPanelExpanded={planPanelExpanded}
            onPlanPanelExpandedChange={onPlanPanelExpandedChange}
            planSourceKey={planSourceKey}
            planSourcePreview={planSourcePreview}
            planningTask={planningTask}
            currentPlan={currentPlan}
            latestPlanVersion={latestPlanVersion}
            commentsNode={
              planPanelExpanded &&
              (commentEditor ||
                draftComments.length ||
                history.draftPage?.hasMore ||
                history.draftPage?.hasEarlier) ? (
                <div className="flex flex-col gap-group">
                  {commentEditorView}
                  {commentDraftsView}
                  {error ? (
                    <p role="alert" className="text-caption text-danger">
                      {error}
                    </p>
                  ) : null}
                </div>
              ) : undefined
            }
            onShowCurrentPlan={showCurrentPlan}
            onPlanReady={handlePanelPlanReady}
            onRevealApplied={handlePlanRevealApplied}
            onClose={handleClosePlanPanel}
            onRetry={refreshTaskPlan}
            onOpenProjectFile={openProjectFile}
            onCreatePlanComment={
              recoveryLocked || inputTakeover ? undefined : handleCreatePlanComment
            }
          />
        ) : null}

        {planAvailable && showPlanHeaderButton ? (
          <div className="flex shrink-0 justify-end px-section pt-2">
            <button
              ref={planRestoreFocusRef}
              type="button"
              onClick={showCurrentPlan}
              className="pact-pressable inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            >
              <BookOpen aria-hidden="true" className="size-4" strokeWidth={1.75} />{' '}
              {t('conversation.plan_button')}
            </button>
          </div>
        ) : null}

        {isSideChat && session.sideChatOrigin === 'btw' && session.sideChatHasContext ? (
          <div
            key={`origin:${session.id}`}
            className="pact-side-chat-origin-enter shrink-0 px-section pt-2.5"
          >
            <div
              className={`mx-auto flex ${CONVERSATION_WIDTH} items-center gap-1.5 text-caption text-tertiary`}
            >
              <Info aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{t('conversation.side_chat.context_from_main')}</span>
            </div>
          </div>
        ) : null}

        <ScrollArea
          as="section"
          axis="both"
          inset="sheet"
          viewportRef={transcriptRef}
          data-pact-transcript
          data-pact-transcript-scroll
          // Keyboard focus lets PageUp/PageDown/Home/End operate the scroll region.
          tabIndex={0}
          aria-label={t('conversation.transcript.aria')}
          className="min-h-0 flex-1 px-section pt-7 pb-8"
          viewportClassName="focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          style={{ overflowAnchor: 'none' }}
          hostProps={{
            onPointerDownCapture: handleTranscriptPointerDown,
            onWheelCapture: handleTranscriptWheel,
          }}
          onFocusCapture={handleTranscriptFocusCapture}
          onBlurCapture={handleTranscriptBlurCapture}
          onKeyDown={handleTranscriptKeyDown}
          onScroll={handleTranscriptScroll}
        >
          <div
            ref={transcriptContentRef}
            className={`mx-auto flex min-h-full ${CONVERSATION_WIDTH} flex-col`}
          >
            <output className="sr-only" aria-live="polite">
              {history.loadingPage
                ? t('conversation.transcript.loading')
                : hasOlderHistory
                  ? t('conversation.transcript.scroll_earlier')
                  : t('conversation.transcript.beginning')}
            </output>
            {history.pageError && !hasNewerHistory ? (
              <div
                className="mb-group flex items-center justify-center gap-2 text-caption text-danger"
                role="alert"
              >
                <span>{history.pageError}</span>
                <button
                  className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  type="button"
                  onClick={handleRetryHistoryPage}
                >
                  {t('side_chats.retry')}
                </button>
              </div>
            ) : null}
            {rows.length ? (
              <ol
                ref={messageListRef}
                data-pact-virtual-transcript
                className={transcriptHandoff.listArriveClass}
                aria-busy={history.loadingPage}
                data-pact-resident-message-count={snapshot?.messages.length ?? 0}
                data-pact-oldest-sequence={
                  history.window
                    ? conversationWindowStartOrder(history.window)?.sequence
                    : undefined
                }
              >
                {virtualRows.map((virtualRow, position) => {
                  const row = rows[virtualRow.index]!
                  const nextRow = rows[virtualRow.index + 1]
                  const placement = turnFooterPlacements[virtualRow.index]
                  const turnKey = placement?.turnKey
                  const paddingClass = transcriptRowSpacing(row, nextRow, runsById, placement)
                  const turnActionsVisible = Boolean(
                    turnKey && (hoveredTurnKey === turnKey || focusedTurnKey === turnKey),
                  )
                  const previousEnd = position === 0 ? listOffset : virtualRows[position - 1]!.end
                  return (
                    <Fragment key={virtualRow.key}>
                      <li
                        aria-hidden="true"
                        style={{ height: Math.max(0, virtualRow.start - previousEnd) }}
                      />
                      <li
                        ref={measureRow}
                        data-index={virtualRow.index}
                        data-pact-row-key={virtualRow.key}
                        data-pact-turn-key={turnKey}
                        aria-posinset={virtualRow.index + 1}
                        aria-setsize={-1}
                        className={paddingClass}
                        onPointerEnter={turnKey ? () => handleTurnPointerEnter(turnKey) : undefined}
                        onPointerLeave={turnKey ? () => handleTurnPointerLeave(turnKey) : undefined}
                        onFocusCapture={
                          turnKey ? (event) => handleTurnFocusCapture(turnKey, event) : undefined
                        }
                        onBlurCapture={
                          turnKey ? (event) => handleTurnBlurCapture(turnKey, event) : undefined
                        }
                      >
                        <EditorialMessageItem
                          archived={archived}
                          row={row}
                          rows={rows}
                          suppressInlineActions={placement?.suppressInlineActions}
                          suppressLeadHeader={placement?.suppressLeadHeader}
                          turnFooterMessage={placement?.footerMessage}
                          turnActionsVisible={turnActionsVisible}
                          session={session}
                          snapshot={snapshot}
                          history={history}
                          isSideChat={isSideChat}
                          activeRun={activeRun}
                          latestRun={latestRun}
                          runsById={runsById}
                          activitiesBySegment={activitiesBySegment}
                          activityOwnerMessageByRun={activityOwnerMessageByRun}
                          pendingRoutedMessage={pendingRoutedMessage}
                          pendingRoutedAgentId={pendingRoutedAgentId}
                          recoveryLocked={recoveryLocked}
                          inputTakeover={inputTakeover}
                          disabled={disabled}
                          responseInProgress={responseInProgress}
                          feedbackDraft={feedbackDraft}
                          loading={loading}
                          sending={sending}
                          stopping={stopping}
                          canFork={!archived && Boolean(onForkSessionCreated)}
                          copyFeedback={copyFeedback}
                          revealReport={revealReport}
                          revealReportRequestId={revealReportRequestId}
                          revealReportBasis={
                            messageNavigation?.textBasis === 'plain-visible-v1'
                              ? 'plain-visible-v1'
                              : undefined
                          }
                          revealReportOffset={revealReportOffset}
                          onRegisterMessageElement={registerMessageElement}
                          onBeginDetailRead={beginDetailRead}
                          onCopyMessage={copyMessage}
                          onRequestFork={requestForkForMessage}
                          onOpenProjectFile={openProjectFile}
                          onCreateMessageComment={handleCreateMessageComment}
                          onCreatePlanComment={handleCreatePlanComment}
                          onAskInSideChat={onAskInSideChat}
                          independentCheckRoleSlug={independentCheckRoleSlug}
                          onIndependentCheck={
                            independentCheckRoleSlug ? handleIndependentCheck : undefined
                          }
                          selectedSpecialistRunId={selectedSpecialistRunId}
                          pendingApprovalRunIds={pendingApprovalRunIds}
                          liveStepByRunId={liveStepByRunId}
                          onSelectSpecialistRun={onSelectSpecialistRun}
                          onStopSpecialistRun={onStopSpecialistRun}
                          resendFreshDisabled={resendFreshDisabled}
                          onResendFreshThread={resendInFreshThread}
                          onSkipQueuedDelegation={delegationActions?.skipQueued}
                          onCancelWaitingWrite={delegationActions?.cancelWaitingWrite}
                          onFocusPendingForRun={handleFocusPendingForRun}
                          onRetryResumeDelegation={delegationActions?.retryResume}
                          selectedLinkedActionId={selectedLinkedActionId}
                          onInspectLinkedWorktree={onInspectLinkedWorktree}
                          onOpenSideChat={onOpenSideChat}
                          onOpenSession={onOpenSession}
                          resolveSideChatTitle={resolveSideChatTitle}
                          onOpenComment={onOpenComment}
                          onOpenGallery={openMessageGallery}
                          onOpenRecordedPlan={openRecordedPlan}
                          onReportReady={handlePlanReady}
                          onViewSavedResponse={viewSavedResponse}
                          onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
                          renderWorkspaceChanges={
                            sharedRenderWorkspaceChanges ?? internalRenderWorkspaceChanges
                          }
                          reviewRepairSelection={reviewRepair.activeReviewSelection}
                          onReviewRepairSelectionChange={reviewRepair.setSelectionState}
                          draftComments={draftComments}
                          activeDockVisible={reviewRepair.showActiveReviewDock}
                          findingsRefreshKey={reviewRepair.findingsRefreshKey}
                        />
                      </li>
                    </Fragment>
                  )
                })}
                <li
                  aria-hidden="true"
                  style={{
                    height: Math.max(
                      0,
                      virtualizer.getTotalSize() -
                        ((virtualRows.at(-1)?.end ?? listOffset) - listOffset),
                    ),
                  }}
                />
              </ol>
            ) : (
              <ConversationTranscriptEmptyState
                isRemoteSchemaMismatch={isRemoteSchemaMismatch}
                remoteHostName={remoteHostName}
                hasSnapshot={Boolean(snapshot)}
                showSlowLoading={transcriptHandoff.showSlowLoading}
                hasReadError={Boolean(history.readError)}
                loading={loading}
                emptyStateClass={transcriptHandoff.emptyStateClass}
                isSideChat={isSideChat}
                sideChatSettingsState={sideChatSettingsState}
                primaryName={primaryName}
                onRetryRead={history.retryRead}
              />
            )}

            {snapshot?.forkOperation && !snapshot.forkOperation.ready ? (
              <NativeForkRecovery operation={snapshot.forkOperation} />
            ) : null}

            {hasNewerHistory ? (
              <div className="mx-auto mt-group">
                <button
                  className="pact-pressable min-h-8 cursor-pointer rounded-xl border border-border bg-surface-raised px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                  type="button"
                  disabled={history.loadingPage}
                  onClick={() => void loadLatest()}
                >
                  {history.loadingPage
                    ? t('conversation.transcript.loading_latest')
                    : t('conversation.transcript.jump_latest')}
                </button>
              </div>
            ) : null}
            {hasNewerHistory && history.pageError ? (
              <div
                className="mt-1 flex items-center justify-center gap-2 text-caption text-danger"
                role="alert"
              >
                <span>{history.pageError}</span>
                <button
                  className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  type="button"
                  onClick={handleRetryHistoryPage}
                >
                  {t('side_chats.retry')}
                </button>
              </div>
            ) : null}

            {history.readError && !(isRemoteSchemaMismatch && rows.length === 0) ? (
              <p
                className={`mt-group flex items-center gap-2 text-caption ${
                  isRemoteSchemaMismatch ? 'text-status-warning-foreground' : 'text-danger'
                }`}
                role="alert"
              >
                <span>
                  {isRemoteSchemaMismatch
                    ? remoteHostName
                      ? t('conversation.remote.version_mismatch_title', { host: remoteHostName })
                      : t('conversation.remote.version_mismatch_title_generic')
                    : history.readError}
                </span>
                <button
                  className="min-h-8 cursor-pointer font-medium hover:underline disabled:opacity-50"
                  type="button"
                  aria-label={t('conversation.transcript.retry_loading_aria')}
                  disabled={loading}
                  onClick={history.retryRead}
                >
                  {t('side_chats.retry')}
                </button>
              </p>
            ) : null}
            {error ? (
              <p className="mt-group text-caption text-danger" role="alert">
                {error}
              </p>
            ) : null}
          </div>
        </ScrollArea>

        <ConversationTurnTimeline session={session} bindings={timelineBindings} />

        <ComposerIsland
          archiveRestore={archiveRestore}
          session={session}
          snapshot={snapshot}
          history={history}
          visible={visible}
          isSideChat={isSideChat}
          platform={platform}
          planPanelExpanded={planPanelExpanded}
          nativePresentationSuspended={nativePresentationSuspended}
          visibleSessionIssues={sessionIssues}
          stoppingBackgroundRunId={stoppingBackgroundRunId}
          stoppingBackgroundInQueue={stoppingBackgroundInQueue}
          waitingBackgroundIssue={waitingBackgroundIssue}
          activeRun={activeRun}
          latestRun={latestRun}
          runsById={runsById}
          activePair={activePair}
          respondingAgentId={respondingAgentId}
          responseInProgress={responseInProgress}
          continuationBlocked={continuationBlocked}
          agentActionsEnabled={agentActionsEnabled}
          effectiveMainSyncEnabled={effectiveMainSyncEnabled}
          sideChatSettingsState={sideChatSettingsState}
          composerDisabled={composerDisabled}
          disabled={disabled}
          commonComposerBlocked={commonComposerBlocked}
          mainSyncComposerBlocked={mainSyncComposerBlocked}
          recoveryLocked={recoveryLocked}
          sending={sending}
          stopping={stopping}
          showStop={showStop}
          stopLabel={stopLabel}
          showSend={showSend}
          hasDraft={hasDraft || Boolean(readOnlyThreadControl.quoteChip)}
          isBtwReady={isBtwReady}
          btwSubmitting={btwSubmitting}
          isMainRoute={isMainRoute}
          hasUnfinishedTask={Boolean(unfinishedTask)}
          hasReplacement={Boolean(replacement)}
          queueEnabled={queueEnabled}
          canSteerQueuedInput={canSteerQueuedInput}
          steerUnavailableReason={steerUnavailableReason}
          inputTakeover={inputTakeover}
          decisionTakeover={decisionTakeover}
          decisionSource={decisionSource}
          decisionKey={decisionKey}
          decisionMessageId={decisionMessageId}
          decisionReply={decisionReply}
          decisionAnswersReady={decisionAnswersReady}
          inputGateState={inputGateState}
          incompleteCanAnswer={incompleteCanAnswer}
          questionDisabled={questionDisabled}
          planRecovery={planRecovery}
          nativeRequests={nativeRequests}
          nativeQuestions={nativeQuestions}
          nativeInputDrafts={nativeInputDrafts}
          composer={composer}
          composerImages={composerImages}
          composerTerminals={composerTerminals}
          projectTerminals={projectTerminals}
          choosingImages={choosingImages}
          composerMention={composerMention}
          composerReturnedInputOperationId={composerReturnedInputOperationId}
          editorValue={editorValue}
          pactCommandHint={pactCommandHint}
          readOnlyThreadControl={readOnlyThreadControl}
          handoffArriveKey={handoffArriveKey}
          lastMainSync={lastMainSync}
          draftComments={draftComments}
          commentEditorView={commentEditorView}
          commentDraftsView={commentDraftsView}
          skillComposer={skillComposer}
          skillMenuOpen={skillMenuOpen}
          activeSkillId={activeSkillId}
          mentionQuery={mentionQuery}
          filteredMentionOptions={filteredMentionOptions}
          filteredTerminalMentions={filteredTerminalMentions}
          fileMentionHits={fileMentionSearch.hits}
          fileMentionsLoading={fileMentionSearch.loading}
          fileMentionsStale={fileMentionSearch.stale}
          fileMentionsSettled={fileMentionSearch.settled}
          mentionListOpen={mentionListOpen}
          mentionListId={mentionListId}
          activeMentionIndex={clampedMentionIndex}
          activeMentionId={activeMentionId}
          sessionSettingsSaving={sessionSettingsSaving}
          queueDockRef={queueDockRef}
          composerRef={composerRef}
          onStopBackground={(target) => requestStopBackground(target)}
          onOpenSetup={onOpenSetup}
          onReturnQueueMessageToComposer={returnQueueMessageToComposer}
          onRespondNativeInput={onRespondNativeInput}
          onNativeInputDraftChange={onNativeInputDraftChange}
          onSubmitAnswers={submitAnswers}
          onRequestStop={requestStop}
          onOpenProjectFile={openProjectFile}
          onOpenSkillDocument={onOpenSkillDocument}
          onNotice={onNotice}
          onAddComposerImages={onAddComposerImages}
          onChooseComposerImages={onChooseComposerImages}
          onRemoveComposerImage={onRemoveComposerImage}
          onOpenImageGallery={openImageGallery}
          onAcceptComposerDocument={acceptComposerDocument}
          onCursorChanged={cursorChanged}
          onUpdateComposer={updateComposer}
          onChooseSkill={chooseSkill}
          onChooseMention={chooseMention}
          onChooseTerminalMention={chooseTerminalMention}
          onRemoveComposerTerminalAttachment={onRemoveComposerTerminalAttachment}
          onFocusTerminal={onFocusTerminal}
          onChooseFileMention={chooseFileMention}
          onTriggerMention={triggerMentionButton}
          onDismissMentionMenu={dismissMentionMenu}
          onClearMentionQuery={() => setMentionQuery(undefined)}
          onActiveMentionIndexChange={setActiveMentionIndex}
          onSubmit={submit}
          onOpenBtwSideChat={onOpenBtwSideChat}
          onSyncToMain={onSyncToMain}
          onViewMainMessage={onViewMainMessage}
          onDismissMainSync={() => setLastMainSync(undefined)}
          onSaveSessionPermission={onSaveSessionPermission}
          onSaveSessionSpeed={onSaveSessionSpeed}
          onSaveSessionLeadModel={onSaveSessionLeadModel}
          onOpenSessionSettings={onOpenSessionSettings}
          onInputHeightDelta={handleInputHeightDelta}
          remoteConnectionNotice={remoteConnectionNotice}
          runtimePreparation={runtimePreparation}
          runtimeRecoveryBar={runtimeRecoveryBar}
          activeReviewDock={
            reviewRepair.showActiveReviewDock &&
            reviewRepair.activeTaskForReview &&
            reviewRepair.unresolvedReview &&
            reviewRepair.unresolvedReviewRepairActor &&
            (reviewRepair.unresolvedReview.stage === 'code_review' ||
              reviewRepair.unresolvedReview.stage === 'plan_review') ? (
              <ActiveReviewDock
                sessionId={session.id}
                reviewRunId={reviewRepair.unresolvedReview.runId}
                taskId={reviewRepair.activeTaskForReview.id}
                taskRevision={reviewRepair.activeTaskForReview.revision}
                stage={reviewRepair.unresolvedReview.stage}
                repairActor={reviewRepair.unresolvedReviewRepairActor}
                repairActorLabel={resolveSessionRoleLabel(
                  session.settings,
                  { agentId: reviewRepair.unresolvedReviewRepairActor },
                  { t },
                )}
                refreshKey={reviewRepair.findingsRefreshKey}
                selection={reviewRepair.activeReviewSelection}
                hasComposerDraft={hasDraft}
                disabled={disabled || responseInProgress}
                fixing={reviewRepair.fixSubmitting}
                draftComments={draftComments}
                onSelectionChange={reviewRepair.setSelectionState}
                onFixAll={() => void reviewRepair.dispatchFixAllWithDraft()}
                onOpenProjectFile={openProjectFile}
                commentingDisabled={recoveryLocked || inputTakeover}
              />
            ) : undefined
          }
          delegationProposalBar={
            activeDockItem ? (
              <ConversationPendingDock
                items={unifiedDockItems}
                activeIndex={activeDockIndex}
                activeItem={activeDockItem}
                runsById={runsById}
                roles={session.settings.roles}
                disabled={!agentActionsEnabled || recoveryLocked || stopping}
                onSelectKey={setSelectedDockKey}
                onRespondNativePermission={onRespondNativePermission}
                onRespondRoleDelegation={onRespondRoleDelegation}
                onInspectLinkedWorktree={onInspectLinkedWorktree}
                onOpenSession={onOpenSession}
              />
            ) : undefined
          }
          collaborationActionBar={
            !isSideChat && currentPlan?.sessionId === session.id && currentPlan.task ? (
              <CollaborationActionBar
                session={session}
                latestRun={latestRun}
                task={currentPlan.task}
                actionable={Boolean(currentPlanLoadedForSession && currentPlan.actionable)}
                availableActions={currentPlan.availableActions}
                planSync={currentPlan.planSync}
                received={currentPlan.received}
                reviewFindingsCount={currentPlan.reviewFindings?.totalCount}
                disabled={disabled || responseInProgress}
                continuationBlocked={continuationBlocked}
                feedbackDraft={feedbackDraft}
                activeDockVisible={reviewRepair.showActiveReviewDock}
                suppressFixAction={Boolean(reviewRepair.storedReviewSelection)}
                onFixWithDraft={
                  reviewRepair.unresolvedReview && reviewRepair.unresolvedReviewRepairActor
                    ? reviewRepair.dispatchFixAllWithDraft
                    : undefined
                }
                onOpenSessionSettings={onOpenSessionSettings}
                onPatch={history.cachePatch}
                onRefresh={refreshTaskPlan}
              />
            ) : undefined
          }
          leadHandoffBar={
            !unfinishedTask && pendingLeadHandoffRun?.leadHandoffProposal ? (
              <LeadHandoffBar
                runId={pendingLeadHandoffRun.id}
                proposal={pendingLeadHandoffRun.leadHandoffProposal}
                disabled={
                  disabled ||
                  responseInProgress ||
                  sending ||
                  stopping ||
                  recoveryLocked ||
                  inputTakeover ||
                  Boolean(history.restoringInput) ||
                  Boolean(queuedInput)
                }
                onHandOff={handleAcceptLeadHandoff}
                onDismiss={handleDismissLeadHandoff}
              />
            ) : undefined
          }
          planRecoveryCard={
            planRecovery ? (
              <PlanRecoveryTakeoverCard
                sessionId={session.id}
                task={currentPlan?.sessionId === session.id ? currentPlan.task : undefined}
                latestRunId={latestRun?.id}
                planSync={planRecovery}
                actionable={Boolean(
                  currentPlanLoadedForSession &&
                  currentPlan?.sessionId === session.id &&
                  currentPlan.actionable,
                )}
                availableActions={
                  currentPlan?.sessionId === session.id ? currentPlan.availableActions : undefined
                }
                disabled={disabled || responseInProgress}
                onPatch={history.cachePatch}
                onRefresh={refreshTaskPlan}
              />
            ) : undefined
          }
          reviewRepairSelection={reviewRepair.activeReviewSelection}
          onClearReviewRepairSelection={reviewRepair.clearSelection}
          fixSubmitting={reviewRepair.fixSubmitting}
          sessionUsage={sessionUsage.usage}
          onRefreshSessionUsage={sessionUsage.refresh}
          onForkFromUsage={
            latestForkableMessageId
              ? () => requestForkForMessage(latestForkableMessageId)
              : undefined
          }
          loopBreaker={loopBreaker.state}
          onRespondLoopBreaker={loopBreaker.respond}
          workspaceRecoveryRequired={workspaceRecoveryRequired}
          recoveringWorkspace={recoveringWorkspace}
          onRecoverWorkspace={workspaceRecoveryRequired ? handleRecoverWorkspace : undefined}
          projectName={projectName}
          onBindWorktree={onBindWorktree}
          onRecreateWorktree={onRecreateWorktree}
          onArchiveSession={onArchiveSession}
          onJumpToSession={onJumpToSession}
          worktreeDelivery={worktreeDelivery}
        />
        <ConversationOverlays
          session={session}
          archived={archived}
          visible={visible}
          disabled={disabled}
          sending={sending}
          inputTakeover={inputTakeover}
          hasQueuedInput={Boolean(queuedInput)}
          responseInProgress={responseInProgress}
          nativePresentationSuspended={nativePresentationSuspended}
          respondingAgentId={respondingAgentId}
          respondingRoleLabel={respondingRoleLabel}
          replacement={replacement}
          replacementTask={replacementTask}
          replacementDetails={replacementDetails}
          replacementBusy={replacementBusy}
          replacementFailed={replacementFailed}
          error={error}
          onCancelReplacement={cancelReplacement}
          onConfirmReplacement={() => void confirmReplacement()}
          forkPoint={forkPoint}
          onCloseFork={() => setForkPoint(undefined)}
          onForkSessionCreated={onForkSessionCreated}
          gallery={gallery}
          onCloseGallery={() => setGallery(undefined)}
        />
      </main>
    </RichPreviewProvider>
  )
}
