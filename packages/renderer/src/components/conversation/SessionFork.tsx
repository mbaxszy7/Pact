import { Check, LoaderCircle, Split, TriangleAlert } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  defaultLeadPermissionMode,
  type NativeInputRespond,
  type NativePermissionDecision,
  type NativePermissionRequest,
  type PendingNativeInteraction,
  type RuntimeAgentId,
  type SessionCatalogChange,
  type SessionForkInput,
  type SessionForkOperation,
  type SessionForkPrepared,
  type SessionForkWorkspaceMode,
  type WorktreeForkUnavailableReason,
} from '@pact/contracts'

import type { NativeInputDraft } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { NativeInputCard } from './NativeInputCard'
import { NativePermissionCard } from './NativePermissionCard'

const secondary =
  'inline-flex min-h-8 items-center justify-center gap-1.5 rounded-control px-3 text-caption text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-40'
const names: Record<RuntimeAgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
}
const working = (operation: SessionForkOperation | undefined): boolean =>
  !!operation &&
  operation.sides.some((side) => ['prepared', 'forking', 'initializing'].includes(side.state))

const ACTIVE_WORKTREE_SOFT_NOTICE_THRESHOLD = 3

const WORKTREE_UNAVAILABLE_REASON_KEYS = {
  no_code_changes: 'conversation.fork.workspace_reason_no_code_changes',
  snapshot_expired: 'conversation.fork.workspace_reason_snapshot_expired',
  snapshot_incomplete: 'conversation.fork.workspace_reason_snapshot_incomplete',
  non_git: 'conversation.fork.workspace_reason_non_git',
  source_in_worktree: 'conversation.fork.workspace_reason_source_in_worktree',
  base_commit_unavailable: 'conversation.fork.workspace_reason_base_commit_unavailable',
} as const satisfies Record<WorktreeForkUnavailableReason, Parameters<I18nRuntime['t']>[0]>

function worktreeUnavailableReasonCopy(
  reason: WorktreeForkUnavailableReason,
  t: I18nRuntime['t'],
): string {
  return t(WORKTREE_UNAVAILABLE_REASON_KEYS[reason])
}

export interface SessionForkOpening {
  selectionEpoch: number
  openingId: string
}

