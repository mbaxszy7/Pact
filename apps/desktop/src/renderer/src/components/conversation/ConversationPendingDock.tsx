import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useMemo, useState } from 'react'

import type {
  AgentRun,
  NativePermissionDecision,
  RoleDelegationSummary,
  SessionControlActionSummary,
  SessionRole,
} from '@pact/contracts'

import { resolveRoleById } from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationFlow } from './useConversation'

import { useI18n } from '../../i18n/LocaleProvider'
import { nativeInputRequests } from './conversation-window'
import { DelegationClarificationDock } from './DelegationClarificationDock'
import { DelegationProposalBar } from './DelegationProposalBar'
import { LinkedChildPermissionDock } from './LinkedChildPermissionDock'
import { NativePermissionCard } from './NativePermissionCard'

type NativeRequestEntry = ReturnType<typeof nativeInputRequests>[number]

export type UnifiedDockItem =
  | {
      readonly key: string
      readonly runId?: string | undefined
      readonly kind: 'native_approval'
      readonly interaction: NativeRequestEntry
    }
  | {
      readonly key: string
      readonly runId?: string | undefined
      readonly kind: 'clarification'
      readonly delegation: RoleDelegationSummary
    }
  | {
      readonly key: string
      readonly runId?: string | undefined
      readonly kind: 'delegation_approval'
      readonly delegation: RoleDelegationSummary
    }
  | {
      readonly key: string
      readonly runId?: string | undefined
      readonly kind: 'linked_child'
      readonly action: SessionControlActionSummary
    }

export function useUnifiedPendingDock(input: {
  readonly isSideChat: boolean
  readonly nativeRequests: readonly NativeRequestEntry[]
  readonly snapshot: ConversationViewProjection | undefined
  readonly onRespondRoleDelegation: ConversationFlow['respondRoleDelegation'] | undefined
}) {
  const { isSideChat, nativeRequests, snapshot, onRespondRoleDelegation } = input

  const nativeApprovalRequests = useMemo(
    () =>
      nativeRequests.filter(
        ({ request }) =>
          (!request.kind || request.kind === 'approval') && Boolean(request.operationId),
      ),
    [nativeRequests],
  )

  const pendingApprovalRunIds = useMemo(() => {
    const ids = new Set<string>()
    for (const item of nativeApprovalRequests) {
      if (item.request.operationId) ids.add(item.request.operationId)
    }
    return ids
  }, [nativeApprovalRequests])

  const pendingClarificationDelegations = useMemo(
    () =>
      isSideChat
        ? []
        : (snapshot?.delegations?.filter(
            (entry) => entry.clarification?.status === 'pending_user',
          ) ?? []),
    [isSideChat, snapshot?.delegations],
  )

  const awaitingDelegations = useMemo(
    () =>
      isSideChat
        ? []
        : (snapshot?.delegations?.filter(
            (entry) =>
              entry.status === 'awaiting_approval' &&
              entry.clarification?.status !== 'pending_user' &&
              Boolean(entry.approvalPrompt),
          ) ?? []),
    [isSideChat, snapshot?.delegations],
  )

  const pendingLinkedChildActions = useMemo(
    () =>
      isSideChat
        ? []
        : (snapshot?.sessionControlActions?.filter(
            (entry) => !entry.targetDeleted && Boolean(entry.liveTarget?.pendingPermission),
          ) ?? []),
    [isSideChat, snapshot?.sessionControlActions],
  )

  const unifiedDockItems = useMemo<readonly UnifiedDockItem[]>(() => {
    const items: UnifiedDockItem[] = []
    for (const interaction of nativeApprovalRequests) {
      items.push({
        key: `perm:${interaction.request.operationId}:${interaction.request.id}`,
        runId: interaction.request.operationId,
        kind: 'native_approval',
        interaction,
      })
    }
    if (onRespondRoleDelegation) {
      for (const delegation of pendingClarificationDelegations) {
        items.push({
          key: `clar:${delegation.id}`,
          runId: delegation.specialistRunId ?? undefined,
          kind: 'clarification',
          delegation,
        })
      }
      for (const delegation of awaitingDelegations) {
        items.push({
          key: `del:${delegation.id}`,
          runId: delegation.specialistRunId ?? undefined,
          kind: 'delegation_approval',
          delegation,
        })
      }
    }
    for (const action of pendingLinkedChildActions) {
      if (action.liveTarget?.pendingPermission) {
        items.push({
          key: `child:${action.id}:${action.liveTarget.pendingPermission.permissionId}`,
          kind: 'linked_child',
          action,
        })
      }
    }
    return items
  }, [
    awaitingDelegations,
    nativeApprovalRequests,
    onRespondRoleDelegation,
    pendingClarificationDelegations,
    pendingLinkedChildActions,
  ])

  const [selectedDockKey, setSelectedDockKey] = useState<string | undefined>(undefined)
  const activeDockIndex = useMemo(() => {
    if (unifiedDockItems.length === 0) return -1
    if (selectedDockKey) {
      const idx = unifiedDockItems.findIndex((item) => item.key === selectedDockKey)
      if (idx >= 0) return idx
    }
    return 0
  }, [selectedDockKey, unifiedDockItems])

  const activeDockItem = activeDockIndex >= 0 ? unifiedDockItems[activeDockIndex] : undefined

  const handleFocusPendingForRun = (runId: string): void => {
    const target = unifiedDockItems.find((item) => item.runId === runId)
    if (target) setSelectedDockKey(target.key)
  }

  return {
    pendingApprovalRunIds,
    unifiedDockItems,
    activeDockIndex,
    activeDockItem,
    setSelectedDockKey,
    handleFocusPendingForRun,
  }
}

