import { ArrowRight, Check, GitBranch, LoaderCircle } from 'lucide-react'

import type { WorktreeDeliveryStatus } from '@pact/contracts'

export type WorktreeDeliveryModalMode = 'commit' | 'merge' | 'undo'

export interface WorktreeDeliveryActionSummary {
  kind: 'dirty' | 'ready' | 'merged' | 'clean'
  popoverLabel: string
  popoverBadge: string
  popoverAction: WorktreeDeliveryModalMode | 'archive' | null
}

export function summarizeWorktreeDeliveryAction(
  status: WorktreeDeliveryStatus,
): WorktreeDeliveryActionSummary {
  if (status.dirtyFileCount > 0) {
    return {
      kind: 'dirty',
      popoverLabel: 'Commit changes…',
      popoverBadge: `${status.dirtyFileCount} ${status.dirtyFileCount === 1 ? 'file' : 'files'}`,
      popoverAction: 'commit',
    }
  }
  if (status.mergeState === 'merged_undoable' || status.mergeState === 'merged_superseded') {
    return {
      kind: 'merged',
      popoverLabel: status.canUndoMerge ? 'Undo merge…' : 'Archive & clean…',
      popoverBadge: 'Merged',
      popoverAction: status.canUndoMerge ? 'undo' : 'archive',
    }
  }
  if (status.canSquashMerge || status.aheadCommitCount > 0) {
    return {
      kind: 'ready',
      popoverLabel: `Squash merge to ${status.baseRef}…`,
      popoverBadge: `${status.aheadCommitCount} ${status.aheadCommitCount === 1 ? 'commit' : 'commits'}`,
      popoverAction: 'merge',
    }
  }
  return {
    kind: 'clean',
    popoverLabel: `Up to date with ${status.baseRef}`,
    popoverBadge: '',
    popoverAction: null,
  }
}

export interface WorktreeDeliveryBarProps {
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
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
  onOpenModal,
  onArchiveAndClean,
}: WorktreeDeliveryBarProps): React.JSX.Element | null {
  if (!status && !loading) return null

  if (!status) {
    return (
      <div
        className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5 text-caption text-secondary"
        data-worktree-delivery-bar="loading"
      >
        <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-focus" />
        <span>Checking worktree branch status…</span>
      </div>
    )
  }

  if (status.worktreeStatus === 'missing') return null

  const summary = summarizeWorktreeDeliveryAction(status)

  if (summary.kind === 'merged') {
    const shortMerged = status.mergedCommitOid?.slice(0, 7)
    return (
      <div
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-ready/25 bg-status-ready-muted px-3 py-1.5 text-caption text-status-ready-foreground"
        data-worktree-delivery-bar="merged"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
          <span className="truncate font-medium">
            Merged into <span className="font-mono">{status.baseRef}</span>
          </span>
          {shortMerged ? (
            <span className="shrink-0 font-mono text-[11px] opacity-80">{shortMerged}</span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {status.preMergeBaseOid && status.mergedCommitOid ? (
            <button
              type="button"
              disabled={!status.canUndoMerge}
              title={
                status.canUndoMerge
                  ? `Reset ${status.baseRef} back to ${status.preMergeBaseOid.slice(0, 7)}`
                  : (status.undoBlockReason ?? 'Undo merge unavailable')
              }
              onClick={() => onOpenModal('undo')}
              className={outlineChipButtonClass}
            >
              Undo merge
            </button>
          ) : null}
          <button type="button" onClick={onArchiveAndClean} className={primaryChipButtonClass}>
            Archive &amp; clean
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
              Up to date with <span className="font-mono text-primary">{status.baseRef}</span>
            </span>
          </>
        ) : (
          <>
            <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-tertiary" />
            <span className="shrink-0 font-mono text-secondary">{status.baseRef}</span>
            {summary.kind === 'dirty' ? (
              <span className="shrink-0 rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground">
                {status.dirtyFileCount} uncommitted
              </span>
            ) : (
              <span className="shrink-0 rounded-pill bg-status-info-muted px-2 py-0.5 text-[11px] font-medium text-status-info-foreground">
                {status.aheadCommitCount} {status.aheadCommitCount === 1 ? 'commit' : 'commits'}{' '}
                ahead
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
              onClick={() => onOpenModal('undo')}
              className={outlineChipButtonClass}
            >
              Undo merge
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => onOpenModal('commit')}
            className={primaryChipButtonClass}
          >
            Commit…
          </button>
          <button
            type="button"
            disabled
            title="Commit uncommitted changes first"
            className={outlineChipButtonClass}
          >
            Squash merge
          </button>
        </div>
      ) : summary.kind === 'ready' ? (
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => onOpenModal('merge')}
            className={primaryChipButtonClass}
          >
            Squash merge to {status.baseRef}…
          </button>
        </div>
      ) : null}
    </div>
  )
}
