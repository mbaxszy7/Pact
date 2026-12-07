import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type CollaborationSession,
  type RoleContextUsage,
  type RoleSessionUsageTotals,
  type SessionUsageSnapshot,
} from '@pact/contracts'

import type { ConversationComposerMention } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { hidePopoverSafely, speakerDotClass } from './conversation-view-helpers'

const RING_RADIUS = 6.5
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/** Pure locale-independent compact token formatting (`840`, `4.2k`, `148k`, `1.2m`). */
export function formatCompactTokens(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens))
  if (safe < 1_000) return String(safe)
  if (safe < 100_000) {
    const k = safe / 1_000
    const rounded = Math.round(k * 10) / 10
    return Number.isInteger(rounded) ? `${rounded}k` : `${rounded.toFixed(1)}k`
  }
  if (safe < 1_000_000) {
    return `${Math.round(safe / 1_000)}k`
  }
  const m = safe / 1_000_000
  const rounded = Math.round(m * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}m` : `${rounded.toFixed(1)}m`
}

/** Pure locale-independent compact run duration (`420ms`, `6.2s`, `1m 12s`). */
export function formatCompactDuration(durationMs: number): string | undefined {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return undefined
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`
  if (durationMs < 59_950) {
    const rounded = Math.round(durationMs / 100) / 10
    return `${rounded.toFixed(1)}s`
  }
  const wholeSeconds = Math.round(durationMs / 1_000)
  const minutes = Math.floor(wholeSeconds / 60)
  const seconds = wholeSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function effectiveWorkTokens(row: RoleSessionUsageTotals): number {
  return row.inputTokens + row.outputTokens + row.cacheWriteTokens
}

function cacheHitPercent(row: RoleSessionUsageTotals): number | undefined {
  if (row.cacheReadTokens <= 0) return undefined
  const denom = row.inputTokens + row.cacheReadTokens + row.cacheWriteTokens
  if (denom <= 0) return undefined
  return Math.min(99, Math.max(1, Math.round((row.cacheReadTokens / denom) * 100)))
}

function usageTierTone(percent: number | undefined): {
  readonly text: string
  readonly stroke: string
  readonly bar: string
} {
  if (percent === undefined) {
    return {
      text: 'text-secondary',
      stroke: 'stroke-focus',
      bar: 'bg-focus',
    }
  }
  if (percent >= 85) {
    return {
      text: 'text-danger',
      stroke: 'stroke-danger',
      bar: 'bg-danger',
    }
  }
  if (percent >= 70) {
    return {
      text: 'text-status-warning-foreground',
      stroke: 'stroke-status-warning',
      bar: 'bg-status-warning',
    }
  }
  return {
    text: 'text-secondary',
    stroke: 'stroke-focus',
    bar: 'bg-focus',
  }
}

export function useSessionUsage({
  session,
  isSideChat,
  latestRun,
  activeRun,
  composerMention,
}: {
  session: CollaborationSession
  isSideChat: boolean
  latestRun?: AgentRun | undefined
  activeRun?: AgentRun | undefined
  composerMention?: ConversationComposerMention | undefined
}): {
  readonly usage: SessionUsageSnapshot | undefined
  readonly targetRoleId: string
  readonly refresh: () => void
} {
  const [usageState, setUsageState] = useState<
    { sessionId: string; snapshot: SessionUsageSnapshot } | undefined
  >()
  const requestSeqRef = useRef(0)

  const refresh = useCallback(() => {
    if (typeof window === 'undefined' || !window.pact?.getSessionUsage) return
    const requestedSessionId = session.id
    const seq = ++requestSeqRef.current
    void (async () => {
      try {
        const result = await window.pact.getSessionUsage?.({ sessionId: requestedSessionId })
        if (!result || requestSeqRef.current !== seq) return
        if (result.ok && result.value.sessionId === requestedSessionId) {
          setUsageState({ sessionId: requestedSessionId, snapshot: result.value })
        }
      } catch {
        // Best-effort observability read; never interrupt the conversation view.
      }
    })()
  }, [session.id])

  const refreshKey = `${session.id}:${latestRun?.id ?? ''}:${latestRun?.status ?? ''}:${latestRun?.updatedAt ?? ''}:${activeRun?.usage?.contextUsedTokens ?? ''}:${activeRun?.usage?.inputTokens ?? ''}`
  useEffect(() => {
    if (refreshKey.length > 0) refresh()
  }, [refresh, refreshKey])

  const targetRoleId = (() => {
    if (isSideChat) return LEAD_ROLE_ID
    if (composerMention?.route.type === 'role') {
      const mentionSlug = composerMention.route.roleSlug
      const target = session.settings.roles.find(
        (role) => !role.retiredAt && role.slug === mentionSlug,
      )
      if (target && target.capability === 'write') return target.id
    }
    return LEAD_ROLE_ID
  })()

  return {
    usage: usageState?.sessionId === session.id ? usageState.snapshot : undefined,
    targetRoleId,
    refresh,
  }
}

