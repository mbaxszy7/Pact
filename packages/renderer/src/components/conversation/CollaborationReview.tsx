import { AlertCircle, FileText } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type {
  AgentRun,
  AnchoredComment,
  CollaborationDocument,
  CollaborationSession,
  ConversationPage,
  MessageCommentAnchor,
} from '@pact/contracts'

import {
  collaborationActor,
  collaborationInputGate,
  collaborationInputProcessing,
  counterpartAgent,
  isCollaborationOpenMode,
} from '@pact/contracts'

import type { ProjectFileTarget } from './MessageMarkdown'
import type { MessageTextSelection } from './MessageSelectionSurface'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import { CollaborationDocumentView } from './CollaborationDocumentView'
import {
  formatReviewRepairScopeLabel,
  ReviewFindingsCard,
  type ReviewRepairSelection,
} from './ReviewFindingsCard'

export type PlanTextSelection = MessageTextSelection & {
  plan: NonNullable<MessageCommentAnchor['plan']>
  content: string
  textBasis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  contentHash?: string | undefined
}
export type ReportTextSelection = MessageTextSelection & {
  report: NonNullable<MessageCommentAnchor['report']>
  content: string
  textBasis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  contentHash?: string | undefined
}

/**
 * Message-local collaboration provenance (artifact badges, verdicts, Open plan, archived
 * report summary, and structured review findings). Live workflow actions live in the
 * composer-docked CollaborationActionBar.
 */
