import { LoaderCircle, Sparkles } from 'lucide-react'

import type { AnchoredComment } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

interface SentCommentsProps {
  comments: AnchoredComment[] | undefined
  loading: boolean
  error?: string | undefined
  commentOnly: boolean
  onRetry: () => void
  onOpenComment: (comment: AnchoredComment) => void
  hasMore?: boolean | undefined
  hasEarlier?: boolean | undefined
  paging?: boolean | undefined
  onNext?: (() => void) | undefined
  onFirst?: (() => void) | undefined
}

export function SentComments({
  comments,
  loading,
  error,
  commentOnly,
  onRetry,
  onOpenComment,
  hasMore,
  hasEarlier,
  paging,
  onNext,
  onFirst,
}: SentCommentsProps): React.JSX.Element {
  const { t } = useI18n()
  const commentsLabel = comments?.length
    ? t('conversation.sent_comments.label', { count: comments.length })
    : ''
  return (
    <div className={commentOnly ? 'mt-2' : 'mt-3 border-t border-border/55 pt-2'}>
      {comments?.length ? (
        <div aria-label={commentsLabel}>
          <p className="text-caption font-medium text-tertiary">{commentsLabel}</p>
          <div className="mt-1.5 space-y-2">
            {comments.map((comment) => {
              const unavailable = comment.anchor.type === 'unavailable'
              const hasBody = Boolean(comment.body.trim())
              const trailStep =
                comment.anchor.type === 'file' &&
                comment.anchor.trail?.stepNumber !== undefined &&
                comment.anchor.trail.totalSteps !== undefined &&
                comment.anchor.trail.stepTitle
                  ? {
                      current: comment.anchor.trail.stepNumber,
                      total: comment.anchor.trail.totalSteps,
                      title: comment.anchor.trail.stepTitle,
                    }
                  : undefined
              const content = (
                <>
                  {trailStep ? (
                    <span
                      data-pact-sent-comment-trail-badge
                      className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-focus"
                    >
                      <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
                      <span className="truncate">
                        {t('code_trail.comment_source_step', trailStep)}
                      </span>
                    </span>
                  ) : null}
                  <span
                    className={`block ${hasBody ? 'text-tertiary' : 'text-secondary'} ${unavailable ? 'whitespace-pre-wrap break-words' : 'line-clamp-2'}`}
                  >
                    “{comment.anchor.quote}”
                  </span>
                  {hasBody ? (
                    <span className="mt-1 block whitespace-pre-wrap break-words text-primary">
                      {comment.body}
                    </span>
                  ) : null}
                  {comment.anchor.type === 'unavailable' ? (
                    <span className="mt-1.5 block text-secondary">
                      <span className="font-medium">
                        {t('conversation.comment_source.unavailable')}
                      </span>{' '}
                      · {comment.anchor.reason}
                    </span>
                  ) : null}
                </>
              )
              return unavailable ? (
                <div
                  key={comment.id}
                  className="block w-full rounded-control border border-border/75 bg-surface-raised/20 px-2.5 py-2 text-left text-caption text-secondary"
                >
                  {content}
                </div>
              ) : (
                <button
                  key={comment.id}
                  className="block w-full rounded-control border border-border/75 bg-surface-raised/20 px-2.5 py-2 text-left text-caption text-secondary transition-colors duration-150 hover:border-border-strong hover:bg-surface-raised/40 focus-visible:outline-2 focus-visible:outline-focus"
                  type="button"
                  onClick={() => onOpenComment(comment)}
                >
                  {content}
                </button>
              )
            })}
          </div>
        </div>
      ) : error ? (
        <p className="flex items-center gap-2 text-caption text-secondary" role="alert">
          {t('conversation.sent_comments.unavailable')}
          <button
            className="min-h-8 font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
            type="button"
            onClick={onRetry}
          >
            {t('side_chats.retry')}
          </button>
        </p>
      ) : loading ? (
        <output
          className="inline-flex min-h-5 items-center text-tertiary"
          aria-label={t('conversation.sent_comments.loading_aria')}
        >
          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" strokeWidth={1.8} />
        </output>
      ) : null}
      {onFirst && !loading && (hasMore || hasEarlier || !comments?.length) ? (
        <div className="mt-1 flex items-center gap-2 text-caption text-secondary">
          {hasEarlier || !comments?.length ? (
            <button
              type="button"
              disabled={paging}
              onClick={onFirst}
              className="min-h-7 rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {comments?.length
                ? t('conversation.sent_comments.first')
                : t('conversation.sent_comments.view')}
            </button>
          ) : null}
          {hasMore && comments?.length && onNext ? (
            <button
              type="button"
              disabled={paging}
              onClick={onNext}
              className="min-h-7 rounded-control px-1.5 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
            >
              {paging ? t('nav.loading') : t('conversation.sent_comments.more')}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
