import { Check, CircleAlert, TriangleAlert, X } from 'lucide-react'
import { useCallback, useState } from 'react'

import type { LoopBreakerActionInput, LoopBreakerState } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

export function isMildLoopBreakerState(state: LoopBreakerState | undefined): boolean {
  return Boolean(
    state && state.status !== 'healthy' && state.status !== 'paused_for_user' && !state.escalated,
  )
}

export function formatLoopBreakerReason(state: LoopBreakerState, t: I18nRuntime['t']): string {
  const isPaused = state.status === 'paused_for_user'
  const isEscalated = isPaused || Boolean(state.escalated)
  const tier: 'mild' | 'escalated' | 'paused' = isPaused
    ? 'paused'
    : isEscalated
      ? 'escalated'
      : 'mild'
  const count = state.repeatCount ?? 1
  const specialistRole =
    state.roleSlug && state.roleSlug !== 'lead' ? `@${state.roleSlug}` : undefined

  if (tier === 'mild') {
    if (state.reason === 'repeat_tool' && state.toolName) {
      return specialistRole
        ? t('conversation.breaker.repeat_tool_by_role', {
            role: specialistRole,
            tool: state.toolName,
            count,
          })
        : t('conversation.breaker.repeat_tool', { tool: state.toolName, count })
    }
    if (state.reason === 'repeat_error') {
      if (state.sameCommandError) {
        return specialistRole
          ? t('conversation.breaker.mild.same_error_by_role', { role: specialistRole, count })
          : t('conversation.breaker.mild.same_error', { count })
      }
      return specialistRole
        ? t('conversation.breaker.mild.repeat_error_by_role', { role: specialistRole, count })
        : t('conversation.breaker.mild.repeat_error', { count })
    }
    return specialistRole
      ? t('conversation.breaker.repeat_generic_by_role', { role: specialistRole, count })
      : t('conversation.breaker.repeat_generic', { count })
  }

  if (tier === 'escalated') {
    if (state.reason === 'repeat_tool' && state.toolName) {
      return specialistRole
        ? t('conversation.breaker.escalated.repeat_tool_by_role', {
            role: specialistRole,
            tool: state.toolName,
            count,
          })
        : t('conversation.breaker.escalated.repeat_tool', { tool: state.toolName, count })
    }
    if (state.reason === 'repeat_error') {
      if (state.sameCommandError) {
        return specialistRole
          ? t('conversation.breaker.escalated.same_error_by_role', {
              role: specialistRole,
              count,
            })
          : t('conversation.breaker.escalated.same_error', { count })
      }
      return specialistRole
        ? t('conversation.breaker.escalated.repeat_error_by_role', {
            role: specialistRole,
            count,
          })
        : t('conversation.breaker.escalated.repeat_error', { count })
    }
    if (state.reason === 'repeat_delegation_failure' && state.roleSlug) {
      return t('conversation.breaker.repeat_delegation', {
        role: `@${state.roleSlug}`,
        count,
      })
    }
    return specialistRole
      ? t('conversation.breaker.repeat_generic_by_role', { role: specialistRole, count })
      : t('conversation.breaker.repeat_generic', { count })
  }

  if (state.reason === 'repeat_tool' && state.toolName) {
    return specialistRole
      ? t('conversation.breaker.repeat_tool_by_role', {
          role: specialistRole,
          tool: state.toolName,
          count,
        })
      : t('conversation.breaker.repeat_tool', { tool: state.toolName, count })
  }
  if (state.reason === 'repeat_error') {
    if (state.sameCommandError) {
      return specialistRole
        ? t('conversation.breaker.paused.same_error_by_role', { role: specialistRole, count })
        : t('conversation.breaker.paused.same_error', { count })
    }
    return specialistRole
      ? t('conversation.breaker.repeat_error_by_role', { role: specialistRole, count })
      : t('conversation.breaker.repeat_error', { count })
  }
  if (state.reason === 'repeat_delegation_failure' && state.roleSlug) {
    return t('conversation.breaker.repeat_delegation', {
      role: `@${state.roleSlug}`,
      count,
    })
  }
  return specialistRole
    ? t('conversation.breaker.repeat_generic_by_role', { role: specialistRole, count })
    : t('conversation.breaker.repeat_generic', { count })
}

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
  onReturnFocus,
  onStop,
  onRespond,
}: {
  sessionId: string
  state?: LoopBreakerState | undefined
  responseInProgress: boolean
  stopping: boolean
  disabled?: boolean | undefined
  onReturnFocus?: (() => void) | undefined
  onStop: () => Promise<boolean>
  onRespond: (input: LoopBreakerActionInput) => Promise<boolean>
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)

  if (!state || state.status === 'healthy') return null

  const isPaused = state.status === 'paused_for_user'
  const isEscalated = isPaused || Boolean(state.escalated)
  const tier: 'mild' | 'escalated' | 'paused' = isPaused
    ? 'paused'
    : isEscalated
      ? 'escalated'
      : 'mild'

  const reasonText = formatLoopBreakerReason(state, t)

  const runAction = async (
    action: LoopBreakerActionInput['action'],
    autoPauseEnabled?: boolean,
    restoreFocus = false,
  ): Promise<void> => {
    if (busy || disabled) return
    setBusy(true)
    try {
      const ok = await onRespond({
        sessionId,
        action,
        ...(autoPauseEnabled !== undefined ? { autoPauseEnabled } : {}),
      })
      if (ok && restoreFocus) onReturnFocus?.()
    } finally {
      setBusy(false)
    }
  }

  if (tier === 'mild') {
    const ignoreAria = t('conversation.breaker.ignore_aria')
    return (
      <section
        aria-label={t('conversation.breaker.aria')}
        data-pact-loop-breaker={state.status}
        data-pact-loop-breaker-tier="mild"
        className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-muted px-3 py-1.5 text-caption"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CircleAlert
            aria-hidden="true"
            className="size-3.5 shrink-0 text-tertiary"
            strokeWidth={1.75}
          />
          <output
            aria-live="polite"
            className="min-w-0 truncate tabular-nums text-secondary"
            title={reasonText}
          >
            {reasonText}
          </output>
        </div>
        <button
          type="button"
          data-pact-breaker-ignore
          aria-label={ignoreAria}
          title={ignoreAria}
          disabled={busy || disabled}
          onClick={() => void runAction('ignore', undefined, true)}
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-tertiary transition-colors hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
        </button>
      </section>
    )
  }

  const hintText =
    tier === 'paused'
      ? t('conversation.breaker.hint_paused_continue')
      : t('conversation.breaker.hint_redirect')
  const dismissAria =
    tier === 'paused'
      ? t('conversation.breaker.dismiss_aria')
      : t('conversation.breaker.ignore_aria')

  return (
    <section
      aria-label={t('conversation.breaker.aria')}
      data-pact-loop-breaker={state.status}
      data-pact-loop-breaker-tier={tier}
      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-warning/35 px-3 py-1.5 text-caption ${
        tier === 'paused' ? 'bg-surface-raised' : 'bg-status-warning-muted'
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        {tier === 'paused' ? (
          <span className="inline-flex shrink-0 items-center rounded-pill bg-status-warning-muted px-2 py-0.5 text-caption font-medium text-status-warning-foreground">
            {t('conversation.breaker.paused_badge')}
          </span>
        ) : (
          <TriangleAlert
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.75}
          />
        )}
        {tier === 'paused' ? (
          <span
            role="alert"
            className="min-w-0 truncate tabular-nums text-primary"
            title={`${reasonText} · ${hintText}`}
          >
            <span className="font-medium">{reasonText}</span>
            <span className="text-secondary"> · {hintText}</span>
          </span>
        ) : (
          <output
            aria-live="polite"
            className="min-w-0 truncate tabular-nums text-primary"
            title={`${reasonText} · ${hintText}`}
          >
            <span className="font-medium">{reasonText}</span>
            <span className="text-secondary"> · {hintText}</span>
          </output>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-pact-breaker-auto-pause
          aria-pressed={state.autoPauseEnabled}
          title={t('conversation.breaker.auto_pause_title')}
          disabled={busy || disabled}
          onClick={() => void runAction('set_auto_pause', !state.autoPauseEnabled)}
          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-control border px-2.5 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
            state.autoPauseEnabled
              ? 'border-status-warning/45 bg-surface-raised text-status-warning-foreground'
              : 'border-border bg-surface-raised text-primary hover:border-border-strong'
          }`}
        >
          {state.autoPauseEnabled ? (
            <Check aria-hidden="true" className="size-3 shrink-0" strokeWidth={2.2} />
          ) : null}
          <span>{t('conversation.breaker.auto_pause')}</span>
        </button>

        {tier === 'escalated' && responseInProgress ? (
          <button
            type="button"
            data-pact-breaker-stop
            disabled={busy || disabled || stopping}
            onClick={() => void onStop()}
            className="h-7 cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-danger hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('conversation.breaker.action.stop')}
          </button>
        ) : null}

        <button
          type="button"
          data-pact-breaker-dismiss={tier === 'paused' ? '' : undefined}
          data-pact-breaker-ignore={tier === 'escalated' ? '' : undefined}
          aria-label={dismissAria}
          title={dismissAria}
          disabled={busy || disabled}
          onClick={() => void runAction(tier === 'paused' ? 'dismiss' : 'ignore', undefined, true)}
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
        </button>
      </div>
    </section>
  )
}
