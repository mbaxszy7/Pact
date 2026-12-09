import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  MessageSquarePlus,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import { useState } from 'react'

import type { LeadHandoffProposal } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

export interface LeadHandoffBarProps {
  readonly runId: string
  readonly proposal: LeadHandoffProposal
  readonly disabled?: boolean | undefined
  readonly onHandOff: (runId: string, visibleMessage: string) => Promise<boolean>
  readonly onDismiss: (runId: string) => Promise<boolean>
}

function formatHandoffTarget(
  proposal: Pick<LeadHandoffProposal, 'targetLabel'> &
    Partial<Pick<LeadHandoffProposal, 'targetProjectName' | 'crossProject'>>,
): string {
  if (
    proposal.crossProject &&
    proposal.targetProjectName &&
    !proposal.targetLabel.startsWith(`${proposal.targetProjectName} / `)
  ) {
    return `${proposal.targetProjectName} / ${proposal.targetLabel}`
  }
  return proposal.targetLabel
}

/**
 * Formats the exact plain-text message displayed in the handoff bar and sent verbatim to Lead.
 * Leading localized prose prevents untrusted specialist text from starting with `@role` or `/`.
 */
export function formatLeadHandoffMessage(
  proposal: Pick<LeadHandoffProposal, 'actionKind' | 'targetLabel' | 'draftInstruction'> &
    Partial<Pick<LeadHandoffProposal, 'targetProjectName' | 'crossProject'>>,
  t: I18nRuntime['t'],
): string {
  const params = {
    target: formatHandoffTarget(proposal),
    draft: proposal.draftInstruction,
  }
  if (proposal.actionKind === 'create_session') {
    return t('conversation.lead_handoff.message.create', params)
  }
  if (proposal.actionKind === 'organize_session') {
    return t('conversation.lead_handoff.message.organize', params)
  }
  return t('conversation.lead_handoff.message.send', params)
}

function HandoffKindIcon({
  actionKind,
}: {
  actionKind: LeadHandoffProposal['actionKind']
}): React.JSX.Element {
  if (actionKind === 'create_session') {
    return (
      <MessageSquarePlus
        aria-hidden="true"
        className="size-3.5 shrink-0 text-focus"
        strokeWidth={1.85}
      />
    )
  }
  if (actionKind === 'organize_session') {
    return (
      <SlidersHorizontal
        aria-hidden="true"
        className="size-3.5 shrink-0 text-secondary"
        strokeWidth={1.85}
      />
    )
  }
  return (
    <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.9} />
  )
}

export function LeadHandoffBar({
  runId,
  proposal,
  disabled = false,
  onHandOff,
  onDismiss,
}: LeadHandoffBarProps): React.JSX.Element {
  const { t } = useI18n()
  const [submitting, setSubmitting] = useState<'handoff' | 'dismiss' | null>(null)
  const [expanded, setExpanded] = useState(false)

  const targetDisplay = formatHandoffTarget(proposal)
  const visibleMessage = formatLeadHandoffMessage(proposal, t)
  const isLongDraft = visibleMessage.length > 220 || visibleMessage.split('\n').length > 4
  const busy = submitting !== null
  const controlsDisabled = disabled || busy

  const title =
    proposal.actionKind === 'create_session'
      ? t('conversation.lead_handoff.title.create', { target: targetDisplay })
      : proposal.actionKind === 'organize_session'
        ? t('conversation.lead_handoff.title.organize', { target: targetDisplay })
        : t('conversation.lead_handoff.title.send', { target: targetDisplay })

  const triggerHandOff = (): void => {
    if (controlsDisabled) return
    setSubmitting('handoff')
    void onHandOff(runId, visibleMessage).finally(() => {
      setSubmitting((current) => (current === 'handoff' ? null : current))
    })
  }

  const triggerDismiss = (): void => {
    if (busy) return
    setSubmitting('dismiss')
    void onDismiss(runId).finally(() => {
      setSubmitting((current) => (current === 'dismiss' ? null : current))
    })
  }

  return (
    <section
      aria-label={t('conversation.lead_handoff.aria')}
      data-pact-lead-handoff={proposal.id}
      className="rounded-xl border border-border-strong bg-surface-muted px-3 py-2.5 text-caption text-secondary"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 leading-snug">
          <HandoffKindIcon actionKind={proposal.actionKind} />
          <span className="min-w-0 truncate font-medium text-primary">{title}</span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={controlsDisabled}
            onClick={triggerHandOff}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-2.5 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-default disabled:opacity-40"
          >
            {submitting === 'handoff'
              ? t('conversation.lead_handoff.sending')
              : t('conversation.lead_handoff.action')}
          </button>
          <button
            type="button"
            disabled={busy}
            aria-label={t('conversation.lead_handoff.dismiss_aria')}
            title={t('conversation.lead_handoff.dismiss_aria')}
            onClick={triggerDismiss}
            className="grid size-7 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-raised hover:text-primary disabled:cursor-default disabled:opacity-40"
          >
            <X aria-hidden="true" className="size-3.5" strokeWidth={2} />
          </button>
        </div>
      </div>

      <div className="mt-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-caption text-primary">
        <p
          className={`whitespace-pre-wrap break-words leading-relaxed ${
            isLongDraft && !expanded ? 'line-clamp-4' : ''
          }`}
        >
          {visibleMessage}
        </p>
        {isLongDraft ? (
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            className="mt-1 inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-secondary hover:text-primary"
          >
            {expanded ? (
              <>
                <ChevronUp aria-hidden="true" className="size-3" strokeWidth={2} />
                {t('conversation.lead_handoff.hide_full')}
              </>
            ) : (
              <>
                <ChevronDown aria-hidden="true" className="size-3" strokeWidth={2} />
                {t('conversation.lead_handoff.show_full')}
              </>
            )}
          </button>
        ) : null}
      </div>
    </section>
  )
}
