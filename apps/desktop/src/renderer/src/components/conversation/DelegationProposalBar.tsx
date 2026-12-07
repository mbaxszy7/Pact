import { MessageSquarePlus, PencilLine, ShieldAlert, TriangleAlert, X } from 'lucide-react'
import { useState } from 'react'

import type {
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RoleDelegationSummary,
  SessionRole,
} from '@pact/contracts'

import { DELEGATION_READ_ONLY_MAX_LIMIT, DELEGATION_WRITE_MAX_LIMIT } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface DelegationProposalBarProps {
  readonly delegation: RoleDelegationSummary
  readonly role?: SessionRole | undefined
  readonly disabled?: boolean | undefined
  readonly onRespond: (
    delegationId: string,
    decision: RoleDelegationDecision,
    expectedApprovalKind?: RoleDelegationApprovalKind,
  ) => Promise<boolean>
}

function resolveApprovalKind(delegation: RoleDelegationSummary): RoleDelegationApprovalKind {
  if (delegation.approvalKind) return delegation.approvalKind
  return delegation.capability === 'write' ? 'write_git' : 'read_only_ask'
}

/**
 * Unified compact 1-line delegation approval & limit bar (styled after Pact's
 * compact proposal geometry) covering all 5 host approval states.
 */
export function DelegationProposalBar({
  delegation,
  role,
  disabled = false,
  onRespond,
}: DelegationProposalBarProps): React.JSX.Element {
  const { t } = useI18n()
  const [submitting, setSubmitting] = useState<{
    delegationId: string
    decision: RoleDelegationDecision
  } | null>(null)

  const busy = submitting?.delegationId === delegation.id
  const pendingDecision = busy ? submitting.decision : undefined
  const controlsDisabled = disabled || busy
  const kind = resolveApprovalKind(delegation)
  const slug = `@${delegation.targetRoleSlug}`
  const isWarning = kind === 'write_git' || kind === 'write_non_git' || kind === 'limit_write'
  const writeScope =
    kind === 'write_git' && role?.writeScope && role.writeScope.length > 0
      ? role.writeScope.join(', ')
      : undefined

  const trigger = (decision: RoleDelegationDecision): void => {
    if (controlsDisabled) return
    setSubmitting({ delegationId: delegation.id, decision })
    void onRespond(delegation.id, decision, kind).finally(() => {
      setSubmitting((current) => (current?.delegationId === delegation.id ? null : current))
    })
  }

  let headline: string
  let detail: string
  let primaryLabel: string
  let secondary: { label: string; decision: RoleDelegationDecision } | undefined
  let dismissLabel: string
  let dismissTitle: string

  switch (kind) {
    case 'read_only_ask':
      headline = t('conversation.delegation.read_only_ask.headline', { slug })
      detail = ` — ${delegation.goal}`
      primaryLabel = t('conversation.delegation.read_only_ask.primary')
      secondary = {
        label: t('conversation.delegation.read_only_ask.secondary'),
        decision: 'allow_session',
      }
      dismissLabel = t('conversation.delegation.skip')
      dismissTitle = t('conversation.delegation.skip_consult_title')
      break
    case 'write_git':
      headline = t('conversation.delegation.write.headline', { slug })
      detail = ` — ${delegation.goal}`
      primaryLabel = t('conversation.delegation.allow_once')
      secondary = {
        label: t('conversation.delegation.allow_session', { slug }),
        decision: 'allow_session',
      }
      dismissLabel = t('conversation.delegation.decline')
      dismissTitle = t('conversation.delegation.decline_title')
      break
    case 'write_non_git':
      headline = t('conversation.delegation.write.headline', { slug })
      detail = t('conversation.delegation.write_non_git.detail')
      primaryLabel = t('conversation.delegation.write_non_git.primary')
      secondary = undefined
      dismissLabel = t('conversation.delegation.decline')
      dismissTitle = t('conversation.delegation.decline_title')
      break
    case 'limit_write':
      headline = t('conversation.delegation.limit_write.headline', {
        limit: DELEGATION_WRITE_MAX_LIMIT,
      })
      detail = t('conversation.delegation.limit_write.detail', { slug, goal: delegation.goal })
      primaryLabel = t('conversation.delegation.allow_once')
      secondary = {
        label: t('conversation.delegation.no_limit_session'),
        decision: 'disable_limit_and_allow',
      }
      dismissLabel = t('conversation.delegation.skip')
      dismissTitle = t('conversation.delegation.skip_finish_title')
      break
    case 'limit_read_only':
      headline = t('conversation.delegation.limit_read_only.headline', {
        limit: DELEGATION_READ_ONLY_MAX_LIMIT,
      })
      detail = t('conversation.delegation.limit_read_only.detail', {
        slug,
        goal: delegation.goal,
      })
      primaryLabel = t('conversation.delegation.read_only_ask.primary')
      secondary = {
        label: t('conversation.delegation.no_limit_session'),
        decision: 'disable_limit_and_allow',
      }
      dismissLabel = t('conversation.delegation.skip')
      dismissTitle = t('conversation.delegation.skip_finish_title')
      break
  }

  const Icon =
    kind === 'read_only_ask'
      ? MessageSquarePlus
      : kind === 'write_git'
        ? PencilLine
        : kind === 'write_non_git'
          ? TriangleAlert
          : ShieldAlert

  return (
    <section
      aria-label={t('conversation.delegation.aria')}
      data-pact-delegation-bar={kind}
      data-pact-delegation-id={delegation.id}
      className={`flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-panel border px-3 py-2 text-caption ${
        isWarning
          ? 'border-status-warning/30 bg-status-warning-muted/60'
          : 'border-status-info/25 bg-status-info-muted/55'
      }`}
    >
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center ${
          isWarning ? 'text-status-warning-foreground' : 'text-status-info-foreground'
        }`}
      >
        <Icon className="size-4" strokeWidth={1.75} />
      </span>
      <p className="min-w-[14rem] flex-1 leading-snug text-primary">
        <strong className="font-medium">{headline}</strong>
        <span className="text-secondary">{detail}</span>
        {writeScope ? (
          <>
            {' '}
            <code className="rounded bg-code-surface px-1 py-0.5 font-mono text-[11px] text-code-foreground">
              {writeScope}
            </code>
          </>
        ) : null}
      </p>
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={controlsDisabled}
          onClick={() => trigger('allow_once')}
          className="pact-pressable inline-flex h-7 cursor-pointer items-center whitespace-nowrap rounded-lg border border-transparent bg-surface-inverse px-2.5 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          {pendingDecision === 'allow_once' ? t('conversation.delegation.starting') : primaryLabel}
        </button>
        {secondary ? (
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => trigger(secondary.decision)}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center whitespace-nowrap rounded-lg border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {pendingDecision === secondary.decision ? t('common.saving') : secondary.label}
          </button>
        ) : null}
        <button
          type="button"
          disabled={controlsDisabled}
          aria-label={dismissLabel}
          title={dismissTitle}
          onClick={() => trigger('decline')}
          className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
        </button>
      </div>
    </section>
  )
}
