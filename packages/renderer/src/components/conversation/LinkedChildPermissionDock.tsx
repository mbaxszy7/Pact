import { ArrowUpRight, GitBranch, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

import type {
  LinkedTargetPendingPermission,
  NativeInteractionDetails,
  NativePermissionDecision,
  SessionControlActionSummary,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'

export interface LinkedChildPermissionDockProps {
  readonly action: SessionControlActionSummary
  readonly pendingPermission: LinkedTargetPendingPermission
  readonly disabled?: boolean | undefined
  readonly onRespond: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
  readonly onInspect?: ((action: SessionControlActionSummary) => void) | undefined
  readonly onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}

type PermissionActionItem = NonNullable<LinkedTargetPendingPermission['actions']>[number]
const NATIVE_INTERACTION_STUB_TITLE = 'Native interaction'

function pickPrimaryActions(actions: LinkedTargetPendingPermission['actions']): {
  readonly approveAction?: PermissionActionItem | undefined
  readonly denyAction?: PermissionActionItem | undefined
} {
  if (!actions || actions.length === 0) return {}
  const allow = actions.find((a) => a.kind === 'allow') ?? actions.find((a) => a.kind === 'rule')
  const decline =
    actions.find((a) => a.kind === 'decline') ?? actions.find((a) => a.kind === 'cancel')
  return { approveAction: allow, denyAction: decline }
}

/**
 * Docks a linked background child session's pending native permission approval directly above
 * the parent Lead session's Composer. Only enables direct decisions once real native action IDs
 * are present, and enforces a two-step confirmation for rule/confirmation-gated actions.
 */
export function LinkedChildPermissionDock({
  action,
  pendingPermission,
  disabled = false,
  onRespond,
  onInspect,
  onOpenSession,
}: LinkedChildPermissionDockProps): React.JSX.Element {
  const { t } = useI18n()
  const [detailsState, setDetailsState] = useState<
    | {
        readonly key: string
        readonly status: 'ready'
        readonly details: Extract<NativeInteractionDetails, { kind: 'approval' }>
      }
    | { readonly key: string; readonly status: 'unavailable' }
    | undefined
  >(undefined)
  const [confirmingKey, setConfirmingKey] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  const requestKey = `${pendingPermission.operationId}:${pendingPermission.permissionId}`
  const hasReadBridge = typeof window.pact?.readNativeInput === 'function'

  useEffect(() => {
    if (!hasReadBridge) return undefined
    let active = true
    const loadDetails = async (): Promise<void> => {
      try {
        const res = await window.pact.readNativeInput({
          requestId: pendingPermission.permissionId,
          operationId: pendingPermission.operationId,
        })
        if (!active) return
        if (res.ok && res.value.kind === 'approval') {
          setDetailsState({ key: requestKey, status: 'ready', details: res.value })
        } else {
          setDetailsState({ key: requestKey, status: 'unavailable' })
        }
      } catch {
        if (active) setDetailsState({ key: requestKey, status: 'unavailable' })
      }
    }
    void loadDetails()
    return () => {
      active = false
    }
  }, [hasReadBridge, pendingPermission.operationId, pendingPermission.permissionId, requestKey])

  const currentDetails = detailsState?.key === requestKey ? detailsState : undefined
  const resolvedDetails = currentDetails?.status === 'ready' ? currentDetails.details : undefined
  const loadingDetails = hasReadBridge && !currentDetails && !pendingPermission.actions?.length

  const effectiveActions = resolvedDetails?.actions ?? pendingPermission.actions
  const { approveAction, denyAction } = pickPrimaryActions(effectiveActions)
  const hasDecisionActions = Boolean(approveAction || denyAction)
  const requiresConfirmation = Boolean(
    approveAction && (approveAction.kind === 'rule' || approveAction.confirmation),
  )
  const isConfirming = confirmingKey === requestKey && Boolean(approveAction)

  const rawTitle = resolvedDetails?.title || pendingPermission.title
  const rawDetail = resolvedDetails?.detail || pendingPermission.detail
  const displayDetail =
    rawDetail ||
    (rawTitle && rawTitle !== NATIVE_INTERACTION_STUB_TITLE
      ? rawTitle
      : loadingDetails
        ? t('conversation.linked_worktree.approval_loading')
        : t('conversation.linked_worktree.approval_unavailable'))
  const branchName = action.liveTarget?.worktreeBranch ?? action.summary.worktreeBranch

  const handleDecision = async (decision: NativePermissionDecision): Promise<void> => {
    if (disabled || submitting) return
    setSubmitting(true)
    try {
      await onRespond(pendingPermission.operationId, pendingPermission.permissionId, decision)
      setConfirmingKey(undefined)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section
      aria-label={t('conversation.linked_worktree.approval_dock_aria')}
      data-pact-linked-child-approval={action.targetSessionId ?? action.id}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-warning/40 bg-status-warning-muted px-3.5 py-2.5 text-primary"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2 text-caption font-semibold text-status-warning-foreground">
          <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
          <button
            type="button"
            onClick={() => onInspect?.(action)}
            className="cursor-pointer text-left hover:underline focus-visible:outline-2 focus-visible:outline-focus"
          >
            {t('conversation.linked_worktree.approval_dock_title', {
              title: action.targetSessionTitle,
            })}
          </button>
          {branchName ? (
            <span className="inline-flex items-center gap-1 rounded-pill border border-border bg-surface/80 px-2 py-0.5 font-mono text-[11px] font-normal text-secondary">
              <GitBranch aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
              <span className="max-w-[22ch] truncate">{branchName}</span>
            </span>
          ) : null}
        </div>
        <p className="line-clamp-2 text-caption leading-snug text-primary">
          {isConfirming && approveAction
            ? approveAction.confirmation || approveAction.scope || displayDetail
            : displayDetail}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {isConfirming && approveAction ? (
          <>
            <button
              type="button"
              data-pact-linked-child-confirm
              disabled={disabled || submitting}
              onClick={() => void handleDecision(approveAction.id)}
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              {t('conversation.linked_worktree.approval_confirm_action')}
            </button>
            <button
              type="button"
              disabled={disabled || submitting}
              onClick={() => setConfirmingKey(undefined)}
              className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              {t('conversation.linked_worktree.approval_cancel')}
            </button>
          </>
        ) : hasDecisionActions ? (
          <>
            {approveAction ? (
              <button
                type="button"
                data-pact-linked-child-approve
                disabled={disabled || submitting || loadingDetails}
                onClick={() => {
                  if (requiresConfirmation) {
                    setConfirmingKey(requestKey)
                  } else {
                    void handleDecision(approveAction.id)
                  }
                }}
                className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-2.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              >
                {approveAction.label || t('conversation.linked_worktree.approve_once')}
              </button>
            ) : null}
            {denyAction ? (
              <button
                type="button"
                data-pact-linked-child-deny
                disabled={disabled || submitting || loadingDetails}
                onClick={() => void handleDecision(denyAction.id)}
                className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
              >
                {denyAction.label || t('conversation.linked_worktree.deny')}
              </button>
            ) : null}
          </>
        ) : action.targetSessionId && onOpenSession ? (
          <button
            type="button"
            disabled={loadingDetails}
            onClick={() => onOpenSession(action.targetSessionId!, action.targetProjectId)}
            className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-control border border-border bg-surface px-2.5 text-caption font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <span>{t('conversation.linked_worktree.open_full_session')}</span>
            <ArrowUpRight aria-hidden="true" className="size-3.5" strokeWidth={1.9} />
          </button>
        ) : null}
      </div>
    </section>
  )
}
