import { describe, expect, it } from 'vitest'

import {
  IPC_CHANNELS,
  MAX_COMMENT_QUOTE_LENGTH,
  PACT_COMPOSER_SKILLS,
  SIDE_CHAT_LIST_PAGE_BYTES,
  SIDE_CHAT_LIST_PAGE_ITEMS,
  SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS,
  SESSION_CONTROL_SIDE_CHAT_TOOL_NAMES,
  anchoredCommentSchema,
  createSideChatInputSchema,
  createSideChatReceiptSchema,
  cutoffMessageCommentAnchorSchema,
  diagnosticRequestTypeSchema,
  discardEmptySideChatInputSchema,
  discardEmptySideChatResultSchema,
  listSideChatsInputSchema,
  listSideChatsPageSchema,
  originCrossSessionSchema,
  parseComposerCommandPrefix,
  readSideChatReceiptInputSchema,
  sendParentMessageToolInputSchema,
  sendParentMessageToolResultSchema,
  sideChatAnchorSchema,
  sideChatCursorSchema,
  sideChatOriginSchema,
  sideChatSummarySchema,
  utf8ByteLength,
  utilityRequestSchema,
  utilityResponseSchema,
} from './index.js'

const UUID_1 = '11111111-1111-4111-8111-111111111111'
const UUID_2 = '22222222-2222-4222-8222-222222222222'
const UUID_3 = '33333333-3333-4333-8333-333333333333'
const UUID_4 = '44444444-4444-4444-8444-444444444444'
const UUID_5 = '55555555-5555-4555-8555-555555555555'
const SHA256_A = 'a'.repeat(64)
const NOW = '2026-11-19T12:00:00.000Z'

