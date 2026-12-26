import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, max, or, sql } from 'drizzle-orm'

import {
  CONVERSATION_MARKDOWN_BYTES,
  LEAD_ROLE_ID,
  MESSAGE_ANCHOR_TEXT_BASIS,
  commentAnchorSchema,
  createSideChatReceiptSchema,
  cutoffMessageCommentAnchorSchema,
  isConversationBackgroundReport,
  originSideChatSchema,
  sideChatAnchorSchema,
  sideChatSyncMainReceiptSchema,
  storedCommentAnchor,
  type CommentAnchor,
  type ConversationImage,
  type CreateSideChatInput,
  type CreateSideChatReceipt,
  type OriginSideChat,
  type RuntimeAgentId,
  type SideChatSummary,
  type SideChatSyncMainInput,
  type SideChatSyncMainReceipt,
} from '@pact/contracts'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { historyAllowed } from './live-predicates.js'
import { updateSessionNativeMetadata } from './native-presence-metadata.js'
import {
  agentRuns,
  anchoredComments,
  collaborationInputs,
  conversationBodyInputs,
  conversationCutoffRevisions,
  conversationCutoffs,
  conversationImageAssets,
  conversationMessages,
  nativeAgentContexts,
  sessionCheckpoints,
  sessionForkOperations,
  sessionSettingsRevisions,
  sessions,
  sideChatOperations,
  workspaceArchiveOperations,
  workspaceChangeSets,
} from './schema/index.js'
import {
  deleteCommentSearchDocsByIdsTx,
  syncCommentSearchDocTx,
  syncSessionSearchDocTx,
} from './search-index-mutations.js'
import { projectSessionTitle } from './session-projection.js'
import { cloneActiveSessionRolesTx } from './session-repository/session-role-queries.js'
import {
  buildSideChatTitle,
  captureCutoffInTransaction,
  chunkArray,
  DELIVERED_CUTOFF_MAX_ITEMS,
  deterministicUuid,
  formatQuotePreview,
  loadCutoffVisibleMessage,
  readCutoffMessageBoundedText,
  readCutoffMessageSha256,
  readFrozenMessageByteInfo,
  sha256Hex,
  SideChatPersistenceError,
  SQLITE_IN_CHUNK_SIZE,
  trimToUtf8ByteLimit,
  type PrepareMainSyncBackResult,
} from './side-chat-cutoff-storage.js'
import { assertSessionAvailable } from './workspace-archive-repository.js'

export {
  allocateSessionMessageSequence,
  buildCutoffInlineTail,
  captureCutoffInTransaction,
  hasSideChatDrafts,
  preserveMessagesBeforeCutoffMutation,
  readCutoffSource,
  SideChatPersistenceError,
  trimToSurrogateSafePrefix,
  type CapturedCutoffRecord,
  type CutoffCatalogItem,
  type CutoffInlineTailResult,
  type CutoffSourcePage,
  type PrepareMainSyncBackResult,
} from './side-chat-cutoff-storage.js'

