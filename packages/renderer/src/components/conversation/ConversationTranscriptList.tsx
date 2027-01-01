import { ArrowDown, LoaderCircle } from 'lucide-react'
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type Ref,
  type RefObject,
} from 'react'

import type { ConversationImage } from '@pact/contracts/images'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type AnchoredComment,
  type CollaborationSession,
  type RuntimeAgentId,
  type SessionControlActionSummary,
  type WorkspaceChangeSet,
} from '@pact/contracts'

import type { MildLoopBreakerInline } from './AgentActivityList'
import type { PlanTextSelection, ReportTextSelection } from './CollaborationReview'
import type { ConversationViewProjection } from './conversation-window'
import type { ProjectFileTarget } from './MessageMarkdown'
import type { MessageTextSelection } from './MessageSelectionSurface'
import type { ReviewRepairSelection } from './ReviewFindingsCard'
import type { SkillDocumentTarget } from './SkillDocumentPanel'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import {
  appendShortcutToTooltip,
  useKeybinding,
  useShortcutLabel,
} from '../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../i18n/LocaleProvider'
import { isRemoteConnectionFailure } from '../../rpc-result'
import { ScrollArea } from '../ui/ScrollArea'
import {
  buildTurnFooterPlacements,
  CONVERSATION_WIDTH,
  transcriptRowSpacing,
} from './conversation-view-helpers'
import { conversationWindowStartOrder } from './conversation-window'
import { ConversationTranscriptEmptyState } from './ConversationOverlays'
import { ConversationTurnTimeline } from './ConversationTurnTimeline'
import {
  EditorialMessageItem,
  type ConversationTranscriptRow,
  type EditorialMessageItemProps,
} from './EditorialMessageItem'
import { SessionControlReceiptList } from './SessionControlReceiptRow'
import { NativeForkRecovery } from './SessionFork'
import { SkillProposalList } from './SkillProposalCard'
import { useConversationTranscriptVirtualizer } from './useConversationTranscriptVirtualizer'

export interface ConversationTranscriptListHandle {
  readonly resetScrollForSubmit: () => void
  readonly handleInputHeightDelta: (delta: number) => void
}

