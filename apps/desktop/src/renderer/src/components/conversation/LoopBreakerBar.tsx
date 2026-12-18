import { TriangleAlert } from 'lucide-react'
import { useCallback, useState } from 'react'

import type { LoopBreakerActionInput, LoopBreakerState } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export function useLoopBreakerControl({
  sessionId,
  snapshotState,
  onNotice,
}: {
  sessionId: string
  snapshotState?: LoopBreakerState | undefined
  onNotice: (message: string) => void
}): {
  readonly state: LoopBreakerState | undefined
  readonly respond: (input: LoopBreakerActionInput) => Promise<boolean>
} {
  const { t } = useI18n()
  const [override, setOverride] = useState<
    | {
        sessionId: string
        state: LoopBreakerState
        baseSnapshot: LoopBreakerState | undefined
      }
    | undefined
  >()

  const state = (() => {
    if (override?.sessionId !== sessionId) return snapshotState
    if (snapshotState === override.baseSnapshot) return override.state
    if (
      snapshotState?.updatedAt &&
      override.state.updatedAt &&
      snapshotState.updatedAt < override.state.updatedAt
    ) {
      return override.state
    }
    return snapshotState
  })()

  const respond = useCallback(
    async (input: LoopBreakerActionInput): Promise<boolean> => {
      if (typeof window === 'undefined' || !window.pact?.respondLoopBreaker) {
        return false
      }
      const baseSnapshot = snapshotState
      try {
        const result = await window.pact.respondLoopBreaker?.(input)
        if (!result) return false
        if (!result.ok) {
          onNotice(result.error.message || t('conversation.breaker.action_failed'))
          return false
        }
        setOverride({ sessionId: input.sessionId, state: result.value.state, baseSnapshot })
        return true
      } catch {
        onNotice(t('conversation.breaker.action_failed'))
        return false
      }
    },
    [onNotice, snapshotState, t],
  )

  return { state, respond }
}

export function LoopBreakerBar({
  sessionId,
  state,
  responseInProgress,
  stopping,
  disabled,
  onSteer,
  onStop,
  onRespond,
}: {
  sessionId: string
  state?: LoopBreakerState | undefined
  responseInProgress: boolean
  stopping: boolean
  disabled?: boolean | undefined
  onSteer: () => void
  onStop: () => Promise<boolean>
  onRespond: (input: LoopBreakerActionInput) => Promise<boolean>
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)

  if (!state || state.status === 'healthy') return null

  const count = state.repeatCount ?? 1
  const specialistRole =
    state.roleSlug && state.roleSlug !== 'lead' ? `@${state.roleSlug}` : undefined
  const reasonText =
    state.reason === 'repeat_tool' && state.toolName
      ? specialistRole
        ? t('conversation.breaker.repeat_tool_by_role', {
            role: specialistRole,
            tool: state.toolName,
            count,
          })
        : t('conversation.breaker.repeat_tool', { tool: state.toolName, count })
      : state.reason === 'repeat_error'
        ? specialistRole
          ? t('conversation.breaker.repeat_error_by_role', { role: specialistRole, count })
          : t('conversation.breaker.repeat_error', { count })
        : state.reason === 'repeat_delegation_failure' && state.roleSlug
          ? t('conversation.breaker.repeat_delegation', {
              role: `@${state.roleSlug}`,
              count,
            })
          : specialistRole
            ? t('conversation.breaker.repeat_generic_by_role', { role: specialistRole, count })
            : t('conversation.breaker.repeat_generic', { count })

  const runAction = async (
    action: LoopBreakerActionInput['action'],
    autoPauseEnabled?: boolean,
  ): Promise<void> => {
    if (busy || disabled) return
    setBusy(true)
    try {
      await onRespond({
        sessionId,
        action,
        ...(autoPauseEnabled !== undefined ? { autoPauseEnabled } : {}),
      })
    } finally {
      setBusy(false)
    }
  }

  const isEffectivelyPaused = state.status === 'paused_for_user' && !responseInProgress

  return (
    <section
      aria-live="polite"
      aria-label={t('conversation.breaker.aria')}
      data-pact-loop-breaker={state.status}
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-warning/35 px-3 py-2 text-caption ${
        isEffectivelyPaused ? 'bg-surface-raised' : 'bg-status-warning-muted'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {isEffectivelyPaused ? (
          <span className="inline-flex shrink-0 items-center rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground">
            {t('conversation.breaker.paused_badge')}
          </span>
        ) : (
          <TriangleAlert
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.75}
          />
        )}
        <span className="truncate font-medium text-primary" title={reasonText}>
          {reasonText}
        </span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-pact-breaker-auto-pause
          aria-pressed={state.autoPauseEnabled}
          title={t('conversation.breaker.auto_pause_title')}
          disabled={busy || disabled}
          onClick={() => void runAction('set_auto_pause', !state.autoPauseEnabled)}
          className={`h-[26px] cursor-pointer rounded-control border px-2 text-[11px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
            state.autoPauseEnabled
              ? 'border-status-warning/45 bg-status-warning-muted text-status-warning-foreground'
              : 'border-border bg-surface-raised/70 text-tertiary hover:text-primary'
          }`}
        >
          {t('conversation.breaker.auto_pause')}
        </button>

        <button
          type="button"
          data-pact-breaker-steer
          disabled={busy || disabled}
          onClick={onSteer}
          className="h-[26px] cursor-pointer rounded-control bg-surface-inverse px-2.5 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          {t('conversation.breaker.action.steer')}
        </button>

        {isEffectivelyPaused ? (
          <>
            <button
              type="button"
              data-pact-breaker-continue
              disabled={busy || disabled}
              onClick={() => void runAction('continue')}
              className="h-[26px] cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              {t('conversation.breaker.action.continue')}
            </button>
            <button
              type="button"
              data-pact-breaker-dismiss
              disabled={busy || disabled}
              onClick={() => void runAction('dismiss')}
              className="h-[26px] cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              {t('conversation.breaker.action.dismiss')}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              data-pact-breaker-ignore
              disabled={busy || disabled}
              onClick={() =>
                void runAction(state.status === 'paused_for_user' ? 'dismiss' : 'ignore')
              }
              className="h-[26px] cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary hover:border-border-strong hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              {state.status === 'paused_for_user'
                ? t('conversation.breaker.action.dismiss')
                : t('conversation.breaker.action.ignore')}
            </button>
            {responseInProgress ? (
              <button
                type="button"
                data-pact-breaker-stop
                disabled={busy || disabled || stopping}
                onClick={() => void onStop()}
                className="h-[26px] cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-danger hover:border-border-strong focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              >
                {t('conversation.breaker.action.stop')}
              </button>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
