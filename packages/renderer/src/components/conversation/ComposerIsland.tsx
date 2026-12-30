/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Composer autocomplete follows the ARIA listbox pattern; native select/options cannot insert inline Mention tokens. */
import {
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  CornerUpLeft,
  ImagePlus,
  Info,
  ListEnd,
  LoaderCircle,
  Lock,
  Square,
  TriangleAlert,
  X,
} from 'lucide-react'
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import type { ConversationImage } from '@pact/contracts/images'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type AnchoredComment,
  type CollaborationSession,
  type ConversationMentionHit,
  type LoopBreakerActionInput,
  type LoopBreakerState,
  type NativeInputRespond,
  type NativePermissionDecision,
  type RuntimeAgentId,
  type SessionBindWorktreeTarget,
  type SessionLeadModelSaveInput,
  type SessionPermissionSaveInput,
  type SessionSpeedSaveInput,
  type SessionUsageSnapshot,
  type SideChatSyncMainReceipt,
  type TerminalSummary,
  type WorkspaceFileSearchHit,
} from '@pact/contracts'

import type { ComposerEditorHandle } from './ComposerEditor'
import type { ComposerConversationAttachmentDraft } from './conversation-draft-helpers'
import type { ConversationViewProjection, nativeInputRequests } from './conversation-window'
import type { DraftImage } from './image-client'
import type { ProjectFileTarget } from './MessageMarkdown'
import type {
  ComposerTerminalAttachmentDraft,
  ConversationComposerMention,
  ConversationFlow,
  ConversationHistoryControls,
  DecisionReplyContext,
} from './useConversation'
import type { ComposerEdit, ComposerSkillOption, useSkillComposer } from './useSkillComposer'

import { useI18n } from '../../i18n/LocaleProvider'
import { InputReplacement } from '../ui/InputReplacement'
import { ScrollArea } from '../ui/ScrollArea'
import { CollaborationQuestionCard } from './CollaborationQuestionCard'
import { extractComposerFileMentions, type ComposerDocument } from './composer-document'
import {
  ComposerCleanBriefStrip,
  ComposerQuoteChipBar,
  type ComposerQuoteChip,
  type ComposerReadOnlyThreadControl,
} from './ComposerCleanBriefStrip'
import { ComposerEditor } from './ComposerEditor'
import { ComposerMentionPopover, type ComposerMentionMode } from './ComposerMentionPopover'
import { ComposerRoleStrip } from './ComposerRoleStrip'
import {
  agentName,
  CONVERSATION_WIDTH,
  resolveComposerIdlePlaceholder,
  resolveSessionRoleLabel,
  speakerCrestClasses,
  type MentionOption,
  type MentionQuery,
} from './conversation-view-helpers'
import { ComposerConversationChips } from './ConversationAttachments'
import { ConversationImages } from './ConversationImages'
import { isMildLoopBreakerState, LoopBreakerBar } from './LoopBreakerBar'
import { NativeInputCard } from './NativeInputCard'
import { PermissionMenu } from './PermissionMenu'
import { ProjectContextMenu } from './ProjectContextMenu'
import { QueueMessageBar } from './QueueMessageBar'
import {
  formatReviewRepairScopeLabel,
  formatReviewRepairSendLabel,
  type ReviewRepairSelection,
} from './ReviewFindingsCard'
import { RunProgressChecklistDock } from './RunProgressChecklist'
import { SessionUsageControl } from './SessionUsageControl'
import { SessionWarningCard } from './SessionWarningCard'
import { SpeedMenu } from './SpeedMenu'
import { ComposerTerminalChips } from './TerminalAttachments'
import { hasDecisionAnswers } from './useConversation'

export {
  CommentDraftChips,
  CommentEditorCard,
  type CommentEditorState,
} from './ComposerCommentDrafts'

export interface ArchiveRestoreAction {
  recreateWorktree: boolean
  busy: boolean
  error?: string | undefined
  onRestore: () => void
}

export interface ComposerIslandProps {
  archiveRestore?: ArchiveRestoreAction | undefined
  session: CollaborationSession
  snapshot?: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  visible: boolean
  isSideChat: boolean
  platform?: string | undefined
  planPanelExpanded: boolean
  nativePresentationSuspended: boolean
  visibleSessionIssues?: ConversationViewProjection['sessionIssues']
  stoppingBackgroundRunId?: string | undefined
  stoppingBackgroundInQueue: boolean
  waitingBackgroundIssue?:
    | NonNullable<ConversationViewProjection['sessionIssues']>['agents'][number]
    | undefined
  activeRun?: AgentRun | undefined
  latestRun?: AgentRun | undefined
  runsById: ReadonlyMap<string, AgentRun>
  activePair?: readonly [RuntimeAgentId, RuntimeAgentId] | undefined
  respondingAgentId?: RuntimeAgentId | undefined
  responseInProgress: boolean
  continuationBlocked: boolean
  agentActionsEnabled: boolean
  effectiveMainSyncEnabled: boolean
  sideChatSettingsState?: 'loading' | 'error' | undefined
  composerDisabled: boolean
  disabled: boolean
  commonComposerBlocked: boolean
  mainSyncComposerBlocked: boolean
  recoveryLocked: boolean
  sending: boolean
  stopping: boolean
  showStop: boolean
  stopLabel: string
  showSend: boolean
  hasDraft: boolean
  isBtwReady: boolean
  btwSubmitting: boolean
  isMainRoute: boolean
  hasUnfinishedTask: boolean
  hasReplacement: boolean
  queueEnabled: boolean
  canSteerQueuedInput: boolean
  steerUnavailableReason: string
  inputTakeover: boolean
  decisionTakeover: boolean
  decisionSource?:
    | {
        runId: string
        actor?: RuntimeAgentId | undefined
        messageId?: string | undefined
      }
    | undefined
  decisionKey?: string | undefined
  decisionReply?: DecisionReplyContext | undefined
  decisionAnswersReady: boolean
  inputGateState?: string | undefined
  incompleteCanAnswer: boolean
  questionDisabled: boolean
  planRecovery?: { runId: string } | undefined
  nativeRequests: ReadonlyArray<ReturnType<typeof nativeInputRequests>[number]>
  nativeQuestions: ReadonlyArray<ReturnType<typeof nativeInputRequests>[number]>
  nativeInputDrafts: ConversationFlow['nativeInputDrafts']
  composer: string
  composerImages: readonly DraftImage[]
  composerTerminals?: readonly ComposerTerminalAttachmentDraft[] | undefined
  composerConversations?: readonly ComposerConversationAttachmentDraft[] | undefined
  projectTerminals?: readonly TerminalSummary[] | undefined
  choosingImages: boolean
  composerMention?: ConversationComposerMention | undefined
  composerReturnedInputOperationId?: string | undefined
  composerQueueReturnOperationId?: string | undefined
  editorValue: ComposerDocument
  pactCommandHint?: string | undefined
  handoffArriveKey?: string | number | undefined
  lastMainSync?: { sideChatId: string; receipt: SideChatSyncMainReceipt } | undefined
  draftComments: readonly AnchoredComment[]
  commentEditorView: ReactNode
  commentDraftsView: ReactNode
  skillComposer: ReturnType<typeof useSkillComposer>
  skillMenuOpen: boolean
  activeSkillId?: string | undefined
  mentionQuery?: MentionQuery | undefined
  mentionMode?: ComposerMentionMode | undefined
  showFilesEntry?: boolean | undefined
  showConversationsEntry?: boolean | undefined
  filteredMentionOptions: readonly MentionOption[]
  filteredTerminalMentions?: readonly TerminalSummary[] | undefined
  fileMentionHits?: readonly WorkspaceFileSearchHit[] | undefined
  fileMentionsLoading?: boolean | undefined
  fileMentionsStale?: boolean | undefined
  fileMentionsSettled?: boolean | undefined
  fileMentionsFailed?: boolean | undefined
  fileSearchQuery?: string | undefined
  activeFileIndex?: number | undefined
  mentionedFilePaths?: ReadonlySet<string> | undefined
  conversationSearchQuery?: string | undefined
  conversationCurrentProjectHits?: readonly ConversationMentionHit[] | undefined
  conversationOtherProjectHits?: readonly ConversationMentionHit[] | undefined
  conversationSearchLoading?: boolean | undefined
  conversationSearchStale?: boolean | undefined
  conversationSearchSettled?: boolean | undefined
  conversationSearchFailed?: boolean | undefined
  activeConversationIndex?: number | undefined
  mentionListOpen: boolean
  mentionListId: string
  activeMentionIndex: number
  activeMentionId?: string | undefined
  sessionSettingsSaving?: boolean | undefined
  queueDockRef: React.RefObject<HTMLDivElement | null>
  composerRef: React.RefObject<ComposerEditorHandle | null>
  onStopBackground?:
    | ((target: import('@pact/contracts').BackgroundStopTarget) => Promise<boolean>)
    | undefined
  onOpenSetup?: (() => void) | undefined
  onReturnQueueMessageToComposer: (restore: boolean) => Promise<boolean>
  onRespondNativeInput: (input: NativeInputRespond) => Promise<boolean>
  onNativeInputDraftChange: ConversationFlow['setNativeInputDraft']
  onSubmitAnswers: () => Promise<void>
  onRequestStop: () => Promise<boolean>
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  onOpenSkillDocument?:
    | ((skill: import('@pact/contracts').ComposerSkillSelection) => void)
    | undefined
  onNotice: (message: string) => void
  onAddComposerImages?: ConversationFlow['addComposerImages'] | undefined
  onChooseComposerImages?: ConversationFlow['chooseComposerImages'] | undefined
  onRemoveComposerImage?: ConversationFlow['removeComposerImage'] | undefined
  onOpenImageGallery: (images: readonly DraftImage[], image: ConversationImage) => void
  onAcceptComposerDocument: (
    document: ComposerDocument,
    cursor: number,
    composing: boolean,
  ) => boolean
  onCursorChanged: (cursor: number) => void
  onUpdateComposer: (value: string, cursor: number, edits?: ComposerEdit[]) => void
  onChooseSkill: (entry: ComposerSkillOption) => void
  onChooseMention: (option: MentionOption) => void
  onChooseTerminalMention?: ((terminal: TerminalSummary) => void) | undefined
  onChooseConversationMention?: ((hit: ConversationMentionHit) => void) | undefined
  onRemoveComposerTerminalAttachment?: ((terminalId: string) => void) | undefined
  onRemoveComposerConversationAttachment?: ((sessionId: string) => void) | undefined
  onFocusTerminal?: ((terminalId: string) => void) | undefined
  onChooseFileMention?: ((hit: WorkspaceFileSearchHit) => void) | undefined
  onTriggerMention?: (() => void) | undefined
  onEnterFilesMode?: (() => void) | undefined
  onExitFilesMode?: (() => void) | undefined
  onFileSearchQueryChange?: ((value: string) => void) | undefined
  onActiveFileIndexChange?: ((updater: number | ((index: number) => number)) => void) | undefined
  onRetryFileSearch?: (() => void) | undefined
  onEnterConversationsMode?: (() => void) | undefined
  onExitConversationsMode?: (() => void) | undefined
  onConversationSearchQueryChange?: ((value: string) => void) | undefined
  onActiveConversationIndexChange?:
    | ((updater: number | ((index: number) => number)) => void)
    | undefined
  onRetryConversationSearch?: (() => void) | undefined
  onDismissMentionMenu: (options?: { readonly restoreFocus?: boolean }) => void
  onClearMentionQuery: () => void
  onActiveMentionIndexChange: (updater: number | ((index: number) => number)) => void
  onSubmit: () => Promise<void>
  onOpenBtwSideChat?: ((draft: ComposerDocument) => Promise<boolean>) | undefined
  onSyncToMain?: ConversationFlow['syncToMain'] | undefined
  onViewMainMessage?: ((receipt: SideChatSyncMainReceipt) => void) | undefined
  onDismissMainSync: () => void
  onSaveSessionPermission?: ((input: SessionPermissionSaveInput) => Promise<boolean>) | undefined
  onSaveSessionSpeed?: ((input: SessionSpeedSaveInput) => Promise<boolean>) | undefined
  onSaveSessionLeadModel?: ((input: SessionLeadModelSaveInput) => Promise<boolean>) | undefined
  onOpenSessionSettings?: (() => void) | undefined
  onInputHeightDelta?: ((delta: number) => void) | undefined
  workspaceRecoveryRequired?: boolean | undefined
  recoveringWorkspace?: boolean | undefined
  onRecoverWorkspace?: (() => void) | undefined
  projectName?: string | undefined
  onBindWorktree?:
    | ((
        sessionId: string,
        target: SessionBindWorktreeTarget,
        options?: { dirtyTransferMode?: 'clean' | 'copy'; expectedMainHeadOid?: string },
      ) => Promise<boolean>)
    | undefined
  onRecreateWorktree?: ((sessionId: string) => Promise<void>) | undefined
  onArchiveSession?: ((sessionId: string) => void) | undefined
  onJumpToSession?: ((sessionId: string) => void) | undefined
  worktreeDelivery?:
    | {
        status?: import('@pact/contracts').WorktreeDeliveryStatus | undefined
        loading?: boolean | undefined
        error?: string | undefined
        actionsVerified?: boolean | undefined
        onRefresh?: (() => Promise<unknown>) | undefined
        onOpenModal: (
          mode: import('../project-file/WorktreeDeliveryBar').WorktreeDeliveryModalMode,
        ) => void
        onArchiveAndClean: () => void
      }
    | undefined
  onRespondNativePermission?: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
  activeReviewDock?: ReactNode
  delegationProposalBar?: ReactNode
  collaborationActionBar?: ReactNode
  leadHandoffBar?: ReactNode
  planRecoveryCard?: ReactNode
  runtimePreparation?: import('@pact/contracts').RuntimePreparation | undefined
  runtimeRecoveryBar?: ReactNode
  runtimeRecoveryAuthAgentIds?: ReadonlySet<RuntimeAgentId> | undefined
  reviewRepairSelection?: ReviewRepairSelection | undefined
  onClearReviewRepairSelection?: (() => void) | undefined
  fixSubmitting?: boolean | undefined
  sessionUsage?: SessionUsageSnapshot | undefined
  onRefreshSessionUsage?: (() => void) | undefined
  onForkFromUsage?: (() => void) | undefined
  loopBreaker?: LoopBreakerState | undefined
  hideMildLoopBreaker?: boolean | undefined
  suppressedCollaborationRunId?: string | undefined
  onRespondLoopBreaker?: ((input: LoopBreakerActionInput) => Promise<boolean>) | undefined
  readOnlyThreadControl?: ComposerReadOnlyThreadControl | undefined
  cleanBriefTargetRoleSlug?: string | undefined
  parallelReadOnlyRoleSlugs?: readonly string[] | undefined
  cleanBriefEnabled?: boolean | undefined
  onToggleCleanBrief?: (() => void) | undefined
  quoteChip?: ComposerQuoteChip | undefined
  onRemoveQuoteChip?: (() => void) | undefined
  remoteConnectionNotice?: React.ReactNode | undefined
  recoveryGeneration?: number | undefined
  operationError?: string | undefined
  onClearOperationError?: (() => void) | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
}