export function SessionUsageControl({
  sessionId,
  usage,
  targetRoleId,
  isSideChat,
  visible = true,
  onRefresh,
  onForkLatest,
}: {
  sessionId: string
  usage?: SessionUsageSnapshot | undefined
  targetRoleId: string
  isSideChat: boolean
  visible?: boolean | undefined
  onRefresh?: (() => void) | undefined
  onForkLatest?: (() => void) | undefined
}): React.JSX.Element | null {
  const targetContext: RoleContextUsage | undefined = usage?.roleContexts.find(
    (entry) => entry.roleId === targetRoleId,
  )
  const hasAnyTotals =
    usage?.roleTotals.some((row) => effectiveWorkTokens(row) > 0 || row.cacheReadTokens > 0) ??
    false
  // If composer targets a specific writable role that has not run yet, stay quiet until data exists.
  if (!usage || (!targetContext && (targetRoleId !== LEAD_ROLE_ID || !hasAnyTotals))) {
    return null
  }
  return (
    <SessionUsageControlContent
      key={`${sessionId}:${targetRoleId}`}
      sessionId={sessionId}
      usage={usage}
      targetContext={targetContext}
      isSideChat={isSideChat}
      visible={visible}
      onRefresh={onRefresh}
      onForkLatest={onForkLatest}
    />
  )
}