export interface ConversationTranscriptListProps {
  readonly handleRef?: Ref<ConversationTranscriptListHandle> | undefined
  readonly queueDockRef: RefObject<HTMLDivElement | null>
  readonly visible: boolean
  readonly loading: boolean
  readonly archived?: boolean | undefined
  readonly isSideChat: boolean
  readonly workflowRestartPaused: boolean
  readonly remoteReadFailureKind?: 'incompatible' | 'invalid_response' | undefined
  readonly remoteHostName?: string | undefined
  readonly recoveryGeneration?: number | undefined
  readonly sideChatSettingsState?: 'loading' | 'error' | undefined
  readonly primaryName: string
  readonly session: CollaborationSession
  readonly snapshot?: ConversationViewProjection | undefined
  readonly history: ConversationHistoryControls
  readonly activeRun?: AgentRun | undefined
  readonly activeRunHasMessage: boolean
  readonly latestRun?: AgentRun | undefined
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly activitiesBySegment: ReadonlyMap<string, ConversationViewProjection['activities']>
  readonly activityOwnerMessageByRun: ReadonlyMap<string, string>
  readonly queuedInputId?: string | undefined
  readonly pendingRoutedMessage?: ConversationViewProjection['messages'][number] | undefined
  readonly pendingRoutedAgentId?: RuntimeAgentId | undefined
  readonly recoveryLocked: boolean
  readonly inputTakeover: boolean
  readonly disabled: boolean
  readonly responseInProgress: boolean
  readonly feedbackDraft: boolean
  readonly sending: boolean
  readonly stopping: boolean
  readonly canFork: boolean
  readonly messageNavigation?: ConversationMessageNavigation | undefined
  readonly dismissedNavigation?: ConversationMessageNavigation | undefined
  readonly dismissCommentNavigation: () => void
  readonly isNavigationApplied: (navigation: ConversationMessageNavigation) => boolean
  readonly markNavigationApplied: (navigation: ConversationMessageNavigation) => void
  readonly onRequestFork: (messageId: string) => void
  readonly onOpenProjectFile: (target: ProjectFileTarget) => void
  readonly onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  readonly onCreateMessageComment: (selection: MessageTextSelection) => void
  readonly onCreatePlanComment: (selection: PlanTextSelection | ReportTextSelection) => void
  readonly onAskInSideChat?: ((selection: MessageTextSelection) => void) | undefined
  readonly independentCheckRoleSlug?: string | undefined
  readonly onIndependentCheck?: ((selection: MessageTextSelection) => void) | undefined
  readonly selectedSpecialistRunId?: string | undefined
  readonly pendingApprovalRunIds?: ReadonlySet<string> | undefined
  readonly liveStepByRunId?: ReadonlyMap<string, string> | undefined
  readonly onSelectSpecialistRun?: ((runId: string) => void) | undefined
  readonly onStopSpecialistRun?: ((runId: string) => Promise<boolean> | void) | undefined
  readonly resendFreshDisabled?: boolean | undefined
  readonly onResendFreshThread?: ((failedRun: AgentRun) => Promise<void> | void) | undefined
  readonly onSkipQueuedDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  readonly onCancelWaitingWrite?: ((delegationId: string) => Promise<boolean> | void) | undefined
  readonly onFocusPendingForRun?: ((runId: string) => void) | undefined
  readonly onRetryResumeDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  readonly selectedLinkedActionId?: string | undefined
  readonly onInspectLinkedWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  readonly onOpenSideChat?: ((sideChatId: string) => void) | undefined
  readonly onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
  readonly resolveSideChatTitle?:
    | ((sideChatId: string, fallbackTitle: string) => string)
    | undefined
  readonly onOpenComment: (comment: AnchoredComment) => void
  readonly onOpenGallery: (images: ConversationImage[], initialId: string) => void
  readonly onOpenRecordedPlan: (source: {
    runId: string
    messageId: string
    version: number
  }) => void
  readonly onRequestRestoreCheckpoint?:
    | ((checkpointId: string, options?: { fromForkedDivider?: boolean }) => void)
    | undefined
  readonly renderWorkspaceChanges: (changeSet: WorkspaceChangeSet) => React.JSX.Element
  readonly reviewRepairSelection?: ReviewRepairSelection | undefined
  readonly onReviewRepairSelectionChange?:
    | ((next: ReviewRepairSelection | undefined) => void)
    | undefined
  readonly draftComments: readonly AnchoredComment[]
  readonly activeDockVisible?: boolean | undefined
  readonly findingsRefreshKey?: string | undefined
  readonly mildLoopBreaker?: MildLoopBreakerInline | undefined
  readonly onActiveRunRowMountedChange?: ((mounted: boolean) => void) | undefined
}

interface TranscriptVirtualRowItemProps extends EditorialMessageItemProps {
  readonly index: number
  readonly rowKey: string
  readonly turnKey?: string | undefined
  readonly paddingClass: string
  readonly measureRow: (element: HTMLLIElement | null) => void | (() => void)
  readonly onTurnPointerEnter: (turnKey: string) => void
  readonly onTurnPointerLeave: (turnKey: string) => void
  readonly onTurnFocusCapture: (turnKey: string, event: FocusEvent<HTMLElement>) => void
  readonly onTurnBlurCapture: (turnKey: string, event: FocusEvent<HTMLElement>) => void
}

const TranscriptVirtualRowItem = memo(function TranscriptVirtualRowItem({
  index,
  rowKey,
  turnKey,
  paddingClass,
  measureRow,
  onTurnPointerEnter,
  onTurnPointerLeave,
  onTurnFocusCapture,
  onTurnBlurCapture,
  ...itemProps
}: TranscriptVirtualRowItemProps): React.JSX.Element {
  return (
    <li
      ref={measureRow}
      data-index={index}
      data-pact-row-key={rowKey}
      data-pact-turn-key={turnKey}
      aria-posinset={index + 1}
      aria-setsize={-1}
      className={paddingClass}
      onPointerEnter={turnKey ? () => onTurnPointerEnter(turnKey) : undefined}
      onPointerLeave={turnKey ? () => onTurnPointerLeave(turnKey) : undefined}
      onFocusCapture={turnKey ? (event) => onTurnFocusCapture(turnKey, event) : undefined}
      onBlurCapture={turnKey ? (event) => onTurnBlurCapture(turnKey, event) : undefined}
    >
      <EditorialMessageItem {...itemProps} />
    </li>
  )
})

/**
 * Isolated scrollable transcript viewport owning `useConversationTranscriptVirtualizer`,
 * turn hover/focus visibility, floating bottom-center navigation pill, edge loading
 * indicator, and the Turn Timeline rail so scroll frames never re-render `ConversationView`
 * or `ComposerIsland`.
 */