const EMPTY_FILE_MENTION_HITS: readonly WorkspaceFileSearchHit[] = []
const EMPTY_MENTIONED_FILE_PATHS: ReadonlySet<string> = new Set()
const EMPTY_TERMINAL_ATTACHMENTS: readonly ComposerTerminalAttachmentDraft[] = []
const EMPTY_CONVERSATION_ATTACHMENTS: readonly ComposerConversationAttachmentDraft[] = []
const EMPTY_CONVERSATION_HITS: readonly ConversationMentionHit[] = []
const EMPTY_PROJECT_TERMINALS: readonly TerminalSummary[] = []

export function ComposerIsland(props: ComposerIslandProps): React.JSX.Element {
  return props.archiveRestore || props.session.status === 'archived' ? (
    <ArchivedComposer archiveRestore={props.archiveRestore} />
  ) : (
    <InteractiveComposerIsland {...props} />
  )
}

function ArchivedComposer({
  archiveRestore,
}: Pick<ComposerIslandProps, 'archiveRestore'>): React.JSX.Element {
  const { t } = useI18n()
  return (
    <section className="mx-section mb-section flex shrink-0 flex-wrap items-center justify-between gap-group rounded-card border border-border bg-surface-raised px-section py-3 max-[699px]:mx-4 max-[699px]:mb-4 max-[699px]:px-4">
      <div className="min-w-0 flex-1 basis-48">
        <p className="font-medium text-primary">{t('conversation.archive.title')}</p>
        <p className="mt-1 text-caption text-secondary">
          {archiveRestore?.recreateWorktree
            ? t('conversation.archive.recreate_description')
            : t('conversation.archive.description')}
        </p>
        {archiveRestore?.error ? (
          <p role="alert" className="mt-1 text-caption text-danger">
            {archiveRestore.error}
          </p>
        ) : null}
      </div>
      {archiveRestore ? (
        <button
          type="button"
          onClick={archiveRestore.onRestore}
          disabled={archiveRestore.busy}
          className="pact-pressable min-h-9 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
        >
          {archiveRestore.busy
            ? t('conversation.archive.restoring')
            : archiveRestore.recreateWorktree
              ? t('conversation.archive.recreate')
              : t('conversation.archive.restore')}
        </button>
      ) : null}
    </section>
  )
}

function renderSendArrowIcon(
  spinning: boolean,
  sizeClass: string,
  arrowStroke: number,
): React.JSX.Element {
  return spinning ? (
    <LoaderCircle
      aria-hidden="true"
      className={`${sizeClass} animate-spin motion-reduce:animate-none`}
      strokeWidth={2}
    />
  ) : (
    <ArrowUp aria-hidden="true" className={sizeClass} strokeWidth={arrowStroke} />
  )
}

