import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  RotateCcw,
  Square,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import {
  decodeDelegationResumeFailure,
  stripSpecialistOutcomeTag,
  USER_SKIPPED_QUEUED_REASON,
  type AgentRun,
  type ConversationMessage,
  type DelegationOutcomeKind,
  type DelegationResumeFailureCode,
  type FanoutMemberProjection,
  type RoleDelegationSummary,
  type RuntimeAgentId,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { agentName, speakerCrestClasses } from './conversation-view-helpers'
import { formatCompactDuration } from './SessionUsageControl'

export interface ParallelFanoutEntry {
  readonly key?: string | undefined
  readonly run?: AgentRun | undefined
  readonly message?: ConversationMessage | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly member?: FanoutMemberProjection | undefined
}

function resolveEntryKey(entry: ParallelFanoutEntry, fallbackIndex = 0): string {
  return entry.key ?? entry.member?.delegationId ?? entry.run?.id ?? `entry-${fallbackIndex}`
}

export interface ParallelFanoutCardProps {
  readonly batchId: string
  readonly entries: readonly ParallelFanoutEntry[]
  readonly selectedRunId?: string | undefined
  readonly pendingApprovalRunIds?: ReadonlySet<string> | undefined
  readonly liveStepByRunId?: ReadonlyMap<string, string> | undefined
  readonly disabled?: boolean | undefined
  readonly onSelectSpecialist?: ((runId: string) => void) | undefined
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
  readonly onSkipQueuedDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  readonly onFocusPendingForRun?: ((runId: string) => void) | undefined
  readonly onRetryResume?: ((delegationId: string) => Promise<boolean> | void) | undefined
}

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])

export function outcomeBadgeMeta(
  outcomeKind: DelegationOutcomeKind | null | undefined,
  t: ReturnType<typeof useI18n>['t'],
): { readonly label: string; readonly className: string; readonly icon: 'check' | 'warn' } {
  if (outcomeKind === 'blocked') {
    return {
      label: t('conversation.fanout.status.blocked'),
      className: 'bg-status-warning-muted text-status-warning-foreground',
      icon: 'warn',
    }
  }
  if (outcomeKind === 'partial') {
    return {
      label: t('conversation.fanout.status.partial'),
      className: 'bg-status-warning-muted text-status-warning-foreground',
      icon: 'warn',
    }
  }
  return {
    label: t('conversation.fanout.status.done'),
    className: 'bg-surface-muted text-secondary',
    icon: 'check',
  }
}

export function ReadOnlyRepoChangedStrip({
  paths,
  totalCount,
}: {
  readonly paths: readonly string[]
  readonly totalCount?: number | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const count = totalCount ?? paths.length
  if (paths.length === 0 && count <= 0) return null
  const extraCount = Math.max(0, count - paths.length)
  return (
    <div
      data-pact-readonly-dirty-strip
      className="flex flex-wrap items-center gap-1.5 border-t border-status-warning/30 bg-status-warning-muted/55 px-3.5 py-2 text-[11.5px] text-status-warning-foreground"
    >
      <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.85} />
      <span>{t('conversation.fanout.dirty_notice')}</span>
      {paths.map((filePath) => (
        <code
          key={filePath}
          className="max-w-[28ch] truncate rounded bg-code-surface px-1.5 py-0.5 font-mono text-[11px] text-primary"
          title={filePath}
        >
          {filePath}
        </code>
      ))}
      {extraCount > 0 ? (
        <span className="text-[11px] font-medium">
          {t('conversation.fanout.dirty_more', { count: extraCount })}
        </span>
      ) : null}
    </div>
  )
}

