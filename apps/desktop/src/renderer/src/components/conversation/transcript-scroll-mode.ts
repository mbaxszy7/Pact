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
  resolveTranscriptAnchorElement,
  type LiveReadingAnchor,
  type PendingSlideCompensation,
  type TranscriptHeightCache,
  type VirtualItemGeometry,
  type VisibleReadingSource,
} from './transcript-scroll-engine'

export const GAP_RESTORE_MAX_ATTEMPTS = 8
export const GAP_RESTORE_DEADLINE_MS = 350

export interface PrependOlderAnchor {
  readonly messageId: string
  readonly rowKey?: string | undefined
  readonly top: number
  readonly capturedAtScrollTop: number
  readonly beforeDisplay: ConversationDisplayOrder
  readonly passes?: number | undefined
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
  readonly messageId: string
  readonly top: number
  startedAt?: number | undefined
  attempts: number
  readonly plan?: MessageCommentAnchor['plan']
  readonly report?: MessageCommentAnchor['report']
  readonly selection?: GapVisibilityRestoreSelection | undefined
}

export interface RequestedResponseTarget {
  readonly id: string
  readonly generation: number
  readonly pulse: boolean
  readonly exitHistoricalSource?: boolean | undefined
}

export type AnchorRestoreTransaction =
  | { readonly kind: 'window_slide'; readonly pending: PendingSlideCompensation }
  | { readonly kind: 'prepend_older'; readonly anchor: PrependOlderAnchor }
  | { readonly kind: 'gap_or_visibility'; readonly restore: GapVisibilityRestore }

/**
 * Explicit discriminated-union state machine replacing 8 scattered scroll-mode refs.
 * Exactly one mode owns scroll positioning at any instant:
 * - `follow_tail`: pinned to live bottom tail while streaming/resizing/appending.
 * - `reading`: detached at a historical or mid-transcript reading position.
 * - `anchor_restore`: single active compensation transaction (`window_slide`, `prepend_older`,
 *   or `gap_or_visibility`).
 * - `target_converge`: active jump-to-turn / saved-response / comment-navigation convergence.
 */
export type TranscriptScrollMode =
  | { readonly kind: 'follow_tail' }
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
      readonly generation: number
      readonly requestedResponse?: RequestedResponseTarget | undefined
      readonly activeRafId?: number | undefined
      readonly onSettled?: (() => void) | undefined
    }

