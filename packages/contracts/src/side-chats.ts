import { z } from 'zod'

import { MAX_COMMENT_QUOTE_LENGTH } from './anchored-comments.js'
import { titlePlaceholderKindSchema } from './locale.js'
import { jsonUtf8WithinBytes } from './utf8.js'

export { utf8ByteLength } from './utf8.js'

export const SIDE_CHAT_LIST_PAGE_ITEMS = 5
export const SIDE_CHAT_LIST_PAGE_BYTES = 64 * 1024
export const SIDE_CHAT_LIST_RESIDENT_ITEMS = 100
export const SIDE_CHAT_LIST_RESIDENT_BYTES = 256 * 1024
export const SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS = 240
export const CUTOFF_INLINE_TAIL_MAX_BYTES = 12 * 1024
export const CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER = 2

const sideChatSessionStatusSchema = z.enum([
  'draft',
  'idle',
  'discussing',
  'waiting_for_user',
  'plan_ready',
  'building',
  'reviewing',
  'completed',
  'paused',
  'archived',
])

export const sideChatOriginSchema = z.enum(['selection', 'btw'])
export type SideChatOrigin = z.infer<typeof sideChatOriginSchema>

export const sideChatAnchorSchema = z
  .strictObject({
    messageId: z.string().uuid(),
    quote: z.string().min(1).max(MAX_COMMENT_QUOTE_LENGTH),
    quotePreview: z.string().min(1).max(SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
  })
  .refine((anchor) => anchor.endOffset > anchor.startOffset, {
    message: 'Side chat anchor range is invalid.',
    path: ['endOffset'],
  })
export type SideChatAnchor = z.infer<typeof sideChatAnchorSchema>

export const sideChatSummarySchema = z.strictObject({
  id: z.string().uuid(),
  parentSessionId: z.string().uuid(),
  projectId: z.string().uuid(),
  title: z.string().min(1).max(240),
  titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  origin: sideChatOriginSchema,
  anchorQuotePreview: z.string().max(SIDE_CHAT_QUOTE_PREVIEW_MAX_CHARS).nullable(),
  previewText: z.string().max(512).nullable(),
  status: sideChatSessionStatusSchema,
  isRunning: z.boolean(),
  needsAttention: z.boolean(),
  hasUnread: z.boolean().default(false),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type SideChatSummary = z.infer<typeof sideChatSummarySchema>

export const sideChatCursorSchema = z.strictObject({
  createdAt: z.string().datetime(),
  id: z.string().uuid(),
})
export type SideChatCursor = z.infer<typeof sideChatCursorSchema>

export const createSideChatInputSchema = z.discriminatedUnion('origin', [
  z
    .strictObject({
      origin: z.literal('selection'),
      operationId: z.string().uuid(),
      parentSessionId: z.string().uuid(),
      messageId: z.string().uuid(),
      quote: z.string().min(1).max(MAX_COMMENT_QUOTE_LENGTH),
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().positive(),
    })
    .refine((input) => input.endOffset > input.startOffset, {
      message: 'Side chat selection range is invalid.',
      path: ['endOffset'],
    }),
  z.strictObject({
    origin: z.literal('btw'),
    operationId: z.string().uuid(),
    parentSessionId: z.string().uuid(),
    initialTitleHint: z.string().max(4096).optional(),
  }),
])
export type CreateSideChatInput = z.infer<typeof createSideChatInputSchema>

export const createSideChatReceiptSchema = z.strictObject({
  operationId: z.string().uuid(),
  sideChat: sideChatSummarySchema,
  cutoffId: z.string().uuid(),
  maxMessageSequence: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
})
export type CreateSideChatReceipt = z.infer<typeof createSideChatReceiptSchema>

export const readSideChatReceiptInputSchema = z.strictObject({
  operationId: z.string().uuid(),
})
export type ReadSideChatReceiptInput = z.infer<typeof readSideChatReceiptInputSchema>

export const listSideChatsInputSchema = z.strictObject({
  parentSessionId: z.string().uuid(),
  cursor: sideChatCursorSchema.optional(),
  direction: z.enum(['older', 'newer']).default('older'),
  limit: z.number().int().min(1).max(SIDE_CHAT_LIST_PAGE_ITEMS).default(SIDE_CHAT_LIST_PAGE_ITEMS),
})
export type ListSideChatsInput = z.infer<typeof listSideChatsInputSchema>

export const listSideChatsPageSchema = z
  .strictObject({
    parentSessionId: z.string().uuid(),
    items: z.array(sideChatSummarySchema).max(SIDE_CHAT_LIST_PAGE_ITEMS),
    nextCursor: sideChatCursorSchema.nullable(),
    prevCursor: sideChatCursorSchema.nullable(),
    hasMoreOlder: z.boolean(),
    hasMoreNewer: z.boolean(),
    activeCount: z.number().int().nonnegative(),
    attentionCount: z.number().int().nonnegative(),
    unreadCount: z.number().int().nonnegative().default(0),
  })
  .refine((value) => jsonUtf8WithinBytes(value, SIDE_CHAT_LIST_PAGE_BYTES), {
    message: 'Side chat list page exceeds its byte budget.',
  })
export type ListSideChatsPage = z.infer<typeof listSideChatsPageSchema>

export const discardEmptySideChatInputSchema = z.strictObject({
  sideChatId: z.string().uuid(),
})
export type DiscardEmptySideChatInput = z.infer<typeof discardEmptySideChatInputSchema>

export const discardEmptySideChatResultSchema = z.strictObject({
  discarded: z.boolean(),
})
export type DiscardEmptySideChatResult = z.infer<typeof discardEmptySideChatResultSchema>