export function NativeForkStates({
  operation,
  onAction,
  busy,
}: {
  operation: SessionForkOperation
  busy?: string | undefined
  onAction?: (agentId: RuntimeAgentId, action: 'check' | 'initialize' | 'continue') => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="divide-y divide-border rounded-control border border-border">
      {operation.sides.map((side) => {
        const active = ['prepared', 'forking', 'initializing'].includes(side.state)
        return (
          <section key={side.agentId} className="p-3 text-caption">
            <div className="flex items-center gap-2 font-medium text-primary">
              {side.state === 'ready' ? (
                <Check className="size-4 text-secondary" aria-hidden="true" />
              ) : active ? (
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <TriangleAlert
                  className="size-4 text-status-warning-foreground"
                  aria-hidden="true"
                />
              )}
              {names[side.agentId]}
              <span className="ml-auto font-normal text-secondary">
                {side.state === 'ready'
                  ? t('conversation.fork.state.ready')
                  : active
                    ? t('conversation.fork.state.initializing')
                    : t('conversation.fork.state.needs_confirmation')}
              </span>
            </div>
            {side.reason ? <p className="mt-2 break-words text-secondary">{side.reason}</p> : null}
            {onAction && !active && side.state !== 'ready' ? (
              <div className="mt-2 flex flex-wrap gap-1">
                <button
                  type="button"
                  className={secondary}
                  disabled={!!busy}
                  onClick={() => onAction(side.agentId, 'check')}
                >
                  {busy === `${side.agentId}:check`
                    ? t('common.checking')
                    : t('conversation.queue.check_status')}
                </button>
                {side.canInitialize ? (
                  <button
                    type="button"
                    className={secondary}
                    disabled={!!busy}
                    onClick={() => onAction(side.agentId, 'initialize')}
                  >
                    {t('conversation.fork.complete_setup')}
                  </button>
                ) : side.canContinue ? (
                  <button
                    type="button"
                    className={secondary}
                    disabled={!!busy}
                    onClick={() => onAction(side.agentId, 'continue')}
                  >
                    {t('conversation.fork.finish_setup')}
                  </button>
                ) : null}
              </div>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}

/** Mounted confirmation owns one bounded request/result and eight real native interaction drafts. */
export function SessionForkDialog({
  sourceSessionId,
  messageId,
  onClose,
  onCreated,
  suspended = false,
}: {
  sourceSessionId: string
  messageId: string
  onClose: () => void
  onCreated: (change: SessionCatalogChange, enter: boolean) => void
  suspended?: boolean | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const radioIdPrefix = useId()
  const mainRadioId = `${radioIdPrefix}-main`
  const worktreeRadioId = `${radioIdPrefix}-worktree`
  const tRef = useRef(t)
  useLayoutEffect(() => {
    tRef.current = t
  }, [t])
  const modeNames = {
    native: t('conversation.fork.mode.native'),
    ask: t('conversation.fork.mode.ask'),
    auto: t('conversation.fork.mode.auto'),
    full: t('conversation.fork.mode.full'),
  }
  const dialog = useRef<HTMLDialogElement>(null)
  const pausedFocus = useRef<HTMLElement | undefined>(undefined)
  const alive = useRef(true)
  const operationRef = useRef<SessionForkOperation | undefined>(undefined)
  const changeRef = useRef<SessionCatalogChange | undefined>(undefined)
  const finished = useRef(false)
  const creationPending = useRef(false)
  const receiptRequest = useRef<Extract<SessionForkInput, { action: 'create' }> | undefined>(
    undefined,
  )
  const receiptRecovering = useRef(false)
  const operationId = useRef(crypto.randomUUID())
  const [prepared, setPrepared] = useState<SessionForkPrepared>()
  const [workspaceMode, setWorkspaceMode] = useState<SessionForkWorkspaceMode>('main')
  const [modelLabels, setModelLabels] = useState<Partial<Record<RuntimeAgentId, string>>>({})
  const [operation, setOperation] = useState<SessionForkOperation>()
  const [preparing, setPreparing] = useState(true)
  const [creating, setCreating] = useState(false)
  const [receiptKnown, setReceiptKnown] = useState(false)
  const [error, setError] = useState<string>()
  const [interactions, setInteractions] = useState<PendingNativeInteraction[]>([])
  const [drafts, setDrafts] = useState<Record<string, NativeInputDraft>>({})
  const blockedClose = creating || working(operation)
  useEffect(() => {
    const element = dialog.current
    if (suspended) {
      element?.close()
      return undefined
    }
    element?.showModal()
    const focus = pausedFocus.current
    if (focus?.isConnected && element?.contains(focus)) focus.focus({ preventScroll: true })
    return () => {
      if (
        document.activeElement instanceof HTMLElement &&
        element?.contains(document.activeElement)
      )
        pausedFocus.current = document.activeElement
      element?.close()
    }
  }, [suspended])
  const finishCreation = useCallback(
    (next: SessionForkOperation): void => {
      if (creationPending.current || working(next) || finished.current) return
      if (!changeRef.current) {
        const request = receiptRequest.current
        if (!request || receiptRecovering.current) return
        receiptRecovering.current = true
        setCreating(true)
        // The matching durable operation proves commit. Re-reading this exact
        // nonce returns its Catalog receipt before any native dispatch branch.
        void window.pact
          .forkSession(request)
          .then((result) => {
            if (
              !result.ok ||
              result.value.kind !== 'created' ||
              result.value.operation.id !== next.id ||
              result.value.operation.sessionId !== next.sessionId ||
              result.value.operation.sourceSessionId !== sourceSessionId ||
              result.value.operation.sourceMessageId !== messageId ||
              result.value.change.session.id !== next.sessionId
            ) {
              if (alive.current) setError(tRef.current('conversation.fork.sidebar_not_updated'))
              return undefined
            }
            onCreated(result.value.change, false)
            if (!alive.current) return undefined
            changeRef.current = result.value.change
            if (
              !operationRef.current ||
              result.value.operation.revision >= operationRef.current.revision
            )
              operationRef.current = result.value.operation
            setReceiptKnown(true)
            finished.current = true
            if ((operationRef.current ?? result.value.operation).ready)
              onCreated(result.value.change, true)
            onClose()
            return undefined
          })
          .catch(() => {
            if (alive.current) setError(tRef.current('conversation.fork.sidebar_not_updated'))
          })
          .finally(() => {
            receiptRecovering.current = false
            if (alive.current) setCreating(false)
          })
        return
      }
      finished.current = true
      if (next.ready && changeRef.current) onCreated(changeRef.current, true)
      onClose()
    },
    [onCreated, onClose, sourceSessionId, messageId],
  )
  const accept = useCallback(
    (next: SessionForkOperation): void => {
      if (
        !alive.current ||
        next.id !== operationId.current ||
        next.sourceSessionId !== sourceSessionId ||
        next.sourceMessageId !== messageId
      )
        return
      if (operationRef.current && next.revision < operationRef.current.revision) return
      operationRef.current = next
      setOperation(next)
      finishCreation(next)
    },
    [sourceSessionId, messageId, finishCreation],
  )
  useEffect(() => {
    alive.current = true
    let current = true
    void Promise.allSettled([
      window.pact.forkSession({ action: 'prepare', sourceSessionId, messageId }),
      window.pact.getSessionSettings(sourceSessionId),
    ])
      .then(([forkResult, settingsResult]) => {
        if (!alive.current || !current) return undefined
        if (forkResult.status === 'fulfilled') {
          const result = forkResult.value
          if (result.ok && result.value.kind === 'prepared') {
            const snapshot = result.value.prepared
            setPrepared(snapshot)
            if (
              settingsResult.status === 'fulfilled' &&
              settingsResult.value.ok &&
              settingsResult.value.value.session.id === sourceSessionId &&
              settingsResult.value.value.session.settingsRevision === snapshot.settingsRevision
            ) {
              const catalogs = settingsResult.value.value.modelCatalogs
              const labels: Partial<Record<RuntimeAgentId, string>> = {}
              const leadAgentId = snapshot.settings.lead.agentId
              const selected = snapshot.settings.lead.model
              const model = catalogs[leadAgentId]?.models.find((entry) => entry.id === selected)
              if (selected && model)
                labels[leadAgentId] =
                  model.displayName.toLowerCase() === selected.toLowerCase()
                    ? model.displayName
                    : `${model.displayName} — ${selected}`
              setModelLabels(labels)
            }
          } else {
            const noHistoryMatch = !result.ok
              ? /^(Claude|Codex|Antigravity) has no confirmed native history at this message\. The Lead Agent needs native history before a fork can be created\.$/u.exec(
                  result.error.message,
                )
              : null
            setError(
              result.ok
                ? tRef.current('conversation.fork.unexpected_prepare')
                : noHistoryMatch
                  ? tRef.current('conversation.fork.no_native_history', {
                      agent: noHistoryMatch[1]!,
                    })
                  : result.error.message,
            )
          }
        } else setError(tRef.current('conversation.fork.check_history_failed'))
        setPreparing(false)
        return undefined
      })
      .catch(() => {
        if (alive.current && current) {
          setError(tRef.current('conversation.fork.check_history_failed'))
          setPreparing(false)
        }
      })
    return () => {
      current = false
      alive.current = false
    }
  }, [sourceSessionId, messageId])
  useEffect(
    () =>
      window.pact.onConversationChanged((patch) => {
        if (patch.forkOperation?.id !== operationId.current) return
        accept(patch.forkOperation)
        if (patch.pendingNativeInteractions) {
          setInteractions(patch.pendingNativeInteractions)
          const ids = new Set(patch.pendingNativeInteractions.map((item) => item.request.id))
          setDrafts((current) =>
            Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))),
          )
        }
      }),
    [accept],
  )
  const worktreeFork = prepared?.worktreeFork
  const effectiveWorkspaceMode: SessionForkWorkspaceMode =
    workspaceMode === 'worktree' && worktreeFork?.available ? 'worktree' : 'main'

  const create = async (): Promise<void> => {
    if (!prepared || creating || (operation && changeRef.current)) return
    creationPending.current = true
    setCreating(true)
    setError(undefined)
    try {
      const leadAgentId = prepared.settings.lead.agentId
      const full = prepared.settings.lead.permissionMode === 'full' ? [leadAgentId] : []
      const request: Extract<SessionForkInput, { action: 'create' }> = {
        action: 'create',
        operationId: operationId.current,
        sourceSessionId,
        messageId,
        messageRevision: prepared.messageRevision,
        settingsRevision: prepared.settingsRevision,
        sourceRevision: prepared.sourceRevision,
        confirmedFullAccessAgents: full,
        workspaceMode: effectiveWorkspaceMode,
      }
      receiptRequest.current = request
      const result = await window.pact.forkSession(request)
      if (!alive.current) return
      if (!result.ok || result.value.kind !== 'created') {
        setError(result.ok ? t('conversation.fork.unexpected_create') : result.error.message)
        return
      }
      changeRef.current = result.value.change
      setReceiptKnown(true)
      onCreated(result.value.change, false)
      accept(result.value.operation)
      // The durable transition may arrive before the creation receipt.
      const latest = await window.pact.forkSession({
        action: 'read',
        sessionId: result.value.operation.sessionId,
      })
      if (alive.current && latest.ok && latest.value.kind === 'state' && latest.value.operation)
        accept(latest.value.operation)
    } catch {
      if (alive.current) setError(t('conversation.fork.status_unconfirmed'))
    } finally {
      creationPending.current = false
      if (alive.current) {
        setCreating(false)
        if (operationRef.current) finishCreation(operationRef.current)
      }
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
    if (!result.ok && alive.current) setError(result.error.message)
    return result.ok
  }
  const respondInput = async (input: NativeInputRespond): Promise<boolean> => {
    const result = await window.pact.respondNativeInput(input)
    if (!result.ok && alive.current) setError(result.error.message)
    return result.ok
  }
  const updateDraft = useCallback(
    (
      request: NativePermissionRequest,
      draft: Pick<NativeInputDraft, 'values' | 'page'>,
      initializeOnly?: boolean,
    ): void => {
      setDrafts((current) => {
        if (initializeOnly && current[request.id]) return current
        const actor = interactions.find((item) => item.request.id === request.id)
        if (!actor || new TextEncoder().encode(JSON.stringify(draft.values)).byteLength > 32 * 1024)
          return current
        return {
          ...current,
          [request.id]: {
            ...draft,
            operationId: request.operationId!,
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
  const full =
    prepared && prepared.settings.lead.permissionMode === 'full'
      ? [prepared.settings.lead.agentId]
      : []
  return (
    <dialog
      ref={dialog}
      aria-labelledby="pact-fork-heading"
      aria-describedby="pact-fork-description"
      className="m-auto max-h-[calc(100vh-3rem)] w-[min(30rem,calc(100vw-2rem))] rounded-card border-0 bg-surface p-5 text-primary shadow-xl backdrop:bg-black/30"
      onCancel={(event) => {
        event.preventDefault()
        if (!blockedClose) onClose()
      }}
    >
      <div className="flex items-center gap-2">
        <Split className="size-5 rotate-90" aria-hidden="true" />
        <h2 id="pact-fork-heading" className="text-body font-medium">
          {t('conversation.fork.heading')}
        </h2>
      </div>
      <p id="pact-fork-description" className="mt-3 text-body text-secondary">
        {effectiveWorkspaceMode === 'worktree'
          ? t('conversation.fork.description_worktree')
          : t('conversation.fork.description')}
      </p>
      <ScrollArea
        axis="y"
        inset="compact"
        className="mt-4 max-h-[60vh]"
        viewportClassName="space-y-4"
      >
        {preparing ? (
          <output className="flex items-center gap-2 text-caption text-secondary">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            {t('conversation.fork.checking_history')}
          </output>
        ) : null}
        {prepared && !operation ? (
          <>
            <blockquote className="line-clamp-3 text-caption text-secondary">
              {prepared.preview}
            </blockquote>
            <dl className="space-y-2 text-caption">
              <div className="flex flex-wrap justify-between gap-2">
                <dt className="font-medium">
                  {names[prepared.settings.lead.agentId]} · {t('conversation.role.lead')}
                </dt>
                <dd className="min-w-0 max-w-full break-words text-right text-secondary">
                  {modelLabels[prepared.settings.lead.agentId] ??
                    prepared.settings.lead.model ??
                    t('conversation.fork.native_model')}{' '}
                  · {prepared.settings.lead.effort ?? t('conversation.fork.native_effort')} ·{' '}
                  {
                    modeNames[
                      prepared.settings.lead.permissionMode ??
                        defaultLeadPermissionMode(prepared.settings.lead.agentId)
                    ]
                  }
                </dd>
              </div>
            </dl>
            {worktreeFork ? (
              <fieldset
                className="space-y-2 border-0 p-0"
                data-pact-fork-workspace-choices
                aria-label={t('conversation.fork.workspace_legend')}
              >
                <legend className="sr-only">{t('conversation.fork.workspace_legend')}</legend>
                <label
                  htmlFor={mainRadioId}
                  aria-label={t('conversation.fork.workspace_main_title')}
                  data-pact-fork-mode-main
                  className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-caption transition-colors ${
                    effectiveWorkspaceMode === 'main'
                      ? 'border-accent/50 bg-accent-soft/50'
                      : 'border-border bg-surface-raised hover:bg-row-hover'
                  }`}
                >
                  <input
                    id={mainRadioId}
                    type="radio"
                    name="pact-fork-workspace-mode"
                    value="main"
                    checked={effectiveWorkspaceMode === 'main'}
                    onChange={() => setWorkspaceMode('main')}
                    className="mt-0.5 accent-accent"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-primary">
                      {t('conversation.fork.workspace_main_title')}
                    </span>
                    <span className="mt-0.5 block text-secondary">
                      {t('conversation.fork.workspace_main_desc')}
                    </span>
                  </span>
                </label>

                <label
                  htmlFor={worktreeRadioId}
                  aria-label={t('conversation.fork.workspace_worktree_title')}
                  data-pact-fork-mode-worktree
                  className={`flex items-start gap-2.5 rounded-xl border p-3 text-caption transition-colors ${
                    !worktreeFork.available
                      ? 'cursor-not-allowed border-border/70 bg-surface-muted/50 opacity-60'
                      : effectiveWorkspaceMode === 'worktree'
                        ? 'cursor-pointer border-accent/50 bg-accent-soft/50'
                        : 'cursor-pointer border-border bg-surface-raised hover:bg-row-hover'
                  }`}
                >
                  <input
                    id={worktreeRadioId}
                    type="radio"
                    name="pact-fork-workspace-mode"
                    value="worktree"
                    checked={effectiveWorkspaceMode === 'worktree'}
                    disabled={!worktreeFork.available}
                    onChange={() => {
                      if (worktreeFork.available) setWorkspaceMode('worktree')
                    }}
                    className="mt-0.5 accent-accent"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-primary">
                      {t('conversation.fork.workspace_worktree_title')}
                    </span>
                    <span className="mt-0.5 block text-secondary">
                      {worktreeFork.available
                        ? t('conversation.fork.workspace_worktree_desc')
                        : worktreeUnavailableReasonCopy(worktreeFork.unavailableReason, t)}
                    </span>
                  </span>
                </label>

                {effectiveWorkspaceMode === 'worktree' &&
                worktreeFork.activeWorktreeCount >= ACTIVE_WORKTREE_SOFT_NOTICE_THRESHOLD ? (
                  <p
                    data-pact-fork-active-worktree-notice
                    className="rounded-lg bg-surface-muted px-3 py-2 text-[11px] leading-relaxed text-secondary"
                  >
                    {t('conversation.fork.workspace_active_notice', {
                      count: worktreeFork.activeWorktreeCount,
                    })}
                  </p>
                ) : null}
              </fieldset>
            ) : null}
          </>
        ) : null}
        {operation ? <NativeForkStates operation={operation} /> : null}
        {interactions.map(({ agentId, request }) =>
          request.kind && request.kind !== 'approval' ? (
            <NativeInputCard
              key={request.id}
              agentId={agentId}
              request={request}
              onRespond={respondInput}
              draft={drafts[request.id]}
              onDraftChange={updateDraft}
            />
          ) : (
            <NativePermissionCard
              key={request.id}
              agentId={agentId}
              request={request}
              operationId={request.operationId!}
              onRespond={respondPermission}
            />
          ),
        )}
        {error ? (
          <p role="alert" className="break-words text-caption text-danger">
            {error}
          </p>
        ) : null}
      </ScrollArea>
      <div className="mt-5 flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className={secondary} disabled={blockedClose} onClick={onClose}>
          {operation ? t('common.close') : t('common.cancel')}
        </button>
        {!operation || (!receiptKnown && !blockedClose) ? (
          <button
            type="button"
            className="primary-action-button"
            disabled={preparing || !prepared || creating}
            onClick={() => void create()}
          >
            {creating ? <span className="primary-action-spinner" aria-hidden="true" /> : null}
            {creating
              ? t('conversation.fork.creating')
              : full?.length
                ? t('conversation.fork.create_full')
                : t('conversation.fork.create')}
          </button>
        ) : blockedClose ? (
          <button type="button" className="primary-action-button" disabled>
            <span className="primary-action-spinner" aria-hidden="true" />
            {t('conversation.fork.creating')}
          </button>
        ) : null}
      </div>
    </dialog>
  )
}

export function NativeForkRecovery({
  operation,
}: {
  operation: SessionForkOperation
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  if (operation.ready) return null
  const act = async (
    agentId: RuntimeAgentId,
    action: 'check' | 'initialize' | 'continue',
  ): Promise<void> => {
    if (busy) return
    setBusy(`${agentId}:${action}`)
    setError(undefined)
    try {
      const result = await window.pact.forkSession({
        action,
        agentId,
        sessionId: operation.sessionId,
        operationId: operation.id,
      })
      if (!result.ok) setError(result.error.message)
    } catch {
      setError(t('conversation.fork.setup_unconfirmed'))
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <section className="mt-group" aria-label={t('conversation.fork.recovery_aria')}>
      <h3 className="text-body font-medium">{t('conversation.fork.finish_setup')}</h3>
      <p className="mb-3 mt-1 text-caption text-secondary">
        {t('conversation.fork.recovery_desc')}
      </p>
      <NativeForkStates
        operation={operation}
        busy={busy}
        onAction={(agentId, action) => void act(agentId, action)}
      />
      {error ? (
        <p role="alert" className="mt-2 text-caption text-danger">
          {error}
        </p>
      ) : null}
    </section>
  )
}
