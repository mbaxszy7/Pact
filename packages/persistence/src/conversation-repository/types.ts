import { and, eq, isNotNull, or, sql } from 'drizzle-orm'

import type { ConversationImage } from '@pact/contracts/images'

import {
  CONVERSATION_MARKDOWN_BYTES,
  CONVERSATION_PAGE_BYTES,
  MAX_COMMENTS_PER_MESSAGE,
  type AgentRun,
  type AnchoredComment,
  type CollaborationDocument,
  type CollaborationInputBatchReference,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type ConversationActivityChange,
  type ConversationAttachmentSnapshot,
  type ConversationMessageChange,
  type ConversationMessageRoute,
  type ConversationPatch,
  type DelegationDeliveryMode,
  type PersistedSkillInvocation,
  type HandoffCrossSessionOrigin,
  type NativeBackgroundReport,
  type NormalizedAgentEvent,
  type OriginCrossSession,
  type OriginSideChat,
  type RoleCapability,
  type RolePersistence,
  type SessionRole,
  type RuntimeAgentId,
  type ComposerSkillSelection,
  type TerminalAttachmentSnapshot,
  type TurnWriteAccess,
  type UserInformationDeclaration,
} from '@pact/contracts'

import { RunOperationConflictError } from '../conversation-errors.js'
import { steerSummarySql } from '../conversation-output-snapshots.js'
import { ordinaryReviewThread, workspaceGenerationFor } from '../live-predicates.js'
import {
  agentRuns,
  type conversationImageAssets,
  type conversationInputBatchMembers,
} from '../schema/index.js'

export { RunOperationConflictError }
export class TaskResultRangeError extends RunOperationConflictError {}

/** Read only root result identity, with bounded stack/key/scalar memory. */

export const activeRunStatuses = ['starting', 'running', 'recovering'] as const

export const INLINE_CONTENT_BYTES = CONVERSATION_MARKDOWN_BYTES

export const BODY_PREVIEW_CHARS = 2_048

export const BODY_CHUNK_CHARS = 16_000

export const MAX_OBSERVED_SESSIONS = 1_024

export const HANDOFF_PAGE_ITEMS = 25

export const HANDOFF_PAGE_BYTES = CONVERSATION_PAGE_BYTES

export const HANDOFF_SOURCE_IDS_BYTES = 512 * 1024

export const NATIVE_REBUILD_PAGE_ITEMS = 25

export const NATIVE_REBUILD_CHUNK_CHARS = 64 * 1024

export const HANDOFF_SAFETY_BYTES = 8 * 1024 * 1024

export const HANDOFF_READ_DEADLINE_MS = 10_000

