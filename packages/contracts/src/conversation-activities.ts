import { z } from 'zod'

import { runtimeAgentIdSchema } from './runtime-and-sessions.js'

export const agentActivitySchema = z.strictObject({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  runId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  nativeId: z.string().min(1),
  kind: z.enum(['reasoning', 'tool']),
  toolName: z.string().min(1).max(120).optional(),
  title: z.string().min(1),
  detail: z.string().optional(),
  detailRevision: z.number().int().nonnegative(),
  status: z.enum(['running', 'completed', 'failed', 'interrupted']),
  segmentOrdinal: z.number().int().nonnegative().max(63).optional(),
  sequence: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type AgentActivity = z.infer<typeof agentActivitySchema>

export const workLogSegmentSummarySchema = z.strictObject({
  segmentOrdinal: z.number().int().nonnegative().max(63),
  toolSteps: z.number().int().nonnegative(),
  failedSteps: z.number().int().nonnegative(),
  interruptedSteps: z.number().int().nonnegative(),
  hasThinking: z.boolean(),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().optional(),
  latestTitle: z.string().min(1).max(200).optional(),
})
export type WorkLogSegmentSummary = z.infer<typeof workLogSegmentSummarySchema>

export const conversationPageActivitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('complete'), activity: agentActivitySchema }),
  z.strictObject({
    kind: z.literal('oversized'),
    activity: agentActivitySchema.omit({ detail: true }),
    detailBytes: z.number().int().positive(),
    preview: z.string(),
    previewChars: z.number().int().nonnegative(),
  }),
])
export type ConversationPageActivity = z.infer<typeof conversationPageActivitySchema>
