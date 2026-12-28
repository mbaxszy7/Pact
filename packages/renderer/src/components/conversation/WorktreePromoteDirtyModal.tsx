import { GitBranch, LoaderCircle, X } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'

import type { SessionWorktreeMainInspection } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

function formatDirtySummary(
  inspection: SessionWorktreeMainInspection,
  t: I18nRuntime['t'],
): string {
  const parts: string[] = []
  if (inspection.stagedCount > 0) {
    parts.push(t('conversation.promote_dirty.count_staged', { count: inspection.stagedCount }))
  }
  if (inspection.unstagedCount > 0) {
    parts.push(t('conversation.promote_dirty.count_unstaged', { count: inspection.unstagedCount }))
  }
  if (inspection.untrackedCount > 0) {
    parts.push(
      t('conversation.promote_dirty.count_untracked', { count: inspection.untrackedCount }),
    )
  }
  if (parts.length === 0) {
    return t('conversation.promote_dirty.count_total', { count: inspection.dirtyFileCount })
  }
  return parts.join(' · ')
}

function formatCopyBlockedReason(
  reason: SessionWorktreeMainInspection['copyBlockedReason'],
  t: I18nRuntime['t'],
): string | undefined {
  switch (reason) {
    case 'different_base':
      return t('conversation.promote_dirty.blocked_different_base')
    case 'unmerged_conflicts':
      return t('conversation.promote_dirty.blocked_unmerged')
    case 'submodule_dirty':
      return t('conversation.promote_dirty.blocked_submodule')
    case 'reuse_worktree_dirty':
      return t('conversation.promote_dirty.blocked_reuse_dirty')
    case 'unborn_head':
      return t('conversation.promote_dirty.blocked_unborn')
    default:
      return undefined
  }
}

export function WorktreePromoteDirtyModal({
  inspection,
  submitting = false,
  onCancel,
  onConfirm,
}: {
  inspection: SessionWorktreeMainInspection
  submitting?: boolean | undefined
  onCancel: () => void
  onConfirm: (mode: 'copy' | 'clean') => void
}): React.JSX.Element {
  const { t } = useI18n()
  const titleId = useId()
  const descId = useId()
  const copyRadioId = useId()
  const cleanRadioId = useId()
  const [selectedMode, setSelectedMode] = useState<'copy' | 'clean'>(
    inspection.canCopyLosslessly ? 'copy' : 'clean',
  )
  const copyBlockedText = !inspection.canCopyLosslessly
    ? formatCopyBlockedReason(inspection.copyBlockedReason, t)
    : undefined

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel, submitting])

  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        disabled={submitting}
        onClick={onCancel}
        className="fixed inset-0 cursor-default bg-black/45 backdrop-blur-[2px]"
      />
      <dialog
        open
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-pact-worktree-dirty-modal
        className="relative z-10 m-0 w-full max-w-[440px] rounded-2xl border border-border bg-surface-raised p-5 text-left text-primary shadow-popover"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-xl border border-border bg-surface-muted text-focus">
              <GitBranch aria-hidden="true" className="size-4" strokeWidth={1.9} />
            </span>
            <div>
              <h2 id={titleId} className="text-[14px] font-semibold text-primary">
                {t('conversation.promote_dirty.title')}
              </h2>
              <p id={descId} className="mt-0.5 text-caption text-secondary">
                {t('conversation.promote_dirty.subtitle', {
                  summary: formatDirtySummary(inspection, t),
                })}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            aria-label={t('common.cancel')}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </div>

        <div className="mt-4 space-y-2.5" role="radiogroup" aria-labelledby={titleId}>
          <label
            htmlFor={copyRadioId}
            aria-label={t('conversation.promote_dirty.option_copy_title')}
            data-pact-worktree-dirty-option="copy"
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
              !inspection.canCopyLosslessly
                ? 'cursor-not-allowed border-border bg-surface-muted/50 opacity-60'
                : selectedMode === 'copy'
                  ? 'border-focus bg-accent-soft/45'
                  : 'border-border bg-surface hover:bg-row-hover'
            }`}
          >
            <input
              id={copyRadioId}
              type="radio"
              name="worktree-dirty-transfer-mode"
              value="copy"
              checked={selectedMode === 'copy'}
              disabled={!inspection.canCopyLosslessly || submitting}
              onChange={() => setSelectedMode('copy')}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-focus)]"
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2">
                <span className="text-caption font-semibold text-primary">
                  {t('conversation.promote_dirty.option_copy_title')}
                </span>
                {inspection.canCopyLosslessly ? (
                  <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[10.5px] font-medium text-secondary">
                    {t('conversation.promote_dirty.recommended')}
                  </span>
                ) : null}
              </span>
              <span className="mt-1 block text-caption leading-relaxed text-secondary">
                {copyBlockedText ?? t('conversation.promote_dirty.option_copy_desc')}
              </span>
            </span>
          </label>

          <label
            htmlFor={cleanRadioId}
            aria-label={t('conversation.promote_dirty.option_clean_title')}
            data-pact-worktree-dirty-option="clean"
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
              selectedMode === 'clean'
                ? 'border-focus bg-accent-soft/45'
                : 'border-border bg-surface hover:bg-row-hover'
            }`}
          >
            <input
              id={cleanRadioId}
              type="radio"
              name="worktree-dirty-transfer-mode"
              value="clean"
              checked={selectedMode === 'clean'}
              disabled={submitting}
              onChange={() => setSelectedMode('clean')}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-focus)]"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-caption font-semibold text-primary">
                {t('conversation.promote_dirty.option_clean_title')}
              </span>
              <span className="mt-1 block text-caption leading-relaxed text-secondary">
                {t('conversation.promote_dirty.option_clean_desc')}
              </span>
            </span>
          </label>
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={submitting}
            data-pact-worktree-dirty-confirm
            onClick={() => onConfirm(selectedMode)}
            className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
          >
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
            ) : null}
            <span>{t('conversation.promote_dirty.confirm')}</span>
          </button>
        </div>
      </dialog>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
