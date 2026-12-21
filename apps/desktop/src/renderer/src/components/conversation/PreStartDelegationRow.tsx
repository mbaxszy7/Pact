import { ChevronRight } from 'lucide-react'
import { useId, useState } from 'react'

import { classifyCollaborationNotice, type RoleDelegationSummary } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatLeadCancelLabel, speakerCrestClasses } from './conversation-view-helpers'

export interface PreStartDelegationRowProps {
  readonly delegation: RoleDelegationSummary
  readonly disabled?: boolean | undefined
  readonly onCancelWaitingWrite?: ((delegationId: string) => Promise<boolean> | void) | undefined
}

/**
 * Compact expandable transcript row for pre-start delegations (`specialistRunId == null`),
 * including terminal (`failed | declined | cancelled`) and active `waitingForWriteLease` rows.
 */
export function PreStartDelegationRow({
  delegation,
  disabled = false,
  onCancelWaitingWrite,
}: PreStartDelegationRowProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const detailsId = useId()
  const roleLabel = `@${delegation.targetRoleSlug}`
  const isWaitingToEdit = Boolean(
    delegation.waitingForWriteLease && ['queued_on_turn', 'approved'].includes(delegation.status),
  )
  const isFailed = delegation.status === 'failed'
  const isDeclined = delegation.status === 'declined'

  const statusLabel = isWaitingToEdit
    ? t('conversation.fanout.status.waiting_to_edit')
    : isFailed
      ? t('conversation.delegation.pre_start.status.failed')
      : isDeclined
        ? t('conversation.delegation.pre_start.status.declined')
        : t('conversation.delegation.pre_start.status.cancelled')

  const pillClass = isWaitingToEdit
    ? 'border-status-info/30 bg-status-info-muted/60 text-status-info-foreground'
    : isFailed
      ? 'border-danger/35 bg-status-danger-muted/70 text-status-danger-foreground'
      : isDeclined
        ? 'border-status-warning-foreground/30 bg-status-warning-muted/60 text-status-warning-foreground'
        : 'border-border bg-surface-raised text-secondary'

  const containerClass = isFailed
    ? 'border-danger/30 bg-status-danger-muted/35'
    : 'border-border bg-surface-muted/70'

  const fallbackReason = isWaitingToEdit
    ? t('conversation.fanout.waiting_to_edit_detail')
    : isFailed
      ? t('conversation.delegation.pre_start.no_reason_failed')
      : isDeclined
        ? t('conversation.delegation.pre_start.no_reason_declined')
        : t('conversation.delegation.pre_start.no_reason_cancelled')

  const isLeadCancelled =
    delegation.cancelledBy === 'lead' || delegation.declineCode === 'lead_cancelled'
  const rawDeclineReason = delegation.declineReason?.trim()
  const classifiedDeclineReason = classifyCollaborationNotice(
    delegation.declineCode ?? rawDeclineReason,
  )
  const reasonText = isWaitingToEdit
    ? fallbackReason
    : delegation.declineCode === 'triage_redundant'
      ? t('conversation.fanout.triage_redundant')
      : isLeadCancelled
        ? formatLeadCancelLabel(delegation.cancelReason, t)
        : classifiedDeclineReason
          ? tKey(classifiedDeclineReason.messageKey, classifiedDeclineReason.messageParams)
          : rawDeclineReason || fallbackReason

  const handleCancelWaiting = (): void => {
    if (!onCancelWaitingWrite || disabled || cancelling) return
    setCancelling(true)
    void Promise.resolve(onCancelWaitingWrite(delegation.id)).finally(() => {
      setCancelling(false)
    })
  }

  return (
    <article
      data-pact-pre-start-delegation={delegation.id}
      data-pact-pre-start-delegation-status={
        isWaitingToEdit ? 'waiting_to_edit' : delegation.status
      }
      aria-label={t('conversation.delegation.pre_start.aria', { role: roleLabel })}
      className={`flex w-full min-w-0 flex-col overflow-hidden rounded-xl border ${containerClass}`}
    >
      <div className="flex min-h-9 w-full items-center gap-1.5 pr-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((current) => !current)}
          className="flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-caption transition-colors hover:bg-surface-raised/60 focus-visible:outline-2 focus-visible:outline-focus"
        >
          <span
            className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${speakerCrestClasses(delegation.targetAgentId)}`}
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            <span>{roleLabel}</span>
          </span>
          <span
            className={`inline-flex shrink-0 items-center rounded-pill border px-2 py-0.5 text-[11px] font-medium leading-none ${pillClass}`}
          >
            {statusLabel}
          </span>
          <span className="min-w-0 flex-1 truncate text-secondary">{delegation.goal}</span>
          <ChevronRight
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-tertiary transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
            strokeWidth={1.8}
          />
        </button>
        {isWaitingToEdit && onCancelWaitingWrite ? (
          <button
            type="button"
            data-pact-cancel-waiting-write={delegation.id}
            disabled={disabled || cancelling}
            aria-label={t('conversation.fanout.cancel_waiting_aria', {
              slug: delegation.targetRoleSlug,
            })}
            title={t('conversation.fanout.cancel_waiting_title', {
              slug: delegation.targetRoleSlug,
            })}
            onClick={handleCancelWaiting}
            className="pact-pressable inline-flex h-6 shrink-0 cursor-pointer items-center rounded-control border border-border bg-surface px-2 text-caption font-medium text-secondary transition-colors hover:border-border-strong hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('conversation.delegation.waiting_to_edit.cancel')}
          </button>
        ) : null}
      </div>

      <div
        id={detailsId}
        className="agent-activity-reveal"
        data-expanded={expanded}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        {expanded ? (
          <div className="min-h-0 overflow-hidden">
            <dl className="space-y-1 border-t border-border/70 px-3 py-2 text-caption">
              <div className="flex flex-wrap gap-1.5">
                <dt className="font-medium text-tertiary">
                  {t('conversation.delegation.pre_start.goal_label')}:
                </dt>
                <dd className="min-w-0 flex-1 break-words text-primary">{delegation.goal}</dd>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <dt className="font-medium text-tertiary">
                  {t('conversation.delegation.pre_start.reason_label')}:
                </dt>
                <dd
                  className={`min-w-0 flex-1 break-words ${isFailed ? 'text-status-danger-foreground' : 'text-secondary'}`}
                >
                  {reasonText}
                </dd>
              </div>
            </dl>
          </div>
        ) : null}
      </div>
    </article>
  )
}
