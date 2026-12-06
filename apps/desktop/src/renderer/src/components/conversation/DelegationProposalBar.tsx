import { MessageSquarePlus, PencilLine, ShieldAlert, TriangleAlert, X } from 'lucide-react'
import { useState } from 'react'

import type {
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RoleDelegationSummary,
  SessionRole,
} from '@pact/contracts'

import { DELEGATION_READ_ONLY_MAX_LIMIT, DELEGATION_WRITE_MAX_LIMIT } from '@pact/contracts'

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
      headline = `Lead wants to consult ${slug}`
      detail = ` — ${delegation.goal}`
      primaryLabel = 'Ask once'
      secondary = { label: 'Auto-approve in session', decision: 'allow_session' }
      dismissLabel = 'Skip'
      dismissTitle = 'Skip consultation'
      break
    case 'write_git':
      headline = `Lead wants ${slug} to edit files`
      detail = ` — ${delegation.goal}`
      primaryLabel = 'Allow once'
      secondary = { label: `Allow ${slug} in session`, decision: 'allow_session' }
      dismissLabel = 'Decline'
      dismissTitle = 'Decline edit delegation'
      break
    case 'write_non_git':
      headline = `Lead wants ${slug} to edit files`
      detail = ' — not a Git repo, so edits can’t be undone in Pact.'
      primaryLabel = 'Allow once without Undo'
      secondary = undefined
      dismissLabel = 'Decline'
      dismissTitle = 'Decline edit delegation'
      break
    case 'limit_write':
      headline = `${DELEGATION_WRITE_MAX_LIMIT} edit delegations reached`
      detail = ` — Lead wants ${slug} to ${delegation.goal}`
      primaryLabel = 'Allow once'
      secondary = { label: 'No limit in this session', decision: 'disable_limit_and_allow' }
      dismissLabel = 'Skip'
      dismissTitle = 'Skip and let Lead finish'
      break
    case 'limit_read_only':
      headline = `${DELEGATION_READ_ONLY_MAX_LIMIT} read-only consultations reached`
      detail = ` — Lead wants to ask ${slug} about ${delegation.goal}`
      primaryLabel = 'Ask once'
      secondary = { label: 'No limit in this session', decision: 'disable_limit_and_allow' }
      dismissLabel = 'Skip'
      dismissTitle = 'Skip and let Lead finish'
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
      aria-label="Role delegation approval"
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
          {pendingDecision === 'allow_once' ? 'Starting…' : primaryLabel}
        </button>
        {secondary ? (
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => trigger(secondary.decision)}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center whitespace-nowrap rounded-lg border border-border-strong bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {pendingDecision === secondary.decision ? 'Saving…' : secondary.label}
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
