import { Gauge, Laptop, Monitor, RefreshCw } from 'lucide-react'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  ProviderUsageExtraUsage,
  ProviderUsagePool,
  ProviderUsageProvider,
  ProviderUsageSnapshot,
  ProviderUsageStatus,
  ProviderUsageWindow,
  RemoteActiveHostContext,
  SupportedUiLocale,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { getCachedDateTimeFormat, getCachedNumberFormat } from '@pact/i18n/renderer'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { isUsageSnapshotStale, useProviderUsage } from './useProviderUsage'

const PROVIDERS: readonly { id: ProviderUsageProvider; label: string }[] = [
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'agy', label: 'Antigravity' },
]

type PopoverMode = 'closed' | 'compact' | 'detailed'
type PopoverAnchorStyle = React.CSSProperties & { '--usage-popover-max-height': string }

const HOVER_OPEN_DELAY_MS = 70
const HOVER_CLOSE_DELAY_MS = 140

type ResolvedUsageWindow = ProviderUsageWindow & { usedPercent: number }

function hasUsageWindow(window: ProviderUsageWindow | null): window is ResolvedUsageWindow {
  return window !== null && window.usedPercent !== null
}

function effectiveStatus(snapshot: ProviderUsageSnapshot, nowMs: number): ProviderUsageStatus {
  return isUsageSnapshotStale(snapshot, nowMs) ? 'stale' : snapshot.status
}

function snapshotWindows(snapshot: ProviderUsageSnapshot): Array<ProviderUsageWindow | null> {
  if (snapshot.pools?.length) {
    return snapshot.pools.flatMap((pool) => [pool.fiveHour, pool.sevenDay])
  }
  return [snapshot.fiveHour, snapshot.sevenDay]
}

function shouldShowUsage(snapshot: ProviderUsageSnapshot, status: ProviderUsageStatus): boolean {
  return (
    (snapshot.extraUsage?.enabled || snapshotWindows(snapshot).some(hasUsageWindow)) &&
    status !== 'unauthenticated' &&
    status !== 'not_applicable' &&
    status !== 'unsupported' &&
    status !== 'close_unconfirmed' &&
    !(status === 'unavailable' && !snapshot.identityConfirmed)
  )
}

function localizePoolLabel(pool: ProviderUsagePool, t: I18nRuntime['t']): string {
  if (pool.id === 'all-models') return t('usage.pool.all_models')
  if (pool.category === 'model') {
    if (pool.id === 'model') return t('usage.pool.model')
    const number = /^model-(\d+)$/u.exec(pool.id)?.[1]
    if (number) return t('usage.pool.model_numbered', { number: Number(number) })
  }
  return pool.label
}

function isUsagePending(status: ProviderUsageStatus): boolean {
  return status === 'loading' || status === 'busy' || status === 'cancelling'
}

