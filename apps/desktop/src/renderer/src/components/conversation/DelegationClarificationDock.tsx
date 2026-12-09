import { ShieldAlert } from 'lucide-react'
import { useState } from 'react'

import type {
  RoleDelegationApprovalKind,
  RoleDelegationDecision,
  RoleDelegationSummary,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface DelegationClarificationDockProps {
  readonly delegation: RoleDelegationSummary
  readonly disabled?: boolean | undefined
  readonly onRespond: (
    delegationId: string,
    decision: RoleDelegationDecision,
    expectedApprovalKind?: RoleDelegationApprovalKind,
    answer?: string,
  ) => Promise<boolean>
}

/**
 * Compact decision dock anchored directly above Composer when a parallel specialist
 * escalates a product/security decision that the Lead could not resolve silently.
 */
export function DelegationClarificationDock({
  delegation,
  disabled = false,
  onRespond,
}: DelegationClarificationDockProps): React.JSX.Element | null {
  const { t } = useI18n()
  const clarification = delegation.clarification
  const [submitting, setSubmitting] = useState(false)
  const [customReply, setCustomReply] = useState('')

  if (!clarification || clarification.status !== 'pending_user') return null

  const controlsDisabled = disabled || submitting
  const options = clarification.options ?? []

  const submitAnswer = (answer: string): void => {
    const trimmed = answer.trim()
    if (!trimmed || controlsDisabled) return
    setSubmitting(true)
    void onRespond(delegation.id, 'answer_clarification', undefined, trimmed)
      .then((ok) => {
        if (ok) setCustomReply('')
        return ok
      })
      .finally(() => setSubmitting(false))
  }

  return (
    <section
      aria-label={t('conversation.clarification.aria')}
      data-pact-clarification-dock={delegation.id}
      className="flex flex-col gap-2 rounded-panel border border-status-warning/35 bg-status-warning-muted/60 px-3.5 py-2.5 text-caption"
    >
      <div className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className="mt-0.5 inline-flex shrink-0 items-center text-status-warning-foreground"
        >
          <ShieldAlert className="size-4" strokeWidth={1.8} />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="font-medium text-primary">
            {t('conversation.clarification.title', { slug: delegation.targetRoleSlug })}
          </div>
          <p className="leading-snug text-secondary">{clarification.question}</p>
        </div>
      </div>

      {options.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-6">
          {options.map((option, index) => {
            const isPrimary = option.recommended ?? index === 0
            return (
              <button
                key={option.label}
                type="button"
                disabled={controlsDisabled}
                onClick={() => submitAnswer(option.label)}
                className={`pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                  isPrimary
                    ? 'border-transparent bg-surface-inverse text-inverse hover:opacity-90'
                    : 'border-border bg-surface text-primary hover:bg-surface-muted'
                }`}
              >
                <span>{option.label}</span>
                {isPrimary && (option.recommended || options.length > 1) ? (
                  <span className="text-[10.5px] opacity-75">
                    {t('conversation.clarification.recommended')}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}

      <form
        className="flex items-center gap-1.5 pl-6"
        onSubmit={(event) => {
          event.preventDefault()
          submitAnswer(customReply)
        }}
      >
        <input
          type="text"
          value={customReply}
          disabled={controlsDisabled}
          onChange={(event) => setCustomReply(event.target.value)}
          placeholder={t('conversation.clarification.reply_placeholder')}
          className="h-7 min-w-0 flex-1 rounded-lg border border-border bg-surface px-2.5 text-caption text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={controlsDisabled || !customReply.trim()}
          className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-primary transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          {t('conversation.clarification.send')}
        </button>
      </form>
    </section>
  )
}
