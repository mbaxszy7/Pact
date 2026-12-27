import type {
  AgentRun,
  AnchoredComment,
  ClaudePlanCheckpoint,
  CollaborationActionInput,
  CollaborationDocument,
  CollaborationInputBatchReference,
  CollaborationInputObservation,
  CollaborationLimits,
  CollaborationMarkdownNode,
  CollaborationOpenPlanFinalIntentInput,
  CollaborationOpenPlanPublishIntent,
  CollaborationRetainedPlan,
  CollaborationReviewObservation,
  CollaborationTask,
  CommentAnchor,
  CommentDraftRemoveInput,
  CommentDraftSaveInput,
  ConversationAttachmentSnapshot,
  ConversationGetInput,
  ConversationMessage,
  ConversationMessageRoute,
  ConversationPage,
  ConversationPatch,
  ConversationQueueActionInput,
  ConversationQueueEnabledInput,
  ConversationQueueReturnInput,
  ConversationQueueState,
  ConversationSnapshot,
  CreateSideChatInput,
  CreateSideChatReceipt,
  DelegateRoleResult,
  ExpectedBackgroundHandoff,
  FrozenSkillInvocation,
  PersistedSkillInvocation,
  NativeAgentContext,
  NativeBackgroundReport,
  NativeContextRebuildChunk,
  NativeContinuationState,
  NativeInitializationWitness,
  NativeProbeResult,
  NativeRebuildOperation,
  NativeRecoveredOutput,
  NormalizedAgentEvent,
  OriginCrossSession,
  OriginSideChat,
  RebuildInputRecovery,
  RoleDelegationSummary,
  RunFailureKind,
  RuntimeAgentId,
  SessionControlActionKind,
  SessionControlActionSummary,
  SessionUsageSnapshot,
  SideChatSyncMainInput,
  SideChatSyncMainReceipt,
  TerminalAttachmentSnapshot,
  WorkspaceArchiveScope,
  WorkspaceChangeSet,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import { nativeInvocationPart, universalInvocationPart } from '@pact/contracts'

import type { ConversationRepositoryHost } from './conversation-repository/context.js'
import type {
  BackgroundReportIdentity,
  BeginRoutedContinuationInput,
  BeginRunInput,
  BeginRunResult,
  CompleteAnswerMetadata,
  ConversationInputReceipt,
  ConversationInputWrite,
  EnqueueRoleDelegationInput,
  FrozenCollaborationAuthorization,
  FrozenInputBatchPage,
  HandoffBundle,
  HandoffSourceRef,
  ImageAssetRecord,
  StreamDeltaEvent,
  SubmittedRunReceiptInput,
  WorkflowInputsPage,
} from './conversation-repository/types.js'
import type { PactDrizzleDatabase } from './drizzle-database.js'
import type { nativeForkIntents } from './schema/index.js'
import type {
  CapturedCutoffRecord,
  CutoffCatalogItem,
  CutoffInlineTailResult,
  CutoffSourcePage,
  MessageOriginCutoffInfo,
  PrepareMainSyncBackResult,
  SideChatAnchorCutoffInfo,
} from './side-chat-persistence.js'

import * as forkFacts from './conversation-fork.js'
import * as collaborationQueries from './conversation-repository/collaboration-queries.js'
import { ConversationContextReader } from './conversation-repository/conversation-context-reader.js'
import { createConversationRepositoryHost } from './conversation-repository/create-host.js'
import * as crossSessionInboxQueries from './conversation-repository/cross-session-inbox-queries.js'
import {
  convergeInvalidatedParentDelegations,
  isDrainingHandedOffSuccessor,
  listLiveBackgroundDelegationRoles,
  ordinaryHandedOffLiveOwner,
} from './conversation-repository/delegation-background.js'
import * as delegationReportQueries from './conversation-repository/delegation-report-queries.js'
import * as eventStreamQueries from './conversation-repository/event-stream-queries.js'
import * as fanoutDelegationQueries from './conversation-repository/fanout-delegation-queries.js'
import * as handoffSourceQueries from './conversation-repository/handoff-source-queries.js'
import * as handoffWorkflowQueries from './conversation-repository/handoff-workflow-queries.js'
import { IncrementalTriageQueries } from './conversation-repository/incremental-triage-queries.js'
import * as mediaAndBodyQueries from './conversation-repository/media-and-body-queries.js'
import * as messageWindowQueries from './conversation-repository/message-window-queries.js'
import * as nativeControlQueries from './conversation-repository/native-control-queries.js'
import * as nativeOccupiedRecoveryQueries from './conversation-repository/native-occupied-recovery-queries.js'
import * as nativeRebuildQueries from './conversation-repository/native-rebuild-queries.js'
import * as queueAndSteerQueries from './conversation-repository/queue-and-steer-queries.js'
import { getResultDelivery } from './conversation-repository/result-delivery.js'
import * as roleDelegationLifecycleQueries from './conversation-repository/role-delegation-lifecycle-queries.js'
import * as roleDelegationQueries from './conversation-repository/role-delegation-queries.js'
import * as roleDelegationResumeQueries from './conversation-repository/role-delegation-resume-queries.js'
import * as runLifecycleQueries from './conversation-repository/run-lifecycle-queries.js'
import { TaskControlQueries } from './conversation-repository/task-control-queries.js'
import * as usageQueries from './conversation-repository/usage-queries.js'
import * as workLogAndDelegationQueries from './conversation-repository/work-log-and-delegation-queries.js'
import * as workflowPlanQueries from './conversation-repository/workflow-plan-queries.js'
import { WorkspaceWriteLeaseQueries } from './conversation-repository/workspace-write-lease-queries.js'
import { listSkillProposalSummaries } from './pact-skills-repository.js'
import {
  countRecentCrossSessionSends,
  countSessionControlActionsForRun,
  findActiveRunIdForSession,
  findSessionControlActionByCall,
  listSessionControlActionsForRuns,
  listSessionControlActionsTargetingChild,
  querySanitizedRunFailures,
  readRunRemoteRestricted,
  readRunTriggerOriginHopDepth,
  readRunTriggerOriginReadOnly,
  deleteSessionControlAction,
  recordSessionControlAction,
  updateSessionControlActionDeliveryStatus,
  resolveLeadHandoffProposalRow,
  saveLeadHandoffProposal,
  type RecordSessionControlActionInput,
  type SaveLeadHandoffProposalResult,
} from './session-control-queries.js'
import {
  readDeliveredInstructionsSha256,
  recordDeliveredInstructionsSha256,
} from './session-repository/session-role-queries.js'
import { WorkspaceArchiveRepository } from './workspace-archive-repository.js'
import { WorktreePromotionRepository } from './worktree-promotion-repository.js'

export {
  RunOperationConflictError,
  HANDOFF_SAFETY_BYTES,
  HANDOFF_READ_DEADLINE_MS,
  CommentLimitError,
  HandoffSourceUnavailableError,
  HandoffTooLargeError,
  StaleConversationCursorError,
  OversizedConversationEntityError,
  type HandoffBundle,
  type HandoffSourceRef,
  type FrozenCollaborationAuthorization,
  type FrozenInputBatchPage,
  type WorkflowInputsPage,
  type ConversationInputWrite,
  type ConversationInputReceipt,
  type CompleteAnswerMetadata,
  type ImageAssetRecord,
  type BeginRunInput,
  type BeginRunResult,
  type BeginRoutedContinuationInput,
  type EnqueueRoleDelegationInput,
  type StreamDeltaEvent,
} from './conversation-repository/types.js'

export class ConversationRepository extends ConversationContextReader {
  readonly worktreePromotions: WorktreePromotionRepository
  readonly triage: IncrementalTriageQueries
  readonly writes: WorkspaceWriteLeaseQueries
  readonly tasks: TaskControlQueries
  readonly archives: WorkspaceArchiveRepository
  constructor(database: PactDrizzleDatabase) {
    const archives = new WorkspaceArchiveRepository(database)
    super(createConversationRepositoryHost(database, archives))
    this.worktreePromotions = new WorktreePromotionRepository(database)
    this.archives = archives
    this.tasks = new TaskControlQueries(this.host)
    this.writes = new WorkspaceWriteLeaseQueries(this.host)
    this.triage = new IncrementalTriageQueries(this.host)
  }
  recoverAbandonedBodyInputs(): void {
    return mediaAndBodyQueries.recoverAbandonedBodyInputs(this.host)
  }
  nativeIssueMetadata(sessionId: string): import('@pact/contracts').SessionIssues {
    return nativeControlQueries.nativeIssueMetadata(this.host, sessionId)
  }
  nativeRunStatus(runId: string): AgentRun['status'] | undefined {
    return nativeControlQueries.nativeRunStatus(this.host, runId)
  }
  refreshNativeAttention(sessionId: string): void {
    return nativeControlQueries.refreshNativeAttention(this.host, sessionId)
  }
  initializeNativeAttention(sessionIds: string[]): void {
    return nativeControlQueries.initializeNativeAttention(this.host, sessionIds)
  }
  nativeQuitUnsettled(excludedIds: string[]): { count: number; sessionIds: string[] } {
    return nativeControlQueries.nativeQuitUnsettled(this.host, excludedIds)
  }
  imageRecord(id: string): ImageAssetRecord | undefined {
    return mediaAndBodyQueries.imageRecord(this.host, id)
  }

  beginImage(
    sessionId: string,
    clientImageId: string,
    name: string,
    ownerKey: string,
  ): ImageAssetRecord {
    return mediaAndBodyQueries.beginImage(this.host, sessionId, clientImageId, name, ownerKey)
  }

  assertImageCapacity(ownerKey: string, addedBytes: number, newIdentity = false): void {
    return mediaAndBodyQueries.assertImageCapacity(this.host, ownerKey, addedBytes, newIdentity)
  }

  advanceImage(
    ...args: [
      id: string,
      sessionId: string,
      ownerKey: string,
      expectedOffset: number,
      nextOffset: number,
    ]
  ) {
    return mediaAndBodyQueries.advanceImage(this.host, ...args)
  }

  sealImage(
    id: string,
    sessionId: string,
    ownerKey: string,
    meta: ConversationImage,
    thumbnailBytes: number,
  ): ConversationImage {
    return mediaAndBodyQueries.sealImage(this.host, id, sessionId, ownerKey, meta, thumbnailBytes)
  }

  imageStorageObjectId(id: string): string | undefined {
    return mediaAndBodyQueries.imageStorageObjectId(this.host, id)
  }

  pruneDeletedImage(id: string) {
    return mediaAndBodyQueries.pruneDeletedImage(this.host, id)
  }
  imageStorageObjectReferenced(storageObjectId: string): boolean {
    return mediaAndBodyQueries.imageStorageObjectReferenced(this.host, storageObjectId)
  }

  releaseImageAsset(
    id: string,
    sessionId: string,
    ownerKey: string,
  ): { released: boolean; deleteStorageObjectId: string | null } {
    return mediaAndBodyQueries.releaseImageAsset(this.host, id, sessionId, ownerKey)
  }

  releaseImage(id: string, sessionId: string, ownerKey: string): boolean {
    return mediaAndBodyQueries.releaseImage(this.host, id, sessionId, ownerKey)
  }

  temporaryImages(ownerKey?: string, restart = false): ImageAssetRecord[] {
    return mediaAndBodyQueries.temporaryImages(this.host, ownerKey, restart)
  }

  imagesForMessage(messageId: string, sessionId?: string): ConversationImage[] {
    return mediaAndBodyQueries.imagesForMessage(this.host, messageId, sessionId)
  }

  verifiedReturnedTerminalAttachments(
    sessionId: string,
    options: {
      returnedInputOperationId?: string | undefined
      queueReturnOperationId?: string | undefined
    },
  ): TerminalAttachmentSnapshot[] {
    const snapshots: TerminalAttachmentSnapshot[] = []
    if (options.returnedInputOperationId) {
      const verified = nativeRebuildQueries.verifyReturnedInput(
        this.host,
        options.returnedInputOperationId,
        sessionId,
      )
      snapshots.push(...verified.terminalAttachments)
    }
    if (options.queueReturnOperationId) {
      snapshots.push(
        ...queueAndSteerQueries.verifiedQueuedReturnTerminalAttachments(
          this.host,
          sessionId,
          options.queueReturnOperationId,
        ),
      )
    }
    return snapshots
  }

  verifiedReturnedConversationAttachments(
    sessionId: string,
    options: {
      returnedInputOperationId?: string | undefined
      queueReturnOperationId?: string | undefined
    },
  ): ConversationAttachmentSnapshot[] {
    const snapshots: ConversationAttachmentSnapshot[] = []
    if (options.returnedInputOperationId) {
      const verified = nativeRebuildQueries.verifyReturnedInput(
        this.host,
        options.returnedInputOperationId,
        sessionId,
      )
      snapshots.push(...verified.conversationAttachments)
    }
    if (options.queueReturnOperationId) {
      snapshots.push(
        ...queueAndSteerQueries.verifiedQueuedReturnConversationAttachments(
          this.host,
          sessionId,
          options.queueReturnOperationId,
        ),
      )
    }
    return snapshots
  }

  imageAccessible(sessionId: string, id: string, ownerKey?: string): boolean {
    return mediaAndBodyQueries.imageAccessible(this.host, sessionId, id, ownerKey)
  }

  resolveMessageImages(sessionId: string, ids: string[], ownerKey?: string): ConversationImage[] {
    return mediaAndBodyQueries.resolveMessageImages(this.host, sessionId, ids, ownerKey)
  }

  sweepConversationInputs(ownerKey?: string): void {
    return mediaAndBodyQueries.sweepConversationInputs(this.host, ownerKey)
  }

  releaseConversationInputs(ownerKey: string): void {
    return mediaAndBodyQueries.releaseConversationInputs(this.host, ownerKey)
  }

  captureCutoff(input: {
    sourceSessionId: string
    ownerKind: 'side_chat' | 'sync_main'
    ownerOperationId: string
  }): CapturedCutoffRecord {
    return mediaAndBodyQueries.captureCutoff(this.host, input)
  }

  readCutoffSource(
    input: {
      cutoffId: string
      part: 'catalog' | 'message' | 'comments' | 'comment'
      messageId?: string | undefined
      commentId?: string | undefined
      offset: number
    },
    fits?: (page: {
      offset: number
      nextOffset: number | null
      text: string
      items?: CutoffCatalogItem[]
    }) => boolean,
  ): CutoffSourcePage {
    return mediaAndBodyQueries.readCutoffSource(this.host, input, fits)
  }

  buildCutoffInlineTail(cutoffId: string, maxBytes?: number): CutoffInlineTailResult {
    return mediaAndBodyQueries.buildCutoffInlineTail(this.host, cutoffId, maxBytes)
  }

  createSideChat(
    input: CreateSideChatInput,
    options?: { resolveVisibleText?: (content: string) => string },
  ): CreateSideChatReceipt {
    return mediaAndBodyQueries.createSideChat(this.host, input, options)
  }

  readCreateSideChatReceipt(operationId: string): CreateSideChatReceipt | undefined {
    return mediaAndBodyQueries.readCreateSideChatReceipt(this.host, operationId)
  }

  prepareMainSyncBack(
    input: SideChatSyncMainInput,
    imageOwnerKey?: string,
    resolvedContent?: string,
    options?: { resolveVisibleText?: (content: string) => string },
  ): PrepareMainSyncBackResult {
    return mediaAndBodyQueries.prepareMainSyncBack(
      this.host,
      input,
      imageOwnerKey,
      resolvedContent,
      options,
    )
  }

  hasSideChatDrafts(sideChatId: string): boolean {
    return mediaAndBodyQueries.hasSideChatDrafts(this.host, sideChatId)
  }

  completeMainSyncBackReceipt(receipt: SideChatSyncMainReceipt): SideChatSyncMainReceipt {
    return mediaAndBodyQueries.completeMainSyncBackReceipt(this.host, receipt)
  }

  readSyncSideChatReceipt(operationId: string): SideChatSyncMainReceipt | undefined {
    return mediaAndBodyQueries.readSyncSideChatReceipt(this.host, operationId)
  }

  rollbackMainSyncBack(operationId: string): boolean {
    return mediaAndBodyQueries.rollbackMainSyncBack(this.host, operationId)
  }

  deliveredCutoffIds(
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedBindingGeneration?: number,
    roleId?: string,
  ): string[] {
    return mediaAndBodyQueries.deliveredCutoffIds(
      this.host,
      sessionId,
      agentId,
      expectedBindingGeneration,
      roleId,
    )
  }

  markCutoffsDelivered(
    sessionId: string,
    agentId: RuntimeAgentId,
    bindingGeneration: number,
    cutoffIds: string[],
    roleId?: string,
  ): string[] {
    return mediaAndBodyQueries.markCutoffsDelivered(
      this.host,
      sessionId,
      agentId,
      bindingGeneration,
      cutoffIds,
      roleId,
    )
  }

  workspaceDelivery(run: AgentRun) {
    return handoffWorkflowQueries.workspaceDelivery(this.host, run)
  }
  unseenWorkspaceStateEvents(
    ...args: [
      sessionId: string,
      agentId: RuntimeAgentId,
      expectedBindingGeneration?: number,
      options?: Parameters<typeof mediaAndBodyQueries.unseenWorkspaceStateEvents>[4],
    ]
  ) {
    return mediaAndBodyQueries.unseenWorkspaceStateEvents(this.host, ...args)
  }

  advanceWorkspaceSyncWatermark(
    sessionId: string,
    agentId: RuntimeAgentId,
    bindingGeneration: number,
    throughSequence: number,
    roleId?: string,
  ): boolean {
    return mediaAndBodyQueries.advanceWorkspaceSyncWatermark(
      this.host,
      sessionId,
      agentId,
      bindingGeneration,
      throughSequence,
      roleId,
    )
  }

  latestJournalSequence(sessionId: string): number | null {
    return mediaAndBodyQueries.latestJournalSequence(this.host, sessionId)
  }

  findCheckpointRestoreJournalSequence(
    sessionId: string,
    checkpointId: string,
    afterSequence: number | null,
  ): number | undefined {
    return mediaAndBodyQueries.findCheckpointRestoreJournalSequence(
      this.host,
      sessionId,
      checkpointId,
      afterSequence,
    )
  }

  evaluateCheckpointRestoreContext(input: {
    sessionId: string
    checkpoint: { kind: import('@pact/contracts').SessionCheckpointKind; runId: string | null }
    settings: import('@pact/contracts').SessionSettings
    settingsRevision: number
  }): {
    forkEligibility: import('@pact/contracts').SessionCheckpointForkEligibility
    targetAnchor: import('@pact/contracts').SessionCheckpointTargetAnchor | null
  } {
    return forkFacts.evaluateCheckpointRestoreContext(this.host.database, {
      ...input,
      sessionHasNativeWork: this.sessionHasNativeWork(input.sessionId),
    })
  }

  sideChatAnchorCutoff(sessionId: string): SideChatAnchorCutoffInfo | undefined {
    return mediaAndBodyQueries.sideChatAnchorCutoff(this.host, sessionId)
  }

  messageOriginCutoffs(
    sessionId: string,
    messageIds: readonly string[],
  ): MessageOriginCutoffInfo[] {
    return mediaAndBodyQueries.messageOriginCutoffs(this.host, sessionId, messageIds)
  }

  discardEmptySideChat(sideChatId: string): boolean {
    return mediaAndBodyQueries.discardEmptySideChat(this.host, sideChatId)
  }

  writeConversationInput(
    input: ConversationInputWrite,
    ownerKey: string,
  ): ConversationInputReceipt {
    return mediaAndBodyQueries.writeConversationInput(this.host, input, ownerKey)
  }

  ownsTemporaryConversationInput(sessionId: string, inputId: string, ownerKey: string): boolean {
    return mediaAndBodyQueries.ownsTemporaryConversationInput(
      this.host,
      sessionId,
      inputId,
      ownerKey,
    )
  }

  resolveConversationInput(
    sessionId: string,
    clientMessageId: string,
    inputId: string,
    ownerKey: string,
  ): string {
    return mediaAndBodyQueries.resolveConversationInput(
      this.host,
      sessionId,
      clientMessageId,
      inputId,
      ownerKey,
    )
  }

  consumeConversationInput(sessionId: string, inputId: string, ownerKey: string): void {
    return mediaAndBodyQueries.consumeConversationInput(this.host, sessionId, inputId, ownerKey)
  }

  selectForkSource(
    sourceSessionId: string,
    messageId: string,
    settings: import('@pact/contracts').SessionSettings,
    expectedSettingsRevision: number,
  ) {
    return mediaAndBodyQueries.selectForkSource(
      this.host,
      sourceSessionId,
      messageId,
      settings,
      expectedSettingsRevision,
    )
  }

  forkResponse(runId: string, sequence: number) {
    return mediaAndBodyQueries.forkResponse(this.host, runId, sequence)
  }

  commitFork(
    operationId: string,
    selection: forkFacts.ForkSelection,
    boundaries: Partial<Record<RuntimeAgentId, import('@pact/contracts').AgentNativeForkBoundary>>,
    fullConsent: RuntimeAgentId[],
    options?: {
      excludeJournalSequence?: number | undefined
      restoreReceipt?: forkFacts.ForkCommitRestoreReceipt | undefined
    },
  ) {
    return mediaAndBodyQueries.commitFork(
      this.host,
      operationId,
      selection,
      boundaries,
      fullConsent,
      options,
    )
  }

  forkRestoreReceipt(childSessionId: string, operationId: string) {
    return mediaAndBodyQueries.forkRestoreReceipt(this.host, childSessionId, operationId)
  }

  forkOperation(sessionId: string) {
    return mediaAndBodyQueries.forkOperation(this.host, sessionId)
  }

  forkOperationById(operationId: string) {
    return mediaAndBodyQueries.forkOperationById(this.host, operationId)
  }

  sourceHasPendingFork(sourceSessionId: string): boolean {
    return mediaAndBodyQueries.sourceHasPendingFork(this.host, sourceSessionId)
  }

  metadataPatch(
    sessionId: string,
    options: NonNullable<Parameters<ConversationRepositoryHost['metadataPatch']>[1]> = {},
  ) {
    return messageWindowQueries.metadataPatch(this.host, sessionId, options)
  }

  forkIntent(sessionId: string, operationId: string, agentId: RuntimeAgentId) {
    return mediaAndBodyQueries.forkIntent(this.host, sessionId, operationId, agentId)
  }

  updateForkIntent(
    sessionId: string,
    operationId: string,
    agentId: RuntimeAgentId,
    patch: Partial<typeof nativeForkIntents.$inferInsert>,
  ) {
    return mediaAndBodyQueries.updateForkIntent(this.host, sessionId, operationId, agentId, patch)
  }

  completeForkSide(
    sessionId: string,
    operationId: string,
    agentId: RuntimeAgentId,
    nativeSessionId: string,
    witness: import('@pact/contracts').AgentNativeForkWitness,
  ) {
    return mediaAndBodyQueries.completeForkSide(
      this.host,
      sessionId,
      operationId,
      agentId,
      nativeSessionId,
      witness,
    )
  }

  recoverForkIntents() {
    return mediaAndBodyQueries.recoverForkIntents(this.host)
  }

  sessionHasNativeWork(sessionId: string): boolean {
    return mediaAndBodyQueries.sessionHasNativeWork(this.host, sessionId)
  }

  forkActorIsCurrent(
    sessionId: string,
    operationId: string,
    agentId: RuntimeAgentId,
    executorId: string | undefined,
  ) {
    return mediaAndBodyQueries.forkActorIsCurrent(
      this.host,
      sessionId,
      operationId,
      agentId,
      executorId,
    )
  }

  read(sessionId: string): ConversationSnapshot {
    const snapshot = messageWindowQueries.read(this.host, sessionId)
    snapshot.writerActiveReadOnly = this.writes.occupiedSession(sessionId)
    return snapshot
  }

  inputBatchForMessage(
    sessionId: string,
    messageId: string,
  ): CollaborationInputBatchReference | undefined {
    return handoffSourceQueries.inputBatchForMessage(this.host, sessionId, messageId)
  }

  inputBatchForRun(runId: string): CollaborationInputBatchReference | undefined {
    return handoffSourceQueries.inputBatchForRun(this.host, runId)
  }

  recordWorkflowPlan(runId: string, plan: { nativeId: string; text: string }): void {
    return workflowPlanQueries.recordWorkflowPlan(this.host, runId, plan)
  }

  recordWorkflowPlanRetained(runId: string, evidence: CollaborationRetainedPlan): void {
    return workflowPlanQueries.recordWorkflowPlanRetained(this.host, runId, evidence)
  }

  recordWorkflowPlanUnavailable(runId: string): void {
    return workflowPlanQueries.recordWorkflowPlanUnavailable(this.host, runId)
  }

  recordOpenPlanFinalIntent(
    runId: string,
    intent: CollaborationOpenPlanFinalIntentInput,
  ): CollaborationOpenPlanPublishIntent | undefined {
    return workflowPlanQueries.recordOpenPlanFinalIntent(this.host, runId, intent)
  }

  workflowOpenPlanPublishIntents(runId: string): CollaborationOpenPlanPublishIntent[] {
    return workflowPlanQueries.workflowOpenPlanPublishIntents(this.host, runId)
  }

  readOpenPlanPublishIntentText(runId: string, callKey: string): string | undefined {
    return workflowPlanQueries.readOpenPlanPublishIntentText(this.host, runId, callKey)
  }

  workflowPlanCaptureFailed(runId: string): boolean {
    return workflowPlanQueries.workflowPlanCaptureFailed(this.host, runId)
  }

  workflowPlanSettled(runId: string): boolean {
    return workflowPlanQueries.workflowPlanSettled(this.host, runId)
  }

  workflowPlanSourceExpected(runId: string): boolean {
    return workflowPlanQueries.workflowPlanSourceExpected(this.host, runId)
  }

  workflowPlanCheckpoint(
    runId: string,
    nativeSessionId: string,
  ): { checkpoint: ClaudePlanCheckpoint; read(signal: AbortSignal): Promise<string> } | undefined {
    return workflowPlanQueries.workflowPlanCheckpoint(this.host, runId, nativeSessionId)
  }

  workflowPlanRecoveryState(
    runId: string,
  ): workflowPlanQueries.WorkflowPlanRecoveryState | undefined {
    return workflowPlanQueries.workflowPlanRecoveryState(this.host, runId)
  }

  needsWorkflowPlanRecovery(runId: string): boolean {
    return workflowPlanQueries.needsWorkflowPlanRecovery(this.host, runId)
  }

  recordWorkflowInputResult(runId: string, result: CollaborationInputObservation): void {
    return workflowPlanQueries.recordWorkflowInputResult(this.host, runId, result)
  }

  recordWorkflowReview(runId: string, result: CollaborationReviewObservation): void {
    return workflowPlanQueries.recordWorkflowReview(this.host, runId, result)
  }

  pendingWorkflowTasks(after?: { updatedAt: string; id: string }) {
    return workflowPlanQueries.pendingWorkflowTasks(this.host, after)
  }

  registerWorkflowInput(sessionId: string, messageId: string, askOnly = false): void {
    return workflowPlanQueries.registerWorkflowInput(this.host, sessionId, messageId, askOnly)
  }

  isInTaskReviewCommand(
    task: CollaborationTask | undefined,
    command: 'plan' | 'build' | 'review' | undefined,
  ): boolean {
    return workflowPlanQueries.isInTaskReviewCommand(this.host, task, command)
  }

  workflowReply(
    task: CollaborationTask,
    actor: RuntimeAgentId,
    askOnly = false,
  ): CollaborationTask {
    return workflowPlanQueries.workflowReply(this.host, task, actor, askOnly)
  }

  workflowInTaskReview(
    task: CollaborationTask,
    explicitReviewer?: RuntimeAgentId,
    explicitReviewerRole?: {
      readonly id: string
      readonly slug: string
      readonly displayName: string
      readonly agentId: RuntimeAgentId
    },
  ): CollaborationTask {
    return workflowPlanQueries.workflowInTaskReview(
      this.host,
      task,
      explicitReviewer,
      explicitReviewerRole,
    )
  }

  adoptOpenModeInputRecipient(sessionId: string, inputId: string, actor: RuntimeAgentId): void {
    return workflowPlanQueries.adoptOpenModeInputRecipient(this.host, sessionId, inputId, actor)
  }

  collaborationTurnAuthorization(runId: string): FrozenCollaborationAuthorization | undefined {
    return workflowPlanQueries.collaborationTurnAuthorization(this.host, runId)
  }

  hasRunSources(runId: string): boolean {
    return handoffSourceQueries.hasRunSources(this.host, runId)
  }

  readRunSources(
    runId: string,
    offset = 0,
    fitsTransport?: (page: handoffSourceQueries.RunSourcesIndexPage) => boolean,
  ): handoffSourceQueries.RunSourcesIndexPage {
    return handoffSourceQueries.readRunSources(
      this.host,
      runId,
      offset,
      fitsTransport,
      'current_turn',
    )
  }

  sourceDocumentAuthorized(runId: string, document: CollaborationDocument): boolean {
    return handoffSourceQueries.sourceDocumentAuthorized(this.host, runId, document)
  }

  collaborationReplyActor(
    task: CollaborationTask,
    reference?: import('@pact/contracts').ConversationSendInput['replyToDecision'],
  ): RuntimeAgentId {
    return workflowPlanQueries.collaborationReplyActor(this.host, task, reference)
  }

  readWorkflowInputs(
    runId: string,
    offset = 0,
    fitsTransport?: (page: WorkflowInputsPage) => boolean,
  ): WorkflowInputsPage {
    return handoffSourceQueries.readWorkflowInputs(this.host, runId, offset, fitsTransport)
  }

  readFrozenInputBatch(
    runId: string,
    batchId: string,
    afterOrdinal = -1,
    fitsTransport?: (page: FrozenInputBatchPage) => boolean,
  ): FrozenInputBatchPage {
    return handoffSourceQueries.readFrozenInputBatch(
      this.host,
      runId,
      batchId,
      afterOrdinal,
      fitsTransport,
    )
  }

  async readRunHandoff(runId: string, signal: AbortSignal): Promise<HandoffBundle[]> {
    return handoffSourceQueries.readRunHandoff(this.host, runId, signal)
  }

  queueState(sessionId: string): ConversationQueueState {
    return queueAndSteerQueries.queueState(this.host, sessionId)
  }

  receiveQueuedInput(
    input: import('@pact/contracts').ConversationSendInput,
    inputId: string,
    actor: RuntimeAgentId,
    ownerKey: string,
    anchorRunId?: string,
    waitingForWork = true,
    options?: {
      originSideChat?: OriginSideChat
      originCrossSession?: OriginCrossSession
      remoteRestricted?: boolean | undefined
      initialQueueState?: 'queued' | 'paused'
      initialQueueReason?: string
      initialQueueReasonCode?: 'cross_session_permission'
      initialQueueReasonKey?: string
      universalSkillInvocation?:
        | import('@pact/contracts').FrozenUniversalSkillInvocation
        | undefined
      writeLeaseWait?: import('@pact/contracts').CollaborationReceivedMetadata['writeLeaseWait']
      allowBackgroundWait?: boolean
      allowFinalizationWait?: boolean
      syncMainOperationId?: string
      targetRoleId?: string
      targetRoleSlug?: string
      terminalAttachments?: TerminalAttachmentSnapshot[]
      conversationAttachments?: ConversationAttachmentSnapshot[]
    },
  ): ConversationPatch {
    return queueAndSteerQueries.receiveQueuedInput(
      this.host,
      input,
      inputId,
      actor,
      ownerKey,
      anchorRunId,
      waitingForWork,
      options,
    )
  }

  setConversationQueueEnabled(input: ConversationQueueEnabledInput): ConversationPatch {
    return queueAndSteerQueries.setConversationQueueEnabled(this.host, input)
  }

  resumeConversationQueue(input: ConversationQueueActionInput): ConversationPatch {
    return queueAndSteerQueries.resumeConversationQueue(this.host, input)
  }

  pauseConversationQueue(
    sessionId: string,
    reason: string,
    reasonCode?: 'cross_session_permission',
    reasonKey?: string,
  ): ConversationPatch {
    return queueAndSteerQueries.pauseConversationQueue(
      this.host,
      sessionId,
      reason,
      reasonCode,
      reasonKey,
    )
  }

  armQueuedDispatchAfterStop(
    input: ConversationQueueActionInput,
    target: import('@pact/contracts').BackgroundStopTarget,
  ) {
    return queueAndSteerQueries.armQueuedDispatchAfterStop(this.host, input, target)
  }

  revokeQueuedDispatchAfterStop(
    sessionId: string,
    targetRunId: string,
    reason: string,
    reasonKey?: string,
    expectedArmedRevision?: number,
  ): ConversationPatch | undefined {
    return queueAndSteerQueries.revokeQueuedDispatchAfterStop(
      this.host,
      sessionId,
      targetRunId,
      reason,
      reasonKey,
      expectedArmedRevision,
    )
  }

  removeQueuedConversationMessage(input: ConversationQueueActionInput): ConversationPatch {
    return queueAndSteerQueries.removeQueuedConversationMessage(this.host, input)
  }

  returnQueuedConversationMessage(input: ConversationQueueReturnInput): ConversationPatch {
    return queueAndSteerQueries.returnQueuedConversationMessage(this.host, input)
  }

  nativeInputIdsForRun(runId: string): string[] {
    return queueAndSteerQueries.nativeInputIdsForRun(this.host, runId)
  }

  unresolvedSteerInputs(runId: string) {
    return queueAndSteerQueries.unresolvedSteerInputs(this.host, runId)
  }

  recordQueuedSteerConsumption(
    proof: {
      runId: string
      sessionId: string
      nativeSessionId: string
      nativeTurnId: string
      bindingGeneration: number
      executorId?: string | undefined
    },
    inputId: string,
    invocation?: PersistedSkillInvocation,
  ): ConversationPatch {
    return queueAndSteerQueries.recordQueuedSteerConsumption(this.host, proof, inputId, invocation)
  }

  queuedSteerReceipt(
    input: ConversationQueueActionInput,
    consumedByRunId?: string,
  ): ConversationPatch | undefined {
    return queueAndSteerQueries.queuedSteerReceipt(this.host, input, consumedByRunId)
  }

  prepareQueuedSteer(
    input: ConversationQueueActionInput,
    target: { runId: string; bindingGeneration: number; nativeTurnId: string; executorId?: string },
    invocation?: PersistedSkillInvocation,
  ) {
    return queueAndSteerQueries.prepareQueuedSteer(this.host, input, target, invocation)
  }

  markQueuedSteerPossiblySent(operationId: string): ConversationPatch {
    return queueAndSteerQueries.markQueuedSteerPossiblySent(this.host, operationId)
  }

  markQueuedSteerUnknown(
    operationId: string,
    reason = 'Delivery is uncertain. Resolve the original execution before continuing.',
  ): ConversationPatch {
    return queueAndSteerQueries.markQueuedSteerUnknown(this.host, operationId, reason)
  }

  markQueuedSteerRefused(
    operationId: string,
    reason = 'The provider did not accept this input. It remains queued.',
    provenNativeRejection = false,
    requeueIfPrepared = false,
  ): ConversationPatch {
    return queueAndSteerQueries.markQueuedSteerRefused(
      this.host,
      operationId,
      reason,
      provenNativeRejection,
      requeueIfPrepared,
    )
  }

  markQueuedSteerAccepted(
    operationId: string,
    skillInvocation?: PersistedSkillInvocation,
  ): ConversationPatch {
    return queueAndSteerQueries.markQueuedSteerAccepted(this.host, operationId, skillInvocation)
  }

  markQueuedSteerConsumed(
    operationId: string,
    nativeInputId: string,
    skillInvocation?: PersistedSkillInvocation,
  ): ConversationPatch {
    return queueAndSteerQueries.markQueuedSteerConsumed(
      this.host,
      operationId,
      nativeInputId,
      skillInvocation,
    )
  }

  readQueuedInputSource(
    input: Extract<ConversationGetInput, { scope: 'queued-input' }>,
  ): Extract<ConversationPage, { scope: 'queued-input' }> {
    return queueAndSteerQueries.readQueuedInputSource(this.host, input)
  }

  receivedCollaborationInput(sessionId: string, includeCancelled = false) {
    return collaborationQueries.receivedCollaborationInput(this.host, sessionId, includeCancelled)
  }

  receivedInputReceipt(
    sessionId: string,
    clientMessageId: string,
    input?: import('@pact/contracts').ConversationSendInput,
    waitingForWork = false,
    expectedActor?: RuntimeAgentId,
  ): ConversationPatch | undefined {
    return collaborationQueries.receivedInputReceipt(
      this.host,
      sessionId,
      clientMessageId,
      input,
      waitingForWork,
      expectedActor,
    )
  }

  assertDecisionInput(
    input: Pick<
      import('@pact/contracts').ConversationSendInput,
      | 'sessionId'
      | 'content'
      | 'replyToDecision'
      | 'freezeDrafts'
      | 'imageIds'
      | 'terminalAttachments'
      | 'conversationAttachments'
      | 'commentIds'
      | 'skills'
      | 'route'
      | 'returnedInputOperationId'
      | 'queueReturnOperationId'
    >,
  ): void {
    return collaborationQueries.assertDecisionInput(this.host, input)
  }

  assertTaskReplacement(
    input: Pick<import('@pact/contracts').ConversationSendInput, 'sessionId' | 'replaceTask'>,
    workflowCommand: boolean,
  ): void {
    return collaborationQueries.assertTaskReplacement(this.host, input, workflowCommand)
  }

  receiveCollaborationInput(
    input: import('@pact/contracts').ConversationSendInput,
    inputId: string,
    actor: RuntimeAgentId,
    policy: 'immediate_safe_point' | 'next_round',
    ownerKey: string,
    waitingForWork = false,
    anchorRunId?: string,
    options?: {
      originSideChat?: OriginSideChat
      syncMainOperationId?: string
      targetRoleId?: string
      targetRoleSlug?: string
      terminalAttachments?: TerminalAttachmentSnapshot[]
      conversationAttachments?: ConversationAttachmentSnapshot[]
    },
  ): ConversationPatch {
    return collaborationQueries.receiveCollaborationInput(
      this.host,
      input,
      inputId,
      actor,
      policy,
      ownerKey,
      waitingForWork,
      anchorRunId,
      options,
    )
  }

  pendingCollaborationInputs(cursor?: { createdAt: string; id: string }, limit?: number) {
    return collaborationQueries.pendingCollaborationInputs(this.host, cursor, limit)
  }

  readReceivedInput(sessionId: string) {
    return collaborationQueries.readReceivedInput(this.host, sessionId)
  }

  setReceivedInputState(
    sessionId: string,
    state: 'accepted' | 'blocked' | 'cancelled',
    receiptId?: string,
  ): ConversationPatch {
    return collaborationQueries.setReceivedInputState(this.host, sessionId, state, receiptId)
  }

  recoverCollaborationTasks(): void {
    return collaborationQueries.recoverCollaborationTasks(this.host)
  }

  collaboration(
    sessionId: string,
    runId?: string,
    _hydrate?: boolean,
  ): CollaborationTask | undefined {
    return collaborationQueries.collaboration(this.host, sessionId, runId, _hydrate)
  }

  collaborationDocumentRow(sessionId: string, ref: CollaborationDocument) {
    return collaborationQueries.collaborationDocumentRow(this.host, sessionId, ref)
  }

  collaborationCommentDocument(
    sessionId: string,
    anchor: Extract<AnchoredComment['anchor'], { type: 'message' }>,
  ): CollaborationDocument | undefined {
    return collaborationQueries.collaborationCommentDocument(this.host, sessionId, anchor)
  }

  usePlainCollaborationProjection(sessionId: string, source: CollaborationDocument): void {
    return collaborationQueries.usePlainCollaborationProjection(this.host, sessionId, source)
  }

  beginMarkdownProjection(sessionId: string, source: CollaborationDocument): void {
    return collaborationQueries.beginMarkdownProjection(this.host, sessionId, source)
  }

  recordMarkdownPage(
    sessionId: string,
    source: CollaborationDocument,
    page: {
      ordinal: number
      visibleStart: number
      visibleEnd: number
      tree: CollaborationMarkdownNode
      visibleText: string
    },
  ): void {
    return collaborationQueries.recordMarkdownPage(this.host, sessionId, source, page)
  }

  sealMarkdownProjection(sessionId: string, source: CollaborationDocument, pages: number): void {
    return collaborationQueries.sealMarkdownProjection(this.host, sessionId, source, pages)
  }

  collaborationQuote(
    sessionId: string,
    source: CollaborationDocument,
    start: number,
    end: number,
    basis: 'markdown-visible-v2' | 'plain-visible-v1' = 'markdown-visible-v2',
  ): string {
    return collaborationQueries.collaborationQuote(this.host, sessionId, source, start, end, basis)
  }

  collaborationPromptState(task: CollaborationTask): CollaborationTask {
    return collaborationQueries.collaborationPromptState(this.host, task)
  }

  assertWorkflowDispatch(runId: string): void {
    return collaborationQueries.assertWorkflowDispatch(this.host, runId)
  }

  setCollaborationState(task: CollaborationTask): ConversationPatch {
    return collaborationQueries.setCollaborationState(this.host, task)
  }

  pauseCollaboration(
    sessionId: string,
    reason: NonNullable<CollaborationTask['pauseReason']>,
  ): ConversationPatch {
    return collaborationQueries.pauseCollaboration(this.host, sessionId, reason)
  }

  reconcileCompletedCollaboration(runId: string): ConversationPatch | undefined {
    return collaborationQueries.reconcileCompletedCollaboration(this.host, runId)
  }

  workflowInputWasNotSent(run: AgentRun): boolean {
    return collaborationQueries.workflowInputWasNotSent(this.host, run)
  }

  finishCollaboration(runId: string, complete: boolean, notice?: string): void {
    return collaborationQueries.finishCollaboration(this.host, runId, complete, notice)
  }

  readPage(input: ConversationGetInput): ConversationPage {
    return messageWindowQueries.readPage(this.host, input)
  }

  message(messageId: string, sessionId: string): ConversationMessage | undefined {
    return messageWindowQueries.message(this.host, messageId, sessionId)
  }

  internalMessage(messageId: string, sessionId: string): ConversationMessage | undefined {
    return messageWindowQueries.internalMessage(this.host, messageId, sessionId)
  }

  messagePreview(messageId: string, sessionId: string, maxChars = 240): string | undefined {
    return messageWindowQueries.messagePreview(this.host, messageId, sessionId, maxChars)
  }

  readAssistantSection(input: Parameters<typeof messageWindowQueries.readAssistantSection>[1]) {
    return messageWindowQueries.readAssistantSection(this.host, input)
  }

  messageTail(messageId: string, sessionId: string, maxChars = 8_192): string | undefined {
    return fanoutDelegationQueries.messageTail(this.host, messageId, sessionId, maxChars)
  }

  messageMetadata(
    messageId: string,
    sessionId: string,
  ): { contentRevision: number; contentBytes: number; sequence: number } | undefined {
    return messageWindowQueries.messageMetadata(this.host, messageId, sessionId)
  }

  diagnostics(): {
    completeReads: number
    pageReads: number
    patches: number
    observedSessions: number
    eventTransactions: number
    streamLookups: {
      text: { queries: number; returnedRows: number }
      activity: { queries: number; returnedRows: number }
    }
  } {
    return messageWindowQueries.diagnostics(this.host)
  }

  persistedSkillInvocation(messageId: string, sessionId?: string) {
    return messageWindowQueries.skillInvocation(this.host, messageId, sessionId)
  }
  skillInvocation(messageId: string): FrozenSkillInvocation | undefined {
    return nativeInvocationPart(this.persistedSkillInvocation(messageId))
  }
  universalSkillInvocation(messageId: string) {
    return universalInvocationPart(this.persistedSkillInvocation(messageId))
  }

  submittedRunReceipt(input: SubmittedRunReceiptInput): BeginRunResult | undefined {
    return messageWindowQueries.submittedRunReceipt(this.host, input)
  }

  collaborationActionReceipt(input: CollaborationActionInput) {
    return collaborationQueries.collaborationActionReceipt(this.host, input)
  }

  prepareCollaborationAction(input: CollaborationActionInput, limits: CollaborationLimits) {
    return collaborationQueries.prepareCollaborationAction(this.host, input, limits)
  }

  cancelPreparedCollaborationAction(id: string): void {
    return collaborationQueries.cancelPreparedCollaborationAction(this.host, id)
  }

  beginRun(input: BeginRunInput): BeginRunResult {
    return runLifecycleQueries.beginRun(this.host, input)
  }

  beginRoutedContinuation(input: BeginRoutedContinuationInput): BeginRunResult {
    return runLifecycleQueries.beginRoutedContinuation(this.host, input)
  }

  pendingRoutedContinuations(scope?: WorkspaceArchiveScope): Array<{
    sessionId: string
    userMessageId: string
    agentId: RuntimeAgentId
  }> {
    return runLifecycleQueries.pendingRoutedContinuations(this.host, scope)
  }

  hasPendingRoutedContinuation(sessionId: string): boolean {
    return runLifecycleQueries.hasPendingRoutedContinuation(this.host, sessionId)
  }

  cancelPendingRoutedContinuation(sessionId: string, reason = 'user_cancelled'): ConversationPatch {
    return runLifecycleQueries.cancelPendingRoutedContinuation(this.host, sessionId, reason)
  }

  failPendingRoutedContinuation(
    sessionId: string,
    userMessageId: string,
    agentId: RuntimeAgentId,
    message: string,
  ): ConversationPatch {
    return runLifecycleQueries.failPendingRoutedContinuation(
      this.host,
      sessionId,
      userMessageId,
      agentId,
      message,
    )
  }

  runPatch(runId: string): ConversationPatch {
    return messageWindowQueries.runPatch(this.host, runId)
  }

  hasOutputUnavailable(runId: string): boolean {
    return eventStreamQueries.hasOutputUnavailable(this.host, runId)
  }

  recordNativeEffects(
    runId: string,
    state: 'not_dispatched' | 'pending' | 'settled' | 'unknown',
    reason?: string,
    handoffToRunId?: string,
  ): ConversationPatch {
    return nativeControlQueries.recordNativeEffects(this.host, runId, state, reason, handoffToRunId)
  }

  ownsNativeControl(runId: string): boolean {
    return nativeControlQueries.ownsNativeControl(this.host, runId)
  }

  delegationResumeFacts(runId: string) {
    return nativeControlQueries.delegationResumeFacts(this.host, runId)
  }

  isCurrentBackgroundCursor(runId: string): boolean {
    return nativeControlQueries.isCurrentBackgroundCursor(this.host, runId)
  }

  bindingWriteGate(...args: nativeControlQueries.BindingWriteArgs) {
    return nativeControlQueries.readBindingWriteGate(this.host, ...args)
  }

  hasUnsettledPersistentBindingWork(sessionId: string, roleId?: string): boolean {
    return nativeControlQueries.bindingWriteGate(this.host, sessionId, roleId).kind !== 'clear'
  }

  ownsBackgroundControl(runId: string): boolean {
    return nativeControlQueries.ownsBackgroundControl(this.host, runId)
  }

  ordinaryHandedOffLiveOwner(
    sessionId: string,
    parentRunId: string,
    expected?: ExpectedBackgroundHandoff,
  ): boolean {
    return ordinaryHandedOffLiveOwner(this.host, sessionId, parentRunId, expected)
  }

  isDrainingHandedOffSuccessor(
    sessionId: string,
    parentRunId: string,
    expected?: ExpectedBackgroundHandoff,
  ): boolean {
    return isDrainingHandedOffSuccessor(this.host, sessionId, parentRunId, expected)
  }

  setContinuation(
    sessionId: string,
    agentId: RuntimeAgentId,
    state: NativeContinuationState,
    reason?: string,
    generation?: number,
    failure?: { kind: RunFailureKind; message: string; action?: 'retry' | 'rebuild' | 'none' },
    roleId?: string,
  ): ConversationPatch {
    return nativeControlQueries.setContinuation(
      this.host,
      sessionId,
      agentId,
      state,
      reason,
      generation,
      failure,
      roleId,
    )
  }

  recordExecutor(runId: string, executorId: string): ConversationPatch {
    return nativeControlQueries.recordExecutor(this.host, runId, executorId)
  }

  recordDispatch(
    runId: string,
    phase: 'possibly_sent' | 'accepted' | 'rejected',
    nativeSessionId?: string,
    executorId?: string,
  ): ConversationPatch {
    return nativeControlQueries.recordDispatch(this.host, runId, phase, nativeSessionId, executorId)
  }

  recordNativeEvidence(
    result: NativeProbeResult,
    unavailableAction: 'retry' | 'rebuild' = 'rebuild',
  ): ConversationPatch {
    return nativeControlQueries.recordNativeEvidence(this.host, result, unavailableAction)
  }

  observationUnavailable(runId: string, reason: string): ConversationPatch {
    return nativeControlQueries.observationUnavailable(this.host, runId, reason)
  }

  recordOutputFailure(
    runId: string,
    failure: { kind: RunFailureKind; message: string },
  ): ConversationPatch {
    return nativeControlQueries.recordOutputFailure(this.host, runId, failure)
  }

  nativeRecoveryRun(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): AgentRun | undefined {
    return nativeControlQueries.nativeRecoveryRun(this.host, sessionId, agentId, roleId)
  }

  latestAgentRun(
    sessionId: string,
    agentId: RuntimeAgentId,
    generation?: number,
    roleId?: string,
  ): AgentRun | undefined {
    return nativeControlQueries.latestAgentRun(this.host, sessionId, agentId, generation, roleId)
  }

  hasCompleteResponse(runId: string): boolean {
    return nativeControlQueries.hasCompleteResponse(this.host, runId)
  }

  hasCompleteBackgroundReport(runId: string): boolean {
    return nativeControlQueries.hasCompleteBackgroundReport(this.host, runId)
  }

  hasCompleteOutputForSessionIssue(runId: string): boolean {
    return nativeControlQueries.hasCompleteOutputForSessionIssue(this.host, runId)
  }

  bindingHasUnsettledWork(
    sessionId: string,
    agentId: RuntimeAgentId,
    generation: number,
    roleId?: string,
  ): boolean {
    return nativeControlQueries.bindingHasUnsettledWork(
      this.host,
      sessionId,
      agentId,
      generation,
      roleId,
    )
  }

  contextPatch(sessionId: string): ConversationPatch {
    return messageWindowQueries.contextPatch(this.host, sessionId)
  }

  verifyRebuildReceipt(
    id: string,
    sessionId: string,
    agentId: RuntimeAgentId,
    expectedRunId?: string | null,
    roleId?: string,
  ): void {
    return nativeControlQueries.verifyRebuildReceipt(
      this.host,
      id,
      sessionId,
      agentId,
      expectedRunId,
      roleId,
    )
  }

  settleKnownNativeEnding(
    runId: string,
    failure?: { kind: RunFailureKind; message: string },
  ): ConversationPatch {
    return eventStreamQueries.settleKnownNativeEnding(this.host, runId, failure)
  }

  listSessionIdsWithNativeWork(limit = 128): { sessionIds: string[]; truncated: boolean } {
    return nativeControlQueries.listSessionIdsWithNativeWork(this.host, limit)
  }

  listSessionIdsWithNativeWorkPage(
    limit = 128,
    afterSessionId?: string,
  ): { sessionIds: string[]; nextCursor?: string } {
    return nativeControlQueries.listSessionIdsWithNativeWorkPage(this.host, limit, afterSessionId)
  }

  projectHasNativeWork(projectId: string): boolean {
    return nativeControlQueries.projectHasNativeWork(this.host, projectId)
  }

  recordNativeRebuildWork(
    id: string,
    executorId: string,
    nativeSessionId: string | undefined,
    state: 'unknown' | 'settled',
  ): void {
    return nativeRebuildQueries.recordNativeRebuildWork(
      this.host,
      id,
      executorId,
      nativeSessionId,
      state,
    )
  }

  recordNativeRebuildCheck(
    sessionId: string,
    agentId: RuntimeAgentId,
    expected: NativeRebuildOperation,
    expectedNativeSessionId: string | undefined,
    roleId?: string,
  ): ConversationPatch {
    return nativeRebuildQueries.recordNativeRebuildCheck(
      this.host,
      sessionId,
      agentId,
      expected,
      expectedNativeSessionId,
      roleId,
    )
  }

  nativeRebuildOperation(id: string): NativeRebuildOperation | undefined {
    return nativeRebuildQueries.nativeRebuildOperation(this.host, id)
  }

  nativeRebuildOperationRoleId(id: string): string | undefined {
    return nativeRebuildQueries.nativeRebuildOperationRoleId(this.host, id)
  }

  abandonColdUnacknowledgedRun(input: {
    sessionId: string
    runId: string
    agentId: RuntimeAgentId
    abandon: boolean
  }): ConversationPatch {
    return nativeRebuildQueries.abandonColdUnacknowledgedRun(this.host, input)
  }

  pendingNativeRebuild(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeRebuildOperation | undefined {
    return nativeRebuildQueries.pendingNativeRebuild(this.host, sessionId, agentId, roleId)
  }

  lastNativeRebuild(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeRebuildOperation | undefined {
    return nativeRebuildQueries.lastNativeRebuild(this.host, sessionId, agentId, roleId)
  }

  beginNativeRebuild(input: {
    id: string
    sessionId: string
    agentId: RuntimeAgentId
    roleId?: string
    expectedGeneration: number
    expectedRunId?: string | null
    abandon: boolean
    reservedNativeSessionId?: string
  }): ConversationPatch {
    return nativeRebuildQueries.beginNativeRebuild(this.host, input)
  }

  freezeNativeRebuildSource(
    id: string,
    chunks: NativeContextRebuildChunk[],
    sourceRevisions: ReadonlyMap<string, number>,
  ): string {
    return nativeRebuildQueries.freezeNativeRebuildSource(this.host, id, chunks, sourceRevisions)
  }

  rebuildInputRecovery(sessionId: string): RebuildInputRecovery | null {
    return nativeRebuildQueries.rebuildInputRecovery(this.host, sessionId)
  }

  readReturnedInput(
    sessionId: string,
    operationId: string,
    offset: number,
  ): Extract<ConversationPage, { scope: 'rebuild-input' }> {
    return nativeRebuildQueries.readReturnedInput(this.host, sessionId, operationId, offset)
  }

  claimReturnedInput(
    sessionId: string,
    operationId: string,
    expectedGeneration: number,
    expectedCommentsRevision: number,
  ): ConversationPatch {
    return nativeRebuildQueries.claimReturnedInput(
      this.host,
      sessionId,
      operationId,
      expectedGeneration,
      expectedCommentsRevision,
    )
  }

  discardReturnedInput(sessionId: string, operationId: string): ConversationPatch {
    return nativeRebuildQueries.discardReturnedInput(this.host, sessionId, operationId)
  }

  returnedInputRoute(sessionId: string, operationId: string): ConversationMessageRoute {
    return nativeRebuildQueries.returnedInputRoute(this.host, sessionId, operationId)
  }

  markNativeRebuildDispatched(id: string, executorId?: string): void {
    return nativeRebuildQueries.markNativeRebuildDispatched(this.host, id, executorId)
  }

  readNativeRebuildSource(id: string): NativeContextRebuildChunk[] {
    return nativeRebuildQueries.readNativeRebuildSource(this.host, id)
  }

  recordNativeRebuildIdentity(id: string, nativeSessionId: string): void {
    return nativeRebuildQueries.recordNativeRebuildIdentity(this.host, id, nativeSessionId)
  }

  failNativeRebuild(id: string, reason: string): ConversationPatch {
    return nativeRebuildQueries.failNativeRebuild(this.host, id, reason)
  }

  completeNativeRebuild(
    id: string,
    nativeSessionId: string,
    executorId?: string,
    initializationWitness?: NativeInitializationWitness,
  ): ConversationPatch {
    return nativeRebuildQueries.completeNativeRebuild(
      this.host,
      id,
      nativeSessionId,
      executorId,
      initializationWitness,
    )
  }

  saveCommentDraft(
    input:
      | CommentDraftSaveInput
      | (Omit<Extract<CommentDraftSaveInput, { mode: 'create' }>, 'anchor'> & {
          anchor: Exclude<CommentAnchor, { type: 'unavailable' }>
        }),
  ): ConversationPatch {
    return mediaAndBodyQueries.saveCommentDraft(this.host, input)
  }

  removeCommentDraft(input: CommentDraftRemoveInput): ConversationPatch {
    return mediaAndBodyQueries.removeCommentDraft(this.host, input)
  }

  comment(commentId: string): AnchoredComment | undefined {
    return mediaAndBodyQueries.comment(this.host, commentId)
  }

  commentsForMessage(messageId: string): AnchoredComment[] {
    return mediaAndBodyQueries.commentsForMessage(this.host, messageId)
  }

  readFrozenBatchInlineComments(input: {
    sessionId: string
    runId: string
    batchId: string
    maxBytes: number
    maxItems?: number | undefined
  }): Array<Pick<AnchoredComment, 'id' | 'body' | 'anchor'>> {
    return mediaAndBodyQueries.readFrozenBatchInlineComments(this.host, input)
  }

  frozenRunHandoffMessageIdsWithOriginCutoffs(runId: string, sessionId: string): string[] {
    return handoffWorkflowQueries.frozenRunHandoffMessageIdsWithOriginCutoffs(
      this.host,
      runId,
      sessionId,
    )
  }

  findRun(runId: string): AgentRun | undefined {
    return runLifecycleQueries.findRun(this.host, runId)
  }

  recordWorkspaceChanges(summary: WorkspaceChangeSet): ConversationPatch {
    return runLifecycleQueries.recordWorkspaceChanges(this.host, summary)
  }

  invalidateAcceptedCodeReviewInTx(sessionId: string, reasonKind: 'restore' | 'undo'): string[] {
    return runLifecycleQueries.invalidateAcceptedCodeReviewInTx(this.host, sessionId, reasonKind)
  }

  recordWorkspaceRestoreOutcomeInTx(
    transaction: Parameters<Parameters<PactDrizzleDatabase['transaction']>[0]>[0],
    input: {
      sessionId: string
      targetCheckpointId: string
      protectiveCheckpointId: string | null
      appliedFileCount: number
      forkedSessionId?: string | undefined
      skipCollaborationInvalidation?: boolean | undefined
    },
  ): runLifecycleQueries.WorkspaceRestoreOutcomeRecord {
    return runLifecycleQueries.recordWorkspaceRestoreOutcomeInTx(this.host, transaction, input)
  }

  createWorkspaceRestorePatch(
    sessionId: string,
    outcome: runLifecycleQueries.WorkspaceRestoreOutcomeRecord,
  ): ConversationPatch | undefined {
    return runLifecycleQueries.createWorkspaceRestorePatch(this.host, sessionId, outcome)
  }

  recordWorkspaceRestoreOutcome(input: {
    sessionId: string
    targetCheckpointId: string
    protectiveCheckpointId: string | null
    appliedFileCount: number
    forkedSessionId?: string | undefined
    extraInvalidatedRunIds?: readonly string[] | undefined
  }): ConversationPatch | undefined {
    return runLifecycleQueries.recordWorkspaceRestoreOutcome(this.host, input)
  }

  recordWorkspaceRecordingUnavailable(runId: string, reason: string): ConversationPatch {
    return runLifecycleQueries.recordWorkspaceRecordingUnavailable(this.host, runId, reason)
  }

  expireNativePermissions(): void {
    return nativeRebuildQueries.expireNativePermissions(this.host)
  }

  recordContextPermissions(
    sessionId: string,
    agentId: RuntimeAgentId,
    operationId: string,
    requests: import('@pact/contracts').NativePermissionRequest[],
    decision?: {
      permissionId: string
      decision?: 'once' | 'session' | 'deny' | 'accept' | 'decline' | 'cancel'
      source?: 'user' | 'expired' | 'aborted'
      actionId?: string
      actionKind?: 'allow' | 'decline' | 'cancel' | 'rule'
      interactionKind?: 'approval' | 'questions' | 'form' | 'url'
    },
    scope?: {
      bindingGeneration: number
      projectionAllowed: boolean
      roleId?: string
      rolePersistence?: import('@pact/contracts').RolePersistence
      sessionHasPendingInteractions?: boolean
    },
  ): ConversationPatch {
    return nativeRebuildQueries.recordContextPermissions(
      this.host,
      sessionId,
      agentId,
      operationId,
      requests,
      decision,
      scope,
    )
  }

  updateAttempt(runId: string, attemptCount: number, recovering: boolean): ConversationPatch {
    return runLifecycleQueries.updateAttempt(this.host, runId, attemptCount, recovering)
  }

  applyEvent(sessionId: string, runId: string, event: NormalizedAgentEvent): ConversationPatch {
    return eventStreamQueries.applyEvent(this.host, sessionId, runId, event)
  }

  async completeAnswer(
    runId: string,
    metadata: CompleteAnswerMetadata,
    source: (physicalSignal: AbortSignal) => AsyncIterable<string>,
    signal: AbortSignal,
    options: { archive?: boolean; bodyState?: 'complete' | 'incomplete' } = {},
  ): Promise<ConversationPatch> {
    return eventStreamQueries.completeAnswer(this.host, runId, metadata, source, signal, options)
  }

  async recordBackgroundReport(
    report: NativeBackgroundReport,
    source: (physicalSignal: AbortSignal) => AsyncIterable<string>,
    signal: AbortSignal,
  ): Promise<ConversationPatch | undefined> {
    return eventStreamQueries.recordBackgroundReport(this.host, report, source, signal)
  }

  recordBackgroundReportUnavailable(
    report: BackgroundReportIdentity,
  ): ConversationPatch | undefined {
    return eventStreamQueries.recordBackgroundReportUnavailable(this.host, report)
  }

  applyArchivedEvent(
    sessionId: string,
    runId: string,
    event: NormalizedAgentEvent,
  ): ConversationPatch {
    return eventStreamQueries.applyArchivedEvent(this.host, sessionId, runId, event)
  }

  recordNativeOutput(runId: string, output: NativeRecoveredOutput): ConversationPatch {
    return eventStreamQueries.recordNativeOutput(this.host, runId, output)
  }

  async recordNativeOutputComplete(
    runId: string,
    output: NativeRecoveredOutput,
    signal: AbortSignal,
  ): Promise<ConversationPatch> {
    return eventStreamQueries.recordNativeOutputComplete(this.host, runId, output, signal)
  }

  applyArchivedBatch(
    ...args: [sessionId: string, runId: string, events: readonly StreamDeltaEvent[]]
  ): ConversationPatch {
    return eventStreamQueries.applyArchivedBatch(this.host, ...args)
  }

  applyStreamBatch(
    ...args: [sessionId: string, runId: string, events: readonly StreamDeltaEvent[]]
  ): ConversationPatch {
    return eventStreamQueries.applyStreamBatch(this.host, ...args)
  }

  failRun(
    ...args: [
      runId: string,
      failureKind: RunFailureKind,
      failureMessage: string,
      interrupted?: boolean,
      options?: { userStopped?: boolean },
    ]
  ): ConversationPatch {
    return eventStreamQueries.failRun(this.host, ...args)
  }

  restorePreDispatchContext(runId: string): ConversationPatch | undefined {
    return eventStreamQueries.restorePreDispatchContext(this.host, runId)
  }

  recoverInterruptedRuns(): string[] {
    return eventStreamQueries.recoverInterruptedRuns(this.host)
  }

  interruptRun(runId: string, deliveryPossible?: boolean): void {
    return eventStreamQueries.interruptRun(this.host, runId, deliveryPossible)
  }

  nativeContexts(sessionId: string): NativeAgentContext[] {
    return nativeRebuildQueries.nativeContexts(this.host, sessionId)
  }

  nativeRecoveryBlocksInput(
    ...args: Parameters<ConversationRepositoryHost['nativeRecoveryBlocksInput']>
  ): boolean {
    return this.host.nativeRecoveryBlocksInput(...args)
  }

  unacknowledgedNativeRun(
    sessionId: string,
    agentId?: RuntimeAgentId,
    roleId?: string,
  ): AgentRun | undefined {
    return nativeControlQueries.unacknowledgedNativeRun(this.host, sessionId, agentId, roleId)
  }

  unsupersededWriteIssueRun(
    sessionId: string,
    agentId?: RuntimeAgentId,
    roleId?: string,
  ): AgentRun | undefined {
    return nativeControlQueries.unsupersededWriteIssueRun(this.host, sessionId, agentId, roleId)
  }

  unsettledColdNativeRun(
    sessionId: string,
    agentId?: RuntimeAgentId,
    excludePendingFanoutBatchId?: string | null,
    excludeRunIds?: readonly string[],
  ): AgentRun | undefined {
    return nativeControlQueries.unsettledColdNativeRun(
      this.host,
      sessionId,
      agentId,
      excludePendingFanoutBatchId,
      excludeRunIds,
    )
  }

  listSilentColdRecoveryCandidates(sessionId: string, limit?: number): AgentRun[] {
    return nativeControlQueries.listSilentColdRecoveryCandidates(this.host, sessionId, limit)
  }

  markNativeContextsMissing(
    sessionId: string,
    agentIds: RuntimeAgentId[],
    message = 'The saved Native Session is unavailable.',
    roleIds?: string[],
  ): ConversationPatch {
    return nativeRebuildQueries.markNativeContextsMissing(
      this.host,
      sessionId,
      agentIds,
      message,
      roleIds,
    )
  }

  invalidateMissingNativeContext(
    input: Parameters<typeof nativeRebuildQueries.invalidateMissingNativeContext>[1],
  ): ConversationPatch {
    return nativeRebuildQueries.invalidateMissingNativeContext(this.host, input)
  }

  rebindOccupiedThreadToFork(
    input: nativeOccupiedRecoveryQueries.RebindOccupiedThreadToForkInput,
  ): nativeOccupiedRecoveryQueries.RebindOccupiedThreadToForkResult {
    return nativeOccupiedRecoveryQueries.rebindOccupiedThreadToFork(this.host, input)
  }

  detachNativeContextForCarryover(
    input: nativeOccupiedRecoveryQueries.DetachNativeContextForCarryoverInput,
  ): nativeOccupiedRecoveryQueries.DetachNativeContextForCarryoverResult {
    return nativeOccupiedRecoveryQueries.detachNativeContextForCarryover(this.host, input)
  }

  returnUnsentRunInput(sessionId: string, runId: string): ConversationPatch | undefined {
    return nativeRebuildQueries.returnUnsentRunInput(this.host, sessionId, runId)
  }

  nativeContextRebuildSource(
    ...args: [
      sessionId: string,
      signal: AbortSignal,
      operationId?: string,
      sourceRevisions?: Map<string, number>,
    ]
  ): AsyncIterable<NativeContextRebuildChunk> {
    return nativeRebuildQueries.nativeContextRebuildSource(this.host, ...args)
  }

  nativeContext(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeAgentContext | undefined {
    return nativeControlQueries.nativeContext(this.host, sessionId, agentId, roleId)
  }

  getDeliveredInstructionsSha256(
    sessionId: string,
    roleId: string,
    expected?: {
      readonly bindingGeneration?: number | undefined
      readonly nativeSessionId?: string | undefined
    },
  ): string | null {
    return readDeliveredInstructionsSha256(this.host.database, sessionId, roleId, expected)
  }

  recordDeliveredInstructionsSha256(input: {
    readonly sessionId: string
    readonly roleId: string
    readonly bindingGeneration: number
    readonly nativeSessionId: string
    readonly sha256: string
  }): boolean {
    return recordDeliveredInstructionsSha256(this.host.database, input)
  }

  recordSystemMessage(
    sessionId: string,
    runId: string,
    content: string,
    eventType?: Parameters<typeof eventStreamQueries.recordSystemMessage>[4],
  ): ConversationPatch {
    return eventStreamQueries.recordSystemMessage(this.host, sessionId, runId, content, eventType)
  }

  rebuildOperations(sessionId: string) {
    return nativeRebuildQueries.rebuildOperations(this.host, sessionId)
  }

  confirmedNativeInitialization(sessionId: string, agentId: RuntimeAgentId, roleId?: string) {
    return nativeControlQueries.confirmedNativeInitialization(this.host, sessionId, agentId, roleId)
  }

  validateRoleDelegation(input: Omit<EnqueueRoleDelegationInput, 'nativeCallId'>) {
    return roleDelegationQueries.validateRoleDelegation(this.host, input)
  }
  resolveDelegationResumeForRun(
    run: Parameters<typeof roleDelegationQueries.resolveDelegationResumeForRun>[1],
  ) {
    return roleDelegationQueries.resolveDelegationResumeForRun(this.host, run)
  }

  resolveReadOnlyResumeTarget(
    params: Parameters<typeof roleDelegationQueries.resolveDelegationResumeTargetTx>[1],
  ) {
    return roleDelegationQueries.resolveDelegationResumeTargetTx(this.host.database, params)
  }
  readFailedDirectResumeSource(sessionId: string, failedRunId: string) {
    return delegationReportQueries.readFailedDirectResumeSource(this.host, sessionId, failedRunId)
  }
  recordContinuedInNewThreadFallback(runId: string, refs?: ReadonlyArray<HandoffSourceRef>) {
    return delegationReportQueries.recordContinuedInNewThreadFallback(this.host, runId, refs)
  }
  listLiveBackgroundDelegationRoles(sessionId: string) {
    return listLiveBackgroundDelegationRoles(this.host, sessionId)
  }
  enqueueRoleDelegation(input: EnqueueRoleDelegationInput): DelegateRoleResult {
    return roleDelegationQueries.enqueueRoleDelegation(this.host, input)
  }
  hasEnqueuedRoleDelegation(parentRunId: string, nativeCallId: string): boolean {
    return roleDelegationQueries.hasEnqueuedRoleDelegation(this.host, parentRunId, nativeCallId)
  }
  enqueueWakeRoleDelegation(input: Omit<EnqueueRoleDelegationInput, 'allowCompletedWake'>) {
    return roleDelegationQueries.enqueueWakeRoleDelegation(this.host, input)
  }
  cancelUnstartedDelegationsForParentRun(
    parentRunId: string,
    declineCode: import('@pact/contracts').RoleDelegationDeclineCode,
  ) {
    const cancelPatch = roleDelegationQueries.cancelUnstartedDelegationsForParentRun(
      this.host,
      parentRunId,
      declineCode,
    )
    const convergedPatch = convergeInvalidatedParentDelegations(
      this.host,
      parentRunId,
      declineCode,
      (input) => roleDelegationResumeQueries.pausePlanOnDelegationResumeFailure(this.host, input),
    )
    return convergedPatch ?? cancelPatch
  }
  listDelegationsForParentRun(parentRunId: string): RoleDelegationSummary[] {
    return roleDelegationResumeQueries.listDelegationsForParentRun(this.host, parentRunId)
  }
  listDelegationsForSession(sessionId: string, limit = 64): RoleDelegationSummary[] {
    return roleDelegationResumeQueries.listDelegationsForSession(this.host, sessionId, limit)
  }
  getResultDelivery(taskId: string) {
    return getResultDelivery(this.host.database, taskId)
  }
  getRoleDelegation(delegationId: string) {
    return roleDelegationQueries.getRoleDelegation(this.host, delegationId)
  }
  findPendingDelegationForSession(sessionId: string) {
    return roleDelegationQueries.findPendingDelegationForSession(this.host, sessionId)
  }
  hasPendingDelegationForSession(
    sessionId: string,
    options?: Parameters<typeof roleDelegationQueries.hasPendingDelegationForSession>[2],
  ): boolean {
    return roleDelegationQueries.hasPendingDelegationForSession(this.host, sessionId, options)
  }
  isDelegationBatchBreakerPaused(
    sessionId: string,
    target: {
      readonly fanoutBatchId?: string | null | undefined
      readonly delegationId?: string | undefined
    },
  ): boolean {
    return roleDelegationResumeQueries.isDelegationBatchBreakerPaused(this.host, sessionId, target)
  }
  countRootDelegationUsage(sessionId: string, rootUserMessageId: string) {
    return roleDelegationQueries.countRootDelegationUsage(this.host, sessionId, rootUserMessageId)
  }
  reconcileLeadTurnDelegations(parentRunId: string, options: { readonly planSubmitted: boolean }) {
    return roleDelegationQueries.reconcileLeadTurnDelegations(this.host, parentRunId, options)
  }
  prepareDelegationApproval(delegationId: string, isGitRepo: boolean) {
    return roleDelegationLifecycleQueries.prepareDelegationApproval(
      this.host,
      delegationId,
      isGitRepo,
    )
  }
  recordDelegationDecision(
    input: Parameters<typeof roleDelegationLifecycleQueries.recordDelegationDecision>[1],
  ) {
    return roleDelegationLifecycleQueries.recordDelegationDecision(this.host, input)
  }
  skipQueuedReadOnlyDelegation(
    input: Parameters<typeof roleDelegationLifecycleQueries.skipQueuedReadOnlyDelegation>[1],
  ) {
    return roleDelegationLifecycleQueries.skipQueuedReadOnlyDelegation(this.host, input)
  }
  revokeDelegationPolicy(input: import('@pact/contracts').RevokeDelegationPolicyInput) {
    return roleDelegationLifecycleQueries.revokeDelegationPolicy(this.host, input)
  }
  beginDelegatedSpecialistRun(
    input: Parameters<typeof roleDelegationLifecycleQueries.beginDelegatedSpecialistRun>[1],
  ) {
    return roleDelegationLifecycleQueries.beginDelegatedSpecialistRun(this.host, input)
  }
  settleDelegatedSpecialistRun(
    input: Parameters<typeof roleDelegationLifecycleQueries.settleDelegatedSpecialistRun>[1],
  ): ReturnType<typeof roleDelegationLifecycleQueries.settleDelegatedSpecialistRun> {
    return roleDelegationLifecycleQueries.settleDelegatedSpecialistRun(this.host, input)
  }

  recordDelegationRepoModifiedPaths(
    delegationId: string,
    repoModifiedPaths: readonly string[],
    repoModifiedTotalCount?: number,
    expectedSpecialistRunId?: string,
    repoModifiedPathHashes?: readonly string[],
  ) {
    return roleDelegationQueries.recordDelegationRepoModifiedPaths(
      this.host,
      delegationId,
      repoModifiedPaths,
      repoModifiedTotalCount,
      expectedSpecialistRunId,
      repoModifiedPathHashes,
    )
  }

  recordDirectReadOnlyWorkspaceModified(
    input: Parameters<typeof roleDelegationQueries.recordDirectReadOnlyWorkspaceModified>[1],
  ) {
    return roleDelegationQueries.recordDirectReadOnlyWorkspaceModified(this.host, input)
  }

  recordReadOnlyGitAuditUnavailable(
    input: Parameters<typeof roleDelegationQueries.recordReadOnlyGitAuditUnavailable>[1],
  ) {
    return roleDelegationQueries.recordReadOnlyGitAuditUnavailable(this.host, input)
  }

  beginDelegationResumeLeadRun(
    input: Parameters<typeof roleDelegationResumeQueries.beginDelegationResumeLeadRun>[1],
  ) {
    return roleDelegationResumeQueries.beginDelegationResumeLeadRun(this.host, input)
  }

  revertUnstartedDelegationResumeLeadRun(
    input: Parameters<typeof roleDelegationResumeQueries.revertUnstartedDelegationResumeLeadRun>[1],
  ) {
    return roleDelegationResumeQueries.revertUnstartedDelegationResumeLeadRun(this.host, input)
  }

  pausePlanOnDelegationResumeFailure(
    input: Parameters<typeof roleDelegationResumeQueries.pausePlanOnDelegationResumeFailure>[1],
  ) {
    return roleDelegationResumeQueries.pausePlanOnDelegationResumeFailure(this.host, input)
  }

  retryDelegationResume(input: roleDelegationResumeQueries.RetryInput) {
    return roleDelegationResumeQueries.retryDelegationResume(this.host, input)
  }

  workflowPlanHasUnansweredInput(runId: string): boolean {
    return this.host.workflowPlanHasUnansweredInput(runId)
  }

  workflowInputResult(runId: string) {
    return this.host.workflowInputResult(runId)
  }

  cancelDelegationsForStop(
    sessionId: string,
    target: roleDelegationResumeQueries.DelegationStopTarget,
  ) {
    return roleDelegationResumeQueries.cancelDelegationsForStop(this.host, sessionId, target)
  }

  listExecutableDelegations(limit = 128) {
    return roleDelegationResumeQueries.listExecutableDelegations(this.host, limit)
  }

  listExecutableDelegationCandidates(
    options?: Parameters<typeof roleDelegationResumeQueries.listExecutableDelegationCandidates>[1],
  ) {
    return roleDelegationResumeQueries.listExecutableDelegationCandidates(this.host, options)
  }

  listActiveBatchDelegationsForSession(sessionId: string, limit = 32) {
    return roleDelegationResumeQueries.listActiveBatchDelegationsForSession(
      this.host,
      sessionId,
      limit,
    )
  }

  buildDelegationMicroLedger(before: RoleDelegationSummary): string {
    return roleDelegationResumeQueries.buildDelegationMicroLedger(this.host, before)
  }

  listDelegationsForFanoutBatch(sessionId: string, fanoutBatchId: string) {
    return fanoutDelegationQueries.listDelegationsForFanoutBatch(
      this.host,
      sessionId,
      fanoutBatchId,
    )
  }

  recordDelegationClarification = (
    input: Parameters<typeof fanoutDelegationQueries.recordDelegationClarification>[1],
  ) => fanoutDelegationQueries.recordDelegationClarification(this.host, input)

  resolveDelegationClarification = (
    input: Parameters<typeof fanoutDelegationQueries.resolveDelegationClarification>[1],
  ) => fanoutDelegationQueries.resolveDelegationClarification(this.host, input)

  findLatestFanoutClarificationLeadRun = (sessionId: string, delegationId: string) =>
    fanoutDelegationQueries.findLatestFanoutClarificationLeadRun(this.host, sessionId, delegationId)

  beginFanoutClarificationLeadRun = (
    input: Parameters<typeof fanoutDelegationQueries.beginFanoutClarificationLeadRun>[1],
  ) => fanoutDelegationQueries.beginFanoutClarificationLeadRun(this.host, input)

  beginDirectFanoutSiblingRun = (
    input: Parameters<typeof fanoutDelegationQueries.beginDirectFanoutSiblingRun>[1],
  ) => fanoutDelegationQueries.beginDirectFanoutSiblingRun(this.host, input)

  listUnsettledRunsForDelegationBatch = (
    sessionId: string,
    scope: Parameters<typeof roleDelegationResumeQueries.listUnsettledRunsForDelegationBatch>[2],
  ) => roleDelegationResumeQueries.listUnsettledRunsForDelegationBatch(this.host, sessionId, scope)

  readFanoutContextCutoff = (sessionId: string, fanoutBatchId: string) =>
    fanoutDelegationQueries.readFanoutContextCutoff(this.host, sessionId, fanoutBatchId)

  saveFanoutContextCutoff = (
    input: Parameters<typeof fanoutDelegationQueries.saveFanoutContextCutoff>[1],
  ) => fanoutDelegationQueries.saveFanoutContextCutoff(this.host, input)

  readConservativeParentRunCutoff = (sessionId: string, parentRunId: string | undefined) =>
    fanoutDelegationQueries.readConservativeParentRunCutoff(this.host, sessionId, parentRunId)

  hasCommittedUserStop = (id: string) => this.host.hasCommittedUserStop(id)
  hasCommittedStop = (id: string) => this.host.hasCommittedStop(id)

  recordReadOnlyGitAuditRequired = (
    input: Parameters<typeof roleDelegationQueries.recordReadOnlyGitAuditRequired>[1],
  ) => roleDelegationQueries.recordReadOnlyGitAuditRequired(this.host, input)

  recordReadOnlyGitAuditResult = (
    input: Parameters<typeof roleDelegationQueries.recordReadOnlyGitAuditResult>[1],
  ) => roleDelegationQueries.recordReadOnlyGitAuditResult(this.host, input)

  readPersistedRunAuditEvidence = (runId: string, delegationId?: string) =>
    roleDelegationQueries.readPersistedRunAuditEvidence(this.host, runId, delegationId)

  hasDelegationsForResumeLeadRun(runId: string): boolean {
    return roleDelegationResumeQueries.hasDelegationsForResumeLeadRun(this.host, runId)
  }

  readSessionUsageSnapshot(sessionId: string): SessionUsageSnapshot {
    return usageQueries.readSessionUsageSnapshot(this.host, sessionId)
  }

  listSanitizedRunFailures(
    input: Pick<
      import('@pact/contracts').ReadPactLogsToolInput,
      'sessionId' | 'runId' | 'agentId' | 'since'
    >,
    maxItems?: number,
  ) {
    return querySanitizedRunFailures(this.host.database, input, maxItems)
  }

  findActiveRunId(sessionId: string): string | undefined {
    return findActiveRunIdForSession(this.host.database, sessionId)
  }

  findSessionControlActionByCall(
    sourceRunId: string,
    nativeCallId: string,
  ): SessionControlActionSummary | undefined {
    return findSessionControlActionByCall(this.host.database, sourceRunId, nativeCallId)
  }

  recordSessionControlAction(input: RecordSessionControlActionInput): SessionControlActionSummary {
    return recordSessionControlAction(this.host.database, input)
  }

  countSessionControlActionsForRun(sourceRunId: string, kind: SessionControlActionKind): number {
    return countSessionControlActionsForRun(this.host.database, sourceRunId, kind)
  }

  countRecentCrossSessionSends(
    sourceSessionId: string,
    targetSessionId: string,
    sinceIso: string,
  ): number {
    return countRecentCrossSessionSends(
      this.host.database,
      sourceSessionId,
      targetSessionId,
      sinceIso,
    )
  }

  readRunRemoteRestricted(runId: string): boolean {
    return readRunRemoteRestricted(this.host.database, runId)
  }

  readRunTriggerOriginHopDepth(sourceRunId: string): number {
    return readRunTriggerOriginHopDepth(this.host.database, sourceRunId)
  }

  readRunTriggerOriginReadOnly(sourceRunId: string): boolean {
    return readRunTriggerOriginReadOnly(this.host.database, sourceRunId)
  }

  listSessionControlActionsForRuns(
    sourceSessionId: string,
    runIds: readonly string[],
    limit?: number,
  ): SessionControlActionSummary[] {
    return listSessionControlActionsForRuns(this.host.database, sourceSessionId, runIds, limit)
  }

  listSessionControlActionsTargetingChild(
    sourceSessionId: string,
    targetSessionId: string,
    limit?: number,
  ): SessionControlActionSummary[] {
    return listSessionControlActionsTargetingChild(
      this.host.database,
      sourceSessionId,
      targetSessionId,
      limit,
    )
  }

  coalesceCrossSessionQueuedInput(
    params: Parameters<typeof crossSessionInboxQueries.coalesceCrossSessionQueuedInput>[1],
  ) {
    return crossSessionInboxQueries.coalesceCrossSessionQueuedInput(this.host, params)
  }

  listEligibleCallerReplyActions(
    params: Parameters<typeof crossSessionInboxQueries.listEligibleCallerReplyActions>[1],
  ) {
    return crossSessionInboxQueries.listEligibleCallerReplyActions(this.host.database, params)
  }

  closeStoppedCallerReplyActions(
    params: Parameters<typeof crossSessionInboxQueries.closeStoppedCallerReplyActions>[1],
  ): number {
    return crossSessionInboxQueries.closeStoppedCallerReplyActions(this.host.database, params)
  }

  claimCallerReplyActionTx(actionId: string): boolean {
    return crossSessionInboxQueries.claimCallerReplyActionTx(this.host.database, actionId)
  }

  updateSessionControlActionDeliveryStatus(
    actionId: string,
    deliveryStatus: NonNullable<SessionControlActionSummary['summary']['deliveryStatus']>,
  ): SessionControlActionSummary | undefined {
    return updateSessionControlActionDeliveryStatus(this.host.database, actionId, deliveryStatus)
  }
  deleteSessionControlAction(actionId: string): void {
    deleteSessionControlAction(this.host.database, actionId)
  }
  listParentSessionsTargetingChild(childSessionId: string, limit = 64): string[] {
    return crossSessionInboxQueries.listParentSessionsTargetingChild(
      this.host.database,
      childSessionId,
      limit,
    )
  }
  createSkillProposalPatch(sessionId: string): ConversationPatch {
    return this.host.createPatch(sessionId, {
      skillChangeProposals: listSkillProposalSummaries(this.host.database, sessionId),
    })
  }
  createSessionControlPatch(
    sessionId: string,
    actions: SessionControlActionSummary[],
  ): ConversationPatch {
    return this.host.createPatch(sessionId, { sessionControlActions: actions })
  }
  saveLeadHandoffProposal(input: {
    readonly sessionId: string
    readonly runId: string
    readonly nativeCallId: string
    readonly proposal: import('@pact/contracts').LeadHandoffProposal
  }): {
    readonly result: SaveLeadHandoffProposalResult
    readonly patch?: ConversationPatch | undefined
  } {
    const result = saveLeadHandoffProposal(this.host.database, input)
    if (!result.ok || result.deduplicated) {
      return { result }
    }
    const runs = [
      ...result.supersededRunIds
        .filter((id) => id !== input.runId)
        .map((id) => this.findRun(id))
        .filter((entry): entry is AgentRun => Boolean(entry)),
      this.findRun(input.runId),
    ].filter((entry): entry is AgentRun => Boolean(entry))
    return {
      result,
      patch: this.host.createPatch(input.sessionId, { runs }),
    }
  }
  resolveLeadHandoffProposal(
    input: import('@pact/contracts').ResolveLeadHandoffProposalInput,
  ): ConversationPatch {
    resolveLeadHandoffProposalRow(this.host.database, input)
    const run = this.findRun(input.runId)
    return this.host.createPatch(input.sessionId, run ? { runs: [run] } : {})
  }
  /** Runs a synchronous SQLite transaction across repositories sharing this database connection. */
  runAtomic<T>(fn: () => T): T {
    return this.host.database.transaction(() => fn())
  }
  readSessionNotificationFacts(
    sessionId: string,
    options?: workLogAndDelegationQueries.ReadSessionNotificationFactsOptions,
  ): workLogAndDelegationQueries.SessionNotificationFacts {
    return workLogAndDelegationQueries.readSessionNotificationFacts(this.host, sessionId, options)
  }
}
