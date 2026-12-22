import { z } from 'zod'

import { runFailureKindSchema } from './conversation-contracts.js'
import {
  delegationSettlementMetadataSchema,
  type DelegationSettlementMetadata,
} from './diagnostics.js'
import { loopBreakerReasonSchema, loopBreakerStatusSchema } from './observability.js'
import {
  contextModeSchema,
  delegationResumeFailureCodeSchema,
  normalizeDelegationOutcomeKind,
  roleDelegationApprovalBaseKindSchema,
  roleDelegationDeclineCodeSchema,
} from './roles.js'

export const LOCAL_TELEMETRY_CONFIG_FILENAME = 'local-telemetry.json' as const
export const LOCAL_TELEMETRY_DEFAULT_SHORTCUT = 'CommandOrControl+Shift+D' as const
export const LOCAL_TELEMETRY_DEFAULT_CODEX_EFFORT = 'xhigh' as const
export const LOCAL_TELEMETRY_DEFAULT_CODEX_MODEL = 'gpt-6.2-sol' as const
export const LOCAL_TELEMETRY_DEFAULT_MODEL = 'gemini-4-neon-high' as const
export const LOCAL_TELEMETRY_DEFAULT_MAX_REPORTS = 100
export const LOCAL_TELEMETRY_DEFAULT_MAX_TOTAL_MB = 200
/** Inactivity stall timeout (seconds without CLI output/progress); active turns keep running. */
export const LOCAL_TELEMETRY_DEFAULT_TIMEOUT_SEC = 600
export const LOCAL_TELEMETRY_MAX_QUEUED_ANALYSES = 8
export const LOCAL_TELEMETRY_MAX_ANALYSIS_ITEMS = 32
export const LOCAL_TELEMETRY_MAX_REPORT_BYTES = 512 * 1024
export const LOCAL_TELEMETRY_CONFIG_MAX_BYTES = 16_384
export const LOCAL_TELEMETRY_MAX_EXTRA_IMAGES = 5
export const LOCAL_TELEMETRY_MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const LOCAL_TELEMETRY_MAX_WINDOW_CAPTURE_BYTES = 12 * 1024 * 1024
export const LOCAL_TELEMETRY_MAX_IMAGE_BASE64_CHARS =
  Math.ceil((LOCAL_TELEMETRY_MAX_IMAGE_BYTES * 4) / 3) + 8
export const LOCAL_TELEMETRY_MAX_NOTE_CHARS = 4_000
export const LOCAL_TELEMETRY_MAX_RECENT_RUNS = 20
export const LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS = 32
export const LOCAL_TELEMETRY_MAX_NATIVE_BINDINGS = 16
export const LOCAL_TELEMETRY_MAX_RECENT_FAILED_ACTIVITIES = 24
export const LOCAL_TELEMETRY_SESSION_STATE_TIMEOUT_MS = 3_000

const SAFE_TELEMETRY_TOOL_NAME_RE = /^[A-Za-z0-9._:/-]{1,128}$/u

export function sanitizeTelemetryToolName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return SAFE_TELEMETRY_TOOL_NAME_RE.test(trimmed) ? trimmed : 'redacted_tool'
}

export const localTelemetryCategorySchema = z.enum([
  'multi_agent',
  'stability',
  'ui_ux',
  'performance',
])
export type LocalTelemetryCategory = z.infer<typeof localTelemetryCategorySchema>

export const localTelemetryAnalysisEffortSchema = z.enum([
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])
const codexEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
export type LocalTelemetryAnalysisEffort =
  | z.infer<typeof localTelemetryAnalysisEffortSchema>
  | z.infer<typeof codexEffortSchema>

