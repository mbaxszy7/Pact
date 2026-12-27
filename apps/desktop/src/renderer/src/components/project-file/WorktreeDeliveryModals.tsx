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
import type { I18nRuntime } from '@pact/i18n'

import type { WorktreeDeliveryModalMode } from './WorktreeDeliveryBar'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import { ScrollArea } from '../ui/ScrollArea'

const secondaryButtonClass =
  'pact-pressable inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'

const outlineButtonClass =
  'pact-pressable inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45'

function formatDirtyBreakdown(status: WorktreeDeliveryStatus, t: I18nRuntime['t']): string {
  const parts: string[] = []
  if (status.modifiedCount > 0) {
    parts.push(t('delivery.modal.dirty_modified', { count: status.modifiedCount }))
  }
  if (status.addedCount > 0) {
    parts.push(t('delivery.modal.dirty_added', { count: status.addedCount }))
  }
  if (status.deletedCount > 0) {
    parts.push(t('delivery.modal.dirty_deleted', { count: status.deletedCount }))
  }
  if (parts.length === 0) {
    return t('delivery.modal.dirty_fallback', { count: status.dirtyFileCount })
  }
  return parts.join(' · ')
}

export interface WorktreeDeliveryController {
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
  error: string | undefined
  actionsVerified: boolean
  modalMode: WorktreeDeliveryModalMode | null
  refresh: (options?: { force?: boolean }) => Promise<WorktreeDeliveryStatus | undefined>
  openModal: (mode: WorktreeDeliveryModalMode) => void
  closeModal: () => void
  acceptStatus: (next: WorktreeDeliveryStatus) => void
}

