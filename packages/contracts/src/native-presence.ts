import { z } from 'zod'

import { MAX_AGENT_OPERATIONS } from './ipc-and-health.js'
import {
  errorMessageKeySchema,
  errorMessageParamsSchema,
  titlePlaceholderKindSchema,
} from './locale.js'
import {
  MAX_NATIVE_CONTEXT_PATCH_ITEMS,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  roleIdSchema,
  roleSlugSchema,
} from './roles.js'
import { runtimeAgentIdSchema, targetHostKeySchema } from './runtime-and-sessions.js'
export type NativeResultSchema<Value> = z.ZodType<Value>

export const NATIVE_MENU_ITEMS = 5
export const NATIVE_MENU_BYTES = 32 * 1024
export const NATIVE_RECENT_CANDIDATES = NATIVE_MENU_ITEMS + 2 * MAX_AGENT_OPERATIONS
export const NATIVE_ATTENTION_CANDIDATES = NATIVE_MENU_ITEMS + MAX_AGENT_OPERATIONS + 1
export const NATIVE_METADATA_TIMEOUT_MS = 5_000
export const NATIVE_QUIT_PREPARATION_MS = 15_000

export const nativePresenceVersionSchema = z.strictObject({
  incarnation: z.string().uuid(),
  revision: z.number().int().nonnegative(),
})

export const nativeSessionRowSchema = z.strictObject({
  sessionId: z.string().uuid(),
  projectId: z.string().uuid(),
  title: z.string().min(1).max(120),
  titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  projectName: z.string().min(1).max(120),
  state: z.enum(['idle', 'preparing', 'running', 'recovering', 'approval', 'input', 'attention']),
  unread: z.boolean(),
  jumpListSuppressed: z.boolean(),
  jumpListRemovalObserved: z.boolean(),
})

export const nativePresenceSnapshotSchema = z.strictObject({
  version: nativePresenceVersionSchema,
  running: z.array(nativeSessionRowSchema).max(NATIVE_MENU_ITEMS),
  attention: z.array(nativeSessionRowSchema).max(NATIVE_MENU_ITEMS),
  recent: z.array(nativeSessionRowSchema).max(NATIVE_MENU_ITEMS),
  attentionTotal: z.number().int().nonnegative(),
})

export const nativeAttentionCursorSchema = z.strictObject({
  incarnation: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  liveOffset: z.number().int().min(0).max(MAX_AGENT_OPERATIONS),
  after: z
    .strictObject({ ordinal: z.number().int().nonnegative(), id: z.string().uuid() })
    .optional(),
})
export const nativeAttentionReadInputSchema = z.strictObject({
  cursor: nativeAttentionCursorSchema.optional(),
})
export const nativeAttentionPageSchema = z.strictObject({
  version: nativePresenceVersionSchema,
  sessions: z.array(nativeSessionRowSchema).max(NATIVE_MENU_ITEMS),
  total: z.number().int().nonnegative(),
  nextCursor: nativeAttentionCursorSchema.optional(),
})
export const nativeSessionResolveInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  targetHostKey: targetHostKeySchema,
})
export const nativeSessionOpenInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  openingId: z.string().uuid(),
})
export const nativeJumpListSuppressionInputSchema = z.strictObject({
  removedSessionIds: z.array(z.string().uuid()).max(64),
  clearedSessionIds: z.array(z.string().uuid()).max(64),
})
export const nativeSessionOpenedResultSchema = z.strictObject({ recorded: z.literal(true) })
export const nativeJumpListSuppressionResultSchema = z.strictObject({ updated: z.literal(true) })

export const nativeQuitOperationInputSchema = z.strictObject({ operationId: z.string().uuid() })
const nativeQuitSessionRowSchema = nativeSessionRowSchema.extend({
  state: nativeSessionRowSchema.shape.state.or(z.literal('unsettled')),
})
export const nativeQuitPreparationSchema = z.strictObject({
  operationId: z.string().uuid(),
  state: z.enum(['idle_prepared', 'confirmation_required']),
  activeCount: z.number().int().nonnegative(),
  sessions: z.array(nativeQuitSessionRowSchema).max(NATIVE_MENU_ITEMS),
})
export const nativeQuitCancelledResultSchema = z.strictObject({
  operationId: z.string().uuid(),
  cancelled: z.literal(true),
})
export const nativeQuitStateSchema = z.strictObject({
  operationId: z.string().uuid(),
  phase: z.enum(['confirming', 'cancelling', 'closing', 'unconfirmed']),
  unknown: z.boolean(),
  activeCount: z.number().int().nonnegative(),
  sessions: z.array(nativeQuitSessionRowSchema).max(NATIVE_MENU_ITEMS),
  message: z.string().max(1024).optional(),
})
export const nativeQuitDecisionInputSchema = z.strictObject({
  operationId: z.string().uuid(),
  decision: z.enum(['cancel', 'exit']),
})
export const nativeQuitDecisionResultSchema = z.strictObject({ accepted: z.literal(true) })

