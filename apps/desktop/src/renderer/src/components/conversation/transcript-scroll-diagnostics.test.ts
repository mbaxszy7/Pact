import { describe, expect, it } from 'vitest'

import {
  transcriptScrollDiagnosticInputSchema,
  type TranscriptScrollDiagnosticInput,
} from '@pact/contracts'

import {
  SCROLL_TRACE_FLAG,
  TranscriptScrollFlightRecorder,
  type ScrollDiagFlushContext,
  type ScrollDiagGeometry,
} from './transcript-scroll-diagnostics'

const SESSION_UUID = '11111111-1111-4111-8111-111111111111'
const NEXT_SESSION_UUID = '22222222-2222-4222-8222-222222222222'

interface ScheduledTimer {
  at: number
  callback: () => void
  cancelled: boolean
}

function makeGeo(overrides?: Partial<ScrollDiagGeometry>): ScrollDiagGeometry {
  return {
    mode: 'reading',
    dir: 'older',
    top: 4000,
    vOff: 4000,
    sh: 10_000,
    ch: 800,
    r0: 10,
    r1: 22,
    ...overrides,
  }
}

function createHarness() {
  let now = 1_000
  const timers: ScheduledTimer[] = []
  const emitted: TranscriptScrollDiagnosticInput[] = []
  let flushContext: ScrollDiagFlushContext = {
    mode: 'reading',
    dir: 'older',
    hasNewer: false,
    top: 4000,
    vOff: 4000,
    sh: 10_000,
    ch: 800,
    listOff: 28,
    msgs: 50,
    rows: 50,
    oldSeq: 50,
    newSeq: 99,
    r0: 10,
    r1: 22,
    aIdx: 12,
    aSeq: 62,
    unmeasAbove: 4,
  }

  const recorder = new TranscriptScrollFlightRecorder({
    now: () => now,
    scheduleTimer: (callback, ms) => {
      const entry: ScheduledTimer = { at: now + ms, callback, cancelled: false }
      timers.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    emit: (payload) => {
      emitted.push(transcriptScrollDiagnosticInputSchema.parse(payload))
    },
    attachGlobal: false,
  })
  recorder.setFlushContextReader(() => flushContext)

  const advance = (ms: number): void => {
    now += ms
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= now) {
        timer.cancelled = true
        timer.callback()
      }
    }
  }

  const bootSession = (sessionId = SESSION_UUID): void => {
    recorder.syncLifecycle(sessionId, true, false)
    recorder.resetSession(sessionId, makeGeo({ mode: 'follow_tail', top: 9200, vOff: 9200 }))
    recorder.markInitialTailSettled(makeGeo({ mode: 'follow_tail', top: 9200, vOff: 9200 }))
  }

  return {
    recorder,
    emitted,
    geo: makeGeo,
    bootSession,
    advance,
    getNow: () => now,
    setFlushContext: (next: Partial<ScrollDiagFlushContext>) => {
      flushContext = { ...flushContext, ...next }
    },
  }
}

