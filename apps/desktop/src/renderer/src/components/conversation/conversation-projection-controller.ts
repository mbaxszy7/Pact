import type {
  ConversationPage,
  ConversationPatch,
  NativePermissionRequest,
  RuntimeAgentId,
} from '@pact/contracts'

import {
  CONVERSATION_EXPAND_BYTES,
  CONVERSATION_STREAM_BATCH_BYTES,
  CONVERSATION_STREAM_BATCH_ITEMS,
  NATIVE_PERMISSION_REQUESTS,
  NATIVE_PERMISSION_TIMEOUT_MS,
  nativeInputValuesSchema,
} from '@pact/contracts'

import { RpcError, unwrapRpcResult } from '../../rpc-result'
import {
  advanceObservationFloor,
  advanceSkippedNewerFloor,
  applyActivityReadingWindowUpdate,
  applyPatchRemovedMessageSequences,
  buildHistoryPageRequest,
  canReuseActiveLatestRead,
  canStashWarmWindowEntry,
  clearCompletedManualActivitySegments,
  clearReachedFloor,
  collectActiveActivityTargets,
  currentExplicitAroundTargetId,
  enqueuePendingActivityLoad,
  evaluateConversationPageRecovery,
  hasExplicitAroundNavigation,
  INITIAL_SYNC_TIMEOUT_MS,
  isBeforeObservationFloor,
  liveNativeDraft,
  pageCoversSkippedSequence,
  pruneExpiredNativeInputDrafts,
  prunePendingHydrationSet,
  pruneRemovedMessageSequences,
  queuePendingPageNavigation,
  readActivityBody,
  readDraftComments,
  readRunArtifactsPage,
  readSentComments,
  reconcilePendingActivityLoads,
  resolveGapRecoveryBudget,
  resolveHistoryConflictAnchorId,
  resolveLatestCompleteAssistantSequence,
  resolveReadablePatchAssistantSequence,
  retainLiveNativeInputDrafts,
  takeNextPendingActivityLoad,
  updatePendingHydrationOnReadingChange,
  type ActiveInitialReadOwner,
  type ActivePageRead,
  type CancelNavigationOptions,
  type ConversationProjectionCallbacks,
  type ConversationProjectionControllerOptions,
  type ConversationProjectionSnapshot,
  type ConversationReadTransport,
  type GapRecoveryBudget,
  type HistoryPageDirection,
  type InitialPatchBuffer,
  type NativeInputDraft,
  type ObservationFloor,
  type PendingPageNavigation,
  type SelectSessionOptions,
  type SkippedNewerPatchFloor,
} from './conversation-draft-helpers'
import {
  activitySegmentKey,
  closeRunArtifacts as closeWindowRunArtifacts,
  collectRetainedActivityRunIds,
  conversationWindowEndOrder,
  conversationWindowStartOrder,
  DEFAULT_MAX_WARM_WINDOW_BYTES,
  mergeActivityPage,
  mergeConversationPatch,
  mergeMessagePage,
  mergeRunArtifactPage,
  mergeSentComments,
  nativeInputRequests,
  WarmWindowCache,
  windowFromPage,
  withCommentError,
  type ActivityBodySource,
  type ConversationWindow,
  type ExpandedActivityBody,
} from './conversation-window'

export type {
  CancelNavigationOptions,
  ConversationProjectionCallbacks,
  ConversationProjectionControllerOptions,
  ConversationProjectionSnapshot,
  ConversationReadTransport,
}

const EMPTY_REMOVED_MESSAGES: ReadonlyMap<string, number> = new Map()

// Renderer initial/resume owner: <= 64 early Patches / 1 MiB (docs/technical-foundation.md).
const EARLY_PATCH_BUFFER_BYTES = CONVERSATION_STREAM_BATCH_BYTES

const patchTextEncoder = new TextEncoder()

const DEFAULT_CONVERSATION_READ_TRANSPORT: ConversationReadTransport = {
  getConversation: (input) => window.pact.getConversation(input),
  setConversationInterest: (sessionId, generation) =>
    typeof window !== 'undefined' && typeof window.pact?.setConversationInterest === 'function'
      ? window.pact.setConversationInterest(sessionId, generation)
      : Promise.resolve({ ok: true, value: { ready: true } }),
  markSessionRead: (input) => window.pact.markSessionRead(input),
  onConversationChanged: (listener) => window.pact.onConversationChanged(listener),
}

/**
 * Pure TypeScript synchronization and projection controller for a single selected
 * conversation stream.
 *
 * Preserves Pact's four orthogonal clocks (`observation.{incarnation,sequence}`,
 * `contentRevision`/`detailRevision`, `introducedAt`, `bodyResyncObservation`),
 * immediate header application on sequence gaps with body-only invalidation,
 * strict separation of ordinary reading anchors vs `historicalSource` Comment jumps,
 * bounded 3-attempt / 30s `CONFLICT` recovery, and explicit per-session interest checks.
 */
export class ConversationProjectionController {
  private sessionId: string | undefined
  private scopeKey: string | undefined
  private visible: boolean
  private projectionActive: boolean
  private readonly transport: ConversationReadTransport
  private readonly now: () => number
  private readonly perfNow: () => number
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void
  private readonly warmWindows: WarmWindowCache
  private windowRestoredFromWarm = false
  private warmWindowVerified = true
  private windowCachedAt: number | undefined
  private suppressStashForSessionId: string | undefined
  private hiddenStaleSessionId: string | undefined
  private warmGapFloor: ObservationFloor | undefined
  private warmGapResyncGeneration: number | undefined
  private warmDestructiveSequence: ObservationFloor | undefined
  private skippedNewerPatch: SkippedNewerPatchFloor | undefined
  private removedMessageSequences: ReadonlyMap<string, number> = EMPTY_REMOVED_MESSAGES
  private removedMessagesVersion = 0
  private activePageRead: ActivePageRead | undefined
  private failedExplicitAround:
    | { readonly messageId: string; readonly navigationGeneration: number }
    | undefined
  private afterDisplayUnsupportedScopeKey: string | undefined
  private callbacks: ConversationProjectionCallbacks

  private window: ConversationWindow | undefined
  private readingMessageId: string | undefined
  private readingPositionLost = false
  private readPending = true
  private loadingPage = false
  private loadingActivityKey: string | undefined
  private draftLimitExceeded = false
  private draftPageAfter: number | undefined
  private draftHasMore = false
  private draftHasEarlier = false
  private draftError = false
  private draftsReadyRevision: number | undefined
  private draftReloadToken = 0
  private commentReloadToken = 0
  private expandedActivityBody: ExpandedActivityBody | undefined
  private commentPages: Record<string, { hasMore: boolean; hasEarlier: boolean }> = {}
  private loadingCommentsFor: string | undefined
  private pageError: string | undefined
  private pageErrorKey: string | undefined
  private activityError:
    | { key: string; runId: string; segmentOrdinal: number; message: string }
    | undefined
  private historyResyncToken = 0
  private gapRecoveryPending = false
  private gapRecoveryActive = false
  private gapRecoveryExhausted = false
  private gapRecoveryBudget: GapRecoveryBudget | undefined
  private loadingArtifacts:
    | { userMessageId: string; agentId: RuntimeAgentId; roleId?: string }
    | undefined
  private artifactError:
    | {
        userMessageId: string
        agentId: RuntimeAgentId
        roleId?: string
        message: string
        before?: { createdAt: string; id: string } | undefined
      }
    | undefined
  private nativeInputDrafts: Record<string, NativeInputDraft> = {}

  private requestGeneration = 0
  private navigationGeneration = 0
  private resyncGeneration = 0
  private latestResyncObservation: ObservationFloor | undefined
  private resyncHasIncarnationMismatch = false
  private interestGeneration = 0
  private bodyRequestGeneration = 0
  private activeBodyReads = 0
  private pageInFlight = false
  private pendingAroundMessage: PendingPageNavigation | undefined
  private activityInFlight: string | undefined
  private activityTransportOwnerId = 0
  private pendingActivityLoads: Array<{
    readonly key: string
    readonly runId: string
    readonly segmentOrdinal: number
    readonly automatic: boolean
  }> = []
  private readonly pendingHydrationRunIds = new Set<string>()
  private activityRequestId = 0
  private artifactRequest: AbortController | undefined
  private initialPatches: InitialPatchBuffer | undefined
  private activeInitialRead: ActiveInitialReadOwner | undefined
  private lastContextLimitRunId: string | undefined
  private markedRead: { sessionId: string; sequence: number } | undefined
  private confirmedRead: { sessionId: string; sequence: number; hasUnread: boolean } | undefined
  private readonly commentReadOwner: {
    pending: boolean
    desired?: { messageId: string; first: boolean } | undefined
  } = { pending: false }

  private activeDraftFetch: { cancelled: boolean } | undefined
  private lastDraftFetchKey: string | undefined
  private activeCommentBatch: { cancelled: boolean } | undefined
  private failedCommentBatchKey: string | undefined
  private lastAppliedInitialPage:
    | { page: ConversationPage; dataUpdatedAt: number; sessionId: string }
    | undefined
  private lastActivityRestoreKey: string | undefined
  private nativeDraftExpiryTimer: ReturnType<typeof setTimeout> | undefined
  private unsubscribeChanged: (() => void) | undefined
  private disposed = false

  private readonly listeners = new Set<() => void>()
  private snapshot: ConversationProjectionSnapshot

