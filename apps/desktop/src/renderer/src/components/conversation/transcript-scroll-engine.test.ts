// @vitest-environment jsdom
import { Virtualizer } from '@tanstack/react-virtual'
import { describe, expect, it, vi } from 'vitest'

import type {
  AgentRun,
  ConversationMessage,
  FanoutBatchProjection,
  RoleDelegationSummary,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'

import { projectConversationTranscriptRows } from './transcript-row-projection'
import {
  areVirtualItemsLayoutSynced,
  computeTranscriptWindowSlideMigration,
  estimateTranscriptRowHeight,
  isEditableScrollKeyTarget,
  isNestedScrollableConsumingWheel,
  ProgrammaticScrollFence,
  shouldCompensateItemSizeChange,
  TranscriptHeightCache,
  TranscriptVirtualOffsetBridge,
  transcriptWidthBucket,
  UserScrollGestureTracker,
} from './transcript-scroll-engine'
import {
  activeGapRestore,
  activeRequestedResponse,
  createAnchorRestoreMode,
  createFollowTailMode,
  createReadingMode,
  createTargetConvergeMode,
  currentLiveAnchor,
  executeWindowSlideRestorePass,
  getItemSizeSuppressionFlags,
  isFollowTailMode,
  stripGapRestoreSelection,
} from './transcript-scroll-mode'

const sessionId = crypto.randomUUID()
const now = '2026-12-23T08:00:00.000Z'

function makeMessage(seq: number, overrides?: Partial<ConversationMessage>): ConversationMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    role: 'user',
    state: 'complete',
    sequence: seq,
    content: `Message ${seq}`,
    contentRevision: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeRun(id: string, userMessageId: string, overrides?: Partial<AgentRun>): AgentRun {
  return {
    id,
    sessionId,
    userMessageId,
    agentId: 'claude',
    status: 'completed',
    attemptCount: 1,
    settingsRevision: 1,
    model: null,
    effort: null,
    contextMode: 'incremental_handoff',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

describe('transcript-scroll-engine', () => {
  it('estimates heights content-aware across user, assistant markdown/code/images, work log, and fanout rows', () => {
    const emptyRuns = new Map<string, AgentRun>()
    const shortUserRow: ConversationTranscriptRow = {
      key: 'message:u1',
      message: makeMessage(1, { role: 'user', content: 'Hi' }),
      run: undefined,
    }
    const longAssistantMsg = makeMessage(2, {
      role: 'assistant',
      agentId: 'claude',
      content: `${'Line of detailed analysis.\n'.repeat(18)}\`\`\`ts\nconst x = 1\n\`\`\`\n`,
    })
    const longAssistantRow: ConversationTranscriptRow = {
      key: 'message:a1',
      message: longAssistantMsg,
      run: undefined,
    }
    const fanoutRow: ConversationTranscriptRow = {
      key: 'fanout:b1',
      message: undefined,
      run: undefined,
      fanout: {
        batchId: crypto.randomUUID(),
        entries: Array.from({ length: 4 }, (_, i) => ({ key: `m-${i}` })),
      },
    }

    const userHeight = estimateTranscriptRowHeight(shortUserRow, undefined, emptyRuns, 900)
    const assistantHeight = estimateTranscriptRowHeight(
      longAssistantRow,
      {
        [longAssistantMsg.id]: {
          hasComments: true,
          workLogSummary: {
            segmentOrdinal: 0,
            toolSteps: 3,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: true,
            startedAt: now,
            latestTitle: 'Inspecting files',
          },
        },
      },
      emptyRuns,
      900,
    )
    const fanoutHeight = estimateTranscriptRowHeight(fanoutRow, undefined, emptyRuns, 900)

    expect(userHeight).toBeGreaterThanOrEqual(64)
    expect(assistantHeight).toBeGreaterThan(userHeight * 2)
    expect(fanoutHeight).toBeGreaterThan(200)
  })

  it('evicts oldest LRU entries at capacity, refreshes recency on get, and invalidates on 8px width bucket change', () => {
    const cache = new TranscriptHeightCache(3)
    cache.set('k1', 100)
    cache.set('k2', 200)
    cache.set('k3', 300)
    expect(cache.size).toBe(3)
    // Access k1 so k2 becomes least-recently used.
    expect(cache.get('k1')).toBe(100)
    cache.set('k4', 400)
    expect(cache.size).toBe(3)
    expect(cache.get('k2')).toBeUndefined()
    expect(cache.get('k1')).toBe(100)
    expect(cache.get('k3')).toBe(300)
    expect(cache.get('k4')).toBe(400)

    // Sub-bucket width jitter stays cached.
    expect(cache.syncWidth(901)).toBe(false)
    expect(cache.size).toBe(3)

    // Crossing an 8px bucket boundary clears cached measurements.
    expect(transcriptWidthBucket(900)).not.toBe(transcriptWidthBucket(720))
    expect(cache.syncWidth(720)).toBe(true)
    expect(cache.size).toBe(0)
  })

  it('distinguishes programmatic scroll writes from user scroll via ProgrammaticScrollFence', () => {
    let clock = 1000
    const fence = new ProgrammaticScrollFence({
      windowMs: 120,
      tolerancePx: 4,
      now: () => clock,
    })
    expect(fence.consumeIfProgrammatic(500)).toBe(false)

    fence.mark(1074)
    expect(fence.isActive()).toBe(true)
    // User scroll far away from target is NOT consumed as programmatic.
    expect(fence.consumeIfProgrammatic(820)).toBe(false)
    // Matching target within tolerance IS consumed once.
    expect(fence.consumeIfProgrammatic(1072)).toBe(true)
    expect(fence.isActive()).toBe(false)
    expect(fence.consumeIfProgrammatic(1072)).toBe(false)

    // Expired fence does not match.
    fence.mark(400)
    clock += 200
    expect(fence.consumeIfProgrammatic(400)).toBe(false)

    // Smooth-scroll monotonic frames are consumed as programmatic until target or user reversal.
    fence.markSmooth(200, 1000)
    expect(fence.consumeIfProgrammatic(450)).toBe(true)
    expect(fence.consumeIfProgrammatic(780)).toBe(true)
    expect(fence.consumeIfProgrammatic(1000)).toBe(true)
    expect(fence.isActive()).toBe(false)

    // Reversing direction mid-smooth-scroll immediately cancels the fence.
    fence.markSmooth(200, 1000)
    expect(fence.consumeIfProgrammatic(500)).toBe(true)
    expect(fence.consumeIfProgrammatic(420)).toBe(false)
    expect(fence.isActive()).toBe(false)
  })

  it('allows keyboard scrolling from non-editable child elements while ignoring inputs and Space on buttons', () => {
    const div = document.createElement('div')
    const p = document.createElement('p')
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const button = document.createElement('button')
    div.append(p, input, textarea, button)

    expect(isEditableScrollKeyTarget(p, 'PageUp')).toBe(false)
    expect(isEditableScrollKeyTarget(p, 'End')).toBe(false)
    expect(isEditableScrollKeyTarget(p, ' ')).toBe(false)
    expect(isEditableScrollKeyTarget(input, 'PageUp')).toBe(true)
    expect(isEditableScrollKeyTarget(textarea, 'ArrowUp')).toBe(true)
    expect(isEditableScrollKeyTarget(button, ' ')).toBe(true)
    expect(isEditableScrollKeyTarget(button, 'PageUp')).toBe(false)
  })

  it('admits OverlayScrollbars track-click after pointerup, touch pointercancel fling, and middle-click autoscroll while rejecting opposite-direction layout shrink and expired gestures', () => {
    let clock = 1000
    const tracker = new UserScrollGestureTracker(() => clock)

    // Without an active user gesture, scroll events are rejected (e.g., focus/scroll-into-view).
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.admitScroll('older')).toBe(false)

    // Downward wheel nudge at bottom must NEVER admit an upward layout shrink clamp.
    tracker.recordWheel('newer')
    expect(tracker.admitScroll('older')).toBe(false)
    expect(tracker.admitScroll('newer')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.activeDirection()).toBeUndefined()

    // OverlayScrollbars track click: pointerdown -> pointerup BEFORE first scroll frame (200ms ClickScrollPlugin).
    tracker.beginScrollbar()
    clock += 20
    tracker.onPointerRelease('up')
    clock += 80
    expect(tracker.admitScroll('older')).toBe(true)
    expect(tracker.activeDirection()).toBe('older')
    clock += 120
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('older')).toBe(false)

    // Touch panning: pointerdown -> Chromium pointercancel -> momentum scroll events.
    tracker.beginTouchOrPen()
    clock += 16
    tracker.onPointerRelease('cancel')
    clock += 50
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 150
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 400
    expect(tracker.admitScroll('older')).toBe(false)

    // Middle-click autoscroll stays admitted while active, survives onReachedBottom(), and expires after 1.5s inactivity.
    tracker.beginMiddleClickAutoscroll()
    clock += 100
    expect(tracker.admitScroll('newer')).toBe(true)
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(true)
    clock += 1_600
    expect(tracker.admitScroll('older')).toBe(false)

    // Continuous scrollbar drag down to bottom and back up without pointerup stays admitted.
    tracker.beginScrollbar()
    expect(tracker.admitScroll('newer')).toBe(true)
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(true)
    tracker.onPointerRelease('up')

    // Wheel downward reaching bottom clears directional intent so opposite-direction shrink is rejected.
    tracker.recordWheel('newer')
    tracker.onReachedBottom()
    expect(tracker.admitScroll('older')).toBe(false)
    expect(tracker.admitScroll('newer')).toBe(false)

    // Explicit clear immediately drops directional intent.
    tracker.recordKey('newer')
    tracker.clear()
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.activeDirection()).toBeUndefined()
  })

  it('detects pre-re-render virtual row layout shifts via areVirtualItemsLayoutSynced', () => {
    const rendered = [
      { index: 24, key: 'message:older-24', start: 3492.8, size: 168 },
      { index: 25, key: 'message:anchor', start: 3660.8, size: 112 },
    ]
    const postMeasureCache = [
      { index: 24, key: 'message:older-24', start: 3492.8, size: 107.203125 },
      { index: 25, key: 'message:anchor', start: 3600.003125, size: 112 },
    ]
    expect(areVirtualItemsLayoutSynced(rendered, postMeasureCache)).toBe(false)
    expect(areVirtualItemsLayoutSynced(postMeasureCache, postMeasureCache)).toBe(true)
  })

  it('prevents top-fold spanning downward overshoot and suppresses adjustment during stickToBottom/gapRestore/slide', () => {
    const base = {
      itemStart: 2000,
      itemEnd: 3120,
      hasMeasuredOnce: false,
      viewportTop: 2150,
      activeDirection: 'newer' as const,
      stickToBottom: false,
      suppressForHomeKey: false,
      suppressForPendingSlide: false,
      suppressForPrependCommit: false,
      suppressForGapRestore: false,
    }
    // Downward or stationary first measurement spanning viewportTop must NEVER adjust (-1010px overshoot).
    expect(shouldCompensateItemSizeChange(base)).toBe(false)
    expect(shouldCompensateItemSizeChange({ ...base, activeDirection: undefined })).toBe(false)
    // Upward first measurement spanning viewportTop DOES adjust so visible lower rows stay anchored.
    expect(shouldCompensateItemSizeChange({ ...base, activeDirection: 'older' })).toBe(true)
    // Items strictly above viewportTop (itemEnd <= viewportTop) adjust regardless of direction.
    expect(
      shouldCompensateItemSizeChange({
        ...base,
        itemStart: 1000,
        itemEnd: 2150,
        hasMeasuredOnce: true,
      }),
    ).toBe(true)
    // Suppressed while pinned to bottom, restoring a gap, sliding, prepending, or jumping Home.
    expect(shouldCompensateItemSizeChange({ ...base, itemEnd: 1500, stickToBottom: true })).toBe(
      false,
    )
    expect(
      shouldCompensateItemSizeChange({ ...base, itemEnd: 1500, suppressForGapRestore: true }),
    ).toBe(false)
    expect(
      shouldCompensateItemSizeChange({ ...base, itemEnd: 1500, suppressForPendingSlide: true }),
    ).toBe(false)
    expect(
      shouldCompensateItemSizeChange({ ...base, itemEnd: 1500, suppressForPrependCommit: true }),
    ).toBe(false)
    expect(
      shouldCompensateItemSizeChange({ ...base, itemEnd: 1500, suppressForHomeKey: true }),
    ).toBe(false)
  })

  it('syncs render offset and notifies a real @tanstack/virtual-core Virtualizer via TranscriptVirtualOffsetBridge without 150ms stall, private field hacks, or scrollState.index loops', () => {
    vi.useFakeTimers()
    try {
      const scroller = document.createElement('div')
      Object.defineProperties(scroller, {
        scrollHeight: { configurable: true, value: 10_000 },
        clientHeight: { configurable: true, value: 600 },
      })
      const bridge = new TranscriptVirtualOffsetBridge<HTMLElement, HTMLElement>()
      const fence = new ProgrammaticScrollFence()
      const onChangeCalls: number[] = []
      const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
        count: 100,
        getScrollElement: () => scroller,
        estimateSize: () => 100,
        overscan: 2,
        observeElementRect: (_inst, cb) => {
          cb({ width: 800, height: 600 })
          return () => undefined
        },
        observeElementOffset: bridge.observeElementOffset,
        scrollToFn: (offset, { adjustments }, instance) => {
          if (!instance.scrollElement) return
          instance.scrollElement.scrollTop = offset + (adjustments ?? 0)
        },
        onChange: (inst) => {
          onChangeCalls.push(inst.getVirtualItems()[0]?.index ?? -1)
        },
      })
      const didMount: unknown = Reflect.get(virtualizer, '_didMount')
      const willUpdate: unknown = Reflect.get(virtualizer, '_willUpdate')
      const unmountVirtualizer: unknown =
        typeof didMount === 'function' ? Reflect.apply(didMount, virtualizer, []) : undefined
      if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])
      expect(virtualizer.getVirtualItems()[0]?.index).toBe(0)

      // Render-phase offset sync updates public scrollOffset / scrollAdjustments without onChange.
      const beforeRenderSync = onChangeCalls.length
      virtualizer.scrollAdjustments = -120
      bridge.syncRenderOffset(virtualizer, 1200)
      expect(virtualizer.scrollOffset).toBe(1200)
      expect(virtualizer.scrollAdjustments).toBe(0)
      expect(onChangeCalls.length).toBe(beforeRenderSync)

      // Repeated imperative writeScrollTop calls spaced 50ms apart (< 150ms debounce) must
      // immediately update rendered range via the public observeElementOffset callback.
      for (const [targetTop, expectedMinIndex] of [
        [2500, 20],
        [5200, 48],
        [8600, 80],
      ] as const) {
        const prevCalls = onChangeCalls.length
        const written = bridge.writeScrollTop(scroller, targetTop, virtualizer, fence)
        expect(written).toBe(targetTop)
        scroller.dispatchEvent(new Event('scroll'))
        expect(onChangeCalls.length).toBeGreaterThan(prevCalls)
        expect(virtualizer.getVirtualItems()[0]?.index).toBeGreaterThanOrEqual(expectedMinIndex)
        expect(Reflect.get(virtualizer, '_intendedScrollOffset')).toBeNull()
        vi.advanceTimersByTime(50)
      }

      // scrollToIndex writes DOM scrollTop directly so scrollState remains null with zero reconcile rAFs.
      bridge.scrollToIndex(scroller, virtualizer, fence, 40, 100, { align: 'start' })
      expect(scroller.scrollTop).toBe(4000)
      expect(virtualizer.scrollOffset).toBe(4000)
      expect(Reflect.get(virtualizer, 'scrollState')).toBeNull()
      bridge.writeScrollTop(scroller, 4300, virtualizer, fence)
      expect(scroller.scrollTop).toBe(4300)
      expect(Reflect.get(virtualizer, 'scrollState')).toBeNull()

      // Instant scrollToOffset followed synchronously by writeScrollTop aligns lastTargetOffset
      // so Frame-1 reconcileScroll clears scrollState = null instead of polling for 5000ms.
      bridge.scrollToOffset(scroller, virtualizer, fence, 3000.6)
      bridge.writeScrollTop(scroller, 3400, virtualizer, fence)
      vi.advanceTimersByTime(32)
      expect(scroller.scrollTop).toBe(3400)
      expect(Reflect.get(virtualizer, 'scrollState')).toBeNull()

      // Clamped item-size adjustment handled by returning false never populates _clampedAdjustment.
      scroller.scrollTop = 9350
      bridge.notifyAuthoritativeOffset(virtualizer, 9350)
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (_item, delta, instance) => {
        bridge.syncRenderOffset(instance, scroller.scrollTop)
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        if (scroller.scrollTop + delta > maxScroll) {
          scroller.scrollTop = maxScroll
          bridge.syncRenderOffset(instance, scroller.scrollTop)
          return false
        }
        return true
      }
      virtualizer.resizeItem(90, 260)
      expect(scroller.scrollTop).toBe(9400)
      expect(Reflect.get(virtualizer, '_clampedAdjustment')).toBeNull()

      if (typeof unmountVirtualizer === 'function') {
        Reflect.apply(unmountVirtualizer, undefined, [])
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('detects nested scrollable descendants consuming vertical or horizontal wheel events', () => {
    const transcript = document.createElement('div')
    const pre = document.createElement('pre')
    const code = document.createElement('code')
    pre.style.overflowY = 'auto'
    pre.style.overflowX = 'auto'
    Object.defineProperties(pre, {
      scrollHeight: { configurable: true, value: 400 },
      clientHeight: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 800 },
      clientWidth: { configurable: true, value: 300 },
    })
    pre.scrollTop = 50
    pre.scrollLeft = 0
    pre.append(code)
    transcript.append(pre)
    document.body.append(transcript)
    try {
      expect(isNestedScrollableConsumingWheel(code, transcript, 0, -40)).toBe(true)
      expect(isNestedScrollableConsumingWheel(code, transcript, 0, 40)).toBe(true)
      // SVG icon descendant inside scrollable <pre> also consumes vertical wheel.
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      pre.scrollTop = 40
      pre.append(svg)
      expect(isNestedScrollableConsumingWheel(svg, transcript, 0, -40)).toBe(true)
      // At top boundary, upward wheel bubbles to transcript.
      pre.scrollTop = 0
      expect(isNestedScrollableConsumingWheel(code, transcript, 0, -40)).toBe(false)
      // Horizontal wheel inside scrollable <pre> consumes gesture instead of detaching transcript.
      expect(isNestedScrollableConsumingWheel(code, transcript, 60, -2)).toBe(true)
      expect(isNestedScrollableConsumingWheel(code, transcript, -60, -2)).toBe(false)
    } finally {
      transcript.remove()
    }
  })

  it('preserves in-flight scroll drift during window slide and falls back to deltaPx when anchor is stale', () => {
    const makeRows = (start: number, count: number): ConversationTranscriptRow[] =>
      Array.from({ length: count }, (_, i) => {
        const message = makeMessage(start + i)
        return { key: `message:${start + i}`, message, run: undefined }
      })
    const prevRows = makeRows(0, 10)
    const nextRows = makeRows(2, 10)
    const heightCache = new TranscriptHeightCache()
    for (const r of prevRows) heightCache.set(r.key, 100)
    for (const r of nextRows) heightCache.set(r.key, 100)

    // Fresh anchor with +260px in-flight downward scroll: expectedClientTop shifts by -260px.
    const fresh = computeTranscriptWindowSlideMigration({
      prevRowKeys: prevRows.map((r) => r.key),
      rowKeys: nextRows.map((r) => r.key),
      prevRows,
      rows: nextRows,
      anchor: {
        rowKey: 'message:5',
        messageId: prevRows[5]!.message!.id,
        rowIndex: 5,
        offsetFromViewportTop: 40,
        clientTop: 140,
        capturedAtScrollTop: 500,
      },
      prependAnchor: undefined,
      isPrependCommitting: false,
      currentDomTop: 760,
      viewportClientHeight: 600,
      containerWidth: 900,
      heightCache,
      measurementsCache: [],
      itemSizeCache: new Map(),
      messageMeta: undefined,
      prevMessageMeta: undefined,
      runsById: new Map(),
      prevRunsById: new Map(),
    })
    expect(fresh?.nextScrollOffset).toBe(560)
    expect(fresh?.pendingSlide?.rowKey).toBe('message:5')
    expect(fresh?.pendingSlide?.expectedClientTop).toBe(140 - 260)
    expect(fresh?.pendingSlide?.fallbackTargetScrollTop).toBe(560)

    // Stale anchor far away from live DOM scrollTop: emits pre-commit absolute target with empty
    // rowKey so browser scrollTop clamping during DOM commit is never double-subtracted.
    const stale = computeTranscriptWindowSlideMigration({
      prevRowKeys: prevRows.map((r) => r.key),
      rowKeys: nextRows.map((r) => r.key),
      prevRows,
      rows: nextRows,
      anchor: {
        rowKey: 'message:5',
        messageId: prevRows[5]!.message!.id,
        rowIndex: 5,
        offsetFromViewportTop: 40,
        clientTop: 140,
        capturedAtScrollTop: 500,
      },
      prependAnchor: undefined,
      isPrependCommitting: false,
      currentDomTop: 5000,
      viewportClientHeight: 600,
      containerWidth: 900,
      heightCache,
      measurementsCache: [],
      itemSizeCache: new Map(),
      messageMeta: undefined,
      prevMessageMeta: undefined,
      runsById: new Map(),
      prevRunsById: new Map(),
    })
    expect(stale?.nextScrollOffset).toBe(4800)
    expect(stale?.pendingSlide?.rowKey).toBe('')
    expect(stale?.pendingSlide?.fallbackTargetScrollTop).toBe(4800)
  })

  it('enforces mutually exclusive TranscriptScrollMode invariants, item-size suppression flags, and selection stripping', () => {
    const follow = createFollowTailMode()
    expect(isFollowTailMode(follow)).toBe(true)
    expect(getItemSizeSuppressionFlags(follow, false)).toEqual({
      stickToBottom: true,
      suppressForHomeKey: false,
      suppressForPendingSlide: false,
      suppressForPrependCommit: false,
      suppressForGapRestore: false,
    })

    const anchor = {
      rowKey: 'message:5',
      messageId: 'm5',
      rowIndex: 5,
      offsetFromViewportTop: 32,
      clientTop: 132,
      capturedAtScrollTop: 500,
    }
    const homeReading = createReadingMode(anchor, true)
    expect(isFollowTailMode(homeReading)).toBe(false)
    expect(currentLiveAnchor(homeReading)).toEqual(anchor)
    expect(getItemSizeSuppressionFlags(homeReading, false).suppressForHomeKey).toBe(true)
    expect(getItemSizeSuppressionFlags(homeReading, true).suppressForPrependCommit).toBe(true)

    const gapMode = createAnchorRestoreMode(
      {
        kind: 'gap_or_visibility',
        restore: {
          messageId: 'm5',
          top: 132,
          attempts: 1,
          selection: { messageId: 'm5', startOffset: 2, endOffset: 10 },
        },
      },
      anchor,
    )
    expect(getItemSizeSuppressionFlags(gapMode, false).suppressForGapRestore).toBe(true)
    expect(activeGapRestore(gapMode)?.selection?.endOffset).toBe(10)

    const stripped = stripGapRestoreSelection(gapMode)
    expect(stripped?.restoreMessageId).toBe('m5')
    expect(activeGapRestore(stripped!.nextMode)?.selection).toBeUndefined()
    expect(activeGapRestore(stripped!.nextMode)?.top).toBe(132)
    expect(currentLiveAnchor(stripped!.nextMode)).toEqual(anchor)

    const converge = createTargetConvergeMode(7, {
      requestedResponse: { id: 'm9', generation: 7, pulse: true },
    })
    expect(activeRequestedResponse(converge)).toEqual({ id: 'm9', generation: 7, pulse: true })
    expect(activeGapRestore(converge)).toBeUndefined()
    expect(isFollowTailMode(converge)).toBe(false)
  })

  it('executes window_slide AnchorRestoreTransaction fallback cleanly when anchor is unmounted', () => {
    const scroller = document.createElement('div')
    const list = document.createElement('ol')
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 4000 },
      clientHeight: { configurable: true, value: 600 },
    })
    scroller.scrollTop = 1200
    const bridge = new TranscriptVirtualOffsetBridge()
    const virtualizer = new Virtualizer<HTMLElement, Element>({
      count: 10,
      getScrollElement: () => scroller,
      estimateSize: () => 100,
      observeElementRect: (_inst, cb) => {
        cb({ width: 800, height: 600 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: () => undefined,
    })
    const written: number[] = []
    let finished = false
    executeWindowSlideRestorePass({
      pending: {
        rowKey: '',
        expectedClientTop: 0,
        expectedOffsetFromViewportTop: 0,
        fallbackTargetScrollTop: 1450,
      },
      list,
      transcript: scroller,
      virtualizer,
      renderedVirtualRows: [],
      messageRefs: new Map(),
      writeScrollTop: (_el, nextTop) => {
        written.push(nextTop)
      },
      onContinuePass: () => {
        throw new Error('Fallback window slide should finish in one pass.')
      },
      onFinish: () => {
        finished = true
      },
      isCurrentPending: () => false,
    })
    expect(finished).toBe(true)
    expect(written).toEqual([1450])
  })
})

