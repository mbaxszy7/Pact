import { z } from 'zod'

import { runProgressStepsSchema } from './agent-events.js'
import { agyRebuildInitializationWitnessSchema } from './agy-storage.js'
import {
  anchoredCommentSchema,
  anchoredCommentSummarySchema,
  MAX_COMMENTS_PER_MESSAGE,
} from './anchored-comments.js'
import {
  COLLABORATION_BYTES,
  collaborationViewSchema,
  collaborationDocumentSchema,
  collaborationMarkdownNodeSchema,
  collaborationMarkdownTreeWithinBudget,
  collaborationStageSchema,
  collaborationNotificationSchema,
  collaborationReviewVerdictSchema,
  collaborationRetainedPlanSchema,
  collaborationInputOutcomeSchema,
  collaborationReviewObservationSchema,
  collaborationInputObservationSchema,
  collaborationReplyIntentBasisSchema,
  collaborationAskRefSchema,
  collaborationReplacementSchema,
  MAX_REVIEW_FINDINGS,
  MAX_REVIEW_FINDINGS_SCAN,
  historicalPactSkillSchema,
  reviewFindingsCurrencySchema,
  reviewFindingsRepairDispatchSchema,
  reviewFindingsWorkspaceStateSchema,
  settledReviewFindingSchema,
} from './collaboration.js'
import {
  PROJECT_IMAGE_PREVIEW_BYTES,
  PROJECT_IMAGE_STREAM_BYTES,
} from './directory-file-operations.js'
import { agentSpeedSchema, sessionPermissionModeSchema } from './execution-settings.js'
import { conversationImageSchema, conversationImagesSchema } from './images.js'
import { appErrorSchema, CONVERSATION_INTEREST_ITEMS } from './ipc-and-health.js'
import { projectImageMimeTypeSchema } from './local-image-path.js'
import {
  errorMessageKeySchema,
  errorMessageParamsSchema,
  titlePlaceholderKindSchema,
} from './locale.js'
import { nativePermissionRequestSchema, NATIVE_PERMISSION_REQUESTS } from './native-permissions.js'
import { loopBreakerStateSchema, runUsageMetricsSchema } from './observability.js'
import { userInformationDeclarationSchema } from './prepared-input.js'
import {
  contextModeSchema,
  fanoutBatchProjectionSchema,
  MAX_DELEGATION_BRIEF_BYTES,
  MAX_DELEGATION_PATCH_ITEMS,
  MAX_NATIVE_CONTEXT_PATCH_ITEMS,
  MAX_PAGE_FANOUT_BATCHES,
  MAX_PARALLEL_READ_ONLY_FANOUT,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  MAX_ROLES_PER_SCOPE,
  ROLE_SLUG_PATTERN,
  roleCapabilitySchema,
  roleDelegationSummarySchema,
  delegationClarificationSchema,
  roleIdSchema,
  rolePersistenceSchema,
  turnWriteAccessSchema,
  writeApprovalGrantSchema,
} from './roles.js'
import {
  runtimeAgentIdSchema,
  defaultSessionSettingsSchema,
  sessionSettingsSchema,
  sessionSettingsSavePayloadSchema,
  agentModelCatalogSchema,
  requestedAgentsInputSchema,
  sessionStatusSchema,
  sessionActivitySchema,
  sessionTitleSourceSchema,
  collaborationSessionSchema,
  sessionCatalogChangeSchema,
  sessionGroupSchema,
  sessionPageScopeSchema,
  targetHostKeySchema,
} from './runtime-and-sessions.js'
import {
  SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS,
  SESSION_CONTROL_PATCH_ACTIONS_MAX_ITEMS,
  leadHandoffProposalSchema,
  leadHandoffStateSchema,
  originCrossSessionSchema,
  sessionControlActionSummarySchema,
} from './session-control.js'
import {
  SESSION_WORKTREE_ENV_MAX_FILES,
  sessionCreateWorktreeInputSchema,
  sessionWorktreeArchiveDispositionSchema,
  sessionWorktreeSummarySchema,
} from './session-worktrees.js'
import { CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER, originSideChatSchema } from './side-chats.js'
import { skillSelectionsSchema } from './skills.js'
import {
  MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE,
  terminalAttachmentDraftsSchema,
  terminalAttachmentSnapshotsSchema,
} from './terminal.js'
import {
  gitOidSchema,
  sessionCheckpointRestoreResultSchema,
  workspaceChangeSetSchema,
  workspaceRestoreMessageMetaSchema,
  WORKSPACE_PREVIEW_BYTES,
} from './workspace-changes.js'

export const moveSessionGroupInputSchema = z
  .strictObject({
    projectId: z.string().uuid(),
    groupId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    direction: z.enum(['up', 'down']).optional(),
    targetGroupId: z.string().uuid().optional(),
    placement: z.enum(['before', 'after']).optional(),
    targetHostKey: targetHostKeySchema,
  })
  .refine(
    (input) =>
      input.direction !== undefined ||
      (input.targetGroupId !== undefined && input.placement !== undefined),
    'A move needs a direction or a target group and placement.',
  )
export type MoveSessionGroupInput = z.infer<typeof moveSessionGroupInputSchema>

export const dissolveSessionGroupInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  groupId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  targetHostKey: targetHostKeySchema,
})
export type DissolveSessionGroupInput = z.infer<typeof dissolveSessionGroupInputSchema>

export const sessionGroupPlacementSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('first') }),
  z.strictObject({ kind: z.enum(['before', 'after']), sessionId: z.string().uuid() }),
])
export type SessionGroupPlacement = z.infer<typeof sessionGroupPlacementSchema>

export const setSessionGroupInputSchema = z
  .strictObject({
    projectId: z.string().uuid(),
    sessionId: z.string().uuid(),
    groupId: z.string().uuid().nullable(),
    placement: sessionGroupPlacementSchema.optional(),
    expectedRevision: z.number().int().nonnegative(),
    targetHostKey: targetHostKeySchema,
  })
  .refine(
    (value) =>
      !value.placement ||
      (value.groupId !== null &&
        (value.placement.kind === 'first' || value.placement.sessionId !== value.sessionId)),
  )
export type SetSessionGroupInput = z.infer<typeof setSessionGroupInputSchema>

export const sessionGroupMutationSchema = z.strictObject({
  kind: z.literal('group-change'),
  revision: z.number().int().nonnegative(),
  group: sessionGroupSchema.optional(),
  dissolvedGroupId: z.string().uuid().optional(),
  session: collaborationSessionSchema.optional(),
  sourceScope: sessionPageScopeSchema.optional(),
  targetScope: sessionPageScopeSchema.optional(),
})
export type SessionGroupMutation = z.infer<typeof sessionGroupMutationSchema>

export const sessionCreationPrepareInputSchema = z.strictObject({
  projectId: z.string().uuid(),
  requestedAgents: requestedAgentsInputSchema.optional(),
  targetHostKey: targetHostKeySchema,
})
export type SessionCreationPrepareInput = z.infer<typeof sessionCreationPrepareInputSchema>

export const sessionCreateInputSchema = z
  .strictObject({
    projectId: z.string().uuid(),
    sessionId: z.string().uuid(),
    groupId: z.string().uuid().optional(),
    expectedGroupRevision: z.number().int().nonnegative().optional(),
    settings: defaultSessionSettingsSchema,
    confirmedFullAccess: z.boolean().optional(),
    saveAsProjectDefaults: z.boolean().optional(),
    worktree: sessionCreateWorktreeInputSchema.optional(),
    targetHostKey: targetHostKeySchema,
  })
  .refine(
    (input) => Boolean(input.groupId) === (input.expectedGroupRevision !== undefined),
    'Group creation requires the current organization revision.',
  )
  .refine(
    (input) =>
      !input.saveAsProjectDefaults ||
      input.settings.permissionMode !== 'full' ||
      input.confirmedFullAccess === true,
    'Full access requires explicit confirmation.',
  )
export type SessionCreateInput = z.infer<typeof sessionCreateInputSchema>

export const sessionSettingsInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  requestedAgents: requestedAgentsInputSchema.optional(),
})
export type SessionSettingsInput = z.infer<typeof sessionSettingsInputSchema>

export const sessionArchiveInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  operationId: z.string().uuid().optional(),
  worktreeDisposition: sessionWorktreeArchiveDispositionSchema.optional(),
  targetHostKey: targetHostKeySchema,
})
export const sessionRestoreInputSchema = sessionArchiveInputSchema
  .omit({ operationId: true, worktreeDisposition: true })
  .extend({ searchCheckout: z.enum(['verify', 'rebuild']).optional() })
export type SessionRestoreInput = z.infer<typeof sessionRestoreInputSchema>

export type SessionArchiveInput = z.infer<typeof sessionArchiveInputSchema>

export const sessionWorktreeMutationResultSchema = z.strictObject({
  change: sessionCatalogChangeSchema,
  copiedEnvFiles: z.array(z.string().min(1).max(255)).max(SESSION_WORKTREE_ENV_MAX_FILES),
  skippedEnvSymlinks: z.array(z.string().min(1).max(255)).max(SESSION_WORKTREE_ENV_MAX_FILES),
})
export type SessionWorktreeMutationResult = z.infer<typeof sessionWorktreeMutationResultSchema>

export const sessionSidebarHiddenInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  hidden: z.boolean(),
  targetHostKey: targetHostKeySchema,
})
export type SessionSidebarHiddenInput = z.infer<typeof sessionSidebarHiddenInputSchema>

export const sessionPinInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  pinned: z.boolean(),
  targetHostKey: targetHostKeySchema,
})
export type SessionPinInput = z.infer<typeof sessionPinInputSchema>

export const sessionRenameInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  title: z.string().trim().min(1).max(120),
})
export type SessionRenameInput = z.infer<typeof sessionRenameInputSchema>

export const sessionMarkReadInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  throughSequence: z.number().int().nonnegative(),
})
export type SessionMarkReadInput = z.infer<typeof sessionMarkReadInputSchema>

export const sessionEditorModelCatalogsSchema = z.strictObject({
  claude: agentModelCatalogSchema,
  codex: agentModelCatalogSchema,
  agy: agentModelCatalogSchema.optional(),
})

export const sessionSettingsEditorStateSchema = z.strictObject({
  session: collaborationSessionSchema,
  modelCatalogs: sessionEditorModelCatalogsSchema,
  effectiveDefaultPermissionMode: sessionPermissionModeSchema.optional(),
})
export type SessionSettingsEditorState = z.infer<typeof sessionSettingsEditorStateSchema>

export const sessionSettingsSaveResultSchema = z.strictObject({
  catalogChange: sessionCatalogChangeSchema,
  modelCatalogs: sessionEditorModelCatalogsSchema,
})
export type SessionSettingsSaveResult = z.infer<typeof sessionSettingsSaveResultSchema>

export const sessionSettingsSaveInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  settings: sessionSettingsSavePayloadSchema,
  stopReadOnlyRoleIds: z.array(roleIdSchema).min(1).max(MAX_ROLES_PER_SCOPE).optional(),
  expectedRevision: z.number().int().positive().optional(),
})
export type SessionSettingsSaveInput = z.infer<typeof sessionSettingsSaveInputSchema>

export const sessionPermissionSaveInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    agentId: runtimeAgentIdSchema,
    mode: sessionPermissionModeSchema,
    expectedRevision: z.number().int().positive(),
    confirmedFullAccess: z.boolean().default(false),
  })
  .refine(
    (input) => input.mode !== 'full' || input.confirmedFullAccess,
    'Full access requires explicit confirmation.',
  )
export type SessionPermissionSaveInput = z.infer<typeof sessionPermissionSaveInputSchema>

