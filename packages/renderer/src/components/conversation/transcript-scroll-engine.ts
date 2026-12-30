import {
  observeElementOffset as defaultObserveElementOffset,
  type Virtualizer,
} from '@tanstack/react-virtual'

import {
  projectAssistantDisplayText,
  type AgentRun,
  type ConversationDisplayOrder,
  type MessageCommentAnchor,
} from '@pact/contracts'

import type { ConversationWindow } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'
import type { ConversationMessageNavigation } from './useConversationPlanPreview'

import { hasVisibleChanges, isDelegatedSpecialistMessage } from './conversation-view-helpers'
import { activitySegmentKey } from './conversation-window'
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
  private widthInitialized = false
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
    if (!this.widthInitialized) {
      this.widthInitialized = true
      this.widthBucket = nextBucket
      return this.entries.size > 0 && nextBucket !== transcriptWidthBucket(900)
        ? (this.entries.clear(), true)
        : false
    }
    if (nextBucket === this.widthBucket) return false
    this.widthBucket = nextBucket
    this.entries.clear()
    return true
  }

  /** Pure read safe during React render: does not mutate LRU insertion order. */
  peek(rowKey: string): number | undefined {
    return this.entries.get(rowKey)
  }

  has(rowKey: string): boolean {
    return this.entries.has(rowKey)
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
    if (this.entries.has(rowKey)) {
      this.entries.delete(rowKey)
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(rowKey, height)
  }

  clear(): void {
    this.entries.clear()
  }
}

function parseFenceOpening(
  line: string,
): { readonly char: '`' | '~'; readonly length: number } | undefined {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') indent += 1
  if (indent > 3 || indent >= line.length) return undefined
  const char = line[indent]
  if (char !== '`' && char !== '~') return undefined
  let end = indent
  while (end < line.length && line[end] === char) end += 1
  const length = end - indent
  if (length < 3) return undefined
  // CommonMark: backtick fence info strings cannot contain backticks (prevents inline ```code``` prose).
  if (char === '`' && line.indexOf('`', end) !== -1) return undefined
  return { char, length }
}

function isFenceClosing(line: string, char: '`' | '~', minLength: number): boolean {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') indent += 1
  if (indent > 3 || indent >= line.length || line[indent] !== char) return false
  let end = indent
  while (end < line.length && line[end] === char) end += 1
  if (end - indent < minLength) return false
  for (let i = end; i < line.length; i += 1) {
    if (line[i] !== ' ' && line[i] !== '\t' && line[i] !== '\r') return false
  }
  return true
}

function measureMarkdownProseAndCode(
  text: string,
  charsPerLine: number,
): { readonly proseWrappedLines: number; readonly codeHeightPx: number } {
  if (!text) return { proseWrappedLines: 1, codeHeightPx: 0 }
  let fenceChar: '`' | '~' | undefined
  let fenceLength = 0
  let proseChars = 0
  let proseLines = 0
  let codeBlocks = 0
  let codeLines = 0
  const lines = text.split('\n')
  for (const line of lines) {
    if (fenceChar) {
      if (isFenceClosing(line, fenceChar, fenceLength)) {
        fenceChar = undefined
        fenceLength = 0
      } else {
        codeLines += 1
      }
      continue
    }
    const opening = parseFenceOpening(line)
    if (opening) {
      fenceChar = opening.char
      fenceLength = opening.length
      codeBlocks += 1
      continue
    }
    proseChars += line.length
    proseLines += 1
  }
  const proseLineBreaks = Math.max(0, proseLines - 1)
  const rawProseWrapped =
    proseChars === 0 && proseLines === 0
      ? 0
      : Math.max(
          proseLines > 0 ? 1 : 0,
          Math.ceil(proseChars / charsPerLine) + Math.floor(proseLineBreaks * 0.65),
        )
  return {
    proseWrappedLines: codeBlocks === 0 && rawProseWrapped === 0 ? 1 : rawProseWrapped,
    codeHeightPx: codeBlocks * 32 + codeLines * 21,
  }
}