function makeSummary(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: UUID_1,
    parentSessionId: UUID_2,
    projectId: UUID_3,
    title: 'New side chat',
    origin: 'selection',
    anchorQuotePreview: 'selected quote',
    previewText: 'latest reply preview',
    status: 'idle',
    isRunning: false,
    needsAttention: false,
    hasUnread: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

describe('side-chat contracts', () => {
  it('validates sideChatOriginSchema and side_chat originCrossSessionSchema provenance strictly', () => {
    expect(sideChatOriginSchema.parse('selection')).toBe('selection')
    expect(sideChatOriginSchema.parse('btw')).toBe('btw')
    expect(sideChatOriginSchema.safeParse('manual').success).toBe(false)

    const valid = originCrossSessionSchema.parse({
      kind: 'side_chat',
      cutoffId: UUID_2,
      sourceSessionId: UUID_1,
      sourceProjectId: UUID_3,
      sourceProjectName: 'Pact',
      sourceSessionTitle: 'Database notes',
      sourceSessionTitlePlaceholderKind: 'side_chat',
      sourceRunId: UUID_4,
      actionId: UUID_5,
      crossProject: false,
      hopDepth: 1,
    })
    expect(valid.kind).toBe('side_chat')
    expect(valid.cutoffId).toBe(UUID_2)

    // side_chat requires cutoffId, forbids crossProject=true and replyToCaller=true
    expect(
      originCrossSessionSchema.safeParse({
        kind: 'side_chat',
        sourceSessionId: UUID_1,
        sourceProjectId: UUID_3,
        sourceProjectName: 'Pact',
        sourceSessionTitle: 'Missing cutoff',
        sourceRunId: UUID_4,
        actionId: UUID_5,
        crossProject: false,
        hopDepth: 1,
      }).success,
    ).toBe(false)
    expect(
      originCrossSessionSchema.safeParse({
        kind: 'side_chat',
        cutoffId: UUID_2,
        sourceSessionId: UUID_1,
        sourceProjectId: UUID_3,
        sourceProjectName: 'Pact',
        sourceSessionTitle: 'Cross project forbidden',
        sourceRunId: UUID_4,
        actionId: UUID_5,
        crossProject: true,
        hopDepth: 1,
      }).success,
    ).toBe(false)
    expect(
      originCrossSessionSchema.safeParse({
        kind: 'side_chat',
        cutoffId: UUID_2,
        sourceSessionId: UUID_1,
        sourceProjectId: UUID_3,
        sourceProjectName: 'Pact',
        sourceSessionTitle: 'Reply to caller forbidden',
        sourceRunId: UUID_4,
        actionId: UUID_5,
        crossProject: false,
        hopDepth: 1,
        replyToCaller: true,
      }).success,
    ).toBe(false)

    // Non-side_chat kinds forbid cutoffId
    expect(
      originCrossSessionSchema.safeParse({
        kind: 'sent',
        cutoffId: UUID_2,
        sourceSessionId: UUID_1,
        sourceProjectId: UUID_3,
        sourceProjectName: 'Pact',
        sourceSessionTitle: 'Root session',
        sourceRunId: UUID_4,
        actionId: UUID_5,
        crossProject: false,
        hopDepth: 1,
      }).success,
    ).toBe(false)
  })

  it('validates sideChatAnchorSchema bounds and range refinement', () => {
    const valid = sideChatAnchorSchema.parse({
      messageId: UUID_1,
      quote: 'hello world',
      quotePreview: 'hello world',
      startOffset: 0,
      endOffset: 11,
    })
    expect(valid.endOffset).toBe(11)

    // endOffset must be strictly greater than startOffset
    expect(
      sideChatAnchorSchema.safeParse({
        messageId: UUID_1,
        quote: 'x',
        quotePreview: 'x',
        startOffset: 5,
        endOffset: 5,
      }).success,
    ).toBe(false)
    expect(
      sideChatAnchorSchema.safeParse({
        messageId: UUID_1,
        quote: 'x',
        quotePreview: 'x',
        startOffset: 8,
        endOffset: 4,
      }).success,
    ).toBe(false)
    expect(
      sideChatAnchorSchema.safeParse({
        messageId: UUID_1,
        quote: 'a'.repeat(MAX_COMMENT_QUOTE_LENGTH + 1),
        quotePreview: 'a',
        startOffset: 0,
        endOffset: 1,
      }).success,
    ).toBe(false)
    expect(
      sideChatAnchorSchema.safeParse({
        messageId: UUID_1,
        quote: 'a',
        quotePreview: 'a'.repeat(SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS + 1),
        startOffset: 0,
        endOffset: 1,
      }).success,
    ).toBe(false)
  })

  it('validates createSideChatInputSchema for selection and btw discriminated variants', () => {
    const selection = createSideChatInputSchema.parse({
      origin: 'selection',
      operationId: UUID_1,
      parentSessionId: UUID_2,
      messageId: UUID_3,
      quote: 'important clause',
      startOffset: 10,
      endOffset: 26,
    })
    expect(selection.origin).toBe('selection')

    const btw = createSideChatInputSchema.parse({
      origin: 'btw',
      operationId: UUID_1,
      parentSessionId: UUID_2,
      initialTitleHint: 'Quick tangent',
    })
    expect(btw.origin).toBe('btw')

    // Rejects invalid selection range
    expect(
      createSideChatInputSchema.safeParse({
        origin: 'selection',
        operationId: UUID_1,
        parentSessionId: UUID_2,
        messageId: UUID_3,
        quote: 'important clause',
        startOffset: 10,
        endOffset: 10,
      }).success,
    ).toBe(false)

    // Rejects cross-variant extra fields
    expect(
      createSideChatInputSchema.safeParse({
        origin: 'btw',
        operationId: UUID_1,
        parentSessionId: UUID_2,
        messageId: UUID_3,
      }).success,
    ).toBe(false)
  })

  it('validates sideChatSummarySchema including hasUnread default and explicit boolean', () => {
    const withoutHasUnread = makeSummary()
    delete withoutHasUnread.hasUnread
    expect(sideChatSummarySchema.parse(withoutHasUnread).hasUnread).toBe(false)

    expect(sideChatSummarySchema.parse(makeSummary({ hasUnread: true })).hasUnread).toBe(true)
    expect(sideChatSummarySchema.safeParse(makeSummary({ hasUnread: 'yes' })).success).toBe(false)
    expect(
      sideChatSummarySchema.safeParse(makeSummary({ previewText: 'x'.repeat(513) })).success,
    ).toBe(false)
    expect(sideChatSummarySchema.safeParse(makeSummary({ unknownField: 1 })).success).toBe(false)
  })

  it('validates createSideChatReceiptSchema, readSideChatReceiptInputSchema, and listSideChatsInputSchema', () => {
    const receipt = createSideChatReceiptSchema.parse({
      operationId: UUID_1,
      sideChat: makeSummary({ status: 'draft', previewText: null }),
      cutoffId: UUID_4,
      maxMessageSequence: -1,
    })
    expect(receipt.maxMessageSequence).toBe(-1)
    expect(
      createSideChatReceiptSchema.safeParse({
        operationId: UUID_1,
        sideChat: makeSummary(),
        cutoffId: UUID_4,
        maxMessageSequence: -2,
      }).success,
    ).toBe(false)

    expect(readSideChatReceiptInputSchema.parse({ operationId: UUID_1 })).toEqual({
      operationId: UUID_1,
    })

    const listDefaults = listSideChatsInputSchema.parse({ parentSessionId: UUID_2 })
    expect(listDefaults).toEqual({
      parentSessionId: UUID_2,
      direction: 'older',
      limit: SIDE_CHAT_LIST_PAGE_ITEMS,
    })
    expect(
      listSideChatsInputSchema.safeParse({
        parentSessionId: UUID_2,
        limit: SIDE_CHAT_LIST_PAGE_ITEMS + 1,
      }).success,
    ).toBe(false)

    expect(sideChatCursorSchema.parse({ createdAt: NOW, id: UUID_1 })).toEqual({
      createdAt: NOW,
      id: UUID_1,
    })
  })

  it('validates listSideChatsPageSchema including unreadCount default, item limit, and 64 KiB byte budget', () => {
    const pageWithoutUnreadCount: Record<string, unknown> = {
      parentSessionId: UUID_2,
      items: [makeSummary({ hasUnread: true })],
      nextCursor: { createdAt: NOW, id: UUID_1 },
      prevCursor: null,
      hasMoreOlder: true,
      hasMoreNewer: false,
      activeCount: 1,
      attentionCount: 0,
    }
    const parsedDefault = listSideChatsPageSchema.parse(pageWithoutUnreadCount)
    expect(parsedDefault.unreadCount).toBe(0)

    const parsedExplicit = listSideChatsPageSchema.parse({
      ...pageWithoutUnreadCount,
      unreadCount: 3,
    })
    expect(parsedExplicit.unreadCount).toBe(3)

    expect(
      listSideChatsPageSchema.safeParse({
        ...pageWithoutUnreadCount,
        unreadCount: -1,
      }).success,
    ).toBe(false)

    // Exceeding SIDE_CHAT_LIST_PAGE_ITEMS
    expect(
      listSideChatsPageSchema.safeParse({
        ...pageWithoutUnreadCount,
        items: Array.from({ length: SIDE_CHAT_LIST_PAGE_ITEMS + 1 }, () => makeSummary()),
      }).success,
    ).toBe(false)

    // Verify utf8ByteLength accounts for multi-byte UTF-8 characters
    expect(utf8ByteLength('hello')).toBe(5)
    expect(utf8ByteLength('你好😀')).toBe(10)
    expect(SIDE_CHAT_LIST_PAGE_BYTES).toBe(64 * 1024)
  })

  it('validates discardEmptySideChatInputSchema and discardEmptySideChatResultSchema', () => {
    expect(discardEmptySideChatInputSchema.parse({ sideChatId: UUID_1 })).toEqual({
      sideChatId: UUID_1,
    })
    expect(discardEmptySideChatInputSchema.safeParse({ sideChatId: 'not-a-uuid' }).success).toBe(
      false,
    )
    expect(
      discardEmptySideChatInputSchema.safeParse({ sideChatId: UUID_1, extra: 1 }).success,
    ).toBe(false)

    expect(discardEmptySideChatResultSchema.parse({ discarded: true })).toEqual({ discarded: true })
    expect(discardEmptySideChatResultSchema.parse({ discarded: false })).toEqual({
      discarded: false,
    })
    expect(discardEmptySideChatResultSchema.safeParse({ discarded: 'true' }).success).toBe(false)
  })

  it('validates send_parent_message tool contracts and exposes both parent tools for side chats', () => {
    expect(SESSION_CONTROL_SIDE_CHAT_TOOL_NAMES).toEqual([
      'read_parent_session',
      'send_parent_message',
    ])

    const parsedInput = sendParentMessageToolInputSchema.parse({
      message: '  Summary for parent main session  ',
    })
    expect(parsedInput).toEqual({ message: 'Summary for parent main session' })

    expect(sendParentMessageToolInputSchema.safeParse({ message: '   ' }).success).toBe(false)
    expect(
      sendParentMessageToolInputSchema.safeParse({
        message: 'valid',
        targetSessionId: UUID_1,
      }).success,
    ).toBe(false)

    const parsedResult = sendParentMessageToolResultSchema.parse({
      ok: true,
      actionId: UUID_1,
      targetSessionId: UUID_2,
      targetProjectId: UUID_3,
      targetSessionTitle: 'Main session',
      cutoffId: UUID_4,
      deliveryStatus: 'dispatched',
      deliveredMessageId: UUID_5,
      hopDepth: 1,
    })
    expect(parsedResult.cutoffId).toBe(UUID_4)
    expect(parsedResult.deliveryStatus).toBe('dispatched')
  })

  it('registers all side-chat diagnostic request types, IPC channels, and utility RPC schemas', () => {
    const expectedDiagnostics = [
      'side-chat.create.request',
      'side-chat.create-receipt.request',
      'side-chat.list.request',
      'side-chat.discard-empty.request',
    ] as const
    for (const requestType of expectedDiagnostics) {
      expect(diagnosticRequestTypeSchema.safeParse(requestType).success).toBe(true)
    }
    expect(diagnosticRequestTypeSchema.safeParse('side-chat.sync-main.request').success).toBe(false)
    expect(
      diagnosticRequestTypeSchema.safeParse('side-chat.sync-main-receipt.request').success,
    ).toBe(false)

    expect(IPC_CHANNELS.sideChatCreate).toBe('pact:side-chat:create')
    expect(IPC_CHANNELS.sideChatCreateReceipt).toBe('pact:side-chat:create-receipt')
    expect(IPC_CHANNELS.sideChatDiscardEmpty).toBe('pact:side-chat:discard-empty')
    expect(IPC_CHANNELS.sideChatList).toBe('pact:side-chat:list')
    expect('sideChatSyncMain' in IPC_CHANNELS).toBe(false)
    expect('sideChatSyncMainReceipt' in IPC_CHANNELS).toBe(false)

    // All IPC channel values remain unique
    const values = Object.values(IPC_CHANNELS)
    expect(new Set(values).size).toBe(values.length)

    // Utility request/response envelopes parse cleanly for discard-empty and list
    expect(
      utilityRequestSchema.safeParse({
        type: 'side-chat.discard-empty.request',
        requestId: UUID_1,
        input: { sideChatId: UUID_2 },
      }).success,
    ).toBe(true)
    expect(
      utilityResponseSchema.safeParse({
        type: 'side-chat.discard-empty.response',
        requestId: UUID_1,
        result: { ok: true, value: { discarded: true } },
      }).success,
    ).toBe(true)
    expect(
      utilityResponseSchema.safeParse({
        type: 'side-chat.list.response',
        requestId: UUID_1,
        result: {
          ok: true,
          value: {
            parentSessionId: UUID_2,
            items: [makeSummary({ hasUnread: true })],
            nextCursor: null,
            prevCursor: null,
            hasMoreOlder: false,
            hasMoreNewer: false,
            activeCount: 0,
            attentionCount: 0,
            unreadCount: 1,
          },
        },
      }).success,
    ).toBe(true)
  })

  it('supports cutoff_message comments with empty body and validates /btw & @Main sync prefixes', () => {
    const anchor = cutoffMessageCommentAnchorSchema.parse({
      type: 'cutoff_message',
      sourceSessionId: UUID_1,
      cutoffId: UUID_2,
      messageId: UUID_3,
      textBasis: 'markdown-visible-v2',
      quote: 'frozen snippet',
      startOffset: 0,
      endOffset: 14,
      contentSha256: SHA256_A,
    })
    expect(
      anchoredCommentSchema.safeParse({
        id: UUID_4,
        sessionId: UUID_5,
        body: '',
        anchor,
        status: 'draft',
        position: 0,
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(true)

    expect(PACT_COMPOSER_SKILLS).toContain('btw')
    expect(parseComposerCommandPrefix('/btw check edge case').btw).toEqual({ start: 0, end: 4 })
  })
})
