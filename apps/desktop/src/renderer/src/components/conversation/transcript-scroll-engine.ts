import type { AgentRun, ConversationDisplayOrder, MessageCommentAnchor } from '@pact/contracts'

import type { ConversationWindow } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'

import { hasRecordingWarning, hasVisibleChanges } from './conversation-view-helpers'
import { planSelectionSource } from './message-selection'

export const TRANSCRIPT_HEIGHT_CACHE_CAPACITY = 512
export const TRANSCRIPT_WIDTH_BUCKET_PX = 8
export const TRANSCRIPT_PREFETCH_MIN_PX = 720
export const TRANSCRIPT_BOTTOM_STICK_EPSILON_PX = 24
export const TRANSCRIPT_SCROLL_AWAY_MIN_PX = 320
export const TRANSCRIPT_EDGE_SPINNER_THRESHOLD_PX = 48
export const TRANSCRIPT_EDGE_SPINNER_DELAY_MS = 180

export function transcriptWidthBucket(containerWidth: number): number {
  const safeWidth = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 900
  return Math.max(1, Math.round(safeWidth / TRANSCRIPT_WIDTH_BUCKET_PX))
}

/**
 * Bounded O(1) LRU cache retaining measured transcript row heights across 100-message
 * sliding-window evictions & re-entries, invalidated cleanly when container width changes.
 */
export class TranscriptHeightCache {
  private readonly entries = new Map<string, number>()
  private widthBucket = transcriptWidthBucket(900)
  private readonly maxEntries: number

  constructor(maxEntries = TRANSCRIPT_HEIGHT_CACHE_CAPACITY) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  get currentWidthBucket(): number {
    return this.widthBucket
  }

  get size(): number {
    return this.entries.size
  }

  syncWidth(containerWidth: number): boolean {
    const nextBucket = transcriptWidthBucket(containerWidth)
    if (nextBucket === this.widthBucket) return false
    this.widthBucket = nextBucket
    this.entries.clear()
    return true
  }

  get(rowKey: string): number | undefined {
    const value = this.entries.get(rowKey)
    if (value === undefined) return undefined
    // Refresh recency for LRU eviction.
    this.entries.delete(rowKey)
    this.entries.set(rowKey, value)
    return value
  }

