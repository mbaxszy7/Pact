import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type UIEvent,
  type WheelEvent,
} from 'react'

import type {
  AgentRun,
  ConversationDisplayOrder,
  ConversationMessage,
  FanoutBatchProjection,
  FanoutMemberProjection,
  MessageCommentAnchor,
  RoleDelegationStatus,
  RoleDelegationSummary,
} from '@pact/contracts'

import {
  buildBoundedFanoutBatchProjection,
  fanoutTerminationReason,
  fanoutDeclineCode,
  compareConversationDisplayOrder,
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_WINDOW_MESSAGES,
  conversationMessageOrder,
  isLeadProgressEligible,
  LEAD_ROLE_ID,
  USER_SKIPPED_QUEUED_REASON,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ParallelFanoutEntry } from './ParallelFanoutCard'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import {
  buildTranscriptVirtualRange,
  hasRecordingWarning,
  hasVisibleChanges,
  isDelegatedSpecialistMessage,
  OLDER_HISTORY_SCROLL_THRESHOLD,
  TRANSCRIPT_OVERSCAN,
  useTranscriptHandoff,
} from './conversation-view-helpers'
import { activitySegmentKey, conversationWindowStartOrder } from './conversation-window'
import {
  captureTranscriptSelectionRestore,
  clearMessagePulse,
  clearProjectionHighlight,
  focusProjectionRange,
  isProjectionHighlightOwned,
  planSelectionSource,
  pulseMessageTarget,
  reportSelectionSource,
  reportSourceSelector,
} from './message-selection'

const TIMELINE_JUMP_TOP_OFFSET_PX = 28
const TIMELINE_ANCHOR_PROBE_OFFSET_PX = TIMELINE_JUMP_TOP_OFFSET_PX + 12

export interface ConversationTimelineAnchor {
  readonly userMessageId?: string | undefined
  readonly sequence?: number | undefined
  readonly atLatestTail: boolean
}

export interface ConversationTimelineBindings {
  readonly isSideChat?: boolean | undefined
  readonly visible: boolean
  readonly snapshot: ConversationViewProjection | undefined
  readonly history: Pick<
    ConversationHistoryControls,
    'window' | 'pageError' | 'removedMessageSequences' | 'removedMessagesVersion'
  >
  readonly hasNewerHistory: boolean
  readonly activeAnchor: ConversationTimelineAnchor
  readonly transcriptRef: React.RefObject<HTMLElement | null>
  readonly transcriptContentRef: React.RefObject<HTMLElement | null>
  readonly onJumpToTurn: (userMessageId: string) => void
}

export interface UseConversationTranscriptVirtualizerOptions {
  readonly visible: boolean
  readonly loading: boolean
  readonly isSideChat?: boolean | undefined
  readonly workflowRestartPaused?: boolean | undefined
  readonly snapshot: ConversationViewProjection | undefined
  readonly history: ConversationHistoryControls
  readonly activeRun: AgentRun | undefined
  readonly activeRunHasMessage: boolean
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly activityOwnerMessageByRun: ReadonlyMap<string, string>
  readonly queuedInputId: string | undefined
  readonly messageNavigation: ConversationMessageNavigation | undefined
  readonly dismissedNavigation: ConversationMessageNavigation | undefined
  readonly dismissCommentNavigation: () => void
  readonly isNavigationApplied: (navigation: ConversationMessageNavigation) => boolean
  readonly markNavigationApplied: (navigation: ConversationMessageNavigation) => void
}

/**
 * Cohesive hook owning the virtualized transcript rows, measurement pruning, scroll intent,
 * stick-to-bottom behavior, prepend anchoring, reading-position & selection protection,
 * gap resync/restoration, comment navigation scrolling, and message copy feedback.
 */