export function createFollowTailMode(): TranscriptScrollMode {
  return { kind: 'follow_tail' }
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

export function createTargetConvergeMode(
  generation: number,
  options?: {
    readonly requestedResponse?: RequestedResponseTarget | undefined
    readonly activeRafId?: number | undefined
    readonly onSettled?: (() => void) | undefined
  },
): TranscriptScrollMode {
  return {
    kind: 'target_converge',
    generation,
    ...(options?.requestedResponse ? { requestedResponse: options.requestedResponse } : {}),
    ...(options?.activeRafId !== undefined ? { activeRafId: options.activeRafId } : {}),
    ...(options?.onSettled ? { onSettled: options.onSettled } : {}),
  }
}

export function isFollowTailMode(mode: TranscriptScrollMode): boolean {
  return mode.kind === 'follow_tail'
}

export function currentLiveAnchor(mode: TranscriptScrollMode): LiveReadingAnchor | undefined {
  if (mode.kind === 'reading' || mode.kind === 'anchor_restore') return mode.liveAnchor
  return undefined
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
    messageId: restore.messageId,
    top: restore.top,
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

export function getItemSizeSuppressionFlags(
  mode: TranscriptScrollMode,
  isPrependCommitting: boolean,
): {
  readonly stickToBottom: boolean
  readonly suppressForHomeKey: boolean
  readonly suppressForPendingSlide: boolean
  readonly suppressForPrependCommit: boolean
  readonly suppressForGapRestore: boolean
} {
  return {
    stickToBottom: mode.kind === 'follow_tail',
    suppressForHomeKey: mode.kind === 'reading' && mode.suppressAboveFoldForHomeKey,
    suppressForPendingSlide: mode.kind === 'anchor_restore' && mode.tx.kind === 'window_slide',
    suppressForPrependCommit:
      isPrependCommitting || (mode.kind === 'anchor_restore' && mode.tx.kind === 'prepend_older'),
    suppressForGapRestore: mode.kind === 'anchor_restore' && mode.tx.kind === 'gap_or_visibility',
  }
}

/**
 * Synchronously measures any newly mounted unmeasured `<li>` children before paint so both
 * `heightCache` and TanStack's `itemSizeCache` reflect true DOM heights prior to anchor math.
 */
export function measureUnmeasuredListChildren(
  list: HTMLElement,
  virtualizer: Virtualizer<HTMLElement, Element>,
  heightCache: TranscriptHeightCache,
  rowCount: number,
): void {
  for (const child of list.children) {
    if (!(child instanceof HTMLLIElement) || !child.dataset.pactRowKey) continue
    const rowKey = child.dataset.pactRowKey
    if (!virtualizer.itemSizeCache.has(rowKey)) {
      const measured =
        virtualizer.options.measureElement?.(child, undefined, virtualizer) ??
        child.getBoundingClientRect().height
      if (measured > 0) {
        heightCache.set(rowKey, measured)
        const idx = Number(child.dataset.index)
        if (Number.isFinite(idx) && idx >= 0 && idx < rowCount) {
          virtualizer.getTotalSize()
          virtualizer.resizeItem(idx, measured)
        }
      }
    }
  }
}

export interface WindowSlideRestorePassInput {
  readonly pending: PendingSlideCompensation
  readonly list: HTMLElement
  readonly transcript: HTMLElement
  readonly virtualizer: Virtualizer<HTMLElement, Element>
  readonly renderedVirtualRows: readonly VirtualItemGeometry[]
  readonly messageRefs: ReadonlyMap<string, HTMLElement>
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly onContinuePass: (nextPending: PendingSlideCompensation) => void
  readonly onFinish: () => void
  readonly isCurrentPending: (candidate: PendingSlideCompensation) => boolean
}

export function executeWindowSlideRestorePass(input: WindowSlideRestorePassInput): void {
  const {
    pending,
    list,
    transcript,
    virtualizer,
    renderedVirtualRows,
    messageRefs,
    writeScrollTop,
    onContinuePass,
    onFinish,
    isCurrentPending,
  } = input
  virtualizer.getTotalSize()
  const layoutSynced = areVirtualItemsLayoutSynced(
    renderedVirtualRows,
    virtualizer.getVirtualItems(),
  )
  const anchorEl =
    pending.rowKey || pending.messageId
      ? resolveTranscriptAnchorElement(messageRefs, list, pending.messageId, pending.rowKey)
      : undefined
  if (anchorEl) {
    const delta = anchorEl.getBoundingClientRect().top - pending.expectedClientTop
    if (Math.abs(delta) > 0.5) writeScrollTop(transcript, transcript.scrollTop + delta)
    const nextPasses = (pending.passes ?? 0) + 1
    if (layoutSynced || nextPasses >= 3) {
      onFinish()
    } else {
      const nextPending: PendingSlideCompensation = { ...pending, passes: nextPasses }
      onContinuePass(nextPending)
      requestAnimationFrame(() => {
        if (isCurrentPending(nextPending)) onFinish()
      })
    }
    return
  }
  onFinish()
  if (
    pending.fallbackTargetScrollTop !== undefined &&
    Math.abs(pending.fallbackTargetScrollTop - transcript.scrollTop) > 0.5
  ) {
    writeScrollTop(transcript, pending.fallbackTargetScrollTop)
  }
}

export interface PrependOlderRestorePassInput {
  readonly anchor: PrependOlderAnchor
  readonly latestLiveAnchor: LiveReadingAnchor | undefined
  readonly list: HTMLElement | null
  readonly transcript: HTMLElement | null
  readonly rows: readonly ConversationTranscriptRow[]
  readonly virtualizer: Virtualizer<HTMLElement, Element>
  readonly renderedVirtualRows: readonly VirtualItemGeometry[]
  readonly messageRefs: ReadonlyMap<string, HTMLElement>
  readonly writeScrollTop: (element: HTMLElement, nextTop: number) => void
  readonly scrollToIndexFenced: (
    index: number,
    scrollOptions?: { readonly align?: 'auto' | 'start' | 'center' | 'end' },
  ) => void
  readonly onContinuePass: (nextAnchor: PrependOlderAnchor) => void
  readonly onFinish: (captureFreshAnchor: boolean) => void
  readonly isCurrentAnchor: (candidate: PrependOlderAnchor) => boolean
}

export function executePrependOlderRestorePass(input: PrependOlderRestorePassInput): void {
  const {
    anchor,
    latestLiveAnchor,
    list,
    transcript,
    rows,
    virtualizer,
    renderedVirtualRows,
    messageRefs,
    writeScrollTop,
    scrollToIndexFenced,
    onContinuePass,
    onFinish,
    isCurrentAnchor,
  } = input
  if (!transcript) {
    onFinish(false)
    return
  }
  virtualizer.getTotalSize()
  const layoutSynced = areVirtualItemsLayoutSynced(
    renderedVirtualRows,
    virtualizer.getVirtualItems(),
  )
  const isInitialPass = (anchor.passes ?? 0) === 0
  const latestAnchor = isInitialPass ? latestLiveAnchor : undefined
  const latestElement = latestAnchor
    ? resolveTranscriptAnchorElement(messageRefs, list, latestAnchor.messageId, latestAnchor.rowKey)
    : undefined
  const lockedElement = resolveTranscriptAnchorElement(
    messageRefs,
    list,
    anchor.messageId,
    anchor.rowKey,
  )
  const targetElement = latestElement ?? lockedElement
  const expectedTop =
    latestElement && latestAnchor
      ? latestAnchor.clientTop - (transcript.scrollTop - latestAnchor.capturedAtScrollTop)
      : isInitialPass
        ? anchor.top - (transcript.scrollTop - anchor.capturedAtScrollTop)
        : anchor.top
  if (!targetElement) {
    const index = rows.findIndex(
      (row) =>
        (latestAnchor?.rowKey != null && row.key === latestAnchor.rowKey) ||
        (anchor.rowKey != null && row.key === anchor.rowKey) ||
        row.message?.id === anchor.messageId,
    )
    if (index >= 0) scrollToIndexFenced(index, { align: 'start' })
    onFinish(false)
    return
  }
  const delta = targetElement.getBoundingClientRect().top - expectedTop
  if (Math.abs(delta) > 0.5) writeScrollTop(transcript, transcript.scrollTop + delta)
  const nextPasses = (anchor.passes ?? 0) + 1
  if (layoutSynced || nextPasses >= 3) {
    onFinish(true)
  } else {
    const nextAnchor: PrependOlderAnchor = {
      ...anchor,
      messageId:
        latestElement && latestAnchor?.messageId ? latestAnchor.messageId : anchor.messageId,
      rowKey: latestElement && latestAnchor?.rowKey ? latestAnchor.rowKey : anchor.rowKey,
      top: expectedTop,
      passes: nextPasses,
    }
    onContinuePass(nextAnchor)
    requestAnimationFrame(() => {
      if (isCurrentAnchor(nextAnchor)) onFinish(false)
    })
  }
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
  const restore: GapVisibilityRestore = {
    messageId: anchor.messageId,
    top: row.getBoundingClientRect().top,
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
  readonly isStillActive: (candidate: GapVisibilityRestore) => boolean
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
  const message = restore?.plan
    ? transcript
        .querySelector<HTMLElement>(`[data-pact-plan-run-id="${restore.plan.runId}"]`)
        ?.closest<HTMLElement>('.pact-review-card')
    : restore
      ? messageRefs.get(restore.messageId)
      : undefined
  if (restore?.plan && !message && !readingPositionLost) return undefined
  if (restore && !message && !readingPositionLost) {
    const index = rows.findIndex((row) => row.message?.id === restore.messageId)
    if (index >= 0) {
      scrollToIndexFenced(index, { align: 'start' })
      return undefined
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
      return undefined
    }
    onStripSelection()
    const currentSelection = window.getSelection()
    if (transcript.contains(currentSelection?.anchorNode ?? null))
      currentSelection?.removeAllRanges()
    return undefined
  }
  writeScrollTop(
    transcript,
    transcript.scrollTop + message.getBoundingClientRect().top - restore.top,
  )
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
      clearGapRestore()
      return
    }
    if (realign && message.isConnected) {
      writeScrollTop(
        transcript,
        transcript.scrollTop + message.getBoundingClientRect().top - restore.top,
      )
    }
    frame = requestAnimationFrame(verify)
  }
  const verify = (): void => {
    frame = undefined
    if (!isStillActive(restore)) return
    if (isFollowTail()) {
      clearGapRestore()
      return
    }
    if (
      !message.isConnected ||
      !isViewportCommitted(transcript) ||
      Math.abs(message.getBoundingClientRect().top - restore.top) > 2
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
    clearGapRestore()
  }
  frame = requestAnimationFrame(verify)
  return () => {
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}