export const ConversationTranscriptList = memo(function ConversationTranscriptList({
  handleRef,
  queueDockRef,
  visible,
  loading,
  archived,
  isSideChat,
  workflowRestartPaused,
  remoteReadFailureKind,
  remoteHostName,
  recoveryGeneration = 0,
  sideChatSettingsState,
  primaryName,
  session,
  snapshot,
  history,
  activeRun,
  activeRunHasMessage,
  latestRun,
  runsById,
  activitiesBySegment,
  activityOwnerMessageByRun,
  queuedInputId,
  pendingRoutedMessage,
  pendingRoutedAgentId,
  recoveryLocked,
  inputTakeover,
  disabled,
  responseInProgress,
  feedbackDraft,
  sending,
  stopping,
  canFork,
  messageNavigation,
  dismissedNavigation,
  dismissCommentNavigation,
  isNavigationApplied,
  markNavigationApplied,
  onRequestFork,
  onOpenProjectFile,
  onOpenSkillDocument,
  onCreateMessageComment,
  onCreatePlanComment,
  onAskInSideChat,
  independentCheckRoleSlug,
  onIndependentCheck,
  selectedSpecialistRunId,
  pendingApprovalRunIds,
  liveStepByRunId,
  onSelectSpecialistRun,
  onStopSpecialistRun,
  resendFreshDisabled,
  onResendFreshThread,
  onSkipQueuedDelegation,
  onCancelWaitingWrite,
  onFocusPendingForRun,
  onRetryResumeDelegation,
  selectedLinkedActionId,
  onInspectLinkedWorktree,
  onActiveRunRowMountedChange,
  onOpenSideChat,
  onOpenSession,
  resolveSideChatTitle,
  onOpenComment,
  onOpenGallery,
  onOpenRecordedPlan,
  onRequestRestoreCheckpoint,
  renderWorkspaceChanges,
  reviewRepairSelection,
  onReviewRepairSelectionChange,
  draftComments,
  activeDockVisible,
  findingsRefreshKey,
  mildLoopBreaker,
}: ConversationTranscriptListProps): React.JSX.Element {
  const { t, tKey } = useI18n()

  const [turnHoverState, setTurnHoverState] = useState<{
    sessionId: string
    turnKey: string
  }>()
  const [turnFocusState, setTurnFocusState] = useState<{
    sessionId: string
    turnKey: string
  }>()
  const turnLeaveTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (turnLeaveTimerRef.current !== undefined) {
        window.clearTimeout(turnLeaveTimerRef.current)
        turnLeaveTimerRef.current = undefined
      }
    }
  }, [])

  const hoveredTurnKey =
    turnHoverState?.sessionId === session.id ? turnHoverState.turnKey : undefined
  const focusedTurnKey =
    turnFocusState?.sessionId === session.id ? turnFocusState.turnKey : undefined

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
    (turnKey: string, event: FocusEvent<HTMLElement>): void => {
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
    (turnKey: string, event: FocusEvent<HTMLElement>): void => {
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

  const {
    transcriptRef,
    transcriptContentRef,
    messageListRef,
    listOffset,
    rows,
    transcriptHandoff,
    virtualizer,
    virtualRows,
    measureRow,
    hasOlderHistory,
    hasNewerHistory,
    scrolledAwayFromBottom,
    showEdgeLoadingPill,
    copyFeedback,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    registerMessageElement,
    copyMessage,
    loadLatest,
    scrollToBottom,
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
    queuedInputId,
    queueDockRef,
    messageNavigation,
    dismissedNavigation,
    dismissCommentNavigation,
    isNavigationApplied,
    markNavigationApplied,
  })

  useImperativeHandle(
    handleRef,
    () => ({
      resetScrollForSubmit,
      handleInputHeightDelta,
    }),
    [handleInputHeightDelta, resetScrollForSubmit],
  )

  const turnFooterPlacements = useMemo(
    () => buildTurnFooterPlacements(rows, runsById),
    [rows, runsById],
  )

  const activeRunRowMounted = Boolean(
    activeRun &&
    virtualRows.some((virtualRow) => {
      const row = rows[virtualRow.index]
      if (!row) return false
      if (!row.message) {
        return !row.postSteerTailRun && row.run?.id === activeRun.id
      }
      return (
        row.message.role === 'assistant' &&
        !row.message.segmentFrozen &&
        row.message.runId === activeRun.id &&
        activityOwnerMessageByRun.get(activeRun.id) === row.message.id
      )
    }),
  )
  useEffect(() => {
    onActiveRunRowMountedChange?.(activeRunRowMounted)
  }, [activeRunRowMounted, onActiveRunRowMountedChange])

  const showFloatingJumpLatest = hasNewerHistory
  const showFloatingScrollBottom = !hasNewerHistory && scrolledAwayFromBottom && rows.length > 0
  const totalVirtualSize = virtualizer.getTotalSize()
  const firstVirtualRow = virtualRows[0]
  const lastVirtualRow = virtualRows.at(-1)
  const topSpacerHeight = Math.max(0, (firstVirtualRow?.start ?? listOffset) - listOffset)
  const bottomSpacerHeight = Math.max(
    0,
    totalVirtualSize - ((lastVirtualRow?.end ?? listOffset) - listOffset),
  )

  const pageErrorSuppressedByRemote = Boolean(
    history.pageErrorRemoteFailure &&
    isRemoteConnectionFailure({ remoteFailure: history.pageErrorRemoteFailure }),
  )
  const readErrorSuppressedByRemote = Boolean(
    history.readErrorRemoteFailure &&
    isRemoteConnectionFailure({ remoteFailure: history.readErrorRemoteFailure }),
  )
  const visiblePageError = pageErrorSuppressedByRemote
    ? undefined
    : history.pageErrorKey
      ? (tKey(history.pageErrorKey) ?? history.pageError)
      : history.pageError
  const visibleReadError = readErrorSuppressedByRemote ? undefined : history.readError
  const isRemoteReadMismatch = Boolean(remoteReadFailureKind)
  const jumpLatestShortcutLabel = useShortcutLabel('conversation.jumpToLatest')
  const transcriptRootRef = useRef<HTMLDivElement>(null)

  useKeybinding(
    'conversation.jumpToLatest',
    () => {
      if (showFloatingJumpLatest) {
        if (!history.loadingPage) void loadLatest()
        return true
      }
      scrollToBottom()
      return true
    },
    {
      enabled: showFloatingJumpLatest || showFloatingScrollBottom,
      scopeRef: transcriptRootRef,
    },
  )

  return (
    <>
      <div ref={transcriptRootRef} className="relative flex min-h-0 flex-1 flex-col">
        {showEdgeLoadingPill === 'top' ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-2.5 z-10 flex justify-center"
          >
            <span className="inline-flex items-center gap-1.5 rounded-pill border border-border/80 bg-surface-raised/96 px-2.5 py-1 text-[11px] font-medium text-tertiary shadow-xs">
              <LoaderCircle
                className="size-3 animate-spin motion-reduce:animate-none"
                strokeWidth={2}
              />
              {t('conversation.transcript.loading')}
            </span>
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
          className="min-h-0 flex-1 px-section pt-7 pb-8 max-[699px]:px-4 max-[699px]:pt-4 max-[699px]:pb-5"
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
                  : hasNewerHistory
                    ? t('conversation.transcript.scroll_newer')
                    : t('conversation.transcript.beginning')}
            </output>
            {visiblePageError && !hasNewerHistory ? (
              <div
                className="mb-group flex items-center justify-center gap-2 text-caption text-danger"
                role="alert"
              >
                <span>{visiblePageError}</span>
                <button
                  className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  type="button"
                  onClick={handleRetryHistoryPage}
                >
                  {t('side_chats.retry')}
                </button>
              </div>
            ) : null}
            {!hasOlderHistory &&
            (snapshot?.sessionControlActions?.some(
              (action) => !action.sourceRunId && !action.sourceMessageId,
            ) ??
              false) ? (
              <div className="mb-group">
                <SessionControlReceiptList
                  actions={(snapshot?.sessionControlActions ?? []).filter(
                    (action) => !action.sourceRunId && !action.sourceMessageId,
                  )}
                  selectedActionId={selectedLinkedActionId}
                  onInspectWorktree={onInspectLinkedWorktree}
                  onOpenSession={onOpenSession}
                />
              </div>
            ) : null}
            {(() => {
              const attachedRunIds = new Set<string>()
              for (const row of rows) {
                if (row.message) {
                  if (
                    row.message.role === 'assistant' &&
                    row.message.runId &&
                    activityOwnerMessageByRun.get(row.message.runId) === row.message.id
                  ) {
                    const run = runsById.get(row.message.runId)
                    const isDelegated =
                      Boolean(run?.delegationId) && (run?.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
                    if (!isDelegated) attachedRunIds.add(row.message.runId)
                  }
                } else if (row.run) {
                  if (row.key.startsWith('changes:')) {
                    const hasAssistant = Boolean(
                      snapshot?.messages.some(
                        (candidate) =>
                          candidate.role === 'assistant' && candidate.runId === row.run!.id,
                      ),
                    )
                    if (!hasAssistant) attachedRunIds.add(row.run.id)
                  } else {
                    const isDelegated =
                      Boolean(row.run.delegationId) &&
                      (row.run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
                    if (!isDelegated) attachedRunIds.add(row.run.id)
                  }
                }
              }
              const orphanProposals = (snapshot?.skillChangeProposals ?? []).filter(
                (proposal) => !attachedRunIds.has(proposal.runId),
              )
              if (orphanProposals.length === 0) return null
              return (
                <div className="mb-group">
                  <SkillProposalList
                    proposals={orphanProposals}
                    projectRunActive={Boolean(
                      activeRun ||
                      snapshot?.workspaceMutationBlocked ||
                      snapshot?.writerActiveReadOnly,
                    )}
                  />
                </div>
              )
            })()}
            {rows.length ? (
              <ol
                ref={messageListRef}
                data-pact-virtual-transcript
                className={transcriptHandoff.listArriveClass}
                style={{ minHeight: totalVirtualSize }}
                aria-busy={history.loadingPage}
                data-pact-resident-message-count={snapshot?.messages.length ?? 0}
                data-pact-oldest-sequence={
                  history.window
                    ? conversationWindowStartOrder(history.window)?.sequence
                    : undefined
                }
              >
                <li
                  key="__pact-top-spacer"
                  aria-hidden="true"
                  style={{ height: topSpacerHeight }}
                />
                {virtualRows.map((virtualRow, position) => {
                  const row: ConversationTranscriptRow = rows[virtualRow.index]!
                  const nextRow = rows[virtualRow.index + 1]
                  const placement = turnFooterPlacements[virtualRow.index]
                  const turnKey = placement?.turnKey
                  const paddingClass = transcriptRowSpacing(row, nextRow, runsById, placement)
                  const turnActionsVisible = Boolean(
                    turnKey && (hoveredTurnKey === turnKey || focusedTurnKey === turnKey),
                  )
                  const gapHeight =
                    position > 0
                      ? Math.max(0, virtualRow.start - virtualRows[position - 1]!.end)
                      : 0
                  const rowCopyFeedback =
                    copyFeedback &&
                    (row.message?.id === copyFeedback.messageId ||
                      placement?.footerMessage?.id === copyFeedback.messageId)
                      ? copyFeedback
                      : undefined
                  return (
                    <Fragment key={virtualRow.key}>
                      {gapHeight > 0 ? (
                        <li key="gap" aria-hidden="true" style={{ height: gapHeight }} />
                      ) : null}
                      <TranscriptVirtualRowItem
                        key="row"
                        index={virtualRow.index}
                        rowKey={String(virtualRow.key)}
                        turnKey={turnKey}
                        paddingClass={paddingClass}
                        measureRow={measureRow}
                        onTurnPointerEnter={handleTurnPointerEnter}
                        onTurnPointerLeave={handleTurnPointerLeave}
                        onTurnFocusCapture={handleTurnFocusCapture}
                        onTurnBlurCapture={handleTurnBlurCapture}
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
                        canFork={canFork}
                        copyFeedback={rowCopyFeedback}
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
                        onRequestFork={onRequestFork}
                        onOpenProjectFile={onOpenProjectFile}
                        onOpenSkillDocument={onOpenSkillDocument}
                        onCreateMessageComment={onCreateMessageComment}
                        onCreatePlanComment={onCreatePlanComment}
                        onAskInSideChat={onAskInSideChat}
                        independentCheckRoleSlug={independentCheckRoleSlug}
                        onIndependentCheck={onIndependentCheck}
                        selectedSpecialistRunId={selectedSpecialistRunId}
                        pendingApprovalRunIds={pendingApprovalRunIds}
                        liveStepByRunId={liveStepByRunId}
                        onSelectSpecialistRun={onSelectSpecialistRun}
                        onStopSpecialistRun={onStopSpecialistRun}
                        resendFreshDisabled={resendFreshDisabled}
                        onResendFreshThread={onResendFreshThread}
                        onSkipQueuedDelegation={onSkipQueuedDelegation}
                        onCancelWaitingWrite={onCancelWaitingWrite}
                        onFocusPendingForRun={onFocusPendingForRun}
                        onRetryResumeDelegation={onRetryResumeDelegation}
                        selectedLinkedActionId={selectedLinkedActionId}
                        onInspectLinkedWorktree={onInspectLinkedWorktree}
                        onOpenSideChat={onOpenSideChat}
                        onOpenSession={onOpenSession}
                        resolveSideChatTitle={resolveSideChatTitle}
                        onOpenComment={onOpenComment}
                        onOpenGallery={onOpenGallery}
                        onOpenRecordedPlan={onOpenRecordedPlan}
                        onReportReady={handlePlanReady}
                        onViewSavedResponse={viewSavedResponse}
                        onRequestRestoreCheckpoint={onRequestRestoreCheckpoint}
                        renderWorkspaceChanges={renderWorkspaceChanges}
                        reviewRepairSelection={reviewRepairSelection}
                        onReviewRepairSelectionChange={onReviewRepairSelectionChange}
                        draftComments={draftComments}
                        activeDockVisible={activeDockVisible}
                        findingsRefreshKey={findingsRefreshKey}
                        recoveryGeneration={recoveryGeneration}
                        mildLoopBreaker={mildLoopBreaker}
                      />
                    </Fragment>
                  )
                })}
                <li
                  key="__pact-bottom-spacer"
                  aria-hidden="true"
                  style={{ height: bottomSpacerHeight }}
                />
              </ol>
            ) : (
              <ConversationTranscriptEmptyState
                remoteReadFailureKind={remoteReadFailureKind}
                remoteHostName={remoteHostName}
                hasSnapshot={Boolean(snapshot)}
                showSlowLoading={transcriptHandoff.showSlowLoading}
                hasReadError={Boolean(visibleReadError)}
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

            {hasNewerHistory && visiblePageError ? (
              <div
                className="mt-group flex items-center justify-center gap-2 text-caption text-danger"
                role="alert"
              >
                <span>{visiblePageError}</span>
                <button
                  className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  type="button"
                  onClick={handleRetryHistoryPage}
                >
                  {t('side_chats.retry')}
                </button>
              </div>
            ) : null}

            {visibleReadError && !(isRemoteReadMismatch && rows.length === 0) ? (
              <p
                className={`mt-group flex items-center gap-2 text-caption ${
                  isRemoteReadMismatch ? 'text-status-warning-foreground' : 'text-danger'
                }`}
                role="alert"
              >
                <span>
                  {remoteReadFailureKind === 'invalid_response'
                    ? remoteHostName
                      ? t('conversation.remote.invalid_response_title', { host: remoteHostName })
                      : t('conversation.remote.invalid_response_title_generic')
                    : remoteReadFailureKind === 'incompatible'
                      ? remoteHostName
                        ? t('conversation.remote.version_mismatch_title', { host: remoteHostName })
                        : t('conversation.remote.version_mismatch_title_generic')
                      : visibleReadError}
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
          </div>
        </ScrollArea>

        {showFloatingJumpLatest || showFloatingScrollBottom ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex flex-col items-center gap-1.5 px-section max-[699px]:px-4">
            {showFloatingJumpLatest ? (
              <button
                data-pact-transcript-pill="jump-latest"
                className="pact-pressable pointer-events-auto inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-pill border border-border-strong/80 bg-surface-raised/96 px-3.5 py-1 text-caption font-medium text-primary shadow-md transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55"
                type="button"
                disabled={history.loadingPage}
                title={appendShortcutToTooltip(
                  t('conversation.transcript.jump_latest'),
                  jumpLatestShortcutLabel,
                )}
                onClick={() => void loadLatest()}
              >
                {responseInProgress ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
                  />
                ) : null}
                <ArrowDown aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={2} />
                <span>
                  {history.loadingPage
                    ? t('conversation.transcript.loading_latest')
                    : t('conversation.transcript.jump_latest')}
                </span>
              </button>
            ) : showFloatingScrollBottom ? (
              <button
                data-pact-transcript-pill="scroll-bottom"
                className="pact-pressable pointer-events-auto inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-pill border border-border-strong/80 bg-surface-raised/96 px-3.5 py-1 text-caption font-medium text-primary shadow-md transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                type="button"
                title={appendShortcutToTooltip(
                  t('conversation.transcript.scroll_bottom'),
                  jumpLatestShortcutLabel,
                )}
                onClick={scrollToBottom}
              >
                {responseInProgress ? (
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
                  />
                ) : null}
                <ArrowDown aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={2} />
                <span>{t('conversation.transcript.scroll_bottom')}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <ConversationTurnTimeline session={session} bindings={timelineBindings} />
    </>
  )
})