/**
 * O(n) content-aware height estimator aligning compact row modes (`DelegatedExpertRow`,
 * `WorkflowHandoffRow`, collapsed `LargeMessagePreview`) and non-wrapping `<pre>` code blocks
 * with `EditorialMessageItem` to minimize estimate-to-measured error before DOM mount.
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
  const run = message.runId ? runsById.get(message.runId) : undefined
  if (isDelegatedSpecialistMessage(message, run)) return 60
  if (
    message.role === 'user' &&
    message.workflowHandoff &&
    !meta?.oversized &&
    !meta?.hasComments &&
    !message.images?.length &&
    !message.terminalAttachments?.length &&
    !message.conversationAttachments?.length &&
    message.originCrossSession?.kind !== 'side_chat'
  ) {
    return 44
  }

  const imageBonus = (message.images?.length ?? 0) * 140
  const terminalBonus = (message.terminalAttachments?.length ?? 0) * 52
  const conversationBonus = (message.conversationAttachments?.length ?? 0) * 52
  const workLogBonus = meta?.workLogSummary ? 36 : 0
  const changesBonus = run && hasVisibleChanges(run) ? 56 : 0
  const commentBonus = meta?.hasComments ? 44 : 0

  if (meta?.oversized) {
    if (message.role === 'user') {
      return Math.min(680, 224 + imageBonus + terminalBonus + conversationBonus)
    }
    return Math.min(1400, 248 + imageBonus + workLogBonus + changesBonus + commentBonus)
  }

  const usableWidth = Math.max(320, Math.min(760, (containerWidth || 900) - 96))
  const charsPerLine = Math.max(36, Math.floor(usableWidth / 8.2))
  const text =
    message.role === 'assistant'
      ? projectAssistantDisplayText(message.content, {
          phase:
            message.state === 'streaming'
              ? 'streaming'
              : message.state === 'incomplete'
                ? 'incomplete'
                : 'complete',
        })
      : message.content
  const { proseWrappedLines, codeHeightPx } = measureMarkdownProseAndCode(text, charsPerLine)

  if (message.role === 'user') {
    return Math.max(
      64,
      Math.min(
        680,
        44 + proseWrappedLines * 22 + codeHeightPx + imageBonus + terminalBonus + conversationBonus,
      ),
    )
  }

  const headerAndFooter = 58
  return Math.max(
    84,
    Math.min(
      1400,
      headerAndFooter +
        proseWrappedLines * 23 +
        codeHeightPx +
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
    this.lastAcceptedDir = undefined
    this.lastAcceptedExpiresAt = 0
    this.anyDirHeld = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 450)
  }

  beginTouchOrPen(): void {
    const t = this.now()
    this.middleClickActive = false
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.lastAcceptedDir = undefined
    this.lastAcceptedExpiresAt = 0
    this.anyDirHeld = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 600)
  }

  beginMiddleClickAutoscroll(): void {
    const t = this.now()
    this.directionalDir = undefined
    this.directionalExpiresAt = 0
    this.lastAcceptedDir = undefined
    this.lastAcceptedExpiresAt = 0
    this.anyDirHeld = false
    this.middleClickActive = true
    this.anyDirExpiresAt = Math.max(this.anyDirExpiresAt, t + 1_500)
  }

  onPointerRelease(kind: 'up' | 'cancel' | 'blur'): void {
    const t = this.now()
    if (kind === 'blur') {
      this.clear()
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

  hasActivePointerGesture(): boolean {
    const t = this.now()
    if (this.middleClickActive && t > this.anyDirExpiresAt) {
      this.middleClickActive = false
    }
    return this.anyDirHeld || this.middleClickActive || t <= this.anyDirExpiresAt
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
  readonly capturedAtScrollTop: number
}

export interface CommittedTranscriptLayout {
  readonly scopeKey: string
  readonly rowKeys: readonly string[]
  readonly listOffset: number
  readonly widthBucket: number
  readonly totalSize: number
  readonly anchor: LiveReadingAnchor | undefined
  readonly neighbors: readonly LiveReadingAnchor[]
  readonly scrollTop: number
  readonly viewportHeight: number
}

type VirtualOffsetObserverCallback = (offset: number, isScrolling: boolean) => void

/**
 * Public-API adapter bridging imperative DOM `scrollTop` writes and render-phase window-slide
 * migrations with `@tanstack/react-virtual` (`Virtualizer`) without touching private fields.
 *
 * - Captures TanStack's public `observeElementOffset(instance, cb)` callback so imperative
 *   writes invoke `cb(domScrollTop, false)` publicly (clearing pending intended offsets, resetting
 *   `scrollAdjustments`, updating `scrollOffset`, and notifying subscribers immediately without
 *   hitting TanStack's 150ms duplicate-scroll stall).
 * - Translates index jumps via read-only `getOffsetForIndex` into `scrollToOffset` so TanStack
 *   never creates a 5-second `scrollState.index` reconciliation loop.
 */
