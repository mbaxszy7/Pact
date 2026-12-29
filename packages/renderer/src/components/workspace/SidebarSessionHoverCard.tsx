import {
  CircleAlert,
  CircleCheck,
  CirclePause,
  FolderClosed,
  GitBranch,
  Globe,
  LoaderCircle,
  RefreshCw,
  Reply,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import type {
  CollaborationSession,
  RuntimeAgentId,
  SessionActivity,
  SessionGroup,
  SupportedUiLocale,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { MAX_AGENT_RUN_ATTEMPTS } from '@pact/contracts'
import { getCachedDateTimeFormat } from '@pact/i18n/renderer'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { useCoarsePointer } from './sidebar-row-primitives'

const COLD_OPEN_DELAY_MS = 180
const CLOSE_GRACE_MS = 90
const WARM_HANDOFF_MS = 140
const UNMOUNT_AFTER_CLOSE_MS = WARM_HANDOFF_MS
const CARD_GAP_X = 10
const CARD_PREFERRED_WIDTH = 280
const CARD_MIN_AVAILABLE_WIDTH = 220
const VIEWPORT_MARGIN = 12
const FALLBACK_CARD_HEIGHT = 176

export interface SidebarHoverSessionTarget {
  readonly key: string
  readonly session: CollaborationSession
  readonly projectName: string
  readonly hostName?: string | undefined
  readonly group?: SessionGroup | undefined
  readonly isPinned: boolean
  readonly selected: boolean
}

export interface SidebarSessionHoverHandlers {
  readonly enabled: boolean
  readonly onRowPointerEnter: (
    anchorEl: HTMLElement,
    target: SidebarHoverSessionTarget,
    pointerType?: string,
  ) => void
  readonly onRowPointerLeave: (key: string) => void
  readonly dismissImmediate: () => void
}

export interface SidebarSessionHoverController extends SidebarSessionHoverHandlers {
  readonly activeTarget: SidebarHoverSessionTarget | undefined
  readonly open: boolean
  readonly glide: boolean
  readonly coords: { readonly left: number; readonly top: number; readonly width: number }
  readonly cardRef: React.RefObject<HTMLDivElement | null>
  readonly syncCardPosition: () => void
}

const AGENT_NAMES: Record<RuntimeAgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
}

const AGENT_SHORT_NAMES: Record<RuntimeAgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
}

const AGENT_DOT_CLASS: Record<RuntimeAgentId, string> = {
  claude: 'bg-speaker-claude-foreground',
  codex: 'bg-speaker-codex-foreground',
  agy: 'bg-speaker-agy-foreground',
}

const ACTIVITY_ICONS = {
  agent_working: LoaderCircle,
  recovering: RefreshCw,
  waiting_for_user: Reply,
  error: CircleAlert,
  interrupted: CirclePause,
  paused: CirclePause,
  completed: CircleCheck,
} as const

const ACTIVITY_PILL_TONES: Record<Exclude<SessionActivity['state'], 'idle'>, string> = {
  agent_working: 'bg-status-ready-muted text-status-ready-foreground',
  completed: 'bg-status-ready-muted text-status-ready-foreground',
  waiting_for_user: 'bg-status-info-muted text-status-info-foreground',
  error: 'bg-status-danger-muted text-status-danger-foreground',
  recovering: 'bg-status-warning-muted text-status-warning-foreground',
  interrupted: 'bg-status-warning-muted text-status-warning-foreground',
  paused: 'bg-status-warning-muted text-status-warning-foreground',
}

function formatHoverRelativeTime(
  iso: string | undefined,
  locale: SupportedUiLocale,
  t: I18nRuntime['t'],
): string {
  if (!iso) return ''
  const timestamp = Date.parse(iso)
  if (!Number.isFinite(timestamp)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return t('nav.hover_card.time_just_now')
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('nav.hover_card.time_minutes_ago', { count: diffMin })
  const diffHours = Math.floor(diffMin / 60)
  if (diffHours < 24) return t('nav.hover_card.time_hours_ago', { count: diffHours })
  const diffDays = Math.floor(diffHours / 24)
  if (diffDays === 1) return t('nav.hover_card.time_yesterday')
  if (diffDays < 7) return t('nav.hover_card.time_days_ago', { count: diffDays })
  return getCachedDateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(timestamp)
}

function computeHoverCardCoords(
  navEl: HTMLElement | null,
  anchorEl: HTMLElement | null,
  cardHeight: number,
): { left: number; top: number; width: number } | undefined {
  if (typeof window === 'undefined' || !navEl || !anchorEl || !anchorEl.isConnected) {
    return undefined
  }
  const navRect = navEl.getBoundingClientRect()
  const rowRect = anchorEl.getBoundingClientRect()
  if (navRect.width <= 0 || rowRect.height <= 0) return undefined
  const left = Math.round(navRect.right + CARD_GAP_X)
  const availableWidth = window.innerWidth - left - VIEWPORT_MARGIN
  if (availableWidth < CARD_MIN_AVAILABLE_WIDTH) return undefined
  const width = Math.min(CARD_PREFERRED_WIDTH, availableWidth)
  const measuredHeight = Math.max(80, cardHeight || FALLBACK_CARD_HEIGHT)
  const desiredTop = Math.round(rowRect.top - 8)
  const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - measuredHeight - VIEWPORT_MARGIN)
  const top = Math.max(VIEWPORT_MARGIN, Math.min(desiredTop, maxTop))
  return { left, top, width }
}