/** Create a side chat Session atomically with parent settings snapshot, O(1) cutoff, and idempotent receipt. */
export function createSideChatInTransaction(
  transaction: PactDrizzleDatabase,
  input: CreateSideChatInput,
  options?: { resolveVisibleText?: (content: string) => string },
): CreateSideChatReceipt {
  const requestSha256 = sha256Hex(JSON.stringify({ kind: 'create', ...input }))
  const existing = transaction
    .select()
    .from(sideChatOperations)
    .where(eq(sideChatOperations.id, input.operationId))
    .get()
  if (existing) {
    if (
      existing.kind !== 'create' ||
      existing.targetSessionId !== input.parentSessionId ||
      existing.requestSha256 !== requestSha256 ||
      !existing.receiptJson
    ) {
      throw new SideChatPersistenceError(
        'This side-chat operation ID belongs to a different request.',
      )
    }
    return createSideChatReceiptSchema.parse(JSON.parse(existing.receiptJson))
  }

  assertSessionAvailable(transaction, input.parentSessionId)
  const parent = transaction
    .select()
    .from(sessions)
    .where(eq(sessions.id, input.parentSessionId))
    .get()
  if (!parent) throw new SideChatPersistenceError('Parent Session does not exist.')
  if (parent.parentSessionId) {
    throw new SideChatPersistenceError('Nested side chats are not supported.')
  }
  const parentSettings = transaction
    .select()
    .from(sessionSettingsRevisions)
    .where(
      and(
        eq(sessionSettingsRevisions.sessionId, parent.id),
        eq(sessionSettingsRevisions.revision, parent.settingsRevision),
      ),
    )
    .get()
  if (!parentSettings) {
    throw new SideChatPersistenceError('Parent Session settings snapshot is unavailable.')
  }

  let anchorQuote: string | null = null
  let anchorQuotePreview: string | null = null
  let anchorMessageId: string | null = null
  let anchorStartOffset: number | null = null
  let anchorEndOffset: number | null = null
  let anchorContentSha256: string | null = null

  if (input.origin === 'selection') {
    if (input.startOffset < 0 || input.endOffset <= input.startOffset) {
      throw new SideChatPersistenceError('Selection anchor offsets are invalid.')
    }
    const anchorMeta = transaction
      .select({
        id: conversationMessages.id,
        sessionId: conversationMessages.sessionId,
        role: conversationMessages.role,
        state: conversationMessages.state,
        isVisible: conversationMessages.isVisible,
        runId: conversationMessages.runId,
        sourceMessageId: conversationMessages.sourceMessageId,
        contentBytes: sql<number>`length(CAST(${conversationMessages.content} AS BLOB))`,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.id, input.messageId),
          eq(conversationMessages.sessionId, input.parentSessionId),
        ),
      )
      .get()
    if (
      !anchorMeta ||
      !anchorMeta.isVisible ||
      (anchorMeta.role !== 'user' && anchorMeta.role !== 'assistant') ||
      anchorMeta.state === 'streaming' ||
      isConversationBackgroundReport(anchorMeta)
    ) {
      throw new SideChatPersistenceError('Selection target message is unavailable.')
    }
    if (anchorMeta.contentBytes > CONVERSATION_MARKDOWN_BYTES) {
      throw new SideChatPersistenceError('Selection target message exceeds anchor text capacity.')
    }
    const anchorRow = transaction
      .select({ content: conversationMessages.content })
      .from(conversationMessages)
      .where(eq(conversationMessages.id, anchorMeta.id))
      .get()
    if (!anchorRow) {
      throw new SideChatPersistenceError('Selection target message is unavailable.')
    }
    const visibleText = options?.resolveVisibleText
      ? options.resolveVisibleText(anchorRow.content)
      : anchorRow.content
    if (
      input.endOffset > visibleText.length ||
      visibleText.slice(input.startOffset, input.endOffset) !== input.quote
    ) {
      throw new SideChatPersistenceError('Selection anchor no longer matches the source message.')
    }
    anchorContentSha256 = sha256Hex(anchorRow.content)
    anchorMessageId = input.messageId
    anchorQuote = input.quote
    anchorQuotePreview = formatQuotePreview(input.quote)
    anchorStartOffset = input.startOffset
    anchorEndOffset = input.endOffset
    sideChatAnchorSchema.parse({
      messageId: anchorMessageId,
      quote: anchorQuote,
      quotePreview: anchorQuotePreview,
      startOffset: anchorStartOffset,
      endOffset: anchorEndOffset,
    })
  }

  const cutoff = captureCutoffInTransaction(transaction, {
    sourceSessionId: input.parentSessionId,
    ownerKind: 'side_chat',
    ownerOperationId: input.operationId,
  })

  const sideChatId = deterministicUuid('side-chat-session', input.operationId)
  const { title, titleSource } = buildSideChatTitle()
  const now = new Date().toISOString()

  transaction
    .insert(sessions)
    .values({
      id: sideChatId,
      workspaceGeneration: parent.workspaceGeneration,
      projectId: parent.projectId,
      title,
      titleSource,
      status: 'draft',
      settingsRevision: 1,
      lastSeenMessageSequence: -1,
      lastOpenedOrdinal: null,
      workspaceVisible: true,
      sidebarHidden: true,
      needsAttention: false,
      queueEnabled: parent.queueEnabled,
      queueRevision: 0,
      commentsRevision: input.origin === 'selection' ? 1 : 0,
      autoApproveReadOnlyDelegations: false,
      autoApproveWriteGrantsJson: '[]',
      delegationLimitDisabled: false,
      parentSessionId: input.parentSessionId,
      sideChatOrigin: input.origin,
      anchorCutoffId: cutoff.cutoffId,
      anchorMessageId,
      anchorQuote,
      anchorQuotePreview,
      anchorStartOffset,
      anchorEndOffset,
      mutationSeq: 0,
      createdAt: now,
      updatedAt: now,
    })
    .run()

  const {
    sessionId: _ignoredSession,
    revision: _ignoredRev,
    createdAt: _ignoredAt,
    ...settingsCols
  } = parentSettings
  transaction
    .insert(sessionSettingsRevisions)
    .values({
      ...settingsCols,
      sessionId: sideChatId,
      revision: 1,
      createdAt: now,
    })
    .run()

  cloneActiveSessionRolesTx(transaction, input.parentSessionId, sideChatId, now)

  if (
    input.origin === 'selection' &&
    anchorMessageId &&
    anchorQuote &&
    anchorStartOffset !== null &&
    anchorEndOffset !== null &&
    anchorContentSha256
  ) {
    const initialCommentAnchor = cutoffMessageCommentAnchorSchema.parse({
      type: 'cutoff_message',
      sourceSessionId: input.parentSessionId,
      cutoffId: cutoff.cutoffId,
      messageId: anchorMessageId,
      textBasis: MESSAGE_ANCHOR_TEXT_BASIS,
      quote: anchorQuote,
      startOffset: anchorStartOffset,
      endOffset: anchorEndOffset,
      contentSha256: anchorContentSha256,
    })
    transaction
      .insert(anchoredComments)
      .values({
        id: deterministicUuid('side-chat-initial-comment', input.operationId),
        sessionId: sideChatId,
        body: '',
        anchorJson: JSON.stringify(initialCommentAnchor),
        sentWithMessageId: null,
        pendingReceiptId: null,
        returnOperationId: null,
        answerKey: null,
        draftRevision: 1,
        position: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run()
  }

  updateSessionNativeMetadata(transaction, sideChatId)
  syncSessionSearchDocTx(transaction, sideChatId)
  if (input.origin === 'selection') {
    syncCommentSearchDocTx(
      transaction,
      deterministicUuid('side-chat-initial-comment', input.operationId),
    )
  }

  const projectedTitle = projectSessionTitle(title, titleSource, 'side_chat')
  const sideChat: SideChatSummary = {
    id: sideChatId,
    parentSessionId: input.parentSessionId,
    projectId: parent.projectId,
    title: projectedTitle.title,
    ...(projectedTitle.titlePlaceholderKind
      ? { titlePlaceholderKind: projectedTitle.titlePlaceholderKind }
      : {}),
    origin: input.origin,
    anchorQuotePreview,
    previewText: null,
    status: 'draft',
    isRunning: false,
    needsAttention: false,
    hasUnread: false,
    createdAt: now,
    updatedAt: now,
  }
  const receipt: CreateSideChatReceipt = createSideChatReceiptSchema.parse({
    operationId: input.operationId,
    sideChat,
    cutoffId: cutoff.cutoffId,
    maxMessageSequence: cutoff.maxMessageSequence,
  })

  transaction
    .insert(sideChatOperations)
    .values({
      id: input.operationId,
      kind: 'create',
      sessionId: sideChatId,
      targetSessionId: input.parentSessionId,
      requestSha256,
      receiptJson: JSON.stringify(receipt),
      createdAt: now,
    })
    .run()

  return receipt
}

/** Prepare @Main sync-back: freezes side-chat own messages, clones zero-copy images, mints cutoff_message anchors, consumes side-chat drafts. */
export function prepareMainSyncBackInTransaction(
  transaction: PactDrizzleDatabase,
  input: SideChatSyncMainInput,
  resolveImages: (sessionId: string, imageIds: string[], ownerKey?: string) => ConversationImage[],
  imageOwnerKey?: string,
  resolvedContent?: string,
  options?: { resolveVisibleText?: (content: string) => string },
): PrepareMainSyncBackResult {
  const effectiveContent = resolvedContent ?? input.content
  if (
    resolvedContent !== undefined &&
    input.contentSha256 &&
    sha256Hex(resolvedContent) !== input.contentSha256.toLowerCase()
  ) {
    throw new SideChatPersistenceError('The prepared message changed before sending.')
  }
  const contentDigest = input.contentSha256?.toLowerCase() ?? sha256Hex(effectiveContent)
  const requestSha256 = sha256Hex(
    JSON.stringify({
      kind: 'sync_main',
      sideChatId: input.sideChatId,
      contentSha256: contentDigest,
      imageIds: input.imageIds,
      commentIds: input.commentIds,
      skills: input.skills,
      userInformation: input.userInformation,
      expectedCommentsRevision: input.expectedCommentsRevision,
    }),
  )
  const mainMessageId = deterministicUuid('side-chat-main-msg', input.operationId)
  const mainImageIds = input.imageIds.map((id) =>
    deterministicUuid('side-chat-sync-image', input.operationId, id),
  )
  const existingOp = transaction
    .select()
    .from(sideChatOperations)
    .where(eq(sideChatOperations.id, input.operationId))
    .get()

  if (existingOp) {
    if (
      existingOp.kind !== 'sync_main' ||
      existingOp.sessionId !== input.sideChatId ||
      existingOp.requestSha256 !== requestSha256
    ) {
      throw new SideChatPersistenceError('This sync operation ID belongs to a different request.')
    }
    const sideChatRow = transaction
      .select({
        title: sessions.title,
        titleSource: sessions.titleSource,
        parentSessionId: sessions.parentSessionId,
        commentsRevision: sessions.commentsRevision,
      })
      .from(sessions)
      .where(eq(sessions.id, input.sideChatId))
      .get()
    if (!sideChatRow?.parentSessionId) {
      throw new SideChatPersistenceError('Side chat is no longer available.')
    }
    const cutoff = transaction
      .select()
      .from(conversationCutoffs)
      .where(
        and(
          eq(conversationCutoffs.ownerKind, 'sync_main'),
          eq(conversationCutoffs.ownerOperationId, input.operationId),
        ),
      )
      .get()
    if (!cutoff) {
      throw new SideChatPersistenceError('Sync cutoff metadata is unavailable.')
    }
    const existingReceipt = existingOp.receiptJson
      ? sideChatSyncMainReceiptSchema.parse(JSON.parse(existingOp.receiptJson))
      : undefined
    const mintedComments = transaction
      .select({ id: anchoredComments.id })
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, sideChatRow.parentSessionId),
          existingReceipt?.disposition === 'sent'
            ? or(
                eq(anchoredComments.sentWithMessageId, mainMessageId),
                eq(anchoredComments.pendingReceiptId, mainMessageId),
              )
            : or(
                eq(anchoredComments.pendingReceiptId, mainMessageId),
                eq(anchoredComments.sentWithMessageId, mainMessageId),
              ),
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .all()
    const projectedTitle = projectSessionTitle(
      sideChatRow.title,
      sideChatRow.titleSource,
      'side_chat',
    )
    const sideChatTitle = projectedTitle.title
    return {
      operationId: input.operationId,
      sideChatId: input.sideChatId,
      parentSessionId: sideChatRow.parentSessionId,
      sideChatTitle,
      cutoffId: cutoff.id,
      maxMessageSequence: cutoff.maxMessageSequence,
      originSideChat: originSideChatSchema.parse({
        sideChatId: input.sideChatId,
        cutoffId: cutoff.id,
        sideChatTitle,
        ...(projectedTitle.titlePlaceholderKind
          ? { sideChatTitlePlaceholderKind: projectedTitle.titlePlaceholderKind }
          : {}),
      }),
      mainMessageId,
      mainImageIds,
      mainCommentIds: mintedComments.map((row) => row.id),
      consumedCommentsRevision: sideChatRow.commentsRevision,
      ...(existingReceipt ? { existingReceipt } : {}),
    }
  }

  assertSessionAvailable(transaction, input.sideChatId)
  const sideChat = transaction
    .select()
    .from(sessions)
    .where(eq(sessions.id, input.sideChatId))
    .get()
  if (!sideChat?.parentSessionId) {
    throw new SideChatPersistenceError('Only side chats can sync back to a parent Session.')
  }
  assertSessionAvailable(transaction, sideChat.parentSessionId)
  if (sideChat.commentsRevision !== input.expectedCommentsRevision) {
    throw new SideChatPersistenceError('Comment drafts changed. Refresh and try again.')
  }

  if (new Set(input.commentIds).size !== input.commentIds.length) {
    throw new SideChatPersistenceError('Selected Comment references are invalid.')
  }

  const DRAFT_PAGE_SIZE = SQLITE_IN_CHUNK_SIZE
  const seenDraftIds = new Set<string>()
  const draftsToMint: Array<typeof anchoredComments.$inferSelect> = []
  let afterPosition = -1
  while (true) {
    const page = transaction
      .select()
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, input.sideChatId),
          isNull(anchoredComments.sentWithMessageId),
          isNull(anchoredComments.pendingReceiptId),
          gt(anchoredComments.position, afterPosition),
        ),
      )
      .orderBy(asc(anchoredComments.position))
      .limit(DRAFT_PAGE_SIZE)
      .all()
    if (page.length === 0) break
    for (const row of page) {
      seenDraftIds.add(row.id)
      draftsToMint.push(row)
    }
    if (page.length < DRAFT_PAGE_SIZE) break
    afterPosition = page.at(-1)!.position
  }
  for (const commentId of input.commentIds) {
    if (!seenDraftIds.has(commentId)) {
      throw new SideChatPersistenceError('Selected Comment draft is no longer current.')
    }
  }

  if (!effectiveContent.trim() && !input.imageIds.length && !draftsToMint.length) {
    throw new SideChatPersistenceError(
      'Write a message, add a Comment, or attach an image before sending to main.',
    )
  }

  // Validate side-chat images first (throws if missing or unowned)
  resolveImages(input.sideChatId, input.imageIds, imageOwnerKey)

  // Capture side-chat own messages cutoff (side_chatId owns only its own conversationMessages, never parent's)
  const cutoff = captureCutoffInTransaction(transaction, {
    sourceSessionId: input.sideChatId,
    ownerKind: 'sync_main',
    ownerOperationId: input.operationId,
  })
  const cutoffRecord = transaction
    .select()
    .from(conversationCutoffs)
    .where(eq(conversationCutoffs.id, cutoff.cutoffId))
    .get()!

  const now = new Date().toISOString()
  let nextPosition =
    (transaction
      .select({ value: max(anchoredComments.position) })
      .from(anchoredComments)
      .where(eq(anchoredComments.sessionId, sideChat.parentSessionId))
      .get()?.value ?? -1) + 1

  const mintedCommentIds: string[] = []
  for (const draft of draftsToMint) {
    const parsedAnchor = storedCommentAnchor(JSON.parse(draft.anchorJson))
    let targetAnchor: CommentAnchor
    if (parsedAnchor.type === 'message') {
      if (parsedAnchor.plan || parsedAnchor.report) {
        throw new SideChatPersistenceError(
          'Plan and report comment anchors cannot be synced from a side chat.',
        )
      }
      if (
        parsedAnchor.textBasis !== MESSAGE_ANCHOR_TEXT_BASIS &&
        parsedAnchor.textBasis !== 'markdown-visible-v1'
      ) {
        throw new SideChatPersistenceError(
          'Comment anchor uses an unsupported Markdown projection.',
        )
      }
      try {
        loadCutoffVisibleMessage(transaction, cutoffRecord, parsedAnchor.messageId)
      } catch {
        throw new SideChatPersistenceError('Comment anchor target is outside the side chat.')
      }
      const contentSha256 = readCutoffMessageSha256(
        transaction,
        parsedAnchor.messageId,
        cutoff.sessionMutationSeq,
      )
      if (parsedAnchor.contentHash.toLowerCase() !== contentSha256.toLowerCase()) {
        throw new SideChatPersistenceError('Comment anchor source content changed.')
      }
      const msgByteInfo = readFrozenMessageByteInfo(
        transaction,
        parsedAnchor.messageId,
        cutoff.sessionMutationSeq,
      )
      if (msgByteInfo.totalBytes > CONVERSATION_MARKDOWN_BYTES) {
        throw new SideChatPersistenceError(
          'Comment anchor target exceeds Markdown anchor capacity.',
        )
      }
      if (parsedAnchor.textBasis === 'markdown-visible-v1' || options?.resolveVisibleText) {
        const raw = readCutoffMessageBoundedText(
          transaction,
          parsedAnchor.messageId,
          msgByteInfo.revision,
          msgByteInfo.totalBytes,
        )
        const projected =
          parsedAnchor.textBasis === MESSAGE_ANCHOR_TEXT_BASIS && options?.resolveVisibleText
            ? options.resolveVisibleText(raw)
            : raw
        if (
          parsedAnchor.endOffset > projected.length ||
          projected.slice(parsedAnchor.startOffset, parsedAnchor.endOffset) !== parsedAnchor.quote
        ) {
          throw new SideChatPersistenceError('Comment quote no longer matches its source message.')
        }
      }
      targetAnchor = cutoffMessageCommentAnchorSchema.parse({
        type: 'cutoff_message',
        sourceSessionId: input.sideChatId,
        cutoffId: cutoff.cutoffId,
        messageId: parsedAnchor.messageId,
        textBasis: parsedAnchor.textBasis,
        quote: parsedAnchor.quote,
        startOffset: parsedAnchor.startOffset,
        endOffset: parsedAnchor.endOffset,
        contentSha256,
      })
    } else {
      targetAnchor = commentAnchorSchema.parse(parsedAnchor)
    }

    const mintedId = deterministicUuid('side-chat-sync-comment', input.operationId, draft.id)
    mintedCommentIds.push(mintedId)
    transaction
      .insert(anchoredComments)
      .values({
        id: mintedId,
        sessionId: sideChat.parentSessionId,
        body: draft.body,
        anchorJson: JSON.stringify(targetAnchor),
        sentWithMessageId: null,
        pendingReceiptId: mainMessageId,
        returnOperationId: null,
        answerKey: null,
        position: nextPosition++,
        draftRevision: draft.draftRevision,
        createdAt: draft.createdAt,
        updatedAt: now,
      })
      .run()
    syncCommentSearchDocTx(transaction, mintedId)
  }

  // Side-chat draft comments remain intact until finalizeMainSyncBackReceipt commits the parent send or queue write.
  const consumedCommentsRevision = sideChat.commentsRevision

  // Zero-copy shared storageObjectId asset rows for parent Session
  for (const [index, sourceImageId] of input.imageIds.entries()) {
    const sourceAsset = transaction
      .select()
      .from(conversationImageAssets)
      .where(eq(conversationImageAssets.id, sourceImageId))
      .get()
    if (!sourceAsset) {
      throw new SideChatPersistenceError('Attached image is no longer available.')
    }
    const storageObjectId = sourceAsset.storageObjectId ?? sourceAsset.id
    if (!sourceAsset.storageObjectId) {
      transaction
        .update(conversationImageAssets)
        .set({ storageObjectId })
        .where(eq(conversationImageAssets.id, sourceAsset.id))
        .run()
    }
    const clonedId = mainImageIds[index]!
    transaction
      .insert(conversationImageAssets)
      .values({
        id: clonedId,
        pendingReceiptId: mainMessageId,
        ownerKey: imageOwnerKey ?? sourceAsset.ownerKey,
        ownerSessionId: sideChat.parentSessionId,
        name: sourceAsset.name,
        bytes: sourceAsset.bytes,
        ready: true,
        committed: false,
        mediaType: sourceAsset.mediaType,
        width: sourceAsset.width,
        height: sourceAsset.height,
        sha256: sourceAsset.sha256,
        thumbnailBytes: sourceAsset.thumbnailBytes,
        storageObjectId,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run()
  }

  transaction
    .insert(sideChatOperations)
    .values({
      id: input.operationId,
      kind: 'sync_main',
      sessionId: input.sideChatId,
      targetSessionId: sideChat.parentSessionId,
      requestSha256,
      receiptJson: null,
      createdAt: now,
    })
    .run()

  const projectedTitle = projectSessionTitle(sideChat.title, sideChat.titleSource, 'side_chat')
  const sideChatTitle = projectedTitle.title
  return {
    operationId: input.operationId,
    sideChatId: input.sideChatId,
    parentSessionId: sideChat.parentSessionId,
    sideChatTitle,
    cutoffId: cutoff.cutoffId,
    maxMessageSequence: cutoff.maxMessageSequence,
    originSideChat: originSideChatSchema.parse({
      sideChatId: input.sideChatId,
      cutoffId: cutoff.cutoffId,
      sideChatTitle,
      ...(projectedTitle.titlePlaceholderKind
        ? { sideChatTitlePlaceholderKind: projectedTitle.titlePlaceholderKind }
        : {}),
    }),
    mainMessageId,
    mainImageIds,
    mainCommentIds: mintedCommentIds,
    consumedCommentsRevision,
  }
}

export function finalizeMainSyncBackReceipt(
  database: PactDrizzleDatabase,
  receipt: SideChatSyncMainReceipt,
): SideChatSyncMainReceipt {
  const validated = sideChatSyncMainReceiptSchema.parse(receipt)
  const existing = database
    .select()
    .from(sideChatOperations)
    .where(eq(sideChatOperations.id, validated.operationId))
    .get()
  if (!existing || existing.kind !== 'sync_main') {
    throw new SideChatPersistenceError('Side-chat sync operation does not exist.')
  }
  if (existing.receiptJson) {
    const prior = sideChatSyncMainReceiptSchema.parse(JSON.parse(existing.receiptJson))
    if (
      prior.disposition !== validated.disposition ||
      prior.mainMessageId !== validated.mainMessageId ||
      prior.queuedOperationId !== validated.queuedOperationId
    ) {
      throw new SideChatPersistenceError('Side-chat sync operation already settled differently.')
    }
    return prior
  }
  const mainMessageId = deterministicUuid('side-chat-main-msg', existing.id)
  const mintedComments = database
    .select({
      id: anchoredComments.id,
      draftRevision: anchoredComments.draftRevision,
    })
    .from(anchoredComments)
    .where(
      and(
        eq(anchoredComments.sessionId, existing.targetSessionId),
        validated.disposition === 'sent'
          ? or(
              eq(anchoredComments.sentWithMessageId, mainMessageId),
              eq(anchoredComments.pendingReceiptId, mainMessageId),
            )
          : eq(anchoredComments.pendingReceiptId, mainMessageId),
      ),
    )
    .all()
  if (mintedComments.length > 0) {
    const draftByMintedId = new Map<string, { id: string; draftRevision: number }>()
    let afterDraftPos = -1
    while (true) {
      const page = database
        .select({
          id: anchoredComments.id,
          draftRevision: anchoredComments.draftRevision,
          position: anchoredComments.position,
        })
        .from(anchoredComments)
        .where(
          and(
            eq(anchoredComments.sessionId, existing.sessionId),
            isNull(anchoredComments.sentWithMessageId),
            isNull(anchoredComments.pendingReceiptId),
            gt(anchoredComments.position, afterDraftPos),
          ),
        )
        .orderBy(asc(anchoredComments.position))
        .limit(SQLITE_IN_CHUNK_SIZE)
        .all()
      if (page.length === 0) break
      for (const row of page) {
        draftByMintedId.set(deterministicUuid('side-chat-sync-comment', existing.id, row.id), {
          id: row.id,
          draftRevision: row.draftRevision,
        })
      }
      if (page.length < SQLITE_IN_CHUNK_SIZE) break
      afterDraftPos = page.at(-1)!.position
    }
    const consumedDraftIds: string[] = []
    for (const minted of mintedComments) {
      const sourceDraft = draftByMintedId.get(minted.id)
      if (!sourceDraft || sourceDraft.draftRevision !== minted.draftRevision) {
        throw new SideChatPersistenceError('Selected Comment draft is no longer current.')
      }
      consumedDraftIds.push(sourceDraft.id)
    }
    for (const chunk of chunkArray(consumedDraftIds)) {
      database.delete(anchoredComments).where(inArray(anchoredComments.id, chunk)).run()
      deleteCommentSearchDocsByIdsTx(database, chunk)
    }
    database
      .update(sessions)
      .set({
        commentsRevision: sql`${sessions.commentsRevision} + 1`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(sessions.id, existing.sessionId))
      .run()
  }
  database
    .update(sideChatOperations)
    .set({ receiptJson: JSON.stringify(validated) })
    .where(eq(sideChatOperations.id, validated.operationId))
    .run()
  return validated
}

function garbageCollectUnreferencedCutoffRevisions(
  database: PactDrizzleDatabase,
  sourceSessionId: string,
): void {
  const remainingCutoffs = database
    .select({
      id: conversationCutoffs.id,
      maxMessageSequence: conversationCutoffs.maxMessageSequence,
      sessionMutationSeq: conversationCutoffs.sessionMutationSeq,
    })
    .from(conversationCutoffs)
    .where(eq(conversationCutoffs.sourceSessionId, sourceSessionId))
    .all()

  const revisions = database
    .select({
      id: conversationCutoffRevisions.id,
      preservedMessageId: conversationCutoffRevisions.preservedMessageId,
      messageSequence: conversationCutoffRevisions.messageSequence,
      validUpToMutationSeq: conversationCutoffRevisions.validUpToMutationSeq,
      bodyInputId: conversationCutoffRevisions.bodyInputId,
    })
    .from(conversationCutoffRevisions)
    .where(eq(conversationCutoffRevisions.sourceSessionId, sourceSessionId))
    .orderBy(asc(conversationCutoffRevisions.validUpToMutationSeq))
    .all()

  if (!revisions.length) return

  const keepIds = new Set<string>()
  if (remainingCutoffs.length > 0) {
    const byMsg = new Map<string, typeof revisions>()
    for (const rev of revisions) {
      const list = byMsg.get(rev.preservedMessageId) ?? []
      list.push(rev)
      byMsg.set(rev.preservedMessageId, list)
    }
    for (const cutoff of remainingCutoffs) {
      for (const msgRevs of byMsg.values()) {
        if (msgRevs[0]!.messageSequence > cutoff.maxMessageSequence) continue
        const match = msgRevs.find((r) => r.validUpToMutationSeq >= cutoff.sessionMutationSeq)
        if (match) keepIds.add(match.id)
      }
    }
  }

  const dropIds: string[] = []
  const candidateBodyInputIds = new Set<string>()
  for (const rev of revisions) {
    if (!keepIds.has(rev.id)) {
      dropIds.push(rev.id)
      if (rev.bodyInputId) candidateBodyInputIds.add(rev.bodyInputId)
    }
  }

  for (const chunk of chunkArray(dropIds)) {
    database
      .delete(conversationCutoffRevisions)
      .where(inArray(conversationCutoffRevisions.id, chunk))
      .run()
  }

  for (const bodyInputId of candidateBodyInputIds) {
    const stillReferenced = database
      .select({ id: conversationCutoffRevisions.id })
      .from(conversationCutoffRevisions)
      .where(eq(conversationCutoffRevisions.bodyInputId, bodyInputId))
      .limit(1)
      .get()
    if (!stillReferenced) {
      database
        .delete(conversationBodyInputs)
        .where(
          and(
            eq(conversationBodyInputs.id, bodyInputId),
            eq(conversationBodyInputs.purpose, 'cutoff'),
          ),
        )
        .run()
    }
  }
  if (!remainingCutoffs.length) {
    database.run(sql`
      DELETE FROM conversation_body_inputs
      WHERE session_id = ${sourceSessionId}
        AND purpose = 'cutoff'
        AND NOT EXISTS (
          SELECT 1 FROM conversation_cutoff_revisions r
          WHERE r.body_input_id = conversation_body_inputs.id
        )
    `)
  }
}

/**
 * Remove an untouched empty draft side chat and reclaim its cutoff metadata when nothing was
 * sent, typed/seeded as a durable input, uploaded, commented on, or run inside it.
 */
export function discardEmptySideChatInTransaction(
  database: PactDrizzleDatabase,
  sideChatId: string,
): boolean {
  const sideChat = database
    .select({
      id: sessions.id,
      parentSessionId: sessions.parentSessionId,
      status: sessions.status,
      archivedAt: sessions.archivedAt,
      anchorCutoffId: sessions.anchorCutoffId,
    })
    .from(sessions)
    .where(eq(sessions.id, sideChatId))
    .get()
  if (
    !sideChat ||
    !sideChat.parentSessionId ||
    sideChat.archivedAt !== null ||
    sideChat.status !== 'draft'
  ) {
    return false
  }

  const hasContent = Boolean(
    database
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(eq(conversationMessages.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(eq(agentRuns.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: collaborationInputs.id })
      .from(collaborationInputs)
      .where(eq(collaborationInputs.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: conversationImageAssets.id })
      .from(conversationImageAssets)
      .where(eq(conversationImageAssets.ownerSessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: conversationBodyInputs.id })
      .from(conversationBodyInputs)
      .where(eq(conversationBodyInputs.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: sideChatOperations.id })
      .from(sideChatOperations)
      .where(
        and(eq(sideChatOperations.sessionId, sideChatId), eq(sideChatOperations.kind, 'sync_main')),
      )
      .limit(1)
      .get() ||
    database
      .select({ id: anchoredComments.id })
      .from(anchoredComments)
      .where(
        and(
          eq(anchoredComments.sessionId, sideChatId),
          sql`(
              ${anchoredComments.sentWithMessageId} IS NOT NULL
              OR ${anchoredComments.pendingReceiptId} IS NOT NULL
              OR length(trim(${anchoredComments.body})) > 0
              OR ${anchoredComments.draftRevision} > 1
              OR json_extract(${anchoredComments.anchorJson}, '$.type') <> 'cutoff_message'
            )`,
        ),
      )
      .limit(1)
      .get() ||
    database
      .select({ id: workspaceArchiveOperations.id })
      .from(workspaceArchiveOperations)
      .where(eq(workspaceArchiveOperations.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: workspaceChangeSets.id })
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: sessionCheckpoints.id })
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, sideChatId))
      .limit(1)
      .get() ||
    database
      .select({ id: sessionForkOperations.id })
      .from(sessionForkOperations)
      .where(eq(sessionForkOperations.sessionId, sideChatId))
      .limit(1)
      .get(),
  )
  if (hasContent) return false

  database
    .delete(sideChatOperations)
    .where(and(eq(sideChatOperations.sessionId, sideChatId), eq(sideChatOperations.kind, 'create')))
    .run()
  database.delete(sessions).where(eq(sessions.id, sideChatId)).run()
  if (sideChat.anchorCutoffId) {
    database
      .delete(conversationCutoffs)
      .where(
        and(
          eq(conversationCutoffs.id, sideChat.anchorCutoffId),
          eq(conversationCutoffs.ownerKind, 'side_chat'),
        ),
      )
      .run()
  }
  garbageCollectUnreferencedCutoffRevisions(database, sideChat.parentSessionId)
  return true
}

