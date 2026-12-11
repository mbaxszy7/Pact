/* oxlint-disable jsx-a11y/prefer-tag-over-role -- The native popover follows the keyboard-operated ARIA menu pattern. */
import {
  CornerDownRight,
  ListEnd,
  LoaderCircle,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'

import {
  agentDisplayName,
  type ConversationQueueState,
  type RuntimeAgentId,
  type SessionSettings,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { hidePopoverSafely, resolveSessionRoleLabel } from './conversation-view-helpers'

interface QueueMessageBarProps {
  queue: ConversationQueueState
  sessionSettings?: Pick<SessionSettings, 'lead' | 'roles'> | undefined
  pending: boolean
  disabled: boolean
  canSteer: boolean
  canResume?: boolean
  showSteer?: boolean
  backgroundStatus?: 'waiting' | 'waiting_incomplete' | 'stopping' | undefined
  steerUnavailableReason: string
  respondingAgentId?: RuntimeAgentId | undefined
  respondingRoleLabel?: string | undefined
  onSteer: () => Promise<boolean>
  onRemove: () => Promise<boolean>
  onEdit?: (() => Promise<boolean>) | undefined
  onResume: () => Promise<boolean>
  onSetEnabled: (enabled: boolean) => Promise<boolean>
  onCheckStatus?: (() => Promise<boolean>) | undefined
}

/** A disposable view of the single durable queue entry; actions remain owned by useConversation. */
export function QueueMessageBar({
  queue,
  sessionSettings,
  pending,
  disabled,
  canSteer,
  canResume = true,
  showSteer = true,
  backgroundStatus,
  steerUnavailableReason,
  respondingAgentId,
  respondingRoleLabel,
  onSteer,
  onRemove,
  onEdit,
  onResume,
  onSetEnabled,
  onCheckStatus,
}: QueueMessageBarProps): React.JSX.Element | null {
  const { t } = useI18n()
  const id = useId().replaceAll(':', '')
  const menuId = `queue-actions-${id}`
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [checking, setChecking] = useState(false)
  const entry = queue.input
  const busy = pending || checking || disabled
  const locked = entry?.state === 'dispatching' || entry?.state === 'unknown'
  const removableDelivery = entry?.delivery?.canRemove === true
  useEffect(() => {
    if (locked || pending) hidePopoverSafely(menu.current)
  }, [locked, pending])
  const close = (): void => {
    hidePopoverSafely(menu.current)
    trigger.current?.focus()
  }
  const focusItem = (last = false): void => {
    const items = menu.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    )
    ;(last ? items?.[items.length - 1] : items?.[0])?.focus()
  }
  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key === 'Tab') {
      hidePopoverSafely(menu.current)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ),
    ]
    if (!items.length) return
    event.preventDefault()
    const index = items.findIndex((item) => item === document.activeElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }
  const checkStatus = async (): Promise<void> => {
    if (busy || !onCheckStatus) return
    setChecking(true)
    try {
      await onCheckStatus()
    } finally {
      setChecking(false)
    }
  }
  if (!entry) {
    return !queue.enabled ? (
      <div
        data-pact-queue-bar="disabled"
        className="mx-2 mb-1.5 flex min-h-9 items-center gap-2 rounded-xl border border-border bg-surface-raised px-2.5 py-1 text-caption text-secondary shadow-sheet"
      >
        <ListEnd
          aria-hidden="true"
          className="size-3.5 shrink-0 text-tertiary"
          strokeWidth={1.75}
        />
        <span>{t('conversation.queue.disabled')}</span>
        <button
          type="button"
          disabled={busy}
          className="ml-auto inline-flex h-[26px] cursor-pointer items-center rounded-lg border border-border-strong bg-surface px-2.5 text-[11.5px] font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
          onClick={() => void onSetEnabled(true)}
        >
          {t('conversation.queue.enable')}
        </button>
      </div>
    ) : null
  }
  const formatAgentOrRole = (
    agentId: RuntimeAgentId,
    style: 'display' | 'badge' = 'badge',
  ): string =>
    sessionSettings
      ? resolveSessionRoleLabel(sessionSettings, { agentId }, { style, t })
      : agentDisplayName(agentId)
  const name =
    entry.recipient === 'all'
      ? t('conversation.role.all_agents')
      : formatAgentOrRole(entry.recipient, 'badge')
  const respondingLabel =
    respondingRoleLabel ??
    (respondingAgentId ? formatAgentOrRole(respondingAgentId, 'display') : undefined)
  const agentMismatchReason =
    respondingAgentId &&
    entry.recipient !== 'all' &&
    entry.recipient !== respondingAgentId &&
    !entry.workflowCommand
      ? t('conversation.queue.agent_mismatch', {
          responding: respondingLabel ?? agentDisplayName(respondingAgentId),
          target: name,
        })
      : undefined
  const stoppingBackground = backgroundStatus === 'stopping'
  const isSending = entry.state === 'dispatching' || pending
  const isPaused = entry.state === 'paused'
  const isUnknown = entry.state === 'unknown'
  const isQueueDisabled = !queue.enabled && !entry.originCrossSession
  const stateLabel = stoppingBackground
    ? t('conversation.stop.stopping')
    : entry.state === 'dispatching'
      ? t('conversation.queue.state.sending')
      : isUnknown
        ? t('conversation.queue.state.unconfirmed')
        : isPaused
          ? t('conversation.queue.state.paused')
          : isQueueDisabled
            ? t('conversation.queue.disabled')
            : backgroundStatus === 'waiting_incomplete'
              ? t('conversation.queue.state.waiting_incomplete')
              : backgroundStatus === 'waiting'
                ? t('conversation.queue.state.waiting')
                : t('conversation.queue.state.queued')
  const attachments = [
    entry.terminalCount
      ? t('conversation.queue.attachments.terminals', { count: entry.terminalCount })
      : '',
    entry.imageCount ? t('conversation.queue.attachments.images', { count: entry.imageCount }) : '',
    entry.commentCount
      ? t('conversation.queue.attachments.comments', { count: entry.commentCount })
      : '',
    entry.skillCount ? t('conversation.queue.attachments.skills', { count: entry.skillCount }) : '',
  ]
    .filter(Boolean)
    .join(' · ')
  // Only an ordinary queued wait explains the confirmed replacement; other reasons stay authoritative.
  const replacementWait =
    entry.replacesTask &&
    entry.state === 'queued' &&
    queue.enabled &&
    !entry.reason &&
    !backgroundStatus
      ? entry.replacesTask
      : undefined
  const previewText = entry.preview || attachments || t('conversation.comment_source.message')

  const showSteerAction = !isSending && entry.state === 'queued' && showSteer && canSteer
  const showResumeAction = !isSending && isPaused && !stoppingBackground && canResume
  const showCheckStatusAction = !isSending && isUnknown && Boolean(onCheckStatus)
  const showRemoveAction = !pending && (!locked || removableDelivery)
  const showMoreAction = !pending

  const supplementaryText = replacementWait
    ? `${t('conversation.queue.waiting_actor', {
        actor: formatAgentOrRole(replacementWait.actor, 'display'),
      })} ${t('conversation.queue.then_replace', { kind: replacementWait.kind })}`
    : stoppingBackground
      ? undefined
      : removableDelivery
        ? t('conversation.queue.rebuilt_unconfirmed').replace(/^\s*·\s*/u, '')
        : entry.pauseReasonCode === 'cross_session_permission'
          ? t('conversation.queue.paused_cross_session_permission')
          : entry.reason
            ? entry.reason
            : backgroundStatus === 'waiting_incomplete'
              ? t('conversation.queue.state.waiting_incomplete')
              : !isSending && entry.state === 'queued' && showSteer && !canSteer
                ? agentMismatchReason
                : isPaused && isQueueDisabled
                  ? t('conversation.queue.disabled')
                  : undefined
  const attachmentDetail = attachments && entry.preview ? attachments : undefined
  const hasSubRow = Boolean(supplementaryText || attachmentDetail)

  const rowPillLabel = isSending
    ? entry.state === 'dispatching'
      ? stateLabel
      : t('conversation.queue.state.sending')
    : stoppingBackground
      ? stateLabel
      : isUnknown
        ? stateLabel
        : isPaused
          ? !showResumeAction || !hasSubRow
            ? stateLabel
            : undefined
          : isQueueDisabled
            ? stateLabel
            : backgroundStatus === 'waiting_incomplete'
              ? t('conversation.queue.state.waiting')
              : backgroundStatus === 'waiting'
                ? stateLabel
                : !showSteerAction
                  ? stateLabel
                  : undefined

  const rowPillTone = isSending
    ? 'bg-accent-soft text-focus'
    : isUnknown || isPaused || isQueueDisabled
      ? 'bg-status-warning-muted text-status-warning-foreground'
      : 'bg-surface-muted text-secondary'

  const iconButton =
    'grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-[7px] text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'
  const removeButton =
    'grid size-[26px] shrink-0 cursor-pointer place-items-center rounded-[7px] text-tertiary transition-colors hover:bg-danger-muted hover:text-status-danger-foreground focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'
  const primaryActionButton =
    'inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-focus/30 bg-accent-soft px-2 text-[11.5px] font-medium text-focus transition-colors hover:border-focus/50 hover:bg-focus/15 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'

  return (
    <div
      data-pact-queue-bar={entry.state}
      className="relative mx-2 mb-1.5 rounded-xl border border-border bg-surface-raised py-1.5 pr-2 pl-2.5 text-caption shadow-sheet"
    >
      <div className="flex min-h-[26px] min-w-0 items-center gap-2">
        {isSending || stoppingBackground ? (
          <LoaderCircle
            aria-hidden="true"
            className="size-3.5 shrink-0 animate-spin text-focus motion-reduce:animate-none"
            strokeWidth={1.9}
          />
        ) : isUnknown ? (
          <TriangleAlert
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.85}
          />
        ) : isPaused || isQueueDisabled ? (
          <Pause
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.85}
          />
        ) : (
          <ListEnd
            aria-hidden="true"
            className="size-3.5 shrink-0 text-tertiary"
            strokeWidth={1.75}
          />
        )}
        <span
          className="inline-flex h-5 max-w-36 shrink-0 items-center truncate rounded-md border border-border bg-surface-muted px-1.5 text-[11px] font-medium text-secondary"
          title={name}
        >
          {name}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-[12.5px] text-primary"
          title={entry.preview || attachments}
        >
          {previewText}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {rowPillLabel ? (
            <span
              role={isSending ? 'status' : undefined}
              title={
                !isSending && entry.state === 'queued' && showSteer && !canSteer
                  ? (agentMismatchReason ?? steerUnavailableReason)
                  : undefined
              }
              className={`inline-flex h-5 shrink-0 items-center rounded-pill px-2 text-[11px] font-medium ${rowPillTone}`}
            >
              {rowPillLabel}
            </span>
          ) : null}
          {showSteerAction ? (
            <button
              type="button"
              disabled={busy}
              title={t('conversation.queue.steer_title')}
              className={primaryActionButton}
              onClick={() => void onSteer()}
            >
              <CornerDownRight aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
              <span>{t('conversation.queue.steer')}</span>
            </button>
          ) : null}
          {showResumeAction ? (
            <button
              type="button"
              disabled={busy || isQueueDisabled}
              className={primaryActionButton}
              onClick={() => void onResume()}
            >
              <Play aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
              <span>{t('conversation.queue.resume')}</span>
            </button>
          ) : null}
          {showCheckStatusAction && onCheckStatus ? (
            <button
              type="button"
              disabled={busy}
              className="inline-flex h-[26px] shrink-0 cursor-pointer items-center rounded-lg border border-border-strong bg-surface px-2 text-[11.5px] font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
              onClick={() => void checkStatus()}
            >
              {checking ? t('common.checking') : t('conversation.queue.check_status')}
            </button>
          ) : null}
          {showRemoveAction ? (
            <button
              type="button"
              className={removeButton}
              aria-label={t('conversation.queue.remove_aria')}
              title={
                removableDelivery
                  ? t('conversation.queue.cancel_remove_title')
                  : t('conversation.queue.remove_aria')
              }
              disabled={busy}
              onClick={() => void onRemove()}
            >
              <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
          {showMoreAction ? (
            <button
              ref={trigger}
              type="button"
              className={iconButton}
              aria-label={t('conversation.queue.actions_aria')}
              title={t('conversation.queue.more_actions')}
              popoverTarget={menuId}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-controls={menuId}
              disabled={busy}
              style={{ anchorName: `--${menuId}` }}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                event.preventDefault()
                menu.current?.showPopover()
                focusItem(event.key === 'ArrowUp')
              }}
            >
              <MoreHorizontal aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      </div>
      {hasSubRow ? (
        <div
          className="mt-1.5 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t border-border pt-1.5 text-[11.5px] leading-snug text-secondary"
          role="status"
        >
          <span className="min-w-0 flex-1 break-words">
            {[supplementaryText, attachmentDetail].filter(Boolean).join(' · ')}
          </span>
          {isPaused && showResumeAction ? (
            <span className="inline-flex h-5 shrink-0 items-center rounded-pill bg-status-warning-muted px-2 text-[11px] font-medium text-status-warning-foreground">
              {stateLabel}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        id={menuId}
        ref={menu}
        popover="auto"
        role="menu"
        tabIndex={-1}
        aria-label={t('conversation.queue.actions_aria')}
        className="pact-composer-popover w-56 max-w-[calc(100vw-2rem)]"
        style={{
          positionAnchor: `--${menuId}`,
          inset: 'auto',
          right: 'anchor(right)',
          bottom: 'anchor(top)',
          margin: 0,
          marginBottom: '0.375rem',
        }}
        onKeyDown={menuKeyDown}
        onBeforeToggle={(event) => setOpen(event.newState === 'open')}
        onToggle={(event) => {
          if (event.newState === 'open') focusItem()
        }}
      >
        <button
          type="button"
          role="menuitem"
          className="pact-composer-menu-item disabled:opacity-40"
          disabled={busy || locked || !onEdit}
          onClick={() => {
            close()
            void onEdit?.()
          }}
        >
          <Pencil aria-hidden="true" className="size-4" strokeWidth={1.75} />
          <span>{t('conversation.queue.edit_message')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="pact-composer-menu-item disabled:opacity-40"
          disabled={busy}
          onClick={() => {
            close()
            void onSetEnabled(!queue.enabled)
          }}
        >
          <ListEnd aria-hidden="true" className="size-4" strokeWidth={1.75} />
          <span>
            {queue.enabled ? t('conversation.queue.disable') : t('conversation.queue.enable')}
          </span>
        </button>
      </div>
    </div>
  )
}
