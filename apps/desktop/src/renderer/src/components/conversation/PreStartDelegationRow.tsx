import { ChevronRight } from 'lucide-react'
import { useId, useState } from 'react'

import { classifyCollaborationNotice, type RoleDelegationSummary } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { speakerCrestClasses } from './conversation-view-helpers'

export interface PreStartDelegationRowProps {
  readonly delegation: RoleDelegationSummary
}

/**
 * Compact expandable transcript row for delegations that ended before a specialist Run
 * ever started (`specialistRunId == null` with status `failed | declined | cancelled`).
 */
export function PreStartDelegationRow({
  delegation,
}: PreStartDelegationRowProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const roleLabel = `@${delegation.targetRoleSlug}`
  const isFailed = delegation.status === 'failed'
  const isDeclined = delegation.status === 'declined'

  const statusLabel = isFailed
    ? t('conversation.delegation.pre_start.status.failed')
    : isDeclined
      ? t('conversation.delegation.pre_start.status.declined')
      : t('conversation.delegation.pre_start.status.cancelled')

  const pillClass = isFailed
    ? 'border-danger/35 bg-status-danger-muted/70 text-status-danger-foreground'
    : isDeclined
      ? 'border-status-warning-foreground/30 bg-status-warning-muted/60 text-status-warning-foreground'
      : 'border-border bg-surface-raised text-secondary'

  const containerClass = isFailed
    ? 'border-danger/30 bg-status-danger-muted/35'
    : 'border-border bg-surface-muted/70'

  const fallbackReason = isFailed
    ? t('conversation.delegation.pre_start.no_reason_failed')
    : isDeclined
      ? t('conversation.delegation.pre_start.no_reason_declined')
      : t('conversation.delegation.pre_start.no_reason_cancelled')

  const rawDeclineReason = delegation.declineReason?.trim()
  const classifiedDeclineReason = classifyCollaborationNotice(
    delegation.declineCode ?? rawDeclineReason,
  )
  const reasonText = classifiedDeclineReason
    ? tKey(classifiedDeclineReason.messageKey, classifiedDeclineReason.messageParams)
    : rawDeclineReason || fallbackReason

  return (
    <article
      data-pact-pre-start-delegation={delegation.id}
      data-pact-pre-start-delegation-status={delegation.status}
      aria-label={t('conversation.delegation.pre_start.aria', { role: roleLabel })}
      className={`flex w-full min-w-0 flex-col overflow-hidden rounded-xl border ${containerClass}`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((current) => !current)}
        className="flex min-h-9 w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-caption transition-colors hover:bg-surface-raised/60 focus-visible:outline-2 focus-visible:outline-focus"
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
