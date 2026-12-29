import { MessageSquareText } from 'lucide-react'
import { useState } from 'react'

import { agentDisplayName, type RuntimeAgentId } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import {
  sameDecision,
  hasDecisionAnswers,
  type DecisionAnswerDraft,
  type DecisionReplyContext,
} from './useConversation'

type QuestionCardProps = {
  actor?: RuntimeAgentId | undefined
  speakerLabel?: string | undefined
  disabled: boolean
  decision: DecisionReplyContext
  draft?: DecisionAnswerDraft | undefined
  onDraftChange?: ((draft: DecisionAnswerDraft) => boolean) | undefined
  onClearDraft?: ((keepInMessage: boolean) => boolean) | undefined
  onSubmit: () => void
  canSubmit: boolean
}

/** Fields edit the Session's existing draft; only the shared Send owner admits a reply. */
export function CollaborationQuestionCard({
  decision,
  draft,
  actor,
  speakerLabel,
  disabled,
  onDraftChange,
  onClearDraft,
  onSubmit,
  canSubmit,
}: QuestionCardProps): React.JSX.Element {
  const { t } = useI18n()
  const [error, setError] = useState<string>()
  const stale = hasDecisionAnswers(draft) && !sameDecision(draft?.reference, decision.reference)
  const answers = !stale ? (draft?.answers ?? {}) : {}
  const speaker =
    speakerLabel ?? (actor ? agentDisplayName(actor) : t('conversation.role.agent_generic'))
  const change = (id: string, value: { optionIds: string[]; text: string }): void => {
    if (!onDraftChange?.({ ...decision, answers: { ...answers, [id]: value } }))
      setError(t('conversation.question.save_edit_failed'))
    else setError(undefined)
  }
  return (
    <section
      aria-label={t('conversation.question.aria')}
      className="rounded-control border border-border bg-surface-muted text-caption"
    >
      <header className="flex items-center gap-2.5 px-group py-3">
        <MessageSquareText
          aria-hidden="true"
          className="size-4 shrink-0 text-secondary"
          strokeWidth={1.75}
        />
        <h2 className="font-medium text-primary">
          {t('conversation.question.needs_input', { speaker })}
        </h2>
      </header>
      {stale ? (
        <div role="alert" className="px-group pb-3 text-secondary">
          <p>{t('conversation.question.stale_notice')}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={disabled}
              onClick={() => onClearDraft?.(true)}
              className="min-h-8 rounded-control px-2 font-medium text-primary hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('conversation.question.move_to_composer')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onClearDraft?.(false)}
              className="min-h-8 rounded-control px-2 hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('conversation.question.discard_answers')}
            </button>
          </div>
        </div>
      ) : null}
      <ScrollArea inset="compact" className="max-h-[min(40vh,28rem)] px-group">
        {decision.questions.map((question, index) => {
          const answer = answers[question.id] ?? { optionIds: [], text: '' }
          return (
            <fieldset
              key={question.id}
              disabled={disabled || stale}
              className="min-w-0 border-t border-border py-group first:border-0 first:pt-0"
            >
              <legend className="max-w-full break-words text-body font-medium text-primary">
                {decision.questions.length > 1 ? `${index + 1}. ` : ''}
                {question.prompt}
              </legend>
              {question.options?.length ? (
                <div className="mt-2 space-y-1">
                  <p className="text-secondary">
                    {question.selection === 'multiple'
                      ? t('conversation.question.choose_multiple')
                      : t('conversation.question.choose_single')}
                  </p>
                  {question.options.map((option) => (
                    <label
                      key={option.id}
                      className="flex cursor-pointer items-start gap-2.5 rounded-control px-2 py-2 hover:bg-surface-raised"
                    >
                      <input
                        type={question.selection === 'multiple' ? 'checkbox' : 'radio'}
                        name={`${decision.reference.runId}:${question.id}`}
                        checked={answer.optionIds.includes(option.id)}
                        onChange={(event) =>
                          change(question.id, {
                            ...answer,
                            optionIds:
                              question.selection === 'single'
                                ? [option.id]
                                : event.currentTarget.checked
                                  ? [...answer.optionIds, option.id]
                                  : answer.optionIds.filter((id) => id !== option.id),
                          })
                        }
                        className="mt-0.5 size-4 shrink-0 accent-focus"
                      />
                      <span className="min-w-0 break-words">
                        <span className="font-medium text-primary">{option.label}</span>
                        {option.description ? (
                          <span className="mt-0.5 block text-secondary">{option.description}</span>
                        ) : null}
                      </span>
                    </label>
                  ))}
                  {answer.optionIds.length ? (
                    <button
                      type="button"
                      onClick={() => change(question.id, { ...answer, optionIds: [] })}
                      className="min-h-8 rounded-control px-2 text-secondary hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-focus"
                    >
                      {t('conversation.question.clear_selection')}
                    </button>
                  ) : null}
                </div>
              ) : null}
              <label className="mt-2 block text-secondary">
                <span>{t('conversation.question.answer_context_label')}</span>
                <textarea
                  value={answer.text}
                  maxLength={4096}
                  rows={2}
                  onChange={(event) =>
                    change(question.id, { ...answer, text: event.currentTarget.value })
                  }
                  className="mt-1 block min-h-16 w-full resize-y rounded-control border border-border bg-surface px-3 py-2 text-body text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                />
              </label>
            </fieldset>
          )
        })}
      </ScrollArea>
      {error ? (
        <p role="alert" className="px-group pb-2 text-danger">
          {error}
        </p>
      ) : null}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-group py-2">
        <p className="max-w-[56ch] text-secondary">{t('conversation.question.no_code_auth')}</p>
        <button
          type="button"
          title={t('conversation.question.send_answers_title')}
          disabled={disabled || stale || !canSubmit}
          onClick={onSubmit}
          className="min-h-8 rounded-control bg-surface-inverse px-3 py-1.5 font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-45"
        >
          {t('conversation.question.send_answers')}
        </button>
      </footer>
    </section>
  )
}
