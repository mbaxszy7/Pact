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
  cursorSignature,
  estimateTranscriptRowHeight,
  findSurvivingAnchor,
  findVisibleReadingSource,
  hasCommittedLayoutStructureChanged,
  isEditableScrollKeyTarget,
  isNestedScrollableConsumingWheel,
  ProgrammaticScrollFence,
  readFirstVisibleLiveReadingAnchor,
  readVisibleReadingAnchors,
  shouldCompensateItemSizeChange,
  TRANSCRIPT_BOTTOM_STICK_EPSILON_PX,
  TRANSCRIPT_EDGE_SPINNER_DELAY_MS,
  TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_AWAY_MIN_PX,
  TranscriptHeightCache,
  TranscriptVirtualOffsetBridge,
  UserScrollGestureTracker,
  type CommittedTranscriptLayout,
  type LiveReadingAnchor,
  type VisibleReadingSource,
} from './transcript-scroll-engine'
import {
  activeGapRestore,
  activeLayoutRestore,
  activeRequestedResponse,
  canAutoCompensateItemSize,
  captureGapVisibilityRestore,
  createAnchorRestoreMode,
  createFollowTailMode,
  createLayoutAnchorRestore,
  createReadingMode,
  currentLiveAnchor,
  executeGapVisibilityRestoreEffect,
  executeLayoutAnchorRestorePass,
  finishActiveLayoutRestore,
  getItemSizeSuppressionFlags,
  isFollowTailMode,
  stripGapRestoreSelection,
  syncMountedListChildrenMeasurements,
  syncObservedRowElementsMeasurements,
  withActiveLayoutRestore,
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
  const [scrollModeRevision, bumpScrollModeRevision] = useState(0)
  const [focusedRowKey, setFocusedRowKey] = useState<string>()
  const [initialTailSettledForSession, setInitialTailSettledForSession] = useState<string>()
  const initialTailSettledRef = useRef<string | undefined>(undefined)
  const sessionIdRef = useRef(snapshot?.sessionId)
  const committedScopeKeyRef = useRef<string | undefined>(undefined)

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
  const admittedScrollDriftRef = useRef(0)
  const olderRequestedRef = useRef(false)
  const newerRequestedRef = useRef(false)
  const wasLoadingPageRef = useRef(false)
  const lastAttemptedNewerCursorRef = useRef<string | undefined>(undefined)
  const lastScrollTopRef = useRef(0)
  const lastFollowTailPinSigRef = useRef('')
  const committedLayoutRef = useRef<CommittedTranscriptLayout | undefined>(undefined)
  const mountedRowElementsRef = useRef(new Map<string, HTMLLIElement>())
  const rowResizeObserverRef = useRef<ResizeObserver | null>(null)
  const suppressAutoCompForWidthMeasureRef = useRef(false)
  const historyLoadingPageRef = useRef(history.loadingPage)
  const historyWindowRef = useRef(history.window)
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
  const visibleRef = useRef(visible)
  const listOffsetRef = useRef(listOffset)
  const hasOlderHistoryRef = useRef(false)
  const hasNewerHistoryRef = useRef(false)
  const rowsRef = useRef<readonly ConversationTranscriptRow[]>([])
  const virtualRowsRef = useRef<readonly VirtualItem[]>([])
  const isPrependCommittingRef = useRef(false)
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
      } else {
        const prevLayout = activeLayoutRestore(prev)
        const nextLayout = activeLayoutRestore(next)
        if (prevLayout?.origin === 'prepend_older' && nextLayout?.origin !== 'prepend_older') {
          if (!inFlightOlderRequestRef.current) {
            isPrependCommittingRef.current = false
          }
          const keepNavTargetId =
            next.kind === 'target_converge'
              ? (next.requestedResponse?.id ?? next.alignTarget?.messageId)
              : undefined
          const prependAnchorId = prevLayout.anchor.messageId
          setRestorationMessageIds((cur) => {
            if (cur.length === 0) return cur
            if (keepNavTargetId && cur.length === 1 && cur[0] === keepNavTargetId) return cur
            if (prependAnchorId && cur.length === 1 && cur[0] === prependAnchorId) return []
            return keepNavTargetId ? cur : []
          })
        }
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
  const cancelNavigation = history.cancelNavigation
  const recoverFromGap = history.recoverFromGap
  const loadLatestForGap = history.recoverLatest ?? history.loadLatest
  const historyLoading = history.loadingPage
  const gapRecoveryPending = history.gapRecoveryPending
  const historyResyncToken = history.historyResyncToken
  const protectReading = history.protectReading
  const readingPositionLost = history.readingPositionLost
  const scopeKey = `${snapshot?.sessionId ?? ''}:${history.window?.view.observation.incarnation ?? ''}`

  // Reset per-session / incarnation caches and transient scroll state strictly in commit phase.
  // True session switches reset cleanly to follow_tail; same-session incarnation updates (e.g.,
  // Utility restart + CONFLICT recovery) preserve surviving reading anchors & pending navigation.
  useLayoutEffect(() => {
    if (committedScopeKeyRef.current === scopeKey) return
    const prevSessionId = sessionIdRef.current
    const sessionChanged = prevSessionId !== snapshot?.sessionId
    committedScopeKeyRef.current = scopeKey
    sessionIdRef.current = snapshot?.sessionId
    inFlightOlderRequestRef.current = undefined
    isPrependCommittingRef.current = false
    heightCacheRef.current.clear()
    lastAttemptedNewerCursorRef.current = undefined
    scrollFenceRef.current.clear()
    offsetBridgeRef.current.cancelPendingClampReconcile()
    lastFollowTailPinSigRef.current = ''
    prevWindowBoundsRef.current.sessionId = snapshot?.sessionId
    prevWindowBoundsRef.current.oldestSeq = -1
    prevWindowBoundsRef.current.newestSeq = -1
    prevWindowBoundsRef.current.count = 0

    if (sessionChanged) {
      responseNavGenerationRef.current += 1
      committedLayoutRef.current = undefined
      admittedScrollDriftRef.current = 0
      initialTailSettledRef.current = undefined
      scrollGestureRef.current.clear()
      isPointerSelectingRef.current = false
      clearMessagePulse()
      clearRestorationState()
      transitionScrollMode(createFollowTailMode(), { notifyRender: true })
      setNearLoadingEdge(undefined)
      setShowEdgeLoadingPill(undefined)
      scrollDiag.resetSession(snapshot?.sessionId, readDiagGeometry())
      return
    }

    const current = scrollModeRef.current
    if (current.kind === 'follow_tail') {
      committedLayoutRef.current = undefined
      return
    }
    if (readingPositionLost) {
      committedLayoutRef.current = undefined
      admittedScrollDriftRef.current = 0
      transitionScrollMode(createReadingMode(undefined), {
        notifyRender: Boolean(activeRequestedResponse(current)),
      })
      return
    }
    if (current.kind === 'anchor_restore' && current.tx.kind === 'gap_or_visibility') {
      scrollModeRef.current = createAnchorRestoreMode(
        {
          kind: 'gap_or_visibility',
          restore: { ...current.tx.restore, phase: 'waiting', startedAt: undefined, attempts: 0 },
        },
        current.liveAnchor,
      )
      if (committedLayoutRef.current) {
        committedLayoutRef.current = { ...committedLayoutRef.current, scopeKey }
      }
      return
    }
    if (current.kind === 'target_converge') {
      if (current.activeRafId !== undefined) cancelAnimationFrame(current.activeRafId)
      if (current.requestedResponse) {
        scrollModeRef.current = {
          ...current,
          phase: 'waiting',
          activeRafId: undefined,
          waitingLayoutRestore: undefined,
        }
        if (committedLayoutRef.current) {
          committedLayoutRef.current = { ...committedLayoutRef.current, scopeKey }
        }
        return
      }
      committedLayoutRef.current = undefined
      admittedScrollDriftRef.current = 0
      if (
        current.alignTarget &&
        residentMessages?.some((message) => message.id === current.alignTarget?.messageId)
      ) {
        scrollModeRef.current = {
          ...current,
          activeRafId: undefined,
        }
      } else {
        transitionScrollMode(createReadingMode(undefined), { notifyRender: true })
      }
      return
    }
    const existingLayout = activeLayoutRestore(current)
    const anchorToPreserve =
      existingLayout?.anchor ?? currentLiveAnchor(current) ?? committedLayoutRef.current?.anchor
    const neighborsToPreserve = existingLayout?.neighbors ?? committedLayoutRef.current?.neighbors
    if (anchorToPreserve) {
      const expectedOffset =
        (existingLayout?.expectedOffsetFromViewportTop ?? anchorToPreserve.offsetFromViewportTop) -
        admittedScrollDriftRef.current
      admittedScrollDriftRef.current = 0
      transitionScrollMode(
        createAnchorRestoreMode(
          {
            kind: 'layout',
            restore: createLayoutAnchorRestore({
              origin: 'window_slide',
              anchor: anchorToPreserve,
              neighbors: neighborsToPreserve,
              expectedOffsetFromViewportTop: expectedOffset,
            }),
          },
          anchorToPreserve,
        ),
      )
      if (committedLayoutRef.current) {
        committedLayoutRef.current = { ...committedLayoutRef.current, scopeKey }
      }
    } else {
      committedLayoutRef.current = undefined
      admittedScrollDriftRef.current = 0
      transitionScrollMode(createReadingMode(undefined))
    }
  }, [
    scopeKey,
    snapshot?.sessionId,
    residentMessages,
    readingPositionLost,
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
  const requestedResponse = activeRequestedResponse(scrollModeRef.current)
  const committedLayout = committedLayoutRef.current
  const pendingPrependAnchor = inFlightOlderRequestRef.current
  const activeLayoutRestoreState = activeLayoutRestore(scrollModeRef.current)
  const renderMigrationAnchorCandidate =
    activeLayoutRestoreState?.anchor ??
    currentLiveAnchor(scrollModeRef.current) ??
    (pendingPrependAnchor
      ? {
          rowKey: pendingPrependAnchor.rowKey ?? '',
          messageId: pendingPrependAnchor.messageId,
          rowIndex: -1,
          offsetFromViewportTop: pendingPrependAnchor.offsetFromViewportTop,
          clientTop: pendingPrependAnchor.top,
          capturedAtScrollTop: pendingPrependAnchor.capturedAtScrollTop,
        }
      : undefined) ??
    committedLayout?.anchor
  const renderStructureChanged = hasCommittedLayoutStructureChanged(
    committedLayout,
    scopeKey,
    rowKeys,
    listOffset,
    heightCacheRef.current.currentWidthBucket,
  )
  const migrationAnchorIndex =
    (renderStructureChanged || activeLayoutRestoreState !== undefined) &&
    !isFollowTailMode(scrollModeRef.current) &&
    !(
      scrollModeRef.current.kind === 'target_converge' && scrollModeRef.current.phase === 'aligning'
    ) &&
    !activeGapRestore(scrollModeRef.current)
      ? findSurvivingAnchor(
          rows,
          rowKeys,
          renderMigrationAnchorCandidate,
          activeLayoutRestoreState?.neighbors ?? committedLayout?.neighbors,
        )?.index
      : undefined

  const pinnedIndexes = useMemo(
    () =>
      computePinnedTranscriptRowIndexes({
        rows,
        selectionMessageIds,
        restorationMessageIds,
        focusedRowKey,
        migrationAnchorIndex,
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
      migrationAnchorIndex,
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
  const hasPendingMessageNavigation = Boolean(
    messageNavigation &&
    dismissedNavigation !== messageNavigation &&
    !messageNavigation.plan &&
    !isNavigationApplied(messageNavigation),
  )
  const hasExplicitNavigation = Boolean(
    history.window?.sourceMessageId || requestedResponse || hasPendingMessageNavigation,
  )
  const needsInitialTailRange = Boolean(
    snapshot?.sessionId &&
    rows.length > 0 &&
    initialTailSettledForSession !== snapshot.sessionId &&
    !hasExplicitNavigation,
  )

  const messageMeta = history.window?.messageMeta
  const estimateRowSize = useCallback(
    (index: number): number => {
      const row = rows[index]
      if (!row) return 120
      const cached = heightCacheRef.current.peek(row.key)
      if (cached !== undefined) return cached
      return estimateTranscriptRowHeight(row, messageMeta, runsById, containerWidthRef.current)
    },
    [messageMeta, rows, runsById],
  )

  // oxlint-disable-next-line react/incompatible-library -- The transcript viewport owner consumes this mutable instance directly, never through memoized props.
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => transcriptRef.current,
    estimateSize: estimateRowSize,
    getItemKey: getRowKey,
    overscan: TRANSCRIPT_OVERSCAN,
    useFlushSync: false,
    observeElementOffset: offsetBridgeRef.current.observeElementOffset,
    measureElement: (element, entry) =>
      entry?.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height,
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
          { startIndex: range.startIndex, endIndex: range.endIndex },
        ),
      [needsInitialTailRange, pinnedIndexes],
    ),
  })
  const virtualizerRef = useRef(virtualizer)

  const windowStartOrder = history.window ? conversationWindowStartOrder(history.window) : undefined
  const activePrependAnchor =
    inFlightOlderRequestRef.current ??
    (activeLayoutRestoreState?.origin === 'prepend_older' && activeLayoutRestoreState.beforeDisplay
      ? {
          messageId: activeLayoutRestoreState.anchor.messageId ?? '',
          rowKey: activeLayoutRestoreState.anchor.rowKey,
          top: activeLayoutRestoreState.anchor.clientTop,
          offsetFromViewportTop: activeLayoutRestoreState.expectedOffsetFromViewportTop,
          capturedAtScrollTop: activeLayoutRestoreState.anchor.capturedAtScrollTop,
          beforeDisplay: activeLayoutRestoreState.beforeDisplay,
        }
      : undefined)
  const isPrependCommitting = Boolean(
    activePrependAnchor &&
    windowStartOrder &&
    compareConversationDisplayOrder(windowStartOrder, activePrependAnchor.beforeDisplay) < 0,
  )

  const virtualRows = virtualizer.getVirtualItems()
  const renderedTotalSize = virtualizer.getTotalSize()

  // Keep commit-only refs and TanStack's item-size compensation predicate strictly out of render.
  useLayoutEffect(() => {
    virtualizerRef.current = virtualizer
    diagVirtualizerRef.current = virtualizer
    rowsRef.current = rows
    virtualRowsRef.current = virtualRows
    listOffsetRef.current = listOffset
    visibleRef.current = visible
    hasOlderHistoryRef.current = Boolean(hasOlderHistory)
    hasNewerHistoryRef.current = hasNewerHistory
    historyWindowRef.current = history.window
    historyLoadingPageRef.current = historyLoadingPage
    isPrependCommittingRef.current = isPrependCommitting
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      const el = transcriptRef.current
      const virtualTop = (instance.scrollOffset ?? el?.scrollTop ?? 0) + instance.scrollAdjustments
      const hasMeasuredOnce =
        instance.itemSizeCache.has(item.key) || heightCacheRef.current.has(String(item.key))
      const suppression = getItemSizeSuppressionFlags(
        scrollModeRef.current,
        isPrependCommittingRef.current,
      )
      const shouldAdjust = suppressAutoCompForWidthMeasureRef.current
        ? false
        : shouldCompensateItemSizeChange({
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
              isPrependCommitting: isPrependCommittingRef.current,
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
          isPrependCommitting: isPrependCommittingRef.current,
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
            !canAutoCompensateItemSize(scrollModeRef.current, false)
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
  }, [
    hasNewerHistory,
    hasOlderHistory,
    history.window,
    historyLoadingPage,
    isPrependCommitting,
    listOffset,
    readDiagGeometry,
    rowSeqAt,
    rows,
    scrollDiag,
    virtualRows,
    virtualizer,
    visible,
  ])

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
      readFirstVisibleLiveReadingAnchor(
        scrollElement,
        messageListRef.current,
        rowsRef.current,
        virtualizerRef.current.measurementsCache,
      ),
    [],
  )

  const readLiveReadingAnchors = useCallback(
    (scrollElement: HTMLElement | null): LiveReadingAnchor[] =>
      readVisibleReadingAnchors(
        scrollElement,
        messageListRef.current,
        rowsRef.current,
        virtualizerRef.current.measurementsCache,
        3,
      ),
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

  const pinFollowTail = useCallback(
    (element: HTMLElement | null, pinOptions?: { readonly forceInstant?: boolean }): void => {
      if (!element || !visibleRef.current || document.hidden) return
      const mode = scrollModeRef.current
      if (mode.kind !== 'follow_tail') return
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
      if (!pinOptions?.forceInstant && mode.smoothTargetTop !== undefined) {
        if (scrollFenceRef.current.isActive() && Math.abs(element.scrollTop - maxScroll) > 2) {
          return
        }
        scrollModeRef.current = createFollowTailMode()
      }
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
      if (element.scrollHeight <= element.clientHeight + 1) settleInitialTail()
    },
    [readDiagGeometry, scrollDiag, settleInitialTail, writeScrollTop],
  )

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

  // 100% referentially stable React 19 ref callback: registers mounted row DOM nodes for Pact's
  // single controlled ResizeObserver and unregisters immediately on detach via cleanup return.
  const measureRow = useCallback((element: HTMLLIElement | null) => {
    if (!element) return undefined
    const rowKey = element.dataset.pactRowKey
    if (!rowKey) return undefined
    const map = mountedRowElementsRef.current
    const observer = rowResizeObserverRef.current
    const previous = map.get(rowKey)
    if (previous && previous !== element) {
      observer?.unobserve(previous)
    }
    map.set(rowKey, element)
    if (observer) {
      try {
        observer.observe(element, { box: 'border-box' })
      } catch {
        observer.observe(element)
      }
    }
    return () => {
      rowResizeObserverRef.current?.unobserve(element)
      if (map.get(rowKey) === element) {
        map.delete(rowKey)
      }
    }
  }, [])

  useLayoutEffect(() => {
    pruneMeasurements()
  }, [pruneMeasurements])

  const enterFollowTail = useCallback(
    (stickOptions?: {
      readonly keepNavigation?: boolean | undefined
      readonly smoothTargetTop?: number | undefined
    }): void => {
      lastFollowTailPinSigRef.current = ''
      transitionScrollMode(createFollowTailMode(stickOptions?.smoothTargetTop))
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
        current.tx.kind === 'layout'
      ) {
        return
      }
      const freshAnchor = readLiveReadingAnchor(transcriptRef.current)
      const fallbackAnchor = currentLiveAnchor(current)
      if (freshAnchor || !fallbackAnchor) {
        admittedScrollDriftRef.current = 0
      }
      transitionScrollMode(
        createReadingMode(
          freshAnchor ?? fallbackAnchor,
          exitOptions?.suppressAboveFoldForHomeKey ?? false,
        ),
        { notifyRender: Boolean(activeRequestedResponse(current)) },
      )
    },
    [readLiveReadingAnchor, settleInitialTail, transitionScrollMode],
  )

  onSelectionDetectedRef.current = () => {
    // Programmatic projection highlights (focusProjectionRange), passive non-pointer
    // selectionchange events, and pointer drag-selection during an in-flight requestedResponse
    // must never drop requestedResponse (leaving an uncancelled around IPC) or kill active
    // anchor restorations.
    const current = scrollModeRef.current
    if (current.kind === 'target_converge' && current.requestedResponse) {
      scrollGestureRef.current.clear()
      return
    }
    if (isProjectionHighlightOwned() || !isPointerSelectingRef.current) {
      if (isFollowTailMode(current)) {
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
    isPrependCommittingRef.current = false
    const current = scrollModeRef.current
    if (activeLayoutRestore(current)?.origin === 'prepend_older') {
      transitionScrollMode(finishActiveLayoutRestore(current, currentLiveAnchor(current)))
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
    // If an unfinished gap_or_visibility restore is already active, pause it back to waiting phase
    // so hidden dwell time never consumes aligning deadline budget.
    const existingGap = activeGapRestore(scrollModeRef.current)
    if (existingGap) {
      scrollModeRef.current = createAnchorRestoreMode(
        {
          kind: 'gap_or_visibility',
          restore: { ...existingGap, phase: 'waiting', startedAt: undefined, attempts: 0 },
        },
        currentLiveAnchor(scrollModeRef.current),
      )
      if (!readingPositionLost) {
        protectReading(existingGap.messageId)
      }
      return
    }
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
    readingPositionLost,
    scrollDiag,
    snapshot?.messages,
    transitionScrollMode,
    visible,
    visibleReadingSource,
  ])

  // Single unified pre-paint layout pipeline (Step 0 ownership -> Step 1-2 two-phase row
  // measurement -> Step 3 single-owner position convergence -> Step 4-5 committed layout snapshot).
  useLayoutEffect(() => {
    const list = messageListRef.current
    const transcript = transcriptRef.current
    const v = virtualizerRef.current
    const activeSessionId = sessionIdRef.current
    const prevCommitted = committedLayoutRef.current

    const hasLaidOutViewport =
      transcript !== null &&
      list !== null &&
      transcript.getBoundingClientRect().height > 0 &&
      (list.getBoundingClientRect().width > 0 || list.getBoundingClientRect().height > 0)
    const liveListOffset = hasLaidOutViewport
      ? Math.round(
          list.getBoundingClientRect().top -
            transcript.getBoundingClientRect().top +
            transcript.scrollTop,
        )
      : listOffset
    listOffsetRef.current = liveListOffset
    if (Math.abs(liveListOffset - listOffset) >= 1) {
      setListOffset(liveListOffset)
    }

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

    // Step 0: Determine scroll ownership BEFORE any resizeItem runs so automatic per-item
    // compensation never races with prepend_older, window_slide, width_change, or gap restores.
    const inFlight = inFlightOlderRequestRef.current
    const modeAtStep0 = scrollModeRef.current
    const isReadingOrWaitingTarget =
      modeAtStep0.kind === 'reading' ||
      (modeAtStep0.kind === 'target_converge' && modeAtStep0.phase === 'waiting')
    if (
      inFlight &&
      residentMessages &&
      windowStartOrder &&
      compareConversationDisplayOrder(windowStartOrder, inFlight.beforeDisplay) < 0
    ) {
      inFlightOlderRequestRef.current = undefined
      if (isReadingOrWaitingTarget || activeLayoutRestore(modeAtStep0) !== undefined) {
        const existingLayout = activeLayoutRestore(modeAtStep0)
        const latestAnchor =
          existingLayout?.anchor ?? currentLiveAnchor(modeAtStep0) ?? prevCommitted?.anchor
        const anchorToLock: LiveReadingAnchor = latestAnchor ?? {
          rowKey: inFlight.rowKey ?? '',
          messageId: inFlight.messageId,
          rowIndex: -1,
          offsetFromViewportTop: inFlight.offsetFromViewportTop,
          clientTop: inFlight.top,
          capturedAtScrollTop: inFlight.capturedAtScrollTop,
        }
        const baseExpectedOffset =
          existingLayout !== undefined
            ? existingLayout.expectedOffsetFromViewportTop
            : anchorToLock.offsetFromViewportTop
        const expectedOffset = baseExpectedOffset - admittedScrollDriftRef.current
        admittedScrollDriftRef.current = 0
        scrollModeRef.current = withActiveLayoutRestore(
          modeAtStep0,
          createLayoutAnchorRestore({
            origin: 'prepend_older',
            anchor: anchorToLock,
            neighbors: existingLayout?.neighbors ?? prevCommitted?.neighbors,
            expectedOffsetFromViewportTop: expectedOffset,
            beforeDisplay: inFlight.beforeDisplay,
          }),
          anchorToLock,
        )
      } else if (modeAtStep0.kind === 'follow_tail') {
        setRestorationMessageIds([])
      }
    } else if (
      isReadingOrWaitingTarget &&
      activeLayoutRestore(modeAtStep0) === undefined &&
      hasCommittedLayoutStructureChanged(
        prevCommitted,
        scopeKey,
        rowKeys,
        liveListOffset,
        heightCacheRef.current.currentWidthBucket,
      )
    ) {
      const anchorToLock = currentLiveAnchor(modeAtStep0) ?? prevCommitted?.anchor
      if (anchorToLock) {
        const expectedOffset = anchorToLock.offsetFromViewportTop - admittedScrollDriftRef.current
        admittedScrollDriftRef.current = 0
        scrollModeRef.current = withActiveLayoutRestore(
          modeAtStep0,
          createLayoutAnchorRestore({
            origin:
              prevCommitted &&
              prevCommitted.widthBucket !== heightCacheRef.current.currentWidthBucket
                ? 'width_change'
                : 'window_slide',
            anchor: anchorToLock,
            neighbors: prevCommitted?.neighbors,
            expectedOffsetFromViewportTop: expectedOffset,
          }),
          anchorToLock,
        )
      }
    }

    // Step 1 & 2: Two-phase (read-then-write) mounted row measurement with per-row geometry refresh.
    if (list && transcript) {
      syncMountedListChildrenMeasurements(list, v, heightCacheRef.current, rows.length, {
        visible,
      })
    }

    // Step 3: Single scroll-position owner convergence.
    let effectCleanup: (() => void) | undefined
    const mode = scrollModeRef.current
    const followTailPinSignature = `${scopeKey}|${scrollVersion}|${visible ? 1 : 0}|${liveListOffset}|${Math.round(transcript?.clientHeight ?? 0)}|${mountedRowKeys}`
    const layoutRestore = activeLayoutRestore(mode)
    if (mode.kind === 'follow_tail') {
      offsetBridgeRef.current.cancelPendingClampReconcile()
      if (
        visible &&
        scrollVersion &&
        transcript &&
        !hasPendingMessageNavigation &&
        !isPointerSelectingRef.current &&
        lastFollowTailPinSigRef.current !== followTailPinSignature
      ) {
        lastFollowTailPinSigRef.current = followTailPinSignature
        pinFollowTail(transcript)
      }
    } else if (!readingPositionLost && layoutRestore) {
      offsetBridgeRef.current.cancelPendingClampReconcile()
      if (transcript && rows.length > 0) {
        const beforeTop = transcript.scrollTop
        effectCleanup = executeLayoutAnchorRestorePass({
          restore: layoutRestore,
          list,
          transcript,
          rows,
          rowKeys,
          virtualizer: v,
          renderedVirtualRows: virtualRowsRef.current,
          committedTotalSize: renderedTotalSize,
          messageRefs: messageRefs.current,
          writeScrollTop,
          onContinuePass: (nextRestore) => {
            scrollModeRef.current = withActiveLayoutRestore(
              scrollModeRef.current,
              nextRestore,
              nextRestore.anchor,
            )
          },
          onFinish: (captureFreshAnchor) => {
            admittedScrollDriftRef.current = 0
            const curMode = scrollModeRef.current
            const freshAnchor = captureFreshAnchor
              ? readLiveReadingAnchor(transcript)
              : currentLiveAnchor(curMode)
            transitionScrollMode(finishActiveLayoutRestore(curMode, freshAnchor))
          },
          isCurrentRestore: (txId) =>
            activeLayoutRestore(scrollModeRef.current)?.transactionId === txId,
          getCurrentRestore: () => activeLayoutRestore(scrollModeRef.current),
        })
        scrollDiag.recordLayoutAction(
          layoutRestore.origin === 'prepend_older' ? 'layout_prepend_older' : 'layout_window_slide',
          transcript.scrollTop - beforeTop,
          readDiagGeometry(transcript),
          computeContextFlags({
            programmatic: true,
            isPrependCommitting: layoutRestore.origin === 'prepend_older' || isPrependCommitting,
          }),
        )
      }
    } else if (activeGapRestore(mode) || readingPositionLost) {
      offsetBridgeRef.current.cancelPendingClampReconcile()
      const gapRestoreTarget = activeGapRestore(mode)
      const gapReady =
        visible &&
        !document.hidden &&
        !loading &&
        Boolean(snapshot?.messages) &&
        Boolean(transcript) &&
        !historyLoading &&
        !history.warmRefreshPending &&
        !gapRecoveryPending
      if (gapReady && transcript) {
        const aligningTarget =
          gapRestoreTarget && gapRestoreTarget.phase !== 'aligning'
            ? { ...gapRestoreTarget, phase: 'aligning' as const }
            : gapRestoreTarget
        if (
          aligningTarget &&
          aligningTarget !== gapRestoreTarget &&
          mode.kind === 'anchor_restore'
        ) {
          scrollModeRef.current = createAnchorRestoreMode(
            { kind: 'gap_or_visibility', restore: aligningTarget },
            mode.liveAnchor,
          )
        }
        scrollDiag.recordLayoutAction(
          'layout_gap_restore',
          undefined,
          readDiagGeometry(transcript),
          computeContextFlags({ programmatic: true }),
        )
        effectCleanup = executeGapVisibilityRestoreEffect({
          restore: aligningTarget,
          readingPositionLost,
          transcript,
          rows,
          messageRefs: messageRefs.current,
          isFollowTail: () => isFollowTailMode(scrollModeRef.current),
          isStillActive: (txId) =>
            activeGapRestore(scrollModeRef.current)?.transactionId === txId &&
            wasVisibleRef.current,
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
    } else if (transcript && canAutoCompensateItemSize(mode, isPrependCommitting)) {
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

    // Step 4 & 5: Advance committed layout snapshot & record flight diagnostics.
    const postMode = scrollModeRef.current
    const postLayoutRestore = activeLayoutRestore(postMode)
    const postPrependCommitting = isPrependCommittingRef.current
    let nextReadingAnchor: LiveReadingAnchor | undefined
    let nextNeighbors: readonly LiveReadingAnchor[] = prevCommitted?.neighbors ?? []
    if (postLayoutRestore) {
      nextReadingAnchor = postLayoutRestore.anchor
      nextNeighbors = postLayoutRestore.neighbors ?? nextNeighbors
    } else if (
      (postMode.kind === 'reading' ||
        (postMode.kind === 'target_converge' && postMode.phase === 'waiting')) &&
      transcript &&
      !postPrependCommitting
    ) {
      const visibleAnchors = readLiveReadingAnchors(transcript)
      nextReadingAnchor = visibleAnchors[0]
      nextNeighbors = visibleAnchors
      if (nextReadingAnchor) {
        admittedScrollDriftRef.current = 0
        scrollModeRef.current = { ...postMode, liveAnchor: nextReadingAnchor }
      }
    }
    const isAligningTarget = postMode.kind === 'target_converge' && postMode.phase === 'aligning'
    committedLayoutRef.current = {
      scopeKey,
      rowKeys,
      listOffset: liveListOffset,
      widthBucket: heightCacheRef.current.currentWidthBucket,
      totalSize: renderedTotalSize,
      anchor: isAligningTarget ? undefined : (nextReadingAnchor ?? prevCommitted?.anchor),
      neighbors: isAligningTarget ? [] : nextNeighbors,
      scrollTop: transcript?.scrollTop ?? 0,
      viewportHeight: transcript?.clientHeight ?? 0,
    }
    if (transcript) {
      scrollDiag.onLayoutCommit({
        isPrependCommitting: postPrependCommitting,
        hasNewerHistory: hasNewerHistoryRef.current,
        pointerActive: scrollGestureRef.current.hasActivePointerGesture(),
        anchor: nextReadingAnchor,
        anchorSeq: rowSeqAt(nextReadingAnchor?.rowIndex),
        virtualRows: virtualRowsRef.current,
        flags: computeContextFlags({
          isPrependCommitting: postPrependCommitting,
          hasOlder: hasOlderHistoryRef.current,
          hasNewer: hasNewerHistoryRef.current,
          loadingPage: historyLoadingPageRef.current,
        }),
        geometry: readDiagGeometry(transcript),
      })
    }
    return effectCleanup
  }, [
    clearGapRestore,
    clearScrollGesture,
    gapRecoveryPending,
    hasPendingMessageNavigation,
    history.warmRefreshPending,
    historyLoading,
    isPrependCommitting,
    isViewportCommitted,
    listOffset,
    loadLatestForGap,
    loading,
    messageNavigation,
    mountedRowKeys,
    pinFollowTail,
    protectReading,
    readDiagGeometry,
    readLiveReadingAnchor,
    readLiveReadingAnchors,
    readingPositionLost,
    renderedTotalSize,
    residentMessages,
    rowKeys,
    rowSeqAt,
    rows,
    scopeKey,
    scrollDiag,
    scrollModeRevision,
    scrollToIndexFenced,
    scrollVersion,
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

  // Single controlled ResizeObserver owning both container width-bucket invalidation
  // (processed first, pre-empting anchor ownership before virtualizer.measure()) and mounted row resizes.
  useLayoutEffect(() => {
    const content = transcriptContentRef.current
    const viewportEl = transcriptRef.current
    if (!content || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      if (!visibleRef.current || document.hidden) return
      const transcript = transcriptRef.current
      const list = messageListRef.current
      const v = virtualizerRef.current
      let contentEntry: ResizeObserverEntry | undefined
      const rowEntries: Array<{ element: HTMLElement; entry: ResizeObserverEntry }> = []
      for (const entry of entries) {
        if (entry.target === content) {
          contentEntry = entry
        } else if (entry.target === transcript) {
          // Viewport height/width resize handled by follow_tail pin below (F7).
        } else if (entry.target instanceof HTMLElement && entry.target.dataset.pactRowKey) {
          rowEntries.push({ element: entry.target, entry })
        }
      }

      const nextWidth =
        contentEntry?.contentRect.width ??
        (content.getBoundingClientRect().width || content.clientWidth)
      let widthChanged = false
      if (nextWidth > 0) {
        containerWidthRef.current = nextWidth
        if (heightCacheRef.current.syncWidth(nextWidth)) {
          widthChanged = true
          // Pre-empt ownership BEFORE virtualizer.measure() wipes itemSizeCache so active reading
          // (and target_converge waiting) anchors use the pre-resize baseline while existing
          // prepend/gap/aligning/follow_tail owners are preserved untouched.
          const currentMode = scrollModeRef.current
          const activeWidthRestore = activeLayoutRestore(currentMode)
          if (activeWidthRestore?.origin === 'width_change') {
            scrollModeRef.current = withActiveLayoutRestore(
              currentMode,
              {
                ...activeWidthRestore,
                passes: 0,
                startedAligningAt: undefined,
              },
              activeWidthRestore.anchor,
            )
          } else if (
            (currentMode.kind === 'reading' ||
              (currentMode.kind === 'target_converge' && currentMode.phase === 'waiting')) &&
            activeWidthRestore === undefined &&
            transcript
          ) {
            const preResizeAnchor =
              currentLiveAnchor(currentMode) ?? committedLayoutRef.current?.anchor
            const fallbackAnchors = preResizeAnchor ? [] : readLiveReadingAnchors(transcript)
            const anchor = preResizeAnchor ?? fallbackAnchors[0]
            if (anchor) {
              const expectedOffset = anchor.offsetFromViewportTop - admittedScrollDriftRef.current
              admittedScrollDriftRef.current = 0
              scrollModeRef.current = withActiveLayoutRestore(
                currentMode,
                createLayoutAnchorRestore({
                  origin: 'width_change',
                  anchor,
                  expectedOffsetFromViewportTop: expectedOffset,
                  neighbors: committedLayoutRef.current?.neighbors.length
                    ? committedLayoutRef.current.neighbors
                    : fallbackAnchors,
                }),
                anchor,
              )
            }
          }
          suppressAutoCompForWidthMeasureRef.current = true
          try {
            v.measure()
            v.getTotalSize()
            if (list && transcript) {
              syncMountedListChildrenMeasurements(
                list,
                v,
                heightCacheRef.current,
                rowsRef.current.length,
                { visible: visibleRef.current },
              )
            }
          } finally {
            suppressAutoCompForWidthMeasureRef.current = false
          }
          scrollDiag.recordLayoutAction(
            'container_resize',
            Math.round(nextWidth),
            readDiagGeometry(transcript),
          )
          if (activeLayoutRestore(scrollModeRef.current)) {
            bumpScrollModeRevision((rev) => rev + 1)
          }
        }
      }

      if (contentEntry && transcript && list) {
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

      if (!widthChanged && rowEntries.length > 0) {
        syncObservedRowElementsMeasurements(
          rowEntries,
          v,
          heightCacheRef.current,
          rowsRef.current.length,
          { visible: visibleRef.current },
        )
        if (
          transcript &&
          canAutoCompensateItemSize(scrollModeRef.current, isPrependCommittingRef.current)
        ) {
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
        }
      }

      if (transcript && isFollowTailMode(scrollModeRef.current) && !isPointerSelectingRef.current) {
        pinFollowTail(transcript)
      }
    })
    rowResizeObserverRef.current = observer
    observer.observe(content)
    if (viewportEl && viewportEl !== content) {
      observer.observe(viewportEl)
    }
    for (const mounted of mountedRowElementsRef.current.values()) {
      if (mounted.isConnected) {
        try {
          observer.observe(mounted, { box: 'border-box' })
        } catch {
          observer.observe(mounted)
        }
      }
    }
    return () => {
      if (rowResizeObserverRef.current === observer) {
        rowResizeObserverRef.current = null
      }
      observer.disconnect()
    }
  }, [pinFollowTail, readDiagGeometry, readLiveReadingAnchors, scrollDiag])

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
    const elementTop = element.getBoundingClientRect().top
    const viewportTop = transcript ? transcript.getBoundingClientRect().top : 0
    const anchorToken: PrependOlderAnchor = {
      messageId: firstVisible.id,
      rowKey: matchingRow?.key,
      top: elementTop,
      offsetFromViewportTop: elementTop - viewportTop,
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

  const interruptRequestedNavigationForUserScroll = useCallback((): void => {
    const current = scrollModeRef.current
    if (current.kind === 'target_converge') {
      responseNavGenerationRef.current += 1
      if (current.phase === 'waiting' && current.requestedResponse?.id) {
        cancelNavigation?.({ targetMessageId: current.requestedResponse.id })
      }
      setRestorationMessageIds([])
      transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)), {
        notifyRender: Boolean(current.requestedResponse),
      })
      return
    }
    if (current.kind === 'follow_tail' && current.smoothTargetTop !== undefined) {
      scrollModeRef.current = createFollowTailMode()
    }
  }, [cancelNavigation, readLiveReadingAnchor, transitionScrollMode])

  const scrollToBottom = useCallback((): void => {
    const transcript = transcriptRef.current
    if (!transcript) return
    scrollDiag.noteExplicitJump(700)
    if (!messageNavigation?.plan) {
      if (hasPendingMessageNavigation && messageNavigation?.messageId) {
        cancelNavigation?.({ targetMessageId: messageNavigation.messageId })
      }
      dismissCommentNavigation()
    }
    interruptRequestedNavigationForUserScroll()
    settleInitialTail()
    scrollGestureRef.current.clear()
    const targetTop = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
    offsetBridgeRef.current.notifyAuthoritativeOffset(virtualizerRef.current, transcript.scrollTop)
    if (typeof transcript.scrollTo === 'function') {
      try {
        enterFollowTail({ smoothTargetTop: targetTop })
        scrollFenceRef.current.markSmooth(transcript.scrollTop, targetTop)
        transcript.scrollTo({ top: targetTop, behavior: 'smooth' })
        return
      } catch {
        // Fallback below for environments without ScrollToOptions support.
      }
    }
    enterFollowTail()
    writeScrollTop(transcript, targetTop)
  }, [
    cancelNavigation,
    dismissCommentNavigation,
    enterFollowTail,
    hasPendingMessageNavigation,
    interruptRequestedNavigationForUserScroll,
    messageNavigation?.messageId,
    messageNavigation?.plan,
    scrollDiag,
    settleInitialTail,
    writeScrollTop,
  ])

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
    interruptRequestedNavigationForUserScroll()
    enterReadingMode({ clearGesture: true })
  }, [enterReadingMode, interruptRequestedNavigationForUserScroll])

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
      pinFollowTail(transcript)
    },
    [hasProtectedSelection, pinFollowTail, visible],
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
      interruptRequestedNavigationForUserScroll()
      cancelPrepend()
      clearGapRestore()
      scrollFenceRef.current.clear()
    },
    [
      cancelPrepend,
      clearGapRestore,
      interruptRequestedNavigationForUserScroll,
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
      interruptRequestedNavigationForUserScroll()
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
        if (activeGapRestore(current)) {
          enterReadingMode()
        } else if (current.kind === 'reading' && current.suppressAboveFoldForHomeKey) {
          scrollModeRef.current = { ...current, suppressAboveFoldForHomeKey: false }
        }
        scrollGestureRef.current.recordWheel('newer')
        maybePrefetchHistory(transcript, 'newer')
      }
    },
    [
      enterReadingMode,
      interruptRequestedNavigationForUserScroll,
      maybePrefetchHistory,
      readDiagGeometry,
      scrollDiag,
      settleInitialTail,
    ],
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
      interruptRequestedNavigationForUserScroll()
      if (keyDir === 'older') {
        enterReadingMode(
          event.key === 'Home'
            ? { suppressAboveFoldForHomeKey: true }
            : { preserveCompensations: true },
        )
      } else {
        const current = scrollModeRef.current
        if (activeGapRestore(current)) {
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
      interruptRequestedNavigationForUserScroll,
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
            if (!messageNavigation?.plan) {
              if (hasPendingMessageNavigation && messageNavigation?.messageId) {
                cancelNavigation?.({ targetMessageId: messageNavigation.messageId })
              }
              dismissCommentNavigation()
            }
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
      const currentLayoutRestore = activeLayoutRestore(mode)
      let nextAnchor: LiveReadingAnchor | undefined
      if (currentLayoutRestore) {
        if (!isProgrammatic && admittedDirection !== undefined) {
          scrollModeRef.current = withActiveLayoutRestore(
            mode,
            {
              ...currentLayoutRestore,
              expectedOffsetFromViewportTop:
                currentLayoutRestore.expectedOffsetFromViewportTop - (currentTop - prevTop),
            },
            currentLiveAnchor(mode),
          )
        }
      } else if (
        mode.kind === 'reading' ||
        (mode.kind === 'target_converge' && mode.phase === 'waiting')
      ) {
        nextAnchor = readLiveReadingAnchor(element)
        if (nextAnchor) {
          admittedScrollDriftRef.current = 0
          scrollModeRef.current = { ...mode, liveAnchor: nextAnchor }
        } else if (!isProgrammatic && admittedDirection !== undefined) {
          admittedScrollDriftRef.current += currentTop - prevTop
        }
      } else if (mode.kind === 'follow_tail' && mode.smoothTargetTop !== undefined) {
        if (Math.abs(distanceFromBottom) <= 2) {
          scrollModeRef.current = createFollowTailMode()
        } else if (isProgrammatic && !scrollFenceRef.current.isActive()) {
          // Smooth scroll arrived at its initial targetTop while maxScroll grew mid-flight;
          // complete the remaining bottom delta cleanly so follow_tail never strands above tail.
          scrollModeRef.current = createFollowTailMode()
          pinFollowTail(element, { forceInstant: true })
        }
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
      cancelNavigation,
      clearOffscreenOrdinarySelection,
      dismissCommentNavigation,
      enterFollowTail,
      enterReadingMode,
      hasNewerHistory,
      hasOlderHistory,
      hasPendingMessageNavigation,
      hasProtectedSelection,
      maybePrefetchHistory,
      messageNavigation?.messageId,
      messageNavigation?.plan,
      pinFollowTail,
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