export class TranscriptVirtualOffsetBridge<
  TScrollElement extends HTMLElement = HTMLElement,
  TItemElement extends Element = Element,
> {
  private notifyCallback: VirtualOffsetObserverCallback | undefined
  private pendingInstantOffsetTarget: number | undefined
  private pendingInstantOffsetRafId: number | undefined
  private pendingClampReconcile = false
  private clampReconcileToken = 0

  readonly observeElementOffset = (
    instance: Virtualizer<TScrollElement, TItemElement>,
    cb: VirtualOffsetObserverCallback,
  ): (() => void) | undefined => {
    this.notifyCallback = cb
    const cleanup = defaultObserveElementOffset(instance, cb)
    return () => {
      if (this.notifyCallback === cb) {
        this.notifyCallback = undefined
      }
      if (this.pendingInstantOffsetRafId !== undefined) {
        cancelAnimationFrame(this.pendingInstantOffsetRafId)
        this.pendingInstantOffsetRafId = undefined
      }
      this.pendingInstantOffsetTarget = undefined
      this.cancelPendingClampReconcile()
      cleanup?.()
    }
  }

  cancelPendingClampReconcile(): void {
    this.pendingClampReconcile = false
    this.clampReconcileToken += 1
  }

  /**
   * Tracks whether the latest item-size adjustment in a synchronous commit or ResizeObserver batch
   * exceeded `maxScroll + 0.5`. Schedules a deduplicated microtask checkpoint so async
   * ResizeObserver batches clear any deferred clamp retry strictly before native `scroll` events
   * or the next React commit while preserving exact algebraic accumulation across multi-row batches.
   */
  noteItemSizeAdjustment(
    virtualTarget: number,
    maxScroll: number,
    onMicrotaskReconcile: () => void,
  ): void {
    if (virtualTarget > maxScroll + 0.5) {
      this.pendingClampReconcile = true
      const token = ++this.clampReconcileToken
      queueMicrotask(() => {
        if (this.clampReconcileToken !== token || !this.pendingClampReconcile) return
        onMicrotaskReconcile()
      })
      return
    }
    this.cancelPendingClampReconcile()
  }

  private scheduleInstantOffsetClear(): void {
    if (this.pendingInstantOffsetRafId !== undefined) {
      cancelAnimationFrame(this.pendingInstantOffsetRafId)
      this.pendingInstantOffsetRafId = undefined
    }
    if (typeof requestAnimationFrame !== 'function') {
      this.pendingInstantOffsetTarget = undefined
      return
    }
    this.pendingInstantOffsetRafId = requestAnimationFrame(() => {
      this.pendingInstantOffsetRafId = undefined
      this.pendingInstantOffsetTarget = undefined
    })
  }

  /**
   * Synchronizes public `scrollOffset` and `scrollAdjustments` during render before
   * `getVirtualItems()` without firing `onChange` / cascading React `setState`.
   */
  syncRenderOffset(
    virtualizer: Virtualizer<TScrollElement, TItemElement> | null | undefined,
    nextOffset: number,
  ): void {
    if (!virtualizer || !Number.isFinite(nextOffset)) return
    virtualizer.scrollOffset = Math.max(0, nextOffset)
    virtualizer.scrollAdjustments = 0
  }

  /**
   * Publishes an authoritative DOM `scrollTop` through TanStack's public offset observer
   * callback (`isScrolling = false`), then ensures `scrollOffset` is pixel-exact.
   */
  notifyAuthoritativeOffset(
    virtualizer: Virtualizer<TScrollElement, TItemElement> | null | undefined,
    domScrollTop: number,
  ): void {
    if (!virtualizer || !Number.isFinite(domScrollTop)) return
    const clamped = Math.max(0, domScrollTop)
    this.notifyCallback?.(clamped, false)
    this.syncRenderOffset(virtualizer, clamped)
  }

  /**
   * Single imperative DOM `scrollTop` write entry point: clamps to live bounds, writes DOM
   * `scrollTop`, publishes through the public observer callback, and marks the scroll fence.
   */
  writeScrollTop(
    element: HTMLElement,
    nextTop: number,
    virtualizer: Virtualizer<TScrollElement, TItemElement> | null | undefined,
    scrollFence: ProgrammaticScrollFence,
  ): number {
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    const clamped = Math.max(0, Math.min(nextTop, maxScroll))
    element.scrollTop = clamped
    const actualTop = element.scrollTop
    // If an instant scrollToOffset ran earlier in this same frame, align TanStack's pending
    // lastTargetOffset to actualTop so its Frame-1 reconcileScroll clears scrollState immediately
    // instead of polling for up to 5 seconds.
    if (
      this.pendingInstantOffsetTarget !== undefined &&
      virtualizer &&
      Math.abs(actualTop - this.pendingInstantOffsetTarget) > 0.5
    ) {
      this.pendingInstantOffsetTarget = actualTop
      virtualizer.scrollToOffset(actualTop)
      element.scrollTop = actualTop
      this.scheduleInstantOffsetClear()
    }
    this.notifyAuthoritativeOffset(virtualizer, actualTop)
    scrollFence.mark(actualTop)
    return actualTop
  }

  /**
   * Fenced public `scrollToOffset` wrapper. Rounds instant targets to integer pixels matching DOM
   * `scrollTop` and publishes immediately so TanStack clears `scrollState` on Frame 1.
   */
  scrollToOffset(
    element: HTMLElement | null,
    virtualizer: Virtualizer<TScrollElement, TItemElement>,
    scrollFence: ProgrammaticScrollFence,
    offset: number,
    scrollOptions?: { readonly behavior?: 'auto' | 'smooth' },
  ): number {
    const maxScroll = element ? Math.max(0, element.scrollHeight - element.clientHeight) : offset
    const rawClamped = Math.max(0, Math.min(offset, maxScroll))
    const clamped = scrollOptions?.behavior === 'smooth' ? rawClamped : Math.round(rawClamped)
    if (scrollOptions?.behavior === 'smooth' && element) {
      scrollFence.markSmooth(element.scrollTop, clamped)
    } else {
      scrollFence.mark(clamped)
    }
    virtualizer.scrollToOffset(clamped, scrollOptions)
    const actualTop = element ? element.scrollTop : clamped
    if (scrollOptions?.behavior !== 'smooth') {
      this.pendingInstantOffsetTarget = actualTop
      this.notifyAuthoritativeOffset(virtualizer, actualTop)
      this.scheduleInstantOffsetClear()
    }
    return actualTop
  }

  /**
   * Reconciles `virtualizer.scrollOffset` after a full normal-flow DOM measurement batch when
   * the post-batch virtual offset still exceeds live `maxScroll` (for example, when rows below
   * the fold shrank by more than `distanceFromBottom`) or when a clamped adjustment was armed
   * earlier in the batch. Uses a >=4px public observer nudge before settling at `actualTop` so
   * TanStack clears any pending deferred clamp retry across all `maxScroll >= 0` and HiDPI bounds
   * without touching private fields.
   */
  reconcilePostBatchMaxScroll(
    element: HTMLElement,
    virtualizer: Virtualizer<TScrollElement, TItemElement>,
    scrollFence: ProgrammaticScrollFence,
  ): number | undefined {
    const wasPending = this.pendingClampReconcile
    this.cancelPendingClampReconcile()
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    const virtualTop = (virtualizer.scrollOffset ?? 0) + virtualizer.scrollAdjustments
    if (!wasPending && virtualTop <= maxScroll + 0.5) return undefined
    if (virtualTop > maxScroll + 0.5 || element.scrollTop > maxScroll + 0.5) {
      element.scrollTop = maxScroll
    }
    const actualTop = element.scrollTop
    const nudgeOffset = actualTop >= 4 ? actualTop - 4 : actualTop + 4
    this.notifyCallback?.(nudgeOffset, false)
    this.notifyAuthoritativeOffset(virtualizer, actualTop)
    scrollFence.mark(actualTop)
    return actualTop
  }

  /**
   * Resolves a row index to a pixel offset via public read-only `getOffsetForIndex` (falling back
   * to `measurementsCache`) and writes DOM `scrollTop` directly, avoiding TanStack's
   * `scrollState` / `reconcileScroll` lifecycle altogether.
   */
  scrollToIndex(
    element: HTMLElement | null,
    virtualizer: Virtualizer<TScrollElement, TItemElement>,
    scrollFence: ProgrammaticScrollFence,
    index: number,
    rowCount: number,
    scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
  ): number | undefined {
    if (rowCount <= 0) return undefined
    const clampedIndex = Math.max(0, Math.min(index, rowCount - 1))
    virtualizer.getTotalSize()
    const estimated =
      virtualizer.getOffsetForIndex(clampedIndex, scrollOptions?.align)?.[0] ??
      virtualizer.measurementsCache[clampedIndex]?.start
    if (estimated === undefined) return undefined
    if (element) {
      return this.writeScrollTop(element, estimated, virtualizer, scrollFence)
    }
    const clamped = Math.max(0, estimated)
    this.syncRenderOffset(virtualizer, clamped)
    return clamped
  }
}

