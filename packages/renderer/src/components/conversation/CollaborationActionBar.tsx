import { AlertCircle, CheckCircle2, FileText } from 'lucide-react'
import { memo, useEffect, useId, useRef, useState } from 'react'

import type {
  AgentRun,
  CollaborationAction,
  CollaborationSession,
  CollaborationTask,
  ConversationPage,
  ConversationPatch,
} from '@pact/contracts'

import {
  activeUnresolvedReview,
  BUILTIN_ADVISOR_ROLE_ID,
  classifyCollaborationNotice,
  collaborationContinuationLimit,
  collaborationInputGate,
  collaborationInputProcessing,
  collaborationPlanAccepted,
  DEFAULT_COLLABORATION_LIMITS,
  hasActiveWritableRole,
  resolveAdvisorRole,
  resolveRoleById,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { localizeBuiltinAdvisorName } from './conversation-view-helpers'

type CollaborationView = Extract<ConversationPage, { scope: 'collaboration' }>['view']

const genericPauseNotice = new Set([
  'Collaboration is paused. Continue when ready.',
  'Automatic collaboration is paused. Your message will be answered next.',
  'Your reply has been processed. Continue collaboration when you are ready.',
])

const duplicateLimitNotices = new Set([
  'The Session discussion limit has been reached.',
  'The Session review limit has been reached.',
  'The Session repair limit has been reached.',
])

const barButtonBaseClass =
  'pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center whitespace-nowrap rounded-lg border px-2.5 text-caption font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45'

function useCollaborationActionDispatch({
  sessionId,
  task,
  latestRunId,
  actionable,
  disabled,
  feedbackDraft,
  onPatch,
  onRefresh,
}: {
  sessionId: string
  task?: CollaborationTask | undefined
  latestRunId?: string | undefined
  actionable: boolean
  disabled: boolean
  feedbackDraft: boolean
  onPatch?: ((patch: ConversationPatch) => void) | undefined
  onRefresh: () => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const failedAction = useRef<
    { sessionId: string; taskId: string; revision: number; runId?: string | undefined } | undefined
  >(undefined)

  useEffect(() => {
    const failed = failedAction.current
    if (!failed) return
    if (
      failed.sessionId !== sessionId ||
      !task ||
      task.id !== failed.taskId ||
      (latestRunId !== undefined && failed.runId !== undefined && latestRunId !== failed.runId) ||
      (task.revision !== failed.revision && task.status !== 'failed')
    ) {
      setActionError('')
      failedAction.current = undefined
    }
  }, [sessionId, task, latestRunId])

  const act = async (action: CollaborationAction): Promise<boolean> => {
    if (!task || busy || disabled || (feedbackDraft && action !== 'recover_plan') || !actionable) {
      return false
    }
    setBusy(true)
    if (action !== 'recover_plan') setActionError('')
    failedAction.current = {
      sessionId,
      taskId: task.id,
      revision: task.revision,
      runId: latestRunId,
    }
    try {
      const response = await window.pact.actOnCollaboration({
        sessionId,
        taskId: task.id,
        revision: task.revision,
        clientMessageId: crypto.randomUUID(),
        action,
      })
      if (!response.ok) {
        const message =
          response.error.code === 'INTERNAL'
            ? t('conversation.collab.action_internal_error')
            : response.error.message
        setActionError(message)
        onRefresh()
        return false
      }
      setActionError('')
      failedAction.current = undefined
      onPatch?.(response.value)
      onRefresh()
      return true
    } catch {
      setActionError(t('conversation.collab.action_failed'))
      onRefresh()
      return false
    } finally {
      setBusy(false)
    }
  }

  return { busy, actionError, act }
}

export interface PlanRecoveryTakeoverCardProps {
  readonly sessionId: string
  readonly task?: CollaborationTask | undefined
  readonly latestRunId?: string | undefined
  readonly planSync: NonNullable<CollaborationView['planSync']>
  readonly actionable: boolean
  readonly availableActions?: readonly CollaborationAction[] | undefined
  readonly disabled: boolean
  readonly onPatch?: ((patch: ConversationPatch) => void) | undefined
  readonly onRefresh: () => void
}

/**
 * InputReplacement card rendered when a pending decision overlaps with plan recovery,
 * keeping the Restore action directly inside the recovery surface.
 */
export const PlanRecoveryTakeoverCard = memo(function PlanRecoveryTakeoverCard({
  sessionId,
  task,
  latestRunId,
  planSync,
  actionable,
  availableActions,
  disabled,
  onPatch,
  onRefresh,
}: PlanRecoveryTakeoverCardProps): React.JSX.Element {
  const { t } = useI18n()
  const { busy, actionError, act } = useCollaborationActionDispatch({
    sessionId,
    task,
    latestRunId,
    actionable,
    disabled,
    feedbackDraft: false,
    onPatch,
    onRefresh,
  })
  const canRecover =
    actionable && Boolean(availableActions?.includes('recover_plan')) && !actionError
  const restoreLabel =
    planSync.kind === 'response'
      ? t('conversation.collab.restore_plan_response')
      : t('conversation.collab.restore_saved_plan')

  return (
    <section
      aria-label={t('conversation.composer.plan_recovery_required')}
      data-pact-plan-recovery-card
      className="flex flex-col gap-2 rounded-2xl border border-status-warning/35 bg-surface-raised px-group py-panel text-caption shadow-island"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-[14rem] flex-1">
          <p className="flex items-center gap-1.5 font-medium text-primary">
            <AlertCircle
              aria-hidden="true"
              className="size-4 shrink-0 text-status-warning-foreground"
              strokeWidth={1.75}
            />
            <span>{t('conversation.composer.plan_recovery_required')}</span>
          </p>
          <p className="mt-1 text-secondary">
            {planSync.kind === 'response'
              ? t('conversation.collab.recovery_response_desc')
              : t('conversation.composer.plan_recovery_desc')}
          </p>
        </div>
        {canRecover ? (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => void act('recover_plan')}
            className={`${barButtonBaseClass} border-transparent bg-surface-inverse px-3 text-inverse hover:opacity-90`}
          >
            {busy ? t('conversation.composer.restoring') : restoreLabel}
          </button>
        ) : null}
      </div>
      {actionError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-status-danger-foreground"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{t('conversation.collab.restore_failed')}</span>
          <button
            type="button"
            disabled={busy || disabled || !actionable}
            onClick={() => void act('recover_plan')}
            className="min-h-7 cursor-pointer rounded-control px-2 text-caption font-medium text-primary underline underline-offset-2 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {busy ? t('conversation.composer.restoring') : t('common.retry')}
          </button>
        </div>
      ) : null}
    </section>
  )
})