function SessionUsageControlContent({
  sessionId,
  usage,
  targetContext,
  isSideChat,
  visible,
  onRefresh,
  onForkLatest,
}: {
  sessionId: string
  usage: SessionUsageSnapshot
  targetContext: RoleContextUsage | undefined
  isSideChat: boolean
  visible: boolean
  onRefresh?: (() => void) | undefined
  onForkLatest?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const popoverId = `session-usage-${useId()}-${sessionId}`
  const anchorName = `--usage-${sessionId.slice(0, 8)}`
  const popoverRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    if (!visible) {
      hidePopoverSafely(popoverRef.current)
    }
  }, [visible])

  const percent =
    targetContext && targetContext.contextWindowTokens && targetContext.contextWindowTokens > 0
      ? Math.min(
          100,
          Math.round((targetContext.contextUsedTokens / targetContext.contextWindowTokens) * 100),
        )
      : undefined
  const tone = usageTierTone(percent)
  const dashOffset =
    percent !== undefined
      ? RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, percent)) / 100)
      : RING_CIRCUMFERENCE * 0.72

  const totalEffectiveTokens = usage.roleTotals.reduce(
    (sum, row) => sum + effectiveWorkTokens(row),
    0,
  )
  const capsuleLabel =
    percent !== undefined
      ? `${percent}%`
      : targetContext
        ? formatCompactTokens(targetContext.contextUsedTokens)
        : formatCompactTokens(totalEffectiveTokens)

  const contextRoleLabel = targetContext
    ? targetContext.roleId === LEAD_ROLE_ID
      ? t('conversation.role.lead')
      : `@${targetContext.roleSlug}`
    : t('conversation.role.lead')

  const showNearLimit = percent !== undefined && percent >= 80
  const sortedTotals = [...usage.roleTotals].toSorted((a, b) => {
    if (a.roleId === LEAD_ROLE_ID && b.roleId !== LEAD_ROLE_ID) return -1
    if (b.roleId === LEAD_ROLE_ID && a.roleId !== LEAD_ROLE_ID) return 1
    return effectiveWorkTokens(b) - effectiveWorkTokens(a)
  })

  return (
    <>
      <button
        type="button"
        popoverTarget={popoverId}
        style={{ anchorName }}
        data-pact-usage-capsule
        aria-label={t('conversation.usage.trigger_aria', { summary: capsuleLabel })}
        aria-expanded={expanded}
        aria-haspopup="dialog"
        className={`pact-pressable inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 font-mono text-caption tabular-nums transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${tone.text}`}
      >
        <svg aria-hidden="true" viewBox="0 0 18 18" className="size-3.5 shrink-0 -rotate-90">
          <circle
            cx="9"
            cy="9"
            r={RING_RADIUS}
            fill="none"
            className="stroke-border-strong"
            strokeWidth="2"
          />
          <circle
            cx="9"
            cy="9"
            r={RING_RADIUS}
            fill="none"
            className={tone.stroke}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
          />
        </svg>
        <span>{capsuleLabel}</span>
      </button>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        data-pact-usage-popover
        aria-label={t('conversation.usage.popover_aria')}
        onBeforeToggle={(event) => {
          const nextOpen = event.newState === 'open'
          setExpanded(nextOpen)
          if (nextOpen) onRefresh?.()
        }}
        style={{
          positionAnchor: anchorName,
          right: 'anchor(right)',
          bottom: 'anchor(top)',
          top: 'auto',
          left: 'auto',
          margin: '0 0 8px',
          width: 'min(304px, calc(100vw - 32px))',
          maxHeight: 'calc(100dvh - 96px)',
        }}
        className="pact-composer-popover flex flex-col gap-2.5 overflow-y-auto p-3 text-caption"
      >
        {targetContext ? (
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-medium text-primary">
                {t('conversation.usage.context_title', { role: contextRoleLabel })}
              </span>
              <span className={`shrink-0 font-mono font-medium tabular-nums ${tone.text}`}>
                {targetContext.contextWindowTokens && percent !== undefined
                  ? `${formatCompactTokens(targetContext.contextUsedTokens)} / ${formatCompactTokens(targetContext.contextWindowTokens)} · ${percent}%`
                  : t('conversation.usage.used_only', {
                      used: formatCompactTokens(targetContext.contextUsedTokens),
                    })}
              </span>
            </div>

            {targetContext.contextWindowTokens && percent !== undefined ? (
              <div className="relative mt-2 h-[3px] w-full rounded-full bg-border-strong">
                <div
                  className={`h-full rounded-full transition-[width] duration-150 ${tone.bar}`}
                  style={{ width: `${percent}%` }}
                />
                <span
                  title={t('conversation.usage.compaction_tick_title')}
                  className="pointer-events-none absolute -top-[3px] left-[80%] h-[9px] w-[1.5px] bg-primary/55"
                />
              </div>
            ) : null}

            {targetContext.compactedRecently ? (
              <p className="mt-1.5 text-[11px] text-status-ready-foreground">
                {t('conversation.usage.compacted')}
              </p>
            ) : null}

            {showNearLimit ? (
              <div className="mt-2 flex items-center justify-between gap-2 text-status-warning-foreground">
                <span className="font-medium">{t('conversation.usage.near_limit')}</span>
                {!isSideChat && onForkLatest ? (
                  <button
                    type="button"
                    onClick={() => {
                      hidePopoverSafely(popoverRef.current)
                      onForkLatest()
                    }}
                    className="cursor-pointer font-medium underline hover:opacity-85 focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    {t('conversation.usage.fork_session')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {sortedTotals.length > 0 ? (
          <div
            className={
              targetContext
                ? 'flex flex-col gap-2 border-t border-border pt-2.5'
                : 'flex flex-col gap-2'
            }
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-primary">
                {t('conversation.usage.roles_heading')}
              </span>
              <span className="font-mono text-tertiary tabular-nums">
                {formatCompactTokens(totalEffectiveTokens)}
              </span>
            </div>

            {totalEffectiveTokens > 0 ? (
              <div
                aria-hidden="true"
                className="flex h-[5px] w-full gap-[2px] overflow-hidden rounded-full bg-surface-muted"
              >
                {sortedTotals.map((row) => {
                  const rowWork = effectiveWorkTokens(row)
                  if (rowWork <= 0) return null
                  const share = Math.max(2, (rowWork / totalEffectiveTokens) * 100)
                  return (
                    <div
                      key={row.roleId}
                      className={speakerDotClass(row.agentId)}
                      style={{ width: `${share}%` }}
                    />
                  )
                })}
              </div>
            ) : null}

            <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto pr-0.5">
              {sortedTotals.map((row) => {
                const rowWork = effectiveWorkTokens(row)
                const cachedPct = cacheHitPercent(row)
                const label =
                  row.roleId === LEAD_ROLE_ID ? t('conversation.role.lead') : `@${row.roleSlug}`
                return (
                  <div
                    key={row.roleId}
                    data-pact-usage-role-row={row.roleId}
                    className="flex items-center justify-between gap-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-primary">
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${speakerDotClass(row.agentId)}`}
                      />
                      <span className="truncate">{label}</span>
                      <span className="shrink-0 text-[11px] text-tertiary tabular-nums">
                        {t('conversation.usage.runs_count', { count: row.runCount })}
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-secondary tabular-nums">
                      {formatCompactTokens(rowWork)}
                      {cachedPct !== undefined ? (
                        <>
                          {' · '}
                          <span className="text-status-ready-foreground">
                            {t('conversation.usage.cache_hit', { percent: cachedPct })}
                          </span>
                        </>
                      ) : null}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
