/* oxlint-disable react/exhaustive-effect-dependencies, jsx-a11y/prefer-tag-over-role -- The reminder identity resets closure-owned timer refs; the status container also contains layout blocks and controls. */
import { CircleAlert, CircleCheck, Reply, X } from 'lucide-react'
import { useEffect, useEffectEvent, useRef } from 'react'

import type { SessionReminder as SessionReminderModel } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'

const SESSION_REMINDER_DISPLAY_MS = 8_000

function statusLabel(category: SessionReminderModel['category'], t: I18nRuntime['t']): string {
  return category === 'needs_input'
    ? t('reminder.status.needs_input')
    : category === 'failure'
      ? t('reminder.status.failure')
      : t('reminder.status.completed')
}

function agentLabel(agentId: SessionReminderModel['agentId']): string {
  return agentId === 'codex'
    ? 'Codex'
    : agentId === 'claude'
      ? 'Claude Code'
      : agentId === 'agy'
        ? 'Antigravity'
        : 'Pact'
}

export function SessionReminder({
  reminder,
  pendingCount = 1,
  onView,
  onDismiss,
}: {
  reminder: SessionReminderModel
  pendingCount?: number
  onView: () => void
  onDismiss: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const timerRef = useRef<number | undefined>(undefined)
  const remainingRef = useRef(SESSION_REMINDER_DISPLAY_MS)
  const startedAtRef = useRef(0)
  const pausedRef = useRef(false)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)
  const dismiss = useEffectEvent(onDismiss)

  const clear = (): void => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    timerRef.current = undefined
  }
  const schedule = (delay: number): void => {
    clear()
    startedAtRef.current = performance.now()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined
      dismiss()
    }, delay)
  }
  useEffect(() => {
    remainingRef.current = SESSION_REMINDER_DISPLAY_MS
    pausedRef.current = false
    hoveredRef.current = false
    focusedRef.current = false
    schedule(SESSION_REMINDER_DISPLAY_MS)
    return clear
  }, [reminder.id])

  const pause = (): void => {
    if (pausedRef.current) return
    pausedRef.current = true
    clear()
    remainingRef.current = Math.max(
      0,
      remainingRef.current - (performance.now() - startedAtRef.current),
    )
  }
  const resume = (): void => {
    if (hoveredRef.current || focusedRef.current) return
    if (!pausedRef.current) return
    pausedRef.current = false
    if (remainingRef.current <= 0) dismiss()
    else schedule(remainingRef.current)
  }
  const enterHover = (): void => {
    hoveredRef.current = true
    pause()
  }
  const leaveHover = (): void => {
    hoveredRef.current = false
    resume()
  }
  const enterFocus = (): void => {
    focusedRef.current = true
    pause()
  }
  const leaveFocus = (): void => {
    focusedRef.current = false
    resume()
  }

  const secondaryCategory = reminder.secondaryCategory
  const summaryParts = reminder.summary
    ? [
        reminder.summaryAttention
          ? t('reminder.summary_attention', { count: reminder.summaryAttention })
          : undefined,
        reminder.summaryCompleted
          ? t('reminder.summary_completed', { count: reminder.summaryCompleted })
          : undefined,
      ].filter((part): part is string => Boolean(part))
    : []
  const metadata =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : `${agentLabel(reminder.agentId)} · ${statusLabel(reminder.category, t)}${
          secondaryCategory ? ` · ${statusLabel(secondaryCategory, t)}` : ''
        }`

  const displayTitle = reminder.summary
    ? (reminder.summaryCompleted ?? 0) > 0
      ? (reminder.summaryAttention ?? 0) > 0
        ? t('reminder.summary_title.updates')
        : t('reminder.summary_title.replies')
      : t('reminder.summary_title.attention')
    : resolveDisplayTitle(reminder.sessionTitle, reminder.sessionTitlePlaceholderKind, t)

  const Icon =
    reminder.category === 'failure'
      ? CircleAlert
      : reminder.category === 'completed'
        ? CircleCheck
        : Reply
  const iconWellTone =
    reminder.category === 'failure'
      ? 'bg-status-danger-muted text-status-danger-foreground'
      : reminder.category === 'completed'
        ? 'bg-status-ready-muted text-status-ready-foreground'
        : 'bg-status-info-muted text-status-info-foreground'
  const viewLabel =
    reminder.summaryTarget === 'workspace'
      ? t('reminder.cta.workspace')
      : reminder.summary
        ? t('reminder.cta.review')
        : t('reminder.cta.session')

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Pointer and focus capture pause the status timer; the nested buttons remain the controls.
    <div
      className="pact-session-reminder fixed top-[3.75rem] right-[1.125rem] z-[80] flex w-fit min-w-[17rem] max-w-[min(25.5rem,calc(100vw-2.25rem))] items-center gap-2.5 rounded-panel border border-border bg-menu-surface py-2 pr-2 pl-2.5 text-caption text-primary shadow-popover max-[699px]:top-16 max-[699px]:right-3 max-[699px]:left-3 max-[699px]:w-auto max-[699px]:min-w-0 max-[699px]:max-w-none"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-session-reminder={reminder.category}
      onMouseEnter={enterHover}
      onMouseLeave={leaveHover}
      onFocusCapture={enterFocus}
      onBlurCapture={leaveFocus}
    >
      <span
        aria-hidden="true"
        className={`pact-reminder-icon-pop grid size-7 shrink-0 place-items-center rounded-control ${iconWellTone}`}
      >
        <Icon className="size-4" strokeWidth={1.85} />
      </span>
      <div className="min-w-0 flex-1 pr-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <p className="min-w-0 flex-1 truncate font-medium leading-snug text-primary">
            {displayTitle}
          </p>
          {!reminder.summary && pendingCount > 1 ? (
            <span
              key={pendingCount}
              className="pact-reminder-badge shrink-0 rounded-pill border border-border bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium leading-none text-secondary tabular-nums"
              aria-label={t('reminder.more_pending_aria', { count: pendingCount - 1 })}
            >
              +{pendingCount - 1 > 98 ? '99+' : pendingCount - 1}
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 truncate text-[11.5px] leading-tight text-secondary">{metadata}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1 border-l border-border/70 pl-2">
        <button
          className="pact-pressable h-7 shrink-0 cursor-pointer rounded-control border border-border/70 bg-surface-muted/80 px-2.5 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
          type="button"
          onClick={onView}
        >
          {viewLabel}
        </button>
        <button
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
          type="button"
          aria-label={t('reminder.dismiss_aria')}
          onClick={onDismiss}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
    </div>
  )
}