  constructor(options: ConversationProjectionControllerOptions) {
    this.sessionId = options.sessionId
    this.scopeKey = options.scopeKey
    this.visible = options.visible ?? true
    this.projectionActive = options.projectionActive ?? this.visible
    this.transport = options.transport ?? DEFAULT_CONVERSATION_READ_TRANSPORT
    this.now = options.now ?? (() => Date.now())
    this.perfNow = options.perfNow ?? (options.now ? options.now : () => performance.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id))
    this.warmWindows = new WarmWindowCache(
      Math.max(0, options.maxWarmWindows ?? 0),
      Math.max(64 * 1024, options.maxWarmWindowBytes ?? DEFAULT_MAX_WARM_WINDOW_BYTES),
      this.now,
    )
    this.callbacks = {
      onNotice: options.onNotice,
      onErrorNotice: options.onErrorNotice,
      onSessionRead: options.onSessionRead,
      onCatalogSessionPatch: options.onCatalogSessionPatch,
      onCatalogSessionRead: options.onCatalogSessionRead,
      onAcknowledgePatch: options.onAcknowledgePatch,
      onReceivedInputIds: options.onReceivedInputIds,
      onWindowCommitted: options.onWindowCommitted,
      canStashWarmWindow: options.canStashWarmWindow,
      disableAutoInterest: options.disableAutoInterest,
      ensureSessionInterest: options.ensureSessionInterest,
      getInterestFailureCode: options.getInterestFailureCode,
      waitForInterest: options.waitForInterest,
    }
    this.snapshot = this.buildSnapshot()
  }

  private static canFallbackToLatest(
    aroundMessageId: string | undefined,
    historicalSource: boolean,
    alreadyFellBack: boolean,
  ): boolean {
    return Boolean(aroundMessageId && !historicalSource && !alreadyFellBack)
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): ConversationProjectionSnapshot => this.snapshot

  updateCallbacks(callbacks: ConversationProjectionCallbacks): void {
    this.callbacks = callbacks
  }

  startListening(): void {
    this.disposed = false
    if (this.unsubscribeChanged) return
    this.unsubscribeChanged = this.transport.onConversationChanged((patch) => {
      this.handleIncomingEvent(patch)
    })
  }

  stopListening(): void {
    this.unsubscribeChanged?.()
    this.unsubscribeChanged = undefined
  }

  getSessionId(): string | undefined {
    return this.sessionId
  }
  getWindow(): ConversationWindow | undefined {
    return this.window
  }
  isProjectionActive(): boolean {
    return this.projectionActive
  }
  isVisible(): boolean {
    return this.visible
  }

  setVisibility(visible: boolean, projectionActive: boolean): void {
    const wasVisible = this.visible
    const wasProjectionActive = this.projectionActive
    this.visible = visible
    this.projectionActive = projectionActive
    if (!projectionActive && wasProjectionActive) {
      this.cancelActiveDraftFetch()
      this.lastDraftFetchKey = undefined
    }
    if (!visible && wasVisible) {
      this.cancelActiveCommentBatch()
      this.failedCommentBatchKey = undefined
      this.lastActivityRestoreKey = undefined
    }
    if (projectionActive) this.syncDraftsLoad()
    if (visible) {
      this.syncCommentsLoad()
      if (!wasVisible && projectionActive && this.sessionId) {
        if (
          this.lastAppliedInitialPage &&
          this.lastAppliedInitialPage.sessionId === this.sessionId &&
          this.lastAppliedInitialPage.page.scope === 'messages'
        ) {
          this.restoreInitialActivitiesIfVisible(
            this.lastAppliedInitialPage.page,
            this.lastAppliedInitialPage.dataUpdatedAt,
          )
        }
        if (this.window?.view.sessionId === this.sessionId) {
          void this.markSelectedRead(
            this.sessionId,
            this.latestObservedCompleteAssistantSequence(this.window),
          )
        }
      }
    }
  }

  evictWarmWindows(scope?: {
    readonly sessionId?: string | undefined
    readonly projectId?: string | undefined
  }): void {
    if (!scope || scope.projectId || !scope.sessionId) {
      this.warmWindows.clear()
      this.suppressStashForSessionId = this.sessionId
      return
    }
    this.warmWindows.delete(scope.sessionId)
    if (scope.sessionId === this.sessionId) {
      this.suppressStashForSessionId = this.sessionId
    }
  }

  selectSession(nextSessionId: string | undefined, options?: SelectSessionOptions): void {
    const forceReset =
      Boolean(options?.forceReset) ||
      (options?.scopeKey !== undefined && options.scopeKey !== this.scopeKey)
    if (nextSessionId === this.sessionId && !forceReset) return
    const previousSessionId = this.sessionId
    const outgoing = this.window
    const canStashOutgoing = canStashWarmWindowEntry({
      sessionId: previousSessionId,
      window: outgoing,
      forceReset,
      preserveOutgoing: options?.preserveOutgoing !== false,
      suppressStashForSessionId: this.suppressStashForSessionId,
      hiddenStaleSessionId: this.hiddenStaleSessionId,
      warmWindowVerified: this.warmWindowVerified,
      gapRecoveryPending: this.gapRecoveryPending,
      readingPositionLost: this.readingPositionLost,
      pageError: this.pageError,
      warmGapFloor: this.warmGapFloor,
      warmDestructiveSequence: this.warmDestructiveSequence,
      skippedNewerPatch: this.skippedNewerPatch,
      policy: this.callbacks.canStashWarmWindow,
    })
    this.suppressStashForSessionId = undefined
    this.hiddenStaleSessionId = undefined
    if (forceReset) {
      this.warmWindows.clear()
      this.markedRead = undefined
      this.confirmedRead = undefined
      if (options?.scopeKey !== undefined) this.scopeKey = options.scopeKey
    } else if (canStashOutgoing && previousSessionId && outgoing) {
      this.warmWindows.set(previousSessionId, outgoing, this.windowCachedAt ?? this.now())
    }
    this.sessionId = nextSessionId
    if (forceReset || this.initialPatches?.sessionId !== nextSessionId) {
      this.cancelActiveInitialRead()
      this.clearInitialPatches()
    }
    this.requestGeneration += 1
    this.navigationGeneration += 1
    this.artifactRequest?.abort()
    this.artifactRequest = undefined
    this.cancelActiveDraftFetch()
    this.cancelActiveCommentBatch()
    this.lastDraftFetchKey = undefined
    this.failedCommentBatchKey = undefined
    this.lastAppliedInitialPage = undefined
    this.lastActivityRestoreKey = undefined
    this.loadingArtifacts = undefined
    this.artifactError = undefined
    if (nextSessionId && options?.restoreWarm === false) this.warmWindows.delete(nextSessionId)
    const restoredWarm =
      !forceReset && nextSessionId && options?.restoreWarm !== false
        ? this.warmWindows.take(nextSessionId)
        : undefined
    this.window = restoredWarm?.window
    this.readingMessageId = undefined
    this.readingPositionLost = false
    this.readPending = !restoredWarm
    this.windowRestoredFromWarm = Boolean(restoredWarm)
    this.warmWindowVerified = !restoredWarm
    this.windowCachedAt = restoredWarm?.cachedAt
    this.warmGapFloor = undefined
    this.warmGapResyncGeneration = undefined
    this.latestResyncObservation = undefined
    this.resyncHasIncarnationMismatch = false
    this.warmDestructiveSequence = undefined
    this.skippedNewerPatch = undefined
    this.removedMessageSequences = EMPTY_REMOVED_MESSAGES
    this.removedMessagesVersion = 0
    this.activePageRead = undefined
    this.failedExplicitAround = undefined
    this.afterDisplayUnsupportedScopeKey = undefined
    this.clearNativeInputDraftsInternal()
    this.loadingPage = false
    this.loadingActivityKey = undefined
    this.draftLimitExceeded = false
    this.draftPageAfter = undefined
    this.draftHasMore = false
    this.draftHasEarlier = false
    this.commentPages = {}
    this.loadingCommentsFor = undefined
    this.commentReadOwner.desired = undefined
    this.draftError = false
    this.expandedActivityBody = undefined
    this.bodyRequestGeneration += 1
    this.draftsReadyRevision = undefined
    this.pageError = undefined
    this.activityError = undefined
    this.historyResyncToken = 0
    this.gapRecoveryPending = false
    this.gapRecoveryActive = false
    this.gapRecoveryExhausted = false
    this.gapRecoveryBudget = undefined
    this.pageInFlight = false
    this.pendingAroundMessage = undefined
    // Keep physical `activityInFlight` transport slot owned until the in-flight RPC settles in `finally`.
    this.pendingActivityLoads = []
    this.pendingHydrationRunIds.clear()
    this.activityRequestId += 1
    this.emit()
  }

  deactivate(): void {
    this.cancelActiveInitialRead()
    this.clearInitialPatches()
    this.requestGeneration += 1
    this.navigationGeneration += 1
    this.artifactRequest?.abort()
    this.artifactRequest = undefined
    this.cancelActiveDraftFetch()
    this.cancelActiveCommentBatch()
    this.lastDraftFetchKey = undefined
    this.failedCommentBatchKey = undefined
    this.lastActivityRestoreKey = undefined
    this.loadingArtifacts = undefined
    this.activityRequestId += 1
    this.bodyRequestGeneration += 1
    if (this.expandedActivityBody?.loading) this.expandedActivityBody = undefined
    this.activePageRead = undefined
    this.failedExplicitAround = undefined
    this.afterDisplayUnsupportedScopeKey = undefined
    this.pageInFlight = false
    this.gapRecoveryActive = false
    this.gapRecoveryExhausted = false
    this.gapRecoveryBudget = undefined
    // Keep physical `activityInFlight` transport slot owned until the in-flight RPC settles in `finally`.
    this.pendingActivityLoads = []
    this.pendingHydrationRunIds.clear()
    this.pendingAroundMessage = undefined
    this.loadingPage = false
    this.readPending = true
    this.loadingActivityKey = undefined
    this.emit()
    if (!this.callbacks.disableAutoInterest) {
      void this.transport
        .setConversationInterest(null, ++this.interestGeneration)
        .catch(() => undefined)
    }
  }

  /**
   * Executes the bounded initial message read for the current session: establishes
   * conversation interest first, retains early live patches during the round-trip,
   * and falls back once to latest only for disposable ordinary reading anchors
   * (never for pinned `historicalSource` Comment targets).
   */
  async executeInitialRead(signal?: AbortSignal): Promise<ConversationPage> {
    this.cancelActiveInitialRead()
    const targetSessionId = this.sessionId
    const generation = ++this.interestGeneration
    const startedIncarnation =
      this.window && this.window.view.sessionId === targetSessionId
        ? this.window.view.observation.incarnation
        : undefined
    const startedNavigationGeneration = this.navigationGeneration
    const aroundMessageId = this.readingMessageId
    const historicalSource = Boolean(
      aroundMessageId && this.window?.sourceMessageId === aroundMessageId,
    )
    this.clearInitialPatches()
    const initialBuffer: InitialPatchBuffer = {
      sessionId: targetSessionId ?? '',
      generation,
      startedIncarnation,
      startedNavigationGeneration,
      aroundMessageId,
      patches: [],
      bytes: 0,
      overflow: false,
      deadline: this.perfNow() + INITIAL_SYNC_TIMEOUT_MS,
      receivedAt: undefined,
      resyncGeneration: this.resyncGeneration,
    }
    initialBuffer.expiryTimer = this.setTimeoutFn(() => {
      if (this.initialPatches === initialBuffer) {
        initialBuffer.overflow = true
        initialBuffer.patches = []
        initialBuffer.bytes = 0
        initialBuffer.expiryTimer = undefined
      }
    }, INITIAL_SYNC_TIMEOUT_MS)
    this.initialPatches = initialBuffer
    const hasSameSessionResident = Boolean(
      this.window && this.window.view.sessionId === targetSessionId,
    )
    this.readPending = !hasSameSessionResident
    if (
      !this.gapRecoveryActive &&
      !(hasSameSessionResident && this.gapRecoveryPending && this.gapRecoveryExhausted)
    ) {
      this.gapRecoveryExhausted = false
      this.gapRecoveryBudget = undefined
    }
    this.emit()

    let expired = false
    let cancelled = false
    let rejectStopped!: (reason: unknown) => void
    const stopped = new Promise<never>((_resolve, reject) => {
      rejectStopped = reject
    })
    const abortCancel = (): void => {
      if (cancelled || expired) return
      cancelled = true
      rejectStopped(new DOMException('Conversation read cancelled.', 'AbortError'))
    }
    const timer = this.setTimeoutFn(() => {
      if (cancelled || expired) return
      expired = true
      rejectStopped(
        new RpcError({
          code: 'TIMEOUT',
          message: 'Reading messages timed out. Try again.',
          messageKey: 'conversation.error.read_timeout',
        }),
      )
    }, INITIAL_SYNC_TIMEOUT_MS)
    const owner: ActiveInitialReadOwner = { generation, cancel: abortCancel, timer }
    this.activeInitialRead = owner
    if (signal) {
      if (signal.aborted) abortCancel()
      else signal.addEventListener('abort', abortCancel, { once: true })
    }

    const checkCurrent = (): void => {
      signal?.throwIfAborted()
      if (
        this.disposed ||
        cancelled ||
        expired ||
        !this.projectionActive ||
        this.initialPatches?.generation !== generation
      ) {
        throw new DOMException('Conversation read cancelled.', 'AbortError')
      }
    }

    const read = async (): Promise<ConversationPage> => {
      checkCurrent()
      if (!this.callbacks.disableAutoInterest) {
        unwrapRpcResult(
          await this.transport.setConversationInterest(targetSessionId ?? null, generation),
        )
      } else if (this.callbacks.ensureSessionInterest) {
        if (!(await this.callbacks.ensureSessionInterest(targetSessionId ?? ''))) {
          throw new RpcError({
            code: this.callbacks.getInterestFailureCode?.(targetSessionId) ?? 'INTERNAL',
            message: 'Could not subscribe to active sessions.',
            messageKey: 'conversation.error.subscribe_failed',
          })
        }
      } else if (this.callbacks.waitForInterest) {
        if (!(await this.callbacks.waitForInterest())) {
          throw new RpcError({
            code: this.callbacks.getInterestFailureCode?.(targetSessionId) ?? 'INTERNAL',
            message: 'Could not subscribe to active sessions.',
            messageKey: 'conversation.error.subscribe_failed',
          })
        }
      }
      checkCurrent()
      let result = await this.transport.getConversation({
        sessionId: targetSessionId ?? '',
        scope: 'messages',
        ...(aroundMessageId
          ? {
              aroundMessageId,
              includeHistoricalSource: historicalSource,
            }
          : {}),
      })
      checkCurrent()
      if (
        !result.ok &&
        this.navigationGeneration === startedNavigationGeneration &&
        ConversationProjectionController.canFallbackToLatest(
          aroundMessageId,
          historicalSource,
          false,
        )
      ) {
        // Recovery of a disposable reading position may fall back once. This
        // is a read, never an Agent retry or a replacement Comment target.
        this.readingMessageId = undefined
        this.readingPositionLost = true
        this.emit()
        result = await this.transport.getConversation({
          sessionId: targetSessionId ?? '',
          scope: 'messages',
        })
        checkCurrent()
      }
      const page = unwrapRpcResult(result)
      if (this.initialPatches?.generation === generation) {
        this.initialPatches.receivedAt = this.now()
      }
      return page
    }

    try {
      return await Promise.race([read(), stopped])
    } catch (error) {
      if (this.initialPatches?.generation === generation) {
        this.clearInitialPatches()
        if (this.windowRestoredFromWarm) {
          this.windowRestoredFromWarm = false
          this.emit()
        }
      }
      throw error
    } finally {
      if (owner.timer !== undefined) {
        this.clearTimeoutFn(owner.timer)
        owner.timer = undefined
      }
      if (this.activeInitialRead === owner) this.activeInitialRead = undefined
      if (signal) signal.removeEventListener('abort', abortCancel)
    }
  }

  /**
   * Standalone pure-TS entry point combining `executeInitialRead` + `applyInitialPage`
   * for deterministic non-React callers and unit tests.
   */
  async loadInitial(signal?: AbortSignal): Promise<ConversationPage> {
    const page = await this.executeInitialRead(signal)
    const updatedAt = this.now()
    this.applyInitialPage(page, updatedAt)
    return page
  }

  applyInitialPage(page: ConversationPage | undefined, dataUpdatedAt: number): void {
    if (this.disposed || !page || page.scope !== 'messages') return
    if (page.header.receivedInputIds?.length) {
      this.callbacks.onReceivedInputIds?.(page.sessionId, page.header.receivedInputIds)
    }
    if (!this.projectionActive || page.sessionId !== this.sessionId) return
    if (
      this.initialPatches &&
      (this.initialPatches.receivedAt === undefined ||
        dataUpdatedAt < this.initialPatches.receivedAt)
    ) {
      return
    }
    const alreadyApplied =
      this.lastAppliedInitialPage?.page === page &&
      this.lastAppliedInitialPage.dataUpdatedAt === dataUpdatedAt &&
      this.lastAppliedInitialPage.sessionId === this.sessionId
    if (!alreadyApplied) {
      const current = this.window
      const pending =
        this.initialPatches?.sessionId === this.sessionId ? this.initialPatches : undefined
      // Reject a stale initial page if another read path (e.g. CONFLICT recovery) already installed a newer incarnation.
      if (
        current &&
        current.view.sessionId === page.sessionId &&
        pending?.startedIncarnation !== undefined &&
        current.view.observation.incarnation !== pending.startedIncarnation &&
        current.view.observation.incarnation !== page.observation.incarnation
      ) {
        this.clearInitialPatches()
        this.readPending = false
        this.windowRestoredFromWarm = false
        this.emit()
        return
      }
      if (
        pending &&
        current &&
        current.view.sessionId === this.sessionId &&
        pending.startedNavigationGeneration !== this.navigationGeneration
      ) {
        // A newer explicit navigation (e.g. Jump to latest or Comment jump) superseded this
        // initial/reconnect read (anchored or unanchored); drop it even if observation matches.
        this.clearInitialPatches()
        this.readPending = false
        this.windowRestoredFromWarm = false
        this.emit()
        return
      }
      this.lastAppliedInitialPage = { page, dataUpdatedAt, sessionId: this.sessionId }
      if (
        current &&
        current.view.sessionId === page.sessionId &&
        current.view.observation.incarnation === page.observation.incarnation &&
        (isBeforeObservationFloor(this.warmDestructiveSequence, page.observation) ||
          isBeforeObservationFloor(this.skippedNewerPatch, page.observation))
      ) {
        // Never merge an older page over a newer applied deletion; request bounded resync instead.
        this.clearInitialPatches()
        this.readPending = false
        this.windowRestoredFromWarm = false
        this.scheduleGapRecovery()
        return
      }
      const preMergeResident =
        current && current.view.sessionId === this.sessionId ? current : undefined
      const hadGapRecoveryPendingBeforeMerge = this.gapRecoveryPending
      const next = preMergeResident
        ? mergeMessagePage(
            preMergeResident,
            page,
            this.readingMessageId &&
              preMergeResident.view.observation.incarnation === page.observation.incarnation
              ? 'older'
              : 'around',
          )
        : windowFromPage(page)
      if (!next) return
      if (current && current.view.observation.incarnation !== next.view.observation.incarnation) {
        this.resetForIncarnationChange()
      } else {
        this.pruneRemovedFromPage(page)
      }
      const hadWarmGap = Boolean(this.warmGapFloor)
      const warmGapStillUnresolved = Boolean(
        this.warmGapFloor &&
        (this.warmGapFloor.incarnation !== page.observation.incarnation ||
          page.observation.sequence < this.warmGapFloor.sequence),
      )
      const warmGapCovered =
        hadWarmGap &&
        !warmGapStillUnresolved &&
        this.warmGapResyncGeneration === this.resyncGeneration
      const initialRecovery = this.evaluatePageRecovery(
        preMergeResident,
        page,
        next,
        pending ? pending.resyncGeneration : this.resyncGeneration,
        warmGapStillUnresolved,
        {
          allowWarmGapCovered: warmGapCovered,
          hadGapRecoveryPending: hadGapRecoveryPendingBeforeMerge,
        },
      )
      this.warmGapFloor = warmGapStillUnresolved ? this.warmGapFloor : undefined
      if (!warmGapStillUnresolved) this.warmGapResyncGeneration = undefined
      this.warmDestructiveSequence = clearReachedFloor(
        this.warmDestructiveSequence,
        page.observation,
      )
      if (!next.hasNewer && !isBeforeObservationFloor(this.skippedNewerPatch, page.observation)) {
        this.skippedNewerPatch = undefined
      }
      this.readPending = false
      this.windowRestoredFromWarm = false
      this.warmWindowVerified =
        !warmGapStillUnresolved &&
        initialRecovery.pageCoversRecovery &&
        !Object.values(next.messageMeta).some((meta) => meta.bodyResync)
      if (this.warmWindowVerified) this.hiddenStaleSessionId = undefined
      this.windowCachedAt = this.now()
      this.failedCommentBatchKey = undefined
      this.commitWindow(next)
      if (!pending || pending.patches.length === 0) {
        this.callbacks.onCatalogSessionPatch?.(next.view.session)
      }
      if (pending) {
        const bufferExpired = !pending.overflow && this.perfNow() >= pending.deadline
        const overflowed = pending.overflow || bufferExpired
        const queuedPatches = overflowed ? [] : pending.patches
        this.clearInitialPatches()
        // Replay buffered patches into the window only; external receipts and catalog notifications
        // were already dispatched once when each patch arrived.
        for (const patch of queuedPatches) this.applyPatchToProjection(patch)
        const postReplayRecovery = this.evaluatePageRecovery(
          preMergeResident,
          page,
          this.window ?? next,
          pending.resyncGeneration,
          warmGapStillUnresolved,
          {
            allowWarmGapCovered: warmGapCovered,
            hadGapRecoveryPending: hadGapRecoveryPendingBeforeMerge || this.gapRecoveryPending,
          },
        )
        if (overflowed || warmGapStillUnresolved) {
          this.warmWindowVerified = false
          this.scheduleGapRecovery()
        } else if (postReplayRecovery.recovered) {
          this.warmWindowVerified = true
          this.hiddenStaleSessionId = undefined
          if (this.gapRecoveryPending || this.gapRecoveryExhausted) {
            this.gapRecoveryPending = false
            this.gapRecoveryExhausted = false
            this.gapRecoveryBudget = undefined
            this.latestResyncObservation = undefined
            this.resyncHasIncarnationMismatch = false
            this.emit()
          }
        } else {
          // A hidden gap may already have consumed the View token. Reuse its
          // recovery owner only when the resumed page has not repaired the gap.
          this.warmWindowVerified = false
          this.scheduleGapRecovery()
        }
      } else if (!initialRecovery.pageCoversRecovery) {
        this.warmWindowVerified = false
        this.scheduleGapRecovery()
      }
      if (initialRecovery.pageCoversRecovery) {
        const readThroughSequence = this.latestObservedCompleteAssistantSequence(
          this.window?.view.sessionId === this.sessionId ? this.window : undefined,
          page.header.latestCompleteAssistantSequence,
        )
        if (
          this.window?.view.sessionId === page.sessionId &&
          this.confirmedRead?.sessionId === page.sessionId &&
          !this.confirmedRead.hasUnread &&
          readThroughSequence !== undefined &&
          this.confirmedRead.sequence >= readThroughSequence &&
          this.window.view.session.hasUnread
        ) {
          this.commitWindow({
            ...this.window,
            view: {
              ...this.window.view,
              session: { ...this.window.view.session, hasUnread: false },
            },
          })
        }
        void this.markSelectedRead(page.sessionId, readThroughSequence)
      }
    }
    this.restoreInitialActivitiesIfVisible(page, dataUpdatedAt)
  }

  private restoreInitialActivitiesIfVisible(
    page: Extract<ConversationPage, { scope: 'messages' }>,
    dataUpdatedAt: number,
  ): void {
    if (!this.visible || page.sessionId !== this.sessionId) return
    const activeWindow = this.window?.view.sessionId === page.sessionId ? this.window : undefined
    const latestRun = activeWindow?.latestRun ?? page.header.latestRun
    const candidateRuns = activeWindow?.view.runs ?? page.runs
    const { targets: activeTargets, seenKeys } = collectActiveActivityTargets(
      candidateRuns,
      latestRun,
    )

    const activeIdsSignature = activeTargets.map((item) => item.key).join(',')
    const key = `${page.sessionId}:${dataUpdatedAt}:${activeWindow?.view.observation.incarnation ?? page.observation.incarnation}:${activeWindow?.view.observation.sequence ?? page.observation.sequence}:${activeIdsSignature}`
    if (this.lastActivityRestoreKey === key) return
    this.lastActivityRestoreKey = key
    const manualSegments = Object.values(activeWindow?.activitySegments ?? {}).filter(
      (segment) => segment.manual,
    )
    // Selection restores durable progress once across all active runs (including parallel fan-out),
    // rather than waiting for another Delta to recreate it.
    for (const target of activeTargets) {
      void this.loadActivities(target.runId, target.segmentOrdinal, true)
    }
    for (const segment of manualSegments) {
      if (seenKeys.has(segment.key)) continue
      void this.loadActivities(segment.runId, segment.segmentOrdinal, true)
    }
  }

  handleIncomingEvent(patch: ConversationPatch): void {
    if (this.disposed) return
    const applied = this.cachePatch(patch)
    const failure = patch.runs.at(-1)
    if (
      failure?.status === 'failed' &&
      failure.failureKind === 'context_limit' &&
      this.lastContextLimitRunId !== failure.id
    ) {
      this.lastContextLimitRunId = failure.id
      this.callbacks.onErrorNotice(
        'The context was too large for the Agent. Your message was saved.',
      )
    }
    if (applied) {
      const resident = this.window?.view.sessionId === patch.sessionId ? this.window : undefined
      void this.markSelectedRead(
        patch.sessionId,
        resolveReadablePatchAssistantSequence(resident, patch),
      )
    }
  }

  cachePatch(patch: ConversationPatch): boolean {
    if (this.disposed) return false
    this.dispatchPatchExternalSideEffects(patch)
    if (patch.sessionId !== this.sessionId) {
      this.warmWindows.delete(patch.sessionId)
      return false
    }
    if (!this.projectionActive) {
      // A hidden-but-selected session received unmerged updates: prevent stashing its stale window.
      this.hiddenStaleSessionId = this.sessionId
      this.warmWindows.delete(patch.sessionId)
      return false
    }
    return this.applyPatchToProjection(patch)
  }

  private dispatchPatchExternalSideEffects(patch: ConversationPatch): void {
    this.callbacks.onAcknowledgePatch?.(patch)
    this.callbacks.onCatalogSessionPatch?.(patch.session)
  }

  private applyPatchToProjection(patch: ConversationPatch): boolean {
    if (this.disposed || !this.projectionActive) return false
    if (patch.sessionId !== this.sessionId) return false
    const current = this.window
    if (!current || current.view.sessionId !== patch.sessionId) {
      const pending = this.initialPatches
      if (!pending || pending.sessionId !== patch.sessionId || pending.overflow) return false
      const bytes = patchTextEncoder.encode(JSON.stringify(patch)).byteLength
      if (
        pending.patches.length === CONVERSATION_STREAM_BATCH_ITEMS ||
        pending.bytes + bytes > EARLY_PATCH_BUFFER_BYTES ||
        this.perfNow() >= pending.deadline
      ) {
        pending.overflow = true
        pending.patches = []
        pending.bytes = 0
        return false
      }
      pending.patches.push(patch)
      pending.bytes += bytes
      return true
    }
    const baselineDraftsReady =
      this.draftsReadyRevision !== undefined &&
      this.draftsReadyRevision === current.view.commentsRevision
    const merged = mergeConversationPatch(current, patch)
    if (merged.applied) {
      if (patch.resync?.drafts) {
        this.draftsReadyRevision = undefined
        this.draftReloadToken += 1
      }
      if (patch.comments) {
        this.draftLimitExceeded = false
        if (patch.resync?.drafts || merged.resyncMessages) {
          this.draftsReadyRevision = undefined
        } else if (
          baselineDraftsReady &&
          merged.window.view.commentsRevision === patch.comments.revision
        ) {
          // Only advance draftsReadyRevision when the prior baseline was already certified;
          // a single upsert patch cannot prove that earlier unloaded draft comments exist in memory.
          this.draftsReadyRevision = patch.comments.revision
        }
      }
      if (patch.removedMessageIds?.length) {
        this.warmDestructiveSequence = advanceObservationFloor(
          this.warmDestructiveSequence,
          patch.observation,
        )
      }
      if (patch.observation.incarnation === merged.window.view.observation.incarnation) {
        const nextRemoved = applyPatchRemovedMessageSequences(
          this.removedMessageSequences,
          patch,
          !merged.resyncMessages,
        )
        if (nextRemoved !== this.removedMessageSequences) {
          this.removedMessageSequences = nextRemoved
          this.removedMessagesVersion += 1
        }
      }
      if (current.hasNewer && !merged.resyncMessages) {
        this.skippedNewerPatch = advanceSkippedNewerFloor(
          this.skippedNewerPatch,
          patch,
          merged.window.view.messages,
        )
      }
      if (!merged.resyncMessages && !this.gapRecoveryPending && !this.warmGapFloor) {
        this.warmWindowVerified = true
      }
      this.windowCachedAt = this.now()
      prunePendingHydrationSet(
        this.pendingHydrationRunIds,
        collectRetainedActivityRunIds(merged.window.view.runs, merged.window.view.fanoutBatches),
      )
      this.commitWindow(merged.window)
    }
    if (merged.resyncMessages) {
      this.resyncGeneration += 1
      if (merged.applied) {
        if (!this.resyncHasIncarnationMismatch) {
          this.latestResyncObservation = advanceObservationFloor(
            this.latestResyncObservation,
            patch.observation,
          )
        }
      } else {
        this.resyncHasIncarnationMismatch = true
        this.latestResyncObservation = undefined
      }
      this.activityRequestId += 1
      this.pendingActivityLoads = []
      this.pendingHydrationRunIds.clear()
      this.loadingActivityKey = undefined
      this.bodyRequestGeneration += 1
      this.expandedActivityBody = undefined
      if (this.windowRestoredFromWarm) {
        this.warmGapFloor = advanceObservationFloor(this.warmGapFloor, patch.observation)
        this.warmGapResyncGeneration = this.resyncGeneration
      }
      this.scheduleGapRecovery()
    }
    for (const target of merged.resyncActivitySegments) {
      const key = activitySegmentKey(target.runId, target.segmentOrdinal)
      if (this.window?.activitySegments[key]) {
        void this.loadActivities(target.runId, target.segmentOrdinal, true)
      }
    }
    return merged.applied
  }

  protectReading(messageId: string | undefined): void {
    this.readingMessageId = messageId
    if (this.readingPositionLost) {
      this.readingPositionLost = false
      this.emit()
    }
  }

  setDraftsReadyRevision(revision: number | undefined): void {
    if (this.draftsReadyRevision === revision) return
    this.draftsReadyRevision = revision
    this.emit()
  }

  bumpDraftReloadToken(): void {
    this.draftReloadToken += 1
    this.syncDraftsLoad()
  }

  loadMoreDrafts(): void {
    const cursor = this.window?.view.draftComments.at(-1)?.position
    if (cursor !== undefined && this.draftHasMore) {
      this.draftPageAfter = cursor
      this.emit()
      this.syncDraftsLoad()
    }
  }

  firstDraftPage(): void {
    if (this.draftPageAfter === undefined) return
    this.draftPageAfter = undefined
    this.emit()
    this.syncDraftsLoad()
  }

  retryDrafts(): void {
    this.draftError = false
    this.draftReloadToken += 1
    this.emit()
    this.syncDraftsLoad()
  }

  retryComments(): void {
    this.commentReloadToken += 1
    this.cancelActiveCommentBatch()
    this.commentReadOwner.pending = false
    this.failedCommentBatchKey = undefined
    this.loadingCommentsFor = undefined
    if (this.window) {
      this.commitWindow(withCommentError(this.window, undefined))
    } else {
      this.emit()
    }
  }

  setNativeInputDraft(
    request: NativePermissionRequest,
    draft: Pick<NativeInputDraft, 'values' | 'page'>,
    initializeOnly = false,
  ): void {
    const now = this.now()
    const liveRequests = nativeInputRequests(this.window?.view)
    const interaction = liveRequests.find(
      (live) => live.request.id === request.id && live.request.operationId === request.operationId,
    )
    if (!request.operationId || !interaction) return
    const expiresAt = Date.parse(interaction.request.createdAt) + NATIVE_PERMISSION_TIMEOUT_MS
    if (expiresAt <= now) return
    const parsed = nativeInputValuesSchema.safeParse(draft.values)
    if (!parsed.success) {
      this.callbacks.onNotice('The native answers are too large. Shorten the input and try again.')
      return
    }
    const operationId = request.operationId
    const current = this.nativeInputDrafts
    if (
      initializeOnly &&
      current[request.id] &&
      liveNativeDraft(interaction, current[request.id]!, now)
    ) {
      return
    }
    const next = Object.fromEntries(
      Object.entries(current).filter(([id, value]) =>
        liveRequests.some((live) => live.request.id === id && liveNativeDraft(live, value, now)),
      ),
    )
    if (!next[request.id] && Object.keys(next).length >= NATIVE_PERMISSION_REQUESTS) {
      this.nativeInputDrafts = next
      this.rescheduleNativeDraftExpiry()
      this.emit()
      return
    }
    next[request.id] = {
      operationId,
      agentId: interaction.agentId,
      bindingGeneration: interaction.bindingGeneration,
      executorId: interaction.executorId,
      expiresAt,
      values: parsed.data,
      page: Math.max(0, Math.min(7, Math.floor(draft.page))),
    }
    this.nativeInputDrafts = next
    this.rescheduleNativeDraftExpiry()
    this.emit()
  }

  setActivityReading(runId: string, reading: boolean, segmentOrdinal = 0, automatic = false): void {
    const current = this.window
    if (!current || ((reading || automatic) && !this.visible)) return
    const key = activitySegmentKey(runId, segmentOrdinal)
    if (
      !reading &&
      !automatic &&
      !current.activitySegments[key] &&
      !this.pendingHydrationRunIds.has(runId)
    )
      return
    if (
      updatePendingHydrationOnReadingChange(
        this.pendingHydrationRunIds,
        current,
        runId,
        reading,
        automatic,
      )
    ) {
      this.pendingActivityLoads = this.pendingActivityLoads.filter((entry) => entry.key !== key)
      if (this.activityInFlight === key) {
        this.activityRequestId += 1
        this.loadingActivityKey = undefined
      }
    }
    const { nextWindow, clearError } = applyActivityReadingWindowUpdate({
      current,
      runId,
      segmentOrdinal,
      reading,
      automatic,
    })
    if (clearError && this.activityError?.key === key) this.activityError = undefined
    if (
      this.expandedActivityBody &&
      !nextWindow.view.activities.some(
        (activity) => activity.id === this.expandedActivityBody?.activityId,
      )
    ) {
      this.bodyRequestGeneration += 1
      this.expandedActivityBody = undefined
    }
    this.commitWindow(nextWindow)
  }

  selectActivityReading(runId: string, reading: boolean, segmentOrdinal = 0): void {
    this.setActivityReading(runId, reading, segmentOrdinal)
  }

  private drainPendingActivityLoads(): void {
    if (this.activityInFlight || !this.visible || !this.window) return
    const next = takeNextPendingActivityLoad(
      this.pendingActivityLoads,
      this.window,
      this.pendingHydrationRunIds,
    )
    if (next) void this.loadActivities(next.runId, next.segmentOrdinal, next.automatic)
  }

  async loadActivities(runId: string, segmentOrdinal = 0, automatic = false): Promise<void> {
    const current = this.window
    const targetSessionId = this.sessionId
    if (!this.visible || !targetSessionId || !current) return
    const key = activitySegmentKey(runId, segmentOrdinal)
    this.setActivityReading(runId, !automatic, segmentOrdinal, automatic)
    if (this.activityInFlight) {
      enqueuePendingActivityLoad(this.pendingActivityLoads, this.window, {
        key,
        runId,
        segmentOrdinal,
        automatic,
      })
      return
    }
    const generation = this.requestGeneration
    const requestId = ++this.activityRequestId
    const transportToken = ++this.activityTransportOwnerId
    this.activityInFlight = key
    this.loadingActivityKey = key
    if (this.activityError?.key === key) this.activityError = undefined
    this.emit()
    try {
      const page = unwrapRpcResult(
        await this.transport.getConversation({
          scope: 'activities',
          sessionId: targetSessionId,
          runId,
          segmentOrdinal,
        }),
      )
      if (page.scope !== 'activities' || page.runId !== runId) {
        throw new Error('Unexpected Work log page.')
      }
      if (generation !== this.requestGeneration || requestId !== this.activityRequestId) return
      const resident = this.window
      if (!resident || resident.view.sessionId !== targetSessionId) return
      const retained = collectRetainedActivityRunIds(
        resident.view.runs,
        resident.view.fanoutBatches,
      )
      const owned =
        Boolean(resident.activitySegments[key]) || this.pendingHydrationRunIds.has(runId)
      if (!owned || !retained.has(runId)) {
        this.pendingHydrationRunIds.delete(runId)
        return
      }
      const merged = mergeActivityPage(resident, page)
      if (!merged) {
        this.pendingHydrationRunIds.delete(runId)
        if (owned && retained.has(runId)) {
          throw new Error('The Work log changed. Open it again.')
        }
        return
      }
      this.pendingHydrationRunIds.delete(runId)
      this.commitWindow(merged)
      const segmentHasResync = merged.view.activities.some(
        (activity) =>
          activity.runId === runId &&
          (activity.segmentOrdinal ?? 0) === segmentOrdinal &&
          merged.activityBodyResync[activity.id],
      )
      if (segmentHasResync) {
        throw new Error('Work log changed. Try again.')
      }
    } catch (error) {
      const stillOwned =
        Boolean(this.window?.activitySegments[key]) || this.pendingHydrationRunIds.has(runId)
      this.pendingHydrationRunIds.delete(runId)
      if (
        generation === this.requestGeneration &&
        requestId === this.activityRequestId &&
        this.window &&
        stillOwned &&
        collectRetainedActivityRunIds(this.window.view.runs, this.window.view.fanoutBatches).has(
          runId,
        )
      ) {
        this.activityError = {
          key,
          runId,
          segmentOrdinal,
          message: error instanceof Error ? error.message : 'Work log could not load.',
        }
        this.emit()
      }
    } finally {
      const releasedTransport = this.activityTransportOwnerId === transportToken
      if (releasedTransport) {
        this.activityInFlight = undefined
      }
      if (generation === this.requestGeneration && requestId === this.activityRequestId) {
        this.loadingActivityKey = undefined
        this.emit()
      }
      if (releasedTransport && !this.disposed) {
        this.drainPendingActivityLoads()
      }
    }
  }

  loadCommentPage(messageId: string, first = false): void {
    const targetSessionId = this.sessionId
    if (!targetSessionId || !this.visible) return
    const owner = this.commentReadOwner
    owner.desired = { messageId, first }
    const read = async (): Promise<void> => {
      if (owner.pending || !owner.desired) return
      const requested = owner.desired
      const current = this.window
      if (
        !current ||
        !current.view.messages.some((message) => message.id === requested.messageId)
      ) {
        owner.desired = undefined
        return
      }
      const generation = this.requestGeneration
      const afterPosition = requested.first
        ? undefined
        : current.sentCommentsByMessage[requested.messageId]?.at(-1)?.position
      owner.pending = true
      this.loadingCommentsFor = requested.messageId
      this.emit()
      try {
        const page = unwrapRpcResult(
          await this.transport.getConversation({
            scope: 'comments',
            sessionId: targetSessionId,
            messageIds: [requested.messageId],
            ...(afterPosition === undefined ? {} : { afterPosition }),
          }),
        )
        if (generation !== this.requestGeneration || !this.visible || owner.desired !== requested)
          return
        if (page.scope !== 'comments') throw new Error('Unexpected Comment page.')
        const latest = this.window
        if (!latest || latest.view.sessionId !== targetSessionId) return
        this.commentPages = {
          ...this.commentPages,
          [requested.messageId]: {
            hasMore: page.hasMore,
            hasEarlier: afterPosition !== undefined,
          },
        }
        this.commitWindow(
          withCommentError(
            mergeSentComments(latest, [requested.messageId], page.comments),
            undefined,
          ),
        )
      } catch (error) {
        if (generation === this.requestGeneration && this.window) {
          this.commitWindow(
            withCommentError(
              this.window,
              error instanceof Error ? error.message : 'Comments could not be loaded.',
            ),
          )
        }
      } finally {
        owner.pending = false
        if (generation === this.requestGeneration) {
          this.loadingCommentsFor = undefined
          this.emit()
        }
        if (owner.desired && owner.desired !== requested && generation === this.requestGeneration) {
          void read()
        } else {
          if (owner.desired === requested) owner.desired = undefined
          if (this.visible && !this.disposed) this.syncCommentsLoad()
        }
      }
    }
    void read()
  }

  async loadHistory(
    direction: HistoryPageDirection,
    messageId?: string,
    historicalSource = false,
    internalContinuation = false,
    exactTarget = false,
    explicit = false,
  ): Promise<void> {
    const current = this.window
    const targetSessionId = this.sessionId
    if (!this.visible || !targetSessionId || !current) return
    if (direction === 'latest') this.readingMessageId = undefined
    if (this.pageInFlight) {
      const prevPending = this.pendingAroundMessage
      const prevFailed = this.currentFailedExplicitAroundTargetId()
      this.pendingAroundMessage = queuePendingPageNavigation(
        this.pendingAroundMessage,
        this.activePageRead,
        this.navigationGeneration,
        { direction, messageId, historicalSource, exactTarget, explicit },
      )
      if (this.pendingAroundMessage !== prevPending) {
        this.failedExplicitAround = undefined
        this.emit()
      } else if (prevFailed !== this.currentFailedExplicitAroundTargetId()) {
        this.emit()
      }
      return
    }
    const isDirectional = direction === 'older' || direction === 'newer'
    const afterDisplayScopeKey = `${targetSessionId}:${current.view.observation.incarnation}`
    if (
      direction === 'newer' &&
      (!current.hasNewer || this.afterDisplayUnsupportedScopeKey === afterDisplayScopeKey)
    ) {
      return
    }
    const startBoundary = conversationWindowStartOrder(current)
    const endBoundary = conversationWindowEndOrder(current)
    if (direction === 'older' && startBoundary === undefined) return
    if (direction === 'newer' && endBoundary === undefined) return
    const generation = this.requestGeneration
    const startedNavigationGeneration = this.navigationGeneration
    const isGapRecoveryRun = !isDirectional && this.gapRecoveryPending
    const intentKey = `${targetSessionId}:${direction}:${messageId ?? ''}:${historicalSource ? '1' : '0'}`
    if (!isDirectional && !internalContinuation) this.gapRecoveryExhausted = false
    const { budget, nextStored } = resolveGapRecoveryBudget(
      this.gapRecoveryBudget,
      isGapRecoveryRun,
      internalContinuation,
      intentKey,
      this.now(),
    )
    this.gapRecoveryBudget = nextStored
    if (isGapRecoveryRun) this.gapRecoveryActive = true
    this.pendingAroundMessage = undefined
    this.failedExplicitAround = undefined
    this.activePageRead = {
      direction,
      navigationGeneration: startedNavigationGeneration,
      explicit,
      messageId,
    }
    this.pageInFlight = true
    this.loadingPage = true
    this.pageError = undefined
    this.emit()
    const isStale = (): boolean =>
      generation !== this.requestGeneration ||
      startedNavigationGeneration !== this.navigationGeneration ||
      !this.visible
    try {
      let fallbackToLatest = false
      let conflictAroundAnchor:
        | { readonly active: true; readonly anchorId?: string | undefined }
        | undefined
      let missingExactTargetError: Error | undefined
      // A page may race another invalidation. Share one bounded
      // 3-attempt / 30s budget across internal re-dispatches for the same gap & intent.
      while (budget.attemptsUsed < 3) {
        if (this.now() >= budget.deadlineAt)
          throw new Error('Conversation recovery timed out. Try again.')
        budget.attemptsUsed += 1
        const resyncGeneration = this.resyncGeneration
        const activeWindow = this.window ?? current
        const built = buildHistoryPageRequest({
          sessionId: targetSessionId,
          direction,
          activeWindow,
          messageId,
          historicalSource,
          fallbackToLatest,
          startBoundary: conversationWindowStartOrder(activeWindow) ?? startBoundary,
          endBoundary: conversationWindowEndOrder(activeWindow) ?? endBoundary,
          conflictAroundAnchor,
        })
        let effectiveDirection = built.effectiveDirection
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each page is checked against concurrent invalidations before another attempt.
        let result = await this.transport.getConversation(built.request)
        if (isStale()) return
        if (effectiveDirection === 'newer' && !result.ok && result.error.code === 'VALIDATION') {
          this.afterDisplayUnsupportedScopeKey = `${targetSessionId}:${built.attemptIncarnation}`
          return
        }
        if (!result.ok && result.error.code === 'CONFLICT') {
          effectiveDirection = 'around'
          const anchorId = resolveHistoryConflictAnchorId(
            direction,
            fallbackToLatest,
            messageId,
            this.window ?? current,
          )
          conflictAroundAnchor = { active: true, anchorId }
          if (this.now() >= budget.deadlineAt)
            throw new Error('Conversation recovery timed out. Try again.')
          // oxlint-disable-next-line eslint/no-await-in-loop -- A changed repository incarnation requires one unfenced page at the same anchor.
          result = await this.transport.getConversation({
            scope: 'messages',
            sessionId: targetSessionId,
            ...(anchorId
              ? { aroundMessageId: anchorId, includeHistoricalSource: historicalSource }
              : {}),
          })
        }
        if (isStale()) return
        if (
          !result.ok &&
          direction === 'around' &&
          !exactTarget &&
          ConversationProjectionController.canFallbackToLatest(
            messageId ?? '__around__',
            historicalSource,
            fallbackToLatest,
          )
        ) {
          if (this.now() >= budget.deadlineAt) {
            throw new Error('Conversation recovery timed out. Try again.')
          }
          fallbackToLatest = true
          this.readingMessageId = undefined
          this.readingPositionLost = true
          this.emit()
          // Explicit Comment navigation keeps its exact target; only a
          // disposable reading-position recovery may fall back to latest.
          // oxlint-disable-next-line eslint/no-await-in-loop -- One bounded fallback inside the current recovery owner.
          result = await this.transport.getConversation({
            scope: 'messages',
            sessionId: targetSessionId,
          })
        }
        if (
          generation !== this.requestGeneration ||
          startedNavigationGeneration !== this.navigationGeneration ||
          !this.visible
        )
          return
        if (this.now() > budget.deadlineAt) {
          throw new Error('Conversation recovery timed out. Try again.')
        }
        const page = unwrapRpcResult(result)
        if (page.scope !== 'messages') throw new Error('Unexpected Message page.')
        if (!isDirectional && this.pendingAroundMessage) return
        if (
          generation !== this.requestGeneration ||
          startedNavigationGeneration !== this.navigationGeneration
        )
          return
        const resident = this.window
        if (!resident || resident.view.sessionId !== page.sessionId) return
        if (
          resident.view.observation.incarnation !== current.view.observation.incarnation &&
          resident.view.observation.incarnation !== page.observation.incarnation
        ) {
          return
        }
        if (
          resident.view.observation.incarnation === page.observation.incarnation &&
          isBeforeObservationFloor(this.warmDestructiveSequence, page.observation)
        ) {
          if (effectiveDirection === 'around') continue
          this.gapRecoveryExhausted = false
          this.gapRecoveryBudget = undefined
          this.historyResyncToken += 1
          this.gapRecoveryPending = true
          this.emit()
          return
        }
        if (
          (effectiveDirection === 'around' || effectiveDirection === 'newer') &&
          pageCoversSkippedSequence(page, this.skippedNewerPatch) &&
          resident.view.observation.incarnation === page.observation.incarnation &&
          isBeforeObservationFloor(this.skippedNewerPatch, page.observation)
        ) {
          continue
        }
        const next = mergeMessagePage(resident, page, effectiveDirection)
        if (
          exactTarget &&
          direction === 'around' &&
          messageId &&
          (!page.messages.some((entry) => entry.message.id === messageId) ||
            !next.view.messages.some((entry) => entry.id === messageId))
        ) {
          missingExactTargetError = new RpcError({
            code: 'CONFLICT',
            message: 'This turn is no longer available.',
            messageKey: 'conversation.timeline.target_unavailable',
          })
          break
        }
        const warmGapStillUnresolved = Boolean(
          this.warmGapFloor &&
          (page.observation.incarnation === this.warmGapFloor.incarnation
            ? page.observation.sequence < this.warmGapFloor.sequence
            : page.observation.incarnation === resident.view.observation.incarnation),
        )
        const { recovered } = this.evaluatePageRecovery(
          resident,
          page,
          next,
          resyncGeneration,
          warmGapStillUnresolved,
        )
        if (effectiveDirection === 'around' && recovered) {
          this.warmGapFloor = undefined
          this.warmGapResyncGeneration = undefined
          this.latestResyncObservation = undefined
          this.resyncHasIncarnationMismatch = false
          this.warmWindowVerified = true
          this.hiddenStaleSessionId = undefined
          this.windowCachedAt = this.now()
          this.gapRecoveryPending = false
          this.gapRecoveryExhausted = false
          this.gapRecoveryBudget = undefined
        }
        this.warmDestructiveSequence = clearReachedFloor(
          this.warmDestructiveSequence,
          page.observation,
        )
        if (!next.hasNewer && !isBeforeObservationFloor(this.skippedNewerPatch, page.observation)) {
          this.skippedNewerPatch = undefined
        }
        if (effectiveDirection === 'around') this.failedCommentBatchKey = undefined
        const incarnationChanged =
          resident.view.observation.incarnation !== next.view.observation.incarnation
        if (incarnationChanged) {
          this.resetForIncarnationChange()
        } else {
          this.pruneRemovedFromPage(page)
          const nextActivityIds = new Set(next.view.activities.map((activity) => activity.id))
          const reconciled = reconcilePendingActivityLoads({
            next,
            pendingHydrationRunIds: this.pendingHydrationRunIds,
            pendingActivityLoads: this.pendingActivityLoads,
            activityInFlight: this.activityInFlight,
            activityError: this.activityError,
          })
          if (reconciled.invalidateInFlight) {
            this.activityRequestId += 1
            this.loadingActivityKey = undefined
          }
          this.pendingActivityLoads = reconciled.nextPendingLoads
          if (reconciled.clearError) this.activityError = undefined
          if (
            this.expandedActivityBody &&
            !nextActivityIds.has(this.expandedActivityBody.activityId)
          ) {
            this.bodyRequestGeneration += 1
            this.expandedActivityBody = undefined
          }
        }
        this.commitWindow(next)
        this.callbacks.onCatalogSessionPatch?.(next.view.session)
        if (
          (effectiveDirection === 'around' && recovered) ||
          (effectiveDirection === 'newer' && !next.hasNewer && !this.gapRecoveryPending)
        ) {
          void this.markSelectedRead(
            page.sessionId,
            this.latestObservedCompleteAssistantSequence(
              next,
              page.header.latestCompleteAssistantSequence,
            ),
          )
        }
        if (isGapRecoveryRun || incarnationChanged) {
          const { targets: activeList, seenKeys: activeSeen } = collectActiveActivityTargets(
            next.view.runs,
            next.latestRun,
          )
          for (const item of activeList) {
            void this.loadActivities(item.runId, item.segmentOrdinal, true)
          }
          for (const segment of Object.values(next.activitySegments)) {
            if (!segment.manual || activeSeen.has(segment.key)) continue
            void this.loadActivities(segment.runId, segment.segmentOrdinal, true)
          }
        } else {
          this.drainPendingActivityLoads()
        }
        if (effectiveDirection !== 'around' || recovered) return
      }
      if (missingExactTargetError) throw missingExactTargetError
      throw new Error('Conversation is changing. Try again.')
    } catch (error) {
      if (
        startedNavigationGeneration === this.navigationGeneration &&
        isGapRecoveryRun &&
        this.gapRecoveryPending
      ) {
        this.gapRecoveryExhausted = true
        this.gapRecoveryBudget = undefined
      }
      if (
        generation === this.requestGeneration &&
        startedNavigationGeneration === this.navigationGeneration
      ) {
        if (direction === 'around' && explicit && messageId) {
          this.failedExplicitAround = {
            messageId,
            navigationGeneration: startedNavigationGeneration,
          }
        }
        this.pageError =
          error instanceof Error ? error.message : 'Conversation history could not load.'
        this.pageErrorKey = error instanceof RpcError ? error.messageKey : undefined
        this.emit()
      }
    } finally {
      if (generation === this.requestGeneration) {
        if (isGapRecoveryRun) this.gapRecoveryActive = false
        this.activePageRead = undefined
        this.pageInFlight = false
        this.loadingPage = false
        this.emit()
        const nextNav = this.takePendingNavigation()
        if (nextNav) {
          void this.loadHistory(
            nextNav.direction,
            nextNav.messageId,
            nextNav.historicalSource,
            true,
            nextNav.exactTarget,
            nextNav.explicit,
          )
        }
      }
    }
  }

  loadOlder(): Promise<void> {
    return this.loadHistory('older')
  }

  loadNewer(): Promise<void> {
    return this.loadHistory('newer')
  }

  loadLatest(): Promise<void> {
    this.readingMessageId = undefined
    if (
      canReuseActiveLatestRead(
        this.pageInFlight,
        this.activePageRead,
        this.pendingAroundMessage,
        this.navigationGeneration,
      )
    ) {
      return Promise.resolve()
    }
    this.navigationGeneration += 1
    this.failedExplicitAround = undefined
    if (this.pageInFlight) {
      this.pendingAroundMessage = { direction: 'latest', historicalSource: false, explicit: true }
      this.emit()
      return Promise.resolve()
    }
    this.pendingAroundMessage = undefined
    return this.loadHistory('latest', undefined, false, false, false, true)
  }

  recoverLatest(): Promise<void> {
    return this.loadHistory('latest')
  }

  cancelNavigation(options?: CancelNavigationOptions): void {
    if (
      options?.expectedGeneration !== undefined &&
      this.navigationGeneration !== options.expectedGeneration
    ) {
      return
    }
    if (options?.targetMessageId === undefined && options?.clearReading) {
      this.readingMessageId = undefined
    }
    if (
      !hasExplicitAroundNavigation(
        this.activePageRead,
        this.pendingAroundMessage,
        this.navigationGeneration,
        options?.targetMessageId,
      )
    ) {
      return
    }
    if (options?.targetMessageId !== undefined && options?.clearReading) {
      this.readingMessageId = undefined
    }
    this.navigationGeneration += 1
    this.pendingAroundMessage = undefined
    this.failedExplicitAround = undefined
    if (this.gapRecoveryPending && !options?.clearReading) {
      this.gapRecoveryExhausted = false
      this.gapRecoveryBudget = undefined
      this.historyResyncToken += 1
    } else if (this.pageError && !this.gapRecoveryPending) {
      this.pageError = undefined
    }
    this.emit()
  }

  async ensureMessage(
    messageId: string,
    options?: { readonly historicalSource?: boolean },
  ): Promise<void> {
    const historicalSource = options?.historicalSource !== false
    const current = this.window
    const residentMessage = current?.view.messages.find((message) => message.id === messageId)
    if (
      current &&
      residentMessage &&
      this.warmWindowVerified &&
      !this.gapRecoveryPending &&
      !current.messageMeta[messageId]?.bodyResync &&
      (historicalSource || !current.sourceMessageId)
    ) {
      const prevExplicitTarget = currentExplicitAroundTargetId(
        this.activePageRead,
        this.pendingAroundMessage,
        this.navigationGeneration,
      )
      const prevFailedTarget = this.currentFailedExplicitAroundTargetId()
      const activeValid = this.activePageRead?.navigationGeneration === this.navigationGeneration
      if ((activeValid && !this.gapRecoveryActive) || this.pendingAroundMessage) {
        this.navigationGeneration += 1
        this.pendingAroundMessage = undefined
      }
      this.failedExplicitAround = undefined
      const hadError = Boolean(this.pageError)
      if (hadError) this.pageError = undefined
      const nextExplicitTarget = currentExplicitAroundTargetId(
        this.activePageRead,
        this.pendingAroundMessage,
        this.navigationGeneration,
      )
      if (historicalSource && current.sourceMessageId !== messageId) {
        this.commitWindow({ ...current, sourceMessageId: messageId })
      } else if (
        hadError ||
        prevExplicitTarget !== nextExplicitTarget ||
        prevFailedTarget !== undefined
      ) {
        this.emit()
      }
      return
    }
    this.navigationGeneration += 1
    this.failedExplicitAround = undefined
    await this.loadHistory('around', messageId, historicalSource, false, true, true)
  }

  recoverFromGap(messageId: string): Promise<void> {
    return this.loadHistory('around', messageId, this.window?.sourceMessageId === messageId)
  }

  async loadRunArtifacts(
    userMessageId: string,
    agentId: RuntimeAgentId,
    before?: { createdAt: string; id: string },
    roleId?: string,
  ): Promise<void> {
    const current = this.window
    const targetSessionId = this.sessionId
    if (!targetSessionId || !this.visible || !current || this.artifactRequest) return
    const generation = this.requestGeneration
    const controller = new AbortController()
    this.artifactRequest = controller
    this.loadingArtifacts = { userMessageId, agentId, ...(roleId ? { roleId } : {}) }
    this.artifactError = undefined
    this.emit()
    try {
      const page = await readRunArtifactsPage({
        sessionId: targetSessionId,
        userMessageId,
        agentId,
        roleId,
        before,
        incarnation: current.view.observation.incarnation,
        signal: controller.signal,
        getConversation: (input) => this.transport.getConversation(input),
        setTimeoutFn: this.setTimeoutFn,
        clearTimeoutFn: this.clearTimeoutFn,
      })
      if (
        controller.signal.aborted ||
        generation !== this.requestGeneration ||
        this.artifactRequest !== controller
      ) {
        return
      }
      const resident = this.window
      if (resident?.view.sessionId === targetSessionId) {
        this.commitWindow(mergeRunArtifactPage(resident, page))
      }
    } catch (error) {
      if (
        !controller.signal.aborted &&
        generation === this.requestGeneration &&
        this.artifactRequest === controller
      ) {
        this.artifactError = {
          userMessageId,
          agentId,
          ...(roleId ? { roleId } : {}),
          before,
          message: error instanceof Error ? error.message : 'Saved change history could not load.',
        }
        this.emit()
      }
    } finally {
      if (this.artifactRequest === controller) {
        this.artifactRequest = undefined
        this.loadingArtifacts = undefined
        this.emit()
      }
    }
  }

  closeRunArtifacts(): void {
    this.artifactRequest?.abort()
    this.artifactRequest = undefined
    this.loadingArtifacts = undefined
    this.artifactError = undefined
    if (this.window) this.commitWindow(closeWindowRunArtifacts(this.window))
    else this.emit()
  }

  loadMoreActivityBody(source: ActivityBodySource): void {
    const targetSessionId = this.sessionId
    if (!targetSessionId || source.bodyBytes > CONVERSATION_EXPAND_BYTES) return
    if (this.activeBodyReads >= 2) return
    const requestGeneration = this.requestGeneration
    const bodyGeneration = ++this.bodyRequestGeneration
    this.expandedActivityBody = {
      activityId: source.activityId,
      revision: source.revision,
      text: source.preview,
      loading: true,
    }
    this.emit()
    this.activeBodyReads += 1
    void (async () => {
      const isCurrent = (): boolean =>
        !this.disposed &&
        requestGeneration === this.requestGeneration &&
        bodyGeneration === this.bodyRequestGeneration
      try {
        const text = await readActivityBody(
          targetSessionId,
          source,
          isCurrent,
          (input) => this.transport.getConversation(input),
          this.now,
        )
        if (isCurrent()) {
          this.expandedActivityBody = {
            activityId: source.activityId,
            revision: source.revision,
            text,
            loading: false,
          }
          this.emit()
        }
      } catch (error) {
        if (isCurrent()) {
          this.expandedActivityBody = {
            activityId: source.activityId,
            revision: source.revision,
            text: source.preview,
            loading: false,
            error: error instanceof Error ? error.message : 'The detail could not load.',
          }
          this.emit()
        }
      } finally {
        this.activeBodyReads -= 1
      }
    })()
  }

  dispose(): void {
    this.disposed = true
    this.stopListening()
    this.cancelActiveInitialRead()
    this.clearInitialPatches()
    this.requestGeneration += 1
    this.navigationGeneration += 1
    this.activityRequestId += 1
    this.bodyRequestGeneration += 1
    this.artifactRequest?.abort()
    this.artifactRequest = undefined
    this.cancelActiveDraftFetch()
    this.cancelActiveCommentBatch()
    this.clearNativeInputDraftsInternal()
    this.lastDraftFetchKey = undefined
    this.failedCommentBatchKey = undefined
    this.lastAppliedInitialPage = undefined
    this.lastActivityRestoreKey = undefined
    this.activePageRead = undefined
    this.failedExplicitAround = undefined
    this.afterDisplayUnsupportedScopeKey = undefined
    this.pageInFlight = false
    this.gapRecoveryActive = false
    this.gapRecoveryExhausted = false
    this.gapRecoveryBudget = undefined
    this.latestResyncObservation = undefined
    this.resyncHasIncarnationMismatch = false
    this.pendingAroundMessage = undefined
    this.activityInFlight = undefined
    this.pendingActivityLoads = []
    this.pendingHydrationRunIds.clear()
    this.activityError = undefined
    this.commentReadOwner.desired = undefined
    this.commentReadOwner.pending = false
    this.confirmedRead = undefined
    this.markedRead = undefined
    this.window = undefined
    this.warmWindows.clear()
    this.windowRestoredFromWarm = false
    this.windowCachedAt = undefined
    this.suppressStashForSessionId = undefined
    this.hiddenStaleSessionId = undefined
    this.readingMessageId = undefined
    this.readingPositionLost = false
    this.readPending = true
    this.loadingPage = false
    this.loadingActivityKey = undefined
    this.draftLimitExceeded = false
    this.draftPageAfter = undefined
    this.draftHasMore = false
    this.draftHasEarlier = false
    this.draftError = false
    this.draftsReadyRevision = undefined
    this.expandedActivityBody = undefined
    this.commentPages = {}
    this.loadingCommentsFor = undefined
    this.pageError = undefined
    this.activityError = undefined
    this.historyResyncToken = 0
    this.gapRecoveryPending = false
    this.loadingArtifacts = undefined
    this.artifactError = undefined
    this.listeners.clear()
    this.snapshot = this.buildSnapshot()
    if (!this.callbacks.disableAutoInterest) {
      void this.transport
        .setConversationInterest(null, ++this.interestGeneration)
        .catch(() => undefined)
    }
  }

  private clearInitialPatches(): void {
    const active = this.initialPatches
    if (!active) return
    if (active.expiryTimer !== undefined) this.clearTimeoutFn(active.expiryTimer)
    this.initialPatches = undefined
  }

  private cancelActiveInitialRead(): void {
    const active = this.activeInitialRead
    if (!active) return
    this.activeInitialRead = undefined
    if (active.timer !== undefined) this.clearTimeoutFn(active.timer)
    active.cancel()
  }
  private takePendingNavigation(): PendingPageNavigation | undefined {
    const next = this.pendingAroundMessage
    this.pendingAroundMessage = undefined
    return next
  }
  private pruneRemovedFromPage(page: Extract<ConversationPage, { scope: 'messages' }>): void {
    const next = pruneRemovedMessageSequences(this.removedMessageSequences, page)
    if (next !== this.removedMessageSequences) {
      this.removedMessageSequences = next
      this.removedMessagesVersion += 1
    }
  }

  private resetForIncarnationChange(): void {
    this.afterDisplayUnsupportedScopeKey = undefined
    this.skippedNewerPatch = undefined
    this.latestResyncObservation = undefined
    this.resyncHasIncarnationMismatch = false
    this.removedMessageSequences = EMPTY_REMOVED_MESSAGES
    this.removedMessagesVersion += 1
    this.activityRequestId += 1
    this.pendingActivityLoads = []
    this.pendingHydrationRunIds.clear()
    this.loadingActivityKey = undefined
    this.activityError = undefined
    this.bodyRequestGeneration += 1
    this.expandedActivityBody = undefined
    this.draftsReadyRevision = undefined
    this.draftReloadToken += 1
    this.cancelActiveCommentBatch()
    this.failedCommentBatchKey = undefined
    this.confirmedRead = undefined
  }

  private scheduleGapRecovery(): void {
    // Only signal the viewport consumer to start a new gap recovery when one is neither
    // actively running nor already exhausted (preventing automatic budget resets past 3 attempts).
    if (!this.gapRecoveryActive && !this.gapRecoveryExhausted) {
      this.historyResyncToken += 1
    }
    this.gapRecoveryPending = true
    this.emit()
  }

  private evaluatePageRecovery(
    preMergeResident: ConversationWindow | undefined,
    page: Extract<ConversationPage, { scope: 'messages' }>,
    merged: ConversationWindow,
    startedResyncGeneration: number,
    warmGapStillUnresolved: boolean,
    options?: {
      readonly allowWarmGapCovered?: boolean | undefined
      readonly hadGapRecoveryPending?: boolean | undefined
    },
  ): { readonly recovered: boolean; readonly pageCoversRecovery: boolean } {
    return evaluateConversationPageRecovery({
      preMergeResident,
      page,
      merged,
      startedResyncGeneration,
      currentResyncGeneration: this.resyncGeneration,
      resyncHasIncarnationMismatch: this.resyncHasIncarnationMismatch,
      latestResyncObservation: this.latestResyncObservation,
      warmGapStillUnresolved,
      hadGapRecoveryPending: options?.hadGapRecoveryPending ?? this.gapRecoveryPending,
      allowWarmGapCovered: options?.allowWarmGapCovered,
    })
  }

  private latestObservedCompleteAssistantSequence(
    resident: ConversationWindow | undefined,
    headerSequence?: number,
  ): number | undefined {
    return resolveLatestCompleteAssistantSequence(resident, this.gapRecoveryPending, headerSequence)
  }

  private commitWindow(next: ConversationWindow | undefined): void {
    if (next) {
      const cleaned = clearCompletedManualActivitySegments(this.window, next)
      next = cleaned.window
      if (cleaned.clearedAny) {
        this.bodyRequestGeneration += 1
        this.expandedActivityBody = undefined
      }
    }
    this.window = next
    if (next) {
      const retained = retainLiveNativeInputDrafts(this.nativeInputDrafts, next.view, this.now())
      if (retained.changed) {
        this.nativeInputDrafts = retained.drafts
        this.rescheduleNativeDraftExpiry()
      }
    }
    this.emit()
    if (next) {
      this.callbacks.onWindowCommitted?.(next)
      this.syncDraftsLoad()
      this.syncCommentsLoad()
    }
  }

  private async markSelectedRead(
    ownerSessionId: string,
    sequence: number | undefined,
  ): Promise<void> {
    const targetSessionId = this.sessionId
    if (
      !this.visible ||
      !targetSessionId ||
      this.window?.view.session.status === 'archived' ||
      ownerSessionId !== targetSessionId ||
      sequence === undefined
    ) {
      return
    }
    const marked = this.markedRead
    if (marked?.sessionId === targetSessionId && marked.sequence >= sequence) return
    const request = { sessionId: targetSessionId, sequence }
    this.markedRead = request
    try {
      if (!this.transport.markSessionRead) return
      const change = unwrapRpcResult(
        await this.transport.markSessionRead({
          sessionId: targetSessionId,
          throughSequence: sequence,
        }),
      )
      if (this.disposed) return
      if (
        !this.confirmedRead ||
        this.confirmedRead.sessionId !== change.session.id ||
        sequence >= this.confirmedRead.sequence
      ) {
        this.confirmedRead = {
          sessionId: change.session.id,
          sequence,
          hasUnread: change.session.hasUnread,
        }
      }
      const currentWindow = this.window
      if (
        currentWindow?.view.sessionId === change.session.id &&
        currentWindow.view.session.hasUnread !== change.session.hasUnread
      ) {
        this.commitWindow({
          ...currentWindow,
          view: {
            ...currentWindow.view,
            session: { ...currentWindow.view.session, hasUnread: change.session.hasUnread },
          },
        })
      }
      this.callbacks.onCatalogSessionRead?.(change)
      this.callbacks.onSessionRead?.(change.session)
    } catch {
      if (this.markedRead === request) this.markedRead = undefined
    }
  }

  private syncDraftsLoad(): void {
    const targetSessionId = this.sessionId
    const revision =
      this.window?.view.sessionId === targetSessionId
        ? this.window?.view.commentsRevision
        : undefined
    if (this.disposed || !this.projectionActive || !targetSessionId || revision === undefined)
      return
    const fetchKey = `${targetSessionId}:${revision}:${this.draftPageAfter ?? ''}:${this.draftReloadToken}`
    if (this.lastDraftFetchKey === fetchKey) return
    this.cancelActiveDraftFetch()
    this.lastDraftFetchKey = fetchKey

    const generation = this.requestGeneration
    const reloadToken = this.draftReloadToken
    const startAfterPosition = this.draftPageAfter
    const token = { cancelled: false }
    this.activeDraftFetch = token

    void (async () => {
      try {
        const result = await readDraftComments(
          targetSessionId,
          revision,
          startAfterPosition,
          () =>
            !token.cancelled &&
            !this.disposed &&
            generation === this.requestGeneration &&
            reloadToken === this.draftReloadToken,
          (input) => this.transport.getConversation(input),
          this.now,
        )
        if (result.cancelled) return
        const current = this.window
        if (current?.view.commentsRevision !== revision) return
        this.draftLimitExceeded = false
        this.draftHasMore = result.hasMore
        this.draftHasEarlier = startAfterPosition !== undefined
        this.draftsReadyRevision = revision
        this.draftError = false
        this.commitWindow({ ...current, view: { ...current.view, draftComments: result.drafts } })
      } catch {
        if (
          !token.cancelled &&
          !this.disposed &&
          generation === this.requestGeneration &&
          this.window?.view.sessionId === targetSessionId &&
          this.window.view.commentsRevision === revision
        ) {
          this.draftError = true
          this.emit()
        }
      } finally {
        if (this.activeDraftFetch === token) this.activeDraftFetch = undefined
      }
    })()
  }

  private syncCommentsLoad(): void {
    const targetSessionId = this.sessionId
    const commentWindow = this.window?.view.sessionId === targetSessionId ? this.window : undefined
    if (this.disposed || !this.visible || !targetSessionId || !commentWindow) return
    const pendingCommentIds = commentWindow.view.messages
      .filter(
        (message) =>
          commentWindow.messageMeta[message.id]?.hasComments &&
          !commentWindow.loadedCommentMessageIds[message.id],
      )
      .map((message) => message.id)
    const pendingCommentKey = pendingCommentIds.join(',')
    if (!pendingCommentKey) {
      this.failedCommentBatchKey = undefined
      return
    }
    const batchKey = `${targetSessionId}:${pendingCommentKey}:${this.commentReloadToken}`
    if (this.commentReadOwner.pending || this.failedCommentBatchKey === batchKey) return
    this.commentReadOwner.pending = true
    this.loadingCommentsFor = '*'
    this.emit()

    const generation = this.requestGeneration
    const reloadToken = this.commentReloadToken
    const incarnation = commentWindow.view.observation.incarnation
    const token = { cancelled: false }
    this.activeCommentBatch = token

    void (async () => {
      try {
        const page = await readSentComments(
          targetSessionId,
          pendingCommentIds,
          () =>
            !token.cancelled &&
            !this.disposed &&
            generation === this.requestGeneration &&
            reloadToken === this.commentReloadToken,
          (input) => this.transport.getConversation(input),
          this.now,
        )
        if (
          page.cancelled ||
          token.cancelled ||
          this.disposed ||
          generation !== this.requestGeneration ||
          reloadToken !== this.commentReloadToken
        ) {
          return
        }
        const current = this.window
        if (
          !current ||
          current.view.sessionId !== targetSessionId ||
          current.view.observation.incarnation !== incarnation
        ) {
          return
        }
        this.failedCommentBatchKey = undefined
        this.commentPages = Object.fromEntries(
          current.view.messages
            .filter((message) => current.messageMeta[message.id]?.hasComments)
            .map((message) => [
              message.id,
              pendingCommentIds.includes(message.id)
                ? {
                    hasMore:
                      page.hasMore ||
                      !page.comments.some((comment) => comment.sentWithMessageId === message.id),
                    hasEarlier: false,
                  }
                : (this.commentPages[message.id] ?? { hasMore: true, hasEarlier: false }),
            ]),
        )
        this.commitWindow(
          withCommentError(mergeSentComments(current, pendingCommentIds, page.comments), undefined),
        )
      } catch (error) {
        if (
          token.cancelled ||
          this.disposed ||
          generation !== this.requestGeneration ||
          reloadToken !== this.commentReloadToken
        ) {
          return
        }
        const current = this.window
        if (
          !current ||
          current.view.sessionId !== targetSessionId ||
          current.view.observation.incarnation !== incarnation
        ) {
          return
        }
        this.failedCommentBatchKey = batchKey
        this.commitWindow(
          withCommentError(
            current,
            error instanceof Error ? error.message : 'Comments could not load.',
          ),
        )
      } finally {
        const isActiveOwner = this.activeCommentBatch === token
        if (isActiveOwner) {
          this.activeCommentBatch = undefined
          this.commentReadOwner.pending = false
          if (
            !token.cancelled &&
            !this.disposed &&
            generation === this.requestGeneration &&
            reloadToken === this.commentReloadToken
          ) {
            this.loadingCommentsFor = undefined
            this.emit()
          }
          const next = this.commentReadOwner.desired
          if (next && this.visible && !this.disposed) {
            this.loadCommentPage(next.messageId, next.first)
          } else if (this.visible && !this.disposed) {
            if (generation !== this.requestGeneration) this.commentReloadToken += 1
            this.syncCommentsLoad()
          }
        }
      }
    })()
  }

  private cancelActiveDraftFetch(): void {
    if (!this.activeDraftFetch) return
    this.activeDraftFetch.cancelled = true
    this.activeDraftFetch = undefined
  }

  private cancelActiveCommentBatch(): void {
    if (!this.activeCommentBatch) return
    this.activeCommentBatch.cancelled = true
    this.activeCommentBatch = undefined
    this.commentReadOwner.pending = false
  }

  private clearNativeInputDraftsInternal(): void {
    if (this.nativeDraftExpiryTimer !== undefined) {
      this.clearTimeoutFn(this.nativeDraftExpiryTimer)
      this.nativeDraftExpiryTimer = undefined
    }
    this.nativeInputDrafts = {}
  }

  private rescheduleNativeDraftExpiry(): void {
    if (this.nativeDraftExpiryTimer !== undefined) {
      this.clearTimeoutFn(this.nativeDraftExpiryTimer)
      this.nativeDraftExpiryTimer = undefined
    }
    const { nextExpiryMs } = pruneExpiredNativeInputDrafts(this.nativeInputDrafts, this.now())
    if (nextExpiryMs === undefined) return
    this.nativeDraftExpiryTimer = this.setTimeoutFn(() => {
      this.nativeDraftExpiryTimer = undefined
      if (this.disposed) return
      const res = pruneExpiredNativeInputDrafts(this.nativeInputDrafts, this.now())
      if (!res.changed) return
      this.nativeInputDrafts = res.next
      this.rescheduleNativeDraftExpiry()
      this.emit()
    }, nextExpiryMs)
  }

  private currentFailedExplicitAroundTargetId(): string | undefined {
    return this.failedExplicitAround?.navigationGeneration === this.navigationGeneration
      ? this.failedExplicitAround.messageId
      : undefined
  }

  private buildSnapshot(): ConversationProjectionSnapshot {
    return {
      scopeKey: this.scopeKey,
      window: this.window,
      readingPositionLost: this.readingPositionLost,
      readPending: this.readPending,
      warmRefreshPending: this.windowRestoredFromWarm,
      warmUnverified: !this.warmWindowVerified,
      loadingPage: this.loadingPage,
      explicitAroundTargetId: currentExplicitAroundTargetId(
        this.activePageRead,
        this.pendingAroundMessage,
        this.navigationGeneration,
      ),
      failedExplicitAroundTargetId: this.currentFailedExplicitAroundTargetId(),
      loadingActivityKey: this.loadingActivityKey,
      draftLimitExceeded: this.draftLimitExceeded,
      draftPageAfter: this.draftPageAfter,
      draftHasMore: this.draftHasMore,
      draftHasEarlier: this.draftHasEarlier,
      draftError: this.draftError,
      draftsReadyRevision: this.draftsReadyRevision,
      expandedActivityBody: this.expandedActivityBody,
      commentPages: this.commentPages,
      loadingCommentsFor: this.loadingCommentsFor,
      pageError: this.pageError,
      pageErrorKey: this.pageError ? this.pageErrorKey : undefined,
      activityError: this.activityError,
      historyResyncToken: this.historyResyncToken,
      gapRecoveryPending: this.gapRecoveryPending,
      loadingArtifacts: this.loadingArtifacts,
      artifactError: this.artifactError,
      nativeInputDrafts: this.nativeInputDrafts,
      removedMessageSequences: this.removedMessageSequences,
      removedMessagesVersion: this.removedMessagesVersion,
    }
  }

  private emit(): void {
    this.snapshot = this.buildSnapshot()
    for (const listener of this.listeners) listener()
  }
}
