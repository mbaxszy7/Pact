import type {
  TranscriptScrollAnomalyKind,
  TranscriptScrollDiagnosticInput,
  TranscriptScrollDirection,
  TranscriptScrollModeKind,
  TranscriptScrollTraceEntry,
  TranscriptScrollTraceOp,
} from '@pact/contracts'

import type { LiveReadingAnchor, VirtualItemGeometry } from './transcript-scroll-engine'
import type { TranscriptScrollMode } from './transcript-scroll-mode'

const RING_CAPACITY = 64
const IPC_TRACE_MAX = 10
const IPC_TRACE_POST_BUDGET = 3
const COALESCE_WINDOW_MS = 32
const TRAILING_FLUSH_MS = 120
const RATE_MIN_INTERVAL_MS = 1000
const RATE_WINDOW_MS = 60_000
const RATE_MAX_PER_WINDOW = 12
const UPWARD_INPUT_DECAY_MS = 400
const UNEXPLAINED_UPWARD_PX = 80
const DISPROPORTIONATE_UPWARD_SLACK_PX = 360
const ANCHOR_VISUAL_JUMP_PX = 96
const VIRTUAL_INDEX_LEAP_MIN_ROWS = 4
const VIRTUAL_INDEX_LEAP_WINDOW_MS = 120
const VIRTUAL_INDEX_LEAP_MAX_INPUT_PX = 320
const COMPACT_ROW_LOWER_BOUND_PX = 36
const VIRTUAL_DOM_DESYNC_PX = 48
const FOLLOW_TAIL_STRANDED_PX = 160
const PX_MIN = -100_000_000
const PX_MAX = 100_000_000
const VIEWPORT_MAX = 1_000_000
const INDEX_MAX = 1_000_000
const COUNT_MAX = 1_000_000
const DT_MIN = -600_000
const DT_MAX = 600_000
const FLAGS_MAX = 1023
const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[1-8][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/iu
const GLOBAL_DIAG_KEY = '__pactScrollDiag'

export const SCROLL_TRACE_FLAG = {
  PROGRAMMATIC: 1 << 0,
  ADMITTED_GESTURE: 1 << 1,
  HAS_MEASURED_ONCE: 1 << 2,
  SPANS_VIEWPORT_TOP: 1 << 3,
  PREPEND_COMMITTING: 1 << 4,
  HAS_OLDER: 1 << 5,
  HAS_NEWER: 1 << 6,
  LOADING_PAGE: 1 << 7,
  POINTER_ACTIVE: 1 << 8,
  CLAMPED_MAX_SCROLL: 1 << 9,
} as const

export interface ScrollDiagGeometry {
  readonly mode: TranscriptScrollModeKind
  readonly dir?: TranscriptScrollDirection | undefined
  readonly top: number
  readonly vOff: number
  readonly sh: number
  readonly ch: number
  readonly r0: number
  readonly r1: number
}

export interface ScrollDiagFlushContext {
  readonly mode: TranscriptScrollModeKind
  readonly dir?: TranscriptScrollDirection | undefined
  readonly hasNewer?: boolean | undefined
  readonly top: number
  readonly vOff: number
  readonly sh: number
  readonly ch: number
  readonly listOff: number
  readonly msgs: number
  readonly rows: number
  readonly oldSeq: number
  readonly newSeq: number
  readonly r0: number
  readonly r1: number
  readonly aIdx: number
  readonly aSeq: number
  readonly unmeasAbove: number
}

export interface ScrollDiagDumpSnapshot {
  readonly sessionId: string | undefined
  readonly mode: TranscriptScrollModeKind
  readonly armed: boolean
  readonly droppedAnomalies: number
  readonly slots: readonly TranscriptScrollTraceEntry[]
}

export interface ScrollDiagDevToolsHandle {
  readonly dump: () => ScrollDiagDumpSnapshot
  readonly flushNow: () => boolean
}

export interface TranscriptScrollFlightRecorderOptions {
  readonly now?: (() => number) | undefined
  readonly scheduleTimer?: ((callback: () => void, ms: number) => () => void) | undefined
  readonly emit?: ((input: TranscriptScrollDiagnosticInput) => void) | undefined
  readonly attachGlobal?: boolean | undefined
}

interface ScrollTraceSlot {
  seqNo: number
  at: number
  op: TranscriptScrollTraceOp
  m: TranscriptScrollModeKind
  d: TranscriptScrollDirection | undefined
  top: number
  vOff: number
  sh: number
  ch: number
  r0: number
  r1: number
  idx: number
  seq: number
  aSeq: number
  aOff: number
  oSz: number
  nSz: number
  dSz: number
  fl: number
  hasIdx: boolean
  hasSeq: boolean
  hasASeq: boolean
  hasAOff: boolean
  hasOSz: boolean
  hasNSz: boolean
  hasDSz: boolean
  hasFl: boolean
}

interface PendingAnomaly {
  readonly kind: TranscriptScrollAnomalyKind
  readonly desyncSubkind?: 'offset' | 'follow_tail' | undefined
  readonly triggerSeqNo: number
  readonly triggerAt: number
  readonly prevTop: number
  readonly prevSh: number
  readonly aExpOff: number | undefined
  readonly aActOff: number | undefined
}

interface VisualContinuityViolation {
  readonly aExpOff: number
  readonly aActOff: number
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min > 0 ? min : 0
  const rounded = Math.round(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

function createEmptySlot(): ScrollTraceSlot {
  return {
    seqNo: 0,
    at: 0,
    op: 'session_init',
    m: 'follow_tail',
    d: undefined,
    top: 0,
    vOff: 0,
    sh: 0,
    ch: 0,
    r0: -1,
    r1: -1,
    idx: -1,
    seq: -1,
    aSeq: -1,
    aOff: 0,
    oSz: 0,
    nSz: 0,
    dSz: 0,
    fl: 0,
    hasIdx: false,
    hasSeq: false,
    hasASeq: false,
    hasAOff: false,
    hasOSz: false,
    hasNSz: false,
    hasDSz: false,
    hasFl: false,
  }
}

export function modeToScrollDiagKind(mode: TranscriptScrollMode): TranscriptScrollModeKind {
  if (mode.kind !== 'anchor_restore') return mode.kind
  if (mode.tx.kind === 'gap_or_visibility') return 'gap_or_visibility'
  return mode.tx.restore.origin === 'prepend_older' ? 'prepend_older' : 'window_slide'
}

export function computeContextFlags(flags: {
  readonly programmatic?: boolean | undefined
  readonly admittedGesture?: boolean | undefined
  readonly hasMeasuredOnce?: boolean | undefined
  readonly spansViewportTop?: boolean | undefined
  readonly isPrependCommitting?: boolean | undefined
  readonly hasOlder?: boolean | undefined
  readonly hasNewer?: boolean | undefined
  readonly loadingPage?: boolean | undefined
  readonly pointerActive?: boolean | undefined
  readonly clampedMaxScroll?: boolean | undefined
}): number {
  let mask = 0
  if (flags.programmatic) mask |= SCROLL_TRACE_FLAG.PROGRAMMATIC
  if (flags.admittedGesture) mask |= SCROLL_TRACE_FLAG.ADMITTED_GESTURE
  if (flags.hasMeasuredOnce) mask |= SCROLL_TRACE_FLAG.HAS_MEASURED_ONCE
  if (flags.spansViewportTop) mask |= SCROLL_TRACE_FLAG.SPANS_VIEWPORT_TOP
  if (flags.isPrependCommitting) mask |= SCROLL_TRACE_FLAG.PREPEND_COMMITTING
  if (flags.hasOlder) mask |= SCROLL_TRACE_FLAG.HAS_OLDER
  if (flags.hasNewer) mask |= SCROLL_TRACE_FLAG.HAS_NEWER
  if (flags.loadingPage) mask |= SCROLL_TRACE_FLAG.LOADING_PAGE
  if (flags.pointerActive) mask |= SCROLL_TRACE_FLAG.POINTER_ACTIVE
  if (flags.clampedMaxScroll) mask |= SCROLL_TRACE_FLAG.CLAMPED_MAX_SCROLL
  return mask
}

function defaultEmit(input: TranscriptScrollDiagnosticInput): void {
  if (typeof window === 'undefined') return
  window.pact?.reportTranscriptScrollDiagnostic?.(input)
}

function defaultScheduleTimer(callback: () => void, ms: number): () => void {
  const timer = globalThis.setTimeout(callback, ms)
  return () => {
    globalThis.clearTimeout(timer)
  }
}

/**
 * Zero-hot-path-allocation circular flight recorder and O(1) upward-jump anomaly detector
 * for the virtualized conversation transcript.
 */
export class TranscriptScrollFlightRecorder {
  private readonly slots: ScrollTraceSlot[]
  private writeIndex = 0
  private totalWritten = 0
  private seqCounter = 0

  private readonly now: () => number
  private readonly scheduleTimer: (callback: () => void, ms: number) => () => void
  private readonly emit: (input: TranscriptScrollDiagnosticInput) => void
  private readonly attachGlobal: boolean

  private sessionId: string | undefined
  private visible = false
  private isSideChat = false
  private initialTailSettled = false
  private lastMode: TranscriptScrollModeKind = 'follow_tail'
  private prevScrollTop = 0
  private prevScrollHeight = 0
  private prevClientHeight = 0
  private pendingProgrammaticCompensation = false

  private upwardInputBudgetPx = 0
  private lastUpwardInputAt = -1_000_000
  private recentUpwardConsumedPx = 0
  private recentUpwardConsumedAt = -1_000_000
  private explicitJumpUntil = -1_000_000

  private committedAnchorRowKey: string | undefined
  private committedAnchorRowIdx = -1
  private committedAnchorSeq = -1
  private committedAnchorOffset = 0
  private committedAnchorScrollTop = 0
  private committedAnchorAt = -1_000_000

  private pendingAnomaly: PendingAnomaly | undefined
  private cancelFlushTimer: (() => void) | undefined
  private lastEmitAt = -1_000_000
  private windowStartAt = -1_000_000
  private emittedInWindow = 0
  private droppedAnomalies = 0

  private flushContextReader: (() => ScrollDiagFlushContext | undefined) | undefined
  private globalHandle: ScrollDiagDevToolsHandle | undefined

  constructor(options?: TranscriptScrollFlightRecorderOptions) {
    this.slots = Array.from({ length: RING_CAPACITY }, createEmptySlot)
    this.now = options?.now ?? (() => performance.now())
    this.scheduleTimer = options?.scheduleTimer ?? defaultScheduleTimer
    this.emit = options?.emit ?? defaultEmit
    this.attachGlobal = options?.attachGlobal ?? true
  }

  setFlushContextReader(reader: (() => ScrollDiagFlushContext | undefined) | undefined): void {
    this.flushContextReader = reader
  }

  syncLifecycle(sessionId: string | undefined, visible: boolean, isSideChat: boolean): void {
    this.sessionId = sessionId
    this.visible = visible
    this.isSideChat = isSideChat
    if (this.attachGlobal) {
      if (visible && !isSideChat) this.installGlobalHandle()
      else this.uninstallGlobalHandle()
    }
  }

  resetSession(sessionId: string | undefined, geometry?: ScrollDiagGeometry): void {
    this.cancelPendingFlush()
    this.sessionId = sessionId
    this.initialTailSettled = false
    this.writeIndex = 0
    this.totalWritten = 0
    this.lastMode = 'follow_tail'
    this.prevScrollTop = geometry?.top ?? 0
    this.prevScrollHeight = geometry?.sh ?? 0
    this.prevClientHeight = geometry?.ch ?? 0
    this.pendingProgrammaticCompensation = false
    this.upwardInputBudgetPx = 0
    this.lastUpwardInputAt = -1_000_000
    this.recentUpwardConsumedPx = 0
    this.recentUpwardConsumedAt = -1_000_000
    this.explicitJumpUntil = -1_000_000
    this.clearCommittedAnchor()
    if (geometry) {
      this.recordSlot(this.now(), 'session_init', geometry, geometry.dir)
    }
  }

  markInitialTailSettled(geometry: ScrollDiagGeometry): void {
    if (this.initialTailSettled) return
    this.initialTailSettled = true
    this.prevScrollTop = geometry.top
    this.prevScrollHeight = geometry.sh
    this.prevClientHeight = geometry.ch
    this.recordSlot(this.now(), 'settle_tail', geometry, geometry.dir)
  }

  recordVisibility(visible: boolean, geometry: ScrollDiagGeometry): void {
    const now = this.now()
    this.visible = visible
    if (!visible) {
      this.cancelPendingFlush()
      this.pendingProgrammaticCompensation = false
      this.clearCommittedAnchor()
    }
    this.recordSlot(
      now,
      'visibility',
      geometry,
      geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      visible ? 1 : 0,
    )
  }

  noteExplicitJump(durationMs = 500): void {
    const until = this.now() + durationMs
    if (until > this.explicitJumpUntil) this.explicitJumpUntil = until
    this.pendingProgrammaticCompensation = false
  }

  recordModeChange(
    prev: TranscriptScrollModeKind,
    next: TranscriptScrollModeKind,
    geometry: ScrollDiagGeometry,
  ): void {
    if (prev === next) return
    this.lastMode = next
    if (
      next === 'follow_tail' ||
      next === 'target_converge' ||
      (next === 'reading' &&
        (prev === 'follow_tail' || prev === 'target_converge' || prev === 'gap_or_visibility'))
    ) {
      this.pendingProgrammaticCompensation = false
      this.clearCommittedAnchor()
    }
    this.recordSlot(this.now(), 'mode_change', geometry, geometry.dir)
  }

  recordPageRequest(
    direction: TranscriptScrollDirection | undefined,
    geometry: ScrollDiagGeometry,
    flags?: number,
  ): void {
    this.recordSlot(
      this.now(),
      'page_req',
      geometry,
      direction ?? geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      flags,
    )
  }

  recordPointerBegin(geometry: ScrollDiagGeometry): void {
    this.pendingProgrammaticCompensation = false
    this.recordSlot(
      this.now(),
      'pointer',
      geometry,
      geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      1,
      SCROLL_TRACE_FLAG.POINTER_ACTIVE,
    )
  }

  recordPointerRelease(geometry?: ScrollDiagGeometry): void {
    if (!geometry) return
    this.recordSlot(
      this.now(),
      'pointer',
      geometry,
      geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
    )
  }

  recordWheel(
    deltaY: number,
    deltaMode: number,
    geometry: ScrollDiagGeometry,
    pointerActive = false,
  ): void {
    const now = this.now()
    const dir: TranscriptScrollDirection = deltaY < 0 ? 'older' : 'newer'
    const unitPx = deltaMode === 1 ? 40 : deltaMode === 2 ? geometry.ch || 800 : 1
    const rawPx = deltaY * unitPx
    if (deltaY < 0) {
      const prior =
        now - this.lastUpwardInputAt <= UPWARD_INPUT_DECAY_MS ? this.upwardInputBudgetPx : 0
      this.upwardInputBudgetPx = Math.min(20_000, prior + Math.max(Math.abs(rawPx) * 2.5, 160))
      this.lastUpwardInputAt = now
    }
    this.recordCoalescedSlot(
      now,
      'wheel',
      dir,
      geometry,
      rawPx,
      pointerActive ? SCROLL_TRACE_FLAG.POINTER_ACTIVE : undefined,
    )
  }

  recordKey(key: string, dir: TranscriptScrollDirection, geometry: ScrollDiagGeometry): void {
    const now = this.now()
    const estimatedPx =
      key === 'Home' || key === 'End'
        ? 0
        : key === 'ArrowUp' || key === 'ArrowDown'
          ? 200
          : (geometry.ch || 800) * 1.5
    if (key === 'Home' || key === 'End') {
      this.noteExplicitJump(500)
    } else if (dir === 'older') {
      const prior =
        now - this.lastUpwardInputAt <= UPWARD_INPUT_DECAY_MS ? this.upwardInputBudgetPx : 0
      this.upwardInputBudgetPx = Math.min(20_000, prior + estimatedPx)
      this.lastUpwardInputAt = now
    }
    this.recordSlot(
      now,
      'key',
      geometry,
      dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      dir === 'older' ? -estimatedPx : estimatedPx,
    )
  }

  recordItemResize(input: {
    readonly adjusted: boolean
    readonly index: number
    readonly seq: number
    readonly oldSize: number
    readonly newSize: number
    readonly delta: number
    readonly flags: number
    readonly geometry: ScrollDiagGeometry
  }): void {
    const now = this.now()
    if (input.adjusted && input.geometry.mode === 'reading') {
      this.pendingProgrammaticCompensation = true
    }
    const op: TranscriptScrollTraceOp = input.adjusted ? 'item_resize' : 'item_resize_skip'
    this.recordSlot(
      now,
      op,
      input.geometry,
      input.geometry.dir,
      input.index,
      input.seq,
      undefined,
      undefined,
      input.oldSize,
      input.newSize,
      input.delta,
      input.flags,
    )
  }

  recordWindowSlideRender(deltaPx: number, geometry: ScrollDiagGeometry, flags?: number): void {
    // Window row indices shift on prepend/eviction; invalidate rowIdx baseline for index-leap checks.
    this.committedAnchorRowIdx = -1
    this.recordSlot(
      this.now(),
      'window_slide_render',
      geometry,
      geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      deltaPx,
      flags,
    )
  }

  recordWindowCommit(
    oldestSeq: number,
    newestSeq: number,
    msgDelta: number,
    geometry: ScrollDiagGeometry,
    flags?: number,
  ): void {
    // Window row indices may shift when resident window bounds change.
    this.committedAnchorRowIdx = -1
    this.recordSlot(
      this.now(),
      'window_commit',
      geometry,
      geometry.dir,
      oldestSeq,
      newestSeq,
      undefined,
      undefined,
      undefined,
      undefined,
      msgDelta,
      flags,
    )
  }

  recordLayoutAction(
    op:
      | 'layout_clamp_reconcile'
      | 'layout_window_slide'
      | 'layout_prepend_older'
      | 'layout_gap_restore'
      | 'layout_follow_tail'
      | 'container_resize',
    deltaPx: number | undefined,
    geometry: ScrollDiagGeometry,
    flags?: number,
  ): void {
    if (
      op === 'layout_clamp_reconcile' ||
      op === 'layout_window_slide' ||
      op === 'layout_prepend_older'
    ) {
      this.pendingProgrammaticCompensation = true
    }
    this.recordSlot(
      this.now(),
      op,
      geometry,
      geometry.dir,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      deltaPx,
      flags,
    )
  }

  onScroll(input: {
    readonly prevTop: number
    readonly isProgrammatic: boolean
    readonly pointerActive: boolean
    readonly admittedDirection: TranscriptScrollDirection | undefined
    readonly anchor: LiveReadingAnchor | undefined
    readonly anchorSeq: number
    readonly virtualRows: readonly VirtualItemGeometry[]
    readonly flags: number
    readonly geometry: ScrollDiagGeometry
  }): void {
    const now = this.now()
    const {
      prevTop,
      isProgrammatic,
      pointerActive,
      admittedDirection,
      anchor,
      anchorSeq,
      virtualRows,
      flags,
      geometry,
    } = input
    const domDelta = geometry.top - prevTop
    const prevSh = this.prevScrollHeight
    const prevCh = this.prevClientHeight
    const dir: TranscriptScrollDirection | undefined =
      domDelta < -0.5 ? 'older' : domDelta > 0.5 ? 'newer' : geometry.dir

    this.lastMode = geometry.mode
    this.prevScrollTop = geometry.top
    this.prevScrollHeight = geometry.sh
    this.prevClientHeight = geometry.ch

    const budgetBeforeConsume =
      now - this.lastUpwardInputAt <= UPWARD_INPUT_DECAY_MS ? this.upwardInputBudgetPx : 0
    if (domDelta < -0.5 && !isProgrammatic) {
      this.pendingProgrammaticCompensation = false
      this.upwardInputBudgetPx = Math.max(0, budgetBeforeConsume - Math.abs(domDelta))
      const priorConsumed =
        now - this.recentUpwardConsumedAt <= VIRTUAL_INDEX_LEAP_WINDOW_MS
          ? this.recentUpwardConsumedPx
          : 0
      this.recentUpwardConsumedPx = Math.min(20_000, priorConsumed + Math.abs(domDelta))
      this.recentUpwardConsumedAt = now
    } else if (domDelta > 0.5 && !isProgrammatic) {
      this.pendingProgrammaticCompensation = false
    }

    let anomaly: TranscriptScrollAnomalyKind | undefined
    let aExpOff: number | undefined
    let aActOff: number | undefined

    if (this.isArmed(now, geometry.mode) && !pointerActive) {
      if (isProgrammatic) {
        if (geometry.mode === 'reading') {
          this.pendingProgrammaticCompensation = true
          if (anchor && this.committedAnchorRowKey) {
            const violation = this.checkAnchorVisualContinuity(
              anchor,
              anchorSeq,
              geometry.top,
              virtualRows,
            )
            if (violation) {
              anomaly = 'anchor_visual_jump'
              aExpOff = violation.aExpOff
              aActOff = violation.aActOff
            }
          }
        }
      } else {
        if (domDelta <= -UNEXPLAINED_UPWARD_PX) {
          // Exempt browser native maxScroll clamping when near bottom (e.g. window grew taller,
          // bottom WorkLog collapsed, or Composer shrank so maxScroll decreased to curMaxScroll).
          const prevMaxScroll = Math.max(0, prevSh - prevCh)
          const curMaxScroll = Math.max(0, geometry.sh - geometry.ch)
          const browserClampPx =
            prevSh > 0 &&
            curMaxScroll < prevMaxScroll &&
            prevTop > curMaxScroll + 1 &&
            Math.abs(geometry.top - curMaxScroll) <= 2
              ? prevTop - curMaxScroll
              : 0
          const unexplainedUpwardPx = -domDelta - browserClampPx
          if (unexplainedUpwardPx >= UNEXPLAINED_UPWARD_PX) {
            const admittedUpward = admittedDirection === 'older'
            if (!admittedUpward) {
              anomaly = 'unexplained_upward_scroll'
            } else if (
              unexplainedUpwardPx >
              budgetBeforeConsume + DISPROPORTIONATE_UPWARD_SLACK_PX
            ) {
              anomaly = 'unexplained_upward_scroll'
            }
          }
        }

        if (
          !anomaly &&
          geometry.mode === 'reading' &&
          anchor &&
          anchor.rowIndex >= 0 &&
          this.committedAnchorRowIdx >= 0
        ) {
          const rowDelta = this.committedAnchorRowIdx - anchor.rowIndex
          const inputBound = Math.min(
            VIRTUAL_INDEX_LEAP_MAX_INPUT_PX,
            rowDelta * COMPACT_ROW_LOWER_BOUND_PX,
          )
          if (
            rowDelta >= VIRTUAL_INDEX_LEAP_MIN_ROWS &&
            now - this.committedAnchorAt <= VIRTUAL_INDEX_LEAP_WINDOW_MS &&
            this.recentUpwardConsumedPx < inputBound
          ) {
            anomaly = 'virtual_index_leap'
          }
        }
      }
    }

    const slotFlags = pointerActive ? flags | SCROLL_TRACE_FLAG.POINTER_ACTIVE : flags
    let slotSeqNo: number
    if (anomaly) {
      slotSeqNo = this.recordSlot(
        now,
        'scroll',
        geometry,
        dir,
        anchor?.rowIndex,
        undefined,
        anchorSeq >= 0 ? anchorSeq : undefined,
        anchor?.offsetFromViewportTop,
        undefined,
        undefined,
        domDelta,
        slotFlags,
      )
    } else {
      slotSeqNo = this.recordCoalescedSlot(
        now,
        'scroll',
        dir,
        geometry,
        domDelta,
        slotFlags,
        anchor?.rowIndex,
        anchorSeq >= 0 ? anchorSeq : undefined,
        anchor?.offsetFromViewportTop,
      )
    }

    if (anomaly) {
      this.armPendingAnomaly({
        kind: anomaly,
        triggerSeqNo: slotSeqNo,
        triggerAt: now,
        prevTop,
        prevSh,
        aExpOff,
        aActOff: aActOff ?? anchor?.offsetFromViewportTop,
      })
    }

    if (geometry.mode === 'reading' && anchor) {
      if (isProgrammatic) {
        if (anomaly) {
          // Violation already captured; advance baseline and clear pending compensation flag.
          this.pendingProgrammaticCompensation = false
          this.updateCommittedAnchor(anchor, anchorSeq, now)
        }
        // Otherwise keep committedAnchor intact until onLayoutCommit verifies (or a subsequent
        // user scroll updates it), preventing programmatic scroll from erasing the pre-jump anchor.
      } else {
        this.updateCommittedAnchor(anchor, anchorSeq, now)
      }
    }
  }

  onLayoutCommit(input: {
    readonly isPrependCommitting: boolean
    readonly hasNewerHistory: boolean
    readonly pointerActive: boolean
    readonly anchor: LiveReadingAnchor | undefined
    readonly anchorSeq: number
    readonly virtualRows: readonly VirtualItemGeometry[]
    readonly flags: number
    readonly geometry: ScrollDiagGeometry
  }): void {
    const now = this.now()
    const {
      isPrependCommitting,
      hasNewerHistory,
      pointerActive,
      anchor,
      anchorSeq,
      virtualRows,
      flags,
      geometry,
    } = input
    const prevTop = this.prevScrollTop
    const prevSh = this.prevScrollHeight
    this.lastMode = geometry.mode

    let anomaly: TranscriptScrollAnomalyKind | undefined
    let desyncSubkind: 'offset' | 'follow_tail' | undefined
    let aExpOff: number | undefined
    let aActOff: number | undefined

    if (this.isArmed(now, geometry.mode) && !isPrependCommitting) {
      if (geometry.mode === 'reading' && anchor && !pointerActive && this.committedAnchorRowKey) {
        const noUserScrollSinceAnchor =
          Math.abs(geometry.top - this.committedAnchorScrollTop) <= 2 ||
          this.pendingProgrammaticCompensation
        if (noUserScrollSinceAnchor) {
          const violation = this.checkAnchorVisualContinuity(
            anchor,
            anchorSeq,
            geometry.top,
            virtualRows,
          )
          if (violation) {
            anomaly = 'anchor_visual_jump'
            aExpOff = violation.aExpOff
            aActOff = violation.aActOff
          }
        }
      }

      if (!anomaly) {
        if (Math.abs(geometry.vOff - geometry.top) >= VIRTUAL_DOM_DESYNC_PX) {
          anomaly = 'virtual_dom_desync'
          desyncSubkind = 'offset'
        } else if (
          geometry.mode === 'follow_tail' &&
          !hasNewerHistory &&
          geometry.sh - geometry.ch - geometry.top >= FOLLOW_TAIL_STRANDED_PX
        ) {
          anomaly = 'virtual_dom_desync'
          desyncSubkind = 'follow_tail'
        }
      }
    }

    if (anomaly || this.pendingAnomaly !== undefined) {
      const slotSeqNo = this.recordSlot(
        now,
        'layout_commit',
        geometry,
        geometry.dir,
        anchor?.rowIndex,
        undefined,
        anchorSeq >= 0 ? anchorSeq : undefined,
        anchor?.offsetFromViewportTop,
        undefined,
        undefined,
        geometry.top - prevTop,
        pointerActive ? flags | SCROLL_TRACE_FLAG.POINTER_ACTIVE : flags,
      )
      if (anomaly) {
        this.armPendingAnomaly({
          kind: anomaly,
          desyncSubkind,
          triggerSeqNo: slotSeqNo,
          triggerAt: now,
          prevTop,
          prevSh,
          aExpOff,
          aActOff,
        })
      }
    }

    this.prevScrollTop = geometry.top
    this.prevScrollHeight = geometry.sh
    this.prevClientHeight = geometry.ch

    if (geometry.mode === 'reading' && !isPrependCommitting) {
      this.pendingProgrammaticCompensation = false
      if (anchor) {
        this.updateCommittedAnchor(anchor, anchorSeq, now)
      }
    }
  }

  dumpAllSlots(): ScrollDiagDumpSnapshot {
    const now = this.now()
    const ordered = this.collectOrderedSlots()
    const refTime = ordered.at(-1)?.at ?? now
    return {
      sessionId: this.sessionId,
      mode: this.lastMode,
      armed: this.isArmed(now, this.lastMode),
      droppedAnomalies: this.droppedAnomalies,
      slots: ordered.map((slot) => this.materializeTraceEntry(slot, refTime)),
    }
  }

  triggerManualDump(): boolean {
    const now = this.now()
    const context = this.flushContextReader?.()
    if (!context) return false
    const slotSeqNo = this.recordSlot(
      now,
      'layout_commit',
      {
        mode: context.mode,
        dir: context.dir,
        top: context.top,
        vOff: context.vOff,
        sh: context.sh,
        ch: context.ch,
        r0: context.r0,
        r1: context.r1,
      },
      context.dir,
    )
    return this.flushPayload(
      {
        kind: 'manual_dump',
        triggerSeqNo: slotSeqNo,
        triggerAt: now,
        prevTop: this.prevScrollTop,
        prevSh: this.prevScrollHeight,
        aExpOff: undefined,
        aActOff: undefined,
      },
      now,
    )
  }

  dispose(): void {
    this.cancelPendingFlush()
    this.uninstallGlobalHandle()
    this.flushContextReader = undefined
  }

  private checkAnchorVisualContinuity(
    anchor: LiveReadingAnchor,
    anchorSeq: number,
    top: number,
    virtualRows: readonly VirtualItemGeometry[],
  ): VisualContinuityViolation | undefined {
    if (!this.committedAnchorRowKey) return undefined
    if (anchor.rowKey === this.committedAnchorRowKey) {
      const visualShift = anchor.offsetFromViewportTop - this.committedAnchorOffset
      if (Math.abs(visualShift) >= ANCHOR_VISUAL_JUMP_PX) {
        return {
          aExpOff: this.committedAnchorOffset,
          aActOff: anchor.offsetFromViewportTop,
        }
      }
      return undefined
    }
    const movedToOlder =
      (this.committedAnchorSeq >= 0 && anchorSeq >= 0 && anchorSeq < this.committedAnchorSeq) ||
      (this.committedAnchorRowIdx >= 0 && anchor.rowIndex < this.committedAnchorRowIdx)
    if (!movedToOlder) return undefined

    let prevVirtualRow: VirtualItemGeometry | undefined
    let nextVirtualRow: VirtualItemGeometry | undefined
    for (let i = 0; i < virtualRows.length; i += 1) {
      const vr = virtualRows[i]!
      const key = String(vr.key)
      if (key === this.committedAnchorRowKey) prevVirtualRow = vr
      if (key === anchor.rowKey) nextVirtualRow = vr
    }
    if (prevVirtualRow) {
      const actualPrevOffset = prevVirtualRow.start - top
      if (actualPrevOffset - this.committedAnchorOffset >= ANCHOR_VISUAL_JUMP_PX) {
        return {
          aExpOff: this.committedAnchorOffset,
          aActOff: actualPrevOffset,
        }
      }
      return undefined
    }
    const nextSize = nextVirtualRow?.size ?? 0
    const visibleOlderPx =
      nextSize + anchor.offsetFromViewportTop - Math.max(0, this.committedAnchorOffset)
    const rowLeap =
      this.committedAnchorRowIdx >= 0 ? this.committedAnchorRowIdx - anchor.rowIndex : 0
    if (rowLeap >= 2 || visibleOlderPx >= ANCHOR_VISUAL_JUMP_PX) {
      return {
        aExpOff: this.committedAnchorOffset,
        aActOff: anchor.offsetFromViewportTop,
      }
    }
    return undefined
  }

  private isArmed(now: number, mode: TranscriptScrollModeKind): boolean {
    return (
      this.visible &&
      this.initialTailSettled &&
      mode !== 'target_converge' &&
      now > this.explicitJumpUntil
    )
  }

  private clearCommittedAnchor(): void {
    this.committedAnchorRowKey = undefined
    this.committedAnchorRowIdx = -1
    this.committedAnchorSeq = -1
    this.committedAnchorOffset = 0
    this.committedAnchorScrollTop = 0
    this.committedAnchorAt = -1_000_000
  }

  private updateCommittedAnchor(anchor: LiveReadingAnchor, seq: number, now: number): void {
    this.committedAnchorRowKey = anchor.rowKey
    this.committedAnchorRowIdx = anchor.rowIndex
    this.committedAnchorSeq = seq
    this.committedAnchorOffset = anchor.offsetFromViewportTop
    this.committedAnchorScrollTop = anchor.capturedAtScrollTop
    this.committedAnchorAt = now
  }

  private recordCoalescedSlot(
    now: number,
    op: 'wheel' | 'scroll',
    dir: TranscriptScrollDirection | undefined,
    geometry: ScrollDiagGeometry,
    deltaPx: number,
    flags?: number,
    idx?: number,
    aSeq?: number,
    aOff?: number,
  ): number {
    if (this.totalWritten > 0) {
      const prevSlotIdx = (this.writeIndex - 1 + RING_CAPACITY) % RING_CAPACITY
      const prevSlot = this.slots[prevSlotIdx]!
      const canCoalesce =
        prevSlot.op === op &&
        prevSlot.m === geometry.mode &&
        prevSlot.d === dir &&
        now - prevSlot.at <= COALESCE_WINDOW_MS &&
        prevSlot.seqNo !== this.pendingAnomaly?.triggerSeqNo &&
        (flags === undefined ? !prevSlot.hasFl : prevSlot.hasFl && prevSlot.fl === flags)
      if (canCoalesce) {
        prevSlot.at = now
        prevSlot.top = geometry.top
        prevSlot.vOff = geometry.vOff
        prevSlot.sh = geometry.sh
        prevSlot.ch = geometry.ch
        prevSlot.r0 = geometry.r0
        prevSlot.r1 = geometry.r1
        prevSlot.dSz = prevSlot.hasDSz ? prevSlot.dSz + deltaPx : deltaPx
        prevSlot.hasDSz = true
        if (idx !== undefined) {
          prevSlot.idx = idx
          prevSlot.hasIdx = true
        }
        if (aSeq !== undefined) {
          prevSlot.aSeq = aSeq
          prevSlot.hasASeq = true
        }
        if (aOff !== undefined) {
          prevSlot.aOff = aOff
          prevSlot.hasAOff = true
        }
        return prevSlot.seqNo
      }
    }
    return this.recordSlot(
      now,
      op,
      geometry,
      dir,
      idx,
      undefined,
      aSeq,
      aOff,
      undefined,
      undefined,
      deltaPx,
      flags,
    )
  }

  private recordSlot(
    now: number,
    op: TranscriptScrollTraceOp,
    geometry: ScrollDiagGeometry,
    dir: TranscriptScrollDirection | undefined,
    idx?: number,
    seq?: number,
    aSeq?: number,
    aOff?: number,
    oSz?: number,
    nSz?: number,
    dSz?: number,
    fl?: number,
  ): number {
    const slot = this.slots[this.writeIndex]!
    this.seqCounter += 1
    slot.seqNo = this.seqCounter
    slot.at = now
    slot.op = op
    slot.m = geometry.mode
    slot.d = dir
    slot.top = geometry.top
    slot.vOff = geometry.vOff
    slot.sh = geometry.sh
    slot.ch = geometry.ch
    slot.r0 = geometry.r0
    slot.r1 = geometry.r1

    if (idx !== undefined) {
      slot.idx = idx
      slot.hasIdx = true
    } else {
      slot.hasIdx = false
    }
    if (seq !== undefined && seq >= 0) {
      slot.seq = seq
      slot.hasSeq = true
    } else {
      slot.hasSeq = false
    }
    if (aSeq !== undefined && aSeq >= 0) {
      slot.aSeq = aSeq
      slot.hasASeq = true
    } else {
      slot.hasASeq = false
    }
    if (aOff !== undefined) {
      slot.aOff = aOff
      slot.hasAOff = true
    } else {
      slot.hasAOff = false
    }
    if (oSz !== undefined) {
      slot.oSz = oSz
      slot.hasOSz = true
    } else {
      slot.hasOSz = false
    }
    if (nSz !== undefined) {
      slot.nSz = nSz
      slot.hasNSz = true
    } else {
      slot.hasNSz = false
    }
    if (dSz !== undefined) {
      slot.dSz = dSz
      slot.hasDSz = true
    } else {
      slot.hasDSz = false
    }
    if (fl !== undefined && fl !== 0) {
      slot.fl = fl
      slot.hasFl = true
    } else {
      slot.hasFl = false
    }

    this.writeIndex = (this.writeIndex + 1) % RING_CAPACITY
    if (this.totalWritten < RING_CAPACITY) this.totalWritten += 1
    return slot.seqNo
  }

  private armPendingAnomaly(anomaly: PendingAnomaly): void {
    if (this.pendingAnomaly !== undefined) {
      this.droppedAnomalies = Math.min(COUNT_MAX, this.droppedAnomalies + 1)
      return
    }
    this.pendingAnomaly = anomaly
    this.cancelFlushTimer = this.scheduleTimer(() => {
      this.cancelFlushTimer = undefined
      const pending = this.pendingAnomaly
      this.pendingAnomaly = undefined
      if (!pending) return
      this.flushPayload(pending, this.now())
    }, TRAILING_FLUSH_MS)
  }

  private cancelPendingFlush(): void {
    if (this.cancelFlushTimer !== undefined) {
      this.cancelFlushTimer()
      this.cancelFlushTimer = undefined
    }
    this.pendingAnomaly = undefined
  }

  private flushPayload(pending: PendingAnomaly, now: number): boolean {
    const ctx = this.flushContextReader?.()
    // Re-verify persistence for transient virtual_dom_desync signals after the 120ms settle window
    // so benign 1-frame follow_tail growth healed by ResizeObserver never emits a false positive.
    if (pending.kind === 'virtual_dom_desync' && ctx) {
      if (
        pending.desyncSubkind === 'offset' &&
        Math.abs(ctx.vOff - ctx.top) < VIRTUAL_DOM_DESYNC_PX
      ) {
        return false
      }
      if (
        pending.desyncSubkind === 'follow_tail' &&
        (ctx.mode !== 'follow_tail' ||
          ctx.hasNewer === true ||
          ctx.sh - ctx.ch - ctx.top < FOLLOW_TAIL_STRANDED_PX)
      ) {
        return false
      }
    }

    if (this.lastEmitAt >= 0 && now - this.lastEmitAt < RATE_MIN_INTERVAL_MS) {
      this.droppedAnomalies = Math.min(COUNT_MAX, this.droppedAnomalies + 1)
      return false
    }
    if (this.windowStartAt < 0 || now - this.windowStartAt >= RATE_WINDOW_MS) {
      this.windowStartAt = now
      this.emittedInWindow = 0
    }
    if (this.emittedInWindow >= RATE_MAX_PER_WINDOW) {
      this.droppedAnomalies = Math.min(COUNT_MAX, this.droppedAnomalies + 1)
      return false
    }

    const trace = this.buildTraceWindow(pending.triggerSeqNo, pending.triggerAt)
    if (trace.length === 0) return false
    const latest = trace.at(-1)!
    const validSessionId =
      this.sessionId && UUID_RE.test(this.sessionId) ? this.sessionId : undefined

    const payload: TranscriptScrollDiagnosticInput = {
      ...(validSessionId ? { sessionId: validSessionId } : {}),
      kind: pending.kind,
      mode: ctx?.mode ?? latest.m,
      ...(ctx?.dir ? { dir: ctx.dir } : latest.d ? { dir: latest.d } : {}),
      top: clampInt(ctx?.top ?? latest.top, PX_MIN, PX_MAX),
      prevTop: clampInt(pending.prevTop, PX_MIN, PX_MAX),
      vOff: clampInt(ctx?.vOff ?? latest.vOff, PX_MIN, PX_MAX),
      sh: clampInt(ctx?.sh ?? latest.sh, PX_MIN, PX_MAX),
      prevSh: clampInt(pending.prevSh, PX_MIN, PX_MAX),
      ch: clampInt(ctx?.ch ?? latest.ch, 0, VIEWPORT_MAX),
      listOff: clampInt(ctx?.listOff ?? 0, 0, VIEWPORT_MAX),
      msgs: clampInt(ctx?.msgs ?? 0, 0, COUNT_MAX),
      rows: clampInt(ctx?.rows ?? 0, 0, COUNT_MAX),
      oldSeq: clampInt(ctx?.oldSeq ?? -1, -1, INDEX_MAX),
      newSeq: clampInt(ctx?.newSeq ?? -1, -1, INDEX_MAX),
      r0: clampInt(ctx?.r0 ?? latest.r0, -1, INDEX_MAX),
      r1: clampInt(ctx?.r1 ?? latest.r1, -1, INDEX_MAX),
      aIdx: clampInt(ctx?.aIdx ?? this.committedAnchorRowIdx, -1, INDEX_MAX),
      aSeq: clampInt(ctx?.aSeq ?? this.committedAnchorSeq, -1, INDEX_MAX),
      ...(pending.aExpOff !== undefined
        ? { aExpOff: clampInt(pending.aExpOff, PX_MIN, PX_MAX) }
        : {}),
      ...(pending.aActOff !== undefined
        ? { aActOff: clampInt(pending.aActOff, PX_MIN, PX_MAX) }
        : {}),
      unmeasAbove: clampInt(ctx?.unmeasAbove ?? 0, 0, COUNT_MAX),
      dropped: clampInt(this.droppedAnomalies, 0, COUNT_MAX),
      trace,
    }

    this.lastEmitAt = now
    this.emittedInWindow += 1
    this.droppedAnomalies = 0
    this.emit(payload)
    return true
  }

  private collectOrderedSlots(): ScrollTraceSlot[] {
    const count = this.totalWritten
    if (count === 0) return []
    const start = (this.writeIndex - count + RING_CAPACITY) % RING_CAPACITY
    const ordered: ScrollTraceSlot[] = []
    for (let i = 0; i < count; i += 1) {
      ordered.push(this.slots[(start + i) % RING_CAPACITY]!)
    }
    return ordered
  }

  private buildTraceWindow(triggerSeqNo: number, triggerAt: number): TranscriptScrollTraceEntry[] {
    const ordered = this.collectOrderedSlots()
    if (ordered.length === 0) return []
    let triggerIdx = -1
    for (let i = ordered.length - 1; i >= 0; i -= 1) {
      if (ordered[i]!.seqNo === triggerSeqNo) {
        triggerIdx = i
        break
      }
    }
    let selected: ScrollTraceSlot[]
    if (triggerIdx < 0) {
      selected = ordered.slice(-IPC_TRACE_MAX)
    } else {
      const availablePost = ordered.length - 1 - triggerIdx
      const postCount = Math.min(IPC_TRACE_POST_BUDGET, availablePost)
      const preAndTriggerBudget = IPC_TRACE_MAX - postCount
      const startIdx = Math.max(0, triggerIdx - preAndTriggerBudget + 1)
      const endIdx = Math.min(ordered.length, triggerIdx + 1 + postCount)
      selected = ordered.slice(startIdx, endIdx)
    }
    return selected.map((slot) => this.materializeTraceEntry(slot, triggerAt))
  }

  private materializeTraceEntry(
    slot: ScrollTraceSlot,
    refTime: number,
  ): TranscriptScrollTraceEntry {
    return {
      dt: clampInt(slot.at - refTime, DT_MIN, DT_MAX),
      op: slot.op,
      m: slot.m,
      ...(slot.d ? { d: slot.d } : {}),
      top: clampInt(slot.top, PX_MIN, PX_MAX),
      vOff: clampInt(slot.vOff, PX_MIN, PX_MAX),
      sh: clampInt(slot.sh, PX_MIN, PX_MAX),
      ch: clampInt(slot.ch, 0, VIEWPORT_MAX),
      r0: clampInt(slot.r0, -1, INDEX_MAX),
      r1: clampInt(slot.r1, -1, INDEX_MAX),
      ...(slot.hasIdx ? { idx: clampInt(slot.idx, -1, INDEX_MAX) } : {}),
      ...(slot.hasSeq ? { seq: clampInt(slot.seq, -1, INDEX_MAX) } : {}),
      ...(slot.hasASeq ? { aSeq: clampInt(slot.aSeq, -1, INDEX_MAX) } : {}),
      ...(slot.hasAOff ? { aOff: clampInt(slot.aOff, PX_MIN, PX_MAX) } : {}),
      ...(slot.hasOSz ? { oSz: clampInt(slot.oSz, 0, VIEWPORT_MAX) } : {}),
      ...(slot.hasNSz ? { nSz: clampInt(slot.nSz, 0, VIEWPORT_MAX) } : {}),
      ...(slot.hasDSz ? { dSz: clampInt(slot.dSz, PX_MIN, PX_MAX) } : {}),
      ...(slot.hasFl ? { fl: clampInt(slot.fl, 0, FLAGS_MAX) } : {}),
    }
  }

  private installGlobalHandle(): void {
    if (typeof window === 'undefined') return
    if (!this.globalHandle) {
      this.globalHandle = {
        dump: () => this.dumpAllSlots(),
        flushNow: () => this.triggerManualDump(),
      }
    }
    Reflect.set(window, GLOBAL_DIAG_KEY, this.globalHandle)
  }

  private uninstallGlobalHandle(): void {
    if (typeof window === 'undefined' || !this.globalHandle) return
    if (Reflect.get(window, GLOBAL_DIAG_KEY) === this.globalHandle) {
      Reflect.deleteProperty(window, GLOBAL_DIAG_KEY)
    }
  }
}
