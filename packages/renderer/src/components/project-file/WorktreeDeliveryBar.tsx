import { ArrowRight, Check, GitBranch, LoaderCircle, RefreshCw } from 'lucide-react'

import type { WorktreeDeliveryStatus } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useI18n } from '../../i18n/LocaleProvider'

export type WorktreeDeliveryModalMode = 'commit' | 'merge' | 'undo'

export interface WorktreeDeliveryActionSummary {
  kind: 'dirty' | 'ready' | 'merged' | 'clean'
  popoverLabel: string
  popoverBadge: string
  popoverAction: WorktreeDeliveryModalMode | 'archive' | null
}

export function summarizeWorktreeDeliveryAction(
  status: WorktreeDeliveryStatus,
  t?: I18nRuntime['t'],
): WorktreeDeliveryActionSummary {
  if (status.dirtyFileCount > 0) {
    return {
      kind: 'dirty',
      popoverLabel: t ? t('delivery.action.commit_ellipsis') : 'Commit changes…',
      popoverBadge: t
        ? t('delivery.action.files_badge', { count: status.dirtyFileCount })
        : `${status.dirtyFileCount} ${status.dirtyFileCount === 1 ? 'file' : 'files'}`,
      popoverAction: 'commit',
    }
  }
  if (status.mergeState === 'merged_undoable' || status.mergeState === 'merged_superseded') {
    return {
      kind: 'merged',
      popoverLabel: status.canUndoMerge
        ? t
          ? t('delivery.action.undo_merge_ellipsis')
          : 'Undo merge…'
        : t
          ? t('delivery.action.archive_clean_ellipsis')
          : 'Archive & clean…',
      popoverBadge: t ? t('delivery.action.merged_badge') : 'Merged',
      popoverAction: status.canUndoMerge ? 'undo' : 'archive',
    }
  }
  if (status.canSquashMerge || status.aheadCommitCount > 0) {
    return {
      kind: 'ready',
      popoverLabel: t
        ? t('delivery.action.squash_merge_to', { baseRef: status.baseRef })
        : `Squash merge to ${status.baseRef}…`,
      popoverBadge: t
        ? t('delivery.action.commits_badge', { count: status.aheadCommitCount })
        : `${status.aheadCommitCount} ${status.aheadCommitCount === 1 ? 'commit' : 'commits'}`,
      popoverAction: 'merge',
    }
  }
  return {
    kind: 'clean',
    popoverLabel: t
      ? t('delivery.action.up_to_date', { baseRef: status.baseRef })
      : `Up to date with ${status.baseRef}`,
    popoverBadge: '',
    popoverAction: null,
  }
}

export interface WorktreeDeliveryBarProps {
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
  error?: string | undefined
  actionsVerified?: boolean | undefined
  onRefresh?: (() => Promise<unknown>) | undefined
  onOpenModal: (mode: WorktreeDeliveryModalMode) => void
  onArchiveAndClean: () => void
}

const primaryChipButtonClass =
  'pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'

const outlineChipButtonClass =
  'pact-pressable inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border border-border bg-surface px-2.5 text-caption font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45'

/**
 * Slim single-line local delivery strip rendered strictly inside the Diff panel for active
 * isolated worktree sessions. Main-directory sessions and Side chats never mount this bar.
 */
