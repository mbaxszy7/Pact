import { ArrowUpRight, ChevronRight, Sparkles } from 'lucide-react'

import type { CodeTrailSummary } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { useCodeReviewEntry } from '../code-review/CodeReviewEntryContext'

function splitTrailFilePath(filePath: string): { readonly dir: string; readonly name: string } {
  const slashIndex = filePath.lastIndexOf('/')
  if (slashIndex < 0) return { dir: '', name: filePath }
  return {
    dir: filePath.slice(0, slashIndex),
    name: filePath.slice(slashIndex),
  }
}

export function CodeTrailCard({
  sessionId,
  runId,
  trail,
}: {
  readonly sessionId?: string | undefined
  readonly runId: string
  readonly trail: CodeTrailSummary
}): React.JSX.Element {
  const { t } = useI18n()
  const codeReviewEntry = useCodeReviewEntry()
  const canOpen = Boolean(
    codeReviewEntry.canOpenCodeReview &&
    codeReviewEntry.openCodeTrail &&
    (!codeReviewEntry.sessionId || !sessionId || codeReviewEntry.sessionId === sessionId),
  )
  const rememberedStep = codeReviewEntry.lastTrailStepById?.get(trail.trailId)
  const uniqueFileCount = trail.fileCount ?? new Set(trail.steps.map((step) => step.filePath)).size

  const ctaLabel =
    rememberedStep !== undefined && rememberedStep > 0
      ? t('code_trail.card.resume', {
          current: Math.min(trail.steps.length, rememberedStep + 1),
          total: trail.steps.length,
        })
      : t('code_trail.card.follow')

  return (
    <section
      data-pact-code-trail-card={trail.trailId}
      aria-label={trail.title}
      className="mt-2.5 overflow-hidden rounded-panel border border-border-strong bg-surface-raised shadow-sheet"
    >
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-focus"
          >
            <Sparkles className="size-3.5" strokeWidth={1.85} />
          </span>
          <div className="min-w-0 flex-1">
            <div
              className="truncate text-[13.5px] font-semibold leading-snug text-primary"
              title={trail.title}
            >
              {trail.title}
            </div>
            <div className="text-caption text-tertiary">
              {t('code_trail.card.step_count', { count: trail.steps.length })}
              {' · '}
              {t('code_trail.card.file_count', { count: uniqueFileCount })}
            </div>
          </div>
        </div>

        {canOpen ? (
          <button
            type="button"
            data-pact-code-trail-start={trail.trailId}
            onClick={() =>
              codeReviewEntry.openCodeTrail?.({
                runId,
                trailId: trail.trailId,
                ...(rememberedStep !== undefined ? { stepIndex: rememberedStep } : {}),
              })
            }
            className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span>{ctaLabel}</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.85} />
          </button>
        ) : null}
      </div>

      <div className="divide-y divide-border border-t border-border">
        {trail.steps.map((step, index) => {
          const { dir, name } = splitTrailFilePath(step.filePath)
          const locationLabel = `${step.filePath}:${step.startLine}`
          return (
            <button
              key={step.stepId}
              type="button"
              disabled={!canOpen}
              data-pact-code-trail-step-row={step.stepId}
              onClick={() =>
                codeReviewEntry.openCodeTrail?.({
                  runId,
                  trailId: trail.trailId,
                  stepId: step.stepId,
                  stepIndex: index,
                })
              }
              className="pact-pressable group flex w-full cursor-pointer items-start gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:hover:bg-transparent"
            >
              <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-pill border border-border bg-surface-muted font-mono text-[11px] font-semibold tabular-nums text-secondary">
                {index + 1}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span
                  data-pact-code-trail-step-title={step.stepId}
                  className="truncate text-[13px] font-medium leading-snug text-primary"
                  title={step.title}
                >
                  {step.title}
                </span>
                <span
                  data-pact-code-trail-step-path={step.stepId}
                  className="flex min-w-0 items-baseline font-mono text-[11.5px] leading-snug text-tertiary"
                  title={locationLabel}
                >
                  <span className="flex min-w-0 items-baseline">
                    {dir ? <span className="min-w-0 shrink truncate">{dir}</span> : null}
                    <span className="max-w-full shrink-0 truncate text-secondary">{name}</span>
                  </span>
                  <span className="shrink-0">:{step.startLine}</span>
                </span>
              </span>
              {canOpen ? (
                <ChevronRight
                  aria-hidden="true"
                  className="mt-1 size-3.5 shrink-0 text-tertiary opacity-40 transition-opacity group-hover:opacity-90"
                  strokeWidth={1.85}
                />
              ) : null}
            </button>
          )
        })}
      </div>
    </section>
  )
}
