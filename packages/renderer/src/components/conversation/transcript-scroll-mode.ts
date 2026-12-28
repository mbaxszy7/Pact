import type { Virtualizer } from '@tanstack/react-virtual'

import type { ConversationDisplayOrder, MessageCommentAnchor } from '@pact/contracts'

import { CONVERSATION_MARKDOWN_BYTES } from '@pact/contracts'

import type { ConversationViewProjection } from './conversation-window'
import type { ConversationTranscriptRow } from './EditorialMessageItem'

import {
  captureTranscriptSelectionRestore,
  focusProjectionRange,
  reportSourceSelector,
} from './message-selection'
import {
  areVirtualItemsLayoutSynced,
  computeAbsoluteAnchorScrollTarget,
  findSurvivingAnchor,
  resolveTranscriptAnchorElement,
  type LiveReadingAnchor,
  type TranscriptHeightCache,
  type VirtualItemGeometry,
  type VisibleReadingSource,
} from './transcript-scroll-engine'

export const GAP_RESTORE_MAX_ATTEMPTS = 8
export const GAP_RESTORE_DEADLINE_MS = 350
export const LAYOUT_RESTORE_MAX_PASSES = 4
export const LAYOUT_RESTORE_DEADLINE_MS = 150

export type RestorePhase = 'waiting' | 'aligning'
export type TargetPhase = 'waiting' | 'aligning'
export type LayoutRestoreOrigin = 'window_slide' | 'prepend_older' | 'width_change'

export interface PrependOlderAnchor {
  readonly messageId: string
  readonly rowKey?: string | undefined
  readonly top: number
  readonly offsetFromViewportTop: number
  readonly capturedAtScrollTop: number
  readonly beforeDisplay: ConversationDisplayOrder
}

export interface LayoutAnchorRestore {
  readonly origin: LayoutRestoreOrigin
  readonly phase: RestorePhase
  readonly transactionId: number
  readonly anchor: LiveReadingAnchor
  readonly neighbors?: readonly LiveReadingAnchor[] | undefined
  readonly expectedOffsetFromViewportTop: number
  readonly beforeDisplay?: ConversationDisplayOrder | undefined
  readonly passes: number
  readonly startedAligningAt?: number | undefined
}

export interface GapVisibilityRestoreSelection {
  readonly messageId?: string | undefined
  readonly startOffset: number
  readonly endOffset: number
  readonly highlight?: boolean | undefined
  readonly plan?: MessageCommentAnchor['plan']
  readonly report?: MessageCommentAnchor['report']
}

export interface GapVisibilityRestore {
  readonly transactionId: number
  readonly phase: RestorePhase
  readonly messageId: string
  readonly top: number
  readonly offsetFromViewportTop: number
  startedAt?: number | undefined
  attempts: number
  readonly plan?: MessageCommentAnchor['plan']
  readonly report?: MessageCommentAnchor['report']
  readonly selection?: GapVisibilityRestoreSelection | undefined
}

export interface TargetConvergeAlignTarget {
  readonly messageId: string
  readonly align: 'start' | 'center'
}

export interface RequestedResponseTarget {
  readonly id: string
  readonly generation: number
  readonly pulse: boolean
  readonly historicalSource?: boolean | undefined
  readonly exitHistoricalSource?: boolean | undefined
}

export type AnchorRestoreTransaction =
  | { readonly kind: 'layout'; readonly restore: LayoutAnchorRestore }
  | { readonly kind: 'gap_or_visibility'; readonly restore: GapVisibilityRestore }

/**
 * Explicit discriminated-union state machine where exactly one mode owns scroll positioning:
 * - `follow_tail`: pinned to live bottom tail while streaming/resizing/appending (with optional smooth target).
 * - `reading`: detached at a historical or mid-transcript reading position.
 * - `anchor_restore`: single active compensation transaction (`layout` or `gap_or_visibility`)
 *   with explicit `waiting | aligning` lifecycle.
 * - `target_converge`: active jump-to-turn / saved-response / comment-navigation convergence
 *   with explicit `waiting | aligning` lifecycle.
 */
export type TranscriptScrollMode =
  | { readonly kind: 'follow_tail'; readonly smoothTargetTop?: number | undefined }
  | {
      readonly kind: 'reading'
      readonly liveAnchor: LiveReadingAnchor | undefined
      readonly suppressAboveFoldForHomeKey: boolean
    }
  | {
      readonly kind: 'anchor_restore'
      readonly tx: AnchorRestoreTransaction
      readonly liveAnchor: LiveReadingAnchor | undefined
    }
  | {
      readonly kind: 'target_converge'
      readonly phase: TargetPhase
      readonly generation: number
      readonly requestedResponse?: RequestedResponseTarget | undefined
      readonly alignTarget?: TargetConvergeAlignTarget | undefined
      readonly protectOnAlignMessageId?: string | undefined
      readonly liveAnchor?: LiveReadingAnchor | undefined
      readonly waitingLayoutRestore?: LayoutAnchorRestore | undefined
      readonly activeRafId?: number | undefined
      readonly onSettled?: (() => void) | undefined
    }