export function useConversationTranscriptVirtualizer(
  options: UseConversationTranscriptVirtualizerOptions,
) {
  const {
    visible,
    loading,
    isSideChat = false,
    workflowRestartPaused = false,
    snapshot,
    history,
    activeRun,
    activeRunHasMessage,
    runsById,
    activityOwnerMessageByRun,
    queuedInputId,
    messageNavigation,
    dismissedNavigation,
    dismissCommentNavigation,
    isNavigationApplied,
    markNavigationApplied,
  } = options

  const [copyFeedback, setCopyFeedback] = useState<
    { messageId: string; result: 'copying' | 'copied' | 'failed' } | undefined
  >(undefined)
  const copyFeedbackTimerRef = useRef<number | undefined>(undefined)
  const copyRequestGenerationRef = useRef(0)
  const copyActiveRef = useRef(true)
  const transcriptRef = useRef<HTMLElement>(null)
  const transcriptContentRef = useRef<HTMLDivElement>(null)
  const messageListRef = useRef<HTMLOListElement>(null)
  const [listOffset, setListOffset] = useState(24)
  const [selectionMessageIds, setSelectionMessageIds] = useState<string[]>([])
  const [selectionPlan, setSelectionPlan] = useState<MessageCommentAnchor['plan']>()
  const [selectionReport, setSelectionReport] = useState<MessageCommentAnchor['report']>()
  const [restorationReport, setRestorationReport] = useState<MessageCommentAnchor['report']>()
  const [restorationPlan, setRestorationPlan] = useState<MessageCommentAnchor['plan']>()
  const [restorationMessageIds, setRestorationMessageIds] = useState<string[]>([])
  const [requestedResponse, setRequestedResponse] = useState<
    | {
        readonly id: string
        readonly generation: number
        readonly pulse: boolean
        readonly exitHistoricalSource?: boolean | undefined
      }
    | undefined
  >()
  const responseNavGenerationRef = useRef(0)
  const [activeTimelineAnchor, setActiveTimelineAnchor] = useState<ConversationTimelineAnchor>({
    atLatestTail: true,
  })
  const [focusedRowKey, setFocusedRowKey] = useState<string>()
  const [initialTailSettledForSession, setInitialTailSettledForSession] = useState<string>()
  const sessionIdRef = useRef(snapshot?.sessionId)
  const settleInitialTail = useCallback((): void => {
    const id = sessionIdRef.current
    if (id) setInitialTailSettledForSession((current) => (current === id ? current : id))
  }, [])
  useLayoutEffect(() => {
    sessionIdRef.current = snapshot?.sessionId
  }, [snapshot?.sessionId])
  const olderRequestedRef = useRef(false)
  const scrollIntentRef = useRef<'older' | 'newer' | 'drag' | 'start' | undefined>(undefined)
  const lastScrollRef = useRef({ top: 0, backward: false })
  const historyReadDirectionRef = useRef<
    | 'older'
    | 'latest'
    | { readonly mode: 'around'; readonly messageId: string; readonly historicalSource: boolean }
    | { readonly mode: 'gap_latest' }
    | { readonly mode: 'gap_around'; readonly messageId: string }
  >('older')
  const prependAnchorRef = useRef<
    { messageId: string; top: number; beforeDisplay: ConversationDisplayOrder } | undefined
  >(undefined)
  const focusAfterPageRef = useRef<'latest' | undefined>(undefined)
  const messageRefs = useRef(new Map<string, HTMLElement>())
  const messagesRef = useRef(snapshot?.messages)
  const queueDockRef = useRef<HTMLDivElement>(null)
  const appliedGapResyncRef = useRef(0)
  const gapRestoreRef = useRef<
    | {
        messageId: string
        top: number
        plan?: MessageCommentAnchor['plan']
        report?: MessageCommentAnchor['report']
        selection?: {
          messageId?: string
          startOffset: number
          endOffset: number
          highlight?: boolean
          plan?: MessageCommentAnchor['plan']
          report?: MessageCommentAnchor['report']
        }
      }
    | undefined
  >(undefined)
  const stickToBottomRef = useRef(true)
  const wasVisibleRef = useRef(visible)

  useLayoutEffect(() => {
    messagesRef.current = snapshot?.messages
  }, [snapshot?.messages])

  const scrollVersion = `${snapshot?.messages.at(-1)?.id ?? ''}:${snapshot?.messages.length ?? 0}:${snapshot?.activities.length ?? 0}:${snapshot?.runs.length ?? 0}:${loading}`
  const residentMessages = snapshot?.messages
  const navigationMessage = messageNavigation
    ? residentMessages?.find((message) => message.id === messageNavigation.messageId)
    : undefined

  const historyLoadingPage = history.loadingPage
  const hasOlderHistory = history.window?.hasOlder
  const hasNewerHistory = Boolean(
    history.window &&
    (history.window.hasNewer ||
      (history.window.latestCompleteAssistantSequence ?? -1) >
        (residentMessages?.reduce(
          (latest, message) => Math.max(latest, conversationMessageOrder(message).sequence),
          -1,
        ) ?? -1)),
  )
  const ensureMessage = history.ensureMessage
  const cancelNavigation = history.cancelNavigation
  const recoverFromGap = history.recoverFromGap
  const loadLatestForGap = history.recoverLatest ?? history.loadLatest
  const historyLoading = history.loadingPage
  const gapRecoveryPending = history.gapRecoveryPending
  const historyResyncToken = history.historyResyncToken
  const protectReading = history.protectReading

  const registerMessageElement = useCallback(
    (messageId: string, element: HTMLElement | null): void => {
      if (element) messageRefs.current.set(messageId, element)
      else messageRefs.current.delete(messageId)
    },
    [],
  )

  const visibleReadingSource = useCallback(():
    | {
        messageId: string
        element: HTMLElement
        plan?: MessageCommentAnchor['plan']
      }
    | undefined => {
    const transcript = transcriptRef.current
    if (!transcript) return undefined
    const viewport = transcript.getBoundingClientRect()
    const visibleElement = (element: HTMLElement): boolean => {
      const rect = element.getBoundingClientRect()
      return rect.bottom > viewport.top && rect.top < viewport.bottom
    }
    let first:
      | { messageId: string; element: HTMLElement; plan?: MessageCommentAnchor['plan'] }
      | undefined
    const consider = (candidate: NonNullable<typeof first>): void => {
      if (!visibleElement(candidate.element)) return
      if (
        !first ||
        first.element.compareDocumentPosition(candidate.element) & Node.DOCUMENT_POSITION_PRECEDING
      )
        first = candidate
    }
    for (const message of messagesRef.current ?? []) {
      const element = messageRefs.current.get(message.id)
      if (element) consider({ messageId: message.id, element })
    }
    for (const document of transcript.querySelectorAll<HTMLElement>('[data-pact-plan-run-id]')) {
      const plan = planSelectionSource(document)
      const messageId = document.dataset.pactPlanMessageId
      const element = document.closest<HTMLElement>('.pact-review-card')
      if (plan && messageId && element) consider({ messageId, element, plan })
    }
    return first
  }, [])

  const readingPositionLost = history.readingPositionLost
  const hasProtectedSelection = useCallback((): boolean => {
    const selection = window.getSelection()
    const anchor = selection?.anchorNode
    const messageId = (
      anchor instanceof HTMLElement ? anchor : anchor?.parentElement
    )?.closest<HTMLElement>('[data-pact-message-id]')?.dataset.pactMessageId
    return Boolean(
      selection &&
      !selection.isCollapsed &&
      transcriptRef.current?.contains(selection.anchorNode) &&
      messagesRef.current?.find((message) => message.id === messageId)?.state !== 'streaming' &&
      !isProjectionHighlightOwned(),
    )
  }, [])

  const clearOffscreenOrdinarySelection = useCallback((): void => {
    const selection = window.getSelection()
    const transcript = transcriptRef.current
    if (
      !selection ||
      selection.isCollapsed ||
      !transcript?.contains(selection.anchorNode) ||
      isProjectionHighlightOwned()
    )
      return
    const anchor = selection.anchorNode
    const selectedMessageId = (
      anchor instanceof HTMLElement ? anchor : anchor?.parentElement
    )?.closest<HTMLElement>('[data-pact-message-id]')?.dataset.pactMessageId
    const selectedIds = selectionMessageIds.length
      ? selectionMessageIds
      : selectedMessageId
        ? [selectedMessageId]
        : []
    const viewport = transcript.getBoundingClientRect()
    const selectedRows = selectionPlan
      ? [transcript.querySelector<HTMLElement>(`[data-pact-plan-run-id="${selectionPlan.runId}"]`)]
      : selectedIds.map((id) => messageRefs.current.get(id))
    const offscreen = selectedRows.some((row) => {
      if (!row) return true
      const rect = row.getBoundingClientRect()
      return rect.bottom <= viewport.top || rect.top >= viewport.bottom
    })
    if (!offscreen) return
    const restore = gapRestoreRef.current
    if (restore?.selection) {
      gapRestoreRef.current = {
        messageId: restore.messageId,
        top: restore.top,
        ...(restore.plan ? { plan: restore.plan } : {}),
      }
      setRestorationMessageIds([restore.messageId])
    }
    selection.removeAllRanges()
    setSelectionMessageIds([])
  }, [selectionMessageIds, selectionPlan])

  const rows = useMemo<ConversationTranscriptRow[]>(() => {
    const hasArchivedLeadProgress = (run: AgentRun | undefined): boolean =>
      Boolean(
        run &&
        !isSideChat &&
        isLeadProgressEligible({ roleId: run.roleId, delegationId: run.delegationId }) &&
        (run.progressSteps?.length ?? 0) > 0,
      )
    const isSilentClarificationLeadRun = (run: AgentRun | undefined): boolean =>
      Boolean(
        run &&
        run.delegationId &&
        (run.roleId === LEAD_ROLE_ID ||
          (run.roleId == null && run.rolePersistence === 'ephemeral_cold')),
      )

    const lastAssistantMessageByRunId = new Map<string, ConversationMessage>()
    for (const message of snapshot?.messages ?? []) {
      if (message.role === 'assistant' && message.runId) {
        lastAssistantMessageByRunId.set(message.runId, message)
      }
    }

    const fanoutGroups = new Map<string, AgentRun[]>()
    const latestRunByDelegation = new Map<string, AgentRun>()
    const runsByRootUserMessage = new Map<string, AgentRun[]>()
    for (const run of snapshot?.runs ?? []) {
      const rootRuns = runsByRootUserMessage.get(run.userMessageId) ?? []
      rootRuns.push(run)
      runsByRootUserMessage.set(run.userMessageId, rootRuns)
      if ((run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID) continue
      if (run.delegationId) {
        const prior = latestRunByDelegation.get(run.delegationId)
        if (
          !prior ||
          run.createdAt > prior.createdAt ||
          (run.createdAt === prior.createdAt && run.id > prior.id)
        ) {
          latestRunByDelegation.set(run.delegationId, run)
        }
      }
      if (!run.fanoutBatchId) continue
      const list = fanoutGroups.get(run.fanoutBatchId) ?? []
      list.push(run)
      fanoutGroups.set(run.fanoutBatchId, list)
    }
    const groupedFanoutBatches = new Map<
      string,
      {
        readonly batchId: string
        readonly parentRunId?: string | undefined
        readonly rootUserMessageId?: string | undefined
        readonly entries: readonly ParallelFanoutEntry[]
      }
    >()
    const groupedRunToBatch = new Map<string, string>()
    const groupedDelegationIds = new Set<string>()
    const delegationsById = new Map<string, RoleDelegationSummary>()
    for (const item of snapshot?.delegations ?? []) {
      delegationsById.set(item.id, item)
    }
    for (const item of snapshot?.terminalPreStartDelegations ?? []) {
      const existing = delegationsById.get(item.id)
      if (
        !existing ||
        (item.specialistRunId == null &&
          (item.status === 'failed' || item.status === 'declined' || item.status === 'cancelled') &&
          (existing.specialistRunId == null || item.updatedAt >= existing.updatedAt))
      ) {
        delegationsById.set(item.id, item)
      }
    }

    const delegationsByBatchId = new Map<string, RoleDelegationSummary[]>()
    for (const delegation of delegationsById.values()) {
      if (!delegation.fanoutBatchId) continue
      const list = delegationsByBatchId.get(delegation.fanoutBatchId) ?? []
      list.push(delegation)
      delegationsByBatchId.set(delegation.fanoutBatchId, list)
    }

    const resolveBoundSpecialistRun = (
      delegationId: string,
      explicitRunId: string | null | undefined,
      status: RoleDelegationSummary['status'],
      rawDelegation: RoleDelegationSummary | undefined,
      fromAuthoritativeBatch: boolean,
    ): AgentRun | undefined => {
      const explicitRaw = explicitRunId ? runsById.get(explicitRunId) : undefined
      const explicit =
        explicitRaw && (explicitRaw.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
          ? explicitRaw
          : undefined
      const latest = latestRunByDelegation.get(delegationId)
      if (
        status === 'cancelled' ||
        status === 'declined' ||
        status === 'failed' ||
        status === 'completed'
      ) {
        return explicit ?? (status === 'completed' ? latest : undefined)
      }
      if (latest && ['starting', 'running', 'recovering'].includes(latest.status)) {
        return latest
      }
      if (
        fromAuthoritativeBatch &&
        !explicitRunId &&
        (status === 'queued_on_turn' || status === 'approved')
      ) {
        return undefined
      }
      if (rawDelegation?.clarification != null) {
        if (
          status === 'awaiting_approval' &&
          rawDelegation.clarification.status === 'pending_user'
        ) {
          return explicit ?? latest
        }
        return latest &&
          latest.createdAt > rawDelegation.updatedAt &&
          latest.id !== rawDelegation.specialistRunId
          ? latest
          : undefined
      }
      if (!explicitRunId && status === 'approved') {
        return latest && (!rawDelegation || latest.createdAt >= rawDelegation.updatedAt)
          ? latest
          : undefined
      }
      if (explicit && latest) {
        if (
          latest.createdAt > explicit.createdAt ||
          (latest.createdAt === explicit.createdAt && latest.id >= explicit.id)
        ) {
          return latest
        }
        return explicit
      }
      return latest ?? explicit
    }

    // 1. Collect authoritative `FanoutBatchProjection` entries and synthesize Remote Wire v1
    // fallbacks from merged `delegations` + `terminalPreStartDelegations` + batch `runs` when
    // `fanoutBatches` is omitted, ensuring >4-member batches never drop active runs or entries.
    const authoritativeBatches = (snapshot?.fanoutBatches ?? []).filter(
      (batch) => batch.members.length >= 2,
    )
    const authoritativeBatchIds = new Set(authoritativeBatches.map((batch) => batch.batchId))
    const effectiveFanoutBatches: FanoutBatchProjection[] = [...authoritativeBatches]

    const fallbackBatchIds = new Set<string>(delegationsByBatchId.keys())
    for (const batchId of authoritativeBatchIds) fallbackBatchIds.delete(batchId)
    for (const [batchId, batchRuns] of fanoutGroups) {
      if (
        !authoritativeBatchIds.has(batchId) &&
        batchRuns.some((run) => Boolean(run.delegationId))
      ) {
        fallbackBatchIds.add(batchId)
      }
    }

    const resolveRunMappedDelegationStatus = (run: AgentRun): RoleDelegationStatus => {
      if (run.status === 'completed') return 'completed'
      if (run.status === 'failed') return 'failed'
      if (run.status === 'interrupted') return 'cancelled'
      return 'running'
    }

    for (const batchId of fallbackBatchIds) {
      const summaryDelegations = [...(delegationsByBatchId.get(batchId) ?? [])].toSorted(
        (left, right) =>
          left.turnSequenceOrdinal - right.turnSequenceOrdinal ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )

      const firstDelegation = summaryDelegations[0]
      const batchRuns = fanoutGroups.get(batchId) ?? []
      const firstDelegatedRun = batchRuns.find((run) => Boolean(run.delegationId))
      const inferredRootUserId =
        firstDelegation?.rootUserMessageId ?? firstDelegatedRun?.userMessageId
      // Bind strictly to explicit parentRunId when present so another same-root Lead turn cannot alias it.
      const inferredParentLead = firstDelegation
        ? runsById.get(firstDelegation.parentRunId)
        : inferredRootUserId
          ? (runsByRootUserMessage.get(inferredRootUserId) ?? []).find(
              (run) =>
                (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID && !isSilentClarificationLeadRun(run),
            )
          : undefined
      const parentRunId = firstDelegation?.parentRunId ?? inferredParentLead?.id
      const rootUserMessageId = inferredRootUserId
      if (!parentRunId || !rootUserMessageId) continue

      const parentRun = runsById.get(parentRunId) ?? inferredParentLead
      // Exclude silent Lead clarification micro-turns on the same delegation chain so sibling
      // queued checks keep Skip parity with SQLite `isLeadRunSupersededTx`.
      const hasSubsequentLeadRun = Boolean(
        parentRun &&
        (runsByRootUserMessage.get(rootUserMessageId) ?? []).some(
          (run) =>
            run.id !== parentRun.id &&
            (run.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
            !isSilentClarificationLeadRun(run) &&
            (run.createdAt > parentRun.createdAt ||
              (run.createdAt === parentRun.createdAt && run.id > parentRun.id)),
        ),
      )
      // Remote Wire v1 omits nativeCallId / resumeClaimedAt, so require settled/not_dispatched
      // parent effects and no workflow restart pause before advertising canSkip.
      const parentReadyForSkip =
        parentRun !== undefined &&
        parentRun.status === 'completed' &&
        parentRun.controlDisposition !== 'abandoned' &&
        (parentRun.nativeEffectsState === 'settled' ||
          parentRun.nativeEffectsState === 'not_dispatched') &&
        !workflowRestartPaused &&
        !hasSubsequentLeadRun

      const seenBatchDelegationIds = new Set<string>()
      const members: (Omit<FanoutMemberProjection, 'goal'> & {
        readonly goal?: string | null | undefined
      })[] = []
      let maxOrdinal = 0

      for (const delegation of summaryDelegations) {
        seenBatchDelegationIds.add(delegation.id)
        if (delegation.turnSequenceOrdinal > maxOrdinal) maxOrdinal = delegation.turnSequenceOrdinal
        const validRun = resolveBoundSpecialistRun(
          delegation.id,
          delegation.specialistRunId,
          delegation.status,
          delegation,
          false,
        )
        let status = delegation.status
        let outcomeKind = delegation.outcomeKind ?? undefined
        let supersededByRun = false
        if (validRun) {
          const runIsActive = ['starting', 'running', 'recovering'].includes(validRun.status)
          const pendingClarification =
            delegation.clarification?.status === 'pending_user' ||
            delegation.clarification?.status === 'pending_lead'
          const newerPostClarificationRun =
            validRun.createdAt > delegation.updatedAt && delegation.specialistRunId !== validRun.id
          const awaitingPostClarificationSlot =
            delegation.status === 'approved' &&
            delegation.specialistRunId == null &&
            !runIsActive &&
            delegation.clarification?.status === 'answered'
          const supersedesSummary =
            runIsActive ||
            newerPostClarificationRun ||
            (!pendingClarification &&
              !awaitingPostClarificationSlot &&
              (delegation.specialistRunId === validRun.id ||
                (delegation.specialistRunId == null &&
                  delegation.clarification?.status !== 'answered') ||
                validRun.createdAt > delegation.updatedAt ||
                (delegation.specialistRunId != null && delegation.specialistRunId !== validRun.id)))
          if (
            supersedesSummary &&
            (delegation.status === 'queued_on_turn' ||
              delegation.status === 'awaiting_approval' ||
              delegation.status === 'approved' ||
              delegation.status === 'running')
          ) {
            status = resolveRunMappedDelegationStatus(validRun)
            if (validRun.status === 'failed') outcomeKind ??= 'blocked'
            supersededByRun = true
          }
        }
        const isTerminal =
          status === 'cancelled' ||
          status === 'completed' ||
          status === 'declined' ||
          status === 'failed'
        const rawClarStatus = delegation.clarification?.status
        const clarificationStatus =
          (isTerminal || supersededByRun) &&
          (rawClarStatus === 'pending_lead' || rawClarStatus === 'pending_user')
            ? undefined
            : rawClarStatus
        const skipped =
          status === 'declined' && delegation.declineCode === USER_SKIPPED_QUEUED_REASON
        const awaitingSlotAfterAnswer =
          status === 'approved' && !validRun && delegation.specialistRunId == null
        const hasHistoricalAttempt =
          !awaitingSlotAfterAnswer && (validRun !== undefined || delegation.specialistRunId != null)
        const canSkip =
          parentReadyForSkip &&
          delegation.capability === 'read_only' &&
          delegation.turnWriteAccess === 'read_only' &&
          (status === 'queued_on_turn' || status === 'approved') &&
          !hasHistoricalAttempt &&
          clarificationStatus === undefined &&
          delegation.resumeLeadRunId == null &&
          !delegation.resumeFailedAt
        const activeOrBoundRunId =
          validRun &&
          (status !== 'approved' || ['starting', 'running', 'recovering'].includes(validRun.status))
            ? validRun.id
            : (delegation.specialistRunId ?? undefined)
        members.push({
          delegationId: delegation.id,
          ordinal: delegation.turnSequenceOrdinal,
          roleSlug: delegation.targetRoleSlug,
          roleId: delegation.targetRoleId,
          agentId: delegation.targetAgentId,
          status,
          goal: delegation.goal,
          canSkip,
          ...(activeOrBoundRunId ? { specialistRunId: activeOrBoundRunId } : {}),
          ...(clarificationStatus ? { clarificationStatus } : {}),
          ...(outcomeKind ? { outcomeKind } : {}),
          ...(skipped ? { skipped: true } : {}),
          terminationReason: isTerminal
            ? fanoutTerminationReason(delegation.declineCode)
            : undefined,
        })
      }

      const missingRunDelegations = batchRuns
        .filter((run) => run.delegationId && !seenBatchDelegationIds.has(run.delegationId))
        .toSorted((left, right) =>
          left.createdAt === right.createdAt
            ? left.id.localeCompare(right.id)
            : left.createdAt.localeCompare(right.createdAt),
        )
      let extraIndex = 0
      for (const run of missingRunDelegations) {
        if (!run.delegationId || seenBatchDelegationIds.has(run.delegationId)) continue
        seenBatchDelegationIds.add(run.delegationId)
        const latest = latestRunByDelegation.get(run.delegationId) ?? run
        extraIndex += 1
        members.push({
          delegationId: run.delegationId,
          ordinal: maxOrdinal + extraIndex,
          roleSlug: latest.roleSlug ?? 'advisor',
          roleId: latest.roleId ?? undefined,
          agentId: latest.agentId,
          status: resolveRunMappedDelegationStatus(latest),
          specialistRunId: latest.id,
          canSkip: false,
          ...(latest.status === 'failed' ? { outcomeKind: 'blocked' as const } : {}),
        })
      }

      const projected = buildBoundedFanoutBatchProjection({
        batchId,
        parentRunId,
        rootUserMessageId,
        members,
      })
      if (projected && projected.members.length >= 2) {
        effectiveFanoutBatches.push(projected)
      }
    }

    for (const batch of effectiveFanoutBatches) {
      const fromAuthoritativeBatch = authoritativeBatchIds.has(batch.batchId)
      const representedDelegationIds = new Set<string>()
      const entries: ParallelFanoutEntry[] = batch.members.map((member) => {
        groupedDelegationIds.add(member.delegationId)
        representedDelegationIds.add(member.delegationId)
        const rawDelegation = delegationsById.get(member.delegationId)
        const validRun = resolveBoundSpecialistRun(
          member.delegationId,
          member.specialistRunId,
          member.status,
          rawDelegation,
          fromAuthoritativeBatch,
        )
        if (validRun) groupedRunToBatch.set(validRun.id, batch.batchId)
        const canonicalMsg = validRun ? lastAssistantMessageByRunId.get(validRun.id) : undefined
        const effectiveDelegation = rawDelegation
          ? (() => {
              const {
                specialistRunId: _dropRun,
                clarification: _dropClar,
                outcomeKind: _dropOutcome,
                declineCode: _dropDeclineCode,
                declineReason: _dropDecline,
                ...rest
              } = rawDelegation
              const nextRunId = validRun?.id ?? member.specialistRunId
              const nextClar = (() => {
                if (!rawDelegation.clarification) return undefined
                if (member.clarificationStatus === 'answered') {
                  return rawDelegation.clarification.status === 'answered'
                    ? rawDelegation.clarification
                    : { ...rawDelegation.clarification, status: 'answered' as const }
                }
                if (rawDelegation.clarification.status === member.clarificationStatus) {
                  return rawDelegation.clarification
                }
                if (
                  rawDelegation.clarification.status === 'answered' &&
                  member.status === 'running'
                ) {
                  return rawDelegation.clarification
                }
                return undefined
              })()
              const nextOutcome = member.outcomeKind ?? rawDelegation.outcomeKind
              const nextDeclineCode = fanoutDeclineCode(member, rawDelegation)
              const nextDeclineReason =
                member.status === rawDelegation.status ? rawDelegation.declineReason : undefined
              return {
                ...rest,
                status: member.status,
                ...(nextRunId ? { specialistRunId: nextRunId } : {}),
                ...(nextClar ? { clarification: nextClar } : {}),
                ...(nextOutcome ? { outcomeKind: nextOutcome } : {}),
                ...(nextDeclineCode ? { declineCode: nextDeclineCode } : {}),
                ...(nextDeclineReason ? { declineReason: nextDeclineReason } : {}),
              }
            })()
          : undefined
        return {
          key: member.delegationId,
          run: validRun,
          message: canonicalMsg,
          delegation: effectiveDelegation,
          member,
        }
      })
      // Attach any clarification/retry runs belonging only to represented delegations in this batch.
      for (const batchRun of fanoutGroups.get(batch.batchId) ?? []) {
        if (batchRun.delegationId && representedDelegationIds.has(batchRun.delegationId)) {
          groupedRunToBatch.set(batchRun.id, batch.batchId)
        }
      }
      groupedFanoutBatches.set(batch.batchId, {
        batchId: batch.batchId,
        parentRunId: batch.parentRunId,
        rootUserMessageId: batch.rootUserMessageId,
        entries,
      })
    }

    // 2. Direct multi-@role batches (without RoleDelegation records) keep Run-based grouping intact.
    for (const [batchId, batchRuns] of fanoutGroups) {
      if (groupedFanoutBatches.has(batchId) || batchRuns.length < 2) continue
      const ordered = batchRuns.toSorted((left, right) =>
        left.createdAt === right.createdAt
          ? left.id.localeCompare(right.id)
          : left.createdAt.localeCompare(right.createdAt),
      )
      const entries: ParallelFanoutEntry[] = ordered.map((run) => {
        groupedRunToBatch.set(run.id, batchId)
        const canonicalMsg = lastAssistantMessageByRunId.get(run.id)
        const matchingDelegation = snapshot?.delegations?.find(
          (candidate) =>
            candidate.specialistRunId === run.id ||
            (run.delegationId !== undefined && candidate.id === run.delegationId),
        )
        if (matchingDelegation) groupedDelegationIds.add(matchingDelegation.id)
        return {
          key: run.id,
          run,
          message: canonicalMsg,
          delegation: matchingDelegation,
        }
      })
      groupedFanoutBatches.set(batchId, { batchId, entries })
    }

    const messages = (snapshot?.messages ?? []).filter((message) => {
      if (message.role === 'assistant' && message.runId) {
        if (isSilentClarificationLeadRun(runsById.get(message.runId))) return false
      }
      return (
        message.role !== 'assistant' ||
        message.content.trim() ||
        history.window?.messageMeta[message.id]?.oversized ||
        history.window?.messageMeta[message.id]?.hasComments ||
        Boolean(
          message.runId &&
          (hasVisibleChanges(runsById.get(message.runId)) ||
            runsById.get(message.runId)?.collaboration ||
            hasArchivedLeadProgress(runsById.get(message.runId))),
        )
      )
    })
    const result: ConversationTranscriptRow[] = messages.map((message) => ({
      key:
        message.segmentOrdinal !== undefined && message.segmentOrdinal > 0
          ? `message:${message.id}`
          : history.window?.sourceMessageId === message.id
            ? `source:${message.id}`
            : message.replyToMessageId
              ? `reply:${message.replyToMessageId}:${message.agentId ?? 'unknown'}:${message.runId ?? 'unknown'}`
              : `message:${message.id}`,
      message,
      run: undefined,
    }))
    result.sort((left, right) =>
      compareConversationDisplayOrder(
        conversationMessageOrder(left.message!),
        conversationMessageOrder(right.message!),
      ),
    )
    for (const run of snapshot?.runs ?? []) {
      if (
        !run.steerSummary ||
        run.steerSummary.hasActiveSegmentBody ||
        ['starting', 'running', 'recovering'].includes(run.status)
      )
        continue
      const needsTailRow =
        run.status === 'interrupted' ||
        run.status === 'failed' ||
        Boolean(run.steerSummary.workLogSummary)
      if (!needsTailRow) continue
      const steerAnchorIndex = result.findIndex(
        (row) => row.message?.id === run.steerSummary?.lastInputMessageId,
      )
      if (steerAnchorIndex < 0) continue
      result.splice(steerAnchorIndex + 1, 0, {
        key: `post-steer-tail:${run.id}`,
        message: undefined,
        run: undefined,
        postSteerTailRun: run,
      })
    }
    const artifactGroups = history.window?.runArtifacts ?? []
    const latestArtifactIds = new Set(artifactGroups.map((group) => group.latestRunId))
    for (const run of snapshot?.runs ?? []) {
      if (!hasVisibleChanges(run) && !hasRecordingWarning(run)) continue
      const isDelegatedSpecialistRun =
        Boolean(run.delegationId) && (run.roleId ?? LEAD_ROLE_ID) !== LEAD_ROLE_ID
      const exactRunRowIndex = result.findLastIndex(
        (row) => row.message?.role === 'assistant' && row.message.runId === run.id,
      )
      // Preserve completed non-abandoned Lead turn segments along a multi-turn delegation chain
      // so earlier Lead file edits remain visible right under their own Lead message.
      const isDistinctCompletedSegment =
        !isDelegatedSpecialistRun &&
        exactRunRowIndex >= 0 &&
        run.status === 'completed' &&
        run.controlDisposition !== 'abandoned'
      if (!latestArtifactIds.has(run.id) && !isDistinctCompletedSegment) continue
      // Delegated specialist runs render their borderless WorkspaceChangesCard inside
      // their Collapsible Expert Row rather than duplicating a separate changes row.
      if (isDelegatedSpecialistRun && exactRunRowIndex >= 0) continue
      const tailRowIndex = result.findIndex((row) => row.postSteerTailRun?.id === run.id)
      const steerAnchorIndex = run.steerSummary
        ? result.findIndex((row) => row.message?.id === run.steerSummary?.lastInputMessageId)
        : -1
      const replyIndex =
        tailRowIndex >= 0
          ? tailRowIndex
          : exactRunRowIndex >= 0 && exactRunRowIndex > steerAnchorIndex
            ? exactRunRowIndex
            : steerAnchorIndex >= 0
              ? steerAnchorIndex
              : result.findLastIndex(
                  (row) =>
                    row.message?.replyToMessageId === run.userMessageId &&
                    row.message.agentId === run.agentId &&
                    (row.message.roleId ?? LEAD_ROLE_ID) === (run.roleId ?? LEAD_ROLE_ID) &&
                    !row.message.delegationId &&
                    !run.delegationId,
                )
      const userIndex =
        replyIndex >= 0
          ? replyIndex
          : result.findIndex(
              (row) =>
                row.message?.id === run.userMessageId ||
                row.message?.replyToMessageId === run.userMessageId,
            )
      if (userIndex < 0) continue
      let index = userIndex + 1
      while (index < result.length) {
        const next = result[index]!
        if (
          next.message?.replyToMessageId !== run.userMessageId &&
          next.run?.userMessageId !== run.userMessageId &&
          next.message?.runId !== run.id
        )
          break
        const nextRun =
          next.run ?? (next.message?.runId ? runsById.get(next.message.runId) : undefined)
        if (nextRun && nextRun.createdAt > run.createdAt) break
        index += 1
      }
      result.splice(index, 0, { key: `changes:${run.id}`, message: undefined, run })
    }
    for (const run of snapshot?.runs ?? []) {
      if (
        (!run.collaboration && !hasArchivedLeadProgress(run)) ||
        ['starting', 'running', 'recovering'].includes(run.status) ||
        result.some(
          (row) =>
            row.run?.id === run.id ||
            (row.message?.role === 'assistant' && row.message.runId === run.id),
        )
      )
        continue
      const userIndex = result.findIndex((row) => row.message?.id === run.userMessageId)
      if (userIndex >= 0)
        result.splice(userIndex + 1, 0, {
          key: `reply:${run.userMessageId}:${run.agentId}:${run.id}`,
          message: undefined,
          run,
        })
    }
    if (
      activeRun &&
      !activeRunHasMessage &&
      !isSilentClarificationLeadRun(activeRun) &&
      !groupedRunToBatch.has(activeRun.id)
    ) {
      const activeAnchorId = activeRun.steerSummary?.lastInputMessageId ?? activeRun.userMessageId
      const placeholder: ConversationTranscriptRow = {
        key: `reply:${activeAnchorId}:${activeRun.agentId}:${activeRun.id}`,
        message: undefined,
        run: activeRun,
      }
      const anchorIndex = activeRun.steerSummary
        ? result.findIndex((row) => row.message?.id === activeAnchorId)
        : -1
      if (anchorIndex >= 0) {
        result.splice(anchorIndex + 1, 0, placeholder)
      } else {
        result.push(placeholder)
      }
    }

    const renderedDelegationIds = new Set<string>(
      (snapshot?.runs ?? []).flatMap((run) => (run.delegationId ? [run.delegationId] : [])),
    )
    const rowBelongsToTurnBeforeDelegation = (
      candidate: ConversationTranscriptRow,
      delegation: NonNullable<ConversationViewProjection['terminalPreStartDelegations']>[number],
      parentRunCreatedAt: string | undefined,
    ): boolean => {
      if (candidate.preStartDelegation) {
        if (candidate.preStartDelegation.parentRunId === delegation.parentRunId) return true
        if (candidate.preStartDelegation.rootUserMessageId !== delegation.rootUserMessageId)
          return false
        return (
          candidate.preStartDelegation.createdAt < delegation.createdAt ||
          (candidate.preStartDelegation.createdAt === delegation.createdAt &&
            candidate.preStartDelegation.turnSequenceOrdinal <= delegation.turnSequenceOrdinal)
        )
      }
      if (candidate.postSteerTailRun) {
        if (candidate.postSteerTailRun.id === delegation.parentRunId) return true
        if (candidate.postSteerTailRun.userMessageId !== delegation.rootUserMessageId) return false
        const cutoff = parentRunCreatedAt ?? delegation.createdAt
        return candidate.postSteerTailRun.createdAt <= cutoff
      }
      if (candidate.run) {
        if (candidate.key === `changes:${delegation.parentRunId}`) return true
        if (candidate.run.userMessageId !== delegation.rootUserMessageId) return false
        const cutoff = parentRunCreatedAt ?? delegation.createdAt
        return candidate.run.createdAt <= cutoff
      }
      if (candidate.message) {
        if (candidate.message.role === 'user') {
          const msgRun = candidate.message.runId ? runsById.get(candidate.message.runId) : undefined
          if (msgRun?.userMessageId !== delegation.rootUserMessageId) return false
          return candidate.message.createdAt <= delegation.createdAt
        }
        const msgRun = candidate.message.runId ? runsById.get(candidate.message.runId) : undefined
        const sameRoot =
          candidate.message.replyToMessageId === delegation.rootUserMessageId ||
          msgRun?.userMessageId === delegation.rootUserMessageId
        if (!sameRoot) return false
        const cutoff = parentRunCreatedAt ?? delegation.createdAt
        return (msgRun?.createdAt ?? candidate.message.createdAt) <= cutoff
      }
      return false
    }
    for (const delegation of snapshot?.terminalPreStartDelegations ?? []) {
      if (
        delegation.specialistRunId != null ||
        renderedDelegationIds.has(delegation.id) ||
        groupedDelegationIds.has(delegation.id) ||
        !['failed', 'declined', 'cancelled'].includes(delegation.status)
      ) {
        continue
      }
      const parentMessageIndex = result.findLastIndex(
        (row) => row.message?.role === 'assistant' && row.message.runId === delegation.parentRunId,
      )
      const parentTailIndex =
        parentMessageIndex < 0
          ? result.findIndex((row) => row.postSteerTailRun?.id === delegation.parentRunId)
          : -1
      const fallbackRootIndex =
        parentMessageIndex < 0 && parentTailIndex < 0
          ? result.findIndex((row) => row.message?.id === delegation.rootUserMessageId)
          : -1
      const anchorIndex =
        parentMessageIndex >= 0
          ? parentMessageIndex
          : parentTailIndex >= 0
            ? parentTailIndex
            : fallbackRootIndex
      if (anchorIndex < 0) continue
      const parentRunCreatedAt = runsById.get(delegation.parentRunId)?.createdAt
      let insertAt = anchorIndex + 1
      while (insertAt < result.length) {
        const next = result[insertAt]!
        if (
          next.key === `changes:${delegation.parentRunId}` ||
          next.preStartDelegation?.parentRunId === delegation.parentRunId ||
          (parentMessageIndex < 0 &&
            parentTailIndex < 0 &&
            rowBelongsToTurnBeforeDelegation(next, delegation, parentRunCreatedAt))
        ) {
          insertAt += 1
          continue
        }
        break
      }
      result.splice(insertAt, 0, {
        key: `pre-start-delegation:${delegation.id}`,
        message: undefined,
        run: undefined,
        preStartDelegation: delegation,
      })
    }

    if (groupedFanoutBatches.size === 0) return result

    const emittedBatches = new Set<string>()
    const collapsed: ConversationTranscriptRow[] = []
    for (const row of result) {
      const rowRunId =
        row.run?.id ?? (row.message?.role === 'assistant' ? row.message.runId : undefined)
      const batchId = rowRunId ? groupedRunToBatch.get(rowRunId) : undefined
      if (!batchId) {
        collapsed.push(row)
        continue
      }
      if (!emittedBatches.has(batchId)) {
        emittedBatches.add(batchId)
        const group = groupedFanoutBatches.get(batchId)!
        collapsed.push({
          key: `fanout:${batchId}`,
          message: undefined,
          run: undefined,
          fanout: group,
        })
      }
    }
    for (const [batchId, group] of groupedFanoutBatches) {
      if (emittedBatches.has(batchId)) continue
      const firstRun = group.entries.find((entry) => entry.run)?.run
      const fanoutRow: ConversationTranscriptRow = {
        key: `fanout:${batchId}`,
        message: undefined,
        run: undefined,
        fanout: { batchId: group.batchId, entries: group.entries },
      }
      const parentMsgIndex = group.parentRunId
        ? collapsed.findLastIndex(
            (row) => row.message?.role === 'assistant' && row.message.runId === group.parentRunId,
          )
        : -1
      const parentTailIndex =
        parentMsgIndex < 0 && group.parentRunId
          ? collapsed.findIndex((row) => row.postSteerTailRun?.id === group.parentRunId)
          : -1
      const rootUserId = group.rootUserMessageId ?? firstRun?.userMessageId
      const userIndex =
        parentMsgIndex < 0 && parentTailIndex < 0 && rootUserId
          ? collapsed.findIndex((row) => row.message?.id === rootUserId)
          : -1
      const anchorIndex =
        parentMsgIndex >= 0 ? parentMsgIndex : parentTailIndex >= 0 ? parentTailIndex : userIndex
      if (anchorIndex >= 0) {
        let insertAt = anchorIndex + 1
        while (insertAt < collapsed.length) {
          const next = collapsed[insertAt]
          if (
            (group.parentRunId && next?.key === `changes:${group.parentRunId}`) ||
            (parentMsgIndex < 0 &&
              parentTailIndex < 0 &&
              rootUserId &&
              next?.fanout &&
              next.key.startsWith('fanout:'))
          ) {
            insertAt += 1
            continue
          }
          break
        }
        collapsed.splice(insertAt, 0, fanoutRow)
      } else {
        collapsed.push(fanoutRow)
      }
    }
    return collapsed
  }, [
    snapshot?.messages,
    snapshot?.delegations,
    snapshot?.fanoutBatches,
    snapshot?.terminalPreStartDelegations,
    history.window?.messageMeta,
    history.window?.sourceMessageId,
    activeRun,
    activeRunHasMessage,
    snapshot?.runs,
    history.window?.runArtifacts,
    isSideChat,
    workflowRestartPaused,
    runsById,
  ])

  const rowKeySignature = useMemo(() => rows.map((row) => row.key).join('\0'), [rows])
  const rowKeys = useMemo(
    () => (rowKeySignature ? rowKeySignature.split('\0') : []),
    [rowKeySignature],
  )
  const getRowKey = useCallback((index: number) => rowKeys[index]!, [rowKeys])
  const pinnedIndexes = useMemo(() => {
    const ids = new Set(selectionMessageIds)
    const manualSegmentKeys = new Set(
      Object.values(history.window?.activitySegments ?? {})
        .filter((segment) => segment.manual)
        .map((segment) => segment.key),
    )
    const planRunId =
      selectionPlan?.runId ??
      selectionReport?.runId ??
      restorationReport?.runId ??
      restorationPlan?.runId ??
      (messageNavigation && dismissedNavigation !== messageNavigation
        ? (messageNavigation.plan?.runId ?? messageNavigation.report?.runId)
        : undefined)
    for (const id of restorationMessageIds) ids.add(id)
    if (messageNavigation && dismissedNavigation !== messageNavigation)
      ids.add(messageNavigation.messageId)
    return rows.flatMap((row, index) => {
      const rowManualWorkLog =
        manualSegmentKeys.size > 0 &&
        Boolean(
          (row.message?.role === 'assistant' &&
            row.message.runId &&
            manualSegmentKeys.has(
              activitySegmentKey(row.message.runId, row.message.segmentOrdinal ?? 0),
            )) ||
          (row.run &&
            manualSegmentKeys.has(
              activitySegmentKey(row.run.id, row.run.steerSummary?.activeSegmentOrdinal ?? 0),
            )) ||
          (row.postSteerTailRun &&
            manualSegmentKeys.has(
              activitySegmentKey(
                row.postSteerTailRun.id,
                row.postSteerTailRun.steerSummary?.activeSegmentOrdinal ?? 1,
              ),
            )),
        )
      return row.key === focusedRowKey ||
        (row.message && ids.has(row.message.id)) ||
        Boolean(
          planRunId &&
          (row.run?.id === planRunId ||
            (row.message?.runId === planRunId &&
              row.message.id === activityOwnerMessageByRun.get(planRunId))),
        ) ||
        rowManualWorkLog
        ? [index]
        : []
    })
  }, [
    selectionMessageIds,
    selectionPlan,
    selectionReport,
    restorationReport,
    restorationPlan,
    restorationMessageIds,
    focusedRowKey,
    messageNavigation,
    dismissedNavigation,
    rows,
    history.window?.activitySegments,
    activityOwnerMessageByRun,
  ])

  const transcriptHandoff = useTranscriptHandoff({
    hasSnapshot: Boolean(snapshot),
    hasRows: rows.length > 0,
    loading,
    hasReadError: Boolean(history.readError),
    visible,
    warmRefreshPending: Boolean(history.warmRefreshPending),
  })
  const hasExplicitNavigation = Boolean(
    history.window?.sourceMessageId ||
    requestedResponse ||
    (messageNavigation &&
      dismissedNavigation !== messageNavigation &&
      !messageNavigation.plan &&
      !isNavigationApplied(messageNavigation)),
  )
  if (
    snapshot?.sessionId &&
    initialTailSettledForSession !== snapshot.sessionId &&
    hasExplicitNavigation
  ) {
    setInitialTailSettledForSession(snapshot.sessionId)
  }
  const needsInitialTailRange = Boolean(
    snapshot?.sessionId &&
    rows.length > 0 &&
    initialTailSettledForSession !== snapshot.sessionId &&
    !hasExplicitNavigation,
  )

  // oxlint-disable-next-line react/incompatible-library -- The transcript viewport owner consumes this mutable instance directly, never through memoized props.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => transcriptRef.current,
    estimateSize: () => 180,
    getItemKey: getRowKey,
    overscan: TRANSCRIPT_OVERSCAN,
    useFlushSync: true,
    measureElement: (element, entry) =>
      entry?.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height,
    scrollMargin: listOffset,
    scrollPaddingStart: TIMELINE_JUMP_TOP_OFFSET_PX,
    rangeExtractor: useCallback(
      (range) =>
        buildTranscriptVirtualRange(
          range.count,
          defaultRangeExtractor(range),
          pinnedIndexes,
          CONVERSATION_WINDOW_MESSAGES,
          needsInitialTailRange,
        ),
      [needsInitialTailRange, pinnedIndexes],
    ),
  })
  if (needsInitialTailRange && snapshot?.sessionId && (virtualizer.scrollOffset ?? 0) > 0) {
    setInitialTailSettledForSession(snapshot.sessionId)
  }
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (scrollIntentRef.current === 'start') return false
    const top = transcriptRef.current?.scrollTop ?? instance.scrollOffset ?? 0
    return instance.itemSizeCache.has(item.key) ? item.end <= top : item.start < top
  }
  const virtualRows = virtualizer.getVirtualItems()
  const isViewportCommitted = useCallback(
    (transcript: HTMLElement): boolean => {
      if (Math.abs((virtualizer.scrollOffset ?? 0) - transcript.scrollTop) > 1) return false
      const current = virtualizer.getVirtualItems()
      return (
        current.length === virtualRows.length &&
        current.every((item, index) => {
          const rendered = virtualRows[index]!
          return (
            item.index === rendered.index &&
            item.key === rendered.key &&
            item.start === rendered.start &&
            item.size === rendered.size
          )
        })
      )
    },
    [virtualizer, virtualRows],
  )
  const mountedRowKeys = virtualRows.map((row) => row.key).join(':')
  const retainedRowKeys = useMemo(() => new Set(rowKeys), [rowKeys])
  const pruneMeasurements = useCallback(() => {
    for (const key of virtualizer.itemSizeCache.keys()) {
      if (!retainedRowKeys.has(String(key))) virtualizer.itemSizeCache.delete(key)
    }
  }, [virtualizer, retainedRowKeys])
  const measureRow = useCallback(
    (element: HTMLLIElement | null) => {
      if (element) pruneMeasurements()
      virtualizer.measureElement(element)
    },
    [virtualizer, pruneMeasurements],
  )
  useLayoutEffect(() => {
    pruneMeasurements()
  }, [pruneMeasurements])
  const cancelPrepend = useCallback(() => {
    if (!prependAnchorRef.current) return
    prependAnchorRef.current = undefined
    setRestorationMessageIds([])
  }, [])

  useEffect(() => {
    const protectSelection = (): void => {
      const selection = window.getSelection()
      const transcript = transcriptRef.current
      const ids: string[] = []
      let plan: MessageCommentAnchor['plan']
      let report: MessageCommentAnchor['report']
      if (selection && !selection.isCollapsed && selection.rangeCount === 1 && transcript) {
        const range = selection.getRangeAt(0)
        if (transcript.contains(range.commonAncestorContainer)) {
          const node = range.commonAncestorContainer
          const host = (
            node instanceof HTMLElement ? node : node.parentElement
          )?.closest<HTMLElement>('[data-pact-message-content]')
          if (host) {
            plan = planSelectionSource(host)
            report = reportSelectionSource(host)
          }
          for (const [id, row] of messageRefs.current) {
            if (
              messagesRef.current?.find((message) => message.id === id)?.state !== 'streaming' &&
              range.intersectsNode(row)
            )
              if (!ids.includes(id)) ids.push(id)
          }
        }
      }
      setSelectionMessageIds((previous) =>
        previous.length === ids.length && previous.every((id, index) => id === ids[index])
          ? previous
          : ids,
      )
      setSelectionPlan((previous) =>
        previous?.runId === plan?.runId && previous?.version === plan?.version ? previous : plan,
      )
      if (ids.length > 0) {
        settleInitialTail()
        stickToBottomRef.current = false
        scrollIntentRef.current = undefined
      }
      setSelectionReport((previous) =>
        JSON.stringify(previous) === JSON.stringify(report) ? previous : report,
      )
    }
    document.addEventListener('selectionchange', protectSelection)
    return () => document.removeEventListener('selectionchange', protectSelection)
  }, [settleInitialTail])

  useEffect(() => {
    if (historyResyncToken === 0) {
      appliedGapResyncRef.current = 0
      gapRestoreRef.current = undefined
      historyReadDirectionRef.current = 'older'
      setRestorationPlan(undefined)
      setRestorationReport(undefined)
    }
  }, [historyResyncToken])

  useLayoutEffect(() => {
    const element = transcriptRef.current
    if (visible && scrollVersion && element && stickToBottomRef.current)
      element.scrollTop = element.scrollHeight
  }, [scrollVersion, visible, mountedRowKeys])

  useLayoutEffect(() => {
    if (wasVisibleRef.current === visible) return
    wasVisibleRef.current = visible
    if (visible) return
    cancelPrepend()
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    clearMessagePulse()
    cancelNavigation?.()
    const transcript = transcriptRef.current
    const selected = captureTranscriptSelectionRestore(
      snapshot?.messages,
      CONVERSATION_MARKDOWN_BYTES,
      { container: transcript, useAnchorNode: true },
    )
    const anchor = visibleReadingSource()
    const row = anchor?.element
    if (!anchor || !row || (stickToBottomRef.current && !selected)) {
      protectReading(undefined)
      return
    }
    gapRestoreRef.current = {
      messageId: anchor.messageId,
      top: row.getBoundingClientRect().top,
      ...(anchor.plan ? { plan: anchor.plan } : {}),
      ...(selected ? { selection: selected } : {}),
    }
    setRestorationMessageIds([anchor.messageId, ...(selected ? [selected.messageId] : [])])
    setRestorationPlan(anchor.plan ?? selected?.plan)
    setRestorationReport(selected?.report)
    protectReading(anchor.messageId)
    stickToBottomRef.current = false
    scrollIntentRef.current = undefined
  }, [
    cancelNavigation,
    protectReading,
    snapshot?.messages,
    visible,
    cancelPrepend,
    visibleReadingSource,
  ])

  useLayoutEffect(() => {
    if (!residentMessages) return undefined
    const anchor = prependAnchorRef.current
    if (!anchor) return undefined
    const oldest = history.window ? conversationWindowStartOrder(history.window) : undefined
    if (!oldest || compareConversationDisplayOrder(oldest, anchor.beforeDisplay) >= 0)
      return undefined
    const message = messageRefs.current.get(anchor.messageId)
    const transcript = transcriptRef.current
    if (!transcript) return undefined
    if (!message) {
      const index = rows.findIndex((row) => row.message?.id === anchor.messageId)
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'start' })
      else {
        prependAnchorRef.current = undefined
        setRestorationMessageIds([])
      }
      return undefined
    }
    virtualizer.scrollToOffset(
      transcript.scrollTop + message.getBoundingClientRect().top - anchor.top,
    )
    const frame = requestAnimationFrame(() => {
      if (
        prependAnchorRef.current !== anchor ||
        !message.isConnected ||
        !isViewportCommitted(transcript) ||
        Math.abs(message.getBoundingClientRect().top - anchor.top) > 2
      )
        return undefined
      prependAnchorRef.current = undefined
      setRestorationMessageIds([])
      return undefined
    })
    return () => cancelAnimationFrame(frame)
  }, [residentMessages, history.window, rows, virtualizer, virtualRows, isViewportCommitted])

  useLayoutEffect(() => {
    const restore = gapRestoreRef.current
    const transcript = transcriptRef.current
    if (
      !visible ||
      loading ||
      !snapshot?.messages ||
      !transcript ||
      historyLoading ||
      gapRecoveryPending
    )
      return undefined
    if (!restore && !readingPositionLost) return undefined
    const message = restore?.plan
      ? transcript
          .querySelector<HTMLElement>(`[data-pact-plan-run-id="${restore.plan.runId}"]`)
          ?.closest<HTMLElement>('.pact-review-card')
      : restore
        ? messageRefs.current.get(restore.messageId)
        : undefined
    if (restore?.plan && !message && !readingPositionLost) return undefined
    if (restore && !message && !readingPositionLost) {
      const index = rows.findIndex((row) => row.message?.id === restore.messageId)
      if (index >= 0) {
        virtualizer.scrollToIndex(index, { align: 'start' })
        return undefined
      }
    }
    if (!message || readingPositionLost) {
      gapRestoreRef.current = undefined
      setRestorationMessageIds([])
      historyReadDirectionRef.current = { mode: 'gap_latest' }
      setRestorationPlan(undefined)
      setRestorationReport(undefined)
      protectReading(undefined)
      stickToBottomRef.current = true
      transcript.scrollTop = transcript.scrollHeight
      if (!readingPositionLost) void loadLatestForGap()
      return undefined
    }
    if (!restore) return undefined
    const selectionMessage = restore.selection?.messageId
      ? messageRefs.current.get(restore.selection.messageId)
      : message
    if (
      restore.selection?.messageId &&
      !selectionMessage &&
      !restore.selection.plan &&
      !restore.selection.report
    ) {
      const index = rows.findIndex((row) => row.message?.id === restore.selection!.messageId)
      if (index >= 0) {
        virtualizer.scrollToIndex(index, { align: 'start' })
        return undefined
      }
      gapRestoreRef.current = {
        messageId: restore.messageId,
        top: restore.top,
        ...(restore.plan ? { plan: restore.plan } : {}),
      }
      setRestorationMessageIds([restore.messageId])
      setSelectionMessageIds([])
      const currentSelection = window.getSelection()
      if (transcript.contains(currentSelection?.anchorNode ?? null))
        currentSelection?.removeAllRanges()
      return undefined
    }
    virtualizer.scrollToOffset(
      transcript.scrollTop + message.getBoundingClientRect().top - restore.top,
    )
    const content = restore.selection?.plan
      ? transcript.querySelector<HTMLElement>(
          `[data-pact-plan-run-id="${restore.selection.plan.runId}"] [data-pact-message-content]`,
        )
      : restore.selection?.report
        ? transcript.querySelector<HTMLElement>(
            `${reportSourceSelector(restore.selection.report)} [data-pact-message-content]`,
          )
        : selectionMessage?.querySelector<HTMLElement>('[data-pact-message-content]')
    const frame = requestAnimationFrame(() => {
      if (
        gapRestoreRef.current !== restore ||
        !wasVisibleRef.current ||
        !message.isConnected ||
        !isViewportCommitted(transcript) ||
        Math.abs(message.getBoundingClientRect().top - restore.top) > 2
      )
        return undefined
      if (restore.selection) {
        if (
          !content?.isConnected ||
          !focusProjectionRange(
            content,
            restore.selection.startOffset,
            restore.selection.endOffset,
            { scroll: false, highlight: restore.selection.highlight ?? false },
          )
        )
          return undefined
        setSelectionMessageIds([restore.selection.messageId ?? restore.messageId])
      }
      gapRestoreRef.current = undefined
      setRestorationMessageIds([])
      setRestorationPlan(undefined)
      setRestorationReport(undefined)
      return undefined
    })
    return () => cancelAnimationFrame(frame)
  }, [
    visible,
    loading,
    snapshot?.messages,
    historyLoading,
    gapRecoveryPending,
    protectReading,
    readingPositionLost,
    loadLatestForGap,
    rows,
    virtualizer,
    virtualRows,
    isViewportCommitted,
    messageNavigation,
  ])

  useEffect(() => {
    const token = historyResyncToken
    if (
      !visible ||
      !token ||
      token === appliedGapResyncRef.current ||
      historyLoading ||
      history.warmRefreshPending
    ) {
      return
    }
    appliedGapResyncRef.current = token
    if (!gapRecoveryPending) return
    cancelPrepend()
    scrollIntentRef.current = undefined
    const transcript = transcriptRef.current
    const firstVisible = visibleReadingSource()
    const selected = captureTranscriptSelectionRestore(
      snapshot?.messages,
      CONVERSATION_MARKDOWN_BYTES,
    )
    const preserveLatestTail =
      stickToBottomRef.current && !hasNewerHistory && !history.window?.sourceMessageId && !selected
    if (!firstVisible || !transcript || preserveLatestTail) {
      historyReadDirectionRef.current = { mode: 'gap_latest' }
      gapRestoreRef.current = undefined
      setRestorationPlan(undefined)
      setRestorationReport(undefined)
      protectReading(undefined)
      stickToBottomRef.current = true
      if (transcript) transcript.scrollTop = transcript.scrollHeight
      void loadLatestForGap()
      return
    }
    const row = firstVisible.element
    if (!row) return
    gapRestoreRef.current = {
      messageId: firstVisible.messageId,
      top: row.getBoundingClientRect().top,
      ...(firstVisible.plan ? { plan: firstVisible.plan } : {}),
      ...(selected ? { selection: selected } : {}),
    }
    setRestorationMessageIds([firstVisible.messageId, ...(selected ? [selected.messageId] : [])])
    setRestorationPlan(firstVisible.plan ?? selected?.plan)
    setRestorationReport(selected?.report)
    historyReadDirectionRef.current = { mode: 'gap_around', messageId: firstVisible.messageId }
    settleInitialTail()
    stickToBottomRef.current = false
    void recoverFromGap(firstVisible.messageId)
  }, [
    historyResyncToken,
    visible,
    historyLoading,
    history.warmRefreshPending,
    history.window?.sourceMessageId,
    gapRecoveryPending,
    hasNewerHistory,
    recoverFromGap,
    loadLatestForGap,
    protectReading,
    snapshot?.messages,
    visibleReadingSource,
    cancelPrepend,
    settleInitialTail,
  ])

  useEffect(() => {
    if (historyLoadingPage || !focusAfterPageRef.current) return
    const direction = focusAfterPageRef.current
    focusAfterPageRef.current = undefined
    if (direction === 'latest' && !hasNewerHistory) {
      const last = residentMessages?.findLast((message) => message.role !== 'system')
      if (last) messageRefs.current.get(last.id)?.focus({ preventScroll: true })
    }
  }, [historyLoadingPage, hasNewerHistory, residentMessages])

  useLayoutEffect(() => {
    const content = transcriptContentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      const transcript = transcriptRef.current
      const list = messageListRef.current
      if (transcript && list)
        setListOffset(
          list.getBoundingClientRect().top -
            transcript.getBoundingClientRect().top +
            transcript.scrollTop,
        )
      if (transcript && !document.hidden && stickToBottomRef.current) {
        transcript.scrollTop = transcript.scrollHeight
        if (transcript.scrollHeight <= transcript.clientHeight + 1) settleInitialTail()
      }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [settleInitialTail])

  useEffect(() => {
    if (!visible || !messageNavigation || dismissedNavigation === messageNavigation)
      return undefined
    if (isNavigationApplied(messageNavigation)) return undefined
    if (messageNavigation.plan) return undefined
    if (history.warmRefreshPending) return undefined
    settleInitialTail()
    cancelPrepend()
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    clearMessagePulse()
    stickToBottomRef.current = false
    scrollIntentRef.current = undefined
    gapRestoreRef.current = undefined
    setRestorationMessageIds([])
    setRestorationPlan(undefined)
    setRestorationReport(undefined)
    if (
      messageNavigation.queuedOperationId &&
      queuedInputId === messageNavigation.queuedOperationId
    ) {
      const dock = queueDockRef.current
      if (!dock) return undefined
      const focusDock = (): void => {
        dock.scrollIntoView({ behavior: 'smooth', block: 'center' })
        pulseMessageTarget(dock)
        markNavigationApplied(messageNavigation)
      }
      const frame = requestAnimationFrame(focusDock)
      return () => cancelAnimationFrame(frame)
    }
    historyReadDirectionRef.current = {
      mode: 'around',
      messageId: messageNavigation.messageId,
      historicalSource: true,
    }
    void ensureMessage(messageNavigation.messageId)
    if (history.window?.sourceMessageId !== messageNavigation.messageId) return undefined
    if (messageNavigation.plan || messageNavigation.report) return undefined
    if (
      navigationMessage &&
      isDelegatedSpecialistMessage(
        navigationMessage,
        navigationMessage.runId ? runsById.get(navigationMessage.runId) : undefined,
      )
    ) {
      const mounted = messageRefs.current.get(messageNavigation.messageId)
      if (!mounted) {
        const index = rows.findIndex(
          (row) =>
            row.message?.id === messageNavigation.messageId ||
            (navigationMessage.runId !== undefined && row.run?.id === navigationMessage.runId) ||
            Boolean(
              row.fanout?.entries.some(
                (entry) =>
                  entry.message?.id === messageNavigation.messageId ||
                  (navigationMessage.runId !== undefined &&
                    entry.run?.id === navigationMessage.runId),
              ),
            ),
        )
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' })
      }
      return undefined
    }
    const message = navigationMessage
      ? messageRefs.current.get(messageNavigation.messageId)
      : undefined
    if (!message && navigationMessage) {
      const index = rows.findIndex((row) => row.message?.id === messageNavigation.messageId)
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' })
      return undefined
    }
    if (message) {
      stickToBottomRef.current = false
      const focus = (): boolean => {
        if (hasProtectedSelection()) return false
        if (
          focusProjectionRange(
            message,
            messageNavigation.startOffset,
            messageNavigation.endOffset,
            { scroll: false },
          )
        ) {
          const transcript = transcriptRef.current
          const range = window.getSelection()?.getRangeAt(0).getBoundingClientRect()
          if (transcript && range) {
            virtualizer.scrollToOffset(
              transcript.scrollTop +
                range.top -
                transcript.getBoundingClientRect().top -
                transcript.clientHeight / 2 +
                range.height / 2,
              { behavior: 'smooth' },
            )
          }
          markNavigationApplied(messageNavigation)
          return true
        }
        if (
          messageNavigation.endOffset <= messageNavigation.startOffset ||
          messageNavigation.textBasis === 'plain-visible-v1'
        ) {
          const transcript = transcriptRef.current
          const rect = message.getBoundingClientRect()
          if (transcript && rect.height > 0) {
            virtualizer.scrollToOffset(
              transcript.scrollTop +
                rect.top -
                transcript.getBoundingClientRect().top -
                transcript.clientHeight / 2 +
                rect.height / 2,
              { behavior: 'smooth' },
            )
          }
          pulseMessageTarget(message)
          markNavigationApplied(messageNavigation)
          return true
        }
        return false
      }
      const frame = focus() ? undefined : requestAnimationFrame(() => void focus())
      return () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
      }
    }
    return undefined
  }, [
    ensureMessage,
    dismissedNavigation,
    hasProtectedSelection,
    messageNavigation,
    queuedInputId,
    history.warmRefreshPending,
    history.window?.sourceMessageId,
    visible,
    navigationMessage,
    mountedRowKeys,
    rows,
    runsById,
    virtualizer,
    cancelPrepend,
    settleInitialTail,
    isNavigationApplied,
    markNavigationApplied,
  ])

  useEffect(() => clearProjectionHighlight, [messageNavigation, dismissedNavigation])

  useEffect(() => {
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    setRestorationMessageIds([])
    clearMessagePulse()
  }, [snapshot?.sessionId])

  useEffect(() => {
    if (!requestedResponse || history.loadingPage || !history.pageError) return
    if (
      !requestedResponse.exitHistoricalSource &&
      rows.some((row) => row.message?.id === requestedResponse.id)
    ) {
      return
    }
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    setRestorationMessageIds([])
    protectReading(undefined)
    clearMessagePulse()
  }, [history.loadingPage, history.pageError, protectReading, requestedResponse, rows])

  useLayoutEffect(() => {
    if (!requestedResponse || !visible) return
    if (requestedResponse.generation !== responseNavGenerationRef.current) {
      setRequestedResponse(undefined)
      return
    }
    if (requestedResponse.exitHistoricalSource && history.window?.sourceMessageId) return
    const index = rows.findIndex((row) => row.message?.id === requestedResponse.id)
    if (index < 0) return
    virtualizer.scrollToIndex(index, { align: requestedResponse.pulse ? 'start' : 'center' })
    const element = messageRefs.current.get(requestedResponse.id)
    if (!element) return
    if (requestedResponse.pulse) {
      pulseMessageTarget(element)
    }
    element.focus({ preventScroll: true })
    setRequestedResponse(undefined)
    setRestorationMessageIds([])
  }, [
    history.window?.sourceMessageId,
    requestedResponse,
    visible,
    rows,
    mountedRowKeys,
    virtualizer,
  ])

  useEffect(() => {
    copyActiveRef.current = true
    return () => {
      copyActiveRef.current = false
      copyRequestGenerationRef.current += 1
      if (copyFeedbackTimerRef.current !== undefined) clearTimeout(copyFeedbackTimerRef.current)
    }
  }, [])

  const copyMessage = useCallback(async (messageId: string, content: string): Promise<void> => {
    const generation = ++copyRequestGenerationRef.current
    if (copyFeedbackTimerRef.current !== undefined) clearTimeout(copyFeedbackTimerRef.current)
    setCopyFeedback({ messageId, result: 'copying' })
    let result: 'copied' | 'failed' = 'copied'
    try {
      await navigator.clipboard.writeText(content)
    } catch {
      result = 'failed'
    }
    if (!copyActiveRef.current || generation !== copyRequestGenerationRef.current) return
    setCopyFeedback({ messageId, result })
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      copyFeedbackTimerRef.current = undefined
      setCopyFeedback(undefined)
    }, 2_000)
  }, [])

  const loadOlder = useCallback(async (): Promise<void> => {
    if (
      snapshot &&
      snapshot.messages.length >= CONVERSATION_WINDOW_MESSAGES &&
      hasProtectedSelection()
    ) {
      return
    }
    if (olderRequestedRef.current || history.loadingPage || !hasOlderHistory) return
    const transcript = transcriptRef.current
    const firstVisible = snapshot?.messages.find((message) => {
      const row = messageRefs.current.get(message.id)
      return (
        row &&
        transcript &&
        row.getBoundingClientRect().bottom > transcript.getBoundingClientRect().top &&
        row.getBoundingClientRect().top < transcript.getBoundingClientRect().bottom
      )
    })
    const element = firstVisible ? messageRefs.current.get(firstVisible.id) : undefined
    if (!firstVisible || !element) return
    olderRequestedRef.current = true
    settleInitialTail()
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    scrollIntentRef.current = undefined
    historyReadDirectionRef.current = 'older'
    stickToBottomRef.current = false
    if (firstVisible && element) {
      prependAnchorRef.current = {
        messageId: firstVisible.id,
        top: element.getBoundingClientRect().top,
        beforeDisplay: conversationWindowStartOrder(history.window!)!,
      }
      setRestorationMessageIds([firstVisible.id])
    }
    try {
      await history.loadOlder()
    } finally {
      olderRequestedRef.current = false
    }
  }, [snapshot, history, hasProtectedSelection, hasOlderHistory, settleInitialTail])

  const retireNavigationForLatest = useCallback((): void => {
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    clearMessagePulse()
    gapRestoreRef.current = undefined
    setRestorationPlan(undefined)
    setRestorationReport(undefined)
    cancelPrepend()
    setRestorationMessageIds([])
    dismissCommentNavigation()
    protectReading(undefined)
    focusAfterPageRef.current = undefined
    scrollIntentRef.current = undefined
    stickToBottomRef.current = true
  }, [cancelPrepend, dismissCommentNavigation, protectReading])

  const loadLatest = useCallback(async (): Promise<void> => {
    retireNavigationForLatest()
    appliedGapResyncRef.current = historyResyncToken
    const currentSelection = window.getSelection()
    if (transcriptRef.current?.contains(currentSelection?.anchorNode ?? null))
      currentSelection?.removeAllRanges()
    setSelectionMessageIds([])
    historyReadDirectionRef.current = 'latest'
    focusAfterPageRef.current = 'latest'
    await history.loadLatest()
  }, [history, historyResyncToken, retireNavigationForLatest])

  const requestOlderAtTop = useCallback(
    (scrollTop: number): void => {
      if (
        visible &&
        !loading &&
        !history.pageError &&
        !history.loadingPage &&
        !gapRecoveryPending &&
        scrollTop < OLDER_HISTORY_SCROLL_THRESHOLD
      )
        void loadOlder()
    },
    [visible, loading, history.pageError, history.loadingPage, gapRecoveryPending, loadOlder],
  )
  useLayoutEffect(() => {
    const intent = scrollIntentRef.current
    const transcript = transcriptRef.current
    if (transcript && (intent === 'older' || (intent === 'drag' && lastScrollRef.current.backward)))
      requestOlderAtTop(transcript.scrollTop)
  }, [virtualRows, requestOlderAtTop])

  const handlePlanReady = useCallback(
    (host: HTMLElement, onApplied?: () => void): (() => void) | undefined => {
      if (!visible || gapRecoveryPending || historyLoading || loading) return undefined
      const reveal = (): boolean => {
        const restore = gapRestoreRef.current
        const content = host.querySelector<HTMLElement>('[data-pact-message-content]')
        if (!content?.isConnected) return false
        const matches = (source: {
          plan?: MessageCommentAnchor['plan']
          report?: MessageCommentAnchor['report']
        }): boolean => {
          if (source.plan) return source.plan.runId === host.dataset.pactPlanRunId
          if (source.report) {
            const actual = reportSelectionSource(host)
            return actual?.runId === source.report.runId
          }
          return false
        }
        if (restore?.selection && matches(restore.selection)) {
          const transcript = transcriptRef.current
          const row =
            restore.plan || restore.report
              ? host.closest<HTMLElement>('.pact-review-card')
              : messageRefs.current.get(restore.messageId)
          if (
            !transcript ||
            !row ||
            !isViewportCommitted(transcript) ||
            Math.abs(row.getBoundingClientRect().top - restore.top) > 2
          )
            return false
          if (
            !focusProjectionRange(
              content,
              restore.selection.startOffset,
              restore.selection.endOffset,
              { scroll: false, highlight: restore.selection.highlight ?? false },
            )
          )
            return false
          gapRestoreRef.current = undefined
          setRestorationMessageIds([])
          setRestorationPlan(undefined)
          setRestorationReport(undefined)
          return true
        }
        if (
          (!messageNavigation?.plan && !messageNavigation?.report) ||
          dismissedNavigation === messageNavigation ||
          isNavigationApplied(messageNavigation)
        )
          return true
        if (
          !matches(messageNavigation) ||
          history.window?.sourceMessageId !== messageNavigation.messageId ||
          hasProtectedSelection()
        )
          return false
        if (
          !focusProjectionRange(
            content,
            messageNavigation.startOffset,
            messageNavigation.endOffset,
            { scroll: false },
          )
        )
          return false
        const transcript = transcriptRef.current
        const range = window.getSelection()?.getRangeAt(0).getBoundingClientRect()
        if (transcript && range)
          virtualizer.scrollToOffset(
            transcript.scrollTop +
              range.top -
              transcript.getBoundingClientRect().top -
              transcript.clientHeight / 2 +
              range.height / 2,
            { behavior: 'smooth' },
          )
        markNavigationApplied(messageNavigation)
        return true
      }
      const frame = requestAnimationFrame(() => {
        if (reveal()) onApplied?.()
      })
      return () => {
        cancelAnimationFrame(frame)
      }
    },
    [
      visible,
      gapRecoveryPending,
      historyLoading,
      loading,
      messageNavigation,
      dismissedNavigation,
      history.window?.sourceMessageId,
      hasProtectedSelection,
      isViewportCommitted,
      virtualizer,
      isNavigationApplied,
      markNavigationApplied,
    ],
  )

  const revealReport =
    messageNavigation && dismissedNavigation !== messageNavigation
      ? messageNavigation.report
      : restorationReport
  const revealReportRequestId =
    messageNavigation && dismissedNavigation !== messageNavigation
      ? messageNavigation.navigationId
      : `restore:${gapRecoveryPending ?? ''}:${gapRestoreRef.current?.messageId ?? ''}`
  const revealReportOffset =
    gapRestoreRef.current?.selection?.startOffset ?? messageNavigation?.startOffset

  const beginDetailRead = useCallback((): void => {
    settleInitialTail()
    stickToBottomRef.current = false
    scrollIntentRef.current = undefined
  }, [settleInitialTail])

  const viewSavedResponse = useCallback(
    (messageId: string): void => {
      settleInitialTail()
      cancelPrepend()
      clearMessagePulse()
      stickToBottomRef.current = false
      scrollIntentRef.current = undefined
      historyReadDirectionRef.current = { mode: 'around', messageId, historicalSource: true }
      setRequestedResponse({
        id: messageId,
        generation: ++responseNavGenerationRef.current,
        pulse: false,
      })
      setRestorationMessageIds([messageId])
      void history.ensureMessage(messageId)
    },
    [cancelPrepend, history, settleInitialTail],
  )

  const syncActiveTimelineAnchor = useCallback(
    (scrollElement: HTMLElement | null): void => {
      if (!scrollElement || rows.length === 0) {
        const next: ConversationTimelineAnchor = { atLatestTail: !hasNewerHistory }
        setActiveTimelineAnchor((prev) =>
          prev.atLatestTail === next.atLatestTail &&
          prev.userMessageId === undefined &&
          prev.sequence === undefined
            ? prev
            : next,
        )
        return
      }
      const atBottom =
        !hasNewerHistory &&
        (stickToBottomRef.current ||
          scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight < 36)
      if (atBottom) {
        setActiveTimelineAnchor((prev) =>
          prev.atLatestTail && prev.userMessageId === undefined && prev.sequence === undefined
            ? prev
            : { atLatestTail: true },
        )
        return
      }
      const items = virtualizer.getVirtualItems()
      const anchorItem =
        items.find(
          (item) => item.end > scrollElement.scrollTop + TIMELINE_ANCHOR_PROBE_OFFSET_PX,
        ) ?? items[0]
      if (!anchorItem) return
      const row = rows[anchorItem.index]
      if (!row) return
      const userMessageId =
        row.message?.role === 'user' && !row.message.workflowHandoff
          ? row.message.id
          : row.postSteerTailRun
            ? (row.postSteerTailRun.steerSummary?.lastInputMessageId ??
              row.postSteerTailRun.userMessageId)
            : row.run
              ? row.run.steerSummary?.lastInputMessageId &&
                row.key.startsWith(`reply:${row.run.steerSummary.lastInputMessageId}:`)
                ? row.run.steerSummary.lastInputMessageId
                : row.run.userMessageId
              : row.fanout
                ? (row.fanout.entries.find((entry) => entry.run)?.run?.userMessageId ??
                  row.fanout.entries.find((entry) => entry.delegation)?.delegation
                    ?.rootUserMessageId)
                : row.preStartDelegation?.rootUserMessageId
      let sequence = row.message?.sequence
      if (sequence === undefined) {
        for (let i = anchorItem.index - 1; i >= 0; i -= 1) {
          if (rows[i]?.message?.sequence !== undefined) {
            sequence = rows[i]!.message!.sequence
            break
          }
        }
      }
      if (sequence === undefined) {
        for (let i = anchorItem.index + 1; i < rows.length; i += 1) {
          if (rows[i]?.message?.sequence !== undefined) {
            sequence = rows[i]!.message!.sequence
            break
          }
        }
      }
      setActiveTimelineAnchor((prev) =>
        !prev.atLatestTail && prev.userMessageId === userMessageId && prev.sequence === sequence
          ? prev
          : { userMessageId, sequence, atLatestTail: false },
      )
    },
    [hasNewerHistory, rows, virtualizer],
  )

  useLayoutEffect(() => {
    if (!visible) return
    syncActiveTimelineAnchor(transcriptRef.current)
  }, [visible, virtualRows, syncActiveTimelineAnchor])

  const jumpToTimelineTurn = useCallback(
    (userMessageId: string): void => {
      if (!snapshot) return
      settleInitialTail()
      cancelPrepend()
      dismissCommentNavigation()
      gapRestoreRef.current = undefined
      setRestorationPlan(undefined)
      setRestorationReport(undefined)
      if (!isProjectionHighlightOwned()) {
        const currentSelection = window.getSelection()
        if (transcriptRef.current?.contains(currentSelection?.anchorNode ?? null)) {
          currentSelection?.removeAllRanges()
        }
        setSelectionMessageIds([])
      }
      stickToBottomRef.current = false
      scrollIntentRef.current = undefined
      historyReadDirectionRef.current = {
        mode: 'around',
        messageId: userMessageId,
        historicalSource: false,
      }
      protectReading(userMessageId)
      setRequestedResponse({
        id: userMessageId,
        generation: ++responseNavGenerationRef.current,
        pulse: true,
        exitHistoricalSource: Boolean(history.window?.sourceMessageId),
      })
      setRestorationMessageIds([userMessageId])
      void history.ensureMessage(userMessageId, { historicalSource: false })
    },
    [cancelPrepend, dismissCommentNavigation, history, protectReading, settleInitialTail, snapshot],
  )

  const handleInputHeightDelta = useCallback(
    (delta: number): void => {
      if (!visible || !stickToBottomRef.current || hasProtectedSelection()) return
      const selection = window.getSelection()
      if (
        selection &&
        !selection.isCollapsed &&
        transcriptRef.current?.contains(selection.anchorNode) &&
        !isProjectionHighlightOwned()
      ) {
        return
      }
      const transcript = transcriptRef.current
      if (!transcript || !Number.isFinite(delta) || Math.abs(delta) <= 0.5) return
      scrollIntentRef.current = undefined
      transcript.scrollTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
    },
    [hasProtectedSelection, visible],
  )

  const resetScrollForSubmit = useCallback((): void => {
    retireNavigationForLatest()
    cancelNavigation?.({ clearReading: true })
    if (hasNewerHistory || history.window?.hasNewer || history.loadingPage || gapRecoveryPending) {
      appliedGapResyncRef.current = historyResyncToken
      historyReadDirectionRef.current = 'latest'
      void history.loadLatest()
    }
  }, [
    cancelNavigation,
    gapRecoveryPending,
    hasNewerHistory,
    history,
    historyResyncToken,
    retireNavigationForLatest,
  ])

  const handleTranscriptFocusCapture = useCallback((event: FocusEvent<HTMLElement>): void => {
    const row = event.target.closest<HTMLElement>('[data-pact-row-key]')
    setFocusedRowKey(row?.dataset.pactRowKey)
  }, [])

  const handleTranscriptBlurCapture = useCallback((event: FocusEvent<HTMLElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget)) setFocusedRowKey(undefined)
  }, [])

  const handleTranscriptPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>): void => {
      settleInitialTail()
      cancelPrepend()
      scrollIntentRef.current =
        event.target === event.currentTarget || event.pointerType === 'touch' ? 'drag' : undefined
    },
    [cancelPrepend, settleInitialTail],
  )

  const handleTranscriptWheel = useCallback(
    (event: WheelEvent<HTMLElement>): void => {
      settleInitialTail()
      cancelPrepend()
      scrollIntentRef.current = event.deltaY < 0 ? 'older' : 'newer'
      if (scrollIntentRef.current === 'older') {
        stickToBottomRef.current = false
        requestOlderAtTop(event.currentTarget.scrollTop)
      }
    },
    [cancelPrepend, requestOlderAtTop, settleInitialTail],
  )

  const handleTranscriptKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.target !== event.currentTarget) return
      settleInitialTail()
      cancelPrepend()
      scrollIntentRef.current =
        event.key === 'Home'
          ? 'start'
          : ['PageUp', 'ArrowUp'].includes(event.key)
            ? 'older'
            : ['End', 'PageDown', 'ArrowDown'].includes(event.key)
              ? 'newer'
              : undefined
      if (scrollIntentRef.current === 'older' || scrollIntentRef.current === 'start') {
        stickToBottomRef.current = false
        requestOlderAtTop(event.currentTarget.scrollTop)
      }
    },
    [cancelPrepend, requestOlderAtTop, settleInitialTail],
  )

  const handleTranscriptScroll = useCallback(
    (event: UIEvent<HTMLElement>): void => {
      const element = event.currentTarget
      const scrollingUp = element.scrollTop < lastScrollRef.current.top
      lastScrollRef.current = { top: element.scrollTop, backward: scrollingUp }
      clearOffscreenOrdinarySelection()
      const intent = scrollIntentRef.current
      if (intent === 'older' || intent === 'start' || (intent === 'drag' && scrollingUp))
        stickToBottomRef.current = false
      else if (intent === 'newer' || intent === 'drag')
        stickToBottomRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < 36
      if (!stickToBottomRef.current) settleInitialTail()
      if (stickToBottomRef.current && !hasProtectedSelection()) {
        protectReading(undefined)
      }
      if ((intent === 'older' || intent === 'start' || intent === 'drag') && scrollingUp)
        requestOlderAtTop(element.scrollTop)
      syncActiveTimelineAnchor(element)
    },
    [
      clearOffscreenOrdinarySelection,
      hasProtectedSelection,
      protectReading,
      requestOlderAtTop,
      settleInitialTail,
      syncActiveTimelineAnchor,
    ],
  )

  const handleRetryHistoryPage = useCallback((): void => {
    const direction = historyReadDirectionRef.current
    if (typeof direction === 'object') {
      if (direction.mode === 'around') {
        if (direction.historicalSource) viewSavedResponse(direction.messageId)
        else jumpToTimelineTurn(direction.messageId)
      } else if (direction.mode === 'gap_around') {
        void history.recoverFromGap(direction.messageId)
      } else {
        void loadLatestForGap()
      }
      return
    }
    if (direction === 'latest') void loadLatest()
    else void loadOlder()
  }, [history, jumpToTimelineTurn, loadLatest, loadLatestForGap, loadOlder, viewSavedResponse])

  const timelineBindings = useMemo<ConversationTimelineBindings>(
    () => ({
      isSideChat,
      visible,
      snapshot,
      history,
      hasNewerHistory,
      activeAnchor: activeTimelineAnchor,
      transcriptRef,
      transcriptContentRef,
      onJumpToTurn: jumpToTimelineTurn,
    }),
    [
      activeTimelineAnchor,
      hasNewerHistory,
      history,
      isSideChat,
      jumpToTimelineTurn,
      snapshot,
      visible,
    ],
  )

  return {
    transcriptRef,
    transcriptContentRef,
    messageListRef,
    queueDockRef,
    listOffset,
    rows,
    transcriptHandoff,
    virtualizer,
    virtualRows,
    measureRow,
    hasOlderHistory,
    hasNewerHistory,
    copyFeedback,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    registerMessageElement,
    copyMessage,
    loadLatest,
    handlePlanReady,
    beginDetailRead,
    viewSavedResponse,
    timelineBindings,
    handleInputHeightDelta,
    resetScrollForSubmit,
    handleTranscriptFocusCapture,
    handleTranscriptBlurCapture,
    handleTranscriptPointerDown,
    handleTranscriptWheel,
    handleTranscriptKeyDown,
    handleTranscriptScroll,
    handleRetryHistoryPage,
  }
}
