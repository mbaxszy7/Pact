import {
  defaultRangeExtractor,
  elementScroll,
  useVirtualizer,
  type VirtualItem,
} from '@tanstack/react-virtual'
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

import type { AgentRun, MessageCommentAnchor } from '@pact/contracts'

import {
  compareConversationDisplayOrder,
  CONVERSATION_WINDOW_MESSAGES,
  conversationMessageOrder,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import {
  buildTranscriptVirtualRange,
  OLDER_HISTORY_SCROLL_THRESHOLD,
  TRANSCRIPT_OVERSCAN,
  useTranscriptHandoff,
} from './conversation-view-helpers'
import { conversationWindowEndOrder, conversationWindowStartOrder } from './conversation-window'
import { clearMessagePulse, isProjectionHighlightOwned } from './message-selection'
import { projectConversationTranscriptRows } from './transcript-row-projection'
import {
  computeContextFlags,
  modeToScrollDiagKind,
  TranscriptScrollFlightRecorder,
  type ScrollDiagFlushContext,
  type ScrollDiagGeometry,
} from './transcript-scroll-diagnostics'
import {
  areVirtualItemsLayoutSynced,
  classifyTranscriptScrollKey,
  computePinnedTranscriptRowIndexes,
  computeTranscriptPrefetchThreshold,
  computeTranscriptWindowSlideMigration,
  cursorSignature,
  estimateTranscriptRowHeight,
  findVisibleReadingSource,
  isEditableScrollKeyTarget,
  isNestedScrollableConsumingWheel,
  ProgrammaticScrollFence,
  readFirstVisibleLiveReadingAnchor,
  shouldCompensateItemSizeChange,
  TRANSCRIPT_BOTTOM_STICK_EPSILON_PX,
  TRANSCRIPT_EDGE_SPINNER_DELAY_MS,
  TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_AWAY_MIN_PX,
  TranscriptHeightCache,
  TranscriptVirtualOffsetBridge,
  UserScrollGestureTracker,
  type LiveReadingAnchor,
  type VisibleReadingSource,
} from './transcript-scroll-engine'
import {
  activeGapRestore,
  activeRequestedResponse,
  captureGapVisibilityRestore,
  createAnchorRestoreMode,
  createFollowTailMode,
  createReadingMode,
  currentLiveAnchor,
  executeGapVisibilityRestoreEffect,
  executePrependOlderRestorePass,
  executeWindowSlideRestorePass,
  getItemSizeSuppressionFlags,
  isFollowTailMode,
  measureUnmeasuredListChildren,
  stripGapRestoreSelection,
  type PrependOlderAnchor,
  type TranscriptScrollMode,
} from './transcript-scroll-mode'
import {
  TIMELINE_JUMP_TOP_OFFSET_PX,
  useTranscriptNavigationEffects,
  useTranscriptSelection,
  type ConversationTimelineAnchor,
  type ConversationTimelineBindings,
} from './useTranscriptSelectionAndNavigation'

export type { ConversationTimelineAnchor, ConversationTimelineBindings }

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
 * Cohesive viewport hook owning virtualized transcript rows, width-bucketed height cache,
 * public TanStack offset bridge, explicit `TranscriptScrollMode` state machine, unified
 * `AnchorRestoreTransaction` compensation, history paging, and DOM gesture handling.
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
  const [restorationReport, setRestorationReport] = useState<MessageCommentAnchor['report']>()
  const [restorationPlan, setRestorationPlan] = useState<MessageCommentAnchor['plan']>()
  const [restorationMessageIds, setRestorationMessageIds] = useState<string[]>([])
  const [, bumpScrollModeRevision] = useState(0)
  const [focusedRowKey, setFocusedRowKey] = useState<string>()
  const [initialTailSettledForSession, setInitialTailSettledForSession] = useState<string>()
  const initialTailSettledRef = useRef<string | undefined>(undefined)
  const sessionIdRef = useRef(snapshot?.sessionId)
  useLayoutEffect(() => {
    sessionIdRef.current = snapshot?.sessionId
  }, [snapshot?.sessionId])

  // Single authoritative scroll state machine + async IPC request state.
  const scrollModeRef = useRef<TranscriptScrollMode>(createFollowTailMode())
  const inFlightOlderRequestRef = useRef<PrependOlderAnchor | undefined>(undefined)
  const responseNavGenerationRef = useRef(0)

  const heightCacheRef = useRef(new TranscriptHeightCache())
  const offsetBridgeRef = useRef(new TranscriptVirtualOffsetBridge())
  const containerWidthRef = useRef(900)
  const scrollFenceRef = useRef(new ProgrammaticScrollFence())
  const isPointerSelectingRef = useRef(false)
  const scrollGestureRef = useRef(new UserScrollGestureTracker())
  const olderRequestedRef = useRef(false)
  const newerRequestedRef = useRef(false)
  const wasLoadingPageRef = useRef(false)
  const lastAttemptedNewerCursorRef = useRef<string | undefined>(undefined)
  const lastScrollTopRef = useRef(0)
  const prevRowKeysRef = useRef<readonly string[]>([])
  const prevRowsRef = useRef<readonly ConversationTranscriptRow[]>([])
  const prevMessageMetaRef = useRef(history.window?.messageMeta)
  const prevRunsByIdRef = useRef<ReadonlyMap<string, AgentRun>>(new Map())
  const historyLoadingPageRef = useRef(history.loadingPage)
  const historyWindowRef = useRef(history.window)
  const prevSessionForCacheRef = useRef<string | undefined>(snapshot?.sessionId)
  const historyReadDirectionRef = useRef<
    | 'older'
    | 'newer'
    | 'latest'
    | { readonly mode: 'around'; readonly messageId: string; readonly historicalSource: boolean }
    | { readonly mode: 'gap_latest' }
    | { readonly mode: 'gap_around'; readonly messageId: string }
  >('older')
  const focusAfterPageRef = useRef<'latest' | undefined>(undefined)
  const messageRefs = useRef(new Map<string, HTMLElement>())
  const messagesRef = useRef(snapshot?.messages)
  const appliedGapResyncRef = useRef(0)
  const wasVisibleRef = useRef(visible)
  const listOffsetRef = useRef(listOffset)
  listOffsetRef.current = listOffset
  const hasOlderHistoryRef = useRef(false)
  const hasNewerHistoryRef = useRef(false)
  const rowsRef = useRef<readonly ConversationTranscriptRow[]>([])
  const virtualRowsRef = useRef<readonly VirtualItem[]>([])
  const diagVirtualizerRef = useRef<{ scrollOffset: number | null } | null>(null)
  const prevWindowBoundsRef = useRef<{
    sessionId: string | undefined
    oldestSeq: number
    newestSeq: number
    count: number
  }>({ sessionId: undefined, oldestSeq: -1, newestSeq: -1, count: 0 })

  // Zero-hot-path-allocation scroll jump flight recorder + reusable mutable geometry scratchpad.
  const scrollDiagRef = useRef<TranscriptScrollFlightRecorder | null>(null)
  if (!scrollDiagRef.current) {
    scrollDiagRef.current = new TranscriptScrollFlightRecorder()
  }
  const scrollDiag = scrollDiagRef.current
  const diagGeometryRef = useRef<{
    mode: ReturnType<typeof modeToScrollDiagKind>
    dir: 'older' | 'newer' | undefined
    top: number
    vOff: number
    sh: number
    ch: number
    r0: number
    r1: number
  }>({
    mode: 'follow_tail',
    dir: undefined,
    top: 0,
    vOff: 0,
    sh: 0,
    ch: 0,
    r0: -1,
    r1: -1,
  })
  const readDiagGeometry = useCallback((el?: HTMLElement | null): ScrollDiagGeometry => {
    const transcript = el ?? transcriptRef.current
    const v = diagVirtualizerRef.current
    const vRows = virtualRowsRef.current
    const g = diagGeometryRef.current
    g.mode = modeToScrollDiagKind(scrollModeRef.current)
    g.dir = scrollGestureRef.current.activeDirection()
    g.top = transcript?.scrollTop ?? 0
    g.vOff = v ? (v.scrollOffset ?? g.top) : g.top
    g.sh = transcript?.scrollHeight ?? 0
    g.ch = transcript?.clientHeight ?? 0
    g.r0 = vRows.length > 0 ? vRows[0]!.index : -1
    g.r1 = vRows.length > 0 ? vRows[vRows.length - 1]!.index : -1
    return g
  }, [])
  const rowSeqAt = useCallback((rowIndex: number | undefined): number => {
    if (rowIndex === undefined || rowIndex < 0) return -1
    return rowsRef.current[rowIndex]?.message?.sequence ?? -1
  }, [])

  useLayoutEffect(() => {
    messagesRef.current = snapshot?.messages
  }, [snapshot?.messages])

  const clearRestorationState = useCallback((): void => {
    setRestorationMessageIds([])
    setRestorationPlan(undefined)
    setRestorationReport(undefined)
  }, [])

  const transitionScrollMode = useCallback(
    (
      next: TranscriptScrollMode,
      transitionOptions?: { readonly notifyRender?: boolean | undefined },
    ): void => {
      const prev = scrollModeRef.current
      if (prev.kind === 'target_converge' && prev.activeRafId !== undefined) {
        cancelAnimationFrame(prev.activeRafId)
      }
      scrollModeRef.current = next
      if (prev.kind === 'target_converge') {
        if (
          prev.onSettled &&
          (next.kind !== 'target_converge' ||
            next.generation !== prev.generation ||
            next.onSettled !== prev.onSettled)
        ) {
          prev.onSettled()
        }
        if (
          prev.requestedResponse &&
          (next.kind !== 'target_converge' || next.generation !== prev.generation)
        ) {
          const staleId = prev.requestedResponse.id
          setRestorationMessageIds((cur) => (cur.length === 1 && cur[0] === staleId ? [] : cur))
        }
      }
      if (
        prev.kind === 'anchor_restore' &&
        prev.tx.kind === 'gap_or_visibility' &&
        (next.kind !== 'anchor_restore' || next.tx.kind !== 'gap_or_visibility')
      ) {
        clearRestorationState()
      } else if (
        prev.kind === 'anchor_restore' &&
        prev.tx.kind === 'prepend_older' &&
        (next.kind !== 'anchor_restore' || next.tx.kind !== 'prepend_older')
      ) {
        setRestorationMessageIds([])
      }
      if (next.kind === 'follow_tail') {
        if (inFlightOlderRequestRef.current) {
          inFlightOlderRequestRef.current = undefined
          setRestorationMessageIds([])
        }
        scrollGestureRef.current.onReachedBottom()
        setScrolledAwayFromBottom(false)
      }
      if (transitionOptions?.notifyRender) {
        bumpScrollModeRevision((rev) => rev + 1)
      }
      const prevKind = modeToScrollDiagKind(prev)
      const nextKind = modeToScrollDiagKind(next)
      if (prevKind !== nextKind) {
        scrollDiagRef.current?.recordModeChange(prevKind, nextKind, readDiagGeometry())
      }
    },
    [clearRestorationState, readDiagGeometry],
  )

  useEffect(
    () => () => {
      const current = scrollModeRef.current
      if (current.kind === 'target_converge' && current.activeRafId !== undefined) {
        cancelAnimationFrame(current.activeRafId)
      }
      scrollDiagRef.current?.dispose()
    },
    [],
  )

  const tailMessage = snapshot?.messages.at(-1)
  const scrollVersion = `${tailMessage?.id ?? ''}:${tailMessage?.contentRevision ?? 0}:${tailMessage?.content.length ?? 0}:${snapshot?.messages.length ?? 0}:${snapshot?.activities.length ?? 0}:${snapshot?.runs.length ?? 0}:${loading}`
  const residentMessages = snapshot?.messages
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
  hasOlderHistoryRef.current = Boolean(hasOlderHistory)
  hasNewerHistoryRef.current = hasNewerHistory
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
    responseNavGenerationRef.current += 1
    inFlightOlderRequestRef.current = undefined
    heightCacheRef.current.clear()
    initialTailSettledRef.current = undefined
    lastAttemptedNewerCursorRef.current = undefined
    scrollGestureRef.current.clear()
    isPointerSelectingRef.current = false
    prevRowKeysRef.current = []
    prevRowsRef.current = []
    prevMessageMetaRef.current = undefined
    prevRunsByIdRef.current = new Map()
    scrollFenceRef.current.clear()
    clearMessagePulse()
    clearRestorationState()
    transitionScrollMode(createFollowTailMode(), { notifyRender: true })
    setNearLoadingEdge(undefined)
    setShowEdgeLoadingPill(undefined)
    prevWindowBoundsRef.current.sessionId = snapshot?.sessionId
    prevWindowBoundsRef.current.oldestSeq = -1
    prevWindowBoundsRef.current.newestSeq = -1
    prevWindowBoundsRef.current.count = 0
    scrollDiag.resetSession(snapshot?.sessionId, readDiagGeometry())
  }, [
    snapshot?.sessionId,
    clearRestorationState,
    readDiagGeometry,
    scrollDiag,
    transitionScrollMode,
  ])

  useLayoutEffect(() => {
    scrollDiag.syncLifecycle(snapshot?.sessionId, visible, isSideChat)
  }, [isSideChat, scrollDiag, snapshot?.sessionId, visible])

  useEffect(() => {
    scrollDiag.setFlushContextReader((): ScrollDiagFlushContext | undefined => {
      const transcript = transcriptRef.current
      const v = virtualizerRef.current
      const curRows = rowsRef.current
      const vRows = virtualRowsRef.current
      const r0 = vRows.length > 0 ? vRows[0]!.index : -1
      const r1 = vRows.length > 0 ? vRows[vRows.length - 1]!.index : -1
      const top = transcript?.scrollTop ?? 0
      const vOff = v ? (v.scrollOffset ?? top) : top
      const liveAnchor = currentLiveAnchor(scrollModeRef.current)
      const aIdx = liveAnchor?.rowIndex ?? -1
      let unmeasAbove = 0
      if (v && r0 > 0) {
        const limit = Math.min(r0, curRows.length)
        for (let i = 0; i < limit; i += 1) {
          if (!v.itemSizeCache.has(curRows[i]!.key)) unmeasAbove += 1
        }
      }
      const msgs = messagesRef.current
      return {
        mode: modeToScrollDiagKind(scrollModeRef.current),
        dir: scrollGestureRef.current.activeDirection(),
        hasNewer: hasNewerHistoryRef.current,
        top,
        vOff,
        sh: transcript?.scrollHeight ?? 0,
        ch: transcript?.clientHeight ?? 0,
        listOff: listOffsetRef.current,
        msgs: msgs?.length ?? 0,
        rows: curRows.length,
        oldSeq: msgs?.[0]?.sequence ?? -1,
        newSeq: msgs?.at(-1)?.sequence ?? -1,
        r0,
        r1,
        aIdx,
        aSeq: rowSeqAt(aIdx),
        unmeasAbove,
      }
    })
    return () => scrollDiag.setFlushContextReader(undefined)
  }, [rowSeqAt, scrollDiag])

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

  const visibleReadingSource = useCallback(
    (): VisibleReadingSource | undefined =>
      findVisibleReadingSource(transcriptRef.current, messagesRef.current, messageRefs.current),
    [],
  )

  const readingPositionLost = history.readingPositionLost
  const onSelectionDetectedRef = useRef<(() => void) | undefined>(undefined)
  const onStripGapRestoreSelectionRef = useRef<(() => void) | undefined>(undefined)
  const {
    copyFeedback,
    copyMessage,
    selectionMessageIds,
    setSelectionMessageIds,
    selectionPlan,
    selectionReport,
    hasProtectedSelection,
    clearOffscreenOrdinarySelection,
    clearTranscriptSelection,
  } = useTranscriptSelection({
    transcriptRef,
    messageRefs,
    messagesRef,
    isPointerSelectingRef,
    onSelectionDetectedRef,
    onStripGapRestoreSelectionRef,
  })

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
  const messageMetaRef = useRef(history.window?.messageMeta)
  const runsByIdRef = useRef(runsById)
  rowsRef.current = rows
  messageMetaRef.current = history.window?.messageMeta
  runsByIdRef.current = runsById

  const pinnedIndexes = useMemo(
    () =>
      computePinnedTranscriptRowIndexes({
        rows,
        selectionMessageIds,
        restorationMessageIds,
        focusedRowKey,
        activitySegments: history.window?.activitySegments,
        selectionPlan,
        selectionReport,
        restorationPlan,
        restorationReport,
        messageNavigation,
        dismissedNavigation,
        activityOwnerMessageByRun,
      }),
    [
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
    ],
  )

  const transcriptHandoff = useTranscriptHandoff({
    hasSnapshot: Boolean(snapshot),
    hasRows: rows.length > 0,
    loading,
    hasReadError: Boolean(history.readError),
    visible,
    warmRefreshPending: Boolean(history.warmRefreshPending),
  })
  const requestedResponse = activeRequestedResponse(scrollModeRef.current)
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
    observeElementOffset: offsetBridgeRef.current.observeElementOffset,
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
  diagVirtualizerRef.current = virtualizer

  const windowStartOrder = history.window ? conversationWindowStartOrder(history.window) : undefined
  const activePrependAnchor =
    inFlightOlderRequestRef.current ??
    (scrollModeRef.current.kind === 'anchor_restore' &&
    scrollModeRef.current.tx.kind === 'prepend_older'
      ? scrollModeRef.current.tx.anchor
      : undefined)
  const isPrependCommitting = Boolean(
    activePrependAnchor &&
    windowStartOrder &&
    compareConversationDisplayOrder(windowStartOrder, activePrependAnchor.beforeDisplay) < 0,
  )
  const isPrependCommittingRef = useRef(isPrependCommitting)
  isPrependCommittingRef.current = isPrependCommitting

  // Synchronously migrate virtualizer.scrollOffset during render when rows shift above the reading
  // anchor (head prepend on loadOlder or head eviction on loadNewer / live patch). Never calls setState.
  const prevRowKeys = prevRowKeysRef.current
  if (
    prevRowKeys.length > 0 &&
    rowKeys.length > 0 &&
    prevRowKeys !== rowKeys &&
    !isFollowTailMode(scrollModeRef.current) &&
    !requestedResponse &&
    !activeGapRestore(scrollModeRef.current)
  ) {
    const transcriptEl = transcriptRef.current
    const liveAnchor = currentLiveAnchor(scrollModeRef.current)
    const migration = computeTranscriptWindowSlideMigration({
      prevRowKeys,
      rowKeys,
      prevRows: prevRowsRef.current,
      rows,
      anchor: liveAnchor,
      prependAnchor: activePrependAnchor,
      isPrependCommitting,
      currentDomTop: transcriptEl?.scrollTop ?? virtualizer.scrollOffset ?? 0,
      viewportClientHeight: transcriptEl?.clientHeight || 600,
      containerWidth: containerWidthRef.current,
      heightCache: heightCacheRef.current,
      measurementsCache: virtualizer.measurementsCache,
      itemSizeCache: virtualizer.itemSizeCache,
      messageMeta: history.window?.messageMeta,
      prevMessageMeta: prevMessageMetaRef.current,
      runsById,
      prevRunsById: prevRunsByIdRef.current,
    })
    if (migration) {
      const prevOffset = virtualizer.scrollOffset ?? transcriptEl?.scrollTop ?? 0
      offsetBridgeRef.current.syncRenderOffset(virtualizer, migration.nextScrollOffset)
      if (migration.pendingSlide) {
        scrollModeRef.current = createAnchorRestoreMode(
          { kind: 'window_slide', pending: migration.pendingSlide },
          liveAnchor,
        )
      }
      scrollDiag.recordWindowSlideRender(
        migration.nextScrollOffset - prevOffset,
        readDiagGeometry(transcriptEl),
        computeContextFlags({
          isPrependCommitting,
          hasOlder: hasOlderHistoryRef.current,
          hasNewer: hasNewerHistoryRef.current,
          loadingPage: historyLoadingPageRef.current,
        }),
      )
    }
  }
  prevRowKeysRef.current = rowKeys
  prevRowsRef.current = rows
  prevMessageMetaRef.current = history.window?.messageMeta
  prevRunsByIdRef.current = runsById

  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
    const el = transcriptRef.current
    const virtualTop = (instance.scrollOffset ?? el?.scrollTop ?? 0) + instance.scrollAdjustments
    const hasMeasuredOnce = instance.itemSizeCache.has(item.key)
    const suppression = getItemSizeSuppressionFlags(scrollModeRef.current, isPrependCommitting)
    const shouldAdjust = shouldCompensateItemSizeChange({
      itemStart: item.start,
      itemEnd: item.end,
      hasMeasuredOnce,
      viewportTop: virtualTop,
      activeDirection: scrollGestureRef.current.activeDirection(),
      ...suppression,
    })
    if (!shouldAdjust) {
      const ch = el?.clientHeight ?? 0
      if (Math.abs(delta) >= 24 && item.start < virtualTop + ch) {
        scrollDiag.recordItemResize({
          adjusted: false,
          index: item.index,
          seq: rowSeqAt(item.index),
          oldSize: item.size,
          newSize: Math.max(0, item.size + delta),
          delta,
          flags: computeContextFlags({
            hasMeasuredOnce,
            spansViewportTop: item.start < virtualTop && item.end > virtualTop,
            isPrependCommitting,
            hasOlder: hasOlderHistoryRef.current,
            hasNewer: hasNewerHistoryRef.current,
            loadingPage: historyLoadingPageRef.current,
          }),
          geometry: readDiagGeometry(el),
        })
      }
      return false
    }
    const maxScroll = el
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, virtualTop + delta)
    const nextVirtualTop = Math.max(0, virtualTop + delta)
    const expectedDomTop = Math.min(nextVirtualTop, maxScroll)
    scrollDiag.recordItemResize({
      adjusted: true,
      index: item.index,
      seq: rowSeqAt(item.index),
      oldSize: item.size,
      newSize: Math.max(0, item.size + delta),
      delta,
      flags: computeContextFlags({
        hasMeasuredOnce,
        spansViewportTop: item.start < virtualTop && item.end > virtualTop,
        isPrependCommitting,
        hasOlder: hasOlderHistoryRef.current,
        hasNewer: hasNewerHistoryRef.current,
        loadingPage: historyLoadingPageRef.current,
        clampedMaxScroll: nextVirtualTop > maxScroll + 0.5,
      }),
      geometry: readDiagGeometry(el),
    })
    if (el) {
      offsetBridgeRef.current.noteItemSizeAdjustment(nextVirtualTop, maxScroll, () => {
        const liveTranscript = transcriptRef.current
        const liveVirtualizer = virtualizerRef.current
        if (
          !liveTranscript ||
          !liveVirtualizer ||
          isPrependCommittingRef.current ||
          scrollModeRef.current.kind !== 'reading'
        ) {
          offsetBridgeRef.current.cancelPendingClampReconcile()
          return
        }
        const beforeTop = liveTranscript.scrollTop
        const reconciledTop = offsetBridgeRef.current.reconcilePostBatchMaxScroll(
          liveTranscript,
          liveVirtualizer,
          scrollFenceRef.current,
        )
        if (reconciledTop !== undefined) {
          lastScrollTopRef.current = reconciledTop
          scrollDiag.recordLayoutAction(
            'layout_clamp_reconcile',
            reconciledTop - beforeTop,
            readDiagGeometry(liveTranscript),
            computeContextFlags({ programmatic: true }),
          )
        }
      })
    }
    scrollFenceRef.current.mark(expectedDomTop)
    lastScrollTopRef.current = expectedDomTop
    return true
  }
  const virtualRows = virtualizer.getVirtualItems()
  virtualRowsRef.current = virtualRows

  useLayoutEffect(() => {
    const id = snapshot?.sessionId
    if (!id || initialTailSettledForSession === id) return
    if (hasExplicitNavigation || (needsInitialTailRange && (virtualizer.scrollOffset ?? 0) > 0)) {
      initialTailSettledRef.current = id
      setInitialTailSettledForSession(id)
      scrollDiag.markInitialTailSettled(readDiagGeometry())
    }
  }, [
    snapshot?.sessionId,
    initialTailSettledForSession,
    hasExplicitNavigation,
    needsInitialTailRange,
    readDiagGeometry,
    scrollDiag,
    virtualizer.scrollOffset,
  ])

  const settleInitialTail = useCallback((): void => {
    const id = sessionIdRef.current
    if (!id || initialTailSettledRef.current === id) return
    const transcript = transcriptRef.current
    const v = virtualizerRef.current
    if (
      transcript &&
      v &&
      (v.scrollOffset ?? 0) === 0 &&
      transcript.scrollHeight > transcript.clientHeight + 1
    ) {
      const liveTop =
        transcript.scrollTop > 0
          ? transcript.scrollTop
          : isFollowTailMode(scrollModeRef.current)
            ? Math.max(0, transcript.scrollHeight - transcript.clientHeight)
            : 0
      if (liveTop > 0) offsetBridgeRef.current.syncRenderOffset(v, liveTop)
    }
    initialTailSettledRef.current = id
    setInitialTailSettledForSession((current) => (current === id ? current : id))
    scrollDiag.markInitialTailSettled(readDiagGeometry(transcript))
  }, [readDiagGeometry, scrollDiag])

  const readLiveReadingAnchor = useCallback(
    (scrollElement: HTMLElement | null): LiveReadingAnchor | undefined =>
      readFirstVisibleLiveReadingAnchor(scrollElement, messageListRef.current, rowsRef.current),
    [],
  )

  const clearGapRestore = useCallback((): void => {
    if (!activeGapRestore(scrollModeRef.current)) return
    transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
  }, [readLiveReadingAnchor, transitionScrollMode])

  const writeScrollTop = useCallback((element: HTMLElement, nextTop: number): void => {
    lastScrollTopRef.current = offsetBridgeRef.current.writeScrollTop(
      element,
      nextTop,
      virtualizerRef.current,
      scrollFenceRef.current,
    )
  }, [])

  const scrollToOffsetFenced = useCallback(
    (offset: number, scrollOptions?: { readonly behavior?: 'auto' | 'smooth' }): void => {
      const actualTop = offsetBridgeRef.current.scrollToOffset(
        transcriptRef.current,
        virtualizerRef.current,
        scrollFenceRef.current,
        offset,
        scrollOptions,
      )
      if (transcriptRef.current) {
        lastScrollTopRef.current = actualTop
      }
    },
    [],
  )

  const scrollToIndexFenced = useCallback(
    (
      index: number,
      scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
    ): void => {
      const actualTop = offsetBridgeRef.current.scrollToIndex(
        transcriptRef.current,
        virtualizerRef.current,
        scrollFenceRef.current,
        index,
        rowsRef.current.length,
        scrollOptions,
      )
      if (transcriptRef.current && actualTop !== undefined) {
        lastScrollTopRef.current = actualTop
      }
    },
    [],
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

  const enterFollowTail = useCallback(
    (stickOptions?: { readonly keepNavigation?: boolean | undefined }): void => {
      transitionScrollMode(createFollowTailMode())
      if (!stickOptions?.keepNavigation) protectReading(undefined)
    },
    [protectReading, transitionScrollMode],
  )

  const enterReadingMode = useCallback(
    (exitOptions?: {
      readonly clearGesture?: boolean | undefined
      readonly clearGapRestore?: boolean | undefined
      readonly preserveCompensations?: boolean | undefined
      readonly suppressAboveFoldForHomeKey?: boolean | undefined
    }): void => {
      settleInitialTail()
      if (exitOptions?.clearGesture) scrollGestureRef.current.clear()
      const current = scrollModeRef.current
      if (
        !(exitOptions?.clearGapRestore ?? true) &&
        current.kind === 'anchor_restore' &&
        current.tx.kind === 'gap_or_visibility'
      ) {
        return
      }
      if (
        exitOptions?.preserveCompensations &&
        current.kind === 'anchor_restore' &&
        (current.tx.kind === 'window_slide' || current.tx.kind === 'prepend_older')
      ) {
        return
      }
      const nextAnchor = readLiveReadingAnchor(transcriptRef.current) ?? currentLiveAnchor(current)
      transitionScrollMode(
        createReadingMode(nextAnchor, exitOptions?.suppressAboveFoldForHomeKey ?? false),
        { notifyRender: Boolean(activeRequestedResponse(current)) },
      )
    },
    [readLiveReadingAnchor, settleInitialTail, transitionScrollMode],
  )

  onSelectionDetectedRef.current = () => {
    // Programmatic projection highlights (focusProjectionRange) and passive non-pointer
    // selectionchange events must only detach follow_tail and never kill target_converge or
    // in-flight anchor restorations.
    if (isProjectionHighlightOwned() || !isPointerSelectingRef.current) {
      if (isFollowTailMode(scrollModeRef.current)) {
        enterReadingMode({ clearGesture: true, clearGapRestore: false })
      } else {
        scrollGestureRef.current.clear()
      }
      return
    }
    enterReadingMode({ clearGesture: true, clearGapRestore: true })
  }
  onStripGapRestoreSelectionRef.current = () => {
    const stripped = stripGapRestoreSelection(scrollModeRef.current)
    if (!stripped) return
    scrollModeRef.current = stripped.nextMode
    setRestorationMessageIds([stripped.restoreMessageId])
  }

  const cancelPrepend = useCallback(() => {
    const hadInFlight = Boolean(inFlightOlderRequestRef.current)
    inFlightOlderRequestRef.current = undefined
    const current = scrollModeRef.current
    if (current.kind === 'anchor_restore' && current.tx.kind === 'prepend_older') {
      transitionScrollMode(createReadingMode(current.liveAnchor))
    } else if (hadInFlight) {
      setRestorationMessageIds([])
    }
  }, [transitionScrollMode])

  const clearScrollGesture = useCallback(() => {
    scrollGestureRef.current.clear()
  }, [])

  const setHistoryReadAround = useCallback((messageId: string, historicalSource: boolean) => {
    historyReadDirectionRef.current = { mode: 'around', messageId, historicalSource }
  }, [])

  // Pointer-drag selection & scrollbar/touch gesture release listeners.
  useEffect(() => {
    const onPointerUp = (): void => {
      isPointerSelectingRef.current = false
      const hadPointerScroll = scrollGestureRef.current.hasActivePointerGesture()
      scrollGestureRef.current.onPointerRelease('up')
      if (hadPointerScroll) scrollDiag.recordPointerRelease(readDiagGeometry())
    }
    const onPointerCancel = (): void => {
      isPointerSelectingRef.current = false
      const hadPointerScroll = scrollGestureRef.current.hasActivePointerGesture()
      scrollGestureRef.current.onPointerRelease('cancel')
      if (hadPointerScroll) scrollDiag.recordPointerRelease(readDiagGeometry())
    }
    const onBlur = (): void => {
      isPointerSelectingRef.current = false
      const hadPointerScroll = scrollGestureRef.current.hasActivePointerGesture()
      scrollGestureRef.current.onPointerRelease('blur')
      if (hadPointerScroll) scrollDiag.recordPointerRelease(readDiagGeometry())
    }
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      window.removeEventListener('blur', onBlur)
    }
  }, [readDiagGeometry, scrollDiag])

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
    if (historyResyncToken === 0) {
      appliedGapResyncRef.current = 0
      historyReadDirectionRef.current = 'older'
      if (activeGapRestore(scrollModeRef.current)) {
        transitionScrollMode(createReadingMode(currentLiveAnchor(scrollModeRef.current)))
      } else {
        setRestorationPlan(undefined)
        setRestorationReport(undefined)
      }
    }
  }, [historyResyncToken, transitionScrollMode])

  // Follow-tail live streaming / content growth pin.
  useLayoutEffect(() => {
    const element = transcriptRef.current
    if (visible && scrollVersion && element && isFollowTailMode(scrollModeRef.current)) {
      const beforeTop = element.scrollTop
      writeScrollTop(element, element.scrollHeight)
      if (Math.abs(element.scrollTop - beforeTop) > 1) {
        scrollDiag.recordLayoutAction(
          'layout_follow_tail',
          element.scrollTop - beforeTop,
          readDiagGeometry(element),
          computeContextFlags({ programmatic: true }),
        )
      }
    }
  }, [scrollVersion, visible, mountedRowKeys, readDiagGeometry, scrollDiag, writeScrollTop])

  // Capture anchor + selection before view hides (Settings / minimization).
  useLayoutEffect(() => {
    if (wasVisibleRef.current === visible) return
    wasVisibleRef.current = visible
    scrollDiag.recordVisibility(visible, readDiagGeometry())
    if (visible) return
    cancelPrepend()
    scrollGestureRef.current.clear()
    responseNavGenerationRef.current += 1
    clearMessagePulse()
    cancelNavigation?.()
    const captured = captureGapVisibilityRestore({
      anchor: visibleReadingSource(),
      messages: snapshot?.messages,
      transcript: transcriptRef.current,
      useAnchorNode: true,
      skipWhenFollowTailWithoutSelection: true,
      isFollowTail: isFollowTailMode(scrollModeRef.current),
    })
    if (!captured) {
      protectReading(undefined)
      if (scrollModeRef.current.kind === 'target_converge') {
        transitionScrollMode(createReadingMode(undefined), {
          notifyRender: Boolean(activeRequestedResponse(scrollModeRef.current)),
        })
      }
      return
    }
    transitionScrollMode(
      createAnchorRestoreMode(
        { kind: 'gap_or_visibility', restore: captured.restore },
        currentLiveAnchor(scrollModeRef.current),
      ),
      { notifyRender: Boolean(activeRequestedResponse(scrollModeRef.current)) },
    )
    setRestorationMessageIds(captured.restorationMessageIds)
    setRestorationPlan(captured.restorationPlan)
    setRestorationReport(captured.restorationReport)
    protectReading(captured.restore.messageId)
  }, [
    cancelNavigation,
    cancelPrepend,
    protectReading,
    readDiagGeometry,
    scrollDiag,
    snapshot?.messages,
    transitionScrollMode,
    visible,
    visibleReadingSource,
  ])

  // Unified pre-paint measurement & AnchorRestoreTransaction executor (window_slide | prepend_older | gap_or_visibility).
  useLayoutEffect(() => {
    const list = messageListRef.current
    const transcript = transcriptRef.current
    const v = virtualizerRef.current
    const activeSessionId = sessionIdRef.current
    if (activeSessionId && residentMessages) {
      const nextCount = residentMessages.length
      const nextOldest = residentMessages[0]?.sequence ?? -1
      const nextNewest = residentMessages.at(-1)?.sequence ?? -1
      const prevBounds = prevWindowBoundsRef.current
      if (
        prevBounds.sessionId !== activeSessionId ||
        prevBounds.oldestSeq !== nextOldest ||
        prevBounds.newestSeq !== nextNewest ||
        prevBounds.count !== nextCount
      ) {
        const msgDelta =
          prevBounds.sessionId === activeSessionId ? nextCount - prevBounds.count : nextCount
        prevBounds.sessionId = activeSessionId
        prevBounds.oldestSeq = nextOldest
        prevBounds.newestSeq = nextNewest
        prevBounds.count = nextCount
        scrollDiag.recordWindowCommit(
          nextOldest,
          nextNewest,
          msgDelta,
          readDiagGeometry(transcript),
          computeContextFlags({
            isPrependCommitting,
            hasOlder: hasOlderHistoryRef.current,
            hasNewer: hasNewerHistoryRef.current,
            loadingPage: historyLoadingPageRef.current,
          }),
        )
      }
    }
    if (list && transcript) {
      measureUnmeasuredListChildren(list, v, heightCacheRef.current, rows.length)
      if (!isPrependCommitting && scrollModeRef.current.kind === 'reading') {
        const beforeTop = transcript.scrollTop
        const reconciledTop = offsetBridgeRef.current.reconcilePostBatchMaxScroll(
          transcript,
          v,
          scrollFenceRef.current,
        )
        if (reconciledTop !== undefined) {
          lastScrollTopRef.current = reconciledTop
          scrollDiag.recordLayoutAction(
            'layout_clamp_reconcile',
            reconciledTop - beforeTop,
            readDiagGeometry(transcript),
            computeContextFlags({ programmatic: true }),
          )
        }
      } else {
        offsetBridgeRef.current.cancelPendingClampReconcile()
      }
    }

    // Promote an in-flight loadOlder request once the older window has committed, only if we are
    // still in reading / window_slide mode (never hijack follow_tail, gap_or_visibility, or target_converge).
    const inFlight = inFlightOlderRequestRef.current
    if (
      inFlight &&
      residentMessages &&
      windowStartOrder &&
      compareConversationDisplayOrder(windowStartOrder, inFlight.beforeDisplay) < 0
    ) {
      inFlightOlderRequestRef.current = undefined
      const current = scrollModeRef.current
      if (
        current.kind === 'reading' ||
        (current.kind === 'anchor_restore' && current.tx.kind === 'window_slide')
      ) {
        scrollModeRef.current = createAnchorRestoreMode(
          { kind: 'prepend_older', anchor: inFlight },
          currentLiveAnchor(current),
        )
      } else if (current.kind === 'follow_tail') {
        setRestorationMessageIds([])
      }
    }

    const mode = scrollModeRef.current
    if (mode.kind === 'anchor_restore') {
      if (mode.tx.kind === 'window_slide') {
        if (list && transcript) {
          const pending = mode.tx.pending
          const beforeTop = transcript.scrollTop
          executeWindowSlideRestorePass({
            pending,
            list,
            transcript,
            virtualizer: v,
            renderedVirtualRows: virtualRowsRef.current,
            messageRefs: messageRefs.current,
            writeScrollTop,
            onContinuePass: (nextPending) => {
              scrollModeRef.current = createAnchorRestoreMode(
                { kind: 'window_slide', pending: nextPending },
                mode.liveAnchor,
              )
            },
            onFinish: () => {
              transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcript)))
            },
            isCurrentPending: (candidate) =>
              scrollModeRef.current.kind === 'anchor_restore' &&
              scrollModeRef.current.tx.kind === 'window_slide' &&
              scrollModeRef.current.tx.pending === candidate,
          })
          scrollDiag.recordLayoutAction(
            'layout_window_slide',
            transcript.scrollTop - beforeTop,
            readDiagGeometry(transcript),
            computeContextFlags({ programmatic: true }),
          )
        }
        return undefined
      }
      if (mode.tx.kind === 'prepend_older') {
        if (!residentMessages) return undefined
        const anchor = mode.tx.anchor
        const beforeTop = transcript?.scrollTop ?? 0
        executePrependOlderRestorePass({
          anchor,
          latestLiveAnchor: mode.liveAnchor,
          list,
          transcript,
          rows,
          virtualizer: v,
          renderedVirtualRows: virtualRowsRef.current,
          messageRefs: messageRefs.current,
          writeScrollTop,
          scrollToIndexFenced,
          onContinuePass: (nextAnchor) => {
            scrollModeRef.current = createAnchorRestoreMode(
              { kind: 'prepend_older', anchor: nextAnchor },
              mode.liveAnchor,
            )
          },
          onFinish: (captureFreshAnchor) => {
            transitionScrollMode(
              createReadingMode(
                captureFreshAnchor && transcript
                  ? readLiveReadingAnchor(transcript)
                  : mode.liveAnchor,
              ),
            )
          },
          isCurrentAnchor: (candidate) =>
            scrollModeRef.current.kind === 'anchor_restore' &&
            scrollModeRef.current.tx.kind === 'prepend_older' &&
            scrollModeRef.current.tx.anchor === candidate,
        })
        if (transcript) {
          scrollDiag.recordLayoutAction(
            'layout_prepend_older',
            transcript.scrollTop - beforeTop,
            readDiagGeometry(transcript),
            computeContextFlags({ programmatic: true, isPrependCommitting }),
          )
        }
        return undefined
      }
      if (mode.tx.kind !== 'gap_or_visibility') return undefined
    }

    const gapRestoreTarget = activeGapRestore(mode)
    if (
      (gapRestoreTarget || readingPositionLost) &&
      visible &&
      !loading &&
      snapshot?.messages &&
      transcript &&
      !historyLoading &&
      !gapRecoveryPending
    ) {
      scrollDiag.recordLayoutAction(
        'layout_gap_restore',
        undefined,
        readDiagGeometry(transcript),
        computeContextFlags({ programmatic: true }),
      )
      return executeGapVisibilityRestoreEffect({
        restore: gapRestoreTarget,
        readingPositionLost,
        transcript,
        rows,
        messageRefs: messageRefs.current,
        isFollowTail: () => isFollowTailMode(scrollModeRef.current),
        isStillActive: (candidate) =>
          activeGapRestore(scrollModeRef.current) === candidate && wasVisibleRef.current,
        isViewportCommitted,
        clearScrollGesture,
        clearGapRestore,
        onStripSelection: () => {
          const stripped = stripGapRestoreSelection(scrollModeRef.current)
          if (stripped) {
            scrollModeRef.current = stripped.nextMode
            setRestorationMessageIds([stripped.restoreMessageId])
          }
          setSelectionMessageIds([])
        },
        onFallbackToLatest: (shouldLoadLatest) => {
          historyReadDirectionRef.current = { mode: 'gap_latest' }
          protectReading(undefined)
          transitionScrollMode(createFollowTailMode())
          writeScrollTop(transcript, transcript.scrollHeight)
          if (shouldLoadLatest) void loadLatestForGap()
        },
        onSelectionRestored: (messageId) => {
          setSelectionMessageIds([messageId])
        },
        scrollToIndexFenced,
        writeScrollTop,
      })
    }

    let nextReadingAnchor: LiveReadingAnchor | undefined
    if (mode.kind === 'reading' && transcript && !isPrependCommitting) {
      nextReadingAnchor = readLiveReadingAnchor(transcript)
      if (nextReadingAnchor) scrollModeRef.current = { ...mode, liveAnchor: nextReadingAnchor }
    }
    if (transcript) {
      scrollDiag.onLayoutCommit({
        isPrependCommitting,
        hasNewerHistory: hasNewerHistoryRef.current,
        pointerActive: scrollGestureRef.current.hasActivePointerGesture(),
        anchor: nextReadingAnchor,
        anchorSeq: rowSeqAt(nextReadingAnchor?.rowIndex),
        virtualRows: virtualRowsRef.current,
        flags: computeContextFlags({
          isPrependCommitting,
          hasOlder: hasOlderHistoryRef.current,
          hasNewer: hasNewerHistoryRef.current,
          loadingPage: historyLoadingPageRef.current,
        }),
        geometry: readDiagGeometry(transcript),
      })
    }
    return undefined
  }, [
    clearGapRestore,
    clearScrollGesture,
    gapRecoveryPending,
    historyLoading,
    isPrependCommitting,
    isViewportCommitted,
    loadLatestForGap,
    loading,
    messageNavigation,
    protectReading,
    readDiagGeometry,
    readLiveReadingAnchor,
    readingPositionLost,
    residentMessages,
    rowSeqAt,
    rows,
    scrollDiag,
    scrollToIndexFenced,
    setSelectionMessageIds,
    snapshot?.messages,
    transitionScrollMode,
    virtualLayoutSignature,
    virtualRows,
    visible,
    windowStartOrder,
    writeScrollTop,
  ])

  // Initiate gap recovery when visibility/reconnect signals a history resync gap.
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
    const captured = captureGapVisibilityRestore({
      anchor: visibleReadingSource(),
      messages: snapshot?.messages,
      transcript,
      useAnchorNode: false,
      skipWhenFollowTailWithoutSelection: false,
      isFollowTail: isFollowTailMode(scrollModeRef.current),
    })
    const preserveLatestTail =
      isFollowTailMode(scrollModeRef.current) &&
      !hasNewerHistory &&
      !history.window?.sourceMessageId &&
      !captured?.restore.selection
    if (!captured || !transcript || preserveLatestTail) {
      historyReadDirectionRef.current = { mode: 'gap_latest' }
      protectReading(undefined)
      clearRestorationState()
      transitionScrollMode(createFollowTailMode())
      if (transcript) writeScrollTop(transcript, transcript.scrollHeight)
      void loadLatestForGap()
      return
    }
    responseNavGenerationRef.current += 1
    historyReadDirectionRef.current = { mode: 'gap_around', messageId: captured.restore.messageId }
    settleInitialTail()
    transitionScrollMode(
      createAnchorRestoreMode(
        { kind: 'gap_or_visibility', restore: captured.restore },
        currentLiveAnchor(scrollModeRef.current),
      ),
      { notifyRender: Boolean(activeRequestedResponse(scrollModeRef.current)) },
    )
    setRestorationMessageIds(captured.restorationMessageIds)
    setRestorationPlan(captured.restorationPlan)
    setRestorationReport(captured.restorationReport)
    void recoverFromGap(captured.restore.messageId)
  }, [
    cancelPrepend,
    clearRestorationState,
    gapRecoveryPending,
    hasNewerHistory,
    history.warmRefreshPending,
    history.window?.sourceMessageId,
    historyLoading,
    historyResyncToken,
    loadLatestForGap,
    protectReading,
    recoverFromGap,
    settleInitialTail,
    snapshot?.messages,
    transitionScrollMode,
    visible,
    visibleReadingSource,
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

  // Track container width bucket changes, rounded listOffset, and follow-tail pin on resize.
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
          scrollDiag.recordLayoutAction(
            'container_resize',
            Math.round(nextWidth),
            readDiagGeometry(transcript),
          )
        }
      }
      if (transcript && list) {
        const nextOffset = Math.round(
          list.getBoundingClientRect().top -
            transcript.getBoundingClientRect().top +
            transcript.scrollTop,
        )
        const offsetDelta = nextOffset - listOffsetRef.current
        setListOffset((prev) => (Math.abs(nextOffset - prev) >= 1 ? nextOffset : prev))
        if (Math.abs(offsetDelta) >= 2) {
          scrollDiag.recordLayoutAction(
            'container_resize',
            offsetDelta,
            readDiagGeometry(transcript),
          )
        }
      }
      if (transcript && !document.hidden && isFollowTailMode(scrollModeRef.current)) {
        writeScrollTop(transcript, transcript.scrollHeight)
        if (transcript.scrollHeight <= transcript.clientHeight + 1) settleInitialTail()
      }
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [readDiagGeometry, scrollDiag, settleInitialTail, writeScrollTop])

  const currentGapRestore = activeGapRestore(scrollModeRef.current)
  const gapRestoreReveal = currentGapRestore
    ? {
        messageId: currentGapRestore.messageId,
        selectionStartOffset: currentGapRestore.selection?.startOffset,
      }
    : undefined

  const {
    handlePlanReady,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    viewSavedResponse,
    jumpToTimelineTurn,
    syncActiveTimelineAnchor,
    timelineBindings,
  } = useTranscriptNavigationEffects({
    isSideChat,
    visible,
    loading,
    history,
    hasNewerHistory,
    snapshot,
    rows,
    virtualRows,
    mountedRowKeys,
    runsById,
    queuedInputId,
    queueDockRef,
    transcriptRef,
    transcriptContentRef,
    messageRefs,
    virtualizerRef,
    scrollModeRef,
    requestedResponse,
    gapRestoreReveal,
    responseNavGenerationRef,
    transitionScrollMode,
    readLiveReadingAnchor,
    messageNavigation,
    dismissedNavigation,
    dismissCommentNavigation,
    isNavigationApplied,
    markNavigationApplied,
    hasProtectedSelection,
    clearTranscriptSelection,
    isViewportCommitted,
    writeScrollTop,
    scrollToIndexFenced,
    scrollToOffsetFenced,
    settleInitialTail,
    cancelPrepend,
    clearScrollGesture,
    setHistoryReadAround,
    setRestorationMessageIds,
    clearRestorationState,
    restorationReport,
  })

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
    historyReadDirectionRef.current = 'older'
    const current = scrollModeRef.current
    transitionScrollMode(
      createReadingMode(
        readLiveReadingAnchor(transcript) ?? currentLiveAnchor(current),
        current.kind === 'reading' ? current.suppressAboveFoldForHomeKey : false,
      ),
      { notifyRender: Boolean(activeRequestedResponse(current)) },
    )
    const matchingRow = rowsRef.current.find((row) => row.message?.id === firstVisible.id)
    const anchorToken: PrependOlderAnchor = {
      messageId: firstVisible.id,
      rowKey: matchingRow?.key,
      top: element.getBoundingClientRect().top,
      capturedAtScrollTop: transcript?.scrollTop ?? 0,
      beforeDisplay: startOrder,
    }
    inFlightOlderRequestRef.current = anchorToken
    setRestorationMessageIds([firstVisible.id])
    scrollDiag.recordPageRequest(
      'older',
      readDiagGeometry(transcript),
      computeContextFlags({
        hasOlder: true,
        hasNewer: hasNewerHistoryRef.current,
        loadingPage: true,
      }),
    )
    try {
      await history.loadOlder()
    } catch {
      if (inFlightOlderRequestRef.current === anchorToken) {
        inFlightOlderRequestRef.current = undefined
        setRestorationMessageIds([])
      }
    } finally {
      olderRequestedRef.current = false
      queueMicrotask(() => {
        if (inFlightOlderRequestRef.current !== anchorToken || historyLoadingPageRef.current) return
        const oldest = historyWindowRef.current
          ? conversationWindowStartOrder(historyWindowRef.current)
          : undefined
        if (!oldest || compareConversationDisplayOrder(oldest, anchorToken.beforeDisplay) >= 0) {
          inFlightOlderRequestRef.current = undefined
          setRestorationMessageIds([])
        }
      })
    }
  }, [
    hasOlderHistory,
    hasProtectedSelection,
    history,
    readDiagGeometry,
    readLiveReadingAnchor,
    scrollDiag,
    settleInitialTail,
    snapshot,
    transitionScrollMode,
  ])

  // Clear in-flight older request if an older page fetch finishes with error or zero progress (F3).
  useEffect(() => {
    const wasLoading = wasLoadingPageRef.current
    wasLoadingPageRef.current = historyLoadingPage
    if (historyLoadingPage || !inFlightOlderRequestRef.current) return
    const anchor = inFlightOlderRequestRef.current
    const oldest = history.window ? conversationWindowStartOrder(history.window) : undefined
    const didNotAdvance =
      !oldest || compareConversationDisplayOrder(oldest, anchor.beforeDisplay) >= 0
    if (history.pageError || (wasLoading && didNotAdvance)) {
      inFlightOlderRequestRef.current = undefined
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
    settleInitialTail()
    responseNavGenerationRef.current += 1
    historyReadDirectionRef.current = 'newer'
    scrollDiag.recordPageRequest(
      'newer',
      readDiagGeometry(),
      computeContextFlags({
        hasOlder: hasOlderHistoryRef.current,
        hasNewer: true,
        loadingPage: true,
      }),
    )
    if (!isFollowTailMode(scrollModeRef.current)) {
      const current = scrollModeRef.current
      transitionScrollMode(
        createReadingMode(
          readLiveReadingAnchor(transcriptRef.current) ?? currentLiveAnchor(current),
        ),
        { notifyRender: Boolean(activeRequestedResponse(current)) },
      )
    }
    try {
      await history.loadNewer()
    } finally {
      newerRequestedRef.current = false
    }
  }, [
    hasNewerHistory,
    hasProtectedSelection,
    history,
    readDiagGeometry,
    readLiveReadingAnchor,
    scrollDiag,
    settleInitialTail,
    snapshot,
    transitionScrollMode,
  ])

  const retireNavigationForLatest = useCallback((): void => {
    const hadRequested = Boolean(activeRequestedResponse(scrollModeRef.current))
    responseNavGenerationRef.current += 1
    clearMessagePulse()
    lastAttemptedNewerCursorRef.current = undefined
    inFlightOlderRequestRef.current = undefined
    clearRestorationState()
    dismissCommentNavigation()
    focusAfterPageRef.current = undefined
    scrollGestureRef.current.clear()
    transitionScrollMode(createFollowTailMode(), { notifyRender: hadRequested })
    protectReading(undefined)
  }, [clearRestorationState, dismissCommentNavigation, protectReading, transitionScrollMode])

  const loadLatest = useCallback(async (): Promise<void> => {
    scrollDiag.noteExplicitJump(500)
    retireNavigationForLatest()
    appliedGapResyncRef.current = historyResyncToken
    clearTranscriptSelection()
    historyReadDirectionRef.current = 'latest'
    focusAfterPageRef.current = 'latest'
    scrollDiag.recordPageRequest('newer', readDiagGeometry())
    await history.loadLatest()
  }, [
    clearTranscriptSelection,
    history,
    historyResyncToken,
    readDiagGeometry,
    retireNavigationForLatest,
    scrollDiag,
  ])

  const scrollToBottom = useCallback((): void => {
    const transcript = transcriptRef.current
    if (!transcript) return
    scrollDiag.noteExplicitJump(700)
    settleInitialTail()
    scrollGestureRef.current.clear()
    enterFollowTail()
    offsetBridgeRef.current.notifyAuthoritativeOffset(virtualizerRef.current, transcript.scrollTop)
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
  }, [enterFollowTail, scrollDiag, settleInitialTail, writeScrollTop])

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
    if (!transcript || !dir || isFollowTailMode(scrollModeRef.current)) return
    maybePrefetchHistory(transcript, dir)
  }, [virtualRows, historyLoadingPage, maybePrefetchHistory])

  const beginDetailRead = useCallback((): void => {
    enterReadingMode({ clearGesture: true })
  }, [enterReadingMode])

  const handleInputHeightDelta = useCallback(
    (delta: number): void => {
      if (!visible || !isFollowTailMode(scrollModeRef.current) || hasProtectedSelection()) return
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
    scrollDiag.noteExplicitJump(500)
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
    scrollDiag,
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
      const current = scrollModeRef.current
      if (current.kind === 'reading' && current.suppressAboveFoldForHomeKey) {
        scrollModeRef.current = { ...current, suppressAboveFoldForHomeKey: false }
      }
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
        scrollDiag.recordPointerBegin(readDiagGeometry(transcriptEl))
      } else if (event.pointerType === 'touch' || event.pointerType === 'pen') {
        scrollGestureRef.current.beginTouchOrPen()
        scrollDiag.recordPointerBegin(readDiagGeometry(transcriptEl))
      } else if (event.button === 1) {
        scrollGestureRef.current.beginMiddleClickAutoscroll()
        scrollDiag.recordPointerBegin(readDiagGeometry(transcriptEl))
      } else {
        // Plain left-click on transcript text only cancels active rAF convergence, keeping any
        // in-flight requestedResponse navigation (e.g. Turn Timeline IPC) alive.
        if (current.kind === 'target_converge' && !current.requestedResponse) {
          transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
        }
        scrollGestureRef.current.clear()
        if (event.button === 0) isPointerSelectingRef.current = true
        return
      }
      if (current.kind === 'target_converge') {
        transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)), {
          notifyRender: Boolean(current.requestedResponse),
        })
      }
      cancelPrepend()
      clearGapRestore()
      scrollFenceRef.current.clear()
    },
    [
      cancelPrepend,
      clearGapRestore,
      readDiagGeometry,
      readLiveReadingAnchor,
      scrollDiag,
      settleInitialTail,
      transitionScrollMode,
    ],
  )

  const handleTranscriptWheel = useCallback(
    (event: WheelEvent<HTMLElement>): void => {
      const transcript = transcriptRef.current ?? event.currentTarget
      if (
        event.deltaY === 0 ||
        isNestedScrollableConsumingWheel(event.target, transcript, event.deltaX, event.deltaY)
      ) {
        return
      }
      settleInitialTail()
      scrollFenceRef.current.clear()
      scrollDiag.recordWheel(
        event.deltaY,
        event.deltaMode,
        readDiagGeometry(transcript),
        scrollGestureRef.current.hasActivePointerGesture(),
      )
      if (event.deltaY < 0) {
        enterReadingMode({ preserveCompensations: true })
        scrollGestureRef.current.recordWheel('older')
        maybePrefetchHistory(transcript, 'older')
      } else if (event.deltaY > 0) {
        const current = scrollModeRef.current
        if (current.kind === 'target_converge' || activeGapRestore(current)) {
          enterReadingMode()
        } else if (current.kind === 'reading' && current.suppressAboveFoldForHomeKey) {
          scrollModeRef.current = { ...current, suppressAboveFoldForHomeKey: false }
        }
        scrollGestureRef.current.recordWheel('newer')
        maybePrefetchHistory(transcript, 'newer')
      }
    },
    [enterReadingMode, maybePrefetchHistory, readDiagGeometry, scrollDiag, settleInitialTail],
  )

  const handleTranscriptKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (event.defaultPrevented || isEditableScrollKeyTarget(event.target, event.key)) return
      const keyDir = classifyTranscriptScrollKey(event.key, event.shiftKey)
      if (!keyDir) return
      settleInitialTail()
      scrollFenceRef.current.clear()
      const transcript = transcriptRef.current ?? event.currentTarget
      scrollDiag.recordKey(event.key, keyDir, readDiagGeometry(transcript))
      if (event.key === 'End' && hasNewerHistory) {
        event.preventDefault()
        void loadLatest()
        return
      }
      if (keyDir === 'older') {
        enterReadingMode(
          event.key === 'Home'
            ? { suppressAboveFoldForHomeKey: true }
            : { preserveCompensations: true },
        )
      } else {
        const current = scrollModeRef.current
        if (current.kind === 'target_converge' || activeGapRestore(current)) {
          enterReadingMode()
        } else if (current.kind === 'reading' && current.suppressAboveFoldForHomeKey) {
          scrollModeRef.current = { ...current, suppressAboveFoldForHomeKey: false }
        }
      }
      scrollGestureRef.current.recordKey(keyDir)
      maybePrefetchHistory(transcript, keyDir)
    },
    [
      enterReadingMode,
      hasNewerHistory,
      loadLatest,
      maybePrefetchHistory,
      readDiagGeometry,
      scrollDiag,
      settleInitialTail,
    ],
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
      let admittedDirection: 'older' | 'newer' | undefined

      if (!isProgrammatic) {
        if (scrollingUp && scrollGestureRef.current.admitScroll('older')) {
          admittedDirection = 'older'
          enterReadingMode({
            preserveCompensations: true,
            suppressAboveFoldForHomeKey:
              scrollModeRef.current.kind === 'reading'
                ? scrollModeRef.current.suppressAboveFoldForHomeKey
                : false,
          })
          maybePrefetchHistory(element, 'older')
        } else if (scrollingDown && scrollGestureRef.current.admitScroll('newer')) {
          admittedDirection = 'newer'
          if (!hasNewerHistory && distanceFromBottom <= TRANSCRIPT_BOTTOM_STICK_EPSILON_PX) {
            enterFollowTail()
          } else {
            const current = scrollModeRef.current
            if (current.kind === 'target_converge') {
              enterReadingMode()
            } else if (current.kind === 'reading' && current.suppressAboveFoldForHomeKey) {
              scrollModeRef.current = { ...current, suppressAboveFoldForHomeKey: false }
            }
          }
          maybePrefetchHistory(element, 'newer')
        }
      }

      if (isFollowTailMode(scrollModeRef.current) && !hasProtectedSelection()) {
        protectReading(undefined)
      }

      const scrollAwayThreshold = Math.max(
        TRANSCRIPT_SCROLL_AWAY_MIN_PX,
        (element.clientHeight || 600) * 0.85,
      )
      const nextScrolledAway =
        !hasNewerHistory &&
        !isFollowTailMode(scrollModeRef.current) &&
        distanceFromBottom > scrollAwayThreshold
      setScrolledAwayFromBottom((prev) => (prev === nextScrolledAway ? prev : nextScrolledAway))

      const nextEdge: 'top' | 'bottom' | undefined =
        hasOlderHistory && currentTop <= TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX
          ? 'top'
          : hasNewerHistory && distanceFromBottom <= TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX
            ? 'bottom'
            : undefined
      setNearLoadingEdge((prev) => (prev === nextEdge ? prev : nextEdge))

      const mode = scrollModeRef.current
      let nextAnchor: LiveReadingAnchor | undefined
      if (mode.kind === 'reading') {
        nextAnchor = readLiveReadingAnchor(element)
        if (nextAnchor) scrollModeRef.current = { ...mode, liveAnchor: nextAnchor }
      }
      scrollDiag.onScroll({
        prevTop,
        isProgrammatic,
        pointerActive: scrollGestureRef.current.hasActivePointerGesture(),
        admittedDirection,
        anchor: nextAnchor,
        anchorSeq: rowSeqAt(nextAnchor?.rowIndex),
        virtualRows: virtualRowsRef.current,
        flags: computeContextFlags({
          programmatic: isProgrammatic,
          admittedGesture: admittedDirection !== undefined,
          isPrependCommitting: isPrependCommittingRef.current,
          hasOlder: hasOlderHistoryRef.current,
          hasNewer: hasNewerHistoryRef.current,
          loadingPage: historyLoadingPageRef.current,
        }),
        geometry: readDiagGeometry(element),
      })
      syncActiveTimelineAnchor(element)
    },
    [
      clearOffscreenOrdinarySelection,
      enterFollowTail,
      enterReadingMode,
      hasNewerHistory,
      hasOlderHistory,
      hasProtectedSelection,
      maybePrefetchHistory,
      protectReading,
      readDiagGeometry,
      readLiveReadingAnchor,
      rowSeqAt,
      scrollDiag,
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