/** Roll back an unfinalized @Main sync-back preparation so rejected sends leave zero orphaned rows. */
export function rollbackMainSyncBackInTransaction(
  database: PactDrizzleDatabase,
  operationId: string,
): boolean {
  const existing = database
    .select()
    .from(sideChatOperations)
    .where(and(eq(sideChatOperations.id, operationId), eq(sideChatOperations.kind, 'sync_main')))
    .get()
  if (!existing || existing.receiptJson) return false

  const mainMessageId = deterministicUuid('side-chat-main-msg', operationId)
  const materialized = database
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(eq(conversationMessages.id, mainMessageId))
    .get()
  const queued = database
    .select({ id: collaborationInputs.id })
    .from(collaborationInputs)
    .where(eq(collaborationInputs.id, mainMessageId))
    .get()
  if (materialized || queued) return false

  const rolledBackCommentIds = database
    .select({ id: anchoredComments.id })
    .from(anchoredComments)
    .where(
      and(
        eq(anchoredComments.sessionId, existing.targetSessionId),
        eq(anchoredComments.pendingReceiptId, mainMessageId),
        isNull(anchoredComments.sentWithMessageId),
      ),
    )
    .all()
    .map((row) => row.id)
  database
    .delete(anchoredComments)
    .where(
      and(
        eq(anchoredComments.sessionId, existing.targetSessionId),
        eq(anchoredComments.pendingReceiptId, mainMessageId),
        isNull(anchoredComments.sentWithMessageId),
      ),
    )
    .run()
  deleteCommentSearchDocsByIdsTx(database, rolledBackCommentIds)
  database
    .delete(conversationImageAssets)
    .where(
      and(
        eq(conversationImageAssets.ownerSessionId, existing.targetSessionId),
        eq(conversationImageAssets.pendingReceiptId, mainMessageId),
        eq(conversationImageAssets.committed, false),
      ),
    )
    .run()
  database
    .delete(conversationCutoffs)
    .where(
      and(
        eq(conversationCutoffs.ownerKind, 'sync_main'),
        eq(conversationCutoffs.ownerOperationId, operationId),
      ),
    )
    .run()
  garbageCollectUnreferencedCutoffRevisions(database, existing.sessionId)
  database
    .delete(sideChatOperations)
    .where(and(eq(sideChatOperations.id, operationId), isNull(sideChatOperations.receiptJson)))
    .run()
  return true
}

