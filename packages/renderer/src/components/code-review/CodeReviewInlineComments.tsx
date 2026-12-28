import { AlertTriangle, MessageSquare, Sparkles, Trash2, X } from 'lucide-react'
import { useEffect, useRef } from 'react'

import type { AnchoredComment, WorkspaceHunkOverlapComment } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export function CodeReviewInlineCommentCard({
  comment,
  onDelete,
}: {
  readonly comment: AnchoredComment
  readonly onDelete?: ((commentId: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const anchor = comment.anchor
  const lineLabel =
    anchor.type === 'file'
      ? anchor.endLine > anchor.startLine
        ? t('code_review.comment.range_label', {
            start: anchor.startLine,
            end: anchor.endLine,
          })
        : t('code_review.comment.line_label', { line: anchor.startLine })
      : ''

  const trailStepMeta =
    anchor.type === 'file' &&
    anchor.trail?.stepNumber !== undefined &&
    anchor.trail.totalSteps !== undefined &&
    anchor.trail.stepTitle
      ? {
          stepNumber: anchor.trail.stepNumber,
          totalSteps: anchor.trail.totalSteps,
          stepTitle: anchor.trail.stepTitle,
        }
      : undefined

  return (
    <div
      data-pact-inline-comment-card={comment.id}
      className="pointer-events-auto my-1 w-fit max-w-[640px] min-w-[min(320px,100%)] rounded-xl border border-border-strong bg-surface-raised px-3 py-2 text-caption shadow-xs"
    >
      <div className="mb-1 flex flex-wrap items-center gap-2">
        {trailStepMeta ? (
          <>
            <span
              data-pact-inline-comment-trail-badge
              className="inline-flex shrink-0 items-center gap-1 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-focus"
            >
              <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
              <span>
                {t('code_trail.step_label', {
                  current: trailStepMeta.stepNumber,
                  total: trailStepMeta.totalSteps,
                })}
              </span>
            </span>
            <span className="max-w-[260px] truncate font-medium text-primary">
              {trailStepMeta.stepTitle}
            </span>
            <span className="font-mono text-[11px] text-tertiary">{lineLabel}</span>
          </>
        ) : (
          <>
            <MessageSquare
              aria-hidden="true"
              className="size-3.5 shrink-0 text-focus"
              strokeWidth={1.75}
            />
            <span className="font-mono text-[11px] font-medium text-secondary">{lineLabel}</span>
          </>
        )}
        {comment.status === 'draft' ? (
          <span className="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-primary">
            {t('code_review.comment.draft_badge')}
          </span>
        ) : null}
        {comment.status === 'draft' && onDelete ? (
          <button
            type="button"
            aria-label={t('code_review.comment.delete')}
            data-pact-delete-inline-comment={comment.id}
            className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 pl-3 text-[11px] text-tertiary hover:bg-row-hover hover:text-status-danger-foreground"
            onClick={() => onDelete(comment.id)}
          >
            <Trash2 aria-hidden="true" className="size-3" strokeWidth={1.75} />
            <span>{t('code_review.comment.delete')}</span>
          </button>
        ) : null}
      </div>
      <p className="max-h-[176px] overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-primary">
        {comment.body}
      </p>
    </div>
  )
}

export interface InlineCommentTrailStepMeta {
  readonly stepNumber: number
  readonly totalSteps: number
  readonly stepTitle: string
}

export function CodeReviewInlineCommentComposer({
  startLine,
  endLine,
  trailStepMeta,
  value,
  openNonce,
  submitting,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  readonly startLine: number
  readonly endLine: number
  readonly trailStepMeta?: InlineCommentTrailStepMeta | undefined
  readonly value: string
  readonly openNonce: number
  readonly submitting: boolean
  readonly error?: string | undefined
  readonly onChange: (value: string) => void
  readonly onSave: (body: string) => Promise<void>
  readonly onCancel: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const focusedNonceRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (focusedNonceRef.current === openNonce) return undefined
    focusedNonceRef.current = openNonce
    const frameId = window.requestAnimationFrame(() => textareaRef.current?.focus())
    return () => window.cancelAnimationFrame(frameId)
  }, [openNonce])

  const lineLabel =
    endLine > startLine
      ? t('code_review.comment.range_label', { start: startLine, end: endLine })
      : t('code_review.comment.line_label', { line: startLine })

  const submit = (): void => {
    const trimmed = value.trim()
    if (!trimmed || submitting) return
    void onSave(trimmed)
  }

  return (
    <div
      data-pact-inline-comment-composer
      className="pointer-events-auto my-1.5 w-full max-w-[580px] rounded-xl border border-focus/60 bg-surface-raised p-2.5 text-caption shadow-popover"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {trailStepMeta ? (
            <>
              <span
                data-pact-inline-composer-trail-badge
                className="inline-flex shrink-0 items-center gap-1 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-semibold text-focus"
              >
                <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.9} />
                <span>
                  {t('code_trail.step_label', {
                    current: trailStepMeta.stepNumber,
                    total: trailStepMeta.totalSteps,
                  })}
                </span>
              </span>
              <span className="max-w-[280px] truncate text-[12px] font-semibold text-primary">
                {trailStepMeta.stepTitle}
              </span>
              <span className="font-mono text-[11px] text-tertiary">{lineLabel}</span>
            </>
          ) : (
            <span className="font-mono text-[11px] font-medium text-secondary">{lineLabel}</span>
          )}
        </div>
        <button
          type="button"
          aria-label={t('code_review.comment.cancel')}
          className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-tertiary hover:bg-row-hover hover:text-primary"
          onClick={onCancel}
        >
          <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </button>
      </div>
      <textarea
        ref={textareaRef}
        rows={2}
        value={value}
        maxLength={4000}
        placeholder={
          trailStepMeta ? t('code_trail.ask_placeholder') : t('code_review.comment.placeholder')
        }
        data-pact-inline-comment-textarea
        className="w-full resize-none rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[12.5px] text-primary outline-none focus:border-focus"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            event.stopPropagation()
            submit()
          }
        }}
      />
      {error ? <p className="mt-1 text-[11px] text-status-danger-foreground">{error}</p> : null}
      <div className="mt-2 flex items-center justify-end gap-1.5">
        <button
          type="button"
          className="pact-pressable h-7 cursor-pointer rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-secondary hover:bg-row-hover hover:text-primary"
          onClick={onCancel}
        >
          {t('code_review.comment.cancel')}
        </button>
        <button
          type="button"
          disabled={submitting || value.trim().length === 0}
          data-pact-inline-comment-save
          className="pact-pressable h-7 cursor-pointer rounded-lg bg-surface-inverse px-3 text-caption font-medium text-inverse disabled:cursor-default disabled:opacity-45"
          onClick={submit}
        >
          {t('code_review.comment.save')}
        </button>
      </div>
    </div>
  )
}