export interface ItemSizeCompensationInput {
  readonly itemStart: number
  readonly itemEnd: number
  readonly hasMeasuredOnce: boolean
  readonly viewportTop: number
  readonly activeDirection: TranscriptScrollDirection | undefined
  readonly allowAutomaticCompensation?: boolean | undefined
  readonly stickToBottom?: boolean | undefined
  readonly suppressForHomeKey?: boolean | undefined
  readonly suppressForPendingSlide?: boolean | undefined
  readonly suppressForPrependCommit?: boolean | undefined
  readonly suppressForGapRestore?: boolean | undefined
  readonly suppressForTargetConverge?: boolean | undefined
}

/**
 * Decides whether a row height change should compensate `scrollTop`.
 * Prevents downward-scroll top-fold spanning overshoots (`itemStart < top < itemEnd` on
 * overestimated rows) by allowing `itemStart < top` only on first measurement while actively
 * scrolling upward (`older`), and strictly requiring `itemEnd <= top` otherwise.
 */
export function shouldCompensateItemSizeChange(input: ItemSizeCompensationInput): boolean {
  if (
    input.allowAutomaticCompensation === false ||
    input.stickToBottom ||
    input.suppressForHomeKey ||
    input.suppressForPendingSlide ||
    input.suppressForPrependCommit ||
    input.suppressForGapRestore ||
    input.suppressForTargetConverge
  ) {
    return false
  }
  if (!input.hasMeasuredOnce && input.activeDirection === 'older') {
    return input.itemStart < input.viewportTop
  }
  return input.itemEnd <= input.viewportTop
}

