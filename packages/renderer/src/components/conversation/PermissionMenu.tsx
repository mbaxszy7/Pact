import {
  Check,
  ChevronDown,
  Hand,
  Info,
  LoaderCircle,
  Settings2,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import {
  hasActiveWritableRole,
  type AgentRun,
  type CollaborationSession,
  type RuntimeAgentId,
  type SessionPermissionMode,
  type SessionPermissionSaveInput,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { hidePopoverSafely } from './conversation-view-helpers'

const modeIcons = {
  native: Settings2,
  ask: Hand,
  auto: ShieldCheck,
  full: ShieldAlert,
} as const

function focusConfirmationCancel(button: HTMLButtonElement | null): void {
  button?.focus()
}

/** One next-task choice, with the active Run's frozen scope described in existing help. */
export function PermissionMenu({
  session,
  agent = session.settings.lead.agentId,
  run,
  busy,
  disabled,
  visible = true,
  onSave,
  onNotice,
}: {
  session: CollaborationSession
  agent?: RuntimeAgentId | undefined
  run?: AgentRun | undefined
  busy?: boolean | undefined
  disabled?: boolean | undefined
  visible?: boolean | undefined
  onSave: (input: SessionPermissionSaveInput) => Promise<boolean>
  onNotice: (message: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const modes = {
    native: {
      label: t('conversation.permission.native.label'),
      description: t('conversation.permission.native.desc'),
      Icon: modeIcons.native,
    },
    ask: {
      label: t('conversation.permission.ask.label'),
      description: t('conversation.permission.ask.desc'),
      Icon: modeIcons.ask,
    },
    auto: {
      label: t('conversation.permission.auto.label'),
      description: t('conversation.permission.auto.desc'),
      Icon: modeIcons.auto,
    },
    full: {
      label: t('conversation.permission.full.label'),
      description: t('conversation.permission.full.desc'),
      Icon: modeIcons.full,
    },
  }
  const [confirming, setConfirming] = useState(false)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [infoDismissed, setInfoDismissed] = useState(false)
  const infoTooltipId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const open = useRef(false)
  const resumeFocus = useRef(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useLayoutEffect(() => {
    if (!visible) {
      resumeFocus.current =
        open.current &&
        (panel.current?.contains(document.activeElement) ||
          document.activeElement === trigger.current)
      hidePopoverSafely(panel.current)
    } else if (resumeFocus.current) {
      resumeFocus.current = false
      trigger.current?.focus({ preventScroll: true })
    }
  }, [visible])
  const allRolesReadOnly =
    session.settings.lead.capability === 'read_only' &&
    !hasActiveWritableRole(session.settings.roles)
  const hasReadOnlyRole =
    session.settings.lead.capability === 'read_only' ||
    session.settings.roles.some((role) => !role.retiredAt && role.capability === 'read_only')
  const hasAgyReadOnlyRole =
    (session.settings.lead.agentId === 'agy' && session.settings.lead.capability === 'read_only') ||
    session.settings.roles.some(
      (role) => !role.retiredAt && role.agentId === 'agy' && role.capability === 'read_only',
    )
  const fallbackMode: SessionPermissionMode = agent === 'codex' ? 'native' : 'ask'
  const selected: SessionPermissionMode =
    agent === session.settings.lead.agentId
      ? (session.settings.lead.permissionMode ?? fallbackMode)
      : fallbackMode
  const { label, Icon } = modes[selected]
  const current =
    run?.agentId === agent && (busy || ['starting', 'running', 'recovering'].includes(run.status))
      ? run
      : undefined
  const currentMode = current ? modes[current.permissionMode ?? fallbackMode].label : undefined
  const isFrozenWorkflowTask = Boolean(
    current?.collaboration &&
    !['implement', 'repair', 'collaborate'].includes(current.collaboration.stage),
  )
  const currentScope = currentMode
    ? t(
        isFrozenWorkflowTask
          ? 'conversation.permission.current_task_ro'
          : 'conversation.permission.current_task',
        {
          mode: currentMode,
        },
      )
    : ''
  const pending =
    run?.agentId === agent &&
    (busy || ['starting', 'running', 'recovering'].includes(run.status)) &&
    (run.permissionMode ?? fallbackMode) !== selected
  const choose = async (
    mode: SessionPermissionMode,
    confirmedFullAccess = false,
  ): Promise<void> => {
    if (inFlight.current) return
    if (mode === selected) {
      hidePopoverSafely(panel.current)
      return
    }
    if (mode === 'full' && !confirmedFullAccess) {
      setConfirming(true)
      return
    }
    if (mode !== 'full') setConfirming(false)
    inFlight.current = true
    setSaving(true)
    try {
      const saved = await onSave({
        sessionId: session.id,
        agentId: agent,
        mode,
        expectedRevision: session.settingsRevision,
        confirmedFullAccess,
      })
      if (!mounted.current) return
      if (saved) {
        hidePopoverSafely(panel.current)
      } else onNotice(t('conversation.permission.save_failed'))
    } finally {
      inFlight.current = false
      if (mounted.current) setSaving(false)
    }
  }
  const id = `permissions-${session.id}-${agent}`
  const anchor = `--${id}`
  const infoAnchor = `--${id}-info`
  return (
    <div className="flex min-h-8 min-w-0 max-w-full items-center text-caption">
      <button
        ref={trigger}
        type="button"
        data-pact-composer-permission-trigger
        popoverTarget={id}
        disabled={disabled || saving}
        title={
          currentScope
            ? t('conversation.permission.trigger_title_with_scope', {
                mode: label,
                scope: currentScope,
              })
            : t('conversation.permission.trigger_title', { mode: label })
        }
        aria-label={t('conversation.permission.trigger_aria', { mode: label })}
        aria-haspopup="menu"
        aria-expanded={expanded}
        style={{ anchorName: anchor }}
        className="pact-agent-trigger max-w-full"
      >
        <Icon
          aria-hidden="true"
          className={`size-3.5 shrink-0 ${selected === 'full' ? 'text-status-warning-foreground' : ''}`}
          strokeWidth={1.75}
        />
        <span className={`truncate ${selected === 'full' ? 'text-status-warning-foreground' : ''}`}>
          {label}
        </span>
        <ChevronDown aria-hidden="true" className="pact-agent-chevron size-3 shrink-0" />
      </button>
      {pending ? (
        <output
          className="truncate text-tertiary"
          title={t('conversation.permission.pending_next')}
        >
          &nbsp; {t('conversation.permission.pending_next')}
        </output>
      ) : null}
      <div
        id={id}
        ref={panel}
        popover="auto"
        onBeforeToggle={(event) => {
          open.current = event.newState === 'open'
          setExpanded(open.current)
          if (event.newState === 'open') {
            setConfirming(false)
            setInfoDismissed(false)
          }
        }}
        style={{
          positionAnchor: anchor,
          left: 'anchor(left)',
          bottom: 'anchor(top)',
          top: 'auto',
          margin: '0 0 8px',
          width: 'min(308px, calc(100vw - 32px))',
          maxHeight: 'calc(100dvh - 64px)',
        }}
        className="pact-agent-popover pact-composer-popover !overflow-visible"
        aria-label={t('conversation.permission.menu_aria')}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-2 pb-1">
          <p className="font-medium text-primary">{t('conversation.permission.menu_heading')}</p>
          <span
            className="group/perm-info relative inline-flex shrink-0 items-center"
            onMouseEnter={() => setInfoDismissed(false)}
          >
            <button
              type="button"
              aria-label={t('conversation.permission.info_aria')}
              aria-describedby={!infoDismissed ? infoTooltipId : undefined}
              style={{ anchorName: infoAnchor }}
              onFocus={() => setInfoDismissed(false)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !infoDismissed) {
                  event.preventDefault()
                  setInfoDismissed(true)
                  event.stopPropagation()
                }
              }}
              className="inline-flex size-5 cursor-help items-center justify-center rounded-full text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            >
              <Info aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
            </button>
            {!infoDismissed ? (
              <span
                id={infoTooltipId}
                role="tooltip"
                data-pact-permission-info-tooltip
                style={{
                  inset: 'auto',
                  positionAnchor: infoAnchor,
                  bottom: 'anchor(top)',
                  right: 'anchor(right)',
                  margin: 0,
                  paddingBlock: '6px',
                  positionTryFallbacks: 'flip-block, flip-inline',
                }}
                className="pointer-events-none invisible fixed z-30 w-[284px] max-w-[calc(100vw-3rem)] opacity-0 transition-opacity duration-150 group-hover/perm-info:pointer-events-auto group-hover/perm-info:visible group-hover/perm-info:opacity-100 group-focus-within/perm-info:pointer-events-auto group-focus-within/perm-info:visible group-focus-within/perm-info:opacity-100 motion-reduce:transition-none"
              >
                <span
                  style={{ maxHeight: 'min(360px, calc(50dvh - 28px))' }}
                  className="block space-y-1.5 overflow-y-auto rounded-lg border border-border bg-surface-raised px-3 py-2.5 text-left text-caption font-normal leading-relaxed text-secondary shadow-popover"
                >
                  <span className="block font-medium text-primary">
                    {t('conversation.permission.info_title')}
                  </span>
                  <span className="block">{t('conversation.permission.native.detail')}</span>
                  <span className="block">{t('conversation.permission.ask.detail')}</span>
                  <span className="block">{t('conversation.permission.auto.detail')}</span>
                  <span className="block">{t('conversation.permission.full.detail')}</span>
                  {currentScope ? (
                    <span className="block border-t border-border pt-1.5 text-primary">
                      {currentScope}
                    </span>
                  ) : null}
                  {allRolesReadOnly ? (
                    <span
                      data-pact-permission-all-readonly-detail
                      className="block border-t border-border pt-1.5 text-status-info-foreground"
                    >
                      {t('conversation.permission.all_readonly_detail')}
                    </span>
                  ) : null}
                  {selected === 'auto' && hasAgyReadOnlyRole ? (
                    <span
                      data-pact-permission-agy-readonly-auto-detail
                      className="block border-t border-border pt-1.5 text-status-warning-foreground"
                    >
                      {t('conversation.permission.agy_readonly_auto_detail')}
                    </span>
                  ) : null}
                  {hasReadOnlyRole ? (
                    <span
                      data-pact-permission-readonly-disclaimer
                      className="block border-t border-border pt-1.5 text-tertiary"
                    >
                      {t('conversation.permission.readonly_disclaimer')}
                    </span>
                  ) : null}
                </span>
              </span>
            ) : null}
          </span>
        </div>
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 px-2 pb-2">
          {!confirming && allRolesReadOnly ? (
            <p
              data-pact-permission-all-readonly-notice
              className="mx-1 mb-1.5 flex items-center gap-1.5 rounded-control bg-status-info-muted/75 px-2.5 py-1 text-caption text-status-info-foreground"
            >
              <Info aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
              <span className="truncate">{t('conversation.permission.all_readonly_notice')}</span>
            </p>
          ) : null}
          {!confirming &&
            (['native', 'ask', 'auto', 'full'] as const).map((mode) => {
              const option = modes[mode]
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={mode === selected}
                  aria-expanded={mode === 'full' ? confirming : undefined}
                  aria-controls={mode === 'full' ? `${id}-confirmation` : undefined}
                  disabled={disabled || saving}
                  onClick={() => void choose(mode)}
                  className={`pact-composer-menu-item ${mode === 'full' ? 'text-status-warning-foreground' : ''}`}
                >
                  <option.Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{option.label}</span>
                    <span className="mt-0.5 block truncate text-secondary">
                      {option.description}
                    </span>
                  </span>
                  {mode === selected ? (
                    <Check aria-hidden="true" className="size-4 shrink-0" />
                  ) : null}
                </button>
              )
            })}
          {confirming ? (
            <section id={`${id}-confirmation`} className="mt-1 px-2.5 pt-1 pb-1">
              <p className="font-medium text-status-warning-foreground">
                {t('conversation.permission.confirm_full_title')}
              </p>
              <p className="mt-1.5 leading-relaxed text-secondary">
                {t('conversation.permission.confirm_full_desc')}
              </p>
              <p className="mt-1 leading-relaxed text-tertiary">
                {t('conversation.permission.confirm_full_scope')}
              </p>
              <div className="mt-2.5 flex justify-end gap-1.5">
                <button
                  type="button"
                  ref={focusConfirmationCancel}
                  disabled={saving}
                  onClick={() => setConfirming(false)}
                  className="h-7 cursor-pointer rounded-control px-2.5 text-caption text-secondary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={saving}
                  aria-label={
                    saving ? t('common.saving') : t('conversation.permission.enable_full_aria')
                  }
                  onClick={() => void choose('full', true)}
                  className="h-7 cursor-pointer rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
                >
                  {saving ? t('common.saving') : t('conversation.permission.enable')}
                </button>
              </div>
            </section>
          ) : (
            <div className="pact-composer-menu-detail leading-snug">
              <p className="truncate">
                {saving ? (
                  <>
                    <LoaderCircle aria-hidden="true" className="mr-1 inline size-3 animate-spin" />
                    {t('common.saving')}
                  </>
                ) : (
                  t('conversation.permission.applies_next', {
                    scope: currentMode
                      ? t('conversation.permission.current_task', { mode: currentMode })
                      : t('conversation.permission.current_unchanged'),
                  })
                )}
              </p>
            </div>
          )}
        </ScrollArea>
      </div>
    </div>
  )
}