const analysisAgentSchema = z.enum(['agy', 'codex'])
export type LocalTelemetryAnalysisAgent = z.infer<typeof analysisAgentSchema>
const analysisModelSchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/u)
const agyOptions = z.strictObject({
  model: analysisModelSchema.optional(),
  effort: localTelemetryAnalysisEffortSchema.nullable().optional(),
})
const codexOptions = z.strictObject({
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u)
    .optional(),
  effort: codexEffortSchema.nullable().optional(),
})

export const localTelemetryAnalysisConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  repoDir: z.string().min(1).max(4096).optional(),
  agent: analysisAgentSchema.default('agy'),
  // Legacy flat options belong only to Antigravity, even after switching agents.
  ...agyOptions.shape,
  agy: agyOptions.optional(),
  codex: codexOptions.optional(),
  timeoutSec: z.number().int().min(30).max(3600).default(LOCAL_TELEMETRY_DEFAULT_TIMEOUT_SEC),
})
export type LocalTelemetryAnalysisConfig = z.infer<typeof localTelemetryAnalysisConfigSchema>

export const localTelemetryConfigSchema = z.strictObject({
  enabled: z.boolean(),
  outputDir: z.string().min(1).max(4096).optional(),
  shortcut: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9+]+$/u)
    .default(LOCAL_TELEMETRY_DEFAULT_SHORTCUT),
  maxReports: z.number().int().min(1).max(1000).default(LOCAL_TELEMETRY_DEFAULT_MAX_REPORTS),
  maxTotalMb: z.number().int().min(10).max(2048).default(LOCAL_TELEMETRY_DEFAULT_MAX_TOTAL_MB),
  analysis: localTelemetryAnalysisConfigSchema.optional(),
})
export type LocalTelemetryConfig = z.infer<typeof localTelemetryConfigSchema>

export const localTelemetryStatusSchema = z.strictObject({
  enabled: z.boolean(),
  analysisEnabled: z.boolean(),
  shortcut: z.string().min(1).max(64).optional(),
  analysisAgent: analysisAgentSchema.optional(),
  analysisModel: z.string().min(1).max(128).optional(),
  analysisRepoDir: z.string().min(1).max(4096).optional(),
})
export type LocalTelemetryStatus = z.infer<typeof localTelemetryStatusSchema>

export const localTelemetryCapturePromptSchema = z.strictObject({
  captureId: z.string().uuid(),
  capturedAt: z.iso.datetime(),
  previewDataUrl: z
    .string()
    .max(Math.ceil((LOCAL_TELEMETRY_MAX_WINDOW_CAPTURE_BYTES * 4) / 3) + 128)
    .nullable(),
  windowWidth: z.number().int().min(0).max(16384),
  windowHeight: z.number().int().min(0).max(16384),
  analysisEnabled: z.boolean(),
  analysisAgent: analysisAgentSchema.optional(),
  analysisModel: z.string().min(1).max(128).optional(),
})
export type LocalTelemetryCapturePrompt = z.infer<typeof localTelemetryCapturePromptSchema>

export const localTelemetryExtraImageInputSchema = z.strictObject({
  name: z.string().min(1).max(128),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  dataBase64: z.string().min(1).max(LOCAL_TELEMETRY_MAX_IMAGE_BASE64_CHARS),
})
export type LocalTelemetryExtraImageInput = z.infer<typeof localTelemetryExtraImageInputSchema>

export const LOCAL_TELEMETRY_CANONICAL_REASON_CODES = [
  ...runFailureKindSchema.options,
  ...delegationResumeFailureCodeSchema.options,
  'native_work_drained',
  'background_handed_off',
  'workflow_input_withheld',
  'native_turn_not_started',
  'native_observation_released',
  'pact_restarted',
  'background_check_unconfirmed',
  'stopped_before_native_dispatch',
  'observer_ended_without_settlement',
  'native_capacity_not_started',
  'rejected_before_native_dispatch',
  'failed_before_native_dispatch',
  'lost_transport',
  ...roleDelegationDeclineCodeSchema.options,
  'paused_background_unconfirmed',
  'paused_background_stopped',
  'paused_execution_incomplete',
  'cross_session_permission',
  'active_workflow_blocked',
  'queued_command_mismatch',
  'anchor_check_required',
  'task_checkpoint_changed',
  'target_role_changed',
  'plan_reviewer_changed',
  'retired_build_task',
  'ask_only_stage_mismatch',
  'dynamic_error_redacted',
] as const