export const publicRunColumns = {
  workflowTaskId: sql<
    string | null
  >`(SELECT w.task_id FROM workflow_turns w WHERE w.run_id = ${agentRuns.id})`,
  collaborationPlanVersion: sql<
    number | null
  >`(SELECT json_extract(w.state_json, '$.planReference.version') FROM workflow_turns w WHERE w.run_id = ${agentRuns.id} AND w.applied = 1 AND json_extract(w.state_json, '$.planReference.sourceRunId') = ${agentRuns.id})`,
  collaborationTaskId: agentRuns.collaborationTaskId,
  collaborationKind: agentRuns.collaborationKind,
  collaborationStage: agentRuns.collaborationStage,
  id: agentRuns.id,
  sessionId: agentRuns.sessionId,
  userMessageId: agentRuns.userMessageId,
  agentId: agentRuns.agentId,
  roleId: agentRuns.roleId,
  roleSlug: agentRuns.roleSlug,
  roleDisplayName: agentRuns.roleDisplayName,
  roleCapability: agentRuns.roleCapability,
  rolePersistence: agentRuns.rolePersistence,
  runPurpose: agentRuns.runPurpose,
  turnWriteAccess: agentRuns.turnWriteAccess,
  contextMode: agentRuns.contextMode,
  nativeThreadPersisted: agentRuns.nativeThreadPersisted,
  delegationId: agentRuns.delegationId,
  resumeFromDelegationId: sql<
    string | null
  >`(SELECT d.resume_from_delegation_id FROM role_delegations d WHERE d.id = "agent_runs"."delegation_id" AND d.session_id = "agent_runs"."session_id" AND "agent_runs"."role_id" != 'lead' AND "agent_runs"."role_id" = d.target_role_id AND "agent_runs"."agent_id" = d.target_agent_id AND "agent_runs"."role_capability" = 'read_only' AND "agent_runs"."turn_write_access" = 'read_only' AND "agent_runs"."role_persistence" = 'ephemeral_cold')`,
  resumeFromRunId: sql<
    string | null
  >`coalesce("agent_runs"."resume_from_run_id", (SELECT coalesce(d.resume_from_run_id, src.specialist_run_id) FROM role_delegations d LEFT JOIN role_delegations src ON src.id = d.resume_from_delegation_id AND src.session_id = "agent_runs"."session_id" WHERE d.id = "agent_runs"."delegation_id" AND d.session_id = "agent_runs"."session_id" AND "agent_runs"."role_id" != 'lead' AND "agent_runs"."role_id" = d.target_role_id AND "agent_runs"."agent_id" = d.target_agent_id AND "agent_runs"."role_capability" = 'read_only' AND "agent_runs"."turn_write_access" = 'read_only' AND "agent_runs"."role_persistence" = 'ephemeral_cold'))`,
  resumable: sql<number>`CASE WHEN "agent_runs"."native_thread_persisted" = 1 AND ${ordinaryReviewThread()} AND "agent_runs"."fork_source_run_id" IS NULL AND "agent_runs"."native_session_id" IS NOT NULL AND length(trim("agent_runs"."native_session_id")) > 0 AND "agent_runs"."status" = 'completed' AND "agent_runs"."control_disposition" <> 'abandoned' AND "agent_runs"."native_effects_state" = 'settled' AND "agent_runs"."role_id" IS NOT NULL AND "agent_runs"."role_id" != 'lead' AND "agent_runs"."role_capability" = 'read_only' AND "agent_runs"."turn_write_access" = 'read_only' AND "agent_runs"."role_persistence" = 'ephemeral_cold' AND "agent_runs"."collaboration_stage" IS NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = "agent_runs"."session_id" AND s.parent_session_id IS NULL) AND ("agent_runs"."delegation_id" IS NULL OR EXISTS (SELECT 1 FROM role_delegations d WHERE d.id = "agent_runs"."delegation_id" AND d.session_id = "agent_runs"."session_id" AND d.status = 'completed' AND d.specialist_run_id = "agent_runs"."id" AND d.target_role_id = "agent_runs"."role_id" AND d.target_agent_id = "agent_runs"."agent_id" AND d.capability = 'read_only' AND d.turn_write_access = 'read_only' AND d.role_persistence = 'ephemeral_cold')) THEN 1 ELSE 0 END`,
  fanoutBatchId: agentRuns.fanoutBatchId,
  status: agentRuns.status,
  attemptCount: agentRuns.attemptCount,
  settingsRevision: agentRuns.settingsRevision,
  permissionMode: agentRuns.permissionMode,
  model: agentRuns.model,
  effort: agentRuns.effort,
  speed: agentRuns.speed,
  observedSpeed: agentRuns.observedSpeed,
  speedDetail: agentRuns.speedDetail,
  nativeSessionId: agentRuns.nativeSessionId,
  nativeTurnId: agentRuns.nativeTurnId,
  forkSourceRunId: agentRuns.forkSourceRunId,
  bindingGeneration: agentRuns.bindingGeneration,
  executorId: agentRuns.executorId,
  controlDisposition: agentRuns.controlDisposition,
  dispatchPhase: agentRuns.dispatchPhase,
  nativeOutcome: agentRuns.nativeOutcome,
  responseMessageId: sql<
    string | null
  >`(SELECT id FROM conversation_messages WHERE run_id = "agent_runs"."id" AND role = 'assistant' AND is_visible = 1 ORDER BY sequence DESC LIMIT 1)`,
  // Keep the outer identity qualified inside correlated projection subqueries.
  steerSummaryJson: steerSummarySql(sql`"agent_runs"."id"`),
  nativeEffectsState: agentRuns.nativeEffectsState,
  nativeEffectsReason: agentRuns.nativeEffectsReason,
  workspaceRecordingUnavailableReason: agentRuns.workspaceRecordingUnavailableReason,
  reexecutedFromRunId: agentRuns.reexecutedFromRunId,
  reexecutionOperationId: agentRuns.reexecutionOperationId,
  failureKind: agentRuns.failureKind,
  failureMessage: agentRuns.failureMessage,
  handoffMessageCount: agentRuns.handoffMessageCount,
  leadHandoffProposalJson: agentRuns.leadHandoffProposalJson,
  leadHandoffState: agentRuns.leadHandoffState,
  workspaceGeneration: agentRuns.workspaceGeneration,
  currentWorkspaceGeneration: sql<number>`CASE WHEN ${agentRuns.workspaceChangesJson} IS NOT NULL THEN ${workspaceGenerationFor(sql`"agent_runs"."session_id"`)} END`,
  codeTrailJson: agentRuns.codeTrailJson,
  workspaceChangesJson: agentRuns.workspaceChangesJson,
  progressStepsJson: agentRuns.progressStepsJson,
  inputTokens: agentRuns.inputTokens,
  outputTokens: agentRuns.outputTokens,
  cacheReadTokens: agentRuns.cacheReadTokens,
  cacheWriteTokens: agentRuns.cacheWriteTokens,
  contextUsedTokens: agentRuns.contextUsedTokens,
  contextWindowTokens: agentRuns.contextWindowTokens,
  durationMs: agentRuns.durationMs,
  createdAt: agentRuns.createdAt,
  updatedAt: agentRuns.updatedAt,
}