/** Reconcile incomplete @Main sync-back operations on startup (finalize committed sends/queues or roll back orphans). */
export function recoverIncompleteSyncMainOperations(database: PactDrizzleDatabase): void {
  const incomplete = database
    .select()
    .from(sideChatOperations)
    .where(and(eq(sideChatOperations.kind, 'sync_main'), isNull(sideChatOperations.receiptJson)))
    .all()

  for (const op of incomplete) {
    database.transaction((transaction) => {
      const mainMessageId = deterministicUuid('side-chat-main-msg', op.id)
      const cutoff = transaction
        .select({ id: conversationCutoffs.id })
        .from(conversationCutoffs)
        .where(
          and(
            eq(conversationCutoffs.ownerKind, 'sync_main'),
            eq(conversationCutoffs.ownerOperationId, op.id),
          ),
        )
        .get()
      const committedMessage = transaction
        .select({ id: conversationMessages.id })
        .from(conversationMessages)
        .where(eq(conversationMessages.id, mainMessageId))
        .get()
      if (committedMessage && cutoff) {
        finalizeMainSyncBackReceipt(transaction, {
          operationId: op.id,
          sideChatId: op.sessionId,
          parentSessionId: op.targetSessionId,
          cutoffId: cutoff.id,
          disposition: 'sent',
          mainMessageId: committedMessage.id,
          queuedOperationId: null,
        })
        return
      }
      const queuedInput = transaction
        .select({ id: collaborationInputs.id })
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, mainMessageId))
        .get()
      if (queuedInput && cutoff) {
        finalizeMainSyncBackReceipt(transaction, {
          operationId: op.id,
          sideChatId: op.sessionId,
          parentSessionId: op.targetSessionId,
          cutoffId: cutoff.id,
          disposition: 'queued',
          mainMessageId: null,
          queuedOperationId: queuedInput.id,
        })
        return
      }
      rollbackMainSyncBackInTransaction(transaction, op.id)
    })
  }
}

