// @vitest-environment jsdom
import { Virtualizer } from '@tanstack/react-virtual'
import { describe, expect, it, vi } from 'vitest'

import {
  LEAD_ROLE_ID,
  type AgentRun,
  type ConversationMessage,
  type FanoutBatchProjection,
  type RoleDelegationSummary,
} from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'

import { buildTranscriptVirtualRange, buildTurnFooterPlacements } from './conversation-view-helpers'
import { projectConversationTranscriptRows } from './transcript-row-projection'
import {
  areVirtualItemsLayoutSynced,
  computeAbsoluteAnchorScrollTarget,
  estimateTranscriptRowHeight,
  findSurvivingAnchor,
  hasCommittedLayoutStructureChanged,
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
  activeLayoutRestore,
  activeRequestedResponse,
  canAutoCompensateItemSize,
  createAnchorRestoreMode,
  createFollowTailMode,
  createLayoutAnchorRestore,
  createReadingMode,
  createTargetConvergeMode,
  currentLiveAnchor,
  executeGapVisibilityRestoreEffect,
  executeLayoutAnchorRestorePass,
  finishActiveLayoutRestore,
  GAP_RESTORE_DEADLINE_MS,
  getItemSizeSuppressionFlags,
  isFollowTailMode,
  LAYOUT_RESTORE_DEADLINE_MS,
  stripGapRestoreSelection,
  syncMountedListChildrenMeasurements,
  syncObservedRowElementsMeasurements,
  withActiveLayoutRestore,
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

  it('evicts oldest LRU entries at capacity, preserves floating-point heights, supports pure peek(), refreshes recency on get, and invalidates on 8px width bucket change', () => {
    const cache = new TranscriptHeightCache(3)
    cache.set('k1', 100.25)
    cache.set('k2', 200.5)
    cache.set('k3', 300.75)
    expect(cache.size).toBe(3)
    // Pure peek() does NOT mutate LRU order (safe during React render).
    expect(cache.peek('k1')).toBe(100.25)
    // Explicit get() refreshes k1 recency so k2 becomes least-recently used.
    expect(cache.get('k1')).toBe(100.25)
    cache.set('k4', 400.125)
    expect(cache.size).toBe(3)
    expect(cache.peek('k2')).toBeUndefined()
    expect(cache.peek('k1')).toBe(100.25)
    expect(cache.peek('k3')).toBe(300.75)
    expect(cache.peek('k4')).toBe(400.125)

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

  it('resolves surviving primary or neighbor anchors across mid-list insertions, replacements, and anchor deletion via absolute virtual geometry (R07)', () => {
    const makeRows = (ids: readonly number[]): ConversationTranscriptRow[] =>
      ids.map((seq) => {
        const message = makeMessage(seq)
        return { key: `message:${seq}`, message, run: undefined }
      })
    const prevRows = makeRows([0, 1, 2, 3, 4, 5, 6, 7])
    // Mid-list insertion (changes:x) and same-index replacement before anchor message:5.
    const insertedRows: ConversationTranscriptRow[] = [
      ...prevRows.slice(0, 2),
      { key: 'changes:run-1', message: undefined, run: makeRun('run-1', prevRows[1]!.message!.id) },
      ...prevRows.slice(2),
    ]
    const anchor = {
      rowKey: 'message:5',
      messageId: prevRows[5]!.message!.id,
      rowIndex: 5,
      offsetFromViewportTop: 40,
      clientTop: 140,
      capturedAtScrollTop: 500,
    }
    const neighbor = {
      rowKey: 'message:6',
      messageId: prevRows[6]!.message!.id,
      rowIndex: 6,
      offsetFromViewportTop: 140,
      clientTop: 240,
      capturedAtScrollTop: 500,
    }
    expect(
      hasCommittedLayoutStructureChanged(
        {
          scopeKey: 's1:inc1',
          rowKeys: prevRows.map((r) => r.key),
          listOffset: 28,
          widthBucket: 113,
          totalSize: 800,
          anchor,
          neighbors: [anchor, neighbor],
          scrollTop: 500,
          viewportHeight: 600,
        },
        's1:inc1',
        insertedRows.map((r) => r.key),
        28,
        113,
      ),
    ).toBe(true)
    const survived = findSurvivingAnchor(
      insertedRows,
      insertedRows.map((r) => r.key),
      anchor,
      [anchor, neighbor],
    )
    expect(survived?.index).toBe(6)
    expect(survived?.anchor.rowKey).toBe('message:5')

    // Anchor row deleted -> falls back to surviving neighbor row cleanly.
    const deletedAnchorRows = insertedRows.filter((row) => row.key !== 'message:5')
    const neighborSurvived = findSurvivingAnchor(
      deletedAnchorRows,
      deletedAnchorRows.map((r) => r.key),
      anchor,
      [anchor, neighbor],
    )
    expect(neighborSurvived?.anchor.rowKey).toBe('message:6')
    expect(neighborSurvived?.index).toBe(6)

    // Absolute geometry target computes item.start - expectedOffset directly from TanStack.
    const scroller = document.createElement('div')
    const bridge = new TranscriptVirtualOffsetBridge()
    const virtualizer = new Virtualizer<HTMLElement, Element>({
      count: insertedRows.length,
      getScrollElement: () => scroller,
      estimateSize: (idx) => (insertedRows[idx]?.key === 'changes:run-1' ? 80 : 100),
      scrollMargin: 28,
      observeElementRect: (_inst, cb) => {
        cb({ width: 800, height: 600 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: () => undefined,
    })
    // item[6].start = 28 + 100 + 100 + 80 + 100 + 100 + 100 = 608; target = 608 - 40 = 568.
    expect(computeAbsoluteAnchorScrollTarget(virtualizer, 6, 40, 2000)).toBe(568)
  })

  it('enforces mutually exclusive TranscriptScrollMode ownership, item-size suppression flags, and selection stripping', () => {
    const follow = createFollowTailMode()
    expect(isFollowTailMode(follow)).toBe(true)
    expect(canAutoCompensateItemSize(follow, false)).toBe(false)
    expect(getItemSizeSuppressionFlags(follow, false)).toEqual({
      allowAutomaticCompensation: false,
      stickToBottom: true,
      suppressForHomeKey: false,
      suppressForPendingSlide: false,
      suppressForPrependCommit: false,
      suppressForGapRestore: false,
      suppressForTargetConverge: false,
    })

    const anchor = {
      rowKey: 'message:5',
      messageId: 'm5',
      rowIndex: 5,
      offsetFromViewportTop: 32,
      clientTop: 132,
      capturedAtScrollTop: 500,
    }
    const reading = createReadingMode(anchor, false)
    expect(canAutoCompensateItemSize(reading, false)).toBe(true)
    const homeReading = createReadingMode(anchor, true)
    expect(isFollowTailMode(homeReading)).toBe(false)
    expect(currentLiveAnchor(homeReading)).toEqual(anchor)
    expect(canAutoCompensateItemSize(homeReading, false)).toBe(false)
    expect(getItemSizeSuppressionFlags(homeReading, false).suppressForHomeKey).toBe(true)
    expect(getItemSizeSuppressionFlags(homeReading, true).suppressForPrependCommit).toBe(true)

    const gapMode = createAnchorRestoreMode(
      {
        kind: 'gap_or_visibility',
        restore: {
          transactionId: 1,
          phase: 'aligning',
          messageId: 'm5',
          top: 132,
          offsetFromViewportTop: 32,
          attempts: 1,
          selection: { messageId: 'm5', startOffset: 2, endOffset: 10 },
        },
      },
      anchor,
    )
    expect(canAutoCompensateItemSize(gapMode, false)).toBe(false)
    expect(getItemSizeSuppressionFlags(gapMode, false).suppressForGapRestore).toBe(true)
    expect(activeGapRestore(gapMode)?.selection?.endOffset).toBe(10)

    const stripped = stripGapRestoreSelection(gapMode)
    expect(stripped?.restoreMessageId).toBe('m5')
    expect(activeGapRestore(stripped!.nextMode)?.selection).toBeUndefined()
    expect(activeGapRestore(stripped!.nextMode)?.top).toBe(132)
    expect(activeGapRestore(stripped!.nextMode)?.transactionId).toBe(1)
    expect(currentLiveAnchor(stripped!.nextMode)).toEqual(anchor)

    const waitingConverge = createTargetConvergeMode(7, {
      phase: 'waiting',
      requestedResponse: { id: 'm9', generation: 7, pulse: true },
    })
    expect(activeRequestedResponse(waitingConverge)).toEqual({
      id: 'm9',
      generation: 7,
      pulse: true,
    })
    expect(canAutoCompensateItemSize(waitingConverge, false)).toBe(true)
    const aligningConverge = createTargetConvergeMode(7, { phase: 'aligning' })
    expect(canAutoCompensateItemSize(aligningConverge, false)).toBe(false)
    expect(getItemSizeSuppressionFlags(aligningConverge, false).suppressForTargetConverge).toBe(
      true,
    )
    expect(activeGapRestore(waitingConverge)).toBeUndefined()
    expect(isFollowTailMode(waitingConverge)).toBe(false)
  })

  it('executes layout anchor restore fallback BEFORE finishing so reading anchor is never captured at stale scrollTop', () => {
    const scroller = document.createElement('div')
    const list = document.createElement('ol')
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 4000 },
      clientHeight: { configurable: true, value: 600 },
    })
    scroller.scrollTop = 1200
    const rows: ConversationTranscriptRow[] = Array.from({ length: 20 }, (_, i) => ({
      key: `message:${i}`,
      message: makeMessage(i),
      run: undefined,
    }))
    const rowKeys = rows.map((row) => row.key)
    const bridge = new TranscriptVirtualOffsetBridge()
    const virtualizer = new Virtualizer<HTMLElement, Element>({
      count: rows.length,
      getScrollElement: () => scroller,
      estimateSize: () => 100,
      getItemKey: (idx) => rowKeys[idx]!,
      observeElementRect: (_inst, cb) => {
        cb({ width: 800, height: 600 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: () => undefined,
    })
    const events: string[] = []
    executeLayoutAnchorRestorePass({
      restore: {
        ...createLayoutAnchorRestore({
          origin: 'window_slide',
          anchor: {
            rowKey: 'message:15',
            messageId: rows[15]!.message!.id,
            rowIndex: 15,
            offsetFromViewportTop: 50,
            clientTop: 50,
            capturedAtScrollTop: 1200,
          },
          expectedOffsetFromViewportTop: 50,
        }),
        passes: 3, // final pass when unmounted -> writes fallback BEFORE onFinish
      },
      list,
      transcript: scroller,
      rows,
      rowKeys,
      virtualizer,
      renderedVirtualRows: [],
      committedTotalSize: 2000,
      messageRefs: new Map(),
      writeScrollTop: (_el, nextTop) => {
        events.push(`write:${nextTop}`)
      },
      onContinuePass: () => {
        events.push('continue')
      },
      onFinish: () => {
        events.push('finish')
      },
      isCurrentRestore: () => false,
    })
    expect(events).toEqual(['write:1450', 'finish'])
  })

  it('R01/R02/R04/R05: refreshes virtual geometry per row in multi-row batch (275 not 305), re-measures stale cached rows (139->262), and rejects zero-height or key-mismatched nodes', () => {
    const scroller = document.createElement('div')
    const list = document.createElement('ol')
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 4000 },
      clientHeight: { configurable: true, value: 600 },
    })
    const heights = new Map<string, number>([
      ['k0', 200], // grows +100 (completely above viewportTop = 175)
      ['k1', 130], // grows +30 (spans viewportTop: [100,200] -> pushed to [200,330], must NOT compensate!)
      ['k2', 262], // stale cached 139 -> 262
    ])
    const keys = ['k0', 'k1', 'k2', 'k3']
    const bridge = new TranscriptVirtualOffsetBridge()
    const fence = new ProgrammaticScrollFence()
    const cache = new TranscriptHeightCache()
    const virtualizer = new Virtualizer<HTMLElement, Element>({
      count: keys.length,
      getScrollElement: () => scroller,
      estimateSize: (i) => (i === 2 ? 139 : 100),
      getItemKey: (i) => keys[i]!,
      observeElementRect: (_inst, cb) => {
        cb({ width: 800, height: 600 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      measureElement: (el) => {
        const key = el instanceof HTMLElement ? el.dataset.pactRowKey : undefined
        return key ? (heights.get(key) ?? 0) : 0
      },
      scrollToFn: (offset, { adjustments }, instance) => {
        if (!instance.scrollElement) return
        instance.scrollElement.scrollTop = offset + (adjustments ?? 0)
      },
    })
    const didMount: unknown = Reflect.get(virtualizer, '_didMount')
    const willUpdate: unknown = Reflect.get(virtualizer, '_willUpdate')
    const unmount: unknown =
      typeof didMount === 'function' ? Reflect.apply(didMount, virtualizer, []) : undefined
    if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])
    try {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
        const virtualTop =
          (instance.scrollOffset ?? scroller.scrollTop) + instance.scrollAdjustments
        return shouldCompensateItemSizeChange({
          itemStart: item.start,
          itemEnd: item.end,
          hasMeasuredOnce: true,
          viewportTop: virtualTop,
          activeDirection: 'older',
        })
      }
      // Pre-populate stale cache 139 for k2 so itemSizeCache.has('k2') === true.
      virtualizer.itemSizeCache.set('k2', 139)
      bridge.writeScrollTop(scroller, 175, virtualizer, fence)

      // Mount li[0] (k0 -> 200), li[1] (k1 -> 130), li[2] (k2 -> 262), plus:
      // - mismatched key node at index 3 (claims 'k-stale' instead of 'k3'),
      // - hidden zero-height node (k3 -> 0).
      for (const [idx, key] of [
        [0, 'k0'],
        [1, 'k1'],
        [2, 'k2'],
        [3, 'k-stale'],
      ] as const) {
        const li = document.createElement('li')
        li.dataset.index = String(idx)
        li.dataset.pactRowKey = key
        list.append(li)
      }
      document.body.append(list)
      try {
        const updated = syncMountedListChildrenMeasurements(list, virtualizer, cache, keys.length, {
          visible: true,
        })
        expect(updated).toBe(3)
        // Row 0 (+100) compensated 175 -> 275; Row 1 (+30) saw refreshed start=200/end=300 spanning 275 -> NOT compensated!
        expect(scroller.scrollTop).toBe(275)
        expect(virtualizer.scrollOffset).toBe(275)
        // Stale cached k2 (139) synchronously updated to 262 before paint.
        expect(virtualizer.itemSizeCache.get('k2')).toBe(262)
        expect(cache.peek('k2')).toBe(262)
        // Mismatched key was rejected and never written to k3.
        expect(virtualizer.itemSizeCache.has('k3')).toBe(false)

        // Zero-height hidden observation via ResizeObserver entry must NEVER overwrite k2 to 0.
        heights.set('k2', 0)
        const k2El = list.children[2]
        expect(k2El instanceof HTMLElement).toBe(true)
        if (!(k2El instanceof HTMLElement)) throw new Error('Expected HTMLElement for k2')
        expect(
          syncObservedRowElementsMeasurements(
            [{ element: k2El }],
            virtualizer,
            cache,
            keys.length,
            { visible: true },
          ),
        ).toBe(0)
        expect(virtualizer.itemSizeCache.get('k2')).toBe(262)

        // visible: false skips all measurements.
        heights.set('k2', 500)
        expect(
          syncMountedListChildrenMeasurements(list, virtualizer, cache, keys.length, {
            visible: false,
          }),
        ).toBe(0)
        expect(virtualizer.itemSizeCache.get('k2')).toBe(262)
      } finally {
        list.remove()
      }
    } finally {
      if (typeof unmount === 'function') Reflect.apply(unmount, undefined, [])
    }
  })

  it('R09: gap_or_visibility self-expires via deadline timer in aligning phase when target plan never mounts', () => {
    vi.useFakeTimers()
    try {
      const scroller = document.createElement('div')
      let cleared = false
      const restore = {
        transactionId: 42,
        phase: 'aligning' as const,
        messageId: 'missing-plan-msg',
        top: 120,
        offsetFromViewportTop: 120,
        attempts: 0,
        plan: { runId: 'run-missing', version: 1 },
      }
      const cleanup = executeGapVisibilityRestoreEffect({
        restore,
        readingPositionLost: false,
        transcript: scroller,
        rows: [],
        messageRefs: new Map(),
        isFollowTail: () => false,
        isStillActive: (txId) => txId === 42 && !cleared,
        isViewportCommitted: () => true,
        clearScrollGesture: () => undefined,
        clearGapRestore: () => {
          cleared = true
        },
        onStripSelection: () => undefined,
        onFallbackToLatest: () => undefined,
        onSelectionRestored: () => undefined,
        scrollToIndexFenced: () => undefined,
        writeScrollTop: () => undefined,
      })
      expect(cleared).toBe(false)
      vi.advanceTimersByTime(GAP_RESTORE_DEADLINE_MS + 20)
      expect(cleared).toBe(true)
      cleanup?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('R01/R13: buildTranscriptVirtualRange preserves core viewport rows over overscan and blur/pointer-start clear stale gesture direction', () => {
    // Core viewport rows [45..52] and pinned [2, 95] are always retained under maxItems=12.
    const range = buildTranscriptVirtualRange(
      100,
      [41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56],
      [2, 95],
      12,
      false,
      { startIndex: 45, endIndex: 52 },
    )
    expect(range.length).toBe(12)
    for (const idx of [2, 45, 46, 47, 48, 49, 50, 51, 52, 95]) {
      expect(range).toContain(idx)
    }

    // Gesture tracker: starting scrollbar drag clears prior upward wheel direction; blur clears all.
    let clock = 1000
    const tracker = new UserScrollGestureTracker(() => clock)
    tracker.recordWheel('older')
    expect(tracker.activeDirection()).toBe('older')
    tracker.beginScrollbar()
    expect(tracker.activeDirection()).toBeUndefined()
    tracker.onPointerRelease('blur')
    expect(tracker.hasActivePointerGesture()).toBe(false)
    expect(tracker.admitScroll('newer')).toBe(false)
    expect(tracker.admitScroll('older')).toBe(false)
  })

  it('F1/F4/F7/A2: handles boundary sign correctly, runs self-terminating rAF with live user drift, skips expired writes, and enforces widthInitialized + target_converge phase gating', () => {
    // A2: First syncWidth on a fresh empty cache initializes bucket without reporting a width change.
    const freshCache = new TranscriptHeightCache(4)
    expect(freshCache.syncWidth(400)).toBe(false)
    expect(freshCache.currentWidthBucket).toBe(transcriptWidthBucket(400))
    freshCache.set('a', 120.5)
    expect(freshCache.syncWidth(402)).toBe(false)
    expect(freshCache.peek('a')).toBe(120.5)
    expect(freshCache.syncWidth(640)).toBe(true)
    expect(freshCache.size).toBe(0)

    // F7: waiting target_converge admits item-size compensation, aligning suppresses it.
    expect(
      canAutoCompensateItemSize(createTargetConvergeMode(1, { phase: 'waiting' }), false),
    ).toBe(true)
    expect(
      canAutoCompensateItemSize(createTargetConvergeMode(1, { phase: 'aligning' }), false),
    ).toBe(false)

    const scroller = document.createElement('div')
    const list = document.createElement('ol')
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 2000 },
      clientHeight: { configurable: true, value: 600 },
    })
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const rows: ConversationTranscriptRow[] = Array.from({ length: 10 }, (_, i) => ({
      key: `message:${i}`,
      message: makeMessage(i),
      run: undefined,
    }))
    const rowKeys = rows.map((r) => r.key)
    const targetMsgId = rows[4]!.message!.id
    const anchorEl = document.createElement('li')
    anchorEl.dataset.index = '4'
    anchorEl.dataset.pactRowKey = 'message:4'
    list.append(anchorEl)
    document.body.append(list)
    let anchorTop = 220
    vi.spyOn(anchorEl, 'getBoundingClientRect').mockImplementation(() => ({
      top: anchorTop,
      bottom: anchorTop + 100,
      left: 0,
      right: 800,
      width: 800,
      height: 100,
      x: 0,
      y: anchorTop,
      toJSON: () => ({}),
    }))
    const bridge = new TranscriptVirtualOffsetBridge()
    const fence = new ProgrammaticScrollFence()
    const virtualizer = new Virtualizer<HTMLElement, Element>({
      count: rows.length,
      getScrollElement: () => scroller,
      estimateSize: () => 200,
      getItemKey: (idx) => rowKeys[idx]!,
      observeElementRect: (_inst, cb) => {
        cb({ width: 800, height: 600 })
        return () => undefined
      },
      observeElementOffset: bridge.observeElementOffset,
      scrollToFn: () => undefined,
    })
    const didMount: unknown = Reflect.get(virtualizer, '_didMount')
    const willUpdate: unknown = Reflect.get(virtualizer, '_willUpdate')
    const unmount: unknown =
      typeof didMount === 'function' ? Reflect.apply(didMount, virtualizer, []) : undefined
    if (typeof willUpdate === 'function') Reflect.apply(willUpdate, virtualizer, [])

    const rafQueue: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    const cafSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => undefined)
    try {
      const messageRefs = new Map<string, HTMLElement>([[targetMsgId, anchorEl]])
      const renderedRows = virtualizer.getVirtualItems()
      const totalSize = virtualizer.getTotalSize()

      // F1 (top boundary): scrollTop=0 with negative residual (-120, blocked above 0) settles immediately with 0 writes.
      bridge.writeScrollTop(scroller, 0, virtualizer, fence)
      anchorTop = -20 // expectedOffset = 100 -> residual = -120
      const writesTopNeg: number[] = []
      let finishedTopNeg = false
      executeLayoutAnchorRestorePass({
        restore: createLayoutAnchorRestore({
          origin: 'window_slide',
          anchor: {
            rowKey: 'message:4',
            messageId: targetMsgId,
            rowIndex: 4,
            offsetFromViewportTop: 100,
            clientTop: 100,
            capturedAtScrollTop: 0,
          },
          expectedOffsetFromViewportTop: 100,
        }),
        list,
        transcript: scroller,
        rows,
        rowKeys,
        virtualizer,
        renderedVirtualRows: virtualizer.getVirtualItems(),
        committedTotalSize: totalSize,
        messageRefs,
        writeScrollTop: (_el, nextTop) => {
          writesTopNeg.push(nextTop)
        },
        onContinuePass: () => undefined,
        onFinish: () => {
          finishedTopNeg = true
        },
        isCurrentRestore: () => true,
      })
      expect(writesTopNeg).toEqual([])
      expect(finishedTopNeg).toBe(true)

      // F1 (top boundary): scrollTop=0 with positive residual (+120) MUST write +120 (not treated as blocked).
      bridge.writeScrollTop(scroller, 0, virtualizer, fence)
      anchorTop = 220 // expectedOffset = 100 -> residual = +120
      const writesTopPos: number[] = []
      let finishedTopPos = false
      executeLayoutAnchorRestorePass({
        restore: createLayoutAnchorRestore({
          origin: 'window_slide',
          anchor: {
            rowKey: 'message:4',
            messageId: targetMsgId,
            rowIndex: 4,
            offsetFromViewportTop: 100,
            clientTop: 100,
            capturedAtScrollTop: 0,
          },
          expectedOffsetFromViewportTop: 100,
        }),
        list,
        transcript: scroller,
        rows,
        rowKeys,
        virtualizer,
        renderedVirtualRows: renderedRows,
        committedTotalSize: totalSize,
        messageRefs,
        writeScrollTop: (_el, nextTop) => {
          writesTopPos.push(nextTop)
          bridge.writeScrollTop(scroller, nextTop, virtualizer, fence)
          anchorTop = 100
        },
        onContinuePass: () => undefined,
        onFinish: () => {
          finishedTopPos = true
        },
        isCurrentRestore: () => true,
      })
      expect(writesTopPos).toEqual([120])
      while (rafQueue.length > 0) rafQueue.shift()!(1000)
      expect(finishedTopPos).toBe(true)

      // F1 (bottom boundary): scrollTop=maxScroll (1400) with positive residual (+120, blocked below maxScroll) settles with 0 writes.
      bridge.writeScrollTop(scroller, 1400, virtualizer, fence)
      anchorTop = 220 // expectedOffset = 100 -> residual = +120
      const writesBottomPos: number[] = []
      let finishedBottomPos = false
      executeLayoutAnchorRestorePass({
        restore: createLayoutAnchorRestore({
          origin: 'window_slide',
          anchor: {
            rowKey: 'message:4',
            messageId: targetMsgId,
            rowIndex: 4,
            offsetFromViewportTop: 100,
            clientTop: 100,
            capturedAtScrollTop: 1400,
          },
          expectedOffsetFromViewportTop: 100,
        }),
        list,
        transcript: scroller,
        rows,
        rowKeys,
        virtualizer,
        renderedVirtualRows: virtualizer.getVirtualItems(),
        committedTotalSize: totalSize,
        messageRefs,
        writeScrollTop: (_el, nextTop) => {
          writesBottomPos.push(nextTop)
        },
        onContinuePass: () => undefined,
        onFinish: () => {
          finishedBottomPos = true
        },
        isCurrentRestore: () => true,
      })
      expect(writesBottomPos).toEqual([])
      expect(finishedBottomPos).toBe(true)

      // F1 (bottom boundary): scrollTop=maxScroll (1400) with negative residual (-120) MUST write 1280.
      bridge.writeScrollTop(scroller, 1400, virtualizer, fence)
      anchorTop = -20 // expectedOffset = 100 -> residual = -120
      const writesBottomNeg: number[] = []
      let finishedBottomNeg = false
      executeLayoutAnchorRestorePass({
        restore: createLayoutAnchorRestore({
          origin: 'window_slide',
          anchor: {
            rowKey: 'message:4',
            messageId: targetMsgId,
            rowIndex: 4,
            offsetFromViewportTop: 100,
            clientTop: 100,
            capturedAtScrollTop: 1400,
          },
          expectedOffsetFromViewportTop: 100,
        }),
        list,
        transcript: scroller,
        rows,
        rowKeys,
        virtualizer,
        renderedVirtualRows: renderedRows,
        committedTotalSize: totalSize,
        messageRefs,
        writeScrollTop: (_el, nextTop) => {
          writesBottomNeg.push(nextTop)
          bridge.writeScrollTop(scroller, nextTop, virtualizer, fence)
          anchorTop = 100
        },
        onContinuePass: () => undefined,
        onFinish: () => {
          finishedBottomNeg = true
        },
        isCurrentRestore: () => true,
      })
      expect(writesBottomNeg).toEqual([1280])
      while (rafQueue.length > 0) rafQueue.shift()!(1000)
      expect(finishedBottomNeg).toBe(true)

      // F1 + F4: self-terminating multi-frame rAF reads updated expectedOffsetFromViewportTop from getCurrentRestore
      // and retires cleanly on deadline WITHOUT writing scrollTop after deadline expires.
      let clock = 1000
      bridge.writeScrollTop(scroller, 500, virtualizer, fence)
      anchorTop = 150
      let liveRestore = createLayoutAnchorRestore({
        origin: 'width_change',
        anchor: {
          rowKey: 'message:4',
          messageId: targetMsgId,
          rowIndex: 4,
          offsetFromViewportTop: 100,
          clientTop: 100,
          capturedAtScrollTop: 500,
        },
        expectedOffsetFromViewportTop: 100,
      })
      const rAFWrites: number[] = []
      let rAFFinished = false
      const cleanup = executeLayoutAnchorRestorePass({
        restore: liveRestore,
        list,
        transcript: scroller,
        rows,
        rowKeys,
        virtualizer,
        renderedVirtualRows: [], // forces continuation into self-terminating rAF loop
        committedTotalSize: totalSize,
        messageRefs,
        writeScrollTop: (_el, nextTop) => {
          rAFWrites.push(nextTop)
          bridge.writeScrollTop(scroller, nextTop, virtualizer, fence)
        },
        onContinuePass: (next) => {
          liveRestore = next
        },
        onFinish: () => {
          rAFFinished = true
        },
        isCurrentRestore: (id) => id === liveRestore.transactionId && !rAFFinished,
        getCurrentRestore: () => liveRestore,
        now: () => clock,
      })
      expect(rAFWrites).toEqual([550])
      expect(rAFFinished).toBe(false)
      expect(rafQueue.length).toBe(1)

      // User scrolls -40px before rAF tick -> expectedOffsetFromViewportTop becomes 140 (residual = 150 - 140 = +10).
      liveRestore = { ...liveRestore, expectedOffsetFromViewportTop: 140 }
      clock += 20
      rafQueue.shift()!(clock)
      expect(rAFWrites).toEqual([550, 560])
      // Still off by 10 (anchorTop didn't move in mock), so another rAF is chained automatically.
      expect(rafQueue.length).toBe(1)
      expect(rAFFinished).toBe(false)

      // Advance past LAYOUT_RESTORE_DEADLINE_MS: must finish WITHOUT writing scrollTop!
      clock += LAYOUT_RESTORE_DEADLINE_MS
      rafQueue.shift()!(clock)
      expect(rAFFinished).toBe(true)
      expect(rAFWrites).toEqual([550, 560])
      cleanup?.()

      // Astra XHigh F4: target_converge(waiting) participates in layout restore without losing pending target.
      const baseAnchor = {
        rowKey: 'message:4',
        messageId: targetMsgId,
        rowIndex: 4,
        offsetFromViewportTop: 100,
        clientTop: 100,
        capturedAtScrollTop: 500,
      }
      const waitingTarget = createTargetConvergeMode(7, {
        phase: 'waiting',
        liveAnchor: baseAnchor,
        protectOnAlignMessageId: 'turn-target',
        requestedResponse: {
          id: 'turn-target',
          generation: 7,
          pulse: true,
          historicalSource: false,
        },
      })
      expect(currentLiveAnchor(waitingTarget)).toEqual(baseAnchor)
      expect(canAutoCompensateItemSize(waitingTarget, false)).toBe(true)
      const widthRestore = createLayoutAnchorRestore({
        origin: 'width_change',
        anchor: baseAnchor,
        expectedOffsetFromViewportTop: 100,
      })
      const restoringWhileWaiting = withActiveLayoutRestore(waitingTarget, widthRestore, baseAnchor)
      expect(activeRequestedResponse(restoringWhileWaiting)?.id).toBe('turn-target')
      expect(activeLayoutRestore(restoringWhileWaiting)?.origin).toBe('width_change')
      expect(canAutoCompensateItemSize(restoringWhileWaiting, false)).toBe(false)
      const restoredWhileWaiting = finishActiveLayoutRestore(restoringWhileWaiting, baseAnchor)
      expect(activeRequestedResponse(restoredWhileWaiting)?.id).toBe('turn-target')
      expect(activeLayoutRestore(restoredWhileWaiting)).toBeUndefined()
      expect(canAutoCompensateItemSize(restoredWhileWaiting, false)).toBe(true)
    } finally {
      rafSpy.mockRestore()
      cafSpy.mockRestore()
      list.remove()
      if (typeof unmount === 'function') Reflect.apply(unmount, undefined, [])
    }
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

  it('R01/R02: anchors a zero-message failed standalone specialist under its parentRunId rather than sinking below later Lead hops and changes cards', () => {
    const userId = crypto.randomUUID()
    const lead1Id = crypto.randomUUID()
    const lead2Id = crypto.randomUUID()
    const lead3Id = crypto.randomUUID()
    const revRunId = crypto.randomUUID()
    const revDelId = crypto.randomUUID()
    const backendRunId = crypto.randomUUID()
    const backendDelId = crypto.randomUUID()

    const tUser = '2027-01-02T10:00:00.000Z'
    const tLead1 = '2027-01-02T10:49:00.000Z'
    const tRev = '2027-01-02T10:50:16.000Z'
    const tLead2 = '2027-01-02T11:20:00.000Z'
    const tBackend = '2027-01-02T11:24:00.000Z'
    const tLead3 = '2027-01-02T12:48:00.000Z'

    const userMsg = makeMessage(1, {
      id: userId,
      role: 'user',
      content: 'Fix bug',
      createdAt: tUser,
    })
    const lead1Msg = makeMessage(2, {
      role: 'assistant',
      runId: lead1Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Delegating Phase 1 stage review to @reviewer.',
      createdAt: tLead1,
    })
    const lead2Msg = makeMessage(3, {
      role: 'assistant',
      runId: lead2Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Switching to @backend.',
      createdAt: tLead2,
    })
    const backendMsg = makeMessage(4, {
      role: 'assistant',
      runId: backendRunId,
      replyToMessageId: userId,
      agentId: 'codex',
      roleId: 'role-backend',
      delegationId: backendDelId,
      content: 'Implemented fix.',
      createdAt: tBackend,
    })
    const lead3Msg = makeMessage(5, {
      role: 'assistant',
      runId: lead3Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Final delivery report.',
      createdAt: tLead3,
    })

    const lead1Run = makeRun(lead1Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead1Msg.id,
      status: 'completed',
      createdAt: tLead1,
      updatedAt: tLead1,
    })
    const revRun = makeRun(revRunId, userId, {
      agentId: 'agy',
      roleId: 'role-reviewer',
      roleSlug: 'reviewer',
      delegationId: revDelId,
      status: 'failed',
      failureKind: 'transient_transport',
      createdAt: tRev,
      updatedAt: '2027-01-02T10:50:25.000Z',
    })
    const lead2Run = makeRun(lead2Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead2Msg.id,
      status: 'completed',
      createdAt: tLead2,
      updatedAt: tLead2,
    })
    const backendRun = makeRun(backendRunId, userId, {
      agentId: 'codex',
      roleId: 'role-backend',
      roleSlug: 'backend',
      delegationId: backendDelId,
      responseMessageId: backendMsg.id,
      status: 'completed',
      createdAt: tBackend,
      updatedAt: tBackend,
    })
    const lead3Run = makeRun(lead3Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead3Msg.id,
      status: 'completed',
      createdAt: tLead3,
      updatedAt: tLead3,
      workspaceChanges: {
        id: crypto.randomUUID(),
        sessionId,
        projectId: crypto.randomUUID(),
        runId: lead3Id,
        agentId: 'agy',
        state: 'ready',
        fileCount: 1,
        additions: 31,
        deletions: 23,
        undoUnavailableReason: null,
        createdAt: tLead3,
        finalizedAt: tLead3,
      },
    })

    const revDelegation: RoleDelegationSummary = {
      id: revDelId,
      sessionId,
      rootUserMessageId: userId,
      parentRunId: lead1Id,
      targetRoleId: 'role-reviewer',
      targetRoleSlug: 'reviewer',
      targetRoleDisplayName: 'Stage Reviewer',
      targetRoleRevision: 1,
      targetAgentId: 'agy',
      goal: 'Independent Phase 1 stage review',
      doneCriteria: 'Review complete',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      specialistRunId: revRunId,
      turnSequenceOrdinal: 1,
      createdAt: tRev,
      updatedAt: '2027-01-02T10:50:25.000Z',
    }
    const backendDelegation: RoleDelegationSummary = {
      id: backendDelId,
      sessionId,
      rootUserMessageId: userId,
      parentRunId: lead2Id,
      targetRoleId: 'role-backend',
      targetRoleSlug: 'backend',
      targetRoleDisplayName: 'Backend Pair',
      targetRoleRevision: 1,
      targetAgentId: 'codex',
      goal: 'Fix review findings',
      doneCriteria: 'Checks pass',
      capability: 'write',
      turnWriteAccess: 'write',
      status: 'completed',
      specialistRunId: backendRunId,
      turnSequenceOrdinal: 1,
      createdAt: tBackend,
      updatedAt: tBackend,
    }

    const runs = [lead1Run, revRun, lead2Run, backendRun, lead3Run]
    const runsById = new Map(runs.map((r) => [r.id, r]))
    const rows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [userMsg, lead1Msg, lead2Msg, backendMsg, lead3Msg],
        runs,
        delegations: [revDelegation, backendDelegation],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: [
        {
          userMessageId: userId,
          agentId: 'agy',
          roleId: LEAD_ROLE_ID,
          totalCount: 1,
          latestRunId: lead3Id,
        },
      ],
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById,
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })

    const lead1Idx = rows.findIndex((r) => r.message?.id === lead1Msg.id)
    const revIdx = rows.findIndex((r) => r.run?.id === revRunId)
    const lead2Idx = rows.findIndex((r) => r.message?.id === lead2Msg.id)
    const backendIdx = rows.findIndex((r) => r.message?.id === backendMsg.id)
    const lead3Idx = rows.findIndex((r) => r.message?.id === lead3Msg.id)
    const changes3Idx = rows.findIndex((r) => r.key === `changes:${lead3Id}`)

    expect(revIdx).toBe(lead1Idx + 1)
    expect(revIdx).toBeLessThan(lead2Idx)
    expect(lead2Idx).toBeLessThan(backendIdx)
    expect(backendIdx).toBeLessThan(lead3Idx)
    expect(lead3Idx).toBeLessThan(changes3Idx)
    expect(rows[revIdx]?.parentRunId).toBe(lead1Id)
    expect(rows[backendIdx]?.parentRunId).toBe(lead2Id)

    // Turn footer belongs on the final changes card under Lead 3, NOT on the old @reviewer card.
    const placements = buildTurnFooterPlacements(rows, runsById)
    expect(placements[changes3Idx]?.footerMessage?.id).toBe(lead3Msg.id)
    expect(placements[changes3Idx]?.hasBottomHoverActions).toBe(true)
    expect(placements[revIdx]?.footerMessage).toBeUndefined()

    // Same-parent single-hop ordering: failed specialist stays after its parent's changes and earlier sibling specialist.
    const sameParentRev2Id = crypto.randomUUID()
    const sameParentRev2DelId = crypto.randomUUID()
    const sameParentRev2Run = makeRun(sameParentRev2Id, userId, {
      agentId: 'agy',
      roleId: 'role-reviewer',
      roleSlug: 'reviewer',
      delegationId: sameParentRev2DelId,
      status: 'failed',
      createdAt: '2027-01-02T11:25:00.000Z',
      updatedAt: '2027-01-02T11:25:05.000Z',
    })
    const sameParentRev2Del: RoleDelegationSummary = {
      ...revDelegation,
      id: sameParentRev2DelId,
      parentRunId: lead2Id,
      specialistRunId: sameParentRev2Id,
      turnSequenceOrdinal: 2,
      createdAt: '2027-01-02T11:25:00.000Z',
      updatedAt: '2027-01-02T11:25:05.000Z',
    }
    const peerRuns = [...runs, sameParentRev2Run]
    const peerRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [userMsg, lead1Msg, lead2Msg, backendMsg, lead3Msg],
        runs: peerRuns,
        delegations: [revDelegation, backendDelegation, sameParentRev2Del],
      }),
      messageMeta: {},
      sourceMessageId: undefined,
      runArtifacts: undefined,
      activeRun: undefined,
      activeRunHasMessage: false,
      runsById: new Map(peerRuns.map((r) => [r.id, r])),
      isSideChat: false,
      workflowRestartPaused: false,
      hasNewerHistory: false,
    })
    const peerBackendIdx = peerRows.findIndex((r) => r.message?.id === backendMsg.id)
    const peerRev2Idx = peerRows.findIndex((r) => r.run?.id === sameParentRev2Id)
    const peerLead3Idx = peerRows.findIndex((r) => r.message?.id === lead3Msg.id)
    expect(peerRev2Idx).toBe(peerBackendIdx + 1)
    expect(peerRev2Idx).toBeLessThan(peerLead3Idx)
  })

  it('R03: falls back chronologically under rootUserMessageId when parentRunId is absent or evicted without sinking below later Lead hops', () => {
    const userId = crypto.randomUUID()
    const lead1Id = crypto.randomUUID()
    const lead2Id = crypto.randomUUID()
    const revRunId = crypto.randomUUID()
    const revDelId = crypto.randomUUID()

    const userMsg = makeMessage(1, {
      id: userId,
      role: 'user',
      content: 'Continue',
      createdAt: '2027-01-02T10:00:00.000Z',
    })
    const lead1Msg = makeMessage(2, {
      role: 'assistant',
      runId: lead1Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Hop 1',
      createdAt: '2027-01-02T10:49:00.000Z',
    })
    const lead2Msg = makeMessage(3, {
      role: 'assistant',
      runId: lead2Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Hop 2 final',
      createdAt: '2027-01-02T12:49:00.000Z',
    })

    const lead1Run = makeRun(lead1Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead1Msg.id,
      status: 'completed',
      createdAt: '2027-01-02T10:49:00.000Z',
      updatedAt: '2027-01-02T10:49:00.000Z',
    })
    const revRun = makeRun(revRunId, userId, {
      agentId: 'agy',
      roleId: 'role-reviewer',
      roleSlug: 'reviewer',
      delegationId: revDelId,
      status: 'failed',
      createdAt: '2027-01-02T10:50:16.000Z',
      updatedAt: '2027-01-02T10:50:25.000Z',
    })
    const lead2Run = makeRun(lead2Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead2Msg.id,
      status: 'completed',
      createdAt: '2027-01-02T12:48:00.000Z',
      updatedAt: '2027-01-02T12:49:00.000Z',
    })
    const runs = [lead1Run, revRun, lead2Run]
    const runsById = new Map(runs.map((r) => [r.id, r]))

    // Case A: delegation summary evicted (parentRunId unavailable) -> chronological cutoff keeps @reviewer between Hop 1 and Hop 2.
    const evictedDelRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [userMsg, lead1Msg, lead2Msg],
        runs,
        delegations: [],
      }),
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
    expect(evictedDelRows.findIndex((r) => r.run?.id === revRunId)).toBe(
      evictedDelRows.findIndex((r) => r.message?.id === lead1Msg.id) + 1,
    )
    expect(evictedDelRows.findIndex((r) => r.run?.id === revRunId)).toBeLessThan(
      evictedDelRows.findIndex((r) => r.message?.id === lead2Msg.id),
    )

    // Case B: parent Lead hop 1 had no visible message in window while userMsg + lead2Msg are resident -> still inserts before Hop 2.
    const zeroProseParentRows = projectConversationTranscriptRows({
      snapshot: baseSnapshot({
        messages: [userMsg, lead2Msg],
        runs,
        delegations: [
          {
            id: revDelId,
            sessionId,
            rootUserMessageId: userId,
            parentRunId: lead1Id,
            targetRoleId: 'role-reviewer',
            targetRoleSlug: 'reviewer',
            targetRoleDisplayName: 'Stage Reviewer',
            targetRoleRevision: 1,
            targetAgentId: 'agy',
            goal: 'Review',
            doneCriteria: 'Done',
            capability: 'read_only',
            turnWriteAccess: 'read_only',
            status: 'failed',
            specialistRunId: revRunId,
            turnSequenceOrdinal: 1,
            createdAt: '2027-01-02T10:50:16.000Z',
            updatedAt: '2027-01-02T10:50:25.000Z',
          },
        ],
      }),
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
    expect(zeroProseParentRows.findIndex((r) => r.run?.id === revRunId)).toBe(
      zeroProseParentRows.findIndex((r) => r.message?.id === userMsg.id) + 1,
    )
    expect(zeroProseParentRows.findIndex((r) => r.run?.id === revRunId)).toBeLessThan(
      zeroProseParentRows.findIndex((r) => r.message?.id === lead2Msg.id),
    )
  })

  it('R02/R03 (partial eviction): preserves chronological peer order across partial delegation eviction and reversed run arrays for both message-backed and placeholder peers', () => {
    const userId = crypto.randomUUID()
    const lead2Id = crypto.randomUUID()
    const lead3Id = crypto.randomUUID()
    const peerEarlyRunId = crypto.randomUUID()
    const peerEarlyDelId = crypto.randomUUID()
    const peerLateRunId = crypto.randomUUID()
    const peerLateDelId = crypto.randomUUID()

    const userMsg = makeMessage(1, {
      id: userId,
      role: 'user',
      content: 'Audit peers',
      createdAt: '2027-01-02T11:00:00.000Z',
    })
    const lead2Msg = makeMessage(2, {
      role: 'assistant',
      runId: lead2Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Lead hop 2',
      createdAt: '2027-01-02T11:20:00.000Z',
    })
    const peerEarlyMsg = makeMessage(3, {
      role: 'assistant',
      runId: peerEarlyRunId,
      replyToMessageId: userId,
      agentId: 'codex',
      roleId: 'role-backend',
      delegationId: peerEarlyDelId,
      content: 'Early backend result',
      createdAt: '2027-01-02T11:24:00.000Z',
    })
    const lead3Msg = makeMessage(4, {
      role: 'assistant',
      runId: lead3Id,
      replyToMessageId: userId,
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      content: 'Lead hop 3',
      createdAt: '2027-01-02T12:00:00.000Z',
    })

    const lead2Run = makeRun(lead2Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead2Msg.id,
      status: 'completed',
      createdAt: '2027-01-02T11:20:00.000Z',
      updatedAt: '2027-01-02T11:20:00.000Z',
    })
    const peerEarlyMsgRun = makeRun(peerEarlyRunId, userId, {
      agentId: 'codex',
      roleId: 'role-backend',
      roleSlug: 'backend',
      delegationId: peerEarlyDelId,
      responseMessageId: peerEarlyMsg.id,
      status: 'completed',
      createdAt: '2027-01-02T11:24:00.000Z',
      updatedAt: '2027-01-02T11:24:00.000Z',
    })
    const peerEarlyPlaceholderRun = makeRun(peerEarlyRunId, userId, {
      agentId: 'codex',
      roleId: 'role-backend',
      roleSlug: 'backend',
      delegationId: peerEarlyDelId,
      status: 'failed',
      createdAt: '2027-01-02T11:24:00.000Z',
      updatedAt: '2027-01-02T11:24:05.000Z',
    })
    const peerLateRun = makeRun(peerLateRunId, userId, {
      agentId: 'agy',
      roleId: 'role-reviewer',
      roleSlug: 'reviewer',
      delegationId: peerLateDelId,
      status: 'failed',
      createdAt: '2027-01-02T11:25:00.000Z',
      updatedAt: '2027-01-02T11:25:05.000Z',
    })
    const lead3Run = makeRun(lead3Id, userId, {
      agentId: 'agy',
      roleId: LEAD_ROLE_ID,
      responseMessageId: lead3Msg.id,
      status: 'completed',
      createdAt: '2027-01-02T12:00:00.000Z',
      updatedAt: '2027-01-02T12:00:00.000Z',
    })
    const peerLateDelegation: RoleDelegationSummary = {
      id: peerLateDelId,
      sessionId,
      rootUserMessageId: userId,
      parentRunId: lead2Id,
      targetRoleId: 'role-reviewer',
      targetRoleSlug: 'reviewer',
      targetRoleDisplayName: 'Stage Reviewer',
      targetRoleRevision: 1,
      targetAgentId: 'agy',
      goal: 'Later review',
      doneCriteria: 'Done',
      capability: 'read_only',
      turnWriteAccess: 'read_only',
      status: 'failed',
      specialistRunId: peerLateRunId,
      turnSequenceOrdinal: 2,
      createdAt: '2027-01-02T11:25:00.000Z',
      updatedAt: '2027-01-02T11:25:05.000Z',
    }
    const peerEarlyDelegation: RoleDelegationSummary = {
      ...peerLateDelegation,
      id: peerEarlyDelId,
      targetRoleId: 'role-backend',
      targetRoleSlug: 'backend',
      targetRoleDisplayName: 'Backend Pair',
      targetAgentId: 'codex',
      specialistRunId: peerEarlyRunId,
      turnSequenceOrdinal: 1,
      createdAt: '2027-01-02T11:24:00.000Z',
      updatedAt: '2027-01-02T11:24:05.000Z',
    }

    // 1. Message-backed early peer (delegation evicted) + failed placeholder late peer (delegation resident),
    //    tested in BOTH run iteration orders.
    for (const orderedRuns of [
      [lead2Run, peerEarlyMsgRun, peerLateRun, lead3Run],
      [lead3Run, peerLateRun, peerEarlyMsgRun, lead2Run],
    ]) {
      const rows = projectConversationTranscriptRows({
        snapshot: baseSnapshot({
          messages: [userMsg, lead2Msg, peerEarlyMsg, lead3Msg],
          runs: orderedRuns,
          delegations: [peerLateDelegation],
        }),
        messageMeta: {},
        sourceMessageId: undefined,
        runArtifacts: undefined,
        activeRun: undefined,
        activeRunHasMessage: false,
        runsById: new Map(orderedRuns.map((r) => [r.id, r])),
        isSideChat: false,
        workflowRestartPaused: false,
        hasNewerHistory: false,
      })
      const l2Idx = rows.findIndex((r) => r.message?.id === lead2Msg.id)
      const earlyIdx = rows.findIndex((r) => r.message?.id === peerEarlyMsg.id)
      const lateIdx = rows.findIndex((r) => r.run?.id === peerLateRunId)
      const l3Idx = rows.findIndex((r) => r.message?.id === lead3Msg.id)
      expect([l2Idx, earlyIdx, lateIdx, l3Idx]).toEqual([l2Idx, l2Idx + 1, l2Idx + 2, l2Idx + 3])
    }

    // 2. Two placeholder peers with ONLY ONE delegation summary resident (either early or late),
    //    tested in BOTH run iteration orders.
    for (const residentDelegations of [[peerLateDelegation], [peerEarlyDelegation]]) {
      for (const orderedRuns of [
        [lead2Run, peerEarlyPlaceholderRun, peerLateRun, lead3Run],
        [lead3Run, peerLateRun, peerEarlyPlaceholderRun, lead2Run],
      ]) {
        const rows = projectConversationTranscriptRows({
          snapshot: baseSnapshot({
            messages: [userMsg, lead2Msg, lead3Msg],
            runs: orderedRuns,
            delegations: residentDelegations,
          }),
          messageMeta: {},
          sourceMessageId: undefined,
          runArtifacts: undefined,
          activeRun: undefined,
          activeRunHasMessage: false,
          runsById: new Map(orderedRuns.map((r) => [r.id, r])),
          isSideChat: false,
          workflowRestartPaused: false,
          hasNewerHistory: false,
        })
        const l2Idx = rows.findIndex((r) => r.message?.id === lead2Msg.id)
        const earlyIdx = rows.findIndex((r) => r.run?.id === peerEarlyRunId)
        const lateIdx = rows.findIndex((r) => r.run?.id === peerLateRunId)
        const l3Idx = rows.findIndex((r) => r.message?.id === lead3Msg.id)
        expect([l2Idx, earlyIdx, lateIdx, l3Idx]).toEqual([l2Idx, l2Idx + 1, l2Idx + 2, l2Idx + 3])
      }
    }
  })

  it('R01/R05 (changes-only parent & post-steer tail): keeps specialist anchored after parent changes and post-steer tail without misattaching Lead 2 footer', () => {
    // Case 1: Zero-message changes-only Lead 1 -> failed Specialist 1 -> Lead 2 reply.
    {
      const userId = crypto.randomUUID()
      const lead1Id = crypto.randomUUID()
      const lead2Id = crypto.randomUUID()
      const spec1RunId = crypto.randomUUID()
      const spec1DelId = crypto.randomUUID()

      const userMsg = makeMessage(1, {
        id: userId,
        role: 'user',
        content: 'Edit and review',
        createdAt: '2027-01-02T10:00:00.000Z',
      })
      const lead2Msg = makeMessage(2, {
        role: 'assistant',
        runId: lead2Id,
        replyToMessageId: userId,
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        content: 'Lead 2 wrap-up.',
        createdAt: '2027-01-02T10:10:00.000Z',
      })
      const lead1Run = makeRun(lead1Id, userId, {
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        status: 'completed',
        createdAt: '2027-01-02T10:01:00.000Z',
        updatedAt: '2027-01-02T10:02:00.000Z',
        workspaceChanges: {
          id: crypto.randomUUID(),
          sessionId,
          projectId: crypto.randomUUID(),
          runId: lead1Id,
          agentId: 'agy',
          state: 'ready',
          fileCount: 1,
          additions: 10,
          deletions: 2,
          undoUnavailableReason: null,
          createdAt: '2027-01-02T10:01:00.000Z',
          finalizedAt: '2027-01-02T10:02:00.000Z',
        },
      })
      const spec1Run = makeRun(spec1RunId, userId, {
        agentId: 'agy',
        roleId: 'role-reviewer',
        roleSlug: 'reviewer',
        delegationId: spec1DelId,
        status: 'failed',
        createdAt: '2027-01-02T10:03:00.000Z',
        updatedAt: '2027-01-02T10:03:09.000Z',
      })
      const lead2Run = makeRun(lead2Id, userId, {
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        responseMessageId: lead2Msg.id,
        status: 'completed',
        createdAt: '2027-01-02T10:09:00.000Z',
        updatedAt: '2027-01-02T10:10:00.000Z',
      })
      const spec1Del: RoleDelegationSummary = {
        id: spec1DelId,
        sessionId,
        rootUserMessageId: userId,
        parentRunId: lead1Id,
        targetRoleId: 'role-reviewer',
        targetRoleSlug: 'reviewer',
        targetRoleDisplayName: 'Stage Reviewer',
        targetRoleRevision: 1,
        targetAgentId: 'agy',
        goal: 'Review hop 1 changes',
        doneCriteria: 'Done',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        status: 'failed',
        specialistRunId: spec1RunId,
        turnSequenceOrdinal: 1,
        createdAt: '2027-01-02T10:03:00.000Z',
        updatedAt: '2027-01-02T10:03:09.000Z',
      }
      for (const variantRuns of [
        [lead1Run, spec1Run, lead2Run],
        [lead1Run, spec1Run],
      ]) {
        const runsById = new Map(variantRuns.map((r) => [r.id, r]))
        const rows = projectConversationTranscriptRows({
          snapshot: baseSnapshot({
            messages: [userMsg, lead2Msg],
            runs: variantRuns,
            delegations: [spec1Del],
          }),
          messageMeta: {},
          sourceMessageId: undefined,
          runArtifacts: [
            {
              userMessageId: userId,
              agentId: 'agy',
              roleId: LEAD_ROLE_ID,
              totalCount: 1,
              latestRunId: lead1Id,
            },
          ],
          activeRun: undefined,
          activeRunHasMessage: false,
          runsById,
          isSideChat: false,
          workflowRestartPaused: false,
          hasNewerHistory: false,
        })
        expect(rows.map((r) => r.key)).toEqual([
          `message:${userMsg.id}`,
          `changes:${lead1Id}`,
          `reply:${userId}:agy:${spec1RunId}`,
          `reply:${userId}:agy:${lead2Id}`,
        ])
        const placements = buildTurnFooterPlacements(rows, runsById)
        expect(placements[1]?.footerMessage).toBeUndefined()
        expect(placements[2]?.footerMessage).toBeUndefined()
        expect(placements[3]?.hasBottomHoverActions).toBe(true)
      }
    }

    // Case 2: Parent with pre-steer prose + steer user input + bodyless postSteerTailRun + changes -> post-steer Specialist -> Lead 2.
    {
      const userId = crypto.randomUUID()
      const steerUserId = crypto.randomUUID()
      const lead1Id = crypto.randomUUID()
      const lead2Id = crypto.randomUUID()
      const spec1RunId = crypto.randomUUID()
      const spec1DelId = crypto.randomUUID()

      const userMsg = makeMessage(1, {
        id: userId,
        role: 'user',
        content: 'Start task',
        createdAt: '2027-01-02T10:00:00.000Z',
      })
      const lead1PreSteerMsg = makeMessage(2, {
        role: 'assistant',
        runId: lead1Id,
        replyToMessageId: userId,
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        content: 'Pre-steer analysis.',
        createdAt: '2027-01-02T10:01:00.000Z',
      })
      const steerUserMsg = makeMessage(3, {
        id: steerUserId,
        role: 'user',
        content: 'Also run review',
        createdAt: '2027-01-02T10:02:00.000Z',
      })
      const lead2Msg = makeMessage(4, {
        role: 'assistant',
        runId: lead2Id,
        replyToMessageId: userId,
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        content: 'Follow-up after review.',
        createdAt: '2027-01-02T10:10:00.000Z',
      })
      const lead1Run = makeRun(lead1Id, userId, {
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        responseMessageId: lead1PreSteerMsg.id,
        status: 'completed',
        createdAt: '2027-01-02T10:00:30.000Z',
        updatedAt: '2027-01-02T10:03:00.000Z',
        steerSummary: {
          settled: true,
          lastInputMessageId: steerUserId,
          lastInputSequence: 3,
          activeSegmentOrdinal: 1,
          hasActiveSegmentBody: false,
          workLogSummary: {
            segmentOrdinal: 1,
            toolSteps: 1,
            failedSteps: 0,
            interruptedSteps: 0,
            hasThinking: false,
            startedAt: '2027-01-02T10:02:01.000Z',
            endedAt: '2027-01-02T10:02:50.000Z',
          },
        },
        workspaceChanges: {
          id: crypto.randomUUID(),
          sessionId,
          projectId: crypto.randomUUID(),
          runId: lead1Id,
          agentId: 'agy',
          state: 'ready',
          fileCount: 1,
          additions: 5,
          deletions: 1,
          undoUnavailableReason: null,
          createdAt: '2027-01-02T10:02:30.000Z',
          finalizedAt: '2027-01-02T10:02:55.000Z',
        },
      })
      const spec1Run = makeRun(spec1RunId, userId, {
        agentId: 'agy',
        roleId: 'role-reviewer',
        roleSlug: 'reviewer',
        delegationId: spec1DelId,
        status: 'failed',
        createdAt: '2027-01-02T10:03:10.000Z',
        updatedAt: '2027-01-02T10:03:19.000Z',
      })
      const lead2Run = makeRun(lead2Id, userId, {
        agentId: 'agy',
        roleId: LEAD_ROLE_ID,
        responseMessageId: lead2Msg.id,
        status: 'completed',
        createdAt: '2027-01-02T10:09:00.000Z',
        updatedAt: '2027-01-02T10:10:00.000Z',
      })
      const spec1Del: RoleDelegationSummary = {
        id: spec1DelId,
        sessionId,
        rootUserMessageId: userId,
        parentRunId: lead1Id,
        targetRoleId: 'role-reviewer',
        targetRoleSlug: 'reviewer',
        targetRoleDisplayName: 'Stage Reviewer',
        targetRoleRevision: 1,
        targetAgentId: 'agy',
        goal: 'Post-steer review',
        doneCriteria: 'Done',
        capability: 'read_only',
        turnWriteAccess: 'read_only',
        status: 'failed',
        specialistRunId: spec1RunId,
        turnSequenceOrdinal: 1,
        createdAt: '2027-01-02T10:03:10.000Z',
        updatedAt: '2027-01-02T10:03:19.000Z',
      }
      const runs = [lead1Run, spec1Run, lead2Run]
      const runsById = new Map(runs.map((r) => [r.id, r]))
      const rows = projectConversationTranscriptRows({
        snapshot: baseSnapshot({
          messages: [userMsg, lead1PreSteerMsg, steerUserMsg, lead2Msg],
          runs,
          delegations: [spec1Del],
        }),
        messageMeta: {},
        sourceMessageId: undefined,
        runArtifacts: [
          {
            userMessageId: userId,
            agentId: 'agy',
            roleId: LEAD_ROLE_ID,
            totalCount: 1,
            latestRunId: lead1Id,
          },
        ],
        activeRun: undefined,
        activeRunHasMessage: false,
        runsById,
        isSideChat: false,
        workflowRestartPaused: false,
        hasNewerHistory: false,
      })
      expect(rows.map((r) => r.key)).toEqual([
        `message:${userMsg.id}`,
        `reply:${userId}:agy:${lead1Id}`,
        `message:${steerUserId}`,
        `post-steer-tail:${lead1Id}`,
        `changes:${lead1Id}`,
        `reply:${userId}:agy:${spec1RunId}`,
        `reply:${userId}:agy:${lead2Id}`,
      ])
      const placements = buildTurnFooterPlacements(rows, runsById)
      const lead2Idx = rows.findIndex((r) => r.message?.id === lead2Msg.id)
      const spec1Idx = rows.findIndex((r) => r.run?.id === spec1RunId)
      expect(placements[spec1Idx]?.footerMessage).toBeUndefined()
      expect(placements[lead2Idx]?.hasBottomHoverActions).toBe(true)
    }
  })
})
