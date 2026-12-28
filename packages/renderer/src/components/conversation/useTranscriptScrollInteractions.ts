import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
  type UIEvent,
  type WheelEvent,
} from 'react'

import { compareConversationDisplayOrder, CONVERSATION_WINDOW_MESSAGES } from '@pact/contracts'

import type { ConversationViewProjection, ConversationWindow } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import { OLDER_HISTORY_SCROLL_THRESHOLD } from './conversation-view-helpers'
import { conversationWindowEndOrder, conversationWindowStartOrder } from './conversation-window'
import { clearMessagePulse, isProjectionHighlightOwned } from './message-selection'
import {
  computeContextFlags,
  type ScrollDiagGeometry,
  type TranscriptScrollFlightRecorder,
} from './transcript-scroll-diagnostics'
import {
  classifyTranscriptScrollKey,
  computeTranscriptPrefetchThreshold,
  cursorSignature,
  isEditableScrollKeyTarget,
  isNestedScrollableConsumingWheel,
  TRANSCRIPT_BOTTOM_STICK_EPSILON_PX,
  TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_AWAY_MIN_PX,
  type LiveReadingAnchor,
  type ProgrammaticScrollFence,
  type TranscriptVirtualOffsetBridge,
  type UserScrollGestureTracker,
} from './transcript-scroll-engine'
import {
  activeGapRestore,
  activeLayoutRestore,
  activeRequestedResponse,
  createFollowTailMode,
  createReadingMode,
  currentLiveAnchor,
  isFollowTailMode,
  withActiveLayoutRestore,
  type PrependOlderAnchor,
  type TranscriptScrollMode,
} from './transcript-scroll-mode'

export type TranscriptHistoryReadDirection =
  | 'older'
  | 'newer'
  | 'latest'
  | { readonly mode: 'around'; readonly messageId: string; readonly historicalSource: boolean }
  | { readonly mode: 'gap_latest' }
  | { readonly mode: 'gap_around'; readonly messageId: string }

export interface UseTranscriptScrollInteractionsOptions {
  readonly visible: boolean
  readonly loading: boolean
  readonly snapshot: ConversationViewProjection | undefined
  readonly history: ConversationHistoryControls
  readonly historyLoadingPage: boolean
  readonly hasOlderHistory: boolean | undefined
  readonly hasNewerHistory: boolean
  readonly gapRecoveryPending: boolean
  readonly historyResyncToken: number
  readonly hasPendingMessageNavigation: boolean
  readonly messageNavigation: ConversationMessageNavigation | undefined
  readonly virtualRows: readonly VirtualItem[]
  readonly cancelNavigation: ConversationHistoryControls['cancelNavigation']
  readonly loadLatestForGap: () => Promise<void>
  readonly protectReading: ConversationHistoryControls['protectReading']
  readonly transcriptRef: RefObject<HTMLElement | null>
  readonly messageRefs: RefObject<Map<string, HTMLElement>>
  readonly virtualizerRef: RefObject<Virtualizer<HTMLElement, Element>>
  readonly scrollModeRef: RefObject<TranscriptScrollMode>
  readonly inFlightOlderRequestRef: RefObject<PrependOlderAnchor | undefined>
  readonly responseNavGenerationRef: RefObject<number>
  readonly offsetBridgeRef: RefObject<TranscriptVirtualOffsetBridge>
  readonly scrollFenceRef: RefObject<ProgrammaticScrollFence>
  readonly isPointerSelectingRef: RefObject<boolean>
  readonly scrollGestureRef: RefObject<UserScrollGestureTracker>
  readonly admittedScrollDriftRef: RefObject<number>
  readonly lastAttemptedNewerCursorRef: RefObject<string | undefined>
  readonly lastScrollTopRef: RefObject<number>
  readonly historyLoadingPageRef: RefObject<boolean>
  readonly historyWindowRef: RefObject<ConversationWindow | undefined>
  readonly historyReadDirectionRef: RefObject<TranscriptHistoryReadDirection>
  readonly focusAfterPageRef: RefObject<'latest' | undefined>
  readonly appliedGapResyncRef: RefObject<number>
  readonly hasOlderHistoryRef: RefObject<boolean>
  readonly hasNewerHistoryRef: RefObject<boolean>
  readonly rowsRef: RefObject<readonly ConversationTranscriptRow[]>
  readonly virtualRowsRef: RefObject<readonly VirtualItem[]>
  readonly isPrependCommittingRef: RefObject<boolean>
  readonly scrollDiag: TranscriptScrollFlightRecorder
  readonly readDiagGeometry: (el?: HTMLElement | null) => ScrollDiagGeometry
  readonly rowSeqAt: (rowIndex: number | undefined) => number
  readonly clearRestorationState: () => void
  readonly transitionScrollMode: (
    next: TranscriptScrollMode,
    transitionOptions?: { readonly notifyRender?: boolean | undefined },
  ) => void
  readonly settleInitialTail: () => void
  readonly readLiveReadingAnchor: (transcript: HTMLElement | null) => LiveReadingAnchor | undefined
  readonly clearGapRestore: () => void
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly pinFollowTail: (
    element: HTMLElement | null,
    options?: { readonly forceInstant?: boolean },
  ) => void
  readonly enterFollowTail: (options?: { readonly smoothTargetTop?: number | undefined }) => void
  readonly enterReadingMode: (exitOptions?: {
    readonly clearGesture?: boolean | undefined
    readonly clearGapRestore?: boolean | undefined
    readonly preserveCompensations?: boolean | undefined
    readonly suppressAboveFoldForHomeKey?: boolean | undefined
  }) => void
  readonly cancelPrepend: () => void
  readonly hasProtectedSelection: () => boolean
  readonly clearOffscreenOrdinarySelection: () => void
  readonly clearTranscriptSelection: (options?: {
    readonly keepProjectionHighlight?: boolean | undefined
  }) => void
  readonly dismissCommentNavigation: () => void
  readonly viewSavedResponse: (messageId: string) => void
  readonly jumpToTimelineTurn: (userMessageId: string) => void
  readonly syncActiveTimelineAnchor: (
    scrollElement: HTMLElement | null,
    committedItems?: readonly VirtualItem[],
  ) => void
  readonly setRestorationMessageIds: Dispatch<SetStateAction<string[]>>
  readonly setScrolledAwayFromBottom: Dispatch<SetStateAction<boolean>>
  readonly setNearLoadingEdge: Dispatch<SetStateAction<'top' | 'bottom' | undefined>>
  readonly setFocusedRowKey: Dispatch<SetStateAction<string | undefined>>
}