/**
 * Returns `true` when a wheel gesture targets a scrollable descendant inside the transcript
 * (such as a `<pre>` code block) that can still scroll in the wheel's primary direction.
 */
export function isNestedScrollableConsumingWheel(
  target: EventTarget | null,
  transcript: HTMLElement | null,
  deltaX: number,
  deltaY: number,
): boolean {
  if (!(target instanceof Element) || !transcript || !transcript.contains(target)) {
    return false
  }
  const absX = Math.abs(deltaX)
  const absY = Math.abs(deltaY)
  if (absX === 0 && absY === 0) return false
  let node: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement
  while (node && node !== transcript) {
    const style = window.getComputedStyle(node)
    if (absY >= absX && absY > 0) {
      const oy = style.overflowY
      if (
        (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        node.scrollHeight > node.clientHeight + 1
      ) {
        if (deltaY < 0 && node.scrollTop > 0.5) return true
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 0.5) return true
      }
    } else if (absX > absY) {
      const ox = style.overflowX
      if (
        (ox === 'auto' || ox === 'scroll' || ox === 'overlay') &&
        node.scrollWidth > node.clientWidth + 1
      ) {
        if (deltaX < 0 && node.scrollLeft > 0.5) return true
        if (deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 0.5) return true
      }
    }
    node = node.parentElement
  }
  return false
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
    if (element) consider({ messageId: message.id, element })
  }
  for (const document of transcript.querySelectorAll<HTMLElement>('[data-pact-plan-run-id]')) {
    const plan = planSelectionSource(document)
    const messageId = document.dataset.pactPlanMessageId
    const element = document.closest<HTMLElement>('.pact-review-card')
    if (plan && messageId && element) consider({ messageId, element, plan })
  }
  return first
}