let nextRestoreTransactionId = 1

export function allocateRestoreTransactionId(): number {
  const id = nextRestoreTransactionId
  nextRestoreTransactionId += 1
  return id
}

export function createFollowTailMode(smoothTargetTop?: number): TranscriptScrollMode {
  return smoothTargetTop !== undefined
    ? { kind: 'follow_tail', smoothTargetTop }
    : { kind: 'follow_tail' }
}

export function createReadingMode(
  liveAnchor: LiveReadingAnchor | undefined,
  suppressAboveFoldForHomeKey = false,
): TranscriptScrollMode {
  return { kind: 'reading', liveAnchor, suppressAboveFoldForHomeKey }
}

export function createAnchorRestoreMode(
  tx: AnchorRestoreTransaction,
  liveAnchor: LiveReadingAnchor | undefined,
): TranscriptScrollMode {
  return { kind: 'anchor_restore', tx, liveAnchor }
}

export function createLayoutAnchorRestore(options: {
  readonly origin: LayoutRestoreOrigin
  readonly anchor: LiveReadingAnchor
  readonly neighbors?: readonly LiveReadingAnchor[] | undefined
  readonly expectedOffsetFromViewportTop?: number | undefined
  readonly beforeDisplay?: ConversationDisplayOrder | undefined
  readonly phase?: RestorePhase | undefined
  readonly transactionId?: number | undefined
}): LayoutAnchorRestore {
  return {
    origin: options.origin,
    phase: options.phase ?? 'aligning',
    transactionId: options.transactionId ?? allocateRestoreTransactionId(),
    anchor: options.anchor,
    ...(options.neighbors?.length ? { neighbors: options.neighbors } : {}),
    expectedOffsetFromViewportTop:
      options.expectedOffsetFromViewportTop ?? options.anchor.offsetFromViewportTop,
    ...(options.beforeDisplay ? { beforeDisplay: options.beforeDisplay } : {}),
    passes: 0,
  }
}

export function createTargetConvergeMode(
  generation: number,
  options?: {
    readonly phase?: TargetPhase | undefined
    readonly requestedResponse?: RequestedResponseTarget | undefined
    readonly alignTarget?: TargetConvergeAlignTarget | undefined
    readonly protectOnAlignMessageId?: string | undefined
    readonly liveAnchor?: LiveReadingAnchor | undefined
    readonly waitingLayoutRestore?: LayoutAnchorRestore | undefined
    readonly activeRafId?: number | undefined
    readonly onSettled?: (() => void) | undefined
  },
): TranscriptScrollMode {
  const phase = options?.phase ?? (options?.requestedResponse ? 'waiting' : 'aligning')
  return {
    kind: 'target_converge',
    phase,
    generation,
    ...(options?.requestedResponse ? { requestedResponse: options.requestedResponse } : {}),
    ...(options?.alignTarget ? { alignTarget: options.alignTarget } : {}),
    ...(options?.protectOnAlignMessageId
      ? { protectOnAlignMessageId: options.protectOnAlignMessageId }
      : {}),
    ...(phase === 'waiting' && options?.liveAnchor ? { liveAnchor: options.liveAnchor } : {}),
    ...(phase === 'waiting' && options?.waitingLayoutRestore
      ? { waitingLayoutRestore: options.waitingLayoutRestore }
      : {}),
    ...(options?.activeRafId !== undefined ? { activeRafId: options.activeRafId } : {}),
    ...(options?.onSettled ? { onSettled: options.onSettled } : {}),
  }
}

export function isFollowTailMode(mode: TranscriptScrollMode): boolean {
  return mode.kind === 'follow_tail'
}

export function currentLiveAnchor(mode: TranscriptScrollMode): LiveReadingAnchor | undefined {
  if (
    mode.kind === 'reading' ||
    mode.kind === 'anchor_restore' ||
    (mode.kind === 'target_converge' && mode.phase === 'waiting')
  ) {
    return mode.liveAnchor
  }
  return undefined
}

export function activeLayoutRestore(mode: TranscriptScrollMode): LayoutAnchorRestore | undefined {
  if (mode.kind === 'anchor_restore' && mode.tx.kind === 'layout') return mode.tx.restore
  if (mode.kind === 'target_converge' && mode.phase === 'waiting') return mode.waitingLayoutRestore
  return undefined
}