function InteractiveComposerIsland({
  session,
  snapshot,
  history,
  visible,
  isSideChat,
  platform,
  planPanelExpanded,
  nativePresentationSuspended,
  visibleSessionIssues,
  stoppingBackgroundRunId,
  stoppingBackgroundInQueue,
  waitingBackgroundIssue,
  activeRun,
  latestRun,
  runsById,
  respondingAgentId,
  responseInProgress,
  continuationBlocked,
  agentActionsEnabled,
  effectiveMainSyncEnabled,
  sideChatSettingsState,
  composerDisabled,
  disabled,
  commonComposerBlocked,
  mainSyncComposerBlocked,
  recoveryLocked,
  sending,
  stopping,
  showStop,
  stopLabel,
  showSend,
  hasDraft,
  isBtwReady,
  btwSubmitting,
  isMainRoute,
  hasUnfinishedTask,
  hasReplacement,
  queueEnabled,
  canSteerQueuedInput,
  steerUnavailableReason,
  inputTakeover,
  decisionTakeover,
  decisionSource,
  decisionKey,
  decisionReply,
  decisionAnswersReady,
  inputGateState,
  incompleteCanAnswer,
  questionDisabled,
  planRecovery,
  nativeRequests: _nativeRequests,
  nativeQuestions,
  nativeInputDrafts,
  composer,
  composerImages,
  composerTerminals = EMPTY_TERMINAL_ATTACHMENTS,
  composerConversations = EMPTY_CONVERSATION_ATTACHMENTS,
  projectTerminals = EMPTY_PROJECT_TERMINALS,
  choosingImages,
  composerMention,
  composerReturnedInputOperationId: _composerReturnedInputOperationId,
  composerQueueReturnOperationId,
  editorValue,
  pactCommandHint,
  handoffArriveKey,
  lastMainSync,
  draftComments,
  commentEditorView,
  commentDraftsView,
  skillComposer,
  skillMenuOpen,
  activeSkillId,
  mentionQuery,
  mentionMode = 'root',
  showFilesEntry = false,
  showConversationsEntry = false,
  filteredMentionOptions,
  filteredTerminalMentions = EMPTY_PROJECT_TERMINALS,
  fileMentionHits = EMPTY_FILE_MENTION_HITS,
  fileMentionsLoading = false,
  fileMentionsStale = false,
  fileMentionsSettled = false,
  fileMentionsFailed = false,
  fileSearchQuery = '',
  activeFileIndex = 0,
  mentionedFilePaths = EMPTY_MENTIONED_FILE_PATHS,
  conversationSearchQuery = '',
  conversationCurrentProjectHits = EMPTY_CONVERSATION_HITS,
  conversationOtherProjectHits = EMPTY_CONVERSATION_HITS,
  conversationSearchLoading = false,
  conversationSearchStale = false,
  conversationSearchSettled = false,
  conversationSearchFailed = false,
  activeConversationIndex = 0,
  mentionListOpen,
  mentionListId,
  activeMentionIndex,
  activeMentionId,
  sessionSettingsSaving,
  queueDockRef,
  composerRef,
  onStopBackground,
  onOpenSetup,
  onReturnQueueMessageToComposer,
  onRespondNativeInput,
  onNativeInputDraftChange,
  onSubmitAnswers,
  onRequestStop,
  onOpenProjectFile,
  onOpenSession,
  onOpenSkillDocument,
  onNotice,
  onAddComposerImages,
  onChooseComposerImages,
  onRemoveComposerImage,
  onOpenImageGallery,
  onAcceptComposerDocument,
  onCursorChanged,
  onUpdateComposer,
  onChooseSkill,
  onChooseMention,
  onChooseTerminalMention,
  onChooseConversationMention,
  onRemoveComposerTerminalAttachment,
  onRemoveComposerConversationAttachment,
  onFocusTerminal,
  onChooseFileMention,
  onTriggerMention,
  onEnterFilesMode,
  onExitFilesMode,
  onFileSearchQueryChange,
  onActiveFileIndexChange,
  onRetryFileSearch,
  onEnterConversationsMode,
  onExitConversationsMode,
  onConversationSearchQueryChange,
  onActiveConversationIndexChange,
  onRetryConversationSearch,
  onDismissMentionMenu,
  onClearMentionQuery,
  onActiveMentionIndexChange,
  onSubmit,
  onOpenBtwSideChat,
  onSyncToMain,
  onViewMainMessage,
  onDismissMainSync,
  onSaveSessionPermission,
  onSaveSessionSpeed,
  onSaveSessionLeadModel,
  onOpenSessionSettings,
  onInputHeightDelta,
  workspaceRecoveryRequired = false,
  recoveringWorkspace = false,
  onRecoverWorkspace,
  projectName,
  onBindWorktree,
  onRecreateWorktree,
  onArchiveSession,
  onJumpToSession,
  worktreeDelivery,
  activeReviewDock,
  delegationProposalBar,
  collaborationActionBar,
  leadHandoffBar,
  planRecoveryCard,
  runtimePreparation,
  runtimeRecoveryBar,
  runtimeRecoveryAuthAgentIds,
  reviewRepairSelection,
  onClearReviewRepairSelection,
  fixSubmitting = false,
  sessionUsage,
  onRefreshSessionUsage,
  onForkFromUsage,
  loopBreaker,
  hideMildLoopBreaker = false,
  suppressedCollaborationRunId,
  onRespondLoopBreaker,
  readOnlyThreadControl,
  cleanBriefTargetRoleSlug: propCleanBriefTargetRoleSlug,
  parallelReadOnlyRoleSlugs: propParallelReadOnlyRoleSlugs,
  cleanBriefEnabled: propCleanBriefEnabled = false,
  onToggleCleanBrief: propOnToggleCleanBrief,
  quoteChip: propQuoteChip,
  onRemoveQuoteChip: propOnRemoveQuoteChip,
  remoteConnectionNotice,
  recoveryGeneration = 0,
  operationError,
  onClearOperationError,
  onRemoteConnectionBlocked,
}: ComposerIslandProps): React.JSX.Element {
  const cleanBriefTargetRoleSlug =
    readOnlyThreadControl?.targetRoleSlug ?? propCleanBriefTargetRoleSlug
  const parallelReadOnlyRoleSlugs =
    readOnlyThreadControl?.parallelRoleSlugs ?? propParallelReadOnlyRoleSlugs
  const showCleanBriefToggle = readOnlyThreadControl
    ? readOnlyThreadControl.showCleanBriefToggle
    : Boolean(propCleanBriefTargetRoleSlug && propOnToggleCleanBrief)
  const cleanBriefEnabled = readOnlyThreadControl?.cleanBriefEnabled ?? propCleanBriefEnabled
  const onToggleCleanBrief = readOnlyThreadControl?.onToggleCleanBrief ?? propOnToggleCleanBrief
  const quoteChip = readOnlyThreadControl?.quoteChip ?? propQuoteChip
  const onRemoveQuoteChip = readOnlyThreadControl?.onRemoveQuoteChip ?? propOnRemoveQuoteChip
  const resumableThreads = readOnlyThreadControl?.resumableThreads
  const selectedResumeRunId = readOnlyThreadControl?.selectedResumeRunId
  const selectedResumeThread = readOnlyThreadControl?.selectedResumeThread
  const onSelectResumeRunId = readOnlyThreadControl?.onSelectResumeRunId
  const { t } = useI18n()
  const [imageDropActive, setImageDropActive] = useState(false)
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false)
  const [recreatingWorktree, setRecreatingWorktree] = useState(false)
  const [dismissedArriveKey, setDismissedArriveKey] = useState<string | number | undefined>()
  const [prevMainRoute, setPrevMainRoute] = useState(isMainRoute)
  const [animateSendIcon, setAnimateSendIcon] = useState(false)
  const [sendSpinnerSessionId, setSendSpinnerSessionId] = useState<string | undefined>(undefined)
  if (prevMainRoute !== isMainRoute) {
    setPrevMainRoute(isMainRoute)
    setAnimateSendIcon(true)
  }
  useEffect(() => {
    if (!sending) return undefined
    const activeSessionId = session.id
    const timer = window.setTimeout(() => setSendSpinnerSessionId(activeSessionId), 150)
    return () => {
      window.clearTimeout(timer)
      setSendSpinnerSessionId((current) => (current === activeSessionId ? undefined : current))
    }
  }, [sending, session.id])
  const showSendSpinner = sending && sendSpinnerSessionId === session.id
  const focusedArriveKeyRef = useRef<string | number | undefined>(undefined)
  const skillMenuRef = useRef<HTMLDivElement>(null)
  const skillPopoverOpen = useRef(false)
  const mentionMenuRef = useRef<HTMLDivElement>(null)
  const mentionPopoverOpen = useRef(false)
  const composerBoxRef = useRef<HTMLDivElement>(null)
  const composerMenuAnchor = `--pact-composer-menu-${useId().replaceAll(':', '')}`

  const returnedInput = history.window?.view.rebuildInputRecovery
  const queue = snapshot?.queue
  const queuedInput = queue?.input
  const queueActions = history.queueActions
  const authoritativeSession =
    snapshot && (snapshot.session.workspaceGeneration ?? 0) >= (session.workspaceGeneration ?? 0)
      ? snapshot.session
      : session
  const effectiveWorktree = authoritativeSession.worktree
  const effectiveWorkspaceGeneration = authoritativeSession.workspaceGeneration ?? 0
  const worktreeMissing = effectiveWorktree?.status === 'missing'
  const showRecoveryDim = recoveryLocked && (Boolean(snapshot) || Boolean(history.readError))
  const isEmptySession =
    (snapshot?.messages.length ?? 0) === 0 &&
    (snapshot?.runs.length ?? 0) === 0 &&
    draftComments.length === 0 &&
    (snapshot?.commentsRevision ?? 0) === 0
  const workspaceSwitchEligible =
    !isSideChat &&
    session.status !== 'archived' &&
    Boolean(snapshot) &&
    (isEmptySession || !effectiveWorktree || effectiveWorktree.status === 'active')
  const canSwitchWorkspace = workspaceSwitchEligible && !responseInProgress
  const workspaceSwitchBlockedByActiveWork = workspaceSwitchEligible && responseInProgress
  const switchingWorkspaceRef = useRef(false)
  const handleBindWorktree = async (
    target: SessionBindWorktreeTarget,
    options?: { dirtyTransferMode?: 'clean' | 'copy'; expectedMainHeadOid?: string },
  ): Promise<boolean> => {
    if (!onBindWorktree || switchingWorkspace || switchingWorkspaceRef.current) return false
    switchingWorkspaceRef.current = true
    setSwitchingWorkspace(true)
    try {
      return await onBindWorktree(session.id, target, options)
    } finally {
      switchingWorkspaceRef.current = false
      setSwitchingWorkspace(false)
    }
  }
  const handleRecreateWorktree = async (): Promise<void> => {
    if (!onRecreateWorktree || recreatingWorktree) return
    setRecreatingWorktree(true)
    try {
      await onRecreateWorktree(session.id)
    } finally {
      setRecreatingWorktree(false)
    }
  }
  const handleInsertRoleMention = (slug: string): void => {
    if (composerDisabled || inputTakeover) return
    const currentDoc = composerRef.current?.document() ?? editorValue
    const currentText = currentDoc.text
    const token = `@${slug}`
    const prefixMatch = /^[ \t]*(?:@[a-z0-9][a-z0-9_-]*(?:[ \t]+|$))*/iu.exec(currentText)
    const leadingPrefix = prefixMatch?.[0] ?? ''
    const existingTokens = leadingPrefix.match(/@[a-z0-9][a-z0-9_-]*/giu) ?? []
    if (existingTokens.some((entry) => entry.toLowerCase() === token.toLowerCase())) {
      composerRef.current?.focus()
      return
    }
    const insertAt = leadingPrefix.length
    const needsLeadingSpace = insertAt > 0 && !/[ \t]$/u.test(leadingPrefix)
    const remainder = currentText.slice(insertAt)
    const needsTrailingSpace = remainder.length === 0 || !/^\s/u.test(remainder)
    const insertion = `${needsLeadingSpace ? ' ' : ''}${token}${needsTrailingSpace ? ' ' : ''}`
    const nextText = `${currentText.slice(0, insertAt)}${insertion}${remainder}`
    const nextCursor = insertAt + insertion.length
    composerRef.current?.focus()
    onUpdateComposer(nextText, nextCursor, [{ start: insertAt, end: insertAt, text: insertion }])
  }

  const isHandoffArriving =
    handoffArriveKey !== undefined && handoffArriveKey !== dismissedArriveKey

  useEffect(() => {
    if (handoffArriveKey === undefined || handoffArriveKey === dismissedArriveKey) {
      return undefined
    }
    const timer = window.setTimeout(() => setDismissedArriveKey(handoffArriveKey), 220)
    return () => window.clearTimeout(timer)
  }, [dismissedArriveKey, handoffArriveKey])

  useLayoutEffect(() => {
    if (
      handoffArriveKey === undefined ||
      !visible ||
      composerDisabled ||
      inputTakeover ||
      focusedArriveKeyRef.current === handoffArriveKey
    ) {
      return
    }
    focusedArriveKeyRef.current = handoffArriveKey
    const editor = composerRef.current
    if (!editor) return
    const end = editor.document().text.length
    editor.focus()
    editor.select(end, end)
  }, [composerDisabled, composerRef, handoffArriveKey, inputTakeover, visible])

  const composerMenuKind = skillMenuOpen ? 'skill' : mentionListOpen ? 'mention' : undefined
  useLayoutEffect(() => {
    const menu = composerMenuKind === 'skill' ? skillMenuRef.current : mentionMenuRef.current
    const open = composerMenuKind === 'skill' ? skillPopoverOpen : mentionPopoverOpen
    const box = composerBoxRef.current
    if (!composerMenuKind || !menu || !box) return undefined
    const fit = (): void => {
      menu.style.setProperty(
        '--pact-composer-menu-available-height',
        `${Math.max(0, box.getBoundingClientRect().top - 16)}px`,
      )
    }
    fit()
    menu.showPopover()
    const observer = new ResizeObserver(fit)
    observer.observe(box)
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
      if (open.current && menu.isConnected) menu.hidePopover()
    }
  }, [composerMenuKind])

  useLayoutEffect(() => {
    if (activeSkillId && skillComposer.revealActive)
      skillMenuRef.current?.querySelector<HTMLElement>(`#skill-${activeSkillId}`)?.scrollIntoView({
        block: 'nearest',
        behavior: 'instant',
      })
  }, [activeSkillId, skillComposer.revealActive])

  const suppressedUnconfirmedRoleIds = useMemo(() => {
    if (isSideChat || !delegationProposalBar) return undefined
    const roleIds = new Set<string>()
    for (const entry of snapshot?.delegations ?? []) {
      if (
        entry.status === 'awaiting_approval' &&
        entry.clarification?.status !== 'pending_user' &&
        entry.approvalPrompt?.unconfirmedPriorWrite
      ) {
        roleIds.add(entry.targetRoleId)
      }
    }
    return roleIds.size > 0 ? roleIds : undefined
  }, [delegationProposalBar, isSideChat, snapshot?.delegations])

  return (
    <div
      data-pact-surface
      className="pact-conversation-input-dock relative shrink-0 bg-surface px-section pt-3 pb-4 max-[699px]:px-4 max-[699px]:pt-2 max-[699px]:pb-3"
    >
      <div
        aria-hidden="true"
        className="pact-composer-dock-fade pointer-events-none absolute inset-x-0 -top-5 h-5"
      />
      <div className={`pact-input-dock-inner mx-auto flex ${CONVERSATION_WIDTH} flex-col gap-2`}>
        {remoteConnectionNotice}
        {operationError ? (
          <div
            role="alert"
            data-testid="composer-operation-error"
            className="flex items-center justify-between gap-2 rounded-xl border border-danger/25 bg-status-danger-muted/65 px-3 py-1.5 text-caption text-danger"
          >
            <span className="min-w-0 flex-1 break-words">{operationError}</span>
            {onClearOperationError ? (
              <button
                type="button"
                aria-label={t('conversation.actions.dismiss_error_aria')}
                onClick={onClearOperationError}
                className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-danger/80 transition-colors hover:bg-danger/10 hover:text-danger focus-visible:outline-2 focus-visible:outline-focus"
              >
                <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
              </button>
            ) : null}
          </div>
        ) : null}
        {runtimeRecoveryBar}
        {worktreeMissing && effectiveWorktree ? (
          <section
            aria-label={t('conversation.composer.worktree_recovery_aria')}
            data-pact-worktree-missing-banner
            className="rounded-control bg-status-warning-muted px-group py-3 text-caption text-status-warning-foreground"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="flex items-center gap-2 font-medium">
                  <TriangleAlert
                    aria-hidden="true"
                    className="size-4 shrink-0"
                    strokeWidth={1.75}
                  />
                  {t('conversation.composer.worktree_missing_title')}
                </h3>
                <p className="mt-1 leading-relaxed opacity-90">
                  {(() => {
                    const [beforePath, afterPath = ''] = t(
                      'conversation.composer.worktree_missing_body',
                      { path: '\uE000', branch: '\uE001' },
                    ).split('\uE000')
                    const [between, afterBranch = ''] = afterPath.split('\uE001')
                    return (
                      <>
                        {beforePath}
                        <span className="font-mono">{effectiveWorktree.canonicalPath}</span>
                        {between}
                        <span className="font-mono">{effectiveWorktree.branchName}</span>
                        {afterBranch}
                      </>
                    )
                  })()}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {onArchiveSession && !isSideChat ? (
                  <button
                    type="button"
                    disabled={recreatingWorktree || responseInProgress}
                    onClick={() => onArchiveSession(session.id)}
                    className="h-8 cursor-pointer rounded-control border border-current/30 px-3 text-caption font-medium hover:bg-surface-raised/30 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
                  >
                    {t('conversation.composer.archive_session')}
                  </button>
                ) : null}
                {onRecreateWorktree ? (
                  <button
                    type="button"
                    disabled={recreatingWorktree || responseInProgress}
                    onClick={() => void handleRecreateWorktree()}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                  >
                    {recreatingWorktree ? (
                      <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                    ) : null}
                    {recreatingWorktree
                      ? t('conversation.composer.recreating')
                      : t('conversation.composer.recreate_worktree')}
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}
        {workspaceRecoveryRequired && onRecoverWorkspace ? (
          <section
            aria-label={t('conversation.composer.workspace_recovery_aria')}
            data-pact-workspace-recovery-banner
            className="rounded-control bg-status-warning-muted px-group py-3 text-caption text-status-warning-foreground"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 font-medium">
                  <TriangleAlert
                    aria-hidden="true"
                    className="size-4 shrink-0"
                    strokeWidth={1.75}
                  />
                  {t('conversation.composer.workspace_recovery_title')}
                </h3>
                <p className="mt-1 leading-relaxed opacity-90">
                  {t('conversation.composer.workspace_recovery_desc')}
                </p>
              </div>
              <button
                type="button"
                disabled={recoveringWorkspace || responseInProgress}
                onClick={onRecoverWorkspace}
                className="pact-pressable shrink-0 cursor-pointer rounded-lg bg-surface-inverse px-3 py-1.5 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              >
                {recoveringWorkspace
                  ? t('common.checking')
                  : t('conversation.composer.restore_snapshot')}
              </button>
            </div>
          </section>
        ) : null}

        {visibleSessionIssues && visibleSessionIssues.agents.length > 0 ? (
          <SessionWarningCard
            value={visibleSessionIssues}
            enabled={agentActionsEnabled}
            suppressedUnconfirmedRoleIds={suppressedUnconfirmedRoleIds}
            suppressedAuthAgentIds={runtimeRecoveryAuthAgentIds}
            suppressedCollaborationRunId={suppressedCollaborationRunId}
            stoppingBackgroundRunId={stoppingBackgroundRunId}
            onStopBackground={onStopBackground}
            onOpenSetup={onOpenSetup}
            onNotice={onNotice}
            onRemoteConnectionBlocked={onRemoteConnectionBlocked}
          />
        ) : null}

        <div ref={queueDockRef} className="pact-queued-input flex min-h-0 flex-col">
          {queue && queueActions ? (
            <QueueMessageBar
              queue={queue}
              pending={queueActions.pending}
              disabled={composerDisabled || sending}
              canResume={
                !continuationBlocked ||
                (!isSideChat &&
                  !stopping &&
                  !stoppingBackgroundInQueue &&
                  visibleSessionIssues?.inputGate === 'open' &&
                  visibleSessionIssues.leadDelivery !== 'blocked' &&
                  visibleSessionIssues.leadDelivery !== 'checking' &&
                  session.settings.lead.agentId === 'claude' &&
                  !queuedInput?.workflowCommand &&
                  !hasUnfinishedTask &&
                  visibleSessionIssues.agents.some(
                    (issue) =>
                      issue.agentId === 'claude' &&
                      (issue.roleId ?? 'lead') === 'lead' &&
                      issue.phase === 'background_working' &&
                      Boolean(issue.backgroundStop),
                  ) &&
                  !visibleSessionIssues.agents.some(
                    (issue) =>
                      issue.phase === 'background_stopping' ||
                      issue.phase === 'background_check' ||
                      issue.phase === 'background_checking',
                  ))
              }
              backgroundStatus={
                stoppingBackgroundInQueue
                  ? 'stopping'
                  : waitingBackgroundIssue?.resultDisposition === 'incomplete'
                    ? 'waiting_incomplete'
                    : waitingBackgroundIssue
                      ? 'waiting'
                      : undefined
              }
              liveBackgroundClear={Boolean(
                visibleSessionIssues &&
                !waitingBackgroundIssue &&
                !stoppingBackgroundInQueue &&
                (visibleSessionIssues.leadDelivery === 'immediate' ||
                  visibleSessionIssues.leadDelivery === 'coordinate_read_only'),
              )}
              showSteer={
                activeRun?.status === 'running' &&
                !activeRun.collaboration &&
                !hasUnfinishedTask &&
                !queuedInput?.workflowCommand
              }
              canSteer={!inputTakeover && !stopping && canSteerQueuedInput}
              steerUnavailableReason={
                inputTakeover ? t('conversation.steer.resolve_first') : steerUnavailableReason
              }
              respondingAgentId={respondingAgentId}
              sessionSettings={session.settings}
              respondingRoleLabel={
                activeRun ? resolveSessionRoleLabel(session.settings, activeRun, { t }) : undefined
              }
              onSteer={queueActions.steer}
              onRemove={queueActions.remove}
              onEdit={inputTakeover ? undefined : () => onReturnQueueMessageToComposer(false)}
              onResume={queueActions.resume}
              onSetEnabled={queueActions.setEnabled}
            />
          ) : null}

          {delegationProposalBar}

          <InputReplacement
            key={session.id}
            onHeightDelta={onInputHeightDelta}
            replacement={
              nativeQuestions.length
                ? {
                    key: `native:${nativeQuestions.map(({ request }) => `${request.operationId}:${request.id}`).join(':')}`,
                    content: (
                      <ScrollArea
                        inset="compact"
                        className="max-h-[min(60vh,36rem)]"
                        viewportClassName="space-y-2"
                      >
                        {nativeQuestions.map((interaction) => {
                          const { agentId, request } = interaction
                          const requestRun =
                            (request.operationId ? runsById.get(request.operationId) : undefined) ??
                            (activeRun?.id === request.operationId ? activeRun : undefined)
                          return (
                            <NativeInputCard
                              key={`${request.operationId}:${request.id}`}
                              request={request}
                              agentId={agentId}
                              speakerLabel={resolveSessionRoleLabel(
                                session.settings,
                                {
                                  agentId,
                                  roleId: interaction.roleId ?? requestRun?.roleId,
                                  roleSlug: interaction.roleSlug ?? requestRun?.roleSlug,
                                  roleDisplayName:
                                    interaction.roleDisplayName ?? requestRun?.roleDisplayName,
                                },
                                { t },
                              )}
                              onRespond={onRespondNativeInput}
                              draft={nativeInputDrafts[request.id]}
                              onDraftChange={onNativeInputDraftChange}
                            />
                          )
                        })}
                      </ScrollArea>
                    ),
                  }
                : decisionTakeover && decisionSource
                  ? {
                      key: planRecovery
                        ? `recovery:${planRecovery.runId}`
                        : decisionReply
                          ? `question:${decisionKey}`
                          : `processing:${decisionKey}`,
                      content: planRecovery ? (
                        (planRecoveryCard ?? (
                          <section
                            aria-label={t('conversation.composer.plan_recovery_required')}
                            className="rounded-2xl border border-border-strong bg-surface-raised px-group py-panel text-caption shadow-island"
                          >
                            <p className="font-medium text-primary">
                              {t('conversation.composer.plan_recovery_required')}
                            </p>
                            <p className="mt-1 text-secondary">
                              {t('conversation.composer.plan_recovery_desc')}
                            </p>
                          </section>
                        ))
                      ) : decisionReply ? (
                        <div className="space-y-2">
                          {inputGateState === 'incomplete' ? (
                            <p role="status" className="px-group text-caption text-secondary">
                              {incompleteCanAnswer
                                ? t('conversation.composer.reply_unconfirmed_can_answer')
                                : t('conversation.composer.reply_needs_recovery')}
                            </p>
                          ) : null}
                          <CollaborationQuestionCard
                            key={decisionKey}
                            actor={
                              decisionSource.actor ?? runsById.get(decisionSource.runId)?.agentId
                            }
                            speakerLabel={(() => {
                              const decisionRun = runsById.get(decisionSource.runId)
                              const decisionStage = decisionRun?.collaboration?.stage
                              return resolveSessionRoleLabel(
                                session.settings,
                                decisionRun ?? { agentId: decisionSource.actor },
                                {
                                  preferAdvisor:
                                    decisionStage === 'plan_review' ||
                                    decisionStage === 'code_review',
                                  t,
                                },
                              )
                            })()}
                            decision={decisionReply}
                            draft={history.decisionDraft}
                            onDraftChange={history.setDecisionDraft}
                            onClearDraft={history.clearDecisionDraft}
                            onSubmit={() => void onSubmitAnswers()}
                            canSubmit={decisionAnswersReady}
                            disabled={questionDisabled}
                          />
                        </div>
                      ) : (
                        <section
                          aria-label={t('conversation.composer.answer_progress_aria')}
                          className="flex items-center gap-group rounded-2xl border border-border-strong bg-surface-raised px-group py-panel text-caption shadow-island"
                        >
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-4 shrink-0 animate-spin text-secondary motion-reduce:animate-none"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="font-medium text-primary">
                              {inputGateState === 'queued'
                                ? t('conversation.composer.answers_queued')
                                : responseInProgress
                                  ? t('conversation.composer.processing_answers')
                                  : t('conversation.composer.answers_sent')}
                            </p>
                            <p className="mt-1 text-secondary">
                              {t('conversation.composer.draft_kept_until_resolved')}
                            </p>
                          </div>
                          {showStop ? (
                            <button
                              type="button"
                              disabled={stopping}
                              onClick={() => void onRequestStop()}
                              className="pact-pressable min-h-8 cursor-pointer rounded-xl px-3 font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                            >
                              {stopping
                                ? t('conversation.stop.stopping')
                                : t('conversation.composer.stop')}
                            </button>
                          ) : null}
                        </section>
                      ),
                    }
                  : undefined
            }
          >
            <div className="pact-ordinary-input-stack flex flex-col gap-2">
              {!isSideChat && !planPanelExpanded && !inputTakeover && activeRun ? (
                <RunProgressChecklistDock
                  run={activeRun}
                  hasPrioritySibling={Boolean(
                    commentEditorView ||
                    activeReviewDock ||
                    delegationProposalBar ||
                    collaborationActionBar ||
                    leadHandoffBar ||
                    Boolean(
                      loopBreaker &&
                      loopBreaker.status !== 'healthy' &&
                      (loopBreaker.status === 'paused_for_user' || loopBreaker.escalated),
                    ),
                  )}
                />
              ) : null}

              {!planPanelExpanded ? commentEditorView : null}

              {!planPanelExpanded ? activeReviewDock : null}

              {!planPanelExpanded && !delegationProposalBar ? collaborationActionBar : null}

              {!planPanelExpanded && !delegationProposalBar && !collaborationActionBar
                ? leadHandoffBar
                : null}

              {skillComposer.warning ? (
                <div
                  id={`skill-warning-${session.id}`}
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-status-danger/30 bg-status-danger-muted px-3 py-2 text-caption text-status-danger-foreground"
                >
                  <TriangleAlert
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0"
                    strokeWidth={1.75}
                  />
                  <span>{skillComposer.warning}</span>
                </div>
              ) : skillComposer.hint ? (
                <div
                  id={`skill-warning-${session.id}`}
                  role="status"
                  data-pact-skill-hint
                  className="flex items-start gap-2 rounded-xl border border-border bg-surface-muted px-3 py-2 text-caption text-secondary"
                >
                  <Info
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0 text-tertiary"
                    strokeWidth={1.75}
                  />
                  <span>{skillComposer.hint}</span>
                </div>
              ) : null}

              {queue?.returnedInput &&
              queueActions &&
              composerQueueReturnOperationId !== queue.returnedInput.operationId ? (
                <div className="flex flex-wrap items-center gap-1.5 self-start">
                  <button
                    type="button"
                    className="pact-pressable min-h-7 cursor-pointer rounded-control px-2 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    disabled={composerDisabled || sending || stopping || queueActions.pending}
                    title={t('conversation.composer.restore_returned_title')}
                    onClick={() => void onReturnQueueMessageToComposer(true)}
                  >
                    {history.restoringInput
                      ? t('conversation.composer.restoring')
                      : t('conversation.composer.restore_returned')}
                  </button>
                  {queueActions.discardReturn ? (
                    <button
                      type="button"
                      className="pact-pressable min-h-7 cursor-pointer rounded-control px-2 text-caption font-medium text-tertiary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                      disabled={composerDisabled || sending || stopping || queueActions.pending}
                      onClick={() => void queueActions.discardReturn?.()}
                    >
                      {t('conversation.composer.dismiss_returned')}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {isSideChat && lastMainSync?.sideChatId === session.id ? (
                <div
                  role="status"
                  className="pact-side-chat-sync-bar flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised px-3 py-1.5 text-caption"
                >
                  <span className="flex min-w-0 items-center gap-1.5 text-secondary">
                    <Check
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-status-ready"
                      strokeWidth={1.75}
                    />
                    <span className="truncate">
                      {lastMainSync.receipt.disposition === 'queued'
                        ? t('conversation.composer.sent_to_main_queued')
                        : t('conversation.composer.sent_to_main')}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    {onViewMainMessage ? (
                      <button
                        type="button"
                        className="cursor-pointer font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                        onClick={() => onViewMainMessage(lastMainSync.receipt)}
                      >
                        {t('conversation.composer.view')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      aria-label={t('conversation.composer.dismiss_main_sync_aria')}
                      className="grid size-5 cursor-pointer place-items-center rounded-control text-tertiary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                      onClick={onDismissMainSync}
                    >
                      <X aria-hidden="true" className="size-3" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>
              ) : null}

              {!planPanelExpanded &&
              loopBreaker &&
              onRespondLoopBreaker &&
              !(hideMildLoopBreaker && isMildLoopBreakerState(loopBreaker)) ? (
                <LoopBreakerBar
                  sessionId={session.id}
                  state={loopBreaker}
                  responseInProgress={responseInProgress}
                  stopping={stopping}
                  disabled={recoveryLocked || inputTakeover || !agentActionsEnabled}
                  onReturnFocus={() => composerRef.current?.focus()}
                  onStop={onRequestStop}
                  onRespond={onRespondLoopBreaker}
                />
              ) : null}

              {!planPanelExpanded &&
              (showCleanBriefToggle ||
                (parallelReadOnlyRoleSlugs && parallelReadOnlyRoleSlugs.length >= 2) ||
                (cleanBriefTargetRoleSlug &&
                  ((resumableThreads && resumableThreads.length > 0) || selectedResumeThread) &&
                  onSelectResumeRunId)) ? (
                <ComposerCleanBriefStrip
                  roleSlug={cleanBriefTargetRoleSlug}
                  parallelRoleSlugs={parallelReadOnlyRoleSlugs}
                  showCleanBriefToggle={showCleanBriefToggle}
                  enabled={cleanBriefEnabled}
                  disabled={composerDisabled || sending || inputTakeover}
                  onToggle={onToggleCleanBrief ?? (() => undefined)}
                  resumableThreads={resumableThreads}
                  selectedResumeRunId={selectedResumeRunId}
                  selectedResumeThread={selectedResumeThread}
                  onSelectResumeRunId={onSelectResumeRunId}
                />
              ) : null}

              {!isSideChat &&
              !planPanelExpanded &&
              session.settings.lead.capability !== 'read_only' &&
              snapshot?.activeWriteLease
                ? (() => {
                    const activeWriteLease = snapshot.activeWriteLease
                    const expressedByQueue = Boolean(queue?.input?.waitingForWriteLease)
                    const leaseRoleId = activeWriteLease.roleSlug
                      ? session.settings.roles.find(
                          (role) => !role.retiredAt && role.slug === activeWriteLease.roleSlug,
                        )?.id
                      : undefined
                    const expressedByBackground = Boolean(
                      visibleSessionIssues?.agents.some(
                        (issue) =>
                          (issue.phase === 'background_working' ||
                            issue.phase === 'background_stopping' ||
                            issue.phase === 'background_check' ||
                            issue.phase === 'background_checking') &&
                          (activeWriteLease.roleSlug
                            ? leaseRoleId
                              ? issue.roleId === leaseRoleId
                              : false
                            : !issue.roleId || issue.roleId === LEAD_ROLE_ID),
                      ),
                    )
                    if (expressedByQueue || expressedByBackground) {
                      return null
                    }
                    return (
                      <div
                        role="status"
                        data-pact-write-lease-strip={activeWriteLease.scope}
                        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-border bg-surface-raised px-3 py-1.5 text-caption"
                      >
                        <span className="flex min-w-0 items-center gap-1.5 text-secondary">
                          <Lock
                            aria-hidden="true"
                            className="size-3.5 shrink-0 text-status-warning-foreground"
                            strokeWidth={1.85}
                          />
                          <span className="min-w-0 break-words">
                            {activeWriteLease.roleSlug
                              ? t('conversation.composer.write_lease_current_role', {
                                  role: activeWriteLease.roleSlug,
                                })
                              : t('conversation.composer.write_lease_current_background')}
                          </span>
                        </span>
                      </div>
                    )
                  })()
                : null}

              <div
                ref={composerBoxRef}
                style={{ anchorName: composerMenuAnchor }}
                className={`pact-composer-box pact-silk-surface relative flex flex-col gap-1.5 rounded-2xl border border-border-strong bg-surface-raised p-2.5 shadow-island focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus ${isHandoffArriving ? 'pact-composer-handoff-arrive' : ''} ${showRecoveryDim ? 'opacity-60' : ''} ${imageDropActive ? 'outline-2 outline-focus outline-offset-4' : ''}`}
                onDragEnter={(event) => {
                  if (
                    !composerDisabled &&
                    !inputTakeover &&
                    event.dataTransfer.types.includes('Files')
                  ) {
                    event.preventDefault()
                    setImageDropActive(true)
                  }
                }}
                onDragOver={(event) => {
                  if (
                    !composerDisabled &&
                    !inputTakeover &&
                    event.dataTransfer.types.includes('Files')
                  ) {
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'copy'
                  }
                }}
                onDragLeave={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget instanceof Node ? event.relatedTarget : null,
                    )
                  )
                    setImageDropActive(false)
                }}
                onDropCapture={(event) => {
                  setImageDropActive(false)
                  if (
                    event.dataTransfer.files.length &&
                    onAddComposerImages &&
                    !composerDisabled &&
                    !inputTakeover
                  ) {
                    event.preventDefault()
                    event.stopPropagation()
                    void onAddComposerImages([...event.dataTransfer.files])
                  }
                }}
                aria-disabled={recoveryLocked}
              >
                <div className="pact-composer-editing flex min-h-16 w-full flex-col gap-1.5">
                  {!planPanelExpanded && reviewRepairSelection ? (
                    <div
                      className="flex w-full flex-wrap items-center gap-1.5 px-2 pt-1"
                      aria-label={t('conversation.composer.selected_findings_aria')}
                    >
                      <span
                        data-pact-repair-scope-chip
                        className={`inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-caption font-medium ${speakerCrestClasses(reviewRepairSelection.repairActor)}`}
                      >
                        <span>
                          {formatReviewRepairScopeLabel(reviewRepairSelection, t)} ·{' '}
                          {resolveSessionRoleLabel(
                            session.settings,
                            { agentId: reviewRepairSelection.repairActor },
                            { t },
                          )}
                        </span>
                        {onClearReviewRepairSelection ? (
                          <button
                            type="button"
                            aria-label={t('conversation.composer.clear_selected_findings_aria')}
                            disabled={disabled || fixSubmitting}
                            onClick={onClearReviewRepairSelection}
                            className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-black/10 dark:hover:bg-white/15"
                          >
                            <X aria-hidden="true" className="size-3" />
                          </button>
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                  {!planPanelExpanded ? commentDraftsView : null}

                  {returnedInput ? (
                    <div className="mb-1 flex flex-wrap items-center gap-2 px-2 text-caption text-secondary">
                      <span>
                        {history.restoringInput
                          ? t('conversation.composer.restoring_unsent')
                          : returnedInput.state === 'installed' &&
                              (composer ||
                                composerImages.length ||
                                composerTerminals.length ||
                                composerConversations.length ||
                                draftComments.length)
                            ? t('conversation.composer.unsent_restored')
                            : t('conversation.composer.unsent_available')}
                      </span>
                      <span>
                        ·{' '}
                        {returnedInput.route.type === 'all'
                          ? `${resolveSessionRoleLabel(session.settings, { agentId: returnedInput.route.firstAgentId }, { t })} → ${resolveSessionRoleLabel(session.settings, { agentId: returnedInput.route.secondAgentId }, { t })}`
                          : resolveSessionRoleLabel(
                              session.settings,
                              { agentId: returnedInput.route.agentId },
                              { t },
                            )}
                      </span>
                      {returnedInput.state === 'pending' ||
                      (!composer &&
                        !composerImages.length &&
                        !composerTerminals.length &&
                        !composerConversations.length &&
                        !hasDecisionAnswers(history.decisionDraft)) ? (
                        <>
                          <button
                            type="button"
                            className="cursor-pointer rounded-control px-2 py-1 text-primary hover:bg-surface-muted disabled:cursor-default disabled:opacity-40"
                            disabled={Boolean(
                              composer ||
                              hasDecisionAnswers(history.decisionDraft) ||
                              composerImages.length ||
                              composerTerminals.length ||
                              composerConversations.length ||
                              composerMention ||
                              draftComments.some(
                                (comment) => !returnedInput.commentIds.includes(comment.id),
                              ) ||
                              history.restoringInput ||
                              history.draftsLoading,
                            )}
                            onClick={() => void history.restoreReturnedInput?.()}
                          >
                            {t('conversation.composer.restore_to_input')}
                          </button>
                          {returnedInput.state === 'pending' ? (
                            <button
                              type="button"
                              className="cursor-pointer rounded-control px-2 py-1 hover:bg-surface-muted disabled:cursor-default disabled:opacity-40"
                              disabled={Boolean(history.restoringInput)}
                              onClick={() => void history.discardReturnedInput?.()}
                            >
                              {t('terminal.dismiss')}
                            </button>
                          ) : null}
                          {returnedInput.state === 'pending' &&
                          (composer ||
                            composerImages.length ||
                            composerTerminals.length ||
                            composerConversations.length ||
                            composerMention ||
                            draftComments.length) ? (
                            <span>{t('conversation.composer.sending_replaces_returned')}</span>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  ) : null}

                  {composerConversations.length > 0 || composerTerminals.length > 0 ? (
                    <div className="relative flex w-full flex-wrap items-center gap-1.5 px-2 pt-1">
                      <ComposerConversationChips
                        activeProjectId={session.projectId}
                        activeSessionId={session.id}
                        attachments={composerConversations}
                        disabled={composerDisabled || sending}
                        embedded
                        onRemove={(targetSessionId) =>
                          onRemoveComposerConversationAttachment?.(targetSessionId)
                        }
                        onOpenSession={onOpenSession}
                      />
                      <ComposerTerminalChips
                        attachments={composerTerminals}
                        projectTerminals={projectTerminals}
                        disabled={composerDisabled || sending}
                        embedded
                        onRemove={(terminalId) => onRemoveComposerTerminalAttachment?.(terminalId)}
                        onFocusTerminal={onFocusTerminal}
                      />
                    </div>
                  ) : null}

                  {!planPanelExpanded && quoteChip ? (
                    <ComposerQuoteChipBar
                      quoteChip={quoteChip}
                      disabled={composerDisabled || sending || inputTakeover}
                      onRemoveQuoteChip={onRemoveQuoteChip}
                    />
                  ) : null}

                  <ConversationImages
                    sessionId={session.id}
                    images={composerImages}
                    draft
                    disabled={composerDisabled}
                    onOpen={(image) => onOpenImageGallery(composerImages, image)}
                    onRemove={onRemoveComposerImage}
                  />

                  <ComposerEditor
                    editorRef={composerRef}
                    value={editorValue}
                    allowPactCommands={!isSideChat}
                    onChange={onAcceptComposerDocument}
                    admitEdit={history.admitComposerEdit}
                    onCursor={onCursorChanged}
                    onSkillOpen={(skill) => onOpenSkillDocument?.(skill)}
                    onFileMentionOpen={(path) => onOpenProjectFile({ path })}
                    onNotice={onNotice}
                    onImages={
                      onAddComposerImages ? (files) => void onAddComposerImages(files) : undefined
                    }
                    expanded={mentionListOpen || Boolean(skillComposer.query)}
                    controls={
                      skillComposer.query
                        ? `skills-${session.id}`
                        : mentionListOpen
                          ? mentionListId
                          : undefined
                    }
                    describedBy={skillComposer.warning ? `skill-warning-${session.id}` : undefined}
                    activeDescendant={
                      skillComposer.query && skillComposer.options[skillComposer.active]
                        ? `skill-${skillComposer.options[skillComposer.active]!.id}`
                        : activeMentionId
                    }
                    placeholder={
                      isSideChat && sideChatSettingsState === 'loading'
                        ? t('conversation.empty.loading_side_chat')
                        : reviewRepairSelection && agentActionsEnabled
                          ? t('conversation.composer.placeholder_repair', {
                              role: resolveSessionRoleLabel(
                                session.settings,
                                { agentId: reviewRepairSelection.repairActor },
                                { t },
                              ),
                            })
                          : agentActionsEnabled
                            ? resolveComposerIdlePlaceholder(snapshot, responseInProgress, t)
                            : isSideChat && effectiveMainSyncEnabled
                              ? t('conversation.composer.placeholder_main_only')
                              : t('conversation.composer.placeholder_paused')
                    }
                    disabled={composerDisabled || inputTakeover}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault()
                        if (sending) return
                        void onSubmit()
                        return
                      }
                      const editingDocument = composerRef.current?.document() ?? editorValue
                      const selectedMention = editingDocument.mention
                      const range = composerRef.current?.selection() ?? { start: 0, end: 0 }
                      if (skillComposer.query) {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          skillComposer.close()
                          return
                        }
                        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                          event.preventDefault()
                          const next = skillComposer.active + (event.key === 'ArrowDown' ? 1 : -1)
                          const current = skillComposer.options[skillComposer.active]
                          const nextOption = skillComposer.options[next]
                          const currentAgent =
                            current && 'agentId' in current && current.agentId !== 'pact'
                              ? current.agentId
                              : undefined
                          const nextAgent =
                            nextOption && 'agentId' in nextOption && nextOption.agentId !== 'pact'
                              ? nextOption.agentId
                              : undefined
                          if (
                            event.key === 'ArrowUp' &&
                            currentAgent &&
                            (skillComposer.pages[currentAgent]?.startOffset ?? 0) > 0 &&
                            nextAgent !== currentAgent
                          ) {
                            void skillComposer.more(currentAgent, true)
                            return
                          }
                          if (
                            event.key === 'ArrowDown' &&
                            currentAgent &&
                            skillComposer.pages[currentAgent]?.nextOffset != null &&
                            nextAgent !== currentAgent
                          )
                            void skillComposer.more(currentAgent)
                          else if (next >= skillComposer.options.length && skillComposer.hasMore)
                            void skillComposer.more()
                          else
                            skillComposer.setActive(
                              Math.max(0, Math.min(skillComposer.options.length - 1, next)),
                            )
                          return
                        }
                        if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
                          // Keep keyboard intent in the Composer while a filtered page is arriving.
                          event.preventDefault()
                          const entry = skillComposer.options[skillComposer.active]
                          if (entry) onChooseSkill(entry)
                          return
                        }
                      }
                      if (
                        selectedMention &&
                        range.start === range.end &&
                        ((event.key === 'Backspace' && range.start === selectedMention.end) ||
                          (event.key === 'Delete' && range.start === selectedMention.start))
                      ) {
                        event.preventDefault()
                        const trailingSpace =
                          editingDocument.text[selectedMention.end] === ' ' ? 1 : 0
                        const next = `${editingDocument.text.slice(0, selectedMention.start)}${editingDocument.text.slice(selectedMention.end + trailingSpace)}`
                        const cursor = selectedMention.start
                        onUpdateComposer(next, cursor, [
                          {
                            start: selectedMention.start,
                            end: selectedMention.end + trailingSpace,
                            text: '',
                          },
                        ])
                        onClearMentionQuery()
                        return
                      }
                      if (
                        range.start === range.end &&
                        (event.key === 'Backspace' || event.key === 'Delete')
                      ) {
                        const fileAtoms = extractComposerFileMentions(editingDocument.text, {
                          requireTrailingSpace: true,
                        })
                        const hitAtom = fileAtoms.find((atom) => {
                          const hasTrailingSpace = editingDocument.text[atom.end] === ' '
                          if (event.key === 'Backspace') {
                            return (
                              range.start === atom.end ||
                              (hasTrailingSpace && range.start === atom.end + 1)
                            )
                          }
                          return range.start === atom.start
                        })
                        if (hitAtom) {
                          event.preventDefault()
                          const trailingSpace = editingDocument.text[hitAtom.end] === ' ' ? 1 : 0
                          const removeEnd = hitAtom.end + trailingSpace
                          const next = `${editingDocument.text.slice(0, hitAtom.start)}${editingDocument.text.slice(removeEnd)}`
                          onUpdateComposer(next, hitAtom.start, [
                            { start: hitAtom.start, end: removeEnd, text: '' },
                          ])
                          onClearMentionQuery()
                          return
                        }
                      }
                      const inlineQueryNonEmpty = Boolean(mentionQuery?.query.trim())
                      const inlineFileHits = inlineQueryNonEmpty
                        ? fileMentionHits
                        : EMPTY_FILE_MENTION_HITS
                      const filesEntryOffset = filteredMentionOptions.length
                      const conversationEntryOffset = filesEntryOffset + (showFilesEntry ? 1 : 0)
                      const terminalStart =
                        conversationEntryOffset + (showConversationsEntry ? 1 : 0)
                      const fileStart = terminalStart + filteredTerminalMentions.length
                      const totalMentionItems = fileStart + inlineFileHits.length
                      if (mentionQuery && mentionListOpen && mentionMode === 'root') {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          onDismissMentionMenu()
                          return
                        }
                        if (event.key === 'ArrowRight') {
                          if (showFilesEntry && activeMentionIndex === filesEntryOffset) {
                            event.preventDefault()
                            onEnterFilesMode?.()
                            return
                          }
                          if (
                            showConversationsEntry &&
                            activeMentionIndex === conversationEntryOffset
                          ) {
                            event.preventDefault()
                            onEnterConversationsMode?.()
                            return
                          }
                        }
                        if (
                          (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
                          totalMentionItems > 0
                        ) {
                          event.preventDefault()
                          const direction = event.key === 'ArrowDown' ? 1 : -1
                          const base = Math.min(activeMentionIndex, totalMentionItems - 1)
                          const next = (base + direction + totalMentionItems) % totalMentionItems
                          onActiveMentionIndexChange(next)
                          window.requestAnimationFrame(() => {
                            const el = mentionMenuRef.current?.querySelector<HTMLElement>(
                              `[data-mention-index="${next}"]`,
                            )
                            el?.scrollIntoView?.({ block: 'nearest' })
                          })
                          return
                        }
                        if (
                          (event.key === 'Enter' || event.key === 'Tab') &&
                          !event.shiftKey &&
                          totalMentionItems > 0
                        ) {
                          event.preventDefault()
                          if (activeMentionIndex < filesEntryOffset) {
                            const option = filteredMentionOptions[activeMentionIndex]
                            if (option) onChooseMention(option)
                          } else if (showFilesEntry && activeMentionIndex === filesEntryOffset) {
                            onEnterFilesMode?.()
                          } else if (
                            showConversationsEntry &&
                            activeMentionIndex === conversationEntryOffset
                          ) {
                            onEnterConversationsMode?.()
                          } else if (activeMentionIndex < fileStart) {
                            const terminalOption =
                              filteredTerminalMentions[activeMentionIndex - terminalStart]
                            if (terminalOption) onChooseTerminalMention?.(terminalOption)
                          } else if (!fileMentionsStale) {
                            const fileHit = inlineFileHits[activeMentionIndex - fileStart]
                            if (fileHit) onChooseFileMention?.(fileHit)
                          }
                          return
                        }
                      }
                      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                        if (sending) {
                          event.preventDefault()
                          return
                        }
                        if (
                          !isBtwReady &&
                          !isMainRoute &&
                          responseInProgress &&
                          !queueEnabled &&
                          !hasUnfinishedTask
                        )
                          return
                        event.preventDefault()
                        void onSubmit()
                      }
                    }}
                  />
                </div>

                {pactCommandHint ? (
                  <p className="px-2 pb-1 text-caption text-tertiary">{pactCommandHint}</p>
                ) : null}

                <div className="pact-composer-send-row relative flex items-center justify-between">
                  <div
                    ref={skillMenuRef}
                    popover="auto"
                    style={{ positionAnchor: composerMenuAnchor }}
                    onBeforeToggle={(event) => {
                      skillPopoverOpen.current = event.newState === 'open'
                      if (event.newState === 'closed' && skillComposer.query) skillComposer.close()
                    }}
                    id={`skills-${session.id}`}
                    role="listbox"
                    aria-label={t('conversation.composer.native_skills_aria')}
                    aria-hidden={!skillMenuOpen}
                    aria-busy={skillComposer.loading}
                    inert={!skillMenuOpen}
                    data-open={skillMenuOpen}
                    className="pact-skill-menu rounded-panel border border-border bg-menu-surface shadow-popover"
                  >
                    <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-1.5">
                      {skillComposer.pactOptions.length > 0 ? (
                        <>
                          <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-tertiary">
                            Pact
                          </p>
                          {skillComposer.pactOptions.map((entry) => {
                            const index = skillComposer.options.indexOf(entry)
                            return (
                              <button
                                key={entry.id}
                                id={`skill-${entry.id}`}
                                type="button"
                                role="option"
                                aria-selected={index === skillComposer.active}
                                className={`flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${index === skillComposer.active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted'}`}
                                onMouseEnter={() => skillComposer.setActive(index, false)}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => onChooseSkill(entry)}
                              >
                                <BookOpen
                                  aria-hidden="true"
                                  className="size-4 shrink-0"
                                  strokeWidth={1.75}
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="block font-medium text-primary">
                                    {entry.name}
                                  </span>
                                  <span className="block text-tertiary">{entry.description}</span>
                                </span>
                                <span className="text-tertiary">Pact</span>
                              </button>
                            )
                          })}
                        </>
                      ) : null}
                      {skillComposer.universalOptions.length > 0 ? (
                        <>
                          <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-tertiary">
                            {t('conversation.skill.universal_group_heading')}
                          </p>
                          {skillComposer.universalOptions.map((entry) => {
                            const index = skillComposer.options.indexOf(entry)
                            return (
                              <button
                                key={`universal:${entry.scope}:${entry.name}`}
                                id={`skill-${entry.id}`}
                                type="button"
                                role="option"
                                aria-selected={index === skillComposer.active}
                                className={`flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${index === skillComposer.active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted'}`}
                                onMouseEnter={() => skillComposer.setActive(index, false)}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => onChooseSkill(entry)}
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium text-primary">
                                    /{entry.name}
                                  </span>
                                  <span
                                    className="block truncate text-tertiary"
                                    title={entry.description}
                                  >
                                    {entry.description}
                                  </span>
                                </span>
                                <span className="shrink-0 rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] text-secondary">
                                  {entry.scope === 'project'
                                    ? t('conversation.skill.scope_project')
                                    : t('conversation.skill.scope_global')}
                                </span>
                              </button>
                            )
                          })}
                        </>
                      ) : null}
                      {skillComposer.agents.map((agent) => (
                        <Fragment key={agent}>
                          <p className="px-2.5 pt-2 pb-1 text-caption font-medium text-tertiary">
                            {t('conversation.skill.native_group_suffix', {
                              agent: agentName(agent),
                            })}
                          </p>
                          {skillComposer.visibleOptions
                            .filter((entry) => entry.agentId === agent)
                            .map((entry) => {
                              const index = skillComposer.options.indexOf(entry)
                              return (
                                <button
                                  key={entry.id}
                                  id={`skill-${entry.id}`}
                                  type="button"
                                  role="option"
                                  aria-selected={index === skillComposer.active}
                                  className={`flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-caption ${index === skillComposer.active ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted'}`}
                                  onMouseEnter={() => skillComposer.setActive(index, false)}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => onChooseSkill(entry)}
                                >
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate font-medium text-primary">
                                      /{entry.name}
                                      {entry.argumentHint ? (
                                        <span className="ml-2 font-normal text-tertiary">
                                          {entry.argumentHint}
                                        </span>
                                      ) : null}
                                    </span>
                                    <span
                                      className="block truncate text-tertiary"
                                      title={entry.description}
                                    >
                                      {entry.description}
                                    </span>
                                  </span>
                                  <span className="shrink-0 text-tertiary">
                                    {entry.source === 'native'
                                      ? t('conversation.composer.skill_source_native')
                                      : entry.source[0]!.toUpperCase() + entry.source.slice(1)}
                                  </span>
                                </button>
                              )
                            })}
                          {skillComposer.errors[agent] ? (
                            <p className="px-2.5 py-2 text-caption text-secondary">
                              {skillComposer.errors[agent]}
                            </p>
                          ) : null}
                          {!skillComposer.loading &&
                          !skillComposer.errors[agent] &&
                          !skillComposer.pages[agent]?.skills.length ? (
                            <p className="px-2.5 py-2 text-caption text-tertiary">
                              {t('conversation.composer.no_matching_skills')}
                            </p>
                          ) : null}
                          {skillComposer.canPrevious(agent) || skillComposer.canMore(agent) ? (
                            <div className="flex items-center justify-between gap-2 px-2.5 py-1">
                              {skillComposer.canPrevious(agent) ? (
                                <button
                                  type="button"
                                  className="min-h-8 cursor-pointer rounded-control px-2 text-caption text-secondary hover:bg-surface-muted disabled:opacity-50"
                                  aria-label={t('conversation.composer.prev_agent_skills_aria', {
                                    agent: agentName(agent),
                                  })}
                                  disabled={skillComposer.loading}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => {
                                    composerRef.current?.focus()
                                    void skillComposer.more(agent, true)
                                  }}
                                >
                                  {t('conversation.composer.prev_skills')}
                                </button>
                              ) : (
                                <span />
                              )}
                              <span role="status" className="text-caption text-tertiary">
                                {skillComposer.rangeLabel(agent)}
                              </span>
                              {skillComposer.canMore(agent) ? (
                                <button
                                  type="button"
                                  className="min-h-8 cursor-pointer rounded-control px-2 text-caption text-secondary hover:bg-surface-muted disabled:opacity-50"
                                  aria-label={t('conversation.composer.more_agent_skills_aria', {
                                    agent: agentName(agent),
                                  })}
                                  disabled={skillComposer.loading}
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => {
                                    composerRef.current?.focus()
                                    void skillComposer.more(agent)
                                  }}
                                >
                                  {t('conversation.composer.more_skills')}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                        </Fragment>
                      ))}
                      {skillComposer.loading && skillComposer.options.length === 0 ? (
                        <p
                          role="status"
                          className="flex items-center gap-2 px-2.5 py-2 text-caption text-tertiary"
                        >
                          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                          {t('conversation.composer.loading_skills')}
                        </p>
                      ) : null}
                    </ScrollArea>
                  </div>

                  <ComposerMentionPopover
                    mentionMenuRef={mentionMenuRef}
                    onPopoverOpenChange={(open) => {
                      mentionPopoverOpen.current = open
                    }}
                    composerMenuAnchor={composerMenuAnchor}
                    mentionListId={mentionListId}
                    mentionListOpen={mentionListOpen}
                    mentionMode={mentionMode}
                    mentionQuery={mentionQuery}
                    filteredMentionOptions={filteredMentionOptions}
                    showFilesEntry={showFilesEntry}
                    showConversationsEntry={showConversationsEntry}
                    filteredTerminalMentions={filteredTerminalMentions}
                    fileMentionHits={fileMentionHits}
                    fileMentionsLoading={fileMentionsLoading}
                    fileMentionsStale={fileMentionsStale}
                    fileMentionsSettled={fileMentionsSettled}
                    fileMentionsFailed={fileMentionsFailed}
                    fileSearchQuery={fileSearchQuery}
                    activeFileIndex={activeFileIndex}
                    mentionedFilePaths={mentionedFilePaths}
                    activeMentionIndex={activeMentionIndex}
                    composerTerminals={composerTerminals}
                    composerConversations={composerConversations}
                    conversationSearchQuery={conversationSearchQuery}
                    conversationCurrentProjectHits={conversationCurrentProjectHits}
                    conversationOtherProjectHits={conversationOtherProjectHits}
                    conversationSearchLoading={conversationSearchLoading}
                    conversationSearchStale={conversationSearchStale}
                    conversationSearchSettled={conversationSearchSettled}
                    conversationSearchFailed={conversationSearchFailed}
                    activeConversationIndex={activeConversationIndex}
                    onActiveMentionIndexChange={onActiveMentionIndexChange}
                    onActiveFileIndexChange={onActiveFileIndexChange ?? (() => undefined)}
                    onFileSearchQueryChange={onFileSearchQueryChange ?? (() => undefined)}
                    onActiveConversationIndexChange={
                      onActiveConversationIndexChange ?? (() => undefined)
                    }
                    onConversationSearchQueryChange={
                      onConversationSearchQueryChange ?? (() => undefined)
                    }
                    onEnterFilesMode={onEnterFilesMode ?? (() => undefined)}
                    onExitFilesMode={onExitFilesMode ?? (() => undefined)}
                    onEnterConversationsMode={onEnterConversationsMode ?? (() => undefined)}
                    onExitConversationsMode={onExitConversationsMode ?? (() => undefined)}
                    onRetryFileSearch={onRetryFileSearch ?? (() => undefined)}
                    onRetryConversationSearch={onRetryConversationSearch ?? (() => undefined)}
                    onDismissMentionMenu={onDismissMentionMenu}
                    onChooseMention={onChooseMention}
                    onChooseTerminalMention={onChooseTerminalMention}
                    onChooseFileMention={onChooseFileMention}
                    onChooseConversationMention={onChooseConversationMention}
                  />

                  {onTriggerMention ? (
                    <button
                      type="button"
                      className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
                      aria-label={t('conversation.composer.mention_button_aria')}
                      title={t('conversation.composer.mention_button_aria')}
                      disabled={composerDisabled || inputTakeover}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={onTriggerMention}
                    >
                      <AtSign className="size-4" aria-hidden="true" strokeWidth={1.75} />
                    </button>
                  ) : null}

                  {onChooseComposerImages ? (
                    <button
                      type="button"
                      className="pact-pressable grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
                      aria-label={t('conversation.composer.add_images_aria')}
                      title={t('conversation.composer.add_images_title')}
                      disabled={composerDisabled || choosingImages}
                      aria-busy={choosingImages}
                      onClick={() => void onChooseComposerImages()}
                    >
                      {choosingImages ? (
                        <LoaderCircle
                          className="size-4 animate-spin"
                          aria-hidden="true"
                          strokeWidth={1.75}
                        />
                      ) : (
                        <ImagePlus className="size-4" aria-hidden="true" strokeWidth={1.75} />
                      )}
                    </button>
                  ) : null}

                  {!isSideChat ? (
                    <ComposerRoleStrip
                      sessionId={session.id}
                      settings={session.settings}
                      settingsRevision={session.settingsRevision}
                      activeRunInProgress={responseInProgress}
                      runtimePreparation={runtimePreparation}
                      disabled={sessionSettingsSaving || recoveryLocked}
                      insertDisabled={composerDisabled || inputTakeover}
                      visible={visible && !nativePresentationSuspended && !inputTakeover}
                      onSaveLeadModel={onSaveSessionLeadModel}
                      onOpenSessionSettings={onOpenSessionSettings}
                      onOpenSetup={onOpenSetup}
                      onInsertRoleMention={handleInsertRoleMention}
                    />
                  ) : null}

                  <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
                    {queue && queueActions && !queue.enabled && !queue.input ? (
                      <button
                        type="button"
                        data-pact-queue-enable-pill
                        disabled={composerDisabled || sending || queueActions.pending}
                        title={t('conversation.queue.disabled')}
                        onClick={() => void queueActions.setEnabled(true)}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface-muted px-2 text-[11.5px] font-medium text-secondary transition-colors hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
                      >
                        <ListEnd aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
                        <span>{t('conversation.queue.enable')}</span>
                      </button>
                    ) : null}
                    <SessionUsageControl
                      sessionId={session.id}
                      usage={sessionUsage}
                      isSideChat={isSideChat}
                      visible={visible && !nativePresentationSuspended && !inputTakeover}
                      onRefresh={onRefreshSessionUsage}
                      onForkLatest={onForkFromUsage}
                    />
                    {showStop ? (
                      <button
                        type="button"
                        aria-label={stopLabel}
                        title={stopLabel}
                        disabled={stopping || !agentActionsEnabled}
                        onClick={() => void onRequestStop()}
                        className={`pact-pressable grid size-9 cursor-pointer place-items-center rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default ${showSend ? 'border border-border bg-surface-muted text-secondary enabled:hover:border-border-strong enabled:hover:text-primary' : 'bg-surface-inverse text-inverse hover:opacity-85'}`}
                      >
                        {stopping ? (
                          <LoaderCircle
                            aria-hidden="true"
                            className="size-4 animate-spin motion-reduce:animate-none"
                            strokeWidth={1.8}
                          />
                        ) : (
                          <Square
                            aria-hidden="true"
                            className="size-3.5"
                            fill="currentColor"
                            strokeWidth={1.5}
                          />
                        )}
                      </button>
                    ) : null}
                    {showSend
                      ? (() => {
                          const sendButtonLabel = isMainRoute
                            ? t('conversation.composer.send_to_main')
                            : reviewRepairSelection
                              ? t('conversation.composer.send_repair_with', {
                                  action: formatReviewRepairSendLabel(reviewRepairSelection, t),
                                  role: resolveSessionRoleLabel(
                                    session.settings,
                                    { agentId: reviewRepairSelection.repairActor },
                                    { t },
                                  ),
                                })
                              : sending
                                ? t('conversation.composer.sending')
                                : t('conversation.composer.send_message')
                          const showingSendButtonSpinner =
                            showSendSpinner && !isMainRoute && !reviewRepairSelection
                          return (
                            <button
                              className={`pact-pressable cursor-pointer rounded-xl bg-surface-inverse text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40 ${
                                reviewRepairSelection && !isMainRoute
                                  ? 'inline-flex h-9 items-center gap-1.5 px-3 text-caption font-medium'
                                  : 'grid size-9 place-items-center'
                              }`}
                              type="button"
                              aria-busy={sending || undefined}
                              data-sending-spinner={showingSendButtonSpinner ? 'true' : undefined}
                              aria-label={sendButtonLabel}
                              title={sendButtonLabel}
                              disabled={
                                sending ||
                                worktreeMissing ||
                                switchingWorkspace ||
                                recreatingWorktree ||
                                fixSubmitting ||
                                (reviewRepairSelection && !isMainRoute
                                  ? disabled || hasReplacement || responseInProgress
                                  : isBtwReady
                                    ? commonComposerBlocked || btwSubmitting || !onOpenBtwSideChat
                                    : isMainRoute
                                      ? mainSyncComposerBlocked || !onSyncToMain
                                      : disabled ||
                                        !hasDraft ||
                                        hasReplacement ||
                                        (responseInProgress && !queueEnabled && !hasUnfinishedTask))
                              }
                              onClick={() => void onSubmit()}
                            >
                              {isMainRoute ? (
                                <span
                                  key="send-main"
                                  data-animate={animateSendIcon ? 'true' : undefined}
                                  className="pact-send-icon inline-flex items-center justify-center"
                                >
                                  <CornerUpLeft
                                    aria-hidden="true"
                                    className="size-4"
                                    strokeWidth={1.9}
                                  />
                                </span>
                              ) : reviewRepairSelection ? (
                                <>
                                  <span>
                                    {fixSubmitting
                                      ? t('conversation.composer.sending')
                                      : formatReviewRepairSendLabel(reviewRepairSelection, t)}
                                  </span>
                                  {renderSendArrowIcon(fixSubmitting, 'size-3.5', 2.1)}
                                </>
                              ) : (
                                <span
                                  key="send-normal"
                                  data-animate={animateSendIcon ? 'true' : undefined}
                                  className="pact-send-icon inline-flex items-center justify-center"
                                >
                                  {renderSendArrowIcon(showSendSpinner, 'size-4', 1.9)}
                                </span>
                              )}
                            </button>
                          )
                        })()
                      : null}
                  </div>
                </div>
              </div>

              {!isSideChat ? (
                <div className="pact-composer-controls flex min-w-0 items-center gap-2">
                  {onSaveSessionPermission ? (
                    <div
                      key={`${session.id}-${session.settings.lead.agentId}`}
                      role="group"
                      aria-label={t('conversation.composer.agent_settings_aria', {
                        agent: agentName(session.settings.lead.agentId),
                      })}
                      className="pact-agent-controls text-caption"
                    >
                      <PermissionMenu
                        session={session}
                        agent={session.settings.lead.agentId}
                        run={
                          activeRun && (activeRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                            ? activeRun
                            : latestRun && (latestRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                              ? latestRun
                              : undefined
                        }
                        busy={responseInProgress}
                        disabled={sessionSettingsSaving}
                        visible={visible && !nativePresentationSuspended && !inputTakeover}
                        onSave={onSaveSessionPermission}
                        onNotice={onNotice}
                        onOpenSessionSettings={onOpenSessionSettings}
                      />
                      {onSaveSessionSpeed ? (
                        <>
                          <span className="pact-agent-divider" aria-hidden="true" />
                          <SpeedMenu
                            session={session}
                            agent={session.settings.lead.agentId}
                            run={
                              activeRun && (activeRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                                ? activeRun
                                : latestRun && (latestRun.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID
                                  ? latestRun
                                  : undefined
                            }
                            busy={responseInProgress}
                            disabled={sessionSettingsSaving}
                            visible={visible && !nativePresentationSuspended && !inputTakeover}
                            onSave={onSaveSessionSpeed}
                            onNotice={onNotice}
                          />
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <ProjectContextMenu
                    key={`${session.id}-${session.projectId}`}
                    projectId={session.projectId}
                    projectName={projectName}
                    sessionId={session.id}
                    worktree={effectiveWorktree}
                    workspaceGeneration={effectiveWorkspaceGeneration}
                    canSwitchWorkspace={canSwitchWorkspace}
                    workspaceSwitchBlockedByActiveWork={workspaceSwitchBlockedByActiveWork}
                    isEmptySession={isEmptySession}
                    switchingWorkspace={switchingWorkspace}
                    onBindWorktree={onBindWorktree ? handleBindWorktree : undefined}
                    onJumpToSession={onJumpToSession}
                    worktreeDelivery={worktreeDelivery}
                    platform={platform}
                    visible={visible && !inputTakeover}
                    recoveryGeneration={recoveryGeneration}
                    onRemoteConnectionBlocked={onRemoteConnectionBlocked}
                    refreshKey={`${latestRun?.id ?? ''}:${latestRun?.status ?? ''}:${effectiveWorktree?.id ?? 'main'}:${effectiveWorktree?.status ?? ''}:${effectiveWorkspaceGeneration}`}
                    onNotice={onNotice}
                  />
                </div>
              ) : null}

              {history.draftError && snapshot ? (
                <p
                  className="flex items-center gap-2 px-2 text-caption text-secondary"
                  role="alert"
                >
                  {t('conversation.composer.comments_load_failed')}
                  <button
                    className="min-h-8 cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                    type="button"
                    onClick={() => history.retryDrafts()}
                  >
                    {t('side_chats.retry')}
                  </button>
                </p>
              ) : null}
            </div>
          </InputReplacement>
        </div>
      </div>
    </div>
  )
}