export interface PinnedTranscriptRowIndexesInput {
  readonly rows: readonly ConversationTranscriptRow[]
  readonly selectionMessageIds: readonly string[]
  readonly restorationMessageIds: readonly string[]
  readonly focusedRowKey: string | undefined
  readonly migrationAnchorIndex?: number | undefined
  readonly activitySegments: ConversationWindow['activitySegments'] | undefined
  readonly selectionPlan: MessageCommentAnchor['plan'] | undefined
  readonly selectionReport: MessageCommentAnchor['report'] | undefined
  readonly restorationPlan: MessageCommentAnchor['plan'] | undefined
  readonly restorationReport: MessageCommentAnchor['report'] | undefined
  readonly messageNavigation: ConversationMessageNavigation | undefined
  readonly dismissedNavigation: ConversationMessageNavigation | undefined
  readonly activityOwnerMessageByRun: ReadonlyMap<string, string>
}

export function computePinnedTranscriptRowIndexes(
  input: PinnedTranscriptRowIndexesInput,
): number[] {
  const {
    rows,
    selectionMessageIds,
    restorationMessageIds,
    focusedRowKey,
    migrationAnchorIndex,
    activitySegments,
    selectionPlan,
    selectionReport,
    restorationPlan,
    restorationReport,
    messageNavigation,
    dismissedNavigation,
    activityOwnerMessageByRun,
  } = input
  const ids = new Set(selectionMessageIds)
  const manualSegmentKeys = new Set(
    Object.values(activitySegments ?? {})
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
  if (messageNavigation && dismissedNavigation !== messageNavigation) {
    ids.add(messageNavigation.messageId)
  }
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
    return index === migrationAnchorIndex ||
      row.key === focusedRowKey ||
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
}

export interface MeasurementItemLike {
  readonly index: number
  readonly key: string | number | bigint
  readonly start: number
  readonly end: number
}

export function readVisibleReadingAnchors(
  scrollElement: HTMLElement | null,
  list: HTMLElement | null,
  rows: readonly ConversationTranscriptRow[],
  fallbackMeasurements?: readonly MeasurementItemLike[],
  maxAnchors = 3,
): LiveReadingAnchor[] {
  if (!scrollElement || !list) return []
  const viewportBounds = scrollElement.getBoundingClientRect()
  const viewportTop = viewportBounds.top
  const viewportBottom = viewportBounds.bottom
  const anchors: LiveReadingAnchor[] = []
  let sawMeasuredDomRow = false
  for (const child of list.children) {
    if (!(child instanceof HTMLElement)) continue
    const rowKey = child.dataset.pactRowKey
    if (!rowKey) continue
    const rect = child.getBoundingClientRect()
    if (rect.height > 0) sawMeasuredDomRow = true
    if (rect.height <= 0 || rect.bottom <= viewportTop || rect.top >= viewportBottom) continue
    const index = Number(child.dataset.index)
    const row = Number.isFinite(index) ? rows[index] : undefined
    anchors.push({
      rowKey,
      messageId: row?.message?.id,
      rowIndex: Number.isFinite(index) ? index : -1,
      offsetFromViewportTop: rect.top - viewportTop,
      clientTop: rect.top,
      capturedAtScrollTop: scrollElement.scrollTop,
    })
    if (anchors.length >= maxAnchors) break
  }
  if (
    anchors.length === 0 &&
    !sawMeasuredDomRow &&
    scrollElement.clientHeight > 0 &&
    fallbackMeasurements?.length
  ) {
    const top = scrollElement.scrollTop
    const bottom = top + scrollElement.clientHeight
    for (const item of fallbackMeasurements) {
      if (item.end <= top || item.start >= bottom) continue
      const row = rows[item.index]
      if (!row) continue
      const offset = item.start - top
      anchors.push({
        rowKey: String(item.key),
        messageId: row.message?.id,
        rowIndex: item.index,
        offsetFromViewportTop: offset,
        clientTop: viewportTop + offset,
        capturedAtScrollTop: top,
      })
      if (anchors.length >= maxAnchors) break
    }
  }
  return anchors
}

export function readFirstVisibleLiveReadingAnchor(
  scrollElement: HTMLElement | null,
  list: HTMLElement | null,
  rows: readonly ConversationTranscriptRow[],
  fallbackMeasurements?: readonly MeasurementItemLike[],
): LiveReadingAnchor | undefined {
  return readVisibleReadingAnchors(scrollElement, list, rows, fallbackMeasurements, 1)[0]
}

export function areRowKeysEqual(previous: readonly string[], next: readonly string[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== next[i]) return false
  }
  return true
}

