import { MessageSquareText } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { agentDisplayName, type CollaborationDocument, type RuntimeAgentId } from '@pact/contracts'

import type { ProjectFileTarget } from './MessageMarkdown'

import { useI18n } from '../../i18n/LocaleProvider'
import { CollaborationDocumentView } from './CollaborationDocumentView'
import {
  sameDecision,
  hasDecisionAnswers,
  type DecisionAnswerDraft,
  type DecisionReplyContext,
} from './useConversation'

type QuestionCardProps = {
  sessionId: string
  runId: string
  messageId?: string | undefined
  actor?: RuntimeAgentId | undefined
  speakerLabel?: string | undefined
  disabled: boolean
  onOpenProjectFile: (target: ProjectFileTarget) => void
  decision: DecisionReplyContext
  draft?: DecisionAnswerDraft | undefined
  onDraftChange?: ((draft: DecisionAnswerDraft) => boolean) | undefined
  onClearDraft?: ((keepInMessage: boolean) => boolean) | undefined
  onSubmit: () => void
  canSubmit: boolean
}

export function CollaborationQuestionCard(props: QuestionCardProps): React.JSX.Element {
  return props.decision.questions.length ? (
    <DecisionQuestions {...props} decision={props.decision} />
  ) : (
    <LegacyQuestionCard {...props} />
  )
}

/** Fields edit the Session's existing draft; only the shared Send owner admits a reply. */
function DecisionQuestions({
  decision,
  draft,
  actor,
  speakerLabel,
  disabled,
  onDraftChange,
  onClearDraft,
  onSubmit,
  canSubmit,
}: QuestionCardProps & { decision: DecisionReplyContext }): React.JSX.Element {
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
      <div className="max-h-[min(40vh,28rem)] overflow-auto px-group">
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
      </div>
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

/** The current decision's original reply, with submission owned by the existing Composer. */
function LegacyQuestionCard({
  sessionId,
  runId,
  messageId,
  disabled,
  actor,
  speakerLabel,
  onOpenProjectFile,
  decision,
  draft,
  onDraftChange,
  onClearDraft,
  onSubmit,
  canSubmit,
}: QuestionCardProps): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const stale = hasDecisionAnswers(draft) && !sameDecision(draft?.reference, decision.reference)
  const [editError, setEditError] = useState<string>()
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [state, setState] = useState<{
    source?: CollaborationDocument
    taskId?: string
    actor?: RuntimeAgentId
    error?: string
  }>({})
  useEffect(() => {
    if (!expanded) return undefined
    let current = true
    void window.pact
      .getConversation({ scope: 'collaboration', sessionId, runId, projection: 'report' })
      .then((response) => {
        if (!current) return undefined
        if (!response.ok || response.value.scope !== 'collaboration')
          throw new Error(
            response.ok
              ? tRef.current('conversation.question.load_failed')
              : response.error.message,
          )
        const view = response.value.view
        const source = view.documents?.find((entry) => entry.key === 'report')?.source
        if (!source) throw new Error(tRef.current('conversation.question.original_unavailable'))
        setState({
          source,
          ...(view.task ? { taskId: view.task.id, actor: view.task.actor } : {}),
        })
        return undefined
      })
      .catch((error: unknown) => {
        if (current)
          setState({
            error:
              error instanceof Error
                ? error.message
                : tRef.current('conversation.question.load_failed'),
          })
      })
    return () => {
      current = false
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry explicitly reissues the failed immutable-source read.
  }, [sessionId, runId, retry, expanded])
  const speaker =
    speakerLabel ?? (actor ? agentDisplayName(actor) : t('conversation.role.agent_generic'))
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
      {!expanded ? (
        <p className="px-group pb-3 text-secondary">
          {t('conversation.question.read_then_answer')}
        </p>
      ) : (
        <section
          className="max-h-[min(32vh,22rem)] overflow-auto px-group pb-3"
          aria-label={t('conversation.question.request_aria')}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The bounded reading region must support keyboard scrolling.
          tabIndex={0}
        >
          {state.source ? (
            <CollaborationDocumentView
              key={state.source.id}
              sessionId={sessionId}
              runId={runId}
              source={state.source}
              messageId={messageId ?? runId}
              displayContext={{ taskId: state.taskId }}
              onOpenProjectFile={onOpenProjectFile}
            />
          ) : state.error ? (
            <div role="alert" className="text-secondary">
              <p>{state.error}</p>
              <button
                type="button"
                className="mt-2 min-h-8 rounded-control px-2 font-medium text-primary hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => {
                  setState({})
                  setRetry((value) => value + 1)
                }}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <output className="block text-secondary">
              {t('conversation.question.loading_request')}
            </output>
          )}
        </section>
      )}
      {stale ? (
        <div role="alert" className="px-group pb-3 text-secondary">
          <p>{t('conversation.question.stale_notice')}</p>
          <button
            type="button"
            disabled={disabled}
            className="min-h-8 px-2 underline"
            onClick={() => onClearDraft?.(true)}
          >
            {t('conversation.question.move_to_composer')}
          </button>
          <button
            type="button"
            disabled={disabled}
            className="min-h-8 px-2 underline"
            onClick={() => onClearDraft?.(false)}
          >
            {t('conversation.question.discard_answers')}
          </button>
        </div>
      ) : null}
      <label className="block px-group pb-3 text-secondary">
        <span>{t('conversation.question.your_answer')}</span>
        <textarea
          rows={3}
          maxLength={4096}
          disabled={disabled || stale}
          value={!stale ? (draft?.originalReply ?? '') : ''}
          onChange={(event) => {
            if (
              !onDraftChange?.({
                ...decision,
                answers: {},
                originalReply: event.currentTarget.value,
              })
            )
              setEditError(t('conversation.question.save_edit_failed'))
            else setEditError(undefined)
          }}
          className="mt-1 block min-h-16 w-full resize-y rounded-control border border-border bg-surface px-3 py-2 text-body text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
        />
      </label>
      {editError ? (
        <p role="alert" className="px-group pb-2 text-danger">
          {editError}
        </p>
      ) : null}
      <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-group py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="min-h-8 rounded-control px-2 font-medium text-secondary hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {expanded
            ? t('conversation.question.hide_original')
            : t('conversation.question.read_original')}
        </button>
        <button
          type="button"
          disabled={disabled || stale || !canSubmit}
          onClick={onSubmit}
          className="min-h-8 rounded-control bg-surface-inverse px-3 py-1.5 font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-45"
        >
          {t('conversation.question.send_answer')}
        </button>
      </footer>
    </section>
  )
}