export const localTelemetryReasonCodeSchema = z.enum(LOCAL_TELEMETRY_CANONICAL_REASON_CODES)
export type LocalTelemetryReasonCode = z.infer<typeof localTelemetryReasonCodeSchema>

export const localTelemetryAnalysisErrorCodeSchema = z.enum([
  'repo_unavailable',
  'cli_disabled',
  'cli_not_ready',
  'cli_unavailable',
  'storage_budget_exceeded',
  'output_too_large',
  'invalid_output',
  'spawn_failed',
  'cli_execution_failed',
  'queue_full',
  'write_failed',
  'cancelled',
  'timeout',
])
export type LocalTelemetryAnalysisErrorCode = z.infer<typeof localTelemetryAnalysisErrorCodeSchema>

export const localTelemetryRemoteViewInputSchema = z.strictObject({
  hostKey: z.string().min(1).max(160),
  hostLabel: z.string().min(1).max(160).optional(),
  remoteSessionId: z.string().uuid().nullable(),
})
export type LocalTelemetryRemoteViewInput = z.infer<typeof localTelemetryRemoteViewInputSchema>

export const localTelemetrySaveInputSchema = z.strictObject({
  captureId: z.string().uuid(),
  sessionId: z.string().uuid().nullable().optional(),
  includeWindowScreenshot: z.boolean().default(true),
  category: localTelemetryCategorySchema.nullable().optional(),
  note: z.string().max(LOCAL_TELEMETRY_MAX_NOTE_CHARS),
  extraImages: z
    .array(localTelemetryExtraImageInputSchema)
    .max(LOCAL_TELEMETRY_MAX_EXTRA_IMAGES)
    .default([]),
  runAnalysis: z.boolean().default(false),
  remoteView: localTelemetryRemoteViewInputSchema.optional(),
})
export type LocalTelemetrySaveInput = z.infer<typeof localTelemetrySaveInputSchema>

export const localTelemetryCancelInputSchema = z.strictObject({
  captureId: z.string().uuid(),
})
export type LocalTelemetryCancelInput = z.infer<typeof localTelemetryCancelInputSchema>

export const localTelemetryCancelResultSchema = z.strictObject({
  cancelled: z.literal(true),
})

export const localTelemetryRevealResultSchema = z.strictObject({
  revealed: z.literal(true),
})

const boundedCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)

export const localTelemetryPrepareCaptureInputSchema = z.strictObject({
  captureId: z.string().uuid(),
  sessionId: z.string().uuid().nullable(),
})
export type LocalTelemetryPrepareCaptureInput = z.infer<
  typeof localTelemetryPrepareCaptureInputSchema
>

export const localTelemetryPrepareCaptureResultSchema = z.strictObject({
  prepared: z.boolean(),
})

export const localTelemetryTriggerResultSchema = z.strictObject({
  triggered: z.boolean(),
})

export const localTelemetryOpenFolderResultSchema = z.strictObject({
  opened: z.boolean(),
})

export const localTelemetrySaveResultSchema = z.strictObject({
  snapshotId: z.string().min(1).max(128),
  snapshotDir: z.string().min(1).max(4096),
  screenshotCount: z
    .number()
    .int()
    .min(0)
    .max(LOCAL_TELEMETRY_MAX_EXTRA_IMAGES + 1),
  sessionStateIncluded: z.boolean(),
  analysisStarted: z.boolean(),
  analysisQueued: z.boolean().optional(),
  analysisSkippedReason: z.enum(['disabled', 'busy', 'queue_full', 'invalid_repo']).optional(),
})
export type LocalTelemetrySaveResult = z.infer<typeof localTelemetrySaveResultSchema>