function formatResetTime(
  timestamp: string,
  nowMs: number,
  locale: SupportedUiLocale,
  t: I18nRuntime['t'],
): string {
  const targetMs = Date.parse(timestamp)
  if (!Number.isFinite(targetMs)) return t('usage.reset.soon')
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return t('usage.reset.now')
  const totalMinutes = Math.ceil(diffMs / 60_000)
  if (totalMinutes < 60) return t('usage.reset.in_m', { minutes: totalMinutes })
  if (totalMinutes < 24 * 60) {
    const hours = Math.floor(totalMinutes / 60)
    const minutes = totalMinutes % 60
    return hours < 6 && minutes > 0
      ? t('usage.reset.in_hm', { hours, minutes })
      : t('usage.reset.in_h', { hours })
  }
  const formatter = getCachedDateTimeFormat(locale, {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = formatter.formatToParts(new Date(targetMs))
  const weekday = parts.find((part) => part.type === 'weekday')?.value
  const hour = parts.find((part) => part.type === 'hour')?.value
  const minute = parts.find((part) => part.type === 'minute')?.value
  if (weekday && hour && minute) {
    return t('usage.reset.at', { time: `${weekday} ${hour}:${minute}` })
  }
  return t('usage.reset.at', { time: formatter.format(new Date(targetMs)) })
}

function toRemainingPercent(usedPercent: number): number {
  return Math.max(0, Math.min(100, 100 - Math.round(usedPercent)))
}

function barFillClass(remainingPercent: number, stale: boolean): string {
  if (stale) return 'bg-border-strong'
  if (remainingPercent <= 5) return 'bg-status-danger'
  if (remainingPercent <= 20) return 'bg-status-warning'
  return 'bg-focus'
}

function valueTextClass(remainingPercent: number, stale: boolean): string {
  if (stale) return 'text-tertiary'
  if (remainingPercent <= 5) return 'text-status-danger-foreground'
  if (remainingPercent <= 20) return 'text-status-warning-foreground'
  return 'text-secondary'
}

function localizeUsageStatusMessage(
  message: string | undefined,
  t: I18nRuntime['t'],
): string | undefined {
  if (!message) return undefined
  switch (message) {
    case 'Sign in required':
      return t('usage.status.sign_in_required')
    case 'No plan limits':
      return t('usage.status.no_plan_limits')
    case 'API key':
      return t('usage.status.api_key')
    case 'Cloud billing':
      return t('usage.status.cloud_billing')
    case 'Update CLI':
      return t('usage.status.update_cli')
    case 'Wait to retry':
      return t('usage.status.wait_to_retry')
    case 'Unavailable':
      return t('usage.status.unavailable')
    default:
      return message
  }
}

function shortStatusLabel(
  snapshot: ProviderUsageSnapshot,
  status: ProviderUsageStatus,
  t: I18nRuntime['t'],
): string {
  const localizedMessage = localizeUsageStatusMessage(snapshot.message, t)
  switch (status) {
    case 'unauthenticated':
      return localizedMessage ?? t('usage.status.sign_in_required')
    case 'not_applicable':
      return localizedMessage ?? t('usage.status.no_plan_limits')
    case 'unsupported':
      return localizedMessage ?? t('usage.status.update_cli')
    case 'close_unconfirmed':
      return localizedMessage ?? t('usage.status.wait_to_retry')
    case 'unavailable':
      return localizedMessage ?? t('usage.status.unavailable')
    default:
      return localizedMessage ?? t('usage.status.unavailable')
  }
}

function statusToneClass(status: ProviderUsageStatus): string {
  if (status === 'close_unconfirmed') return 'text-status-danger-foreground'
  if (status === 'unauthenticated' || status === 'unsupported') {
    return 'text-status-warning-foreground'
  }
  return 'text-tertiary'
}

function badgeDotTone(
  snapshots: Record<ProviderUsageProvider, ProviderUsageSnapshot>,
  nowMs: number,
): 'danger' | 'warning' | undefined {
  let lowestRemaining = 101
  for (const { id } of PROVIDERS) {
    const snapshot = snapshots[id]
    const status = effectiveStatus(snapshot, nowMs)
    if (status === 'stale' || !shouldShowUsage(snapshot, status)) continue
    const extra = snapshot.extraUsage
    if (extra?.enabled) {
      if (extra.limitReached) return 'danger'
      if (extra.limitMinor !== null && extra.usedPercent !== null) {
        lowestRemaining = Math.min(lowestRemaining, toRemainingPercent(extra.usedPercent))
      }
    }
    for (const window of snapshotWindows(snapshot)) {
      if (hasUsageWindow(window)) {
        lowestRemaining = Math.min(lowestRemaining, toRemainingPercent(window.usedPercent))
      }
    }
  }
  if (lowestRemaining <= 5) return 'danger'
  if (lowestRemaining <= 20) return 'warning'
  return undefined
}

function UsageRemainingBar({
  remainingPercent,
  stale,
}: {
  remainingPercent: number
  stale: boolean
}): React.JSX.Element {
  const fillWidth = remainingPercent > 0 ? Math.max(4, Math.min(100, remainingPercent)) : 0
  return (
    <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-pill bg-border/85">
      <div
        className={`h-full rounded-pill transition-[width] duration-300 ease-out motion-reduce:transition-none ${barFillClass(remainingPercent, stale)}`}
        style={{ width: `${fillWidth}%` }}
      />
    </div>
  )
}

function UsageWindowBar({
  providerLabel,
  windowLabel,
  window,
  stale,
  showResetTime,
  nowMs,
}: {
  providerLabel: string
  windowLabel: '5h' | '7d'
  window: ResolvedUsageWindow
  stale: boolean
  showResetTime: boolean
  nowMs: number
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const remainingPercent = toRemainingPercent(window.usedPercent)

  return (
    <div className="space-y-0.5">
      <div className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-2">
        <span
          aria-hidden="true"
          className="text-caption font-medium leading-none text-tertiary tabular-nums"
        >
          {windowLabel}
        </span>
        <UsageRemainingBar remainingPercent={remainingPercent} stale={stale} />
        <span
          aria-hidden="true"
          className={`whitespace-nowrap text-right text-caption font-medium leading-none tabular-nums ${valueTextClass(remainingPercent, stale)}`}
        >
          {t('usage.percent_left', { percent: remainingPercent })}
        </span>
        <span className="sr-only">
          {t('usage.window_sr', {
            provider: providerLabel,
            window: windowLabel,
            percent: remainingPercent,
          })}
        </span>
      </div>
      {showResetTime && window.resetsAt ? (
        <p className="pl-8 text-caption leading-tight text-tertiary tabular-nums">
          {formatResetTime(window.resetsAt, nowMs, locale, t)}
        </p>
      ) : null}
    </div>
  )
}

function formatExtraUsageMoney(
  minor: number,
  { currency, decimalPlaces }: ProviderUsageExtraUsage,
  locale: SupportedUiLocale,
): string {
  const amount = minor / 10 ** decimalPlaces
  try {
    return getCachedNumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: decimalPlaces,
      maximumFractionDigits: decimalPlaces,
    }).format(amount)
  } catch {
    return `${currency} ${amount.toFixed(decimalPlaces)}`
  }
}

function ExtraUsageBlock({
  providerLabel,
  extra,
  stale,
  className,
}: {
  providerLabel: string
  extra: ProviderUsageExtraUsage
  stale: boolean
  className: string
}): React.JSX.Element {
  const { locale, t } = useI18n()
  const used =
    extra.usedMinor === null ? null : formatExtraUsageMoney(extra.usedMinor, extra, locale)
  const limit =
    extra.limitMinor === null ? null : formatExtraUsageMoney(extra.limitMinor, extra, locale)
  const percent =
    extra.limitReached || extra.usedPercent === null ? null : toRemainingPercent(extra.usedPercent)
  const capped = limit !== null && percent !== null
  const summary =
    limit !== null
      ? t('usage.extra.used_of_limit', { used: used ?? '—', limit })
      : used !== null
        ? t('usage.extra.used', { used })
        : percent !== null
          ? t('usage.percent_left', { percent })
          : null
  const screenReaderSummary = extra.limitReached
    ? t('usage.extra.sr_limit_reached', { provider: providerLabel })
    : capped
      ? t('usage.extra.sr_limited', { provider: providerLabel, used: used ?? '—', limit, percent })
      : limit === null && used !== null
        ? t('usage.extra.sr_used', { provider: providerLabel, used })
        : null

  return (
    <div className={`space-y-1 ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-caption leading-snug">
        <span aria-hidden={screenReaderSummary !== null} className="text-tertiary">
          {t('usage.extra.label')}
        </span>
        <div className="ml-auto flex flex-wrap items-baseline justify-end gap-x-1.5 text-right">
          {summary ? (
            <span
              aria-hidden={!extra.limitReached && screenReaderSummary !== null}
              className={`font-medium tabular-nums ${stale ? 'text-tertiary' : 'text-secondary'}`}
            >
              {summary}
            </span>
          ) : null}
          {extra.limitReached ? (
            <span aria-hidden="true" className="text-status-danger-foreground">
              {t('usage.extra.limit_reached')}
            </span>
          ) : null}
        </div>
      </div>
      {capped ? (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
          <UsageRemainingBar remainingPercent={percent} stale={stale} />
          <span
            aria-hidden="true"
            className={`whitespace-nowrap text-right text-caption font-medium leading-none tabular-nums ${valueTextClass(percent, stale)}`}
          >
            {t('usage.percent_left', { percent })}
          </span>
        </div>
      ) : null}
      {screenReaderSummary ? <span className="sr-only">{screenReaderSummary}</span> : null}
    </div>
  )
}

function ProviderUsageSection({
  label,
  snapshot,
  isRefreshing,
  detailed,
  hostOnline,
  nowMs,
  onRefresh,
}: {
  label: string
  snapshot: ProviderUsageSnapshot
  isRefreshing: boolean
  detailed: boolean
  hostOnline: boolean
  nowMs: number
  onRefresh: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const status = effectiveStatus(snapshot, nowMs)
  const stale = status === 'stale'
  const showUsage = shouldShowUsage(snapshot, status)
  const hasQuotaWindows = snapshotWindows(snapshot).some(hasUsageWindow)
  const showWindows = showUsage && (hasQuotaWindows || snapshot.pools?.length || snapshot.message)
  const pending = isUsagePending(snapshot.status)
  const silentLoading = hostOnline && (pending || status === 'idle')

  const cooldownMs = snapshot.cooldownUntil ? Date.parse(snapshot.cooldownUntil) : 0
  const remainingCooldownSeconds =
    Number.isFinite(cooldownMs) && cooldownMs > nowMs ? Math.ceil((cooldownMs - nowMs) / 1000) : 0

  const spinning = hostOnline && (isRefreshing || pending)
  const refreshBlocked =
    !hostOnline || spinning || status === 'close_unconfirmed' || remainingCooldownSeconds > 0

  return (
    <div data-provider-usage={snapshot.provider}>
      <div className="flex min-h-5 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-caption font-medium text-primary">{label}</span>
          {stale ? <span className="text-caption text-tertiary">{t('usage.outdated')}</span> : null}
        </div>
        {detailed ? (
          <button
            type="button"
            className="grid size-6 shrink-0 place-items-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-40"
            aria-label={t('usage.refresh_aria', { provider: label })}
            title={
              remainingCooldownSeconds > 0
                ? t('usage.refresh_cooldown', { seconds: remainingCooldownSeconds })
                : undefined
            }
            disabled={refreshBlocked}
            onClick={onRefresh}
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-3.5 ${spinning ? 'motion-safe:animate-spin' : ''}`}
              strokeWidth={1.75}
            />
          </button>
        ) : null}
      </div>

      {showWindows ? (
        snapshot.pools?.length ? (
          <div className={detailed ? 'mt-1.5 space-y-2' : 'mt-1 space-y-1.5'}>
            {snapshot.pools.map((pool) => {
              const poolLabel = localizePoolLabel(pool, t)
              return (
                <div key={pool.id} className="space-y-1">
                  <p className="truncate text-caption leading-snug text-tertiary">{poolLabel}</p>
                  {hasUsageWindow(pool.fiveHour) ? (
                    <UsageWindowBar
                      providerLabel={`${label} ${poolLabel}`}
                      windowLabel="5h"
                      window={pool.fiveHour}
                      stale={stale}
                      showResetTime={detailed}
                      nowMs={nowMs}
                    />
                  ) : null}
                  {hasUsageWindow(pool.sevenDay) ? (
                    <UsageWindowBar
                      providerLabel={`${label} ${poolLabel}`}
                      windowLabel="7d"
                      window={pool.sevenDay}
                      stale={stale}
                      showResetTime={detailed}
                      nowMs={nowMs}
                    />
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : (
          <div className={detailed ? 'mt-1.5 space-y-1.5' : 'mt-1 space-y-1'}>
            {snapshot.message ? (
              <p className="truncate text-caption leading-snug text-tertiary">{snapshot.message}</p>
            ) : null}
            {hasUsageWindow(snapshot.fiveHour) ? (
              <UsageWindowBar
                providerLabel={label}
                windowLabel="5h"
                window={snapshot.fiveHour}
                stale={stale}
                showResetTime={detailed}
                nowMs={nowMs}
              />
            ) : null}
            {hasUsageWindow(snapshot.sevenDay) ? (
              <UsageWindowBar
                providerLabel={label}
                windowLabel="7d"
                window={snapshot.sevenDay}
                stale={stale}
                showResetTime={detailed}
                nowMs={nowMs}
              />
            ) : null}
          </div>
        )
      ) : showUsage ? null : silentLoading ? (
        <output
          className="mt-1.5 block"
          aria-busy="true"
          aria-label={t('usage.loading_aria', { provider: label })}
        >
          <span
            aria-hidden="true"
            className="block h-1.5 w-full rounded-pill bg-border/85 motion-safe:animate-pulse"
          />
        </output>
      ) : (
        <p className={`mt-1 truncate text-caption leading-snug ${statusToneClass(status)}`}>
          {shortStatusLabel(snapshot, status, t)}
        </p>
      )}
      {showUsage && snapshot.extraUsage?.enabled ? (
        <ExtraUsageBlock
          providerLabel={label}
          extra={snapshot.extraUsage}
          stale={stale}
          className={`${detailed && hasQuotaWindows ? 'mt-2' : 'mt-1.5'}${hasQuotaWindows ? ' border-t border-border/50 pt-1.5' : ''}`}
        />
      ) : null}
    </div>
  )
}

export function ProviderUsagePanel({
  visible,
  activeHost,
  onInteract,
}: {
  visible: boolean
  activeHost?: RemoteActiveHostContext | undefined
  onInteract?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = activeHost?.kind === 'remote'
  const hostKey = isRemoteHost ? activeHost.hostKey : 'local'
  const remoteConnectionState = isRemoteHost ? activeHost.connectionState : 'connected'
  const isRemoteReconnecting =
    isRemoteHost &&
    (remoteConnectionState === 'reconnecting' || remoteConnectionState === 'connecting')
  const isRemoteDisconnected =
    isRemoteHost && !isRemoteReconnecting && remoteConnectionState !== 'connected'
  const hostOnline = !isRemoteHost || remoteConnectionState === 'connected'
  const resolvedRemoteName = isRemoteHost ? activeHost.hostName?.trim() || undefined : undefined
  const hostLabel = isRemoteHost
    ? resolvedRemoteName
      ? t('usage.host.remote', { name: resolvedRemoteName })
      : t('usage.host.remote_fallback')
    : t('usage.host.local')

  const { snapshots, refreshing, nowMs, refresh, sync } = useProviderUsage(
    visible,
    hostKey,
    hostOnline,
  )
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focusPreview, setFocusPreview] = useState(false)
  const [anchorStyle, setAnchorStyle] = useState<PopoverAnchorStyle>()

  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDialogElement>(null)
  const openTimerRef = useRef<number | undefined>(undefined)
  const closeTimerRef = useRef<number | undefined>(undefined)
  const prevStatusesRef = useRef<Record<ProviderUsageProvider, ProviderUsageStatus>>({
    codex: snapshots.codex.status,
    claude: snapshots.claude.status,
    agy: snapshots.agy.status,
  })

  const mode: PopoverMode = !visible
    ? 'closed'
    : pinned
      ? 'detailed'
      : hovered || focusPreview
        ? 'compact'
        : 'closed'
  const isOpen = mode !== 'closed'

  const clearTimers = (): void => {
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
  }

  useEffect(
    () => () => {
      if (openTimerRef.current !== undefined) window.clearTimeout(openTimerRef.current)
      if (closeTimerRef.current !== undefined) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  const closeAll = useEffectEvent((restoreFocus: boolean): void => {
    clearTimers()
    setPinned(false)
    setHovered(false)
    setFocusPreview(false)
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true })
    }
  })

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current) return undefined
    const updatePosition = (): void => {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = mode === 'detailed' ? 260 : 224
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const bottom = Math.max(12, window.innerHeight - rect.top)
      setAnchorStyle({
        width,
        left,
        right: 'auto',
        top: 'auto',
        bottom,
        '--usage-popover-max-height': `max(0px, calc(${window.innerHeight - bottom - 12}px - 0.5rem))`,
      })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [isOpen, mode])

  useEffect(() => {
    if (!isOpen) return undefined
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const active = document.activeElement
      const restore = Boolean(
        active instanceof Node &&
        (popoverRef.current?.contains(active) || triggerRef.current?.contains(active)),
      )
      event.preventDefault()
      closeAll(restore)
    }
    const handlePointerDown = (event: PointerEvent): void => {
      if (!pinned || !(event.target instanceof Node)) return
      if (
        popoverRef.current?.contains(event.target) ||
        triggerRef.current?.contains(event.target)
      ) {
        return
      }
      closeAll(false)
    }
    document.addEventListener('keydown', handleKeyDown, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [isOpen, pinned])

  const refreshIfNeeded = useEffectEvent((includeUnavailable: boolean): void => {
    if (!hostOnline) return
    const now = Date.now()
    for (const { id } of PROVIDERS) {
      const snapshot = snapshots[id]
      if (isUsagePending(snapshot.status)) continue
      const status = effectiveStatus(snapshot, now)
      const cooldownMs = snapshot.cooldownUntil ? Date.parse(snapshot.cooldownUntil) : 0
      const inCooldown = Number.isFinite(cooldownMs) && cooldownMs > now
      if (status === 'close_unconfirmed') {
        sync(id)
        continue
      }
      const eligible =
        status === 'idle' || status === 'stale' || (includeUnavailable && status === 'unavailable')
      if (eligible && !inCooldown) {
        refresh(id)
      }
    }
  })

  const prevHostOnlineRef = useRef(hostOnline)
  useEffect(() => {
    const recoveredOnline = !prevHostOnlineRef.current && hostOnline
    prevHostOnlineRef.current = hostOnline
    if (recoveredOnline && isOpen) {
      refreshIfNeeded(mode === 'detailed')
    }
  }, [hostOnline, isOpen, mode])

  useEffect(() => {
    const prev = prevStatusesRef.current
    const now = Date.now()
    for (const { id } of PROVIDERS) {
      const prevStatus = prev[id]
      const snapshot = snapshots[id]
      const nextStatus = snapshot.status
      prev[id] = nextStatus
      if (!isOpen || !hostOnline) continue
      const recoveredToIdle =
        nextStatus === 'idle' &&
        (prevStatus === 'close_unconfirmed' || prevStatus === 'busy' || prevStatus === 'cancelling')
      if (!recoveredToIdle) continue
      const cooldownMs = snapshot.cooldownUntil ? Date.parse(snapshot.cooldownUntil) : 0
      const inCooldown = Number.isFinite(cooldownMs) && cooldownMs > now
      if (!inCooldown) {
        refresh(id)
      }
    }
  }, [hostOnline, isOpen, refresh, snapshots])

  const handlePointerEnter = useEffectEvent((): void => {
    if (!visible) return
    clearTimers()
    if (pinned || hovered) {
      setHovered(true)
      refreshIfNeeded(false)
      return
    }
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = undefined
      setHovered(true)
      refreshIfNeeded(false)
    }, HOVER_OPEN_DELAY_MS)
  })

  const handlePointerLeave = useEffectEvent((): void => {
    clearTimers()
    if (pinned) {
      setHovered(false)
      return
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined
      setHovered(false)
    }, HOVER_CLOSE_DELAY_MS)
  })

  useEffect(() => {
    const popover = popoverRef.current
    if (!isOpen || !popover) return undefined
    const enter = (): void => handlePointerEnter()
    const leave = (): void => handlePointerLeave()
    popover.addEventListener('mouseenter', enter)
    popover.addEventListener('mouseleave', leave)
    return () => {
      popover.removeEventListener('mouseenter', enter)
      popover.removeEventListener('mouseleave', leave)
    }
  }, [isOpen])

  const handleTriggerClick = (): void => {
    onInteract?.()
    clearTimers()
    if (pinned) {
      setPinned(false)
      setHovered(false)
      setFocusPreview(false)
      return
    }
    setPinned(true)
    setHovered(false)
    setFocusPreview(false)
    refreshIfNeeded(true)
  }

  const dotTone = badgeDotTone(snapshots, nowMs)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="flex min-h-9 w-full items-center gap-group rounded-xl px-group py-2 text-left text-body font-medium text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus data-[active=true]:bg-surface-raised data-[active=true]:text-primary"
        aria-label={t('usage.trigger')}
        aria-haspopup="dialog"
        aria-expanded={mode === 'detailed'}
        data-active={isOpen}
        data-usage-trigger
        onMouseEnter={() => handlePointerEnter()}
        onMouseLeave={() => handlePointerLeave()}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) {
            setFocusPreview(true)
            refreshIfNeeded(false)
          }
        }}
        onBlur={(event) => {
          const next = event.relatedTarget
          if (next instanceof Node && popoverRef.current?.contains(next)) return
          setFocusPreview(false)
        }}
        onClick={handleTriggerClick}
      >
        <Gauge aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
        <span className="truncate">{t('usage.trigger')}</span>
        {dotTone ? (
          <span
            aria-hidden="true"
            className={`ml-auto size-1.5 shrink-0 rounded-pill ${dotTone === 'danger' ? 'bg-status-danger' : 'bg-status-warning'}`}
          />
        ) : null}
      </button>

      {isOpen && anchorStyle
        ? createPortal(
            <dialog
              open
              ref={popoverRef}
              aria-label={t('usage.trigger')}
              data-provider-usage-popover={mode}
              className="fixed z-50 m-0 border-0 bg-transparent p-0 pb-2 text-inherit"
              style={anchorStyle}
              onBlurCapture={(event) => {
                if (pinned) return
                const next = event.relatedTarget
                if (
                  next instanceof Node &&
                  (popoverRef.current?.contains(next) || triggerRef.current?.contains(next))
                ) {
                  return
                }
                setFocusPreview(false)
              }}
            >
              <ScrollArea
                axis="y"
                inset="compact"
                className={`max-h-[var(--usage-popover-max-height)] rounded-panel border border-border bg-menu-surface text-primary shadow-popover ${
                  mode === 'detailed' ? 'p-3' : 'p-2.5'
                }`}
                viewportClassName={mode === 'detailed' ? 'space-y-2.5' : 'space-y-2'}
              >
                <div
                  data-provider-usage-host={hostKey}
                  className="flex min-w-0 items-center justify-between gap-2 border-b border-border/70 pb-2"
                >
                  <div className="flex min-w-0 items-center gap-1.5" title={hostLabel}>
                    {isRemoteHost ? (
                      <Monitor
                        aria-hidden="true"
                        className={`size-3.5 shrink-0 ${
                          isRemoteReconnecting
                            ? 'text-focus pact-globe-breathe'
                            : isRemoteDisconnected
                              ? 'text-tertiary opacity-65'
                              : 'text-secondary'
                        }`}
                        strokeWidth={1.75}
                      />
                    ) : (
                      <Laptop
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-tertiary"
                        strokeWidth={1.75}
                      />
                    )}
                    <span
                      className={`truncate text-caption font-medium ${
                        isRemoteDisconnected ? 'text-tertiary' : 'text-secondary'
                      }`}
                    >
                      {hostLabel}
                    </span>
                  </div>
                  {isRemoteReconnecting ? (
                    <span className="shrink-0 text-caption text-focus">
                      {t('usage.host.reconnecting')}
                    </span>
                  ) : isRemoteDisconnected ? (
                    <span className="shrink-0 text-caption text-tertiary">
                      {t('usage.host.offline')}
                    </span>
                  ) : null}
                </div>
                {PROVIDERS.map(({ id, label }, index) => (
                  <div
                    key={id}
                    className={index > 0 ? 'border-t border-border/70 pt-2' : undefined}
                  >
                    <ProviderUsageSection
                      label={label}
                      snapshot={snapshots[id]}
                      isRefreshing={refreshing[id]}
                      detailed={mode === 'detailed'}
                      hostOnline={hostOnline}
                      nowMs={nowMs}
                      onRefresh={() => refresh(id)}
                    />
                  </div>
                ))}
              </ScrollArea>
            </dialog>,
            document.body,
          )
        : null}
    </>
  )
}