export interface ConversationPendingDockProps {
  readonly items: readonly UnifiedDockItem[]
  readonly activeIndex: number
  readonly activeItem: UnifiedDockItem
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly roles: readonly SessionRole[]
  readonly disabled: boolean
  readonly onSelectKey: (key: string | undefined) => void
  readonly onRespondNativePermission: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
  readonly onRespondRoleDelegation?: ConversationFlow['respondRoleDelegation'] | undefined
  readonly onInspectLinkedWorktree?: ((action: SessionControlActionSummary) => void) | undefined
  readonly onOpenSession?: ((sessionId: string, projectId?: string) => void) | undefined
}

export function ConversationPendingDock({
  items,
  activeIndex,
  activeItem,
  runsById,
  roles,
  disabled,
  onSelectKey,
  onRespondNativePermission,
  onRespondRoleDelegation,
  onInspectLinkedWorktree,
  onOpenSession,
}: ConversationPendingDockProps): React.JSX.Element {
  const { t } = useI18n()

  return (
    <div
      data-pact-unified-pending-dock
      data-pact-pending-count={items.length}
      className="flex flex-col gap-1.5"
    >
      {items.length > 1 ? (
        <fieldset
          aria-label={t('conversation.dock.pending_aria')}
          className="flex items-center justify-between gap-2 border-0 p-0 px-1 text-[11.5px] font-medium text-status-warning-foreground"
        >
          <span data-pact-dock-counter className="tabular-nums">
            {t('conversation.dock.pending_counter', {
              current: activeIndex + 1,
              total: items.length,
            })}
          </span>
          <div className="inline-flex items-center gap-0.5 rounded-pill border border-border bg-surface-raised p-0.5 text-primary">
            <button
              type="button"
              data-pact-dock-prev
              aria-label={t('conversation.dock.prev_aria')}
              onClick={() => {
                const nextIndex = (activeIndex - 1 + items.length) % items.length
                onSelectKey(items[nextIndex]?.key)
              }}
              className="grid size-5 cursor-pointer place-items-center rounded-full text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            >
              <ChevronLeft aria-hidden="true" className="size-3.5" strokeWidth={2} />
            </button>
            <button
              type="button"
              data-pact-dock-next
              aria-label={t('conversation.dock.next_aria')}
              onClick={() => {
                const nextIndex = (activeIndex + 1) % items.length
                onSelectKey(items[nextIndex]?.key)
              }}
              className="grid size-5 cursor-pointer place-items-center rounded-full text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            >
              <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={2} />
            </button>
          </div>
        </fieldset>
      ) : null}
      {(() => {
        switch (activeItem.kind) {
          case 'native_approval': {
            const { interaction } = activeItem
            const interactionRun = interaction.request.operationId
              ? runsById.get(interaction.request.operationId)
              : undefined
            return (
              <NativePermissionCard
                key={interaction.request.id}
                request={interaction.request}
                operationId={interaction.request.operationId!}
                agentId={interaction.agentId}
                roleId={interaction.roleId ?? interactionRun?.roleId}
                roleSlug={interaction.roleSlug ?? interactionRun?.roleSlug}
                roleDisplayName={interaction.roleDisplayName ?? interactionRun?.roleDisplayName}
                docked
                onRespond={onRespondNativePermission}
              />
            )
          }
          case 'clarification':
            return onRespondRoleDelegation ? (
              <DelegationClarificationDock
                key={activeItem.delegation.id}
                delegation={activeItem.delegation}
                disabled={disabled}
                onRespond={onRespondRoleDelegation}
              />
            ) : null
          case 'delegation_approval':
            return onRespondRoleDelegation ? (
              <DelegationProposalBar
                key={activeItem.delegation.id}
                delegation={activeItem.delegation}
                role={resolveRoleById(roles, activeItem.delegation.targetRoleId)}
                disabled={disabled}
                onRespond={onRespondRoleDelegation}
              />
            ) : null
          case 'linked_child':
            return activeItem.action.liveTarget?.pendingPermission ? (
              <LinkedChildPermissionDock
                key={activeItem.key}
                action={activeItem.action}
                pendingPermission={activeItem.action.liveTarget.pendingPermission}
                disabled={disabled}
                onRespond={onRespondNativePermission}
                onInspect={onInspectLinkedWorktree}
                onOpenSession={onOpenSession}
              />
            ) : null
          default:
            return null
        }
      })()}
    </div>
  )
}
