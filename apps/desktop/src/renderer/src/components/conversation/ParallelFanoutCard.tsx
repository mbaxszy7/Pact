import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleMinus,
  MessageSquare,
  RotateCcw,
  Square,
  X,
  XCircle,
} from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import {
  decodeDelegationResumeFailure,
  fanoutTerminationReason,
  projectAssistantDisplayText,
  USER_SKIPPED_QUEUED_REASON,
  type AgentRun,
  type ConversationMessage,
  type DelegationOutcomeKind,
  type DelegationResumeFailureCode,
  type FanoutMemberProjection,
  type IncrementalTriage,
  type RoleDelegationSummary,
  type RuntimeAgentId,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  agentName,
  formatLeadCancelLabel,
  speakerCrestClasses,
  speakerForegroundClass,
} from './conversation-view-helpers'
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
  readonly incrementalTriage?: IncrementalTriage | undefined
  readonly selectedRunId?: string | undefined
  readonly pendingApprovalRunIds?: ReadonlySet<string> | undefined
  readonly liveStepByRunId?: ReadonlyMap<string, string> | undefined
  readonly disabled?: boolean | undefined
  readonly onSelectSpecialist?: ((runId: string) => void) | undefined
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
  readonly onSkipQueuedDelegation?: ((delegationId: string) => Promise<boolean> | void) | undefined
  readonly onCancelWaitingWrite?: ((delegationId: string) => Promise<boolean> | void) | undefined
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
    className: 'text-status-ready-foreground',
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
      className="flex flex-wrap items-center gap-1.5 border-t border-status-warning/30 bg-status-warning-muted/55 px-3.5 py-2 text-caption text-status-warning-foreground"
    >
      <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.85} />
      <span>{t('conversation.fanout.dirty_notice')}</span>
      {paths.map((filePath) => (
        <code
          key={filePath}
          className="max-w-[28ch] truncate rounded bg-code-surface px-1.5 py-0.5 font-mono text-caption text-primary"
          title={filePath}
        >
          {filePath}
        </code>
      ))}
      {extraCount > 0 ? (
        <span className="text-caption font-medium">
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
    effectiveCode === 'loop_breaker_paused' || delegation.declineCode === 'loop_breaker_paused'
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
          <p className="mt-0.5 break-words text-caption leading-snug text-secondary">{reason}</p>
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
  const status = authoritativeMemberStatus(entry)
  if (
    status === 'cancelled' ||
    status === 'failed' ||
    status === 'declined' ||
    status === 'completed'
  )
    return undefined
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

function isEntryWaitingToEdit(entry: ParallelFanoutEntry): boolean {
  return Boolean(
    isEntryQueued(entry) &&
    (entry.delegation?.waitingForWriteLease || entry.member?.waitingForWriteLease),
  )
}

function isEntryAwaitingApproval(entry: ParallelFanoutEntry): boolean {
  if (isEntryRunning(entry)) return false
  const status = authoritativeMemberStatus(entry)
  return status === 'awaiting_approval'
}

function isEntrySkipped(entry: ParallelFanoutEntry): boolean {
  if (authoritativeMemberStatus(entry) !== 'declined') return false
  if (entry.member?.skipped) return true
  return (
    entry.delegation?.status === 'declined' &&
    entry.delegation.declineCode === USER_SKIPPED_QUEUED_REASON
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
  if (resolveClarificationStatus(entry) === 'pending_user') {
    const q = entry.delegation?.clarification?.question.trim()
    if (!q) return t('conversation.fanout.status.needs_decision')
    return q.length > 110 ? `${q.slice(0, 109)}…` : q
  }
  if (resolveClarificationStatus(entry) === 'pending_lead')
    return t('conversation.fanout.silent_qa_pending')
  if (isEntrySkipped(entry)) {
    return t('conversation.fanout.default_skipped_summary')
  }
  if (isEntryWaitingToEdit(entry)) {
    return t('conversation.fanout.waiting_to_edit_detail')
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
    const rawContent = entry.message?.content
    const content = rawContent
      ? projectAssistantDisplayText(rawContent, {
          phase:
            entry.message?.state === 'streaming'
              ? 'streaming'
              : entry.message?.state === 'incomplete'
                ? 'incomplete'
                : 'complete',
        }).trim()
      : ''
    if (content) {
      const firstLine = content
        .split(/\r?\n/u)
        .map((line) => line.replace(/^[#>*`\-\s]+/u, '').trim())
        .find((line) => line.length > 0)
      if (firstLine) {
        return firstLine.length > 110 ? `${firstLine.slice(0, 109)}…` : firstLine
      }
    }
    if (settledOutcome === 'partial') return t('conversation.fanout.status.partial')
    if (settledOutcome === 'blocked') return t('conversation.fanout.status.blocked')
    return t('conversation.fanout.default_done_summary')
  }
  switch (terminationReason(entry)) {
    case 'user_stopped_role':
      return t('conversation.fanout.role_stopped')
    case 'user_stopped_specialist':
      return t('conversation.fanout.default_stopped_summary')
    case 'user_stopped_session':
      return t('conversation.fanout.session_stopped')
    case 'role_definition_changed':
      return t('conversation.fanout.role_changed')
    case 'role_retired':
      return t('conversation.fanout.role_retired')
    case 'turn_superseded':
      return t('conversation.fanout.turn_superseded')
    case 'authorization_revoked':
      return t('conversation.fanout.authorization_revoked')
    case 'user_declined':
      return t('conversation.fanout.declined')
    case 'triage_redundant':
      return t('conversation.fanout.triage_redundant')
    case 'lead_cancelled':
      return formatLeadCancelLabel(entry.delegation?.cancelReason ?? entry.member?.cancelReason, t)
  }
  if (settledOutcome === 'stopped') return t('conversation.fanout.status.stopped')
  if (settledOutcome === 'cancelled') return t('conversation.fanout.cancelled')
  if (settledOutcome === 'declined') return t('conversation.fanout.status.declined')
  if (
    entry.run?.failureKind === 'context_resume_failed' &&
    (entry.run.resumeFromDelegationId ||
      entry.delegation?.resumeFromDelegationId ||
      entry.run.resumeFromRunId)
  ) {
    return t('conversation.delegation.resume_thread_unavailable')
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

function terminationReason(entry: ParallelFanoutEntry) {
  const reason =
    fanoutTerminationReason(entry.delegation?.declineCode) ?? entry.member?.terminationReason
  if (!reason && (entry.delegation?.cancelledBy === 'lead' || entry.member?.cancelledBy === 'lead'))
    return 'lead_cancelled'
  if (!reason && entry.run?.status === 'interrupted' && entry.run.failureKind === 'lead_cancelled')
    return 'lead_cancelled'
  if (!reason && entry.run?.status === 'interrupted' && entry.run.failureKind === 'user_stopped')
    return 'user_stopped'
  return reason
}

type SettledEntryOutcome =
  | 'done'
  | 'partial'
  | 'blocked'
  | 'stopped'
  | 'skipped'
  | 'failed'
  | 'cancelled'
  | 'declined'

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
    if (memberStatus === 'declined') return 'declined'
    if (memberStatus === 'cancelled') {
      const reason = terminationReason(entry)
      return reason === 'user_stopped' ||
        reason === 'user_stopped_session' ||
        reason === 'user_stopped_role' ||
        reason === 'user_stopped_specialist'
        ? 'stopped'
        : 'cancelled'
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

function resolveEntryAgentId(entry: ParallelFanoutEntry): RuntimeAgentId {
  return entry.run?.agentId ?? entry.member?.agentId ?? entry.delegation?.targetAgentId ?? 'claude'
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
  readonly leadIndicator:
    | 'running'
    | 'waiting'
    | 'waiting_lead'
    | 'queued'
    | 'done'
    | 'warn'
    | 'cancelled'
    | 'failed'
} {
  if (hasPendingApproval) {
    return {
      label: t('conversation.fanout.status.needs_approval'),
      className:
        'rounded-control border border-status-warning/40 bg-status-warning-muted px-2 py-0.5 text-status-warning-foreground',
      actionable: 'approval',
      leadIndicator: 'waiting',
    }
  }
  if (resolveClarificationStatus(entry) === 'pending_user') {
    return {
      label: t('conversation.fanout.status.needs_decision'),
      className:
        'rounded-control border border-status-warning/40 bg-status-warning-muted px-2 py-0.5 text-status-warning-foreground',
      actionable: 'decision',
      leadIndicator: 'waiting',
    }
  }
  if (resolveClarificationStatus(entry) === 'pending_lead') {
    return {
      label: t('conversation.fanout.status.waiting_lead'),
      className: 'text-secondary',
      leadIndicator: 'waiting_lead',
    }
  }
  if (isEntryAwaitingApproval(entry)) {
    return {
      label: t('conversation.fanout.status.needs_approval'),
      className:
        'rounded-control border border-status-warning/40 bg-status-warning-muted px-2 py-0.5 text-status-warning-foreground',
      leadIndicator: 'waiting',
    }
  }
  if (isEntryRunning(entry)) {
    return {
      label: t('conversation.fanout.status.running'),
      className: 'text-status-info-foreground',
      leadIndicator: 'running',
    }
  }
  if (isEntryWaitingToEdit(entry)) {
    return {
      label: t('conversation.fanout.status.waiting_to_edit'),
      className: 'text-status-info-foreground',
      leadIndicator: 'queued',
    }
  }
  if (isEntryQueued(entry)) {
    return {
      label: t('conversation.fanout.status.queued'),
      className: 'text-tertiary',
      leadIndicator: 'queued',
    }
  }
  switch (classifySettledEntry(entry)) {
    case 'skipped':
      return {
        label: t('conversation.fanout.status.skipped'),
        className: 'text-tertiary',
        leadIndicator: 'cancelled',
      }
    case 'done':
    case 'partial':
    case 'blocked': {
      const outcomeKind = entry.delegation?.outcomeKind ?? entry.member?.outcomeKind
      const meta = outcomeBadgeMeta(outcomeKind, t)
      return {
        ...meta,
        className:
          outcomeKind === 'blocked' || outcomeKind === 'partial'
            ? 'rounded-control bg-status-warning-muted px-1.5 py-0.5 text-status-warning-foreground'
            : 'text-status-ready-foreground',
        leadIndicator: outcomeKind === 'blocked' || outcomeKind === 'partial' ? 'warn' : 'done',
      }
    }
    case 'cancelled':
    case 'declined':
      return {
        label:
          authoritativeMemberStatus(entry) === 'declined'
            ? t('conversation.fanout.status.declined')
            : t('conversation.fanout.status.cancelled'),
        className: 'text-tertiary',
        leadIndicator: 'cancelled',
      }
    case 'stopped':
      return {
        label: t('conversation.fanout.status.stopped'),
        className: 'text-tertiary',
        leadIndicator: 'cancelled',
      }
    default:
      return {
        label: t('conversation.fanout.status.failed'),
        className: 'text-status-danger-foreground',
        leadIndicator: 'failed',
      }
  }
}

function renderEntryLeadIndicator(
  indicator: ReturnType<typeof statusBadgeMeta>['leadIndicator'],
): React.JSX.Element {
  switch (indicator) {
    case 'running':
      return (
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
          <span className="size-2 animate-pulse rounded-full bg-focus" />
        </span>
      )
    case 'waiting':
      return (
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
          <span className="size-2 rounded-full bg-status-warning" />
        </span>
      )
    case 'waiting_lead':
      return (
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
          <span className="size-2 animate-pulse rounded-full bg-secondary" />
        </span>
      )
    case 'queued':
      return (
        <span className="grid size-4 shrink-0 place-items-center" aria-hidden="true">
          <span className="size-2 rounded-full border-[1.5px] border-tertiary" />
        </span>
      )
    case 'done':
      return (
        <Check
          aria-hidden="true"
          className="size-3.5 shrink-0 text-status-ready-foreground"
          strokeWidth={2.2}
        />
      )
    case 'warn':
      return (
        <AlertTriangle
          aria-hidden="true"
          className="size-3.5 shrink-0 text-status-warning-foreground"
          strokeWidth={2}
        />
      )
    case 'cancelled':
      return (
        <CircleMinus
          aria-hidden="true"
          className="size-3.5 shrink-0 text-tertiary"
          strokeWidth={1.8}
        />
      )
    default:
      return (
        <XCircle
          aria-hidden="true"
          className="size-3.5 shrink-0 text-status-danger-foreground"
          strokeWidth={2}
        />
      )
  }
}

export function ParallelFanoutCard({
  batchId,
  entries,
  incrementalTriage,
  selectedRunId,
  pendingApprovalRunIds,
  liveStepByRunId,
  disabled = false,
  onSelectSpecialist,
  onStopSpecialist,
  onSkipQueuedDelegation,
  onCancelWaitingWrite,
  onFocusPendingForRun,
  onRetryResume,
}: ParallelFanoutCardProps): React.JSX.Element {
  const { t } = useI18n()
  const detailsId = useId()
  const qaId = useId()

  const totalCount = entries.length
  const counts = {
    running: 0,
    queued: 0,
    waiting: 0,
    done: 0,
    partial: 0,
    blocked: 0,
    failed: 0,
    stopped: 0,
    skipped: 0,
    cancelled: 0,
    declined: 0,
  }
  for (const entry of entries) {
    if (!isEntryActive(entry)) counts[classifySettledEntry(entry)] += 1
    else if (isEntryQueued(entry)) counts.queued += 1
    else if (
      isEntryAwaitingApproval(entry) ||
      resolveClarificationStatus(entry) === 'pending_user' ||
      resolveClarificationStatus(entry) === 'pending_lead' ||
      (entry.run && pendingApprovalRunIds?.has(entry.run.id))
    )
      counts.waiting += 1
    else counts.running += 1
  }
  const allSettled = counts.running + counts.queued + counts.waiting === 0
  const hasAttentionOutcome = allSettled && counts.failed + counts.blocked + counts.partial > 0
  const settledOutcome = !allSettled
    ? 'running'
    : totalCount > 0 && counts.failed === totalCount
      ? 'all_failed'
      : hasAttentionOutcome
        ? 'mixed_attention'
        : totalCount > 0 && counts.stopped === totalCount
          ? 'all_stopped'
          : counts.stopped + counts.skipped + counts.cancelled + counts.declined > 0
            ? 'mixed_stopped'
            : 'all_done'
  const progress = [
    counts.running && t('conversation.fanout.summary_running', { count: counts.running }),
    counts.waiting && t('conversation.fanout.summary_waiting', { count: counts.waiting }),
    counts.queued && t('conversation.fanout.summary_queued', { count: counts.queued }),
    counts.done && t('conversation.fanout.summary_done', { count: counts.done }),
  ].filter(Boolean)
  const outcomes = [
    counts.partial && t('conversation.fanout.summary_partial', { count: counts.partial }),
    counts.blocked && t('conversation.fanout.summary_blocked', { count: counts.blocked }),
    counts.failed && t('conversation.fanout.summary_failed', { count: counts.failed }),
    counts.stopped && t('conversation.fanout.summary_stopped', { count: counts.stopped }),
    counts.skipped && t('conversation.fanout.summary_skipped', { count: counts.skipped }),
    counts.cancelled && t('conversation.fanout.summary_cancelled', { count: counts.cancelled }),
    counts.declined && t('conversation.fanout.summary_declined', { count: counts.declined }),
  ].filter(Boolean)
  const details = [...progress, ...outcomes].join(' · ')
  const collapsedOutcomeParts =
    outcomes.length < 2
      ? outcomes
      : [
          t('conversation.fanout.summary_other', {
            count: totalCount - counts.running - counts.queued - counts.waiting - counts.done,
          }),
        ]
  const headerSummary =
    allSettled && settledOutcome === 'all_done'
      ? t('conversation.fanout.status.done')
      : [...progress, ...collapsedOutcomeParts].join(' · ')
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

  const runPendingDelegationAction = (
    delegationId: string,
    action: ((id: string) => Promise<boolean> | void) | undefined,
  ): void => {
    if (!action || disabled || skippingDelegationIds.has(delegationId)) return
    setSkippingDelegationIds((prev) => new Set(prev).add(delegationId))
    void Promise.resolve(action(delegationId)).finally(() => {
      setSkippingDelegationIds((prev) => {
        if (!prev.has(delegationId)) return prev
        const next = new Set(prev)
        next.delete(delegationId)
        return next
      })
    })
  }

  const handleSkipQueued = (delegationId: string): void => {
    runPendingDelegationAction(delegationId, onSkipQueuedDelegation)
  }

  const handleCancelWaiting = (delegationId: string): void => {
    runPendingDelegationAction(delegationId, onCancelWaitingWrite)
  }

  const firstEntry = entries[0]
  const firstRoleKey = firstEntry
    ? `${resolveEntryAgentId(firstEntry)}:${resolveRoleLabel(firstEntry)}`
    : undefined
  const isSingleRoleBatch =
    entries.length > 0 &&
    entries.every((e) => `${resolveEntryAgentId(e)}:${resolveRoleLabel(e)}` === firstRoleKey)
  const sharedRoleAgent = firstEntry ? resolveEntryAgentId(firstEntry) : 'codex'
  const sharedRoleLabel = firstEntry ? resolveRoleLabel(firstEntry) : '@advisor'
  const attentionSegmentCount = counts.failed + counts.blocked + counts.partial

  return (
    <section
      aria-label={t('conversation.fanout.card_aria')}
      data-pact-fanout-card={batchId}
      data-pact-fanout-state={allSettled ? 'settled' : 'running'}
      data-pact-fanout-outcome={settledOutcome}
      className={`overflow-hidden rounded-panel border ${cardBorderClass} bg-surface-raised shadow-xs`}
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden text-left text-caption font-medium text-primary focus-visible:outline-2 focus-visible:outline-focus"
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
          <span className="shrink-0 font-semibold tracking-tight text-primary">
            {t('conversation.fanout.heading')}
          </span>
          {totalCount > 0 ? (
            <span className="shrink-0 rounded-md bg-surface-muted px-1.5 py-0.5 font-mono text-caption font-normal text-secondary tabular-nums">
              {counts.done}/{totalCount}
            </span>
          ) : null}
          {isSingleRoleBatch ? (
            <span
              title={sharedRoleLabel}
              className={`inline-flex h-5 max-w-[11rem] min-w-[4.5rem] flex-[0_3_auto] items-center gap-1.5 overflow-hidden rounded-pill px-2 text-caption font-medium ${speakerCrestClasses(sharedRoleAgent)}`}
            >
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
              <span className="truncate">{sharedRoleLabel}</span>
            </span>
          ) : null}
          {headerSummary ? (
            <span title={details} className="min-w-0 shrink truncate font-normal text-secondary">
              · {headerSummary}
              {!expanded && !isSingleRoleBatch ? (
                <span className="text-tertiary"> · {entries.map(resolveRoleLabel).join(' ')}</span>
              ) : null}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggleExpanded}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-control px-2 py-1 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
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

      {totalCount > 0 && (!allSettled || expanded) ? (
        <div aria-hidden="true" className="flex h-[2px] w-full bg-surface-muted">
          {counts.done > 0 ? (
            <div
              className="bg-status-ready transition-[width] duration-200"
              style={{ width: `${(counts.done / totalCount) * 100}%` }}
            />
          ) : null}
          {counts.running > 0 ? (
            <div
              className="bg-focus transition-[width] duration-200"
              style={{ width: `${(counts.running / totalCount) * 100}%` }}
            />
          ) : null}
          {counts.waiting > 0 ? (
            <div
              className="bg-status-warning transition-[width] duration-200"
              style={{ width: `${(counts.waiting / totalCount) * 100}%` }}
            />
          ) : null}
          {attentionSegmentCount > 0 ? (
            <div
              className="bg-status-danger/70 transition-[width] duration-200"
              style={{ width: `${(attentionSegmentCount / totalCount) * 100}%` }}
            />
          ) : null}
        </div>
      ) : null}

      {expanded ? (
        <div id={detailsId} className="border-t border-border/65">
          <ul
            className={`divide-y divide-border/55 ${
              entries.length > 6 ? 'max-h-[340px] overflow-y-auto' : ''
            }`}
          >
            {entries.map((entry, entryIndex) => {
              const entryKey = resolveEntryKey(entry, entryIndex)
              const run = entry.run
              const stoppable = isEntryStoppable(entry)
              const waitingWriteDelegationId =
                !run && isEntryWaitingToEdit(entry)
                  ? (entry.delegation?.id ?? entry.member?.delegationId)
                  : undefined
              const skippableDelegationId =
                !run && !waitingWriteDelegationId && entry.member?.canSkip
                  ? entry.member.delegationId
                  : undefined
              const skipped = isEntrySkipped(entry)
              const slug = resolveRoleSlug(entry)
              const label = resolveRoleLabel(entry)
              const hasPendingApproval = Boolean(run && pendingApprovalRunIds?.has(run.id))
              const badge = statusBadgeMeta(entry, hasPendingApproval, t)
              const goalLine = resolveEntryGoal(entry, t)
              const detailLine = resolveEntryDetailLine(
                entry,
                run ? liveStepByRunId?.get(run.id) : undefined,
                t,
              )
              const showSecondLine = Boolean(
                detailLine && detailLine !== goalLine && detailLine !== badge.label,
              )
              const duration = resolveDurationLabel(entry, nowMs)
              const selected = Boolean(run && selectedRunId === run.id)
              const stoppingThis = Boolean(run && stoppingRunIds.has(run.id))
              const skippingThis = Boolean(
                (waitingWriteDelegationId && skippingDelegationIds.has(waitingWriteDelegationId)) ||
                (skippableDelegationId && skippingDelegationIds.has(skippableDelegationId)),
              )
              const agentId: RuntimeAgentId = resolveEntryAgentId(entry)
              const isMutedOutcome =
                skipped || badge.leadIndicator === 'cancelled' || badge.leadIndicator === 'queued'
              const rowContent = (
                <>
                  {renderEntryLeadIndicator(badge.leadIndicator)}
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block truncate text-session font-medium ${
                        skipped
                          ? 'text-tertiary line-through'
                          : isMutedOutcome
                            ? 'text-secondary'
                            : 'text-primary'
                      }`}
                    >
                      {!isSingleRoleBatch ? (
                        <span
                          className={`mr-1.5 inline-flex items-center gap-1 text-caption font-medium ${speakerForegroundClass(agentId)}`}
                        >
                          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                          <span>{label}</span>
                        </span>
                      ) : null}
                      {goalLine}
                    </span>
                    {showSecondLine ? (
                      <span className="mt-0.5 block truncate text-caption text-secondary">
                        {detailLine}
                      </span>
                    ) : null}
                  </span>
                  {duration ? (
                    <span className="shrink-0 font-mono text-caption text-tertiary tabular-nums">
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
                  className={`flex items-center gap-3 px-3.5 py-2.5 transition-colors ${
                    selected
                      ? 'bg-accent-soft/45'
                      : badge.actionable
                        ? 'bg-accent-soft/20'
                        : skipped
                          ? 'opacity-75'
                          : run
                            ? 'hover:bg-row-hover'
                            : ''
                  }`}
                >
                  {run ? (
                    <button
                      type="button"
                      onClick={() => onSelectSpecialist?.(run.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      {rowContent}
                    </button>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-3 text-left">
                      {rowContent}
                    </div>
                  )}
                  {badge.actionable && run && onFocusPendingForRun ? (
                    <button
                      type="button"
                      data-pact-fanout-pending-jump={run.id}
                      onClick={() => onFocusPendingForRun(run.id)}
                      className={`pact-pressable inline-flex shrink-0 cursor-pointer items-center gap-1 text-caption font-medium transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus ${badge.className}`}
                    >
                      <span>{badge.label}</span>
                    </button>
                  ) : (
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 text-caption font-medium ${badge.className}`}
                    >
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
                  ) : waitingWriteDelegationId && onCancelWaitingWrite ? (
                    <button
                      type="button"
                      data-pact-fanout-cancel-waiting={waitingWriteDelegationId}
                      disabled={disabled || skippingThis}
                      aria-label={t('conversation.fanout.cancel_waiting_aria', { slug })}
                      title={t('conversation.fanout.cancel_waiting_title', { slug })}
                      onClick={() => handleCancelWaiting(waitingWriteDelegationId)}
                      className="pact-pressable inline-flex h-6 shrink-0 cursor-pointer items-center rounded-control border border-border bg-surface px-2 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    >
                      {t('conversation.delegation.waiting_to_edit.cancel')}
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
                className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-secondary hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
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
                      <div className="text-caption text-secondary">
                        <strong className="font-medium text-primary">
                          {resolveRoleLabel(entry)}
                        </strong>
                        {': '}
                        {clarification.question}
                      </div>
                      <div className="mt-1 text-caption text-tertiary">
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

      {incrementalTriage ? (
        <div
          data-pact-fanout-incremental={incrementalTriage.phase}
          className={`flex items-center gap-2 border-t border-border/65 px-3.5 py-2 text-caption ${
            incrementalTriage.phase === 'escalated'
              ? 'bg-status-info-muted/45 text-status-info-foreground'
              : 'bg-surface-muted/35 text-secondary'
          }`}
        >
          <span
            aria-hidden="true"
            className={`size-1.5 shrink-0 rounded-full ${
              incrementalTriage.phase === 'analyzing'
                ? 'animate-pulse bg-status-info-foreground'
                : incrementalTriage.phase === 'escalated'
                  ? 'bg-status-info-foreground'
                  : 'bg-tertiary'
            }`}
          />
          <span className="min-w-0 truncate">
            {incrementalTriage.phase === 'analyzing'
              ? t('conversation.fanout.incremental.analyzing', {
                  arrived: incrementalTriage.arrivedCount,
                  total: incrementalTriage.totalCount,
                })
              : incrementalTriage.phase === 'escalated'
                ? incrementalTriage.summary?.trim()
                  ? t('conversation.fanout.incremental.escalated_summary', {
                      arrived: incrementalTriage.arrivedCount,
                      total: incrementalTriage.totalCount,
                      summary: incrementalTriage.summary.trim(),
                    })
                  : t('conversation.fanout.incremental.escalated', {
                      arrived: incrementalTriage.arrivedCount,
                      total: incrementalTriage.totalCount,
                    })
                : incrementalTriage.summary?.trim()
                  ? t('conversation.fanout.incremental.waiting_summary', {
                      arrived: incrementalTriage.arrivedCount,
                      total: incrementalTriage.totalCount,
                      summary: incrementalTriage.summary.trim(),
                    })
                  : t('conversation.fanout.incremental.waiting', {
                      arrived: incrementalTriage.arrivedCount,
                      total: incrementalTriage.totalCount,
                    })}
          </span>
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
