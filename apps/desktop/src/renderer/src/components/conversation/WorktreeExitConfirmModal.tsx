import { Folder, LoaderCircle, X } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { createPortal } from 'react-dom'

import type { SessionWorktreeExitInspection } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

function formatExitSummary(inspection: SessionWorktreeExitInspection, t: I18nRuntime['t']): string {
  const parts: string[] = []
  if (inspection.dirtyFileCount !== null && inspection.dirtyFileCount > 0) {
    parts.push(t('conversation.exit_worktree.count_dirty', { count: inspection.dirtyFileCount }))
  }
  if (inspection.aheadCommitCount !== null && inspection.aheadCommitCount > 0) {
    parts.push(t('conversation.exit_worktree.count_ahead', { count: inspection.aheadCommitCount }))
  }
  if (inspection.mergedIntoBase) {
    parts.push(t('conversation.exit_worktree.merged_note'))
  }
  if (inspection.hasUnverifiedIgnoredFiles) {
    parts.push(t('conversation.exit_worktree.ignored_files_note'))
  }
  if (parts.length > 0) {
    return t('conversation.exit_worktree.subtitle', { summary: parts.join(' · ') })
  }
  return t('conversation.exit_worktree.subtitle_unavailable')
}

export function WorktreeExitConfirmModal({
  inspection,
  submitting = false,
  onCancel,
  onConfirm,
}: {
  inspection: SessionWorktreeExitInspection
  submitting?: boolean | undefined
  onCancel: () => void
  onConfirm: (choice: 'keep' | 'remove') => void
}): React.JSX.Element {
  const { t } = useI18n()
  const titleId = useId()
  const descId = useId()
  const keepRadioId = useId()
  const removeRadioId = useId()
  const removeAllowed =
    Boolean(inspection.inspectionFingerprint) && !inspection.statusUnavailableReason
  const [selectedChoice, setSelectedChoice] = useState<'keep' | 'remove'>('keep')
  const hasKnownChanges =
    (inspection.dirtyFileCount !== null && inspection.dirtyFileCount > 0) ||
    (inspection.aheadCommitCount !== null && inspection.aheadCommitCount > 0) ||
    inspection.hasUnverifiedIgnoredFiles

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
        data-pact-worktree-exit-modal
        className="relative z-10 m-0 w-full max-w-[440px] rounded-2xl border border-border bg-surface-raised p-5 text-left text-primary shadow-popover"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-xl border border-border bg-surface-muted text-focus">
              <Folder aria-hidden="true" className="size-4" strokeWidth={1.9} />
            </span>
            <div>
              <h2 id={titleId} className="text-[14px] font-semibold text-primary">
                {hasKnownChanges
                  ? t('conversation.exit_worktree.title')
                  : t('conversation.exit_worktree.title_unavailable')}
              </h2>
              <p id={descId} className="mt-0.5 text-caption text-secondary">
                {formatExitSummary(inspection, t)}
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
            htmlFor={keepRadioId}
            aria-label={t('conversation.exit_worktree.option_keep_title')}
            data-pact-worktree-exit-option="keep"
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
              selectedChoice === 'keep'
                ? 'border-focus bg-accent-soft/45'
                : 'border-border bg-surface hover:bg-row-hover'
            }`}
          >
            <input
              id={keepRadioId}
              type="radio"
              name="worktree-exit-disposition"
              value="keep"
              checked={selectedChoice === 'keep'}
              disabled={submitting}
              onChange={() => setSelectedChoice('keep')}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-focus)]"
            />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2">
                <span className="text-caption font-semibold text-primary">
                  {t('conversation.exit_worktree.option_keep_title')}
                </span>
                <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[10.5px] font-medium text-secondary">
                  {t('conversation.promote_dirty.recommended')}
                </span>
              </span>
              <span className="mt-1 block text-caption leading-relaxed text-secondary">
                {t('conversation.exit_worktree.option_keep_desc')}
              </span>
            </span>
          </label>

          <label
            htmlFor={removeRadioId}
            aria-label={t('conversation.exit_worktree.option_remove_title')}
            data-pact-worktree-exit-option="remove"
            className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors ${
              !removeAllowed
                ? 'cursor-not-allowed border-border bg-surface-muted/50 opacity-60'
                : selectedChoice === 'remove'
                  ? 'border-focus bg-accent-soft/45'
                  : 'border-border bg-surface hover:bg-row-hover'
            }`}
          >
            <input
              id={removeRadioId}
              type="radio"
              name="worktree-exit-disposition"
              value="remove"
              checked={selectedChoice === 'remove'}
              disabled={!removeAllowed || submitting}
              onChange={() => setSelectedChoice('remove')}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-focus)]"
            />
            <span className="min-w-0 flex-1">
              <span className="block text-caption font-semibold text-primary">
                {t('conversation.exit_worktree.option_remove_title')}
              </span>
              <span className="mt-1 block text-caption leading-relaxed text-secondary">
                {removeAllowed
                  ? t('conversation.exit_worktree.option_remove_desc')
                  : t('conversation.exit_worktree.remove_blocked_unavailable')}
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
            data-pact-worktree-exit-confirm
            onClick={() => onConfirm(selectedChoice)}
            className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
          >
            {submitting ? (
              <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
            ) : null}
            <span>
              {selectedChoice === 'remove'
                ? t('conversation.exit_worktree.confirm_remove')
                : t('conversation.exit_worktree.confirm_keep')}
            </span>
          </button>
        </div>
      </dialog>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
