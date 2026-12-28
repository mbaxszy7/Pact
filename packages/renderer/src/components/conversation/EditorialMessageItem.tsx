import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Split,
  Square,
  TriangleAlert,
  X,
} from 'lucide-react'
import { memo } from 'react'

import type {
  AgentActivity,
  AgentRun,
  AnchoredComment,
  CollaborationSession,
  IncrementalTriage,
  MessageCommentAnchor,
  RoleDelegationSummary,
  RunProgressStep,
  RuntimeAgentId,
  WorkLogSegmentSummary,
  WorkspaceChangeSet,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'
import type { I18nRuntime } from '@pact/i18n'

import {
  BUILTIN_ADVISOR_DEFAULT_NAME,
  isConfirmedUnstartedRunFields,
  isConversationBackgroundReport,
  LEAD_ROLE_ID,
  resolveActiveRoles,
  resolveRoleById,
  projectAssistantDisplayText,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type { ReviewRepairSelection } from './ReviewFindingsCard'
import type { SkillDocumentTarget } from './SkillDocumentPanel'
import type { ConversationHistoryControls } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { AgentActivityList, LiveActivityBar, type MildLoopBreakerInline } from './AgentActivityList'
import { CodeTrailCard } from './CodeTrailCard'
import {
  CollaborationReview,
  type PlanTextSelection,
  type ReportTextSelection,
} from './CollaborationReview'
import {
  archivedLeadProgressSteps,
  canStopSpecialistIndividually,
  formatMessageDateTime,
  formatMessageTime,
  hasVisibleChanges,
  isDelegatedSpecialistMessage as checkDelegatedSpecialistMessage,
  isMessageForkEligible,
  isUserStoppedRun,
  localizeBuiltinAdvisorName,
  resolveRunSegmentOutcome,
  resolveSessionRoleLabel,
  speakerCrestClasses,
  speakerForegroundClass,
} from './conversation-view-helpers'
import { activitySegmentKey } from './conversation-window'
import { SentConversationAttachmentCards } from './ConversationAttachments'
import { ConversationImages } from './ConversationImages'
import {
  DelegatedExpertRow,
  extractExpertRowSummary,
  formatDelegatedRoleCrestLabel,
  formatExpertRowMeta,
  formatLeadCancelledLabel,
  SpeakerCrest,
} from './DelegatedExpertRow'
import {
  matchDelegationSettlementForRun,
  resolveSpecialistOutcomePresentation,
} from './delegation-outcome-presentation'
import { LargeMessagePreview } from './LargeBodyPreview'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'
import {
  DelegationResumeRecoveryBar,
  outcomeBadgeMeta,
  ParallelFanoutCard,
  type ParallelFanoutEntry,
} from './ParallelFanoutCard'
import { PreStartDelegationRow } from './PreStartDelegationRow'
import { ArchivedRunProgressSteps } from './RunProgressChecklist'
import { SentComments } from './SentComments'
import { SessionControlReceiptList } from './SessionControlReceiptRow'
import { SkillProposalList } from './SkillProposalCard'
import { SentTerminalAttachmentCards } from './TerminalAttachments'

export interface ConversationTranscriptRow {
  key: string
  message: ConversationViewProjection['messages'][number] | undefined
  run: AgentRun | undefined
  postSteerTailRun?: AgentRun | undefined
  preStartDelegation?: RoleDelegationSummary | undefined
  fanout?:
    | {
        readonly batchId: string
        readonly parentRunId?: string | undefined
        readonly rootUserMessageId?: string | undefined
        readonly entries: readonly ParallelFanoutEntry[]
        readonly acceptedCount?: number | undefined
        readonly deliveryUncertain?: boolean | undefined
        readonly incrementalTriage?: IncrementalTriage | undefined
      }
    | undefined
}

export interface EditorialMessageItemProps {
  archived?: boolean | undefined
  row: ConversationTranscriptRow
  rows: readonly ConversationTranscriptRow[]
  suppressInlineActions?: boolean | undefined
  suppressLeadHeader?: boolean | undefined
  turnFooterMessage?: ConversationViewProjection['messages'][number] | undefined
  turnActionsVisible?: boolean | undefined
  session: CollaborationSession
  snapshot?: ConversationViewProjection | undefined
  history: ConversationHistoryControls
  isSideChat: boolean
  activeRun?: AgentRun | undefined
  latestRun?: AgentRun | undefined
  runsById: ReadonlyMap<string, AgentRun>
  activitiesBySegment: ReadonlyMap<string, ConversationViewProjection['activities']>
  activityOwnerMessageByRun: ReadonlyMap<string, string>
  pendingRoutedMessage?: ConversationViewProjection['messages'][number] | undefined
  pendingRoutedAgentId?: RuntimeAgentId | undefined
  recoveryLocked: boolean
  inputTakeover: boolean
  disabled: boolean
  responseInProgress: boolean
  feedbackDraft: boolean
  loading: boolean
  sending: boolean
  stopping: boolean
  canFork: boolean
  copyFeedback?: { messageId: string; result: 'copying' | 'copied' | 'failed' } | undefined
  revealReport?: MessageCommentAnchor['report'] | undefined
  revealReportRequestId?: string | undefined
  revealReportBasis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  revealReportOffset?: number | undefined
  onRegisterMessageElement: (messageId: string, element: HTMLElement | null) => void
  onBeginDetailRead: () => void
  onCopyMessage: (messageId: string, content: string) => Promise<void>
  onRequestFork: (messageId: string) => void
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  onCreateMessageComment: (selection: MessageTextSelection) => void
  onCreatePlanComment: (selection: PlanTextSelection | ReportTextSelection) => void
  onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  independentCheckRoleSlug?: string | undefined
  onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  selectedSpecialistRunId?: string | undefined
  pendingApprovalRunIds?: ReadonlySet<string> | undefined
  liveStepByRunId?: ReadonlyMap<string, string> | undefined
  onSelectSpecialistRun?: ((runId: string) => void) | undefined
  onStopSpecialistRun?: ((runId: string) => Promise<boolean> | void) | undefined
  resendFreshDisabled?: boolean | undefined
  onResendFreshThread?: ((failedRun: AgentRun) => Promise<void> | void) | undefined
  onSkipQueuedDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  onCancelWaitingWrite?: ((delegationId: string) => Promise<boolean> | void) | undefined
  onFocusPendingForRun?: ((runId: string) => void) | undefined
  onRetryResumeDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  selectedLinkedActionId?: string | undefined
  onInspectLinkedWorktree?:
    | ((action: import('@pact/contracts').SessionControlActionSummary) => void)
    | undefined
  onOpenSideChat?: ((sideChatId: string) => void) | undefined
  onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  resolveSideChatTitle?: ((sideChatId: string, fallbackTitle: string) => string) | undefined
  onOpenComment: (comment: AnchoredComment) => void
  onOpenGallery: (images: ConversationImage[], initialId: string) => void
  onOpenRecordedPlan: (source: { runId: string; messageId: string; version: number }) => void
  onReportReady: (host: HTMLElement, onApplied?: () => void) => (() => void) | undefined
  onViewSavedResponse: (messageId: string) => void
  onRequestRestoreCheckpoint?:
    | ((checkpointId: string, options?: { fromForkedDivider?: boolean }) => void)
    | undefined
  renderWorkspaceChanges: (changeSet: WorkspaceChangeSet) => React.JSX.Element
  reviewRepairSelection?: ReviewRepairSelection | undefined
  onReviewRepairSelectionChange?: ((next: ReviewRepairSelection | undefined) => void) | undefined
  draftComments?: readonly AnchoredComment[] | undefined
  activeDockVisible?: boolean | undefined
  findingsRefreshKey?: string | undefined
  recoveryGeneration?: number | undefined
  mildLoopBreaker?: MildLoopBreakerInline | undefined
}

function resolveDirectRoleCrestLabel(
  input: {
    roleId?: string | undefined
    roleDisplayName?: string | undefined
    roleSlug?: string | undefined
  },
  t: I18nRuntime['t'],
): string {
  if ((input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) return t('conversation.role.lead')
  const localized = localizeBuiltinAdvisorName(
    input.roleDisplayName,
    { roleId: input.roleId, roleSlug: input.roleSlug },
    t,
  )
  if (localized) return localized
  if (input.roleSlug) return `@${input.roleSlug}`
  return t('conversation.role.specialist')
}

function resolvePriorDirectResumeAction(params: {
  readonly run: AgentRun | undefined
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly snapshot: ConversationViewProjection | undefined
  readonly onSelectSpecialistRun?: ((runId: string) => void) | undefined
  readonly onViewSavedResponse: (messageId: string) => void
}): (() => void) | undefined {
  const { run, runsById, snapshot, onSelectSpecialistRun, onViewSavedResponse } = params
  if (!run?.resumeFromRunId || run.delegationId) return undefined
  const priorRun = runsById.get(run.resumeFromRunId)
  if (!priorRun) return undefined
  if (priorRun.delegationId || priorRun.fanoutBatchId) {
    return onSelectSpecialistRun ? () => onSelectSpecialistRun(priorRun.id) : undefined
  }
  const priorMessage =
    snapshot?.messages.find(
      (candidate) => candidate.role === 'assistant' && candidate.runId === priorRun.id,
    ) ??
    snapshot?.messages.find(
      (candidate) => candidate.role === 'user' && candidate.runId === priorRun.id,
    )
  return priorMessage ? () => onViewSavedResponse(priorMessage.id) : undefined
}

function ResumedReviewBadge({
  onNavigate,
  t,
}: {
  readonly onNavigate?: (() => void) | undefined
  readonly t: I18nRuntime['t']
}): React.JSX.Element {
  if (onNavigate) {
    return (
      <button
        type="button"
        data-pact-resumed-review-badge="interactive"
        title={t('conversation.context_mode.view_previous_review')}
        aria-label={`${t('conversation.context_mode.resumed_review')} — ${t('conversation.context_mode.view_previous_review')}`}
        onClick={onNavigate}
        className="pact-pressable inline-flex cursor-pointer items-center gap-1 rounded-pill border border-focus/35 bg-accent-soft px-2 py-0.5 text-[11px] font-medium leading-none text-focus transition-colors hover:border-focus/55 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
        <span>{t('conversation.context_mode.resumed_review')}</span>
        <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
      </button>
    )
  }
  return (
    <span
      data-pact-resumed-review-badge="static"
      className="inline-flex items-center gap-1 rounded-pill border border-focus/35 bg-accent-soft px-2 py-0.5 text-[11px] font-medium leading-none text-focus"
    >
      <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
      <span>{t('conversation.context_mode.resumed_review')}</span>
    </span>
  )
}

function assistantDisplayPhase(state: ConversationViewProjection['messages'][number]['state']) {
  return state === 'streaming'
    ? ('streaming' as const)
    : state === 'incomplete'
      ? ('incomplete' as const)
      : ('complete' as const)
}

export const EditorialMessageItem = memo(function EditorialMessageItem({
  archived,
  row,
  rows,
  suppressInlineActions = false,
  suppressLeadHeader = false,
  turnFooterMessage,
  turnActionsVisible = false,
  session,
  snapshot,
  history,
  isSideChat,
  activeRun,
  latestRun,
  runsById,
  activitiesBySegment,
  activityOwnerMessageByRun,
  pendingRoutedMessage,
  pendingRoutedAgentId,
  recoveryLocked,
  inputTakeover,
  disabled,
  responseInProgress,
  feedbackDraft,
  loading,
  sending,
  stopping,
  canFork,
  copyFeedback,
  revealReport,
  revealReportRequestId,
  revealReportBasis,
  revealReportOffset,
  onRegisterMessageElement,
  onBeginDetailRead,
  onCopyMessage,
  onRequestFork,
  onOpenProjectFile,
  onOpenSkillDocument,
  onCreateMessageComment,
  onCreatePlanComment,
  onAskInSideChat: enabledOnAskInSideChat,
  independentCheckRoleSlug: enabledIndependentCheckRoleSlug,
  onIndependentCheck: enabledOnIndependentCheck,
  selectedSpecialistRunId,
  pendingApprovalRunIds,
  liveStepByRunId,
  onSelectSpecialistRun,
  onStopSpecialistRun: enabledOnStopSpecialistRun,
  resendFreshDisabled,
  onResendFreshThread: enabledOnResendFreshThread,
  onSkipQueuedDelegation: enabledOnSkipQueuedDelegation,
  onCancelWaitingWrite: enabledOnCancelWaitingWrite,
  onFocusPendingForRun,
  onRetryResumeDelegation: enabledOnRetryResumeDelegation,
  selectedLinkedActionId,
  onInspectLinkedWorktree: enabledOnInspectLinkedWorktree,
  onOpenSideChat,
  onOpenSession,
  resolveSideChatTitle,
  onOpenComment,
  onOpenGallery,
  onOpenRecordedPlan,
  onReportReady,
  onViewSavedResponse,
  onRequestRestoreCheckpoint: enabledOnRequestRestoreCheckpoint,
  renderWorkspaceChanges: renderLiveWorkspaceChanges,
  reviewRepairSelection,
  onReviewRepairSelectionChange: enabledOnReviewRepairSelectionChange,
  draftComments,
  activeDockVisible = false,
  findingsRefreshKey,
  recoveryGeneration = 0,
  mildLoopBreaker,
}: EditorialMessageItemProps): React.JSX.Element | null {
  const renderWorkspaceChanges = archived ? () => <></> : renderLiveWorkspaceChanges
  const onAskInSideChat = archived ? undefined : enabledOnAskInSideChat
  const independentCheckRoleSlug = archived ? undefined : enabledIndependentCheckRoleSlug
  const onIndependentCheck = archived ? undefined : enabledOnIndependentCheck
  const onStopSpecialistRun = archived ? undefined : enabledOnStopSpecialistRun
  const onResendFreshThread = archived ? undefined : enabledOnResendFreshThread
  const onSkipQueuedDelegation = archived ? undefined : enabledOnSkipQueuedDelegation
  const onCancelWaitingWrite = archived ? undefined : enabledOnCancelWaitingWrite
  const onRetryResumeDelegation = archived ? undefined : enabledOnRetryResumeDelegation
  const onInspectLinkedWorktree = archived ? undefined : enabledOnInspectLinkedWorktree
  const onRequestRestoreCheckpoint = archived ? undefined : enabledOnRequestRestoreCheckpoint
  const onReviewRepairSelectionChange = archived ? undefined : enabledOnReviewRepairSelectionChange
  const { t } = useI18n()
  const { message } = row
  const placeholderRun = row.run ?? activeRun
  const forkDisabled =
    snapshot?.forkBlocked !== false || sending || stopping || responseInProgress || loading
  const turnFooterElement = turnFooterMessage
    ? (() => {
        const footerRun = turnFooterMessage.runId
          ? runsById.get(turnFooterMessage.runId)
          : undefined
        const footerMeta = history.window?.messageMeta[turnFooterMessage.id]
        const footerIsLastInRun =
          !turnFooterMessage.runId ||
          activityOwnerMessageByRun.get(turnFooterMessage.runId) === turnFooterMessage.id
        const footerSpeaker = resolveDirectRoleCrestLabel(
          {
            roleId: turnFooterMessage.roleId ?? footerRun?.roleId ?? LEAD_ROLE_ID,
            roleDisplayName: turnFooterMessage.roleDisplayName ?? footerRun?.roleDisplayName,
            roleSlug: turnFooterMessage.roleSlug ?? footerRun?.roleSlug,
          },
          t,
        )
        const footerContent =
          turnFooterMessage.role === 'assistant'
            ? projectAssistantDisplayText(turnFooterMessage.content, {
                phase: assistantDisplayPhase(turnFooterMessage.state),
              })
            : turnFooterMessage.content
        return (
          <MessageHoverActions
            messageId={turnFooterMessage.id}
            content={footerContent}
            longMessage={Boolean(footerMeta?.oversized)}
            createdAt={turnFooterMessage.createdAt}
            speaker={footerSpeaker}
            isUser={false}
            cardAttached
            forceVisible={turnActionsVisible}
            copyResult={
              copyFeedback?.messageId === turnFooterMessage.id ? copyFeedback.result : undefined
            }
            onCopy={onCopyMessage}
            onFork={
              isMessageForkEligible({
                message: turnFooterMessage,
                messageRun: footerRun,
                isLastAssistantInRun: footerIsLastInRun,
                isSideChat,
                canFork,
              })
                ? onRequestFork
                : undefined
            }
            forkDisabled={forkDisabled}
          />
        )
      })()
    : null

  if (row.fanout) {
    const fanoutMessageIds = new Set(
      row.fanout.entries
        .map((entry) => entry.message?.id)
        .filter((id): id is string => Boolean(id)),
    )
    const fanoutEnterWorktreeActions = (snapshot?.sessionControlActions ?? []).filter(
      (action) =>
        (action.kind === 'enter_worktree' || action.kind === 'exit_worktree') &&
        Boolean(action.sourceMessageId && fanoutMessageIds.has(action.sourceMessageId)),
    )
    const card = (
      <ParallelFanoutCard
        batchId={row.fanout.batchId}
        entries={row.fanout.entries}
        acceptedCount={row.fanout.acceptedCount}
        deliveryUncertain={row.fanout.deliveryUncertain}
        incrementalTriage={row.fanout.incrementalTriage}
        selectedRunId={selectedSpecialistRunId}
        pendingApprovalRunIds={pendingApprovalRunIds}
        liveStepByRunId={liveStepByRunId}
        disabled={disabled || recoveryLocked}
        onSelectSpecialist={onSelectSpecialistRun}
        onStopSpecialist={onStopSpecialistRun}
        onSkipQueuedDelegation={onSkipQueuedDelegation}
        onCancelWaitingWrite={onCancelWaitingWrite}
        onFocusPendingForRun={onFocusPendingForRun}
        onRetryResume={onRetryResumeDelegation}
      />
    )
    return turnFooterElement || fanoutEnterWorktreeActions.length > 0 ? (
      <div className="group/message flex w-full min-w-0 flex-col">
        {card}
        {fanoutEnterWorktreeActions.length > 0 ? (
          <SessionControlReceiptList
            actions={fanoutEnterWorktreeActions}
            selectedActionId={selectedLinkedActionId}
            onInspectWorktree={onInspectLinkedWorktree}
            onOpenSession={onOpenSession}
          />
        ) : null}
        {turnFooterElement}
      </div>
    ) : (
      card
    )
  }

  if (row.preStartDelegation) {
    const preStart = row.preStartDelegation
    const card = (
      <>
        <PreStartDelegationRow
          delegation={preStart}
          disabled={disabled || recoveryLocked}
          onCancelWaitingWrite={onCancelWaitingWrite}
        />
        {!preStart.fanoutBatchId && onRetryResumeDelegation ? (
          <DelegationResumeRecoveryBar
            delegation={preStart}
            disabled={disabled || recoveryLocked}
            inline
            onRetryResume={onRetryResumeDelegation}
          />
        ) : null}
      </>
    )
    return turnFooterElement ? (
      <div className="group/message flex w-full min-w-0 flex-col">
        {card}
        {turnFooterElement}
      </div>
    ) : (
      <div className="flex w-full min-w-0 flex-col">{card}</div>
    )
  }

  if (row.postSteerTailRun) {
    const tailRun = row.postSteerTailRun
    const segOrd = tailRun.steerSummary?.activeSegmentOrdinal ?? 1
    const tailActivities = activitiesBySegment.get(activitySegmentKey(tailRun.id, segOrd)) ?? []
    const tailSummary = tailRun.steerSummary?.workLogSummary
    const hasTailWorkLog = Boolean(tailSummary || tailActivities.length > 0)
    const isStopped = isUserStoppedRun(tailRun)
    const isInterruptedOrFailed = tailRun.status === 'interrupted' || tailRun.status === 'failed'
    const tailOutcome: 'completed' | 'stopped' | 'interrupted' = isStopped
      ? 'stopped'
      : isInterruptedOrFailed
        ? 'interrupted'
        : 'completed'
    // When RunWorkLog already displays the Stopped status, skip the duplicate stopped card below it.
    const showSteerTailStatus = isInterruptedOrFailed && !(isStopped && hasTailWorkLog)
    const tailBody = (
      <>
        {hasTailWorkLog ? (
          <RunWorkLog
            runId={tailRun.id}
            segmentOrdinal={segOrd}
            segmentOutcome={tailOutcome}
            summary={tailSummary}
            agentId={tailRun.agentId}
            activities={tailActivities}
            active={false}
            history={history}
            onRead={onBeginDetailRead}
            onOpenSkillDocument={onOpenSkillDocument}
          />
        ) : null}
        {showSteerTailStatus ? (
          <div
            data-pact-steer-tail-status={isStopped ? 'stopped' : 'interrupted'}
            className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-caption ${
              isStopped
                ? 'border-border bg-surface-muted/75 text-secondary'
                : 'border-status-warning-foreground/30 bg-status-warning-muted/60 text-status-warning-foreground'
            }`}
          >
            {isStopped ? (
              <Square
                aria-hidden="true"
                className="size-3 shrink-0 text-tertiary"
                strokeWidth={2}
              />
            ) : (
              <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.9} />
            )}
            <span className="min-w-0 break-words">
              {isStopped
                ? t('conversation.steer_tail.stopped')
                : t('conversation.steer_tail.interrupted')}
            </span>
          </div>
        ) : null}
      </>
    )
    return (
      <article
        className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : 'gap-2'}`}
        data-pact-post-steer-tail={tailRun.id}
        data-pact-speaker={tailRun.agentId}
      >
        {turnFooterElement ? (
          <div className="flex w-full min-w-0 flex-col gap-2">{tailBody}</div>
        ) : (
          tailBody
        )}
        {turnFooterElement}
      </article>
    )
  }

  if (!message && row.key.startsWith('changes:') && row.run) {
    const run = row.run
    const changesRunActive = ['starting', 'running', 'recovering'].includes(run.status)
    const changesProgressSteps = archivedLeadProgressSteps(run, isSideChat)
    const changesHasAssistantMessage = Boolean(
      snapshot?.messages.some(
        (candidate) => candidate.role === 'assistant' && candidate.runId === run.id,
      ),
    )
    const changesSkillProposals = !changesHasAssistantMessage
      ? (snapshot?.skillChangeProposals ?? []).filter((proposal) => proposal.runId === run.id)
      : []
    return (
      <article
        className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : ''}`}
        data-pact-change-run-id={run.id}
      >
        {!changesRunActive && changesProgressSteps && !changesHasAssistantMessage ? (
          <div className="mb-2">
            <RunWorkLog
              runId={run.id}
              segmentOrdinal={0}
              agentId={run.agentId}
              activities={activitiesBySegment.get(activitySegmentKey(run.id, 0)) ?? []}
              active={false}
              progressSteps={changesProgressSteps}
              history={history}
              onRead={onBeginDetailRead}
              onOpenSkillDocument={onOpenSkillDocument}
            />
          </div>
        ) : null}
        <EditorialChangeGroup
          run={run}
          rows={rows}
          runsById={runsById}
          history={history}
          renderWorkspaceChanges={renderWorkspaceChanges}
          onViewSavedResponse={onViewSavedResponse}
        />
        {changesSkillProposals.length > 0 ? (
          <SkillProposalList
            proposals={changesSkillProposals}
            projectRunActive={Boolean(
              activeRun || snapshot?.workspaceMutationBlocked || snapshot?.writerActiveReadOnly,
            )}
          />
        ) : null}
        {run.collaboration && !changesRunActive && !changesHasAssistantMessage ? (
          <CollaborationReview
            session={session}
            run={run}
            latestRunId={latestRun?.id}
            onOpenPlan={onOpenRecordedPlan}
            onOpenProjectFile={onOpenProjectFile}
            onCreateReportComment={
              recoveryLocked || inputTakeover ? undefined : onCreatePlanComment
            }
            feedbackDraft={feedbackDraft}
            revealReport={revealReport}
            revealReportRequestId={revealReportRequestId}
            revealReportBasis={revealReportBasis}
            revealReportOffset={revealReportOffset}
            onReportReady={onReportReady}
            reviewRepairSelection={reviewRepairSelection}
            onReviewRepairSelectionChange={onReviewRepairSelectionChange}
            draftComments={draftComments}
            activeDockVisible={activeDockVisible}
            commentingDisabled={recoveryLocked || inputTakeover}
            findingsRefreshKey={findingsRefreshKey}
            collaborationRevision={snapshot?.collaborationRevision}
            recoveryGeneration={recoveryGeneration}
          />
        ) : null}
        {turnFooterElement}
      </article>
    )
  }

  if (!message) {
    if (!placeholderRun) return null
    const runActive = ['starting', 'running', 'recovering'].includes(placeholderRun.status)
    const isDelegatedPlaceholder =
      Boolean(placeholderRun.delegationId) &&
      (placeholderRun.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
    if (isDelegatedPlaceholder) {
      const matchingDelegation = snapshot?.delegations?.find(
        (entry) =>
          entry.id === placeholderRun.delegationId || entry.specialistRunId === placeholderRun.id,
      )
      const crestLabel = formatDelegatedRoleCrestLabel(
        {
          roleId: placeholderRun.roleId ?? matchingDelegation?.targetRoleId,
          roleSlug: placeholderRun.roleSlug ?? matchingDelegation?.targetRoleSlug,
          roleDisplayName:
            placeholderRun.roleDisplayName ?? matchingDelegation?.targetRoleDisplayName,
          agentId: placeholderRun.agentId,
        },
        t,
      )
      const summary = extractExpertRowSummary(
        matchingDelegation?.goal,
        '',
        runActive,
        placeholderRun.status,
        t,
      )
      const meta = formatExpertRowMeta(
        {
          run: placeholderRun,
          capability: placeholderRun.roleCapability ?? matchingDelegation?.capability,
          active: runActive,
          resumed: Boolean(
            placeholderRun.resumeFromDelegationId ??
            matchingDelegation?.resumeFromDelegationId ??
            placeholderRun.resumeFromRunId,
          ),
          liveStep: liveStepByRunId?.get(placeholderRun.id),
        },
        t,
      )
      const settlementDelegation = matchDelegationSettlementForRun(
        placeholderRun.id,
        matchingDelegation,
      )
      const leadCancelledLabel = formatLeadCancelledLabel(placeholderRun, settlementDelegation, t)
      const placeholderOutcome = !runActive
        ? resolveSpecialistOutcomePresentation(
            { run: placeholderRun, delegation: settlementDelegation },
            t,
          )
        : undefined
      const metaText =
        !placeholderOutcome?.isAbnormalTerminal && leadCancelledLabel
          ? [leadCancelledLabel, meta.text].filter(Boolean).join(' · ')
          : meta.text
      return (
        <article
          className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : ''}`}
          data-pact-speaker={placeholderRun.agentId}
          data-pact-expert-row={placeholderRun.roleSlug ?? placeholderRun.roleId ?? 'specialist'}
        >
          <DelegatedExpertRow
            runId={placeholderRun.id}
            crestLabel={crestLabel}
            stopSlug={
              placeholderRun.roleSlug ??
              matchingDelegation?.targetRoleSlug ??
              placeholderRun.agentId
            }
            agentId={placeholderRun.agentId}
            summary={summary}
            meta={metaText}
            metaAccent={meta.accent}
            liveStep={meta.liveStep}
            outcome={placeholderOutcome}
            active={runActive}
            selected={selectedSpecialistRunId === placeholderRun.id}
            onSelect={onSelectSpecialistRun}
            onStop={canStopSpecialistIndividually(placeholderRun) ? onStopSpecialistRun : undefined}
            stopDisabled={disabled || recoveryLocked}
          />
          {settlementDelegation &&
          !settlementDelegation.fanoutBatchId &&
          onRetryResumeDelegation ? (
            <DelegationResumeRecoveryBar
              delegation={settlementDelegation}
              disabled={disabled || recoveryLocked}
              inline
              onRetryResume={onRetryResumeDelegation}
            />
          ) : null}
          {turnFooterElement}
        </article>
      )
    }
    const placeholderRoleLabel = resolveDirectRoleCrestLabel(
      {
        roleId: placeholderRun.roleId,
        roleDisplayName: placeholderRun.roleDisplayName,
        roleSlug: placeholderRun.roleSlug,
      },
      t,
    )
    const placeholderSegmentOrdinal = placeholderRun.steerSummary?.activeSegmentOrdinal ?? 0
    const placeholderActivities =
      activitiesBySegment.get(activitySegmentKey(placeholderRun.id, placeholderSegmentOrdinal)) ??
      []
    const placeholderProgressSteps = archivedLeadProgressSteps(placeholderRun, isSideChat)
    const placeholderControlActions = (snapshot?.sessionControlActions ?? []).filter(
      (action) => action.sourceRunId === placeholderRun.id,
    )
    const placeholderSkillProposals = (snapshot?.skillChangeProposals ?? []).filter(
      (proposal) => proposal.runId === placeholderRun.id,
    )
    return (
      <article
        className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : ''}`}
        data-pact-speaker={placeholderRun.agentId}
      >
        <div className="min-w-0 w-full">
          <div className="group/message flex min-w-0 flex-col">
            <div className="rounded-message px-0.5 py-0.5 text-primary" data-pact-message-bubble>
              {suppressLeadHeader ? null : (
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption">
                  <SpeakerCrest agentId={placeholderRun.agentId} label={placeholderRoleLabel} />
                  <RunConfiguration run={placeholderRun} />
                  {placeholderRun.resumeFromRunId && !placeholderRun.delegationId ? (
                    <ResumedReviewBadge
                      onNavigate={resolvePriorDirectResumeAction({
                        run: placeholderRun,
                        runsById,
                        snapshot,
                        onSelectSpecialistRun,
                        onViewSavedResponse,
                      })}
                      t={t}
                    />
                  ) : placeholderRun.contextMode === 'clean_brief' ? (
                    <span
                      data-pact-clean-brief-badge="assistant"
                      className="inline-flex items-center gap-1 rounded-pill border border-focus/30 bg-accent-soft px-2 py-0.5 text-[11px] font-medium leading-none text-focus"
                    >
                      <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                      {t('conversation.context_mode.fresh_view_badge')}
                    </span>
                  ) : null}
                </div>
              )}

              {!runActive ? (
                <RunWorkLog
                  runId={placeholderRun.id}
                  segmentOrdinal={placeholderSegmentOrdinal}
                  segmentOutcome={resolveRunSegmentOutcome(placeholderRun)}
                  summary={placeholderRun.steerSummary?.workLogSummary}
                  startedAt={
                    placeholderRun.steerSummary?.workLogSummary?.startedAt ??
                    placeholderRun.createdAt
                  }
                  agentId={placeholderRun.agentId}
                  activities={placeholderActivities}
                  active={false}
                  progressSteps={placeholderProgressSteps}
                  history={history}
                  onRead={onBeginDetailRead}
                  onOpenSkillDocument={onOpenSkillDocument}
                />
              ) : null}

              {!runActive &&
              !placeholderRun.steerSummary?.workLogSummary &&
              placeholderActivities.length === 0 &&
              !placeholderProgressSteps?.length &&
              placeholderControlActions.length === 0 &&
              placeholderSkillProposals.length === 0 &&
              !placeholderRun.collaboration &&
              !placeholderRun.workspaceChanges &&
              history.loadingActivityKey !==
                activitySegmentKey(placeholderRun.id, placeholderSegmentOrdinal) &&
              history.activityError?.key !==
                activitySegmentKey(placeholderRun.id, placeholderSegmentOrdinal) ? (
                <HistoricalRunOutcomeLine run={placeholderRun} />
              ) : null}

              {placeholderControlActions.length > 0 ? (
                <div className={suppressLeadHeader && runActive ? '' : 'mt-2'}>
                  <SessionControlReceiptList
                    actions={placeholderControlActions}
                    selectedActionId={selectedLinkedActionId}
                    onInspectWorktree={onInspectLinkedWorktree}
                    onOpenSession={onOpenSession}
                  />
                </div>
              ) : null}
              {placeholderSkillProposals.length > 0 ? (
                <SkillProposalList
                  proposals={placeholderSkillProposals}
                  projectRunActive={Boolean(
                    activeRun ||
                    snapshot?.workspaceMutationBlocked ||
                    snapshot?.writerActiveReadOnly,
                  )}
                />
              ) : null}
            </div>

            {runActive ? (
              <RunWorkLog
                runId={placeholderRun.id}
                segmentOrdinal={placeholderSegmentOrdinal}
                summary={placeholderRun.steerSummary?.workLogSummary}
                startedAt={
                  placeholderRun.steerSummary?.workLogSummary?.startedAt ?? placeholderRun.createdAt
                }
                agentId={placeholderRun.agentId}
                activities={placeholderActivities}
                active
                fallbackLabel={
                  placeholderRun.preparing ? t('conversation.run.preparing') : undefined
                }
                mildLoopBreaker={placeholderRun.id === activeRun?.id ? mildLoopBreaker : undefined}
                progressSteps={placeholderProgressSteps}
                history={history}
                onRead={onBeginDetailRead}
                onOpenSkillDocument={onOpenSkillDocument}
              />
            ) : null}

            {null}
            {null}
          </div>
        </div>
        {placeholderRun.collaboration && !runActive ? (
          <CollaborationReview
            session={session}
            run={placeholderRun}
            latestRunId={latestRun?.id}
            onOpenPlan={onOpenRecordedPlan}
            onOpenProjectFile={onOpenProjectFile}
            onCreateReportComment={
              recoveryLocked || inputTakeover ? undefined : onCreatePlanComment
            }
            feedbackDraft={feedbackDraft}
            revealReport={revealReport}
            revealReportRequestId={revealReportRequestId}
            revealReportBasis={revealReportBasis}
            revealReportOffset={revealReportOffset}
            onReportReady={onReportReady}
            reviewRepairSelection={reviewRepairSelection}
            onReviewRepairSelectionChange={onReviewRepairSelectionChange}
            draftComments={draftComments}
            activeDockVisible={activeDockVisible}
            commentingDisabled={recoveryLocked || inputTakeover}
            findingsRefreshKey={findingsRefreshKey}
            collaborationRevision={snapshot?.collaborationRevision}
            recoveryGeneration={recoveryGeneration}
          />
        ) : null}
        {turnFooterElement}
      </article>
    )
  }

  if (message.role === 'system') {
    if (message.systemKind === 'continued_in_new_thread') {
      return (
        <div
          data-pact-message-id={message.id}
          data-pact-continued-new-thread
          tabIndex={-1}
          ref={(element) => onRegisterMessageElement(message.id, element)}
          className="flex items-center gap-1.5 py-1 text-caption text-tertiary select-none"
        >
          <span>{t('conversation.system.continued_in_new_thread')}</span>
        </div>
      )
    }
    if (message.systemKind === 'context_carryover') {
      return (
        <div
          data-pact-message-id={message.id}
          data-pact-carryover-divider
          tabIndex={-1}
          ref={(element) => onRegisterMessageElement(message.id, element)}
          className="flex items-center gap-3 py-2 text-caption text-tertiary select-none"
        >
          <hr aria-hidden="true" className="h-px min-w-8 flex-1 border-0 bg-border" />
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <RefreshCw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
            <span>{t('conversation.system.context_carryover')}</span>
          </span>
          <hr aria-hidden="true" className="h-px min-w-8 flex-1 border-0 bg-border" />
        </div>
      )
    }
    const workspaceRestore = message.workspaceRestore
    if (workspaceRestore) {
      const canUndoRestore = Boolean(
        !isSideChat &&
        workspaceRestore.protectiveCheckpointAvailable &&
        workspaceRestore.protectiveCheckpointId &&
        onRequestRestoreCheckpoint,
      )
      const undoLabel = workspaceRestore.forkedSessionId
        ? t('conversation.system.undo_restore')
        : t('common.undo')
      const restoreMessageText = /^Restored \d+ files?(?: & forked)?$/u.test(message.content)
        ? workspaceRestore.forkedSessionId
          ? t('conversation.system.restored_files_forked', {
              count: workspaceRestore.appliedFileCount,
            })
          : t('conversation.system.restored_files', { count: workspaceRestore.appliedFileCount })
        : message.content
      return (
        <div
          data-pact-message-id={message.id}
          data-pact-restore-divider
          tabIndex={-1}
          ref={(element) => onRegisterMessageElement(message.id, element)}
          title={
            workspaceRestore.forkedSessionId
              ? t('conversation.system.restored_forked_title')
              : t('conversation.system.restored_title')
          }
          className="flex items-center gap-3 py-2 text-caption text-tertiary"
        >
          <span aria-hidden="true" className="h-px min-w-8 flex-1 bg-border-strong" />
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <span>{restoreMessageText}</span>
            {canUndoRestore ? (
              <>
                <span aria-hidden="true">·</span>
                <button
                  type="button"
                  disabled={disabled || responseInProgress}
                  className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 disabled:no-underline"
                  onClick={() =>
                    onRequestRestoreCheckpoint?.(workspaceRestore.protectiveCheckpointId!, {
                      fromForkedDivider: Boolean(workspaceRestore.forkedSessionId),
                    })
                  }
                >
                  {undoLabel}
                </button>
              </>
            ) : null}
          </span>
          <span aria-hidden="true" className="h-px min-w-8 flex-1 bg-border-strong" />
        </div>
      )
    }

    const nativeRebuildMatch = /^(.+) native session rebuilt$/u.exec(message.content)
    const plainRestoreMatch = /^Restored (\d+) files?( & forked)?$/u.exec(message.content)
    const worktreeExitFailedPrefix = 'Pact could not switch back to Main. '
    const worktreeEnterFailedPrefix = 'Pact could not switch to the worktree. '
    const worktreeManualContinueText =
      'Worktree switch completed. Automatic continuation was unavailable. Send a message to continue.'
    const nativeRebuild = Boolean(nativeRebuildMatch)
    const systemText = nativeRebuildMatch
      ? t('conversation.system.context_carryover')
      : message.content.startsWith(worktreeExitFailedPrefix)
        ? t('conversation.system.worktree_exit_failed', {
            detail: message.content.slice(worktreeExitFailedPrefix.length),
          })
        : message.content.startsWith(worktreeEnterFailedPrefix)
          ? t('conversation.system.worktree_enter_failed', {
              detail: message.content.slice(worktreeEnterFailedPrefix.length),
            })
          : message.content === worktreeManualContinueText
            ? t('conversation.system.worktree_switch_manual_continue')
            : plainRestoreMatch
              ? plainRestoreMatch[2]
                ? t('conversation.system.restored_files_forked', {
                    count: Number(plainRestoreMatch[1]!),
                  })
                : t('conversation.system.restored_files', { count: Number(plainRestoreMatch[1]!) })
              : message.content
    if (nativeRebuild) {
      return (
        <div
          data-pact-message-id={message.id}
          data-pact-carryover-divider
          tabIndex={-1}
          ref={(element) => onRegisterMessageElement(message.id, element)}
          className="flex items-center gap-3 py-2 text-caption text-tertiary select-none"
        >
          <hr aria-hidden="true" className="h-px min-w-8 flex-1 border-0 bg-border" />
          <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <RefreshCw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
            <span>{systemText}</span>
          </span>
          <hr aria-hidden="true" className="h-px min-w-8 flex-1 border-0 bg-border" />
        </div>
      )
    }
    return (
      <div
        data-pact-message-id={message.id}
        tabIndex={-1}
        ref={(element) => onRegisterMessageElement(message.id, element)}
        className="py-1 text-center text-caption text-tertiary"
      >
        <span>{systemText}</span>
      </div>
    )
  }

  const isUser = message.role === 'user'
  const backgroundReport = isConversationBackgroundReport(message)
  const retryInThisSlot =
    activeRun &&
    !message.segmentFrozen &&
    (message.runId === activeRun.id || message.state !== 'complete') &&
    message.replyToMessageId ===
      (activeRun.steerSummary?.lastInputMessageId ?? activeRun.userMessageId) &&
    message.agentId === activeRun.agentId &&
    (message.roleId ?? LEAD_ROLE_ID) === (activeRun.roleId ?? LEAD_ROLE_ID) &&
    !message.delegationId &&
    !activeRun.delegationId &&
    history.window?.sourceMessageId !== message.id
  const messageRun = retryInThisSlot
    ? activeRun
    : message.runId
      ? runsById.get(message.runId)
      : undefined
  const replyRecipientBadge =
    isUser && messageRun?.collaboration?.stage === 'reply'
      ? (() => {
          const targetInput = {
            roleId: messageRun.roleId ?? message.roleId,
            roleSlug: messageRun.roleSlug ?? message.roleSlug,
            roleDisplayName: messageRun.roleDisplayName ?? message.roleDisplayName,
            agentId: message.route?.type === 'agent' ? message.route.agentId : messageRun.agentId,
          }
          const label = resolveSessionRoleLabel(session.settings, targetInput, {
            style: 'badge',
            t,
          })
          if (label === t('conversation.role.lead')) return undefined
          return {
            label,
            ariaLabel: t('conversation.message.reply_to_aria', {
              role: resolveSessionRoleLabel(session.settings, targetInput, {
                style: 'display',
                t,
              }),
            }),
          }
        })()
      : undefined
  const activityRunId = messageRun?.id ?? message.runId
  const visibleContent =
    message.role === 'assistant'
      ? projectAssistantDisplayText(message.content, {
          phase: assistantDisplayPhase(message.state),
        })
      : message.content
  const messageMeta = history.window?.messageMeta[message.id]
  const sentComments = history.window?.sentCommentsByMessage[message.id]
  const commentsLoaded = Boolean(history.window?.loadedCommentMessageIds[message.id])
  const commentOnly =
    isUser &&
    !message.content &&
    !message.terminalAttachments?.length &&
    !message.conversationAttachments?.length &&
    messageMeta?.hasComments
  const attachmentOnly =
    isUser &&
    !message.content.trim() &&
    !messageMeta?.oversized &&
    Boolean(message.terminalAttachments?.length || message.conversationAttachments?.length)
  const isLastAssistantInRun =
    !isUser && (!message.runId || activityOwnerMessageByRun.get(message.runId) === message.id)
  const ownsRunActivity = Boolean(
    retryInThisSlot ||
    (message.runId && activityOwnerMessageByRun.get(message.runId) === message.id),
  )
  const segmentOrdinal = message.segmentOrdinal ?? 0
  const segmentActivities = activityRunId
    ? (activitiesBySegment.get(activitySegmentKey(activityRunId, segmentOrdinal)) ?? [])
    : []
  const runActive = Boolean(
    !message.segmentFrozen &&
    messageRun &&
    messageRun.controlDisposition !== 'abandoned' &&
    (messageRun.id === activeRun?.id ||
      (snapshot?.nativeContexts ?? []).some(
        (context) =>
          context.lastRunId === messageRun.id &&
          (context.continuationState === 'responding' ||
            context.continuationState === 'waiting_user'),
      )),
  )
  const segmentOutcome: 'completed' | 'stopped' | 'interrupted' = message.segmentFrozen
    ? 'completed'
    : resolveRunSegmentOutcome(messageRun)
  const pendingPeerAgentId =
    !activeRun &&
    !recoveryLocked &&
    !isUser &&
    !backgroundReport &&
    !message.segmentFrozen &&
    message.replyToMessageId === pendingRoutedMessage?.id &&
    message.agentId !== pendingRoutedAgentId
      ? pendingRoutedAgentId
      : undefined
  const hasVisibleAssistantProse = Boolean(
    !isUser &&
    (visibleContent.trim().length > 0 ||
      messageMeta?.oversized ||
      (backgroundReport && message.state === 'incomplete')),
  )
  const activeSegmentKey = activityRunId
    ? activitySegmentKey(activityRunId, segmentOrdinal)
    : undefined
  const hasLiveWorkLogDetail = Boolean(
    segmentActivities.length > 0 ||
    messageMeta?.workLogSummary ||
    messageRun?.preparing ||
    (activeSegmentKey &&
      (history.loadingActivityKey === activeSegmentKey ||
        history.window?.activitySegments[activeSegmentKey]?.manual)),
  )
  const canHostMildLoopBreaker = Boolean(
    isLastAssistantInRun && activityRunId === activeRun?.id && mildLoopBreaker,
  )
  const showLiveWorkLog = Boolean(
    !isUser &&
    runActive &&
    activityRunId &&
    (!hasVisibleAssistantProse || hasLiveWorkLogDetail || canHostMildLoopBreaker),
  )
  const hasLiveBottomRow = Boolean(showLiveWorkLog || pendingPeerAgentId)
  const showUserSideChatBadge = Boolean(
    !isSideChat && isUser && message.originSideChat && onOpenSideChat,
  )
  const isDirectResumedRun = Boolean(messageRun?.resumeFromRunId && !messageRun.delegationId)
  const isCleanBriefMessage =
    !isDirectResumedRun &&
    (message.contextMode === 'clean_brief' || messageRun?.contextMode === 'clean_brief')
  const showUserCleanBriefBadge = !isSideChat && isUser && isCleanBriefMessage
  const showUserResumedReviewBadge = !isSideChat && isUser && isDirectResumedRun
  const priorDirectResumeTarget = resolvePriorDirectResumeAction({
    run: messageRun,
    runsById,
    snapshot,
    onSelectSpecialistRun,
    onViewSavedResponse,
  })
  const hasUnfinishedTask = Boolean(
    snapshot?.collaborationTask && snapshot.collaborationTask.status !== 'complete',
  )
  const canResendFreshTargetRole = Boolean(
    !hasUnfinishedTask &&
    messageRun?.roleId &&
    resolveRoleById(resolveActiveRoles(session.settings.roles), messageRun.roleId)?.capability ===
      'read_only',
  )
  const showDirectResumeFailedBar = Boolean(
    !isSideChat &&
    isUser &&
    isDirectResumedRun &&
    messageRun &&
    messageRun.status === 'failed' &&
    (messageRun.failureKind === 'context_resume_failed' ||
      messageRun.failureKind === 'native_session_occupied') &&
    isConfirmedUnstartedRunFields(messageRun, true),
  )
  const crossSessionOrigin = !isSideChat && isUser ? message.originCrossSession : undefined
  const runSessionControlActions = !isUser
    ? ownsRunActivity && activityRunId
      ? (snapshot?.sessionControlActions ?? []).filter(
          (action) => action.sourceRunId === activityRunId || action.sourceMessageId === message.id,
        )
      : (snapshot?.sessionControlActions ?? []).filter(
          (action) =>
            (action.kind === 'enter_worktree' || action.kind === 'exit_worktree') &&
            action.sourceMessageId === message.id,
        )
    : []
  const runSkillProposals =
    !isUser && ownsRunActivity && activityRunId
      ? (snapshot?.skillChangeProposals ?? []).filter(
          (proposal) => proposal.runId === activityRunId,
        )
      : []
  const userEnterWorktreeActions = isUser
    ? (snapshot?.sessionControlActions ?? []).filter(
        (action) =>
          (action.kind === 'enter_worktree' || action.kind === 'exit_worktree') &&
          action.sourceMessageId === message.id,
      )
    : []
  const workflowHandoff =
    isUser &&
    !messageMeta?.oversized &&
    !messageMeta?.hasComments &&
    !message.images?.length &&
    !message.terminalAttachments?.length &&
    !message.conversationAttachments?.length &&
    !message.originSideChat
      ? message.workflowHandoff
      : undefined
  if (workflowHandoff) {
    return (
      <WorkflowHandoffRow
        messageId={message.id}
        content={visibleContent}
        createdAt={message.createdAt}
        fromAgentId={workflowHandoff.fromAgentId}
        fromLabel={workflowHandoff.fromLabel}
        copyResult={copyFeedback?.messageId === message.id ? copyFeedback.result : undefined}
        onCopy={onCopyMessage}
        onRegisterElement={onRegisterMessageElement}
      />
    )
  }
  const resolvedAgentId: RuntimeAgentId | undefined = message.agentId ?? messageRun?.agentId
  const resolvedRoleId = message.roleId ?? messageRun?.roleId ?? LEAD_ROLE_ID
  const resolvedDelegationId = message.delegationId ?? messageRun?.delegationId
  const isDelegatedSpecialistMessage = checkDelegatedSpecialistMessage(message, messageRun)

  if (isDelegatedSpecialistMessage) {
    const matchingDelegation = snapshot?.delegations?.find(
      (entry) =>
        entry.id === resolvedDelegationId ||
        (messageRun && entry.specialistRunId === messageRun.id),
    )
    const crestLabel = formatDelegatedRoleCrestLabel(
      {
        roleId: resolvedRoleId,
        roleSlug: message.roleSlug ?? messageRun?.roleSlug ?? matchingDelegation?.targetRoleSlug,
        roleDisplayName:
          message.roleDisplayName ??
          messageRun?.roleDisplayName ??
          matchingDelegation?.targetRoleDisplayName,
        agentId: resolvedAgentId,
      },
      t,
    )
    const summary = extractExpertRowSummary(
      matchingDelegation?.goal,
      visibleContent,
      runActive,
      messageRun?.status,
      t,
    )
    const settlementDelegation = matchDelegationSettlementForRun(
      messageRun?.id ?? message.runId,
      matchingDelegation,
    )
    const outcomeLabel =
      !runActive &&
      messageRun?.status === 'completed' &&
      settlementDelegation?.outcomeKind &&
      settlementDelegation.outcomeKind !== 'done'
        ? outcomeBadgeMeta(settlementDelegation.outcomeKind, t).label
        : undefined
    const baseMeta = formatExpertRowMeta(
      {
        run: messageRun,
        capability:
          message.roleCapability ?? messageRun?.roleCapability ?? matchingDelegation?.capability,
        active: runActive,
        resumed: Boolean(
          messageRun?.resumeFromDelegationId ??
          matchingDelegation?.resumeFromDelegationId ??
          messageRun?.resumeFromRunId,
        ),
        liveStep: messageRun ? liveStepByRunId?.get(messageRun.id) : undefined,
      },
      t,
    )
    const leadCancelledLabel = formatLeadCancelledLabel(messageRun, settlementDelegation, t)
    const bodyOutcome =
      !runActive && (messageRun || settlementDelegation)
        ? resolveSpecialistOutcomePresentation(
            { run: messageRun, delegation: settlementDelegation },
            t,
          )
        : undefined
    const metaPrefix = bodyOutcome?.isAbnormalTerminal
      ? undefined
      : (leadCancelledLabel ?? outcomeLabel)
    const meta = metaPrefix
      ? [metaPrefix, baseMeta.text].filter(Boolean).join(' · ')
      : baseMeta.text
    const targetRunId = messageRun?.id ?? message.runId
    const stopSlug =
      message.roleSlug ??
      messageRun?.roleSlug ??
      matchingDelegation?.targetRoleSlug ??
      resolvedAgentId ??
      'specialist'
    return (
      <article
        tabIndex={-1}
        className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : ''}`}
        data-pact-speaker={resolvedAgentId ?? 'codex'}
        data-pact-message-id={message.id}
        data-pact-expert-row={message.roleSlug ?? messageRun?.roleSlug ?? resolvedRoleId}
        ref={(element) => onRegisterMessageElement(message.id, element)}
      >
        <DelegatedExpertRow
          runId={targetRunId}
          crestLabel={crestLabel}
          stopSlug={stopSlug}
          agentId={resolvedAgentId}
          summary={summary}
          meta={meta}
          metaAccent={baseMeta.accent}
          liveStep={baseMeta.liveStep}
          outcome={bodyOutcome}
          active={runActive}
          selected={Boolean(targetRunId && selectedSpecialistRunId === targetRunId)}
          onSelect={targetRunId ? onSelectSpecialistRun : undefined}
          onStop={
            canStopSpecialistIndividually(messageRun) && targetRunId
              ? onStopSpecialistRun
              : undefined
          }
          stopDisabled={disabled || recoveryLocked}
        />
        {settlementDelegation && !settlementDelegation.fanoutBatchId && onRetryResumeDelegation ? (
          <DelegationResumeRecoveryBar
            delegation={settlementDelegation}
            disabled={disabled || recoveryLocked}
            inline
            onRetryResume={onRetryResumeDelegation}
          />
        ) : null}
        {runSessionControlActions.length > 0 ? (
          <SessionControlReceiptList
            actions={runSessionControlActions}
            selectedActionId={selectedLinkedActionId}
            onInspectWorktree={onInspectLinkedWorktree}
            onOpenSession={onOpenSession}
          />
        ) : null}
        {turnFooterElement}
      </article>
    )
  }

  const directRoleCrestLabel = !isUser
    ? resolveDirectRoleCrestLabel(
        {
          roleId: resolvedRoleId,
          roleDisplayName: message.roleDisplayName ?? messageRun?.roleDisplayName,
          roleSlug: message.roleSlug ?? messageRun?.roleSlug,
        },
        t,
      )
    : undefined
  const speaker = isUser
    ? t('conversation.role.you')
    : (directRoleCrestLabel ?? t('conversation.role.lead'))
  const isRepeatedLeadTurnHeader =
    suppressLeadHeader &&
    !isUser &&
    !backgroundReport &&
    !isCleanBriefMessage &&
    resolvedRoleId === LEAD_ROLE_ID

  return (
    <article
      tabIndex={-1}
      className={
        isUser
          ? `ml-auto flex min-w-0 flex-col ${messageMeta?.oversized ? 'w-full max-w-[min(86%,68ch)]' : 'w-fit max-w-[min(78%,68ch)]'}`
          : 'flex w-full min-w-0 flex-col'
      }
      data-pact-speaker={isUser ? 'user' : (message.agentId ?? 'codex')}
      data-pact-message-id={message.id}
      ref={(element) => onRegisterMessageElement(message.id, element)}
    >
      <div className="min-w-0 w-full">
        <div className="group/message flex min-w-0 flex-col">
          <div
            data-pact-message-bubble
            data-pact-cross-session-origin={crossSessionOrigin?.kind}
            className={
              isUser
                ? crossSessionOrigin
                  ? 'rounded-2xl border border-xmsg-border bg-xmsg-bg px-4 py-2.5 text-primary'
                  : 'rounded-2xl bg-speaker-user px-4 py-2.5 text-primary'
                : 'rounded-message px-0.5 py-0.5 text-primary'
            }
          >
            {isUser ? (
              <>
                <span className="sr-only">{t('conversation.role.you')}</span>
                {crossSessionOrigin ||
                replyRecipientBadge ||
                showUserSideChatBadge ||
                showUserCleanBriefBadge ||
                showUserResumedReviewBadge ? (
                  <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-1.5 text-caption">
                    {crossSessionOrigin
                      ? (() => {
                          const sourceDisplay =
                            crossSessionOrigin.crossProject && crossSessionOrigin.sourceProjectName
                              ? `${crossSessionOrigin.sourceProjectName} / ${crossSessionOrigin.sourceSessionTitle}`
                              : crossSessionOrigin.sourceSessionTitle
                          const label = t('conversation.cross_session.from', {
                            source: sourceDisplay,
                          })
                          return !crossSessionOrigin.sourceDeleted && onOpenSession ? (
                            <button
                              type="button"
                              data-pact-cross-session-chip
                              className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded py-0.5 text-caption font-medium text-xmsg-chip-fg transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                              title={t('conversation.cross_session.open_source_title', {
                                title: sourceDisplay,
                              })}
                              onClick={() =>
                                onOpenSession(
                                  crossSessionOrigin.sourceSessionId,
                                  crossSessionOrigin.sourceProjectId,
                                )
                              }
                            >
                              <ArrowUpRight
                                aria-hidden="true"
                                className="size-3 shrink-0"
                                strokeWidth={2}
                              />
                              <span className="truncate">{label}</span>
                            </button>
                          ) : (
                            <span
                              data-pact-cross-session-chip
                              title={
                                crossSessionOrigin.sourceDeleted
                                  ? t('conversation.cross_session.deleted_title')
                                  : undefined
                              }
                              className="inline-flex max-w-full items-center py-0.5 text-caption font-medium text-tertiary"
                            >
                              <span className="truncate">{label}</span>
                            </span>
                          )
                        })()
                      : null}
                    {replyRecipientBadge ? (
                      <span
                        className="rounded-md bg-accent-soft px-1.5 py-0.5 font-mono text-[11px] font-medium text-focus"
                        aria-label={replyRecipientBadge.ariaLabel}
                      >
                        {replyRecipientBadge.label}
                      </span>
                    ) : null}
                    {showUserResumedReviewBadge ? (
                      <ResumedReviewBadge onNavigate={priorDirectResumeTarget} t={t} />
                    ) : null}
                    {showUserCleanBriefBadge ? (
                      <span
                        data-pact-clean-brief-badge="user"
                        className="inline-flex items-center gap-1 rounded-pill border border-focus/30 bg-accent-soft px-2 py-0.5 text-[11px] font-medium leading-none text-focus"
                      >
                        <Sparkles
                          aria-hidden="true"
                          className="size-3 shrink-0"
                          strokeWidth={1.85}
                        />
                        {t('conversation.context_mode.clean_on')}
                      </span>
                    ) : null}
                    {showUserSideChatBadge && message.originSideChat && onOpenSideChat ? (
                      <button
                        type="button"
                        className="pact-side-chat-from-badge pact-pressable inline-flex cursor-pointer items-center gap-1 rounded-pill border border-border bg-surface-raised/90 px-2 py-0.5 text-caption font-medium leading-none text-secondary transition-colors hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                        title={t('conversation.message.open_side_chat_title', {
                          title: resolveSideChatTitle
                            ? resolveSideChatTitle(
                                message.originSideChat.sideChatId,
                                message.originSideChat.sideChatTitle,
                              )
                            : message.originSideChat.sideChatTitle,
                        })}
                        onClick={() => onOpenSideChat(message.originSideChat!.sideChatId)}
                      >
                        <CornerUpLeft
                          aria-hidden="true"
                          className="size-3 shrink-0"
                          strokeWidth={1.75}
                        />
                        {t('conversation.message.from_side_chat')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : isRepeatedLeadTurnHeader ? null : (
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption">
                <SpeakerCrest agentId={resolvedAgentId} label={directRoleCrestLabel} />
                {backgroundReport ? (
                  <span className="text-tertiary">
                    {message.historicalBackgroundReport
                      ? t('conversation.message.background_update_earlier')
                      : t('conversation.message.background_update')}
                  </span>
                ) : messageRun ? (
                  <RunConfiguration run={messageRun} />
                ) : null}
                {!backgroundReport && isDirectResumedRun ? (
                  <ResumedReviewBadge onNavigate={priorDirectResumeTarget} t={t} />
                ) : !backgroundReport && isCleanBriefMessage ? (
                  <span
                    data-pact-clean-brief-badge="assistant"
                    className="inline-flex items-center gap-1 rounded-pill border border-focus/30 bg-accent-soft px-2 py-0.5 text-[11px] font-medium leading-none text-focus"
                  >
                    <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                    {t('conversation.context_mode.fresh_view_badge')}
                  </span>
                ) : null}
              </div>
            )}

            {!isUser && activityRunId && !runActive ? (
              <RunWorkLog
                runId={activityRunId}
                segmentOrdinal={segmentOrdinal}
                segmentOutcome={segmentOutcome}
                summary={messageMeta?.workLogSummary}
                agentId={resolvedAgentId}
                activities={segmentActivities}
                active={false}
                progressSteps={
                  ownsRunActivity ? archivedLeadProgressSteps(messageRun, isSideChat) : undefined
                }
                history={history}
                onRead={onBeginDetailRead}
                onOpenSkillDocument={onOpenSkillDocument}
              />
            ) : null}

            {!isUser &&
            !runActive &&
            !message.segmentFrozen &&
            messageRun &&
            !hasVisibleAssistantProse &&
            !message.images?.length &&
            !messageMeta?.hasComments &&
            runSessionControlActions.length === 0 &&
            !messageMeta?.workLogSummary &&
            segmentActivities.length === 0 &&
            !(ownsRunActivity && archivedLeadProgressSteps(messageRun, isSideChat)?.length) &&
            !messageRun.collaboration &&
            !messageRun.workspaceChanges &&
            (!activeSegmentKey ||
              (history.loadingActivityKey !== activeSegmentKey &&
                history.activityError?.key !== activeSegmentKey)) ? (
              <HistoricalRunOutcomeLine run={messageRun} />
            ) : null}

            {isUser ||
            message.state !== 'streaming' ||
            hasVisibleAssistantProse ||
            Boolean(message.images?.length) ||
            Boolean(messageMeta?.hasComments) ||
            runSessionControlActions.length > 0 ||
            runSkillProposals.length > 0 ? (
              <div
                className={
                  isUser || (isRepeatedLeadTurnHeader && !(activityRunId && !runActive))
                    ? ''
                    : 'mt-2'
                }
              >
                {isUser && message.conversationAttachments?.length ? (
                  <SentConversationAttachmentCards
                    attachments={message.conversationAttachments}
                    hasBodyText={Boolean(
                      visibleContent.trim() ||
                      messageMeta?.oversized ||
                      message.terminalAttachments?.length,
                    )}
                    onOpenSession={onOpenSession}
                  />
                ) : null}
                {isUser && message.terminalAttachments?.length ? (
                  <SentTerminalAttachmentCards
                    attachments={message.terminalAttachments}
                    hasBodyText={Boolean(visibleContent.trim() || messageMeta?.oversized)}
                  />
                ) : null}
                {backgroundReport && message.state === 'incomplete' ? (
                  <p className="text-caption text-secondary">
                    {t('conversation.message.background_unsaved')}
                  </p>
                ) : messageMeta?.oversized ? (
                  <LargeMessagePreview
                    preview={
                      message.role === 'assistant'
                        ? projectAssistantDisplayText(messageMeta.oversized.preview, {
                            phase: 'preview',
                          })
                        : messageMeta.oversized.preview
                    }
                  />
                ) : !commentOnly && !attachmentOnly ? (
                  <MessageMarkdown
                    content={visibleContent}
                    skills={isUser ? (message.skills ?? []) : undefined}
                    streaming={message.state === 'streaming'}
                    onOpenProjectFile={onOpenProjectFile}
                    messageId={message.id}
                    onCreateComment={
                      recoveryLocked || inputTakeover ? undefined : onCreateMessageComment
                    }
                    onAskInSideChat={
                      !isSideChat &&
                      !backgroundReport &&
                      !messageMeta?.oversized &&
                      message.state !== 'streaming' &&
                      (isUser || message.role === 'assistant')
                        ? onAskInSideChat
                        : undefined
                    }
                    independentCheckRoleSlug={independentCheckRoleSlug}
                    onIndependentCheck={
                      !isSideChat &&
                      !recoveryLocked &&
                      !inputTakeover &&
                      !backgroundReport &&
                      !messageMeta?.oversized &&
                      message.state !== 'streaming' &&
                      (isUser || message.role === 'assistant')
                        ? onIndependentCheck
                        : undefined
                    }
                  />
                ) : null}
                {message.images?.length ? (
                  <ConversationImages
                    sessionId={session.id}
                    images={message.images.map((image) => ({
                      id: image.id,
                      name: image.name,
                      status: 'ready',
                      image,
                    }))}
                    onOpen={(image) => onOpenGallery(message.images!, image.id)}
                  />
                ) : null}
                {messageMeta?.hasComments ? (
                  <SentComments
                    comments={sentComments}
                    loading={!commentsLoaded && !history.window?.commentError}
                    error={commentsLoaded ? undefined : history.window?.commentError}
                    commentOnly={Boolean(commentOnly)}
                    onRetry={history.retryComments}
                    onOpenComment={onOpenComment}
                    hasMore={history.commentPages?.[message.id]?.hasMore ?? true}
                    hasEarlier={history.commentPages?.[message.id]?.hasEarlier}
                    paging={
                      history.loadingCommentsFor === '*' ||
                      history.loadingCommentsFor === message.id
                    }
                    onNext={() => history.loadCommentPage?.(message.id)}
                    onFirst={() => history.loadCommentPage?.(message.id, true)}
                  />
                ) : null}
                {runSessionControlActions.length > 0 ? (
                  <SessionControlReceiptList
                    actions={runSessionControlActions}
                    selectedActionId={selectedLinkedActionId}
                    onInspectWorktree={onInspectLinkedWorktree}
                    onOpenSession={onOpenSession}
                  />
                ) : null}
                {runSkillProposals.length > 0 ? (
                  <SkillProposalList
                    proposals={runSkillProposals}
                    projectRunActive={Boolean(
                      activeRun ||
                      snapshot?.workspaceMutationBlocked ||
                      snapshot?.writerActiveReadOnly,
                    )}
                  />
                ) : null}
              </div>
            ) : null}
          </div>

          {showLiveWorkLog && activityRunId ? (
            <RunWorkLog
              runId={activityRunId}
              segmentOrdinal={segmentOrdinal}
              summary={messageMeta?.workLogSummary}
              startedAt={
                messageMeta?.workLogSummary?.startedAt ??
                (segmentOrdinal === 0 ? messageRun?.createdAt : undefined) ??
                message.createdAt
              }
              agentId={resolvedAgentId}
              activities={segmentActivities}
              active
              fallbackLabel={messageRun?.preparing ? t('conversation.run.preparing') : undefined}
              mildLoopBreaker={canHostMildLoopBreaker ? mildLoopBreaker : undefined}
              history={history}
              onRead={onBeginDetailRead}
              onOpenSkillDocument={onOpenSkillDocument}
            />
          ) : pendingPeerAgentId ? (
            <MessageResponseIndicator agentId={pendingPeerAgentId} />
          ) : null}

          {showDirectResumeFailedBar && messageRun ? (
            <div
              role="alert"
              data-pact-direct-resume-failed={messageRun.id}
              className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-warning-foreground/25 bg-status-warning-muted/55 px-3 py-2 text-caption text-status-warning-foreground"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <TriangleAlert
                  aria-hidden="true"
                  className="size-3.5 shrink-0"
                  strokeWidth={1.85}
                />
                <span>{t('conversation.context_mode.resume_failed_title')}</span>
              </span>
              {onResendFreshThread ? (
                <button
                  type="button"
                  data-pact-resend-fresh-thread={messageRun.id}
                  disabled={
                    (resendFreshDisabled ?? disabled) ||
                    sending ||
                    stopping ||
                    recoveryLocked ||
                    inputTakeover ||
                    responseInProgress ||
                    Boolean(activeRun) ||
                    !canResendFreshTargetRole
                  }
                  onClick={() => void onResendFreshThread(messageRun)}
                  className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-pill border border-border-strong bg-surface-raised px-2.5 text-[11.5px] font-medium text-primary transition-colors hover:border-focus/45 hover:text-focus focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  <RefreshCw aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
                  <span>{t('conversation.context_mode.resend_fresh_thread')}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {userEnterWorktreeActions.length > 0 ? (
            <div className="mt-2 w-full">
              <SessionControlReceiptList
                actions={userEnterWorktreeActions}
                selectedActionId={selectedLinkedActionId}
                onInspectWorktree={onInspectLinkedWorktree}
                onOpenSession={onOpenSession}
              />
            </div>
          ) : null}

          {!isUser &&
          !isSideChat &&
          messageRun?.codeTrail &&
          messageRun.codeTrail.segmentOrdinal === segmentOrdinal ? (
            <CodeTrailCard
              sessionId={message.sessionId}
              runId={messageRun.id}
              trail={messageRun.codeTrail}
            />
          ) : null}

          {!suppressInlineActions ? (
            <MessageHoverActions
              messageId={message.id}
              content={visibleContent}
              longMessage={Boolean(messageMeta?.oversized)}
              createdAt={message.createdAt}
              speaker={speaker}
              isUser={isUser}
              compact={hasLiveBottomRow}
              forceVisible={!isUser && turnActionsVisible}
              copyResult={copyFeedback?.messageId === message.id ? copyFeedback.result : undefined}
              onCopy={onCopyMessage}
              onFork={
                isMessageForkEligible({
                  message,
                  messageRun,
                  isLastAssistantInRun,
                  isSideChat,
                  canFork,
                })
                  ? onRequestFork
                  : undefined
              }
              forkDisabled={forkDisabled}
            />
          ) : null}
        </div>
      </div>

      {!isUser &&
      isLastAssistantInRun &&
      messageRun?.collaboration &&
      !['starting', 'running', 'recovering'].includes(messageRun.status) ? (
        <CollaborationReview
          session={session}
          run={messageRun}
          latestRunId={latestRun?.id}
          onOpenPlan={onOpenRecordedPlan}
          onOpenProjectFile={onOpenProjectFile}
          onCreateReportComment={recoveryLocked || inputTakeover ? undefined : onCreatePlanComment}
          feedbackDraft={feedbackDraft}
          revealReport={revealReport}
          revealReportRequestId={revealReportRequestId}
          revealReportBasis={revealReportBasis}
          revealReportOffset={revealReportOffset}
          onReportReady={onReportReady}
          renderedMessageId={message.id}
          reviewRepairSelection={reviewRepairSelection}
          onReviewRepairSelectionChange={onReviewRepairSelectionChange}
          draftComments={draftComments}
          activeDockVisible={activeDockVisible}
          commentingDisabled={recoveryLocked || inputTakeover}
          findingsRefreshKey={findingsRefreshKey}
          collaborationRevision={snapshot?.collaborationRevision}
          recoveryGeneration={recoveryGeneration}
        />
      ) : null}
    </article>
  )
})

function ChangeMetadata({ target }: { target: AgentRun }): React.JSX.Element {
  const { locale, t } = useI18n()
  const actorLabel =
    (target.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
      ? formatDelegatedRoleCrestLabel(
          {
            roleId: target.roleId,
            roleSlug: target.roleSlug,
            roleDisplayName: target.roleDisplayName,
            agentId: target.agentId,
          },
          t,
        )
      : t('conversation.role.lead')
  return (
    <p className="mb-1 flex flex-wrap items-center gap-1.5 px-0.5 text-caption text-tertiary">
      <span className={`font-medium ${speakerForegroundClass(target.agentId)}`}>{actorLabel}</span>
      <span aria-hidden="true">·</span>
      <time dateTime={target.createdAt}>
        {formatMessageDateTime(new Date(target.createdAt), locale)}
      </time>
      <span aria-hidden="true">·</span>
      <span>
        {target.controlDisposition === 'abandoned'
          ? t('conversation.run.status.cancelled')
          : target.status === 'interrupted'
            ? t('conversation.run.status.stopped')
            : target.status === 'failed'
              ? t('conversation.run.status.failed')
              : target.nativeEffectsState === 'pending' || target.nativeEffectsState === 'unknown'
                ? t('conversation.run.status.reply_finished')
                : t('conversation.run.status.completed')}
      </span>
    </p>
  )
}

function EditorialChangeGroup({
  run,
  rows,
  runsById,
  history,
  renderWorkspaceChanges,
  onViewSavedResponse,
}: {
  run: AgentRun
  rows: readonly ConversationTranscriptRow[]
  runsById: ReadonlyMap<string, AgentRun>
  history: ConversationHistoryControls
  renderWorkspaceChanges: (changeSet: WorkspaceChangeSet) => React.JSX.Element
  onViewSavedResponse: (messageId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const rowIndex = rows.findIndex((entry) => entry.key === `changes:${run.id}`)
  const previousRow = rowIndex > 0 ? rows[rowIndex - 1] : undefined
  const attachedToCompletedReply =
    previousRow?.message?.role === 'assistant' &&
    previousRow.message.runId === run.id &&
    run.status === 'completed' &&
    run.controlDisposition !== 'abandoned' &&
    run.nativeEffectsState !== 'pending' &&
    run.nativeEffectsState !== 'unknown'
  const group = history.window?.runArtifacts?.find((item) => item.latestRunId === run.id)
  const runRoleId = run.roleId ?? LEAD_ROLE_ID
  const visibleSiblingChangeRows = rows.filter(
    (entry) =>
      entry.key.startsWith('changes:') &&
      entry.run &&
      entry.run.id !== run.id &&
      entry.run.userMessageId === run.userMessageId &&
      entry.run.agentId === run.agentId &&
      (entry.run.roleId ?? LEAD_ROLE_ID) === runRoleId,
  ).length
  const previousCount = Math.max(0, (group?.totalCount ?? 1) - 1 - visibleSiblingChangeRows)
  const opened = history.window?.artifactHistory
  const sameGroup =
    opened?.userMessageId === run.userMessageId &&
    opened.agentId === run.agentId &&
    (opened.roleId ?? LEAD_ROLE_ID) === runRoleId
  const loadingGroup =
    history.loadingArtifacts?.userMessageId === run.userMessageId &&
    history.loadingArtifacts.agentId === run.agentId &&
    (history.loadingArtifacts.roleId ?? LEAD_ROLE_ID) === runRoleId
  const failure =
    history.artifactError?.userMessageId === run.userMessageId &&
    history.artifactError.agentId === run.agentId &&
    (history.artifactError.roleId ?? LEAD_ROLE_ID) === runRoleId
      ? history.artifactError.message
      : undefined
  const expanded = sameGroup || loadingGroup || Boolean(failure)
  const earlier = sameGroup
    ? opened.runIds.map((id) => runsById.get(id)).filter((item): item is AgentRun => Boolean(item))
    : []

  const renderSavedResult = (target: AgentRun): React.JSX.Element | null => {
    const id = target.responseMessageId
    if (!id || rows.some((row) => row.message?.id === id)) return null
    return (
      <button
        type="button"
        onClick={() => onViewSavedResponse(id)}
        className="pact-pressable mt-1 min-h-8 w-fit cursor-pointer rounded-control px-2 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
      >
        {t('conversation.run.view_response')}
      </button>
    )
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-2">
        {!attachedToCompletedReply ? <ChangeMetadata target={run} /> : null}
        {hasVisibleChanges(run) && run.workspaceChanges
          ? renderWorkspaceChanges(run.workspaceChanges)
          : null}
        {run.controlDisposition === 'abandoned' ? renderSavedResult(run) : null}
      </div>
      {previousCount > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={expanded}
            disabled={Boolean(history.loadingArtifacts) && !loadingGroup}
            onClick={() =>
              expanded
                ? history.closeRunArtifacts()
                : void history.loadRunArtifacts(
                    run.userMessageId,
                    run.agentId,
                    undefined,
                    runRoleId,
                  )
            }
            className="pact-pressable inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-control px-2 text-caption text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('conversation.run.previous_attempts', { count: previousCount })}
            <ChevronDown
              className={`size-3.5 transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
          {expanded ? (
            <div className="mt-1 flex min-w-0 flex-col gap-group">
              {earlier.toReversed().map((previous) => (
                <div key={previous.id} className="min-w-0">
                  <ChangeMetadata target={previous} />
                  {hasVisibleChanges(previous) && previous.workspaceChanges
                    ? renderWorkspaceChanges(previous.workspaceChanges)
                    : null}
                  {renderSavedResult(previous)}
                </div>
              ))}
              {loadingGroup ? (
                <p className="px-2 text-caption text-secondary" aria-busy="true">
                  {t('conversation.run.loading_earlier')}
                </p>
              ) : null}
              {failure ? (
                <p className="px-2 text-caption text-status-warning-foreground" role="alert">
                  {failure}
                </p>
              ) : null}
              {failure || (sameGroup && opened.nextBefore) ? (
                <button
                  type="button"
                  disabled={loadingGroup}
                  onClick={() =>
                    void history.loadRunArtifacts(
                      run.userMessageId,
                      run.agentId,
                      failure ? history.artifactError?.before : opened?.nextBefore,
                      runRoleId,
                    )
                  }
                  className="pact-pressable min-h-8 w-fit cursor-pointer rounded-control px-2 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                >
                  {failure ? t('common.retry') : t('conversation.run.load_earlier')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function MessageResponseIndicator({
  agentId,
  label,
}: {
  agentId: RuntimeAgentId
  label?: string | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const name = label ?? t('conversation.role.lead')
  return (
    <div className="mt-1.5 flex justify-start">
      <output
        className={`inline-flex h-5 items-center gap-1 rounded-pill px-2.5 ${speakerCrestClasses(agentId)}`}
        aria-label={t('conversation.message.responding_aria', { name })}
      >
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            aria-hidden="true"
            className="size-1 rounded-full bg-current animate-[pulse_1.2s_ease-in-out_infinite] motion-reduce:animate-none"
            style={{ animationDelay: `${index * 160}ms` }}
          />
        ))}
      </output>
    </div>
  )
}

function HistoricalRunOutcomeLine({ run }: { readonly run: AgentRun }): React.JSX.Element | null {
  const { t } = useI18n()
  let label: string | undefined
  let outcomeKind: string | undefined
  if (isUserStoppedRun(run)) {
    label = t('conversation.run_outcome.stopped')
    outcomeKind = 'stopped'
  } else if (run.failureKind === 'context_limit') {
    label = t('conversation.run_outcome.context_limit')
    outcomeKind = 'context_limit'
  } else if (run.status === 'failed' || run.status === 'interrupted') {
    if (run.dispatchPhase === 'ended') {
      label = t('conversation.run_outcome.reply_interrupted')
      outcomeKind = 'reply_interrupted'
    } else {
      label = t('conversation.run_outcome.interrupted_before_completion')
      outcomeKind = 'interrupted_before_completion'
    }
  } else if (run.status === 'completed') {
    label = t('conversation.run_outcome.no_visible_output')
    outcomeKind = 'no_visible_output'
  }
  if (!label) return null
  return (
    <p
      data-pact-run-outcome={outcomeKind}
      className="mt-1.5 text-caption leading-snug text-tertiary"
    >
      {label}
    </p>
  )
}

function RunWorkLog({
  runId,
  segmentOrdinal = 0,
  segmentOutcome = 'completed',
  summary,
  startedAt,
  agentId,
  activities,
  active,
  fallbackLabel,
  mildLoopBreaker,
  progressSteps,
  history,
  onRead,
  onOpenSkillDocument,
}: {
  runId: string
  segmentOrdinal?: number | undefined
  segmentOutcome?: 'completed' | 'stopped' | 'interrupted' | undefined
  summary?: WorkLogSegmentSummary | undefined
  startedAt?: string | undefined
  agentId?: RuntimeAgentId | undefined
  activities: AgentActivity[]
  active: boolean
  fallbackLabel?: string | undefined
  mildLoopBreaker?: MildLoopBreakerInline | undefined
  progressSteps?: readonly RunProgressStep[] | undefined
  history: ConversationHistoryControls
  onRead: () => void
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
}): React.JSX.Element | null {
  const { t, tKey } = useI18n()
  const key = activitySegmentKey(runId, segmentOrdinal)
  const residentSegment = history.window?.activitySegments[key]
  const detailError =
    history.activityError?.key === key
      ? history.activityError.messageKey
        ? (tKey(history.activityError.messageKey) ?? history.activityError.message)
        : history.activityError.message
      : undefined
  const truncated = Boolean(residentSegment?.truncated)
  const loading = history.loadingActivityKey === key
  const archivedProgressSteps =
    !active && progressSteps && progressSteps.length > 0 ? progressSteps : undefined
  const handleLoadMoreBody: typeof history.loadMoreActivityBody = (source) => {
    onRead()
    history.loadMoreActivityBody(source)
  }

  if (active) {
    return (
      <LiveActivityBar
        activities={activities}
        agentId={agentId}
        startedAt={startedAt ?? summary?.startedAt}
        fallbackLabel={fallbackLabel}
        mildLoopBreaker={mildLoopBreaker}
        expanded={Boolean(residentSegment?.manual)}
        loading={loading}
        truncated={truncated}
        totalSteps={summary?.toolSteps}
        oversizedActivities={history.oversizedActivities}
        expandedBody={history.expandedActivityBody}
        onLoadMoreBody={handleLoadMoreBody}
        onOpenSkillDocument={onOpenSkillDocument}
        onToggleExpanded={(next) => {
          if (next) {
            onRead()
            if (activities.length === 0) {
              void history.loadActivities(runId, segmentOrdinal)
            } else {
              history.setActivityReading?.(runId, true, segmentOrdinal)
            }
          } else {
            history.setActivityReading?.(runId, false, segmentOrdinal)
          }
        }}
      />
    )
  }

  if (!summary && activities.length === 0 && !detailError && !loading) {
    if (archivedProgressSteps) {
      return (
        <div className="mt-2">
          <ArchivedRunProgressSteps steps={archivedProgressSteps} agentId={agentId} />
        </div>
      )
    }
    return null
  }

  return (
    <div className="mt-2">
      <AgentActivityList
        key={`${runId}:${segmentOrdinal}`}
        activities={activities}
        summary={summary}
        segmentOrdinal={segmentOrdinal}
        segmentOutcome={segmentOutcome}
        active={false}
        agentId={agentId}
        defaultExpanded={Boolean(residentSegment?.manual)}
        preserveExpanded={Boolean(residentSegment?.manual)}
        loading={loading}
        error={detailError}
        onRetry={() => {
          onRead()
          void history.loadActivities(runId, segmentOrdinal)
        }}
        onExpandedChange={(expanded) => {
          if (expanded) {
            onRead()
            if (activities.length === 0 || detailError) {
              void history.loadActivities(runId, segmentOrdinal)
            } else {
              history.setActivityReading?.(runId, true, segmentOrdinal)
            }
          } else {
            history.setActivityReading?.(runId, false, segmentOrdinal)
          }
        }}
        truncationNotice={
          truncated
            ? summary && summary.toolSteps > activities.filter((a) => a.kind === 'tool').length
              ? t('conversation.work_log.latest_50_of_total', { total: summary.toolSteps })
              : t('conversation.work_log.latest_50')
            : undefined
        }
        oversizedActivities={history.oversizedActivities}
        expandedBody={history.expandedActivityBody}
        onLoadMoreBody={handleLoadMoreBody}
        onOpenSkillDocument={onOpenSkillDocument}
        progressSteps={archivedProgressSteps}
      />
    </div>
  )
}

const MessageHoverActions = memo(function MessageHoverActions({
  messageId,
  content,
  longMessage,
  createdAt,
  speaker,
  isUser,
  compact = false,
  cardAttached = false,
  forceVisible = false,
  copyResult,
  onCopy,
  onFork,
  forkDisabled,
}: {
  messageId: string
  content: string
  longMessage: boolean
  createdAt: string
  speaker: string
  isUser: boolean
  compact?: boolean | undefined
  cardAttached?: boolean | undefined
  forceVisible?: boolean | undefined
  copyResult: 'copying' | 'copied' | 'failed' | undefined
  onCopy: (messageId: string, content: string) => Promise<void>
  onFork?: ((messageId: string) => void) | undefined
  forkDisabled: boolean
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const date = new Date(createdAt)
  const fullDate = formatMessageDateTime(date, locale)
  const copyLabel = longMessage
    ? t('conversation.message.copy_long_unavailable')
    : copyResult === 'copying'
      ? t('conversation.message.copying')
      : copyResult === 'copied'
        ? t('conversation.message.copied')
        : copyResult === 'failed'
          ? t('conversation.message.copy_failed')
          : isUser
            ? t('conversation.message.copy_yours')
            : t('conversation.message.copy_speaker', { speaker })
  const spacingClass = cardAttached ? 'mt-1.5 h-6 pl-0.5' : compact ? 'mt-0.5 h-5' : 'mt-1 h-6'
  const focusRevealClass = cardAttached
    ? 'group-has-[:focus-visible]/message:delay-0 group-has-[:focus-visible]/message:opacity-100'
    : 'group-focus-within/message:delay-0 group-focus-within/message:opacity-100'
  const visibilityClass = forceVisible
    ? 'delay-0 opacity-100'
    : `delay-150 opacity-0 group-hover/message:delay-0 group-hover/message:opacity-100 ${focusRevealClass}`

  return (
    <div
      className={`pointer-events-none flex shrink-0 items-center gap-1 whitespace-nowrap text-caption text-tertiary transition-opacity duration-[160ms] ease-out-pact [@media(hover:none)]:opacity-100 ${visibilityClass} ${spacingClass} ${isUser ? 'self-end' : 'self-start'}`}
      data-pact-message-actions
    >
      <time dateTime={createdAt} title={fullDate} aria-label={fullDate} className="tabular-nums">
        {formatMessageTime(date, locale)}
      </time>
      <button
        className="pointer-events-auto grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
        type="button"
        disabled={!content || copyResult === 'copying' || longMessage}
        aria-label={copyLabel}
        title={copyLabel}
        onClick={() => void onCopy(messageId, content)}
      >
        {copyResult === 'copied' ? (
          <Check aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
        ) : copyResult === 'failed' ? (
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
        ) : copyResult === 'copying' ? (
          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" strokeWidth={1.8} />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
        )}
      </button>
      {onFork ? (
        <button
          type="button"
          className="pointer-events-auto grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary disabled:cursor-default disabled:opacity-40"
          aria-label={t('conversation.message.fork_aria')}
          title={
            forkDisabled
              ? t('conversation.message.fork_disabled_title')
              : t('conversation.message.fork_aria')
          }
          disabled={forkDisabled}
          onClick={() => onFork(messageId)}
        >
          <Split aria-hidden="true" className="size-3.5 rotate-90" strokeWidth={1.8} />
        </button>
      ) : null}
      <output className="sr-only">
        {copyResult === 'copied'
          ? t('conversation.message.copied')
          : copyResult === 'failed'
            ? t('conversation.message.copy_failed_sr')
            : ''}
      </output>
    </div>
  )
})

const WorkflowHandoffRow = memo(function WorkflowHandoffRow({
  messageId,
  content,
  createdAt,
  fromAgentId,
  fromLabel,
  copyResult,
  onCopy,
  onRegisterElement,
}: {
  messageId: string
  content: string
  createdAt: string
  fromAgentId: RuntimeAgentId
  fromLabel: string
  copyResult: 'copying' | 'copied' | 'failed' | undefined
  onCopy: (messageId: string, content: string) => Promise<void>
  onRegisterElement: (messageId: string, element: HTMLElement | null) => void
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const date = new Date(createdAt)
  const fullDate = formatMessageDateTime(date, locale)
  const displayAction = content.trim().replace(/\.$/u, '')
  const localizedFromLabel =
    fromLabel === 'Lead'
      ? t('conversation.role.lead')
      : fromLabel === BUILTIN_ADVISOR_DEFAULT_NAME
        ? t('session_settings.builtin_advisor_name')
        : fromLabel
  const copyLabel =
    copyResult === 'copying'
      ? t('conversation.handoff.copying')
      : copyResult === 'copied'
        ? t('conversation.handoff.copied')
        : copyResult === 'failed'
          ? t('conversation.handoff.copy_failed')
          : t('conversation.handoff.copy')

  return (
    <article
      tabIndex={-1}
      data-pact-message-id={messageId}
      data-pact-workflow-handoff={fromAgentId}
      ref={(element) => onRegisterElement(messageId, element)}
      className="group/handoff flex min-h-6 w-full min-w-0 items-center gap-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-caption leading-5">
        <CornerDownRight
          aria-hidden="true"
          className={`size-3.5 shrink-0 ${speakerForegroundClass(fromAgentId)}`}
          strokeWidth={2}
        />
        <span className="font-medium text-secondary">{displayAction}</span>
        <span className="text-tertiary">
          {t('conversation.handoff.from', { label: localizedFromLabel })}
        </span>
      </span>
      <span
        aria-hidden="true"
        className="h-px min-w-6 flex-1 bg-border-strong/70 forced-colors:bg-[CanvasText]"
      />
      <div
        className="pointer-events-none flex shrink-0 items-center gap-1 whitespace-nowrap text-caption text-tertiary opacity-0 transition-opacity delay-150 duration-[160ms] ease-out-pact group-hover/handoff:delay-0 group-hover/handoff:opacity-100 group-focus-within/handoff:delay-0 group-focus-within/handoff:opacity-100 [@media(hover:none)]:opacity-100"
        data-pact-message-actions
      >
        <time dateTime={createdAt} title={fullDate} aria-label={fullDate} className="tabular-nums">
          {formatMessageTime(date, locale)}
        </time>
        <button
          className="pointer-events-auto grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors duration-150 hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
          type="button"
          disabled={!content || copyResult === 'copying'}
          aria-label={copyLabel}
          title={copyLabel}
          onClick={() => void onCopy(messageId, content)}
        >
          {copyResult === 'copied' ? (
            <Check aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          ) : copyResult === 'failed' ? (
            <X aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          ) : copyResult === 'copying' ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" strokeWidth={1.8} />
          ) : (
            <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          )}
        </button>
        <output className="sr-only">
          {copyResult === 'copied'
            ? t('conversation.message.copied')
            : copyResult === 'failed'
              ? t('conversation.message.copy_failed_sr')
              : ''}
        </output>
      </div>
    </article>
  )
})

function RunConfiguration({ run }: { run: AgentRun }): React.JSX.Element | null {
  const { t } = useI18n()
  const speed = run.observedSpeed === 'fast' ? t('conversation.speed.fast') : undefined
  const details = [run.model, run.effort, speed].filter((value): value is string => Boolean(value))
  if (!details.length) return null
  return (
    <span className="inline-flex min-w-0 items-center font-normal text-tertiary">
      <span className="truncate">{details.join(' · ')}</span>
    </span>
  )
}