export function withActiveLayoutRestore(
  mode: TranscriptScrollMode,
  restore: LayoutAnchorRestore,
  liveAnchor: LiveReadingAnchor | undefined,
): TranscriptScrollMode {
  if (mode.kind === 'target_converge' && mode.phase === 'waiting') {
    return { ...mode, waitingLayoutRestore: restore, liveAnchor }
  }
  return createAnchorRestoreMode({ kind: 'layout', restore }, liveAnchor)
}

export function finishActiveLayoutRestore(
  mode: TranscriptScrollMode,
  freshAnchor: LiveReadingAnchor | undefined,
): TranscriptScrollMode {
  if (mode.kind === 'target_converge' && mode.phase === 'waiting') {
    return { ...mode, waitingLayoutRestore: undefined, liveAnchor: freshAnchor }
  }
  return createReadingMode(freshAnchor)
}

export function activeGapRestore(mode: TranscriptScrollMode): GapVisibilityRestore | undefined {
  return mode.kind === 'anchor_restore' && mode.tx.kind === 'gap_or_visibility'
    ? mode.tx.restore
    : undefined
}

export function activeRequestedResponse(
  mode: TranscriptScrollMode,
): RequestedResponseTarget | undefined {
  return mode.kind === 'target_converge' ? mode.requestedResponse : undefined
}

export function stripGapRestoreSelection(
  mode: TranscriptScrollMode,
): { readonly nextMode: TranscriptScrollMode; readonly restoreMessageId: string } | undefined {
  const restore = activeGapRestore(mode)
  if (!restore?.selection || mode.kind !== 'anchor_restore') return undefined
  const stripped: GapVisibilityRestore = {
    transactionId: restore.transactionId,
    phase: restore.phase,
    messageId: restore.messageId,
    top: restore.top,
    offsetFromViewportTop: restore.offsetFromViewportTop,
    startedAt: restore.startedAt,
    attempts: restore.attempts,
    ...(restore.plan ? { plan: restore.plan } : {}),
  }
  return {
    nextMode: createAnchorRestoreMode(
      { kind: 'gap_or_visibility', restore: stripped },
      mode.liveAnchor,
    ),
    restoreMessageId: restore.messageId,
  }
}

/**
 * Single scroll-ownership predicate: determines whether automatic per-item size compensation is
 * permitted by the current scroll owner. Only ordinary `reading` (when not suppressing for `Home`)
 * and `target_converge` in `waiting` phase (awaiting IPC while still reading current view) permit it.
 */
export function canAutoCompensateItemSize(
  mode: TranscriptScrollMode,
  isPrependCommitting: boolean,
): boolean {
  if (isPrependCommitting) return false
  if (mode.kind === 'follow_tail') return false
  if (mode.kind === 'anchor_restore') return false
  if (activeLayoutRestore(mode) !== undefined) return false
  if (mode.kind === 'reading' && mode.suppressAboveFoldForHomeKey) return false
  if (mode.kind === 'target_converge' && mode.phase === 'aligning') return false
  return true
}

export function getItemSizeSuppressionFlags(
  mode: TranscriptScrollMode,
  isPrependCommitting: boolean,
): {
  readonly allowAutomaticCompensation: boolean
  readonly stickToBottom: boolean
  readonly suppressForHomeKey: boolean
  readonly suppressForPendingSlide: boolean
  readonly suppressForPrependCommit: boolean
  readonly suppressForGapRestore: boolean
  readonly suppressForTargetConverge: boolean
} {
  const layoutRestore = activeLayoutRestore(mode)
  return {
    allowAutomaticCompensation: canAutoCompensateItemSize(mode, isPrependCommitting),
    stickToBottom: mode.kind === 'follow_tail',
    suppressForHomeKey: mode.kind === 'reading' && mode.suppressAboveFoldForHomeKey,
    suppressForPendingSlide:
      layoutRestore !== undefined && layoutRestore.origin !== 'prepend_older',
    suppressForPrependCommit: isPrependCommitting || layoutRestore?.origin === 'prepend_older',
    suppressForGapRestore: activeGapRestore(mode) !== undefined,
    suppressForTargetConverge: mode.kind === 'target_converge' && mode.phase === 'aligning',
  }
}

interface PendingRowMeasurement {
  readonly index: number
  readonly rowKey: string
  readonly height: number
}

function measureSingleRowElement(
  element: HTMLElement,
  entry: ResizeObserverEntry | undefined,
  virtualizer: Virtualizer<HTMLElement, Element>,
): number {
  const measured =
    virtualizer.options.measureElement?.(element, entry, virtualizer) ??
    entry?.borderBoxSize[0]?.blockSize ??
    element.getBoundingClientRect().height
  return Number.isFinite(measured) && measured > 0 ? measured : 0
}