export function DelegationResumeRecoveryBar({
  delegation,
  disabled = false,
  inline = false,
  onRetryResume,
}: {
  readonly delegation: RoleDelegationSummary
  readonly disabled?: boolean | undefined
  readonly inline?: boolean | undefined
  readonly onRetryResume: (delegationId: string) => Promise<boolean> | void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [retrying, setRetrying] = useState(false)
  if (!delegation.resumeFailedAt || delegation.resumeLeadRunId) return null
  const decoded = decodeDelegationResumeFailure(delegation.resumeFailureReason)
  const effectiveCode: DelegationResumeFailureCode | undefined =
    delegation.resumeFailureCode ?? decoded.code
  const isLoopPaused =
    effectiveCode === 'loop_breaker_paused' || delegation.declineReason === 'loop_breaker_paused'
  const localizedCodeReason =
    effectiveCode === 'loop_breaker_paused'
      ? t('conversation.delegation.resume_reason_loop_breaker')
      : effectiveCode === 'restart_interrupted'
        ? t('conversation.delegation.resume_reason_restart')
        : effectiveCode === 'upgrade_backfill'
          ? t('conversation.delegation.resume_reason_upgrade')
          : effectiveCode === 'workspace_record_failed'
            ? t('conversation.delegation.resume_reason_workspace_record')
            : effectiveCode === 'dispatch_not_started'
              ? t('conversation.delegation.resume_reason_dispatch_not_started')
              : effectiveCode === 'native_recovery_required'
                ? t('conversation.delegation.resume_reason_native_recovery')
                : effectiveCode === 'background_work_active'
                  ? t('conversation.delegation.resume_reason_background_work')
                  : effectiveCode === 'background_work_unconfirmed'
                    ? t('conversation.delegation.resume_reason_background_unconfirmed')
                    : undefined
  const diagnosticDetail = decoded.detail
  const reason =
    localizedCodeReason && diagnosticDetail
      ? `${localizedCodeReason} (${diagnosticDetail})`
      : (localizedCodeReason ??
        diagnosticDetail ??
        t('conversation.delegation.resume_failed_default'))
  const triggerRetry = (): void => {
    if (disabled || retrying) return
    setRetrying(true)
    void Promise.resolve(onRetryResume(delegation.id)).finally(() => setRetrying(false))
  }
  return (
    <output
      data-pact-resume-recovery-bar={delegation.id}
      className={`flex flex-wrap items-center justify-between gap-2.5 text-caption ${
        inline
          ? 'mt-2 rounded-message border border-status-warning/35 bg-status-warning-muted/60 px-3 py-2'
          : 'border-t border-status-warning/35 bg-status-warning-muted/60 px-3.5 py-2.5'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-status-warning-foreground"
          strokeWidth={1.85}
        />
        <div className="min-w-0">
          <div className="font-medium text-status-warning-foreground">
            {isLoopPaused
              ? t('conversation.delegation.resume_paused_title')
              : t('conversation.delegation.resume_failed_title')}
          </div>
          <p className="mt-0.5 break-words text-[12px] leading-snug text-secondary">{reason}</p>
        </div>
      </div>
      <button
        type="button"
        data-pact-retry-resume={delegation.id}
        disabled={disabled || retrying}
        onClick={triggerRetry}
        className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
      >
        <RotateCcw aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
        <span>
          {retrying
            ? t('conversation.delegation.retrying_resume')
            : t('conversation.delegation.retry_resume')}
        </span>
      </button>
    </output>
  )
}

function isEntryStoppable(entry: ParallelFanoutEntry): boolean {
  return Boolean(entry.run && ACTIVE_RUN_STATUSES.has(entry.run.status))
}

function resolveClarificationStatus(
  entry: ParallelFanoutEntry,
): 'pending_lead' | 'pending_user' | 'answered' | undefined {
  return entry.delegation?.clarification?.status ?? entry.member?.clarificationStatus
}

function authoritativeMemberStatus(entry: ParallelFanoutEntry): string | undefined {
  return entry.delegation?.status ?? entry.member?.status
}

function isEntryRunning(entry: ParallelFanoutEntry): boolean {
  const memberStatus = authoritativeMemberStatus(entry)
  if (memberStatus !== undefined) {
    return memberStatus === 'running' || resolveClarificationStatus(entry) === 'pending_lead'
  }
  if (entry.run && ACTIVE_RUN_STATUSES.has(entry.run.status)) return true
  return resolveClarificationStatus(entry) === 'pending_lead'
}

function isEntryQueued(entry: ParallelFanoutEntry): boolean {
  if (isEntryRunning(entry)) return false
  const memberStatus = authoritativeMemberStatus(entry)
  if (memberStatus !== undefined) {
    return memberStatus === 'queued_on_turn' || memberStatus === 'approved'
  }
  return false
}

function isEntryAwaitingApproval(entry: ParallelFanoutEntry): boolean {
  if (isEntryRunning(entry)) return false
  const status = entry.member?.status ?? entry.delegation?.status
  return status === 'awaiting_approval'
}

function isEntrySkipped(entry: ParallelFanoutEntry): boolean {
  if (entry.member?.skipped) return true
  return (
    entry.delegation?.status === 'declined' &&
    entry.delegation.declineReason === USER_SKIPPED_QUEUED_REASON
  )
}

function isEntryActive(entry: ParallelFanoutEntry): boolean {
  return (
    isEntryRunning(entry) ||
    isEntryQueued(entry) ||
    isEntryAwaitingApproval(entry) ||
    resolveClarificationStatus(entry) === 'pending_user'
  )
}

function resolveRoleSlug(entry: ParallelFanoutEntry): string {
  return (
    entry.run?.roleSlug ??
    entry.member?.roleSlug ??
    entry.delegation?.targetRoleSlug ??
    entry.run?.agentId ??
    entry.member?.agentId ??
    'specialist'
  )
}

function resolveRoleLabel(entry: ParallelFanoutEntry): string {
  const slug = entry.run?.roleSlug ?? entry.member?.roleSlug ?? entry.delegation?.targetRoleSlug
  if (slug) return `@${slug}`
  if (entry.run?.roleDisplayName) return entry.run.roleDisplayName
  return agentName(entry.run?.agentId ?? entry.member?.agentId ?? 'claude')
}

function resolveEntryGoal(entry: ParallelFanoutEntry, t: ReturnType<typeof useI18n>['t']): string {
  const goal = entry.delegation?.goal?.trim() || entry.member?.goal?.trim()
  if (goal) return goal.length > 110 ? `${goal.slice(0, 109)}…` : goal
  return resolveEntryDetailLine(entry, undefined, t)
}

function resolveEntryDetailLine(
  entry: ParallelFanoutEntry,
  liveStep: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (entry.delegation?.clarification?.status === 'pending_user') {
    const q = entry.delegation.clarification.question.trim()
    return q.length > 110 ? `${q.slice(0, 109)}…` : q
  }
  if (isEntrySkipped(entry)) {
    return t('conversation.fanout.default_skipped_summary')
  }
  if (isEntryQueued(entry)) {
    return t('conversation.fanout.default_queued_summary')
  }
  if (isEntryAwaitingApproval(entry)) {
    return t('conversation.fanout.status.needs_approval')
  }
  if (isEntryRunning(entry)) {
    const step = liveStep?.trim() || entry.run?.steerSummary?.workLogSummary?.latestTitle?.trim()
    if (step) return step.length > 110 ? `${step.slice(0, 109)}…` : step
    return t('conversation.fanout.default_running_summary')
  }
  const settledOutcome = classifySettledEntry(entry)
  if (settledOutcome === 'done' || settledOutcome === 'partial' || settledOutcome === 'blocked') {
    const rawContent = entry.message?.content?.trim()
    const content = rawContent ? stripSpecialistOutcomeTag(rawContent).trim() : ''
    if (content) {
      const firstLine = content
        .split(/\r?\n/u)
        .map((line) => line.replace(/^[#>*`\-\s]+/u, '').trim())
        .find((line) => line.length > 0)
      if (firstLine) {
        return firstLine.length > 110 ? `${firstLine.slice(0, 109)}…` : firstLine
      }
    }
    return t('conversation.fanout.default_done_summary')
  }
  if (settledOutcome === 'stopped') {
    return t('conversation.fanout.default_stopped_summary')
  }
  const rawDeclineReason = entry.delegation?.declineReason?.trim()
  const displayDeclineReason =
    rawDeclineReason && !/^[a-z0-9_:-]+$/u.test(rawDeclineReason) ? rawDeclineReason : undefined
  return (
    displayDeclineReason ||
    entry.run?.failureMessage?.trim() ||
    t('conversation.fanout.default_failed_summary')
  )
}

