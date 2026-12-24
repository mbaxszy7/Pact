import { z } from 'zod'

import { AGENTS } from './collaboration.js'
import {
  MAX_ROLE_DISPLAY_NAME_CHARS,
  MAX_ROLES_PER_SCOPE,
  roleCapabilitySchema,
  roleIdSchema,
} from './roles.js'

const agentIdSchema = z.enum(AGENTS)

export const MAX_USAGE_TOKEN_COUNT = 1_000_000_000
export const MAX_USAGE_DURATION_MS = 86_400_000

export const runUsageMetricsSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT).optional(),
  outputTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT).optional(),
  cacheReadTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT).optional(),
  cacheWriteTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT).optional(),
  contextUsedTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT).optional(),
  contextWindowTokens: z.number().int().positive().max(MAX_USAGE_TOKEN_COUNT).optional(),
  durationMs: z.number().int().nonnegative().max(MAX_USAGE_DURATION_MS).optional(),
})
export type RunUsageMetrics = z.infer<typeof runUsageMetricsSchema>

export const roleContextUsageSchema = z.strictObject({
  roleId: roleIdSchema,
  roleSlug: z.string().min(1).max(32),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS),
  agentId: agentIdSchema,
  contextUsedTokens: z.number().int().nonnegative().max(MAX_USAGE_TOKEN_COUNT),
  /** Omitted when the provider did not report a window ceiling (never fabricated). */
  contextWindowTokens: z.number().int().positive().max(MAX_USAGE_TOKEN_COUNT).optional(),
  compactedRecently: z.boolean().optional(),
  updatedAt: z.string().datetime(),
})
export type RoleContextUsage = z.infer<typeof roleContextUsageSchema>

export const roleSessionUsageTotalsSchema = z.strictObject({
  roleId: roleIdSchema,
  roleSlug: z.string().min(1).max(32),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS),
  agentId: agentIdSchema,
  capability: roleCapabilitySchema,
  runCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
})
export type RoleSessionUsageTotals = z.infer<typeof roleSessionUsageTotalsSchema>

export const sessionUsageGetInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export type SessionUsageGetInput = z.infer<typeof sessionUsageGetInputSchema>

export const sessionUsageSnapshotSchema = z.strictObject({
  sessionId: z.string().uuid(),
  roleContexts: z.array(roleContextUsageSchema).max(MAX_ROLES_PER_SCOPE + 1),
  roleTotals: z.array(roleSessionUsageTotalsSchema).max(MAX_ROLES_PER_SCOPE + 1),
})
export type SessionUsageSnapshot = z.infer<typeof sessionUsageSnapshotSchema>

export const loopBreakerStatusSchema = z.enum(['healthy', 'warning', 'paused_for_user'])
export type LoopBreakerStatus = z.infer<typeof loopBreakerStatusSchema>

export const loopBreakerReasonSchema = z.enum([
  'repeat_tool',
  'repeat_error',
  'repeat_delegation_failure',
])
export type LoopBreakerReason = z.infer<typeof loopBreakerReasonSchema>

export const loopBreakerStateSchema = z.strictObject({
  status: loopBreakerStatusSchema,
  autoPauseEnabled: z.boolean(),
  reason: loopBreakerReasonSchema.optional(),
  toolName: z.string().min(1).max(120).optional(),
  roleSlug: z.string().min(1).max(32).optional(),
  repeatCount: z.number().int().positive().max(10_000).optional(),
  escalated: z.boolean().optional(),
  sameCommandError: z.boolean().optional(),
  autoPauseTriggered: z.boolean().optional(),
  updatedAt: z.string().datetime().optional(),
})
export type LoopBreakerState = z.infer<typeof loopBreakerStateSchema>

export const loopBreakerActionInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    action: z.enum(['ignore', 'continue', 'dismiss', 'set_auto_pause']),
    autoPauseEnabled: z.boolean().optional(),
  })
  .refine(
    (input) => input.action !== 'set_auto_pause' || input.autoPauseEnabled !== undefined,
    'Setting auto-pause requires an explicit boolean flag.',
  )
export type LoopBreakerActionInput = z.infer<typeof loopBreakerActionInputSchema>

export const loopBreakerActionResultSchema = z.strictObject({
  sessionId: z.string().uuid(),
  state: loopBreakerStateSchema,
})
export type LoopBreakerActionResult = z.infer<typeof loopBreakerActionResultSchema>
