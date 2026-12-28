import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'

import type { AgentRun, MessageCommentAnchor } from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ConversationHistoryControls } from './useConversation'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import { isDelegatedSpecialistMessage } from './conversation-view-helpers'
import {
  clearMessagePulse,
  clearProjectionHighlight,
  focusProjectionRange,
  isProjectionHighlightOwned,
  planSelectionSource,
  pulseMessageTarget,
  reportSelectionSource,
} from './message-selection'
import {
  findDelegatedSpecialistRowIndex,
  isSelectionOffscreenInTranscript,
  resolveTranscriptRowTimelineTarget,
  runRectTargetConvergence,
  type LiveReadingAnchor,
} from './transcript-scroll-engine'
import {
  activeGapRestore,
  createReadingMode,
  createTargetConvergeMode,
  currentLiveAnchor,
  isFollowTailMode,
  type RequestedResponseTarget,
  type TargetConvergeAlignTarget,
  type TranscriptScrollMode,
} from './transcript-scroll-mode'

export const TIMELINE_JUMP_TOP_OFFSET_PX = 28
const TIMELINE_ANCHOR_PROBE_OFFSET_PX = TIMELINE_JUMP_TOP_OFFSET_PX + 12
const TARGET_CONVERGE_MAX_FRAMES = 12
const TARGET_CONVERGE_DEADLINE_MS = 400

function navigationKey(navigation: ConversationMessageNavigation | undefined): string {
  if (!navigation) return ''
  return (
    navigation.navigationId ??
    `${navigation.messageId}:${navigation.startOffset}:${navigation.endOffset}:${navigation.plan?.runId ?? ''}:${navigation.report?.runId ?? ''}`
  )
}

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

export interface UseTranscriptSelectionOptions {
  readonly transcriptRef: RefObject<HTMLElement | null>
  readonly messageRefs: RefObject<Map<string, HTMLElement>>
  readonly messagesRef: RefObject<ConversationViewProjection['messages'] | undefined>
  readonly isPointerSelectingRef: RefObject<boolean>
  readonly onSelectionDetectedRef: RefObject<(() => void) | undefined>
  readonly onStripGapRestoreSelectionRef: RefObject<(() => void) | undefined>
}

/**
 * Owns copy-feedback state, DOM `selectionchange` protection tracking, offscreen ordinary
 * selection cleanup, and explicit transcript selection clearing.
 */
export function useTranscriptSelection(options: UseTranscriptSelectionOptions) {
  const {
    transcriptRef,
    messageRefs,
    messagesRef,
    isPointerSelectingRef,
    onSelectionDetectedRef,
    onStripGapRestoreSelectionRef,
  } = options

  const [copyFeedback, setCopyFeedback] = useState<
    { messageId: string; result: 'copying' | 'copied' | 'failed' } | undefined
  >(undefined)
  const copyFeedbackTimerRef = useRef<number | undefined>(undefined)
  const copyRequestGenerationRef = useRef(0)
  const copyActiveRef = useRef(true)

  const [selectionMessageIds, setSelectionMessageIds] = useState<string[]>([])
  const [selectionPlan, setSelectionPlan] = useState<MessageCommentAnchor['plan']>()
  const [selectionReport, setSelectionReport] = useState<MessageCommentAnchor['report']>()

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
  }, [messagesRef, transcriptRef])

  const clearOffscreenOrdinarySelection = useCallback((): void => {
    if (isPointerSelectingRef.current) return
    const selection = window.getSelection()
    const transcript = transcriptRef.current
    if (
      !selection ||
      selection.isCollapsed ||
      !transcript?.contains(selection.anchorNode) ||
      isProjectionHighlightOwned() ||
      !isSelectionOffscreenInTranscript(
        transcript,
        selection,
        selectionMessageIds,
        selectionPlan?.runId,
        messageRefs.current,
      )
    )
      return
    onStripGapRestoreSelectionRef.current?.()
    selection.removeAllRanges()
    setSelectionMessageIds([])
  }, [
    isPointerSelectingRef,
    messageRefs,
    onStripGapRestoreSelectionRef,
    selectionMessageIds,
    selectionPlan,
    transcriptRef,
  ])

  const clearTranscriptSelection = useCallback(
    (clearOptions?: { readonly keepProjectionHighlight?: boolean | undefined }): void => {
      if (clearOptions?.keepProjectionHighlight && isProjectionHighlightOwned()) return
      const currentSelection = window.getSelection()
      if (transcriptRef.current?.contains(currentSelection?.anchorNode ?? null)) {
        currentSelection?.removeAllRanges()
      }
      setSelectionMessageIds([])
    },
    [transcriptRef],
  )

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
        onSelectionDetectedRef.current?.()
      }
      setSelectionReport((previous) =>
        JSON.stringify(previous) === JSON.stringify(report) ? previous : report,
      )
    }
    document.addEventListener('selectionchange', protectSelection)
    return () => document.removeEventListener('selectionchange', protectSelection)
  }, [messageRefs, messagesRef, onSelectionDetectedRef, transcriptRef])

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

  return {
    copyFeedback,
    copyMessage,
    selectionMessageIds,
    setSelectionMessageIds,
    selectionPlan,
    selectionReport,
    hasProtectedSelection,
    clearOffscreenOrdinarySelection,
    clearTranscriptSelection,
  }
}

