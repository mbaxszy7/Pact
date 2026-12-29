import { z } from 'zod'

import { conversationStreamTraceSchema } from './conversation-stream-diagnostics.js'
import { DECISION_WORKING_BYTES, MAX_AGENT_OPERATIONS } from './execution-limits.js'
import { ipcTrafficSchema } from './ipc-traffic.js'
import { errorMessageKeySchema, errorMessageParamsSchema } from './locale.js'

export { IPC_CHANNELS } from './channels.js'

export {
  DECISION_WORKING_BYTES,
  MAX_AGENT_OPERATIONS,
  MAX_BACKGROUND_READ_ONLY_OPERATIONS,
  RESERVED_INTERACTIVE_OPERATIONS,
} from './execution-limits.js'
export * from './ipc-traffic.js'

export const CONVERSATION_INTEREST_ITEMS = 8

export const remoteFailureSchema = z.enum([
  'connection_unavailable',
  'connection_lost',
  'incompatible',
  'invalid_response',
])
export type RemoteFailure = z.infer<typeof remoteFailureSchema>

export const appErrorSchema = z.object({
  code: z.enum([
    'NOT_FOUND',
    'RATE_LIMITED',
    'VALIDATION',
    'PERMISSION_DENIED',
    'RUNTIME_UNAVAILABLE',
    'DATABASE_IN_USE',
    'DATABASE_INCOMPATIBLE',
    'DATABASE_BACKUP_FAILED',
    'DATABASE_MIGRATION_FAILED',
    'DATABASE_STORAGE_FAILED',
    'TIMEOUT',
    'CONFLICT',
    'AGENT_CAPACITY',
    'CONTEXT_TOO_LARGE',
    'CONTEXT_UNAVAILABLE',
    'NATIVE_CONTEXT_RECOVERY_REQUIRED',
    'NATIVE_CONTEXT_CHECK_FAILED',
    'VALIDATION_ERROR',
    'COMMENT_LIMIT',
    'WORKSPACE_BUSY',
    'WORKSPACE_CONFLICT',
    'WORKSPACE_UNDO_UNAVAILABLE',
    'WORKSPACE_RECOVERY_REQUIRED',
    'UNCERTAIN',
    'INTERNAL',
  ]),
  message: z.string(),
  remoteFailure: remoteFailureSchema.optional(),
  messageKey: errorMessageKeySchema.optional(),
  messageParams: errorMessageParamsSchema.optional(),
})

export type AppError = z.infer<typeof appErrorSchema>

export type RpcResult<T> = { ok: true; value: T } | { ok: false; error: AppError }

const rpcFailureSchema = z.object({ ok: z.literal(false), error: appErrorSchema })

function buildRpcResultSchema<T extends z.ZodType>(valueSchema: T) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value: valueSchema }),
    rpcFailureSchema,
  ])
}

const rpcResults = new WeakMap<z.ZodType, ReturnType<typeof buildRpcResultSchema>>()

export function rpcResultSchema<T extends z.ZodType>(
  valueSchema: T,
): ReturnType<typeof buildRpcResultSchema<T>>
export function rpcResultSchema(valueSchema: z.ZodType) {
  let result = rpcResults.get(valueSchema)
  if (!result) {
    result = buildRpcResultSchema(valueSchema)
    rpcResults.set(valueSchema, result)
  }
  return result
}

export const appInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
  platform: z.enum(['darwin', 'win32']),
  arch: z.string(),
  packaged: z.boolean(),
})

export type AppInfo = z.infer<typeof appInfoSchema>