export function CodeReviewOverlapDiscardModal({
  targetPath,
  comments,
  busy,
  confirmDisabled = false,
  onConfirm,
  onCancel,
}: {
  readonly targetPath?: string | undefined
  readonly comments: readonly WorkspaceHunkOverlapComment[] | undefined
  readonly busy: boolean
  readonly confirmDisabled?: boolean | undefined
  readonly onConfirm: () => void
  readonly onCancel: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const cancelBtnRef = useRef<HTMLButtonElement>(null)
  const confirmBtnRef = useRef<HTMLButtonElement>(null)
  const isOpen = Boolean(comments && comments.length > 0)

  useEffect(() => {
    if (!isOpen) return undefined
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frameId = window.requestAnimationFrame(() => cancelBtnRef.current?.focus())
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        if (!busy) onCancel()
      } else if (event.key === 'Tab') {
        const focusables = [cancelBtnRef.current, confirmBtnRef.current].filter(
          (el): el is HTMLButtonElement => Boolean(el && !el.disabled),
        )
        if (focusables.length === 0) return
        const idx = focusables.findIndex((el) => el === document.activeElement)
        event.preventDefault()
        const nextIdx = event.shiftKey
          ? idx <= 0
            ? focusables.length - 1
            : idx - 1
          : (idx + 1) % focusables.length
        focusables[nextIdx]?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.cancelAnimationFrame(frameId)
      window.removeEventListener('keydown', onKeyDown, true)
      previousFocus?.focus?.()
    }
  }, [busy, isOpen, onCancel])

  if (!comments || comments.length === 0) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        className="fixed inset-0 bg-black/40"
        onClick={() => {
          if (!busy) onCancel()
        }}
      />
      <dialog
        open
        aria-modal="true"
        aria-label={t('code_review.comment.overlap_title')}
        data-pact-code-review-overlap-modal
        className="relative z-10 m-0 w-full max-w-md rounded-2xl border border-border-strong bg-surface-raised p-4 text-primary shadow-popover"
      >
        <div className="flex items-start gap-2.5">
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-status-warning-foreground"
            strokeWidth={1.75}
          />
          <div className="min-w-0 flex-1">
            <h3 className="text-body font-semibold text-primary">
              {t('code_review.comment.overlap_title')}
            </h3>
            {targetPath ? (
              <p
                data-pact-overlap-target-path
                className="mt-0.5 truncate font-mono text-[11px] font-medium text-primary"
                title={targetPath}
              >
                {targetPath}
              </p>
            ) : null}
            <p className="mt-1 text-caption leading-relaxed text-secondary">
              {t('code_review.comment.overlap_desc', { count: comments.length })}
            </p>
          </div>
        </div>
        <ul className="mt-3 max-h-40 space-y-1.5 overflow-y-auto rounded-xl border border-border bg-surface-muted/50 p-2 text-caption">
          {comments.map((item) => (
            <li key={item.id} className="truncate">
              <span className="font-mono text-[11px] font-medium text-secondary">
                L{item.startLine}
                {item.endLine > item.startLine ? `–${item.endLine}` : ''}:
              </span>{' '}
              <span className="text-primary">{item.bodyPreview}</span>
            </li>
          ))}
        </ul>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={busy}
            className="pact-pressable h-8 cursor-pointer rounded-lg border border-border bg-surface px-3 text-caption font-medium text-primary hover:bg-row-hover"
            onClick={onCancel}
          >
            {t('code_review.comment.cancel')}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            disabled={busy || confirmDisabled}
            data-pact-confirm-overlap-discard
            className="pact-pressable h-8 cursor-pointer rounded-lg border border-status-danger/40 bg-status-danger-muted px-3 text-caption font-medium text-status-danger-foreground hover:brightness-95 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
            onClick={onConfirm}
          >
            {t('code_review.comment.overlap_confirm')}
          </button>
        </div>
      </dialog>
    </div>
  )
}