export function readCreateSideChatReceiptRecord(
  database: PactDrizzleDatabase,
  operationId: string,
): CreateSideChatReceipt | undefined {
  const row = database
    .select({ receiptJson: sideChatOperations.receiptJson })
    .from(sideChatOperations)
    .where(and(eq(sideChatOperations.id, operationId), eq(sideChatOperations.kind, 'create')))
    .get()
  return row?.receiptJson
    ? createSideChatReceiptSchema.parse(JSON.parse(row.receiptJson))
    : undefined
}

export function readSyncMainReceiptRecord(
  database: PactDrizzleDatabase,
  operationId: string,
): SideChatSyncMainReceipt | undefined {
  const row = database
    .select({ receiptJson: sideChatOperations.receiptJson })
    .from(sideChatOperations)
    .where(and(eq(sideChatOperations.id, operationId), eq(sideChatOperations.kind, 'sync_main')))
    .get()
  return row?.receiptJson
    ? sideChatSyncMainReceiptSchema.parse(JSON.parse(row.receiptJson))
    : undefined
}

export interface SideChatAnchorCutoffInfo {
  cutoffId: string
  origin: 'selection' | 'btw'
  sourceSessionId: string
  maxMessageSequence: number
  selectionAnchor?: {
    messageId: string
    quotePreview: string
    quoteTruncated: boolean
    quoteBytes: number
    startOffset: number
    endOffset: number
  }
}

