import { useEffect, useRef, useState } from 'react'

import type {
  DelegationClarification,
  RoleDelegationSummary,
  SessionRoleDelegationRespondInput,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { speakerCrestClasses } from './conversation-view-helpers'

export interface DelegationClarificationDockProps {
  readonly delegation: RoleDelegationSummary
  readonly disabled?: boolean | undefined
  readonly onRespond: (input: SessionRoleDelegationRespondInput) => Promise<boolean>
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
  const { id, sessionId } = delegation
  const pending = delegation.clarification?.status === 'pending_user'
  const [submitting, setSubmitting] = useState(false)
  const inFlightIdRef = useRef<string | null>(null)
  const [customReply, setCustomReply] = useState('')
  const [attempt, retry] = useState(0)
  const [original, setOriginal] = useState<{
    id: string
    sessionId: string
    attempt: number
    question: DelegationClarification | null
  }>()
  useEffect(() => {
    if (!pending) return undefined
    let current = true
    void (async () => {
      let question: DelegationClarification | null = null
      try {
        const result = await window.pact.getConversation({
          scope: 'delegation-clarification',
          sessionId,
          delegationId: id,
        })
        if (
          result.ok &&
          result.value.scope === 'delegation-clarification' &&
          result.value.sessionId === sessionId &&
          result.value.delegationId === id &&
          result.value.clarification?.status === 'pending_user'
        )
          question = result.value.clarification
      } catch {
        /* Never submit a clipped projection after a failed detail read. */
      }
      if (current) setOriginal({ id, sessionId, attempt, question })
    })()
    return () => {
      current = false
    }
  }, [pending, id, sessionId, attempt])

  if (!pending) return null
  const clarification =
    original?.id === id && original.sessionId === sessionId && original.attempt === attempt
      ? original.question
      : undefined
  if (!clarification)
    return (
      <output className="flex items-center justify-between gap-2 rounded-panel border border-border bg-surface-raised px-3.5 py-2.5 text-caption text-secondary shadow-xs">
        {clarification === null
          ? t('conversation.clarification.load_error')
          : t('conversation.clarification.loading')}
        {clarification === null && (
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-control px-2 py-0.5 font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            onClick={() => retry(attempt + 1)}
          >
            {t('common.retry')}
          </button>
        )}
      </output>
    )
  const controlsDisabled = disabled || submitting
  const options = (clarification.options ?? []).map((option, optionIndex) => ({
    option,
    optionIndex,
    key: id + '-' + optionIndex,
  }))

  const submitAnswer = (answer: string | { optionIndex: number }): void => {
    const trimmed = typeof answer === 'string' ? answer.trim() : answer
    if (!trimmed || controlsDisabled || inFlightIdRef.current === delegation.id) return
    inFlightIdRef.current = delegation.id
    setSubmitting(true)
    void onRespond({
      delegationId: delegation.id,
      decision: 'answer_clarification',
      answer: trimmed,
    })
      .then((ok) => {
        if (ok) setCustomReply('')
        return ok
      })
      .finally(() => {
        if (inFlightIdRef.current === delegation.id) inFlightIdRef.current = null
        setSubmitting(false)
      })
  }

  return (
    <ScrollArea
      as="section"
      axis="y"
      inset="compact"
      aria-label={t('conversation.clarification.aria')}
      data-pact-clarification-dock={delegation.id}
      className="max-h-[42vh] rounded-panel border border-border bg-surface-raised p-3.5 text-caption shadow-xs"
      viewportClassName="flex flex-col gap-3 [overflow-wrap:anywhere]"
    >
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-caption font-medium ${speakerCrestClasses(delegation.targetAgentId)}`}
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            <span>@{delegation.targetRoleSlug}</span>
          </span>
          <span className="font-medium text-secondary">
            {t('conversation.clarification.prompt_label')}
          </span>
        </div>
        <p className="text-ui font-medium leading-snug text-primary">{clarification.question}</p>
      </div>

      {options.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {options.map(({ option, optionIndex: index, key }) => {
            const isRecommended = option.recommended === true
            return (
              <button
                key={key}
                type="button"
                disabled={controlsDisabled}
                onClick={() => submitAnswer({ optionIndex: index })}
                className={`pact-pressable flex w-full cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                  isRecommended
                    ? 'border-focus/30 bg-accent-soft/55 hover:border-focus/55 hover:bg-accent-soft/80'
                    : 'border-border bg-surface hover:border-border-strong hover:bg-surface-muted/65'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-md font-mono text-caption font-medium tabular-nums ${
                    isRecommended
                      ? 'bg-focus text-white dark:text-inverse'
                      : 'bg-surface-muted text-secondary'
                  }`}
                >
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap text-session leading-relaxed text-primary">
                  {option.label}
                </span>
                {isRecommended ? (
                  <span className="mt-0.5 shrink-0 rounded-pill bg-status-info-muted px-2 py-0.5 text-caption font-medium text-status-info-foreground">
                    {t('conversation.clarification.recommended')}
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}

      <form
        className="flex items-center gap-2 rounded-xl border border-border-strong/80 bg-surface px-2.5 py-1 transition-colors focus-within:border-focus focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-focus"
        onSubmit={(event) => {
          event.preventDefault()
          submitAnswer(customReply)
        }}
      >
        <input
          type="text"
          maxLength={600}
          value={customReply}
          disabled={controlsDisabled}
          onChange={(event) => setCustomReply(event.target.value)}
          placeholder={t('conversation.clarification.reply_placeholder')}
          className="h-7 min-w-0 flex-1 bg-transparent px-1 text-caption text-primary placeholder:text-tertiary focus:outline-none disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={controlsDisabled || !customReply.trim()}
          className="pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-35"
        >
          {t('conversation.clarification.send')}
        </button>
      </form>
    </ScrollArea>
  )
}
