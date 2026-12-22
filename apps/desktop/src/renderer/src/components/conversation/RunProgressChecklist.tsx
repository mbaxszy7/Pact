import {
  Check,
  ChevronDown,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  CircleX,
  Square,
  X,
} from 'lucide-react'
import { useId, useState } from 'react'

import {
  isLeadProgressEligible,
  type AgentRun,
  type RunProgressStep,
  type RunProgressStepStatus,
  type RuntimeAgentId,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { speakerForegroundClass, speakerLineClass } from './conversation-view-helpers'

function summarizeProgressSteps(steps: readonly RunProgressStep[]): {
  total: number
  completed: number
  skipped: number
  pending: number
  failed: number
  hasResidualActive: boolean
  activeStep: RunProgressStep | undefined
  allCompleted: boolean
} {
  let completed = 0
  let skipped = 0
  let pending = 0
  let failed = 0
  let activeStep: RunProgressStep | undefined
  for (const step of steps) {
    if (step.status === 'completed') completed += 1
    else if (step.status === 'skipped') skipped += 1
    else if (step.status === 'pending') pending += 1
    else if (step.status === 'failed') failed += 1
    else if (step.status === 'in_progress' && !activeStep) activeStep = step
  }
  const total = steps.length
  return {
    total,
    completed,
    skipped,
    pending,
    failed,
    hasResidualActive: activeStep !== undefined,
    activeStep,
    allCompleted: total > 0 && completed + skipped === total,
  }
}

function IrisDots({ animated }: { animated: boolean }): React.JSX.Element {
  return (
    <span aria-hidden="true" className="pact-iris-dots" data-animated={animated ? 'true' : 'false'}>
      <span />
      <span />
      <span />
      <span />
    </span>
  )
}

function StepStatusIcon({
  status,
  live,
  animated,
}: {
  status: RunProgressStepStatus
  live: boolean
  animated: boolean
}): React.JSX.Element {
  if (status === 'completed') {
    return (
      <CircleCheck
        aria-hidden="true"
        className="size-3.5 shrink-0 text-tertiary"
        strokeWidth={1.85}
      />
    )
  }
  if (status === 'in_progress') {
    return live ? (
      <IrisDots animated={animated} />
    ) : (
      <CircleDashed
        aria-hidden="true"
        className="size-3.5 shrink-0 text-tertiary"
        strokeWidth={1.85}
      />
    )
  }
  if (status === 'failed') {
    return (
      <CircleX
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-danger-foreground"
        strokeWidth={1.9}
      />
    )
  }
  if (status === 'skipped') {
    return (
      <CircleSlash
        aria-hidden="true"
        className="size-3.5 shrink-0 text-tertiary/65"
        strokeWidth={1.75}
      />
    )
  }
  return (
    <Circle aria-hidden="true" className="size-3.5 shrink-0 text-tertiary/65" strokeWidth={1.75} />
  )
}

function stepTitleClass(status: RunProgressStepStatus, live: boolean): string {
  if (status === 'in_progress') return live ? 'font-medium text-primary' : 'text-secondary'
  if (status === 'failed') return 'font-medium text-status-danger-foreground'
  if (status === 'skipped') return 'text-tertiary line-through opacity-75'
  if (status === 'completed') return 'text-tertiary'
  return 'text-secondary'
}

function ProgressStepRows({
  steps,
  live,
  animated,
  compact = false,
}: {
  steps: readonly RunProgressStep[]
  live: boolean
  animated: boolean
  compact?: boolean
}): React.JSX.Element {
  const seenTitles = new Map<string, number>()
  const keyedSteps = steps.map((step) => {
    const occurrence = (seenTitles.get(step.title) ?? 0) + 1
    seenTitles.set(step.title, occurrence)
    return { key: `${step.title}#${occurrence}`, step }
  })

  return (
    <ol className="flex flex-col gap-0.5">
      {keyedSteps.map(({ key, step }) => (
        <li
          key={key}
          data-pact-progress-step={step.status}
          className={`flex min-w-0 items-center gap-2 rounded-control px-1.5 text-caption ${compact ? 'min-h-6 py-0.5' : 'min-h-7 py-1'} ${live && step.status === 'in_progress' ? 'bg-accent-soft' : ''}`}
        >
          <span className="grid size-4 shrink-0 place-items-center">
            <StepStatusIcon status={step.status} live={live} animated={animated} />
          </span>
          <span
            title={step.title}
            className={`min-w-0 flex-1 truncate ${stepTitleClass(step.status, live)}`}
          >
            {step.title}
          </span>
        </li>
      ))}
    </ol>
  )
}

export function RunProgressChecklistDock({
  run,
  hasPrioritySibling,
}: {
  run: AgentRun
  hasPrioritySibling: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const listId = useId()
  const stateKey = `${run.id}:${hasPrioritySibling ? 'yield' : 'full'}`
  const [override, setOverride] = useState<{ key: string; expanded: boolean } | undefined>()

  const steps = run.progressSteps
  const isActiveLeadRun =
    run.controlDisposition !== 'abandoned' &&
    isLeadProgressEligible({ roleId: run.roleId, delegationId: run.delegationId }) &&
    (run.status === 'starting' || run.status === 'running' || run.status === 'recovering')

  if (!isActiveLeadRun || !steps || steps.length === 0) return null

  const expanded = override?.key === stateKey ? override.expanded : !hasPrioritySibling
  const yieldedStrip = hasPrioritySibling && !expanded
  const animated = run.status === 'starting' || run.status === 'running'
  const summary = summarizeProgressSteps(steps)

  const headerTitle = summary.activeStep
    ? summary.activeStep.title
    : summary.allCompleted
      ? t('conversation.progress.all_done')
      : summary.failed > 0
        ? (steps.find((step) => step.status === 'failed')?.title ??
          t('conversation.progress.incomplete'))
        : (steps.find((step) => step.status === 'pending')?.title ??
          t('conversation.progress.heading'))

  return (
    <section
      aria-label={t('conversation.progress.aria')}
      data-pact-progress-checklist="dock"
      data-expanded={expanded ? 'true' : 'false'}
      data-yielded={hasPrioritySibling ? 'true' : 'false'}
      className={`pact-silk-surface overflow-hidden border border-border ${
        yieldedStrip
          ? 'rounded-card bg-surface-muted'
          : 'rounded-panel bg-surface-raised shadow-sheet'
      }`}
    >
      <button
        type="button"
        data-pact-progress-toggle
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={t('conversation.progress.toggle_aria')}
        onClick={() => setOverride({ key: stateKey, expanded: !expanded })}
        className={`group flex w-full cursor-pointer items-center justify-between gap-3 text-left transition-colors duration-150 hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus ${
          yieldedStrip ? 'px-3 py-1.5' : 'px-3.5 py-2'
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid size-4 shrink-0 place-items-center">
            {summary.allCompleted ? (
              <CircleCheck
                aria-hidden="true"
                className="size-3.5 text-status-ready"
                strokeWidth={2}
              />
            ) : summary.failed > 0 && !summary.activeStep ? (
              <CircleX
                aria-hidden="true"
                className="size-3.5 text-status-danger-foreground"
                strokeWidth={1.9}
              />
            ) : (
              <IrisDots animated={animated} />
            )}
          </span>
          <span
            title={headerTitle}
            className={`min-w-0 truncate text-caption font-medium ${
              yieldedStrip ? 'text-secondary' : 'text-primary'
            }`}
          >
            {headerTitle}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span
            data-pact-progress-count
            className="font-mono text-caption font-medium tabular-nums text-tertiary"
          >
            {summary.completed}/{summary.total}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-tertiary transition-transform duration-150 ease-out-pact group-hover:text-secondary ${
              expanded ? 'rotate-180' : ''
            }`}
            strokeWidth={1.8}
          />
        </span>
      </button>

      {expanded ? (
        <ScrollArea
          axis="y"
          inset="compact"
          id={listId}
          data-pact-progress-list
          className="max-h-[min(214px,26vh)] border-t border-border px-2.5 py-1.5"
        >
          <ProgressStepRows steps={steps} live animated={animated} />
        </ScrollArea>
      ) : null}
    </section>
  )
}

export function ArchivedRunProgressSteps({
  steps,
  agentId,
  embedded = false,
}: {
  steps: readonly RunProgressStep[]
  agentId?: RuntimeAgentId | undefined
  embedded?: boolean
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()

  if (steps.length === 0) return null

  const summary = summarizeProgressSteps(steps)

  if (embedded) {
    return (
      <div
        data-pact-progress-checklist="archived"
        className="mt-1.5 mb-2 rounded-card border border-border bg-surface-muted/70 px-2.5 py-2"
      >
        <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-border pb-1 text-caption">
          <span className="font-medium text-secondary">{t('conversation.progress.heading')}</span>
          <span
            data-pact-progress-count
            className="font-mono font-medium tabular-nums text-tertiary"
          >
            {summary.completed}/{summary.total}
          </span>
        </div>
        <ProgressStepRows steps={steps} live={false} animated={false} compact />
      </div>
    )
  }

  const guideBorderClass = agentId ? speakerLineClass(agentId) : 'border-border-strong'
  const statusAccentClass =
    summary.failed > 0
      ? 'text-status-danger-foreground'
      : agentId
        ? speakerForegroundClass(agentId)
        : 'text-secondary'
  const interrupted = summary.failed === 0 && (summary.hasResidualActive || summary.pending > 0)

  return (
    <section
      data-pact-progress-checklist="archived"
      className={`border-l-2 pl-3 ${guideBorderClass}`}
      aria-label={t('conversation.progress.aria')}
    >
      <button
        type="button"
        data-pact-progress-toggle
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((current) => !current)}
        className="group flex min-h-7 w-full cursor-pointer items-center gap-2 text-left text-caption font-medium text-secondary transition-colors duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
      >
        {summary.failed > 0 ? (
          <X
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-danger-foreground"
            strokeWidth={2}
          />
        ) : interrupted ? (
          <Square aria-hidden="true" className="size-3 shrink-0 text-tertiary" strokeWidth={2} />
        ) : (
          <Check
            aria-hidden="true"
            className={`size-3.5 shrink-0 ${statusAccentClass}`}
            strokeWidth={2}
          />
        )}
        <span className="min-w-0 truncate tabular-nums">
          {t('conversation.progress.log_summary', {
            completed: summary.completed,
            total: summary.total,
          })}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`ml-auto size-3.5 shrink-0 text-tertiary transition-transform duration-150 ease-out-pact group-hover:text-secondary ${
            expanded ? 'rotate-180' : ''
          }`}
          strokeWidth={1.8}
        />
      </button>

      {expanded ? (
        <div id={detailsId} data-pact-progress-list className="pb-1 pt-1">
          <ProgressStepRows steps={steps} live={false} animated={false} compact />
        </div>
      ) : null}
    </section>
  )
}
