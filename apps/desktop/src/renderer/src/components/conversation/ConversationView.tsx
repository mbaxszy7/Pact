import { BookOpen, Info, MessageSquareText } from 'lucide-react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  AgentRun,
  AnchoredComment,
  CollaborationSession,
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RuntimeAgentId,
  SessionCatalogChange,
  SessionCreateWorktreeInput,
  SessionPermissionSaveInput,
  SessionSpeedSaveInput,
  SideChatSyncMainReceipt,
  SkillSelection,
  UserInformationDeclaration,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import {
  collaborationActor,
  isCollaborationOpenMode,
  isConversationBackgroundReport,
  LEAD_ROLE_ID,
  otherAgent,
  parseComposerCommandPrefix,
  resolveActiveRoles,
  resolveAdvisorRole,
  resolveLegacyCompatibleTaskStageRoles,
  resolveRoleById,
  resolveRoleBySlug,
  validateSideChatMainSyncContent,
} from '@pact/contracts'

import type { PlanTextSelection, ReportTextSelection } from './CollaborationReview'
import type { ComposerEditorHandle } from './ComposerEditor'
import type { ConversationViewProjection } from './conversation-window'
import type { DraftImage } from './image-client'
import type { ProjectFileTarget } from './MessageMarkdown'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type {
  ConversationComposerMention,
  ConversationFlow,
  ConversationHistoryControls,
  DecisionReplyContext,
} from './useConversation'
import type { ComposerEdit, ComposerSkillOption } from './useSkillComposer'

import { MESSAGE_ANCHOR_TEXT_BASIS } from '../../../../shared/message-anchor-text'
import { useI18n } from '../../i18n/LocaleProvider'
import { CollaborationActionBar, PlanRecoveryTakeoverCard } from './CollaborationActionBar'
import {
  composerDifference,
  composerHasContent,
  extractBtwSideChatDraft,
  extractMainSyncDraft,
  replaceComposerDocument,
  resolveComposerRoute,
  type ComposerDocument,
} from './composer-document'
import {
  CommentDraftChips,
  CommentEditorCard,
  ComposerIsland,
  type CommentEditorState,
} from './ComposerIsland'
import {
  agentName,
  buildMentionOptions,
  CONVERSATION_WIDTH,
  EMPTY_COMMENTS,
  EMPTY_IMAGES,
  EMPTY_SKILLS,
  appendTextToComposerEditor,
  findLatestForkableMessageId,
  type AppendTerminalDraftHandler,
  ignoreSkillChanges,
  localizeBuiltinAdvisorName,
  mentionQueryAt,
  resolvePlanStatusLabel,
  resolvePlanStatusTone,
  resolveSessionRoleLabel,
  sha256Hex,
  type MentionOption,
  type MentionQuery,
} from './conversation-view-helpers'
import {
  conversationWindowStartOrder,
  isRunResponseComplete,
  nativeInputRequests,
} from './conversation-window'
import { CurrentPlanPanel } from './CurrentPlanPanel'
import { DelegationProposalBar } from './DelegationProposalBar'
import { EditorialMessageItem, type ConversationTranscriptRow } from './EditorialMessageItem'
import { ImageGallery } from './ImageGallery'
import { useLoopBreakerControl } from './LoopBreakerBar'
import { NativePermissionCard } from './NativePermissionCard'
import { ActiveReviewDock } from './ReviewFindingsCard'
import { RichPreviewProvider, type RichPreviewPayload } from './rich-media/WorkspaceImageEmbed'
import { NativeForkRecovery, SessionForkDialog, type SessionForkOpening } from './SessionFork'
import { useSessionUsage } from './SessionUsageControl'
import { TaskReplacementConfirmation } from './TaskReplacementConfirmation'
import { commentDraftSaveSucceeded, hasDecisionAnswers, sameDecision } from './useConversation'
import {
  useConversationPlanPreview,
  type ConversationMessageNavigation,
} from './useConversationPlanPreview'
import { useConversationReviewRepair } from './useConversationReviewRepair'
import { useConversationTranscriptVirtualizer } from './useConversationTranscriptVirtualizer'
import { useConversationWorkspaceChanges } from './useConversationWorkspaceChanges'
import { useSkillComposer } from './useSkillComposer'
import {
  recordWorkspaceRecentFile,
  useComposerWorkspaceActions,
  useWorkspaceFileMentionSearch,
} from './useWorkspaceFileMentionSearch'

