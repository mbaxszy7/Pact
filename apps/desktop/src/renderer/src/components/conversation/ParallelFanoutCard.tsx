import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  RotateCcw,
  Square,
} from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import {
  decodeDelegationResumeFailure,
  stripSpecialistOutcomeTag,
  type AgentRun,
  type ConversationMessage,
  type DelegationOutcomeKind,
  type DelegationResumeFailureCode,
  type RoleDelegationSummary,
  type RuntimeAgentId,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { agentName, speakerCrestClasses } from './conversation-view-helpers'
import { formatCompactDuration } from './SessionUsageControl'

export interface ParallelFanoutEntry {
  readonly run: AgentRun
  readonly message?: ConversationMessage | undefined
  readonly delegation?: RoleDelegationSummary | undefined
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
  if (outcomeKind === 'verified') {
    return {
      label: t('conversation.fanout.status.verified'),
      className: 'bg-status-ready-muted text-status-ready-foreground',
      icon: 'check',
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
  return ACTIVE_RUN_STATUSES.has(entry.run.status)
}

function isEntryActive(entry: ParallelFanoutEntry): boolean {
  if (ACTIVE_RUN_STATUSES.has(entry.run.status)) return true
  if (entry.delegation?.clarification?.status === 'pending_lead') return true
  return entry.delegation?.status === 'approved' || entry.delegation?.status === 'queued_on_turn'
}

function resolveRoleSlug(entry: ParallelFanoutEntry): string {
  return entry.run.roleSlug ?? entry.delegation?.targetRoleSlug ?? entry.run.agentId
}

function resolveRoleLabel(entry: ParallelFanoutEntry): string {
  const slug = entry.run.roleSlug ?? entry.delegation?.targetRoleSlug
  if (slug) return `@${slug}`
  return entry.run.roleDisplayName ?? agentName(entry.run.agentId)
}

function resolveEntryGoal(entry: ParallelFanoutEntry, t: ReturnType<typeof useI18n>['t']): string {
  const goal = entry.delegation?.goal?.trim()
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
  if (isEntryActive(entry)) {
    const step = liveStep?.trim() || entry.run.steerSummary?.workLogSummary?.latestTitle?.trim()
    if (step) return step.length > 110 ? `${step.slice(0, 109)}…` : step
    return t('conversation.fanout.default_running_summary')
  }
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
  if (entry.run.status === 'completed') return t('conversation.fanout.default_done_summary')
  if (entry.run.status === 'interrupted' && entry.run.failureKind === 'user_stopped') {
    return t('conversation.fanout.default_stopped_summary')
  }
  return entry.run.failureMessage?.trim() || t('conversation.fanout.default_failed_summary')
}

function resolveDurationLabel(entry: ParallelFanoutEntry, nowMs: number): string {
  const recordedDuration = entry.run.usage?.durationMs
  if (typeof recordedDuration === 'number' && recordedDuration > 0) {
    return formatCompactDuration(recordedDuration) ?? ''
  }
  const createdMs = Date.parse(entry.run.createdAt)
  if (!Number.isFinite(createdMs)) return ''
  const endMs = isEntryActive(entry) ? nowMs : Date.parse(entry.run.updatedAt)
  const delta = Math.max(0, (Number.isFinite(endMs) ? endMs : nowMs) - createdMs)
  return formatCompactDuration(delta) ?? ''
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
  if (entry.delegation?.clarification?.status === 'pending_user') {
    return {
      label: t('conversation.fanout.status.needs_decision'),
      className:
        'border border-status-warning/40 bg-status-warning-muted text-status-warning-foreground',
      actionable: 'decision',
    }
  }
  if (isEntryActive(entry)) {
    return {
      label: t('conversation.fanout.status.running'),
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (entry.run.status === 'completed') {
    return outcomeBadgeMeta(entry.delegation?.outcomeKind, t)
  }
  if (entry.run.status === 'interrupted' && entry.run.failureKind === 'user_stopped') {
    return {
      label: t('conversation.fanout.status.stopped'),
      className: 'bg-surface-muted text-secondary',
    }
  }
  return {
    label: t('conversation.fanout.status.failed'),
    className: 'bg-status-danger-muted text-status-danger-foreground',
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
  onFocusPendingForRun,
  onRetryResume,
}: ParallelFanoutCardProps): React.JSX.Element {
  const { t } = useI18n()
  const detailsId = useId()
  const qaId = useId()

  const totalCount = entries.length
  const runningCount = entries.filter(isEntryActive).length
  const settledCount = totalCount - runningCount
  const allSettled = runningCount === 0
  const hasPendingAttention = entries.some(
    (entry) =>
      pendingApprovalRunIds?.has(entry.run.id) ||
      entry.delegation?.clarification?.status === 'pending_user',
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
    userExpandedOverride ?? (!allSettled || hasPendingAttention || Boolean(retryableDelegation))
  const [qaExpanded, setQaExpanded] = useState(false)
  const [stoppingRunIds, setStoppingRunIds] = useState<ReadonlySet<string>>(new Set())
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

  return (
    <section
      aria-label={t('conversation.fanout.card_aria')}
      data-pact-fanout-card={batchId}
      data-pact-fanout-state={allSettled ? 'settled' : 'running'}
      className="overflow-hidden rounded-panel border border-border bg-surface-raised/85 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={toggleExpanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-caption font-medium text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {allSettled ? (
            <Check
              aria-hidden="true"
              className="size-3.5 shrink-0 text-status-ready-foreground"
              strokeWidth={2.2}
            />
          ) : (
            <span
              aria-hidden="true"
              className="size-2 shrink-0 animate-pulse rounded-full bg-focus"
            />
          )}
          <span className="truncate">
            {allSettled
              ? t('conversation.fanout.done_title', { total: totalCount })
              : t('conversation.fanout.running_title', { done: settledCount, total: totalCount })}
          </span>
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
          <ul className="divide-y divide-border/60">
            {entries.map((entry) => {
              const stoppable = isEntryStoppable(entry)
              const slug = resolveRoleSlug(entry)
              const label = resolveRoleLabel(entry)
              const hasPendingApproval = Boolean(pendingApprovalRunIds?.has(entry.run.id))
              const goalLine = resolveEntryGoal(entry, t)
              const detailLine = resolveEntryDetailLine(
                entry,
                liveStepByRunId?.get(entry.run.id),
                t,
              )
              const showSecondLine = detailLine !== goalLine
              const duration = resolveDurationLabel(entry, nowMs)
              const badge = statusBadgeMeta(entry, hasPendingApproval, t)
              const selected = selectedRunId === entry.run.id
              const stoppingThis = stoppingRunIds.has(entry.run.id)
              const agentId: RuntimeAgentId = entry.run.agentId
              return (
                <li
                  key={entry.run.id}
                  data-pact-fanout-row={entry.run.id}
                  data-pact-fanout-role={slug}
                  className={`flex items-center gap-2.5 px-3.5 py-2 transition-colors ${
                    selected ? 'bg-accent-soft/45' : 'hover:bg-surface-muted/50'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSpecialist?.(entry.run.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <span
                      className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${speakerCrestClasses(agentId)}`}
                    >
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                      <span>{label}</span>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-caption text-primary">{goalLine}</span>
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
                  </button>
                  {badge.actionable && onFocusPendingForRun ? (
                    <button
                      type="button"
                      data-pact-fanout-pending-jump={entry.run.id}
                      onClick={() => onFocusPendingForRun(entry.run.id)}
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
                  {stoppable && onStopSpecialist ? (
                    <button
                      type="button"
                      data-pact-fanout-stop={entry.run.id}
                      disabled={disabled || stoppingThis}
                      aria-label={t('conversation.fanout.stop_specialist_aria', { slug })}
                      title={t('conversation.fanout.stop_specialist_title', { slug })}
                      onClick={() => handleStopSpecialist(entry.run.id)}
                      className="pact-pressable grid size-6 shrink-0 cursor-pointer place-items-center rounded-control border border-border bg-surface text-secondary transition-colors hover:border-danger/50 hover:bg-status-danger-muted hover:text-status-danger-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
                    >
                      <Square aria-hidden="true" className="size-2.5 fill-current" />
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
                  {silentClarifications.map(({ entry, clarification }) => (
                    <li
                      key={`${entry.run.id}:qa`}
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