export const sessionSpeedSaveInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  speed: agentSpeedSchema,
  expectedRevision: z.number().int().positive(),
})
export type SessionSpeedSaveInput = z.infer<typeof sessionSpeedSaveInputSchema>

export const sessionForkSideSchema = z.strictObject({
  agentId: runtimeAgentIdSchema,
  state: z.enum(['prepared', 'forking', 'unconfirmed', 'initializing', 'ready', 'error']),
  nativeSessionId: z.string().min(1).max(1024).optional(),
  reason: z.string().max(1024).optional(),
  canInitialize: z.boolean(),
  canContinue: z.boolean(),
})
export const sessionForkOperationSchema = z.strictObject({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  sourceSessionId: z.string().uuid(),
  sourceMessageId: z.string().uuid(),
  sourceSequence: z.number().int().nonnegative(),
  revision: z.number().int().positive(),
  ready: z.boolean(),
  sides: z.array(sessionForkSideSchema).min(1).max(2),
})
export type SessionForkOperation = z.infer<typeof sessionForkOperationSchema>

export const sessionForkPreparedSchema = z.strictObject({
  sourceSessionId: z.string().uuid(),
  messageId: z.string().uuid(),
  messageRevision: z.number().int().nonnegative(),
  settingsRevision: z.number().int().positive(),
  sourceRevision: z.string().min(1).max(128),
  sequence: z.number().int().nonnegative(),
  preview: z.string().max(256),
  settings: sessionSettingsSchema,
})
export type SessionForkPrepared = z.infer<typeof sessionForkPreparedSchema>

const sessionForkActionSchema = z.strictObject({
  sessionId: z.string().uuid(),
  operationId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
})
export const sessionForkInputSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('prepare'),
    sourceSessionId: z.string().uuid(),
    messageId: z.string().uuid(),
  }),
  sessionForkPreparedSchema.omit({ sequence: true, preview: true, settings: true }).extend({
    action: z.literal('create'),
    operationId: z.string().uuid(),
    confirmedFullAccessAgents: z.array(runtimeAgentIdSchema).max(2),
  }),
  z.strictObject({ action: z.literal('read'), sessionId: z.string().uuid() }),
  sessionForkActionSchema.extend({ action: z.literal('check') }),
  sessionForkActionSchema.extend({ action: z.literal('initialize') }),
  sessionForkActionSchema.extend({ action: z.literal('continue') }),
])
export type SessionForkInput = z.infer<typeof sessionForkInputSchema>
export const sessionForkResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('prepared'), prepared: sessionForkPreparedSchema }),
  z.strictObject({
    kind: z.literal('created'),
    change: sessionCatalogChangeSchema,
    operation: sessionForkOperationSchema,
  }),
  z.strictObject({ kind: z.literal('state'), operation: sessionForkOperationSchema.nullable() }),
])
export type SessionForkResult = z.infer<typeof sessionForkResultSchema>

export const sessionCheckpointRestoreAndForkInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  checkpointId: z.string().uuid(),
  expectedLiveTreeOid: gitOidSchema.optional(),
  operationId: z.string().uuid(),
  messageId: z.string().uuid(),
  messageRevision: z.number().int().nonnegative(),
  settingsRevision: z.number().int().positive(),
  sourceRevision: z.string().min(1).max(128),
  confirmedFullAccessAgents: z.array(runtimeAgentIdSchema).max(2),
})
export type SessionCheckpointRestoreAndForkInput = z.infer<
  typeof sessionCheckpointRestoreAndForkInputSchema
>

export const sessionCheckpointRestoreAndForkResultSchema = z.strictObject({
  restoreResult: sessionCheckpointRestoreResultSchema,
  fork: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('created'),
      change: sessionCatalogChangeSchema,
      operation: sessionForkOperationSchema,
    }),
    z.strictObject({
      status: z.literal('failed'),
      error: appErrorSchema,
    }),
  ]),
})
export type SessionCheckpointRestoreAndForkResult = z.infer<
  typeof sessionCheckpointRestoreAndForkResultSchema
>

export const conversationMessageRouteSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('primary'), agentId: runtimeAgentIdSchema }),
  z.strictObject({ type: z.literal('agent'), agentId: runtimeAgentIdSchema }),
  z.strictObject({
    type: z.literal('all'),
    firstAgentId: runtimeAgentIdSchema,
    secondAgentId: runtimeAgentIdSchema,
  }),
])
export type ConversationMessageRoute = z.infer<typeof conversationMessageRouteSchema>

export const conversationDisplayOrderSchema = z.strictObject({
  sequence: z.number().int().nonnegative(),
  rank: z.number().int().min(0).max(2),
  id: z.string().uuid(),
})
export type ConversationDisplayOrder = z.infer<typeof conversationDisplayOrderSchema>

export const workflowHandoffMessageMetaSchema = z.strictObject({
  fromAgentId: runtimeAgentIdSchema,
  fromLabel: z.string().trim().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS),
})
export type WorkflowHandoffMessageMeta = z.infer<typeof workflowHandoffMessageMetaSchema>

const conversationMessageBaseSchema = z.strictObject({
  historicalBackgroundReport: z.literal(true).optional(),
  segmentOrdinal: z.number().int().nonnegative().max(63).optional(),
  segmentFrozen: z.boolean().optional(),
  skills: skillSelectionsSchema.optional(),
  images: conversationImagesSchema.optional(),
  terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  runId: z.string().uuid().optional(),
  replyToMessageId: z.string().uuid().optional(),
  role: z.enum(['user', 'assistant', 'system']),
  agentId: runtimeAgentIdSchema.optional(),
  roleId: roleIdSchema.optional(),
  roleSlug: z.string().min(1).max(32).optional(),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS).optional(),
  roleCapability: roleCapabilitySchema.optional(),
  rolePersistence: rolePersistenceSchema.optional(),
  contextMode: contextModeSchema.optional(),
  delegationId: z.string().uuid().optional(),
  fanoutBatchId: z.string().uuid().optional(),
  route: conversationMessageRouteSchema.optional(),
  pendingAgentId: runtimeAgentIdSchema.optional(),
  sourceMessageId: z.string().uuid().optional(),
  originSideChat: originSideChatSchema.optional(),
  originCrossSession: originCrossSessionSchema.optional(),
  workspaceRestore: workspaceRestoreMessageMetaSchema.optional(),
  workflowHandoff: workflowHandoffMessageMetaSchema.optional(),
  systemKind: z.enum(['context_carryover']).optional(),
  content: z.string(),
  contentRevision: z.number().int().nonnegative(),
  state: z.enum(['complete', 'streaming', 'incomplete']),
  sequence: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
const hasValidWorkspaceRestoreRole = (message: {
  role: 'user' | 'assistant' | 'system'
  workspaceRestore?: unknown
}): boolean => !message.workspaceRestore || message.role === 'system'
const hasValidSystemKindRole = (message: {
  role: 'user' | 'assistant' | 'system'
  systemKind?: unknown
}): boolean => !message.systemKind || message.role === 'system'
const hasValidWorkflowHandoffRole = (message: {
  role: 'user' | 'assistant' | 'system'
  workflowHandoff?: unknown
}): boolean => !message.workflowHandoff || message.role === 'user'
const hasValidCrossSessionOrigin = (message: {
  role: 'user' | 'assistant' | 'system'
  originSideChat?: unknown
  originCrossSession?: unknown
}): boolean => !message.originCrossSession || (message.role === 'user' && !message.originSideChat)
const hasValidTerminalAttachmentsRole = (message: {
  role: 'user' | 'assistant' | 'system'
  terminalAttachments?: readonly unknown[] | undefined
}): boolean => !message.terminalAttachments?.length || message.role === 'user'
export const conversationMessageSchema = conversationMessageBaseSchema
  .refine(hasValidWorkspaceRestoreRole, 'Only system messages can carry workspaceRestore metadata.')
  .refine(hasValidSystemKindRole, 'Only system messages can carry systemKind metadata.')
  .refine(hasValidWorkflowHandoffRole, 'Only user messages can carry workflowHandoff metadata.')
  .refine(
    hasValidCrossSessionOrigin,
    'Only user messages without originSideChat can carry originCrossSession metadata.',
  )
  .refine(
    hasValidTerminalAttachmentsRole,
    'Only user messages can carry terminalAttachments metadata.',
  )
const conversationMessageMetadataSchema = conversationMessageBaseSchema
  .omit({ content: true })
  .refine(hasValidWorkspaceRestoreRole, 'Only system messages can carry workspaceRestore metadata.')
  .refine(hasValidSystemKindRole, 'Only system messages can carry systemKind metadata.')
  .refine(hasValidWorkflowHandoffRole, 'Only user messages can carry workflowHandoff metadata.')
  .refine(
    hasValidCrossSessionOrigin,
    'Only user messages without originSideChat can carry originCrossSession metadata.',
  )
  .refine(
    hasValidTerminalAttachmentsRole,
    'Only user messages can carry terminalAttachments metadata.',
  )
export type ConversationMessage = z.infer<typeof conversationMessageSchema>

/** An Assistant update with an origin Message and no canonical reply or Turn slot. */
export function isConversationBackgroundReport(message: {
  role: ConversationMessage['role']
  runId?: string | null | undefined
  sourceMessageId?: string | null | undefined
}): boolean {
  return message.role === 'assistant' && !message.runId && Boolean(message.sourceMessageId)
}

export function conversationMessageOrder(
  message: Pick<ConversationMessage, 'id' | 'sequence'>,
): ConversationDisplayOrder {
  return { sequence: message.sequence, rank: 1, id: message.id }
}
export function compareConversationDisplayOrder(
  left: ConversationDisplayOrder,
  right: ConversationDisplayOrder,
): number {
  return left.sequence - right.sequence || left.rank - right.rank || left.id.localeCompare(right.id)
}
export function compareConversationMessages(
  left: Pick<ConversationMessage, 'id' | 'sequence'>,
  right: Pick<ConversationMessage, 'id' | 'sequence'>,
): number {
  return compareConversationDisplayOrder(
    conversationMessageOrder(left),
    conversationMessageOrder(right),
  )
}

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

export const runFailureKindSchema = z.enum([
  'transient_transport',
  'agent_process_crash',
  'authentication_required',
  'quota_or_rate_limit',
  'runtime_incompatible',
  'native_session_occupied',
  'protocol_error',
  'response_too_large',
  'permission_blocked',
  'unknown_delivery',
  'context_resume_failed',
  'context_limit',
  'user_stopped',
])
export type RunFailureKind = z.infer<typeof runFailureKindSchema>

export const nativeContinuationStateSchema = z.enum([
  'ready',
  'responding',
  'waiting_user',
  'checking',
  'recovery_required',
  'rebuilding',
])
export type NativeContinuationState = z.infer<typeof nativeContinuationStateSchema>

export const nativeEvidenceIdentitySchema = z.strictObject({
  sessionId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  runId: z.string().uuid().optional(),
  requestId: z.string().uuid(),
  nativeSessionId: z.string().min(1).max(1024),
  nativeTurnId: z.string().min(1).max(1024).optional(),
  bindingGeneration: z.number().int().positive(),
  executorId: z.string().uuid().optional(),
})
export type NativeEvidenceIdentity = z.infer<typeof nativeEvidenceIdentitySchema>

export const codexInitializationWitnessSchema = z.strictObject({
  kind: z.literal('codex_rollout_v1'),
  nativeSessionId: nativeEvidenceIdentitySchema.shape.nativeSessionId,
  verifiedPrefixBytes: z
    .number()
    .int()
    .positive()
    .max(32 * 1024 * 1024),
  verifiedPrefixSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  recordCount: z.number().int().positive().max(10_000),
})
export type CodexInitializationWitness = z.infer<typeof codexInitializationWitnessSchema>

/** Small private initialization receipt; never a copy of native history. */
export const nativeInitializationWitnessSchema = z.discriminatedUnion('kind', [
  codexInitializationWitnessSchema,
  agyRebuildInitializationWitnessSchema,
])
export type NativeInitializationWitness = z.infer<typeof nativeInitializationWitnessSchema>

const nativeRecoveredOutputSchema = z
  .strictObject({
    outputId: z.string().min(1).max(1024),
    text: z.string(),
    completeness: z.enum(['complete', 'partial']),
    plan: z.strictObject({ nativeId: z.string().min(1).max(1024), text: z.string() }).optional(),
    planUnavailable: z.literal(true).optional(),
    retainedPlan: collaborationRetainedPlanSchema.optional(),
    reviewVerdict: collaborationReviewVerdictSchema.optional(),
    reviewResult: collaborationReviewObservationSchema.optional(),
    inputResult: collaborationInputObservationSchema.optional(),
    inputOutcome: collaborationInputOutcomeSchema.optional(),
  })
  .refine(
    (value) =>
      Number(Boolean(value.plan)) +
        Number(Boolean(value.retainedPlan)) +
        Number(Boolean(value.planUnavailable)) <=
      1,
    'Native plan observations conflict.',
  )
  .refine(
    (value) =>
      (!value.reviewResult ||
        !value.reviewVerdict ||
        value.reviewResult.verdict === value.reviewVerdict) &&
      (!value.inputResult ||
        !value.inputOutcome ||
        value.inputResult.outcome === value.inputOutcome),
    'Native workflow observations conflict.',
  )
export type NativeRecoveredOutput = z.infer<typeof nativeRecoveredOutputSchema>
export const nativeProbeResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('binding_ready'),
    identity: nativeEvidenceIdentitySchema,
    source: z.literal('completed_initialization_readback'),
    rebuildId: z.string().uuid(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    witness: nativeInitializationWitnessSchema.optional(),
  }),
  z.strictObject({
    kind: z.enum(['running', 'waiting_user']),
    identity: nativeEvidenceIdentitySchema,
    source: z.literal('live_runtime'),
  }),
  z.strictObject({
    kind: z.literal('ended'),
    identity: nativeEvidenceIdentitySchema,
    source: z.enum(['live_terminal', 'stored_terminal']),
    outcome: z.enum(['completed', 'failed', 'interrupted']).optional(),
    planUnavailable: z.literal(true).optional(),
    output: nativeRecoveredOutputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('missing'),
    identity: nativeEvidenceIdentitySchema,
    source: z.literal('native_error'),
  }),
  z.strictObject({
    kind: z.literal('no_evidence'),
    identity: nativeEvidenceIdentitySchema,
    reason: z.string().min(1).max(240),
    output: nativeRecoveredOutputSchema.optional(),
  }),
])
export type NativeProbeResult = z.infer<typeof nativeProbeResultSchema>