export const localTelemetryRevealInputSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  mode: z.enum(['folder', 'file']),
})
export type LocalTelemetryRevealInput = z.infer<typeof localTelemetryRevealInputSchema>

export const localTelemetryAnalysisEventSchema = z.strictObject({
  snapshotId: z.string().min(1).max(128),
  snapshotDir: z.string().min(1).max(4096),
  status: z.enum(['queued', 'started', 'completed', 'failed', 'timeout']),
  model: z.string().min(1).max(128).optional(),
  capturedAt: z.string().max(64).optional(),
  startedAt: z.iso.datetime().optional(),
  category: localTelemetryCategorySchema.nullable().optional(),
  analysisFile: z.string().min(1).max(4096).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  durationMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  errorCode: localTelemetryAnalysisErrorCodeSchema.optional(),
  errorMessage: z.string().max(512).optional(),
})
export type LocalTelemetryAnalysisEvent = z.infer<typeof localTelemetryAnalysisEventSchema>

export const localTelemetryAnalysisEntrySchema = z.strictObject({
  snapshotId: z.string().min(1).max(128),
  snapshotDir: z.string().min(1).max(4096),
  capturedAt: z.string().max(64),
  status: z.enum(['saved', 'queued', 'running', 'completed', 'failed', 'timeout']),
  category: localTelemetryCategorySchema.nullable().optional(),
  model: z.string().min(1).max(128).optional(),
  startedAt: z.iso.datetime().optional(),
  durationMs: boundedCount.optional(),
  analysisFile: z.string().min(1).max(4096).optional(),
  conversationId: z.string().min(1).max(128).optional(),
  errorCode: localTelemetryAnalysisErrorCodeSchema.optional(),
  errorMessage: z.string().max(512).optional(),
})
export type LocalTelemetryAnalysisEntry = z.infer<typeof localTelemetryAnalysisEntrySchema>

export const localTelemetryStateSnapshotSchema = z.strictObject({
  enabled: z.boolean(),
  analysisEnabled: z.boolean(),
  shortcut: z.string().min(1).max(64).optional(),
  outputDir: z.string().min(1).max(4096).optional(),
  analysisAgent: analysisAgentSchema.optional(),
  analysisModel: z.string().min(1).max(128).optional(),
  analysisRepoDir: z.string().min(1).max(4096).optional(),
  activeCount: boundedCount,
  queuedCount: boundedCount,
  entries: z.array(localTelemetryAnalysisEntrySchema).max(LOCAL_TELEMETRY_MAX_ANALYSIS_ITEMS),
})
export type LocalTelemetryStateSnapshot = z.infer<typeof localTelemetryStateSnapshotSchema>

export const localTelemetrySessionStateInputSchema = z.strictObject({
  sessionId: z.string().uuid().nullable(),
})
export type LocalTelemetrySessionStateInput = z.infer<typeof localTelemetrySessionStateInputSchema>