describe('projectConversationTranscriptRows eb4d6138 Stage 3 row guards', () => {
  function baseSnapshot(
    overrides?: Partial<ConversationViewProjection>,
  ): ConversationViewProjection {
    return {
      observation: { incarnation: 'inc-1', sequence: 1 },
      sessionId,
      session: {
        id: sessionId,
        title: 'Test',
        titleSource: 'local',
        status: 'idle',
        activity: { state: 'idle' },
        hasUnread: false,
        updatedAt: now,
      },
      messages: [],
      draftComments: [],
      commentsRevision: 0,
      activities: [],
      runs: [],
      nativeContexts: [],
      ...overrides,
    }
  }

  it('drops unanchored settled fanout batches and standalone failed specialists while preserving live/retryable tail batches and parentRunId-anchored specialists', () => {
    const evictedRootId = crypto.randomUUID()
    const evictedParentRunId = crypto.randomUUID()
    const residentParentRunId = crypto.randomUUID()
    const residentLeadMsg = makeMessage(100, {
      role: 'assistant',
      agentId: 'claude',
      runId: residentParentRunId,
      replyToMessageId: evictedRootId,
      content: 'Latest Lead synthesis',
    })
    const settledBatchId = crypto.randomUUID()
    const retryableBatchId = crypto.randomUUID()
    const unanchoredFailRunId = crypto.randomUUID()
    const parentAnchoredFailRunId = crypto.randomUUID()
    const parentAnchoredDelId = crypto.randomUUID()

    const residentParentRun = makeRun(residentParentRunId, evictedRootId)
    const unanchoredFailRun = makeRun(unanchoredFailRunId, evictedRootId, {
      roleId: 'role-audit',
      roleSlug: 'audit',
      delegationId: crypto.randomUUID(),
      status: 'failed',
      failureKind: 'agent_process_crash',
    })
    const parentAnchoredFailRun = makeRun(parentAnchoredFailRunId, evictedRootId, {
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: parentAnchoredDelId,
      status: 'failed',
      failureKind: 'agent_process_crash',
    })
    const parentAnchoredDel: RoleDelegationSummary = {
      id: parentAnchoredDelId,
      sessionId,
      rootUserMessageId: evictedRootId,
      parentRunId: residentParentRunId,
      targetRoleId: 'role-perf',
      targetRoleSlug: 'perf',
      targetRoleDisplayName: 'Perf',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Check perf',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      specialistRunId: parentAnchoredFailRunId,
      turnSequenceOrdinal: 1,
      createdAt: now,
      updatedAt: now,
    }

    const settledUnanchoredBatch: FanoutBatchProjection = {
      batchId: settledBatchId,
      parentRunId: evictedParentRunId,
      rootUserMessageId: evictedRootId,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'a',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'b',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
      ],
    }
    const retryableUnanchoredBatch: FanoutBatchProjection = {
      batchId: retryableBatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: evictedRootId,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'a',
          agentId: 'claude',
          status: 'completed',
          resumeFailedAt: now,
          retryBlockedByBatch: false,
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'b',
          agentId: 'claude',
          status: 'completed',
          canSkip: false,
        },
      ],
    }

    const runs = [residentParentRun, unanchoredFailRun, parentAnchoredFailRun]
    const runsById = new Map(runs.map((r) => [r.id, r]))
    const snap = baseSnapshot({
      messages: [residentLeadMsg],
      runs,
      delegations: [parentAnchoredDel],
      fanoutBatches: [settledUnanchoredBatch, retryableUnanchoredBatch],
    })

    // At live tail (hasNewerHistory=false):
    // - settledUnanchoredBatch is DROPPED (eb4d6138)
    // - retryableUnanchoredBatch IS kept at tail
    // - unanchoredFailRun is DROPPED
    // - parentAnchoredFailRun anchors right under residentLeadMsg via parentRunId!
    const tailRows = projectConversationTranscriptRows({
      snapshot: snap,
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(tailRows.some((r) => r.key === `fanout:${settledBatchId}`)).toBe(false)
    expect(tailRows.some((r) => r.key === `fanout:${retryableBatchId}`)).toBe(true)
    expect(tailRows.some((r) => r.run?.id === unanchoredFailRunId)).toBe(false)
    const parentIdx = tailRows.findIndex((r) => r.message?.id === residentLeadMsg.id)
    const anchoredSpecIdx = tailRows.findIndex((r) => r.run?.id === parentAnchoredFailRunId)
    expect(parentIdx).toBeGreaterThanOrEqual(0)
    expect(anchoredSpecIdx).toBe(parentIdx + 1)

    // In historical window (hasNewerHistory=true):
    // even unanchored live/retryable tail batch MUST NOT be spliced below older historical rows!
    const histRows = projectConversationTranscriptRows({
      snapshot: snap,
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: true,
    })
    expect(histRows.some((r) => r.key === `fanout:${settledBatchId}`)).toBe(false)
    expect(histRows.some((r) => r.key === `fanout:${retryableBatchId}`)).toBe(false)
  })

  it('R01: omits off-window older live Batch A (including late-sequence specialist output) at bottom tail and anchors it under Turn A when scrolled up', () => {
    const t0 = '2026-12-24T02:00:00.000Z'
    const t0Spec = '2026-12-24T02:00:05.000Z'
    const tLate = '2026-12-24T03:10:00.000Z'
    const tB = '2026-12-24T03:00:00.000Z'
    const tBSpec = '2026-12-24T03:00:05.000Z'

    const turnAUserId = crypto.randomUUID()
    const turnALeadRunId = crypto.randomUUID()
    const turnALeadMsgId = crypto.randomUUID()
    const batchAId = crypto.randomUUID()
    const batchARunningRunId = crypto.randomUUID()
    const batchALateRunId = crypto.randomUUID()
    const batchALateMsgId = crypto.randomUUID()

    const turnBUserId = crypto.randomUUID()
    const turnBLeadRunId = crypto.randomUUID()
    const turnBLeadMsgId = crypto.randomUUID()
    const batchBId = crypto.randomUUID()

    const turnAUserMsg = makeMessage(1, {
      id: turnAUserId,
      role: 'user',
      createdAt: t0,
      updatedAt: t0,
    })
    const turnALeadMsg = makeMessage(2, {
      id: turnALeadMsgId,
      role: 'assistant',
      agentId: 'claude',
      runId: turnALeadRunId,
      replyToMessageId: turnAUserId,
      content: 'Starting Batch A',
      createdAt: t0,
      updatedAt: t0,
    })
    const batchALateMsg = makeMessage(205, {
      id: batchALateMsgId,
      role: 'assistant',
      agentId: 'claude',
      roleId: 'role-triage',
      roleSlug: 'triage',
      runId: batchALateRunId,
      replyToMessageId: turnAUserId,
      content: 'Late result from Batch A',
      createdAt: tLate,
      updatedAt: tLate,
    })
    const turnBUserMsg = makeMessage(200, {
      id: turnBUserId,
      role: 'user',
      createdAt: tB,
      updatedAt: tB,
    })
    const turnBLeadMsg = makeMessage(201, {
      id: turnBLeadMsgId,
      role: 'assistant',
      agentId: 'claude',
      runId: turnBLeadRunId,
      replyToMessageId: turnBUserId,
      content: 'Starting Batch B',
      createdAt: tB,
      updatedAt: tB,
    })

    const turnALeadRun = makeRun(turnALeadRunId, turnAUserId, {
      createdAt: t0,
      updatedAt: t0,
    })
    const batchARunningRun = makeRun(batchARunningRunId, turnAUserId, {
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: batchAId,
      status: 'running',
      createdAt: t0Spec,
      updatedAt: t0Spec,
    })
    const batchALateRun = makeRun(batchALateRunId, turnAUserId, {
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: batchAId,
      responseMessageId: batchALateMsgId,
      status: 'completed',
      createdAt: t0Spec,
      updatedAt: tLate,
    })
    const turnBLeadRun = makeRun(turnBLeadRunId, turnBUserId, {
      createdAt: tB,
      updatedAt: tB,
    })

    const batchA: FanoutBatchProjection = {
      batchId: batchAId,
      parentRunId: turnALeadRunId,
      rootUserMessageId: turnAUserId,
      members: [
        {
          delegationId: batchARunningRun.delegationId!,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'running',
          specialistRunId: batchARunningRunId,
          canSkip: false,
        },
        {
          delegationId: batchALateRun.delegationId!,
          ordinal: 2,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'completed',
          specialistRunId: batchALateRunId,
          canSkip: false,
        },
      ],
    }
    const batchB: FanoutBatchProjection = {
      batchId: batchBId,
      parentRunId: turnBLeadRunId,
      rootUserMessageId: turnBUserId,
      members: [
        {
          delegationId: crypto.randomUUID(),
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'queued_on_turn',
          canSkip: true,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'aide',
          agentId: 'claude',
          status: 'queued_on_turn',
          canSkip: true,
        },
      ],
    }
    const batchADelegations: RoleDelegationSummary[] = batchA.members.map((m) => ({
      id: m.delegationId,
      sessionId,
      rootUserMessageId: turnAUserId,
      parentRunId: turnALeadRunId,
      fanoutBatchId: batchAId,
      targetRoleId: 'role-triage',
      targetRoleSlug: 'triage',
      targetRoleDisplayName: 'Triage',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Batch A task',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: m.status,
      specialistRunId: m.specialistRunId ?? null,
      turnSequenceOrdinal: m.ordinal,
      createdAt: t0Spec,
      updatedAt: t0Spec,
    }))
    const batchBDelegations: RoleDelegationSummary[] = batchB.members.map((m) => ({
      id: m.delegationId,
      sessionId,
      rootUserMessageId: turnBUserId,
      parentRunId: turnBLeadRunId,
      fanoutBatchId: batchBId,
      targetRoleId: `role-${m.roleSlug}`,
      targetRoleSlug: m.roleSlug,
      targetRoleDisplayName: m.roleSlug,
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Batch B task',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'queued_on_turn',
      specialistRunId: null,
      turnSequenceOrdinal: m.ordinal,
      createdAt: tBSpec,
      updatedAt: tBSpec,
    }))

    // Tail window (Turn A evicted off top, even with late-finishing Batch A specialist message resident).
    const tailRuns = [batchARunningRun, batchALateRun, turnBLeadRun]
    const tailRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnBUserMsg, turnBLeadMsg, batchALateMsg],
        runs: tailRuns,
        delegations: [...batchADelegations, ...batchBDelegations],
        fanoutBatches: [batchB, batchA],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(tailRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(tailRows.some((r) => r.key === `fanout:${batchAId}`)).toBe(false)
    expect(tailRows.some((r) => r.key === `fanout:${batchBId}`)).toBe(true)
    const turnBIdx = tailRows.findIndex((r) => r.message?.id === turnBLeadMsgId)
    const batchBIdx = tailRows.findIndex((r) => r.key === `fanout:${batchBId}`)
    expect(batchBIdx).toBe(turnBIdx + 1)

    // Same tail window WITHOUT late specialist message (pure unanchored older live batch).
    const tailNoLateRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnBUserMsg, turnBLeadMsg],
        runs: tailRuns,
        delegations: [...batchADelegations, ...batchBDelegations],
        fanoutBatches: [batchB, batchA],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(tailRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(tailNoLateRows.some((r) => r.key === `fanout:${batchAId}`)).toBe(false)
    expect(tailNoLateRows.some((r) => r.key === `fanout:${batchBId}`)).toBe(true)

    // Full window (Turn A resident): Batch A anchors directly under Turn A, never below Batch B.
    const fullRuns = [turnALeadRun, batchARunningRun, batchALateRun, turnBLeadRun]
    const fullRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnAUserMsg, turnALeadMsg, turnBUserMsg, turnBLeadMsg, batchALateMsg],
        runs: fullRuns,
        delegations: [...batchADelegations, ...batchBDelegations],
        fanoutBatches: [batchB, batchA],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(fullRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    const turnAIdx = fullRows.findIndex((r) => r.message?.id === turnALeadMsgId)
    const batchAIdx = fullRows.findIndex((r) => r.key === `fanout:${batchAId}`)
    const fullTurnBIdx = fullRows.findIndex((r) => r.message?.id === turnBLeadMsgId)
    const fullBatchBIdx = fullRows.findIndex((r) => r.key === `fanout:${batchBId}`)
    expect(batchAIdx).toBe(turnAIdx + 1)
    expect(fullBatchBIdx).toBe(fullTurnBIdx + 1)
    expect(batchAIdx).toBeLessThan(fullTurnBIdx)
  })

  it('R01b: splices mid-window empty-prose live batch chronologically instead of appending below newer turns', () => {
    const tEarly = '2026-12-24T02:00:00.000Z'
    const tMidBatch = '2026-12-24T02:15:00.000Z'
    const tLate = '2026-12-24T02:30:00.000Z'
    const earlyMsg = makeMessage(10, { role: 'assistant', content: 'Early', createdAt: tEarly })
    const lateMsg = makeMessage(20, { role: 'assistant', content: 'Late', createdAt: tLate })
    const midBatchId = crypto.randomUUID()
    const midParentRunId = crypto.randomUUID()
    const midRootUserId = crypto.randomUUID()
    const midSpecRunId = crypto.randomUUID()
    const midSpecDelId = crypto.randomUUID()
    const midSpecRun = makeRun(midSpecRunId, midRootUserId, {
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: midSpecDelId,
      fanoutBatchId: midBatchId,
      status: 'running',
      createdAt: tMidBatch,
      updatedAt: tMidBatch,
    })
    const midBatch: FanoutBatchProjection = {
      batchId: midBatchId,
      parentRunId: midParentRunId,
      rootUserMessageId: midRootUserId,
      members: [
        {
          delegationId: midSpecDelId,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'running',
          specialistRunId: midSpecRunId,
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'aide',
          agentId: 'claude',
          status: 'queued_on_turn',
          canSkip: true,
        },
      ],
    }

    const rows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [earlyMsg, lateMsg],
        runs: [midSpecRun],
        fanoutBatches: [midBatch],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map([[midSpecRun.id, midSpecRun]]),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(rows.map((r) => r.key)).toEqual([
      `message:${earlyMsg.id}`,
      `fanout:${midBatchId}`,
      `message:${lateMsg.id}`,
    ])
  })

  it('R04: omits off-window older standalone live specialist at bottom tail instead of appending below newer turns', () => {
    const tOld = '2026-12-24T01:00:00.000Z'
    const tNew = '2026-12-24T03:00:00.000Z'
    const oldRootUserId = crypto.randomUUID()
    const oldParentRunId = crypto.randomUUID()
    const oldSpecRunId = crypto.randomUUID()
    const oldDelId = crypto.randomUUID()
    const newMsg = makeMessage(50, { role: 'assistant', content: 'Latest reply', createdAt: tNew })
    const oldSpecRun = makeRun(oldSpecRunId, oldRootUserId, {
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: oldDelId,
      status: 'running',
      createdAt: tOld,
      updatedAt: tOld,
    })
    const oldDel: RoleDelegationSummary = {
      id: oldDelId,
      sessionId,
      rootUserMessageId: oldRootUserId,
      parentRunId: oldParentRunId,
      targetRoleId: 'role-perf',
      targetRoleSlug: 'perf',
      targetRoleDisplayName: 'Perf',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Old live task',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'running',
      specialistRunId: oldSpecRunId,
      turnSequenceOrdinal: 1,
      createdAt: tOld,
      updatedAt: tOld,
    }

    const rows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [newMsg],
        runs: [oldSpecRun],
        delegations: [oldDel],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map([[oldSpecRun.id, oldSpecRun]]),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(rows.some((r) => r.run?.id === oldSpecRunId)).toBe(false)
    expect(rows.map((r) => r.key)).toEqual([`message:${newMsg.id}`])
  })

  it('Finding 1: late-finishing fanout or standalone specialist messages do not poison floor timestamps and leak older live work into tail window', () => {
    const tA1 = '2026-12-24T02:00:02.000Z'
    const tA2 = '2026-12-24T02:30:00.000Z'
    const tB = '2026-12-24T03:00:00.000Z'
    const tLate = '2026-12-24T03:10:00.000Z'

    const turnA1UserId = crypto.randomUUID()
    const turnA2UserId = crypto.randomUUID()
    const turnBUserId = crypto.randomUUID()
    const turnA1BatchId = crypto.randomUUID()
    const turnA2BatchId = crypto.randomUUID()

    const lateFanoutRunId = crypto.randomUUID()
    const lateFanoutMsgId = crypto.randomUUID()
    const lateFanoutDelId = crypto.randomUUID()
    const oldStandaloneRunId = crypto.randomUUID()
    const oldStandaloneDelId = crypto.randomUUID()

    const lateFanoutRun = makeRun(lateFanoutRunId, turnA1UserId, {
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: lateFanoutDelId,
      fanoutBatchId: turnA1BatchId,
      responseMessageId: lateFanoutMsgId,
      status: 'completed',
      createdAt: tA1,
      updatedAt: tLate,
    })
    const lateFanoutMsg = makeMessage(205, {
      id: lateFanoutMsgId,
      role: 'assistant',
      agentId: 'claude',
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: lateFanoutDelId,
      runId: lateFanoutRunId,
      replyToMessageId: turnA1UserId,
      content: 'Late fanout specialist',
      createdAt: tLate,
      updatedAt: tLate,
    })
    const oldStandaloneRun = makeRun(oldStandaloneRunId, turnA2UserId, {
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: oldStandaloneDelId,
      status: 'running',
      createdAt: tA2,
      updatedAt: tA2,
    })
    const oldStandaloneDel: RoleDelegationSummary = {
      id: oldStandaloneDelId,
      sessionId,
      rootUserMessageId: turnA2UserId,
      parentRunId: crypto.randomUUID(),
      targetRoleId: 'role-perf',
      targetRoleSlug: 'perf',
      targetRoleDisplayName: 'Perf',
      targetRoleRevision: 1,
      targetAgentId: 'claude',
      goal: 'Old A2 standalone',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'running',
      specialistRunId: oldStandaloneRunId,
      turnSequenceOrdinal: 1,
      createdAt: tA2,
      updatedAt: tA2,
    }
    const turnA1Batch: FanoutBatchProjection = {
      batchId: turnA1BatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: turnA1UserId,
      members: [
        {
          delegationId: lateFanoutDelId,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'completed',
          specialistRunId: lateFanoutRunId,
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'running',
          canSkip: false,
        },
      ],
    }
    const turnBMsg = makeMessage(200, {
      role: 'assistant',
      agentId: 'claude',
      replyToMessageId: turnBUserId,
      content: 'Latest Lead turn B',
      createdAt: tB,
      updatedAt: tB,
    })

    // (a) Late fanout specialist message must NOT lower firstResidentMs and leak old A2 standalone specialist.
    const rowsA = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnBMsg, lateFanoutMsg],
        runs: [lateFanoutRun, oldStandaloneRun],
        delegations: [oldStandaloneDel],
        fanoutBatches: [turnA1Batch],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map([
        [lateFanoutRun.id, lateFanoutRun],
        [oldStandaloneRun.id, oldStandaloneRun],
      ]),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(rowsA.some((r) => r.run?.id === oldStandaloneRunId)).toBe(false)
    expect(rowsA.some((r) => r.key === `fanout:${turnA1BatchId}`)).toBe(false)

    // (b) Late standalone specialist message must NOT lower firstNonFanoutOriginMs and leak old A2 live batch.
    const lateStandaloneRunId = crypto.randomUUID()
    const lateStandaloneMsgId = crypto.randomUUID()
    const lateStandaloneDelId = crypto.randomUUID()
    const lateStandaloneRun = makeRun(lateStandaloneRunId, turnA1UserId, {
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: lateStandaloneDelId,
      responseMessageId: lateStandaloneMsgId,
      status: 'completed',
      createdAt: tA1,
      updatedAt: tLate,
    })
    const lateStandaloneMsg = makeMessage(206, {
      id: lateStandaloneMsgId,
      role: 'assistant',
      agentId: 'claude',
      roleId: 'role-perf',
      roleSlug: 'perf',
      delegationId: lateStandaloneDelId,
      runId: lateStandaloneRunId,
      replyToMessageId: turnA1UserId,
      content: 'Late standalone specialist',
      createdAt: tLate,
      updatedAt: tLate,
    })
    const batchA2SpecRunId = crypto.randomUUID()
    const batchA2SpecRun = makeRun(batchA2SpecRunId, turnA2UserId, {
      roleId: 'role-triage',
      roleSlug: 'triage',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: turnA2BatchId,
      status: 'running',
      createdAt: tA2,
      updatedAt: tA2,
    })
    const batchA2: FanoutBatchProjection = {
      batchId: turnA2BatchId,
      parentRunId: crypto.randomUUID(),
      rootUserMessageId: turnA2UserId,
      members: [
        {
          delegationId: batchA2SpecRun.delegationId!,
          ordinal: 1,
          roleSlug: 'triage',
          agentId: 'claude',
          status: 'running',
          specialistRunId: batchA2SpecRunId,
          canSkip: false,
        },
        {
          delegationId: crypto.randomUUID(),
          ordinal: 2,
          roleSlug: 'aide',
          agentId: 'claude',
          status: 'queued_on_turn',
          canSkip: true,
        },
      ],
    }
    const rowsB = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnBMsg, lateStandaloneMsg],
        runs: [lateStandaloneRun, batchA2SpecRun],
        fanoutBatches: [batchA2],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map([
        [lateStandaloneRun.id, lateStandaloneRun],
        [batchA2SpecRun.id, batchA2SpecRun],
      ]),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(rowsB.some((r) => r.key === `fanout:${turnA2BatchId}`)).toBe(false)
  })

  it('Finding 3: retains all settled member-only batches when collapsed starts empty, preserves direct batch positions across splices, and omits evicted late direct batches', () => {
    const t1 = '2026-12-24T01:00:00.000Z'
    const tMid = '2026-12-24T02:00:00.000Z'
    const t2 = '2026-12-24T02:30:00.000Z'
    const tB = '2026-12-24T03:00:00.000Z'
    const tLate = '2026-12-24T03:10:00.000Z'

    // (a) Initially-empty collapsed with 2 settled member-only batches in historical window: both emitted.
    const b1 = crypto.randomUUID()
    const b2 = crypto.randomUUID()
    const u1 = crypto.randomUUID()
    const u2 = crypto.randomUUID()
    const r1a = makeRun(crypto.randomUUID(), u1, {
      roleId: 'role-a',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: b1,
      createdAt: t1,
      updatedAt: t1,
    })
    const r1b = makeRun(crypto.randomUUID(), u1, {
      roleId: 'role-b',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: b1,
      createdAt: t1,
      updatedAt: t1,
    })
    const r2a = makeRun(crypto.randomUUID(), u2, {
      roleId: 'role-a',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: b2,
      createdAt: t2,
      updatedAt: t2,
    })
    const r2b = makeRun(crypto.randomUUID(), u2, {
      roleId: 'role-b',
      delegationId: crypto.randomUUID(),
      fanoutBatchId: b2,
      createdAt: t2,
      updatedAt: t2,
    })
    const m1 = makeMessage(1, {
      role: 'assistant',
      runId: r1a.id,
      replyToMessageId: u1,
      content: 'b1',
      createdAt: t1,
    })
    const m2 = makeMessage(2, {
      role: 'assistant',
      runId: r2a.id,
      replyToMessageId: u2,
      content: 'b2',
      createdAt: t2,
    })
    const memberOnlyRuns = [r1a, r1b, r2a, r2b]
    const memberOnlyRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [m1, m2],
        runs: memberOnlyRuns,
        fanoutBatches: [
          {
            batchId: b1,
            parentRunId: crypto.randomUUID(),
            rootUserMessageId: u1,
            members: [
              {
                delegationId: r1a.delegationId!,
                ordinal: 1,
                roleSlug: 'a',
                agentId: 'claude',
                status: 'completed',
                specialistRunId: r1a.id,
                canSkip: false,
              },
              {
                delegationId: r1b.delegationId!,
                ordinal: 2,
                roleSlug: 'b',
                agentId: 'claude',
                status: 'completed',
                specialistRunId: r1b.id,
                canSkip: false,
              },
            ],
          },
          {
            batchId: b2,
            parentRunId: crypto.randomUUID(),
            rootUserMessageId: u2,
            members: [
              {
                delegationId: r2a.delegationId!,
                ordinal: 1,
                roleSlug: 'a',
                agentId: 'claude',
                status: 'completed',
                specialistRunId: r2a.id,
                canSkip: false,
              },
              {
                delegationId: r2b.delegationId!,
                ordinal: 2,
                roleSlug: 'b',
                agentId: 'claude',
                status: 'completed',
                specialistRunId: r2b.id,
                canSkip: false,
              },
            ],
          },
        ],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(memberOnlyRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: true,
    })
    expect(memberOnlyRows.map((r) => r.key)).toEqual([`fanout:${b1}`, `fanout:${b2}`])

    // (b) Two unanchored direct multi-@role batches separated by an unrelated message stay in order.
    const db1 = crypto.randomUUID()
    const db2 = crypto.randomUUID()
    const du1 = crypto.randomUUID()
    const du2 = crypto.randomUUID()
    const dr1a = makeRun(crypto.randomUUID(), du1, {
      roleId: 'role-a',
      fanoutBatchId: db1,
      createdAt: t1,
      updatedAt: t1,
    })
    const dr1b = makeRun(crypto.randomUUID(), du1, {
      roleId: 'role-b',
      fanoutBatchId: db1,
      createdAt: t1,
      updatedAt: t1,
    })
    const dr2a = makeRun(crypto.randomUUID(), du2, {
      roleId: 'role-a',
      fanoutBatchId: db2,
      createdAt: t2,
      updatedAt: t2,
    })
    const dr2b = makeRun(crypto.randomUUID(), du2, {
      roleId: 'role-b',
      fanoutBatchId: db2,
      createdAt: t2,
      updatedAt: t2,
    })
    const dm1 = makeMessage(1, {
      role: 'assistant',
      runId: dr1a.id,
      replyToMessageId: du1,
      content: 'db1',
      createdAt: t1,
    })
    const midMsg = makeMessage(5, {
      role: 'assistant',
      content: 'Middle unrelated turn',
      createdAt: tMid,
    })
    const dm2 = makeMessage(10, {
      role: 'assistant',
      runId: dr2a.id,
      replyToMessageId: du2,
      content: 'db2',
      createdAt: t2,
    })
    const directRuns = [dr1a, dr1b, dr2a, dr2b]
    const directRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [dm1, midMsg, dm2],
        runs: directRuns,
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(directRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(directRows.map((r) => r.key)).toEqual([
      `fanout:${db1}`,
      `message:${midMsg.id}`,
      `fanout:${db2}`,
    ])

    // (c) Evicted older direct multi-@role batch with a late specialist message after Turn B is omitted at bottom tail.
    const lateDb = crypto.randomUUID()
    const oldDu = crypto.randomUUID()
    const lateDr1 = makeRun(crypto.randomUUID(), oldDu, {
      roleId: 'role-a',
      fanoutBatchId: lateDb,
      createdAt: t1,
      updatedAt: tLate,
    })
    const lateDr2 = makeRun(crypto.randomUUID(), oldDu, {
      roleId: 'role-b',
      fanoutBatchId: lateDb,
      status: 'running',
      createdAt: t1,
      updatedAt: t1,
    })
    const lateDm1 = makeMessage(205, {
      role: 'assistant',
      runId: lateDr1.id,
      replyToMessageId: oldDu,
      content: 'Late direct member',
      createdAt: tLate,
      updatedAt: tLate,
    })
    const turnBMsg = makeMessage(200, {
      role: 'assistant',
      content: 'Turn B reply',
      createdAt: tB,
      updatedAt: tB,
    })
    const lateDirectRuns = [lateDr1, lateDr2]
    const lateDirectTailRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [turnBMsg, lateDm1],
        runs: lateDirectRuns,
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(lateDirectRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    expect(lateDirectTailRows.some((r) => r.key === `fanout:${lateDb}`)).toBe(false)
    expect(lateDirectTailRows.map((r) => r.key)).toEqual([`message:${turnBMsg.id}`])
  })

  it('prevents double-subtraction on normal-flow pre-clamping across single-row and mixed multi-row batches and clears deferred clamp retries via reconcilePostBatchMaxScroll', async () => {
    let domScrollHeight = 8873
    let domScrollTop = 0
    const scroller = document.createElement('div')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 648 },
      scrollHeight: {
        configurable: true,
        get: () => domScrollHeight,
      },
      scrollTop: {
        configurable: true,
        get: () => domScrollTop,
        set: (value: number) => {
          const maxScroll = Math.max(0, domScrollHeight - 648)
          domScrollTop = Math.max(0, Math.min(value, maxScroll))
        },
      },
    })
    const shrinkDomHeight = (nextHeight: number) => {
      domScrollHeight = nextHeight
      const maxScroll = Math.max(0, domScrollHeight - 648)
      if (domScrollTop > maxScroll) domScrollTop = maxScroll
    }

    const bridge = new TranscriptVirtualOffsetBridge<HTMLElement, HTMLElement>()
    const fence = new ProgrammaticScrollFence()
    const estimates = Array.from({ length: 25 }, (_, i) => (i === 12 ? 1157 : 350))
    const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
      count: 25,
      getScrollElement: () => scroller,
      estimateSize: (index) => estimates[index] ?? 350,
      overscan: 2,
      observeElementRect: (_inst, cb) => {
        cb({ width: 900, height: 648 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: (offset, { adjustments }, instance) => {
        if (!instance.scrollElement) return
        instance.scrollElement.scrollTop = offset + (adjustments ?? 0)
      },
      onChange: () => undefined,
    })
    const didMount: unknown = Reflect.get(virtualizer, '_didMount')
    const willUpdate: unknown = Reflect.get(virtualizer, '_willUpdate')
    const unmount: unknown =
      typeof didMount === 'function' ? Reflect.apply(didMount, virtualizer, []) : undefined
    if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])

    try {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
        const virtualTop =
          (instance.scrollOffset ?? scroller.scrollTop) + instance.scrollAdjustments
        const shouldAdjust = shouldCompensateItemSizeChange({
          itemStart: item.start,
          itemEnd: item.end,
          hasMeasuredOnce: instance.itemSizeCache.has(item.key),
          viewportTop: virtualTop,
          activeDirection: 'older',
          stickToBottom: false,
          suppressForHomeKey: false,
          suppressForPendingSlide: false,
          suppressForPrependCommit: false,
          suppressForGapRestore: false,
        })
        if (!shouldAdjust) return false
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        fence.mark(Math.max(0, Math.min(virtualTop + delta, maxScroll)))
        return true
      }

      // Case 1: Single-row normal-flow shrink near bottom pre-clamps el.scrollTop (7985 -> 7186)
      // before resizeItem(-1039) runs. Must land at 7985 - 1039 = 6946, NOT 7186 - 1039 = 6147.
      bridge.writeScrollTop(scroller, 7985, virtualizer, fence)
      expect(scroller.scrollTop).toBe(7985)
      expect(virtualizer.scrollOffset).toBe(7985)
      shrinkDomHeight(8873 - 1039) // newMaxScroll = 7186 -> Chromium pre-clamps scrollTop to 7186
      expect(scroller.scrollTop).toBe(7186)
      virtualizer.resizeItem(12, 118) // delta = 118 - 1157 = -1039
      expect(virtualizer.scrollOffset).toBe(6946)
      expect(scroller.scrollTop).toBe(6946)
      expect(bridge.reconcilePostBatchMaxScroll(scroller, virtualizer, fence)).toBeUndefined()

      // Case 2: Mixed multi-row commit (+400 on row 10, -900 on row 11) where net DOM height shrinks
      // by -500 before either resizeItem runs. Must accumulate algebraically (8000 + 400 - 900 = 7500),
      // NOT prematurely clamp row 10 to maxScroll and double-subtract on row 11.
      const mixedEstimates = Array.from({ length: 25 }, (_, i) =>
        i === 10 ? 350 : i === 11 ? 1000 : 350,
      )
      const mixedBridge = new TranscriptVirtualOffsetBridge<HTMLElement, HTMLElement>()
      const mixedVirtualizer = new Virtualizer<HTMLElement, HTMLElement>({
        count: 25,
        getScrollElement: () => scroller,
        estimateSize: (index) => mixedEstimates[index] ?? 350,
        overscan: 2,
        observeElementRect: (_inst, cb) => {
          cb({ width: 900, height: 648 })
          return () => undefined
        },
        observeElementOffset: mixedBridge.observeElementOffset,
        scrollToFn: (offset, { adjustments }, instance) => {
          if (!instance.scrollElement) return
          instance.scrollElement.scrollTop = offset + (adjustments ?? 0)
        },
        onChange: () => undefined,
      })
      const mixedDidMount: unknown = Reflect.get(mixedVirtualizer, '_didMount')
      const mixedWillUpdate: unknown = Reflect.get(mixedVirtualizer, '_willUpdate')
      const mixedUnmount: unknown =
        typeof mixedDidMount === 'function'
          ? Reflect.apply(mixedDidMount, mixedVirtualizer, [])
          : undefined
      if (typeof mixedWillUpdate === 'function')
        Reflect.apply(mixedWillUpdate, mixedVirtualizer, [])
      try {
        mixedVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
          const virtualTop =
            (instance.scrollOffset ?? scroller.scrollTop) + instance.scrollAdjustments
          const shouldAdjust = shouldCompensateItemSizeChange({
            itemStart: item.start,
            itemEnd: item.end,
            hasMeasuredOnce: instance.itemSizeCache.has(item.key),
            viewportTop: virtualTop,
            activeDirection: 'older',
            stickToBottom: false,
            suppressForHomeKey: false,
            suppressForPendingSlide: false,
            suppressForPrependCommit: false,
            suppressForGapRestore: false,
          })
          if (!shouldAdjust) return false
          fence.mark(
            Math.max(
              0,
              Math.min(
                virtualTop + delta,
                Math.max(0, scroller.scrollHeight - scroller.clientHeight),
              ),
            ),
          )
          return true
        }
        domScrollHeight = 8848 // maxScroll = 8200
        mixedBridge.writeScrollTop(scroller, 8000, mixedVirtualizer, fence)
        shrinkDomHeight(8848 - 500) // +400 - 900 = -500 -> newMaxScroll = 7700, pre-clamped scrollTop = 7700
        expect(scroller.scrollTop).toBe(7700)
        mixedVirtualizer.resizeItem(10, 750) // delta = +400 -> virtualOffset = 8400
        mixedVirtualizer.resizeItem(11, 100) // delta = -900 -> virtualOffset = 7500 <= 7700
        expect(mixedVirtualizer.scrollOffset).toBe(7500)
        expect(scroller.scrollTop).toBe(7500)

        // Case 3: Post-batch reconcilePostBatchMaxScroll clears deferred clamp retry when above-fold
        // growth exceeds maxScroll (e.g. below-fold simultaneously shrank), so subsequent streaming
        // growth never jumps scrollTop upward.
        domScrollHeight = 8448 // maxScroll = 7800
        mixedBridge.writeScrollTop(scroller, 7600, mixedVirtualizer, fence)
        shrinkDomHeight(8148) // below-fold shrank -> maxScroll = 7500
        mixedVirtualizer.resizeItem(9, 850) // delta = +500 -> virtualOffset = 8100 > maxScroll 7500
        const reconciled = mixedBridge.reconcilePostBatchMaxScroll(
          scroller,
          mixedVirtualizer,
          fence,
        )
        expect(reconciled).toBe(7500)
        expect(mixedVirtualizer.scrollOffset).toBe(7500)
        expect(scroller.scrollTop).toBe(7500)

        // Subsequent live-stream scrollHeight growth must NOT trigger a deferred clamp jump.
        domScrollHeight = 9148
        if (typeof mixedWillUpdate === 'function')
          Reflect.apply(mixedWillUpdate, mixedVirtualizer, [])
        expect(scroller.scrollTop).toBe(7500)
        expect(mixedVirtualizer.scrollOffset).toBe(7500)

        // Case 4 (F2): Async ResizeObserver over-clamp clears via microtask even if a native scroll
        // event wrote scrollOffset back to maxScroll before reconcilePostBatchMaxScroll runs.
        domScrollHeight = 8448 // maxScroll = 7800
        mixedBridge.writeScrollTop(scroller, 7600, mixedVirtualizer, fence)
        shrinkDomHeight(8148) // maxScroll = 7500
        mixedBridge.noteItemSizeAdjustment(8100, 7500, () => {
          mixedBridge.reconcilePostBatchMaxScroll(scroller, mixedVirtualizer, fence)
        })
        mixedVirtualizer.resizeItem(8, 850) // delta = +500 -> arms _clampedAdjustment at maxAtWrite = 7500
        // Simulate native scroll event clamping scrollOffset back to 7500 (|7500 - 7500| < 1.5 leaves _clampedAdjustment armed).
        scroller.dispatchEvent(new Event('scroll'))
        expect(mixedVirtualizer.scrollOffset).toBe(7500)
        // Reconcile even when scrollOffset === maxScroll because pendingClampReconcile is set.
        const reconciledAfterScroll = mixedBridge.reconcilePostBatchMaxScroll(
          scroller,
          mixedVirtualizer,
          fence,
        )
        expect(reconciledAfterScroll).toBe(7500)
        domScrollHeight = 9148
        if (typeof mixedWillUpdate === 'function')
          Reflect.apply(mixedWillUpdate, mixedVirtualizer, [])
        expect(scroller.scrollTop).toBe(7500)
        expect(mixedVirtualizer.scrollOffset).toBe(7500)

        // Case 5 (F3): actualTop = 0 (maxScroll = 0) with target = 1.2 (> 0.5) must clear _clampedAdjustment
        // via >=4px nudge without being pulled back by _intendedScrollOffset = 1.2.
        domScrollHeight = 648 // maxScroll = 0
        mixedBridge.writeScrollTop(scroller, 0, mixedVirtualizer, fence)
        mixedBridge.syncRenderOffset(mixedVirtualizer, 0.2)
        mixedVirtualizer.resizeItem(0, 351) // item.start (0) < 0.2, delta = +1 -> target = 1.2, maxAtWrite = 0
        expect(Reflect.get(mixedVirtualizer, '_clampedAdjustment')).not.toBeNull()
        expect(mixedBridge.reconcilePostBatchMaxScroll(scroller, mixedVirtualizer, fence)).toBe(0)
        expect(Reflect.get(mixedVirtualizer, '_clampedAdjustment')).toBeNull()
        domScrollHeight = 1648 // subsequent streaming growth must NOT jump to 1.2
        if (typeof mixedWillUpdate === 'function')
          Reflect.apply(mixedWillUpdate, mixedVirtualizer, [])
        expect(scroller.scrollTop).toBe(0)
        expect(mixedVirtualizer.scrollOffset).toBe(0)

        // Case 6 (F1): cancelPendingClampReconcile drops any queued microtask so prepend_older / anchor_restore
        // never has its pre-restore DOM scrollTop overwritten before executePrependOlderRestorePass.
        let microtaskRan = false
        mixedBridge.noteItemSizeAdjustment(9000, 1000, () => {
          microtaskRan = true
        })
        mixedBridge.cancelPendingClampReconcile()
        await Promise.resolve()
        expect(microtaskRan).toBe(false)
      } finally {
        if (typeof mixedUnmount === 'function') mixedUnmount()
      }
    } finally {
      if (typeof unmount === 'function') unmount()
    }
  })

  it('executes async ResizeObserver microtask reconcile before subsequent _willUpdate streaming growth', async () => {
    let domScrollHeight = 8448
    let domScrollTop = 0
    const scroller = document.createElement('div')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 648 },
      scrollHeight: { configurable: true, get: () => domScrollHeight },
      scrollTop: {
        configurable: true,
        get: () => domScrollTop,
        set: (value: number) => {
          const maxScroll = Math.max(0, domScrollHeight - 648)
          domScrollTop = Math.max(0, Math.min(value, maxScroll))
        },
      },
    })
    const bridge = new TranscriptVirtualOffsetBridge<HTMLElement, HTMLElement>()
    const fence = new ProgrammaticScrollFence()
    const virtualizer = new Virtualizer<HTMLElement, HTMLElement>({
      count: 25,
      getScrollElement: () => scroller,
      estimateSize: () => 350,
      overscan: 2,
      observeElementRect: (_inst, cb) => {
        cb({ width: 900, height: 648 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: (offset, { adjustments }, instance) => {
        if (!instance.scrollElement) return
        instance.scrollElement.scrollTop = offset + (adjustments ?? 0)
      },
      onChange: () => undefined,
    })
    const didMount: unknown = Reflect.get(virtualizer, '_didMount')
    const willUpdate: unknown = Reflect.get(virtualizer, '_willUpdate')
    const unmount: unknown =
      typeof didMount === 'function' ? Reflect.apply(didMount, virtualizer, []) : undefined
    if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])
    try {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
        const virtualTop =
          (instance.scrollOffset ?? scroller.scrollTop) + instance.scrollAdjustments
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        const nextVirtualTop = Math.max(0, virtualTop + delta)
        bridge.noteItemSizeAdjustment(nextVirtualTop, maxScroll, () => {
          bridge.reconcilePostBatchMaxScroll(scroller, virtualizer, fence)
        })
        return item.end <= virtualTop
      }
      bridge.writeScrollTop(scroller, 7600, virtualizer, fence)
      domScrollHeight = 8148 // maxScroll = 7500
      if (domScrollTop > 7500) domScrollTop = 7500
      virtualizer.resizeItem(5, 850) // delta = +500 -> arms _clampedAdjustment { target: 8100, maxAtWrite: 7500 }
      // Flush microtask checkpoint (runs strictly before next macrotask scroll / React commit).
      await Promise.resolve()
      expect(virtualizer.scrollOffset).toBe(7500)
      expect(scroller.scrollTop).toBe(7500)
      domScrollHeight = 9148
      if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])
      expect(scroller.scrollTop).toBe(7500)
      expect(virtualizer.scrollOffset).toBe(7500)
    } finally {
      if (typeof unmount === 'function') unmount()
    }
  })

  it('aligns estimateTranscriptRowHeight for compact specialist/handoff/oversized rows and non-wrapping code blocks while keeping link overestimation stress coverage', () => {
    const emptyRuns = new Map<string, AgentRun>()
    const delegatedRun = makeRun(crypto.randomUUID(), crypto.randomUUID(), {
      delegationId: crypto.randomUUID(),
      roleId: 'role-reviewer',
    })
    const delegatedRow: ConversationTranscriptRow = {
      key: 'message:delegated',
      message: makeMessage(1, {
        role: 'assistant',
        agentId: 'claude',
        runId: delegatedRun.id,
        delegationId: delegatedRun.delegationId,
        roleId: 'role-reviewer',
        content: 'Detailed specialist report line.\n'.repeat(120),
      }),
      run: delegatedRun,
    }
    expect(
      estimateTranscriptRowHeight(
        delegatedRow,
        undefined,
        new Map([[delegatedRun.id, delegatedRun]]),
        900,
      ),
    ).toBe(60)

    const handoffRow: ConversationTranscriptRow = {
      key: 'message:handoff',
      message: makeMessage(2, {
        role: 'user',
        content: 'Long handoff prompt.\n'.repeat(40),
        workflowHandoff: {
          fromAgentId: 'codex',
          fromLabel: 'Codex',
        },
      }),
      run: undefined,
    }
    expect(estimateTranscriptRowHeight(handoffRow, undefined, emptyRuns, 900)).toBe(44)

    const oversizedMsg = makeMessage(3, { role: 'assistant', agentId: 'codex', content: '' })
    const oversizedRow: ConversationTranscriptRow = {
      key: 'message:oversized',
      message: oversizedMsg,
      run: undefined,
    }
    expect(
      estimateTranscriptRowHeight(
        oversizedRow,
        {
          [oversizedMsg.id]: {
            hasComments: false,
            oversized: {
              kind: 'oversized',
              message: oversizedMsg,
              contentBytes: 120_000,
              preview: 'x'.repeat(2048),
              previewChars: 2048,
              hasComments: false,
            },
          },
        },
        emptyRuns,
        900,
      ),
    ).toBeLessThanOrEqual(300)

    const wideCodeRow: ConversationTranscriptRow = {
      key: 'message:wide-code',
      message: makeMessage(4, {
        role: 'assistant',
        agentId: 'codex',
        content:
          'Config dump:\n```json\n' +
          Array.from({ length: 8 }, (_, i) => `  "k_${i}": "${'a'.repeat(220)}",`).join('\n') +
          '\n```',
      }),
      run: undefined,
    }
    const wideCodeEstimate = estimateTranscriptRowHeight(wideCodeRow, undefined, emptyRuns, 900)
    expect(wideCodeEstimate).toBeGreaterThanOrEqual(240)
    expect(wideCodeEstimate).toBeLessThanOrEqual(360)

    const syntheticLinkRow: ConversationTranscriptRow = {
      key: 'message:synthetic-link',
      message: makeMessage(5, {
        role: 'assistant',
        agentId: 'codex',
        content: `[Overestimated summary](https://example.com/${'segment/'.repeat(450)})`,
      }),
      run: undefined,
    }
    expect(
      estimateTranscriptRowHeight(syntheticLinkRow, undefined, emptyRuns, 900),
    ).toBeGreaterThan(900)

    // CommonMark fence rules: ~~~ fences and nested ```` fences stay in code mode; inline ```code``` prose does not flip fence state.
    const tildeFenceRow: ConversationTranscriptRow = {
      key: 'message:tilde-fence',
      message: makeMessage(6, {
        role: 'assistant',
        agentId: 'codex',
        content:
          'Example:\n~~~\n' +
          Array.from({ length: 8 }, (_, i) => `row_${i}: ${'v'.repeat(220)}`).join('\n') +
          '\n~~~',
      }),
      run: undefined,
    }
    const tildeEstimate = estimateTranscriptRowHeight(tildeFenceRow, undefined, emptyRuns, 900)
    expect(tildeEstimate).toBeGreaterThanOrEqual(240)
    expect(tildeEstimate).toBeLessThanOrEqual(360)

    const nestedFenceRow: ConversationTranscriptRow = {
      key: 'message:nested-fence',
      message: makeMessage(7, {
        role: 'assistant',
        agentId: 'codex',
        content:
          'Nested:\n````markdown\n```ts\n' +
          Array.from({ length: 6 }, (_, i) => `const x_${i} = "${'z'.repeat(220)}"`).join('\n') +
          '\n```\n````',
      }),
      run: undefined,
    }
    const nestedEstimate = estimateTranscriptRowHeight(nestedFenceRow, undefined, emptyRuns, 900)
    expect(nestedEstimate).toBeGreaterThanOrEqual(240)
    expect(nestedEstimate).toBeLessThanOrEqual(380)

    const inlineBacktickProseRow: ConversationTranscriptRow = {
      key: 'message:inline-backticks',
      message: makeMessage(8, {
        role: 'assistant',
        agentId: 'codex',
        content:
          '```inline code``` followed by prose.\n' + 'Long wrapped prose paragraph. '.repeat(25),
      }),
      run: undefined,
    }
    expect(
      estimateTranscriptRowHeight(inlineBacktickProseRow, undefined, emptyRuns, 900),
    ).toBeGreaterThan(220)
  })
})