export function useSidebarSessionHoverCard(options: {
  readonly navContainerRef: React.RefObject<HTMLElement | null>
  readonly suppressed: boolean
  readonly resolveLatestTarget?:
    | ((target: SidebarHoverSessionTarget) => SidebarHoverSessionTarget | undefined)
    | undefined
}): SidebarSessionHoverController {
  const { navContainerRef, suppressed, resolveLatestTarget } = options
  const coarsePointer = useCoarsePointer()
  const enabled = !coarsePointer

  const [mountedTarget, setMountedTarget] = useState<SidebarHoverSessionTarget>()
  const [open, setOpen] = useState(false)
  const [glide, setGlide] = useState(false)
  const [coords, setCoords] = useState<{ left: number; top: number; width: number }>({
    left: 0,
    top: 0,
    width: CARD_PREFERRED_WIDTH,
  })

  const cardRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  const hoveredKeyRef = useRef<string | undefined>(undefined)
  const openRef = useRef(false)
  const warmUntilRef = useRef(0)
  const openTimerRef = useRef<number | undefined>(undefined)
  const closeTimerRef = useRef<number | undefined>(undefined)
  const unmountTimerRef = useRef<number | undefined>(undefined)

  const clearTimers = useCallback((): void => {
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = undefined
    }
    if (unmountTimerRef.current !== undefined) {
      window.clearTimeout(unmountTimerRef.current)
      unmountTimerRef.current = undefined
    }
  }, [])

  const dismissImmediate = useCallback((): void => {
    clearTimers()
    hoveredKeyRef.current = undefined
    anchorRef.current = null
    warmUntilRef.current = 0
    openRef.current = false
    setOpen(false)
    setGlide(false)
    setMountedTarget(undefined)
  }, [clearTimers])

  const syncCardPosition = useCallback((): void => {
    const next = computeHoverCardCoords(
      navContainerRef.current,
      anchorRef.current,
      cardRef.current?.offsetHeight ?? FALLBACK_CARD_HEIGHT,
    )
    if (!next) {
      dismissImmediate()
      return
    }
    setCoords((previous) =>
      previous.left === next.left && previous.top === next.top && previous.width === next.width
        ? previous
        : next,
    )
  }, [dismissImmediate, navContainerRef])

  const activeTarget = useMemo(() => {
    if (!enabled || suppressed || !mountedTarget) return undefined
    return resolveLatestTarget ? resolveLatestTarget(mountedTarget) : mountedTarget
  }, [enabled, mountedTarget, resolveLatestTarget, suppressed])

  useEffect(() => {
    if (!enabled || suppressed || (mountedTarget !== undefined && activeTarget === undefined)) {
      clearTimers()
      hoveredKeyRef.current = undefined
      anchorRef.current = null
      warmUntilRef.current = 0
      openRef.current = false
    }
  }, [activeTarget, clearTimers, enabled, mountedTarget, suppressed])

  useEffect(() => {
    const handleWindowChange = (): void => dismissImmediate()
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && (openRef.current || openTimerRef.current !== undefined)) {
        dismissImmediate()
      }
    }
    window.addEventListener('blur', handleWindowChange)
    window.addEventListener('resize', handleWindowChange)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('blur', handleWindowChange)
      window.removeEventListener('resize', handleWindowChange)
      window.removeEventListener('keydown', handleKeyDown, true)
      clearTimers()
    }
  }, [clearTimers, dismissImmediate])

  const onRowPointerEnter = useCallback(
    (anchorEl: HTMLElement, target: SidebarHoverSessionTarget, pointerType?: string): void => {
      if (!enabled || suppressed || pointerType === 'touch') return
      clearTimers()
      hoveredKeyRef.current = target.key
      anchorRef.current = anchorEl

      const nextCoords = computeHoverCardCoords(
        navContainerRef.current,
        anchorEl,
        cardRef.current?.offsetHeight ?? FALLBACK_CARD_HEIGHT,
      )
      if (!nextCoords) {
        dismissImmediate()
        return
      }

      const now = performance.now()
      const isWarm = openRef.current || now < warmUntilRef.current
      if (isWarm) {
        const shouldGlide = openRef.current
        setGlide(shouldGlide)
        setCoords(nextCoords)
        setMountedTarget(target)
        openRef.current = true
        setOpen(true)
        return
      }

      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = undefined
        if (hoveredKeyRef.current !== target.key || !anchorEl.isConnected) return
        const freshCoords = computeHoverCardCoords(
          navContainerRef.current,
          anchorEl,
          cardRef.current?.offsetHeight ?? FALLBACK_CARD_HEIGHT,
        )
        if (!freshCoords) return
        setGlide(false)
        setCoords(freshCoords)
        setMountedTarget(target)
        openRef.current = true
        setOpen(true)
      }, COLD_OPEN_DELAY_MS)
    },
    [clearTimers, dismissImmediate, enabled, navContainerRef, suppressed],
  )

  const onRowPointerLeave = useCallback((key: string): void => {
    if (hoveredKeyRef.current !== key) return
    hoveredKeyRef.current = undefined
    if (openTimerRef.current !== undefined) {
      window.clearTimeout(openTimerRef.current)
      openTimerRef.current = undefined
    }
    if (!openRef.current) {
      setGlide(false)
      setMountedTarget(undefined)
      return
    }
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current)
    }
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined
      if (hoveredKeyRef.current !== undefined) return
      warmUntilRef.current = performance.now() + WARM_HANDOFF_MS
      openRef.current = false
      setOpen(false)
      unmountTimerRef.current = window.setTimeout(() => {
        unmountTimerRef.current = undefined
        if (!openRef.current && hoveredKeyRef.current === undefined) {
          setGlide(false)
          setMountedTarget(undefined)
        }
      }, UNMOUNT_AFTER_CLOSE_MS)
    }, CLOSE_GRACE_MS)
  }, [])

  return {
    enabled,
    activeTarget,
    open: Boolean(activeTarget) && open,
    glide: Boolean(activeTarget) && glide,
    coords,
    cardRef,
    syncCardPosition,
    onRowPointerEnter,
    onRowPointerLeave,
    dismissImmediate,
  }
}

