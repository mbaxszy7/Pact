import { ChevronDown, Code2, FileDiff, History, RotateCcw } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'

import type { WorkspaceChangeSet, WorkspaceFileChange } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { useCodeReviewEntry } from '../code-review/CodeReviewEntryContext'
import { ScrollArea } from '../ui/ScrollArea'

export interface WorkspaceChangesList {
  changeSetId: string
  revision?: number | undefined
  files: WorkspaceFileChange[]
  nextPath: string | null
  loading: boolean
  expanded: boolean
  error?: string | undefined
}

const FILE_KIND_BADGE = {
  added: {
    code: 'A',
    labelKey: 'changes.kind.added',
    className: 'bg-diff-added text-diff-added-foreground',
  },
  modified: {
    code: 'M',
    labelKey: 'changes.kind.modified',
    className: 'bg-status-info-muted text-status-info-foreground',
  },
  deleted: {
    code: 'D',
    labelKey: 'changes.kind.deleted',
    className: 'bg-diff-removed text-diff-removed-foreground',
  },
  renamed: {
    code: 'R',
    labelKey: 'changes.kind.renamed',
    className: 'bg-status-warning-muted text-status-warning-foreground',
  },
} as const satisfies Record<
  WorkspaceFileChange['kind'],
  { code: string; labelKey: string; className: string }
>

function splitFilePath(path: string): { name: string; directory: string } {
  const normalized = path.replace(/\\/gu, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) return { name: path, directory: '' }
  return {
    name: normalized.slice(lastSlash + 1),
    directory: normalized.slice(0, lastSlash + 1),
  }
}

function DisabledHintWrapper({
  disabled,
  reason,
  ariaLabel,
  className,
  children,
}: {
  disabled: boolean
  reason?: string | undefined
  ariaLabel: string
  className?: string | undefined
  children: ReactNode
}): React.JSX.Element {
  const tooltipId = useId()
  const [dismissed, setDismissed] = useState(false)
  const showHint = disabled && Boolean(reason)
  if (!showHint) {
    return <span className={className ?? 'inline-flex'}>{children}</span>
  }
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Disabled buttons with pointer-events-none need a focusable hover wrapper for tooltips.
    <span
      className={`group/hint relative inline-flex rounded-lg focus-visible:outline-2 focus-visible:outline-focus ${className ?? ''}`}
      tabIndex={showHint ? 0 : undefined}
      role={showHint ? 'group' : undefined}
      aria-label={showHint ? ariaLabel : undefined}
      aria-describedby={showHint && !dismissed ? tooltipId : undefined}
      onMouseEnter={() => setDismissed(false)}
      onFocus={() => setDismissed(false)}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && showHint && !dismissed) {
          setDismissed(true)
          event.stopPropagation()
        }
      }}
    >
      {children}
      {showHint && !dismissed ? (
        <span
          id={tooltipId}
          role="tooltip"
          className="invisible absolute right-0 bottom-full z-30 w-56 max-w-[calc(100vw-2rem)] pb-2 opacity-0 transition-opacity duration-150 group-hover/hint:visible group-hover/hint:opacity-100 group-focus-within/hint:visible group-focus-within/hint:opacity-100 motion-reduce:transition-none"
        >
          <span className="block rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-caption font-normal leading-relaxed text-primary shadow-popover">
            {reason}
          </span>
        </span>
      ) : null}
    </span>
  )
}