export function WorktreeDeliveryBar({
  status,
  loading,
  error,
  actionsVerified = true,
  onRefresh,
  onOpenModal,
  onArchiveAndClean,
}: WorktreeDeliveryBarProps): React.JSX.Element | null {
  const { t } = useI18n()
  if (!status && !loading && !error) return null

  if (loading && (!status || Boolean(error))) {
    return (
      <div
        className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-caption text-secondary"
        data-worktree-delivery-bar="loading"
      >
        <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-focus" />
        <span>{t('delivery.bar.checking')}</span>
      </div>
    )
  }

  if (error && !status) {
    return (
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning/25 bg-status-warning-muted px-3 py-1.5 text-caption text-status-warning-foreground"
        data-worktree-delivery-bar="error"
      >
        <span className="truncate">{error || t('delivery.bar.refresh_failed')}</span>
        {onRefresh ? (
          <button type="button" onClick={() => void onRefresh()} className={outlineChipButtonClass}>
            <RefreshCw aria-hidden="true" className="size-3" />
            <span>{t('side_chats.retry')}</span>
          </button>
        ) : null}
      </div>
    )
  }

  if (!status) return null

  if (status.worktreeStatus === 'missing') return null

  const summary = summarizeWorktreeDeliveryAction(status, t)

  if (loading && summary.kind === 'clean') {
    return (
      <div
        className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-caption text-secondary"
        data-worktree-delivery-bar="loading"
      >
        <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-focus" />
        <span>{t('delivery.bar.checking')}</span>
      </div>
    )
  }

  if (summary.kind === 'merged') {
    const shortMerged = status.mergedCommitOid?.slice(0, 7)
    const [mergedPrefix, mergedSuffix = ''] = t('delivery.bar.merged_into', {
      baseRef: '\uE000',
    }).split('\uE000')
    return (
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-ready/25 bg-status-ready-muted px-3 py-1.5 text-caption text-status-ready-foreground"
        data-worktree-delivery-bar="merged"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
          <span className="truncate font-medium">
            {mergedPrefix}
            <span className="font-mono">{status.baseRef}</span>
            {mergedSuffix}
          </span>
          {shortMerged ? (
            <span className="shrink-0 font-mono text-[11px] opacity-80">{shortMerged}</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {status.preMergeBaseOid && status.mergedCommitOid ? (
            <button
              type="button"
              disabled={!actionsVerified || !status.canUndoMerge}
              title={
                status.canUndoMerge
                  ? t('delivery.bar.reset_title', {
                      baseRef: status.baseRef,
                      oid: status.preMergeBaseOid.slice(0, 7),
                    })
                  : (status.undoBlockReason ?? t('delivery.bar.undo_unavailable'))
              }
              onClick={() => onOpenModal('undo')}
              className={outlineChipButtonClass}
            >
              {t('delivery.bar.undo_merge')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={!actionsVerified}
            onClick={onArchiveAndClean}
            className={primaryChipButtonClass}
          >
            {t('delivery.bar.archive_clean')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5 text-caption"
      data-worktree-delivery-bar={summary.kind}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <GitBranch aria-hidden="true" className="size-3.5 shrink-0 text-focus" strokeWidth={1.9} />
        <span
          className="max-w-44 truncate font-mono font-medium text-primary"
          title={status.branchName}
        >
          {status.branchName}
        </span>
        {summary.kind === 'clean' ? (
          <>
            <span aria-hidden="true" className="text-tertiary">
              ·
            </span>
            <span className="truncate text-secondary">
              {(() => {
                const [upToDatePrefix, upToDateSuffix = ''] = t('delivery.bar.up_to_date', {
                  baseRef: '\uE000',
                }).split('\uE000')
                return (
                  <>
                    {upToDatePrefix}
                    <span className="font-mono text-primary">{status.baseRef}</span>
                    {upToDateSuffix}
                  </>
                )
              })()}
            </span>
          </>
        ) : (
          <>
            <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-tertiary" />
            <span className="shrink-0 font-mono text-secondary">{status.baseRef}</span>
            {summary.kind === 'dirty' ? (
              <span className="shrink-0 rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground">
                {t('delivery.bar.uncommitted', { count: status.dirtyFileCount })}
              </span>
            ) : (
              <span className="shrink-0 rounded-pill bg-status-info-muted px-2 py-0.5 text-[11px] font-medium text-status-info-foreground">
                {t('delivery.bar.commits_ahead', { count: status.aheadCommitCount })}
              </span>
            )}
          </>
        )}
      </div>

      {summary.kind === 'dirty' ? (
        <div className="flex shrink-0 items-center gap-1.5">
          {status.canUndoMerge ? (
            <button
              type="button"
              disabled={!actionsVerified}
              onClick={() => onOpenModal('undo')}
              className={outlineChipButtonClass}
            >
              {t('delivery.bar.undo_merge')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={!actionsVerified}
            onClick={() => onOpenModal('commit')}
            className={primaryChipButtonClass}
          >
            {t('delivery.bar.commit')}
          </button>
          <button
            type="button"
            disabled
            title={t('delivery.bar.commit_first_title')}
            className={outlineChipButtonClass}
          >
            {t('delivery.bar.squash_merge')}
          </button>
        </div>
      ) : summary.kind === 'ready' ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={!actionsVerified}
            onClick={() => onOpenModal('merge')}
            className={primaryChipButtonClass}
          >
            {t('delivery.action.squash_merge_to', { baseRef: status.baseRef })}
          </button>
        </div>
      ) : null}
    </div>
  )
}