function applyRowMeasurementsBatch(
  dirty: PendingRowMeasurement[],
  cacheOnly: readonly PendingRowMeasurement[],
  virtualizer: Virtualizer<HTMLElement, Element>,
  heightCache: TranscriptHeightCache,
): number {
  for (const item of cacheOnly) {
    heightCache.set(item.rowKey, item.height)
  }
  if (dirty.length === 0) return 0
  dirty.sort((left, right) => left.index - right.index)
  for (const item of dirty) {
    // Refresh virtualizer flat measurements before each resizeItem so subsequent rows in the
    // same batch see updated start/end offsets against the updated viewportTop.
    virtualizer.getTotalSize()
    virtualizer.resizeItem(item.index, item.height)
    heightCache.set(item.rowKey, item.height)
  }
  virtualizer.getTotalSize()
  return dirty.length
}

/**
 * Two-phase (read-then-write) pre-paint measurement of all mounted transcript `<li>` children.
 * Validates visibility, non-zero height, and `getItemKey(index) === rowKey` before updating
 * TanStack in ascending index order with per-row geometry refreshes.
 */
export function syncMountedListChildrenMeasurements(
  list: HTMLElement,
  virtualizer: Virtualizer<HTMLElement, Element>,
  heightCache: TranscriptHeightCache,
  rowCount: number,
  options?: { readonly visible?: boolean | undefined },
): number {
  if (options?.visible === false) return 0
  if (typeof document !== 'undefined' && document.hidden) return 0
  const dirty: PendingRowMeasurement[] = []
  const cacheOnly: PendingRowMeasurement[] = []
  virtualizer.getTotalSize()
  for (const child of list.children) {
    if (!(child instanceof HTMLLIElement)) continue
    const rowKey = child.dataset.pactRowKey
    if (!rowKey) continue
    const index = Number(child.dataset.index)
    if (!Number.isInteger(index) || index < 0 || index >= rowCount) continue
    if (String(virtualizer.options.getItemKey(index)) !== rowKey) continue
    const measured = measureSingleRowElement(child, undefined, virtualizer)
    if (measured <= 0) continue
    const cached = virtualizer.itemSizeCache.get(rowKey)
    const baseline = cached ?? virtualizer.measurementsCache[index]?.size
    const needsResize =
      baseline === undefined ||
      Math.abs(measured - baseline) > 0.5 ||
      (cached === undefined && !heightCache.has(rowKey) && Math.abs(measured - baseline) > 0)
    if (needsResize) {
      dirty.push({ index, rowKey, height: measured })
    } else if (!heightCache.has(rowKey)) {
      cacheOnly.push({ index, rowKey, height: measured })
    } else {
      heightCache.get(rowKey)
    }
  }
  return applyRowMeasurementsBatch(dirty, cacheOnly, virtualizer, heightCache)
}

/**
 * Controlled ResizeObserver entry processor sharing identical validation, non-zero filtering,
 * key verification, and ascending geometry refresh semantics with `syncMountedListChildrenMeasurements`.
 */
export function syncObservedRowElementsMeasurements(
  entries: ReadonlyArray<{
    readonly element: HTMLElement
    readonly entry?: ResizeObserverEntry | undefined
  }>,
  virtualizer: Virtualizer<HTMLElement, Element>,
  heightCache: TranscriptHeightCache,
  rowCount: number,
  options?: { readonly visible?: boolean | undefined },
): number {
  if (options?.visible === false) return 0
  if (typeof document !== 'undefined' && document.hidden) return 0
  const dirty: PendingRowMeasurement[] = []
  const cacheOnly: PendingRowMeasurement[] = []
  const seenKeys = new Set<string>()
  virtualizer.getTotalSize()
  for (const { element, entry } of entries) {
    if (!element.isConnected) continue
    const rowKey = element.dataset.pactRowKey
    if (!rowKey || seenKeys.has(rowKey)) continue
    seenKeys.add(rowKey)
    const index = Number(element.dataset.index)
    if (!Number.isInteger(index) || index < 0 || index >= rowCount) continue
    if (String(virtualizer.options.getItemKey(index)) !== rowKey) continue
    const measured = measureSingleRowElement(element, entry, virtualizer)
    if (measured <= 0) continue
    const cached = virtualizer.itemSizeCache.get(rowKey)
    const baseline = cached ?? virtualizer.measurementsCache[index]?.size
    if (baseline === undefined || Math.abs(measured - baseline) > 0.5) {
      dirty.push({ index, rowKey, height: measured })
    } else if (!heightCache.has(rowKey)) {
      cacheOnly.push({ index, rowKey, height: measured })
    }
  }
  return applyRowMeasurementsBatch(dirty, cacheOnly, virtualizer, heightCache)
}