export interface MessageOriginCutoffInfo {
  messageId: string
  originSideChat: OriginSideChat
  maxMessageSequence: number
}

export function readSideChatAnchorCutoff(
  database: PactDrizzleDatabase,
  sessionId: string,
): SideChatAnchorCutoffInfo | undefined {
  const row = database
    .select({
      cutoffId: conversationCutoffs.id,
      origin: sessions.sideChatOrigin,
      sourceSessionId: conversationCutoffs.sourceSessionId,
      maxMessageSequence: conversationCutoffs.maxMessageSequence,
      anchorMessageId: sessions.anchorMessageId,
      anchorQuote: sessions.anchorQuote,
      anchorQuotePreview: sessions.anchorQuotePreview,
      anchorStartOffset: sessions.anchorStartOffset,
      anchorEndOffset: sessions.anchorEndOffset,
    })
    .from(sessions)
    .innerJoin(conversationCutoffs, eq(conversationCutoffs.id, sessions.anchorCutoffId))
    .where(eq(sessions.id, sessionId))
    .get()
  if (!row || !row.origin) return undefined
  if (
    row.origin === 'selection' &&
    row.anchorMessageId &&
    row.anchorQuote !== null &&
    row.anchorQuotePreview !== null &&
    row.anchorStartOffset !== null &&
    row.anchorEndOffset !== null
  ) {
    const quoteBytes = Buffer.byteLength(row.anchorQuote, 'utf8')
    const quotePreview = trimToUtf8ByteLimit(row.anchorQuotePreview, 512)
    return {
      cutoffId: row.cutoffId,
      origin: row.origin,
      sourceSessionId: row.sourceSessionId,
      maxMessageSequence: row.maxMessageSequence,
      selectionAnchor: {
        messageId: row.anchorMessageId,
        quotePreview,
        quoteTruncated:
          quotePreview !== row.anchorQuote || row.anchorQuotePreview !== row.anchorQuote,
        quoteBytes,
        startOffset: row.anchorStartOffset,
        endOffset: row.anchorEndOffset,
      },
    }
  }
  return {
    cutoffId: row.cutoffId,
    origin: row.origin,
    sourceSessionId: row.sourceSessionId,
    maxMessageSequence: row.maxMessageSequence,
  }
}