export const localTelemetryRunMetadataSchema = z.strictObject({
  id: z.string().uuid(),
  agentId: z.enum(['claude', 'codex', 'agy']),
  roleId: z.string().max(128),
  roleSlug: z.string().max(128).nullable(),
  roleCapability: z.enum(['read_only', 'write']).nullable(),
  rolePersistence: z.enum(['persistent', 'ephemeral_cold']),
  turnWriteAccess: z.enum(['read_only', 'write']),
  contextMode: contextModeSchema,
  delegationId: z.string().uuid().nullable(),
  fanoutBatchId: z.string().uuid().nullable(),
  status: z.enum(['starting', 'running', 'recovering', 'completed', 'failed', 'interrupted']),
  attemptCount: boundedCount,
  model: z.string().max(160).nullable(),
  effort: z.string().max(64).nullable(),
  permissionMode: z.enum(['native', 'ask', 'auto', 'full']),
  dispatchPhase: z.enum(['not_sent', 'possibly_sent', 'accepted', 'ended', 'rejected']),
  nativeOutcome: z.enum(['completed', 'failed', 'interrupted']).nullable(),
  nativeEffectsState: z.enum(['not_dispatched', 'pending', 'settled', 'unknown']),
  nativeEffectsReason: localTelemetryReasonCodeSchema.nullable(),
  bindingGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  controlDisposition: z.enum(['retained', 'abandoned']),
  failureKind: localTelemetryReasonCodeSchema.nullable(),
  durationMs: boundedCount.nullable(),
  inputTokens: boundedCount.nullable(),
  outputTokens: boundedCount.nullable(),
  cacheReadTokens: boundedCount.nullable(),
  contextUsedTokens: boundedCount.nullable(),
  contextWindowTokens: boundedCount.nullable(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
})
export type LocalTelemetryRunMetadata = z.infer<typeof localTelemetryRunMetadataSchema>

/** Only the reason's presence crosses the telemetry boundary. */
export function delegationSettlementMetadata(
  status: string,
  kind: string | null | undefined,
  code: string | null | undefined,
  hasReason: boolean,
): DelegationSettlementMetadata {
  const outcome = status === 'completed' ? normalizeDelegationOutcomeKind(kind) : undefined
  return {
    ...(outcome ? { delegationOutcomeKind: outcome } : {}),
    ...(outcome === 'blocked' && code === 'brief_conflict' ? { outcomeCode: code } : {}),
    hasOutcomeReason: (outcome === 'partial' || outcome === 'blocked') && hasReason,
  }
}

export const localTelemetryDelegationMetadataSchema = z.strictObject({
  id: z.string().uuid(),
  parentRunId: z.string().uuid(),
  fanoutBatchId: z.string().uuid().nullable(),
  targetRoleSlug: z.string().max(128),
  targetAgentId: z.enum(['claude', 'codex', 'agy']),
  capability: z.enum(['read_only', 'write']),
  turnWriteAccess: z.enum(['read_only', 'write']),
  rolePersistence: z.enum(['persistent', 'ephemeral_cold']),
  contextMode: contextModeSchema,
  status: z.enum([
    'queued_on_turn',
    'awaiting_approval',
    'approved',
    'running',
    'completed',
    'declined',
    'failed',
    'cancelled',
  ]),
  outcomeKind: z.enum(['done', 'partial', 'blocked']).nullable(),
  ...delegationSettlementMetadataSchema.shape,
  approvalBaseKind: roleDelegationApprovalBaseKindSchema.nullable(),
  unconfirmedPriorWrite: z.boolean(),
  noGitUndo: z.boolean(),
  specialistRunId: z.string().uuid().nullable(),
  resumeLeadRunId: z.string().uuid().nullable(),
  declineReason: localTelemetryReasonCodeSchema.nullable(),
  resumeFailureReason: localTelemetryReasonCodeSchema.nullable(),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
})
export type LocalTelemetryDelegationMetadata = z.infer<
  typeof localTelemetryDelegationMetadataSchema
>

export const localTelemetrySessionSummarySchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  parentSessionId: z.string().uuid().nullable(),
  status: z.enum([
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
  ]),
  worktreeId: z.string().uuid().nullable(),
  needsAttention: z.boolean(),
  queueEnabled: z.boolean(),
  queuePauseReason: localTelemetryReasonCodeSchema.nullable(),
  updatedAt: z.string().max(64),
})
export type LocalTelemetrySessionSummary = z.infer<typeof localTelemetrySessionSummarySchema>