export interface CollaborationActionBarProps {
  readonly session: CollaborationSession
  readonly latestRun?: AgentRun | undefined
  readonly task?: CollaborationTask | undefined
  readonly actionable: boolean
  readonly availableActions?: readonly CollaborationAction[] | undefined
  readonly planSync?: CollaborationView['planSync']
  readonly received?: CollaborationView['received']
  readonly reviewFindingsCount?: number | undefined
  readonly disabled: boolean
  readonly continuationBlocked?: boolean | undefined
  readonly feedbackDraft?: boolean | undefined
  readonly activeDockVisible?: boolean | undefined
  readonly suppressFixAction?: boolean | undefined
  readonly onFixWithDraft?: (() => Promise<boolean>) | undefined
  readonly onOpenSessionSettings?: (() => void) | undefined
  readonly onPatch?: ((patch: ConversationPatch) => void) | undefined
  readonly onRefresh: () => void
}

/**
 * Single-line workflow action dock pinned directly above ComposerIsland, keeping live
 * collaboration decisions separate from historical message provenance in the transcript.
 */
export const CollaborationActionBar = memo(function CollaborationActionBar({
  session,
  latestRun,
  task,
  actionable,
  availableActions,
  planSync,
  received,
  reviewFindingsCount = 0,
  disabled,
  continuationBlocked = false,
  feedbackDraft = false,
  activeDockVisible = false,
  suppressFixAction = false,
  onFixWithDraft,
  onOpenSessionSettings,
  onPatch,
  onRefresh,
}: CollaborationActionBarProps): React.JSX.Element | null {
  const { t, tKey } = useI18n()
  const draftHintId = useId()
  const running = Boolean(
    latestRun && ['starting', 'running', 'recovering'].includes(latestRun.status),
  )
  const { busy, actionError, act } = useCollaborationActionDispatch({
    sessionId: session.id,
    task,
    latestRunId: latestRun?.id,
    actionable,
    disabled,
    feedbackDraft,
    onPatch,
    onRefresh,
  })

  if (running || !task) return null

  const stage = latestRun?.collaboration?.stage ?? task.stage
  const inputState = collaborationInputProcessing(task)
  const inputGate = collaborationInputGate(task)
  const continuationLimit =
    actionable && !planSync && !inputGate
      ? collaborationContinuationLimit(task, DEFAULT_COLLABORATION_LIMITS)
      : undefined
  const duplicateLimitNotice = duplicateLimitNotices.has(task.notice ?? '')
  const duplicateRestartNotice =
    task.pauseReason === 'restart' &&
    task.notice ===
      'Application restarted. Check the original execution, then continue collaboration.' &&
    latestRun?.status === 'completed' &&
    latestRun.nativeOutcome === 'completed' &&
    latestRun.nativeEffectsState === 'settled' &&
    latestRun.dispatchPhase === 'ended' &&
    session.activity.state === 'idle' &&
    !planSync &&
    !inputGate
  const runFailedOrStopped =
    (task.status === 'failed' && (!latestRun || task.runId === latestRun.id)) ||
    Boolean(latestRun && ['failed', 'interrupted'].includes(latestRun.status))
  const runStopped =
    (task.pauseReason === 'stopped' && (!latestRun || task.runId === latestRun.id)) ||
    latestRun?.failureKind === 'user_stopped'
  const questionCardActive = Boolean(
    actionable && inputState.decision && inputGate === 'needs_reply' && !planSync,
  )

  const rawActions = actionable
    ? (availableActions ?? []).filter(
        (action): action is CollaborationAction =>
          (!continuationBlocked || action !== 'resume') &&
          (!continuationLimit || !['resume', 'retry'].includes(action)) &&
          (!inputGate || action === 'recover_plan') &&
          !(action === 'recover_plan' && Boolean(actionError)),
      )
    : []

  const unresolvedReview = activeUnresolvedReview(task)
  const actions = rawActions.filter(
    (action) => !(action === 'fix' && (suppressFixAction || activeDockVisible)),
  )
  const leadReadOnlyWithoutWriter =
    session.settings.lead.capability === 'read_only' &&
    !hasActiveWritableRole(session.settings.roles)
  const isZeroWriterBlocked = (action: CollaborationAction): boolean => {
    if (!leadReadOnlyWithoutWriter) return false
    if (action === 'execute') return true
    if (action === 'fix') {
      const isPlanFix = unresolvedReview?.stage === 'plan_review' || stage === 'plan_review'
      return !isPlanFix
    }
    if (action === 'retry') {
      return (
        stage === 'implement' || stage === 'repair' || unresolvedReview?.stage === 'code_review'
      )
    }
    return false
  }
  const zeroWriterBlocksAnyAction = actions.some(isZeroWriterBlocked)
  const canSelectFindings =
    actionable && !activeDockVisible && rawActions.includes('fix') && reviewFindingsCount > 0
  const fixWithDraftActive = Boolean(
    feedbackDraft && !suppressFixAction && onFixWithDraft && actions.includes('fix'),
  )
  const draftBlocksActions =
    feedbackDraft &&
    !suppressFixAction &&
    actions.some((action) => action !== 'recover_plan' && !(action === 'fix' && onFixWithDraft))

  const rawExtraNotice =
    actionable &&
    !planSync &&
    !inputGate &&
    !questionCardActive &&
    task.status !== 'complete' &&
    !runStopped &&
    task.notice &&
    !duplicateLimitNotice &&
    !duplicateRestartNotice &&
    !genericPauseNotice.has(task.notice) &&
    (!continuationLimit || runFailedOrStopped)
      ? task.notice
      : undefined
  const classifiedExtraNotice = rawExtraNotice
    ? classifyCollaborationNotice(rawExtraNotice)
    : undefined
  const extraNotice = classifiedExtraNotice
    ? tKey(classifiedExtraNotice.messageKey, classifiedExtraNotice.messageParams)
    : rawExtraNotice
  const blockedDeliveryNotice =
    actionable && received?.state === 'blocked'
      ? t('conversation.collab.delivery_attention')
      : undefined

  if (
    !actions.length &&
    !planSync &&
    !continuationLimit &&
    !extraNotice &&
    !blockedDeliveryNotice &&
    !actionError
  ) {
    return null
  }

  const resolvedReviewerRole = task.reviewerRoleId
    ? resolveRoleById(session.settings.roles, task.reviewerRoleId)
    : resolveAdvisorRole(session.settings.roles)
  const reviewerDisplayLabel =
    localizeBuiltinAdvisorName(
      resolvedReviewerRole?.displayName ?? task.reviewerRoleDisplayName,
      {
        roleId:
          resolvedReviewerRole?.id ??
          task.reviewerRoleId ??
          (task.reviewerRoleDisplayName === 'Chief Advisor' ? BUILTIN_ADVISOR_ROLE_ID : undefined),
        roleSlug: resolvedReviewerRole?.slug,
        isBuiltin: resolvedReviewerRole?.isBuiltin,
      },
      t,
    ) ?? t('session_settings.builtin_advisor_name')

  const actionLabel = (action: CollaborationAction): string =>
    ({
      execute: t('conversation.collab.action.execute'),
      review_plan: t('conversation.collab.action.review_plan', {
        reviewer: reviewerDisplayLabel,
      }),
      review_code: t('conversation.collab.action.review_code', {
        reviewer: reviewerDisplayLabel,
      }),
      fix:
        unresolvedReview?.stage === 'plan_review' || stage === 'plan_review'
          ? t('conversation.collab.action.update_plan')
          : t('conversation.collab.action.fix_issues'),
      continue_plan_review: t('conversation.collab.action.continue_review'),
      rebind_plan_reviewer: t('conversation.collab.action.rebind_advisor'),
      resume: t('conversation.collab.action.update_plan'),
      recover_plan:
        planSync?.kind === 'response'
          ? t('conversation.collab.restore_plan_response')
          : t('conversation.collab.restore_saved_plan'),
      retry: t('side_chats.retry'),
    })[action]

  const primaryAction = actions[0]
  const planVersionTag =
    task.planVersion > 0
      ? t('conversation.comment_source.plan_version', { version: task.planVersion })
      : t('conversation.plan_button')

  let tone: 'warning' | 'ready' | 'neutral' = 'neutral'
  let headline: string
  let detail = ''
  let consumedExtraNotice = false

  if (planSync && !actionError) {
    tone = 'warning'
    headline = t('conversation.composer.plan_recovery_required')
    detail =
      planSync.kind === 'response'
        ? t('conversation.collab.detail.restore_response')
        : t('conversation.collab.detail.restore_plan')
  } else if (continuationLimit) {
    tone = 'warning'
    const limitRange =
      continuationLimit.used > continuationLimit.maximum
        ? t('conversation.collab.limit_over', {
            used: continuationLimit.used,
            max: continuationLimit.maximum,
          })
        : `${continuationLimit.used}/${continuationLimit.maximum}`
    headline = t('conversation.collab.limit_headline', { range: limitRange })
    detail = t('conversation.collab.limit_detail')
  } else if (primaryAction === 'rebind_plan_reviewer') {
    tone = 'warning'
    headline = t('conversation.collab.reviewer_changed')
    detail = t('conversation.collab.reviewer_changed_detail', {
      reviewer: reviewerDisplayLabel,
    })
  } else if (primaryAction === 'retry' || runFailedOrStopped) {
    tone = 'warning'
    headline = runStopped
      ? t('conversation.collab.workflow_stopped')
      : t('conversation.collab.step_failed')
    if (extraNotice) {
      detail = ` — ${extraNotice}`
      consumedExtraNotice = true
    } else {
      detail = t('conversation.collab.retry_or_guide')
    }
  } else if (primaryAction === 'execute') {
    const approved = collaborationPlanAccepted(task)
    tone = zeroWriterBlocksAnyAction ? 'warning' : approved ? 'ready' : 'neutral'
    headline = approved
      ? t('conversation.collab.plan_approved', { plan: planVersionTag })
      : t('conversation.collab.plan_ready', { plan: planVersionTag })
    detail = zeroWriterBlocksAnyAction
      ? t('conversation.collab.detail.need_writer')
      : approved
        ? t('conversation.collab.detail.ready_to_implement')
        : t('conversation.collab.detail.implement_when_ready')
  } else if (primaryAction === 'review_plan') {
    tone = 'neutral'
    headline = t('conversation.collab.plan_ready', { plan: planVersionTag })
    detail = t('conversation.collab.detail.ready_for_review', {
      reviewer: reviewerDisplayLabel,
    })
  } else if (primaryAction === 'review_code') {
    tone = 'neutral'
    headline = t('conversation.collab.impl_ready_review')
    detail = t('conversation.collab.detail.inspect_changes', {
      reviewer: reviewerDisplayLabel,
    })
  } else if (primaryAction === 'fix') {
    tone = zeroWriterBlocksAnyAction ? 'warning' : 'neutral'
    const isPlanFix = unresolvedReview?.stage === 'plan_review' || stage === 'plan_review'
    headline = isPlanFix
      ? t('conversation.collab.plan_changes_requested')
      : t('conversation.collab.review_findings_ready')
    detail = isPlanFix
      ? t('conversation.collab.detail.update_plan_or_ask')
      : t('conversation.collab.detail.fix_or_ask')
  } else if (primaryAction === 'resume') {
    tone = 'neutral'
    headline = t('conversation.collab.workflow_paused')
    if (extraNotice) {
      detail = ` — ${extraNotice}`
      consumedExtraNotice = true
    } else {
      detail = t('conversation.collab.detail.continue_when_ready')
    }
  } else if (blockedDeliveryNotice) {
    tone = 'warning'
    headline = blockedDeliveryNotice
  } else if (extraNotice) {
    tone = 'neutral'
    headline = extraNotice
    consumedExtraNotice = true
  } else {
    tone = 'warning'
    headline = t('conversation.collab.needs_attention')
  }

  const surfaceClass =
    tone === 'warning'
      ? 'border-status-warning/30 bg-status-warning-muted/60'
      : tone === 'ready'
        ? 'border-status-ready/30 bg-status-ready-muted/55'
        : 'border-border-strong bg-surface-raised'

  const iconColorClass =
    tone === 'warning'
      ? 'text-status-warning-foreground'
      : tone === 'ready'
        ? 'text-status-ready-foreground'
        : 'text-secondary'

  const Icon = tone === 'warning' ? AlertCircle : tone === 'ready' ? CheckCircle2 : FileText

  const zeroWriterParts = zeroWriterBlocksAnyAction
    ? t('conversation.collab.zero_writer_notice', { settings: '\uE000' }).split('\uE000')
    : []

  return (
    <section
      aria-label={t('conversation.collab.next_step_aria')}
      data-pact-workflow-action-bar={primaryAction ?? 'notice'}
      data-pact-workflow-tone={tone}
      className={`pact-workflow-action-bar flex flex-col gap-1.5 rounded-panel border px-3 py-2 text-caption ${surfaceClass}`}
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <span aria-hidden="true" className={`inline-flex shrink-0 items-center ${iconColorClass}`}>
          <Icon className="size-4" strokeWidth={1.75} />
        </span>
        <p className="min-w-[13rem] flex-1 leading-snug text-primary">
          <strong className="font-medium">{headline}</strong>
          {detail ? <span className="text-secondary">{detail}</span> : null}
        </p>
        {actions.length ? (
          <div
            aria-label={t('conversation.collab.proposal_aria')}
            className="pact-review-actions ml-auto flex shrink-0 flex-wrap items-center gap-1.5"
            data-compact-targets={actions.length > 2}
          >
            {actions.map((action, index) => {
              const actionText = actionLabel(action)
              const agentSeparator = actionText.lastIndexOf(' · ')
              const canFixWithDraft = Boolean(
                action === 'fix' &&
                feedbackDraft &&
                !suppressFixAction &&
                onFixWithDraft &&
                !isZeroWriterBlocked(action),
              )
              const zeroWriterBlocked = isZeroWriterBlocked(action)
              const draftBlocked = feedbackDraft && action !== 'recover_plan' && !canFixWithDraft
              const title = zeroWriterBlocked
                ? t('conversation.collab.title_zero_writer', { action: actionText })
                : draftBlocked
                  ? t('conversation.collab.title_draft_blocked', { action: actionText })
                  : actionText
              const isPrimaryStyle = index === 0 && !canFixWithDraft
              return (
                <button
                  key={action}
                  type="button"
                  disabled={disabled || busy || draftBlocked || zeroWriterBlocked || !actionable}
                  aria-label={actionText}
                  title={title}
                  aria-describedby={draftBlocked ? draftHintId : undefined}
                  onClick={() => {
                    if (canFixWithDraft && onFixWithDraft) {
                      void onFixWithDraft()
                    } else void act(action)
                  }}
                  className={`${barButtonBaseClass} ${
                    isPrimaryStyle
                      ? 'border-transparent bg-surface-inverse px-3 text-inverse hover:opacity-90'
                      : 'border-border-strong bg-surface-raised text-primary hover:bg-surface-muted'
                  }`}
                >
                  {busy ? (
                    action === 'recover_plan' ? (
                      t('conversation.composer.restoring')
                    ) : (
                      t('conversation.composer.sending')
                    )
                  ) : agentSeparator === -1 ? (
                    actionText
                  ) : (
                    <>
                      {actionText.slice(0, agentSeparator)}
                      <span className="pact-review-action-agent">
                        {actionText.slice(agentSeparator)}
                      </span>
                    </>
                  )}
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      {extraNotice && !consumedExtraNotice ? (
        <p className="whitespace-pre-wrap pl-6.5 text-caption text-secondary">{extraNotice}</p>
      ) : null}

      {blockedDeliveryNotice && headline !== blockedDeliveryNotice ? (
        <p className="pl-6.5 text-caption text-secondary">{blockedDeliveryNotice}</p>
      ) : null}

      {zeroWriterBlocksAnyAction ? (
        <p
          data-pact-zero-writer-notice
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-6.5 text-caption text-status-warning-foreground"
        >
          <span>
            {zeroWriterParts[0]}
            {onOpenSessionSettings ? (
              <button
                type="button"
                onClick={onOpenSessionSettings}
                className="cursor-pointer font-medium underline underline-offset-2 hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
              >
                {t('conversation.collab.session_settings_link')}
              </button>
            ) : (
              t('conversation.collab.session_settings_link')
            )}
            {zeroWriterParts[1] ?? ''}
          </span>
        </p>
      ) : null}

      {draftBlocksActions || fixWithDraftActive ? (
        <p id={draftHintId} className="pl-6.5 text-caption text-tertiary">
          {fixWithDraftActive
            ? canSelectFindings
              ? t('conversation.collab.hint.fix_draft_select')
              : t('conversation.collab.hint.fix_draft')
            : canSelectFindings
              ? t('conversation.collab.hint.select_findings')
              : t('conversation.collab.hint.clear_draft')}
        </p>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-6.5 text-status-danger-foreground"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{planSync ? t('conversation.collab.restore_failed') : actionError}</span>
          <button
            type="button"
            disabled={busy || (Boolean(planSync) && (disabled || !actionable))}
            className="min-h-7 cursor-pointer rounded-control px-2 text-caption font-medium text-primary underline underline-offset-2 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            onClick={() => (planSync ? void act('recover_plan') : onRefresh())}
          >
            {busy ? t('conversation.composer.restoring') : t('common.retry')}
          </button>
        </div>
      ) : null}
    </section>
  )
})
