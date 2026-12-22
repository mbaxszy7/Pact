import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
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
  BUILTIN_ADVISOR_SLUG,
  isConfirmedUnstartedRunFields,
  isConversationBackgroundReport,
  isLeadProgressEligible,
  LEAD_ROLE_ID,
  resolveActiveRoles,
  resolveRoleById,
  projectAssistantDisplayText,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type { ReviewRepairSelection } from './ReviewFindingsCard'
import type { ConversationHistoryControls } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { AgentActivityList, LiveActivityBar } from './AgentActivityList'
import {
  CollaborationReview,
  type PlanTextSelection,
  type ReportTextSelection,
} from './CollaborationReview'
import {
  agentName,
  canStopSpecialistIndividually,
  formatElapsedDuration,
  formatLeadCancelLabel,
  formatMessageDateTime,
  formatMessageTime,
  hasRecordingWarning,
  hasVisibleChanges,
  isDelegatedSpecialistMessage as checkDelegatedSpecialistMessage,
  isMessageForkEligible,
  localizeBuiltinAdvisorName,
  resolveSessionRoleLabel,
  speakerCrestClasses,
  speakerForegroundClass,
} from './conversation-view-helpers'
import { activitySegmentKey } from './conversation-window'
import { ConversationImages } from './ConversationImages'
import {
  matchDelegationSettlementForRun,
  resolveSpecialistOutcomePresentation,
  type SpecialistOutcomePresentation,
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
import { formatCompactDuration } from './SessionUsageControl'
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
}

