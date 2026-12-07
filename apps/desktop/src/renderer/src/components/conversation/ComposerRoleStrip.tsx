import { ChevronDown, Pencil } from 'lucide-react'
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { LEAD_ROLE_ID, type RuntimeAgentId, type SessionSettings } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { hidePopoverSafely, speakerDotClass } from './conversation-view-helpers'

export interface ComposerRoleSummary {
  readonly id: string
  readonly label: string
  readonly agentId: RuntimeAgentId
  readonly cliShort: string
  readonly modelLabel: string
}

const ITEM_GAP_PX = 16
const OVERFLOW_RESERVE_PX = 56

function shortCliName(agentId: RuntimeAgentId): string {
  if (agentId === 'claude') return 'Claude'
  if (agentId === 'codex') return 'Codex'
  return 'Antigravity'
}

export function buildComposerRoleSummaries(
  settings: SessionSettings,
  labels: { readonly lead: string; readonly defaultModel: string },
): ComposerRoleSummary[] {
  const items: ComposerRoleSummary[] = [
    {
      id: LEAD_ROLE_ID,
      label: labels.lead,
      agentId: settings.lead.agentId,
      cliShort: shortCliName(settings.lead.agentId),
      modelLabel: settings.lead.model ?? labels.defaultModel,
    },
  ]
  for (const role of settings.roles) {
    if (role.retiredAt) continue
    items.push({
      id: role.id,
      label: `@${role.slug}`,
      agentId: role.agentId,
      cliShort: shortCliName(role.agentId),
      modelLabel: role.model ?? labels.defaultModel,
    })
  }
  return items
}

