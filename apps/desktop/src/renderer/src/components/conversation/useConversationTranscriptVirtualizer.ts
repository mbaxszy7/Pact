import { defaultRangeExtractor, elementScroll, useVirtualizer } from '@tanstack/react-virtual'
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
  type RefObject,
  type UIEvent,
  type WheelEvent,
} from 'react'

import type { AgentRun, ConversationDisplayOrder, MessageCommentAnchor } from '@pact/contracts'

import {
  compareConversationDisplayOrder,
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_WINDOW_MESSAGES,
  conversationMessageOrder,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import {
  buildTranscriptVirtualRange,
  isDelegatedSpecialistMessage,
  OLDER_HISTORY_SCROLL_THRESHOLD,
  TRANSCRIPT_OVERSCAN,
  useTranscriptHandoff,
} from './conversation-view-helpers'
import {
  activitySegmentKey,
  conversationWindowEndOrder,
  conversationWindowStartOrder,
} from './conversation-window'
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
import { projectConversationTranscriptRows } from './transcript-row-projection'
import {
  areVirtualItemsLayoutSynced,
  classifyTranscriptScrollKey,
  computePendingVirtualRowStartDelta,
  computeTranscriptPrefetchThreshold,
  cursorSignature,
  estimateTranscriptRowHeight,
  isEditableScrollKeyTarget,
  ProgrammaticScrollFence,
  resolveTranscriptAnchorElement,
  resolveTranscriptRowTimelineTarget,
  TRANSCRIPT_BOTTOM_STICK_EPSILON_PX,
  TRANSCRIPT_EDGE_SPINNER_DELAY_MS,
  TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_AWAY_MIN_PX,
  TranscriptHeightCache,
  UserScrollGestureTracker,
  type LiveReadingAnchor,
  type PendingSlideCompensation,
} from './transcript-scroll-engine'

const TIMELINE_JUMP_TOP_OFFSET_PX = 28
const TIMELINE_ANCHOR_PROBE_OFFSET_PX = TIMELINE_JUMP_TOP_OFFSET_PX + 12
const TARGET_CONVERGE_MAX_FRAMES = 12
const TARGET_CONVERGE_DEADLINE_MS = 400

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
  readonly transcriptRef: RefObject<HTMLElement | null>
  readonly transcriptContentRef: RefObject<HTMLElement | null>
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
  readonly queueDockRef?: RefObject<HTMLDivElement | null> | undefined
  readonly messageNavigation: ConversationMessageNavigation | undefined
  readonly dismissedNavigation: ConversationMessageNavigation | undefined
  readonly dismissCommentNavigation: () => void
  readonly isNavigationApplied: (navigation: ConversationMessageNavigation) => boolean
  readonly markNavigationApplied: (navigation: ConversationMessageNavigation) => void
}