export const nativeRebuildOperationSchema = z.strictObject({
  id: z.string().uuid(),
  oldGeneration: z.number().int().positive(),
  stage: z.enum([
    'preparing',
    'creating',
    'seeding',
    'unconfirmed',
    'completed',
    'failed',
    'superseded',
  ]),
  provisionalNativeSessionId: z.string().min(1).max(1024).optional(),
  sourceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  failureReason: z.string().max(240).optional(),
  checkAction: z.enum(['inspect', 'rebuild']).optional(),
})
export type NativeRebuildOperation = z.infer<typeof nativeRebuildOperationSchema>
export const pendingNativeRebuildSchema = z.strictObject({
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  operation: nativeRebuildOperationSchema,
})
export type PendingNativeRebuild = z.infer<typeof pendingNativeRebuildSchema>

export const pendingNativeInteractionSchema = z.strictObject({
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  roleSlug: z.string().min(1).max(32).optional(),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS).optional(),
  bindingGeneration: z.number().int().positive(),
  executorId: z.string().uuid().optional(),
  request: nativePermissionRequestSchema,
})
export type PendingNativeInteraction = z.infer<typeof pendingNativeInteractionSchema>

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

export const agentRunSchema = z.strictObject({
  steerSummary: z
    .strictObject({
      settled: z.boolean(),
      lastInputMessageId: z.string().uuid(),
      lastInputSequence: z.number().int().nonnegative(),
      activeSegmentOrdinal: z.number().int().nonnegative().max(63),
      hasActiveSegmentBody: z.boolean(),
      workLogSummary: workLogSegmentSummarySchema.optional(),
    })
    .optional(),
  collaboration: z
    .strictObject({
      taskId: z.string().uuid(),
      kind: historicalPactSkillSchema,
      stage: collaborationStageSchema,
      planVersion: z.number().int().positive().optional(),
    })
    .optional(),
  forkSourceRunId: z.string().uuid().optional(),
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  userMessageId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  roleSlug: z.string().min(1).max(32).optional(),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS).optional(),
  roleCapability: roleCapabilitySchema.optional(),
  rolePersistence: rolePersistenceSchema.optional(),
  turnWriteAccess: turnWriteAccessSchema.optional(),
  contextMode: contextModeSchema.optional(),
  delegationId: z.string().uuid().optional(),
  resumeFromDelegationId: z.string().uuid().optional(),
  resumeFromRunId: z.string().uuid().optional(),
  /** True only when this completed read-only run holds a resumable persisted native thread. */
  resumable: z.boolean().optional(),
  fanoutBatchId: z.string().uuid().optional(),
  status: z.enum(['starting', 'running', 'recovering', 'completed', 'failed', 'interrupted']),
  attemptCount: z.number().int().positive(),
  settingsRevision: z.number().int().positive(),
  model: z.string().min(1).nullable(),
  permissionMode: sessionPermissionModeSchema.optional(),
  effort: z.string().min(1).nullable(),
  speed: agentSpeedSchema.optional(),
  observedSpeed: z.enum(['standard', 'fast']).optional(),
  speedDetail: z.string().max(512).optional(),
  nativeSessionId: z.string().min(1).optional(),
  nativeTurnId: z.string().min(1).optional(),
  bindingGeneration: z.number().int().positive().optional(),
  executorId: z.string().uuid().optional(),
  controlDisposition: z.enum(['retained', 'abandoned']).optional(),
  dispatchPhase: z.enum(['not_sent', 'possibly_sent', 'accepted', 'ended', 'rejected']).optional(),
  nativeOutcome: z.enum(['completed', 'failed', 'interrupted']).optional(),
  responseMessageId: z.string().uuid().optional(),
  nativeEffectsState: z.enum(['not_dispatched', 'pending', 'settled', 'unknown']).optional(),
  nativeEffectsReason: z.string().max(128).optional(),
  workspaceRecordingUnavailableReason: z.string().min(1).max(240).optional(),
  reexecutedFromRunId: z.string().uuid().optional(),
  failureKind: runFailureKindSchema.optional(),
  failureMessage: z.string().optional(),
  handoffMessageCount: z.number().int().positive().optional(),
  handoffSourceAgents: z.array(runtimeAgentIdSchema).min(1).max(3).optional(),
  workspaceChanges: workspaceChangeSetSchema.optional(),
  leadHandoffProposal: leadHandoffProposalSchema.optional(),
  leadHandoffState: leadHandoffStateSchema.optional(),
  usage: runUsageMetricsSchema.optional(),
  progressSteps: runProgressStepsSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})
export type AgentRun = z.infer<typeof agentRunSchema>

export const nativeAgentContextSchema = z.strictObject({
  sessionId: z.string().uuid(),
  roleId: roleIdSchema.optional(),
  agentId: runtimeAgentIdSchema,
  permissionRequests: z
    .array(nativePermissionRequestSchema)
    .max(NATIVE_PERMISSION_REQUESTS)
    .optional(),
  nativeSessionId: z.string().min(1).optional(),
  bindingGeneration: z.number().int().positive().optional(),
  executorId: z.string().uuid().optional(),
  continuationState: nativeContinuationStateSchema.optional(),
  recoveryReason: z.string().max(240).optional(),
  recoveryAction: z.enum(['retry', 'rebuild', 'none']).optional(),
  rebuildOperation: nativeRebuildOperationSchema.optional(),
  state: z.enum([
    'active',
    'interrupted',
    'missing',
    'rebuilding',
    'unavailable',
    'uncertain',
    'superseded',
  ]),
  lastRunId: z.string().uuid().optional(),
  recoveryFailureKind: runFailureKindSchema.optional(),
  recoveryFailureMessage: z.string().optional(),
  rebuildMessageCount: z.number().int().nonnegative().optional(),
  rebuiltThroughSequence: z.number().int().nonnegative().optional(),
  updatedAt: z.string().datetime(),
})
export type NativeAgentContext = z.infer<typeof nativeAgentContextSchema>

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
export const sessionIssuesSchema = z.strictObject({
  sessionId: z.string().uuid(),
  inputGate: z.enum(['open', 'send_blocked', 'read_only']),
  agents: z.array(sessionIssueSchema).max(MAX_NATIVE_CONTEXT_PATCH_ITEMS),
  stoppingAgentId: runtimeAgentIdSchema.optional(),
})
export type SessionIssues = z.infer<typeof sessionIssuesSchema>

export const rebuildInputRecoverySchema = z.strictObject({
  inputBatchRef: z
    .strictObject({
      id: z.string().uuid(),
      revision: z.number().int().nonnegative(),
      memberCount: z.number().int().nonnegative(),
    })
    .optional(),
  operationId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  messageId: z.string().uuid(),
  bindingGeneration: z.number().int().positive(),
  state: z.enum(['pending', 'installed']),
  route: conversationMessageRouteSchema,
  commentIds: z.array(z.string().uuid()).max(MAX_COMMENTS_PER_MESSAGE).default([]),
  draftEligibility: z
    .strictObject({
      commentsRevision: z.number().int().nonnegative(),
      canRestore: z.boolean(),
    })
    .optional(),
})
export type RebuildInputRecovery = z.infer<typeof rebuildInputRecoverySchema>
/** Private durable return receipt; original bodies remain in their existing rows. */
export const rebuildReturnedInputRecordSchema = z.strictObject({
  inputBatchRef: z
    .strictObject({
      id: z.string().uuid(),
      revision: z.number().int().nonnegative(),
      memberCount: z.number().int().nonnegative(),
    })
    .optional(),
  images: z
    .array(z.strictObject({ id: z.string().uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }))
    .max(128)
    .optional(),
  terminalAttachmentsSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  version: z.literal('rebuild-return-v1'),
  state: z.enum(['prepared', 'pending', 'installed', 'consumed']),
  messageId: z.string().uuid(),
  runId: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  hash: z.string().regex(/^[a-f\d]{64}$/u),
  route: conversationMessageRouteSchema,
  comments: z.array(
    z.strictObject({
      sourceId: z.string().uuid(),
      cloneId: z.string().uuid(),
      hash: z.string().regex(/^[a-f\d]{64}$/u),
    }),
  ),
})
export type RebuildReturnedInputRecord = z.infer<typeof rebuildReturnedInputRecordSchema>