function resolveDurationLabel(entry: ParallelFanoutEntry, nowMs: number): string {
  if (!entry.run) return ''
  const recordedDuration = entry.run.usage?.durationMs
  if (typeof recordedDuration === 'number' && recordedDuration > 0) {
    return formatCompactDuration(recordedDuration) ?? ''
  }
  const createdMs = Date.parse(entry.run.createdAt)
  if (!Number.isFinite(createdMs)) return ''
  const endMs = isEntryRunning(entry) ? nowMs : Date.parse(entry.run.updatedAt)
  const delta = Math.max(0, (Number.isFinite(endMs) ? endMs : nowMs) - createdMs)
  return formatCompactDuration(delta) ?? ''
}

type SettledEntryOutcome = 'done' | 'partial' | 'blocked' | 'stopped' | 'skipped' | 'failed'

function classifySettledEntry(entry: ParallelFanoutEntry): SettledEntryOutcome {
  if (isEntrySkipped(entry)) return 'skipped'
  const memberStatus = authoritativeMemberStatus(entry)
  if (memberStatus !== undefined) {
    if (memberStatus === 'completed') {
      const outcome = entry.delegation?.outcomeKind ?? entry.member?.outcomeKind
      if (outcome === 'blocked') return 'blocked'
      if (outcome === 'partial') return 'partial'
      return 'done'
    }
    if (memberStatus === 'cancelled' || memberStatus === 'declined') {
      return 'stopped'
    }
    return 'failed'
  }
  if (entry.run?.status === 'completed') {
    const outcome = entry.delegation?.outcomeKind ?? entry.member?.outcomeKind
    if (outcome === 'blocked') return 'blocked'
    if (outcome === 'partial') return 'partial'
    return 'done'
  }
  if (entry.run?.status === 'interrupted' && entry.run.failureKind === 'user_stopped') {
    return 'stopped'
  }
  return 'failed'
}