export function ComposerRoleStrip({
  sessionId,
  settings,
  disabled,
  visible = true,
  onOpenSessionSettings,
}: {
  sessionId: string
  settings: SessionSettings
  disabled?: boolean | undefined
  visible?: boolean | undefined
  onOpenSessionSettings?: (() => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const popoverId = `role-roster-${useId()}-${sessionId}`
  const anchorName = `--roster-${sessionId.slice(0, 8)}`
  const listRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)

  const roles = useMemo(
    () =>
      buildComposerRoleSummaries(settings, {
        lead: t('conversation.role.lead'),
        defaultModel: t('conversation.composer.roster_default_model'),
      }),
    [settings, t],
  )

  const [visibleCount, setVisibleCount] = useState<number>(roles.length)

  const recomputeFit = useCallback(() => {
    const listEl = listRef.current
    const measureEl = measureRef.current
    if (!listEl || !measureEl) return
    const available = listEl.clientWidth
    if (available <= 0) {
      setVisibleCount(roles.length)
      return
    }
    const children = [...measureEl.children]
    if (children.length === 0) {
      setVisibleCount(roles.length)
      return
    }
    let total = 0
    const widths: number[] = []
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]
      const width = child instanceof HTMLElement ? child.offsetWidth : 0
      widths.push(width)
      total += width + (index > 0 ? ITEM_GAP_PX : 0)
    }
    const moreMountedWidth = moreButtonRef.current ? moreButtonRef.current.offsetWidth + 4 : 0
    const fullAvailable = available + moreMountedWidth
    if (total <= (moreMountedWidth > 0 ? fullAvailable - 1 : available + 1)) {
      setVisibleCount(roles.length)
      return
    }
    const limit = moreMountedWidth > 0 ? available : Math.max(0, available - OVERFLOW_RESERVE_PX)
    let used = 0
    let fit = 1
    for (let index = 0; index < widths.length; index += 1) {
      const nextWidth = widths[index]! + (index > 0 ? ITEM_GAP_PX : 0)
      if (index === 0 || used + nextWidth <= limit) {
        used += nextWidth
        fit = index + 1
      } else {
        break
      }
    }
    setVisibleCount(fit)
  }, [roles])

  useLayoutEffect(() => {
    recomputeFit()
    const listEl = listRef.current
    if (!listEl || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => recomputeFit())
    observer.observe(listEl)
    return () => observer.disconnect()
  }, [recomputeFit])

  useLayoutEffect(() => {
    if (!visible) {
      hidePopoverSafely(popoverRef.current)
    }
  }, [visible])

  const clampedVisibleCount = Math.max(1, Math.min(visibleCount, roles.length))
  const visibleRoles = roles.slice(0, clampedVisibleCount)
  const hiddenCount = roles.length - visibleRoles.length

  useLayoutEffect(() => {
    if (hiddenCount === 0 && popoverOpen) {
      hidePopoverSafely(popoverRef.current)
    }
  }, [hiddenCount, popoverOpen])

  return (
    <div
      data-pact-composer-role-strip
      aria-label={t('conversation.composer.roster_aria')}
      className="relative -mx-2.5 -mt-2.5 mb-0.5 flex h-[34px] items-center justify-between gap-2 rounded-t-[15px] border-b border-border bg-surface-muted/65 pr-2 pl-3.5 text-caption"
    >
      {/* Hidden offscreen row for deterministic single-pass width measurement */}
      <div
        ref={measureRef}
        aria-hidden="true"
        className="pointer-events-none invisible absolute top-0 left-0 flex flex-nowrap items-center gap-4 whitespace-nowrap"
      >
        {roles.map((role) => (
          <span
            key={role.id}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
          >
            <span className="size-1.5 shrink-0 rounded-full" />
            <span className="font-medium">{role.label}</span>
            <span>{role.cliShort}</span>
            <span>· {role.modelLabel}</span>
          </span>
        ))}
      </div>

      {/* Visible single-line role list */}
      <div
        ref={listRef}
        className="flex min-w-0 flex-1 flex-nowrap items-center gap-4 overflow-hidden"
      >
        {visibleRoles.map((role) => (
          <span
            key={role.id}
            data-pact-role-strip-item={role.id}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
            title={`${role.label} · ${role.cliShort} · ${role.modelLabel}`}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 shrink-0 rounded-full ${speakerDotClass(role.agentId)}`}
            />
            <span className="font-medium text-primary">{role.label}</span>
            <span className="text-secondary">{role.cliShort}</span>
            <span className="text-tertiary">· {role.modelLabel}</span>
          </span>
        ))}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {hiddenCount > 0 ? (
          <button
            ref={moreButtonRef}
            type="button"
            popoverTarget={popoverId}
            style={{ anchorName }}
            data-pact-role-strip-more
            aria-label={t('conversation.composer.roster_more_aria', { count: roles.length })}
            aria-expanded={popoverOpen}
            aria-haspopup="dialog"
            className={`inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1.5 text-[11.5px] font-medium tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${popoverOpen ? 'bg-row-hover text-primary' : 'text-secondary hover:bg-row-hover hover:text-primary'}`}
          >
            <span>+{hiddenCount}</span>
            <ChevronDown aria-hidden="true" className="size-3 opacity-70" strokeWidth={1.75} />
          </button>
        ) : null}

        {onOpenSessionSettings ? (
          <button
            type="button"
            data-pact-role-strip-edit
            disabled={disabled}
            aria-label={t('conversation.composer.roster_edit_aria')}
            title={t('conversation.composer.roster_edit_aria')}
            onClick={onOpenSessionSettings}
            className="grid size-[22px] shrink-0 cursor-pointer place-items-center rounded-md text-tertiary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
          >
            <Pencil aria-hidden="true" className="size-3" strokeWidth={1.75} />
          </button>
        ) : null}
      </div>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        data-pact-role-roster-popover
        aria-label={t('conversation.composer.roster_popover_aria')}
        onBeforeToggle={(event) => {
          setPopoverOpen(event.newState === 'open')
        }}
        style={{
          positionAnchor: anchorName,
          right: 'anchor(right)',
          bottom: 'anchor(top)',
          top: 'auto',
          left: 'auto',
          margin: '0 0 8px',
          width: 'min(380px, calc(100vw - 32px))',
        }}
        className="pact-composer-popover overflow-hidden p-0 text-caption"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="font-medium text-secondary">
            {t('conversation.composer.roster_all_roles', { count: roles.length })}
          </span>
          {onOpenSessionSettings ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                hidePopoverSafely(popoverRef.current)
                onOpenSessionSettings()
              }}
              className="cursor-pointer font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 disabled:no-underline"
            >
              {t('conversation.composer.roster_edit_aria')}
            </button>
          ) : null}
        </div>
        <div className="max-h-60 overflow-y-auto p-1.5">
          {roles.map((role) => (
            <div
              key={role.id}
              data-pact-role-roster-row={role.id}
              className="grid grid-cols-[minmax(92px,1.1fr)_68px_minmax(90px,1.2fr)] items-center gap-2 rounded-control px-2 py-1.5 hover:bg-row-hover"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium text-primary">
                <span
                  aria-hidden="true"
                  className={`size-1.5 shrink-0 rounded-full ${speakerDotClass(role.agentId)}`}
                />
                <span className="truncate">{role.label}</span>
              </span>
              <span className="truncate text-secondary">{role.cliShort}</span>
              <span className="truncate text-right text-tertiary" title={role.modelLabel}>
                {role.modelLabel}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
