import { MessageSquarePlus, PencilLine, ShieldAlert, TriangleAlert, X } from 'lucide-react'
import { useRef, useState } from 'react'

import type {
  DelegationApprovalDecision,
  RoleDelegationSummary,
  SessionRole,
  SessionRoleDelegationRespondInput,
} from '@pact/contracts'

import { allowedDecisionsForApprovalPrompt, DELEGATION_WRITE_MAX_LIMIT } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { speakerCrestClasses } from './conversation-view-helpers'

export interface DelegationProposalBarProps {
  readonly delegation: RoleDelegationSummary
  readonly role?: SessionRole | undefined
  readonly disabled?: boolean | undefined
  readonly onRespond: (input: SessionRoleDelegationRespondInput) => Promise<boolean>
}

/**
 * Unified compact 1-line delegation approval & limit bar (styled after Pact's
 * compact proposal geometry) driven strictly by the authoritative host `approvalPrompt`.
 */
export function DelegationProposalBar({
  delegation,
  role,
  disabled = false,
  onRespond,
}: DelegationProposalBarProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [submitting, setSubmitting] = useState<{
    delegationId: string
    promptId: string
    decision: DelegationApprovalDecision
  } | null>(null)
  const inFlightKeyRef = useRef<string | null>(null)

  const prompt = delegation.approvalPrompt
  if (!prompt) return null

  const allowed = allowedDecisionsForApprovalPrompt(prompt)
  const busy = submitting?.delegationId === delegation.id && submitting.promptId === prompt.promptId
  const pendingDecision = busy ? submitting.decision : undefined
  const controlsDisabled = disabled || busy
  const slug = `@${delegation.targetRoleSlug}`
  const roleLabel = delegation.targetRoleDisplayName || slug
  const hasUnconfirmedPriorWrite = prompt.unconfirmedPriorWrite === true
  // DESIGN.md: routine collaboration decisions use neutral raised surfaces;
  // reserve warning ochre strictly for non-Git writes that cannot be undone.
  const isIrreversibleWarning = prompt.noGitUndo === true || prompt.baseKind === 'write_non_git'
  const effectiveKind =
    prompt.baseKind === 'write_git' && isIrreversibleWarning ? 'write_non_git' : prompt.baseKind
  const barKind = effectiveKind ?? 'unconfirmed_prior_write'
  const writeScope =
    !isIrreversibleWarning &&
    (effectiveKind === 'write_git' || (!effectiveKind && hasUnconfirmedPriorWrite)) &&
    role?.writeScope &&
    role.writeScope.length > 0
      ? role.writeScope.join(', ')
      : undefined

  const trigger = (decision: DelegationApprovalDecision): void => {
    const flightKey = `${delegation.id}:${prompt.promptId}`
    if (controlsDisabled || !allowed.includes(decision) || inFlightKeyRef.current === flightKey) {
      return
    }
    inFlightKeyRef.current = flightKey
    setSubmitting({ delegationId: delegation.id, promptId: prompt.promptId, decision })
    void onRespond({
      delegationId: delegation.id,
      decision,
      expectedPromptId: prompt.promptId,
    }).finally(() => {
      if (inFlightKeyRef.current === flightKey) inFlightKeyRef.current = null
      setSubmitting((current) =>
        current?.delegationId === delegation.id && current.promptId === prompt.promptId
          ? null
          : current,
      )
    })
  }

  let headline: string
  let detail: string
  let primaryLabel: string
  let secondary: { label: string; decision: DelegationApprovalDecision } | undefined
  let dismissLabel: string
  let dismissTitle: string

  switch (effectiveKind) {
    case 'read_only_ask':
      headline = t('conversation.delegation.read_only_ask.headline', { slug })
      detail = ` — ${delegation.goal}`
      primaryLabel = t('conversation.delegation.read_only_ask.primary')
      secondary = allowed.includes('allow_session')
        ? {
            label: t('conversation.delegation.read_only_ask.secondary'),
            decision: 'allow_session',
          }
        : undefined
      dismissLabel = t('conversation.delegation.skip')
      dismissTitle = t('conversation.delegation.skip_consult_title')
      break
    case 'write_git':
      headline = t('conversation.delegation.write.headline', { slug })
      detail = hasUnconfirmedPriorWrite
        ? t('conversation.delegation.write_unconfirmed.detail', { goal: delegation.goal })
        : ` — ${delegation.goal}`
      primaryLabel = hasUnconfirmedPriorWrite
        ? t('conversation.delegation.continue_once')
        : t('conversation.delegation.allow_once')
      secondary = allowed.includes('allow_session')
        ? {
            label: t('conversation.delegation.allow_session', { slug }),
            decision: 'allow_session',
          }
        : undefined
      dismissLabel = t('conversation.delegation.decline')
      dismissTitle = t('conversation.delegation.decline_title')
      break
    case 'write_non_git':
      headline = t('conversation.delegation.write.headline', { slug })
      detail = hasUnconfirmedPriorWrite
        ? t('conversation.delegation.write_non_git_unconfirmed.detail', { goal: delegation.goal })
        : t('conversation.delegation.write_non_git.detail', { goal: delegation.goal })
      primaryLabel = t('conversation.delegation.write_non_git.primary')
      secondary = undefined
      dismissLabel = t('conversation.delegation.decline')
      dismissTitle = t('conversation.delegation.decline_title')
      break
    case 'limit_exceeded':
      headline = t('conversation.delegation.limit_write.headline', {
        limit: DELEGATION_WRITE_MAX_LIMIT,
      })
      detail = isIrreversibleWarning
        ? hasUnconfirmedPriorWrite
          ? t('conversation.delegation.limit_write_non_git_unconfirmed.detail', {
              slug,
              goal: delegation.goal,
            })
          : t('conversation.delegation.limit_write_non_git.detail', {
              slug,
              goal: delegation.goal,
            })
        : hasUnconfirmedPriorWrite
          ? t('conversation.delegation.limit_write_unconfirmed.detail', {
              slug,
              goal: delegation.goal,
            })
          : t('conversation.delegation.limit_write.detail', { slug, goal: delegation.goal })
      primaryLabel = isIrreversibleWarning
        ? t('conversation.delegation.write_non_git.primary')
        : hasUnconfirmedPriorWrite
          ? t('conversation.delegation.continue_once')
          : t('conversation.delegation.allow_once')
      secondary = allowed.includes('disable_limit_and_allow')
        ? {
            label: t('conversation.delegation.no_limit_session'),
            decision: 'disable_limit_and_allow',
          }
        : undefined
      dismissLabel =
        hasUnconfirmedPriorWrite || isIrreversibleWarning
          ? t('conversation.delegation.decline')
          : t('conversation.delegation.skip')
      dismissTitle =
        hasUnconfirmedPriorWrite || isIrreversibleWarning
          ? t('conversation.delegation.decline_title')
          : t('conversation.delegation.skip_finish_title')
      break
    default:
      if (isIrreversibleWarning) {
        headline = t('conversation.delegation.write.headline', { slug })
        detail = t('conversation.delegation.write_non_git_unconfirmed.detail', {
          goal: delegation.goal,
        })
        primaryLabel = t('conversation.delegation.write_non_git.primary')
      } else {
        headline = t('conversation.delegation.unconfirmed.headline', { role: roleLabel })
        detail = t('conversation.delegation.unconfirmed.detail', { goal: delegation.goal })
        primaryLabel = t('conversation.delegation.continue_once')
      }
      secondary = undefined
      dismissLabel = t('conversation.delegation.decline')
      dismissTitle = t('conversation.delegation.decline_title')
      break
  }

  const Icon = isIrreversibleWarning
    ? TriangleAlert
    : effectiveKind === 'read_only_ask'
      ? MessageSquarePlus
      : effectiveKind === 'limit_exceeded'
        ? ShieldAlert
        : PencilLine

  return (
    <section
      aria-label={t('conversation.delegation.aria')}
      data-pact-delegation-bar={barKind}
      data-pact-delegation-id={delegation.id}
      data-pact-delegation-prompt-id={prompt.promptId}
      data-pact-delegation-unconfirmed-prior-write={hasUnconfirmedPriorWrite ? 'true' : undefined}
      data-pact-delegation-no-git-undo={isIrreversibleWarning ? 'true' : undefined}
      className={`flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-panel border px-3.5 py-2.5 text-caption shadow-xs ${
        isIrreversibleWarning
          ? 'border-status-warning/35 bg-status-warning-muted/60'
          : 'border-border bg-surface-raised'
      }`}
    >
      {isIrreversibleWarning || effectiveKind === 'limit_exceeded' ? (
        <span
          aria-hidden="true"
          className={`inline-flex shrink-0 items-center ${
            isIrreversibleWarning ? 'text-status-warning-foreground' : 'text-secondary'
          }`}
        >
          <Icon className="size-4" strokeWidth={1.75} />
        </span>
      ) : (
        <span
          className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-caption font-medium ${speakerCrestClasses(delegation.targetAgentId)}`}
        >
          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
          <span>{slug}</span>
        </span>
      )}
      <p className="min-w-[14rem] flex-1 leading-snug text-primary">
        <strong className="font-medium">{headline}</strong>
        <span className="text-secondary">{detail}</span>
        {writeScope ? (
          <>
            {' '}
            <code className="rounded-md bg-code-surface px-1.5 py-0.5 font-mono text-caption text-code-foreground">
              {writeScope}
            </code>
          </>
        ) : null}
      </p>
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
        {allowed.includes('allow_once') ? (
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => trigger('allow_once')}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center whitespace-nowrap rounded-control border border-transparent bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {pendingDecision === 'allow_once'
              ? t('conversation.delegation.starting')
              : primaryLabel}
          </button>
        ) : null}
        {secondary ? (
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => trigger(secondary.decision)}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center whitespace-nowrap rounded-control border border-border-strong bg-surface px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {pendingDecision === secondary.decision ? t('common.saving') : secondary.label}
          </button>
        ) : null}
        {allowed.includes('decline') ? (
          <button
            type="button"
            disabled={controlsDisabled}
            aria-label={dismissLabel}
            title={dismissTitle}
            onClick={() => trigger('decline')}
            className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-control text-secondary hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
          </button>
        ) : null}
      </div>
    </section>
  )
}