export interface LayoutAnchorRestorePassInput {
  readonly restore: LayoutAnchorRestore
  readonly list: HTMLElement | null
  readonly transcript: HTMLElement | null
  readonly rows: readonly ConversationTranscriptRow[]
  readonly rowKeys: readonly string[]
  readonly virtualizer: Virtualizer<HTMLElement, Element>
  readonly renderedVirtualRows: readonly VirtualItemGeometry[]
  readonly committedTotalSize: number
  readonly messageRefs: ReadonlyMap<string, HTMLElement>
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly onContinuePass: (nextRestore: LayoutAnchorRestore) => void
  readonly onFinish: (captureFreshAnchor: boolean) => void
  readonly isCurrentRestore: (transactionId: number) => boolean
  readonly getCurrentRestore?: () => LayoutAnchorRestore | undefined
  readonly now?: () => number
}

function isAtScrollBoundaryForResidual(
  scrollTop: number,
  maxScroll: number,
  residual: number,
): boolean {
  // residual = actualOffset - expectedOffset; correction writes scrollTop + residual.
  // Negative residual wants to scroll UP (blocked at top <= 0.5); positive wants to scroll DOWN (blocked at maxScroll).
  return (scrollTop <= 0.5 && residual < -0.5) || (scrollTop >= maxScroll - 0.5 && residual > 0.5)
}

/**
 * Unified visual-anchor restoration pass for `window_slide`, `prepend_older`, and `width_change`.
 * Uses TanStack's computed absolute geometry when unmounted and locks exact DOM viewport-relative
 * offsets when mounted, retiring only once layout, virtual offset, and residual drift converge
 * or bounded pass/deadline limits expire.
 */