export const CollaborationReview = memo(function CollaborationReview({
  session,
  run,
  latestRunId,
  onOpenProjectFile,
  onCreateReportComment,
  feedbackDraft = false,
  revealReport,
  revealReportRequestId,
  revealReportOffset,
  revealReportBasis,
  onReportReady,
  renderedMessageId,
  onOpenPlan,
  reviewRepairSelection,
  onReviewRepairSelectionChange,
  draftComments,
  activeDockVisible = false,
  commentingDisabled = false,
  findingsRefreshKey,
  collaborationRevision,
  recoveryGeneration = 0,
}: {
  session: CollaborationSession
  run: AgentRun
  latestRunId?: string | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onCreateReportComment?: ((selection: ReportTextSelection) => void) | undefined
  feedbackDraft?: boolean | undefined
  revealReport?: MessageCommentAnchor['report'] | undefined
  revealReportRequestId?: string | undefined
  revealReportOffset?: number | undefined
  revealReportBasis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  onReportReady?:
    | ((host: HTMLElement, onApplied?: () => void) => (() => void) | undefined)
    | undefined
  renderedMessageId?: string | undefined
  onOpenPlan?: ((source: { runId: string; messageId: string; version: number }) => void) | undefined
  reviewRepairSelection?: ReviewRepairSelection | undefined
  onReviewRepairSelectionChange?: ((next: ReviewRepairSelection | undefined) => void) | undefined
  draftComments?: readonly AnchoredComment[] | undefined
  activeDockVisible?: boolean | undefined
  commentingDisabled?: boolean | undefined
  findingsRefreshKey?: string | undefined
  collaborationRevision?: number | undefined
  recoveryGeneration?: number | undefined
}) {
  const { t, tKey } = useI18n()
  const tRef = useRef(t)
  const tKeyRef = useRef(tKey)
  useLayoutEffect(() => {
    tRef.current = t
    tKeyRef.current = tKey
  }, [t, tKey])
  const verdictLabel = {
    accepted: t('conversation.collab.verdict.accepted'),
    changes_requested: t('conversation.collab.verdict.changes_requested'),
    needs_user: t('conversation.collab.verdict.needs_user'),
    incomplete: t('conversation.collab.verdict.incomplete'),
  }
  const [view, setView] = useState<Extract<ConversationPage, { scope: 'collaboration' }>['view']>()
  const [loadedAt, setLoadedAt] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [readError, setReadError] = useState('')
  const [refreshing, setRefreshing] = useState(true)
  const refreshStatus = (): void => {
    setRefreshing(true)
    setRefresh((value) => value + 1)
  }
  const running = ['starting', 'running', 'recovering'].includes(run.status)
  const historical = run.id !== latestRunId
  const reportVersion = `${run.updatedAt}:${session.settingsRevision}:${collaborationRevision ?? ''}:${run.workspaceChanges?.revision ?? ''}:${run.workspaceChanges?.state ?? ''}:${refresh}:${recoveryGeneration}`
  const revealKey =
    revealReport?.runId === run.id
      ? `${revealReportRequestId ?? ''}:${revealReportOffset ?? ''}`
      : ''
  const reportNavigation = useRef('')
  const completeReportNavigation = useCallback(
    (host: HTMLElement): (() => void) | undefined => {
      if (!revealKey || reportNavigation.current === revealKey) return undefined
      return onReportReady?.(host, () => {
        reportNavigation.current = revealKey
      })
    },
    [revealKey, onReportReady],
  )
  useEffect(() => {
    let current = true
    if (running) return undefined
    void window.pact
      .getConversation({
        scope: 'collaboration',
        sessionId: session.id,
        runId: run.id,
        projection: 'report',
      })
      .then((response) => {
        if (!current) return undefined
        if (response.ok && response.value.scope === 'collaboration') {
          setView(response.value.view)
          setLoadedAt(reportVersion)
          setReadError('')
        } else if (!response.ok) {
          if (isRemoteConnectionFailure(response.error)) {
            setReadError('')
          } else {
            setReadError(
              formatLocalizedError(
                response.error,
                tKeyRef.current,
                tRef.current('conversation.collab.result_load_failed'),
              ),
            )
          }
        }
        return undefined
      })
      .catch(() => {
        if (current) setReadError(tRef.current('conversation.collab.result_load_failed'))
      })
      .finally(() => {
        if (current) setRefreshing(false)
      })
    return () => {
      current = false
    }
  }, [session.id, run.id, reportVersion, running])

  const task = view?.task
  if (running) return null
  if (!task)
    return readError ? (
      <p role="alert" className="mt-2 text-caption text-status-danger-foreground">
        {readError}{' '}
        <button type="button" className="underline" onClick={() => refreshStatus()}>
          {t('conversation.collab.retry_read')}
        </button>
      </p>
    ) : null

  const actionable = !historical && view.actionable && loadedAt === reportVersion
  const stage = run.collaboration?.stage ?? task.stage
  const planVersion =
    run.collaboration?.planVersion ??
    (view?.planSource?.runId === run.id ? task.planVersion : undefined) ??
    (task.review?.runId === run.id ? task.review.planReference?.version : undefined)
  const review = task.review?.runId === run.id ? task.review : undefined
  const planSync = view?.planSync
  const inputState = collaborationInputProcessing(task)
  const paused = actionable && task.status !== 'complete' && task.automation === 'paused'
  const inputGate = collaborationInputGate(task)
  const runPublishedPlan =
    (stage === 'plan' && Boolean(planVersion)) ||
    (view?.planSource?.runId === run.id && Boolean(planVersion))
  const runFailedOrStopped =
    (!historical && task.status === 'failed' && task.runId === run.id) ||
    ['failed', 'interrupted'].includes(run.status)
  const runStopped =
    (task.pauseReason === 'stopped' && task.runId === run.id) || run.failureKind === 'user_stopped'
  const questionCardActive = Boolean(
    actionable && inputState.decision && inputGate === 'needs_reply' && !planSync,
  )
  const isEndedFinalRun = Boolean(task.ending && run.id === task.runId)
  const showRestartPaused =
    !historical &&
    !isCollaborationOpenMode(task) &&
    paused &&
    task.pauseReason === 'restart' &&
    !planSync &&
    !inputGate

  let label: string | undefined
  if (!historical && planSync) label = t('conversation.composer.plan_recovery_required')
  else if (runFailedOrStopped)
    label = runStopped ? t('conversation.run.status.stopped') : t('conversation.run.status.failed')
  else if (stage === 'plan_review') {
    if (!questionCardActive)
      label = planVersion
        ? t('conversation.collab.stage.plan_review_version', { version: planVersion })
        : t('conversation.collab.stage.plan_review')
  } else if (stage === 'code_review') {
    if (!questionCardActive) label = t('conversation.collab.stage.code_review')
  } else if (runPublishedPlan) {
    if (!questionCardActive)
      label = planVersion
        ? t('conversation.comment_source.plan_version', { version: planVersion })
        : t('conversation.plan_button')
  } else if (showRestartPaused) {
    label = t('conversation.collab.stage.paused')
  }
  const showStageLabel = Boolean(label)

  const isReviewStage = stage === 'plan_review' || stage === 'code_review'
  const findingsSummary = isReviewStage ? view?.reviewFindings : undefined
  const repairActor = review
    ? counterpartAgent(task, review.actor)
    : collaborationActor(task, 'repair')
  const canSelectFindings = Boolean(
    isReviewStage &&
    !historical &&
    actionable &&
    !activeDockVisible &&
    view?.availableActions?.includes('fix') &&
    findingsSummary &&
    findingsSummary.totalCount > 0,
  )
  const stagedSelection =
    canSelectFindings &&
    reviewRepairSelection?.reviewRunId === run.id &&
    reviewRepairSelection.findingIds.length > 0
      ? reviewRepairSelection
      : undefined
  const reportDocument =
    view?.documents?.find((entry) => entry.key === 'report')?.source ??
    (review ? review.document : undefined)
  const showReportSource = Boolean(
    reportDocument && (revealKey || !renderedMessageId) && stage !== 'plan',
  )

  const stagedParts = stagedSelection
    ? t(
        feedbackDraft
          ? 'conversation.collab.staged_with_draft'
          : 'conversation.collab.staged_empty',
        { scope: '\uE000' },
      ).split('\uE000')
    : []

  return (
    <section
      aria-label={t('conversation.collab.result_aria')}
      data-pact-collaboration-run-id={run.id}
      className="pact-review-card mt-2.5 mb-2 w-full min-w-0 self-start text-caption empty:hidden"
    >
      {showStageLabel ? (
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-secondary">
          <span className="inline-flex items-center gap-1.5 rounded-pill border border-border bg-surface-muted px-2.5 py-0.5 font-medium text-secondary">
            <FileText aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
            <span>{label}</span>
          </span>
          {review && (stage === 'plan_review' || stage === 'code_review') ? (
            <span
              className={`inline-flex items-center rounded-pill px-2 py-0.5 font-medium ${
                review.verdict === 'accepted'
                  ? 'bg-status-ready-muted text-status-ready-foreground'
                  : review.verdict === 'changes_requested'
                    ? 'bg-status-warning-muted text-status-warning-foreground'
                    : 'bg-surface-muted text-secondary'
              }`}
            >
              {stage === 'plan_review' && review.verdict === 'accepted'
                ? t('conversation.plan_status.approved')
                : verdictLabel[review.verdict]}
            </span>
          ) : null}
          {runPublishedPlan && onOpenPlan && view?.planSource && planVersion ? (
            <button
              type="button"
              onClick={() => onOpenPlan({ ...view.planSource!, version: planVersion })}
              className="pact-pressable min-h-7 cursor-pointer rounded-lg border border-border bg-surface-raised px-2.5 font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('conversation.collab.open_plan')}
            </button>
          ) : null}
          {isEndedFinalRun ? (
            <span className="text-tertiary">{t('conversation.collab.ended_dot')}</span>
          ) : null}
        </div>
      ) : null}
      {isEndedFinalRun && !showStageLabel ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-secondary">
          <span>{t('conversation.collab.ended')}</span>
        </div>
      ) : null}
      {showReportSource && reportDocument ? (
        <ReportSource
          sessionId={session.id}
          run={run}
          source={reportDocument}
          taskId={task.id}
          navigationId={revealKey}
          onSourceReady={completeReportNavigation}
          aroundOffset={revealReportOffset}
          basis={revealReportBasis}
          renderedMessageId={renderedMessageId}
          onOpenProjectFile={onOpenProjectFile}
          onCreateComment={onCreateReportComment}
        />
      ) : null}
      {isReviewStage && findingsSummary && findingsSummary.totalCount > 0 ? (
        <ReviewFindingsCard
          sessionId={session.id}
          runId={run.id}
          taskId={task.id}
          taskRevision={task.revision}
          stage={stage}
          repairActor={repairActor}
          historical={historical}
          canSelect={canSelectFindings}
          refreshKey={
            findingsRefreshKey
              ? refresh > 0 || recoveryGeneration > 0
                ? `${findingsRefreshKey}:${refresh}:${recoveryGeneration}`
                : findingsRefreshKey
              : `${latestRunId ?? ''}:${task.revision}:${refresh}:${recoveryGeneration}`
          }
          expectedTotalCount={findingsSummary.totalCount}
          selection={reviewRepairSelection}
          onSelectionChange={onReviewRepairSelectionChange}
          draftComments={draftComments}
          onOpenProjectFile={onOpenProjectFile}
          commentingDisabled={commentingDisabled}
        />
      ) : null}
      {stagedSelection ? (
        <p className="mt-2 flex items-center gap-1.5 text-caption text-secondary">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-focus" />
          <span>
            {stagedParts[0]}
            <strong className="font-medium text-primary">
              {formatReviewRepairScopeLabel(stagedSelection, t)}
            </strong>
            {stagedParts[1] ?? ''}
          </span>
        </p>
      ) : null}
      {readError ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-status-danger-foreground"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{readError}</span>
          <button
            type="button"
            disabled={refreshing}
            className="min-h-8 rounded-control px-2 text-caption font-medium text-primary underline underline-offset-2 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            onClick={() => refreshStatus()}
          >
            {refreshing ? t('common.checking') : t('common.retry')}
          </button>
        </div>
      ) : null}
    </section>
  )
})