/** One durable pending input; previews never carry complete message bodies. */
export const conversationQueuedInputSchema = z.strictObject({
  id: z.string().uuid(),
  revision: z.number().int().nonnegative(),
  recipient: z.enum(['claude', 'codex', 'agy', 'all']),
  preview: z.string().max(512),
  workflowCommand: z.boolean(),
  state: z.enum(['queued', 'paused', 'dispatching', 'unknown']),
  delivery: z.strictObject({ runId: z.string().uuid(), canRemove: z.boolean() }).optional(),
  reason: z.string().max(512).optional(),
  reasonKey: errorMessageKeySchema.optional(),
  pauseReasonCode: z.enum(['cross_session_permission']).optional(),
  anchorRunId: z.string().min(1).max(128).optional(),
  waitingForBackground: z.boolean().optional(),
  dispatchAfterStopTarget: backgroundStopTargetSchema.optional(),
  originCrossSession: originCrossSessionSchema.optional(),
  /** Display-only projection of the task this queued command confirmed it replaces. */
  replacesTask: z
    .strictObject({
      kind: historicalPactSkillSchema,
      actor: runtimeAgentIdSchema,
    })
    .optional(),
  imageCount: z.number().int().nonnegative().max(128),
  commentCount: z.number().int().nonnegative(),
  skillCount: z.number().int().nonnegative(),
  terminalCount: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_TERMINAL_ATTACHMENTS_PER_MESSAGE)
    .optional(),
})
export type ConversationQueuedInput = z.infer<typeof conversationQueuedInputSchema>
export const conversationQueueStateSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  input: conversationQueuedInputSchema.nullable(),
  returnedInput: z
    .strictObject({
      inputId: z.string().uuid(),
      operationId: z.string().uuid(),
      expectedRevision: z.number().int().nonnegative(),
      claimId: z.string().uuid().optional(),
      installedCommentsRevision: z.number().int().nonnegative().optional(),
      state: z.enum(['pending', 'installed']),
    })
    .nullable()
    .optional(),
})
export type ConversationQueueState = z.infer<typeof conversationQueueStateSchema>
export const conversationQueueActionInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  inputId: z.string().uuid(),
  expectedRevision: z.number().int().nonnegative(),
  operationId: z.string().uuid(),
})
export type ConversationQueueActionInput = z.infer<typeof conversationQueueActionInputSchema>
export const conversationQueueReturnInputSchema = conversationQueueActionInputSchema.extend({
  phase: z.enum(['return', 'claim']).default('return'),
  claimId: z.string().uuid().optional(),
  expectedCommentsRevision: z.number().int().nonnegative().optional(),
})
export type ConversationQueueReturnInput = z.infer<typeof conversationQueueReturnInputSchema>
export const conversationQueueEnabledInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  enabled: z.boolean(),
  expectedRevision: z.number().int().nonnegative(),
  operationId: z.string().uuid(),
})
export type ConversationQueueEnabledInput = z.infer<typeof conversationQueueEnabledInputSchema>

export const conversationSnapshotSchema = z.strictObject({
  observation: z.strictObject({
    incarnation: z.string().uuid(),
    sequence: z.number().int().positive(),
  }),
  sessionId: z.string().uuid(),
  session: z.strictObject({
    id: z.string().uuid(),
    title: z.string().min(1),
    titleSource: sessionTitleSourceSchema,
    titlePlaceholderKind: titlePlaceholderKindSchema.optional(),
    status: sessionStatusSchema,
    activity: sessionActivitySchema,
    hasUnread: z.boolean(),
    updatedAt: z.string().datetime(),
    worktree: sessionWorktreeSummarySchema.optional(),
    autoApproveReadOnlyDelegations: z.boolean().optional(),
    autoApproveWriteGrants: z.array(writeApprovalGrantSchema).max(MAX_ROLES_PER_SCOPE).optional(),
    delegationLimitDisabled: z.boolean().optional(),
  }),
  messages: z.array(conversationMessageSchema),
  comments: z.array(anchoredCommentSchema),
  commentsRevision: z.number().int().nonnegative(),
  activities: z.array(agentActivitySchema),
  runs: z.array(agentRunSchema),
  nativeContexts: z.array(nativeAgentContextSchema),
  rebuildOperations: z.array(pendingNativeRebuildSchema).max(3).optional(),
  rebuildInputRecovery: rebuildInputRecoverySchema.nullable().optional(),
  forkOperation: sessionForkOperationSchema.optional(),
  forkBlocked: z.boolean().optional(),
  pendingNativeInteractions: z
    .array(pendingNativeInteractionSchema)
    .max(NATIVE_PERMISSION_REQUESTS)
    .optional(),
  loopBreaker: loopBreakerStateSchema.optional(),
})
export type ConversationSnapshot = z.infer<typeof conversationSnapshotSchema>

export const CONVERSATION_PAGE_ITEMS = 25
export const CONVERSATION_PAGE_BYTES = 1024 * 1024
export const CONVERSATION_WINDOW_MESSAGES = 100
export const CONVERSATION_WORK_LOG_ITEMS = 50
export const CONVERSATION_EXPAND_BYTES = 2 * 1024 * 1024
export const CONVERSATION_MARKDOWN_BYTES = 128 * 1024
export const CONVERSATION_PATCH_BYTES = 64 * 1024
export const CONVERSATION_PATCH_TEXT_BYTES = 16 * 1024
export const CONVERSATION_PATCH_ACTIVITY_ITEMS = 16
export const CONVERSATION_STREAM_BATCH_ITEMS = 64
export const CONVERSATION_STREAM_BATCH_BYTES = 1024 * 1024
export const CONVERSATION_TIMELINE_MAX_ITEMS = 200
export const CONVERSATION_TIMELINE_PAGE_BYTES = 128 * 1024
export const CONVERSATION_TIMELINE_PROMPT_CHARS = 160
export const CONVERSATION_TIMELINE_REPLY_CHARS = 240
export const conversationInterestSchema = z
  .strictObject({
    sessionId: z.string().uuid().nullable().optional(),
    sessionIds: z.array(z.string().uuid()).max(CONVERSATION_ACTIVE_SESSIONS_PER_VIEWER).optional(),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .refine(
    (value) => value.sessionId !== undefined || value.sessionIds !== undefined,
    'Provide sessionId or sessionIds for conversation interest.',
  )
  .refine(
    (value) => !(value.sessionId !== undefined && value.sessionIds !== undefined),
    'Provide either sessionId or sessionIds, not both.',
  )
  .refine(
    (value) =>
      value.sessionIds === undefined || new Set(value.sessionIds).size === value.sessionIds.length,
    'Conversation interest sessionIds must be unique.',
  )
export const conversationInterestsSchema = z
  .strictObject({
    sessionIds: z.array(z.string().uuid()).max(CONVERSATION_INTEREST_ITEMS),
  })
  .refine(
    (value) =>
      new Set(value.sessionIds).size === value.sessionIds.length &&
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= 512,
    'Conversation interests exceed their unique-item or byte limit.',
  )

export const SESSION_NOTIFICATION_PRIORITIES = {
  completed: 1,
  failure: 2,
  needs_input: 3,
} as const
export const sessionNotificationCategorySchema = z.enum(['needs_input', 'failure', 'completed'])
export type SessionNotificationCategory = z.infer<typeof sessionNotificationCategorySchema>
export const sessionNotificationRaiseSchema = z.strictObject({
  kind: z.literal('raise'),
  id: z.string().min(1).max(160),
  sessionId: z.string().uuid(),
  sessionTitle: z.string().min(1).max(120),
  sessionTitlePlaceholderKind: titlePlaceholderKindSchema.optional(),
  agentId: runtimeAgentIdSchema.optional(),
  category: sessionNotificationCategorySchema,
  priority: z.number().int().min(1).max(3),
  createdAt: z.string().datetime(),
})
export const sessionNotificationRevokeSchema = z.strictObject({
  kind: z.literal('revoke'),
  id: z.string().min(1).max(160),
  sessionId: z.string().uuid(),
})
export const sessionNotificationEventSchema = z.discriminatedUnion('kind', [
  sessionNotificationRaiseSchema,
  sessionNotificationRevokeSchema,
])
export type SessionNotificationEvent = z.infer<typeof sessionNotificationEventSchema>
export const sessionReminderSchema = sessionNotificationRaiseSchema.omit({ kind: true }).extend({
  secondaryCategory: sessionNotificationCategorySchema.optional(),
  secondaryIsLatest: z.boolean().optional(),
  summary: z.boolean().optional(),
  summaryAttention: z.number().int().nonnegative().max(999).optional(),
  summaryCompleted: z.number().int().nonnegative().max(999).optional(),
  summaryTarget: z.enum(['attention', 'workspace']).optional(),
})
export type SessionReminder = z.infer<typeof sessionReminderSchema>
export const sessionReminderStateSchema = z.strictObject({
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  current: sessionReminderSchema.nullable(),
  pending: z.number().int().nonnegative().max(32),
})
export type SessionReminderState = z.infer<typeof sessionReminderStateSchema>
export const sessionReminderActionSchema = z.strictObject({
  id: z.string().min(1).max(160),
})
export type SessionReminderAction = z.infer<typeof sessionReminderActionSchema>
export const sessionReminderActionResultSchema = z.strictObject({ accepted: z.literal(true) })
export type SessionReminderActionResult = z.infer<typeof sessionReminderActionResultSchema>

const conversationPageBaseInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
})
export const conversationGetInputSchema = z.discriminatedUnion('scope', [
  conversationPageBaseInputSchema
    .extend({
      scope: z.literal('collaboration-quote'),
      runId: z.string().uuid(),
      document: collaborationDocumentSchema,
      basis: z.enum(['markdown-visible-v2', 'plain-visible-v1']),
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
    })
    .refine(
      (value) =>
        value.endOffset > value.startOffset &&
        value.endOffset - value.startOffset <= 20_000 &&
        value.offset >= value.startOffset &&
        value.offset < value.endOffset,
      'Invalid document selection range.',
    ),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('collaboration-markdown'),
    basis: z.enum(['markdown-visible-v2', 'plain-visible-v1']).optional(),
    runId: z.string().uuid(),
    document: collaborationDocumentSchema,
    offset: z.number().int().nonnegative(),
    aroundOffset: z.number().int().nonnegative().optional(),
    preparationId: z.string().uuid().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('collaboration-text'),
    runId: z.string().uuid(),
    document: collaborationDocumentSchema,
    offset: z.number().int().nonnegative(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('collaboration'),
    runId: z.string().uuid().optional(),
    projection: z.enum(['current', 'report', 'plan']).optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('collaboration-findings'),
    runId: z.string().uuid(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('delegation-clarification'),
    delegationId: z.string().uuid(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('delegation-brief'),
    delegationId: z.string().uuid(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('queued-input'),
    source: z.enum(['queued', 'returned']),
    inputId: z.string().uuid(),
    operationId: z.string().uuid().optional(),
    offset: z.number().int().nonnegative(),
    commentsAfterPosition: z.number().int().nonnegative().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('rebuild-input'),
    operationId: z.string().uuid(),
    offset: z.number().int().nonnegative(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('messages'),
    beforeSequence: z.number().int().nonnegative().optional(),
    beforeDisplay: conversationDisplayOrderSchema.optional(),
    aroundMessageId: z.string().uuid().optional(),
    includeHistoricalSource: z.boolean().optional(),
    incarnation: z.string().uuid().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('drafts'),
    afterPosition: z.number().int().nonnegative().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('comments'),
    messageIds: z
      .array(z.string().uuid())
      .min(1)
      .max(CONVERSATION_WINDOW_MESSAGES)
      .refine((ids) => new Set(ids).size === ids.length, 'Message IDs must be unique.'),
    afterPosition: z.number().int().nonnegative().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('activities'),
    runId: z.string().uuid(),
    segmentOrdinal: z.number().int().nonnegative().max(63).optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('run-artifacts'),
    userMessageId: z.string().uuid(),
    agentId: runtimeAgentIdSchema,
    roleId: roleIdSchema.optional(),
    before: z.strictObject({ createdAt: z.string().datetime(), id: z.string().uuid() }).optional(),
    incarnation: z.string().uuid().optional(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('activity-body'),
    activityId: z.string().uuid(),
    detailRevision: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('timeline'),
  }),
  conversationPageBaseInputSchema.extend({
    scope: z.literal('resumable-readonly-threads'),
    roleId: roleIdSchema,
    agentId: runtimeAgentIdSchema,
    runId: z.string().uuid().optional(),
  }),
])
export type ConversationGetInput = z.infer<typeof conversationGetInputSchema>

export const resumableReadOnlyThreadSummarySchema = z.strictObject({
  runId: z.string().uuid(),
  roleId: roleIdSchema,
  roleSlug: z.string().min(1).max(32),
  agentId: runtimeAgentIdSchema,
  title: z.string().max(160),
  updatedAt: z.string().min(1),
  source: z.enum(['direct', 'delegated']),
  delegationId: z.string().uuid().optional(),
})
export type ResumableReadOnlyThreadSummary = z.infer<typeof resumableReadOnlyThreadSummarySchema>

export const conversationTimelineTurnSchema = z.strictObject({
  userMessageId: z.string().uuid(),
  sequence: z.number().int().nonnegative(),
  createdAt: z.string(),
  promptPreview: z.string().max(CONVERSATION_TIMELINE_PROMPT_CHARS),
  promptKind: z.enum(['text', 'image', 'terminal', 'comment', 'empty']),
  replyMessageId: z.string().uuid().optional(),
  replyPreview: z.string().max(CONVERSATION_TIMELINE_REPLY_CHARS).optional(),
  replyState: z.enum(['complete', 'streaming', 'failed', 'stopped', 'interrupted', 'none']),
  agentId: runtimeAgentIdSchema.optional(),
  roleId: roleIdSchema.optional(),
  roleSlug: z.string().min(1).max(32).optional(),
  roleDisplayName: z.string().min(1).max(MAX_ROLE_DISPLAY_NAME_CHARS).optional(),
})
export type ConversationTimelineTurn = z.infer<typeof conversationTimelineTurnSchema>

const conversationObservationSchema = z.strictObject({
  incarnation: z.string().uuid(),
  sequence: z.number().int().positive(),
})
export type ConversationObservation = z.infer<typeof conversationObservationSchema>

const conversationPageMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('complete'),
    message: conversationMessageSchema,
    workLogSummary: workLogSegmentSummarySchema.optional(),
    hasComments: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('oversized'),
    message: conversationMessageMetadataSchema,
    contentBytes: z.number().int().positive(),
    preview: z.string(),
    previewChars: z.number().int().nonnegative(),
    workLogSummary: workLogSegmentSummarySchema.optional(),
    hasComments: z.boolean(),
  }),
])
export type ConversationPageMessage = z.infer<typeof conversationPageMessageSchema>

