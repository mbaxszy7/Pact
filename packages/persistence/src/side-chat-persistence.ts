import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm'

import {
  CONVERSATION_MARKDOWN_BYTES,
  LEAD_ROLE_ID,
  MESSAGE_ANCHOR_TEXT_BASIS,
  createSideChatReceiptSchema,
  cutoffMessageCommentAnchorSchema,
  isConversationBackgroundReport,
  originCrossSessionSchema,
  sideChatAnchorSchema,
  type CreateSideChatInput,
  type CreateSideChatReceipt,
  type OriginCrossSession,
  type RuntimeAgentId,
  type SideChatSummary,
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
import { syncCommentSearchDocTx, syncSessionSearchDocTx } from './search-index-mutations.js'
import { projectSessionTitle } from './session-projection.js'
import { cloneActiveSessionRolesTx } from './session-repository/session-role-queries.js'
import {
  buildSideChatTitle,
  captureCutoffInTransaction,
  chunkArray,
  DELIVERED_CUTOFF_MAX_ITEMS,
  deterministicUuid,
  formatQuotePreview,
  sha256Hex,
  SideChatPersistenceError,
  trimToUtf8ByteLimit,
} from './side-chat-cutoff-storage.js'
import { assertSessionAvailable } from './workspace-archive-repository.js'

export {
  allocateSessionMessageSequence,
  buildCutoffInlineTail,
  captureCutoffInTransaction,
  preserveMessagesBeforeCutoffMutation,
  readCutoffSource,
  SideChatPersistenceError,
  trimToSurrogateSafePrefix,
  type CapturedCutoffRecord,
  type CutoffCatalogItem,
  type CutoffInlineTailResult,
  type CutoffSourcePage,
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
      leadPermissionMode: 'ask',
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
  originCrossSession: OriginCrossSession & { cutoffId: string }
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
  const result: MessageOriginCutoffInfo[] = []
  for (const chunk of chunkArray(uniqueIds)) {
    const rows = database
      .select({
        messageId: conversationMessages.id,
        origin: conversationMessages.originCrossSessionJson,
        maxMessageSequence: conversationCutoffs.maxMessageSequence,
      })
      .from(conversationMessages)
      .innerJoin(
        conversationCutoffs,
        and(
          eq(conversationCutoffs.ownerKind, 'sync_main'),
          eq(
            conversationCutoffs.id,
            sql`json_extract(${conversationMessages.originCrossSessionJson}, '$.cutoffId')`,
          ),
          eq(
            conversationCutoffs.sourceSessionId,
            sql`json_extract(${conversationMessages.originCrossSessionJson}, '$.sourceSessionId')`,
          ),
          gte(conversationCutoffs.maxMessageSequence, 0),
        ),
      )
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          inArray(conversationMessages.id, chunk),
          historyAllowed(),
          sql`json_extract(${conversationMessages.originCrossSessionJson}, '$.kind') = 'side_chat'`,
        ),
      )
      .all()
    for (const { messageId, origin, maxMessageSequence } of rows) {
      const parsed = originCrossSessionSchema.parse(JSON.parse(origin!))
      if (parsed.kind === 'side_chat' && parsed.cutoffId)
        result.push({
          messageId,
          originCrossSession: { ...parsed, cutoffId: parsed.cutoffId },
          maxMessageSequence,
        })
    }
  }
  return result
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
