import {
  Check,
  ChevronDown,
  Eye,
  Hand,
  LoaderCircle,
  Settings2,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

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
  onOpenSessionSettings,
}: {
  session: CollaborationSession
  agent?: RuntimeAgentId | undefined
  run?: AgentRun | undefined
  busy?: boolean | undefined
  disabled?: boolean | undefined
  visible?: boolean | undefined
  onSave: (input: SessionPermissionSaveInput) => Promise<boolean>
  onNotice: (message: string) => void
  onOpenSessionSettings?: (() => void) | undefined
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
    agent === session.settings.lead.agentId &&
    session.settings.lead.capability === 'read_only' &&
    !hasActiveWritableRole(session.settings.roles)
  if (allRolesReadOnly) {
    return (
      <div className="flex min-h-8 min-w-0 max-w-full items-center text-caption">
        <button
          type="button"
          data-pact-lead-readonly-trigger
          disabled={disabled}
          title={t('conversation.permission.readonly_title')}
          aria-label={t('conversation.permission.readonly_aria')}
          onClick={onOpenSessionSettings}
          className="pact-agent-trigger max-w-full bg-status-info-muted/80 text-status-info-foreground hover:bg-status-info-muted"
        >
          <Eye aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="truncate">{t('conversation.expert.read_only')}</span>
        </button>
      </div>
    )
  }
  const hasWritableSpecialist = hasActiveWritableRole(session.settings.roles)
  const roleLabel =
    agent === session.settings.lead.agentId &&
    (session.settings.lead.capability === 'read_only' || hasWritableSpecialist)
      ? t('conversation.permission.writable_roles')
      : t('conversation.role.lead')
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
  const readOnly =
    current?.turnWriteAccess === 'read_only' ||
    Boolean(
      current?.collaboration &&
      !['implement', 'repair', 'collaborate'].includes(current.collaboration.stage),
    )
  const currentScope = currentMode
    ? t(
        readOnly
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
  return (
    <div className="flex min-h-8 min-w-0 max-w-full items-center text-caption">
      <button
        ref={trigger}
        type="button"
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
        aria-label={t('conversation.permission.trigger_aria', { role: roleLabel, mode: label })}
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
          if (event.newState === 'open') setConfirming(false)
        }}
        style={{
          positionAnchor: anchor,
          left: 'anchor(left)',
          bottom: 'anchor(top)',
          top: 'auto',
          margin: '0 0 8px',
          width: 'min(360px, calc(100vw - 32px))',
          maxHeight: 'calc(100dvh - 64px)',
        }}
        className="pact-agent-popover pact-composer-popover"
        aria-label={t('conversation.permission.menu_aria', { role: roleLabel })}
      >
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1 p-2">
          <p className="pact-composer-menu-heading">
            {t('conversation.permission.menu_aria', { role: roleLabel })}
          </p>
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
                    <span className="mt-0.5 block text-secondary">{option.description}</span>
                  </span>
                  {mode === selected ? (
                    <Check aria-hidden="true" className="size-4 shrink-0" />
                  ) : null}
                </button>
              )
            })}
          {confirming ? (
            <section id={`${id}-confirmation`} className="mt-1 px-3 pt-1 pb-1">
              <p className="font-medium text-status-warning-foreground">
                {t('conversation.permission.confirm_full_title', { role: roleLabel })}
              </p>
              <p className="mt-1.5 leading-relaxed text-secondary">
                {t('conversation.permission.confirm_full_desc')}
              </p>
              <p className="mt-1.5 leading-relaxed text-secondary">
                {t('conversation.permission.confirm_full_scope', { role: roleLabel })}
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
            <p className="pact-composer-menu-detail">
              {saving ? (
                <>
                  <LoaderCircle aria-hidden="true" className="mr-1 inline size-3 animate-spin" />
                  {t('common.saving')}
                </>
              ) : (
                t('conversation.permission.applies_next', {
                  scope: currentScope || t('conversation.permission.current_unchanged'),
                })
              )}
            </p>
          )}
        </ScrollArea>
      </div>
    </div>
  )
}