export function executeLayoutAnchorRestorePass(
  input: LayoutAnchorRestorePassInput,
): (() => void) | undefined {
  const {
    restore,
    list,
    transcript,
    rows,
    rowKeys,
    virtualizer,
    renderedVirtualRows,
    committedTotalSize,
    messageRefs,
    writeScrollTop,
    onContinuePass,
    onFinish,
    isCurrentRestore,
    getCurrentRestore,
  } = input
  const now = input.now ?? (() => performance.now())
  if (!transcript || rows.length === 0) {
    onFinish(false)
    return undefined
  }
  const surviving = findSurvivingAnchor(rows, rowKeys, restore.anchor, restore.neighbors)
  if (!surviving) {
    onFinish(true)
    return undefined
  }
  const startedAt = restore.startedAligningAt ?? now()
  const resolveExpectedOffset = (liveRestore: LayoutAnchorRestore): number =>
    liveRestore.anchor.rowKey === surviving.anchor.rowKey
      ? liveRestore.expectedOffsetFromViewportTop
      : surviving.anchor.offsetFromViewportTop

  const resolveLiveElement = (): HTMLElement | undefined =>
    resolveTranscriptAnchorElement(
      messageRefs,
      list,
      surviving.anchor.messageId,
      surviving.anchor.rowKey,
    )

  // Check expiration BEFORE writing scrollTop so an already-expired restore never yanks scrollTop.
  if (
    restore.passes >= LAYOUT_RESTORE_MAX_PASSES ||
    (restore.startedAligningAt !== undefined && now() - startedAt >= LAYOUT_RESTORE_DEADLINE_MS)
  ) {
    onFinish(Boolean(resolveLiveElement()?.isConnected))
    return undefined
  }

  const scheduleSelfTerminatingFrames = (initialNext: LayoutAnchorRestore): (() => void) => {
    let activeFrameId: number | undefined
    const schedule = (pendingRestore: LayoutAnchorRestore): void => {
      activeFrameId = requestAnimationFrame(() => {
        activeFrameId = undefined
        if (!isCurrentRestore(pendingRestore.transactionId)) return
        const liveRestore = getCurrentRestore?.() ?? pendingRestore
        const liveEl = resolveLiveElement()
        const elapsed = now() - startedAt
        if (
          liveRestore.passes >= LAYOUT_RESTORE_MAX_PASSES ||
          elapsed >= LAYOUT_RESTORE_DEADLINE_MS
        ) {
          onFinish(Boolean(liveEl?.isConnected))
          return
        }
        const liveExpectedOffset = resolveExpectedOffset(liveRestore)
        if (!liveEl?.isConnected) {
          const fallbackTop = computeAbsoluteAnchorScrollTarget(
            virtualizer,
            surviving.index,
            liveExpectedOffset,
            Math.max(0, transcript.scrollHeight - transcript.clientHeight),
          )
          if (fallbackTop !== undefined && Math.abs(fallbackTop - transcript.scrollTop) > 0.5) {
            writeScrollTop(transcript, fallbackTop)
          }
          const nextPasses = liveRestore.passes + 1
          if (
            nextPasses >= LAYOUT_RESTORE_MAX_PASSES ||
            now() - startedAt >= LAYOUT_RESTORE_DEADLINE_MS
          ) {
            onFinish(false)
            return
          }
          const advanced: LayoutAnchorRestore = {
            ...liveRestore,
            passes: nextPasses,
            startedAligningAt: startedAt,
          }
          onContinuePass(advanced)
          schedule(advanced)
          return
        }
        const liveOffset =
          liveEl.getBoundingClientRect().top - transcript.getBoundingClientRect().top
        const liveResidual = liveOffset - liveExpectedOffset
        const liveMaxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
        const atBoundaryBefore = isAtScrollBoundaryForResidual(
          transcript.scrollTop,
          liveMaxScroll,
          liveResidual,
        )
        if (Math.abs(liveResidual) > 1 && !atBoundaryBefore) {
          writeScrollTop(transcript, transcript.scrollTop + liveResidual)
        }
        virtualizer.getTotalSize()
        const virtualDomSynced =
          Math.abs((virtualizer.scrollOffset ?? 0) - transcript.scrollTop) <= 1
        const finalOffset =
          liveEl.getBoundingClientRect().top - transcript.getBoundingClientRect().top
        const finalResidual = finalOffset - liveExpectedOffset
        const postMaxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
        const atBoundaryAfter = isAtScrollBoundaryForResidual(
          transcript.scrollTop,
          postMaxScroll,
          finalResidual,
        )
        if (virtualDomSynced && (Math.abs(finalResidual) <= 1 || atBoundaryAfter)) {
          onFinish(true)
          return
        }
        const nextPasses = liveRestore.passes + 1
        if (
          nextPasses >= LAYOUT_RESTORE_MAX_PASSES ||
          now() - startedAt >= LAYOUT_RESTORE_DEADLINE_MS
        ) {
          onFinish(true)
          return
        }
        const advanced: LayoutAnchorRestore = {
          ...liveRestore,
          passes: nextPasses,
          startedAligningAt: startedAt,
        }
        onContinuePass(advanced)
        schedule(advanced)
      })
    }
    schedule(initialNext)
    return () => {
      if (activeFrameId !== undefined) {
        cancelAnimationFrame(activeFrameId)
        activeFrameId = undefined
      }
    }
  }

  const expectedOffset = resolveExpectedOffset(restore)
  const maxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
  const anchorEl = resolveLiveElement()

  if (!anchorEl) {
    const targetTop = computeAbsoluteAnchorScrollTarget(
      virtualizer,
      surviving.index,
      expectedOffset,
      maxScroll,
    )
    if (targetTop !== undefined && Math.abs(targetTop - transcript.scrollTop) > 0.5) {
      writeScrollTop(transcript, targetTop)
    }
    const nextPasses = restore.passes + 1
    if (
      nextPasses >= LAYOUT_RESTORE_MAX_PASSES ||
      now() - startedAt >= LAYOUT_RESTORE_DEADLINE_MS
    ) {
      onFinish(false)
      return undefined
    }
    const nextRestore: LayoutAnchorRestore = {
      ...restore,
      phase: 'aligning',
      anchor: surviving.anchor,
      expectedOffsetFromViewportTop: expectedOffset,
      passes: nextPasses,
      startedAligningAt: startedAt,
    }
    onContinuePass(nextRestore)
    return scheduleSelfTerminatingFrames(nextRestore)
  }

  const viewportTop = transcript.getBoundingClientRect().top
  const actualOffset = anchorEl.getBoundingClientRect().top - viewportTop
  const residual = actualOffset - expectedOffset
  const atBoundaryBefore = isAtScrollBoundaryForResidual(transcript.scrollTop, maxScroll, residual)
  if (Math.abs(residual) > 0.5 && !atBoundaryBefore) {
    writeScrollTop(transcript, transcript.scrollTop + residual)
  }

  const liveTotalSize = virtualizer.getTotalSize()
  const layoutSynced =
    areVirtualItemsLayoutSynced(renderedVirtualRows, virtualizer.getVirtualItems()) &&
    Math.abs(committedTotalSize - liveTotalSize) <= 0.5
  const postActualOffset =
    anchorEl.getBoundingClientRect().top - transcript.getBoundingClientRect().top
  const postResidual = postActualOffset - expectedOffset
  const liveMaxScroll = Math.max(0, transcript.scrollHeight - transcript.clientHeight)
  const virtualDomSynced = Math.abs((virtualizer.scrollOffset ?? 0) - transcript.scrollTop) <= 1
  const atScrollBoundary = isAtScrollBoundaryForResidual(
    transcript.scrollTop,
    liveMaxScroll,
    postResidual,
  )
  const nextPasses = restore.passes + 1
  if (
    (layoutSynced && virtualDomSynced && (Math.abs(postResidual) <= 1 || atScrollBoundary)) ||
    nextPasses >= LAYOUT_RESTORE_MAX_PASSES ||
    now() - startedAt >= LAYOUT_RESTORE_DEADLINE_MS
  ) {
    onFinish(true)
    return undefined
  }
  const nextRestore: LayoutAnchorRestore = {
    ...restore,
    phase: 'aligning',
    anchor: surviving.anchor,
    expectedOffsetFromViewportTop: expectedOffset,
    passes: nextPasses,
    startedAligningAt: startedAt,
  }
  onContinuePass(nextRestore)
  return scheduleSelfTerminatingFrames(nextRestore)
}