const conversationPageActivitySchema = z.discriminatedUnion('kind', [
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

const conversationPageHeaderSchema = z.strictObject({
  queue: conversationQueueStateSchema.optional(),
  receivedInputIds: z.array(z.string().uuid()).max(1).optional(),
  session: conversationSnapshotSchema.shape.session,
  commentsRevision: z.number().int().nonnegative(),
  latestRun: agentRunSchema.optional(),
  latestCompleteAssistantSequence: z.number().int().nonnegative().optional(),
  nativeContexts: z.array(nativeAgentContextSchema).max(MAX_NATIVE_CONTEXT_PATCH_ITEMS).optional(),
  rebuildOperations: z
    .array(pendingNativeRebuildSchema)
    .max(MAX_NATIVE_CONTEXT_PATCH_ITEMS)
    .optional(),
  delegations: z.array(roleDelegationSummarySchema).max(MAX_DELEGATION_PATCH_ITEMS).optional(),
  fanoutBatch: fanoutBatchProjectionSchema.nullable().optional(),
  rebuildInputRecovery: rebuildInputRecoverySchema.nullable().optional(),
  forkOperation: sessionForkOperationSchema.optional(),
  forkBlocked: z.boolean().optional(),
  sessionIssues: sessionIssuesSchema.optional(),
  pendingNativeInteractions: z
    .array(pendingNativeInteractionSchema)
    .max(NATIVE_PERMISSION_REQUESTS)
    .optional(),
  loopBreaker: loopBreakerStateSchema.optional(),
})

export const conversationPageSchema = z.discriminatedUnion('scope', [
  z
    .strictObject({
      scope: z.literal('collaboration-quote'),
      sessionId: z.string().uuid(),
      document: collaborationDocumentSchema,
      basis: z.enum(['markdown-visible-v2', 'plain-visible-v1']),
      startOffset: z.number().int().nonnegative(),
      endOffset: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      text: z.string().min(1).max(4096),
      nextOffset: z.number().int().nonnegative().nullable(),
    })
    .refine(
      (value) =>
        value.endOffset > value.startOffset &&
        value.endOffset - value.startOffset <= 20_000 &&
        value.offset >= value.startOffset &&
        value.offset + value.text.length <= value.endOffset &&
        value.nextOffset ===
          (value.offset + value.text.length < value.endOffset
            ? value.offset + value.text.length
            : null) &&
        new TextEncoder().encode(JSON.stringify(value)).byteLength <= 48 * 1024,
      'Invalid document selection page.',
    ),
  z.strictObject({
    scope: z.literal('collaboration-markdown-pending'),
    sessionId: z.string().uuid(),
    runId: z.string().uuid(),
    document: collaborationDocumentSchema,
    preparationId: z.string().uuid(),
    deadline: z.number().int().positive(),
  }),
  z
    .strictObject({
      scope: z.literal('collaboration-markdown'),
      basis: z.enum(['markdown-visible-v2', 'plain-visible-v1']),
      sessionId: z.string().uuid(),
      document: collaborationDocumentSchema,
      offset: z.number().int().nonnegative(),
      visibleStart: z.number().int().nonnegative(),
      visibleEnd: z.number().int().nonnegative(),
      tree: collaborationMarkdownNodeSchema,
      nextOffset: z.number().int().nonnegative().nullable(),
      previousOffset: z.number().int().nonnegative().nullable(),
    })
    .refine(
      (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= 48 * 1024,
      'Collaboration Markdown page exceeds its byte budget.',
    )
    .refine(
      (page) => collaborationMarkdownTreeWithinBudget(page.tree),
      'Markdown page exceeds its node or stack budget.',
    ),
  z
    .strictObject({
      scope: z.literal('collaboration-text'),
      sessionId: z.string().uuid(),
      document: collaborationDocumentSchema,
      offset: z.number().int().nonnegative(),
      text: z.string(),
      nextOffset: z.number().int().nonnegative().nullable(),
    })
    .refine(
      (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= 48 * 1024,
      'Collaboration text page exceeds its byte budget.',
    ),
  z.strictObject({
    scope: z.literal('collaboration'),
    sessionId: z.string().uuid(),
    view: collaborationViewSchema,
  }),
  z
    .strictObject({
      scope: z.literal('collaboration-findings'),
      sessionId: z.string().uuid(),
      runId: z.string().uuid(),
      stage: z.enum(['plan_review', 'code_review']).optional(),
      verdict: collaborationReviewVerdictSchema.optional(),
      currency: reviewFindingsCurrencySchema,
      workspaceState: reviewFindingsWorkspaceStateSchema,
      totalCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS),
      blockingCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS),
      truncated: z.boolean(),
      droppedCount: z.number().int().nonnegative().max(MAX_REVIEW_FINDINGS_SCAN),
      findings: z.array(settledReviewFindingSchema).max(MAX_REVIEW_FINDINGS),
      repairDispatch: reviewFindingsRepairDispatchSchema.optional(),
    })
    .refine(
      (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= COLLABORATION_BYTES,
      'Collaboration findings page exceeds its byte budget.',
    ),
  z.strictObject({
    scope: z.literal('delegation-clarification'),
    sessionId: z.string().uuid(),
    delegationId: z.string().uuid(),
    clarification: delegationClarificationSchema.nullable(),
  }),
  z.strictObject({
    scope: z.literal('delegation-brief'),
    sessionId: z.string().uuid(),
    delegationId: z.string().uuid(),
    brief: z
      .string()
      .refine(
        (value) => new TextEncoder().encode(value).byteLength <= MAX_DELEGATION_BRIEF_BYTES,
        `Delegation brief must not exceed ${MAX_DELEGATION_BRIEF_BYTES} UTF-8 bytes.`,
      )
      .nullable(),
  }),
  z.strictObject({
    scope: z.literal('queued-input'),
    source: z.enum(['queued', 'returned']),
    offset: z.number().int().nonnegative(),
    sessionId: z.string().uuid(),
    inputId: z.string().uuid(),
    operationId: z.string().uuid().optional(),
    text: z.string().max(8192),
    nextOffset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    comments: z.array(anchoredCommentSchema).max(CONVERSATION_PAGE_ITEMS),
    commentsNextPosition: z.number().int().nonnegative().nullable(),
    images: conversationImagesSchema.optional(),
    skills: skillSelectionsSchema.optional(),
    terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
    route: conversationMessageRouteSchema,
    batchId: z.string().uuid().optional(),
  }),
  z.strictObject({
    scope: z.literal('rebuild-input'),
    images: conversationImagesSchema.optional(),
    skills: skillSelectionsSchema.optional(),
    terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
    sessionId: z.string().uuid(),
    operationId: z.string().uuid(),
    messageId: z.string().uuid(),
    text: z.string().max(8192),
    nextOffset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    route: conversationMessageRouteSchema,
  }),
  z.strictObject({
    scope: z.literal('messages'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    header: conversationPageHeaderSchema,
    messages: z.array(conversationPageMessageSchema).max(CONVERSATION_PAGE_ITEMS),
    runs: z.array(agentRunSchema).max(CONVERSATION_PAGE_ITEMS),
    sessionControlActions: z
      .array(sessionControlActionSummarySchema)
      .max(SESSION_CONTROL_PAGE_ACTIONS_MAX_ITEMS)
      .optional(),
    terminalPreStartDelegations: z
      .array(roleDelegationSummarySchema)
      .max(CONVERSATION_PAGE_ITEMS)
      .optional(),
    pageDelegations: z.array(roleDelegationSummarySchema).max(CONVERSATION_PAGE_ITEMS).optional(),
    fanoutBatches: z.array(fanoutBatchProjectionSchema).max(MAX_PAGE_FANOUT_BATCHES).optional(),
    preStartDelegationsCompacted: z.literal(true).optional(),
    runArtifacts: z
      .array(
        z.strictObject({
          userMessageId: z.string().uuid(),
          agentId: runtimeAgentIdSchema,
          roleId: roleIdSchema.optional(),
          totalCount: z.number().int().nonnegative(),
          latestRunId: z.string().uuid(),
        }),
      )
      .max(50)
      .optional(),
    hasOlder: z.boolean(),
    hasNewer: z.boolean(),
    sourceMessageId: z.string().uuid().optional(),
  }),
  z.strictObject({
    scope: z.literal('drafts'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    commentsRevision: z.number().int().nonnegative(),
    comments: z.array(anchoredCommentSchema).max(CONVERSATION_PAGE_ITEMS),
    hasMore: z.boolean(),
  }),
  z.strictObject({
    scope: z.literal('comments'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    comments: z.array(anchoredCommentSchema).max(CONVERSATION_PAGE_ITEMS),
    hasMore: z.boolean(),
  }),
  z.strictObject({
    scope: z.literal('activities'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    runId: z.string().uuid(),
    segmentOrdinal: z.number().int().nonnegative().max(63).optional(),
    activities: z.array(conversationPageActivitySchema).max(CONVERSATION_WORK_LOG_ITEMS),
    truncated: z.boolean(),
  }),
  z.strictObject({
    scope: z.literal('run-artifacts'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    userMessageId: z.string().uuid(),
    agentId: runtimeAgentIdSchema,
    roleId: roleIdSchema.optional(),
    runs: z.array(agentRunSchema).max(3),
    totalCount: z.number().int().nonnegative(),
    latestRunId: z.string().uuid().optional(),
    nextBefore: z
      .strictObject({ createdAt: z.string().datetime(), id: z.string().uuid() })
      .optional(),
  }),
  z.strictObject({
    scope: z.literal('activity-body'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    activityId: z.string().uuid(),
    detailRevision: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    text: z.string(),
    nextOffset: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    scope: z.literal('timeline'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    turns: z.array(conversationTimelineTurnSchema).max(CONVERSATION_TIMELINE_MAX_ITEMS),
    hasOlderTurns: z.boolean(),
  }),
  z.strictObject({
    scope: z.literal('resumable-readonly-threads'),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    threads: z.array(resumableReadOnlyThreadSummarySchema).max(5),
    selectedRun: resumableReadOnlyThreadSummarySchema.optional(),
  }),
])
export type ConversationPage = z.infer<typeof conversationPageSchema>

const conversationPatchTextEncoder = new TextEncoder()

const patchTextSchema = z
  .string()
  .refine(
    (value) =>
      conversationPatchTextEncoder.encode(value).byteLength <= CONVERSATION_PATCH_TEXT_BYTES,
    `Patch text must not exceed ${CONVERSATION_PATCH_TEXT_BYTES} UTF-8 bytes.`,
  )

const conversationMessageChangeSchema = z
  .strictObject({
    message: conversationMessageMetadataSchema,
    mode: z.enum(['replace', 'append', 'advance', 'metadata', 'invalidate']),
    text: patchTextSchema.optional(),
    previousRevision: z.number().int().nonnegative().optional(),
    contentBytes: z.number().int().nonnegative().optional(),
    workLogSummary: workLogSegmentSummarySchema.optional(),
    hasComments: z.boolean(),
  })
  .superRefine((change, context) => {
    if ((change.mode === 'replace' || change.mode === 'append') && change.text === undefined) {
      context.addIssue({ code: 'custom', message: 'Text is required for this Message change.' })
    }
    if (
      (change.mode === 'append' || change.mode === 'advance') &&
      change.previousRevision === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Incremental change requires a previous revision.',
      })
    }
    if (
      (change.mode === 'advance' || change.mode === 'metadata' || change.mode === 'invalidate') &&
      change.text !== undefined
    ) {
      context.addIssue({ code: 'custom', message: 'This Message change cannot contain text.' })
    }
  })
export type ConversationMessageChange = z.infer<typeof conversationMessageChangeSchema>

const conversationActivityChangeSchema = z
  .strictObject({
    activity: agentActivitySchema.omit({ detail: true }),
    mode: z.enum(['replace', 'append', 'advance', 'metadata', 'invalidate']),
    detail: patchTextSchema.optional(),
    previousRevision: z.number().int().nonnegative().optional(),
    detailBytes: z.number().int().nonnegative().optional(),
  })
  .superRefine((change, context) => {
    if ((change.mode === 'replace' || change.mode === 'append') && change.detail === undefined) {
      context.addIssue({ code: 'custom', message: 'Detail is required for this Activity change.' })
    }
    if (
      (change.mode === 'append' || change.mode === 'advance') &&
      change.previousRevision === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Incremental change requires a previous revision.',
      })
    }
    if (
      (change.mode === 'advance' || change.mode === 'metadata' || change.mode === 'invalidate') &&
      change.detail !== undefined
    ) {
      context.addIssue({ code: 'custom', message: 'This Activity change cannot contain detail.' })
    }
  })
export type ConversationActivityChange = z.infer<typeof conversationActivityChangeSchema>

export const conversationPatchSchema = z
  .strictObject({
    documentProjection: z
      .strictObject({
        runId: z.string().uuid(),
        document: collaborationDocumentSchema,
        preparationId: z.string().uuid(),
        status: z.enum(['ready', 'failed']),
        message: z.string().max(512).optional(),
      })
      .optional(),
    version: z.literal('conversation-patch-v1'),
    queue: conversationQueueStateSchema.optional(),
    commentDraftReceipt: z
      .strictObject({ requestId: z.string().uuid(), commentId: z.string().uuid() })
      .optional(),
    sessionId: z.string().uuid(),
    observation: conversationObservationSchema,
    session: conversationSnapshotSchema.shape.session,
    messages: z.array(conversationMessageChangeSchema).max(4),
    removedMessageIds: z.array(z.string().uuid()).max(4).optional(),
    runs: z.array(agentRunSchema).max(4),
    latestRunId: z.string().uuid().optional(),
    activities: z.array(conversationActivityChangeSchema).max(CONVERSATION_PATCH_ACTIVITY_ITEMS),
    activityStates: z
      .array(
        z.strictObject({
          runId: z.string().uuid(),
          status: z.enum(['completed', 'failed', 'interrupted']),
        }),
      )
      .max(4),
    nativeContexts: z
      .array(nativeAgentContextSchema)
      .max(MAX_NATIVE_CONTEXT_PATCH_ITEMS)
      .optional(),
    rebuildOperations: z
      .array(pendingNativeRebuildSchema)
      .max(MAX_NATIVE_CONTEXT_PATCH_ITEMS)
      .optional(),
    delegations: z.array(roleDelegationSummarySchema).max(MAX_DELEGATION_PATCH_ITEMS).optional(),
    fanoutBatch: fanoutBatchProjectionSchema.nullable().optional(),
    terminalPreStartDelegations: z
      .array(roleDelegationSummarySchema)
      .max(MAX_DELEGATION_PATCH_ITEMS)
      .optional(),
    sessionControlActions: z
      .array(sessionControlActionSummarySchema)
      .max(SESSION_CONTROL_PATCH_ACTIONS_MAX_ITEMS)
      .optional(),
    rebuildInputRecovery: rebuildInputRecoverySchema.nullable().optional(),
    forkOperation: sessionForkOperationSchema.optional(),
    forkBlocked: z.boolean().optional(),
    sessionIssues: sessionIssuesSchema.optional(),
    collaborationNotification: collaborationNotificationSchema.optional(),
    pendingNativeInteractions: z
      .array(pendingNativeInteractionSchema)
      .max(NATIVE_PERMISSION_REQUESTS)
      .optional(),
    pendingRoutedContinuation: z.boolean().optional(),
    loopBreaker: loopBreakerStateSchema.optional(),
    comments: z
      .strictObject({
        revision: z.number().int().nonnegative(),
        upserts: z.array(anchoredCommentSchema).max(MAX_COMMENTS_PER_MESSAGE),
        removedIds: z.array(z.string().uuid()).max(MAX_COMMENTS_PER_MESSAGE),
        sent: z
          .strictObject({
            messageId: z.string().uuid(),
            commentIds: z.array(z.string().uuid()).max(MAX_COMMENTS_PER_MESSAGE),
          })
          .optional(),
      })
      .optional(),
    receivedInputIds: z.array(z.string().uuid()).max(1).optional(),
    // Send acknowledgement only: work was genuinely active when this input was received.
    queuedInputIds: z.array(z.string().uuid()).max(1).optional(),
    resync: z
      .strictObject({
        messages: z.boolean(),
        drafts: z.boolean(),
        activityRunIds: z.array(z.string().uuid()).max(4),
        progressStepsOmitted: z.boolean().optional(),
      })
      .optional(),
  })
  .refine(
    (patch) =>
      conversationPatchTextEncoder.encode(JSON.stringify(patch)).byteLength <=
      CONVERSATION_PATCH_BYTES,
    `Conversation Patch must not exceed ${CONVERSATION_PATCH_BYTES} UTF-8 bytes.`,
  )
export type ConversationPatch = z.infer<typeof conversationPatchSchema>

/** Progressively strips re-readable Run fields when a ConversationPatch exceeds 64 KiB. */
export function stripOversizedPatchRunFields(patch: ConversationPatch, fits: () => boolean): void {
  if (!patch.resync) return
  for (const field of ['workspaceChanges', 'progressSteps'] as const) {
    if (fits() || patch.runs.length === 0) break
    let stripped = false
    patch.runs = patch.runs.map((run) => {
      if (run[field] === undefined) return run
      stripped = true
      const next = { ...run }
      delete next[field]
      return next
    })
    if (stripped) {
      patch.resync.messages = true
      if (field === 'progressSteps') patch.resync.progressStepsOmitted = true
    }
  }
  if (!fits() && patch.runs.length > 0) {
    patch.runs = patch.runs.map((run) => {
      const next = { ...run }
      if ((next.nativeSessionId?.length ?? 0) > 256) delete next.nativeSessionId
      if ((next.nativeTurnId?.length ?? 0) > 256) delete next.nativeTurnId
      return next
    })
    patch.resync.messages = true
  }
}

/** Bounded physical writes; logical message text is assembled by the Utility owner. */
export const CONVERSATION_INPUT_PART_CHARS = 8192
export const CONVERSATION_INPUT_WRITE_BYTES = 64 * 1024
export const conversationInputWriteSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('begin'),
      sessionId: z.string().uuid(),
      clientMessageId: z.string().uuid(),
    }),
    z.strictObject({
      type: z.literal('append'),
      sessionId: z.string().uuid(),
      inputId: z.string().uuid(),
      offset: z.number().int().nonnegative(),
      text: z.string().min(1).max(CONVERSATION_INPUT_PART_CHARS),
    }),
    z.strictObject({
      type: z.literal('seal'),
      sessionId: z.string().uuid(),
      inputId: z.string().uuid(),
    }),
    z.strictObject({
      type: z.literal('release'),
      sessionId: z.string().uuid(),
      inputId: z.string().uuid(),
    }),
  ])
  .refine(
    (input) =>
      conversationPatchTextEncoder.encode(JSON.stringify(input)).byteLength <=
      CONVERSATION_INPUT_WRITE_BYTES,
    'Input write exceeds its transport budget.',
  )
export type ConversationInputWrite = z.infer<typeof conversationInputWriteSchema>
export const conversationInputStateSchema = z.strictObject({
  inputId: z.string().uuid(),
  offset: z.number().int().nonnegative(),
  sealed: z.boolean(),
  bytes: z.number().int().nonnegative(),
  chars: z.number().int().nonnegative(),
})
export type ConversationInputState = z.infer<typeof conversationInputStateSchema>

export const conversationSendInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    clientMessageId: z.string().uuid(),
    returnedInputOperationId: z.string().uuid().optional(),
    queueReturnOperationId: z.string().uuid().optional(),
    leadHandoffRunId: z.string().uuid().optional(),
    /** The Composer preserves whether the user chose a recipient explicitly. */
    routeIntent: z.enum(['implicit', 'explicit']).optional(),
    askOnly: collaborationAskRefSchema.optional(),
    composerRevision: z.number().int().nonnegative().optional(),
    userInformation: userInformationDeclarationSchema.optional(),
    replyToDecision: z
      .strictObject({
        taskId: z.string().uuid(),
        runId: z.string().uuid(),
        decisionInputSequence: z.number().int().nonnegative(),
        expectedInputSequence: z.number().int().nonnegative(),
      })
      .optional(),
    inputId: z.string().uuid().optional(),
    imageIds: z.array(z.string().uuid()).max(128).optional(),
    skills: skillSelectionsSchema.optional(),
    terminalAttachments: terminalAttachmentDraftsSchema.optional(),
    content: z.string().trim(),
    batchId: z.string().uuid().optional(),
    freezeDrafts: z.boolean().optional(),
    expectedCommentsRevision: z.number().int().nonnegative(),
    commentIds: z.array(z.string().uuid()).default([]),
    route: z
      .discriminatedUnion('type', [
        z.strictObject({ type: z.literal('primary') }),
        z.strictObject({ type: z.literal('agent'), agentId: runtimeAgentIdSchema }),
        z.strictObject({ type: z.literal('all') }),
      ])
      .optional(),
    /** Optional per-turn context delivery mode (clean_brief is only valid for read-only non-Lead roles). */
    contextMode: contextModeSchema.optional(),
    /** Optional completed read-only run ID to natively continue for direct `@<read_only_role>` follow-ups. */
    resumeFromRunId: z.string().uuid().optional(),
    /** Optional failed direct-resumed read-only run ID to resend faithfully in a fresh native thread. */
    resendFreshFromRunId: z.string().uuid().optional(),
    /** The Composer's confirmed reference to the unfinished task this command replaces. */
    replaceTask: collaborationReplacementSchema.optional(),
  })
  .superRefine((input, context) => {
    if (
      input.askOnly &&
      (input.freezeDrafts !== false ||
        input.route ||
        input.contextMode ||
        input.resumeFromRunId ||
        input.resendFreshFromRunId ||
        input.userInformation ||
        input.replyToDecision ||
        input.returnedInputOperationId ||
        input.queueReturnOperationId ||
        input.skills?.length ||
        input.imageIds?.length ||
        input.terminalAttachments?.length ||
        input.commentIds.length)
    )
      context.addIssue({
        code: 'custom',
        message: 'Ask only sends the question text and preserves other drafts.',
        path: ['askOnly'],
      })
    if (
      input.resumeFromRunId &&
      (input.replyToDecision ||
        input.replaceTask ||
        input.resendFreshFromRunId ||
        input.contextMode !== undefined ||
        input.route?.type === 'all')
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Resuming a review thread is only available for direct messages to one read-only role.',
        path: ['resumeFromRunId'],
      })
    }
    if (
      input.resendFreshFromRunId &&
      (input.freezeDrafts !== false ||
        input.content.length > 0 ||
        input.inputId ||
        input.skills?.length ||
        input.imageIds?.length ||
        input.terminalAttachments?.length ||
        input.commentIds.length > 0 ||
        input.contextMode !== undefined ||
        input.resumeFromRunId ||
        input.replyToDecision ||
        input.replaceTask ||
        input.userInformation ||
        input.returnedInputOperationId ||
        input.queueReturnOperationId ||
        input.route?.type === 'all')
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'Resending a failed review in a fresh thread reuses the original persisted input only.',
        path: ['resendFreshFromRunId'],
      })
    }
    if (input.routeIntent === 'implicit' && input.route && input.route.type !== 'primary')
      context.addIssue({
        code: 'custom',
        message: 'Implicit routing must retain the original Primary intent.',
        path: ['routeIntent'],
      })
    if (input.replaceTask && (input.askOnly || input.replyToDecision || input.userInformation))
      context.addIssue({
        code: 'custom',
        message: 'A task replacement belongs to an explicit new Pact command only.',
        path: ['replaceTask'],
      })
    if (
      !input.content &&
      !input.inputId &&
      !input.resendFreshFromRunId &&
      !input.imageIds?.length &&
      !input.terminalAttachments?.length &&
      input.commentIds.length === 0 &&
      !input.freezeDrafts
    ) {
      context.addIssue({
        code: 'custom',
        message: 'A message or Comment is required.',
        path: ['content'],
      })
    }
    if (input.inputId && input.content)
      context.addIssue({
        code: 'custom',
        message: 'Use either sealed input or inline content.',
        path: ['inputId'],
      })
    if (new Set(input.commentIds).size !== input.commentIds.length) {
      context.addIssue({
        code: 'custom',
        message: 'Comment IDs must be unique.',
        path: ['commentIds'],
      })
    }
  })
