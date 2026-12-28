import { History, LoaderCircle, TriangleAlert, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime, LocaleFormatters } from '@pact/i18n'

import {
  agentDisplayName,
  type NativeInputRespond,
  type NativePermissionDecision,
  type NativePermissionRequest,
  type PendingNativeInteraction,
  type RuntimeAgentId,
  type SessionCatalogChange,
  type SessionCheckpointRestorePreview,
  type SessionCheckpointRestoreResult,
  type SessionForkOperation,
} from '@pact/contracts'

import type { NativeInputDraft } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { NativeInputCard } from './NativeInputCard'
import { NativePermissionCard } from './NativePermissionCard'
import { NativeForkStates, type SessionForkOpening } from './SessionFork'

const secondaryButtonClass =
  'pact-pressable inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-control px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'

const ACTION_BADGE = {
  modify: {
    code: 'M',
    labelKey: 'conversation.checkpoint.action.modify' as const,
    className: 'bg-status-info-muted text-status-info-foreground',
  },
  restore: {
    code: 'R',
    labelKey: 'conversation.checkpoint.action.restore' as const,
    className: 'bg-diff-added text-diff-added-foreground',
  },
  delete: {
    code: 'D',
    labelKey: 'conversation.checkpoint.action.delete' as const,
    className: 'bg-diff-removed text-diff-removed-foreground',
  },
} as const

function formatShortTime(iso: string, formatters: LocaleFormatters): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return formatters.formatTime(date, { hour: '2-digit', minute: '2-digit' })
}

function isForkWorking(operation: SessionForkOperation | undefined): boolean {
  return Boolean(
    operation &&
    operation.sides.some((side) => ['prepared', 'forking', 'initializing'].includes(side.state)),
  )
}

function impactSummaryText(preview: SessionCheckpointRestorePreview, t: I18nRuntime['t']): string {
  const parts: string[] = []
  if (preview.modifiedCount > 0)
    parts.push(t('conversation.checkpoint.impact.modified', { count: preview.modifiedCount }))
  if (preview.restoredCount > 0)
    parts.push(t('conversation.checkpoint.impact.restored', { count: preview.restoredCount }))
  if (preview.deletedCount > 0)
    parts.push(t('conversation.checkpoint.impact.deleted', { count: preview.deletedCount }))
  return parts.join(' · ')
}

export interface CheckpointRestoreRequest {
  sessionId: string
  checkpointId: string
  fromForkedDivider?: boolean | undefined
}

