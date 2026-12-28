import {
  Archive,
  Check,
  GitBranch,
  LoaderCircle,
  MessageSquare,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'

import type {
  SessionWorktreeArchiveDisposition,
  WorkspaceArchivePreview,
  WorkspaceArchiveReceipt,
} from '@pact/contracts'

import { resolveDisplayTitle, useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

interface ArchiveConfirmationProps {
  preview: WorkspaceArchivePreview
  busy: boolean
  defaultWorktreeDisposition?: SessionWorktreeArchiveDisposition | undefined
  receipt?: WorkspaceArchiveReceipt
  error?: string
  uncertain?: boolean
  removing?: boolean
  onCancel: () => void
  onConfirm: (worktreeDisposition?: SessionWorktreeArchiveDisposition) => void
  onCheck: () => void
  onReview: () => void
  onRemove?: () => void
}

export function ArchiveConfirmation({
  preview,
  busy,
  defaultWorktreeDisposition = 'keep',
  receipt,
  error,
  uncertain = false,
  removing = false,
  onCancel,
  onConfirm,
  onCheck,
  onReview,
  onRemove,
}: ArchiveConfirmationProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const headingId = useId()
  const descriptionId = useId()
  const dispositionGroupName = useId()
  const result = Boolean(receipt || error || uncertain)
  const blocked = Boolean(preview.blockedReason)
  const canRemove = onRemove && (blocked || result)
  const isProject = preview.scope.kind === 'project'
  const worktree = preview.worktree
  const hasTasks = preview.tasks.length > 0
  const dirtyCount = worktree?.dirtyFileCount ?? 0
  const aheadCount = worktree?.aheadCommitCount ?? 0
  const mergedCleanly = Boolean(worktree?.mergedCommitOid) && dirtyCount === 0
  const hasWorktreeChanges = dirtyCount > 0 || (aheadCount > 0 && !worktree?.mergedCommitOid)
  const effectiveDefaultDisposition: SessionWorktreeArchiveDisposition =
    defaultWorktreeDisposition === 'remove' &&
    mergedCleanly &&
    !worktree?.statusUnavailableReason &&
    worktree?.status !== 'missing'
      ? 'remove'
      : 'keep'
  const [worktreeDisposition, setWorktreeDisposition] = useState<SessionWorktreeArchiveDisposition>(
    effectiveDefaultDisposition,
  )
  const [prevOperationId, setPrevOperationId] = useState(preview.operationId)
  if (preview.operationId !== prevOperationId) {
    setPrevOperationId(preview.operationId)
    setWorktreeDisposition(effectiveDefaultDisposition)
  }
  useEffect(() => {
    const trigger = document.activeElement
    const dialog = dialogRef.current
    dialog?.showModal()
    cancelRef.current?.focus()
    return () => {
      dialog?.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [])

  const previewDisplayTitle = resolveDisplayTitle(preview.title, preview.titlePlaceholderKind, t)
  const blockedText = preview.blockedReasonKey
    ? (tKey(preview.blockedReasonKey, preview.blockedReasonParams) ?? preview.blockedReason)
    : preview.blockedReason
  const receiptMessage = receipt?.messageKey
    ? (tKey(receipt.messageKey, receipt.messageParams) ?? receipt.message)
    : receipt?.message

  return (
    <dialog
      ref={dialogRef}
      className="pact-archive-confirmation bg-surface-raised text-primary shadow-dialog"
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onCancel()
      }}
    >
      <div className="pact-archive-heading">
        <Archive aria-hidden="true" className="size-5 text-secondary" strokeWidth={1.75} />
        <h2 id={headingId} className="text-subtitle font-medium">
          {blocked
            ? t('archive.confirm.title_blocked')
            : result
              ? t('archive.confirm.title_incomplete')
              : busy
                ? worktree && worktreeDisposition === 'remove'
                  ? t('archive.confirm.title_removing_wt')
                  : t('archive.confirm.title_stopping')
                : worktree && !hasTasks
                  ? t('archive.confirm.title_wt')
                  : t('archive.confirm.title_stop')}
        </h2>
        <button
          type="button"
          aria-label={t('archive.confirm.close_aria')}
          disabled={busy}
          onClick={onCancel}
          className="pact-archive-close text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>
      <ScrollArea
        inset="compact"
        className="pact-archive-content"
        viewportClassName="pact-archive-content-body"
      >
        <p className="pact-archive-target text-body font-medium">{previewDisplayTitle}</p>
        {worktree ? (
          <p className="flex items-center gap-1.5 font-mono text-caption text-tertiary">
            <GitBranch
              aria-hidden="true"
              className="size-3.5 shrink-0 text-focus"
              strokeWidth={1.9}
            />
            <span className="truncate" title={worktree.canonicalPath}>
              {worktree.branchName} · {worktree.canonicalPath}
            </span>
          </p>
        ) : null}
        <p id={descriptionId} className="text-body text-secondary">
          {blocked
            ? blockedText
            : result
              ? t('archive.confirm.desc_incomplete')
              : busy
                ? worktree && worktreeDisposition === 'remove'
                  ? t('archive.confirm.desc_removing_wt')
                  : t('archive.confirm.desc_stopping')
                : isProject
                  ? t('archive.confirm.desc_project', { count: preview.tasks.length })
                  : worktree && !hasTasks
                    ? t('archive.confirm.desc_wt')
                    : t('archive.confirm.desc_session')}
        </p>
        {worktree && !blocked && !result ? (
          worktree.status === 'missing' ? (
            <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.9}
              />
              <span>{t('archive.confirm.wt_missing')}</span>
            </div>
          ) : worktree.statusUnavailableReason ? (
            <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.9}
              />
              <span>{worktree.statusUnavailableReason}</span>
            </div>
          ) : hasWorktreeChanges ? (
            <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.9}
              />
              <div>
                <p className="font-medium">
                  {[
                    dirtyCount > 0
                      ? t('archive.confirm.wt_dirty', { count: dirtyCount })
                      : undefined,
                    aheadCount > 0 && !worktree.mergedCommitOid
                      ? t('archive.confirm.wt_ahead', {
                          count: aheadCount,
                          baseRef: worktree.baseRef,
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="mt-0.5 opacity-90">{t('archive.confirm.wt_delete_warning')}</p>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-control border border-border bg-surface-muted px-3 py-2 text-caption text-secondary">
              <Check
                aria-hidden="true"
                className="size-3.5 shrink-0 text-status-ready"
                strokeWidth={2}
              />
              <span>
                {mergedCleanly && worktree.mergedCommitOid ? (
                  <>
                    {t('archive.confirm.wt_merged_clean_prefix')}
                    <span className="font-mono text-primary">{worktree.baseRef}</span> (
                    <span className="font-mono text-primary">
                      {worktree.mergedCommitOid.slice(0, 7)}
                    </span>
                    ){t('archive.confirm.wt_merged_clean_suffix')}
                  </>
                ) : (
                  <>
                    {t('archive.confirm.wt_clean_prefix')}
                    <span className="font-mono text-primary">{worktree.baseRef}</span>
                    {t('archive.confirm.wt_clean_suffix')}
                  </>
                )}
              </span>
            </div>
          )
        ) : null}
        {preview.tasks.length > 0 ? (
          <ul
            className="pact-archive-tasks"
            aria-label={t('archive.confirm.affected_sessions_aria')}
          >
            {preview.tasks.map((task) => {
              const outcome = receipt?.tasks.find(
                (item) => item.sessionId === task.sessionId,
              )?.outcome
              const label =
                outcome === 'stopped'
                  ? t('archive.confirm.task_stopped')
                  : outcome === 'finished'
                    ? t('archive.confirm.task_finished')
                    : outcome === 'failed'
                      ? t('archive.confirm.task_failed')
                      : outcome === 'unresolved'
                        ? t('archive.confirm.task_unresolved')
                        : busy
                          ? t('archive.confirm.task_stopping')
                          : task.state === 'preparing'
                            ? t('archive.confirm.task_preparing')
                            : task.state === 'continuing'
                              ? t('archive.confirm.task_continuing')
                              : t('archive.confirm.task_running')
              return (
                <li key={task.sessionId}>
                  {outcome === 'stopped' || outcome === 'finished' ? (
                    <Check
                      aria-hidden="true"
                      className="size-4 shrink-0 text-status-ready"
                      strokeWidth={1.75}
                    />
                  ) : busy ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-4 shrink-0 session-activity-spin text-secondary"
                      strokeWidth={1.75}
                    />
                  ) : (
                    <MessageSquare
                      aria-hidden="true"
                      className="size-4 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                  )}
                  <span className="pact-archive-task-title text-body">
                    {resolveDisplayTitle(task.title, task.titlePlaceholderKind, t)}
                  </span>
                  <span className="pact-archive-task-state text-caption text-secondary">
                    {label}
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}
        {preview.terminals && preview.terminals.length > 0 ? (
          <ul
            className="pact-archive-tasks"
            aria-label={t('archive.confirm.affected_terminals_aria')}
          >
            {preview.terminals.map((terminal) => (
              <li key={terminal.terminalId}>
                <SquareTerminal
                  aria-hidden="true"
                  className="size-4 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="pact-archive-task-title text-body">
                  {terminal.defaultTitleIndex
                    ? t('placeholder.terminal', { index: String(terminal.defaultTitleIndex) })
                    : terminal.title}
                </span>
                <span className="pact-archive-task-state text-caption text-secondary">
                  {terminal.foregroundCommand ??
                    (terminal.hasActiveChild
                      ? t('archive.confirm.terminal_active')
                      : t('archive.confirm.terminal_open'))}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {error || receiptMessage ? (
          <p className="pact-archive-error text-body text-danger" role="alert">
            {error ?? receiptMessage}
          </p>
        ) : null}
        {worktree && !blocked && !result ? (
          <fieldset className="m-0 space-y-2 border-0 p-0">
            <legend className="sr-only">{t('archive.confirm.wt_option_legend')}</legend>
            <label
              className={`block w-full cursor-pointer rounded-card border p-3 text-left transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus ${
                worktreeDisposition === 'keep'
                  ? 'border-focus bg-navigation-selected'
                  : 'border-border bg-surface hover:bg-surface-muted'
              } ${busy ? 'pointer-events-none opacity-60' : ''}`}
            >
              <input
                type="radio"
                name={dispositionGroupName}
                value="keep"
                checked={worktreeDisposition === 'keep'}
                disabled={busy}
                onChange={() => setWorktreeDisposition('keep')}
                className="sr-only"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-body font-medium text-primary">
                  {t('archive.confirm.wt_keep_title')}
                </span>
                {!mergedCleanly ? (
                  <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                    {t('common.recommended')}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {t('archive.confirm.wt_keep_desc')}
              </p>
            </label>

            <label
              className={`block w-full cursor-pointer rounded-card border p-3 text-left transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus ${
                worktreeDisposition === 'remove'
                  ? 'border-danger bg-danger-muted'
                  : 'border-border bg-surface hover:bg-surface-muted'
              } ${busy ? 'pointer-events-none opacity-60' : ''}`}
            >
              <input
                type="radio"
                name={dispositionGroupName}
                value="remove"
                checked={worktreeDisposition === 'remove'}
                disabled={busy}
                onChange={() => setWorktreeDisposition('remove')}
                className="sr-only"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-body font-medium text-primary">
                  {t('archive.confirm.wt_remove_title')}
                </span>
                <span className="text-[11px] font-medium text-danger">
                  {t('archive.confirm.permanent')}
                </span>
              </div>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                {t('archive.confirm.wt_remove_desc_before')}
                <strong className="font-medium text-primary">
                  {t('archive.confirm.wt_remove_desc_strong')}
                </strong>
                {t('archive.confirm.wt_remove_desc_after')}
              </p>
            </label>
          </fieldset>
        ) : !blocked && !result ? (
          <p className="text-caption text-secondary">{t('archive.confirm.history_kept')}</p>
        ) : null}
        {canRemove ? (
          <p className="text-caption text-secondary">{t('archive.confirm.sidebar_remove_hint')}</p>
        ) : null}
      </ScrollArea>
      <div className="pact-archive-actions">
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="h-9 rounded-control px-panel text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
        >
          {result || blocked ? t('common.close') : t('common.cancel')}
        </button>
        {!blocked ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (result) {
                if (uncertain || receipt?.state === 'unresolved' || receipt?.state === 'stopping') {
                  onCheck()
                } else {
                  onReview()
                }
              } else {
                onConfirm(worktree ? worktreeDisposition : undefined)
              }
            }}
            className={
              !result && worktree && worktreeDisposition === 'remove'
                ? 'h-9 rounded-control bg-danger px-panel text-body font-medium text-white hover:opacity-90 disabled:cursor-wait disabled:opacity-60'
                : 'h-9 rounded-control bg-surface-inverse px-panel text-body font-medium text-inverse disabled:cursor-wait disabled:opacity-60'
            }
          >
            {busy && !removing
              ? result
                ? t('common.checking')
                : worktree && worktreeDisposition === 'remove'
                  ? t('archive.confirm.cta_deleting')
                  : t('archive.confirm.cta_stopping')
              : result
                ? uncertain || receipt?.state === 'unresolved' || receipt?.state === 'stopping'
                  ? t('archive.confirm.cta_check_status')
                  : t('archive.confirm.cta_review_again')
                : worktree
                  ? worktreeDisposition === 'remove'
                    ? hasTasks
                      ? t('archive.confirm.cta_stop_delete_wt')
                      : t('archive.confirm.cta_archive_delete_wt')
                    : hasTasks
                      ? t('archive.confirm.cta_stop_archive')
                      : t('archive.confirm.cta_archive_session')
                  : t('archive.confirm.cta_stop_archive')}
          </button>
        ) : null}
        {canRemove ? (
          <button
            type="button"
            disabled={busy}
            onClick={onRemove}
            className={
              blocked
                ? 'h-9 rounded-control bg-surface-inverse px-panel text-body font-medium text-inverse disabled:cursor-wait disabled:opacity-60'
                : 'h-9 rounded-control px-panel text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45'
            }
          >
            {removing ? t('archive.confirm.cta_removing') : t('archive.confirm.cta_remove_sidebar')}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}
