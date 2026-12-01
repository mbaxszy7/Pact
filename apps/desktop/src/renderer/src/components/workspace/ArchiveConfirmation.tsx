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
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const headingId = useId()
  const descriptionId = useId()
  const dispositionGroupName = useId()
  const result = Boolean(receipt || error || uncertain)
  const blocked = Boolean(preview.blockedReason)
  const canRemove = onRemove && (blocked || result)
  const subject = preview.scope.kind === 'session' ? 'Session' : 'Project'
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
            ? 'Cannot archive yet'
            : result
              ? 'Archive not completed'
              : busy
                ? worktree && worktreeDisposition === 'remove'
                  ? 'Removing worktree and archiving'
                  : 'Stopping before archiving'
                : worktree && !hasTasks
                  ? 'Archive worktree session?'
                  : 'Stop and archive?'}
        </h2>
        <button
          type="button"
          aria-label="Close archive confirmation"
          disabled={busy}
          onClick={onCancel}
          className="pact-archive-close text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>
      <div className="pact-archive-content">
        <p className="pact-archive-target text-body font-medium">{preview.title}</p>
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
            ? preview.blockedReason
            : result
              ? 'Not archived yet. Already stopped tasks stay stopped.'
              : busy
                ? worktree && worktreeDisposition === 'remove'
                  ? 'Closing worktree processes and removing the checkout directory.'
                  : 'Stopping active tasks and saving work.'
                : subject === 'Project'
                  ? `Archiving this project will stop its ${preview.tasks.length === 1 ? 'active session' : `${preview.tasks.length} active sessions`} first.`
                  : worktree && !hasTasks
                    ? 'Choose whether to keep or remove this Session’s isolated worktree on disk.'
                    : 'This session is still active. Pact will stop its task before archiving it.'}
        </p>
        {worktree && !blocked && !result ? (
          worktree.status === 'missing' ? (
            <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
              <TriangleAlert
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0"
                strokeWidth={1.9}
              />
              <span>Worktree directory is already missing on disk.</span>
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
                      ? `${dirtyCount} uncommitted ${dirtyCount === 1 ? 'file' : 'files'}`
                      : undefined,
                    aheadCount > 0 && !worktree.mergedCommitOid
                      ? `${aheadCount} unmerged ${aheadCount === 1 ? 'commit' : 'commits'} ahead of ${worktree.baseRef}`
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="mt-0.5 opacity-90">
                  Removing the worktree deletes its working directory and uncommitted changes on
                  disk.
                </p>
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
                    Squash-merged into{' '}
                    <span className="font-mono text-primary">{worktree.baseRef}</span> (
                    <span className="font-mono text-primary">
                      {worktree.mergedCommitOid.slice(0, 7)}
                    </span>
                    ) with no uncommitted changes.
                  </>
                ) : (
                  <>
                    Worktree is clean and has no unmerged commits ahead of{' '}
                    <span className="font-mono text-primary">{worktree.baseRef}</span>.
                  </>
                )}
              </span>
            </div>
          )
        ) : null}
        {preview.tasks.length > 0 ? (
          <ul className="pact-archive-tasks" aria-label="Affected Sessions">
            {preview.tasks.map((task) => {
              const outcome = receipt?.tasks.find(
                (item) => item.sessionId === task.sessionId,
              )?.outcome
              const label =
                outcome === 'stopped'
                  ? 'Stopped'
                  : outcome === 'finished'
                    ? 'Finished'
                    : outcome === 'failed'
                      ? 'Needs checking'
                      : outcome === 'unresolved'
                        ? 'Not confirmed'
                        : busy
                          ? 'Stopping…'
                          : task.state === 'preparing'
                            ? 'Preparing'
                            : task.state === 'continuing'
                              ? 'Continuing'
                              : 'Running'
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
                  <span className="pact-archive-task-title text-body">{task.title}</span>
                  <span className="pact-archive-task-state text-caption text-secondary">
                    {label}
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}
        {preview.terminals && preview.terminals.length > 0 ? (
          <ul className="pact-archive-tasks" aria-label="Affected Terminals">
            {preview.terminals.map((terminal) => (
              <li key={terminal.terminalId}>
                <SquareTerminal
                  aria-hidden="true"
                  className="size-4 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="pact-archive-task-title text-body">{terminal.title}</span>
                <span className="pact-archive-task-state text-caption text-secondary">
                  {terminal.foregroundCommand ??
                    (terminal.hasActiveChild ? 'Active command' : 'Open shell')}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {error || receipt?.message ? (
          <p className="pact-archive-error text-body text-danger" role="alert">
            {error ?? receipt?.message}
          </p>
        ) : null}
        {worktree && !blocked && !result ? (
          <fieldset className="m-0 space-y-2 border-0 p-0">
            <legend className="sr-only">Worktree cleanup option</legend>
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
                <span className="text-body font-medium text-primary">Keep worktree on disk</span>
                {!mergedCleanly ? (
                  <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                    Recommended
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                Preserves the directory and branch so you can inspect it later or reuse it in a new
                session. Undo stays available.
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
                  Archive and remove worktree
                </span>
                <span className="text-[11px] font-medium text-danger">Permanent</span>
              </div>
              <p className="mt-1 text-caption leading-relaxed text-secondary">
                Closes terminals rooted in this worktree and removes the directory from disk. Chat
                history stays saved, but{' '}
                <strong className="font-medium text-primary">Undo is disabled</strong>.
              </p>
            </label>
          </fieldset>
        ) : !blocked && !result ? (
          <p className="text-caption text-secondary">
            Conversation history and saved files are kept. You can undo archiving without restarting
            tasks.
          </p>
        ) : null}
        {canRemove ? (
          <p className="text-caption text-secondary">
            Removing from the sidebar only hides this item while history stays saved.
          </p>
        ) : null}
      </div>
      <div className="pact-archive-actions">
        <button
          ref={cancelRef}
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="h-9 rounded-control px-panel text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary disabled:opacity-45"
        >
          {result || blocked ? 'Close' : 'Cancel'}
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
                ? 'Checking…'
                : worktree && worktreeDisposition === 'remove'
                  ? 'Deleting…'
                  : 'Stopping…'
              : result
                ? uncertain || receipt?.state === 'unresolved' || receipt?.state === 'stopping'
                  ? 'Check status'
                  : 'Review again'
                : worktree
                  ? worktreeDisposition === 'remove'
                    ? hasTasks
                      ? 'Stop & delete worktree'
                      : 'Archive & delete worktree'
                    : hasTasks
                      ? 'Stop and archive'
                      : 'Archive Session'
                  : 'Stop and archive'}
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
            {removing ? 'Removing…' : 'Remove from sidebar'}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}