export const localTelemetryNativeBindingMetadataSchema = z.strictObject({
  roleId: z.string().max(128),
  agentId: z.enum(['claude', 'codex', 'agy']),
  hasNativeSession: z.boolean(),
  bindingGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  state: z.enum([
    'active',
    'interrupted',
    'missing',
    'rebuilding',
    'unavailable',
    'uncertain',
    'superseded',
  ]),
  continuationState: z.enum([
    'ready',
    'responding',
    'waiting_user',
    'checking',
    'recovery_required',
    'rebuilding',
  ]),
  recoveryAction: z.enum(['retry', 'rebuild', 'none']).nullable(),
  recoveryFailureKind: localTelemetryReasonCodeSchema.nullable(),
  lastRunId: z.string().max(128).nullable(),
  rebuildMessageCount: boundedCount.nullable(),
  updatedAt: z.string().max(64),
})
export type LocalTelemetryNativeBindingMetadata = z.infer<
  typeof localTelemetryNativeBindingMetadataSchema
>

export const localTelemetryFailedActivityMetadataSchema = z.strictObject({
  id: z.string().max(128),
  runId: z.string().uuid(),
  agentId: z.enum(['claude', 'codex', 'agy']),
  kind: z.enum(['reasoning', 'tool']),
  toolName: z.string().max(128).nullable(),
  status: z.enum(['failed', 'interrupted']),
  segmentOrdinal: boundedCount,
  sequence: boundedCount,
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
})
export type LocalTelemetryFailedActivityMetadata = z.infer<
  typeof localTelemetryFailedActivityMetadataSchema
>

export const localTelemetryLoopBreakerAlertSchema = z.strictObject({
  status: z.enum(['warning', 'paused_for_user']),
  reason: loopBreakerReasonSchema.nullable(),
  toolName: z.string().max(128).nullable(),
  roleSlug: z.string().max(128).nullable(),
  repeatCount: boundedCount.nullable(),
  updatedAt: z.string().max(64),
  clearedAt: z.string().max(64).nullable(),
})
export type LocalTelemetryLoopBreakerAlert = z.infer<typeof localTelemetryLoopBreakerAlertSchema>

export const localTelemetryLoopBreakerSnapshotSchema = z.strictObject({
  status: loopBreakerStatusSchema,
  autoPauseEnabled: z.boolean(),
  reason: loopBreakerReasonSchema.nullable(),
  toolName: z.string().max(128).nullable(),
  roleSlug: z.string().max(128).nullable(),
  repeatCount: boundedCount.nullable(),
  updatedAt: z.string().max(64).nullable(),
  lastAlert: localTelemetryLoopBreakerAlertSchema.nullable(),
})
export type LocalTelemetryLoopBreakerSnapshot = z.infer<
  typeof localTelemetryLoopBreakerSnapshotSchema
>

export const localTelemetrySessionStateSchema = z.strictObject({
  capturedAt: z.iso.datetime(),
  sessionId: z.string().uuid().nullable(),
  activeRunsCount: boundedCount,
  session: localTelemetrySessionSummarySchema.nullable(),
  recentRuns: z.array(localTelemetryRunMetadataSchema).max(LOCAL_TELEMETRY_MAX_RECENT_RUNS),
  unsettledRuns: z.array(localTelemetryRunMetadataSchema).max(LOCAL_TELEMETRY_MAX_RECENT_RUNS),
  nativeBindings: z
    .array(localTelemetryNativeBindingMetadataSchema)
    .max(LOCAL_TELEMETRY_MAX_NATIVE_BINDINGS),
  recentDelegations: z
    .array(localTelemetryDelegationMetadataSchema)
    .max(LOCAL_TELEMETRY_MAX_RECENT_DELEGATIONS),
  recentFailedActivities: z
    .array(localTelemetryFailedActivityMetadataSchema)
    .max(LOCAL_TELEMETRY_MAX_RECENT_FAILED_ACTIVITIES)
    .default([]),
  loopBreaker: localTelemetryLoopBreakerSnapshotSchema.nullable().default(null),
})
export type LocalTelemetrySessionState = z.infer<typeof localTelemetrySessionStateSchema>