function renderStatusPill(
  session: CollaborationSession,
  selected: boolean,
  t: I18nRuntime['t'],
): React.JSX.Element | null {
  const { activity, hasUnread } = session
  if (activity.state === 'idle') {
    if (selected || !hasUnread) return null
    return (
      <div className="flex items-center">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-status-info-muted px-2 py-0.5 text-caption font-medium text-status-info-foreground">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-focus" />
          <span>{t('nav.activity.new_reply')}</span>
        </span>
      </div>
    )
  }

  const agent =
    (activity.agentId ? AGENT_NAMES[activity.agentId] : undefined) ??
    t('nav.activity.agent_generic')
  const labelByState: Record<Exclude<SessionActivity['state'], 'idle'>, string> = {
    agent_working: t('nav.activity.working', { agent }),
    recovering: activity.attemptCount
      ? t('nav.activity.recovering_attempt', {
          agent,
          attempt: activity.attemptCount,
          max: MAX_AGENT_RUN_ATTEMPTS,
        })
      : t('nav.activity.recovering', { agent }),
    waiting_for_user: t('nav.activity.waiting_for_user'),
    error: t('nav.activity.error', { agent }),
    interrupted: t('nav.activity.interrupted', { agent }),
    paused: t('nav.activity.paused'),
    completed: t('nav.activity.completed'),
  }
  const Icon = ACTIVITY_ICONS[activity.state]
  const spinClass =
    activity.state === 'agent_working'
      ? ' animate-spin'
      : activity.state === 'recovering'
        ? ' session-activity-spin'
        : ''

  return (
    <div className="flex items-center">
      <span
        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-caption font-medium ${ACTIVITY_PILL_TONES[activity.state]}`}
      >
        <Icon aria-hidden="true" className={`size-3 shrink-0${spinClass}`} strokeWidth={1.9} />
        <span className="truncate">{labelByState[activity.state]}</span>
      </span>
    </div>
  )
}

export function SidebarSessionHoverCardPortal(props: {
  readonly controller: SidebarSessionHoverController
}): React.JSX.Element | null {
  const { controller } = props
  const { activeTarget, open, glide, coords, cardRef, syncCardPosition } = controller
  const { locale, t } = useI18n()

  useLayoutEffect(() => {
    if (!activeTarget || !open) return
    syncCardPosition()
  }, [activeTarget, open, syncCardPosition])

  if (!activeTarget || typeof document === 'undefined') return null

  const { session, projectName, hostName, group, isPinned, selected } = activeTarget
  const title = resolveDisplayTitle(session.title, session.titlePlaceholderKind, t)
  const promptPreview = session.latestUserPromptPreview
  const lead = session.settings.lead
  const leadCli = AGENT_SHORT_NAMES[lead.agentId]
  const leadModel = lead.model?.trim() || t('nav.hover_card.default_model')
  const leadEffort = lead.effort?.trim()
  const leadSummary = leadEffort
    ? `${leadCli} · ${leadModel} · ${leadEffort}`
    : `${leadCli} · ${leadModel}`
  const specialistCount = session.settings.roles.filter((role) => !role.retiredAt).length
  const roleCountLabel =
    specialistCount > 0
      ? specialistCount === 1
        ? t('nav.hover_card.role_count_one', { count: specialistCount })
        : t('nav.hover_card.role_count_other', { count: specialistCount })
      : undefined
  const worktree = session.worktree
  const worktreeMerged = Boolean(worktree?.mergedAt)
  const worktreeMissing = worktree?.status === 'missing'
  const relativeTime = formatHoverRelativeTime(session.updatedAt, locale, t)
  const scopeLabel = hostName ? `${hostName} / ${projectName}` : projectName
  const statusPill = renderStatusPill(session, selected, t)

  return createPortal(
    <div
      className="pact-session-hover-card-shell"
      data-pact-session-hover-shell
      data-glide={glide ? 'true' : 'false'}
      style={{
        width: coords.width,
        transform: `translate3d(${coords.left}px, ${coords.top}px, 0)`,
      }}
      aria-hidden="true"
    >
      <div
        ref={cardRef}
        className="pact-session-hover-card space-y-2"
        data-pact-session-hover-card
        data-open={open ? 'true' : 'false'}
        data-session-id={session.id}
      >
        {statusPill}
        <div className="line-clamp-3 break-words text-[13.5px] leading-[19px] font-medium text-primary">
          {title}
        </div>

        {promptPreview ? (
          <div className="pact-session-hover-prompt px-2.5 py-1.5" data-pact-session-hover-prompt>
            <p className="m-0 line-clamp-2 break-words text-caption leading-[17px] text-primary/90">
              {promptPreview}
            </p>
          </div>
        ) : null}

        <div className="space-y-1.5 pt-0.5">
          <div className="flex items-center justify-between gap-2 text-caption">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={`size-2 shrink-0 rounded-full ${AGENT_DOT_CLASS[lead.agentId]}`}
              />
              <span className="truncate text-secondary">{leadSummary}</span>
            </span>
            {roleCountLabel ? (
              <span className="shrink-0 rounded-full bg-surface-muted px-1.5 py-0.5 text-caption text-secondary">
                {roleCountLabel}
              </span>
            ) : null}
          </div>

          {worktree ? (
            <div
              className="flex items-center justify-between gap-2 rounded-control bg-surface-muted px-2 py-1 font-mono text-caption text-secondary"
              data-pact-session-hover-worktree
            >
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                <GitBranch
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-focus"
                  strokeWidth={1.9}
                />
                <span className="truncate">
                  {worktree.branchName} → {worktree.baseRef}
                </span>
              </span>
              {worktreeMissing ? (
                <span className="shrink-0 rounded-full bg-status-warning-muted px-1.5 py-0.5 font-sans text-caption text-status-warning-foreground">
                  {t('nav.hover_card.worktree_missing')}
                </span>
              ) : worktreeMerged ? (
                <span className="shrink-0 rounded-full bg-status-ready-muted px-1.5 py-0.5 font-sans text-caption text-status-ready-foreground">
                  {t('nav.hover_card.worktree_merged')}
                </span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border pt-2 text-caption text-tertiary tabular-nums">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            {hostName ? (
              <Globe
                aria-hidden="true"
                className="size-3.5 shrink-0 text-focus"
                strokeWidth={1.75}
              />
            ) : (
              <FolderClosed aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
            )}
            <span className="truncate">{scopeLabel}</span>
            {group ? (
              <span
                className="inline-flex min-w-0 shrink items-center gap-1 truncate"
                data-group-color={group.color}
              >
                <span
                  aria-hidden="true"
                  className="pact-nav-group-dot size-1.5 shrink-0 rounded-full"
                />
                <span className="truncate">{group.name}</span>
              </span>
            ) : isPinned ? (
              <span className="shrink-0">· {t('nav.hover_card.pinned')}</span>
            ) : null}
          </span>
          {relativeTime ? <span className="shrink-0">{relativeTime}</span> : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
