import type { PactDrizzleDatabase } from '../drizzle-database.js'
import type { WorkspaceArchiveRepository } from '../workspace-archive-repository.js'
import type { ConversationRepositoryHost } from './context.js'

import * as collaborationQueries from './collaboration-queries.js'
import * as confirmedUnsentQueries from './confirmed-unsent-queries.js'
import * as eventStreamQueries from './event-stream-queries.js'
import * as handoffSourceQueries from './handoff-source-queries.js'
import * as handoffWorkflowQueries from './handoff-workflow-queries.js'
import { createSourceQueries } from './helpers.js'
import * as mediaAndBodyQueries from './media-and-body-queries.js'
import * as messageWindowQueries from './message-window-queries.js'
import * as nativeControlQueries from './native-control-queries.js'
import * as nativeRebuildQueries from './native-rebuild-queries.js'
import * as preparedInputQueries from './prepared-input-queries.js'
import * as queueAndSteerQueries from './queue-and-steer-queries.js'
import * as relayDecisionQueries from './relay-decision-queries.js'
import * as relayWorkflowSnapshotQueries from './relay-workflow-snapshot-queries.js'
import * as reviewFindingsQueries from './review-findings-queries.js'
import * as runLifecycleQueries from './run-lifecycle-queries.js'
import * as schedulingQueries from './scheduling-queries.js'
import * as workflowPlanQueries from './workflow-plan-queries.js'

