import { z } from 'zod'

import { titlePlaceholderKindSchema } from './locale.js'
import { runtimeAgentIdSchema } from './runtime-and-sessions.js'
import {
  WORKSPACE_SEARCH_MAX_SNIPPET_CHARS,
  WORKSPACE_SEARCH_MAX_TITLE_CHARS,
  WORKSPACE_SEARCH_QUERY_MAX_CHARS,
} from './search.js'

export const MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE = 3
export const MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES = 2_560
export const MAX_CONVERSATION_ATTACHMENT_MESSAGES_BYTES = 5_632
export const MAX_CONVERSATION_ATTACHMENT_EXCERPT_BYTES = 8 * 1024
export const MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES = 24 * 1024
export const MAX_CONVERSATION_ATTACHMENT_MESSAGES = 16
export const MAX_CONVERSATION_MENTION_GROUP_RESULTS = 12
export const MAX_CONVERSATION_MENTION_TOTAL_RESULTS = 20
export const CONVERSATION_MENTION_SEARCH_WIRE_BUDGET_BYTES = 24 * 1024
export const CONVERSATION_MENTION_SEARCH_TIMEOUT_MS = 500

const textEncoder = new TextEncoder()

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).byteLength
}

/** Minimal wire draft sent from Composer -> Utility; Utility reads SQLite authoritatively. */
export const conversationAttachmentDraftSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export type ConversationAttachmentDraft = z.infer<typeof conversationAttachmentDraftSchema>

export const conversationAttachmentDraftsSchema = z
  .array(conversationAttachmentDraftSchema)
  .max(MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE)
  .refine(
    (items) => new Set(items.map((item) => item.sessionId)).size === items.length,
    'Attached conversation session IDs must be unique.',
  )
export type ConversationAttachmentDrafts = z.infer<typeof conversationAttachmentDraftsSchema>

export const conversationAttachmentPlanExcerptSchema = z
  .strictObject({
    version: z.number().int().positive(),
    stage: z.string().min(1).max(64),
    excerpt: z.string(),
    truncated: z.boolean(),
  })
  .refine(
    (value) => utf8Bytes(value.excerpt) <= MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES,
    'Conversation attachment plan excerpt exceeds its 2,560-byte limit.',
  )
export type ConversationAttachmentPlanExcerpt = z.infer<
  typeof conversationAttachmentPlanExcerptSchema
>

export const conversationAttachmentMessageExcerptSchema = z.strictObject({
  sequence: z.number().int().nonnegative(),
  role: z.enum(['user', 'assistant', 'system']),
  authorLabel: z.string().min(1).max(64),
  content: z.string(),
  truncated: z.boolean(),
})
export type ConversationAttachmentMessageExcerpt = z.infer<
  typeof conversationAttachmentMessageExcerptSchema
>

export const conversationAttachmentSnapshotSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    projectId: z.string().uuid(),
    projectName: z.string().trim().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    isCurrentProject: z.boolean(),
    title: z.string().trim().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
    leadAgentId: runtimeAgentIdSchema,
    updatedAt: z.string().datetime(),
    messageCount: z.number().int().nonnegative(),
    includedMessageCount: z.number().int().nonnegative().max(MAX_CONVERSATION_ATTACHMENT_MESSAGES),
    omittedMessageCount: z.number().int().nonnegative(),
    plan: conversationAttachmentPlanExcerptSchema.optional(),
    messages: z
      .array(conversationAttachmentMessageExcerptSchema)
      .max(MAX_CONVERSATION_ATTACHMENT_MESSAGES),
    truncated: z.boolean(),
    capturedAt: z.string().datetime(),
  })
  .refine(
    (value) => value.includedMessageCount === value.messages.length,
    'Conversation attachment includedMessageCount must match messages length.',
  )
  .refine((value) => {
    const planBytes = value.plan ? utf8Bytes(value.plan.excerpt) : 0
    const messagesBytes = value.messages.reduce((total, item) => total + utf8Bytes(item.content), 0)
    return (
      planBytes <= MAX_CONVERSATION_ATTACHMENT_PLAN_BYTES &&
      messagesBytes <= MAX_CONVERSATION_ATTACHMENT_MESSAGES_BYTES &&
      planBytes + messagesBytes <= MAX_CONVERSATION_ATTACHMENT_EXCERPT_BYTES
    )
  }, 'Conversation attachment excerpt exceeds its 8 KiB byte limit.')
export type ConversationAttachmentSnapshot = z.infer<typeof conversationAttachmentSnapshotSchema>