export class CommentLimitError extends Error {
  constructor() {
    super(`A message can include at most ${MAX_COMMENTS_PER_MESSAGE} Comments.`)
  }
}

export const visibleWorkspaceArtifact = and(
  isNotNull(agentRuns.workspaceChangesJson),
  sql`json_extract(${agentRuns.workspaceChangesJson}, '$.fileCount') > 0`,
  or(
    sql`json_extract(${agentRuns.workspaceChangesJson}, '$.finalizedAt') IS NOT NULL`,
    eq(agentRuns.dispatchPhase, 'ended'),
  ),
)

export class HandoffSourceUnavailableError extends Error {
  constructor(message = 'The required Agent context could not be read safely.') {
    super(message)
  }
}

export class HandoffTooLargeError extends Error {
  constructor(message = 'The required Agent context is too large to send.') {
    super(message)
  }
}

export interface HandoffBundle {
  inputBatchRef?: { id: string; revision: number; memberCount: number }
  messageId: string
  sequence: number
  contentRevision: number
  digest: string
  contextVersion?: 'native_workflow_v1' | 'bounded_preview_v1'
  speaker: 'user' | 'cross_session_peer' | RuntimeAgentId
  originCrossSession?: HandoffCrossSessionOrigin
  resumableRoleSlug?: string
  resumableRunId?: string
  handledBy: RuntimeAgentId
  content: string
  comments: Array<Pick<AnchoredComment, 'id' | 'body' | 'anchor'>>
  images?: ConversationImage[]
  terminalAttachments?: TerminalAttachmentSnapshot[]
  conversationAttachments?: ConversationAttachmentSnapshot[]
}

export interface HandoffSourceRef {
  id: string
  revision: number
  digest: string
  contextVersion?: 'native_workflow_v1' | 'bounded_preview_v1'
}

export interface InputBatchReference {
  id: string
  sessionId: string
  taskId?: string
  sequence: number
  memberCount: number
  commentsRevision: number
  revision: number
}

export type FrozenCollaborationAuthorization = CollaborationTurnAuthorization

export interface FrozenInputBatchPage {
  batch: InputBatchReference
  members: Array<{
    memberId: string
    ordinal: number
    commentId: string
    revision: number
    anchorDocument: CollaborationDocument
    body: CollaborationDocument
    state: typeof conversationInputBatchMembers.$inferSelect.state
    answerResolver?: RuntimeAgentId
  }>
  hasMore: boolean
  nextOrdinal: number
  body: CollaborationDocument | undefined
  userInformation: CollaborationDocument | undefined
}

export interface WorkflowInputsPage {
  items: Array<{
    sequence: number
    messageId: string | null
    batch: CollaborationInputBatchReference
    body?: CollaborationDocument
  }>
  offset: number
  nextOffset: number | null
}

export interface RunSourcesPage {
  runId: string
  items: Array<{
    messageId: string
    revision: number
    documents: Array<{ key: string; source: CollaborationDocument }>
    inputBatchRef?: InputBatchReference
  }>
  offset: number
  nextOffset: number | null
}

export const COLLABORATION_INDEX_ITEMS = 24

export const COLLABORATION_INDEX_BYTES = 48 * 1024

export interface HandoffRow {
  id: string
  sequence: number
  role: 'user' | 'assistant' | 'system'
  contentBytes: number
  attachmentBytes: number
  contentRevision: number
  handledBy: RuntimeAgentId
}

export class StaleConversationCursorError extends Error {
  constructor() {
    super('Conversation data changed. Try again.')
  }
}