function ReportSource({
  sessionId,
  run,
  source,
  taskId,
  navigationId,
  onSourceReady,
  aroundOffset,
  basis,
  renderedMessageId,
  onOpenProjectFile,
  onCreateComment,
}: {
  sessionId: string
  run: AgentRun
  source: CollaborationDocument
  taskId: string
  navigationId: string
  onSourceReady?: ((host: HTMLElement) => (() => void) | undefined) | undefined
  aroundOffset?: number | undefined
  basis?: 'markdown-visible-v2' | 'plain-visible-v1' | undefined
  renderedMessageId?: string | undefined
  onOpenProjectFile: (target: ProjectFileTarget) => void
  onCreateComment?: ((selection: ReportTextSelection) => void) | undefined
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const sourceReady = useCallback(
    () => (hostRef.current ? onSourceReady?.(hostRef.current) : undefined),
    [onSourceReady],
  )
  return (
    <div
      ref={hostRef}
      className="mt-2 text-body"
      data-pact-report-run-id={run.id}
      data-pact-report-key="summary"
      data-pact-message-id={renderedMessageId ?? run.userMessageId}
    >
      <CollaborationDocumentView
        key={`${source.id}:${navigationId}:${aroundOffset ?? ''}:${basis ?? ''}`}
        sessionId={sessionId}
        runId={run.id}
        source={source}
        displayContext={{ taskId }}
        aroundOffset={aroundOffset}
        basis={basis}
        onReady={sourceReady}
        messageId={run.userMessageId}
        onOpenProjectFile={onOpenProjectFile}
        onCreateComment={
          onCreateComment
            ? (selection) =>
                onCreateComment({
                  ...selection,
                  report: { runId: run.id, target: { type: 'summary' } },
                  content: '',
                })
            : undefined
        }
      />
    </div>
  )
}