export interface TranscriptScrollNavigationPort {
  readonly isSideChat: boolean
  readonly visible: boolean
  readonly loading: boolean
  readonly history: ConversationHistoryControls
  readonly hasNewerHistory: boolean
  readonly snapshot: ConversationViewProjection | undefined
  readonly rows: readonly ConversationTranscriptRow[]
  readonly virtualRows: readonly VirtualItem[]
  readonly mountedRowKeys: string
  readonly runsById: ReadonlyMap<string, AgentRun>
  readonly queuedInputId: string | undefined
  readonly queueDockRef: RefObject<HTMLDivElement | null>
  readonly transcriptRef: RefObject<HTMLElement | null>
  readonly transcriptContentRef: RefObject<HTMLDivElement | null>
  readonly messageRefs: RefObject<Map<string, HTMLElement>>
  readonly virtualizerRef: RefObject<Virtualizer<HTMLElement, Element>>
  readonly scrollModeRef: RefObject<TranscriptScrollMode>
  readonly requestedResponse: RequestedResponseTarget | undefined
  readonly gapRestoreReveal:
    | {
        readonly messageId: string
        readonly selectionStartOffset?: number | undefined
      }
    | undefined
  readonly responseNavGenerationRef: RefObject<number>
  readonly transitionScrollMode: (
    next: TranscriptScrollMode,
    options?: { readonly notifyRender?: boolean | undefined },
  ) => void
  readonly readLiveReadingAnchor: (
    scrollElement: HTMLElement | null,
  ) => LiveReadingAnchor | undefined
  readonly messageNavigation: ConversationMessageNavigation | undefined
  readonly dismissedNavigation: ConversationMessageNavigation | undefined
  readonly dismissCommentNavigation: () => void
  readonly isNavigationApplied: (navigation: ConversationMessageNavigation) => boolean
  readonly markNavigationApplied: (navigation: ConversationMessageNavigation) => void
  readonly hasProtectedSelection: () => boolean
  readonly clearTranscriptSelection: (options?: {
    readonly keepProjectionHighlight?: boolean | undefined
  }) => void
  readonly isViewportCommitted: (transcript: HTMLElement) => boolean
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly scrollToIndexFenced: (
    index: number,
    scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
  ) => void
  readonly scrollToOffsetFenced: (
    offset: number,
    scrollOptions?: { readonly behavior?: 'auto' | 'smooth' },
  ) => void
  readonly settleInitialTail: () => void
  readonly cancelPrepend: () => void
  readonly clearScrollGesture: () => void
  readonly setHistoryReadAround: (messageId: string, historicalSource: boolean) => void
  readonly setRestorationMessageIds: Dispatch<SetStateAction<string[]>>
  readonly clearRestorationState: () => void
  readonly restorationReport: MessageCommentAnchor['report'] | undefined
}

/**
 * Cohesively owns all transcript navigation, Turn Timeline tracking/jumping, saved-response jumps,
 * multi-frame target convergence (`target_converge` mode), and Plan/Report selection reveal.
 */