export interface CapturedGapVisibilityRestore {
  readonly restore: GapVisibilityRestore
  readonly restorationMessageIds: string[]
  readonly restorationPlan: MessageCommentAnchor['plan'] | undefined
  readonly restorationReport: MessageCommentAnchor['report'] | undefined
}

export function captureGapVisibilityRestore(options: {
  readonly anchor: VisibleReadingSource | undefined
  readonly messages: ConversationViewProjection['messages'] | undefined
  readonly transcript: HTMLElement | null
  readonly useAnchorNode: boolean
  readonly skipWhenFollowTailWithoutSelection: boolean
  readonly isFollowTail: boolean
}): CapturedGapVisibilityRestore | undefined {
  const {
    anchor,
    messages,
    transcript,
    useAnchorNode,
    skipWhenFollowTailWithoutSelection,
    isFollowTail,
  } = options
  const selected = captureTranscriptSelectionRestore(
    messages,
    CONVERSATION_MARKDOWN_BYTES,
    useAnchorNode ? { container: transcript, useAnchorNode: true } : undefined,
  )
  const row = anchor?.element
  if (!anchor || !row || (skipWhenFollowTailWithoutSelection && isFollowTail && !selected)) {
    return undefined
  }
  const rowTop = row.getBoundingClientRect().top
  const viewportTop = transcript ? transcript.getBoundingClientRect().top : 0
  const restore: GapVisibilityRestore = {
    transactionId: allocateRestoreTransactionId(),
    phase: 'waiting',
    messageId: anchor.messageId,
    top: rowTop,
    offsetFromViewportTop: rowTop - viewportTop,
    attempts: 0,
    ...(anchor.plan ? { plan: anchor.plan } : {}),
    ...(selected ? { selection: selected } : {}),
  }
  return {
    restore,
    restorationMessageIds: [anchor.messageId, ...(selected ? [selected.messageId] : [])],
    restorationPlan: anchor.plan ?? selected?.plan,
    restorationReport: selected?.report,
  }
}

export interface GapVisibilityRestoreEffectInput {
  readonly restore: GapVisibilityRestore | undefined
  readonly readingPositionLost: boolean | undefined
  readonly transcript: HTMLElement
  readonly rows: readonly ConversationTranscriptRow[]
  readonly messageRefs: ReadonlyMap<string, HTMLElement>
  readonly isFollowTail: () => boolean
  readonly isStillActive: (transactionId: number) => boolean
  readonly isViewportCommitted: (transcript: HTMLElement) => boolean
  readonly clearScrollGesture: () => void
  readonly clearGapRestore: () => void
  readonly onStripSelection: () => void
  readonly onFallbackToLatest: (shouldLoadLatest: boolean) => void
  readonly onSelectionRestored: (messageId: string) => void
  readonly scrollToIndexFenced: (
    index: number,
    scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
  ) => void
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
}