export type ConversationSendInput = z.infer<typeof conversationSendInputSchema>
const queuedCollaborationRouteSchema = z.union([
  z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('primary') }),
    z.strictObject({ type: z.literal('agent'), agentId: runtimeAgentIdSchema }),
    z.strictObject({ type: z.literal('all') }),
  ]),
  conversationMessageRouteSchema,
])

export const collaborationReceivedMetadataSchema = z.strictObject({
  steerSkillInvocation: collaborationDocumentSchema.optional(),
  replyIntentBasis: collaborationReplyIntentBasisSchema.optional(),
  workflowCommand: z.boolean().default(false),
  inTaskReview: z.boolean().optional(),
  routeIntent: z.enum(['implicit', 'explicit']).optional(),
  rolePolicy: z.literal('split-stages-v1').optional(),
  skills: skillSelectionsSchema.default([]),
  imageIds: conversationSendInputSchema.shape.imageIds.default([]),
  terminalAttachments: terminalAttachmentSnapshotsSchema.optional(),
  commentIds: conversationSendInputSchema.shape.commentIds,
  route: queuedCollaborationRouteSchema.optional(),
  targetRoleId: roleIdSchema.optional(),
  targetRoleSlug: z.string().regex(ROLE_SLUG_PATTERN).optional(),
  targetRoleCapability: roleCapabilitySchema.optional(),
  parallelTargets: z
    .array(
      z.strictObject({
        roleId: roleIdSchema,
        roleSlug: z.string().regex(ROLE_SLUG_PATTERN),
        agentId: runtimeAgentIdSchema,
      }),
    )
    .min(2)
    .max(MAX_PARALLEL_READ_ONLY_FANOUT)
    .optional(),
  contextMode: contextModeSchema.optional(),
  resumeFromRunId: z.string().uuid().optional(),
  planReviewerRoleId: roleIdSchema.optional(),
  replyToDecision: conversationSendInputSchema.shape.replyToDecision,
  replaceTask: conversationSendInputSchema.shape.replaceTask,
  batchId: conversationSendInputSchema.shape.batchId,
  freezeDrafts: conversationSendInputSchema.shape.freezeDrafts,
  originSideChat: originSideChatSchema.optional(),
  originCrossSession: originCrossSessionSchema.optional(),
  pauseReasonCode: z.enum(['cross_session_permission']).optional(),
  pauseReasonKey: errorMessageKeySchema.optional(),
  allowBackgroundWait: z.boolean().optional(),
  allowFinalizationWait: z.boolean().optional(),
  disabledByQueueToggle: z.boolean().optional(),
  manualResumePermit: z
    .strictObject({
      inputId: z.string().uuid(),
      digest: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .optional(),
  stopDependency: backgroundStopTargetSchema.optional(),
  stopDependencyContent: z
    .strictObject({
      inputId: z.string().uuid(),
      digest: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .optional(),
  dispatchAfterStop: backgroundStopTargetSchema.optional(),
  dispatchAfterStopContent: z
    .strictObject({
      inputId: z.string().uuid(),
      digest: z.string().regex(/^[0-9a-f]{64}$/u),
      queueRevision: z.number().int().nonnegative(),
      armedFromRevision: z.number().int().nonnegative(),
    })
    .optional(),
})

export type CollaborationReceivedMetadata = z.infer<typeof collaborationReceivedMetadataSchema>

export function hasValidDispatchAfterStop(
  metadata: CollaborationReceivedMetadata | undefined,
  inputId: string | undefined,
  digest: string | undefined,
): boolean {
  return Boolean(
    metadata?.dispatchAfterStop &&
    (!metadata.dispatchAfterStopContent ||
      (metadata.dispatchAfterStopContent.inputId === inputId &&
        metadata.dispatchAfterStopContent.digest === digest)),
  )
}

export function hasValidStopDependency(
  metadata: CollaborationReceivedMetadata | undefined,
  inputId: string | undefined,
  digest: string | undefined,
): boolean {
  return Boolean(
    metadata?.stopDependency &&
    (!metadata.stopDependencyContent ||
      (metadata.stopDependencyContent.inputId === inputId &&
        metadata.stopDependencyContent.digest === digest)),
  )
}

export function activeQueuedStopTarget(
  metadata: CollaborationReceivedMetadata | undefined,
  inputId: string | undefined,
  digest: string | undefined,
): BackgroundStopTarget | undefined {
  if (hasValidDispatchAfterStop(metadata, inputId, digest)) return metadata?.dispatchAfterStop
  if (hasValidStopDependency(metadata, inputId, digest)) return metadata?.stopDependency
  return undefined
}

export function hasValidManualResumePermit(
  metadata: CollaborationReceivedMetadata | undefined,
  inputId: string | undefined,
  digest: string | undefined,
): boolean {
  return Boolean(
    metadata?.manualResumePermit &&
    metadata.manualResumePermit.inputId === inputId &&
    metadata.manualResumePermit.digest === digest,
  )
}

/**
 * Unified eligibility predicate for a queued input when `session.queueEnabled` is `false`.
 * Shared across Utility admission, failure handling, and SQLite `beginRun`.
 */
export function canAutoDispatchWhenQueueDisabled(
  metadata: CollaborationReceivedMetadata | undefined,
  inputId: string | undefined,
  digest: string | undefined,
  options?: { readonly dispatchAfterStopSettled?: boolean | undefined },
): boolean {
  if (metadata?.disabledByQueueToggle) return false
  const dispatchAfterStopOk =
    options?.dispatchAfterStopSettled !== undefined
      ? options.dispatchAfterStopSettled
      : hasValidDispatchAfterStop(metadata, inputId, digest)
  return (
    Boolean(metadata?.allowBackgroundWait) ||
    dispatchAfterStopOk ||
    hasValidManualResumePermit(metadata, inputId, digest)
  )
}

export const conversationStopInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    runId: z.string().uuid().optional(),
    background: backgroundStopTargetSchema.optional(),
    dispatchQueuedInput: z
      .strictObject({
        inputId: z.string().uuid(),
        expectedRevision: z.number().int().nonnegative(),
        operationId: z.string().uuid(),
      })
      .optional(),
  })
  .refine(
    (value) => !value.dispatchQueuedInput || Boolean(value.background),
    'dispatchQueuedInput requires a matching background Stop target.',
  )
export type ConversationStopInput = z.infer<typeof conversationStopInputSchema>

export const recoverOccupiedContextInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  agentId: runtimeAgentIdSchema,
  roleId: roleIdSchema.optional(),
  expectedGeneration: z.number().int().positive(),
  mode: z.enum(['fork', 'carryover']),
})
export type RecoverOccupiedContextInput = z.infer<typeof recoverOccupiedContextInputSchema>