function statusBadgeMeta(
  entry: ParallelFanoutEntry,
  hasPendingApproval: boolean,
  t: ReturnType<typeof useI18n>['t'],
): {
  readonly label: string
  readonly className: string
  readonly actionable?: 'approval' | 'decision' | undefined
  readonly icon?: 'check' | 'warn' | undefined
} {
  if (hasPendingApproval) {
    return {
      label: t('conversation.fanout.status.needs_approval'),
      className:
        'border border-status-warning/40 bg-status-warning-muted text-status-warning-foreground',
      actionable: 'approval',
    }
  }
  if (resolveClarificationStatus(entry) === 'pending_user') {
    return {
      label: t('conversation.fanout.status.needs_decision'),
      className:
        'border border-status-warning/40 bg-status-warning-muted text-status-warning-foreground',
      actionable: 'decision',
    }
  }
  if (isEntryAwaitingApproval(entry)) {
    return {
      label: t('conversation.fanout.status.needs_approval'),
      className:
        'border border-status-warning/40 bg-status-warning-muted text-status-warning-foreground',
    }
  }
  if (isEntryRunning(entry)) {
    return {
      label: t('conversation.fanout.status.running'),
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (isEntryQueued(entry)) {
    return {
      label: t('conversation.fanout.status.queued'),
      className: 'bg-surface-muted text-secondary',
    }
  }
  switch (classifySettledEntry(entry)) {
    case 'skipped':
      return {
        label: t('conversation.fanout.status.skipped'),
        className: 'bg-surface-muted text-secondary',
      }
    case 'done':
    case 'partial':
    case 'blocked':
      return outcomeBadgeMeta(entry.delegation?.outcomeKind ?? entry.member?.outcomeKind, t)
    case 'stopped':
      return {
        label: t('conversation.fanout.status.stopped'),
        className: 'bg-surface-muted text-secondary',
      }
    default:
      return {
        label: t('conversation.fanout.status.failed'),
        className: 'bg-status-danger-muted text-status-danger-foreground',
      }
  }
}

export function ParallelFanoutCard({
  batchId,
  entries,
  selectedRunId,
  pendingApprovalRunIds,
  liveStepByRunId,
  disabled = false,
  onSelectSpecialist,
  onStopSpecialist,
  onSkipQueuedDelegation,
  onFocusPendingForRun,
  onRetryResume,
}: ParallelFanoutCardProps): React.JSX.Element {
  const { t } = useI18n()
  const detailsId = useId()
  const qaId = useId()

  const totalCount = entries.length
  const runningCount = entries.filter(isEntryRunning).length
  const queuedCount = entries.filter(isEntryQueued).length
  const activeCount = entries.filter(isEntryActive).length
  const settledCount = totalCount - activeCount
  const allSettled = activeCount === 0
  let doneCount = 0
  let failedCount = 0
  let partialCount = 0
  let blockedCount = 0
  let stoppedOrSkippedCount = 0
  if (allSettled) {
    for (const entry of entries) {
      switch (classifySettledEntry(entry)) {
        case 'done':
          doneCount += 1
          break
        case 'partial':
          partialCount += 1
          break
        case 'blocked':
          blockedCount += 1
          break
        case 'stopped':
        case 'skipped':
          stoppedOrSkippedCount += 1
          break
        case 'failed':
          failedCount += 1
          break
      }
    }
  }
  const hasAttentionOutcome =
    allSettled && (failedCount > 0 || blockedCount > 0 || partialCount > 0)
  const settledOutcome = !allSettled
    ? 'running'
    : totalCount > 0 && failedCount === totalCount
      ? 'all_failed'
      : hasAttentionOutcome
        ? 'mixed_attention'
        : totalCount > 0 && stoppedOrSkippedCount === totalCount
          ? 'all_stopped'
          : stoppedOrSkippedCount > 0
            ? 'mixed_stopped'
            : 'all_done'
  const settledSummary = (() => {
    if (!allSettled) return ''
    const parts: string[] = []
    if (doneCount > 0) parts.push(t('conversation.fanout.summary_done', { count: doneCount }))
    if (partialCount > 0) {
      parts.push(t('conversation.fanout.summary_partial', { count: partialCount }))
    }
    if (blockedCount > 0) {
      parts.push(t('conversation.fanout.summary_blocked', { count: blockedCount }))
    }
    if (failedCount > 0) parts.push(t('conversation.fanout.summary_failed', { count: failedCount }))
    if (stoppedOrSkippedCount > 0) {
      parts.push(t('conversation.fanout.summary_stopped', { count: stoppedOrSkippedCount }))
    }
    return parts.join(' · ')
  })()
  const headerTitle = !allSettled
    ? t('conversation.fanout.running_title', { done: settledCount, total: totalCount })
    : settledOutcome === 'all_failed'
      ? t('conversation.fanout.failed_title', { total: totalCount })
      : settledOutcome === 'all_stopped'
        ? t('conversation.fanout.stopped_title', { total: totalCount })
        : settledOutcome === 'mixed_attention' || stoppedOrSkippedCount > 0
          ? t('conversation.fanout.finished_title', { summary: settledSummary })
          : t('conversation.fanout.done_title', { total: totalCount })
  const cardBorderClass =
    settledOutcome === 'all_failed'
      ? 'border-status-danger/35'
      : settledOutcome === 'mixed_attention'
        ? 'border-status-warning/35'
        : 'border-border'
  const hasPendingAttention = entries.some(
    (entry) =>
      (entry.run && pendingApprovalRunIds?.has(entry.run.id)) ||
      isEntryAwaitingApproval(entry) ||
      resolveClarificationStatus(entry) === 'pending_user',
  )
  const retryableDelegation = entries.find(
    (entry) => entry.delegation?.resumeFailedAt && !entry.delegation.resumeLeadRunId,
  )?.delegation
  const dirtyPathsSet = new Set<string>()
  let dirtyTotalCount = 0
  for (const entry of entries) {
    const paths = entry.delegation?.repoModifiedPaths ?? []
    for (const p of paths) dirtyPathsSet.add(p)
    dirtyTotalCount = Math.max(dirtyTotalCount, entry.delegation?.repoModifiedCount ?? paths.length)
  }
  const dirtyPaths = [...dirtyPathsSet].slice(0, 4)

  const [userExpandedOverride, setUserExpandedOverride] = useState<boolean | undefined>(undefined)
  const expanded =
    userExpandedOverride ??
    (!allSettled || hasPendingAttention || Boolean(retryableDelegation) || hasAttentionOutcome)
  const [qaExpanded, setQaExpanded] = useState(false)
  const [stoppingRunIds, setStoppingRunIds] = useState<ReadonlySet<string>>(new Set())
  const [skippingDelegationIds, setSkippingDelegationIds] = useState<ReadonlySet<string>>(new Set())
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (allSettled) return undefined
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [allSettled])

  const toggleExpanded = (): void => {
    setUserExpandedOverride(!expanded)
  }

  const silentClarifications = entries
    .map((entry) => ({
      entry,
      clarification: entry.delegation?.clarification,
    }))
    .filter(
      (
        item,
      ): item is {
        entry: ParallelFanoutEntry
        clarification: NonNullable<RoleDelegationSummary['clarification']>
      } =>
        Boolean(
          item.clarification &&
          (item.clarification.resolvedBy === 'lead' ||
            item.clarification.status === 'pending_lead'),
        ),
    )

  const handleStopSpecialist = (runId: string): void => {
    if (!onStopSpecialist || disabled || stoppingRunIds.has(runId)) return
    setStoppingRunIds((prev) => new Set(prev).add(runId))
    void Promise.resolve(onStopSpecialist(runId)).finally(() => {
      setStoppingRunIds((prev) => {
        if (!prev.has(runId)) return prev
        const next = new Set(prev)
        next.delete(runId)
        return next
      })
    })
  }

  const handleSkipQueued = (delegationId: string): void => {
    if (!onSkipQueuedDelegation || disabled || skippingDelegationIds.has(delegationId)) return
    setSkippingDelegationIds((prev) => new Set(prev).add(delegationId))
    void Promise.resolve(onSkipQueuedDelegation(delegationId)).finally(() => {
      setSkippingDelegationIds((prev) => {
        if (!prev.has(delegationId)) return prev
        const next = new Set(prev)
        next.delete(delegationId)
        return next
      })
    })
  }

  return (
    <section
      aria-label={t('conversation.fanout.card_aria')}
      data-pact-fanout-card={batchId}
      data-pact-fanout-state={allSettled ? 'settled' : 'running'}
      data-pact-fanout-outcome={settledOutcome}
      className={`overflow-hidden rounded-panel border ${cardBorderClass} bg-surface-raised/85 shadow-xs`}
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-caption font-medium text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {!allSettled ? (
            <span
              aria-hidden="true"
              className="size-2 shrink-0 animate-pulse rounded-full bg-focus"
            />
          ) : settledOutcome === 'all_failed' ? (
            <XCircle
              aria-hidden="true"
              className="size-3.5 shrink-0 text-status-danger-foreground"
              strokeWidth={2.2}
            />
          ) : settledOutcome === 'mixed_attention' ? (
            <AlertTriangle
              aria-hidden="true"
              className="size-3.5 shrink-0 text-status-warning-foreground"
              strokeWidth={2.2}
            />
          ) : settledOutcome === 'all_stopped' || settledOutcome === 'mixed_stopped' ? (
            <Square aria-hidden="true" className="size-3 shrink-0 text-secondary" strokeWidth={2} />
          ) : (
            <Check
              aria-hidden="true"
              className="size-3.5 shrink-0 text-status-ready-foreground"
              strokeWidth={2.2}
            />
          )}
          <span className="truncate">{headerTitle}</span>
          {!allSettled && queuedCount > 0 ? (
            <span className="hidden shrink-0 text-[11.5px] font-normal text-tertiary sm:inline tabular-nums">
              {t('conversation.fanout.running_queued_meta', {
                running: runningCount,
                queued: queuedCount,
              })}
            </span>
          ) : null}
          {!expanded ? (
            <span className="hidden truncate text-[11.5px] font-normal text-tertiary sm:inline">
              · {entries.map(resolveRoleLabel).join(' ')}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggleExpanded}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control px-1.5 py-0.5 text-[11.5px] text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <span>
            {expanded ? t('conversation.fanout.collapse') : t('conversation.fanout.expand')}
          </span>
          {expanded ? (
            <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          ) : (
            <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          )}
        </button>
      </div>

      {expanded ? (
        <div id={detailsId} className="border-t border-border/75">
          <ul
            className={`divide-y divide-border/60 ${
              entries.length > 6 ? 'max-h-[340px] overflow-y-auto' : ''
            }`}
          >
            {entries.map((entry, entryIndex) => {
              const entryKey = resolveEntryKey(entry, entryIndex)
              const run = entry.run
              const stoppable = isEntryStoppable(entry)
              const skippableDelegationId =
                !run && entry.member?.canSkip ? entry.member.delegationId : undefined
              const skipped = isEntrySkipped(entry)
              const slug = resolveRoleSlug(entry)
              const label = resolveRoleLabel(entry)
              const hasPendingApproval = Boolean(run && pendingApprovalRunIds?.has(run.id))
              const goalLine = resolveEntryGoal(entry, t)
              const detailLine = resolveEntryDetailLine(
                entry,
                run ? liveStepByRunId?.get(run.id) : undefined,
                t,
              )
              const showSecondLine = detailLine !== goalLine
              const duration = resolveDurationLabel(entry, nowMs)
              const badge = statusBadgeMeta(entry, hasPendingApproval, t)
              const selected = Boolean(run && selectedRunId === run.id)
              const stoppingThis = Boolean(run && stoppingRunIds.has(run.id))
              const skippingThis = Boolean(
                skippableDelegationId && skippingDelegationIds.has(skippableDelegationId),
              )
              const agentId: RuntimeAgentId =
                run?.agentId ?? entry.member?.agentId ?? entry.delegation?.targetAgentId ?? 'claude'
              const rowContent = (
                <>
                  <span
                    className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${speakerCrestClasses(agentId)}`}
                  >
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                    <span>{label}</span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block truncate text-caption ${
                        skipped ? 'text-tertiary line-through' : 'text-primary'
                      }`}
                    >
                      {goalLine}
                    </span>
                    {showSecondLine ? (
                      <span className="mt-0.5 block truncate font-mono text-[11px] text-secondary">
                        {detailLine}
                      </span>
                    ) : null}
                  </span>
                  {duration ? (
                    <span className="shrink-0 font-mono text-[11.5px] text-tertiary tabular-nums">
                      {duration}
                    </span>
                  ) : null}
                </>
              )
              return (
                <li
                  key={entryKey}
                  data-pact-fanout-row={run?.id ?? entryKey}
                  data-pact-fanout-role={slug}
                  className={`flex items-center gap-2.5 px-3.5 py-2 transition-colors ${
                    selected
                      ? 'bg-accent-soft/45'
                      : skipped
                        ? 'opacity-70'
                        : run
                          ? 'hover:bg-surface-muted/50'
                          : ''
                  }`}
                >
                  {run ? (
                    <button
                      type="button"
                      onClick={() => onSelectSpecialist?.(run.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      {rowContent}
                    </button>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      {rowContent}
                    </div>
                  )}
                  {badge.actionable && run && onFocusPendingForRun ? (
                    <button
                      type="button"
                      data-pact-fanout-pending-jump={run.id}
                      onClick={() => onFocusPendingForRun(run.id)}
                      className={`pact-pressable inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-pill px-2 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus ${badge.className}`}
                    >
                      <span>{badge.label}</span>
                    </button>
                  ) : (
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-pill px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
                    >
                      {badge.icon === 'check' ? (
                        <Check aria-hidden="true" className="size-3 shrink-0" strokeWidth={2.2} />
                      ) : badge.icon === 'warn' ? (
                        <AlertTriangle
                          aria-hidden="true"
                          className="size-3 shrink-0"
                          strokeWidth={2}
                        />
                      ) : null}
                      <span>{badge.label}</span>
                    </span>
                  )}
                  {stoppable && run && onStopSpecialist ? (
                    <button
                      type="button"
                      data-pact-fanout-stop={run.id}
                      disabled={disabled || stoppingThis}
                      aria-label={t('conversation.fanout.stop_specialist_aria', { slug })}
                      title={t('conversation.fanout.stop_specialist_title', { slug })}
                      onClick={() => handleStopSpecialist(run.id)}
                      className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control border border-border bg-surface text-secondary transition-colors hover:border-danger/50 hover:bg-status-danger-muted hover:text-status-danger-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    >
                      <Square aria-hidden="true" className="size-2.5 fill-current" />
                    </button>
                  ) : skippableDelegationId && onSkipQueuedDelegation ? (
                    <button
                      type="button"
                      data-pact-fanout-skip={skippableDelegationId}
                      disabled={disabled || skippingThis}
                      aria-label={t('conversation.fanout.skip_queued_aria', { slug })}
                      title={t('conversation.fanout.skip_queued_title', { slug })}
                      onClick={() => handleSkipQueued(skippableDelegationId)}
                      className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control border border-border bg-surface text-secondary transition-colors hover:border-border-strong hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    >
                      <X aria-hidden="true" className="size-3" strokeWidth={2} />
                    </button>
                  ) : null}
                </li>
              )
            })}
          </ul>

          <ReadOnlyRepoChangedStrip paths={dirtyPaths} totalCount={dirtyTotalCount} />

          {silentClarifications.length > 0 ? (
            <div className="border-t border-border/75 bg-surface-muted/35 px-3.5 py-2">
              <button
                type="button"
                aria-expanded={qaExpanded}
                aria-controls={qaId}
                data-pact-fanout-silent-qa-toggle
                onClick={() => setQaExpanded((current) => !current)}
                className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] font-medium text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
              >
                <MessageSquare aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
                <span>
                  {t('conversation.fanout.silent_qa_title', { count: silentClarifications.length })}
                </span>
                {qaExpanded ? (
                  <ChevronDown aria-hidden="true" className="size-3" strokeWidth={1.75} />
                ) : (
                  <ChevronRight aria-hidden="true" className="size-3" strokeWidth={1.75} />
                )}
              </button>
              {qaExpanded ? (
                <ul id={qaId} className="mt-2 space-y-2 text-caption">
                  {silentClarifications.map(({ entry, clarification }, qaIndex) => (
                    <li
                      key={`${resolveEntryKey(entry, qaIndex)}:qa`}
                      className="rounded-control border border-border/70 bg-surface px-2.5 py-2"
                    >
                      <div className="text-[11.5px] text-secondary">
                        <strong className="font-medium text-primary">
                          {resolveRoleLabel(entry)}
                        </strong>
                        {': '}
                        {clarification.question}
                      </div>
                      <div className="mt-1 text-[11.5px] text-tertiary">
                        {clarification.answer ? (
                          <>
                            <span className="font-medium text-secondary">
                              {t('conversation.fanout.silent_qa_lead')}
                            </span>
                            {': '}
                            {clarification.answer}
                          </>
                        ) : (
                          t('conversation.fanout.silent_qa_pending')
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {retryableDelegation && onRetryResume ? (
        <DelegationResumeRecoveryBar
          delegation={retryableDelegation}
          disabled={disabled}
          onRetryResume={onRetryResume}
        />
      ) : null}
    </section>
  )
}