export function CheckpointRestoreModal({
  request,
  suspended = false,
  onClose,
  onRestored,
  onSwitchTarget,
  onForkStarted,
  onForkCreated,
}: {
  request: CheckpointRestoreRequest
  suspended?: boolean | undefined
  onClose: () => void
  onRestored: (result: SessionCheckpointRestoreResult) => void
  onSwitchTarget: (next: CheckpointRestoreRequest) => void
  onForkStarted?: (() => SessionForkOpening) | undefined
  onForkCreated?:
    | ((change: SessionCatalogChange, enter: boolean, opening?: SessionForkOpening) => void)
    | undefined
}): React.JSX.Element {
  const { t, formatters } = useI18n()
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const { sessionId, checkpointId, fromForkedDivider = false } = request
  const forkCheckboxId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const aliveRef = useRef(true)
  const operationIdRef = useRef<string>(crypto.randomUUID())
  const retryOperationIdRef = useRef<string | undefined>(undefined)
  const forkOpeningRef = useRef<SessionForkOpening | undefined>(undefined)
  const operationRef = useRef<SessionForkOperation | undefined>(undefined)
  const forkChangeRef = useRef<SessionCatalogChange | undefined>(undefined)
  const forkFinishedRef = useRef(false)

  const [loading, setLoading] = useState(true)
  const [preview, setPreview] = useState<SessionCheckpointRestorePreview>()
  const [loadError, setLoadError] = useState<string>()
  const [alsoFork, setAlsoFork] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string>()
  const [forkOperation, setForkOperation] = useState<SessionForkOperation>()
  const [interactions, setInteractions] = useState<PendingNativeInteraction[]>([])
  const [drafts, setDrafts] = useState<Record<string, NativeInputDraft>>({})
  const [partialFailure, setPartialFailure] = useState<{
    restoreResult: SessionCheckpointRestoreResult
    message: string
    targetMessageId: string
    fullAccessAgents: RuntimeAgentId[]
  }>()
  const [retryingFork, setRetryingFork] = useState(false)

  const blockedClose = submitting || retryingFork || isForkWorking(forkOperation)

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

  useEffect(() => {
    aliveRef.current = true
    let active = true
    const loadPreview = async (): Promise<void> => {
      if (typeof window.pact?.previewSessionCheckpointRestore !== 'function') {
        setLoadError(tRef.current('conversation.checkpoint.unavailable'))
        setLoading(false)
        return
      }
      try {
        const result = await window.pact.previewSessionCheckpointRestore({
          sessionId,
          checkpointId,
        })
        if (!aliveRef.current || !active) return
        if (result.ok) {
          setPreview(result.value)
        } else {
          setLoadError(result.error.message)
        }
        setLoading(false)
      } catch {
        if (!aliveRef.current || !active) return
        setLoadError(tRef.current('conversation.checkpoint.inspect_failed'))
        setLoading(false)
      }
    }
    void loadPreview()
    return () => {
      active = false
      aliveRef.current = false
    }
  }, [sessionId, checkpointId])

  const acceptForkOperation = useCallback(
    (next: SessionForkOperation): void => {
      if (!aliveRef.current) return
      const effective =
        operationRef.current && next.revision < operationRef.current.revision
          ? operationRef.current
          : next
      if (effective !== operationRef.current) {
        operationRef.current = effective
        setForkOperation(effective)
      }
      if (isForkWorking(effective) || forkFinishedRef.current || !forkChangeRef.current) return
      forkFinishedRef.current = true
      if (effective.ready && onForkCreated) {
        onForkCreated(forkChangeRef.current, true, forkOpeningRef.current)
      }
      onClose()
    },
    [onClose, onForkCreated],
  )

  // Subscribe unconditionally on mount so fast native forks can never emit ready before subscription.
  useEffect(() => {
    if (typeof window.pact?.onConversationChanged !== 'function') return undefined
    return window.pact.onConversationChanged((patch) => {
      if (!aliveRef.current) return
      const matchesOperation = patch.forkOperation?.id === operationIdRef.current
      const matchesSession =
        Boolean(operationRef.current) && patch.sessionId === operationRef.current?.sessionId
      if (!matchesOperation && !matchesSession) return
      if (patch.forkOperation && matchesOperation) {
        acceptForkOperation(patch.forkOperation)
      }
      if (patch.pendingNativeInteractions) {
        setInteractions(patch.pendingNativeInteractions)
        const ids = new Set(patch.pendingNativeInteractions.map((item) => item.request.id))
        setDrafts((current) =>
          Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))),
        )
      }
    })
  }, [acceptForkOperation])

  const readLatestForkOperation = async (forkSessionId: string): Promise<void> => {
    const latest = await window.pact.forkSession({
      action: 'read',
      sessionId: forkSessionId,
    })
    if (
      aliveRef.current &&
      latest.ok &&
      latest.value.kind === 'state' &&
      latest.value.operation &&
      latest.value.operation.id === operationIdRef.current
    ) {
      acceptForkOperation(latest.value.operation)
    }
  }

  const handleConfirm = async (): Promise<void> => {
    if (!preview || submitting) return
    setSubmitting(true)
    setSubmitError(undefined)
    try {
      const eligibility = preview.forkEligibility
      const wantsFork =
        alsoFork &&
        Boolean(onForkCreated) &&
        preview.checkpoint.kind === 'turn_settled' &&
        Boolean(eligibility?.eligible) &&
        Boolean(eligibility?.targetMessageId) &&
        Boolean(eligibility?.sourceRevision) &&
        eligibility?.messageRevision !== undefined &&
        eligibility?.settingsRevision !== undefined

      if (wantsFork && eligibility?.targetMessageId && eligibility.sourceRevision) {
        if (typeof window.pact?.restoreAndForkSessionCheckpoint !== 'function') {
          setSubmitError(t('conversation.checkpoint.restore_fork_unavailable'))
          return
        }
        forkOpeningRef.current = onForkStarted?.()
        const result = await window.pact.restoreAndForkSessionCheckpoint({
          operationId: operationIdRef.current,
          sessionId,
          checkpointId,
          expectedLiveTreeOid: preview.liveTreeOid,
          messageId: eligibility.targetMessageId,
          messageRevision: eligibility.messageRevision!,
          settingsRevision: eligibility.settingsRevision!,
          sourceRevision: eligibility.sourceRevision,
          confirmedFullAccessAgents: eligibility.fullAccessAgents ?? [],
        })
        if (!aliveRef.current) return
        if (!result.ok) {
          setSubmitError(result.error.message)
          return
        }
        onRestored(result.value.restoreResult)
        if (result.value.fork.status === 'created') {
          forkChangeRef.current = result.value.fork.change
          onForkCreated?.(result.value.fork.change, false, forkOpeningRef.current)
          acceptForkOperation(result.value.fork.operation)
          await readLatestForkOperation(result.value.fork.operation.sessionId)
          return
        }
        retryOperationIdRef.current = crypto.randomUUID()
        setPartialFailure({
          restoreResult: result.value.restoreResult,
          message: result.value.fork.error.message,
          targetMessageId: eligibility.targetMessageId,
          fullAccessAgents: eligibility.fullAccessAgents ?? [],
        })
        return
      }

      if (typeof window.pact?.restoreSessionCheckpoint !== 'function') {
        setSubmitError(t('conversation.checkpoint.unavailable'))
        return
      }
      const result = await window.pact.restoreSessionCheckpoint({
        sessionId,
        checkpointId,
        expectedLiveTreeOid: preview.liveTreeOid,
      })
      if (!aliveRef.current) return
      if (!result.ok) {
        setSubmitError(result.error.message)
        return
      }
      onRestored(result.value)
      onClose()
    } catch {
      if (aliveRef.current) {
        setSubmitError(t('conversation.checkpoint.restore_failed'))
      }
    } finally {
      if (aliveRef.current) setSubmitting(false)
    }
  }

  const handleRetryFork = async (): Promise<void> => {
    if (!partialFailure || retryingFork || !onForkCreated) return
    setRetryingFork(true)
    setSubmitError(undefined)
    try {
      const prepared = await window.pact.forkSession({
        action: 'prepare',
        sourceSessionId: sessionId,
        messageId: partialFailure.targetMessageId,
      })
      if (!aliveRef.current) return
      if (!prepared.ok || prepared.value.kind !== 'prepared') {
        setSubmitError(
          prepared.ok ? t('conversation.checkpoint.prepare_fork_failed') : prepared.error.message,
        )
        return
      }
      const retryOperationId = retryOperationIdRef.current ?? crypto.randomUUID()
      retryOperationIdRef.current = retryOperationId
      operationIdRef.current = retryOperationId
      forkOpeningRef.current = onForkStarted?.()
      const created = await window.pact.forkSession({
        action: 'create',
        operationId: retryOperationId,
        sourceSessionId: sessionId,
        messageId: partialFailure.targetMessageId,
        messageRevision: prepared.value.prepared.messageRevision,
        settingsRevision: prepared.value.prepared.settingsRevision,
        sourceRevision: prepared.value.prepared.sourceRevision,
        confirmedFullAccessAgents: partialFailure.fullAccessAgents,
        workspaceMode: 'main',
      })
      if (!aliveRef.current) return
      if (!created.ok || created.value.kind !== 'created') {
        // Only rotate retry operationId when the failure is a confirmed non-uncertain rejection.
        if (
          !created.ok &&
          created.error.code !== 'TIMEOUT' &&
          created.error.code !== 'UNCERTAIN' &&
          created.error.code !== 'RUNTIME_UNAVAILABLE'
        ) {
          retryOperationIdRef.current = crypto.randomUUID()
        }
        setSubmitError(
          created.ok ? t('conversation.checkpoint.create_fork_failed') : created.error.message,
        )
        return
      }
      retryOperationIdRef.current = undefined
      setPartialFailure(undefined)
      forkChangeRef.current = created.value.change
      onForkCreated(created.value.change, false, forkOpeningRef.current)
      acceptForkOperation(created.value.operation)
      await readLatestForkOperation(created.value.operation.sessionId)
    } catch {
      if (aliveRef.current) {
        setSubmitError(t('conversation.checkpoint.create_fork_retry'))
      }
    } finally {
      if (aliveRef.current) setRetryingFork(false)
    }
  }

  const respondPermission = async (
    actorOperationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ): Promise<boolean> => {
    const result = await window.pact.respondNativePermission({
      operationId: actorOperationId,
      permissionId,
      decision,
    })
    if (!result.ok && aliveRef.current) setSubmitError(result.error.message)
    return result.ok
  }

  const respondInput = async (input: NativeInputRespond): Promise<boolean> => {
    const result = await window.pact.respondNativeInput(input)
    if (!result.ok && aliveRef.current) setSubmitError(result.error.message)
    return result.ok
  }

  const updateDraft = useCallback(
    (
      interactionRequest: NativePermissionRequest,
      draft: Pick<NativeInputDraft, 'values' | 'page'>,
      initializeOnly?: boolean,
    ): void => {
      setDrafts((current) => {
        if (initializeOnly && current[interactionRequest.id]) return current
        const actor = interactions.find((item) => item.request.id === interactionRequest.id)
        if (!actor || new TextEncoder().encode(JSON.stringify(draft.values)).byteLength > 32 * 1024)
          return current
        return {
          ...current,
          [interactionRequest.id]: {
            ...draft,
            operationId: interactionRequest.operationId!,
            agentId: actor.agentId,
            bindingGeneration: actor.bindingGeneration,
            executorId: actor.executorId,
            expiresAt: Date.now() + 10 * 60_000,
          },
        }
      })
    },
    [interactions],
  )

  const checkpointKind = preview?.checkpoint.kind
  const modalTitle =
    checkpointKind === 'task_baseline'
      ? t('conversation.checkpoint.title.revert_all')
      : checkpointKind === 'protective_restore'
        ? t('conversation.checkpoint.title.undo_restore')
        : t('conversation.checkpoint.title.restore')

  const showForkSection =
    Boolean(onForkCreated) &&
    checkpointKind === 'turn_settled' &&
    preview?.forkEligibility !== undefined
  const forkEligible = Boolean(preview?.forkEligibility?.eligible)
  const fullAccessAgents = preview?.forkEligibility?.fullAccessAgents ?? []
  const hasBlockers = Boolean(preview && preview.blockers.length > 0)
  const canConfirm = Boolean(
    preview &&
    !hasBlockers &&
    (!preview.alreadyMatches || (alsoFork && forkEligible)) &&
    !submitting,
  )

  const confirmLabel = submitting
    ? alsoFork
      ? t('conversation.checkpoint.cta.restoring_forking')
      : t('conversation.composer.restoring')
    : alsoFork && forkEligible
      ? t('conversation.checkpoint.cta.restore_fork')
      : checkpointKind === 'task_baseline'
        ? t('conversation.checkpoint.cta.revert_all')
        : checkpointKind === 'protective_restore'
          ? t('conversation.system.undo_restore')
          : t('conversation.checkpoint.cta.restore_files')

  const inheritedAgentsText =
    alsoFork && forkEligible && fullAccessAgents.length > 0
      ? formatters.formatList(
          fullAccessAgents.map((agentId) => agentDisplayName(agentId)),
          { style: 'long', type: 'conjunction' },
        )
      : ''
  const inheritFullAccessParts = inheritedAgentsText
    ? t('conversation.checkpoint.inherits_full_access', { agents: '\uE000' }).split('\uE000')
    : []
  const targetAnchorTime = preview?.targetAnchor
    ? formatShortTime(preview.targetAnchor.createdAt, formatters)
    : ''
  const checkpointTime = preview ? formatShortTime(preview.checkpoint.createdAt, formatters) : ''

  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby="pact-restore-heading"
      className="m-auto max-h-[calc(100vh-3rem)] w-[min(30rem,calc(100vw-2rem))] rounded-card border border-border bg-surface-raised p-5 text-primary shadow-modal backdrop:bg-black/35"
      onCancel={(event) => {
        event.preventDefault()
        if (!blockedClose) onClose()
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <History
            className="size-4 shrink-0 text-secondary"
            aria-hidden="true"
            strokeWidth={1.75}
          />
          <h2 id="pact-restore-heading" className="text-body font-medium text-primary">
            {modalTitle}
          </h2>
        </div>
        <button
          type="button"
          aria-label={t('common.close')}
          disabled={blockedClose}
          onClick={onClose}
          className="pact-pressable grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </div>

      <ScrollArea
        axis="y"
        inset="compact"
        className="mt-3 max-h-[62vh] text-caption"
        viewportClassName="space-y-3.5"
      >
        {loading ? (
          <output className="flex items-center gap-2 py-2 text-secondary">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            {t('conversation.checkpoint.checking_files')}
          </output>
        ) : loadError ? (
          <p
            role="alert"
            className="rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
          >
            {loadError}
          </p>
        ) : forkOperation ? (
          <div className="space-y-3">
            <p className="leading-relaxed text-secondary">
              {t('conversation.checkpoint.finishing_fork')}
            </p>
            <NativeForkStates operation={forkOperation} />
            {interactions.map(({ agentId, request: interactionRequest }) =>
              interactionRequest.kind && interactionRequest.kind !== 'approval' ? (
                <NativeInputCard
                  key={interactionRequest.id}
                  agentId={agentId}
                  request={interactionRequest}
                  onRespond={respondInput}
                  draft={drafts[interactionRequest.id]}
                  onDraftChange={updateDraft}
                />
              ) : (
                <NativePermissionCard
                  key={interactionRequest.id}
                  agentId={agentId}
                  request={interactionRequest}
                  operationId={interactionRequest.operationId!}
                  onRespond={respondPermission}
                />
              ),
            )}
            {submitError ? (
              <p role="alert" className="break-words text-danger">
                {submitError}
              </p>
            ) : null}
          </div>
        ) : partialFailure ? (
          <div className="space-y-3">
            <div
              role="alert"
              className="space-y-1.5 rounded-xl bg-status-warning-muted p-3 text-status-warning-foreground"
            >
              <p className="flex items-center gap-1.5 font-medium">
                <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
                {t('conversation.checkpoint.partial_title')}
              </p>
              <p className="leading-relaxed opacity-90">
                {t('conversation.checkpoint.partial_desc')}
              </p>
              <p className="rounded-md bg-black/10 px-2 py-1 font-mono text-[11px] break-words">
                {partialFailure.message}
              </p>
            </div>
            {submitError ? (
              <p role="alert" className="break-words text-danger">
                {submitError}
              </p>
            ) : null}
          </div>
        ) : preview ? (
          <>
            {/* Real Message Anchor Box (ZERO synthetic Turn 1 / Turn 2 numbering) */}
            {preview.targetAnchor ? (
              <div className="space-y-1 rounded-xl border border-border bg-surface-muted/70 px-3 py-2.5">
                <div className="font-medium text-primary">
                  {agentDisplayName(preview.targetAnchor.agentId)}
                  {targetAnchorTime ? ` · ${targetAnchorTime}` : ''}
                </div>
                {preview.targetAnchor.preview ? (
                  <blockquote className="line-clamp-2 leading-relaxed text-secondary">
                    “{preview.targetAnchor.preview}”
                  </blockquote>
                ) : null}
              </div>
            ) : checkpointKind === 'task_baseline' ? (
              <div className="space-y-1 rounded-xl border border-border bg-surface-muted/70 px-3 py-2.5">
                <div className="font-medium text-primary">
                  {t('conversation.checkpoint.before_session')}
                  {checkpointTime ? ` · ${checkpointTime}` : ''}
                </div>
                <p className="leading-relaxed text-secondary">
                  {t('conversation.checkpoint.before_session_desc')}
                </p>
              </div>
            ) : checkpointKind === 'protective_restore' ? (
              <div className="space-y-1 rounded-xl border border-border bg-surface-muted/70 px-3 py-2.5">
                <div className="font-medium text-primary">
                  {checkpointTime
                    ? t('conversation.checkpoint.safety_snapshot_time', { time: checkpointTime })
                    : t('conversation.checkpoint.safety_snapshot')}
                </div>
                <p className="leading-relaxed text-secondary">
                  {fromForkedDivider
                    ? t('conversation.checkpoint.safety_desc_forked')
                    : t('conversation.checkpoint.safety_desc')}
                </p>
              </div>
            ) : null}

            {/* Blockers */}
            {preview.blockers.length > 0 ? (
              <div
                role="alert"
                className="space-y-1 rounded-xl bg-status-warning-muted px-3 py-2.5 text-status-warning-foreground"
              >
                {preview.blockers.map((blocker) => (
                  <p key={blocker} className="leading-relaxed">
                    {blocker}
                  </p>
                ))}
              </div>
            ) : null}

            {/* File Impact Summary */}
            <div>
              {preview.alreadyMatches ? (
                <p className="rounded-xl border border-border bg-surface-muted/50 px-3 py-2.5 text-secondary">
                  {t('conversation.checkpoint.already_matches')}
                </p>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-primary">
                      {t('conversation.checkpoint.files_to_update')}
                    </span>
                    <span className="tabular-nums text-secondary">
                      {impactSummaryText(preview, t)}
                    </span>
                  </div>
                  <ScrollArea
                    as="ul"
                    axis="y"
                    inset="compact"
                    className="mt-2 max-h-36 rounded-xl border border-border bg-surface"
                    viewportClassName="divide-y divide-border"
                  >
                    {preview.files.map((file) => {
                      const badge = ACTION_BADGE[file.action]
                      const badgeLabel = t(badge.labelKey)
                      return (
                        <li
                          key={`${file.action}:${file.path}`}
                          className="flex items-center gap-2 px-2.5 py-1.5"
                        >
                          <span
                            className={`inline-grid size-4 shrink-0 place-items-center rounded font-mono text-[10px] font-semibold ${badge.className}`}
                            aria-label={badgeLabel}
                          >
                            {badge.code}
                          </span>
                          <span
                            className="min-w-0 flex-1 truncate font-mono text-primary"
                            title={file.path}
                          >
                            {file.path}
                          </span>
                          <span className="shrink-0 text-[11px] text-tertiary">{badgeLabel}</span>
                        </li>
                      )
                    })}
                  </ScrollArea>
                  {preview.truncated ? (
                    <p className="mt-1.5 text-[11px] text-tertiary">
                      {t('conversation.checkpoint.showing_first', {
                        shown: preview.files.length,
                        total: preview.fileCount,
                      })}
                    </p>
                  ) : null}
                </>
              )}
              <p className="mt-2 leading-relaxed text-secondary">
                {t('conversation.checkpoint.safety_auto_note')}
              </p>
            </div>

            {/* Optional Layer 2 Fork Checkbox (turn_settled only) */}
            {showForkSection ? (
              <div className="border-t border-border pt-3">
                <div
                  className={`flex items-start gap-2.5 select-none ${
                    forkEligible ? '' : 'opacity-60'
                  }`}
                >
                  <input
                    id={forkCheckboxId}
                    type="checkbox"
                    className={`mt-0.5 size-4 rounded border-border accent-focus ${
                      forkEligible ? 'cursor-pointer' : 'cursor-default'
                    }`}
                    checked={alsoFork && forkEligible}
                    disabled={!forkEligible || submitting}
                    onChange={(event) => setAlsoFork(event.target.checked)}
                  />
                  <div className="min-w-0 flex-1">
                    <label
                      htmlFor={forkCheckboxId}
                      className={`block font-medium text-primary ${
                        forkEligible ? 'cursor-pointer' : 'cursor-default'
                      }`}
                    >
                      {t('conversation.checkpoint.also_fork')}
                    </label>
                    <p className="mt-0.5 leading-relaxed text-secondary">
                      {forkEligible
                        ? t('conversation.checkpoint.also_fork_desc')
                        : (preview.forkEligibility?.reason ??
                          t('conversation.checkpoint.fork_unavailable'))}
                    </p>
                  </div>
                </div>
                {inheritedAgentsText ? (
                  <div className="mt-2.5 flex items-center gap-2 rounded-lg bg-status-warning-muted px-3 py-2 text-status-warning-foreground">
                    <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {inheritFullAccessParts[0]}
                      <strong>{inheritedAgentsText}</strong>
                      {inheritFullAccessParts[1] ?? ''}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}

            {submitError ? (
              <p role="alert" className="break-words text-danger">
                {submitError}
              </p>
            ) : null}
          </>
        ) : null}
      </ScrollArea>

      {/* Footer */}
      {partialFailure ? (
        <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-border pt-4">
          {partialFailure.restoreResult.protectiveCheckpoint ? (
            <button
              type="button"
              disabled={retryingFork}
              className="pact-pressable inline-flex h-8 cursor-pointer items-center justify-center rounded-control border border-border bg-surface px-3 text-caption font-medium text-primary hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40"
              onClick={() =>
                onSwitchTarget({
                  sessionId,
                  checkpointId: partialFailure.restoreResult.protectiveCheckpoint!.id,
                })
              }
            >
              {t('conversation.system.undo_restore')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={retryingFork}
            className={secondaryButtonClass}
            onClick={onClose}
          >
            {t('conversation.checkpoint.stay_here')}
          </button>
          {onForkCreated ? (
            <button
              type="button"
              disabled={retryingFork}
              className="primary-action-button"
              onClick={() => void handleRetryFork()}
            >
              {retryingFork ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
              {retryingFork
                ? t('conversation.checkpoint.retrying')
                : t('conversation.checkpoint.retry_fork')}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 flex justify-end gap-2 border-t border-border pt-4">
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={blockedClose}
            onClick={onClose}
          >
            {forkOperation ? t('common.close') : t('common.cancel')}
          </button>
          {!forkOperation ? (
            <button
              type="button"
              className="primary-action-button"
              disabled={!canConfirm}
              onClick={() => void handleConfirm()}
            >
              {submitting ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
              {confirmLabel}
            </button>
          ) : null}
        </div>
      )}
    </dialog>
  )
}