export function hasCommittedLayoutStructureChanged(
  committed: CommittedTranscriptLayout | undefined,
  nextScopeKey: string,
  nextRowKeys: readonly string[],
  nextListOffset: number,
  nextWidthBucket: number,
): boolean {
  if (!committed || committed.scopeKey !== nextScopeKey) return false
  if (committed.rowKeys.length === 0 || nextRowKeys.length === 0) return false
  return (
    committed.listOffset !== nextListOffset ||
    committed.widthBucket !== nextWidthBucket ||
    !areRowKeysEqual(committed.rowKeys, nextRowKeys)
  )
}

export function findSurvivingAnchor(
  rows: readonly ConversationTranscriptRow[],
  rowKeys: readonly string[],
  primaryAnchor: LiveReadingAnchor | undefined,
  neighbors?: readonly LiveReadingAnchor[],
): { readonly index: number; readonly anchor: LiveReadingAnchor } | undefined {
  const candidates: LiveReadingAnchor[] = []
  if (primaryAnchor) candidates.push(primaryAnchor)
  if (neighbors) {
    for (const neighbor of neighbors) {
      if (neighbor.rowKey !== primaryAnchor?.rowKey) candidates.push(neighbor)
    }
  }
  for (const candidate of candidates) {
    let index = candidate.rowKey ? rowKeys.indexOf(candidate.rowKey) : -1
    if (index < 0 && candidate.messageId) {
      index = rows.findIndex((row) => row.message?.id === candidate.messageId)
    }
    if (index >= 0) {
      return { index, anchor: candidate }
    }
  }
  return undefined
}

export function computeAbsoluteAnchorScrollTarget<
  TScrollElement extends HTMLElement,
  TItemElement extends Element,