describe('TranscriptScrollFlightRecorder', () => {
  it('wraps cleanly over 10,000 normal wheel/scroll/resize frames with zero emissions and bounded 64-slot memory', () => {
    const h = createHarness()
    h.bootSession()

    let top = 9200
    for (let i = 0; i < 5000; i += 1) {
      h.advance(16)
      const prevTop = top
      top = Math.max(0, top - 24)
      h.recorder.recordWheel(-24, 0, h.geo({ top: prevTop, vOff: prevTop }))
      h.recorder.onScroll({
        prevTop,
        isProgrammatic: false,
        pointerActive: false,
        admittedDirection: 'older',
        anchor: {
          rowKey: `msg:${Math.floor(top / 200)}`,
          rowIndex: Math.floor(top / 200),
          offsetFromViewportTop: -12,
          clientTop: 48,
          capturedAtScrollTop: top,
        },
        anchorSeq: Math.floor(top / 200),
        virtualRows: [],
        flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
        geometry: h.geo({ top, vOff: top }),
      })
      if (i % 10 === 0) {
        h.recorder.recordItemResize({
          adjusted: true,
          index: 2,
          seq: 52,
          oldSize: 120,
          newSize: 140,
          delta: 20,
          flags: 0,
          geometry: h.geo({ top, vOff: top }),
        })
      }
      if (top === 0) top = 9200
    }

    h.advance(500)
    expect(h.emitted).toHaveLength(0)
    const dump = h.recorder.dumpAllSlots()
    expect(dump.slots.length).toBeLessThanOrEqual(64)
  })

  it('detects unexplained_upward_scroll (un-fenced non-gesture drop and disproportionate wheel jump) and captures 120ms trailing settle frames', () => {
    const h = createHarness()
    h.bootSession()

    h.recorder.onScroll({
      prevTop: 4500,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: {
        rowKey: 'msg:18',
        rowIndex: 18,
        offsetFromViewportTop: -10,
        clientTop: 50,
        capturedAtScrollTop: 3900,
      },
      anchorSeq: 68,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 3900, vOff: 3900 }),
    })

    h.advance(40)
    h.recorder.recordLayoutAction(
      'layout_clamp_reconcile',
      -120,
      h.geo({ top: 3780, vOff: 3780 }),
      SCROLL_TRACE_FLAG.PROGRAMMATIC,
    )
    expect(h.emitted).toHaveLength(0)

    h.advance(80)
    expect(h.emitted).toHaveLength(1)
    const first = h.emitted[0]!
    expect(first.sessionId).toBe(SESSION_UUID)
    expect(first.kind).toBe('unexplained_upward_scroll')
    expect(first.prevTop).toBe(4500)
    expect(
      first.trace.some((entry) => entry.op === 'layout_clamp_reconcile' && entry.dt === 40),
    ).toBe(true)

    h.advance(1100)
    h.recorder.recordWheel(-40, 0, h.geo({ top: 3780, vOff: 3780 }))
    h.recorder.onScroll({
      prevTop: 3780,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:14',
        rowIndex: 14,
        offsetFromViewportTop: 0,
        clientTop: 60,
        capturedAtScrollTop: 2880,
      },
      anchorSeq: 64,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 2880, vOff: 2880 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(2)
    expect(h.emitted[1]!.kind).toBe('unexplained_upward_scroll')
  })

  it('ignores Home key, authoritative pointer gestures (even 250ms after pointerup), browser maxScroll clamping, and stable programmatic compensation', () => {
    const h = createHarness()
    h.bootSession()

    // 1. Browser native maxScroll clamping when clientHeight grows (800 -> 960) or scrollHeight shrinks (10000 -> 9600) while at bottom.
    h.recorder.onScroll({
      prevTop: 9200,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 9040, vOff: 9040, sh: 10_000, ch: 960 }),
    })
    h.recorder.onScroll({
      prevTop: 9040,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 8640, vOff: 8640, sh: 9600, ch: 960 }),
    })

    // 2. Authoritative pointerActive (e.g., 250ms after pointerup during OverlayScrollbars ClickScroll / touch fling)
    h.recorder.recordPointerBegin(h.geo({ top: 3200, vOff: 3200 }))
    h.recorder.recordPointerRelease(h.geo({ top: 3200, vOff: 3200 }))
    h.advance(250)
    h.recorder.onScroll({
      prevTop: 3200,
      isProgrammatic: false,
      pointerActive: true,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:5',
        rowIndex: 5,
        offsetFromViewportTop: 0,
        clientTop: 60,
        capturedAtScrollTop: 2500,
      },
      anchorSeq: 55,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 2500, vOff: 2500 }),
    })

    // 3. Home key
    h.recorder.recordKey('Home', 'older', h.geo({ top: 4000, vOff: 4000 }))
    h.recorder.onScroll({
      prevTop: 4000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:0',
        rowIndex: 0,
        offsetFromViewportTop: 0,
        clientTop: 60,
        capturedAtScrollTop: 0,
      },
      anchorSeq: 50,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 0, vOff: 0 }),
    })

    // 4. Valid programmatic compensation shifts scrollTop by +800px while keeping anchor visually locked.
    h.advance(600)
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:15',
        rowIndex: 15,
        offsetFromViewportTop: -24,
        clientTop: 36,
        capturedAtScrollTop: 3000,
      },
      anchorSeq: 65,
      virtualRows: [{ index: 15, key: 'msg:15', start: 2976, size: 180 }],
      flags: 0,
      geometry: h.geo({ top: 3000, vOff: 3000 }),
    })
    h.recorder.recordItemResize({
      adjusted: true,
      index: 4,
      seq: 54,
      oldSize: 200,
      newSize: 1000,
      delta: 800,
      flags: 0,
      geometry: h.geo({ top: 3800, vOff: 3800, sh: 10_800 }),
    })
    h.recorder.onScroll({
      prevTop: 3800,
      isProgrammatic: true,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: {
        rowKey: 'msg:15',
        rowIndex: 15,
        offsetFromViewportTop: -24,
        clientTop: 36,
        capturedAtScrollTop: 3800,
      },
      anchorSeq: 65,
      virtualRows: [{ index: 15, key: 'msg:15', start: 3776, size: 180 }],
      flags: SCROLL_TRACE_FLAG.PROGRAMMATIC,
      geometry: h.geo({ top: 3800, vOff: 3800, sh: 10_800 }),
    })
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:15',
        rowIndex: 15,
        offsetFromViewportTop: -24,
        clientTop: 36,
        capturedAtScrollTop: 3800,
      },
      anchorSeq: 65,
      virtualRows: [{ index: 15, key: 'msg:15', start: 3776, size: 180 }],
      flags: 0,
      geometry: h.geo({ top: 3800, vOff: 3800, sh: 10_800 }),
    })

    h.advance(600)
    expect(h.emitted).toHaveLength(0)
  })

  it('detects anchor_visual_jump on uncompensated spanning-row resize AND on erroneous programmatic compensations in both scroll-first and layout-first orders', () => {
    const h = createHarness()
    h.bootSession()

    // Case A: uncompensated spanning-row resize without user scroll
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:20',
        rowIndex: 20,
        offsetFromViewportTop: -20,
        clientTop: 40,
        capturedAtScrollTop: 4000,
      },
      anchorSeq: 70,
      virtualRows: [{ index: 20, key: 'msg:20', start: 3980, size: 300 }],
      flags: 0,
      geometry: h.geo({ top: 4000, vOff: 4000 }),
    })
    h.advance(30)
    h.recorder.recordItemResize({
      adjusted: false,
      index: 20,
      seq: 70,
      oldSize: 300,
      newSize: 540,
      delta: 240,
      flags: SCROLL_TRACE_FLAG.HAS_MEASURED_ONCE | SCROLL_TRACE_FLAG.SPANS_VIEWPORT_TOP,
      geometry: h.geo({ top: 4000, vOff: 4000, sh: 10_240 }),
    })
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:20',
        rowIndex: 20,
        offsetFromViewportTop: 220,
        clientTop: 280,
        capturedAtScrollTop: 4000,
      },
      anchorSeq: 70,
      virtualRows: [{ index: 20, key: 'msg:20', start: 4220, size: 540 }],
      flags: 0,
      geometry: h.geo({ top: 4000, vOff: 4000, sh: 10_240 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]!.kind).toBe('anchor_visual_jump')
    expect(h.emitted[0]!.aExpOff).toBe(-20)
    expect(h.emitted[0]!.aActOff).toBe(220)
    const skipEntry = h.emitted[0]!.trace.find((entry) => entry.op === 'item_resize_skip')
    expect(skipEntry!.fl! & SCROLL_TRACE_FLAG.SPANS_VIEWPORT_TOP).not.toBe(0)

    // Case B (Order A: programmatic scroll arrives BEFORE layout commit after erroneous item_resize over-compensation)
    h.advance(1100)
    h.recorder.recordModeChange('follow_tail', 'reading', h.geo({ top: 4000, vOff: 4000 }))
    h.recorder.onScroll({
      prevTop: 3970,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'newer',
      anchor: {
        rowKey: 'msg:20',
        rowIndex: 20,
        offsetFromViewportTop: -10,
        clientTop: 50,
        capturedAtScrollTop: 4000,
      },
      anchorSeq: 70,
      virtualRows: [{ index: 20, key: 'msg:20', start: 3990, size: 300 }],
      flags: 0,
      geometry: h.geo({ dir: 'newer', top: 4000, vOff: 4000 }),
    })
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:20',
        rowIndex: 20,
        offsetFromViewportTop: -10,
        clientTop: 50,
        capturedAtScrollTop: 4000,
      },
      anchorSeq: 70,
      virtualRows: [{ index: 20, key: 'msg:20', start: 3990, size: 300 }],
      flags: 0,
      geometry: h.geo({ top: 4000, vOff: 4000 }),
    })
    h.recorder.recordItemResize({
      adjusted: true,
      index: 12,
      seq: 62,
      oldSize: 900,
      newSize: 100,
      delta: -800,
      flags: 0,
      geometry: h.geo({ top: 3200, vOff: 3200 }),
    })
    h.recorder.onScroll({
      prevTop: 3200,
      isProgrammatic: true,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: {
        rowKey: 'msg:17',
        rowIndex: 17,
        offsetFromViewportTop: -5,
        clientTop: 55,
        capturedAtScrollTop: 3200,
      },
      anchorSeq: 67,
      virtualRows: [
        { index: 17, key: 'msg:17', start: 3195, size: 200 },
        { index: 20, key: 'msg:20', start: 3790, size: 300 },
      ],
      flags: SCROLL_TRACE_FLAG.PROGRAMMATIC,
      geometry: h.geo({ top: 3200, vOff: 3200 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(2)
    expect(h.emitted[1]!.kind).toBe('anchor_visual_jump')
    expect(h.emitted[1]!.aExpOff).toBe(-10)
    expect(h.emitted[1]!.aActOff).toBe(590)

    // Case C (Order B: layout commit arrives BEFORE async programmatic scroll after bad layout_window_slide)
    h.advance(1100)
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:22',
        rowIndex: 22,
        offsetFromViewportTop: -15,
        clientTop: 45,
        capturedAtScrollTop: 4400,
      },
      anchorSeq: 72,
      virtualRows: [{ index: 22, key: 'msg:22', start: 4385, size: 200 }],
      flags: 0,
      geometry: h.geo({ top: 4400, vOff: 4400 }),
    })
    h.recorder.recordLayoutAction(
      'layout_window_slide',
      -500,
      h.geo({ top: 3900, vOff: 3900 }),
      SCROLL_TRACE_FLAG.PROGRAMMATIC,
    )
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:22',
        rowIndex: 22,
        offsetFromViewportTop: 385,
        clientTop: 445,
        capturedAtScrollTop: 3900,
      },
      anchorSeq: 72,
      virtualRows: [{ index: 22, key: 'msg:22', start: 4285, size: 200 }],
      flags: 0,
      geometry: h.geo({ top: 3900, vOff: 3900 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(3)
    expect(h.emitted[2]!.kind).toBe('anchor_visual_jump')
  })

  it('uses virtual rowIndex (not raw DB sequence) for virtual_index_leap and ignores compact-row scrolling', () => {
    const h = createHarness()
    h.bootSession()

    // Baseline at virtual rowIndex 20, DB seq 80
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:20',
        rowIndex: 20,
        offsetFromViewportTop: -10,
        clientTop: 50,
        capturedAtScrollTop: 5000,
      },
      anchorSeq: 80,
      virtualRows: [{ index: 20, key: 'msg:20', start: 4990, size: 150 }],
      flags: 0,
      geometry: h.geo({ top: 5000, vOff: 5000 }),
    })

    // Adjacent virtual row (rowIndex 20 -> 19) across filtered/fanout DB seq gap (80 -> 74) must NOT false-alert.
    h.advance(16)
    h.recorder.recordWheel(-10, 0, h.geo({ top: 5000, vOff: 5000 }))
    h.recorder.onScroll({
      prevTop: 5000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:19',
        rowIndex: 19,
        offsetFromViewportTop: -5,
        clientTop: 55,
        capturedAtScrollTop: 4990,
      },
      anchorSeq: 74,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 4990, vOff: 4990 }),
    })

    // Normal 240px scroll across 4 compact 56px rows (rowIndex 19 -> 15, input 240 >= 4*36) must NOT false-alert.
    h.advance(16)
    h.recorder.recordWheel(-240, 0, h.geo({ top: 4990, vOff: 4990 }))
    h.recorder.onScroll({
      prevTop: 4990,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:15',
        rowIndex: 15,
        offsetFromViewportTop: 0,
        clientTop: 60,
        capturedAtScrollTop: 4750,
      },
      anchorSeq: 70,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 4750, vOff: 4750 }),
    })
    h.advance(200)
    expect(h.emitted).toHaveLength(0)

    // Refresh baseline at rowIndex 15, then tiny 40px scroll leaps 6 virtual rows (15 -> 9) within 32ms -> triggers!
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: {
        rowKey: 'msg:15',
        rowIndex: 15,
        offsetFromViewportTop: 0,
        clientTop: 60,
        capturedAtScrollTop: 4750,
      },
      anchorSeq: 70,
      virtualRows: [{ index: 15, key: 'msg:15', start: 4750, size: 150 }],
      flags: 0,
      geometry: h.geo({ top: 4750, vOff: 4750 }),
    })
    h.advance(32)
    h.recorder.recordWheel(-40, 0, h.geo({ top: 4750, vOff: 4750 }))
    h.recorder.onScroll({
      prevTop: 4750,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: 'older',
      anchor: {
        rowKey: 'msg:9',
        rowIndex: 9,
        offsetFromViewportTop: -5,
        clientTop: 55,
        capturedAtScrollTop: 4710,
      },
      anchorSeq: 64,
      virtualRows: [],
      flags: SCROLL_TRACE_FLAG.ADMITTED_GESTURE,
      geometry: h.geo({ top: 4710, vOff: 4710 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]!.kind).toBe('virtual_index_leap')
  })

  it('re-verifies virtual_dom_desync after 120ms settle window (drops self-healed follow_tail growth, emits persistent desync)', () => {
    const h = createHarness()
    h.bootSession()

    // Transient 1-frame follow_tail growth (sh - ch - top = 260) that ResizeObserver heals within 16ms -> 0 emissions.
    h.setFlushContext({
      mode: 'follow_tail',
      hasNewer: false,
      top: 9200,
      vOff: 9200,
      sh: 10_260,
      ch: 800,
    })
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ mode: 'follow_tail', top: 9200, vOff: 9200, sh: 10_260, ch: 800 }),
    })
    h.advance(16)
    h.setFlushContext({
      mode: 'follow_tail',
      hasNewer: false,
      top: 9460,
      vOff: 9460,
      sh: 10_260,
      ch: 800,
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(0)

    // Persistent offset desync (|vOff - top| = 100 >= 48 still present at 120ms) -> emits virtual_dom_desync!
    h.setFlushContext({ mode: 'reading', top: 4960, vOff: 4860, sh: 10_000, ch: 800 })
    h.recorder.onLayoutCommit({
      isPrependCommitting: false,
      hasNewerHistory: false,
      pointerActive: false,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 4960, vOff: 4860 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]!.kind).toBe('virtual_dom_desync')
  })

  it('enforces 1/sec and 12/min rate limits and reports dropped count on next accepted emit', () => {
    const h = createHarness()
    h.bootSession()

    for (let i = 0; i < 15; i += 1) {
      h.recorder.onScroll({
        prevTop: 5000,
        isProgrammatic: false,
        pointerActive: false,
        admittedDirection: undefined,
        anchor: undefined,
        anchorSeq: -1,
        virtualRows: [],
        flags: 0,
        geometry: h.geo({ top: 4800, vOff: 4800 }),
      })
      if (i === 0) {
        h.advance(20)
        h.recorder.onScroll({
          prevTop: 4800,
          isProgrammatic: false,
          pointerActive: false,
          admittedDirection: undefined,
          anchor: undefined,
          anchorSeq: -1,
          virtualRows: [],
          flags: 0,
          geometry: h.geo({ top: 4600, vOff: 4600 }),
        })
      }
      h.advance(1050)
    }

    expect(h.emitted).toHaveLength(12)
    expect(h.emitted[0]!.dropped).toBe(1)

    h.advance(60_500)
    h.recorder.onScroll({
      prevTop: 5000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 4700, vOff: 4700 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(13)
    expect(h.emitted[12]!.dropped).toBe(3)
  })

  it('cancels pending trailing flush on session reset/dispose, omits non-RFC4122 sessionId, and records window_commit', () => {
    const h = createHarness()
    h.bootSession('non-uuid-session-stub')

    h.recorder.onScroll({
      prevTop: 5000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 4500, vOff: 4500 }),
    })
    h.advance(60)
    h.recorder.resetSession(NEXT_SESSION_UUID, h.geo({ mode: 'follow_tail', top: 0, vOff: 0 }))
    h.advance(200)
    expect(h.emitted).toHaveLength(0)

    // Non-RFC4122 UUID (version nibble 0) must also be omitted so Zod z.uuid() never drops the payload.
    h.bootSession('00000000-0000-0000-0000-000000000001')
    h.recorder.onScroll({
      prevTop: 5000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 4500, vOff: 4500 }),
    })
    h.advance(120)
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]!.sessionId).toBeUndefined()

    h.advance(1200)
    h.recorder.onScroll({
      prevTop: 5000,
      isProgrammatic: false,
      pointerActive: false,
      admittedDirection: undefined,
      anchor: undefined,
      anchorSeq: -1,
      virtualRows: [],
      flags: 0,
      geometry: h.geo({ top: 4500, vOff: 4500 }),
    })
    h.recorder.dispose()
    h.advance(200)
    expect(h.emitted).toHaveLength(1)

    h.bootSession()
    h.recorder.recordWindowCommit(75, 99, -75, h.geo({ mode: 'reading', top: 2000, vOff: 2000 }), 0)
    const dump = h.recorder.dumpAllSlots()
    const winCommit = dump.slots.find((slot) => slot.op === 'window_commit')
    expect(winCommit).toMatchObject({ idx: 75, seq: 99, dSz: -75 })
  })
})
