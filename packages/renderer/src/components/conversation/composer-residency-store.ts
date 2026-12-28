import type {
  ConversationPatch,
  RpcResult,
  ComposerSkillSelection,
  UserInformationDeclaration,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import {
  MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE,
  MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE,
} from '@pact/contracts'
import { IMAGE_REFERENCE_ITEMS } from '@pact/contracts/images'

import type { ComposerDocument } from './composer-document'
import type { ConversationWindow } from './conversation-window'

import { unwrapRpcResult } from '../../rpc-result'
import {
  assertComposerEditCapacity,
  COMPOSER_DRAFT_BYTES,
  COMPOSER_DRAFT_ITEMS,
} from './composer-capacity'
import { releaseComposerRoute } from './composer-document'
import {
  bodyTextEncoder,
  emptyComposerDraft,
  formatDecisionAnswers,
  hasDecisionAnswers,
  releasePreparedInput,
  sameDecision,
  shouldClearComposerAfterAck,
  type ComposerConversationAttachmentDraft,
  type ComposerTerminalAttachmentDraft,
  type ConversationComposerDraft,
  type ConversationComposerMention,
  type DecisionAnswerDraft,
  type PendingSubmission,
  type ReturnedInputRead,
  type SessionOperationState,
} from './conversation-draft-helpers'
import { releaseDraftImage, uploadConversationImage, type DraftImage } from './image-client'

const MAX_SCOPED_COMPOSER_BUCKETS = 16

export interface ComposerImageUploadOwner {
  readonly sessionId: string
  readonly controller: AbortController
  readonly bytes: number
}

export interface PinnedSubmittedDraft {
  readonly sessionId: string
  readonly sourceDocument: ConversationComposerDraft
  readonly imageIds: readonly string[]
  readonly content?: string | undefined
  readonly commentIds?: readonly string[] | undefined
  readonly skills?: readonly ComposerSkillSelection[] | undefined
  readonly userInformation?: UserInformationDeclaration | undefined
  readonly expectedRevision?: number | undefined
  readonly expectedCommentsRevision?: number | undefined
}

function isEmptySessionOperationState(state: SessionOperationState): boolean {
  return (
    !state.choosingImages &&
    !state.sendingOperationId &&
    !state.stoppingOperationId &&
    !state.queueOperationId &&
    !state.error
  )
}

function isDismissibleSessionOperationErrorOnly(state: SessionOperationState): boolean {
  return (
    Boolean(state.error) &&
    !state.choosingImages &&
    !state.sendingOperationId &&
    !state.stoppingOperationId &&
    !state.queueOperationId
  )
}

export interface ComposerResidencySnapshot {
  readonly draftsBySession: Record<string, ConversationComposerDraft>
  readonly operationsBySession: Record<string, SessionOperationState>
  readonly restoringInput: boolean
}

export interface ComposerResidencyTransport {
  uploadImage(
    sessionId: string,
    clientImageId: string,
    file: File,
    signal: AbortSignal,
    onProgress?: () => void,
  ): Promise<ConversationImage>
  chooseImages(input: { sessionId: string }): Promise<RpcResult<ConversationImage[]>>
  releaseImage(sessionId: string, imageId: string): void
  releasePreparedInput(sessionId: string, inputId: string): void
}

export interface ComposerResidencyStoreOptions {
  readonly activeSessionId?: string | undefined
  readonly onNotice: (message: string) => void
  readonly tKey?: ((key: string) => string | undefined) | undefined
  readonly transport?: ComposerResidencyTransport | undefined
  readonly setTimeoutFn?:
    | ((fn: () => void, ms: number) => ReturnType<typeof setTimeout>)
    | undefined
  readonly clearTimeoutFn?: ((id: ReturnType<typeof setTimeout>) => void) | undefined
  readonly randomUUID?: (() => string) | undefined
}

const DEFAULT_COMPOSER_TRANSPORT: ComposerResidencyTransport = {
  uploadImage: (sessionId, clientImageId, file, signal, onProgress) =>
    uploadConversationImage(sessionId, clientImageId, file, signal, onProgress),
  chooseImages: (input) => window.pact.chooseConversationImages(input),
  releaseImage: (sessionId, imageId) => releaseDraftImage(sessionId, imageId),
  releasePreparedInput: (sessionId, inputId) => releasePreparedInput(sessionId, inputId),
}

/**
 * Pure TypeScript cross-session residency store for composer drafts, pending submissions,
 * pinned side-chat sync-back documents, return-to-composer locks, image preparation handles,
 * and per-session operation flags.
 *
 * Enforces the 512-session / 128 MiB / 512-image residency budgets, bounds LRU indexing
 * strictly to resident drafts, issues monotonic draft revisions so pruned empty drafts never
 * collide with late receipts, and never silently discards dirty user drafts or pending sends.
 */
interface ScopedComposerBucket {
  draftsBySession: Record<string, ConversationComposerDraft>
  operationsBySession: Record<string, SessionOperationState>
  latestDraft: { sessionId: string; draft: ConversationComposerDraft } | undefined
  pendingBySession: Map<string, PendingSubmission>
  pinnedSubmittedDrafts: Map<string, PinnedSubmittedDraft>
  lruOrder: Set<string>
}

export class ComposerResidencyStore {
  private activeScopeKey = 'local'
  private readonly scopedBuckets = new Map<string, ScopedComposerBucket>()
  private draftsBySession: Record<string, ConversationComposerDraft> = {}
  private operationsBySession: Record<string, SessionOperationState> = {}
  private latestDraft: { sessionId: string; draft: ConversationComposerDraft } | undefined
  private activeSessionId: string | undefined
  private returnOperation: ReturnedInputRead | undefined
  private draftCapacityNotified = false
  private revisionClock = 0
  private disposed = false
  private suppressTransportRelease = false
  private suppressEmit = false
  private pendingBySession = new Map<string, PendingSubmission>()
  private pinnedSubmittedDrafts = new Map<string, PinnedSubmittedDraft>()
  private readonly imageUploads = new Map<string, ComposerImageUploadOwner>()
  private readonly imageChoosers = new Map<string, AbortController>()
  private lruOrder = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private snapshot: ComposerResidencySnapshot = {
    draftsBySession: this.draftsBySession,
    operationsBySession: this.operationsBySession,
    restoringInput: false,
  }

  private onNotice: (message: string) => void
  private tKey: ((key: string) => string | undefined) | undefined
  private readonly transport: ComposerResidencyTransport
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void
  private readonly randomUUID: () => string

  constructor(options: ComposerResidencyStoreOptions) {
    this.activeSessionId = options.activeSessionId
    this.onNotice = options.onNotice
    this.tKey = options.tKey
    this.transport = options.transport ?? DEFAULT_COMPOSER_TRANSPORT
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => globalThis.setTimeout(fn, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => globalThis.clearTimeout(id))
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID())
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  readonly getSnapshot = (): ComposerResidencySnapshot => this.snapshot

  activate(): void {
    this.disposed = false
  }

  isDisposed(): boolean {
    return this.disposed
  }

  private tr(key: string, fallback: string): string {
    return this.tKey?.(key) ?? fallback
  }

  updateCallbacks(callbacks: {
    onNotice: (message: string) => void
    tKey?: ((key: string) => string | undefined) | undefined
  }): void {
    this.onNotice = callbacks.onNotice
    this.tKey = callbacks.tKey
  }

  setActiveScope(nextScopeKey = 'local'): void {
    if (nextScopeKey === this.activeScopeKey) return
    this.suppressEmit = true
    try {
      this.returnOperation?.controller.abort()
      this.returnOperation = undefined
      for (const [entryId, owner] of this.imageUploads) {
        owner.controller.abort()
        this.settleOrphanedPreparingImage(
          owner.sessionId,
          entryId,
          'Image upload cancelled when switching workspace.',
        )
      }
      this.imageUploads.clear()
      for (const [ownerSessionId, controller] of this.imageChoosers) {
        controller.abort()
        this.updateSessionOperations(ownerSessionId, (current) =>
          current.choosingImages ? { ...current, choosingImages: false } : current,
        )
      }
      this.imageChoosers.clear()
      for (const pending of this.pendingBySession.values()) {
        if (pending.inputPreparation) {
          pending.inputPreparation.abort()
          pending.inputId = undefined
          pending.inputPreparation = undefined
        }
      }
    } finally {
      this.suppressEmit = false
    }
    this.scopedBuckets.delete(this.activeScopeKey)
    this.scopedBuckets.set(this.activeScopeKey, {
      draftsBySession: this.draftsBySession,
      operationsBySession: this.operationsBySession,
      latestDraft: this.latestDraft,
      pendingBySession: this.pendingBySession,
      pinnedSubmittedDrafts: this.pinnedSubmittedDrafts,
      lruOrder: this.lruOrder,
    })
    while (this.scopedBuckets.size > MAX_SCOPED_COMPOSER_BUCKETS) {
      const oldestKey = this.scopedBuckets.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.scopedBuckets.get(oldestKey)
      this.scopedBuckets.delete(oldestKey)
      if (oldest) this.releaseBucketResources(oldest, false)
    }
    const existing = this.scopedBuckets.get(nextScopeKey)
    this.scopedBuckets.delete(nextScopeKey)
    if (existing) {
      this.draftsBySession = existing.draftsBySession
      this.operationsBySession = existing.operationsBySession
      this.latestDraft = existing.latestDraft
      this.pendingBySession = existing.pendingBySession
      this.pinnedSubmittedDrafts = existing.pinnedSubmittedDrafts
      this.lruOrder = existing.lruOrder
    } else {
      this.draftsBySession = {}
      this.operationsBySession = {}
      this.latestDraft = undefined
      this.pendingBySession = new Map()
      this.pinnedSubmittedDrafts = new Map()
      this.lruOrder = new Set()
    }
    this.activeScopeKey = nextScopeKey
    this.emit()
  }

  getActiveScopeKey(): string {
    return this.activeScopeKey
  }

  runInScope<T>(scopeKey: string, fn: () => T): T | undefined {
    if (this.disposed) return undefined
    if (scopeKey === this.activeScopeKey) return fn()
    const stored = this.scopedBuckets.get(scopeKey)
    if (!stored) return undefined
    const saved: ScopedComposerBucket = {
      draftsBySession: this.draftsBySession,
      operationsBySession: this.operationsBySession,
      latestDraft: this.latestDraft,
      pendingBySession: this.pendingBySession,
      pinnedSubmittedDrafts: this.pinnedSubmittedDrafts,
      lruOrder: this.lruOrder,
    }
    this.draftsBySession = stored.draftsBySession
    this.operationsBySession = stored.operationsBySession
    this.latestDraft = stored.latestDraft
    this.pendingBySession = stored.pendingBySession
    this.pinnedSubmittedDrafts = stored.pinnedSubmittedDrafts
    this.lruOrder = stored.lruOrder
    const prevSuppressRelease = this.suppressTransportRelease
    const prevSuppressEmit = this.suppressEmit
    this.suppressTransportRelease = true
    this.suppressEmit = true
    try {
      return fn()
    } finally {
      stored.draftsBySession = this.draftsBySession
      stored.operationsBySession = this.operationsBySession
      stored.latestDraft = this.latestDraft
      stored.pendingBySession = this.pendingBySession
      stored.pinnedSubmittedDrafts = this.pinnedSubmittedDrafts
      stored.lruOrder = this.lruOrder
      this.draftsBySession = saved.draftsBySession
      this.operationsBySession = saved.operationsBySession
      this.latestDraft = saved.latestDraft
      this.pendingBySession = saved.pendingBySession
      this.pinnedSubmittedDrafts = saved.pinnedSubmittedDrafts
      this.lruOrder = saved.lruOrder
      this.suppressTransportRelease = prevSuppressRelease
      this.suppressEmit = prevSuppressEmit
    }
  }

  evictScope(
    scopeKey: string,
    options?: { readonly releaseTransportAssets?: boolean | undefined },
  ): void {
    const releaseTransportAssets = options?.releaseTransportAssets ?? false
    const matches = (candidate: string): boolean =>
      candidate === scopeKey || candidate.startsWith(`${scopeKey}:`)
    for (const [key, stored] of this.scopedBuckets) {
      if (!matches(key)) continue
      this.scopedBuckets.delete(key)
      this.releaseBucketResources(stored, false)
    }
    if (matches(this.activeScopeKey)) {
      this.releaseBucketResources(
        {
          draftsBySession: this.draftsBySession,
          operationsBySession: this.operationsBySession,
          latestDraft: this.latestDraft,
          pendingBySession: this.pendingBySession,
          pinnedSubmittedDrafts: this.pinnedSubmittedDrafts,
          lruOrder: this.lruOrder,
        },
        releaseTransportAssets,
      )
      this.returnOperation?.controller.abort()
      this.returnOperation = undefined
      for (const owner of this.imageUploads.values()) owner.controller.abort()
      this.imageUploads.clear()
      for (const owner of this.imageChoosers.values()) owner.abort()
      this.imageChoosers.clear()
      this.draftsBySession = {}
      this.operationsBySession = {}
      this.latestDraft = undefined
      this.lruOrder = new Set()
      this.pendingBySession = new Map()
      this.pinnedSubmittedDrafts = new Map()
      this.emit()
    }
  }

  private releaseBucketResources(
    bucket: ScopedComposerBucket,
    releaseTransportAssets: boolean,
  ): void {
    if (releaseTransportAssets) {
      const isHeld = (sessionId: string, imageId: string): boolean => {
        if (bucket.pendingBySession.get(sessionId)?.imageIds.includes(imageId)) return true
        for (const pinned of bucket.pinnedSubmittedDrafts.values()) {
          if (pinned.sessionId === sessionId && pinned.imageIds.includes(imageId)) return true
        }
        return false
      }
      for (const [ownerSessionId, draft] of Object.entries(bucket.draftsBySession)) {
        const released = new Set<string>()
        for (const entry of draft.images ?? []) {
          if (
            entry.image &&
            !released.has(entry.image.id) &&
            !isHeld(ownerSessionId, entry.image.id)
          ) {
            released.add(entry.image.id)
            this.transport.releaseImage(ownerSessionId, entry.image.id)
          }
        }
      }
    }
    for (const [ownerSessionId, pending] of bucket.pendingBySession) {
      pending.inputPreparation?.abort()
      if (releaseTransportAssets && pending.inputPreparation && pending.inputId) {
        this.transport.releasePreparedInput(ownerSessionId, pending.inputId)
      }
    }
  }

  setActiveSession(sessionId: string | undefined, scopeKey?: string): void {
    if (scopeKey !== undefined && scopeKey !== this.activeScopeKey) {
      this.setActiveScope(scopeKey)
    }
    this.activeSessionId = sessionId
    if (sessionId) {
      const draft = this.draftsBySession[sessionId]
      if (draft) this.touchLru(sessionId)
      if (
        this.latestDraft?.sessionId !== sessionId ||
        (draft?.revision ?? 0) >= (this.latestDraft?.draft.revision ?? 0)
      ) {
        this.latestDraft = { sessionId, draft: draft ?? { text: '' } }
      }
    }
  }

  getActiveSessionId(): string | undefined {
    return this.activeSessionId
  }

  getDraft(sessionId: string): ConversationComposerDraft | undefined {
    return this.draftsBySession[sessionId]
  }

  getDraftsBySession(): Record<string, ConversationComposerDraft> {
    return this.draftsBySession
  }

  getLatestDraft(sessionId: string): ConversationComposerDraft | undefined {
    return this.latestDraft?.sessionId === sessionId
      ? this.latestDraft.draft
      : this.draftsBySession[sessionId]
  }

  getLruSessionOrder(): string[] {
    return [...this.lruOrder]
  }

  getOperations(sessionId: string): SessionOperationState | undefined {
    return this.operationsBySession[sessionId]
  }

  getAllOperations(): Record<string, SessionOperationState> {
    return this.operationsBySession
  }

  getPendingSubmission(sessionId: string): PendingSubmission | undefined {
    return this.pendingBySession.get(sessionId)
  }

  hasPendingSubmission(sessionId: string): boolean {
    return this.pendingBySession.has(sessionId)
  }

  setPendingSubmission(sessionId: string, submission: PendingSubmission): void {
    this.pendingBySession.set(sessionId, submission)
  }

  deletePendingSubmission(sessionId: string): void {
    const pending = this.pendingBySession.get(sessionId)
    if (!pending) return
    this.pendingBySession.delete(sessionId)
    this.releaseUnheldImages(sessionId, pending.imageIds)
  }

  pinSubmittedDraft(
    sessionId: string,
    operationId: string,
    sourceDocument: ConversationComposerDraft,
    imageIds: readonly string[],
    payload?: {
      readonly content?: string | undefined
      readonly commentIds?: readonly string[] | undefined
      readonly skills?: readonly ComposerSkillSelection[] | undefined
      readonly userInformation?: UserInformationDeclaration | undefined
      readonly expectedRevision?: number | undefined
      readonly expectedCommentsRevision?: number | undefined
    },
  ): boolean {
    if (this.disposed) return false
    const candidate: PinnedSubmittedDraft = {
      sessionId,
      sourceDocument,
      imageIds: [...imageIds],
      ...(payload?.content !== undefined ? { content: payload.content } : {}),
      ...(payload?.commentIds ? { commentIds: [...payload.commentIds] } : {}),
      ...(payload?.skills ? { skills: [...payload.skills] } : {}),
      ...(payload?.userInformation ? { userInformation: payload.userInformation } : {}),
      ...(payload?.expectedRevision !== undefined
        ? { expectedRevision: payload.expectedRevision }
        : {}),
      ...(payload?.expectedCommentsRevision !== undefined
        ? { expectedCommentsRevision: payload.expectedCommentsRevision }
        : {}),
    }
    if (
      !this.admitResidency(this.draftsBySession, undefined, undefined, {
        operationId,
        value: candidate,
      })
    ) {
      return false
    }
    this.pinnedSubmittedDrafts.set(operationId, candidate)
    return true
  }

  releaseSubmittedDraft(operationId: string): void {
    const pinned = this.pinnedSubmittedDrafts.get(operationId)
    if (!pinned) return
    this.pinnedSubmittedDrafts.delete(operationId)
    this.releaseUnheldImages(pinned.sessionId, pinned.imageIds)
  }

  isImageHeld(sessionId: string, imageId: string): boolean {
    if (this.draftsBySession[sessionId]?.images?.some((entry) => entry.image?.id === imageId)) {
      return true
    }
    if (
      this.returnOperation?.sessionId === sessionId &&
      this.returnOperation.draft?.images?.some((entry) => entry.image?.id === imageId)
    ) {
      return true
    }
    return this.isImageHeldBySubmission(sessionId, imageId)
  }

  releaseUnheldImages(sessionId: string, imageIds: readonly string[]): void {
    if (this.suppressTransportRelease) return
    const seen = new Set<string>()
    for (const imageId of imageIds) {
      if (seen.has(imageId)) continue
      seen.add(imageId)
      if (!this.isImageHeld(sessionId, imageId)) {
        this.transport.releaseImage(sessionId, imageId)
      }
    }
  }

  prepareReturnDraft(
    owner: ReturnedInputRead,
    candidate: Omit<ConversationComposerDraft, 'revision'>,
  ): ConversationComposerDraft | undefined {
    if (
      this.disposed ||
      this.returnOperation !== owner ||
      this.activeSessionId !== owner.sessionId
    ) {
      return undefined
    }
    const existing = this.draftsBySession[owner.sessionId]
    const before = existing?.text ?? ''
    if (candidate.text !== before) {
      try {
        assertComposerEditCapacity(before, 0, before.length, candidate.text)
      } catch (error) {
        if (!this.draftCapacityNotified) {
          this.onNotice(
            error instanceof Error
              ? error.message
              : this.tr('composer.draft.kept', 'Your previous draft was kept.'),
          )
        }
        this.draftCapacityNotified = true
        return undefined
      }
    }
    const reserved: ConversationComposerDraft = {
      ...candidate,
      revision: this.allocateMonotonicRevision(undefined),
    }
    const next: Record<string, ConversationComposerDraft> = {
      ...this.draftsBySession,
      [owner.sessionId]: reserved,
    }
    for (const id of [...this.lruOrder, ...Object.keys(next)]) {
      const value = next[id]
      if (
        value &&
        id !== owner.sessionId &&
        !this.pendingBySession.has(id) &&
        !this.hasPinnedDraftForSession(id) &&
        emptyComposerDraft(value)
      ) {
        delete next[id]
      }
    }
    const previousDraft = owner.draft
    owner.draft = reserved
    if (!this.admitResidency(next)) {
      if (previousDraft !== undefined) owner.draft = previousDraft
      else delete owner.draft
      return undefined
    }
    return reserved
  }

  commitPreparedReturn(owner: ReturnedInputRead, expectedBaseRevision: number): boolean {
    if (
      this.disposed ||
      this.returnOperation !== owner ||
      this.activeSessionId !== owner.sessionId ||
      !owner.draft
    ) {
      return false
    }
    const ownerSessionId = owner.sessionId
    if ((this.draftsBySession[ownerSessionId]?.revision ?? 0) !== expectedBaseRevision) {
      return false
    }
    const reserved = owner.draft
    const next: Record<string, ConversationComposerDraft> = {
      ...this.draftsBySession,
      [ownerSessionId]: reserved,
    }
    const prunedIds: string[] = []
    for (const id of [...this.lruOrder, ...Object.keys(next)]) {
      const value = next[id]
      if (
        value &&
        id !== ownerSessionId &&
        !this.pendingBySession.has(id) &&
        !this.hasPinnedDraftForSession(id) &&
        emptyComposerDraft(value)
      ) {
        delete next[id]
        prunedIds.push(id)
      }
    }
    for (const id of prunedIds) this.lruOrder.delete(id)
    this.touchLru(ownerSessionId)
    this.returnOperation = undefined
    this.draftsBySession = next
    if (this.activeSessionId === ownerSessionId) {
      this.latestDraft = { sessionId: ownerSessionId, draft: reserved }
    }
    this.emit()
    return true
  }

  getReturnOperation(): ReturnedInputRead | undefined {
    return this.returnOperation
  }

  setReturnOperation(value: ReturnedInputRead | undefined): void {
    const wasRestoring = Boolean(this.returnOperation)
    this.returnOperation = value
    if (Boolean(value) !== wasRestoring) this.emit()
  }

  getImageUploads(): Map<string, ComposerImageUploadOwner> {
    return this.imageUploads
  }

  getImageChoosers(): Map<string, AbortController> {
    return this.imageChoosers
  }

  abortSessionImagePreparation(sessionId: string): void {
    for (const [id, upload] of this.imageUploads) {
      if (upload.sessionId !== sessionId) continue
      upload.controller.abort()
      this.imageUploads.delete(id)
    }
    this.imageChoosers.get(sessionId)?.abort()
    this.imageChoosers.delete(sessionId)
    this.updateSessionOperations(sessionId, (value) => ({ ...value, choosingImages: false }))
  }

  markCancelledPreparingImagesFailed(sessionId: string): void {
    const value = this.draftsBySession[sessionId]
    const failed = value?.images?.some(
      (image) => image.status === 'preparing' && !this.imageUploads.has(image.id),
    )
    if (!failed || !value) return
    this.putDraft(sessionId, {
      ...value,
      revision: undefined,
      images: value.images?.map((image) =>
        image.status === 'preparing' && !this.imageUploads.has(image.id)
          ? Object.assign({}, image, {
              status: 'failed' as const,
              error: this.tr(
                'composer.draft.image_upload_cancelled',
                'Image upload was cancelled. Remove it and try again.',
              ),
            })
          : image,
      ),
    })
  }

  admitResidency(
    drafts: Record<string, ConversationComposerDraft>,
    pendingCandidate?: { sessionId: string; value: PendingSubmission },
    textCandidate?: { sessionId: string; chars: number },
    pinnedCandidate?: { operationId: string; value: PinnedSubmittedDraft },
  ): boolean {
    // Immutable document identity shares the current draft with a frozen pending Send / Sync.
    const documents = new Set<ConversationComposerDraft>(
      Object.entries(drafts)
        .filter(
          ([id, value]) =>
            id === (textCandidate?.sessionId ?? this.activeSessionId) ||
            this.pendingBySession.has(id) ||
            this.hasPinnedDraftForSession(id) ||
            !emptyComposerDraft(value),
        )
        .map(([, value]) => value),
    )
    if (this.returnOperation?.draft) documents.add(this.returnOperation.draft)
    let bytes = this.returnOperation?.commentBytes ?? 0
    let items = 0
    const pending = new Map(this.pendingBySession)
    if (pendingCandidate) pending.set(pendingCandidate.sessionId, pendingCandidate.value)
    const pinned = new Map(this.pinnedSubmittedDrafts)
    if (pinnedCandidate) pinned.set(pinnedCandidate.operationId, pinnedCandidate.value)
    const heldSources = new Set<ConversationComposerDraft>([
      ...[...pending.values()].map((value) => value.sourceDocument),
      ...[...pinned.values()].map((value) => value.sourceDocument),
    ])
    for (const value of pinned.values()) {
      documents.add(value.sourceDocument)
      items += 1
      bytes +=
        1024 +
        bodyTextEncoder.encode(
          JSON.stringify({
            imageIds: value.imageIds,
            commentIds: value.commentIds,
            skills: value.skills,
            userInformation: value.userInformation,
            expectedRevision: value.expectedRevision,
            expectedCommentsRevision: value.expectedCommentsRevision,
          }),
        ).byteLength
      if (value.content !== undefined && value.content !== value.sourceDocument.text) {
        bytes += value.content.length * 2
      }
    }
    for (const value of pending.values()) {
      documents.add(value.sourceDocument)
      items += 1
      bytes +=
        1024 +
        bodyTextEncoder.encode(
          JSON.stringify({
            skills: value.skills,
            imageIds: value.imageIds,
            terminalAttachments: value.terminalAttachments,
            conversationAttachments: value.conversationAttachments,
            route: value.route,
            routeIntent: value.routeIntent,
            composerRevision: value.composerRevision,
            commentIds: value.commentIds,
            replyToDecision: value.replyToDecision,
            askOnly: value.askOnly,
            replaceTask: value.replaceTask,
            userInformation: value.userInformation,
          }),
        ).byteLength
      if (value.content !== value.sourceDocument.text) bytes += value.content.length * 2
      if (
        value.composerSnapshot !== value.sourceDocument.text &&
        value.composerSnapshot !== value.content
      ) {
        bytes += value.composerSnapshot.length * 2
      }
    }
    for (const value of documents) {
      if (textCandidate && value === drafts[textCandidate.sessionId] && !heldSources.has(value))
        continue
      items += 1
      bytes +=
        value.text.length * 2 +
        1024 +
        bodyTextEncoder.encode(
          JSON.stringify({
            skills: value.skills,
            images: value.images,
            terminalAttachments: value.terminalAttachments,
            conversationAttachments: value.conversationAttachments,
            mention: value.mention,
            route: value.route,
            returnedInputOperationId: value.returnedInputOperationId,
            queueReturnOperationId: value.queueReturnOperationId,
            decisionAnswers: value.decisionAnswers,
            userInformation: value.userInformation,
          }),
        ).byteLength
      if (value.decisionAnswers) bytes += JSON.stringify(value.decisionAnswers).length * 2
      if (value.userInformation) bytes += JSON.stringify(value.userInformation).length * 2
      if (bytes > COMPOSER_DRAFT_BYTES || items > COMPOSER_DRAFT_ITEMS) break
    }
    if (textCandidate) {
      items += 1
      bytes += textCandidate.chars * 2 + 64 * 1024 + 1024
      const answers = drafts[textCandidate.sessionId]?.decisionAnswers
      if (answers) bytes += JSON.stringify(answers).length * 3
      const declaration = JSON.stringify(drafts[textCandidate.sessionId]?.userInformation ?? null)
      bytes += bodyTextEncoder.encode(declaration).byteLength + declaration.length * 2
      const terminalDrafts = drafts[textCandidate.sessionId]?.terminalAttachments
      if (terminalDrafts?.length) {
        const serializedTerminals = JSON.stringify(terminalDrafts)
        bytes +=
          bodyTextEncoder.encode(serializedTerminals).byteLength + serializedTerminals.length * 2
      }
      const conversationDrafts = drafts[textCandidate.sessionId]?.conversationAttachments
      if (conversationDrafts?.length) {
        const serializedConversations = JSON.stringify(conversationDrafts)
        bytes +=
          bodyTextEncoder.encode(serializedConversations).byteLength +
          serializedConversations.length * 2
      }
    }
    const imageIdentities = new Set(
      [...documents].flatMap((value) =>
        (value.images ?? []).map((image) => image.image?.id ?? image.id),
      ),
    )
    for (const value of pending.values()) for (const id of value.imageIds) imageIdentities.add(id)
    for (const value of pinned.values()) for (const id of value.imageIds) imageIdentities.add(id)
    if (
      bytes <= COMPOSER_DRAFT_BYTES &&
      items <= COMPOSER_DRAFT_ITEMS &&
      imageIdentities.size <= 512
    ) {
      this.draftCapacityNotified = false
      return true
    }
    if (!this.draftCapacityNotified) {
      this.onNotice(
        this.tr(
          'composer.draft.memory_budget',
          'Open drafts and pending messages need too much memory. Your previous draft was kept.',
        ),
      )
    }
    this.draftCapacityNotified = true
    return false
  }

  admitComposerEdit(sessionId: string | undefined, nextChars: number): boolean {
    if (!sessionId) return false
    return this.admitResidency(this.draftsBySession, undefined, { sessionId, chars: nextChars })
  }

  putDraft(ownerSessionId: string, draft: ConversationComposerDraft): boolean {
    if (this.disposed) return false
    const existing = this.draftsBySession[ownerSessionId]
    const before = existing?.text ?? ''
    // Only charge editor formatting work when the document text itself changes;
    // metadata-only updates (image readiness, receipts, route) still enforce residency caps below.
    if (draft.text !== before) {
      try {
        assertComposerEditCapacity(before, 0, before.length, draft.text)
      } catch (error) {
        if (!this.draftCapacityNotified) {
          this.onNotice(
            error instanceof Error
              ? error.message
              : this.tr('composer.draft.kept', 'Your previous draft was kept.'),
          )
        }
        this.draftCapacityNotified = true
        return false
      }
    }
    const normalizedDraft: ConversationComposerDraft = {
      ...draft,
      revision: this.allocateMonotonicRevision(draft.revision),
    }
    const next: Record<string, ConversationComposerDraft> = {
      ...this.draftsBySession,
      [ownerSessionId]: normalizedDraft,
    }
    // Empty inactive documents carry no user input or unknown-delivery evidence; evict them in LRU order.
    const prunedIds: string[] = []
    for (const id of [...this.lruOrder, ...Object.keys(next)]) {
      const value = next[id]
      if (
        value &&
        id !== ownerSessionId &&
        !this.pendingBySession.has(id) &&
        !this.hasPinnedDraftForSession(id) &&
        this.returnOperation?.sessionId !== id &&
        emptyComposerDraft(value)
      ) {
        delete next[id]
        prunedIds.push(id)
      }
    }
    if (!this.admitResidency(next)) return false
    for (const id of prunedIds) this.lruOrder.delete(id)
    this.touchLru(ownerSessionId)
    this.draftsBySession = next
    if (this.activeSessionId === ownerSessionId) {
      this.latestDraft = { sessionId: ownerSessionId, draft: normalizedDraft }
    }
    this.emit()
    return true
  }

  setComposer(sessionId: string | undefined, value: string): void {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return
    const previous = this.draftsBySession[sessionId]
    this.putDraft(sessionId, {
      ...previous,
      text: value,
      revision: undefined,
    })
  }

  setComposerDocument(sessionId: string | undefined, document: ComposerDocument): boolean {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return false
    const previous =
      this.latestDraft?.sessionId === sessionId ? this.latestDraft.draft : { text: '' }
    // Return receipts are settled by the store, never by an editor callback (including IME).
    const { returnedInputOperationId: _editingContext, ...editing } = document
    const draft: ConversationComposerDraft = {
      ...previous,
      ...editing,
      route:
        previous.returnedInputOperationId || previous.queueReturnOperationId
          ? editing.route
          : releaseComposerRoute(editing.route),
      revision: undefined,
    }
    return this.putDraft(sessionId, draft)
  }

  setComposerUserInformation(
    sessionId: string | undefined,
    userInformation: UserInformationDeclaration | undefined,
  ): boolean {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return false
    if (
      userInformation &&
      bodyTextEncoder.encode(JSON.stringify(userInformation)).byteLength > 4096
    ) {
      this.onNotice(
        this.tr(
          'composer.draft.info_too_long',
          'This information is too long. Your previous draft was kept.',
        ),
      )
      return false
    }
    const previous = this.draftsBySession[sessionId] ?? { text: '' }
    return this.putDraft(sessionId, {
      ...previous,
      // Each field edit gets a fresh identity, including a change back to earlier text.
      userInformation: userInformation ? { ...userInformation } : undefined,
      revision: undefined,
    })
  }

  clearCancelledInformation(ownerSessionId: string, expected: UserInformationDeclaration): boolean {
    const previous = this.draftsBySession[ownerSessionId]
    if (
      !previous ||
      expected.state.status !== 'unanswered' ||
      previous.userInformation !== expected
    ) {
      return false
    }
    return this.putDraft(ownerSessionId, {
      ...previous,
      userInformation: undefined,
      revision: undefined,
    })
  }

  setDecisionDraft(sessionId: string | undefined, decisionAnswers: DecisionAnswerDraft): boolean {
    const sending = Boolean(sessionId && this.operationsBySession[sessionId]?.sendingOperationId)
    if (!sessionId || sending || this.returnOperation?.sessionId === sessionId) return false
    const previous = this.draftsBySession[sessionId] ?? { text: '' }
    if (
      hasDecisionAnswers(previous.decisionAnswers) &&
      !sameDecision(previous.decisionAnswers?.reference, decisionAnswers.reference)
    ) {
      return false
    }
    if (
      (decisionAnswers.originalReply?.length ?? 0) > 4096 ||
      (decisionAnswers.questions.length > 0 && Boolean(decisionAnswers.originalReply?.trim())) ||
      decisionAnswers.questions.length > 3 ||
      Object.keys(decisionAnswers.answers).length > 3 ||
      Object.entries(decisionAnswers.answers).some(([id, answer]) => {
        const question = decisionAnswers.questions.find((item) => item.id === id)
        return (
          !question ||
          answer.text.length > 4096 ||
          answer.optionIds.length > (question.selection === 'single' ? 1 : 6) ||
          answer.optionIds.some(
            (optionId) => !question.options?.some((option) => option.id === optionId),
          )
        )
      })
    ) {
      return false
    }
    return this.putDraft(sessionId, {
      ...previous,
      decisionAnswers,
      revision: undefined,
    })
  }

  clearDecisionDraft(sessionId: string | undefined, keepInMessage: boolean): boolean {
    const sending = Boolean(sessionId && this.operationsBySession[sessionId]?.sendingOperationId)
    if (!sessionId || sending || this.returnOperation?.sessionId === sessionId) return false
    const previous = this.draftsBySession[sessionId]
    if (!previous?.decisionAnswers) return true
    const saved = keepInMessage ? formatDecisionAnswers(previous.decisionAnswers) : ''
    return this.putDraft(sessionId, {
      ...previous,
      text: saved ? [previous.text, saved].filter(Boolean).join('\n\n') : previous.text,
      decisionAnswers: undefined,
      revision: undefined,
    })
  }

  setComposerSkills(sessionId: string | undefined, skills: ComposerSkillSelection[]): void {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return
    const previous = this.draftsBySession[sessionId]
    this.putDraft(sessionId, {
      ...previous,
      text: previous?.text ?? '',
      skills,
      revision: undefined,
    })
  }

  setComposerMention(
    sessionId: string | undefined,
    value: ConversationComposerMention | undefined,
  ): void {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return
    const previous = this.draftsBySession[sessionId]
    this.putDraft(sessionId, {
      ...previous,
      text: previous?.text ?? '',
      mention: value,
      revision: undefined,
    })
  }

  seedDraft(
    targetSessionId: string,
    value: ComposerDocument,
    options?: { onConflict?: (() => void) | undefined },
  ): boolean {
    const existing = this.getLatestDraft(targetSessionId)
    const nextRoute = value.route ? releaseComposerRoute(value.route) : undefined
    const hasExistingContent = Boolean(
      existing &&
      (existing.text.trim().length > 0 ||
        (existing.skills?.length ?? 0) > 0 ||
        Boolean(existing.mention) ||
        (existing.images?.length ?? 0) > 0 ||
        (existing.terminalAttachments?.length ?? 0) > 0 ||
        (existing.conversationAttachments?.length ?? 0) > 0),
    )
    if (hasExistingContent && existing) {
      const existingSkills = existing.skills ?? []
      const sameSkills =
        existingSkills.length === value.skills.length &&
        existingSkills.every((skill, index) => {
          const other = value.skills[index]
          if (!other || skill.id !== other.id || skill.name !== other.name) return false
          if ('origin' in skill && 'origin' in other) return skill.scope === other.scope
          if ('agentId' in skill && 'agentId' in other) return skill.agentId === other.agentId
          return false
        })
      const sameMention =
        JSON.stringify(existing.mention ?? null) === JSON.stringify(value.mention ?? null)
      const sameRoute = JSON.stringify(existing.route ?? null) === JSON.stringify(nextRoute ?? null)
      const hasImages = (existing.images?.length ?? 0) > 0
      const hasTerminals = (existing.terminalAttachments?.length ?? 0) > 0
      const hasConversations = (existing.conversationAttachments?.length ?? 0) > 0
      if (
        hasImages ||
        hasTerminals ||
        hasConversations ||
        existing.text !== value.text ||
        !sameSkills ||
        !sameMention ||
        !sameRoute
      ) {
        options?.onConflict?.()
        return false
      }
    }
    const next: ConversationComposerDraft = {
      ...existing,
      text: value.text,
      skills: value.skills.length ? value.skills : undefined,
      mention: value.mention,
      route: nextRoute,
      returnedInputOperationId: undefined,
      queueReturnOperationId: undefined,
      revision: undefined,
    }
    const admitted = this.putDraft(targetSessionId, next)
    if (admitted && this.activeSessionId === targetSessionId) {
      const committed = this.draftsBySession[targetSessionId] ?? next
      this.latestDraft = { sessionId: targetSessionId, draft: committed }
    }
    return admitted
  }

  clearSubmittedDraft(
    targetSessionId: string,
    expectedRevision: number,
    consumedImageIds: readonly string[] = [],
    options?: {
      operationId?: string | undefined
      expectedDocument?: ConversationComposerDraft | undefined
    },
  ): void {
    const pinned = options?.operationId
      ? this.pinnedSubmittedDrafts.get(options.operationId)
      : undefined
    if (options?.operationId) this.pinnedSubmittedDrafts.delete(options.operationId)
    const latest = this.getLatestDraft(targetSessionId)
    if (latest) {
      const currentRevision = latest.revision ?? 0
      const expectedDoc = options?.expectedDocument ?? pinned?.sourceDocument
      const matchesDocument =
        currentRevision === expectedRevision && (!expectedDoc || latest === expectedDoc)
      const remainingImages = latest.images?.filter(
        (entry) => !entry.image || !consumedImageIds.includes(entry.image.id),
      )
      const cleared: ConversationComposerDraft = matchesDocument
        ? {
            ...(remainingImages?.length ? { images: remainingImages } : {}),
            text: '',
            revision: undefined,
          }
        : {
            ...latest,
            ...(remainingImages !== undefined
              ? { images: remainingImages.length ? remainingImages : undefined }
              : {}),
            revision: undefined,
          }
      this.putDraft(targetSessionId, cleared)
      if (this.latestDraft?.sessionId === targetSessionId) {
        const committed = this.draftsBySession[targetSessionId] ?? cleared
        this.latestDraft = { sessionId: targetSessionId, draft: committed }
      }
    }
    this.releaseUnheldImages(targetSessionId, [...consumedImageIds, ...(pinned?.imageIds ?? [])])
  }

  updateImages(ownerSessionId: string, update: (images: DraftImage[]) => DraftImage[]): boolean {
    return this.updateImagesInternal(ownerSessionId, update) === 'ok'
  }

  private updateImagesInternal(
    ownerSessionId: string,
    update: (images: DraftImage[]) => DraftImage[],
  ): 'ok' | 'locked_by_return' | 'rejected' {
    if (this.disposed) return 'rejected'
    if (this.returnOperation?.sessionId === ownerSessionId) return 'locked_by_return'
    const draft = this.draftsBySession[ownerSessionId] ?? { text: '' }
    const images = update(draft.images ?? [])
    const resident = Object.values(this.draftsBySession).reduce(
      (count, value) => count + (value.images?.length ?? 0),
      0,
    )
    if (
      images.length > IMAGE_REFERENCE_ITEMS ||
      resident - (draft.images?.length ?? 0) + images.length > 512
    ) {
      this.onNotice(
        this.tr(
          'composer.draft.too_many_images',
          'Open drafts have too many images. Remove an image before adding another.',
        ),
      )
      return 'rejected'
    }
    return this.putDraft(ownerSessionId, {
      ...draft,
      images,
      revision: undefined,
    })
      ? 'ok'
      : 'rejected'
  }

  async addComposerImages(
    ownerSessionId: string | undefined,
    files: readonly File[],
  ): Promise<void> {
    if (!ownerSessionId || !files.length || this.returnOperation || this.disposed) return
    const originScopeKey = this.activeScopeKey
    const bytes = files.reduce((total, file) => total + file.size, 0)
    const retained = [...this.imageUploads.values()]
    if (
      retained.reduce((total, owner) => total + owner.bytes, 0) + bytes > 1024 * 1024 * 1024 ||
      retained
        .filter((owner) => owner.sessionId === ownerSessionId)
        .reduce((total, owner) => total + owner.bytes, 0) +
        bytes >
        256 * 1024 * 1024
    ) {
      this.onNotice(
        this.tr(
          'composer.draft.images_memory_budget',
          'These images need too much memory to prepare together. Add them in smaller groups.',
        ),
      )
      return
    }
    const entries: DraftImage[] = files.map((file) => ({
      id: this.randomUUID(),
      name: file.name,
      status: 'preparing',
    }))
    if (!this.updateImages(ownerSessionId, (current) => [...current, ...entries])) return
    // Sequential preparation keeps one segment and one active upload per chosen group.
    for (const [index, file] of files.entries()) {
      const entry = entries[index]!
      this.imageUploads.set(entry.id, {
        sessionId: ownerSessionId,
        controller: new AbortController(),
        bytes: file.size,
      })
    }
    for (const [index, file] of files.entries()) {
      const entry = entries[index]!
      const owner = this.imageUploads.get(entry.id)
      if (!owner) continue
      const INACTIVITY_TIMEOUT_MS = 35_000
      const TOTAL_UPLOAD_CEILING_MS = 180_000
      let inactivityTimer = this.setTimeoutFn(() => owner.controller.abort(), INACTIVITY_TIMEOUT_MS)
      const ceilingTimer = this.setTimeoutFn(
        () => owner.controller.abort(),
        TOTAL_UPLOAD_CEILING_MS,
      )
      const resetInactivityTimer = (): void => {
        if (this.disposed || owner.controller.signal.aborted) return
        this.clearTimeoutFn(inactivityTimer)
        inactivityTimer = this.setTimeoutFn(() => owner.controller.abort(), INACTIVITY_TIMEOUT_MS)
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- Each file has one cancellable bounded upload; queued Files retain only their source handle.
        const image = await this.transport.uploadImage(
          ownerSessionId,
          entry.id,
          file,
          owner.controller.signal,
          resetInactivityTimer,
        )
        if (this.activeScopeKey !== originScopeKey) continue
        if (
          this.disposed ||
          owner.controller.signal.aborted ||
          !this.draftsBySession[ownerSessionId]?.images?.some((value) => value.id === entry.id)
        ) {
          this.transport.releaseImage(ownerSessionId, image.id)
          continue
        }
        const updateOutcome = this.updateImagesInternal(ownerSessionId, (current) =>
          current.map((value) =>
            value.id === entry.id ? { ...value, status: 'ready', image } : value,
          ),
        )
        if (updateOutcome !== 'ok') {
          this.transport.releaseImage(ownerSessionId, image.id)
          // While a return-to-composer claim owns the session lock, do not rewrite the old
          // draft's revision; failure/cancellation cleanup settles any orphaned placeholder later.
          if (updateOutcome === 'rejected') {
            this.settleOrphanedPreparingImage(
              ownerSessionId,
              entry.id,
              this.tr(
                'composer.draft.image_memory_budget',
                'Open drafts need too much memory for this image. Remove it and try again.',
              ),
            )
          }
        }
      } catch (error) {
        if (this.activeScopeKey !== originScopeKey) continue
        if (!this.disposed && !owner.controller.signal.aborted) {
          const message =
            error instanceof Error
              ? error.message
              : this.tr('composer.draft.image_add_failed', 'Image could not be added.')
          const updateOutcome = this.updateImagesInternal(ownerSessionId, (current) =>
            current.map((value) =>
              value.id === entry.id ? { ...value, status: 'failed', error: message } : value,
            ),
          )
          if (updateOutcome === 'rejected') {
            this.settleOrphanedPreparingImage(ownerSessionId, entry.id, message)
          }
        } else if (
          !this.disposed &&
          this.draftsBySession[ownerSessionId]?.images?.some((value) => value.id === entry.id)
        ) {
          const timeoutMessage = this.tr(
            'composer.draft.image_add_timeout',
            'Adding this image took too long. Remove it and try again.',
          )
          const updateOutcome = this.updateImagesInternal(ownerSessionId, (current) =>
            current.map((value) =>
              value.id === entry.id ? { ...value, status: 'failed', error: timeoutMessage } : value,
            ),
          )
          if (updateOutcome === 'rejected') {
            this.settleOrphanedPreparingImage(ownerSessionId, entry.id, timeoutMessage)
          }
        }
      } finally {
        this.clearTimeoutFn(inactivityTimer)
        this.clearTimeoutFn(ceilingTimer)
        if (this.imageUploads.get(entry.id) === owner) this.imageUploads.delete(entry.id)
      }
    }
  }

  async chooseComposerImages(ownerSessionId: string | undefined): Promise<void> {
    if (!ownerSessionId || this.imageChoosers.size || this.returnOperation || this.disposed) return
    const originScopeKey = this.activeScopeKey
    const controller = new AbortController()
    this.imageChoosers.set(ownerSessionId, controller)
    this.updateSessionOperations(ownerSessionId, (current) => ({
      ...current,
      choosingImages: true,
    }))
    try {
      const images = unwrapRpcResult(
        await this.transport.chooseImages({ sessionId: ownerSessionId }),
      )
      if (this.activeScopeKey !== originScopeKey) return
      const stillOwner =
        !this.disposed &&
        !controller.signal.aborted &&
        this.imageChoosers.get(ownerSessionId) === controller
      if (
        !stillOwner ||
        !this.updateImages(ownerSessionId, (current) => [
          ...current,
          ...images.map((image) => ({
            id: image.id,
            name: image.name,
            status: 'ready' as const,
            image,
          })),
        ])
      ) {
        for (const image of images) this.transport.releaseImage(ownerSessionId, image.id)
      }
    } catch (error) {
      if (
        this.activeScopeKey === originScopeKey &&
        !this.disposed &&
        !controller.signal.aborted &&
        this.imageChoosers.get(ownerSessionId) === controller
      ) {
        this.onNotice(
          error instanceof Error
            ? error.message
            : this.tr(
                'composer.draft.images_add_failed',
                'Images could not be added. Your draft was kept.',
              ),
        )
      }
    } finally {
      if (
        this.activeScopeKey === originScopeKey &&
        this.imageChoosers.get(ownerSessionId) === controller
      ) {
        this.imageChoosers.delete(ownerSessionId)
        if (!this.disposed && !controller.signal.aborted) {
          this.updateSessionOperations(ownerSessionId, (current) => ({
            ...current,
            choosingImages: false,
          }))
        }
      }
    }
  }

  removeComposerImage(sessionId: string | undefined, id: string): void {
    if (!sessionId || this.returnOperation?.sessionId === sessionId) return
    const entry = this.draftsBySession[sessionId]?.images?.find((image) => image.id === id)
    if (!entry) return
    const updated = this.updateImages(sessionId, (current) =>
      current.filter((image) => image.id !== id),
    )
    if (!updated) return
    this.imageUploads.get(id)?.controller.abort()
    this.imageUploads.delete(id)
    if (entry.image) {
      this.releaseUnheldImages(sessionId, [entry.image.id])
    }
  }

  addComposerTerminalAttachment(
    ownerSessionId: string | undefined,
    attachment: ComposerTerminalAttachmentDraft,
  ): 'added' | 'updated' | 'limit' | 'locked' {
    if (
      !ownerSessionId ||
      this.disposed ||
      this.returnOperation?.sessionId === ownerSessionId ||
      Boolean(this.operationsBySession[ownerSessionId]?.sendingOperationId)
    ) {
      return 'locked'
    }
    const previous = this.draftsBySession[ownerSessionId] ?? { text: '' }
    const current = previous.terminalAttachments ?? []
    const nextAttachmentId = attachment.attachmentId ?? this.randomUUID()
    const existingIndex = current.findIndex((item) => item.terminalId === attachment.terminalId)
    if (existingIndex >= 0) {
      const existing = current[existingIndex]!
      const preserveSameEpochSnapshot =
        attachment.capturedText === undefined &&
        existing.capturedText !== undefined &&
        existing.inputEpoch !== undefined &&
        existing.inputEpoch === attachment.inputEpoch
      const replacement: ComposerTerminalAttachmentDraft = {
        ...attachment,
        attachmentId: nextAttachmentId,
        ...(preserveSameEpochSnapshot
          ? {
              capturedText: existing.capturedText,
              ...(existing.capturedTruncated !== undefined
                ? { capturedTruncated: existing.capturedTruncated }
                : {}),
              ...(existing.capturedAt !== undefined ? { capturedAt: existing.capturedAt } : {}),
            }
          : {}),
      }
      const nextList = current.map((item, idx) => (idx === existingIndex ? replacement : item))
      return this.putDraft(ownerSessionId, {
        ...previous,
        terminalAttachments: nextList,
        revision: undefined,
      })
        ? 'updated'
        : 'locked'
    }
    if (current.length >= MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE) {
      return 'limit'
    }
    return this.putDraft(ownerSessionId, {
      ...previous,
      terminalAttachments: [...current, { ...attachment, attachmentId: nextAttachmentId }],
      revision: undefined,
    })
      ? 'added'
      : 'locked'
  }

  updateComposerTerminalAttachment(
    ownerSessionId: string | undefined,
    terminalId: string,
    updater: (current: ComposerTerminalAttachmentDraft) => ComposerTerminalAttachmentDraft,
    expectedAttachmentId?: string,
  ): void {
    if (!ownerSessionId || this.disposed || this.returnOperation?.sessionId === ownerSessionId) {
      return
    }
    const previous = this.draftsBySession[ownerSessionId]
    const current = previous?.terminalAttachments
    const matchesTarget = (item: ComposerTerminalAttachmentDraft): boolean =>
      item.terminalId === terminalId &&
      (expectedAttachmentId === undefined || item.attachmentId === expectedAttachmentId)
    if (!previous || !current?.some(matchesTarget)) return
    const prevRevision = previous.revision ?? 0
    const pending = this.pendingBySession.get(ownerSessionId)
    const nextList: ComposerTerminalAttachmentDraft[] = []
    for (const item of current) {
      if (!matchesTarget(item)) {
        nextList.push(item)
        continue
      }
      const updated = updater(item)
      nextList.push(
        item.attachmentId && updated.attachmentId !== item.attachmentId
          ? { ...updated, attachmentId: item.attachmentId }
          : updated,
      )
    }
    const updatedOk = this.putDraft(ownerSessionId, {
      ...previous,
      terminalAttachments: nextList,
      revision: undefined,
    })
    // Background tail hydration does not count as a user edit to the submitted draft.
    if (updatedOk && pending && (pending.composerRevision ?? 0) === prevRevision) {
      const nextRevision = this.draftsBySession[ownerSessionId]?.revision
      if (nextRevision !== undefined) pending.composerRevision = nextRevision
    }
  }

  removeComposerTerminalAttachment(ownerSessionId: string | undefined, terminalId: string): void {
    if (
      !ownerSessionId ||
      this.disposed ||
      this.returnOperation?.sessionId === ownerSessionId ||
      Boolean(this.operationsBySession[ownerSessionId]?.sendingOperationId)
    ) {
      return
    }
    const previous = this.draftsBySession[ownerSessionId]
    const current = previous?.terminalAttachments
    if (!previous || !current?.some((item) => item.terminalId === terminalId)) return
    const nextList = current.filter((item) => item.terminalId !== terminalId)
    this.putDraft(ownerSessionId, {
      ...previous,
      terminalAttachments: nextList.length > 0 ? nextList : undefined,
      revision: undefined,
    })
  }

  addComposerConversationAttachment(
    ownerSessionId: string | undefined,
    attachment: ComposerConversationAttachmentDraft,
  ): 'added' | 'updated' | 'limit' | 'locked' {
    if (
      !ownerSessionId ||
      this.disposed ||
      this.returnOperation?.sessionId === ownerSessionId ||
      Boolean(this.operationsBySession[ownerSessionId]?.sendingOperationId)
    ) {
      return 'locked'
    }
    const previous = this.draftsBySession[ownerSessionId] ?? { text: '' }
    const current = previous.conversationAttachments ?? []
    const nextAttachmentId = attachment.attachmentId ?? this.randomUUID()
    const existingIndex = current.findIndex((item) => item.sessionId === attachment.sessionId)
    if (existingIndex >= 0) {
      const replacement: ComposerConversationAttachmentDraft = {
        ...attachment,
        attachmentId: nextAttachmentId,
      }
      const nextList = current.map((item, idx) => (idx === existingIndex ? replacement : item))
      return this.putDraft(ownerSessionId, {
        ...previous,
        conversationAttachments: nextList,
        revision: undefined,
      })
        ? 'updated'
        : 'locked'
    }
    if (current.length >= MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE) {
      return 'limit'
    }
    return this.putDraft(ownerSessionId, {
      ...previous,
      conversationAttachments: [...current, { ...attachment, attachmentId: nextAttachmentId }],
      revision: undefined,
    })
      ? 'added'
      : 'locked'
  }

  removeComposerConversationAttachment(
    ownerSessionId: string | undefined,
    referencedSessionId: string,
  ): void {
    if (
      !ownerSessionId ||
      this.disposed ||
      this.returnOperation?.sessionId === ownerSessionId ||
      Boolean(this.operationsBySession[ownerSessionId]?.sendingOperationId)
    ) {
      return
    }
    const previous = this.draftsBySession[ownerSessionId]
    const current = previous?.conversationAttachments
    if (!previous || !current?.some((item) => item.sessionId === referencedSessionId)) return
    const nextList = current.filter((item) => item.sessionId !== referencedSessionId)
    this.putDraft(ownerSessionId, {
      ...previous,
      conversationAttachments: nextList.length > 0 ? nextList : undefined,
      revision: undefined,
    })
  }

  updateSessionOperations(
    ownerSessionId: string,
    update: (current: SessionOperationState) => SessionOperationState,
  ): void {
    if (this.disposed) return
    const nextOp = update(this.operationsBySession[ownerSessionId] ?? {})
    this.commitSessionOperations(ownerSessionId, nextOp)
  }

  settleSubmission(ownerSessionId: string, clientMessageId: string): void {
    const pending = this.pendingBySession.get(ownerSessionId)
    if (!pending || pending.clientMessageId !== clientMessageId) return
    this.pendingBySession.delete(ownerSessionId)
    const settleDraft = (
      draft: ConversationComposerDraft | undefined,
    ): ConversationComposerDraft | undefined => {
      if (pending.standalone) return draft
      if (pending.askOnly) {
        return draft &&
          (draft.revision ?? 0) === (pending.composerRevision ?? 0) &&
          shouldClearComposerAfterAck(draft.text, pending)
          ? { ...draft, text: '', revision: this.nextRevision(draft.revision) }
          : draft
      }
      if (pending.kind === 'decision') {
        return draft?.decisionAnswers &&
          JSON.stringify(draft.decisionAnswers) ===
            JSON.stringify(pending.sourceDocument.decisionAnswers)
          ? { ...draft, decisionAnswers: undefined, revision: this.nextRevision(draft.revision) }
          : draft
      }
      const pendingSourceTerminals = pending.sourceDocument.terminalAttachments ?? []
      const pendingAttachmentIds = new Set(
        pendingSourceTerminals
          .map((item) => item.attachmentId)
          .filter((id): id is string => Boolean(id)),
      )
      const pendingFallbackTerminalIds = new Set(
        pendingSourceTerminals.filter((item) => !item.attachmentId).map((item) => item.terminalId),
      )
      const hasConsumedTerminalTargets =
        pendingAttachmentIds.size > 0 || pendingFallbackTerminalIds.size > 0
      const isConsumedTerminal = (entry: ComposerTerminalAttachmentDraft): boolean =>
        entry.attachmentId
          ? pendingAttachmentIds.has(entry.attachmentId)
          : pendingFallbackTerminalIds.has(entry.terminalId)
      const pendingSourceConversations = pending.sourceDocument.conversationAttachments ?? []
      const pendingConvAttachmentIds = new Set(
        pendingSourceConversations
          .map((item) => item.attachmentId)
          .filter((id): id is string => Boolean(id)),
      )
      const pendingFallbackConvSessionIds = new Set(
        pendingSourceConversations
          .filter((item) => !item.attachmentId)
          .map((item) => item.sessionId),
      )
      const hasConsumedConversationTargets =
        pendingConvAttachmentIds.size > 0 || pendingFallbackConvSessionIds.size > 0
      const isConsumedConversation = (entry: ComposerConversationAttachmentDraft): boolean =>
        entry.attachmentId
          ? pendingConvAttachmentIds.has(entry.attachmentId)
          : pendingFallbackConvSessionIds.has(entry.sessionId)
      if (
        (draft?.revision ?? 0) === (pending.composerRevision ?? 0) &&
        shouldClearComposerAfterAck(draft?.text ?? '', pending)
      ) {
        const remainingTerminals = draft?.terminalAttachments?.filter(
          (entry) => !isConsumedTerminal(entry),
        )
        const remainingConversations = draft?.conversationAttachments?.filter(
          (entry) => !isConsumedConversation(entry),
        )
        return {
          text: '',
          images: draft?.images?.filter(
            (entry) => !entry.image || !pending.imageIds.includes(entry.image.id),
          ),
          ...(remainingTerminals?.length ? { terminalAttachments: remainingTerminals } : {}),
          ...(remainingConversations?.length
            ? { conversationAttachments: remainingConversations }
            : {}),
          revision: this.nextRevision(draft?.revision),
        }
      }
      if (
        pending.returnedInputOperationId &&
        draft?.returnedInputOperationId === pending.returnedInputOperationId
      ) {
        const { returnedInputOperationId: _consumed, ...kept } = draft
        const remainingTerminals = kept.terminalAttachments?.filter(
          (entry) => !isConsumedTerminal(entry),
        )
        const remainingConversations = kept.conversationAttachments?.filter(
          (entry) => !isConsumedConversation(entry),
        )
        // Fixed targets belong to that receipt. Keep the selected route kind in the newer
        // draft; the context change clears old Undo facts even when the text is unchanged.
        return {
          ...kept,
          images: kept.images?.filter(
            (entry) => !entry.image || !pending.imageIds.includes(entry.image.id),
          ),
          terminalAttachments: remainingTerminals?.length ? remainingTerminals : undefined,
          conversationAttachments: remainingConversations?.length
            ? remainingConversations
            : undefined,
          route: releaseComposerRoute(kept.route),
          revision: this.nextRevision(kept.revision),
        }
      }
      if (
        pending.queueReturnOperationId &&
        draft?.queueReturnOperationId === pending.queueReturnOperationId
      ) {
        const { queueReturnOperationId: _consumed, ...kept } = draft
        const remainingTerminals = kept.terminalAttachments?.filter(
          (entry) => !isConsumedTerminal(entry),
        )
        const remainingConversations = kept.conversationAttachments?.filter(
          (entry) => !isConsumedConversation(entry),
        )
        return {
          ...kept,
          images: kept.images?.filter(
            (entry) => !entry.image || !pending.imageIds.includes(entry.image.id),
          ),
          terminalAttachments: remainingTerminals?.length ? remainingTerminals : undefined,
          conversationAttachments: remainingConversations?.length
            ? remainingConversations
            : undefined,
          route: releaseComposerRoute(kept.route),
          revision: this.nextRevision(kept.revision),
        }
      }
      if (
        draft?.images?.some((entry) => entry.image && pending.imageIds.includes(entry.image.id)) ||
        (hasConsumedTerminalTargets &&
          draft?.terminalAttachments?.some((entry) => isConsumedTerminal(entry))) ||
        (hasConsumedConversationTargets &&
          draft?.conversationAttachments?.some((entry) => isConsumedConversation(entry)))
      ) {
        const remainingTerminals = draft.terminalAttachments?.filter(
          (entry) => !isConsumedTerminal(entry),
        )
        const remainingConversations = draft.conversationAttachments?.filter(
          (entry) => !isConsumedConversation(entry),
        )
        return {
          ...draft,
          images: draft.images?.filter(
            (entry) => !entry.image || !pending.imageIds.includes(entry.image.id),
          ),
          terminalAttachments: remainingTerminals?.length ? remainingTerminals : undefined,
          conversationAttachments: remainingConversations?.length
            ? remainingConversations
            : undefined,
          revision: this.nextRevision(draft.revision),
        }
      }
      return draft
    }
    const current = this.draftsBySession
    const draft = current[ownerSessionId]
    const next = settleDraft(draft)
    let draftsChanged = false
    if (next && next !== draft) {
      this.draftsBySession = { ...current, [ownerSessionId]: next }
      draftsChanged = true
      if (this.latestDraft?.sessionId === ownerSessionId) {
        this.latestDraft = { sessionId: ownerSessionId, draft: next }
      }
    } else if (this.latestDraft?.sessionId === ownerSessionId) {
      const settledLatest = settleDraft(this.latestDraft.draft)
      if (settledLatest) {
        this.latestDraft = { sessionId: ownerSessionId, draft: settledLatest }
      }
    }
    const currentOp = this.operationsBySession[ownerSessionId]
    const nextOp =
      currentOp?.sendingOperationId === pending.operationId
        ? { ...currentOp, sendingOperationId: undefined, error: undefined }
        : pending.acknowledgementError && currentOp?.error === pending.acknowledgementError
          ? { ...currentOp, error: undefined }
          : currentOp
    const opChanged = nextOp !== currentOp
    if (opChanged && nextOp) {
      this.commitSessionOperations(ownerSessionId, nextOp, false)
    }
    this.releaseUnheldImages(ownerSessionId, pending.imageIds)
    if (opChanged || draftsChanged) {
      this.emit()
    }
  }

  acknowledgePatch(patch: ConversationPatch): void {
    for (const id of patch.receivedInputIds ?? []) this.settleSubmission(patch.sessionId, id)
    for (const { message } of patch.messages) {
      if (message.role === 'user' && message.sessionId === patch.sessionId) {
        this.settleSubmission(patch.sessionId, message.id)
      }
    }
  }

  releaseSupersededQueueReturn(next: ConversationWindow | undefined): void {
    if (!next?.view.queue) return
    const ownerSessionId = next.view.sessionId
    if (this.returnOperation?.sessionId === ownerSessionId) return
    const draft = this.draftsBySession[ownerSessionId]
    if (
      !draft?.queueReturnOperationId ||
      draft.queueReturnOperationId === next.view.queue.returnedInput?.operationId
    ) {
      return
    }
    // Reconcile only the receipt against the latest authoritative projection. Keep the
    // latest document, including edits made after a replacement return lost its ACK.
    const { queueReturnOperationId: _superseded, ...kept } = draft
    this.putDraft(ownerSessionId, {
      ...kept,
      route: releaseComposerRoute(kept.route),
      revision: undefined,
    })
  }

  dispose(): void {
    this.disposed = true
    this.returnOperation?.controller.abort()
    this.returnOperation = undefined
    for (const owner of this.imageUploads.values()) owner.controller.abort()
    this.imageUploads.clear()
    for (const owner of this.imageChoosers.values()) owner.abort()
    this.imageChoosers.clear()
    for (const [ownerSessionId, draft] of Object.entries(this.draftsBySession)) {
      const released = new Set<string>()
      for (const entry of draft.images ?? []) {
        if (
          entry.image &&
          !released.has(entry.image.id) &&
          !this.isImageHeldBySubmission(ownerSessionId, entry.image.id)
        ) {
          released.add(entry.image.id)
          this.transport.releaseImage(ownerSessionId, entry.image.id)
        }
      }
    }
    this.draftsBySession = {}
    this.operationsBySession = {}
    this.latestDraft = undefined
    this.lruOrder.clear()
    this.pinnedSubmittedDrafts.clear()
    for (const [ownerSessionId, pending] of this.pendingBySession) {
      pending.inputPreparation?.abort()
      if (pending.inputPreparation && pending.inputId) {
        this.transport.releasePreparedInput(ownerSessionId, pending.inputId)
      }
    }
    this.pendingBySession.clear()
    for (const bucket of this.scopedBuckets.values()) {
      this.releaseBucketResources(bucket, false)
    }
    this.scopedBuckets.clear()
    this.listeners.clear()
    this.snapshot = {
      draftsBySession: this.draftsBySession,
      operationsBySession: this.operationsBySession,
      restoringInput: false,
    }
  }

  private settleOrphanedPreparingImage(
    ownerSessionId: string,
    entryId: string,
    errorMessage: string,
  ): void {
    const draft = this.draftsBySession[ownerSessionId]
    if (!draft?.images?.some((value) => value.id === entryId && value.status === 'preparing'))
      return
    const failedCandidate: ConversationComposerDraft = {
      ...draft,
      revision: undefined,
      images: draft.images.map((value) =>
        value.id === entryId ? { ...value, status: 'failed' as const, error: errorMessage } : value,
      ),
    }
    if (this.putDraft(ownerSessionId, failedCandidate)) return
    // If residency cannot accommodate the error metadata, remove the placeholder outright so Send is never locked.
    const removedDraft: ConversationComposerDraft = {
      ...draft,
      revision: this.nextRevision(draft.revision),
      images: draft.images.filter((value) => value.id !== entryId),
    }
    this.draftsBySession = { ...this.draftsBySession, [ownerSessionId]: removedDraft }
    if (this.activeSessionId === ownerSessionId) {
      this.latestDraft = { sessionId: ownerSessionId, draft: removedDraft }
    }
    this.emit()
  }

  private isImageHeldBySubmission(sessionId: string, imageId: string): boolean {
    if (this.pendingBySession.get(sessionId)?.imageIds.includes(imageId)) return true
    for (const pinned of this.pinnedSubmittedDrafts.values()) {
      if (pinned.sessionId === sessionId && pinned.imageIds.includes(imageId)) return true
    }
    return false
  }

  private commitSessionOperations(
    ownerSessionId: string,
    nextOp: SessionOperationState,
    shouldEmit = true,
  ): void {
    const current = this.operationsBySession
    if (isEmptySessionOperationState(nextOp)) {
      if (!(ownerSessionId in current)) return
      const next = { ...current }
      delete next[ownerSessionId]
      this.operationsBySession = next
      if (shouldEmit) this.emit()
      return
    }
    const next = { ...current }
    delete next[ownerSessionId]
    next[ownerSessionId] = nextOp
    const keys = Object.keys(next)
    if (keys.length > COMPOSER_DRAFT_ITEMS) {
      let overflow = keys.length - COMPOSER_DRAFT_ITEMS
      for (const id of keys) {
        if (overflow <= 0) break
        const state = next[id]
        if (
          state &&
          id !== ownerSessionId &&
          id !== this.activeSessionId &&
          !this.pendingBySession.has(id) &&
          !this.hasPinnedDraftForSession(id) &&
          isDismissibleSessionOperationErrorOnly(state)
        ) {
          delete next[id]
          overflow -= 1
        }
      }
    }
    this.operationsBySession = next
    if (shouldEmit) this.emit()
  }

  private hasPinnedDraftForSession(sessionId: string): boolean {
    for (const entry of this.pinnedSubmittedDrafts.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  private nextRevision(currentRevision: number | undefined): number {
    this.revisionClock = Math.max(this.revisionClock, currentRevision ?? 0) + 1
    return this.revisionClock
  }

  private allocateMonotonicRevision(requested: number | undefined): number {
    if (requested !== undefined && requested > this.revisionClock) {
      this.revisionClock = requested
      return requested
    }
    this.revisionClock += 1
    return this.revisionClock
  }

  private touchLru(sessionId: string): void {
    this.lruOrder.delete(sessionId)
    this.lruOrder.add(sessionId)
  }

  private emit(): void {
    if (this.suppressEmit) return
    this.snapshot = {
      draftsBySession: this.draftsBySession,
      operationsBySession: this.operationsBySession,
      restoringInput: Boolean(this.returnOperation),
    }
    for (const listener of this.listeners) listener()
  }
}