export function useWorktreeDelivery(options: {
  sessionId: string | undefined
  hostKey?: string | undefined
  worktreeId?: string | undefined
  workspaceGeneration?: number | undefined
  recoveryGeneration?: number | undefined
  remoteConnected?: boolean | undefined
  enabled: boolean
  refreshKey: string
}): WorktreeDeliveryController {
  const { t, tKey } = useI18n()
  const tRef = useRef(t)
  const tKeyRef = useRef(tKey)
  useEffect(() => {
    tRef.current = t
    tKeyRef.current = tKey
  }, [t, tKey])
  const {
    sessionId,
    hostKey = 'local',
    worktreeId,
    workspaceGeneration,
    recoveryGeneration = 0,
    remoteConnected = true,
    enabled,
    refreshKey,
  } = options
  const identityKey =
    enabled && sessionId
      ? `${hostKey}:${sessionId}:${worktreeId ?? ''}:${workspaceGeneration ?? 0}`
      : ''
  const [statusState, setStatusState] = useState<{
    identityKey: string
    status: WorktreeDeliveryStatus
  }>()
  const [verifiedState, setVerifiedState] = useState<{
    identityKey: string
    recoveryGeneration: number
  }>()
  const [errorState, setErrorState] = useState<{
    identityKey: string
    message: string
  }>()
  const [loadingState, setLoadingState] = useState<{
    identityKey: string
    active: boolean
  }>()
  const [modalModeState, setModalModeState] = useState<{
    identityKey: string
    mode: WorktreeDeliveryModalMode
  }>()
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const identityKeyRef = useRef(identityKey)
  const refreshKeyRef = useRef(refreshKey)
  const recoveryGenerationRef = useRef(recoveryGeneration)
  const remoteConnectedRef = useRef(remoteConnected)
  const inFlightRef = useRef<
    | {
        readonly seq: number
        readonly identityKey: string
        readonly refreshKey: string
        readonly recoveryGeneration: number
        readonly promise: Promise<WorktreeDeliveryStatus | undefined>
      }
    | undefined
  >(undefined)
  const trailingRefreshRef = useRef<string | undefined>(undefined)

  const [prevRemoteConnected, setPrevRemoteConnected] = useState(remoteConnected)
  if (prevRemoteConnected !== remoteConnected) {
    setPrevRemoteConnected(remoteConnected)
    if (!remoteConnected) {
      setVerifiedState(undefined)
    }
  }

  useEffect(() => {
    identityKeyRef.current = identityKey
    refreshKeyRef.current = refreshKey
    recoveryGenerationRef.current = recoveryGeneration
    remoteConnectedRef.current = remoteConnected
  }, [identityKey, refreshKey, recoveryGeneration, remoteConnected])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
      inFlightRef.current = undefined
      trailingRefreshRef.current = undefined
    }
  }, [])

  const refresh = useCallback(
    async (refreshOptions?: { force?: boolean }): Promise<WorktreeDeliveryStatus | undefined> => {
      if (
        !enabled ||
        !sessionId ||
        !identityKey ||
        typeof window.pact?.inspectWorktreeDelivery !== 'function'
      ) {
        return undefined
      }
      if (!remoteConnectedRef.current) {
        setVerifiedState((current) => (current?.identityKey === identityKey ? undefined : current))
        return undefined
      }
      const existing = inFlightRef.current
      const requestedRecoveryGen = recoveryGenerationRef.current
      if (
        existing &&
        existing.identityKey === identityKey &&
        existing.recoveryGeneration === requestedRecoveryGen
      ) {
        if (refreshOptions?.force || existing.refreshKey !== refreshKeyRef.current) {
          trailingRefreshRef.current = refreshKeyRef.current
        }
        return await existing.promise
      }
      trailingRefreshRef.current = undefined
      const requestedIdentity = identityKey
      const requestedSessionId = sessionId
      let currentKey = refreshKeyRef.current
      const seq = ++requestSeqRef.current
      setLoadingState({ identityKey: requestedIdentity, active: true })
      const promise: Promise<WorktreeDeliveryStatus | undefined> = (async () => {
        let latest: WorktreeDeliveryStatus | undefined
        try {
          for (;;) {
            if (inFlightRef.current?.seq === seq) {
              inFlightRef.current = {
                seq,
                identityKey: requestedIdentity,
                refreshKey: currentKey,
                recoveryGeneration: requestedRecoveryGen,
                promise: inFlightRef.current.promise,
              }
            }
            try {
              // oxlint-disable-next-line no-await-in-loop -- Single-flight drain with at most one trailing refresh intention.
              const result = await window.pact?.inspectWorktreeDelivery?.({
                sessionId: requestedSessionId,
              })
              if (
                !result ||
                !mountedRef.current ||
                seq !== requestSeqRef.current ||
                identityKeyRef.current !== requestedIdentity
              ) {
                return undefined
              }
              if (result.ok) {
                latest = result.value
                setStatusState({ identityKey: requestedIdentity, status: result.value })
                if (remoteConnectedRef.current) {
                  setVerifiedState({
                    identityKey: requestedIdentity,
                    recoveryGeneration: requestedRecoveryGen,
                  })
                } else {
                  setVerifiedState(undefined)
                }
                setErrorState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
              } else if (isRemoteConnectionFailure(result.error)) {
                latest = undefined
                // Preserve cached projection visually without flashing an amber bar,
                // while clearing verification so cached clean/merged states cannot authorize writes.
                setVerifiedState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
                setErrorState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
              } else {
                latest = undefined
                setStatusState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
                setVerifiedState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
                setErrorState({
                  identityKey: requestedIdentity,
                  message: formatLocalizedError(
                    result.error,
                    tKeyRef.current,
                    tRef.current('delivery.bar.refresh_failed'),
                  ),
                })
              }
            } catch (caught) {
              latest = undefined
              if (
                mountedRef.current &&
                seq === requestSeqRef.current &&
                identityKeyRef.current === requestedIdentity
              ) {
                setVerifiedState((current) =>
                  current?.identityKey === requestedIdentity ? undefined : current,
                )
                if (isRemoteConnectionFailure(caught)) {
                  setErrorState((current) =>
                    current?.identityKey === requestedIdentity ? undefined : current,
                  )
                } else {
                  setStatusState((current) =>
                    current?.identityKey === requestedIdentity ? undefined : current,
                  )
                  setErrorState({
                    identityKey: requestedIdentity,
                    message: tRef.current('delivery.bar.refresh_failed'),
                  })
                }
              }
            }
            const trailingKey = trailingRefreshRef.current
            if (
              trailingKey === undefined ||
              !mountedRef.current ||
              !remoteConnectedRef.current ||
              seq !== requestSeqRef.current ||
              identityKeyRef.current !== requestedIdentity ||
              requestedRecoveryGen !== recoveryGenerationRef.current
            ) {
              if (!remoteConnectedRef.current) trailingRefreshRef.current = undefined
              break
            }
            trailingRefreshRef.current = undefined
            currentKey = trailingKey
          }
          return latest
        } finally {
          if (inFlightRef.current?.seq === seq) {
            inFlightRef.current = undefined
          }
          if (
            mountedRef.current &&
            seq === requestSeqRef.current &&
            identityKeyRef.current === requestedIdentity
          ) {
            setLoadingState((current) =>
              current?.identityKey === requestedIdentity
                ? { identityKey: requestedIdentity, active: false }
                : current,
            )
          }
        }
      })()
      inFlightRef.current = {
        seq,
        identityKey: requestedIdentity,
        refreshKey: currentKey,
        recoveryGeneration: requestedRecoveryGen,
        promise,
      }
      return await promise
    },
    [enabled, identityKey, sessionId],
  )

  const effectiveRefreshKey = refreshKey ? `${refreshKey}:${recoveryGeneration}` : ''

  useEffect(() => {
    if (!enabled || !sessionId || !identityKey || !effectiveRefreshKey) {
      requestSeqRef.current += 1
      inFlightRef.current = undefined
      trailingRefreshRef.current = undefined
      return undefined
    }
    void Promise.resolve().then(() => refresh())
    const onFocus = (): void => {
      if (!document.hidden && remoteConnectedRef.current) void refresh({ force: true })
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [enabled, identityKey, sessionId, effectiveRefreshKey, refresh])

  const status =
    identityKey && statusState?.identityKey === identityKey ? statusState.status : undefined
  const error =
    identityKey && errorState?.identityKey === identityKey ? errorState.message : undefined
  const loading = Boolean(
    identityKey && loadingState?.identityKey === identityKey && loadingState.active,
  )
  const actionsVerified = Boolean(
    status &&
    remoteConnected &&
    verifiedState?.identityKey === identityKey &&
    verifiedState.recoveryGeneration === recoveryGeneration,
  )
  const modalMode =
    identityKey && modalModeState?.identityKey === identityKey ? modalModeState.mode : null

  return {
    status,
    loading,
    error,
    actionsVerified,
    modalMode,
    refresh,
    openModal: useCallback(
      (mode: WorktreeDeliveryModalMode) => {
        if (!enabled || !identityKey) return
        setModalModeState({ identityKey, mode })
        void refresh({ force: true })
      },
      [enabled, identityKey, refresh],
    ),
    closeModal: useCallback(() => {
      setModalModeState(undefined)
    }, []),
    acceptStatus: useCallback(
      (next: WorktreeDeliveryStatus) => {
        if (!identityKey || identityKeyRef.current !== identityKey) return
        requestSeqRef.current += 1
        inFlightRef.current = undefined
        trailingRefreshRef.current = undefined
        setLoadingState({ identityKey, active: false })
        setErrorState(undefined)
        setStatusState({ identityKey, status: next })
        if (remoteConnectedRef.current) {
          setVerifiedState({
            identityKey,
            recoveryGeneration: recoveryGenerationRef.current,
          })
        } else {
          setVerifiedState(undefined)
        }
      },
      [identityKey],
    ),
  }
}

export interface WorktreeDeliveryModalProps {
  sessionId: string
  mode: WorktreeDeliveryModalMode
  status: WorktreeDeliveryStatus | undefined
  loading: boolean
  inspectError?: string | undefined
  actionsVerified?: boolean | undefined
  remoteConnected?: boolean | undefined
  suspended?: boolean | undefined
  onClose: () => void
  onRefresh: () => Promise<WorktreeDeliveryStatus | undefined>
  onCompleted: (nextStatus: WorktreeDeliveryStatus) => void
  onOpenTerminal?: (() => void) | undefined
  onRemoteConnectionBlocked?: (() => void) | undefined
}

export function WorktreeDeliveryModal({
  sessionId,
  mode,
  status,
  loading,
  inspectError,
  actionsVerified = true,
  remoteConnected = true,
  suspended = false,
  onClose,
  onRefresh,
  onCompleted,
  onOpenTerminal,
  onRemoteConnectionBlocked,
}: WorktreeDeliveryModalProps): React.JSX.Element {
  const { t, tKey, locale } = useI18n()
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
  const verificationBlocked = !remoteConnected || (Boolean(status) && !actionsVerified)
  const actionDisabled = busy || loading || Boolean(inspectError) || verificationBlocked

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
        const remoteConnErr = isRemoteConnectionFailure(result.error)
        if (remoteConnErr) onRemoteConnectionBlocked?.()
        setError(formatLocalizedError(result.error, tKey, t('delivery.modal.commit_error')))
        if (!remoteConnErr || result.error.code === 'UNCERTAIN') void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch (caught) {
      if (isRemoteConnectionFailure(caught)) onRemoteConnectionBlocked?.()
      setError(formatLocalizedError(caught, tKey, t('delivery.modal.commit_error')))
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
        const remoteConnErr = isRemoteConnectionFailure(result.error)
        if (remoteConnErr) onRemoteConnectionBlocked?.()
        setError(formatLocalizedError(result.error, tKey, t('delivery.modal.merge_error')))
        if (!remoteConnErr || result.error.code === 'UNCERTAIN') void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch (caught) {
      if (isRemoteConnectionFailure(caught)) onRemoteConnectionBlocked?.()
      setError(formatLocalizedError(caught, tKey, t('delivery.modal.merge_error')))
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
        const remoteConnErr = isRemoteConnectionFailure(result.error)
        if (remoteConnErr) onRemoteConnectionBlocked?.()
        setError(formatLocalizedError(result.error, tKey, t('delivery.modal.undo_error')))
        if (!remoteConnErr || result.error.code === 'UNCERTAIN') void onRefresh()
        return
      }
      onCompleted(result.value.status)
      onClose()
    } catch (caught) {
      if (isRemoteConnectionFailure(caught)) onRemoteConnectionBlocked?.()
      setError(formatLocalizedError(caught, tKey, t('delivery.modal.undo_error')))
    } finally {
      setSubmitting(false)
    }
  }

  const baseBranchLabel = status?.baseRef ?? t('delivery.modal.base_branch_fallback')
  const title =
    mode === 'commit'
      ? t('delivery.modal.commit_title')
      : mode === 'merge'
        ? t('delivery.modal.merge_title', { baseRef: baseBranchLabel })
        : t('delivery.modal.undo_title', { baseRef: baseBranchLabel })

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
              {t('delivery.modal.commit_desc_prefix')}
              <span className="font-mono text-primary">{status.branchName}</span>
              {t('delivery.modal.commit_desc_suffix')}
            </p>
          ) : status && mode === 'merge' ? (
            <p className="mt-1 text-caption text-secondary">
              {status.canSquashMerge ? (
                <>
                  {t('delivery.modal.merge_desc_prefix')}
                  <span className="font-mono text-primary">{status.branchName}</span>
                  {t('delivery.modal.merge_desc_commits', { count: status.aheadCommitCount })}
                  <span className="font-mono text-primary">{status.baseRef}</span>
                  {t('delivery.modal.merge_desc_suffix')}
                </>
              ) : status.mergeBlockCode === 'conflicts' ? (
                t('delivery.modal.merge_conflicts_subtitle')
              ) : (
                t('delivery.modal.merge_blocked_subtitle')
              )}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          aria-label={t('common.close')}
          disabled={busy}
          onClick={onClose}
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>

      <ScrollArea
        axis="y"
        inset="compact"
        className="mt-4 max-h-[60vh] text-caption"
        viewportClassName="space-y-3"
      >
        {verificationBlocked ? (
          <output
            data-testid="delivery-modal-remote-hold"
            className="flex items-center gap-2 rounded-xl border border-border-strong bg-surface-muted px-3 py-2 text-caption text-secondary"
          >
            <LoaderCircle
              aria-hidden="true"
              className="size-3.5 shrink-0 animate-spin text-focus"
            />
            <span>
              {!remoteConnected
                ? t('delivery.modal.remote_reconnecting')
                : t('delivery.modal.reverify_required')}
            </span>
          </output>
        ) : null}
        {loading && !status ? (
          <output className="flex items-center gap-2 py-2 text-secondary">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            {t('delivery.modal.checking')}
          </output>
        ) : !status ? (
          <div
            role="alert"
            className="space-y-2 rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
          >
            <p>{inspectError ?? t('delivery.modal.inspect_failed')}</p>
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
              {t('delivery.modal.recheck')}
            </button>
          </div>
        ) : mode === 'commit' ? (
          <>
            <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-muted px-3 py-2">
              <span className="text-secondary">{t('delivery.modal.uncommitted_changes')}</span>
              <span className="font-mono font-medium text-primary">
                {formatDirtyBreakdown(status, t)}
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
                      {t('delivery.modal.open_terminal')}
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
                    {t('delivery.modal.recheck')}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <label htmlFor={messageInputId} className="mb-1.5 block font-medium text-primary">
                  {t('delivery.modal.commit_message_label')}
                </label>
                <textarea
                  id={messageInputId}
                  rows={3}
                  disabled={busy}
                  value={message}
                  placeholder={t('delivery.modal.commit_message_placeholder')}
                  onChange={(event) => {
                    setMessageTouched(true)
                    setMessage(event.target.value)
                  }}
                  className="w-full resize-y rounded-control border border-border bg-surface px-2.5 py-2 text-body leading-relaxed text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55"
                />
                <p className="mt-1.5 text-[11.5px] text-tertiary">
                  {t('delivery.modal.commit_hint')}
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
                    {(() => {
                      const [preflightPrefix, preflightSuffix = ''] = t(
                        'delivery.modal.preflight_passed',
                        { baseRef: '\uE000' },
                      ).split('\uE000')
                      return (
                        <>
                          {preflightPrefix}
                          <span className="font-mono">{status.baseRef}</span>
                          {preflightSuffix}
                        </>
                      )
                    })()}
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed opacity-90">
                  {status.behindCommitCount > 0
                    ? t('delivery.modal.main_clean_behind', {
                        baseRef: status.baseRef,
                        count: status.behindCommitCount,
                      })
                    : t('delivery.modal.main_clean', { baseRef: status.baseRef })}
                </p>
              </div>
              <div>
                <label htmlFor={messageInputId} className="mb-1.5 block font-medium text-primary">
                  {t('delivery.modal.squash_message_label')}
                </label>
                <textarea
                  id={messageInputId}
                  rows={3}
                  disabled={busy}
                  value={message}
                  placeholder={t('delivery.modal.squash_message_placeholder')}
                  onChange={(event) => {
                    setMessageTouched(true)
                    setMessage(event.target.value)
                  }}
                  className="w-full resize-y rounded-control border border-border bg-surface px-2.5 py-2 text-body leading-relaxed text-primary placeholder:text-tertiary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55"
                />
                <p className="mt-1.5 text-[11.5px] text-tertiary">
                  {t('delivery.modal.squash_hint_prefix')}
                  <span className="font-mono">{status.baseRef}</span>
                  {t('delivery.modal.squash_hint_mid')}
                  <span className="font-mono">{status.baseRef}</span>
                  {t('delivery.modal.squash_hint_suffix')}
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
                    ? t('delivery.modal.conflicts_count', { count: status.conflictPaths.length })
                    : t('delivery.modal.conflicts_generic')}
                </span>
              </div>
              {status.conflictPaths.length > 0 ? (
                <ScrollArea
                  as="ul"
                  axis="y"
                  inset="compact"
                  className="max-h-32 rounded-lg bg-black/10 p-2 font-mono text-[11.5px]"
                  viewportClassName="space-y-1"
                >
                  {status.conflictPaths.map((path) => (
                    <li key={path} className="truncate" title={path}>
                      {path}
                    </li>
                  ))}
                </ScrollArea>
              ) : null}
              <p className="leading-relaxed opacity-90">
                {t('delivery.modal.rebase_hint_prefix')}
                <span className="font-mono">{status.branchName}</span>
                {t('delivery.modal.rebase_hint_mid')}
                <span className="font-mono">{status.baseRef}</span>
                {t('delivery.modal.rebase_hint_suffix')}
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
                    {t('delivery.modal.open_worktree_terminal')}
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
                  {t('delivery.modal.recheck')}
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
                <span>
                  {(() => {
                    if (locale === 'en' && status.mergeBlockReason) {
                      return status.mergeBlockReason
                    }
                    const code = status.mergeBlockCode
                    if (code) {
                      const localized = tKey(`delivery.modal.merge_block.${code}`, {
                        baseRef: baseBranchLabel,
                      })
                      if (localized) return localized
                    }
                    return status.mergeBlockReason ?? t('delivery.modal.merge_blocked_fallback')
                  })()}
                </span>
              </div>
              {locale !== 'en' && status.mergeBlockReason ? (
                <p className="font-mono text-[11.5px] leading-relaxed opacity-80">
                  {status.mergeBlockReason}
                </p>
              ) : null}
              <p className="leading-relaxed opacity-90">{t('delivery.modal.merge_blocked_hint')}</p>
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
                    {t('delivery.modal.open_terminal')}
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
                  {t('delivery.modal.recheck')}
                </button>
              </div>
            </div>
          )
        ) : (
          <div className="space-y-2">
            {status.canUndoMerge && status.preMergeBaseOid && status.mergedCommitOid ? (
              <>
                <p className="leading-relaxed text-secondary">
                  {t('delivery.modal.undo_desc_prefix')}
                  <span className="font-mono text-primary">{status.baseRef}</span>
                  {t('delivery.modal.undo_desc_from')}
                  <span className="font-mono text-primary">
                    {status.mergedCommitOid.slice(0, 7)}
                  </span>
                  {t('delivery.modal.undo_desc_back_to')}
                  <span className="font-mono text-primary">
                    {status.preMergeBaseOid.slice(0, 7)}
                  </span>
                  {t('delivery.modal.undo_desc_suffix')}
                </p>
                <p className="leading-relaxed text-tertiary">
                  {t('delivery.modal.undo_untouched_prefix')}
                  <span className="font-mono">{status.branchName}</span>
                  {t('delivery.modal.undo_untouched_suffix')}
                </p>
              </>
            ) : (
              <div
                role="alert"
                className="space-y-2 rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
              >
                <p className="leading-relaxed">
                  {status.undoBlockReason ?? t('delivery.modal.undo_blocked_fallback')}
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
                  {t('delivery.modal.recheck')}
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
      </ScrollArea>

      <div className="mt-5 flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className={secondaryButtonClass} disabled={busy} onClick={onClose}>
          {mode === 'merge' && status && !status.canSquashMerge
            ? t('common.close')
            : t('common.cancel')}
        </button>
        {mode === 'commit' ? (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canCommit || !message.trim() || actionDisabled}
            onClick={() => void handleCommit()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting ? t('delivery.modal.committing') : t('delivery.modal.commit_cta')}
          </button>
        ) : mode === 'merge' ? (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canSquashMerge || !message.trim() || actionDisabled}
            onClick={() => void handleSquashMerge()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting
              ? t('delivery.modal.merging')
              : t('delivery.modal.merge_cta', {
                  baseRef: status?.baseRef ?? t('delivery.modal.base_short_fallback'),
                })}
          </button>
        ) : (
          <button
            type="button"
            className="primary-action-button"
            disabled={!status?.canUndoMerge || actionDisabled}
            onClick={() => void handleUndoMerge()}
          >
            {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {submitting ? t('changes.undoing') : t('delivery.bar.undo_merge')}
          </button>
        )}
      </div>
    </dialog>
  )
}