export function readMessageOriginCutoffs(
  database: PactDrizzleDatabase,
  sessionId: string,
  messageIds: readonly string[],
): MessageOriginCutoffInfo[] {
  const uniqueIds = [...new Set(messageIds)]
  if (!uniqueIds.length) return []
  const parsed: Array<{ messageId: string; originSideChat: OriginSideChat }> = []
  for (let start = 0; start < uniqueIds.length; start += 256) {
    const chunk = uniqueIds.slice(start, start + 256)
    const rows = database
      .select({
        messageId: conversationMessages.id,
        originSideChatJson: conversationMessages.originSideChatJson,
      })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          inArray(conversationMessages.id, chunk),
          historyAllowed(),
          isNotNull(conversationMessages.originSideChatJson),
        ),
      )
      .all()
    for (const row of rows) {
      parsed.push({
        messageId: row.messageId,
        originSideChat: originSideChatSchema.parse(JSON.parse(row.originSideChatJson!)),
      })
    }
  }
  const cutoffIds = [...new Set(parsed.map((item) => item.originSideChat.cutoffId))]
  if (!cutoffIds.length) return []
  const cutoffs = new Map<string, number>()
  for (let start = 0; start < cutoffIds.length; start += 256) {
    const chunk = cutoffIds.slice(start, start + 256)
    const rows = database
      .select({
        id: conversationCutoffs.id,
        maxMessageSequence: conversationCutoffs.maxMessageSequence,
      })
      .from(conversationCutoffs)
      .where(
        and(inArray(conversationCutoffs.id, chunk), gte(conversationCutoffs.maxMessageSequence, 0)),
      )
      .all()
    for (const row of rows) cutoffs.set(row.id, row.maxMessageSequence)
  }
  return parsed.flatMap((item) => {
    const maxMessageSequence = cutoffs.get(item.originSideChat.cutoffId)
    return maxMessageSequence === undefined
      ? []
      : [{ messageId: item.messageId, originSideChat: item.originSideChat, maxMessageSequence }]
  })
}