export function WorkspaceChangesCard({
  changeSet,
  list,
  undoing,
  disabled,
  workspaceMutationBlocked = false,
  isEarlierWorkspace = false,
  activeFilePath,
  undoingPath,
  showRestore = false,
  onUndo,
  onUndoFile,
  onRestore,
  onView,
  onShowFiles,
  onOpenFile,
}: {
  changeSet: WorkspaceChangeSet
  list?: WorkspaceChangesList | undefined
  undoing: boolean
  disabled: boolean
  workspaceMutationBlocked?: boolean | undefined
  isEarlierWorkspace?: boolean | undefined
  activeFilePath?: string | undefined
  undoingPath?: string | undefined
  showRestore?: boolean | undefined
  onUndo: (changeSetId: string) => void
  onUndoFile?: ((changeSetId: string, path: string) => void | Promise<boolean>) | undefined
  onRestore?: ((checkpointId: string) => void) | undefined
  onView: (changeSetId: string) => void
  onShowFiles: (changeSetId: string) => void
  onOpenFile: (changeSetId: string, path: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const codeReviewEntry = useCodeReviewEntry()
  const undoableCount = changeSet.undoableFileCount
  const hasRoundWideBlock = Boolean(
    changeSet.undoUnavailableCode || changeSet.undoUnavailableReason,
  )
  const hasRoundWideMixedBlock =
    changeSet.undoUnavailableCode === 'concurrent_write_overlap' ||
    changeSet.undoUnavailableCode === 'inherited_history' ||
    changeSet.undoUnavailableCode === 'earlier_workspace' ||
    changeSet.undoUnavailableCode === 'file_limit_exceeded' ||
    changeSet.undoUnavailableCode === 'recording_interrupted' ||
    changeSet.undoUnavailableCode === 'snapshot_aged_out'
  const canAttemptRoundUndoState =
    !isEarlierWorkspace &&
    changeSet.state === 'ready' &&
    !hasRoundWideBlock &&
    (undoableCount ?? changeSet.fileCount) > 0
  const canAttemptPerFileUndoState =
    !isEarlierWorkspace &&
    ((changeSet.state === 'ready' &&
      !hasRoundWideBlock &&
      (undoableCount ?? changeSet.fileCount) > 0) ||
      (changeSet.state === 'mixed' && !hasRoundWideMixedBlock && (undoableCount ?? 0) > 0))
  const partialUndoable =
    canAttemptRoundUndoState && undoableCount !== undefined && undoableCount < changeSet.fileCount
  const unavailable = !canAttemptRoundUndoState
  const localizedUnavailableReason = (() => {
    if (isEarlierWorkspace || changeSet.undoUnavailableCode === 'earlier_workspace') {
      return t('conversation.changes_card.earlier_workspace_readonly')
    }
    switch (changeSet.undoUnavailableCode) {
      case 'concurrent_write_overlap':
        return t('conversation.changes_card.undo_concurrent_overlap')
      case 'inherited_history':
        return t('conversation.changes_card.undo_inherited_history')
      case 'file_limit_exceeded':
        return t('conversation.changes_card.undo_file_limit')
      case 'recording_interrupted':
        return t('conversation.changes_card.undo_recording_interrupted')
      case 'snapshot_aged_out':
        return t('conversation.changes_card.undo_snapshot_aged_out')
      case 'snapshot_unavailable': {
        const reason = changeSet.undoUnavailableReason
        if (
          reason?.startsWith('The Agent did not provide complete original and final file versions.')
        ) {
          return t('conversation.changes_card.versions_missing')
        }
        if (reason?.startsWith('Git HEAD changed during this round;')) {
          return t('conversation.changes_card.undo_head_changed')
        }
        return (
          reason?.split(/(?<=[.!?])\s/u)[0]?.trim() ||
          t('conversation.changes_card.undo_unavailable_desc')
        )
      }
      default: {
        const reason = changeSet.undoUnavailableReason
        if (!reason) return undefined
        if (
          reason.startsWith('The Agent did not provide complete original and final file versions.')
        ) {
          return t('conversation.changes_card.versions_missing')
        }
        if (reason.startsWith('Git HEAD changed during this round;')) {
          return t('conversation.changes_card.undo_head_changed')
        }
        if (reason.startsWith('Another Session or Run overlapped')) {
          return t('conversation.changes_card.undo_concurrent_overlap')
        }
        if (reason === 'Inherited history is read-only.') {
          return t('conversation.changes_card.undo_inherited_history')
        }
        if (reason === 'Changes from an earlier workspace are read-only.') {
          return t('conversation.changes_card.earlier_workspace_readonly')
        }
        return (
          reason.split(/(?<=[.!?])\s/u)[0]?.trim() ||
          t('conversation.changes_card.undo_unavailable_desc')
        )
      }
    }
  })()
  const undoTooltipId = useId()
  const [undoTooltipDismissed, setUndoTooltipDismissed] = useState(false)
  const mutationBusy = disabled || workspaceMutationBlocked
  const undoDisabled = unavailable || mutationBusy || undoing
  const undoReason = undoing
    ? t('conversation.changes_card.undo_in_progress')
    : changeSet.state === 'undone'
      ? t('conversation.changes_card.already_undone')
      : changeSet.state === 'recording'
        ? t('conversation.changes_card.waiting_finish')
        : changeSet.state === 'recovery_required'
          ? t('conversation.changes_card.recover_first')
          : localizedUnavailableReason ||
            (workspaceMutationBlocked && canAttemptRoundUndoState
              ? t('conversation.changes_card.undo_workspace_busy')
              : disabled && canAttemptRoundUndoState
                ? t('conversation.changes_card.wait_current_op')
                : t('conversation.changes_card.undo_unavailable_desc'))
  const undoLabel = undoing
    ? t('conversation.changes_card.undoing')
    : partialUndoable
      ? t('conversation.changes_card.undo_partial', {
          undoable: undoableCount,
          total: changeSet.fileCount,
        })
      : t('common.undo')
  const undoTitle = partialUndoable
    ? t('conversation.changes_card.undo_partial_title', {
        undoable: undoableCount,
        total: changeSet.fileCount,
      })
    : t('conversation.changes_card.undo_all_title')
  const files = list?.files.slice(0, list.expanded ? list.files.length : 3) ?? []
  const remaining = Math.max(0, changeSet.fileCount - files.length)

  return (
    <section
      className="pact-silk-surface mt-2 w-full min-w-0 rounded-2xl border border-border bg-surface-muted/70 p-1.5 text-caption"
      aria-label={t('conversation.changes_card.aria')}
      data-pact-workspace-changes={changeSet.id}
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-2 px-2.5 py-1.5">
        <span className="grid size-6 shrink-0 place-items-center rounded-lg border border-border bg-surface-raised text-secondary">
          <FileDiff aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <p className="font-medium text-primary">
            {t('conversation.changes_card.edited_files', { count: changeSet.fileCount })}
            {changeSet.state === 'undone' ? (
              <span className="ml-2 inline-flex items-center rounded-pill bg-surface-raised px-2 py-0.5 text-[11px] font-normal text-tertiary">
                {t('changes.undone_badge')}
              </span>
            ) : null}
          </p>
          {changeSet.countsAvailable !== false ? (
            <p className="inline-flex items-center gap-1.5 font-mono tabular-nums">
              <span className="text-diff-added-foreground">+{changeSet.additions}</span>
              <span className="text-diff-removed-foreground">−{changeSet.deletions}</span>
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {/* oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- The disabled button needs a focusable tooltip group; enabled interaction belongs to the native button. */}
          <span
            className="group/undo relative inline-flex rounded-lg focus-visible:outline-2 focus-visible:outline-focus"
            tabIndex={undoDisabled ? 0 : undefined}
            role={undoDisabled ? 'group' : undefined}
            aria-label={
              undoDisabled ? t('conversation.changes_card.undo_unavailable_aria') : undefined
            }
            aria-describedby={undoDisabled && !undoTooltipDismissed ? undoTooltipId : undefined}
            onMouseEnter={() => setUndoTooltipDismissed(false)}
            onFocus={() => setUndoTooltipDismissed(false)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && undoDisabled && !undoTooltipDismissed) {
                setUndoTooltipDismissed(true)
                event.stopPropagation()
              }
            }}
          >
            <button
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:cursor-default disabled:opacity-50"
              type="button"
              disabled={undoDisabled}
              title={!undoDisabled ? undoTitle : undefined}
              onClick={() => onUndo(changeSet.id)}
            >
              {undoing ? (
                <span className="primary-action-spinner" aria-hidden="true" />
              ) : (
                <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              )}
              <span className="tabular-nums">{undoLabel}</span>
            </button>
            {undoDisabled && undoReason && !undoTooltipDismissed ? (
              <span
                id={undoTooltipId}
                role="tooltip"
                className="invisible absolute right-0 bottom-full z-30 w-56 max-w-[calc(100vw-2rem)] pb-2 opacity-0 transition-opacity duration-150 group-hover/undo:visible group-hover/undo:opacity-100 group-focus-within/undo:visible group-focus-within/undo:opacity-100 motion-reduce:transition-none"
              >
                <span className="block rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-caption font-normal leading-relaxed text-primary shadow-popover">
                  {undoReason}
                </span>
              </span>
            ) : null}
          </span>
          {showRestore && changeSet.postCheckpointId && onRestore ? (
            <DisabledHintWrapper
              disabled={mutationBusy || undoing}
              reason={
                workspaceMutationBlocked
                  ? t('conversation.changes_card.undo_workspace_busy')
                  : undefined
              }
              ariaLabel={t('conversation.changes_card.restore')}
            >
              <button
                className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:cursor-default disabled:opacity-50"
                type="button"
                disabled={mutationBusy || undoing}
                title={
                  workspaceMutationBlocked
                    ? undefined
                    : t('conversation.changes_card.restore_title')
                }
                onClick={() => onRestore(changeSet.postCheckpointId!)}
              >
                <History aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                <span>{t('conversation.changes_card.restore')}</span>
              </button>
            </DisabledHintWrapper>
          ) : null}
          <button
            className="pact-pressable h-7 cursor-pointer rounded-lg border border-border bg-surface-raised px-2.5 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
            type="button"
            disabled={Boolean(list?.loading)}
            onClick={() => onView(changeSet.id)}
          >
            {t('conversation.changes_card.view_changes')}
          </button>
          {codeReviewEntry.canOpenCodeReview &&
          (!codeReviewEntry.sessionId || codeReviewEntry.sessionId === changeSet.sessionId) ? (
            <button
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg bg-surface-inverse px-2.5 font-medium text-inverse hover:brightness-95 focus-visible:outline-2 focus-visible:outline-focus"
              type="button"
              data-pact-review-changes-btn
              onClick={() =>
                codeReviewEntry.openCodeReview({
                  initialPath: files[0]?.path,
                  initialScope: 'session',
                })
              }
            >
              <Code2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              <span>{t('code_review.entry.review_changes')}</span>
            </button>
          ) : null}
        </div>
      </header>
      {files.length ? (
        <ScrollArea
          as="ul"
          inset="compact"
          className="mt-1 max-h-64 px-0.5 pb-0.5"
          viewportClassName="space-y-0.5"
        >
          {files.map((file) => {
            const badge = FILE_KIND_BADGE[file.kind]
            const { name, directory } = splitFilePath(file.path)
            const isActive = activeFilePath !== undefined && activeFilePath === file.path
            const isUndone =
              Boolean(file.undone) ||
              (changeSet.state === 'undone' && file.undoStrategy !== 'unavailable')
            const isUndoingThisFile = undoingPath === file.path
            const canUndoThisFile =
              Boolean(onUndoFile) &&
              canAttemptPerFileUndoState &&
              !isUndone &&
              file.undoStrategy !== 'unavailable'

            return (
              <li
                key={file.path}
                data-active={isActive ? 'true' : undefined}
                className={`group/file relative flex items-center rounded-xl transition-colors duration-150 ${
                  isActive ? 'bg-accent-soft' : 'hover:bg-row-hover'
                }`}
              >
                {isActive ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-2 bottom-2 left-1 w-[3px] rounded-pill bg-focus"
                  />
                ) : null}
                <button
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                  type="button"
                  title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => onOpenFile(changeSet.id, file.path)}
                >
                  <span
                    className={`inline-grid size-5 shrink-0 place-items-center rounded-md font-mono text-[10px] font-semibold ${badge.className}`}
                    aria-label={t(badge.labelKey)}
                  >
                    {badge.code}
                  </span>
                  <span className="min-w-0 flex-1 truncate">
                    {directory ? (
                      <>
                        <span className="sr-only">{file.path}</span>
                        <span aria-hidden="true">
                          <span
                            className={`font-medium text-primary ${isUndone ? 'line-through opacity-55' : ''}`}
                          >
                            {name}
                          </span>
                          <span className="ml-1.5 font-mono text-[11px] text-tertiary">
                            {directory}
                          </span>
                        </span>
                      </>
                    ) : (
                      <span
                        className={`font-medium text-primary ${isUndone ? 'line-through opacity-55' : ''}`}
                      >
                        {file.path}
                      </span>
                    )}
                  </span>
                  {isUndone ? (
                    <span className="shrink-0 rounded-pill bg-surface-raised px-2 py-0.5 text-[10px] font-medium text-tertiary">
                      {t('changes.undone_badge')}
                    </span>
                  ) : null}
                  {file.additions !== null && file.deletions !== null ? (
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                      <span className="text-diff-added-foreground">+{file.additions}</span>
                      <span className="text-diff-removed-foreground">−{file.deletions}</span>
                    </span>
                  ) : null}
                </button>
                {canUndoThisFile && onUndoFile ? (
                  <DisabledHintWrapper
                    disabled={mutationBusy || undoing || isUndoingThisFile}
                    reason={
                      workspaceMutationBlocked
                        ? t('conversation.changes_card.undo_workspace_busy')
                        : undefined
                    }
                    ariaLabel={t('conversation.changes_card.undo_file_aria', { path: file.path })}
                    className={`mr-1.5 shrink-0 transition-opacity duration-150 ${
                      isUndoingThisFile
                        ? 'opacity-100'
                        : 'opacity-0 group-focus-within/file:opacity-100 group-hover/file:opacity-100'
                    }`}
                  >
                    <button
                      className="pact-pressable inline-flex h-6 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-secondary hover:bg-surface-raised hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:pointer-events-none disabled:opacity-45"
                      type="button"
                      disabled={mutationBusy || undoing || isUndoingThisFile}
                      aria-label={t('conversation.changes_card.undo_file_aria', {
                        path: file.path,
                      })}
                      title={
                        workspaceMutationBlocked
                          ? undefined
                          : t('conversation.changes_card.undo_file_aria', { path: file.path })
                      }
                      onClick={() => {
                        void onUndoFile(changeSet.id, file.path)
                      }}
                    >
                      {isUndoingThisFile ? (
                        <span className="primary-action-spinner" aria-hidden="true" />
                      ) : (
                        <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.75} />
                      )}
                      <span>
                        {isUndoingThisFile
                          ? t('conversation.changes_card.undoing')
                          : t('common.undo')}
                      </span>
                    </button>
                  </DisabledHintWrapper>
                ) : null}
              </li>
            )
          })}
        </ScrollArea>
      ) : null}
      {list?.error ? (
        <div
          className="mt-1 flex items-center gap-2 rounded-xl px-3 py-2 text-secondary"
          role="alert"
        >
          <span className="min-w-0 flex-1">{list.error}</span>
          <button
            className="pact-pressable shrink-0 cursor-pointer rounded-lg px-2 py-1 font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
            type="button"
            onClick={() => onShowFiles(changeSet.id)}
          >
            {t('side_chats.retry')}
          </button>
        </div>
      ) : remaining > 0 || list?.loading ? (
        <button
          className="mt-0.5 flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-xl px-3 py-1.5 text-secondary transition-colors duration-150 hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default"
          type="button"
          disabled={Boolean(list?.loading)}
          onClick={() => onShowFiles(changeSet.id)}
        >
          {list?.loading ? (
            <>
              <span className="primary-action-spinner" aria-hidden="true" />{' '}
              {t('conversation.changes_card.loading_files')}
            </>
          ) : (
            <>
              {files.length
                ? t('conversation.changes_card.show_more_files', { count: remaining })
                : t('conversation.changes_card.show_files', { count: remaining })}
              <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </>
          )}
        </button>
      ) : null}
    </section>
  )
}