export class OversizedConversationEntityError extends Error {
  constructor(
    message = 'This saved Conversation item exceeds the 1 MiB page limit. It was not truncated.',
  ) {
    super(message)
  }
}

export type ConversationInputWrite =
  | { type: 'begin'; sessionId: string; clientMessageId: string }
  | { type: 'append'; sessionId: string; inputId: string; offset: number; text: string }
  | { type: 'seal'; sessionId: string; inputId: string }
  | { type: 'release'; sessionId: string; inputId: string }

export interface ConversationInputReceipt {
  inputId: string
  offset: number
  sealed: boolean
  bytes: number
  chars: number
}

export type CompleteAnswerMetadata = Omit<
  Extract<NormalizedAgentEvent, { type: 'text.completed' }>,
  'text'
>

export type ImageAssetRecord = typeof conversationImageAssets.$inferSelect

export type BackgroundReportIdentity = Omit<NativeBackgroundReport, 'text'>

export interface SealedBodyFact {
  version: 1
  inputId: string
  sha256: string
  bytes: number
  chars: number
}

export const BODY_PART_UNITS = 8192

export const BODY_TEMP_TTL_MS = 10 * 60 * 1000

export const BODY_APP_STORAGE_BYTES = 1024 * 1024 * 1024

export const BODY_OWNER_STORAGE_BYTES = 256 * 1024 * 1024

export const BODY_OWNER_INPUTS = 512

export const BODY_INPUT_PARTS = 8192

export const BODY_OWNER_PARTS = 32_768

export const BODY_APP_PARTS = 131_072

export const BODY_INTERNAL_READ_BYTES = 8 * 1024 * 1024

export interface BeginRunInput {
  includeReadyResults?: boolean | undefined
  assertReadyResultsFit?: (
    run: AgentRun,
    batch: CollaborationInputBatchReference,
    superseded: import('@pact/contracts').SupersededDelegations | undefined,
    reports: NonNullable<
      ReturnType<import('./incremental-triage-queries.js').IncrementalTriageQueries['claimReady']>
    >,
  ) => void
  /** Synchronous pre-commit budget check. Throwing rolls back all input and delegation writes. */
  assertSupersededDelegationsFit?: (
    facts: import('@pact/contracts').SupersededDelegations,
    batch: CollaborationInputBatchReference,
  ) => void
  userInformation?: UserInformationDeclaration | undefined
  collaborationActionReceiptId?: string | undefined
  replyToDecision?: import('@pact/contracts').ConversationSendInput['replyToDecision'] | undefined
  replaceTask?: import('@pact/contracts').ConversationSendInput['replaceTask'] | undefined
  inputBatchId?: string
  batchId?: string | undefined
  freezeDrafts?: boolean | undefined
  receivedInputId?: string | undefined
  receivedCheckoutId?: string | undefined
  expectedReceivedQueueRevision?: number | undefined
  expectedReceivedBodyInputId?: string | undefined
  collaboration?: CollaborationTask | undefined
  expectedCollaborationRevision?: number | undefined
  sessionId: string
  clientMessageId: string
  skills?: ComposerSkillSelection[] | undefined
  remoteRestricted?: boolean | undefined
  skillInvocation?: PersistedSkillInvocation | undefined
  returnedInputOperationId?: string | undefined
  queueReturnOperationId?: string | undefined
  leadHandoffRunId?: string | undefined
  content: string
  imageIds?: string[] | undefined
  imageOwnerKey?: string | undefined
  terminalAttachmentSnapshots?: TerminalAttachmentSnapshot[] | undefined
  conversationAttachmentSnapshots?: ConversationAttachmentSnapshot[] | undefined
  expectedCommentsRevision: number
  commentIds: string[]
  agentId: RuntimeAgentId
  roleId?: string | undefined
  roleSlug?: string | undefined
  roleDisplayName?: string | undefined
  roleCapability?: RoleCapability | undefined
  rolePersistence?: RolePersistence | undefined
  turnWriteAccess?: TurnWriteAccess | undefined
  independentReview?: true | undefined
  delegationId?: string | undefined
  resumeFromRunId?: string | undefined
  resendFreshFromRunId?: string | undefined
  resendSourceMessageId?: string | undefined
  fanoutBatchId?: string | undefined
  settingsRevision: number
  model: string | null
  effort: string | null
  route?: ConversationMessageRoute | { type: 'primary' } | { type: 'all' } | undefined
  sourceMessageId?: string
  preserveDraftComments?: boolean
  suggestedTitle?: string
  handoffSourceRefs?: HandoffSourceRef[]
  originSideChat?: OriginSideChat | undefined
  originCrossSession?: OriginCrossSession | undefined
  syncMainOperationId?: string | undefined
}