>(
  virtualizer: Virtualizer<TScrollElement, TItemElement>,
  anchorIndex: number,
  expectedOffsetFromViewportTop: number,
  maxScroll: number,
): number | undefined {
  if (anchorIndex < 0) return undefined
  virtualizer.getTotalSize()
  const item = virtualizer.measurementsCache[anchorIndex]
  if (!item) return undefined
  const rawTarget = item.start - expectedOffsetFromViewportTop
  if (!Number.isFinite(rawTarget)) return undefined
  return Math.max(0, Math.min(Math.max(0, maxScroll), rawTarget))
}

export interface RectTargetConvergenceOptions {
  readonly transcript: HTMLElement
  readonly getTargetRect: () => DOMRect | undefined
  readonly align: 'start' | 'center'
  readonly topOffsetPx: number
  readonly maxFrames: number
  readonly deadlineMs: number
  readonly isStaleGeneration: () => boolean
  readonly isCancelled: () => boolean
  readonly setFrameId: (frameId: number | undefined) => void
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly onStale: () => void
  readonly onFinish: () => void
}

export function runRectTargetConvergence(options: RectTargetConvergenceOptions): void {
  const {
    transcript,
    getTargetRect,
    align,
    topOffsetPx,
    maxFrames,
    deadlineMs,
    isStaleGeneration,
    isCancelled,
    setFrameId,
    writeScrollTop,
    onStale,
    onFinish,
  } = options
  const startedAt = performance.now()
  let frames = 0
  let settledFrames = 0
  const converge = (): void => {
    setFrameId(undefined)
    if (isStaleGeneration()) {
      onStale()
      return
    }
    if (isCancelled() || frames >= maxFrames || performance.now() - startedAt > deadlineMs) {
      onFinish()
      return
    }
    frames += 1
    const elRect = getTargetRect()
    const vpRect = transcript.getBoundingClientRect()
    if (!elRect || (elRect.height <= 0 && elRect.width <= 0) || vpRect.height <= 0) {
      onFinish()
      return
    }
    const desiredTop =
      align === 'start' || elRect.height > vpRect.height
        ? vpRect.top + topOffsetPx
        : vpRect.top + Math.max(0, (vpRect.height - elRect.height) / 2)
    const drift = elRect.top - desiredTop
    const maxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
    const nextTop = Math.max(0, Math.min(maxScroll, transcript.scrollTop + drift))
    if (Math.abs(drift) > 2 && Math.abs(nextTop - transcript.scrollTop) > 1) {
      settledFrames = 0
      writeScrollTop(transcript, nextTop)
      setFrameId(requestAnimationFrame(converge))
      return
    }
    settledFrames += 1
    if (settledFrames < 2) {
      setFrameId(requestAnimationFrame(converge))
      return
    }
    onFinish()
  }
  setFrameId(requestAnimationFrame(converge))
}

export function isSelectionOffscreenInTranscript(
  transcript: HTMLElement,
  selection: Selection,
  selectionMessageIds: readonly string[],
  selectionPlanRunId: string | undefined,
  messageRefs: ReadonlyMap<string, HTMLElement>,
): boolean {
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
  const selectedRows = selectionPlanRunId
    ? [transcript.querySelector<HTMLElement>(`[data-pact-plan-run-id="${selectionPlanRunId}"]`)]
    : selectedIds.map((id) => messageRefs.get(id))
  return selectedRows.some((row) => {
    if (!row) return true
    const rect = row.getBoundingClientRect()
    return rect.bottom <= viewport.top || rect.top >= viewport.bottom
  })
}

export function findDelegatedSpecialistRowIndex(
  rows: readonly ConversationTranscriptRow[],
  messageId: string,
  runId: string | undefined,
): number {
  return rows.findIndex(
    (row) =>
      row.message?.id === messageId ||
      (runId !== undefined && row.run?.id === runId) ||
      Boolean(
        row.fanout?.entries.some(
          (entry) =>
            entry.message?.id === messageId || (runId !== undefined && entry.run?.id === runId),
        ),
      ),
  )
}
