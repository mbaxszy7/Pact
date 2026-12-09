import { Check, ChevronDown, ChevronRight, MessageSquare, Square } from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import type {
  AgentRun,
  ConversationMessage,
  RoleDelegationSummary,
  RuntimeAgentId,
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
  readonly disabled?: boolean | undefined
  readonly onSelectSpecialist?: ((runId: string) => void) | undefined
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
}

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])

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

function resolveEntrySummary(
  entry: ParallelFanoutEntry,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const content = entry.message?.content?.trim()
  if (content) {
    const firstLine = content
      .split(/\r?\n/u)
      .map((line) => line.replace(/^[#>*`\-\s]+/u, '').trim())
      .find((line) => line.length > 0)
    if (firstLine) {
      return firstLine.length > 110 ? `${firstLine.slice(0, 109)}…` : firstLine
    }
  }
  if (entry.delegation?.goal?.trim()) {
    const goal = entry.delegation.goal.trim()
    return goal.length > 110 ? `${goal.slice(0, 109)}…` : goal
  }
  if (isEntryActive(entry)) return t('conversation.fanout.default_running_summary')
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
  t: ReturnType<typeof useI18n>['t'],
): { label: string; className: string } {
  if (entry.delegation?.clarification?.status === 'pending_user') {
    return {
      label: t('conversation.fanout.status.needs_decision'),
      className: 'bg-status-warning-muted text-status-warning-foreground',
    }
  }
  if (isEntryActive(entry)) {
    return {
      label: t('conversation.fanout.status.running'),
      className: 'bg-status-info-muted text-status-info-foreground',
    }
  }
  if (entry.run.status === 'completed') {
    return {
      label: t('conversation.fanout.status.done'),
      className: 'bg-status-ready-muted text-status-ready-foreground',
    }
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
  disabled = false,
  onSelectSpecialist,
  onStopSpecialist,
}: ParallelFanoutCardProps): React.JSX.Element {
  const { t } = useI18n()
  const detailsId = useId()
  const qaId = useId()

  const totalCount = entries.length
  const runningCount = entries.filter(isEntryActive).length
  const settledCount = totalCount - runningCount
  const allSettled = runningCount === 0
  const hasPendingUser = entries.some(
    (entry) => entry.delegation?.clarification?.status === 'pending_user',
  )

  const [userExpandedOverride, setUserExpandedOverride] = useState<boolean | undefined>(undefined)
  const expanded = userExpandedOverride ?? (!allSettled || hasPendingUser)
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
      className="my-2 overflow-hidden rounded-panel border border-border bg-surface-raised/85 shadow-xs"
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
              const summary = resolveEntrySummary(entry, t)
              const duration = resolveDurationLabel(entry, nowMs)
              const badge = statusBadgeMeta(entry, t)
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
                    <span className="min-w-0 flex-1 truncate text-caption text-secondary">
                      {summary}
                    </span>
                    {duration ? (
                      <span className="shrink-0 font-mono text-[11.5px] text-tertiary tabular-nums">
                        {duration}
                      </span>
                    ) : null}
                    <span
                      className={`inline-flex shrink-0 items-center rounded-pill px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </button>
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
    </section>
  )
}