  set(rowKey: string, height: number): void {
    if (!Number.isFinite(height) || height <= 0) return
    const rounded = Math.round(height)
    if (this.entries.has(rowKey)) {
      this.entries.delete(rowKey)
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(rowKey, rounded)
  }

  clear(): void {
    this.entries.clear()
  }
}

/**
 * O(1) content-aware height estimator minimizing virtualizer estimate-to-measured error
 * before rows mount in the DOM.
 */
export function estimateTranscriptRowHeight(
  row: ConversationTranscriptRow | undefined,
  messageMeta: ConversationWindow['messageMeta'] | undefined,
  runsById: ReadonlyMap<string, AgentRun>,
  containerWidth: number,
): number {
  if (!row) return 120
  if (row.fanout) {
    const count = row.fanout.entries.length
    return Math.min(480, 68 + Math.min(count, 6) * 44)
  }
  if (row.preStartDelegation) return 64
  if (row.postSteerTailRun) return 68
  if (!row.message && row.run) {
    if (row.key.startsWith('changes:')) return 72
    if (row.run.collaboration) return 148
    return 84
  }
  const message = row.message
  if (!message) return 120
  if (message.role === 'system') return 56

  const meta = messageMeta?.[message.id]
  const usableWidth = Math.max(320, Math.min(760, (containerWidth || 900) - 96))
  const charsPerLine = Math.max(36, Math.floor(usableWidth / 8.2))
  const text = meta?.oversized ? meta.oversized.preview : message.content
  const lineBreaks = text ? text.split('\n').length - 1 : 0
  const wrappedLines = Math.max(
    1,
    Math.ceil((text?.length ?? 0) / charsPerLine) + Math.floor(lineBreaks * 0.65),
  )
  const fenceMatches = text ? (text.match(/```/g)?.length ?? 0) : 0
  const codeBlockBonus = Math.floor(fenceMatches / 2) * 32
  const imageBonus = (message.images?.length ?? 0) * 140
  const terminalBonus = (message.terminalAttachments?.length ?? 0) * 52

  if (message.role === 'user') {
    return Math.max(64, Math.min(680, 44 + wrappedLines * 22 + imageBonus + terminalBonus))
  }

  const run = message.runId ? runsById.get(message.runId) : undefined
  const headerAndFooter = 58
  const workLogBonus = meta?.workLogSummary ? 36 : 0
  const changesBonus = run && (hasVisibleChanges(run) || hasRecordingWarning(run)) ? 56 : 0
  const commentBonus = meta?.hasComments ? 44 : 0
  return Math.max(
    84,
    Math.min(
      1400,
      headerAndFooter +
        wrappedLines * 23 +
        codeBlockBonus +
        imageBonus +
        workLogBonus +
        changesBonus +
        commentBonus,
    ),
  )
}

/**
 * Distinguishes programmatic `scrollTop` writes (stick-to-bottom pins, anchor compensation,
 * TanStack item-size adjustments, jump-to-turn) from genuine user scroll events without relying
 * on fragile global direction timers.
 */
export class ProgrammaticScrollFence {
  private pendingTarget: number | undefined
  private smoothPrevTop: number | undefined
  private isSmooth = false
  private expiresAt = 0
  private readonly windowMs: number
  private readonly smoothWindowMs: number
  private readonly tolerancePx: number
  private readonly now: () => number

  constructor(options?: {
    readonly windowMs?: number | undefined
    readonly smoothWindowMs?: number | undefined
    readonly tolerancePx?: number | undefined
    readonly now?: (() => number) | undefined
  }) {
    this.windowMs = options?.windowMs ?? 120
    this.smoothWindowMs = options?.smoothWindowMs ?? 650
    this.tolerancePx = options?.tolerancePx ?? 4
    this.now =
      options?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  }

  mark(targetScrollTop: number): void {
    this.pendingTarget = Math.max(0, targetScrollTop)
    this.smoothPrevTop = undefined
    this.isSmooth = false
    this.expiresAt = this.now() + this.windowMs
  }

  markSmooth(startScrollTop: number, targetScrollTop: number): void {
    this.pendingTarget = Math.max(0, targetScrollTop)
    this.smoothPrevTop = Math.max(0, startScrollTop)
    this.isSmooth = true
    this.expiresAt = this.now() + this.smoothWindowMs
  }

  clear(): void {
    this.pendingTarget = undefined
    this.smoothPrevTop = undefined
    this.isSmooth = false
    this.expiresAt = 0
  }

  /**
   * Returns `true` when `observedScrollTop` matches an active programmatic write
   * (exact target within tolerance for instant writes, or monotonic frames converging
   * toward `pendingTarget` for smooth scrolls).
   */
  consumeIfProgrammatic(observedScrollTop: number): boolean {
    if (this.pendingTarget === undefined) return false
    if (this.now() > this.expiresAt) {
      this.clear()
      return false
    }
    if (Math.abs(observedScrollTop - this.pendingTarget) <= this.tolerancePx) {
      this.clear()
      return true
    }
    if (this.isSmooth && this.smoothPrevTop !== undefined) {
      const movingDown = this.pendingTarget >= this.smoothPrevTop
      const monotonic = movingDown
        ? observedScrollTop >= this.smoothPrevTop - this.tolerancePx &&
          observedScrollTop <= this.pendingTarget + this.tolerancePx
        : observedScrollTop <= this.smoothPrevTop + this.tolerancePx &&
          observedScrollTop >= this.pendingTarget - this.tolerancePx
      if (monotonic) {
        this.smoothPrevTop = observedScrollTop
        return true
      }
      // User reversed direction mid-smooth-scroll -> cancel programmatic fence immediately.
      this.clear()
    }
    return false
  }

  isActive(): boolean {
    if (this.pendingTarget === undefined) return false
    if (this.now() > this.expiresAt) {
      this.clear()
      return false
    }
    return true
  }
}

export type TranscriptScrollDirection = 'older' | 'newer'

/**
 * Tracks active user-initiated scroll gestures with directional matching and bounded TTLs
 * so wheel momentum, keyboard scrolling, OverlayScrollbars thumb drag & track click
 * (`ClickScrollPlugin` 200ms animation + Shift+click), touch/pen panning (`pointercancel`),
 * and middle-click autoscroll are always admitted while stale directional state, browser
 * focus/scroll-into-view (`Load more`), and layout shrinks never clobber reading state.
 */
export class UserScrollGestureTracker {
  private directionalDir: TranscriptScrollDirection | undefined
  private directionalExpiresAt = 0
  private anyDirHeld = false
  private anyDirExpiresAt = 0
  private middleClickActive = false
  private lastAcceptedDir: TranscriptScrollDirection | undefined
  private lastAcceptedExpiresAt = 0
  private readonly now: () => number

  constructor(now?: () => number) {
    this.now = now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  }

  recordWheel(direction: TranscriptScrollDirection): void {
    const t = this.now()
    this.middleClickActive = false
    this.anyDirHeld = false
    this.anyDirExpiresAt = 0
    this.directionalDir = direction
    this.directionalExpiresAt = t + 350
    this.lastAcceptedDir = direction
    this.lastAcceptedExpiresAt = t + 350
  }

  recordKey(direction: TranscriptScrollDirection): void {
    const t = this.now()
    this.middleClickActive = false
    this.anyDirHeld = false
    this.anyDirExpiresAt = 0
    this.directionalDir = direction
    this.directionalExpiresAt = t + 350
    this.lastAcceptedDir = direction
    this.lastAcceptedExpiresAt = t + 350
  }

  beginScrollbar(): void {
    const t = this.now()
    this.middleClickActive = false
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.anyDirHeld = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 450)
  }

  beginTouchOrPen(): void {
    const t = this.now()
    this.middleClickActive = false
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.anyDirHeld = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 600)
  }

  beginMiddleClickAutoscroll(): void {
    const t = this.now()
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.anyDirHeld = false
    this.middleClickActive = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 1_500)
  }

  onPointerRelease(kind: 'up' | 'cancel' | 'blur'): void {
    const t = this.now()
    if (kind === 'blur') {
      this.anyDirHeld = false
      this.middleClickActive = false
      return
    }
    if (this.anyDirHeld) {
      this.anyDirHeld = false
      // Preserve post-release grace window for OverlayScrollbars ClickScrollPlugin (200ms),
      // Shift+click async scroll, fast thumb-drag flicks, and Chromium touch pointercancel fling.
      const graceMs = kind === 'cancel' ? 800 : 400
      this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + graceMs)
    }
  }

  admitScroll(direction: TranscriptScrollDirection): boolean {
    const t = this.now()
    if (this.middleClickActive && t > this.anyDirExpiresAt) {
      this.middleClickActive = false
    }
    if (this.anyDirHeld || this.middleClickActive || t <= this.anyDirExpiresAt) {
      if (this.middleClickActive) {
        this.anyDirExpiresAt = t + 1_500
      } else if (!this.anyDirHeld) {
        // Once post-release scroll frames arrive, tighten to a short coast TTL.
        this.anyDirExpiresAt = t + 280
      }
      this.lastAcceptedDir = direction
      this.lastAcceptedExpiresAt = t + 280
      return true
    }
    if (this.directionalDir === direction && t <= this.directionalExpiresAt) {
      this.directionalExpiresAt = t + 260
      this.lastAcceptedDir = direction
      this.lastAcceptedExpiresAt = t + 260
      return true
    }
    return false
  }

  activeDirection(): TranscriptScrollDirection | undefined {
    const t = this.now()
    if (this.lastAcceptedDir && t <= this.lastAcceptedExpiresAt) {
      return this.lastAcceptedDir
    }
    return undefined
  }

  onReachedBottom(): void {
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.lastAcceptedDir = undefined
    this.lastAcceptedExpiresAt = 0
    if (!this.anyDirHeld && !this.middleClickActive) {
      this.anyDirExpiresAt = 0
    }
  }

  clear(): void {
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.anyDirHeld = false
    this.anyDirExpiresAt = 0
    this.middleClickActive = false
    this.lastAcceptedDir = undefined
    this.lastAcceptedExpiresAt = 0
  }
}

export function isEditableScrollKeyTarget(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.closest('[contenteditable="true"], [role="textbox"]')) return true
  if (key === ' ') {
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true
    if (target.closest('button, a, summary, [role="button"]')) return true
  }
  return false
}

export function computeTranscriptPrefetchThreshold(
  clientHeight: number,
  scrollHeight: number,
  minOlderThresholdPx: number,
): number {
  const ch = clientHeight || 600
  return Math.max(
    minOlderThresholdPx,
    Math.min(
      Math.max(TRANSCRIPT_PREFETCH_MIN_PX, ch * 1.5),
      scrollHeight * 0.45 || TRANSCRIPT_PREFETCH_MIN_PX,
    ),
  )
}

export function classifyTranscriptScrollKey(
  key: string,
  shiftKey: boolean,
): TranscriptScrollDirection | undefined {
  if (key === 'Home' || key === 'PageUp' || key === 'ArrowUp' || (key === ' ' && shiftKey)) {
    return 'older'
  }
  if (key === 'End' || key === 'PageDown' || key === 'ArrowDown' || (key === ' ' && !shiftKey)) {
    return 'newer'
  }
  return undefined
}

export function resolveTranscriptAnchorElement(
  messageRefs: ReadonlyMap<string, HTMLElement>,
  list: HTMLElement | null,
  messageId: string | undefined,
  rowKey: string | undefined,
): HTMLElement | undefined {
  const byMessage = messageId ? messageRefs.get(messageId) : undefined
  if (byMessage) return byMessage
  if (!rowKey || !list) return undefined
  return list.querySelector<HTMLElement>(`[data-pact-row-key="${CSS.escape(rowKey)}"]`) ?? undefined
}

export interface LiveReadingAnchor {
  readonly rowKey: string
  readonly messageId?: string | undefined
  readonly rowIndex: number
  readonly offsetFromViewportTop: number
  readonly clientTop: number
}

export interface PendingSlideCompensation {
  readonly rowKey: string
  readonly messageId?: string | undefined
  readonly expectedClientTop: number
  readonly expectedOffsetFromViewportTop: number
  readonly passes?: number | undefined
}

export function cursorSignature(
  sessionId: string | undefined,
  incarnation: string | undefined,
  order: ConversationDisplayOrder | undefined,
): string | undefined {
  if (!sessionId || !incarnation || !order) return undefined
  return `${sessionId}:${incarnation}:${order.sequence}:${order.rank}:${order.id}`
}

export interface VirtualItemGeometry {
  readonly index: number
  readonly key: string | number | bigint
  readonly start: number
  readonly size: number
}

export function areVirtualItemsLayoutSynced(
  rendered: readonly VirtualItemGeometry[],
  current: readonly VirtualItemGeometry[],
): boolean {
  return (
    current.length === rendered.length &&
    current.every((item, idx) => {
      const prev = rendered[idx]!
      return (
        item.index === prev.index &&
        String(item.key) === String(prev.key) &&
        item.start === prev.start &&
        item.size === prev.size
      )
    })
  )
}

export function computePendingVirtualRowStartDelta(
  targetElement: HTMLElement,
  rendered: readonly VirtualItemGeometry[],
  measurementsCache: readonly VirtualItemGeometry[],
): number {
  const rowLi = targetElement.closest<HTMLElement>('[data-pact-row-key]')
  const rowKey = rowLi?.dataset.pactRowKey
  if (!rowKey) return 0
  const renderedItem = rendered.find((item) => String(item.key) === rowKey)
  if (!renderedItem) return 0
  const rowIndex = Number(rowLi.dataset.index)
  const indexed =
    Number.isFinite(rowIndex) && String(measurementsCache[rowIndex]?.key) === rowKey
      ? measurementsCache[rowIndex]
      : measurementsCache.find((item) => String(item.key) === rowKey)
  return indexed ? indexed.start - renderedItem.start : 0
}

export function resolveTranscriptRowTimelineTarget(
  rows: readonly ConversationTranscriptRow[],
  anchorIndex: number,
):
  | { readonly userMessageId: string | undefined; readonly sequence: number | undefined }
  | undefined {
  const row = rows[anchorIndex]
  if (!row) return undefined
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
              row.fanout.entries.find((entry) => entry.delegation)?.delegation?.rootUserMessageId)
            : row.preStartDelegation?.rootUserMessageId
  let sequence = row.message?.sequence
  if (sequence === undefined) {
    for (let i = anchorIndex - 1; i >= 0; i -= 1) {
      if (rows[i]?.message?.sequence !== undefined) {
        sequence = rows[i]!.message!.sequence
        break
      }
    }
  }
  if (sequence === undefined) {
    for (let i = anchorIndex + 1; i < rows.length; i += 1) {
      if (rows[i]?.message?.sequence !== undefined) {
        sequence = rows[i]!.message!.sequence
        break
      }
    }
  }
  return { userMessageId, sequence }
}

export interface VisibleReadingSource {
  readonly messageId: string
  readonly element: HTMLElement
  readonly plan?: MessageCommentAnchor['plan']
}

export function findVisibleReadingSource(
  transcript: HTMLElement | null,
  messages: ReadonlyArray<{ readonly id: string }> | undefined,
  messageRefs: ReadonlyMap<string, HTMLElement>,
): VisibleReadingSource | undefined {
  if (!transcript) return undefined
  const viewport = transcript.getBoundingClientRect()
  const visibleElement = (element: HTMLElement): boolean => {
    const rect = element.getBoundingClientRect()
    return rect.bottom > viewport.top && rect.top < viewport.bottom
  }
  let first: VisibleReadingSource | undefined
  const consider = (candidate: VisibleReadingSource): void => {
    if (!visibleElement(candidate.element)) return
    if (
      !first ||
      first.element.compareDocumentPosition(candidate.element) & Node.DOCUMENT_POSITION_PRECEDING
    ) {
      first = candidate
    }
  }
  for (const message of messages ?? []) {
    const element = messageRefs.get(message.id)
    if (element && element.dataset.pactOptimisticMessage !== 'true') {
      consider({ messageId: message.id, element })
    }
  }
  for (const document of transcript.querySelectorAll<HTMLElement>('[data-pact-plan-run-id]')) {
    const plan = planSelectionSource(document)
    const messageId = document.dataset.pactPlanMessageId
    const element = document.closest<HTMLElement>('.pact-review-card')
    if (plan && messageId && element) consider({ messageId, element, plan })
  }
  return first
}