/**
 * Cohesive hook owning the virtualized transcript rows, width-bucketed height cache,
 * zero-jump bidirectional sliding-window compensation, programmatic scroll fence,
 * streaming follow/detach, pointer-drag selection protection, gap restoration,
 * multi-frame target convergence, and floating pill / edge-loading states.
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
    queueDockRef: externalQueueDockRef,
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
  const fallbackQueueDockRef = useRef<HTMLDivElement>(null)
  const queueDockRef = externalQueueDockRef ?? fallbackQueueDockRef
  const [listOffset, setListOffset] = useState(28)
  const [scrolledAwayFromBottom, setScrolledAwayFromBottom] = useState(false)
  const [nearLoadingEdge, setNearLoadingEdge] = useState<'top' | 'bottom' | undefined>(undefined)
  const [showEdgeLoadingPill, setShowEdgeLoadingPill] = useState<'top' | 'bottom' | undefined>(
    undefined,
  )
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

  const heightCacheRef = useRef(new TranscriptHeightCache())
  const containerWidthRef = useRef(900)
  const scrollFenceRef = useRef(new ProgrammaticScrollFence())
  const scrollKeyStartRef = useRef(false)
  const isPointerSelectingRef = useRef(false)
  const scrollGestureRef = useRef(new UserScrollGestureTracker())
  const olderRequestedRef = useRef(false)
  const newerRequestedRef = useRef(false)
  const wasLoadingPageRef = useRef(false)
  const lastAttemptedNewerCursorRef = useRef<string | undefined>(undefined)
  const lastScrollTopRef = useRef(0)
  const liveAnchorRef = useRef<LiveReadingAnchor | undefined>(undefined)
  const pendingSlideRef = useRef<PendingSlideCompensation | undefined>(undefined)
  const prevRowKeysRef = useRef<readonly string[]>([])
  const prevRowsRef = useRef<readonly ConversationTranscriptRow[]>([])
  const prevMessageMetaRef = useRef(history.window?.messageMeta)
  const prevRunsByIdRef = useRef<ReadonlyMap<string, AgentRun>>(new Map())
  const historyLoadingPageRef = useRef(history.loadingPage)
  const historyWindowRef = useRef(history.window)
  const prevSessionForCacheRef = useRef<string | undefined>(snapshot?.sessionId)
  const userCancelledTargetRef = useRef(false)
  const targetConvergeRafRef = useRef<number | undefined>(undefined)
  const targetConvergeSettledRef = useRef<(() => void) | undefined>(undefined)
  const cancelTargetConvergence = useCallback((): void => {
    userCancelledTargetRef.current = true
    if (targetConvergeRafRef.current !== undefined) {
      cancelAnimationFrame(targetConvergeRafRef.current)
      targetConvergeRafRef.current = undefined
    }
    const onSettled = targetConvergeSettledRef.current
    targetConvergeSettledRef.current = undefined
    onSettled?.()
  }, [])
  useEffect(() => cancelTargetConvergence, [cancelTargetConvergence])
  const historyReadDirectionRef = useRef<
    | 'older'
    | 'newer'
    | 'latest'
    | { readonly mode: 'around'; readonly messageId: string; readonly historicalSource: boolean }
    | { readonly mode: 'gap_latest' }
    | { readonly mode: 'gap_around'; readonly messageId: string }
  >('older')
  const prependAnchorRef = useRef<
    | {
        messageId: string
        rowKey?: string | undefined
        top: number
        beforeDisplay: ConversationDisplayOrder
        passes?: number | undefined
      }
    | undefined
  >(undefined)
  const focusAfterPageRef = useRef<'latest' | undefined>(undefined)
  const messageRefs = useRef(new Map<string, HTMLElement>())
  const messagesRef = useRef(snapshot?.messages)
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

  const tailMessage = snapshot?.messages.at(-1)
  const scrollVersion = `${tailMessage?.id ?? ''}:${tailMessage?.contentRevision ?? 0}:${tailMessage?.content.length ?? 0}:${snapshot?.messages.length ?? 0}:${snapshot?.activities.length ?? 0}:${snapshot?.runs.length ?? 0}:${loading}`
  const residentMessages = snapshot?.messages
  const navigationMessage = messageNavigation
    ? residentMessages?.find((message) => message.id === messageNavigation.messageId)
    : undefined

  const historyLoadingPage = history.loadingPage
  historyLoadingPageRef.current = historyLoadingPage
  historyWindowRef.current = history.window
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

  // Reset per-session caches and transient scroll state on session switch.
  useLayoutEffect(() => {
    if (prevSessionForCacheRef.current === snapshot?.sessionId) return
    prevSessionForCacheRef.current = snapshot?.sessionId
    cancelTargetConvergence()
    heightCacheRef.current.clear()
    liveAnchorRef.current = undefined
    pendingSlideRef.current = undefined
    prependAnchorRef.current = undefined
    lastAttemptedNewerCursorRef.current = undefined
    scrollGestureRef.current.clear()
    scrollKeyStartRef.current = false
    isPointerSelectingRef.current = false
    prevRowKeysRef.current = []
    prevRowsRef.current = []
    prevMessageMetaRef.current = undefined
    prevRunsByIdRef.current = new Map()
    stickToBottomRef.current = true
    scrollFenceRef.current.clear()
    setScrolledAwayFromBottom(false)
    setNearLoadingEdge(undefined)
    setShowEdgeLoadingPill(undefined)
  }, [snapshot?.sessionId, cancelTargetConvergence])

  // Clear A3 zero-progress guard whenever the bottom cursor advances or sourceMessageId releases.
  const currentEndCursorKey = cursorSignature(
    snapshot?.sessionId,
    history.window?.view.observation.incarnation,
    history.window ? conversationWindowEndOrder(history.window) : undefined,
  )
  useEffect(() => {
    if (!history.window?.sourceMessageId || history.pageError) {
      lastAttemptedNewerCursorRef.current = undefined
    } else if (
      lastAttemptedNewerCursorRef.current &&
      currentEndCursorKey &&
      lastAttemptedNewerCursorRef.current !== currentEndCursorKey
    ) {
      lastAttemptedNewerCursorRef.current = undefined
    }
  }, [currentEndCursorKey, history.pageError, history.window?.sourceMessageId])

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
    if (isPointerSelectingRef.current) return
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

  const rows = useMemo<ConversationTranscriptRow[]>(
    () =>
      projectConversationTranscriptRows({
        snapshot,
        messageMeta: history.window?.messageMeta,
        sourceMessageId: history.window?.sourceMessageId,
        runArtifacts: history.window?.runArtifacts,
        activeRun,
        activeRunHasMessage,
        runsById,
        isSideChat,
        workflowRestartPaused,
        hasNewerHistory,
      }),
    [
      snapshot,
      history.window?.messageMeta,
      history.window?.sourceMessageId,
      history.window?.runArtifacts,
      activeRun,
      activeRunHasMessage,
      runsById,
      isSideChat,
      workflowRestartPaused,
      hasNewerHistory,
    ],
  )

  const rowKeySignature = useMemo(() => rows.map((row) => row.key).join('\0'), [rows])
  const rowKeys = useMemo(
    () => (rowKeySignature ? rowKeySignature.split('\0') : []),
    [rowKeySignature],
  )
  const getRowKey = useCallback((index: number) => rowKeys[index]!, [rowKeys])
  const rowsRef = useRef(rows)
  const messageMetaRef = useRef(history.window?.messageMeta)
  const runsByIdRef = useRef(runsById)
  rowsRef.current = rows
  messageMetaRef.current = history.window?.messageMeta
  runsByIdRef.current = runsById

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
  const needsInitialTailRange = Boolean(
    snapshot?.sessionId &&
    rows.length > 0 &&
    initialTailSettledForSession !== snapshot.sessionId &&
    !hasExplicitNavigation,
  )

  const estimateRowSize = useCallback((index: number): number => {
    const row = rowsRef.current[index]
    if (!row) return 120
    const cached = heightCacheRef.current.get(row.key)
    if (cached !== undefined) return cached
    return estimateTranscriptRowHeight(
      row,
      messageMetaRef.current,
      runsByIdRef.current,
      containerWidthRef.current,
    )
  }, [])

  // oxlint-disable-next-line react/incompatible-library -- The transcript viewport owner consumes this mutable instance directly, never through memoized props.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => transcriptRef.current,
    estimateSize: estimateRowSize,
    getItemKey: getRowKey,
    overscan: TRANSCRIPT_OVERSCAN,
    useFlushSync: false,
    measureElement: (element, entry, instance) => {
      instance?.getTotalSize?.()
      const height = entry?.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height
      const rowKey = element instanceof HTMLElement ? element.dataset.pactRowKey : undefined
      if (rowKey && height > 0) {
        heightCacheRef.current.set(rowKey, height)
      }
      return height
    },
    scrollToFn: (offset, canSmooth, instance) => {
      const el = instance.scrollElement
      const maxScroll = el ? Math.max(0, el.scrollHeight - el.clientHeight) : offset
      const clampedTarget = Math.max(0, Math.min(offset + (canSmooth.adjustments ?? 0), maxScroll))
      if (canSmooth.behavior === 'smooth' && el) {
        scrollFenceRef.current.markSmooth(el.scrollTop, clampedTarget)
      } else {
        scrollFenceRef.current.mark(clampedTarget)
      }
      elementScroll(offset, canSmooth, instance)
    },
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
  const virtualizerRef = useRef(virtualizer)
  virtualizerRef.current = virtualizer

  const windowStartOrder = history.window ? conversationWindowStartOrder(history.window) : undefined
  const isPrependCommitting = Boolean(
    prependAnchorRef.current &&
    windowStartOrder &&
    compareConversationDisplayOrder(windowStartOrder, prependAnchorRef.current.beforeDisplay) < 0,
  )

  // Migrate virtualizer.scrollOffset synchronously when rows shift above the reading anchor
  // (head prepend on loadOlder or head eviction on loadNewer / live patch) so visible rows stay mounted.
  const prevRowKeys = prevRowKeysRef.current
  if (
    prevRowKeys.length > 0 &&
    rowKeys.length > 0 &&
    prevRowKeys !== rowKeys &&
    !stickToBottomRef.current &&
    !requestedResponse &&
    !gapRestoreRef.current
  ) {
    const anchor = liveAnchorRef.current
    const anchorKey = anchor?.rowKey ?? prependAnchorRef.current?.rowKey
    const anchorMessageId = anchor?.messageId ?? prependAnchorRef.current?.messageId
    const oldIdx = anchorKey ? prevRowKeys.indexOf(anchorKey) : (anchor?.rowIndex ?? -1)
    let newIdx = anchorKey ? rowKeys.indexOf(anchorKey) : -1
    if (newIdx < 0 && anchorMessageId) {
      newIdx = rows.findIndex((row) => row.message?.id === anchorMessageId)
    }
    if (oldIdx >= 0 && newIdx >= 0 && newIdx !== oldIdx) {
      const prevRows = prevRowsRef.current
      let deltaPx = 0
      if (newIdx > oldIdx) {
        // Prepended rows above anchor: estimate added prefix height.
        for (let i = 0; i < newIdx - oldIdx; i += 1) {
          const added = rows[i]
          if (!added) continue
          deltaPx +=
            heightCacheRef.current.get(added.key) ??
            estimateTranscriptRowHeight(
              added,
              history.window?.messageMeta,
              runsById,
              containerWidthRef.current,
            )
        }
      } else {
        // Head eviction above anchor: subtract removed prefix height using cached measurements
        // and the pre-eviction metadata/run maps before they are replaced.
        for (let i = 0; i < oldIdx - newIdx; i += 1) {
          const removed = prevRows[i]
          if (!removed) continue
          const cachedMeasurement =
            virtualizer.measurementsCache[i]?.key === removed.key
              ? virtualizer.measurementsCache[i]?.size
              : undefined
          deltaPx -=
            cachedMeasurement ??
            virtualizer.itemSizeCache.get(removed.key) ??
            heightCacheRef.current.get(removed.key) ??
            estimateTranscriptRowHeight(
              removed,
              prevMessageMetaRef.current,
              prevRunsByIdRef.current,
              containerWidthRef.current,
            )
        }
      }
      if (deltaPx !== 0 && virtualizer.scrollOffset != null) {
        const nextOffset = Math.max(0, virtualizer.scrollOffset + deltaPx)
        virtualizer.scrollOffset = nextOffset
        if (anchor && !isPrependCommitting) {
          pendingSlideRef.current = {
            rowKey: rowKeys[newIdx]!,
            messageId: anchorMessageId,
            expectedClientTop: anchor.clientTop,
            expectedOffsetFromViewportTop: anchor.offsetFromViewportTop,
          }
        }
      }
    }
  }
  prevRowKeysRef.current = rowKeys
  prevRowsRef.current = rows
  prevMessageMetaRef.current = history.window?.messageMeta
  prevRunsByIdRef.current = runsById

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
    if (scrollKeyStartRef.current || pendingSlideRef.current || isPrependCommitting) return false
    const top = transcriptRef.current?.scrollTop ?? instance.scrollOffset ?? 0
    const shouldAdjust = instance.itemSizeCache.has(item.key) ? item.end <= top : item.start < top
    if (shouldAdjust) {
      const el = transcriptRef.current
      const maxScroll = el ? Math.max(0, el.scrollHeight - el.clientHeight) : top + delta
      scrollFenceRef.current.mark(Math.max(0, Math.min(top + delta, maxScroll)))
    }
    return shouldAdjust
  }
  const virtualRows = virtualizer.getVirtualItems()
  const virtualRowsRef = useRef(virtualRows)
  virtualRowsRef.current = virtualRows

  // Move initial tail settlement out of render body into useLayoutEffect.
  useLayoutEffect(() => {
    const id = snapshot?.sessionId
    if (!id || initialTailSettledForSession === id) return
    if (hasExplicitNavigation || (needsInitialTailRange && (virtualizer.scrollOffset ?? 0) > 0)) {
      setInitialTailSettledForSession(id)
    }
  }, [
    snapshot?.sessionId,
    initialTailSettledForSession,
    hasExplicitNavigation,
    needsInitialTailRange,
    virtualizer.scrollOffset,
  ])

  const writeScrollTop = useCallback((element: HTMLElement, nextTop: number): void => {
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    const clamped = Math.max(0, Math.min(nextTop, maxScroll))
    element.scrollTop = clamped
    scrollFenceRef.current.mark(element.scrollTop)
    lastScrollTopRef.current = element.scrollTop
  }, [])

  const scrollToOffsetFenced = useCallback(
    (offset: number, scrollOptions?: { readonly behavior?: 'auto' | 'smooth' }): void => {
      const el = transcriptRef.current
      const maxScroll = el ? Math.max(0, el.scrollHeight - el.clientHeight) : offset
      const clamped = Math.max(0, Math.min(offset, maxScroll))
      if (scrollOptions?.behavior === 'smooth' && el) {
        scrollFenceRef.current.markSmooth(el.scrollTop, clamped)
      } else {
        scrollFenceRef.current.mark(clamped)
      }
      virtualizerRef.current.scrollToOffset(clamped, scrollOptions)
      if (el) {
        lastScrollTopRef.current = el.scrollTop
      }
    },
    [],
  )

  const scrollToIndexFenced = useCallback(
    (
      index: number,
      scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
    ): void => {
      const estimated = virtualizerRef.current.getOffsetForIndex(index, scrollOptions?.align)?.[0]
      if (estimated !== undefined) {
        scrollToOffsetFenced(estimated)
        return
      }
      const el = transcriptRef.current
      if (el) scrollFenceRef.current.mark(el.scrollTop)
      virtualizerRef.current.scrollToIndex(index, scrollOptions)
      if (el) lastScrollTopRef.current = el.scrollTop
    },
    [scrollToOffsetFenced],
  )

  const isViewportCommitted = useCallback((transcript: HTMLElement): boolean => {
    const v = virtualizerRef.current
    return (
      Math.abs((v.scrollOffset ?? 0) - transcript.scrollTop) <= 1 &&
      areVirtualItemsLayoutSynced(virtualRowsRef.current, v.getVirtualItems())
    )
  }, [])
  const mountedRowKeys = virtualRows.map((row) => row.key).join(':')
  const virtualLayoutSignature = virtualRows
    .map((row) => `${row.key}@${row.start}:${row.size}`)
    .join('|')
  const retainedRowKeys = useMemo(() => new Set(rowKeys), [rowKeys])
  const pruneMeasurements = useCallback(() => {
    const v = virtualizerRef.current
    for (const key of v.itemSizeCache.keys()) {
      if (!retainedRowKeys.has(String(key))) v.itemSizeCache.delete(key)
    }
  }, [retainedRowKeys])

  // 100% referentially stable ref callback: never detaches/re-attaches across row updates.
  const measureRow = useCallback((element: HTMLLIElement | null) => {
    const v = virtualizerRef.current
    if (!v) return
    v.measureElement(element)
    if (element) {
      const rowKey = element.dataset.pactRowKey
      if (rowKey) {
        const measured = v.itemSizeCache.get(rowKey)
        if (measured && measured > 0) {
          heightCacheRef.current.set(rowKey, measured)
        }
      }
    }
  }, [])

  useLayoutEffect(() => {
    pruneMeasurements()
  }, [pruneMeasurements])

  const captureLiveReadingAnchor = useCallback((scrollElement: HTMLElement | null): void => {
    if (!scrollElement) return
    const list = messageListRef.current
    if (!list) return
    const viewportTop = scrollElement.getBoundingClientRect().top
    const viewportBottom = scrollElement.getBoundingClientRect().bottom
    for (const child of list.children) {
      if (!(child instanceof HTMLElement)) continue
      const rowKey = child.dataset.pactRowKey
      if (!rowKey) continue
      const rect = child.getBoundingClientRect()
      if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue
      const index = Number(child.dataset.index)
      const row = Number.isFinite(index) ? rowsRef.current[index] : undefined
      liveAnchorRef.current = {
        rowKey,
        messageId: row?.message?.id,
        rowIndex: Number.isFinite(index) ? index : -1,
        offsetFromViewportTop: rect.top - viewportTop,
        clientTop: rect.top,
      }
      return
    }
  }, [])

  // Pre-paint synchronous measurement + exact scrollTop compensation on head eviction / window slide.
  useLayoutEffect(() => {
    const list = messageListRef.current
    const transcript = transcriptRef.current
    if (!list || !transcript) return
    const v = virtualizerRef.current
    for (const child of list.children) {
      if (!(child instanceof HTMLLIElement) || !child.dataset.pactRowKey) continue
      const rowKey = child.dataset.pactRowKey
      if (!v.itemSizeCache.has(rowKey)) {
        const measured =
          v.options.measureElement?.(child, undefined, v) ?? child.getBoundingClientRect().height
        if (measured > 0) {
          heightCacheRef.current.set(rowKey, measured)
          const idx = Number(child.dataset.index)
          if (Number.isFinite(idx) && idx >= 0 && idx < rows.length) {
            v.getTotalSize?.()
            v.resizeItem(idx, measured)
          }
        }
      }
    }
    const pending = pendingSlideRef.current
    if (pending && !stickToBottomRef.current) {
      v.getTotalSize()
      const layoutSynced = areVirtualItemsLayoutSynced(virtualRowsRef.current, v.getVirtualItems())
      const anchorEl = resolveTranscriptAnchorElement(
        messageRefs.current,
        list,
        pending.messageId,
        pending.rowKey,
      )
      if (anchorEl) {
        const pendingDelta = computePendingVirtualRowStartDelta(
          anchorEl,
          virtualRowsRef.current,
          v.measurementsCache,
        )
        const delta =
          anchorEl.getBoundingClientRect().top + pendingDelta - pending.expectedClientTop
        if (Math.abs(delta) > 0.5) {
          writeScrollTop(transcript, transcript.scrollTop + delta)
        }
        const nextPasses = (pending.passes ?? 0) + 1
        if (layoutSynced || nextPasses >= 3) {
          pendingSlideRef.current = undefined
        } else {
          const nextPending = { ...pending, passes: nextPasses }
          pendingSlideRef.current = nextPending
          requestAnimationFrame(() => {
            if (pendingSlideRef.current === nextPending) pendingSlideRef.current = undefined
          })
        }
      } else {
        pendingSlideRef.current = undefined
        const fallbackIdx = rows.findIndex(
          (row) =>
            row.key === pending.rowKey ||
            (pending.messageId != null && row.message?.id === pending.messageId),
        )
        if (fallbackIdx >= 0) {
          scrollToIndexFenced(fallbackIdx, { align: 'start' })
        }
      }
    }
    if (!stickToBottomRef.current && !isPrependCommitting && !pendingSlideRef.current) {
      captureLiveReadingAnchor(transcript)
    }
  }, [
    rows,
    virtualLayoutSignature,
    isPrependCommitting,
    captureLiveReadingAnchor,
    scrollToIndexFenced,
    writeScrollTop,
  ])

  const cancelPrepend = useCallback(() => {
    if (!prependAnchorRef.current) return
    prependAnchorRef.current = undefined
    setRestorationMessageIds([])
  }, [])

  // Pointer-drag selection & scrollbar/touch gesture release listeners.
  useEffect(() => {
    const onPointerUp = (): void => {
      isPointerSelectingRef.current = false
      scrollGestureRef.current.onPointerRelease('up')
    }
    const onPointerCancel = (): void => {
      isPointerSelectingRef.current = false
      scrollGestureRef.current.onPointerRelease('cancel')
    }
    const onBlur = (): void => {
      isPointerSelectingRef.current = false
      scrollGestureRef.current.onPointerRelease('blur')
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  // Delayed subtle edge loading indicator (180ms) only when parked near top/bottom edge during load.
  useEffect(() => {
    if (!historyLoadingPage || !nearLoadingEdge) {
      setShowEdgeLoadingPill(undefined)
      return undefined
    }
    const timer = window.setTimeout(() => {
      setShowEdgeLoadingPill(nearLoadingEdge)
    }, TRANSCRIPT_EDGE_SPINNER_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [historyLoadingPage, nearLoadingEdge])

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
        scrollGestureRef.current.clear()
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
    if (visible && scrollVersion && element && stickToBottomRef.current) {
      writeScrollTop(element, element.scrollHeight)
    }
  }, [scrollVersion, visible, mountedRowKeys, writeScrollTop])

  useLayoutEffect(() => {
    if (wasVisibleRef.current === visible) return
    wasVisibleRef.current = visible
    if (visible) return
    cancelPrepend()
    scrollGestureRef.current.clear()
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
  }, [
    cancelNavigation,
    protectReading,
    snapshot?.messages,
    visible,
    cancelPrepend,
    visibleReadingSource,
  ])

  // Prepend anchor stabilization after loadOlder inserts older messages at the head.
  // Compensates once using the latest pre-commit anchor position and clears immediately
  // so ongoing wheel momentum or keyboard scrolling is never yanked back (F3).
  useLayoutEffect(() => {
    if (!residentMessages) return
    const anchor = prependAnchorRef.current
    if (!anchor) return
    const oldest = history.window ? conversationWindowStartOrder(history.window) : undefined
    if (!oldest || compareConversationDisplayOrder(oldest, anchor.beforeDisplay) >= 0) return
    const transcript = transcriptRef.current
    if (!transcript) {
      prependAnchorRef.current = undefined
      setRestorationMessageIds([])
      return
    }
    const v = virtualizerRef.current
    v.getTotalSize()
    const layoutSynced = areVirtualItemsLayoutSynced(virtualRowsRef.current, v.getVirtualItems())
    const isInitialPass = (anchor.passes ?? 0) === 0
    const latestAnchor = isInitialPass ? liveAnchorRef.current : undefined
    const latestElement = latestAnchor
      ? resolveTranscriptAnchorElement(
          messageRefs.current,
          messageListRef.current,
          latestAnchor.messageId,
          latestAnchor.rowKey,
        )
      : undefined
    const lockedElement = resolveTranscriptAnchorElement(
      messageRefs.current,
      messageListRef.current,
      anchor.messageId,
      anchor.rowKey,
    )
    const targetElement = latestElement ?? lockedElement
    const expectedTop = latestElement && latestAnchor ? latestAnchor.clientTop : anchor.top
    if (!targetElement) {
      const index = rows.findIndex(
        (row) =>
          (latestAnchor?.rowKey != null && row.key === latestAnchor.rowKey) ||
          (anchor.rowKey != null && row.key === anchor.rowKey) ||
          row.message?.id === anchor.messageId,
      )
      if (index >= 0) scrollToIndexFenced(index, { align: 'start' })
      prependAnchorRef.current = undefined
      setRestorationMessageIds([])
      return
    }
    const pendingDelta = computePendingVirtualRowStartDelta(
      targetElement,
      virtualRowsRef.current,
      v.measurementsCache,
    )
    const delta = targetElement.getBoundingClientRect().top + pendingDelta - expectedTop
    if (Math.abs(delta) > 0.5) {
      writeScrollTop(transcript, transcript.scrollTop + delta)
    }
    const nextPasses = (anchor.passes ?? 0) + 1
    if (layoutSynced || nextPasses >= 3) {
      prependAnchorRef.current = undefined
      setRestorationMessageIds([])
      captureLiveReadingAnchor(transcript)
    } else {
      const nextAnchor = {
        ...anchor,
        messageId:
          latestElement && latestAnchor?.messageId ? latestAnchor.messageId : anchor.messageId,
        rowKey: latestElement && latestAnchor?.rowKey ? latestAnchor.rowKey : anchor.rowKey,
        top: expectedTop,
        passes: nextPasses,
      }
      prependAnchorRef.current = nextAnchor
      requestAnimationFrame(() => {
        if (prependAnchorRef.current === nextAnchor) {
          prependAnchorRef.current = undefined
          setRestorationMessageIds([])
        }
      })
    }
  }, [
    residentMessages,
    history.window,
    rows,
    virtualLayoutSignature,
    scrollToIndexFenced,
    writeScrollTop,
    captureLiveReadingAnchor,
  ])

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
    scrollGestureRef.current.clear()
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
        scrollToIndexFenced(index, { align: 'start' })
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
      writeScrollTop(transcript, transcript.scrollHeight)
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
        scrollToIndexFenced(index, { align: 'start' })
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
    scrollToOffsetFenced(transcript.scrollTop + message.getBoundingClientRect().top - restore.top)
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
    virtualRows,
    isViewportCommitted,
    messageNavigation,
    scrollToIndexFenced,
    scrollToOffsetFenced,
    writeScrollTop,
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
    scrollGestureRef.current.clear()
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
      if (transcript) writeScrollTop(transcript, transcript.scrollHeight)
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
    writeScrollTop,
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

  // Track container width bucket changes, rounded listOffset, and stick-to-bottom pin on resize.
  useLayoutEffect(() => {
    const content = transcriptContentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const transcript = transcriptRef.current
      const list = messageListRef.current
      const nextWidth = entries[0]?.contentRect.width ?? content.clientWidth
      if (nextWidth > 0) {
        containerWidthRef.current = nextWidth
        if (heightCacheRef.current.syncWidth(nextWidth)) {
          virtualizerRef.current.measure()
        }
      }
      if (transcript && list) {
        const nextOffset = Math.round(
          list.getBoundingClientRect().top -
            transcript.getBoundingClientRect().top +
            transcript.scrollTop,
        )
        setListOffset((prev) => (Math.abs(nextOffset - prev) >= 1 ? nextOffset : prev))
      }
      if (transcript && !document.hidden && stickToBottomRef.current) {
        writeScrollTop(transcript, transcript.scrollHeight)
        if (transcript.scrollHeight <= transcript.clientHeight + 1) settleInitialTail()
      }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [settleInitialTail, writeScrollTop])

  // Multi-frame convergence for Turn Timeline, comment quotes, and saved-response jumps owned by
  // targetConvergeRafRef (cancelled immediately by user scroll/wheel/key/session switch).
  const startRectTargetConvergence = useCallback(
    (
      getTargetRect: () => DOMRect | undefined,
      targetGen: number,
      align: 'start' | 'center',
      onSettled?: () => void,
    ): void => {
      cancelTargetConvergence()
      userCancelledTargetRef.current = false
      const transcript = transcriptRef.current
      if (!transcript) {
        onSettled?.()
        return
      }
      targetConvergeSettledRef.current = onSettled
      const finish = (): void => {
        const cb = targetConvergeSettledRef.current
        targetConvergeSettledRef.current = undefined
        cb?.()
      }
      const startedAt = performance.now()
      let frames = 0
      let settledFrames = 0
      const converge = (): void => {
        targetConvergeRafRef.current = undefined
        if (responseNavGenerationRef.current !== targetGen) {
          targetConvergeSettledRef.current = undefined
          return
        }
        if (
          userCancelledTargetRef.current ||
          frames >= TARGET_CONVERGE_MAX_FRAMES ||
          performance.now() - startedAt > TARGET_CONVERGE_DEADLINE_MS
        ) {
          finish()
          return
        }
        frames += 1
        const elRect = getTargetRect()
        const vpRect = transcript.getBoundingClientRect()
        if (!elRect || (elRect.height <= 0 && elRect.width <= 0) || vpRect.height <= 0) {
          finish()
          return
        }
        const desiredTop =
          align === 'start' || elRect.height > vpRect.height
            ? vpRect.top + TIMELINE_JUMP_TOP_OFFSET_PX
            : vpRect.top + Math.max(0, (vpRect.height - elRect.height) / 2)
        const drift = elRect.top - desiredTop
        const maxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
        const nextTop = Math.max(0, Math.min(maxScroll, transcript.scrollTop + drift))
        if (Math.abs(drift) > 2 && Math.abs(nextTop - transcript.scrollTop) > 1) {
          settledFrames = 0
          writeScrollTop(transcript, nextTop)
          targetConvergeRafRef.current = requestAnimationFrame(converge)
          return
        }
        // Require >=2 consecutive settled frames so ResizeObserver notifications flushed after
        // Frame 1 rAF are still caught before terminating convergence.
        settledFrames += 1
        if (settledFrames < 2) {
          targetConvergeRafRef.current = requestAnimationFrame(converge)
          return
        }
        finish()
      }
      targetConvergeRafRef.current = requestAnimationFrame(converge)
    },
    [cancelTargetConvergence, writeScrollTop],
  )

  const startTargetConvergence = useCallback(
    (
      targetId: string,
      targetGen: number,
      align: 'start' | 'center',
      onSettled?: () => void,
    ): void => {
      startRectTargetConvergence(
        () => {
          const el = messageRefs.current.get(targetId)
          return el?.isConnected ? el.getBoundingClientRect() : undefined
        },
        targetGen,
        align,
        onSettled,
      )
    },
    [startRectTargetConvergence],
  )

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
    scrollGestureRef.current.clear()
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
        if (index >= 0) scrollToIndexFenced(index, { align: 'center' })
      }
      return undefined
    }
    const message = navigationMessage
      ? messageRefs.current.get(messageNavigation.messageId)
      : undefined
    if (!message && navigationMessage) {
      const index = rows.findIndex((row) => row.message?.id === messageNavigation.messageId)
      if (index >= 0) scrollToIndexFenced(index, { align: 'center' })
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
            scrollToOffsetFenced(
              transcript.scrollTop +
                range.top -
                transcript.getBoundingClientRect().top -
                transcript.clientHeight / 2 +
                range.height / 2,
            )
            const navGen = ++responseNavGenerationRef.current
            startRectTargetConvergence(
              () => {
                const selection = window.getSelection()
                if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
                  return selection.getRangeAt(0).getBoundingClientRect()
                }
                return message.isConnected ? message.getBoundingClientRect() : undefined
              },
              navGen,
              'center',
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
            scrollToOffsetFenced(
              transcript.scrollTop +
                rect.top -
                transcript.getBoundingClientRect().top -
                transcript.clientHeight / 2 +
                rect.height / 2,
            )
            const navGen = ++responseNavGenerationRef.current
            startRectTargetConvergence(
              () => (message.isConnected ? message.getBoundingClientRect() : undefined),
              navGen,
              'center',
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
    queueDockRef,
    history.warmRefreshPending,
    history.window?.sourceMessageId,
    visible,
    navigationMessage,
    mountedRowKeys,
    rows,
    runsById,
    cancelPrepend,
    settleInitialTail,
    isNavigationApplied,
    markNavigationApplied,
    scrollToIndexFenced,
    scrollToOffsetFenced,
    startRectTargetConvergence,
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
    const align = requestedResponse.pulse ? 'start' : 'center'
    scrollToIndexFenced(index, { align })
    const element = messageRefs.current.get(requestedResponse.id)
    if (!element) return
    if (requestedResponse.pulse) {
      pulseMessageTarget(element)
    }
    element.focus({ preventScroll: true })
    const targetId = requestedResponse.id
    const targetGen = requestedResponse.generation
    setRequestedResponse(undefined)
    startTargetConvergence(targetId, targetGen, align, () => {
      if (responseNavGenerationRef.current === targetGen) {
        setRestorationMessageIds((cur) => (cur.length === 1 && cur[0] === targetId ? [] : cur))
      }
    })
  }, [
    history.window?.sourceMessageId,
    requestedResponse,
    visible,
    rows,
    mountedRowKeys,
    scrollToIndexFenced,
    startTargetConvergence,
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
    const startOrder = history.window ? conversationWindowStartOrder(history.window) : undefined
    if (!startOrder) return
    olderRequestedRef.current = true
    settleInitialTail()
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    historyReadDirectionRef.current = 'older'
    stickToBottomRef.current = false
    const matchingRow = rowsRef.current.find((row) => row.message?.id === firstVisible.id)
    const anchorToken = {
      messageId: firstVisible.id,
      rowKey: matchingRow?.key,
      top: element.getBoundingClientRect().top,
      beforeDisplay: startOrder,
    }
    prependAnchorRef.current = anchorToken
    setRestorationMessageIds([firstVisible.id])
    try {
      await history.loadOlder()
    } catch {
      if (prependAnchorRef.current === anchorToken) {
        prependAnchorRef.current = undefined
        setRestorationMessageIds([])
      }
    } finally {
      olderRequestedRef.current = false
      queueMicrotask(() => {
        if (prependAnchorRef.current !== anchorToken || historyLoadingPageRef.current) return
        const oldest = historyWindowRef.current
          ? conversationWindowStartOrder(historyWindowRef.current)
          : undefined
        if (!oldest || compareConversationDisplayOrder(oldest, anchorToken.beforeDisplay) >= 0) {
          prependAnchorRef.current = undefined
          setRestorationMessageIds([])
        }
      })
    }
  }, [snapshot, history, hasProtectedSelection, hasOlderHistory, settleInitialTail])

  // Clear prependAnchorRef if an older page fetch finishes with an error or zero progress (F3).
  useEffect(() => {
    const wasLoading = wasLoadingPageRef.current
    wasLoadingPageRef.current = historyLoadingPage
    if (historyLoadingPage || !prependAnchorRef.current) return
    const anchor = prependAnchorRef.current
    const oldest = history.window ? conversationWindowStartOrder(history.window) : undefined
    const didNotAdvance =
      !oldest || compareConversationDisplayOrder(oldest, anchor.beforeDisplay) >= 0
    if (history.pageError || (wasLoading && didNotAdvance)) {
      prependAnchorRef.current = undefined
      setRestorationMessageIds([])
    }
  }, [historyLoadingPage, history.pageError, history.window])

  const loadNewer = useCallback(async (): Promise<void> => {
    if (!history.loadNewer || newerRequestedRef.current || history.loadingPage || !hasNewerHistory)
      return
    if (
      snapshot &&
      snapshot.messages.length >= CONVERSATION_WINDOW_MESSAGES &&
      hasProtectedSelection()
    ) {
      return
    }
    const cursorKey = cursorSignature(
      snapshot?.sessionId,
      history.window?.view.observation.incarnation,
      history.window ? conversationWindowEndOrder(history.window) : undefined,
    )
    // Advisory A3 guard: avoid zero-progress loadNewer loops when a pinned sourceMessageId blocks tail advance.
    if (
      history.window?.sourceMessageId &&
      cursorKey &&
      lastAttemptedNewerCursorRef.current === cursorKey
    ) {
      return
    }
    newerRequestedRef.current = true
    lastAttemptedNewerCursorRef.current = cursorKey
    captureLiveReadingAnchor(transcriptRef.current)
    settleInitialTail()
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    historyReadDirectionRef.current = 'newer'
    try {
      await history.loadNewer()
    } finally {
      newerRequestedRef.current = false
    }
  }, [
    captureLiveReadingAnchor,
    hasNewerHistory,
    hasProtectedSelection,
    history,
    settleInitialTail,
    snapshot,
  ])

  const retireNavigationForLatest = useCallback((): void => {
    userCancelledTargetRef.current = true
    responseNavGenerationRef.current += 1
    setRequestedResponse(undefined)
    clearMessagePulse()
    gapRestoreRef.current = undefined
    pendingSlideRef.current = undefined
    lastAttemptedNewerCursorRef.current = undefined
    setRestorationPlan(undefined)
    setRestorationReport(undefined)
    cancelPrepend()
    setRestorationMessageIds([])
    dismissCommentNavigation()
    protectReading(undefined)
    focusAfterPageRef.current = undefined
    scrollGestureRef.current.clear()
    stickToBottomRef.current = true
    setScrolledAwayFromBottom(false)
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

  const scrollToBottom = useCallback((): void => {
    const transcript = transcriptRef.current
    if (!transcript) return
    cancelTargetConvergence()
    settleInitialTail()
    stickToBottomRef.current = true
    scrollGestureRef.current.clear()
    setScrolledAwayFromBottom(false)
    protectReading(undefined)
    const targetTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
    if (typeof transcript.scrollTo === 'function') {
      try {
        scrollFenceRef.current.markSmooth(transcript.scrollTop, targetTop)
        transcript.scrollTo({ top: targetTop, behavior: 'smooth' })
        return
      } catch {
        // Fallback below for environments without ScrollToOptions support.
      }
    }
    writeScrollTop(transcript, targetTop)
  }, [cancelTargetConvergence, protectReading, settleInitialTail, writeScrollTop])

  const maybePrefetchHistory = useCallback(
    (element: HTMLElement, direction: 'older' | 'newer' | 'either'): void => {
      if (!visible || loading || history.pageError || history.loadingPage || gapRecoveryPending)
        return
      const prefetchThreshold = computeTranscriptPrefetchThreshold(
        element.clientHeight,
        element.scrollHeight,
        OLDER_HISTORY_SCROLL_THRESHOLD,
      )
      const distanceFromBottom = Math.max(
        0,
        element.scrollHeight - element.scrollTop - element.clientHeight,
      )
      if (
        (direction === 'older' || direction === 'either') &&
        hasOlderHistory &&
        element.scrollTop < prefetchThreshold
      ) {
        void loadOlder()
        return
      }
      if (
        (direction === 'newer' || direction === 'either') &&
        hasNewerHistory &&
        history.loadNewer &&
        distanceFromBottom < prefetchThreshold
      ) {
        void loadNewer()
      }
    },
    [
      visible,
      loading,
      history.pageError,
      history.loadingPage,
      history.loadNewer,
      gapRecoveryPending,
      hasOlderHistory,
      hasNewerHistory,
      loadOlder,
      loadNewer,
    ],
  )

  // Re-evaluate edge prefetch after virtualRows commits (critical after fast fling,
  // scrollbar drag, Home/End, or programmatic scrollTop jumps where new top/bottom rows mount 1 frame later).
  useLayoutEffect(() => {
    const transcript = transcriptRef.current
    const dir = scrollGestureRef.current.activeDirection()
    if (!transcript || !dir || stickToBottomRef.current) return
    maybePrefetchHistory(transcript, dir)
  }, [virtualRows, historyLoadingPage, maybePrefetchHistory])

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
        if (transcript && range) {
          scrollToOffsetFenced(
            transcript.scrollTop +
              range.top -
              transcript.getBoundingClientRect().top -
              transcript.clientHeight / 2 +
              range.height / 2,
          )
          const navGen = ++responseNavGenerationRef.current
          startRectTargetConvergence(
            () => {
              const selection = window.getSelection()
              if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
                return selection.getRangeAt(0).getBoundingClientRect()
              }
              return content.isConnected ? content.getBoundingClientRect() : undefined
            },
            navGen,
            'center',
          )
        }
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
      isNavigationApplied,
      markNavigationApplied,
      scrollToOffsetFenced,
      startRectTargetConvergence,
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
    scrollGestureRef.current.clear()
  }, [settleInitialTail])

  const viewSavedResponse = useCallback(
    (messageId: string): void => {
      settleInitialTail()
      cancelPrepend()
      clearMessagePulse()
      stickToBottomRef.current = false
      scrollGestureRef.current.clear()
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
      const items = virtualizerRef.current.getVirtualItems()
      const anchorItem =
        items.find(
          (item) => item.end > scrollElement.scrollTop + TIMELINE_ANCHOR_PROBE_OFFSET_PX,
        ) ?? items[0]
      if (!anchorItem) return
      const target = resolveTranscriptRowTimelineTarget(rows, anchorItem.index)
      if (!target) return
      const { userMessageId, sequence } = target
      setActiveTimelineAnchor((prev) =>
        !prev.atLatestTail && prev.userMessageId === userMessageId && prev.sequence === sequence
          ? prev
          : { userMessageId, sequence, atLatestTail: false },
      )
    },
    [hasNewerHistory, rows],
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
      scrollGestureRef.current.clear()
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
      writeScrollTop(transcript, Math.max(0, transcript.scrollHeight - transcript.clientHeight))
    },
    [hasProtectedSelection, visible, writeScrollTop],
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
      cancelTargetConvergence()
      scrollKeyStartRef.current = false
      const scrollbar =
        event.target instanceof Element ? event.target.closest('.os-scrollbar') : null
      const isOwnScrollbar = scrollbar !== null && scrollbar.parentElement === event.currentTarget
      const transcriptEl = transcriptRef.current
      const isNativeScrollbarHit =
        event.target === transcriptEl &&
        transcriptEl !== null &&
        (event.nativeEvent.offsetX >= transcriptEl.clientWidth ||
          event.nativeEvent.offsetY >= transcriptEl.clientHeight)
      if (isOwnScrollbar || isNativeScrollbarHit) {
        scrollGestureRef.current.beginScrollbar()
      } else if (event.pointerType === 'touch' || event.pointerType === 'pen') {
        scrollGestureRef.current.beginTouchOrPen()
      } else if (event.button === 1) {
        scrollGestureRef.current.beginMiddleClickAutoscroll()
      } else {
        scrollGestureRef.current.clear()
        if (event.button === 0) isPointerSelectingRef.current = true
        return
      }
      cancelPrepend()
      scrollFenceRef.current.clear()
    },
    [cancelPrepend, cancelTargetConvergence, settleInitialTail],
  )

  const handleTranscriptWheel = useCallback(
    (event: WheelEvent<HTMLElement>): void => {
      settleInitialTail()
      cancelTargetConvergence()
      scrollKeyStartRef.current = false
      scrollFenceRef.current.clear()
      const transcript = transcriptRef.current ?? event.currentTarget
      if (event.deltaY < 0) {
        stickToBottomRef.current = false
        scrollGestureRef.current.recordWheel('older')
        maybePrefetchHistory(transcript, 'older')
      } else if (event.deltaY > 0) {
        scrollGestureRef.current.recordWheel('newer')
        maybePrefetchHistory(transcript, 'newer')
      }
    },
    [cancelTargetConvergence, maybePrefetchHistory, settleInitialTail],
  )

  const handleTranscriptKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.defaultPrevented || isEditableScrollKeyTarget(event.target, event.key)) return
      const keyDir = classifyTranscriptScrollKey(event.key, event.shiftKey)
      if (!keyDir) return
      settleInitialTail()
      cancelTargetConvergence()
      scrollFenceRef.current.clear()
      scrollKeyStartRef.current = event.key === 'Home'
      const transcript = transcriptRef.current ?? event.currentTarget
      if (event.key === 'End' && hasNewerHistory) {
        event.preventDefault()
        void loadLatest()
        return
      }
      if (keyDir === 'older') stickToBottomRef.current = false
      scrollGestureRef.current.recordKey(keyDir)
      maybePrefetchHistory(transcript, keyDir)
    },
    [cancelTargetConvergence, hasNewerHistory, loadLatest, maybePrefetchHistory, settleInitialTail],
  )

  const handleTranscriptScroll = useCallback(
    (event: UIEvent<HTMLElement>): void => {
      const element = event.currentTarget
      const currentTop = element.scrollTop
      const prevTop = lastScrollTopRef.current
      lastScrollTopRef.current = currentTop
      const isProgrammatic = scrollFenceRef.current.consumeIfProgrammatic(currentTop)
      clearOffscreenOrdinarySelection()

      const distanceFromBottom = Math.max(
        0,
        element.scrollHeight - currentTop - element.clientHeight,
      )
      const scrollingUp = currentTop < prevTop - 0.5
      const scrollingDown = currentTop > prevTop + 0.5

      if (!isProgrammatic) {
        if (scrollingUp && scrollGestureRef.current.admitScroll('older')) {
          stickToBottomRef.current = false
          settleInitialTail()
          maybePrefetchHistory(element, 'older')
        } else if (scrollingDown && scrollGestureRef.current.admitScroll('newer')) {
          scrollKeyStartRef.current = false
          if (!hasNewerHistory && distanceFromBottom <= TRANSCRIPT_BOTTOM_STICK_EPSILON_PX) {
            stickToBottomRef.current = true
            scrollGestureRef.current.onReachedBottom()
          }
          maybePrefetchHistory(element, 'newer')
        }
      }

      if (stickToBottomRef.current && !hasProtectedSelection()) {
        protectReading(undefined)
      }

      const scrollAwayThreshold = Math.max(
        TRANSCRIPT_SCROLL_AWAY_MIN_PX,
        (element.clientHeight || 600) * 0.85,
      )
      const nextScrolledAway =
        !hasNewerHistory && !stickToBottomRef.current && distanceFromBottom > scrollAwayThreshold
      setScrolledAwayFromBottom((prev) => (prev === nextScrolledAway ? prev : nextScrolledAway))

      const nextEdge: 'top' | 'bottom' | undefined =
        hasOlderHistory && currentTop <= TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX
          ? 'top'
          : hasNewerHistory && distanceFromBottom <= TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX
            ? 'bottom'
            : undefined
      setNearLoadingEdge((prev) => (prev === nextEdge ? prev : nextEdge))

      if (
        !stickToBottomRef.current &&
        !pendingSlideRef.current &&
        !prependAnchorRef.current?.passes
      ) {
        captureLiveReadingAnchor(element)
      }
      syncActiveTimelineAnchor(element)
    },
    [
      captureLiveReadingAnchor,
      clearOffscreenOrdinarySelection,
      hasNewerHistory,
      hasOlderHistory,
      hasProtectedSelection,
      maybePrefetchHistory,
      protectReading,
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
    else if (direction === 'newer') {
      lastAttemptedNewerCursorRef.current = undefined
      void loadNewer()
    } else void loadOlder()
  }, [
    history,
    jumpToTimelineTurn,
    loadLatest,
    loadLatestForGap,
    loadNewer,
    loadOlder,
    viewSavedResponse,
  ])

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
    scrolledAwayFromBottom,
    showEdgeLoadingPill,
    copyFeedback,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    registerMessageElement,
    copyMessage,
    loadLatest,
    scrollToBottom,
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