export const conversationReturnedInputActionSchema = z.strictObject({
  sessionId: z.string().uuid(),
  operationId: z.string().uuid(),
  action: z.enum(['claim', 'discard']),
  expectedGeneration: z.number().int().positive().optional(),
  expectedCommentsRevision: z.number().int().nonnegative().optional(),
})
export type ConversationReturnedInputActionInput = z.infer<
  typeof conversationReturnedInputActionSchema
>

export const nativeContextRebuildChunkSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('image'),
    messageId: z.string().uuid(),
    sequence: z.number().int().nonnegative(),
    image: conversationImageSchema,
  }),
  z.strictObject({
    kind: z.literal('message'),
    messageId: z.string().uuid(),
    sequence: z.number().int().nonnegative(),
    speaker: z.enum(['user', 'claude', 'codex', 'agy']),
    state: z.enum(['complete', 'incomplete']),
    part: z.number().int().nonnegative(),
    final: z.boolean(),
    content: z.string().max(64 * 1024),
  }),
  z.strictObject({
    kind: z.literal('comment'),
    messageId: z.string().uuid(),
    sequence: z.number().int().nonnegative(),
    comment: anchoredCommentSummarySchema,
  }),
])
export type NativeContextRebuildChunk = z.infer<typeof nativeContextRebuildChunkSchema>

