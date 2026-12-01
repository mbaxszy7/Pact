import {
  Check,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

import type { WorktreeDeliveryStatus } from '@pact/contracts'

import type { WorktreeDeliveryModalMode } from './WorktreeDeliveryBar'

const secondaryButtonClass =
  'pact-pressable inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'

const outlineButtonClass =
  'pact-pressable inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45'

function formatDirtyBreakdown(status: WorktreeDeliveryStatus): string {
  const parts: string[] = []
  if (status.modifiedCount > 0) parts.push(`${status.modifiedCount} modified`)
  if (status.addedCount > 0) parts.push(`${status.addedCount} added`)
  if (status.deletedCount > 0) parts.push(`${status.deletedCount} deleted`)
  if (parts.length === 0) {
    return `${status.dirtyFileCount} ${status.dirtyFileCount === 1 ? 'change' : 'changes'}`
  }
  return parts.join(' · ')
}

export interface WorktreeDeliveryController {
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
  modalMode: WorktreeDeliveryModalMode | null
  refresh: () => Promise<WorktreeDeliveryStatus | undefined>
  openModal: (mode: WorktreeDeliveryModalMode) => void
  closeModal: () => void
  acceptStatus: (next: WorktreeDeliveryStatus) => void
}

export function useWorktreeDelivery(options: {
  sessionId: string | undefined
  enabled: boolean
  refreshKey: string
}): WorktreeDeliveryController {
  const { sessionId, enabled, refreshKey } = options
  const [statusState, setStatusState] = useState<{
    sessionId: string
    status: WorktreeDeliveryStatus
  }>()
  const [loading, setLoading] = useState(false)
  const [modalModeState, setModalModeState] = useState<{
    sessionId: string
    mode: WorktreeDeliveryModalMode
  }>()
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<WorktreeDeliveryStatus | undefined> => {
    if (!enabled || !sessionId || typeof window.pact?.inspectWorktreeDelivery !== 'function') {
      return undefined
    }
    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const result = await window.pact.inspectWorktreeDelivery({ sessionId })
      if (!mountedRef.current || seq !== requestSeqRef.current) return undefined
      if (result.ok) {
        setStatusState({ sessionId, status: result.value })
        return result.value
      }
      return undefined
    } catch {
      return undefined
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [enabled, sessionId])

  useEffect(() => {
    if (!enabled || !sessionId || !refreshKey) return undefined
    void Promise.resolve().then(() => refresh())
    const onFocus = (): void => {
      if (!document.hidden) void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [enabled, sessionId, refreshKey, refresh])

  const status =
    enabled && sessionId && statusState?.sessionId === sessionId ? statusState.status : undefined
  const modalMode =
    enabled && sessionId && modalModeState?.sessionId === sessionId ? modalModeState.mode : null

  return {
    status,
    loading,
    modalMode,
    refresh,
    openModal: useCallback(
      (mode: WorktreeDeliveryModalMode) => {
        if (!enabled || !sessionId) return
        setModalModeState({ sessionId, mode })
        void refresh()
      },
      [enabled, sessionId, refresh],
    ),
    closeModal: useCallback(() => {
      setModalModeState(undefined)
    }, []),
    acceptStatus: useCallback(
      (next: WorktreeDeliveryStatus) => {
        if (!sessionId) return
        requestSeqRef.current += 1
        setLoading(false)
        setStatusState({ sessionId, status: next })
      },
      [sessionId],
    ),
  }
}

export interface WorktreeDeliveryModalProps {
  sessionId: string
  mode: WorktreeDeliveryModalMode
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
  suspended?: boolean | undefined
  onClose: () => void
  onRefresh: () => Promise<WorktreeDeliveryStatus | undefined>
  onCompleted: (nextStatus: WorktreeDeliveryStatus) => void
  onOpenTerminal?: (() => void) | undefined
}

export function WorktreeDeliveryModal({
  sessionId,
  mode,
  status,
  loading,
  suspended = false,
  onClose,
  onRefresh,
  onCompleted,
  onOpenTerminal,
}: WorktreeDeliveryModalProps): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const messageInputId = useId()

  const [message, setMessage] = useState(status?.defaultCommitMessage ?? '')
  const [messageTouched, setMessageTouched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [error, setError] = useState<string>()

  if (!messageTouched && status?.defaultCommitMessage && message !== status.defaultCommitMessage) {
    setMessage(status.defaultCommitMessage)
  }

  const busy = submitting || rechecking
  const actionDisabled = busy || loading

  useEffect(() => {
    const element = dialogRef.current
    if (suspended) {
      element?.close()
      return undefined
    }
    element?.showModal()
    return () => {
      element?.close()
    }
  }, [suspended])

  const handleRecheck = async (): Promise<void> => {
    if (busy) return
    setRechecking(true)
    setError(undefined)
    try {
      await onRefresh()
    } finally {
      setRechecking(false)
    }
  }

  const handleCommit = async (): Promise<void> => {
    const trimmed = message.trim()
    if (!trimmed || actionDisabled || typeof window.pact?.commitWorktree !== 'function') return
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await window.pact.commitWorktree({
        sessionId,
        message: trimmed,
        ...(status?.worktreeId ? { expectedWorktreeId: status.worktreeId } : {}),
        ...(status?.worktreeHeadOid ? { expectedWorktreeHeadOid: status.worktreeHeadOid } : {}),
      })
      if (!result.ok) {
        setError(result.error.message)
        void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch {
      setError('Couldn’t commit worktree changes. Recheck status and try again.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSquashMerge = async (): Promise<void> => {
    const trimmed = message.trim()
    if (
      !status ||
      !trimmed ||
      actionDisabled ||
      typeof window.pact?.squashMergeWorktree !== 'function'
    )
      return
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await window.pact.squashMergeWorktree({
        sessionId,
        message: trimmed,
        expectedWorktreeId: status.worktreeId,
        ...(status.worktreeHeadOid ? { expectedWorktreeHeadOid: status.worktreeHeadOid } : {}),
        ...(status.baseHeadOid ? { expectedBaseOid: status.baseHeadOid } : {}),
      })
      if (!result.ok) {
        setError(result.error.message)
        void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch {
      setError('Couldn’t complete the squash merge. Recheck status and try again.')
    } finally {
      setSubmitting(false)
    }
  }

  const handleUndoMerge = async (): Promise<void> => {
    if (!status || actionDisabled || typeof window.pact?.undoWorktreeMerge !== 'function') return
    setSubmitting(true)
    setError(undefined)
    try {
      const result = await window.pact.undoWorktreeMerge({
        sessionId,
        expectedWorktreeId: status.worktreeId,
        ...(status.mergedCommitOid ? { expectedMergedCommitOid: status.mergedCommitOid } : {}),
      })
      if (!result.ok) {
        setError(result.error.message)
        void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch {
      setError('Couldn’t undo the squash merge. Recheck status and try again.')
    } finally {
      setSubmitting(false)
    }
  }

  const title =
    mode === 'commit'
      ? 'Commit worktree changes'
      : mode === 'merge'
        ? `Squash merge into ${status?.baseRef ?? 'base branch'}`
        : `Undo squash merge on ${status?.baseRef ?? 'base branch'}?`

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={headingId}
      data-worktree-delivery-modal={mode}
      className="m-auto max-h-[calc(100vh-3rem)] w-[min(30rem,calc(100vw-2rem))] rounded-card border border-border bg-surface-raised p-5 text-primary shadow-modal backdrop:bg-black/35"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <GitBranch
              aria-hidden="true"
              className="size-4 shrink-0 text-focus"
              strokeWidth={1.85}
            />
            <h2 id={headingId} className="truncate text-body font-medium text-primary">
              {title}
            </h2>
          </div>
          {status && mode === 'commit' ? (
            <p className="mt-1 text-caption text-secondary">
              Stages and commits all changes on{' '}
              <span className="font-mono text-primary">{status.branchName}</span>.
            </p>
          ) : status && mode === 'merge' ? (
            <p className="mt-1 text-caption text-secondary">
              {status.canSquashMerge ? (
                <>
                  Combines <span className="font-mono text-primary">{status.branchName}</span> (
                  {status.aheadCommitCount} {status.aheadCommitCount === 1 ? 'commit' : 'commits'})
                  into one commit on{' '}
                  <span className="font-mono text-primary">{status.baseRef}</span>.
                </>
              ) : status.mergeBlockCode === 'conflicts' ? (
                'Merge conflicts detected during zero-write preflight.'
              ) : (
                'Cannot merge right now — review the preflight status below.'
              )}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="Close"
          disabled={busy}
          onClick={onClose}
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>

      <div className="mt-4 max-h-[60vh] space-y-3 overflow-y-auto text-caption">
        {loading && !status ? (
          <output className="flex items-center gap-2 py-2 text-secondary">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            Checking worktree status…
          </output>
        ) : !status ? (
          <p
            role="alert"
            className="rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
          >
            Couldn’t inspect worktree status. Try again.
          </p>
        ) : mode === 'commit' ? (
          <>
            <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-muted px-3 py-2">
              <span className="text-secondary">Uncommitted changes</span>
              <span className="font-mono font-medium text-primary">
                {formatDirtyBreakdown(status)}
              </span>
            </div>
            {!status.canCommit && status.commitBlockReason ? (
              <div
                role="alert"
                className="space-y-2 rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
              >
                <p className="leading-relaxed">{status.commitBlockReason}</p>
                <div className="flex items-center gap-2">
                  {onOpenTerminal ? (
                    <button
                      type="button"
                      onClick={() => {
                        onClose()
                        onOpenTerminal()
                      }}
                      className={outlineButtonClass}
                    >
                      <SquareTerminal aria-hidden="true" className="size-3.5" />
                      Open terminal
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRecheck()}
                    className={outlineButtonClass}
                  >
                    <RefreshCw
                      aria-hidden="true"
                      className={`size-3.5 ${rechecking ? 'animate-spin' : ''}`}
                    />
                    Recheck
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <label htmlFor={messageInputId} className="mb-1.5 block font-medium text-primary">
                  Commit message
                </label>
                <textarea
                  id={messageInputId}
                  rows={3}
                  disabled={busy}
                  value={message}
                  placeholder="Describe your changes…"
                  onChange={(event) => {
                    setMessageTouched(true)
                    setMessage(event.target.value)
                  }}
                  className="w-full resize-y rounded-control border border-border bg-surface px-2.5 py-2 text-body leading-relaxed text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55"
                />
                <p className="mt-1.5 text-[11.5px] text-tertiary">
                  Local commit only (offline, no hooks or remote push).
                </p>
              </div>
            )}
          </>
        ) : mode === 'merge' ? (
          status.canSquashMerge ? (
            <>
              <div className="space-y-1 rounded-xl border border-status-ready/25 bg-status-ready-muted px-3 py-2.5 text-status-ready-foreground">
                <div className="flex items-center gap-1.5 font-medium">
                  <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
                  <span>
                    Preflight passed — clean merge into{' '}
                    <span className="font-mono">{status.baseRef}</span>
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed opacity-90">
                  {status.behindCommitCount > 0
                    ? `Main directory is clean on ${status.baseRef} (${status.behindCommitCount} ${status.behindCommitCount === 1 ? 'commit' : 'commits'} behind handled cleanly via three-way merge).`
                    : `Main directory is clean on ${status.baseRef}.`}
                </p>
              </div>
              <div>
                <label htmlFor={messageInputId} className="mb-1.5 block font-medium text-primary">
                  Squash commit message
                </label>
                <textarea
                  id={messageInputId}
                  rows={3}
                  disabled={busy}
                  value={message}
                  placeholder="Enter a squash commit message…"
                  onChange={(event) => {
                    setMessageTouched(true)
                    setMessage(event.target.value)
                  }}
                  className="w-full resize-y rounded-control border border-border bg-surface px-2.5 py-2 text-body leading-relaxed text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55"
                />
                <p className="mt-1.5 text-[11.5px] text-tertiary">
                  Updates your local <span className="font-mono">{status.baseRef}</span> checkout
                  only. You can undo this merge while{' '}
                  <span className="font-mono">{status.baseRef}</span> stays clean.
                </p>
              </div>
            </>
          ) : status.mergeBlockCode === 'conflicts' ? (
            <div
              role="alert"
              className="space-y-2.5 rounded-xl border border-danger/30 bg-danger-muted px-3 py-3 text-danger"
            >
              <div className="flex items-center gap-1.5 font-medium">
                <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
                <span>
                  {status.conflictPaths.length > 0
                    ? `Conflicts in ${status.conflictPaths.length} ${status.conflictPaths.length === 1 ? 'file' : 'files'} (no files were touched)`
                    : 'Merge conflicts detected (no files were touched)'}
                </span>
              </div>
              {status.conflictPaths.length > 0 ? (
                <ul className="max-h-32 space-y-1 overflow-y-auto rounded-lg bg-black/10 p-2 font-mono text-[11.5px]">
                  {status.conflictPaths.map((path) => (
                    <li key={path} className="truncate" title={path}>
                      {path}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="leading-relaxed opacity-90">
                Rebase <span className="font-mono">{status.branchName}</span> onto{' '}
                <span className="font-mono">{status.baseRef}</span> in the terminal to resolve
                conflicts, then recheck.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {onOpenTerminal ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose()
                      onOpenTerminal()
                    }}
                    className={outlineButtonClass}
                  >
                    <SquareTerminal aria-hidden="true" className="size-3.5" />
                    Open worktree terminal
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRecheck()}
                  className={outlineButtonClass}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`size-3.5 ${rechecking ? 'animate-spin' : ''}`}
                  />
                  Recheck
                </button>
              </div>
            </div>
          ) : (
            <div
              role="alert"
              className="space-y-2.5 rounded-xl border border-status-warning/25 bg-status-warning-muted px-3 py-3 text-status-warning-foreground"
            >
              <div className="flex items-center gap-1.5 font-medium">
                <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
                <span>{status.mergeBlockReason ?? 'Cannot squash merge right now.'}</span>
              </div>
              <p className="leading-relaxed opacity-90">
                No files were modified. Resolve the condition above, then recheck.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {onOpenTerminal ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose()
                      onOpenTerminal()
                    }}
                    className={outlineButtonClass}
                  >
                    <SquareTerminal aria-hidden="true" className="size-3.5" />
                    Open terminal
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRecheck()}
                  className={outlineButtonClass}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`size-3.5 ${rechecking ? 'animate-spin' : ''}`}
                  />
                  Recheck
                </button>
              </div>
            </div>
          )
        ) : (
          <div className="space-y-2">
            {status.canUndoMerge && status.preMergeBaseOid && status.mergedCommitOid ? (
              <>
                <p className="leading-relaxed text-secondary">
                  Resets local <span className="font-mono text-primary">{status.baseRef}</span> from{' '}
                  <span className="font-mono text-primary">
                    {status.mergedCommitOid.slice(0, 7)}
                  </span>{' '}
                  back to{' '}
                  <span className="font-mono text-primary">
                    {status.preMergeBaseOid.slice(0, 7)}
                  </span>
                  .
                </p>
                <p className="leading-relaxed text-tertiary">
                  Your worktree branch <span className="font-mono">{status.branchName}</span> and
                  its commits remain untouched.
                </p>
              </>
            ) : (
              <div
                role="alert"
                className="space-y-2 rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
              >
                <p className="leading-relaxed">
                  {status.undoBlockReason ?? 'This squash merge can no longer be undone.'}
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRecheck()}
                  className={outlineButtonClass}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`size-3.5 ${rechecking ? 'animate-spin' : ''}`}
                  />
                  Recheck
                </button>
              </div>
            )}
          </div>
        )}

        {error ? (
          <p role="alert" className="break-words text-caption text-danger">
            {error}
          </p>
        ) : null}
      </div>

      <div className="mt-5 flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
          {mode === 'merge' && status && !status.canSquashMerge ? 'Close' : 'Cancel'}
        </button>
        {mode === 'commit' ? (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canCommit || !message.trim() || actionDisabled}
            onClick={() => void handleCommit()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting ? 'Committing…' : 'Commit changes'}
          </button>
        ) : mode === 'merge' ? (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canSquashMerge || !message.trim() || actionDisabled}
            onClick={() => void handleSquashMerge()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting ? 'Merging…' : `Squash merge into ${status?.baseRef ?? 'base'}`}
          </button>
        ) : (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canUndoMerge || actionDisabled}
            onClick={() => void handleUndoMerge()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting ? 'Undoing…' : 'Undo merge'}
          </button>
        )}
      </div>
    </dialog>
  )
}