export const conversationAttachmentSnapshotsSchema = z
  .array(conversationAttachmentSnapshotSchema)
  .max(MAX_CONVERSATION_ATTACHMENTS_PER_MESSAGE)
  .refine(
    (items) => new Set(items.map((item) => item.sessionId)).size === items.length,
    'Attached conversation snapshot session IDs must be unique.',
  )
  .refine(
    (items) => utf8Bytes(JSON.stringify(items)) <= MAX_CONVERSATION_ATTACHMENTS_JSON_BYTES,
    'Attached conversation snapshots exceed the 24 KiB message byte budget.',
  )
export type ConversationAttachmentSnapshots = z.infer<typeof conversationAttachmentSnapshotsSchema>

export const conversationMentionSearchInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  activeSessionId: z.string().uuid(),
  query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
  limit: z.number().int().min(1).max(MAX_CONVERSATION_MENTION_TOTAL_RESULTS).optional(),
})
export type ConversationMentionSearchInput = z.infer<typeof conversationMentionSearchInputSchema>

export const conversationMentionHitSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    projectId: z.string().uuid(),
    projectName: z.string().trim().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    isCurrentProject: z.boolean(),
    title: z.string().trim().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS),
    titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
    leadAgentId: runtimeAgentIdSchema,
    messageCount: z.number().int().nonnegative(),
    updatedAt: z.string().max(64),
    snippet: z.string().max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS).optional(),
    matchStart: z.number().int().min(0).max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS).optional(),
    matchLength: z.number().int().min(1).max(WORKSPACE_SEARCH_MAX_SNIPPET_CHARS).optional(),
    titleMatchStart: z.number().int().min(0).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
    titleMatchLength: z.number().int().min(1).max(WORKSPACE_SEARCH_MAX_TITLE_CHARS).optional(),
  })
  .refine(
    (hit) =>
      (hit.matchStart === undefined && hit.matchLength === undefined) ||
      (hit.matchStart !== undefined &&
        hit.matchLength !== undefined &&
        hit.snippet !== undefined &&
        hit.matchStart + hit.matchLength <= hit.snippet.length),
    'Conversation mention snippet highlight bounds must fall within snippet length.',
  )
  .refine(
    (hit) =>
      (hit.titleMatchStart === undefined && hit.titleMatchLength === undefined) ||
      (hit.titleMatchStart !== undefined &&
        hit.titleMatchLength !== undefined &&
        hit.titleMatchStart + hit.titleMatchLength <= hit.title.length),
    'Conversation mention title highlight bounds must fall within title length.',
  )
export type ConversationMentionHit = z.infer<typeof conversationMentionHitSchema>

export const conversationMentionSearchResultSchema = z
  .strictObject({
    query: z.string().max(WORKSPACE_SEARCH_QUERY_MAX_CHARS),
    currentProjectHits: z
      .array(conversationMentionHitSchema)
      .max(MAX_CONVERSATION_MENTION_GROUP_RESULTS),
    otherProjectHits: z
      .array(conversationMentionHitSchema)
      .max(MAX_CONVERSATION_MENTION_GROUP_RESULTS),
    truncated: z.boolean(),
  })
  .refine((result) => {
    const all = [...result.currentProjectHits, ...result.otherProjectHits]
    return (
      all.length <= MAX_CONVERSATION_MENTION_TOTAL_RESULTS &&
      new Set(all.map((hit) => hit.sessionId)).size === all.length &&
      utf8Bytes(JSON.stringify(result)) <= CONVERSATION_MENTION_SEARCH_WIRE_BUDGET_BYTES
    )
  }, 'Conversation mention search response exceeds item uniqueness or 24 KiB byte budget.')
export type ConversationMentionSearchResult = z.infer<typeof conversationMentionSearchResultSchema>

export const conversationMentionPreviewInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  activeSessionId: z.string().uuid(),
  targetSessionId: z.string().uuid(),
})
export type ConversationMentionPreviewInput = z.infer<typeof conversationMentionPreviewInputSchema>

export const conversationMentionPreviewUnavailableReasonSchema = z.enum([
  'not_found',
  'archived',
  'self_reference',
  'side_chat',
  'empty',
])
export type ConversationMentionPreviewUnavailableReason = z.infer<
  typeof conversationMentionPreviewUnavailableReasonSchema
>

export const conversationMentionPreviewResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    snapshot: conversationAttachmentSnapshotSchema,
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: conversationMentionPreviewUnavailableReasonSchema,
  }),
])
export type ConversationMentionPreviewResult = z.infer<
  typeof conversationMentionPreviewResultSchema
>
