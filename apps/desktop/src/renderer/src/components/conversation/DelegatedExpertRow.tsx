import { ChevronRight, LoaderCircle, Square } from 'lucide-react'

import type { AgentRun, RoleDelegationSummary, RuntimeAgentId } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { BUILTIN_ADVISOR_SLUG } from '@pact/contracts'

import type { SpecialistOutcomePresentation } from './delegation-outcome-presentation'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  agentName,
  formatElapsedDuration,
  formatLeadCancelLabel,
  hasVisibleChanges,
  localizeBuiltinAdvisorName,
  speakerCrestClasses,
} from './conversation-view-helpers'
import { formatCompactDuration } from './SessionUsageControl'

export function SpeakerCrest({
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

export function formatDelegatedRoleCrestLabel(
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

export function extractExpertRowSummary(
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

export function formatLeadCancelledLabel(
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

export function formatExpertRowMeta(
  input: {
    run?: AgentRun | undefined
    capability?: 'read_only' | 'write' | undefined
    active: boolean
    resumed?: boolean | undefined
    liveStep?: string | undefined
  },
  t: I18nRuntime['t'],
): {
  readonly accent?: string | undefined
  readonly text: string
  readonly liveStep?: string | undefined
} {
  if (input.active) {
    const normalizedLiveStep = input.liveStep?.replace(/\s+/gu, ' ').trim() || undefined
    return {
      ...(input.resumed ? { accent: t('conversation.expert.continued') } : {}),
      text: normalizedLiveStep ? '' : t('conversation.expert.working'),
      ...(normalizedLiveStep ? { liveStep: normalizedLiveStep } : {}),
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

export function DelegatedExpertRow({
  runId,
  crestLabel,
  stopSlug,
  agentId,
  summary,
  meta,
  metaAccent,
  liveStep,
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
  liveStep?: string | undefined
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
  const normalizedSummary = summary.replace(/\s+/gu, ' ').trim()
  const showLiveStep = Boolean(active && liveStep && liveStep !== normalizedSummary)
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
      className={`group/expert flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-xl border px-3 py-2 transition-colors ${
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
        className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 overflow-hidden text-left focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default"
      >
        <span className="flex w-full min-w-0 items-center justify-between gap-3">
          <span className="flex min-w-0 flex-1 items-center gap-2 text-caption">
            <SpeakerCrest agentId={agentId} label={crestLabel} compact />
            <span className="min-w-0 flex-1 truncate text-secondary">{summary}</span>
          </span>
          <span className="inline-flex max-w-[45%] shrink-0 items-center gap-1.5 overflow-hidden text-caption tabular-nums text-tertiary">
            {active ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-3 shrink-0 animate-spin motion-reduce:animate-none"
                strokeWidth={2}
              />
            ) : abnormal && outcome ? (
              <span
                data-pact-expert-row-badge={outcome.state}
                className={`inline-flex shrink-0 items-center rounded-control px-1.5 py-0.5 text-[11px] font-medium leading-none ${badgeToneClass}`}
              >
                {outcome.badgeLabel}
              </span>
            ) : null}
            {metaAccent || meta ? (
              <span className="truncate">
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
        {showLiveStep ? (
          <span
            data-pact-expert-row-live-step
            title={liveStep}
            className="block w-full truncate font-mono text-[11.5px] text-tertiary"
          >
            {liveStep}
          </span>
        ) : abnormal && outcome?.reasonText ? (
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