export const nativeNavigationIntentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    navigationId: z.string().uuid(),
    kind: z.literal('session'),
    sessionId: z.string().uuid(),
  }),
  z.strictObject({ navigationId: z.string().uuid(), kind: z.literal('attention') }),
  z.strictObject({ navigationId: z.string().uuid(), kind: z.literal('workspace') }),
])
export const nativeNavigationAckInputSchema = z.strictObject({ navigationId: z.string().uuid() })
export const nativeNavigationAckResultSchema = z.strictObject({ acknowledged: z.literal(true) })

export type NativePresenceVersion = z.infer<typeof nativePresenceVersionSchema>
export type NativeVersion = NativePresenceVersion
export type NativeSessionRow = z.infer<typeof nativeSessionRowSchema>
export type NativePresenceSnapshot = z.infer<typeof nativePresenceSnapshotSchema>
export type NativeAttentionCursor = z.infer<typeof nativeAttentionCursorSchema>
export type NativeAttentionReadInput = z.infer<typeof nativeAttentionReadInputSchema>
export type NativeAttentionPage = z.infer<typeof nativeAttentionPageSchema>
export type NativeSessionResolveInput = z.infer<typeof nativeSessionResolveInputSchema>
export type NativeSessionOpenInput = z.infer<typeof nativeSessionOpenInputSchema>
export type NativeJumpListSuppressionInput = z.infer<typeof nativeJumpListSuppressionInputSchema>
export type NativeQuitOperationInput = z.infer<typeof nativeQuitOperationInputSchema>
export type NativeQuitSessionRow = z.infer<typeof nativeQuitSessionRowSchema>
export type NativeQuitPreparation = z.infer<typeof nativeQuitPreparationSchema>
export type NativeQuitState = z.infer<typeof nativeQuitStateSchema>
export type NativeQuitDecisionInput = z.infer<typeof nativeQuitDecisionInputSchema>
export type NativeNavigationIntent = z.infer<typeof nativeNavigationIntentSchema>
export type NativeNavigationAckInput = z.infer<typeof nativeNavigationAckInputSchema>

export const backgroundStopTargetSchema = z.strictObject({
  runId: z.string().uuid(),
  nativeSessionId: z.string().min(1).max(1024),
  bindingGeneration: z.number().int().positive(),
  executorId: z.string().min(1).max(1024),
})
export type BackgroundStopTarget = z.infer<typeof backgroundStopTargetSchema>

export const sessionIssueSchema = z.strictObject({
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS).optional(),
  generation: z.number().int().positive(),
  nativeSessionId: z.string().min(1).max(1024).optional(),
  runId: z.string().uuid().optional(),
  phase: z.enum([
    'notice',
    'warning',
    'checking',
    'resolved',
    'background_working',
    'background_stopping',
    'background_check',
    'background_checking',
  ]),
  noticeTone: z.enum(['neutral', 'warn']).optional(),
  backgroundStartedAt: z.string().datetime().optional(),
  backgroundStop: backgroundStopTargetSchema.optional(),
  waitingWriteRoleSlugs: z.array(roleSlugSchema).max(4).optional(),
  runningReadOnlyRoleSlugs: z.array(roleSlugSchema).max(16).optional(),
  title: z.string().max(120),
  titleKey: errorMessageKeySchema.optional(),
  titleParams: errorMessageParamsSchema.optional(),
  reason: z.string().max(1024),
  reasonKey: errorMessageKeySchema.optional(),
  reasonParams: errorMessageParamsSchema.optional(),
  inputDisposition: z.enum(['not_submitted', 'possibly_submitted', 'submitted']),
  resultDisposition: z.enum(['pending', 'complete', 'incomplete', 'unavailable']),
  action: z.enum(['none', 'open_setup', 'fork_continue', 'continue_fresh']),
  actionReason: z.string().max(512).optional(),
})
export type SessionIssue = z.infer<typeof sessionIssueSchema>

export const leadDeliveryStateSchema = z.enum([
  'immediate',
  'coordinate_read_only',
  'queue',
  'checking',
  'blocked',
])
export type LeadDeliveryState = z.infer<typeof leadDeliveryStateSchema>

export const sessionIssuesSchema = z.strictObject({
  sessionId: z.string().uuid(),
  inputGate: z.enum(['open', 'send_blocked', 'read_only']),
  leadDelivery: leadDeliveryStateSchema.optional(),
  agents: z.array(sessionIssueSchema).max(MAX_NATIVE_CONTEXT_PATCH_ITEMS),
  stoppingAgentId: runtimeAgentIdSchema.optional(),
})
export type SessionIssues = z.infer<typeof sessionIssuesSchema>