export function executeGapVisibilityRestoreEffect(
  input: GapVisibilityRestoreEffectInput,
): (() => void) | undefined {
  const {
    restore,
    readingPositionLost,
    transcript,
    rows,
    messageRefs,
    isFollowTail,
    isStillActive,
    isViewportCommitted,
    clearScrollGesture,
    clearGapRestore,
    onStripSelection,
    onFallbackToLatest,
    onSelectionRestored,
    scrollToIndexFenced,
    writeScrollTop,
  } = input
  if (!restore && !readingPositionLost) return undefined
  if (restore) {
    const startedAt = (restore.startedAt ??= performance.now())
    if (
      isFollowTail() ||
      restore.attempts >= GAP_RESTORE_MAX_ATTEMPTS ||
      performance.now() - startedAt > GAP_RESTORE_DEADLINE_MS
    ) {
      clearGapRestore()
      return undefined
    }
  }
  clearScrollGesture()

  // Arm a bounded self-expiring deadline timer strictly during the aligning phase so missing
  // plan/message targets never leave suppressForGapRestore stuck permanently.
  let deadlineTimer: ReturnType<typeof globalThis.setTimeout> | undefined
  const armDeadlineTimer = (): void => {
    if (!restore) return
    const startedAt = (restore.startedAt ??= performance.now())
    const remaining = Math.max(16, GAP_RESTORE_DEADLINE_MS - (performance.now() - startedAt))
    deadlineTimer = globalThis.setTimeout(() => {
      deadlineTimer = undefined
      if (isStillActive(restore.transactionId)) {
        clearGapRestore()
      }
    }, remaining)
  }
  const clearDeadlineTimer = (): void => {
    if (deadlineTimer !== undefined) {
      globalThis.clearTimeout(deadlineTimer)
      deadlineTimer = undefined
    }
  }

  const message = restore?.plan
    ? transcript
        .querySelector<HTMLElement>(`[data-pact-plan-run-id="${restore.plan.runId}"]`)
        ?.closest<HTMLElement>('.pact-review-card')
    : restore
      ? messageRefs.get(restore.messageId)
      : undefined
  if (restore?.plan && !message && !readingPositionLost) {
    armDeadlineTimer()
    return clearDeadlineTimer
  }
  if (restore && !message && !readingPositionLost) {
    const index = rows.findIndex((row) => row.message?.id === restore.messageId)
    if (index >= 0) {
      scrollToIndexFenced(index, { align: 'start' })
      armDeadlineTimer()
      return clearDeadlineTimer
    }
  }
  if (!message || readingPositionLost) {
    onFallbackToLatest(!readingPositionLost)
    return undefined
  }
  if (!restore) return undefined
  const selectionMessage = restore.selection?.messageId
    ? messageRefs.get(restore.selection.messageId)
    : message
  if (
    restore.selection?.messageId &&
    !selectionMessage &&
    !restore.selection.plan &&
    !restore.selection.report
  ) {
    const index = rows.findIndex((row) => row.message?.id === restore.selection!.messageId)
    if (index >= 0) {
      scrollToIndexFenced(index, { align: 'start' })
      armDeadlineTimer()
      return clearDeadlineTimer
    }
    onStripSelection()
    const currentSelection = window.getSelection()
    if (transcript.contains(currentSelection?.anchorNode ?? null))
      currentSelection?.removeAllRanges()
    return undefined
  }
  const alignMessageToViewport = (): void => {
    const actualOffset =
      message.getBoundingClientRect().top - transcript.getBoundingClientRect().top
    const delta = actualOffset - restore.offsetFromViewportTop
    if (Math.abs(delta) > 0.5) {
      writeScrollTop(transcript, transcript.scrollTop + delta)
    }
  }
  alignMessageToViewport()
  armDeadlineTimer()
  const content = restore.selection?.plan
    ? transcript.querySelector<HTMLElement>(
        `[data-pact-plan-run-id="${restore.selection.plan.runId}"] [data-pact-message-content]`,
      )
    : restore.selection?.report
      ? transcript.querySelector<HTMLElement>(
          `${reportSourceSelector(restore.selection.report)} [data-pact-message-content]`,
        )
      : selectionMessage?.querySelector<HTMLElement>('[data-pact-message-content]')
  let frame: number | undefined
  const retryOrExpire = (realign: boolean): void => {
    restore.attempts += 1
    const startedAt = (restore.startedAt ??= performance.now())
    if (
      restore.attempts >= GAP_RESTORE_MAX_ATTEMPTS ||
      performance.now() - startedAt > GAP_RESTORE_DEADLINE_MS
    ) {
      clearDeadlineTimer()
      clearGapRestore()
      return
    }
    if (realign && message.isConnected) {
      alignMessageToViewport()
    }
    frame = requestAnimationFrame(verify)
  }
  const verify = (): void => {
    frame = undefined
    if (!isStillActive(restore.transactionId)) {
      clearDeadlineTimer()
      return
    }
    if (isFollowTail()) {
      clearDeadlineTimer()
      clearGapRestore()
      return
    }
    const currentOffset =
      message.getBoundingClientRect().top - transcript.getBoundingClientRect().top
    if (
      !message.isConnected ||
      !isViewportCommitted(transcript) ||
      Math.abs(currentOffset - restore.offsetFromViewportTop) > 2
    ) {
      retryOrExpire(true)
      return
    }
    if (restore.selection) {
      if (
        !content?.isConnected ||
        !focusProjectionRange(content, restore.selection.startOffset, restore.selection.endOffset, {
          scroll: false,
          highlight: restore.selection.highlight ?? false,
        })
      ) {
        retryOrExpire(false)
        return
      }
      onSelectionRestored(restore.selection.messageId ?? restore.messageId)
    }
    clearDeadlineTimer()
    clearGapRestore()
  }
  frame = requestAnimationFrame(verify)
  return () => {
    clearDeadlineTimer()
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
