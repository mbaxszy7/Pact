import { Check, ChevronDown, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

import type { SessionChangeStep, SessionChangeStepCursor } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

export type WholeSessionRangeSelection =
  | {
      readonly kind: 'latest_step'
      readonly fromCheckpointId: string
      readonly toCheckpointId: string
      readonly step: SessionChangeStep
      readonly selectedAtRefreshToken?: string | number | undefined
    }
  | {
      readonly kind: 'after_step'
      readonly fromCheckpointId: string
      readonly toCheckpointId: null
      readonly step: SessionChangeStep
    }

function resolveStepPrompt(step: SessionChangeStep, t: I18nRuntime['t']): string {
  if (step.promptSummary.length > 0) return step.promptSummary
  if (step.promptKind === 'image') return t('changes.range.prompt_image')
  if (step.promptKind === 'terminal') return t('changes.range.prompt_terminal')
  if (step.promptKind === 'conversation') return t('changes.range.prompt_conversation')
  return t('changes.range.prompt_empty')
}

function formatStepClock(step: SessionChangeStep, formatters: I18nRuntime['formatters']): string {
  const iso = step.finalizedAt ?? step.createdAt
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  return formatters.formatTime(parsed, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

export function resolveLatestStepRange(
  steps: readonly SessionChangeStep[],
): Extract<WholeSessionRangeSelection, { kind: 'latest_step' }> | null {
  const newest = steps[0]
  if (
    !newest ||
    newest.preCheckpointState !== 'available' ||
    !newest.preCheckpointId ||
    newest.postCheckpointState !== 'available' ||
    !newest.postCheckpointId
  ) {
    return null
  }
  return {
    kind: 'latest_step',
    fromCheckpointId: newest.preCheckpointId,
    toCheckpointId: newest.postCheckpointId,
    step: newest,
  }
}

export function WholeSessionRangeMenu({
  sessionId,
  refreshToken,
  selection,
  onSelect,
}: {
  sessionId: string
  refreshToken: string | number
  selection: WholeSessionRangeSelection | null
  onSelect: (next: WholeSessionRangeSelection | null) => void
}): React.JSX.Element {
  const { t, formatters } = useI18n()
  const menuId = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const requestScopeKey = `${sessionId}:${refreshToken}`
  const [stepsState, setStepsState] = useState<{
    scopeKey: string
    retryNonce: number
    loadingMore: boolean
    steps: SessionChangeStep[]
    nextCursor: SessionChangeStepCursor | null
    error?: string | undefined
  }>({ scopeKey: '', retryNonce: 0, loadingMore: false, steps: [], nextCursor: null })
  const [retryNonce, setRetryNonce] = useState(0)

  const currentLoaded =
    stepsState.scopeKey === requestScopeKey && stepsState.retryNonce === retryNonce
  const steps = currentLoaded ? stepsState.steps : []
  const nextCursor = currentLoaded ? stepsState.nextCursor : null
  const loading = open && !currentLoaded
  const loadingMore = currentLoaded ? stepsState.loadingMore : false
  const error = currentLoaded ? stepsState.error : undefined

  // Lazy-fetch only when the user opens the menu (zero queries during streaming).
  useEffect(() => {
    if (!open || currentLoaded) return undefined
    if (typeof window.pact?.listSessionChangeSteps !== 'function') return undefined
    let cancelled = false
    const scope = requestScopeKey
    const nonce = retryNonce
    const loadInitial = async (): Promise<void> => {
      try {
        const result = await window.pact.listSessionChangeSteps?.({ sessionId })
        if (!result || cancelled) return
        setStepsState(
          result.ok
            ? {
                scopeKey: scope,
                retryNonce: nonce,
                loadingMore: false,
                steps: result.value.steps,
                nextCursor: result.value.nextCursor,
                error: undefined,
              }
            : {
                scopeKey: scope,
                retryNonce: nonce,
                loadingMore: false,
                steps: [],
                nextCursor: null,
                error: result.error.message || t('changes.range.load_error'),
              },
        )
      } catch {
        if (!cancelled) {
          setStepsState({
            scopeKey: scope,
            retryNonce: nonce,
            loadingMore: false,
            steps: [],
            nextCursor: null,
            error: t('changes.range.load_error'),
          })
        }
      }
    }
    void loadInitial()
    return () => {
      cancelled = true
    }
  }, [open, currentLoaded, requestScopeKey, retryNonce, sessionId, t])

  const loadMoreSteps = useCallback(
    async (cursor: SessionChangeStepCursor): Promise<void> => {
      if (typeof window.pact?.listSessionChangeSteps !== 'function') return
      const scope = requestScopeKey
      const nonce = retryNonce
      setStepsState((current) =>
        current.scopeKey === scope && current.retryNonce === nonce
          ? { ...current, loadingMore: true, error: undefined }
          : current,
      )
      try {
        const result = await window.pact.listSessionChangeSteps?.({ sessionId, cursor })
        if (!result) return
        setStepsState((current) => {
          if (current.scopeKey !== scope || current.retryNonce !== nonce) return current
          if (!result.ok) {
            return {
              ...current,
              loadingMore: false,
              error: result.error.message || t('changes.range.load_error'),
            }
          }
          return {
            ...current,
            loadingMore: false,
            steps: [
              ...current.steps,
              ...result.value.steps.filter(
                (item) =>
                  !current.steps.some((existing) => existing.changeSetId === item.changeSetId),
              ),
            ],
            nextCursor: result.value.nextCursor,
            error: undefined,
          }
        })
      } catch {
        setStepsState((current) =>
          current.scopeKey !== scope || current.retryNonce !== nonce
            ? current
            : {
                ...current,
                loadingMore: false,
                error: t('changes.range.load_error'),
              },
        )
      }
    },
    [requestScopeKey, retryNonce, sessionId, t],
  )

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [open])

  const latestStepRange = resolveLatestStepRange(steps)
  const isLatestSelected = Boolean(
    latestStepRange &&
    selection?.kind === 'latest_step' &&
    selection.step.changeSetId === latestStepRange.step.changeSetId &&
    selection.fromCheckpointId === latestStepRange.fromCheckpointId &&
    selection.toCheckpointId === latestStepRange.toCheckpointId,
  )
  const isStaleLatestSelection =
    selection?.kind === 'latest_step' &&
    (currentLoaded
      ? !isLatestSelected
      : selection.selectedAtRefreshToken !== undefined &&
        selection.selectedAtRefreshToken !== refreshToken)
  const triggerLabel = !selection
    ? t('changes.range.all')
    : selection.kind === 'latest_step'
      ? isStaleLatestSelection
        ? t('changes.range.step_time', {
            time: formatStepClock(selection.step, formatters) || '—',
          })
        : t('changes.range.latest_step')
      : t('changes.range.after_time', {
          time: formatStepClock(selection.step, formatters) || '—',
        })

  return (
    <div ref={containerRef} className="relative flex min-w-0 items-center gap-1">
      {selection ? (
        <button
          type="button"
          data-pact-session-range-reset
          onClick={() => {
            onSelect(null)
            setOpen(false)
          }}
          className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.8} />
          <span>{t('changes.range.reset')}</span>
        </button>
      ) : null}

      <button
        type="button"
        data-pact-session-range-trigger
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t('changes.range.menu_aria')}
        title={selection ? triggerLabel : t('changes.range.all_title')}
        onClick={() => setOpen((current) => !current)}
        className={`pact-pressable inline-flex h-7 max-w-44 cursor-pointer items-center gap-1 rounded-lg border px-2 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
          selection
            ? 'border-accent/40 bg-accent-soft text-primary'
            : 'border-border bg-surface-raised text-secondary hover:bg-row-hover hover:text-primary'
        }`}
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronDown
          aria-hidden="true"
          className={`size-3.5 shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
          strokeWidth={1.8}
        />
      </button>

      {open ? (
        <div
          id={menuId}
          role="menu"
          data-pact-session-range-menu
          aria-label={t('changes.range.menu_aria')}
          className="absolute top-full right-0 z-30 mt-1.5 w-76 overflow-hidden rounded-xl border border-border bg-surface-raised p-1 text-caption shadow-popover"
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={selection === null}
            data-pact-range-option="all"
            onClick={() => {
              onSelect(null)
              setOpen(false)
            }}
            className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
              selection === null ? 'bg-accent-soft text-primary' : 'text-primary hover:bg-row-hover'
            }`}
          >
            <span className="font-medium">{t('changes.range.all')}</span>
            {selection === null ? (
              <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" strokeWidth={2} />
            ) : null}
          </button>

          {latestStepRange ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isLatestSelected}
              data-pact-range-option="latest_step"
              onClick={() => {
                onSelect({ ...latestStepRange, selectedAtRefreshToken: refreshToken })
                setOpen(false)
              }}
              className={`mt-0.5 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                isLatestSelected ? 'bg-accent-soft text-primary' : 'text-primary hover:bg-row-hover'
              }`}
            >
              <span className="font-medium">{t('changes.range.latest_step')}</span>
              <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums text-tertiary">
                <span>{formatStepClock(latestStepRange.step, formatters)}</span>
                {isLatestSelected ? (
                  <Check aria-hidden="true" className="size-3.5 text-accent" strokeWidth={2} />
                ) : null}
              </span>
            </button>
          ) : null}

          <div className="my-1 border-t border-border/80" />
          <div className="px-2.5 py-1 text-[11px] font-medium text-tertiary">
            {t('changes.range.section_steps')}
          </div>

          {loading ? (
            <div className="px-2.5 py-3 text-center text-tertiary" aria-busy="true">
              {t('changes.range.loading')}
            </div>
          ) : error ? (
            <div className="flex items-center justify-between gap-2 px-2.5 py-2 text-status-warning-foreground">
              <span className="min-w-0 flex-1 truncate">{error}</span>
              <button
                type="button"
                onClick={() => setRetryNonce((value) => value + 1)}
                className="shrink-0 cursor-pointer rounded-md px-2 py-0.5 font-medium text-primary hover:bg-row-hover"
              >
                {t('common.retry')}
              </button>
            </div>
          ) : steps.length === 0 ? (
            <div className="px-2.5 py-3 text-center text-tertiary">
              {t('changes.range.empty_steps')}
            </div>
          ) : (
            <ScrollArea
              axis="y"
              inset="compact"
              className="max-h-60"
              viewportClassName="space-y-0.5"
            >
              {steps.map((step) => {
                const available =
                  step.postCheckpointState === 'available' && Boolean(step.postCheckpointId)
                const selected =
                  selection?.kind === 'after_step' &&
                  selection.fromCheckpointId === step.postCheckpointId
                const clock = formatStepClock(step, formatters)
                const prompt = resolveStepPrompt(step, t)
                const fileLabel =
                  step.fileCount === 1
                    ? t('changes.range.file_singular')
                    : t('changes.range.files_count', { count: step.fileCount })
                const unavailableCopy =
                  step.postCheckpointState === 'incomplete'
                    ? t('changes.range.snapshot_incomplete')
                    : t('changes.range.snapshot_cleaned')
                return (
                  <button
                    key={step.changeSetId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={!available}
                    data-pact-range-step={step.runId}
                    onClick={() => {
                      if (!available || !step.postCheckpointId) return
                      onSelect({
                        kind: 'after_step',
                        fromCheckpointId: step.postCheckpointId,
                        toCheckpointId: null,
                        step,
                      })
                      setOpen(false)
                    }}
                    className={`flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                      !available
                        ? 'cursor-not-allowed opacity-55'
                        : selected
                          ? 'cursor-pointer bg-accent-soft text-primary'
                          : 'cursor-pointer text-primary hover:bg-row-hover'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate font-medium text-primary">
                        {prompt}
                      </span>
                      <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-tertiary">
                        <span>{clock}</span>
                        {selected ? (
                          <Check
                            aria-hidden="true"
                            className="size-3.5 text-accent"
                            strokeWidth={2}
                          />
                        ) : null}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] text-tertiary">
                      {available ? (
                        <span className="flex items-center gap-1.5 font-mono tabular-nums">
                          <span>{fileLabel}</span>
                          <span className="text-diff-added-foreground">+{step.additions}</span>
                          <span className="text-diff-removed-foreground">−{step.deletions}</span>
                        </span>
                      ) : (
                        <span>{unavailableCopy}</span>
                      )}
                    </div>
                  </button>
                )
              })}
              {nextCursor ? (
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void loadMoreSteps(nextCursor)}
                  className="flex w-full cursor-pointer items-center justify-center rounded-lg px-2.5 py-1.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary disabled:opacity-50"
                >
                  {loadingMore ? t('changes.loading_more') : t('changes.range.load_more')}
                </button>
              ) : null}
            </ScrollArea>
          )}
        </div>
      ) : null}
    </div>
  )
}