function isDelegatedSpecialistRow(
  row: ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const { message } = row
  const run = row.run ?? (message?.runId ? runsById.get(message.runId) : undefined)
  if (message) {
    if (
      message.role === 'user' ||
      message.role === 'system' ||
      isConversationBackgroundReport(message)
    ) {
      return false
    }
    const roleId = message.roleId ?? run?.roleId ?? LEAD_ROLE_ID
    const delegationId = message.delegationId ?? run?.delegationId
    return Boolean(delegationId) && roleId !== LEAD_ROLE_ID
  }
  if (!row.context && !row.key.startsWith('changes:') && run) {
    return Boolean(run.delegationId) && (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
  }
  return false
}

function rowHasBottomHoverSlot(
  row: ConversationTranscriptRow,
  runsById: ReadonlyMap<string, AgentRun>,
): boolean {
  const { message } = row
  if (!message || message.role === 'system') return false
  if (message.role === 'user' && message.workflowHandoff) return false
  return !isDelegatedSpecialistRow(row, runsById)
}

function transcriptRowSpacing(
  row: ConversationTranscriptRow,
  nextRow: ConversationTranscriptRow | undefined,
  runsById: ReadonlyMap<string, AgentRun>,
): { paddingClass: string; compactHoverSlot: boolean } {
  if (!nextRow) return { paddingClass: 'pb-4', compactHoverSlot: false }

  const isUser = row.message?.role === 'user'
  const nextIsUser = nextRow.message?.role === 'user'
  const isSystem = row.message?.role === 'system'
  const nextIsSystem = nextRow.message?.role === 'system'
  const hasHoverSlot = rowHasBottomHoverSlot(row, runsById)

  // Clear round boundary: generous breathing room before the next user turn.
  if (nextIsUser) {
    if (isUser) return { paddingClass: 'pb-5', compactHoverSlot: false }
    return {
      paddingClass: hasHoverSlot ? 'pb-9' : 'pb-11',
      compactHoverSlot: false,
    }
  }

  // User prompt coupled cleanly to the first assistant response of the same round.
  if (isUser) {
    return {
      paddingClass: row.message?.workflowHandoff ? 'pb-3' : 'pb-2',
      compactHoverSlot: false,
    }
  }

  // System dividers keep neutral editorial rhythm.
  if (isSystem || nextIsSystem) {
    return { paddingClass: 'pb-4', compactHoverSlot: false }
  }

  // Same-turn cluster (Lead ↔ delegated Role rows ↔ resumed Lead / reviewer).
  const isSpecialist = isDelegatedSpecialistRow(row, runsById)
  const nextIsSpecialist = isDelegatedSpecialistRow(nextRow, runsById)
  if (isSpecialist && nextIsSpecialist) {
    return { paddingClass: 'pb-2', compactHoverSlot: false }
  }
  if (isSpecialist) {
    return { paddingClass: 'pb-2.5', compactHoverSlot: false }
  }
  if (hasHoverSlot) {
    return { paddingClass: 'pb-0', compactHoverSlot: true }
  }
  return { paddingClass: 'pb-2.5', compactHoverSlot: false }
}

export interface ConversationViewProps {
  planPanelHost?: HTMLElement | null | undefined
  planPanelOpen?: boolean | undefined
  planPanelExpanded?: boolean | undefined
  onPlanPanelExpandedChange?: ((expanded: boolean) => void) | undefined
  planAvailable?: boolean | undefined
  planRestoreFocusRef?: React.RefObject<HTMLButtonElement | null> | undefined
  showPlanHeaderButton?: boolean | undefined
  onRegisterShowCurrentPlan?: ((fn: (() => void) | undefined) => void) | undefined
  onRegisterAppendTerminalDraft?: ((fn: AppendTerminalDraftHandler | undefined) => void) | undefined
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
  onRebuildNativeContext: ConversationFlow['rebuildNativeContext']
  onCheckNativeContext: ConversationFlow['checkNativeContext']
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
  onRespondRoleDelegation?:
    | ((
        delegationId: string,
        decision: RoleDelegationDecision,
        expectedApprovalKind?: RoleDelegationApprovalKind,
      ) => Promise<boolean>)
    | undefined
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
}

export function ConversationView({
  planPanelHost,
  planPanelOpen,
  planPanelExpanded = false,
  onPlanPanelExpandedChange,
  planAvailable,
  planRestoreFocusRef,
  showPlanHeaderButton = true,
  onRegisterShowCurrentPlan,
  onRegisterAppendTerminalDraft,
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
  onRebuildNativeContext,
  onCheckNativeContext,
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
}: ConversationViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [forkPoint, setForkPoint] = useState<{
    sourceSessionId: string
    messageId: string
    opening?: SessionForkOpening | undefined
  }>()
  useEffect(() => {
    setForkPoint((current) => (current?.sourceSessionId === session.id ? current : undefined))
  }, [session.id])

  const [commentEditor, setCommentEditor] = useState<CommentEditorState | undefined>(undefined)
  const [savingComment, setSavingComment] = useState(false)
  const pendingCommentSave = useRef<CommentEditorState | undefined>(undefined)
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
  const dismissedMention = useRef<MentionQuery | undefined>(undefined)
  const [mentionQuery, setMentionQuery] = useState<MentionQuery | undefined>()
  const [activeMentionIndex, setActiveMentionIndex] = useState(0)
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null)
  const commentFocusRef = useRef<{ visible: boolean; cancel?: () => void }>({ visible })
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
  const activitiesByRun = useMemo(() => {
    const grouped = new Map<string, ConversationViewProjection['activities']>()
    for (const activity of snapshot?.activities ?? []) {
      const current = grouped.get(activity.runId)
      if (current) current.push(activity)
      else grouped.set(activity.runId, [activity])
    }
    return grouped
  }, [snapshot?.activities])
  const activityOwnerMessageByRun = useMemo(() => {
    const owners = new Map<string, string>()
    for (const message of snapshot?.messages ?? []) {
      if (
        message.role === 'assistant' &&
        message.runId &&
        (!message.outputSnapshot ||
          (message.outputSnapshot.canonical && isRunResponseComplete(runsById.get(message.runId))))
      )
        owners.set(message.runId, message.id)
    }
    return owners
  }, [snapshot?.messages, runsById])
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
  const [replacement, setReplacement] = useState<{
    sessionId: string
    taskId: string
    command: 'plan' | 'build' | 'review'
    draftToken: object
  }>()
  const [replacementBusy, setReplacementBusy] = useState(false)
  const [replacementFailed, setReplacementFailed] = useState(false)
  // One frozen replacement reference per confirmation; uncertain acknowledgments retry the same proof.
  const replacementAttempt = useRef<{ taskId: string; revision: number } | undefined>(undefined)
  const replacementRestoreFocus = useRef(false)
  const nativeRequests = nativeInputRequests(snapshot)
  const nativeQuestions = nativeRequests.filter(
    ({ request }) => request.kind && request.kind !== 'approval',
  )
  const inputTakeover = decisionTakeover || nativeQuestions.length > 0

  const replacementDraftToken = useMemo(
    () => ({}),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- Deliberate identity token over the draft inputs.
    [
      composer,
      composerSkills,
      composerMention,
      composerRoute,
      composerReturnedInputOperationId,
      composerImages,
      snapshot?.commentsRevision,
    ],
  )
  const replacementTask =
    replacement && replacement.sessionId === session.id && unfinishedTask?.id === replacement.taskId
      ? unfinishedTask
      : undefined
  const replacementDetails =
    replacementTask && currentPlan?.sessionId === session.id ? currentPlan.replacement : undefined
  useEffect(() => {
    if (
      replacement &&
      (replacement.sessionId !== session.id ||
        replacement.taskId !== unfinishedTask?.id ||
        replacement.draftToken !== replacementDraftToken)
    ) {
      replacementAttempt.current = undefined
      setReplacement(undefined)
    }
  }, [replacement, session.id, unfinishedTask?.id, replacementDraftToken])
  useEffect(() => {
    if (replacement || !replacementRestoreFocus.current) return
    replacementRestoreFocus.current = false
    composerRef.current?.focus()
  }, [replacement])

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
  const latestRunRoleId = latestRun?.roleId ?? LEAD_ROLE_ID
  const activeRun =
    latestRun &&
    latestRun.controlDisposition !== 'abandoned' &&
    ['starting', 'running', 'recovering'].includes(latestRun.status) &&
    (latestRun.rolePersistence === 'ephemeral_cold' ||
      !(snapshot?.nativeContexts ?? []).some(
        (context) =>
          context.agentId === latestRun.agentId &&
          (context.roleId ?? LEAD_ROLE_ID) === latestRunRoleId &&
          context.continuationState &&
          !['responding', 'waiting_user'].includes(context.continuationState),
      ))
      ? latestRun
      : undefined

  const sessionIssues = snapshot?.sessionIssues
  const visibleSessionIssues = sessionIssues
  const inputGate = sessionIssues?.inputGate ?? 'read_only'
  const recoveryLocked = inputGate === 'read_only'

  const pendingRoutedMessage = snapshot?.messages.find(
    (message) => message.role === 'user' && message.pendingAgentId,
  )
  const pendingRoutedAgentId = pendingRoutedMessage?.pendingAgentId
  const foregroundStopping = Boolean(sessionIssues?.stoppingAgentId)
  const respondingAgentId =
    (snapshot?.nativeContexts ?? []).find(
      (context) =>
        context.continuationState === 'responding' || context.continuationState === 'waiting_user',
    )?.agentId ??
    activeRun?.agentId ??
    sessionIssues?.stoppingAgentId ??
    (!recoveryLocked ? pendingRoutedAgentId : undefined)
  const backgroundIssues = visibleSessionIssues?.agents ?? []
  const backgroundWorking = backgroundIssues.some((issue) => issue.phase === 'background_working')
  const backgroundStopping = backgroundIssues.some((issue) => issue.phase === 'background_stopping')
  const backgroundCheckNeeded = backgroundIssues.some(
    (issue) => issue.phase === 'background_check' || issue.phase === 'background_checking',
  )
  const backgroundStopIssue = backgroundIssues.find((issue) => issue.backgroundStop)
  const backgroundStop = backgroundStopIssue?.backgroundStop
  const stopping = stopRequested || backgroundStopping || foregroundStopping
  const responseInProgress = Boolean(respondingAgentId) || stopping
  const showStop = stopping || (!recoveryLocked && Boolean(respondingAgentId || backgroundStop))
  const respondingRoleLabel = activeRun
    ? resolveSessionRoleLabel(session.settings, activeRun, { t })
    : respondingAgentId
      ? resolveSessionRoleLabel(session.settings, { agentId: respondingAgentId }, { t })
      : undefined
  const stopLabel = stopping
    ? t('conversation.stop.stopping')
    : respondingRoleLabel
      ? t('conversation.stop.role', { role: respondingRoleLabel })
      : t('conversation.stop.background')
  const requestStop = (): Promise<boolean> => onStop(respondingAgentId ? undefined : backgroundStop)
  const continuationBlocked =
    inputGate !== 'open' || backgroundWorking || backgroundCheckNeeded || stopping
  const activeRunHasMessage = Boolean(
    activeRun &&
    snapshot?.messages.some(
      (message) =>
        (message.runId === activeRun.id ||
          (message.outputSnapshot?.canonical !== false &&
            !activeRun.delegationId &&
            !message.delegationId &&
            message.state !== 'complete' &&
            message.replyToMessageId === activeRun.userMessageId &&
            message.agentId === activeRun.agentId &&
            (message.roleId ?? LEAD_ROLE_ID) === (activeRun.roleId ?? LEAD_ROLE_ID) &&
            history.window?.sourceMessageId !== message.id)) &&
        message.role === 'assistant' &&
        (message.content.trim() || history.window?.messageMeta[message.id]?.oversized),
    ),
  )

  const isSideChat = Boolean(session.parentSessionId)
  const [btwSubmitting, setBtwSubmitting] = useState(false)
  const [lastMainSync, setLastMainSync] = useState<
    { sideChatId: string; receipt: SideChatSyncMainReceipt } | undefined
  >()
  const effectiveMainSyncEnabled = mainSyncEnabled ?? agentActionsEnabled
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
  const queueActions = history.queueActions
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
  const disabled =
    commonComposerBlocked ||
    stopping ||
    (inputGate === 'send_blocked' && (!activeRun?.collaboration || backgroundCheckNeeded))
  const previousDecisionRun = unfinishedTask ? runsById.get(unfinishedTask.runId) : undefined
  const incompleteCanAnswer =
    inputGateState !== 'incomplete' ||
    Boolean(
      previousDecisionRun &&
      ((previousDecisionRun.dispatchPhase === 'ended' &&
        previousDecisionRun.nativeEffectsState === 'settled') ||
        (!previousDecisionRun.nativeTurnId &&
          !previousDecisionRun.nativeOutcome &&
          ['not_sent', 'rejected'].includes(previousDecisionRun.dispatchPhase ?? '') &&
          ['not_dispatched', 'settled'].includes(previousDecisionRun.nativeEffectsState ?? ''))),
    )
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
    composerImages.length > 0
  const workingIssues = backgroundIssues.filter((issue) => issue.phase === 'background_working')
  const waitingBackgroundIssue =
    queueEnabled &&
    queuedInput?.state === 'queued' &&
    workingIssues.length === 1 &&
    workingIssues[0]?.action === 'none'
      ? workingIssues[0]
      : undefined
  const stoppingBackgroundAgent =
    !respondingAgentId && stopping
      ? (backgroundIssues.find((issue) => issue.phase === 'background_stopping')?.agentId ??
        backgroundStopIssue?.agentId)
      : undefined
  const stoppingBackgroundInQueue = Boolean(
    queuedInput &&
    queuedInput.state !== 'unknown' &&
    queuedInput.state !== 'dispatching' &&
    stoppingBackgroundAgent,
  )
  const queuedBackgroundAgent = stoppingBackgroundInQueue
    ? stoppingBackgroundAgent
    : waitingBackgroundIssue?.agentId
  const feedbackDraft = Boolean(
    unfinishedTask &&
    (composerContentReady ||
      draftComments.length ||
      history.draftPage?.hasMore ||
      history.draftPage?.hasEarlier ||
      composerImages.length ||
      commentEditor?.body.trim()),
  )
  const commentDraftId = commentEditor?.draftId

  const defaultRecipient =
    unfinishedTask && !composerPrefix.pact
      ? collaborationActor(unfinishedTask, 'reply')
      : session.settings.lead.agentId
  const primaryName = agentName(activePair[0])
  const availableMentionOptions = useMemo(
    () => buildMentionOptions(session.settings.roles, isSideChat, t),
    [session.settings.roles, isSideChat, t],
  )
  const filteredMentionOptions = availableMentionOptions.filter((option) => {
    const allowed = option.token === '@Main' ? effectiveMainSyncEnabled : agentActionsEnabled
    if (!allowed) return false
    const queryText = (mentionQuery?.query ?? '').toLowerCase()
    if (!queryText) return mentionQuery?.atLineStart || !composerMention
    return (
      option.token.slice(1).toLowerCase().startsWith(queryText) ||
      option.label.toLowerCase().includes(queryText)
    )
  })
  const fileMentionSearch = useWorkspaceFileMentionSearch({
    open: Boolean(mentionQuery && visible && !composerDisabled && !inputTakeover),
    projectId: session.projectId,
    sessionId: session.id,
    query: mentionQuery?.query ?? '',
  })
  const totalMentionItems = filteredMentionOptions.length + fileMentionSearch.hits.length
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
      : `${mentionListId}-file-${clampedMentionIndex - filteredMentionOptions.length}`
    : undefined

  useEffect(() => {
    dismissedMention.current = undefined
    setMentionQuery(undefined)
    setActiveMentionIndex(0)
  }, [session.id])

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
      recordWorkspaceRecentFile(session.id, target.path)
      messageInteractionRef.current.onOpenProjectFile(target)
    },
    [session.id],
  )

  const { renderWorkspaceChanges } = useConversationWorkspaceChanges({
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

  const {
    transcriptRef,
    transcriptContentRef,
    messageListRef,
    queueDockRef,
    listOffset,
    rows,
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

  useLayoutEffect(() => {
    commentFocusRef.current.visible = visible
    if (!visible) commentFocusRef.current.cancel?.()
  }, [visible])

  useLayoutEffect(() => {
    const textarea = commentTextareaRef.current
    if (
      !commentDraftId ||
      !commentFocusRef.current.visible ||
      !textarea ||
      document.activeElement === textarea
    )
      return undefined
    const origin = document.activeElement
    let active = true
    let frame: number | undefined
    const detach = (): void => {
      document.removeEventListener('focusin', cancel, true)
      window.removeEventListener('blur', cancel)
      if (commentFocusRef.current.cancel === cancel) delete commentFocusRef.current.cancel
    }
    const cancel = (): void => {
      active = false
      detach()
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
    }
    commentFocusRef.current.cancel = cancel
    document.addEventListener('focusin', cancel, true)
    window.addEventListener('blur', cancel)
    frame = requestAnimationFrame(() => {
      if (!active) return
      active = false
      frame = undefined
      detach()
      if (
        commentTextareaRef.current !== textarea ||
        !commentFocusRef.current.visible ||
        !textarea.isConnected ||
        textarea.disabled ||
        textarea.readOnly ||
        document.activeElement !== origin ||
        textarea.closest('[inert], [hidden], [aria-hidden="true"]')
      )
        return
      for (let element: HTMLElement | null = textarea; element; element = element.parentElement) {
        const style = getComputedStyle(element)
        if (style.display === 'none' || style.visibility === 'hidden') return
      }
      textarea.focus()
      if (document.activeElement === textarea)
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    })
    return cancel
  }, [commentDraftId, planPanelExpanded])

  const editorValue = useMemo<ComposerDocument>(
    () => ({
      text: composer,
      skills: composerSkills,
      mention: composerMention,
      route: composerRoute,
      returnedInputOperationId: composerReturnedInputOperationId,
    }),
    [composer, composerSkills, composerMention, composerRoute, composerReturnedInputOperationId],
  )
  const pactCommandHint = (() => {
    if (isSideChat || !composerPrefix.pact || composerPrefix.error) return undefined
    const activeRoles = resolveActiveRoles(session.settings.roles)
    const advisorRole = resolveAdvisorRole(activeRoles)
    const advisorLabel =
      (advisorRole
        ? localizeBuiltinAdvisorName(
            advisorRole.displayName,
            {
              roleId: advisorRole.id,
              roleSlug: advisorRole.slug,
              isBuiltin: advisorRole.isBuiltin,
            },
            t,
          )
        : undefined) ?? t('session_settings.builtin_advisor_name')
    const explicitRole = composerPrefix.roleSlug
      ? resolveRoleBySlug(activeRoles, composerPrefix.roleSlug)
      : undefined
    const explicitRoleLabel = explicitRole
      ? (localizeBuiltinAdvisorName(
          explicitRole.displayName,
          {
            roleId: explicitRole.id,
            roleSlug: explicitRole.slug,
            isBuiltin: explicitRole.isBuiltin,
          },
          t,
        ) ?? explicitRole.displayName)
      : undefined
    const inTaskReviewHint =
      composerPrefix.pact === 'review' &&
      unfinishedTask &&
      !unfinishedTask.ending &&
      isCollaborationOpenMode(unfinishedTask) &&
      (unfinishedTask.kind === 'plan' || unfinishedTask.kind === 'build')
    if (inTaskReviewHint) {
      if (explicitRole && explicitRoleLabel) {
        return t('conversation.hint.role_reviews_code_ro', {
          name: explicitRoleLabel,
          slug: explicitRole.slug,
        })
      }
      const taskRoles = resolveLegacyCompatibleTaskStageRoles(unfinishedTask)
      const taskPair: readonly [RuntimeAgentId, RuntimeAgentId] =
        unfinishedTask.owner !== unfinishedTask.reviewer
          ? [unfinishedTask.owner, unfinishedTask.reviewer]
          : [taskRoles.planAuthor, taskRoles.planReviewer]
      const fallbackReviewer = otherAgent(
        unfinishedTask.unreviewedCodeActor ??
          unfinishedTask.lastCodeActor ??
          collaborationActor(unfinishedTask, 'implement'),
        taskPair,
      )
      const fallbackLabel =
        advisorRole && advisorRole.agentId === fallbackReviewer
          ? advisorLabel
          : resolveSessionRoleLabel(
              session.settings,
              { agentId: fallbackReviewer },
              { preferAdvisor: true, t },
            )
      return t('conversation.hint.fallback_reviews_code', { label: fallbackLabel })
    }
    if (!composerPrefix.roleSlug) return undefined
    if (!explicitRole || !explicitRoleLabel) return undefined
    if (composerPrefix.pact === 'plan') {
      if (explicitRole.capability !== 'read_only') {
        return t('conversation.hint.plan_reviewer_ro', { slug: explicitRole.slug })
      }
      return t('conversation.hint.plan_draft_review', {
        name: explicitRoleLabel,
        slug: explicitRole.slug,
      })
    }
    return t('conversation.hint.role_reviews_code_ro', {
      name: explicitRoleLabel,
      slug: explicitRole.slug,
    })
  })()

  const dismissMentionMenu = (): void => {
    dismissedMention.current = mentionQuery
    setMentionQuery(undefined)
  }
  const updateMentionQuery = (text: string, cursor: number): void => {
    const next = mentionQueryAt(text, cursor)
    const dismissed = dismissedMention.current
    if (
      next &&
      dismissed &&
      next.start === dismissed.start &&
      next.end === dismissed.end &&
      next.query === dismissed.query
    )
      return
    dismissedMention.current = undefined
    setMentionQuery(next)
  }
  const acceptComposerDocument = (
    document: ComposerDocument,
    cursor: number,
    composing: boolean,
  ): boolean => {
    if (onComposerDocumentChange) {
      if (onComposerDocumentChange(document) === false) return false
    } else {
      onComposerChange(document.text)
      onComposerSkillsChange(document.skills)
      onComposerMentionChange(document.mention)
    }
    if (composing) {
      skillComposer.close()
      setMentionQuery(undefined)
      return true
    }
    skillComposer.update(document.text, cursor, document.skills)
    updateMentionQuery(document.text, cursor)
    setActiveMentionIndex(0)
    return true
  }
  const cursorChanged = (cursor: number): void => {
    const current = composerRef.current?.document() ?? editorValue
    skillComposer.update(current.text, cursor, current.skills)
    updateMentionQuery(current.text, cursor)
    setActiveMentionIndex(0)
  }
  const documentAfterEdits = (edits: ComposerEdit[]): ComposerDocument | undefined => {
    let next = composerRef.current?.document() ?? editorValue
    const nextChars =
      next.text.length +
      edits.reduce((sum, edit) => sum + edit.text.length - (edit.end - edit.start), 0)
    if (history.admitComposerEdit?.(nextChars) === false) return undefined
    for (const edit of edits.toSorted((a, b) => b.start - a.start))
      next = replaceComposerDocument(next, edit)
    return next
  }
  const updateComposer = (value: string, cursor: number, edits?: ComposerEdit[]): void => {
    try {
      const replacements = edits ?? [
        composerDifference((composerRef.current?.document() ?? editorValue).text, value),
      ]
      const next = documentAfterEdits(replacements)
      if (!next) return
      composerRef.current?.apply(next, { start: cursor, end: cursor }, replacements)
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.edit_failed'),
      )
    }
  }
  const chooseSkill = (entry: ComposerSkillOption): void => {
    const skillReplacement = skillComposer.choose(entry)
    if (!skillReplacement) return
    const current = composerRef.current?.document() ?? editorValue
    if (
      history.admitComposerEdit?.(
        current.text.length -
          (skillReplacement.end - skillReplacement.start) +
          skillReplacement.text.length,
      ) === false
    )
      return
    try {
      const next = replaceComposerDocument(current, skillReplacement)
      if (skillReplacement.skill)
        next.skills = [...next.skills, skillReplacement.skill].toSorted((a, b) => a.start - b.start)
      const cursor = skillReplacement.start + skillReplacement.text.length
      composerRef.current?.focus()
      composerRef.current?.apply(next, { start: cursor, end: cursor }, [skillReplacement])
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.skill_failed'),
      )
    }
  }

  const chooseMention = (option: MentionOption): void => {
    if (!mentionQuery) return
    const current = composerRef.current?.document() ?? editorValue
    const selectedMention = current.mention
    const overlaps =
      selectedMention &&
      mentionQuery.start < selectedMention.end &&
      mentionQuery.end > selectedMention.start
    const range = overlaps ? selectedMention : mentionQuery
    const suffix = current.text.slice(range.end)
    const needsSpace = suffix.length === 0 || !/^\s/u.test(suffix)
    const insertion = `${option.token}${needsSpace ? ' ' : ''}`
    const previewText = current.text.slice(0, range.start) + insertion + suffix
    const bindsLeadingRoute =
      option.route.type === 'main'
        ? isSideChat && /^[ \t]*@Main(?=\s|$)/iu.test(previewText)
        : option.route.type === 'role'
          ? parseComposerCommandPrefix(previewText, current.skills).roleSlug ===
            option.route.roleSlug
          : true
    const remove = bindsLeadingRoute && selectedMention && !overlaps ? selectedMention : undefined
    const start =
      range.start - (remove && remove.start < range.start ? remove.end - remove.start : 0)
    const edits: ComposerEdit[] = [{ start: range.start, end: range.end, text: insertion }]
    if (remove) edits.push({ start: remove.start, end: remove.end, text: '' })
    try {
      const nextDocument = documentAfterEdits(edits)
      if (!nextDocument) return
      if (bindsLeadingRoute) {
        nextDocument.mention = {
          route: option.route,
          token: option.token,
          start,
          end: start + option.token.length,
        }
        nextDocument.route = option.route
      }
      const cursor = start + insertion.length
      composerRef.current?.focus()
      composerRef.current?.apply(nextDocument, { start: cursor, end: cursor }, edits)
    } catch (editError) {
      composerRef.current?.refuseEdit(
        editError instanceof Error ? editError.message : t('conversation.composer.mention_failed'),
      )
      return
    }
    setMentionQuery(undefined)
    setActiveMentionIndex(0)
  }

  const { chooseFileMention, triggerMentionButton } = useComposerWorkspaceActions({
    sessionId: session.id,
    composerRef,
    editorValue,
    composerDisabled,
    inputTakeover,
    mentionQuery,
    dismissMentionMenu,
    clearMentionMenu: () => {
      setMentionQuery(undefined)
      setActiveMentionIndex(0)
    },
    documentAfterEdits,
    onNotice,
    t,
  })

  const submitAnswers = async (): Promise<void> => {
    if (!decisionReply || questionDisabled || !decisionAnswersReady) return
    const submittedKey = decisionKey
    const sent = await onSend('', [], undefined, undefined, decisionReply)
    if (sent) setAnsweredDecisionKey(submittedKey)
    refreshTaskPlan()
  }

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
    hasImages: composerImages.length > 0,
    hasReturnedOrSavedInput: Boolean(
      composerReturnedInputOperationId ||
      returnedInput?.state === 'installed' ||
      composerUserInformation,
    ),
    hasUnsavedCommentEditor: Boolean(commentEditor?.body.trim()),
    getComposerDocument: () => composerRef.current?.document() ?? editorValue,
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
  const showSend = !showStop || hasDraft || Boolean(reviewRepair.activeReviewSelection)

  const submit = async (): Promise<void> => {
    if (inputTakeover) return
    const document = composerRef.current?.document() ?? editorValue
    const prefix = parseComposerCommandPrefix(document.text, document.skills)
    if (isSideChat && (prefix.pact || prefix.btw)) {
      onNotice(t('conversation.composer.commands_main_only'))
      return
    }
    const { route: effectiveRoute, sendRoute } = resolveComposerRoute(document, defaultRecipient, {
      allowMainRoute: isSideChat,
      secondaryAgentId: activePair[1],
      roles: session.settings.roles,
    })
    if (effectiveRoute.type === 'all' || sendRoute?.type === 'all') {
      onNotice(t('conversation.skill.retired_all'))
      return
    }
    if (!isSideChat && reviewRepair.activeReviewSelection) {
      await reviewRepair.submitStagedReviewFix(document)
      return
    }
    if (!isSideChat && prefix.btw && !prefix.error) {
      if (btwSubmitting || commonComposerBlocked || !onOpenBtwSideChat) return
      if (decisionReply) {
        onNotice(t('conversation.composer.btw_reply_first'))
        return
      }
      if (
        composerReturnedInputOperationId ||
        returnedInput?.state === 'installed' ||
        queue?.returnedInput?.operationId ||
        composerUserInformation
      ) {
        onNotice(t('conversation.composer.btw_clear_saved'))
        return
      }
      if (composerImages.length > 0 || draftComments.length > 0) {
        onNotice(t('conversation.composer.btw_remove_attachments'))
        return
      }
      const btwDraft = extractBtwSideChatDraft(document)
      if (!btwDraft) return
      const submittedRevision = composerRevision
      setBtwSubmitting(true)
      try {
        const opened = await onOpenBtwSideChat(btwDraft)
        if (opened) {
          if (onClearSubmittedDraft) onClearSubmittedDraft(submittedRevision)
          else if (onComposerDocumentChange) onComposerDocumentChange({ text: '', skills: [] })
          else onComposerChange('')
          skillComposer.close()
          setMentionQuery(undefined)
        }
      } finally {
        setBtwSubmitting(false)
      }
      return
    }
    if (isSideChat && effectiveRoute.type === 'main') {
      if (mainSyncComposerBlocked || !onSyncToMain) return
      const syncDraft = extractMainSyncDraft(document)
      const trimmedLead = syncDraft.text.length - syncDraft.text.trimStart().length
      const syncContent = syncDraft.text.trim()
      if (
        syncContent.length === 0 &&
        composerImages.length === 0 &&
        draftComments.length === 0 &&
        !history.draftPage?.hasMore &&
        !history.draftPage?.hasEarlier
      ) {
        onNotice(t('conversation.composer.write_before_main'))
        return
      }
      const shiftedSkills = syncDraft.skills.map((entry) =>
        Object.assign({}, entry, {
          start: entry.start - trimmedLead,
          end: entry.end - trimmedLead,
        }),
      )
      const syncValidation = validateSideChatMainSyncContent(syncContent, shiftedSkills)
      if (!syncValidation.ok) {
        onNotice(syncValidation.message)
        return
      }
      const receipt = await onSyncToMain(
        syncContent,
        draftComments.map((comment) => comment.id),
        shiftedSkills,
      )
      if (receipt) {
        setLastMainSync({ sideChatId: session.id, receipt })
        skillComposer.close()
        setMentionQuery(undefined)
      }
      return
    }
    if (responseInProgress && !queueEnabled && !unfinishedTask) return
    if (responseInProgress && queuedInput) {
      onNotice(t('conversation.composer.queue_full'))
      return
    }
    if (
      (!composerHasContent(document.text) &&
        draftComments.length === 0 &&
        composerImages.length === 0 &&
        !decisionAnswersReady) ||
      disabled
    )
      return
    resetScrollForSubmit()
    const removed = document.text.length - document.text.trimStart().length
    if (decisionReply && prefix.pact) {
      onNotice(t('conversation.composer.send_answers_before_command'))
      return
    }
    if (replacement) return
    const inTaskReview = Boolean(
      prefix.pact === 'review' &&
      unfinishedTask &&
      !unfinishedTask.ending &&
      isCollaborationOpenMode(unfinishedTask) &&
      (unfinishedTask.kind === 'plan' || unfinishedTask.kind === 'build'),
    )
    if (prefix.pact && unfinishedTask && !inTaskReview) {
      setReplacementFailed(false)
      setReplacement({
        sessionId: session.id,
        taskId: unfinishedTask.id,
        command: prefix.pact,
        draftToken: replacementDraftToken,
      })
      return
    }
    const submittedDecisionKey = decisionKey
    const targetRoute = sendRoute
    const sent = await onSend(
      document.text,
      draftComments.map((comment) => comment.id),
      targetRoute,
      document.skills.map((entry) =>
        Object.assign({}, entry, { start: entry.start - removed, end: entry.end - removed }),
      ),
    )
    if (sent) {
      setAnsweredDecisionKey(submittedDecisionKey)
      refreshTaskPlan()
      skillComposer.close()
      setMentionQuery(undefined)
    } else if (decisionReply) refreshTaskPlan()
  }

  const cancelReplacement = (): void => {
    replacementAttempt.current = undefined
    replacementRestoreFocus.current = true
    setReplacementFailed(false)
    setReplacement(undefined)
  }
  const confirmReplacement = async (): Promise<void> => {
    const task = replacementTask
    if (
      !replacement ||
      !task ||
      replacementBusy ||
      disabled ||
      inputTakeover ||
      queuedInput ||
      sending
    )
      return
    setReplacementBusy(true)
    setReplacementFailed(false)
    try {
      const document = composerRef.current?.document() ?? editorValue
      const prefix = parseComposerCommandPrefix(document.text, document.skills)
      if (prefix.pact !== replacement.command || replacement.draftToken !== replacementDraftToken) {
        cancelReplacement()
        return
      }
      replacementAttempt.current ??= { taskId: task.id, revision: task.revision }
      const removed = document.text.length - document.text.trimStart().length
      const { sendRoute } = resolveComposerRoute(document, defaultRecipient, {
        secondaryAgentId: activePair[1],
        roles: session.settings.roles,
      })
      const sent = await onSend(
        document.text,
        draftComments.map((comment) => comment.id),
        sendRoute,
        document.skills.map((entry) =>
          Object.assign({}, entry, { start: entry.start - removed, end: entry.end - removed }),
        ),
        undefined,
        replacementAttempt.current,
      )
      if (sent) {
        replacementAttempt.current = undefined
        setReplacement(undefined)
        refreshTaskPlan()
        skillComposer.close()
        setMentionQuery(undefined)
      } else {
        setReplacementFailed(true)
        refreshTaskPlan()
      }
    } finally {
      setReplacementBusy(false)
    }
  }

  const returnQueueMessageToComposer = async (restore: boolean): Promise<boolean> => {
    const restored = await (restore
      ? queueActions?.restoreReturned()
      : queueActions?.returnToComposer())
    if (restored) {
      setCommentEditor(undefined)
      setMentionQuery(undefined)
      skillComposer.close()
      composerRef.current?.focus()
    }
    return Boolean(restored)
  }

  const createMessageComment = useCallback(
    async (selection: {
      messageId: string
      startOffset: number
      endOffset: number
      quote: string
    }): Promise<void> => {
      const { snapshot: current, messageMeta } = messageInteractionRef.current
      if (recoveryLocked) return
      const message = current?.messages.find((candidate) => candidate.id === selection.messageId)
      if (!message || messageMeta?.[message.id]?.oversized) return
      const contentHash = await sha256Hex(message.content)
      setCommentEditor({
        draftId: crypto.randomUUID(),
        anchor: {
          type: 'message',
          messageId: selection.messageId,
          contentHash,
          textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
          startOffset: selection.startOffset,
          endOffset: selection.endOffset,
          quote: selection.quote,
        },
        quote: selection.quote,
        body: '',
      })
    },
    [recoveryLocked],
  )
  const handleCreateMessageComment = useCallback(
    (selection: Parameters<typeof createMessageComment>[0]): void => {
      void createMessageComment(selection)
    },
    [createMessageComment],
  )
  const handleCreatePlanComment = useCallback(
    (selection: PlanTextSelection | ReportTextSelection): void => {
      const ownerSessionId = session.id
      const current = messageInteractionRef.current
      if (recoveryLocked || current.snapshot?.session.id !== ownerSessionId) return
      void (
        selection.contentHash
          ? Promise.resolve(selection.contentHash)
          : sha256Hex(selection.content)
      ).then((contentHash) => {
        if (messageInteractionRef.current.snapshot?.session.id !== ownerSessionId) return undefined
        setCommentEditor({
          draftId: crypto.randomUUID(),
          anchor: {
            type: 'message',
            messageId: selection.messageId,
            ...('plan' in selection ? { plan: selection.plan } : { report: selection.report }),
            contentHash,
            textBasis: selection.textBasis ?? MESSAGE_ANCHOR_TEXT_BASIS,
            startOffset: selection.startOffset,
            endOffset: selection.endOffset,
            quote: selection.quote,
          },
          quote: selection.quote,
          body: '',
        })
        return undefined
      })
    },
    [session.id, recoveryLocked],
  )

  const onForkSessionStartedRef = useRef(onForkSessionStarted)
  onForkSessionStartedRef.current = onForkSessionStarted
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
    isSideChat,
    latestRun,
    activeRun,
    resolvedComposerRoute,
  })
  const loopBreaker = useLoopBreakerControl({
    sessionId: session.id,
    snapshotState: snapshot?.loopBreaker,
    onNotice,
  })
  const appendTerminalDraftRef = useRef<AppendTerminalDraftHandler>(() => 'locked')
  useLayoutEffect(() => {
    appendTerminalDraftRef.current = (block, options) =>
      appendTextToComposerEditor(
        composerRef.current,
        block,
        !composerDisabled && !inputTakeover,
        options,
      )
  }, [composerDisabled, inputTakeover])
  useEffect(() => {
    if (!onRegisterAppendTerminalDraft) return undefined
    const forward: AppendTerminalDraftHandler = (block, options) =>
      appendTerminalDraftRef.current(block, options)
    onRegisterAppendTerminalDraft(forward)
    return () => onRegisterAppendTerminalDraft(undefined)
  }, [onRegisterAppendTerminalDraft])
  const latestForkableMessageId = findLatestForkableMessageId({
    isSideChat,
    canFork: Boolean(onForkSessionCreated),
    forkBlocked: snapshot?.forkBlocked,
    busy: sending || stopping || responseInProgress || loading,
    hasNewer: Boolean(history.window?.hasNewer),
    messages: snapshot?.messages,
    runsById,
  })

  const saveComment = async (): Promise<void> => {
    if (!commentEditor?.body.trim() || disabled || savingComment) return
    const submitted =
      pendingCommentSave.current?.draftId === commentEditor.draftId
        ? pendingCommentSave.current
        : commentEditor
    pendingCommentSave.current = submitted
    const requestedSessionId = session.id
    setSavingComment(true)
    try {
      const saveInput = submitted.commentId
        ? {
            mode: 'edit' as const,
            requestId: submitted.draftId,
            sessionId: session.id,
            commentId: submitted.commentId,
            body: submitted.body,
          }
        : submitted.anchor.type === 'unavailable' || submitted.anchor.type === 'cutoff_message'
          ? undefined
          : {
              mode: 'create' as const,
              requestId: submitted.draftId,
              sessionId: session.id,
              commentId: submitted.draftId,
              body: submitted.body,
              anchor: submitted.anchor,
            }
      if (!saveInput) return
      const saved = await onSaveCommentDraft(saveInput)
      if (
        typeof saved === 'object' &&
        requestedSessionId === messageInteractionRef.current.snapshot?.session.id
      ) {
        pendingCommentSave.current = undefined
        setCommentEditor((current) =>
          current?.draftId === submitted.draftId
            ? { ...current, draftId: crypto.randomUUID() }
            : current,
        )
      } else if (
        commentDraftSaveSucceeded(saved) &&
        requestedSessionId === messageInteractionRef.current.snapshot?.session.id
      ) {
        pendingCommentSave.current = undefined
        setCommentEditor((current) =>
          current?.draftId === submitted.draftId
            ? current.body === submitted.body
              ? undefined
              : {
                  ...current,
                  draftId: crypto.randomUUID(),
                  commentId:
                    typeof saved === 'string' ? saved : (submitted.commentId ?? submitted.draftId),
                }
            : current,
        )
      }
    } finally {
      setSavingComment(false)
    }
  }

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
      onEditComment={(comment) =>
        setCommentEditor({
          commentId: comment.id,
          draftId: crypto.randomUUID(),
          anchor: comment.anchor,
          quote: comment.anchor.quote,
          body: comment.body,
        })
      }
      onOpenComment={onOpenComment}
      onRemoveCommentDraft={onRemoveCommentDraft}
    />
  )

  const awaitingDelegation = !isSideChat
    ? snapshot?.delegations?.find((entry) => entry.status === 'awaiting_approval')
    : undefined
  const awaitingDelegationRole = awaitingDelegation
    ? resolveRoleById(session.settings.roles, awaitingDelegation.targetRoleId)
    : undefined

  return (
    <RichPreviewProvider
      session={session}
      cacheVersion={snapshot?.runs.length}
      onExpandPreview={onExpandPreview}
      suspended={nativePresentationSuspended}
    >
      <main className="@container/conversation flex h-full min-h-0 flex-col">
        {planPanelHost
          ? createPortal(
              <CurrentPlanPanel
                expanded={planPanelExpanded}
                onExpandedChange={onPlanPanelExpandedChange}
                comments={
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
                plan={
                  planSourceKey
                    ? planSourcePreview?.key === planSourceKey
                      ? planSourcePreview.plan
                      : undefined
                    : planningTask?.planReference && currentPlan?.source
                      ? {
                          taskId: planningTask.id,
                          runId: currentPlan.source.runId,
                          messageId: currentPlan.source.messageId,
                          version: planningTask.planVersion,
                          author:
                            planningTask.planReference.author ??
                            planningTask.planAuthor ??
                            collaborationActor(planningTask, 'plan'),
                          content: '',
                          document: planningTask.planReference.document,
                          sessionId: session.id,
                          status: resolvePlanStatusLabel(planningTask, currentPlan.planSync, t),
                          statusTone: resolvePlanStatusTone(planningTask, currentPlan.planSync),
                        }
                      : undefined
                }
                source={Boolean(planSourceKey)}
                latestVersion={latestPlanVersion}
                onOpenLatest={showCurrentPlan}
                onPlanReady={handlePanelPlanReady}
                onRevealApplied={handlePlanRevealApplied}
                loading={
                  planSourceKey
                    ? planSourcePreview?.key !== planSourceKey
                    : !currentPlan || currentPlan.sessionId !== session.id
                }
                error={
                  planSourceKey
                    ? planSourcePreview?.key === planSourceKey
                      ? planSourcePreview.error
                      : undefined
                    : currentPlan?.sessionId === session.id
                      ? currentPlan.error
                      : undefined
                }
                onClose={handleClosePlanPanel}
                onRetry={refreshTaskPlan}
                onOpenProjectFile={openProjectFile}
                onCreatePlanComment={
                  recoveryLocked || inputTakeover ? undefined : handleCreatePlanComment
                }
              />,
              planPanelHost,
            )
          : null}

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

        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- The focusable Transcript region uses native wheel and keyboard scrolling. */}
        <section
          ref={transcriptRef}
          data-pact-transcript
          data-pact-transcript-scroll
          // Keyboard focus lets PageUp/PageDown/Home/End operate the scroll region.
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          aria-label={t('conversation.transcript.aria')}
          className="min-h-0 flex-1 overflow-auto px-section pt-5 pb-8 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
          style={{ overflowAnchor: 'none' }}
          onFocusCapture={handleTranscriptFocusCapture}
          onBlurCapture={handleTranscriptBlurCapture}
          onPointerDown={handleTranscriptPointerDown}
          onWheel={handleTranscriptWheel}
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

            {loading && !snapshot ? (
              <div className="space-y-group" aria-busy="true">
                <div className="h-20 animate-pulse rounded-2xl bg-surface-muted" />
                <div className="ml-auto h-16 w-3/4 animate-pulse rounded-2xl bg-surface-muted" />
              </div>
            ) : rows.length ? (
              <ol
                ref={messageListRef}
                data-pact-virtual-transcript
                aria-busy={history.loadingPage}
                data-pact-resident-message-count={
                  (snapshot?.messages.length ?? 0) + (history.window?.runContexts?.length ?? 0)
                }
                data-pact-oldest-sequence={
                  history.window
                    ? conversationWindowStartOrder(history.window)?.sequence
                    : undefined
                }
              >
                {virtualRows.map((virtualRow, position) => {
                  const row = rows[virtualRow.index]!
                  const nextRow = rows[virtualRow.index + 1]
                  const { paddingClass, compactHoverSlot } = transcriptRowSpacing(
                    row,
                    nextRow,
                    runsById,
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
                        aria-posinset={virtualRow.index + 1}
                        aria-setsize={-1}
                        className={paddingClass}
                      >
                        <EditorialMessageItem
                          row={row}
                          rows={rows}
                          compactBottom={compactHoverSlot}
                          session={session}
                          snapshot={snapshot}
                          history={history}
                          isSideChat={isSideChat}
                          activeRun={activeRun}
                          latestRun={latestRun}
                          runsById={runsById}
                          activitiesByRun={activitiesByRun}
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
                          canFork={Boolean(onForkSessionCreated)}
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
                          onOpenSideChat={onOpenSideChat}
                          resolveSideChatTitle={resolveSideChatTitle}
                          onOpenComment={onOpenComment}
                          onOpenGallery={openMessageGallery}
                          onOpenRecordedPlan={openRecordedPlan}
                          onReportReady={handlePlanReady}
                          onViewSavedResponse={viewSavedResponse}
                          onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
                          renderWorkspaceChanges={renderWorkspaceChanges}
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
              <div className="my-auto py-spacious text-center">
                <MessageSquareText
                  aria-hidden="true"
                  className="mx-auto size-9 text-tertiary"
                  strokeWidth={1.5}
                />
                <h2 className="mt-section text-subtitle font-medium text-primary">
                  {isSideChat
                    ? sideChatSettingsState === 'loading'
                      ? t('conversation.empty.loading_side_chat')
                      : sideChatSettingsState === 'error'
                        ? t('conversation.empty.side_chat_generic')
                        : t('conversation.empty.ask_agent', { agent: primaryName })
                    : t('conversation.empty.start_lead')}
                </h2>
                <p className="mx-auto mt-1 max-w-[46ch] text-caption leading-relaxed text-secondary">
                  {isSideChat
                    ? t('conversation.empty.side_chat_hint')
                    : t('conversation.empty.main_hint')}
                </p>
              </div>
            )}

            {snapshot?.forkOperation && !snapshot.forkOperation.ready ? (
              <NativeForkRecovery operation={snapshot.forkOperation} />
            ) : null}
            {nativeRequests
              .filter(({ request }) => !request.kind || request.kind === 'approval')
              .map(({ agentId, request }) => (
                <NativePermissionCard
                  key={request.id}
                  request={request}
                  operationId={request.operationId!}
                  agentId={agentId}
                  onRespond={onRespondNativePermission}
                />
              ))}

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
                  onClick={() => void loadLatest()}
                >
                  {t('side_chats.retry')}
                </button>
              </div>
            ) : null}

            {history.readError ? (
              <p className="mt-group flex items-center gap-2 text-caption text-danger" role="alert">
                <span>{history.readError}</span>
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
        </section>

        <ComposerIsland
          session={session}
          snapshot={snapshot}
          history={history}
          visible={visible}
          isSideChat={isSideChat}
          platform={platform}
          planPanelExpanded={planPanelExpanded}
          nativePresentationSuspended={nativePresentationSuspended}
          visibleSessionIssues={visibleSessionIssues}
          queuedBackgroundAgent={queuedBackgroundAgent}
          stoppingBackgroundAgent={stoppingBackgroundAgent}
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
          hasDraft={hasDraft}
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
          choosingImages={choosingImages}
          composerMention={composerMention}
          composerReturnedInputOperationId={composerReturnedInputOperationId}
          editorValue={editorValue}
          pactCommandHint={pactCommandHint}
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
          onRebuildNativeContext={onRebuildNativeContext}
          onCheckNativeContext={onCheckNativeContext}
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
          onOpenSessionSettings={onOpenSessionSettings}
          onInputHeightDelta={handleInputHeightDelta}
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
            awaitingDelegation && onRespondRoleDelegation ? (
              <DelegationProposalBar
                delegation={awaitingDelegation}
                role={awaitingDelegationRole}
                disabled={!agentActionsEnabled || recoveryLocked || stopping}
                onRespond={onRespondRoleDelegation}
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
          usageTargetRoleId={sessionUsage.targetRoleId}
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

        {replacement && replacementTask ? (
          <TaskReplacementConfirmation
            task={replacementTask}
            command={replacement.command}
            running={responseInProgress}
            actor={respondingAgentId ?? collaborationActor(replacementTask, replacementTask.stage)}
            actorLabel={
              respondingRoleLabel ??
              resolveSessionRoleLabel(
                session.settings,
                { agentId: collaborationActor(replacementTask, replacementTask.stage) },
                {
                  preferAdvisor:
                    replacementTask.stage === 'plan_review' ||
                    replacementTask.stage === 'code_review',
                  t,
                },
              )
            }
            summary={replacementDetails?.summary}
            unreviewedChanges={replacementDetails?.unreviewedChanges ?? false}
            busy={replacementBusy}
            disabled={disabled || inputTakeover || Boolean(queuedInput) || sending}
            suspended={nativePresentationSuspended || inputTakeover || !visible}
            error={
              replacementFailed ? error || t('conversation.replacement.start_failed') : undefined
            }
            onCancel={cancelReplacement}
            onConfirm={() => void confirmReplacement()}
          />
        ) : null}

        {forkPoint?.sourceSessionId === session.id && onForkSessionCreated ? (
          <SessionForkDialog
            key={`${forkPoint.sourceSessionId}:${forkPoint.messageId}`}
            sourceSessionId={forkPoint.sourceSessionId}
            messageId={forkPoint.messageId}
            onClose={() => setForkPoint(undefined)}
            onCreated={(change, enter) =>
              forkPoint.opening
                ? onForkSessionCreated(change, enter, forkPoint.opening)
                : onForkSessionCreated(change, enter)
            }
            suspended={nativePresentationSuspended}
          />
        ) : null}

        {gallery ? (
          <ImageGallery
            key={gallery.initialId}
            sessionId={session.id}
            images={gallery.images}
            initialId={gallery.initialId}
            onClose={() => setGallery(undefined)}
            suspended={nativePresentationSuspended}
          />
        ) : null}
      </main>
    </RichPreviewProvider>
  )
}