export const nativeMemoryDiagnosticsSchema = z
  .strictObject({
    unit: z.literal('native-working-reservations-v1'),
    observationsComplete: z.boolean(),
    chargedBytes: z
      .number()
      .int()
      .nonnegative()
      .max(512 * 1024 * 1024)
      .nullable(),
    reservationItems: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    highWaterBytes: z
      .number()
      .int()
      .nonnegative()
      .max(512 * 1024 * 1024)
      .nullable(),
    highWaterItems: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    acquiredBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    releasedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    acquiredItems: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    releasedItems: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .refine((value) => {
    const complete = Object.values(value).every((count) => count !== null)
    if (value.observationsComplete !== complete) return false
    const {
      acquiredBytes,
      releasedBytes,
      chargedBytes,
      acquiredItems,
      releasedItems,
      reservationItems,
      highWaterBytes,
      highWaterItems,
    } = value
    return (
      (acquiredBytes === null ||
        releasedBytes === null ||
        chargedBytes === null ||
        acquiredBytes - releasedBytes === chargedBytes) &&
      (acquiredItems === null ||
        releasedItems === null ||
        reservationItems === null ||
        acquiredItems - releasedItems === reservationItems) &&
      (highWaterBytes === null || chargedBytes === null || highWaterBytes >= chargedBytes) &&
      (highWaterItems === null ||
        reservationItems === null ||
        highWaterItems >= reservationItems) &&
      (highWaterBytes === null || acquiredBytes === null || highWaterBytes <= acquiredBytes) &&
      (highWaterItems === null || acquiredItems === null || highWaterItems <= acquiredItems)
    )
  })
export type NativeMemoryDiagnostics = z.infer<typeof nativeMemoryDiagnosticsSchema>

export const nativeMemoryCapacitiesSchema = z
  .strictObject({
    businessLimitBytes: z.literal(512 * 1024 * 1024),
    decisionLimitBytes: z.literal(DECISION_WORKING_BYTES),
    combinedLimitBytes: z.literal(528 * 1024 * 1024),
    chargedBytes: z
      .number()
      .int()
      .nonnegative()
      .max(528 * 1024 * 1024),
    business: nativeMemoryDiagnosticsSchema,
    decision: nativeMemoryDiagnosticsSchema,
  })
  .refine(
    (value) =>
      value.business.chargedBytes !== null &&
      value.decision.chargedBytes !== null &&
      value.decision.chargedBytes <= value.decisionLimitBytes &&
      (value.decision.highWaterBytes === null ||
        value.decision.highWaterBytes <= value.decisionLimitBytes) &&
      value.chargedBytes === value.business.chargedBytes + value.decision.chargedBytes,
  )
export type NativeMemoryCapacities = z.infer<typeof nativeMemoryCapacitiesSchema>

export const runtimeHealthSchema = z.object({
  ipcTraffic: ipcTrafficSchema.optional(),
  performance: z
    .strictObject({
      eventLoopLagP95Ms: z.number().finite().nonnegative(),
      eventLoopSamples: z.number().int().nonnegative(),
      databaseBytes: z.number().int().nonnegative().optional(),
      walBytes: z.number().int().nonnegative().optional(),
      activeResources: z.record(z.string().max(64), z.number().int().nonnegative()),
      resourceHighWater: z.number().int().nonnegative(),
      resourceCapacityExceeded: z.boolean(),
      nativeMemory: nativeMemoryDiagnosticsSchema.optional(),
      nativeMemoryCapacities: nativeMemoryCapacitiesSchema.optional(),
      sqlite: z.strictObject({
        operations: z.number().int().nonnegative(),
        transactions: z.number().int().nonnegative(),
        rowsReturned: z.number().int().nonnegative(),
        totalMs: z.number().finite().nonnegative(),
        maxMs: z.number().finite().nonnegative(),
        planOverflow: z.boolean(),
        unsupportedOperations: z.boolean(),
        firstPlanFailure: z
          .strictObject({
            reason: z.enum([
              'statement-bytes',
              'plan-capacity',
              'plan-rows',
              'plan-detail',
              'plan-bytes',
              'explain-failed',
            ]),
            sqlSha256: z
              .string()
              .regex(/^[a-f\d]{64}$/u)
              .nullable(),
            sourceBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
            operationIndex: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            retainedPlans: z.number().int().nonnegative().max(64),
            retainedPlanBytes: z
              .number()
              .int()
              .nonnegative()
              .max(16 * 1024),
            planRows: z.number().int().nonnegative().max(0xffffffff).nullable(),
          })
          .refine((failure) =>
            failure.sourceBytes > 8192
              ? failure.reason === 'statement-bytes' && failure.sqlSha256 === null
              : failure.reason !== 'statement-bytes' && failure.sqlSha256 !== null,
          )
          .optional(),
        queryPlans: z
          .array(
            z.strictObject({
              sqlSha256: z.string().regex(/^[a-f\d]{64}$/u),
              details: z.array(z.string().max(512)).max(64),
            }),
          )
          .max(64),
      }),
    })
    .optional(),
  conversation: z
    .strictObject({
      interestedSessions: z.number().int().nonnegative().max(CONVERSATION_INTEREST_ITEMS),
      interestedSessionIds: z.array(z.string().uuid()).max(CONVERSATION_INTEREST_ITEMS).optional(),
      streamTraces: z
        .array(conversationStreamTraceSchema)
        .max(MAX_AGENT_OPERATIONS + 1)
        .optional(),
      suppressedProgress: z.number().int().nonnegative(),
      publishedProgress: z.number().int().nonnegative(),
      activeExecutions: z.number().int().nonnegative().max(MAX_AGENT_OPERATIONS),
      pendingStreamItems: z.number().int().nonnegative().optional(),
      preparingExecutions: z.number().int().nonnegative().optional(),
      nativeRebuilds: z.number().int().nonnegative().optional(),
      nativeForks: z.number().int().nonnegative().max(MAX_AGENT_OPERATIONS).optional(),
      forkPreparations: z.number().int().nonnegative().max(MAX_AGENT_OPERATIONS).optional(),
      adapterSlots: z.number().int().nonnegative().max(MAX_AGENT_OPERATIONS).optional(),
      completeReads: z.number().int().nonnegative(),
    })
    .refine(
      (value) =>
        !value.interestedSessionIds ||
        (new Set(value.interestedSessionIds).size === value.interestedSessionIds.length &&
          value.interestedSessionIds.length === value.interestedSessions),
      'Interest diagnostics must describe the actual unique membership.',
    )
    .refine(
      (value) =>
        !value.streamTraces ||
        new Set(value.streamTraces.map((trace) => trace.runId)).size === value.streamTraces.length,
      'Stream diagnostics must have unique Run identities.',
    )
    .optional(),
  status: z.literal('ready'),
  database: z.literal('ready'),
  pid: z.number().int().positive(),
  checkedAt: z.string().datetime(),
})

export type RuntimeHealth = z.infer<typeof runtimeHealthSchema>