export function useTranscriptNavigationEffects(port: TranscriptScrollNavigationPort) {
  const {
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
  } = port

  const [activeTimelineAnchor, setActiveTimelineAnchor] = useState<ConversationTimelineAnchor>({
    atLatestTail: true,
  })

  const residentMessages = snapshot?.messages
  const navigationMessage = messageNavigation
    ? residentMessages?.find((message) => message.id === messageNavigation.messageId)
    : undefined
  const ensureMessage = history.ensureMessage
  const protectReading = history.protectReading
  const historyLoading = history.loadingPage
  const gapRecoveryPending = history.gapRecoveryPending

  const startRectTargetConvergence = useCallback(
    (
      getTargetRect: () => DOMRect | undefined,
      targetGen: number,
      align: 'start' | 'center',
      onSettled?: () => void,
      notifyRender = false,
      alignTarget?: TargetConvergeAlignTarget,
    ): void => {
      const transcript = transcriptRef.current
      if (!transcript) {
        onSettled?.()
        return
      }
      transitionScrollMode(createTargetConvergeMode(targetGen, { alignTarget, onSettled }), {
        notifyRender,
      })
      runRectTargetConvergence({
        transcript,
        getTargetRect,
        align,
        topOffsetPx: TIMELINE_JUMP_TOP_OFFSET_PX,
        maxFrames: TARGET_CONVERGE_MAX_FRAMES,
        deadlineMs: TARGET_CONVERGE_DEADLINE_MS,
        isStaleGeneration: () => responseNavGenerationRef.current !== targetGen,
        isCancelled: () =>
          scrollModeRef.current.kind !== 'target_converge' ||
          scrollModeRef.current.generation !== targetGen,
        setFrameId: (id) => {
          const current = scrollModeRef.current
          if (current.kind === 'target_converge' && current.generation === targetGen) {
            scrollModeRef.current = { ...current, activeRafId: id }
          }
        },
        writeScrollTop,
        onStale: () => undefined,
        onFinish: () => {
          const current = scrollModeRef.current
          if (current.kind === 'target_converge' && current.generation === targetGen) {
            transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
          }
        },
      })
    },
    [
      readLiveReadingAnchor,
      responseNavGenerationRef,
      scrollModeRef,
      transcriptRef,
      transitionScrollMode,
      writeScrollTop,
    ],
  )

  const startTargetConvergence = useCallback(
    (
      targetId: string,
      targetGen: number,
      align: 'start' | 'center',
      onSettled?: () => void,
      notifyRender = false,
    ): void => {
      startRectTargetConvergence(
        () => {
          const el = messageRefs.current.get(targetId)
          return el?.isConnected ? el.getBoundingClientRect() : undefined
        },
        targetGen,
        align,
        onSettled,
        notifyRender,
        { messageId: targetId, align },
      )
    },
    [messageRefs, startRectTargetConvergence],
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
    clearMessagePulse()
    clearScrollGesture()
    clearRestorationState()
    transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)), {
      notifyRender: Boolean(requestedResponse),
    })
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
    setHistoryReadAround(messageNavigation.messageId, true)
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
      if (mounted) {
        markNavigationApplied(messageNavigation)
      } else {
        const index = findDelegatedSpecialistRowIndex(
          rows,
          messageNavigation.messageId,
          navigationMessage.runId,
        )
        if (index >= 0) {
          scrollToIndexFenced(index, { align: 'center' })
          markNavigationApplied(messageNavigation)
        }
      }
      return undefined
    }
    const message =
      navigationMessage && mountedRowKeys.length > 0
        ? messageRefs.current.get(messageNavigation.messageId)
        : undefined
    if (!message && navigationMessage) {
      const index = rows.findIndex((row) => row.message?.id === messageNavigation.messageId)
      if (index >= 0) scrollToIndexFenced(index, { align: 'center' })
      return undefined
    }
    if (message) {
      if (isFollowTailMode(scrollModeRef.current)) {
        transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
      }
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
              undefined,
              false,
              { messageId: messageNavigation.messageId, align: 'center' },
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
              undefined,
              false,
              { messageId: messageNavigation.messageId, align: 'center' },
            )
          }
          pulseMessageTarget(message)
          markNavigationApplied(messageNavigation)
          return true
        }
        return false
      }
      const frame = focus()
        ? undefined
        : requestAnimationFrame(() => {
            if (!focus() && !hasProtectedSelection()) markNavigationApplied(messageNavigation)
          })
      return () => {
        if (frame !== undefined) cancelAnimationFrame(frame)
      }
    }
    return undefined
  }, [
    cancelPrepend,
    clearRestorationState,
    clearScrollGesture,
    dismissedNavigation,
    ensureMessage,
    hasProtectedSelection,
    history.warmRefreshPending,
    history.window?.sourceMessageId,
    isNavigationApplied,
    markNavigationApplied,
    messageNavigation,
    messageRefs,
    mountedRowKeys,
    navigationMessage,
    queueDockRef,
    queuedInputId,
    readLiveReadingAnchor,
    requestedResponse,
    responseNavGenerationRef,
    rows,
    runsById,
    scrollModeRef,
    scrollToIndexFenced,
    scrollToOffsetFenced,
    setHistoryReadAround,
    settleInitialTail,
    startRectTargetConvergence,
    transcriptRef,
    transitionScrollMode,
    visible,
  ])

  const projectionHighlightResetKey = `${navigationKey(messageNavigation)}|${navigationKey(dismissedNavigation)}`
  useEffect(() => {
    return () => {
      if (typeof projectionHighlightResetKey === 'string') clearProjectionHighlight()
    }
  }, [projectionHighlightResetKey])

  const isRequestedResponseReady = useCallback(
    (target: RequestedResponseTarget): boolean => {
      if (history.explicitAroundTargetId === target.id) return false
      if (history.failedExplicitAroundTargetId === target.id) return false
      if (target.exitHistoricalSource && history.window?.sourceMessageId) return false
      if (
        target.historicalSource &&
        history.window?.sourceMessageId !== target.id &&
        history.loadingPage
      ) {
        return false
      }
      if (
        gapRecoveryPending ||
        history.warmRefreshPending ||
        history.warmUnverified ||
        Boolean(history.window?.messageMeta[target.id]?.bodyResync)
      ) {
        return false
      }
      return rows.some((row) => row.message?.id === target.id)
    },
    [
      gapRecoveryPending,
      history.explicitAroundTargetId,
      history.failedExplicitAroundTargetId,
      history.loadingPage,
      history.warmRefreshPending,
      history.warmUnverified,
      history.window?.messageMeta,
      history.window?.sourceMessageId,
      rows,
    ],
  )

  // Cancel pending response/timeline jumps when history page fails to load the requested target.
  // Preserves prior reading protection (R10) instead of calling protectReading(undefined).
  useEffect(() => {
    if (!requestedResponse || history.loadingPage || !history.pageError) return
    const currentMode = scrollModeRef.current
    if (
      currentMode.kind !== 'target_converge' ||
      currentMode.requestedResponse !== requestedResponse
    ) {
      return
    }
    if (isRequestedResponseReady(requestedResponse)) {
      return
    }
    responseNavGenerationRef.current += 1
    transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)), {
      notifyRender: true,
    })
    setRestorationMessageIds([])
    clearMessagePulse()
  }, [
    history.loadingPage,
    history.pageError,
    isRequestedResponseReady,
    readLiveReadingAnchor,
    requestedResponse,
    responseNavGenerationRef,
    scrollModeRef,
    setRestorationMessageIds,
    transcriptRef,
    transitionScrollMode,
  ])

  // Mount & converge a requested saved-response or Turn Timeline target once resident and verified.
  useLayoutEffect(() => {
    if (!requestedResponse || !visible) return
    const currentMode = scrollModeRef.current
    if (
      currentMode.kind !== 'target_converge' ||
      currentMode.requestedResponse !== requestedResponse
    ) {
      return
    }
    if (requestedResponse.generation !== responseNavGenerationRef.current) {
      transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)), {
        notifyRender: true,
      })
      return
    }
    if (!isRequestedResponseReady(requestedResponse)) return
    const index = rows.findIndex((row) => row.message?.id === requestedResponse.id)
    if (index < 0) return
    const align = requestedResponse.pulse ? 'start' : 'center'
    scrollToIndexFenced(index, { align })
    const element =
      mountedRowKeys.length > 0 ? messageRefs.current.get(requestedResponse.id) : undefined
    if (!element) return
    if (currentMode.protectOnAlignMessageId === requestedResponse.id) {
      protectReading(requestedResponse.id)
    }
    if (requestedResponse.pulse) {
      pulseMessageTarget(element)
    }
    element.focus({ preventScroll: true })
    const targetId = requestedResponse.id
    const targetGen = requestedResponse.generation
    startTargetConvergence(
      targetId,
      targetGen,
      align,
      () => {
        if (responseNavGenerationRef.current === targetGen) {
          setRestorationMessageIds((cur) => (cur.length === 1 && cur[0] === targetId ? [] : cur))
        }
      },
      true,
    )
  }, [
    isRequestedResponseReady,
    messageRefs,
    mountedRowKeys,
    protectReading,
    readLiveReadingAnchor,
    requestedResponse,
    responseNavGenerationRef,
    rows,
    scrollModeRef,
    scrollToIndexFenced,
    setRestorationMessageIds,
    startTargetConvergence,
    transcriptRef,
    transitionScrollMode,
    visible,
  ])

  // Re-arm an interrupted `target_converge (aligning)` after a same-session incarnation update
  // cancelled its rAF, preserving alignment ownership on the navigation target instead of reverting
  // to the pre-jump reading anchor.
  useLayoutEffect(() => {
    if (!visible || snapshot?.observation.incarnation === undefined) return
    const currentMode = scrollModeRef.current
    if (
      currentMode.kind !== 'target_converge' ||
      currentMode.phase !== 'aligning' ||
      currentMode.activeRafId !== undefined
    ) {
      return
    }
    if (currentMode.generation !== responseNavGenerationRef.current || !currentMode.alignTarget) {
      transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
      return
    }
    const { messageId, align } = currentMode.alignTarget
    const index = rows.findIndex((row) => row.message?.id === messageId)
    if (index < 0) {
      transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcriptRef.current)))
      return
    }
    scrollToIndexFenced(index, { align })
    startTargetConvergence(messageId, currentMode.generation, align, currentMode.onSettled)
  }, [
    readLiveReadingAnchor,
    responseNavGenerationRef,
    rows,
    scrollModeRef,
    scrollToIndexFenced,
    snapshot?.observation.incarnation,
    startTargetConvergence,
    transcriptRef,
    transitionScrollMode,
    visible,
  ])

  const handlePlanReady = useCallback(
    (host: HTMLElement, onApplied?: () => void): (() => void) | undefined => {
      if (!visible || gapRecoveryPending || historyLoading || loading) return undefined
      const reveal = (): boolean => {
        const restore = activeGapRestore(scrollModeRef.current)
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
            Math.abs(
              row.getBoundingClientRect().top -
                transcript.getBoundingClientRect().top -
                restore.offsetFromViewportTop,
            ) > 2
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
          clearRestorationState()
          transitionScrollMode(createReadingMode(readLiveReadingAnchor(transcript)))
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
            undefined,
            false,
            { messageId: messageNavigation.messageId, align: 'center' },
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
      clearRestorationState,
      dismissedNavigation,
      gapRecoveryPending,
      hasProtectedSelection,
      history.window?.sourceMessageId,
      historyLoading,
      isNavigationApplied,
      isViewportCommitted,
      loading,
      markNavigationApplied,
      messageNavigation,
      messageRefs,
      readLiveReadingAnchor,
      responseNavGenerationRef,
      scrollModeRef,
      scrollToOffsetFenced,
      startRectTargetConvergence,
      transcriptRef,
      transitionScrollMode,
      visible,
    ],
  )

  const viewSavedResponse = useCallback(
    (messageId: string): void => {
      settleInitialTail()
      cancelPrepend()
      clearMessagePulse()
      clearScrollGesture()
      setHistoryReadAround(messageId, true)
      const waitingAnchor =
        readLiveReadingAnchor(transcriptRef.current) ?? currentLiveAnchor(scrollModeRef.current)
      const generation = ++responseNavGenerationRef.current
      transitionScrollMode(
        createTargetConvergeMode(generation, {
          phase: 'waiting',
          liveAnchor: waitingAnchor,
          requestedResponse: {
            id: messageId,
            generation,
            pulse: false,
            historicalSource: true,
          },
        }),
        { notifyRender: true },
      )
      setRestorationMessageIds([messageId])
      void history.ensureMessage(messageId)
    },
    [
      cancelPrepend,
      clearScrollGesture,
      history,
      readLiveReadingAnchor,
      responseNavGenerationRef,
      scrollModeRef,
      setHistoryReadAround,
      setRestorationMessageIds,
      settleInitialTail,
      transcriptRef,
      transitionScrollMode,
    ],
  )

  const syncActiveTimelineAnchor = useCallback(
    (scrollElement: HTMLElement | null, committedItems?: readonly VirtualItem[]): void => {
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
        (isFollowTailMode(scrollModeRef.current) ||
          scrollElement.scrollHeight - scrollElement.scrollTop - scrollElement.clientHeight < 36)
      if (atBottom) {
        setActiveTimelineAnchor((prev) =>
          prev.atLatestTail && prev.userMessageId === undefined && prev.sequence === undefined
            ? prev
            : { atLatestTail: true },
        )
        return
      }
      const items = committedItems ?? virtualizerRef.current.getVirtualItems()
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
    [hasNewerHistory, rows, scrollModeRef, virtualizerRef],
  )

  useLayoutEffect(() => {
    if (!visible) return
    syncActiveTimelineAnchor(transcriptRef.current, virtualRows)
  }, [visible, virtualRows, syncActiveTimelineAnchor, transcriptRef])

  const jumpToTimelineTurn = useCallback(
    (userMessageId: string): void => {
      if (!snapshot) return
      settleInitialTail()
      cancelPrepend()
      dismissCommentNavigation()
      clearRestorationState()
      clearTranscriptSelection({ keepProjectionHighlight: true })
      clearScrollGesture()
      setHistoryReadAround(userMessageId, false)
      const waitingAnchor =
        readLiveReadingAnchor(transcriptRef.current) ?? currentLiveAnchor(scrollModeRef.current)
      const generation = ++responseNavGenerationRef.current
      transitionScrollMode(
        createTargetConvergeMode(generation, {
          phase: 'waiting',
          liveAnchor: waitingAnchor,
          protectOnAlignMessageId: userMessageId,
          requestedResponse: {
            id: userMessageId,
            generation,
            pulse: true,
            historicalSource: false,
            exitHistoricalSource: Boolean(history.window?.sourceMessageId),
          },
        }),
        { notifyRender: true },
      )
      setRestorationMessageIds([userMessageId])
      void history.ensureMessage(userMessageId, { historicalSource: false })
    },
    [
      cancelPrepend,
      clearRestorationState,
      clearScrollGesture,
      clearTranscriptSelection,
      dismissCommentNavigation,
      history,
      readLiveReadingAnchor,
      responseNavGenerationRef,
      scrollModeRef,
      setHistoryReadAround,
      setRestorationMessageIds,
      settleInitialTail,
      snapshot,
      transcriptRef,
      transitionScrollMode,
    ],
  )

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
      transcriptContentRef,
      transcriptRef,
      visible,
    ],
  )

  const revealReport =
    messageNavigation && dismissedNavigation !== messageNavigation
      ? messageNavigation.report
      : restorationReport
  const revealReportRequestId =
    messageNavigation && dismissedNavigation !== messageNavigation
      ? messageNavigation.navigationId
      : `restore:${gapRecoveryPending ?? ''}:${gapRestoreReveal?.messageId ?? ''}`
  const revealReportOffset =
    gapRestoreReveal?.selectionStartOffset ?? messageNavigation?.startOffset

  return {
    handlePlanReady,
    revealReport,
    revealReportRequestId,
    revealReportOffset,
    viewSavedResponse,
    jumpToTimelineTurn,
    syncActiveTimelineAnchor,
    timelineBindings,
  }
}