export function parseDeliveredCutoffIds(json: string | null | undefined): string[] {
  if (!json) return []
  const raw: unknown = JSON.parse(json)
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string')
}

export function mergeDeliveredCutoffIds(
  database: PactDrizzleDatabase,
  sessionId: string,
  _agentId: RuntimeAgentId,
  bindingGeneration: number,
  cutoffIds: string[],
  roleId: string = LEAD_ROLE_ID,
): string[] {
  const context = database
    .select({
      bindingGeneration: nativeAgentContexts.bindingGeneration,
      deliveredCutoffIdsJson: nativeAgentContexts.deliveredCutoffIdsJson,
    })
    .from(nativeAgentContexts)
    .where(
      and(eq(nativeAgentContexts.sessionId, sessionId), eq(nativeAgentContexts.roleId, roleId)),
    )
    .get()
  if (!context || context.bindingGeneration !== bindingGeneration) return []
  const merged = [
    ...new Set([...parseDeliveredCutoffIds(context.deliveredCutoffIdsJson), ...cutoffIds]),
  ]
  const bounded =
    merged.length > DELIVERED_CUTOFF_MAX_ITEMS ? merged.slice(-DELIVERED_CUTOFF_MAX_ITEMS) : merged
  database
    .update(nativeAgentContexts)
    .set({ deliveredCutoffIdsJson: JSON.stringify(bounded) })
    .where(
      and(
        eq(nativeAgentContexts.sessionId, sessionId),
        eq(nativeAgentContexts.roleId, roleId),
        eq(nativeAgentContexts.bindingGeneration, bindingGeneration),
      ),
    )
    .run()
  return bounded
}
