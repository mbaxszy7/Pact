import type {
  AgentRun,
  AgentSpeed,
  AnchoredComment,
  CollaborationActionInput,
  CollaborationDocument,
  CollaborationInputBatchReference,
  CollaborationInputObservation,
  CollaborationOpenPlanFinalIntentInput,
  CollaborationOpenPlanPublishIntent,
  collaborationPlanSettlementSchema,
  CollaborationReplyIntentBasis,
  CollaborationRetainedPlan,
  CollaborationReviewObservation,
  CollaborationTask,
  CollaborationTurnAuthorization,
  ConversationActivityChange,
  ConversationAttachmentSnapshot,
  ConversationGetInput,
  ConversationMessage,
  ConversationMessageChange,
  ConversationObservation,
  ConversationPage,
  ConversationPatch,
  ConversationQueueState,
  NativeAgentContext,
  NativeRebuildOperation,
  NormalizedAgentEvent,
  OriginCrossSession,
  OriginSideChat,
  PendingNativeRebuild,
  RebuildInputRecovery,
  RebuildReturnedInputRecord,
  ReviewFindingsSummary,
  RunFailureKind,
  RuntimeAgentId,
  SessionForkOperation,
  SessionPermissionMode,
  TerminalAttachmentSnapshot,
  UserInformationDeclaration,
} from '@pact/contracts'
import type { ConversationImage } from '@pact/contracts/images'

import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type {
  agentRuns,
  collaborationActionReceipts,
  collaborationInputs,
  conversationBodyInputs,
  conversationInputBatches,
  conversationMessages,
  conversationQueueOperations,
  nativeAgentContexts,
  nativeRebuildOperations,
  workflowTurns,
} from '../schema/index.js'
import type { WorkspaceArchiveRepository } from '../workspace-archive-repository.js'
import type { SourceQueries } from './helpers.js'
import type { readAssistantSection } from './message-window-queries.js'
import type {
  NativeRecoveryBlockMode,
  NativeRecoveryScope,
} from './native-recovery-block-queries.js'
import type {
  BeginRunInput,
  BeginRunResult,
  ConversationInputReceipt,
  ConversationInputWrite,
  FrozenCollaborationAuthorization,
  HandoffSourceRef,
  InputBatchReference,
  PatchInput,
  SealedBodyFact,
  SubmittedRunReceiptInput,
} from './types.js'

export interface ConversationRepositoryHost {
  readonly database: PactDrizzleDatabase
  readonly archives: WorkspaceArchiveRepository
  readonly observations: Map<string, ConversationObservation>
  readonly handoffSourceAgentsCache: Map<string, RuntimeAgentId[] | null>
  completeReadCount: number
  pageReadCount: number
  patchCount: number
  eventTransactionCount: number
  readonly streamLookups: {
    text: { queries: number; returnedRows: number }
    activity: { queries: number; returnedRows: number }
  }
  readonly sourceQueries: SourceQueries