/**
 * Cohesive scroll-interaction and history-edge-pagination hook for the virtual transcript:
 * owns older/newer/latest pagination triggers, smooth bottom convergence, user scroll
 * interruption of in-flight navigation, and pointer/wheel/keyboard/scroll DOM handlers.
 */
export function useTranscriptScrollInteractions(options: UseTranscriptScrollInteractionsOptions) {
  const {
    visible,
    loading,
    snapshot,
    history,
    historyLoadingPage,
    hasOlderHistory,
    hasNewerHistory,
    gapRecoveryPending,
    historyResyncToken,
    hasPendingMessageNavigation,
    messageNavigation,
    virtualRows,
    cancelNavigation,
    loadLatestForGap,
    protectReading,
    transcriptRef,
    messageRefs,
    virtualizerRef,
    scrollModeRef,
    inFlightOlderRequestRef,
    responseNavGenerationRef,
    offsetBridgeRef,
    scrollFenceRef,
    isPointerSelectingRef,
    scrollGestureRef,
    admittedScrollDriftRef,
    lastAttemptedNewerCursorRef,
    lastScrollTopRef,
    historyLoadingPageRef,
    historyWindowRef,
    historyReadDirectionRef,
    focusAfterPageRef,
    appliedGapResyncRef,
    hasOlderHistoryRef,
    hasNewerHistoryRef,
    rowsRef,
    virtualRowsRef,
    isPrependCommittingRef,
    scrollDiag,
    readDiagGeometry,
    rowSeqAt,
    clearRestorationState,
    transitionScrollMode,
    settleInitialTail,
    readLiveReadingAnchor,
    clearGapRestore,
    writeScrollTop,
    pinFollowTail,
    enterFollowTail,
    enterReadingMode,
    cancelPrepend,
    hasProtectedSelection,
    clearOffscreenOrdinarySelection,
    clearTranscriptSelection,
    dismissCommentNavigation,
    viewSavedResponse,
    jumpToTimelineTurn,
    syncActiveTimelineAnchor,
    setRestorationMessageIds,
    setScrolledAwayFromBottom,
    setNearLoadingEdge,
    setFocusedRowKey,
  } = options

  const olderRequestedRef = useRef(false)
  const newerRequestedRef = useRef(false)
  const wasLoadingPageRef = useRef(false)

  const clearZeroProgressOlderAnchor = useCallback(
    (anchorToken: PrependOlderAnchor): void => {
      if (inFlightOlderRequestRef.current !== anchorToken || historyLoadingPageRef.current) return
      const oldest = historyWindowRef.current
        ? conversationWindowStartOrder(historyWindowRef.current)
        : undefined
      if (!oldest || compareConversationDisplayOrder(oldest, anchorToken.beforeDisplay) >= 0) {
        inFlightOlderRequestRef.current = undefined
        setRestorationMessageIds([])
      }
    },
    [historyLoadingPageRef, historyWindowRef, inFlightOlderRequestRef, setRestorationMessageIds],
  )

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
    }
    queueMicrotask(() => clearZeroProgressOlderAnchor(anchorToken))
  }, [
    clearZeroProgressOlderAnchor,
    hasNewerHistoryRef,
    hasOlderHistory,
    hasProtectedSelection,
    history,
    historyReadDirectionRef,
    inFlightOlderRequestRef,
    messageRefs,
    readDiagGeometry,
    readLiveReadingAnchor,
    responseNavGenerationRef,
    rowsRef,
    scrollDiag,
    scrollModeRef,
    setRestorationMessageIds,
    settleInitialTail,
    snapshot,
    transcriptRef,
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
  }, [
    history.pageError,
    history.window,
    historyLoadingPage,
    inFlightOlderRequestRef,
    setRestorationMessageIds,
  ])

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
    hasOlderHistoryRef,
    hasProtectedSelection,
    history,
    historyReadDirectionRef,
    lastAttemptedNewerCursorRef,
    readDiagGeometry,
    readLiveReadingAnchor,
    responseNavGenerationRef,
    scrollDiag,
    scrollModeRef,
    settleInitialTail,
    snapshot,
    transcriptRef,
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
  }, [
    clearRestorationState,
    dismissCommentNavigation,
    focusAfterPageRef,
    inFlightOlderRequestRef,
    lastAttemptedNewerCursorRef,
    protectReading,
    responseNavGenerationRef,
    scrollGestureRef,
    scrollModeRef,
    transitionScrollMode,
  ])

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
    appliedGapResyncRef,
    clearTranscriptSelection,
    focusAfterPageRef,
    history,
    historyReadDirectionRef,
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
  }, [
    cancelNavigation,
    readLiveReadingAnchor,
    responseNavGenerationRef,
    scrollModeRef,
    setRestorationMessageIds,
    transcriptRef,
    transitionScrollMode,
  ])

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
    messageNavigation,
    offsetBridgeRef,
    scrollDiag,
    scrollFenceRef,
    scrollGestureRef,
    settleInitialTail,
    transcriptRef,
    virtualizerRef,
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
    if (historyLoadingPage || (virtualRows.length === 0 && !hasNewerHistory)) return
    const transcript = transcriptRef.current
    const dir = scrollGestureRef.current.activeDirection()
    if (!transcript || !dir || isFollowTailMode(scrollModeRef.current)) return
    maybePrefetchHistory(transcript, dir)
  }, [
    virtualRows,
    hasNewerHistory,
    historyLoadingPage,
    maybePrefetchHistory,
    scrollGestureRef,
    scrollModeRef,
    transcriptRef,
  ])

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
    [hasProtectedSelection, pinFollowTail, scrollModeRef, transcriptRef, visible],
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
    appliedGapResyncRef,
    cancelNavigation,
    gapRecoveryPending,
    hasNewerHistory,
    history,
    historyReadDirectionRef,
    historyResyncToken,
    retireNavigationForLatest,
    scrollDiag,
  ])

  const handleTranscriptFocusCapture = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      const row = event.target.closest<HTMLElement>('[data-pact-row-key]')
      setFocusedRowKey(row?.dataset.pactRowKey)
    },
    [setFocusedRowKey],
  )

  const handleTranscriptBlurCapture = useCallback(
    (event: FocusEvent<HTMLElement>): void => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocusedRowKey(undefined)
    },
    [setFocusedRowKey],
  )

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
      isPointerSelectingRef,
      readDiagGeometry,
      readLiveReadingAnchor,
      scrollDiag,
      scrollFenceRef,
      scrollGestureRef,
      scrollModeRef,
      settleInitialTail,
      transcriptRef,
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
      scrollFenceRef,
      scrollGestureRef,
      scrollModeRef,
      settleInitialTail,
      transcriptRef,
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
      scrollFenceRef,
      scrollGestureRef,
      scrollModeRef,
      settleInitialTail,
      transcriptRef,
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
      admittedScrollDriftRef,
      cancelNavigation,
      clearOffscreenOrdinarySelection,
      dismissCommentNavigation,
      enterFollowTail,
      enterReadingMode,
      hasNewerHistory,
      hasNewerHistoryRef,
      hasOlderHistory,
      hasOlderHistoryRef,
      hasPendingMessageNavigation,
      hasProtectedSelection,
      historyLoadingPageRef,
      isPrependCommittingRef,
      lastScrollTopRef,
      maybePrefetchHistory,
      messageNavigation,
      pinFollowTail,
      protectReading,
      readDiagGeometry,
      readLiveReadingAnchor,
      rowSeqAt,
      scrollDiag,
      scrollFenceRef,
      scrollGestureRef,
      scrollModeRef,
      setNearLoadingEdge,
      setScrolledAwayFromBottom,
      syncActiveTimelineAnchor,
      virtualRowsRef,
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
    historyReadDirectionRef,
    jumpToTimelineTurn,
    lastAttemptedNewerCursorRef,
    loadLatest,
    loadLatestForGap,
    loadNewer,
    loadOlder,
    viewSavedResponse,
  ])

  return {
    loadLatest,
    scrollToBottom,
    beginDetailRead,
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