export interface BeginRunResult {
  supersededDelegations?: import('@pact/contracts').SupersededDelegations
  run: AgentRun
  patch: ConversationPatch
  created: boolean
}

export type SubmittedRunReceiptInput = Pick<
  BeginRunInput,
  | 'sessionId'
  | 'clientMessageId'
  | 'content'
  | 'commentIds'
  | 'expectedCommentsRevision'
  | 'skills'
  | 'route'
  | 'imageIds'
  | 'batchId'
  | 'freezeDrafts'
  | 'preserveDraftComments'
  | 'receivedInputId'
  | 'independentReview'
  | 'resumeFromRunId'
  | 'resendFreshFromRunId'
  | 'replyToDecision'
  | 'replaceTask'
  | 'userInformation'
> & {
  terminalAttachments?: ReadonlyArray<{ readonly terminalId: string }> | undefined
  terminalAttachmentSnapshots?: ReadonlyArray<{ readonly terminalId: string }> | undefined
  conversationAttachments?: ReadonlyArray<{ readonly sessionId: string }> | undefined
  conversationAttachmentSnapshots?: ReadonlyArray<{ readonly sessionId: string }> | undefined
}

export interface BeginRoutedContinuationInput {
  sessionId: string
  userMessageId: string
  agentId: RuntimeAgentId
  roleId?: string | undefined
  roleSlug?: string | undefined
  roleDisplayName?: string | undefined
  roleCapability?: RoleCapability | undefined
  rolePersistence?: RolePersistence | undefined
  turnWriteAccess?: TurnWriteAccess | undefined
  independentReview?: true | undefined
  delegationId?: string | undefined
  resumeFromRunId?: string | undefined
  resendFreshFromRunId?: string | undefined
  resendSourceMessageId?: string | undefined
  fanoutBatchId?: string | undefined
  settingsRevision: number
  model: string | null
  effort: string | null
  handoffSourceRefs?: HandoffSourceRef[]
}

export interface PatchInput {
  commentDraftReceipt?: ConversationPatch['commentDraftReceipt']
  receivedInputIds?: ConversationPatch['receivedInputIds']
  queuedInputIds?: ConversationPatch['queuedInputIds']
  messages?: ConversationMessageChange[]
  removedMessageIds?: string[]
  runs?: AgentRun[]
  activities?: ConversationActivityChange[]
  activityStates?: ConversationPatch['activityStates']
  comments?: ConversationPatch['comments']
  skillChangeProposals?: ConversationPatch['skillChangeProposals']
  sessionControlActions?: ConversationPatch['sessionControlActions']
  terminalPreStartDelegations?: ConversationPatch['terminalPreStartDelegations']
  fanoutBatchId?: string | undefined
  streamDeltaOnly?: boolean | undefined
  resync?: ConversationPatch['resync']
}

export interface EventChanges {
  snapshotMessageIds?: string[] | undefined
  removedMessageIds?: string[]
  supersededHandoffRunIds?: string[] | undefined
  message?:
    | {
        id: string
        mode: ConversationMessageChange['mode']
        text?: string
        previousRevision?: number
      }
    | undefined
  activity?:
    | {
        id: string
        mode: ConversationActivityChange['mode']
        detail?: string
        previousRevision?: number
      }
    | undefined
  activityStates: ConversationPatch['activityStates']
}

export type StreamDeltaEvent = Extract<
  NormalizedAgentEvent,
  { type: 'text.delta' | 'reasoning.summary.delta' }
>

export interface EnqueueRoleDelegationInput {
  /** Host-only target from the Lead turn's frozen roster. null means absent. */
  readonly expectedRole?: Pick<
    SessionRole,
    'id' | 'agentId' | 'capability' | 'definitionRevision'
  > | null
  readonly sessionId: string
  readonly parentRunId: string
  readonly rootUserMessageId: string
  readonly nativeCallId: string
  readonly roleSlug: string
  readonly goal: string
  readonly doneCriteria: string
  readonly brief?: string | undefined
  readonly contextRefs?: readonly string[] | undefined
  readonly suggestedPaths?: readonly string[] | undefined
  readonly deliveryMode?: DelegationDeliveryMode | undefined
  readonly resumeDelegationId?: string | undefined
  readonly forbidWriteRoles?: boolean | undefined
  readonly allowCompletedWake?: boolean | undefined
}