export function createConversationRepositoryHost(
  database: PactDrizzleDatabase,
  archives: WorkspaceArchiveRepository,
): ConversationRepositoryHost {
  const host: ConversationRepositoryHost = {
    database,
    archives,
    schedulingListeners: new Set(),
    schedulingRecoveryEpoch: undefined,
    observations: new Map(),
    handoffSourceAgentsCache: new Map(),
    completeReadCount: 0,
    pageReadCount: 0,
    patchCount: 0,
    eventTransactionCount: 0,
    streamLookups: {
      text: { queries: 0, returnedRows: 0 },
      activity: { queries: 0, returnedRows: 0 },
    },
    sourceQueries: createSourceQueries(database),
    recordSchedulingRecoveryOrigin: (...args) =>
      schedulingQueries.recordSchedulingRecoveryOrigin(host, ...args),
    refreshSchedulingRecoveryFacts: (...args) =>
      schedulingQueries.refreshSchedulingRecoveryFacts(host, ...args),
    cancelSchedulingRecoveryFaults: (...args) =>
      schedulingQueries.cancelSchedulingRecoveryFaults(host, ...args),
    schedulingChanged: (...args) => schedulingQueries.schedulingChanged(host, ...args),
    recordSchedulingBusinessActivity: (...args) =>
      schedulingQueries.recordSchedulingBusinessActivity(host, ...args),
    schedulingSettings: (...args) => schedulingQueries.schedulingSettings(host, ...args),
    schedulingConfigurationGeneration: (...args) =>
      schedulingQueries.schedulingConfigurationGeneration(host, ...args),
    nativeIssueMetadata: (...args) => nativeControlQueries.nativeIssueMetadata(host, ...args),
    nativeMetadataTransaction: (...args) =>
      nativeControlQueries.nativeMetadataTransaction(host, ...args),
    imagesForMessages: (...args) => mediaAndBodyQueries.imagesForMessages(host, ...args),
    imagesForMessage: (...args) => mediaAndBodyQueries.imagesForMessage(host, ...args),
    messageImageMetadata: (...args) => mediaAndBodyQueries.messageImageMetadata(host, ...args),
    resolveMessageImages: (...args) => mediaAndBodyQueries.resolveMessageImages(host, ...args),
    sweepConversationInputs: (...args) =>
      mediaAndBodyQueries.sweepConversationInputs(host, ...args),
    bodyHasText: (...args) => mediaAndBodyQueries.bodyHasText(host, ...args),
    bodyInput: (...args) => mediaAndBodyQueries.bodyInput(host, ...args),
    bodyCapacity: (...args) => mediaAndBodyQueries.bodyCapacity(host, ...args),
    writeConversationInput: (...args) => mediaAndBodyQueries.writeConversationInput(host, ...args),
    appendBodyPart: (...args) => mediaAndBodyQueries.appendBodyPart(host, ...args),
    readBody: (...args) => mediaAndBodyQueries.readBody(host, ...args),
    sealBody: (...args) => mediaAndBodyQueries.sealBody(host, ...args),
    forkOperation: (...args) => mediaAndBodyQueries.forkOperation(host, ...args),
    metadataPatch: (...args) => messageWindowQueries.metadataPatch(host, ...args),
    sessionHasNativeWork: (...args) => mediaAndBodyQueries.sessionHasNativeWork(host, ...args),
    inputBatchForMessage: (...args) => handoffSourceQueries.inputBatchForMessage(host, ...args),
    inputBatchForRun: (...args) => handoffSourceQueries.inputBatchForRun(host, ...args),
    preparedInputSources: (...args) => preparedInputQueries.preparedInputSources(host, ...args),
    userInformation: (...args) => preparedInputQueries.userInformation(host, ...args),
    freezeUserInformation: (...args) => preparedInputQueries.freezeUserInformation(host, ...args),
    preparedInputHandoff: (...args) => preparedInputQueries.preparedInputHandoff(host, ...args),
    preparedSourceText: (...args) => preparedInputQueries.preparedSourceText(host, ...args),
    preparedInformation: (...args) => preparedInputQueries.preparedInformation(host, ...args),
    writePreparedInformation: (...args) =>
      preparedInputQueries.writePreparedInformation(host, ...args),
    supersedePausedPreparedInput: (...args) =>
      preparedInputQueries.supersedePausedPreparedInput(host, ...args),
    preparedExecutionFacts: (...args) => preparedInputQueries.preparedExecutionFacts(host, ...args),
    readPreparedInput: (...args) => preparedInputQueries.readPreparedInput(host, ...args),
    isCancelledPreparedInformation: (...args) =>
      preparedInputQueries.isCancelledPreparedInformation(host, ...args),
    closeCancelledPreparedInformation: (...args) =>
      preparedInputQueries.closeCancelledPreparedInformation(host, ...args),
    restorePreparedInformationDrafts: (...args) =>
      preparedInputQueries.restorePreparedInformationDrafts(host, ...args),
    preparedOriginalRequest: (...args) =>
      preparedInputQueries.preparedOriginalRequest(host, ...args),
    cancelPreparedInputDispatch: (...args) =>
      preparedInputQueries.cancelPreparedInputDispatch(host, ...args),
    preparedInputRecipient: (...args) => preparedInputQueries.preparedInputRecipient(host, ...args),
    preparedInitialTaskRoles: (...args) =>
      preparedInputQueries.preparedInitialTaskRoles(host, ...args),
    admittedPreparedInputSelection: (...args) =>
      preparedInputQueries.admittedPreparedInputSelection(host, ...args),
    finalizePreparedInputDispatch: (...args) =>
      preparedInputQueries.finalizePreparedInputDispatch(host, ...args),
    freezeInputBatch: (...args) => handoffSourceQueries.freezeInputBatch(host, ...args),
    freezeCollaborationAuthorization: (...args) =>
      handoffSourceQueries.freezeCollaborationAuthorization(host, ...args),
    sealInputBatchSources: (...args) => handoffSourceQueries.sealInputBatchSources(host, ...args),
    latestSteerGrant: (...args) => handoffSourceQueries.latestSteerGrant(host, ...args),
    documentReference: (...args) => handoffSourceQueries.documentReference(host, ...args),
    messageDocument: (...args) => handoffSourceQueries.messageDocument(host, ...args),
    runHasRecordedCodeChanges: (...args) =>
      handoffSourceQueries.runHasRecordedCodeChanges(host, ...args),
    recordWorkflowPlan: (...args) => workflowPlanQueries.recordWorkflowPlan(host, ...args),
    recordWorkflowPlanRetained: (...args) =>
      workflowPlanQueries.recordWorkflowPlanRetained(host, ...args),
    recordWorkflowPlanUnavailable: (...args) =>
      workflowPlanQueries.recordWorkflowPlanUnavailable(host, ...args),
    recordOpenPlanFinalIntent: (...args) =>
      workflowPlanQueries.recordOpenPlanFinalIntent(host, ...args),
    workflowOpenPlanPublishIntents: (...args) =>
      workflowPlanQueries.workflowOpenPlanPublishIntents(host, ...args),
    readOpenPlanPublishIntentText: (...args) =>
      workflowPlanQueries.readOpenPlanPublishIntentText(host, ...args),
    projectAppliedPlanUnavailable: (...args) =>
      workflowPlanQueries.projectAppliedPlanUnavailable(host, ...args),
    workflowPlanCaptureFailed: (...args) =>
      workflowPlanQueries.workflowPlanCaptureFailed(host, ...args),
    workflowPlanSettlement: (...args) => workflowPlanQueries.workflowPlanSettlement(host, ...args),
    workflowPlanSettled: (...args) => workflowPlanQueries.workflowPlanSettled(host, ...args),
    workflowPlanRetention: (...args) => workflowPlanQueries.workflowPlanRetention(host, ...args),
    workflowPlanHasUnansweredInput: (...args) =>
      workflowPlanQueries.workflowPlanHasUnansweredInput(host, ...args),
    workflowPlanRecoveryState: (...args) =>
      workflowPlanQueries.workflowPlanRecoveryState(host, ...args),
    needsWorkflowPlanRecovery: (...args) =>
      workflowPlanQueries.needsWorkflowPlanRecovery(host, ...args),
    settleWorkflowPlan: (...args) => workflowPlanQueries.settleWorkflowPlan(host, ...args),
    recoverAppliedWorkflowResult: (...args) =>
      workflowPlanQueries.recoverAppliedWorkflowResult(host, ...args),
    workflowInputResult: (...args) => workflowPlanQueries.workflowInputResult(host, ...args),
    recordWorkflowInputResult: (...args) =>
      workflowPlanQueries.recordWorkflowInputResult(host, ...args),
    currentReplyIntent: (...args) => workflowPlanQueries.currentReplyIntent(host, ...args),
    finishAskOnly: (...args) => workflowPlanQueries.finishAskOnly(host, ...args),
    restoreAskCheckpoint: (...args) => workflowPlanQueries.restoreAskCheckpoint(host, ...args),
    settleWorkflowInput: (...args) => workflowPlanQueries.settleWorkflowInput(host, ...args),
    workflowReviewResult: (...args) => workflowPlanQueries.workflowReviewResult(host, ...args),
    recordWorkflowReview: (...args) => workflowPlanQueries.recordWorkflowReview(host, ...args),
    reviewFindingsSummary: (...args) => reviewFindingsQueries.reviewFindingsSummary(host, ...args),
    readCollaborationFindingsPage: (...args) =>
      reviewFindingsQueries.readCollaborationFindingsPage(host, ...args),
    registerWorkflowInput: (...args) => workflowPlanQueries.registerWorkflowInput(host, ...args),
    isInTaskReviewCommand: (...args) => workflowPlanQueries.isInTaskReviewCommand(host, ...args),
    collaborationTurnAuthorization: (...args) =>
      workflowPlanQueries.collaborationTurnAuthorization(host, ...args),
    quotedSource: (...args) => handoffSourceQueries.quotedSource(host, ...args),
    freezeRunSources: (...args) => handoffSourceQueries.freezeRunSources(host, ...args),
    sourceDocumentAuthorized: (...args) =>
      handoffSourceQueries.sourceDocumentAuthorized(host, ...args),
    collaborationContextSuffix: (...args) =>
      handoffSourceQueries.collaborationContextSuffix(host, ...args),
    readRunArtifacts: (...args) => handoffSourceQueries.readRunArtifacts(host, ...args),
    receivedBodyPreview: (...args) => handoffSourceQueries.receivedBodyPreview(host, ...args),
    activePairForSession: (...args) => queueAndSteerQueries.activePairForSession(host, ...args),
    queuedSteerDelivery: (...args) => queueAndSteerQueries.queuedSteerDelivery(host, ...args),
    queueState: (...args) => queueAndSteerQueries.queueState(host, ...args),
    advanceQueue: (...args) => queueAndSteerQueries.advanceQueue(host, ...args),
    requireInstalledQueueReturn: (...args) =>
      queueAndSteerQueries.requireInstalledQueueReturn(host, ...args),
    consumeQueuedReturn: (...args) => queueAndSteerQueries.consumeQueuedReturn(host, ...args),
    readQueuedInputSource: (...args) => queueAndSteerQueries.readQueuedInputSource(host, ...args),
    receivedCollaborationInput: (...args) =>
      collaborationQueries.receivedCollaborationInput(host, ...args),
    assertDecisionInput: (...args) => collaborationQueries.assertDecisionInput(host, ...args),
    receiveCollaborationInput: (...args) =>
      collaborationQueries.receiveCollaborationInput(host, ...args),
    readReceivedInput: (...args) => collaborationQueries.readReceivedInput(host, ...args),
    collaboration: (...args) => collaborationQueries.collaboration(host, ...args),
    saveCollaborationDocument: (...args) =>
      collaborationQueries.saveCollaborationDocument(host, ...args),
    collaborationDocumentRow: (...args) =>
      collaborationQueries.collaborationDocumentRow(host, ...args),
    collaborationCommentDocument: (...args) =>
      collaborationQueries.collaborationCommentDocument(host, ...args),
    collaborationRawRange: (...args) => collaborationQueries.collaborationRawRange(host, ...args),
    collaborationQuote: (...args) => collaborationQueries.collaborationQuote(host, ...args),
    collaborationDocumentText: (...args) =>
      collaborationQueries.collaborationDocumentText(host, ...args),
    storedCollaboration: (...args) => collaborationQueries.storedCollaboration(host, ...args),
    assertWorkflowDispatch: (...args) => collaborationQueries.assertWorkflowDispatch(host, ...args),
    decodedCollaboration: (...args) => collaborationQueries.decodedCollaboration(host, ...args),
    withdrawInputBatch: (...args) => collaborationQueries.withdrawInputBatch(host, ...args),
    saveCollaboration: (...args) => collaborationQueries.saveCollaboration(host, ...args),
    planRevisionBasisMatches: (...args) =>
      collaborationQueries.planRevisionBasisMatches(host, ...args),
    replaceCollaborationTask: (...args) =>
      collaborationQueries.replaceCollaborationTask(host, ...args),
    collaborationReplacementProjection: (...args) =>
      collaborationQueries.collaborationReplacementProjection(host, ...args),
    workflowInputWasNotSent: (...args) =>
      collaborationQueries.workflowInputWasNotSent(host, ...args),
    finishCollaboration: (...args) => collaborationQueries.finishCollaboration(host, ...args),
    internalMessage: (...args) => messageWindowQueries.internalMessage(host, ...args),
    messageChange: (...args) => messageWindowQueries.messageChange(host, ...args),
    activityChange: (...args) => messageWindowQueries.activityChange(host, ...args),
    createPatch: (...args) => messageWindowQueries.createPatch(host, ...args),
    submittedRunReceipt: (...args) => messageWindowQueries.submittedRunReceipt(host, ...args),
    actionReceiptBasis: (...args) => collaborationQueries.actionReceiptBasis(host, ...args),
    authorityJson: (...args) => collaborationQueries.authorityJson(host, ...args),
    activeRelayDecisionRow: (...args) => relayDecisionQueries.activeRelayDecisionRow(host, ...args),
    relayWorkflowActionExecutionFingerprint: (...args) =>
      relayDecisionQueries.relayWorkflowActionExecutionFingerprint(host, ...args),
    codeRoleChangeAvailable: (...args) =>
      relayDecisionQueries.codeRoleChangeAvailable(host, ...args),
    relayWorkflowActionNext: (...args) =>
      relayDecisionQueries.relayWorkflowActionNext(host, ...args),
    planReviewLimits: (...args) => relayDecisionQueries.planReviewLimits(host, ...args),
    planReviewLimitReached: (...args) => relayDecisionQueries.planReviewLimitReached(host, ...args),
    planReviewExtensionAvailable: (...args) =>
      relayDecisionQueries.planReviewExtensionAvailable(host, ...args),
    isUnansweredRelaySuggestion: (...args) =>
      relayDecisionQueries.isUnansweredRelaySuggestion(host, ...args),
    discardUnansweredRelaySchedulingDecision: (...args) =>
      relayDecisionQueries.discardUnansweredRelaySchedulingDecision(host, ...args),
    relayDecisionReceipt: (...args) => relayDecisionQueries.relayDecisionReceipt(host, ...args),
    retireRelayDecisionGates: (...args) =>
      relayDecisionQueries.retireRelayDecisionGates(host, ...args),
    recoverRelayDecisionGates: (...args) =>
      relayDecisionQueries.recoverRelayDecisionGates(host, ...args),
    assertRelayDecisionResolved: (...args) =>
      relayDecisionQueries.assertRelayDecisionResolved(host, ...args),
    collaborationActionProjection: (...args) =>
      collaborationQueries.collaborationActionProjection(host, ...args),
    collaborationActionReceipt: (...args) =>
      collaborationQueries.collaborationActionReceipt(host, ...args),
    unfinishedWriteSource: (...args) => collaborationQueries.unfinishedWriteSource(host, ...args),
    originalWriteAuthority: (...args) => collaborationQueries.originalWriteAuthority(host, ...args),
    originalWriteReceipt: (...args) => collaborationQueries.originalWriteReceipt(host, ...args),
    cancelPreparedCollaborationAction: (...args) =>
      collaborationQueries.cancelPreparedCollaborationAction(host, ...args),
    admitCollaborationAction: (...args) =>
      collaborationQueries.admitCollaborationAction(host, ...args),
    settleCollaborationAction: (...args) =>
      collaborationQueries.settleCollaborationAction(host, ...args),
    workflowHandoff: (...args) => handoffWorkflowQueries.workflowHandoff(host, ...args),
    recoveryHandoff: (...args) => handoffWorkflowQueries.recoveryHandoff(host, ...args),
    assertSchedulingFreshness: (...args) =>
      schedulingQueries.assertSchedulingFreshness(host, ...args),
    relayCompletedTurn: (...args) => relayWorkflowSnapshotQueries.relayCompletedTurn(host, ...args),
    relayWorkflowBusinessSources: (...args) =>
      relayWorkflowSnapshotQueries.relayWorkflowBusinessSources(host, ...args),
    relayWorkflowSnapshot: (...args) =>
      relayWorkflowSnapshotQueries.relayWorkflowSnapshot(host, ...args),
    freezeRelayWorkflowSources: (...args) =>
      relayWorkflowSnapshotQueries.freezeRelayWorkflowSources(host, ...args),
    workflowDecisionMessageHasImages: (...args) =>
      relayWorkflowSnapshotQueries.workflowDecisionMessageHasImages(host, ...args),
    planRevisionDocumentChunks: (...args) =>
      handoffWorkflowQueries.planRevisionDocumentChunks(host, ...args),
    planRevisionAnchorText: (...args) =>
      handoffWorkflowQueries.planRevisionAnchorText(host, ...args),
    planRevisionAnchorTarget: (...args) =>
      handoffWorkflowQueries.planRevisionAnchorTarget(host, ...args),
    decisionEvaluationReceipt: (...args) =>
      schedulingQueries.decisionEvaluationReceipt(host, ...args),
    schedulingBudget: (...args) => schedulingQueries.schedulingBudget(host, ...args),
    handoffReceipt: (...args) => schedulingQueries.handoffReceipt(host, ...args),
    executionInput: (...args) => confirmedUnsentQueries.executionInput(host, ...args),
    hasPendingRoutedContinuation: (...args) =>
      runLifecycleQueries.hasPendingRoutedContinuation(host, ...args),
    cancelPendingRoutedContinuation: (...args) =>
      runLifecycleQueries.cancelPendingRoutedContinuation(host, ...args),
    retirePendingRoute: (...args) => runLifecycleQueries.retirePendingRoute(host, ...args),
    runPatch: (...args) => messageWindowQueries.runPatch(host, ...args),
    ownsNativeControl: (...args) => nativeControlQueries.ownsNativeControl(host, ...args),
    ownsBackgroundControl: (...args) => nativeControlQueries.ownsBackgroundControl(host, ...args),
    mayProjectNativeBody: (...args) => nativeControlQueries.mayProjectNativeBody(host, ...args),
    nativeFact: (...args) => nativeControlQueries.nativeFact(host, ...args),
    runSettingsAt: (...args) => nativeControlQueries.runSettingsAt(host, ...args),
    observationUnavailable: (...args) => nativeControlQueries.observationUnavailable(host, ...args),
    isCurrentNativeCursor: (...args) => nativeControlQueries.isCurrentNativeCursor(host, ...args),
    latestAgentRun: (...args) => nativeControlQueries.latestAgentRun(host, ...args),
    hasCompleteResponse: (...args) => nativeControlQueries.hasCompleteResponse(host, ...args),
    hasCommittedUserStop: (...args) => eventStreamQueries.hasCommittedUserStop(host, ...args),
    bindingHasUnsettledWork: (...args) =>
      nativeControlQueries.bindingHasUnsettledWork(host, ...args),
    settleKnownNativeEnding: (...args) => eventStreamQueries.settleKnownNativeEnding(host, ...args),
    nativeRebuildOperation: (...args) => nativeRebuildQueries.nativeRebuildOperation(host, ...args),
    pendingNativeRebuild: (...args) => nativeRebuildQueries.pendingNativeRebuild(host, ...args),
    lastNativeRebuild: (...args) => nativeRebuildQueries.lastNativeRebuild(host, ...args),
    beginNativeRebuild: (...args) => nativeRebuildQueries.beginNativeRebuild(host, ...args),
    parseReturnedInput: (...args) => nativeRebuildQueries.parseReturnedInput(host, ...args),
    rebuildInputRecovery: (...args) => nativeRebuildQueries.rebuildInputRecovery(host, ...args),
    verifyReturnedInput: (...args) => nativeRebuildQueries.verifyReturnedInput(host, ...args),
    readReturnedInput: (...args) => nativeRebuildQueries.readReturnedInput(host, ...args),
    comment: (...args) => mediaAndBodyQueries.comment(host, ...args),
    findRun: (...args) => runLifecycleQueries.findRun(host, ...args),
    commitEvents: (...args) => eventStreamQueries.commitEvents(host, ...args),
    nativeContexts: (...args) => nativeRebuildQueries.nativeContexts(host, ...args),
    nativeRecoveryBlocksInput: (...args) =>
      nativeRebuildQueries.nativeRecoveryBlocksInput(host, ...args),
    nativeContext: (...args) => nativeControlQueries.nativeContext(host, ...args),
    toRun: (...args) => messageWindowQueries.toRun(host, ...args),
    rebuildOperations: (...args) => nativeRebuildQueries.rebuildOperations(host, ...args),
    projectNativeContext: (...args) => messageWindowQueries.projectNativeContext(host, ...args),
  }
  return host
}