  nativeIssueMetadata(sessionId: string): import('@pact/contracts').SessionIssues
  nativeMetadataTransaction<T>(sessionId: string, work: (transaction: PactDrizzleDatabase) => T): T
  imagesForMessages(messageIds: string[]): Map<string, ConversationImage[]>
  imagesForMessage(messageId: string, sessionId?: string): ConversationImage[]
  messageImageMetadata(messageId: string): Pick<ConversationMessage, 'images'>
  resolveMessageImages(sessionId: string, ids: string[], ownerKey?: string): ConversationImage[]
  sweepConversationInputs(ownerKey?: string): void
  bodyHasText(row: typeof conversationBodyInputs.$inferSelect): boolean
  bodyInput(
    inputId: string,
    sessionId: string,
    ownerKey: string,
    allowCommitted?: boolean,
  ): typeof conversationBodyInputs.$inferSelect
  bodyCapacity(
    ownerKey: string,
    addedBytes: number,
    newIdentity?: boolean,
    addedParts?: number,
  ): void
  writeConversationInput(input: ConversationInputWrite, ownerKey: string): ConversationInputReceipt
  appendBodyPart(
    row: typeof conversationBodyInputs.$inferSelect,
    offset: number,
    text: string,
  ): ConversationInputReceipt
  readBody(
    row: typeof conversationBodyInputs.$inferSelect,
    collect: boolean,
  ): { text: string; hash: string }
  sealBody(row: typeof conversationBodyInputs.$inferSelect): ConversationInputReceipt
  forkOperation(sessionId: string): SessionForkOperation | undefined
  metadataPatch(
    sessionId: string,
    options?: {
      draftsChanged?: boolean
      fanoutBatchId?: string | undefined
      resyncMessages?: boolean
      extraRunIds?: readonly string[] | undefined
    },
  ): ConversationPatch
  sessionHasNativeWork(sessionId: string): boolean
  inputBatchForMessage(
    sessionId: string,
    messageId: string,
  ): CollaborationInputBatchReference | undefined
  inputBatchForRun(runId: string): CollaborationInputBatchReference | undefined
  userInformation(
    batch: typeof conversationInputBatches.$inferSelect,
  ):
    | { document: CollaborationDocument; declaration: UserInformationDeclaration; text: string }
    | undefined
  freezeUserInformation(
    batchId: string,
    declaration: UserInformationDeclaration,
    runId?: string,
  ): void
  freezeInputBatch(input: {
    sessionId: string
    clientMessageId: string
    commentsRevision: number
    actor: RuntimeAgentId
    taskId?: string
    runId?: string
    messageId?: string
    inputId?: string
    pendingReceiptId?: string
    preserveDraftComments?: boolean
    userInformation?: UserInformationDeclaration
    batchId?: string
    check?: () => void
  }): InputBatchReference
  freezeCollaborationAuthorization(
    task: CollaborationTask,
    runId: string,
    batch: InputBatchReference,
    userAuthority?: CollaborationTurnAuthorization['userAuthority'],
    previousTask?: CollaborationTask,
    targetedRepair?: {
      repairReviewRunId?: string
      selectedFindingIds?: string[]
      targetedRepairRef?: CollaborationDocument
    },
  ): void
  sealInputBatchSources(batchId: string, runId: string): void
  latestSteerGrant(runId: string): typeof conversationQueueOperations.$inferSelect | undefined
  documentReference(sessionId: string, id: string): CollaborationDocument
  messageDocument(
    sessionId: string,
    runId: string,
    messageId: string,
  ): CollaborationDocument | undefined
  runHasRecordedCodeChanges(sessionId: string, runId: string): boolean
  recordWorkflowPlan(runId: string, plan: { nativeId: string; text: string }): void
  recordWorkflowPlanRetained(runId: string, evidence: CollaborationRetainedPlan): void
  recordWorkflowPlanUnavailable(runId: string): void
  recordOpenPlanFinalIntent(
    runId: string,
    intent: CollaborationOpenPlanFinalIntentInput,
  ): CollaborationOpenPlanPublishIntent | undefined
  workflowOpenPlanPublishIntents(runId: string): CollaborationOpenPlanPublishIntent[]
  readOpenPlanPublishIntentText(runId: string, callKey: string): string | undefined
  projectAppliedPlanUnavailable(
    run: AgentRun,
    turn: Pick<typeof workflowTurns.$inferSelect, 'applied' | 'authorizationJson'>,
    snapshot: CollaborationTask,
  ): CollaborationTask
  workflowPlanCaptureFailed(runId: string): boolean
  workflowPlanSettlement(
    runId: string,
  ): ReturnType<typeof collaborationPlanSettlementSchema.parse> | undefined
  workflowPlanSettled(runId: string): boolean
  workflowPlanRetention(
    runId: string,
    nativeId: string | null,
  ): CollaborationRetainedPlan | undefined
  workflowPlanHasUnansweredInput(runId: string): boolean
  workflowPlanRecoveryState(
    runId: string,
  ): import('./workflow-plan-queries.js').WorkflowPlanRecoveryState | undefined
  needsWorkflowPlanRecovery(runId: string): boolean
  settleWorkflowPlan(
    task: CollaborationTask,
    run: AgentRun,
    auth: CollaborationTurnAuthorization,
    turn: typeof workflowTurns.$inferSelect,
  ): boolean
  recoverAppliedWorkflowResult(runId: string): void
  workflowInputResult(runId: string): CollaborationInputObservation | undefined
  recordWorkflowInputResult(runId: string, result: CollaborationInputObservation): void
  currentReplyIntent(
    task: CollaborationTask,
    run: AgentRun,
    auth: CollaborationTurnAuthorization,
  ): CollaborationReplyIntentBasis | undefined
  finishAskOnly(
    task: CollaborationTask,
    run: AgentRun,
    auth: CollaborationTurnAuthorization,
    nativeCompleted: boolean,
    notice?: string,
  ): void
  restoreAskCheckpoint(
    task: CollaborationTask,
    intent: CollaborationReplyIntentBasis,
    outcome: 'restored' | 'failed',
    notice?: string,
  ): void
  settleWorkflowInput(
    task: CollaborationTask,
    run: AgentRun,
    auth: CollaborationTurnAuthorization,
    turn: typeof workflowTurns.$inferSelect,
    planSettled: boolean,
  ): boolean
  workflowReviewResult(runId: string): CollaborationReviewObservation | undefined
  recordWorkflowReview(runId: string, result: CollaborationReviewObservation): void
  reviewFindingsSummary(runId: string): ReviewFindingsSummary | undefined
  readCollaborationFindingsPage(input: {
    sessionId: string
    runId: string
  }): Extract<ConversationPage, { scope: 'collaboration-findings' }>
  registerWorkflowInput(sessionId: string, messageId: string, askOnly?: boolean): void
  isInTaskReviewCommand(
    task: CollaborationTask | undefined,
    command: 'plan' | 'build' | 'review' | undefined,
  ): boolean
  collaborationTurnAuthorization(runId: string): FrozenCollaborationAuthorization | undefined
  quotedSource(
    sessionId: string,
    messageId: string,
  ): {
    sourceMessageId: string
    sourceRevision: number
    batchId: string | null
    documentsJson: string
  }
  freezeRunSources(runId: string, refs: ReadonlyArray<HandoffSourceRef>): void
  sourceDocumentAuthorized(runId: string, document: CollaborationDocument): boolean
  collaborationContextSuffix(messageId: string): string
  readRunArtifacts(
    sessionId: string,
    userMessageIds: string[],
  ): NonNullable<Extract<ConversationPage, { scope: 'messages' }>['runArtifacts']>
  receivedBodyPreview(inputId: string): string
  activePairForSession(
    sessionId: string,
    revision?: number,
  ): [RuntimeAgentId, RuntimeAgentId] | undefined
  queuedSteerDelivery(
    row: typeof collaborationInputs.$inferSelect,
  ): { run: AgentRun; operationId: string; canReleaseSlot: boolean } | undefined
  queueState(sessionId: string): ConversationQueueState
  advanceQueue(sessionId: string, reason?: string | null): void
  requireInstalledQueueReturn(sessionId: string, operationId: string): void
  consumeQueuedReturn(sessionId: string, operationId?: string): void
  readQueuedInputSource(
    input: Extract<ConversationGetInput, { scope: 'queued-input' }>,
  ): Extract<ConversationPage, { scope: 'queued-input' }>
  receivedCollaborationInput(
    sessionId: string,
    includeCancelled?: boolean,
  ): typeof collaborationInputs.$inferSelect | undefined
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
  ): void
  receiveCollaborationInput(
    input: import('@pact/contracts').ConversationSendInput,
    inputId: string,
    actor: RuntimeAgentId,
    policy: 'immediate_safe_point' | 'next_round',
    ownerKey: string,
    waitingForWork?: boolean,
    anchorRunId?: string,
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
      syncMainOperationId?: string
      targetRoleId?: string
      targetRoleSlug?: string
      terminalAttachments?: TerminalAttachmentSnapshot[]
      conversationAttachments?: ConversationAttachmentSnapshot[]
    },
  ): ConversationPatch
  readReceivedInput(
    sessionId: string,
  ): ReturnType<typeof import('./collaboration-input-queries.js').readReceivedInput>
  collaboration(
    sessionId: string,
    runId?: string,
    _hydrate?: boolean,
  ): CollaborationTask | undefined
  saveCollaborationDocument(runId: string, text: string): CollaborationDocument
  collaborationDocumentRow(
    sessionId: string,
    ref: CollaborationDocument,
  ): typeof conversationBodyInputs.$inferSelect
  collaborationCommentDocument(
    sessionId: string,
    anchor: Extract<AnchoredComment['anchor'], { type: 'message' }>,
  ): CollaborationDocument | undefined
  collaborationRawRange(
    sessionId: string,
    source: CollaborationDocument,
    start: number,
    end: number,
  ): string
  collaborationQuote(
    sessionId: string,
    source: CollaborationDocument,
    start: number,
    end: number,
    basis?: 'markdown-visible-v2' | 'plain-visible-v1',
  ): string
  collaborationDocumentText(sessionId: string, ref: CollaborationDocument): string
  storedCollaboration(task: CollaborationTask): CollaborationTask
  assertWorkflowDispatch(runId: string): void
  decodedCollaboration(state: string, _hydrate?: boolean): CollaborationTask
  withdrawInputBatch(batchId: string): boolean
  saveCollaboration(task: CollaborationTask): void
  planRevisionBasisMatches(current: CollaborationTask, next: CollaborationTask): boolean
  replaceCollaborationTask(
    task: CollaborationTask,
    input: {
      clientMessageId: string
      taskRevision: number
    },
  ): void
  collaborationReplacementProjection(
    task: CollaborationTask,
  ): NonNullable<import('@pact/contracts').CollaborationView['replacement']>
  workflowInputWasNotSent(run: AgentRun): boolean
  finishCollaboration(runId: string, complete: boolean, notice?: string): void
  internalMessage(messageId: string, sessionId: string): ConversationMessage | undefined
  readAssistantSection(
    input: Parameters<typeof readAssistantSection>[1],
  ): ReturnType<typeof readAssistantSection>
  messageChange(
    messageId: string,
    requestedMode: ConversationMessageChange['mode'],
    text?: string,
    previousRevision?: number,
  ): ConversationMessageChange
  activityChange(
    activityId: string,
    requestedMode: ConversationActivityChange['mode'],
    detail?: string,
    previousRevision?: number,
  ): ConversationActivityChange
  createPatch(sessionId: string, input?: PatchInput): ConversationPatch
  submittedRunReceipt(input: SubmittedRunReceiptInput): BeginRunResult | undefined
  actionReceiptBasis(
    task: CollaborationTask,
    next: CollaborationTask,
    handoffId: string,
  ): ReturnType<typeof import('./collaboration-action-queries.js').actionReceiptBasis>
  authorityJson(value: unknown): string
  collaborationActionProjection(task: CollaborationTask): {
    availableActions: import('@pact/contracts').CollaborationAction[]
  }
  collaborationActionReceipt(
    input: CollaborationActionInput,
  ): typeof collaborationActionReceipts.$inferSelect | undefined
  unfinishedWriteSource(
    task: CollaborationTask,
    runId: string,
    forPlanRevision?: boolean,
  ): {
    run: AgentRun
    turn: typeof workflowTurns.$inferSelect
    auth: CollaborationTurnAuthorization
    frozen: CollaborationTask
  }
  originalWriteAuthority(
    task: CollaborationTask,
    preserveLegacy?: boolean,
  ): typeof collaborationActionReceipts.$inferSelect
  originalWriteReceipt(
    task: CollaborationTask,
    source: ReturnType<ConversationRepositoryHost['unfinishedWriteSource']>,
    preserveLegacy: boolean,
    forPlanRevision?: boolean,
  ): typeof collaborationActionReceipts.$inferSelect
  cancelPreparedCollaborationAction(id: string): void
  admitCollaborationAction(
    input: BeginRunInput,
    runId: string,
    current: CollaborationTask | undefined,
  ):
    | {
        userAuthority: NonNullable<CollaborationTurnAuthorization['userAuthority']>
        repairReviewRunId?: string
        selectedFindingIds?: string[]
        targetedRepairRef?: CollaborationDocument
      }
    | undefined
  settleCollaborationAction(run: AgentRun): void
  hasPendingRoutedContinuation(sessionId: string): boolean
  cancelPendingRoutedContinuation(sessionId: string, reason?: string): ConversationPatch
  retirePendingRoute(sessionId: string, reason: string): string | undefined
  runPatch(runId: string): ConversationPatch
  ownsNativeControl(runId: string): boolean
  ownsBackgroundControl(runId: string): boolean
  mayProjectNativeBody(run: AgentRun): boolean
  nativeFact(runId: string, eventType: string, payload: object): void
  runSettingsAt(
    sessionId: string,
    agentId: RuntimeAgentId,
    revision: number,
    roleId?: string,
  ): {
    permissionMode: SessionPermissionMode
    speed: AgentSpeed
  }
  observationUnavailable(runId: string, reason: string): ConversationPatch
  isCurrentNativeCursor(run: AgentRun, context: NativeAgentContext): boolean
  latestAgentRun(
    sessionId: string,
    agentId: RuntimeAgentId,
    generation?: number,
    roleId?: string,
  ): AgentRun | undefined
  hasCompleteResponse(runId: string): boolean
  hasCompleteBackgroundReport(runId: string): boolean
  hasCompleteOutputForSessionIssue(runId: string): boolean
  hasCommittedStop(runId: string): boolean
  hasCommittedUserStop(runId: string): boolean
  bindingHasUnsettledWork(
    sessionId: string,
    agentId: RuntimeAgentId,
    generation: number,
    roleId?: string,
  ): boolean
  settleKnownNativeEnding(
    runId: string,
    failure?: { kind: RunFailureKind; message: string },
  ): ConversationPatch
  nativeRebuildOperation(id: string): NativeRebuildOperation | undefined
  pendingNativeRebuild(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeRebuildOperation | undefined
  lastNativeRebuild(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeRebuildOperation | undefined
  beginNativeRebuild(input: {
    id: string
    sessionId: string
    agentId: RuntimeAgentId
    roleId?: string
    expectedGeneration: number
    expectedRunId?: string | null
    abandon: boolean
    reservedNativeSessionId?: string
  }): ConversationPatch
  parseReturnedInput(json: string | null): RebuildReturnedInputRecord | undefined
  rebuildInputRecovery(sessionId: string): RebuildInputRecovery | null
  verifyReturnedInput(
    operationId: string,
    sessionId: string,
  ): {
    row: {
      stage: (typeof nativeRebuildOperations.$inferSelect)['stage']
      agentId: RuntimeAgentId
      roleId: string
      returnedInputJson: string | null
    }
    record: RebuildReturnedInputRecord
    message: Omit<typeof conversationMessages.$inferSelect, 'content'> & { content: string }
    batch: typeof conversationInputBatches.$inferSelect
    images: ConversationImage[]
  }
  readReturnedInput(
    sessionId: string,
    operationId: string,
    offset: number,
  ): Extract<ConversationPage, { scope: 'rebuild-input' }>
  comment(commentId: string): AnchoredComment | undefined
  findRun(runId: string): AgentRun | undefined
  commitEvents(
    sessionId: string,
    runId: string,
    events: readonly NormalizedAgentEvent[],
    archive?: boolean,
    bodyState?: 'complete' | 'incomplete',
    sealedBody?: SealedBodyFact,
  ): ConversationPatch
  nativeContexts(sessionId: string): NativeAgentContext[]
  nativeRecoveryBlocksInput(
    sessionId: string,
    mode: NativeRecoveryBlockMode,
    scope?: NativeRecoveryScope,
  ): boolean
  nativeContext(
    sessionId: string,
    agentId: RuntimeAgentId,
    roleId?: string,
  ): NativeAgentContext | undefined
  toRun(
    row: Omit<
      typeof agentRuns.$inferSelect,
      | 'handoffCursorSequence'
      | 'handoffSourceIds'
      | 'nativeInputIdsJson'
      | 'answerFormat'
      | 'automaticRecoveryRevoked'
      | 'peerProposalId'
      | 'peerProposalTargetAgentId'
      | 'peerProposalKind'
      | 'peerProposalReason'
      | 'peerProposalState'
      | 'peerProposalAcceptedMessageId'
    > & {
      responseMessageId?: string | null
      workflowTaskId?: string | null
      collaborationPlanVersion?: number | null
      steerSummaryJson?: string | null
      resumeFromDelegationId?: string | null
      resumeFromRunId?: string | null
      resumable?: number | boolean | null
    },
  ): AgentRun
  rebuildOperations(sessionId: string): PendingNativeRebuild[]
  projectNativeContext(row: typeof nativeAgentContexts.$inferSelect): NativeAgentContext
}