export const projectPreviewSourceKindSchema = z.enum(['current', 'main', 'worktree', 'external'])
export type ProjectPreviewSourceKind = z.infer<typeof projectPreviewSourceKindSchema>

export const projectPreviewRootScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('main') }),
  z.strictObject({ kind: z.literal('worktree'), worktreeId: z.string().uuid() }),
])
export type ProjectPreviewRootScope = z.infer<typeof projectPreviewRootScopeSchema>

export const projectFileReadInputSchema = z
  .strictObject({
    sessionId: z.string().uuid(),
    path: z.string().min(1).max(4096),
    lineStart: z.number().int().positive().optional(),
    lineEnd: z.number().int().positive().optional(),
    workspaceOnly: z.boolean().optional(),
    allowBinaryFallback: z.boolean().optional(),
    rootScope: projectPreviewRootScopeSchema.optional(),
    backgroundCheck: z.boolean().optional(),
    requestId: z.string().uuid().optional(),
  })
  .refine(
    (input) =>
      input.lineStart === undefined ||
      input.lineEnd === undefined ||
      input.lineEnd >= input.lineStart,
    { message: 'Line range is invalid.', path: ['lineEnd'] },
  )
export type ProjectFileReadInput = z.infer<typeof projectFileReadInputSchema>

export const projectFileSchema = z.strictObject({
  sessionId: z.string().uuid(),
  relativePath: z.string().min(1),
  anchorPath: z
    .string()
    .min(1)
    .max(4096)
    .refine((path) => !path.includes('\\'), {
      message: 'File comment paths must use project-relative forward slashes.',
    })
    .optional(),
  absolutePath: z.string().min(1).optional(),
  isExternal: z.boolean().optional(),
  sourceKind: projectPreviewSourceKindSchema.optional(),
  sourceWorktreeId: z.string().uuid().optional(),
  sourceRelativePath: z.string().min(1).max(4096).optional(),
  binaryFallback: z
    .strictObject({
      byteLength: z.number().int().nonnegative(),
      extension: z.string().max(32),
    })
    .optional(),
  content: z.string(),
  contentHash: z.string().regex(/^[a-f\d]{64}$/iu),
  lineCount: z.number().int().nonnegative(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  updatedAt: z.string().datetime(),
})
export type ProjectFile = z.infer<typeof projectFileSchema>

export const MAX_PROJECT_IMAGE_BYTES = PROJECT_IMAGE_PREVIEW_BYTES
export const MAX_PROJECT_IMAGE_STREAM_BYTES = PROJECT_IMAGE_STREAM_BYTES

export const projectImageReadInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  literalPath: z.boolean().optional(),
  rootScope: projectPreviewRootScopeSchema.optional(),
  metadataOnly: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
})
export type ProjectImageReadInput = z.infer<typeof projectImageReadInputSchema>

export const projectImageStreamGrantMetaSchema = z.strictObject({
  canonicalPath: z.string().min(1).max(4096),
  device: z.string().regex(/^\d{1,40}$/u),
  inode: z.string().regex(/^\d{1,40}$/u),
  byteLength: z.number().int().positive().max(MAX_PROJECT_IMAGE_STREAM_BYTES),
  mtimeNs: z.string().regex(/^\d{1,40}$/u),
  ctimeNs: z.string().regex(/^\d{1,40}$/u),
  mimeType: projectImageMimeTypeSchema,
})
export type ProjectImageStreamGrantMeta = z.infer<typeof projectImageStreamGrantMetaSchema>

const projectImageBaseShape = {
  sessionId: z.string().uuid(),
  relativePath: z.string().min(1).max(4096),
  absolutePath: z.string().min(1).max(4096).optional(),
  isExternal: z.boolean().optional(),
  sourceKind: projectPreviewSourceKindSchema.optional(),
  sourceWorktreeId: z.string().uuid().optional(),
  sourceRelativePath: z.string().min(1).max(4096).optional(),
  mimeType: projectImageMimeTypeSchema,
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  byteLength: z.number().int().positive().max(MAX_PROJECT_IMAGE_STREAM_BYTES),
  revision: z.string().min(1).max(128).optional(),
  statVersion: z.string().min(1).max(128).optional(),
  metadataOnly: z.boolean().optional(),
  mediaUrl: z
    .string()
    .regex(/^pact-media:\/\/image\/[a-f0-9-]{36}(?:\?rev=[A-Za-z0-9:._%-]{1,160})?$/u)
    .optional(),
  dataUrl: z
    .string()
    .min(1)
    .max(Math.ceil((MAX_PROJECT_IMAGE_BYTES * 4) / 3) + 128)
    .optional(),
}

export const projectImageSchema = z
  .strictObject(projectImageBaseShape)
  .refine(
    (image) => Boolean(image.metadataOnly || image.mediaUrl || image.dataUrl),
    'Project image requires mediaUrl, dataUrl, or metadataOnly.',
  )
export type ProjectImage = z.infer<typeof projectImageSchema>

export const utilityProjectImageSchema = z
  .strictObject({
    ...projectImageBaseShape,
    streamGrantMeta: projectImageStreamGrantMetaSchema.optional(),
    remoteStreamId: z.string().uuid().optional(),
  })
  .refine(
    (image) =>
      Boolean(
        image.metadataOnly ||
        image.mediaUrl ||
        image.dataUrl ||
        image.streamGrantMeta ||
        image.remoteStreamId,
      ),
    'Utility project image requires mediaUrl, dataUrl, metadataOnly, streamGrantMeta, or remoteStreamId.',
  )
export type UtilityProjectImage = z.infer<typeof utilityProjectImageSchema>

export const remoteProjectImageWireSchema = z
  .strictObject({
    ...projectImageBaseShape,
    remoteStreamId: z.string().uuid().optional(),
  })
  .refine(
    (image) => Boolean(image.metadataOnly || image.dataUrl || image.remoteStreamId),
    'Remote project image response requires dataUrl, metadataOnly, or remoteStreamId.',
  )

export const localFileRevealInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  projectId: z.string().uuid().optional(),
  worktreeId: z.string().uuid().optional(),
})
export type LocalFileRevealInput = z.infer<typeof localFileRevealInputSchema>

export const localFileRevealResultSchema = z.strictObject({
  revealed: z.literal(true),
})
export type LocalFileRevealResult = z.infer<typeof localFileRevealResultSchema>

export const localHtmlBrowserOpenInputSchema = z.strictObject({
  sessionId: z.string().uuid(),
  path: z.string().min(1).max(4096),
  projectId: z.string().uuid().optional(),
  worktreeId: z.string().uuid().optional(),
})
export type LocalHtmlBrowserOpenInput = z.infer<typeof localHtmlBrowserOpenInputSchema>

export const localHtmlBrowserOpenResultSchema = z.strictObject({
  opened: z.literal(true),
})
export type LocalHtmlBrowserOpenResult = z.infer<typeof localHtmlBrowserOpenResultSchema>

export const workspaceChangeFilePreviewSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('available'),
      changeSetId: z.string().uuid(),
      side: z.enum(['before', 'after', 'patch']),
      patchIndex: z.number().int().min(0).max(63).optional(),
      file: projectFileSchema,
      patchCount: z.number().int().min(0).max(64),
    }),
    z.strictObject({
      status: z.literal('unavailable'),
      changeSetId: z.string().uuid(),
      side: z.enum(['before', 'after', 'patch']),
      patchIndex: z.number().int().min(0).max(63).optional(),
      sessionId: z.string().uuid(),
      relativePath: z.string().min(1).max(4096),
      reason: z.enum([
        'not_recorded',
        'not_final',
        'blob_missing',
        'blob_corrupt',
        'too_large',
        'unsupported_encoding',
        'temporary_io',
      ]),
      patchCount: z.number().int().min(0).max(64),
    }),
  ])
  .refine(
    (preview) =>
      new TextEncoder().encode(JSON.stringify(preview)).byteLength <= WORKSPACE_PREVIEW_BYTES,
    'Saved preview exceeds its serialized byte limit.',
  )
export type WorkspaceChangeFilePreview = z.infer<typeof workspaceChangeFilePreviewSchema>

export const appearanceThemeSchema = z.enum(['system', 'light', 'dark'])
export type AppearanceTheme = z.infer<typeof appearanceThemeSchema>

export const windowMaterialSchema = z.enum(['system', 'solid', 'translucent'])
export type WindowMaterial = z.infer<typeof windowMaterialSchema>

export const MATERIAL_OPACITY_MIN = 70
export const MATERIAL_OPACITY_MAX = 100
export const materialOpacitySchema = z
  .number()
  .int()
  .min(MATERIAL_OPACITY_MIN)
  .max(MATERIAL_OPACITY_MAX)

export const appearanceTextSizeSchema = z.enum(['small', 'default', 'large', 'xl'])
export type AppearanceTextSize = z.infer<typeof appearanceTextSizeSchema>

export const appearanceConversationWidthSchema = z.enum(['standard', 'wide'])
export type AppearanceConversationWidth = z.infer<typeof appearanceConversationWidthSchema>

export const appearanceSettingsSchema = z.object({
  theme: appearanceThemeSchema,
  windowMaterial: windowMaterialSchema,
  materialOpacity: materialOpacitySchema,
  textSize: appearanceTextSizeSchema,
  conversationWidth: appearanceConversationWidthSchema,
  revision: z.number().int().nonnegative(),
})
export type AppearanceSettings = z.infer<typeof appearanceSettingsSchema>

export const appearanceSettingsUpdateSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    theme: appearanceThemeSchema.optional(),
    windowMaterial: windowMaterialSchema.optional(),
    materialOpacity: materialOpacitySchema.optional(),
    textSize: appearanceTextSizeSchema.optional(),
    conversationWidth: appearanceConversationWidthSchema.optional(),
  })
  .superRefine((value, context) => {
    if (
      value.theme === undefined &&
      value.windowMaterial === undefined &&
      value.materialOpacity === undefined &&
      value.textSize === undefined &&
      value.conversationWidth === undefined
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Appearance update must change at least one setting.',
      })
    }
  })
export type AppearanceSettingsUpdate = z.infer<typeof appearanceSettingsUpdateSchema>

export const appearanceSettingsResetSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
})
export type AppearanceSettingsReset = z.infer<typeof appearanceSettingsResetSchema>

export const appearanceFallbackReasonSchema = z.enum([
  'native_material_not_supported',
  'reduced_transparency',
  'high_contrast',
  'forced_colors',
  'native_material_initialization_failed',
])
export type AppearanceFallbackReason = z.infer<typeof appearanceFallbackReasonSchema>

export const appearanceEffectiveSettingsSchema = z.object({
  theme: z.enum(['light', 'dark']),
  windowMaterial: z.enum(['solid', 'translucent']),
  fallbackReason: appearanceFallbackReasonSchema.optional(),
  restartRequired: z.boolean().optional(),
  revision: z.number().int().nonnegative(),
})
export type AppearanceEffectiveSettings = z.infer<typeof appearanceEffectiveSettingsSchema>

export const appearanceSnapshotSchema = z.object({
  requested: appearanceSettingsSchema,
  effective: appearanceEffectiveSettingsSchema,
  projectionVersion: z.number().int().nonnegative(),
})
export type AppearanceSnapshot = z.infer<typeof appearanceSnapshotSchema>