function SpeakerCrest({
  agentId,
  label,
  compact = false,
}: {
  agentId: RuntimeAgentId | undefined
  label?: string | undefined
  compact?: boolean | undefined
}): React.JSX.Element {
  const resolved: RuntimeAgentId = agentId ?? 'codex'
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-pill font-medium ${
        compact ? 'h-5 px-2 text-[11.5px]' : 'px-2.5 py-0.5 text-caption'
      } ${speakerCrestClasses(resolved)}`}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      <span>{label ?? agentName(resolved)}</span>
    </span>
  )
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

function formatDelegatedRoleCrestLabel(
  input: {
    roleId?: string | undefined
    roleSlug?: string | undefined
    roleDisplayName?: string | undefined
    agentId?: RuntimeAgentId | undefined
  },
  t: I18nRuntime['t'],
): string {
  if (input.roleSlug === BUILTIN_ADVISOR_SLUG) {
    return (
      localizeBuiltinAdvisorName(
        input.roleDisplayName,
        { roleId: input.roleId, roleSlug: input.roleSlug },
        t,
      ) ?? t('session_settings.builtin_advisor_name')
    )
  }
  if (input.roleSlug) return `@${input.roleSlug}`
  if (input.roleDisplayName) return input.roleDisplayName
  return t('conversation.role.specialist')
}

function extractExpertRowSummary(
  delegationGoal: string | undefined,
  content: string,
  active: boolean,
  status: AgentRun['status'] | undefined,
  t: I18nRuntime['t'],
): string {
  if (delegationGoal?.trim()) return delegationGoal.trim()
  const firstLine = content
    .split(/\r?\n/u)
    .map((line) =>
      line
        .replace(/^[#>*\-\s`]+/u, '')
        .replace(/`([^`]+)`/gu, '$1')
        .replace(/\*\*([^*]+)\*\*/gu, '$1')
        .replace(/__([^_]+)__/gu, '$1')
        .trim(),
    )
    .find((line) => line.length > 0)
  if (firstLine) return firstLine.slice(0, 140)
  if (active) return t('conversation.expert.working')
  if (status === 'failed') return t('conversation.expert.failed')
  if (status === 'interrupted') return t('conversation.expert.stopped')
  return t('conversation.expert.completed')
}

function formatLeadCancelledLabel(
  run: AgentRun | undefined,
  delegation: RoleDelegationSummary | undefined,
  t: I18nRuntime['t'],
): string | undefined {
  const isLeadCancelled =
    run?.failureKind === 'lead_cancelled' ||
    delegation?.cancelledBy === 'lead' ||
    delegation?.declineCode === 'lead_cancelled'
  if (!isLeadCancelled) return undefined
  return formatLeadCancelLabel(delegation?.cancelReason ?? delegation?.declineReason, t)
}

function formatExpertRowMeta(
  input: {
    run?: AgentRun | undefined
    capability?: 'read_only' | 'write' | undefined
    active: boolean
    resumed?: boolean | undefined
    liveStep?: string | undefined
  },
  t: I18nRuntime['t'],
): { readonly accent?: string | undefined; readonly text: string } {
  if (input.active) {
    return {
      ...(input.resumed ? { accent: t('conversation.expert.continued') } : {}),
      text: input.liveStep?.trim() || t('conversation.expert.working'),
    }
  }
  const parts: string[] = []
  let accent: string | undefined
  if (hasVisibleChanges(input.run) && input.run?.workspaceChanges) {
    const count = input.run.workspaceChanges.fileCount
    parts.push(t('conversation.expert.files_edited', { count }))
  } else if (input.resumed) {
    accent = t('conversation.expert.continued')
  } else if (input.capability === 'read_only' || input.run?.turnWriteAccess === 'read_only') {
    parts.push(t('conversation.expert.read_only'))
  }
  if (input.run) {
    const usage = input.run.usage
    const elapsed =
      usage?.durationMs !== undefined && usage.durationMs > 0
        ? formatCompactDuration(usage.durationMs)
        : formatElapsedDuration(input.run.createdAt, input.run.updatedAt, t)
    if (elapsed) parts.push(elapsed)
  }
  return { ...(accent ? { accent } : {}), text: parts.join(' · ') }
}

function assistantDisplayPhase(state: ConversationViewProjection['messages'][number]['state']) {
  return state === 'streaming'
    ? ('streaming' as const)
    : state === 'incomplete'
      ? ('incomplete' as const)
      : ('complete' as const)
}

export function EditorialMessageItem({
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
    return turnFooterElement ? (
      <div className="group/message flex w-full min-w-0 flex-col">
        {card}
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
    const isStopped =
      tailRun.status === 'interrupted' &&
      (tailRun.failureKind === 'user_stopped' || tailRun.nativeOutcome === 'interrupted')
    const isInterruptedOrFailed = tailRun.status === 'interrupted' || tailRun.status === 'failed'
    const tailOutcome: 'completed' | 'stopped' | 'interrupted' = isStopped
      ? 'stopped'
      : isInterruptedOrFailed
        ? 'interrupted'
        : 'completed'
    const tailBody = (
      <>
        {tailSummary || tailActivities.length > 0 ? (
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
          />
        ) : null}
        {isInterruptedOrFailed ? (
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
    return (
      <article
        className={`flex w-full min-w-0 flex-col ${turnFooterElement ? 'group/message' : ''}`}
        data-pact-speaker={placeholderRun.agentId}
      >
        <div className="min-w-0 w-full">
          <div className="rounded-message px-0.5 py-0.5" data-pact-message-bubble>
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
            <RunWorkLog
              runId={placeholderRun.id}
              segmentOrdinal={placeholderRun.steerSummary?.activeSegmentOrdinal ?? 0}
              summary={placeholderRun.steerSummary?.workLogSummary}
              startedAt={
                placeholderRun.steerSummary?.workLogSummary?.startedAt ?? placeholderRun.createdAt
              }
              agentId={placeholderRun.agentId}
              activities={
                activitiesBySegment.get(
                  activitySegmentKey(
                    placeholderRun.id,
                    placeholderRun.steerSummary?.activeSegmentOrdinal ?? 0,
                  ),
                ) ?? []
              }
              active={runActive}
              fallbackLabel={placeholderRun.preparing ? t('conversation.run.preparing') : undefined}
              progressSteps={archivedLeadProgressSteps(placeholderRun, isSideChat)}
              history={history}
              onRead={onBeginDetailRead}
            />
            <SessionControlReceiptList
              actions={(snapshot?.sessionControlActions ?? []).filter(
                (action) => action.sourceRunId === placeholderRun.id,
              )}
              selectedActionId={selectedLinkedActionId}
              onInspectWorktree={onInspectLinkedWorktree}
              onOpenSession={onOpenSession}
            />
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
    const nativeRebuild = Boolean(nativeRebuildMatch)
    const systemText = nativeRebuildMatch
      ? t('conversation.system.native_rebuilt', { agent: nativeRebuildMatch[1]! })
      : plainRestoreMatch
        ? plainRestoreMatch[2]
          ? t('conversation.system.restored_files_forked', { count: Number(plainRestoreMatch[1]!) })
          : t('conversation.system.restored_files', { count: Number(plainRestoreMatch[1]!) })
        : message.content
    return (
      <div
        data-pact-message-id={message.id}
        tabIndex={-1}
        ref={(element) => onRegisterMessageElement(message.id, element)}
        className={
          nativeRebuild
            ? 'flex items-center gap-3 py-1 text-caption text-tertiary'
            : 'py-1 text-center text-caption text-tertiary'
        }
      >
        {nativeRebuild ? <span aria-hidden="true" className="h-px flex-1 bg-border" /> : null}
        <span>{systemText}</span>
        {nativeRebuild ? <span aria-hidden="true" className="h-px flex-1 bg-border" /> : null}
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
    isUser && !message.content && !message.terminalAttachments?.length && messageMeta?.hasComments
  const terminalOnly =
    isUser &&
    !message.content.trim() &&
    !messageMeta?.oversized &&
    Boolean(message.terminalAttachments?.length)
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
    : messageRun?.status === 'interrupted' &&
        (messageRun.failureKind === 'user_stopped' || messageRun.nativeOutcome === 'interrupted')
      ? 'stopped'
      : messageRun?.status === 'failed' || messageRun?.status === 'interrupted'
        ? 'interrupted'
        : 'completed'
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
  const hasLiveBottomRow = Boolean((!isUser && runActive && activityRunId) || pendingPeerAgentId)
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
  const runSessionControlActions =
    !isUser && ownsRunActivity && activityRunId
      ? (snapshot?.sessionControlActions ?? []).filter(
          (action) => action.sourceRunId === activityRunId || action.sourceMessageId === message.id,
        )
      : []
  const workflowHandoff =
    isUser &&
    !messageMeta?.oversized &&
    !messageMeta?.hasComments &&
    !message.images?.length &&
    !message.terminalAttachments?.length &&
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
        {messageRun ? renderRecordingWarning(messageRun, t) : null}
        {settlementDelegation && !settlementDelegation.fanoutBatchId && onRetryResumeDelegation ? (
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
              />
            ) : null}

            <div
              className={
                isUser || (isRepeatedLeadTurnHeader && !(activityRunId && !runActive)) ? '' : 'mt-2'
              }
            >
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
              ) : !commentOnly && !terminalOnly ? (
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
                    history.loadingCommentsFor === '*' || history.loadingCommentsFor === message.id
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
            </div>
          </div>

          {!isUser && runActive && activityRunId ? (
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
              history={history}
              onRead={onBeginDetailRead}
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
        />
      ) : null}
    </article>
  )
}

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

const NON_GIT_RECORDING_UNAVAILABLE_SENTINEL =
  'Checkpoints, Diff, and Undo require a Git repository. Initialize Git in this Project (and re-add it if needed) to enable them.'
const LEGACY_0107_RECORDING_UNAVAILABLE_SENTINEL = 'Recorded before upgrading to Git Checkpoints.'
const GIT_VERIFY_RECORDING_UNAVAILABLE_SENTINEL =
  'File change recording could not verify this Git repository. The native Agent can continue; these edits cannot be undone in Pact.'
const ROUND_BUDGET_RECORDING_UNAVAILABLE_SENTINEL =
  'File change recording skipped this round because changes exceed the 1 GiB snapshot budget. The native Agent can continue; these edits cannot be undone in Pact.'
const SLOTS_BUSY_RECORDING_UNAVAILABLE_SENTINEL =
  'File change recording is unavailable because its bounded recording slots are occupied. The native Agent can continue; these edits cannot be undone in Pact.'

function formatRecordingWarningReason(reason: string | undefined, t: I18nRuntime['t']): string {
  if (reason === NON_GIT_RECORDING_UNAVAILABLE_SENTINEL) {
    return t('conversation.run.recording.non_git_unavailable')
  }
  if (reason === LEGACY_0107_RECORDING_UNAVAILABLE_SENTINEL) {
    return t('conversation.run.recording.legacy_unavailable')
  }
  if (reason === GIT_VERIFY_RECORDING_UNAVAILABLE_SENTINEL) {
    return t('conversation.run.recording.git_verify_unavailable')
  }
  if (reason === ROUND_BUDGET_RECORDING_UNAVAILABLE_SENTINEL) {
    return t('conversation.run.recording.round_budget_unavailable')
  }
  if (reason === SLOTS_BUSY_RECORDING_UNAVAILABLE_SENTINEL) {
    return t('conversation.run.recording.slots_busy_unavailable')
  }
  return reason ?? ''
}

function renderRecordingWarning(target: AgentRun, t: I18nRuntime['t']): React.JSX.Element | null {
  return hasRecordingWarning(target) ? (
    <output
      className="flex items-start gap-2 rounded-lg border border-status-warning-foreground/20 bg-status-warning-muted/55 px-3 py-1.5 text-caption leading-relaxed text-status-warning-foreground"
      data-pact-workspace-warning={target.id}
    >
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
      <span className="min-w-0 break-words">
        {formatRecordingWarningReason(target.workspaceRecordingUnavailableReason, t)}
      </span>
    </output>
  ) : null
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
        {renderRecordingWarning(run, t)}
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
                  {renderRecordingWarning(previous, t)}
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

function archivedLeadProgressSteps(
  run: AgentRun | undefined,
  isSideChat: boolean,
): readonly RunProgressStep[] | undefined {
  if (
    !run ||
    !isLeadProgressEligible({
      roleId: run.roleId,
      delegationId: run.delegationId,
      isSideChat,
    })
  )
    return undefined
  return run.progressSteps && run.progressSteps.length > 0 ? run.progressSteps : undefined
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
  progressSteps,
  history,
  onRead,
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
  progressSteps?: readonly RunProgressStep[] | undefined
  history: ConversationHistoryControls
  onRead: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const key = activitySegmentKey(runId, segmentOrdinal)
  const residentSegment = history.window?.activitySegments[key]
  const detailError = history.activityError?.key === key ? history.activityError.message : undefined
  const truncated = Boolean(residentSegment?.truncated)
  const loading = history.loadingActivityKey === key
  const archivedProgressSteps =
    !active && progressSteps && progressSteps.length > 0 ? progressSteps : undefined

  if (active) {
    return (
      <LiveActivityBar
        activities={activities}
        agentId={agentId}
        startedAt={startedAt ?? summary?.startedAt}
        fallbackLabel={fallbackLabel}
        expanded={Boolean(residentSegment?.manual)}
        loading={loading}
        truncated={truncated}
        totalSteps={summary?.toolSteps}
        oversizedActivities={history.oversizedActivities}
        expandedBody={history.expandedActivityBody}
        onLoadMoreBody={history.loadMoreActivityBody}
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
        onLoadMoreBody={history.loadMoreActivityBody}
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

function DelegatedExpertRow({
  runId,
  crestLabel,
  stopSlug,
  agentId,
  summary,
  meta,
  metaAccent,
  outcome,
  active,
  selected,
  onSelect,
  onStop,
  stopDisabled = false,
}: {
  runId?: string | undefined
  crestLabel: string
  stopSlug: string
  agentId: RuntimeAgentId | undefined
  summary: string
  meta: string
  metaAccent?: string | undefined
  outcome?: SpecialistOutcomePresentation | undefined
  active: boolean
  selected: boolean
  onSelect?: ((runId: string) => void) | undefined
  onStop?: ((runId: string) => Promise<boolean> | void) | undefined
  stopDisabled?: boolean | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const selectable = Boolean(runId && onSelect)
  const abnormal = Boolean(!active && outcome?.isAbnormalTerminal)
  const badgeToneClass =
    outcome?.tone === 'warning'
      ? 'bg-status-warning-muted text-status-warning-foreground'
      : outcome?.tone === 'danger'
        ? 'bg-status-danger-muted text-status-danger-foreground'
        : 'bg-surface-muted text-secondary'
  const reasonToneClass =
    outcome?.tone === 'warning'
      ? 'text-status-warning-foreground'
      : outcome?.tone === 'danger'
        ? 'text-status-danger-foreground'
        : 'text-secondary'
  const fullReason = outcome?.reasonText
    ? outcome.diagnosticDetail
      ? `${outcome.reasonText} — ${outcome.diagnosticDetail}`
      : outcome.reasonText
    : undefined
  return (
    <div
      data-pact-specialist-row={runId}
      data-pact-specialist-row-state={outcome?.state}
      className={`group/expert flex items-center gap-2 rounded-xl border px-3 py-2 transition-colors ${
        selected
          ? 'border-accent/45 bg-accent/[0.06] ring-1 ring-inset ring-accent/25'
          : abnormal && outcome?.tone === 'danger'
            ? 'border-status-danger/30 bg-surface-raised hover:border-status-danger/45 hover:bg-row-hover'
            : abnormal && outcome?.tone === 'warning'
              ? 'border-status-warning/35 bg-surface-raised hover:border-status-warning/50 hover:bg-row-hover'
              : 'border-border bg-surface-raised hover:border-border-strong hover:bg-row-hover'
      }`}
    >
      <button
        type="button"
        disabled={!selectable}
        aria-pressed={selectable ? selected : undefined}
        onClick={() => {
          if (runId && onSelect) onSelect(runId)
        }}
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default"
      >
        <span className="flex w-full min-w-0 items-center justify-between gap-3">
          <span className="flex min-w-0 items-center gap-2 text-caption">
            <SpeakerCrest agentId={agentId} label={crestLabel} compact />
            <span className="truncate text-secondary">{summary}</span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-caption tabular-nums text-tertiary">
            {active ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-3 animate-spin motion-reduce:animate-none"
                strokeWidth={2}
              />
            ) : abnormal && outcome ? (
              <span
                data-pact-expert-row-badge={outcome.state}
                className={`inline-flex items-center rounded-control px-1.5 py-0.5 text-[11px] font-medium leading-none ${badgeToneClass}`}
              >
                {outcome.badgeLabel}
              </span>
            ) : null}
            {metaAccent || meta ? (
              <span>
                {metaAccent ? <span className="font-medium text-focus">{metaAccent}</span> : null}
                {metaAccent && meta ? ' · ' : null}
                {meta}
              </span>
            ) : null}
            {selectable ? (
              <ChevronRight
                aria-hidden="true"
                className="size-3.5 shrink-0 text-tertiary transition-transform duration-150 group-hover/expert:translate-x-0.5"
                strokeWidth={1.9}
              />
            ) : null}
          </span>
        </span>
        {abnormal && outcome?.reasonText ? (
          <span
            data-pact-expert-row-reason
            title={fullReason}
            className={`block w-full truncate text-caption ${reasonToneClass}`}
          >
            {outcome.reasonText}
          </span>
        ) : null}
      </button>
      {active && runId && onStop ? (
        <button
          type="button"
          disabled={stopDisabled}
          title={t('conversation.fanout.stop_specialist_title', { slug: stopSlug })}
          aria-label={t('conversation.fanout.stop_specialist_aria', { slug: stopSlug })}
          onClick={(event) => {
            event.stopPropagation()
            void onStop(runId)
          }}
          className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control border border-border bg-surface text-secondary transition-colors hover:border-danger/40 hover:bg-status-danger-muted/60 hover:text-status-danger-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          <Square aria-hidden="true" className="size-2.5 fill-current" />
        </button>
      ) : null}
    </div>
  )
}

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
