import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, max, ne, or, sql } from 'drizzle-orm'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import {
  agentDisplayName,
  nativeInvocationPart,
  persistedSkillInvocationSchema,
  BUILTIN_ADVISOR_ROLE_ID,
  canAutoDispatchWhenQueueDisabled,
  clampCrossSessionPermissionMode,
  collaborationActor,
  collaborationInputGate,
  collaborationInputProcessing,
  collaborationNextStage,
  collaborationRebindClearsRetiredReviewerDecision,
  collaborationTaskSchema,
  conversationAttachmentSnapshotsSchema,
  CONVERSATION_PATCH_TEXT_BYTES,
  counterpartAgent,
  crossSessionReadOnlyEscalation,
  hasValidDispatchAfterStop,
  isCollaborationOpenMode,
  isPlanReviewReplyTurn,
  LEAD_ROLE_ID,
  MAX_COMMENTS_PER_MESSAGE,
  originCrossSessionSchema,
  originSideChatSchema,
  pactCommandRouteAllowed,
  parseComposerCommandPrefix,
  resolveRoleExecutionPolicy,
  storedCommentAnchor,
  terminalAttachmentSnapshotsSchema,
  workspaceChangeSetSchema,
  workspaceRestoreMessageMetaSchema,
  type AgentRun,
  type ComposerCommandPrefix,
  type ConversationMessageRoute,
  type ConversationPatch,
  type RuntimeAgentId,
  type WorkspaceArchiveScope,
  type WorkspaceChangeSet,
} from '@pact/contracts'

import type { ConversationRepositoryHost } from './context.js'

import { appendAgentEvent } from '../agent-event-journal.js'
import { liveSessions, workspaceGenerationFor } from '../live-predicates.js'
import {
  agentEventJournal,
  agentRuns,
  anchoredComments,
  collaborationActionReceipts,
  collaborationInputs,
  collaborationTasks,
  conversationBodyInputs,
  conversationImageAssets,
  conversationInputBatchMembers,
  conversationMessageImages,
  conversationMessages,
  conversationQueueOperations,
  conversationRunSourceRefs,
  nativeAgentContexts,
  sessionRoles,
  sessions,
  sessionSettingsRevisions,
  workflowReviewFindings,
  workflowTurns,
  workspaceChangeSets,
} from '../schema/index.js'
import { syncMessageSearchDocTx, syncSessionSearchDocTx } from '../search-index-mutations.js'
import {
  handOffLeadHandoffProposalTx,
  supersedePendingLeadHandoffProposalsTx,
} from '../session-control-queries.js'
import { buildResetRoleNativeContextValues } from '../session-repository/session-role-queries.js'
import {
  allocateSessionMessageSequence,
  finalizeMainSyncBackReceipt,
} from '../side-chat-persistence.js'
import { assertSessionAvailable } from '../workspace-archive-repository.js'
import { buildWorkspaceChangeSetSummary } from '../workspace-changes-repository.js'
import {
  consumeReturnedInputReceiptTx,
  isBoundNonGitCodeFixRun,
  isNonGitRecordingUnavailableReason,
} from './collaboration-stage-queries.js'
import { sessionHasActiveWritableRoleTx } from './cross-session-inbox-queries.js'
import {
  supersedeUnstartedWriteDelegationsForUserInputTx,
  verifiedSupersededDelegationsTx,
} from './delegation-user-input.js'
import {
  assertQueuedUniversalSkills,
  CONTEXT_CARRYOVER_MARKER,
  storedReceivedMetadata,
  toMessageRoute,
} from './helpers.js'
import { IncrementalTriageQueries } from './incremental-triage-queries.js'
import { resolvePersistentRoleId } from './native-control-queries.js'
import { supersedeUnconfirmedNativeRebuildsTx } from './native-rebuild-queries.js'
import { verifyQueuedStopTargetSettledTx } from './queue-and-steer-queries.js'
import { advanceIntent } from './result-delivery.js'
import { resolveDelegationResumeTargetTx } from './role-delegation-queries.js'
import { inlineMessage } from './stream-chunks.js'
import { hasConflictingActiveRun } from './task-control-queries.js'
import {
  activeRunStatuses,
  COLLABORATION_INDEX_ITEMS,
  HANDOFF_SOURCE_IDS_BYTES,
  HandoffTooLargeError,
  RunOperationConflictError,
  type BeginRoutedContinuationInput,
  type BeginRunInput,
  type BeginRunResult,
} from './types.js'

export function materializeClaudeSuccessor(
  repo: ConversationRepositoryHost,
  input: BeginRunInput,
  reservedRunId: string,
  inherit: (run: AgentRun) => void,
): BeginRunResult {
  return repo.database.transaction(
    (tx) => {
      const receipt = repo.receivedCollaborationInput(input.sessionId)
      const identity = receipt && storedReceivedMetadata(receipt.metadataJson).claudeSuccessor
      if (
        !receipt ||
        receipt.id !== input.receivedInputId ||
        receipt.queueState !== 'dispatching' ||
        identity?.phase !== 'consumption_observed' ||
        identity.reservedRunId !== reservedRunId ||
        identity.settingsRevision !== input.settingsRevision ||
        receipt.inputId !== identity.bodyInputId ||
        receipt.digest !== identity.digest ||
        input.clientMessageId !== receipt.id ||
        identity.targetRunId !== receipt.anchorRunId ||
        input.agentId !== 'claude' ||
        input.roleId !== LEAD_ROLE_ID ||
        input.collaboration ||
        input.sessionId !== receipt.sessionId ||
        !repo.ownsBackgroundControl(identity.targetRunId)
      )
        throw new RunOperationConflictError('Missing confirmed successor receipt.')
      const started = beginRun(repo, input, reservedRunId)
      if (
        !started.created ||
        started.run.id !== reservedRunId ||
        started.run.settingsRevision !== input.settingsRevision
      )
        throw new RunOperationConflictError('The successor settings or identity changed.')
      tx.update(agentRuns)
        .set({ nativeEffectsState: 'pending' })
        .where(eq(agentRuns.id, reservedRunId))
        .run()
      inherit(started.run)
      const changed = tx
        .update(agentRuns)
        .set({
          status: 'running',
          dispatchPhase: 'accepted',
          nativeTurnId: reservedRunId,
          nativeInputIdsJson: JSON.stringify([reservedRunId]),
        })
        .where(
          and(
            eq(agentRuns.id, reservedRunId),
            eq(agentRuns.executorId, identity.executorId),
            eq(agentRuns.nativeSessionId, identity.nativeSessionId),
            eq(agentRuns.bindingGeneration, identity.bindingGeneration),
            eq(agentRuns.nativeEffectsReason, 'background_inherited'),
          ),
        )
        .run()
      if (changed.changes !== 1)
        throw new RunOperationConflictError('Lost successor checkout transfer.')
      repo.nativeFact(reservedRunId, 'native.dispatch_observed', {
        phase: 'accepted',
        nativeSessionId: identity.nativeSessionId,
        executorId: identity.executorId,
      })
      const run = findRun(repo, reservedRunId)!
      return {
        ...started,
        run,
        patch: { ...started.patch, runs: [run, findRun(repo, identity.targetRunId)!] },
      }
    },
    { behavior: 'immediate' },
  )
}

export function beginRun(
  repo: ConversationRepositoryHost,
  input: BeginRunInput,
  consumedId?: string,
): BeginRunResult {
  const existing = repo.submittedRunReceipt(input)
  if (existing) return existing
  const receipt = input.receivedInputId
    ? repo.database
        .select({ json: collaborationInputs.metadataJson })
        .from(collaborationInputs)
        .where(eq(collaborationInputs.id, input.receivedInputId))
        .get()
    : undefined
  const receivedMeta = receipt ? storedReceivedMetadata(receipt.json) : undefined
  if (receivedMeta) assertQueuedUniversalSkills(receivedMeta, input.skillInvocation)
  const effectiveOriginSideChat = input.originSideChat
    ? originSideChatSchema.parse(input.originSideChat)
    : receivedMeta?.originSideChat
  const effectiveOriginCrossSession = input.originCrossSession
    ? originCrossSessionSchema.parse(input.originCrossSession)
    : receivedMeta?.originCrossSession
  const effectiveTerminalAttachments = input.terminalAttachmentSnapshots?.length
    ? terminalAttachmentSnapshotsSchema.parse(input.terminalAttachmentSnapshots)
    : receivedMeta?.terminalAttachments?.length
      ? terminalAttachmentSnapshotsSchema.parse(receivedMeta.terminalAttachments)
      : undefined
  const effectiveConversationAttachments = input.conversationAttachmentSnapshots?.length
    ? conversationAttachmentSnapshotsSchema.parse(input.conversationAttachmentSnapshots)
    : receivedMeta?.conversationAttachments?.length
      ? conversationAttachmentSnapshotsSchema.parse(receivedMeta.conversationAttachments)
      : undefined
  const independentReview = input.independentReview ?? receivedMeta?.independentReview
  if (input.receivedInputId && input.independentReview && !receivedMeta?.independentReview)
    throw new RunOperationConflictError('The frozen review intent changed.')
  if (
    input.receivedInputId &&
    input.resumeFromRunId !== undefined &&
    input.resumeFromRunId !== receivedMeta?.resumeFromRunId
  ) {
    throw new RunOperationConflictError(
      'The queued message review-thread target changed before execution started.',
    )
  }
  const effectiveResumeFromRunId = input.receivedInputId
    ? receivedMeta?.resumeFromRunId
    : input.resumeFromRunId
  if (effectiveOriginSideChat && effectiveOriginCrossSession) {
    throw new RunOperationConflictError(
      'A message cannot carry both side-chat and cross-session origin metadata.',
    )
  }
  const commandPrefix: ComposerCommandPrefix = effectiveOriginCrossSession
    ? { skills: [], argumentsStart: 0 }
    : parseComposerCommandPrefix(input.content, input.skills)
  if (commandPrefix.error && !input.collaboration && !input.sourceMessageId) {
    throw new RunOperationConflictError(commandPrefix.error)
  }
  if (commandPrefix.pact && !pactCommandRouteAllowed(input.route, commandPrefix.route))
    throw new RunOperationConflictError(
      'The explicit Agent recipients conflict. Your draft was preserved.',
    )
  const currentTask =
    input.collaboration && input.expectedCollaborationRevision !== undefined
      ? repo.collaboration(input.sessionId)
      : undefined

  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES)
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')

  const runId = consumedId ?? randomUUID()
  const userMessageId = input.clientMessageId
  const createdAt = new Date().toISOString()
  const isRoutedSecondLeg = Boolean(input.sourceMessageId)
  const unfrozenRun =
    !input.sourceMessageId && !input.receivedInputId && !input.collaborationActionReceiptId
  let replacedTaskRunId: string | undefined
  let carryoverDividerId: string | undefined
  let supersededHandoffRunIds: string[] = []
  const isExternalOrigin = Boolean(effectiveOriginSideChat || effectiveOriginCrossSession)
  if (
    effectiveResumeFromRunId &&
    (input.collaboration ||
      isExternalOrigin ||
      input.sourceMessageId ||
      input.fanoutBatchId ||
      input.delegationId ||
      input.route?.type === 'all' ||
      commandPrefix.pact ||
      input.replyToDecision ||
      independentReview)
  ) {
    throw new RunOperationConflictError(
      'Resuming a read-only review thread is only supported for direct single-role follow-ups.',
    )
  }
  const freezeDrafts = receivedMeta
    ? (receivedMeta.freezeDrafts ?? true)
    : (input.freezeDrafts ?? !input.preserveDraftComments)
  if (!freezeDrafts && !input.receivedInputId && input.commentIds.length)
    throw new RunOperationConflictError(
      'A preserved draft cannot also be included in this message.',
    )

  return repo.nativeMetadataTransaction(input.sessionId, (transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    if (
      !input.receivedInputId &&
      !(
        input.collaboration &&
        input.expectedCollaborationRevision !== undefined &&
        input.preserveDraftComments
      )
    )
      repo.assertDecisionInput(input)
    const session = transaction
      .select()
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    if (!session) throw new Error('Session does not exist.')
    if (unfrozenRun && session.settingsRevision !== input.settingsRevision)
      throw new RunOperationConflictError('Session settings changed during workflow preparation.')
    const usesLiveSettings = unfrozenRun || Boolean(input.receivedInputId)
    const effectiveSettingsRevision = usesLiveSettings
      ? session.settingsRevision
      : input.settingsRevision
    const configuredAgents = new Set<RuntimeAgentId>()
    const revRowForAgents = transaction
      .select({
        leadAgentId: sessionSettingsRevisions.leadAgentId,
        leadCapability: sessionSettingsRevisions.leadCapability,
      })
      .from(sessionSettingsRevisions)
      .where(
        and(
          eq(sessionSettingsRevisions.sessionId, input.sessionId),
          eq(sessionSettingsRevisions.revision, effectiveSettingsRevision),
        ),
      )
      .get()
    const liveLeadRevRow =
      session.settingsRevision !== effectiveSettingsRevision
        ? transaction
            .select({ leadCapability: sessionSettingsRevisions.leadCapability })
            .from(sessionSettingsRevisions)
            .where(
              and(
                eq(sessionSettingsRevisions.sessionId, input.sessionId),
                eq(sessionSettingsRevisions.revision, session.settingsRevision),
              ),
            )
            .get()
        : revRowForAgents
    if (revRowForAgents) configuredAgents.add(revRowForAgents.leadAgentId)
    const activeRoleAgents = transaction
      .select({ agentId: sessionRoles.agentId })
      .from(sessionRoles)
      .where(and(eq(sessionRoles.sessionId, input.sessionId), isNull(sessionRoles.retiredAt)))
      .all()
    for (const roleRow of activeRoleAgents) configuredAgents.add(roleRow.agentId)
    const ongoingTask = repo.collaboration(input.sessionId)
    if (input.collaboration) {
      configuredAgents.add(input.collaboration.owner)
      configuredAgents.add(input.collaboration.reviewer)
    } else if (
      !commandPrefix.pact &&
      ongoingTask &&
      ongoingTask.status !== 'complete' &&
      !ongoingTask.ending
    ) {
      configuredAgents.add(ongoingTask.owner)
      configuredAgents.add(ongoingTask.reviewer)
    }
    if (configuredAgents.size > 0 && !isRoutedSecondLeg) {
      if (!configuredAgents.has(input.agentId)) {
        throw new RunOperationConflictError(
          `${agentDisplayName(input.agentId)} is not an active Agent in this Session.`,
        )
      }
      if (
        commandPrefix.route?.type === 'agent' &&
        !configuredAgents.has(commandPrefix.route.agentId)
      ) {
        throw new RunOperationConflictError(
          `@${commandPrefix.route.agentId} is not an active Agent in this Session.`,
        )
      }
      if (input.route?.type === 'agent' && !configuredAgents.has(input.route.agentId)) {
        throw new RunOperationConflictError(
          `@${input.route.agentId} is not an active Agent in this Session.`,
        )
      }
      if (
        input.route?.type === 'all' &&
        'firstAgentId' in input.route &&
        (!configuredAgents.has(input.route.firstAgentId) ||
          !configuredAgents.has(input.route.secondAgentId))
      ) {
        throw new RunOperationConflictError(
          'The routed @all Agents do not match this Session’s configured Agents.',
        )
      }
      for (const skill of input.skills ?? []) {
        if (!('agentId' in skill)) continue
        if (!configuredAgents.has(skill.agentId)) {
          throw new RunOperationConflictError(
            `Skill /${skill.name} belongs to ${agentDisplayName(skill.agentId)}, which is not an active Agent in this Session.`,
          )
        }
      }
      for (const selection of input.skillInvocation?.selections ?? []) {
        if ('agentId' in selection && !configuredAgents.has(selection.agentId)) {
          throw new RunOperationConflictError(
            `Skill /${selection.name} belongs to ${agentDisplayName(selection.agentId)}, which is not an active Agent in this Session.`,
          )
        }
      }
      for (const binding of nativeInvocationPart(input.skillInvocation)?.bindings ?? []) {
        if (!configuredAgents.has(binding.agentId)) {
          throw new RunOperationConflictError(
            `Skill /${binding.name} belongs to ${agentDisplayName(binding.agentId)}, which is not an active Agent in this Session.`,
          )
        }
      }
    }
    const route: ConversationMessageRoute =
      input.route?.type === 'all'
        ? 'firstAgentId' in input.route
          ? input.route
          : {
              type: 'all',
              firstAgentId: input.agentId,
              secondAgentId:
                [...configuredAgents].find((id) => id !== input.agentId) ??
                (input.agentId === 'claude' ? 'codex' : 'claude'),
            }
        : input.route?.type === 'agent'
          ? input.route
          : { type: 'primary', agentId: input.agentId }
    const routeAgents =
      route.type === 'all' ? [route.firstAgentId, route.secondAgentId] : [route.agentId]
    const images = repo.resolveMessageImages(
      input.sessionId,
      input.imageIds ?? [],
      input.imageOwnerKey,
    )
    if (!input.receivedInputId) {
      const pendingQueuedWithSameId = transaction
        .select({ id: collaborationInputs.id })
        .from(collaborationInputs)
        .where(
          and(
            eq(collaborationInputs.id, input.clientMessageId),
            eq(collaborationInputs.sessionId, input.sessionId),
            inArray(collaborationInputs.state, ['accepted', 'blocked']),
          ),
        )
        .get()
      if (pendingQueuedWithSameId) {
        throw new RunOperationConflictError('This message ID is already queued.')
      }
    }
    if (
      freezeDrafts &&
      !input.receivedInputId &&
      !isExternalOrigin &&
      session.commentsRevision !== input.expectedCommentsRevision
    ) {
      throw new RunOperationConflictError('Comment drafts changed. Refresh and try again.')
    }
    const draftsCondition = and(
      eq(anchoredComments.sessionId, input.sessionId),
      freezeDrafts ? undefined : sql`0`,
      input.receivedInputId
        ? eq(anchoredComments.pendingReceiptId, input.receivedInputId)
        : isExternalOrigin
          ? eq(anchoredComments.pendingReceiptId, input.clientMessageId)
          : and(
              isNull(anchoredComments.sentWithMessageId),
              isNull(anchoredComments.pendingReceiptId),
            ),
    )
    const draftCount = transaction
      .select({ value: sql<number>`count(*)` })
      .from(anchoredComments)
      .where(draftsCondition)
      .get()!.value
    if (input.preserveDraftComments && !input.receivedInputId && input.commentIds.length > 0)
      throw new Error('Peer actions cannot consume Comment drafts.')
    if (
      !input.content.trim() &&
      !images.length &&
      !effectiveTerminalAttachments?.length &&
      !effectiveConversationAttachments?.length &&
      (!draftCount || !freezeDrafts)
    )
      throw new RunOperationConflictError(
        'Write a message, add a Comment, or attach an image, terminal, or conversation before sending.',
      )
    const queueReturn = input.queueReturnOperationId
      ? transaction
          .select()
          .from(conversationQueueOperations)
          .where(
            and(
              eq(conversationQueueOperations.id, input.queueReturnOperationId),
              eq(conversationQueueOperations.sessionId, input.sessionId),
              eq(conversationQueueOperations.kind, 'return'),
            ),
          )
          .get()
      : undefined
    if (input.queueReturnOperationId && (!queueReturn || queueReturn.state !== 'installed'))
      throw new RunOperationConflictError('The returned queue source was already consumed.')
    if (input.queueReturnOperationId) {
      repo.consumeQueuedReturn(input.sessionId, input.queueReturnOperationId)
    } else if (
      input.observedQueueReturnOperationId &&
      !input.receivedInputId &&
      !isExternalOrigin &&
      freezeDrafts
    ) {
      repo.consumeQueuedReturn(input.sessionId, input.observedQueueReturnOperationId)
    }
    const taskRevisionBeforeConsume = repo.collaboration(input.sessionId)?.revision
    let withdrewPendingReturnedBatch = false
    const returnId =
      input.returnedInputOperationId ??
      (!input.receivedInputId && !isExternalOrigin && freezeDrafts
        ? repo.rebuildInputRecovery(input.sessionId)?.operationId
        : undefined)
    if (returnId) {
      withdrewPendingReturnedBatch = consumeReturnedInputReceiptTx(repo, {
        sessionId: input.sessionId,
        operationId: returnId,
        replacementMessageId: userMessageId,
        explicitReturnOperation: Boolean(input.returnedInputOperationId),
        reason: input.returnedInputOperationId ? 'returned_input_sent' : 'new_input_sent',
      })
    }
    const reviewerRoleId =
      input.collaboration?.stage === 'plan_review' ||
      input.collaboration?.stage === 'code_review' ||
      ((input.collaboration?.stage === 'reply' || input.collaboration?.stage === 'collaborate') &&
        input.collaboration.owner !== input.agentId &&
        input.collaboration.reviewer === input.agentId)
        ? (input.collaboration.reviewerRoleId ?? BUILTIN_ADVISOR_ROLE_ID)
        : undefined
    const runRoleId =
      input.roleId ??
      reviewerRoleId ??
      (revRowForAgents?.leadAgentId === input.agentId
        ? LEAD_ROLE_ID
        : resolvePersistentRoleId(transaction, input.sessionId, input.agentId))
    if (!runRoleId)
      throw new RunOperationConflictError('The active role for this CLI is unavailable.')
    const ordinaryLead =
      runRoleId === LEAD_ROLE_ID &&
      revRowForAgents?.leadAgentId === input.agentId &&
      !session.parentSessionId &&
      !commandPrefix.pact &&
      !input.collaboration &&
      !input.delegationId &&
      !input.fanoutBatchId &&
      !input.sourceMessageId &&
      !input.replyToDecision &&
      !input.collaborationActionReceiptId &&
      !input.resendFreshFromRunId &&
      !isExternalOrigin &&
      !independentReview &&
      input.route?.type !== 'all'
    if (
      hasConflictingActiveRun(
        transaction,
        input.sessionId,
        ordinaryLead,
        input.turnWriteAccess === 'read_only',
      )
    )
      throw new RunOperationConflictError('This Session already has an active Run.')
    const effectiveLeadCapability =
      revRowForAgents?.leadCapability === 'read_only' ||
      liveLeadRevRow?.leadCapability === 'read_only' ||
      receivedMeta?.targetRoleCapability === 'read_only' ||
      input.roleCapability === 'read_only'
        ? 'read_only'
        : 'write'
    const runRoleCapability =
      runRoleId === LEAD_ROLE_ID
        ? effectiveLeadCapability
        : (input.roleCapability ?? (reviewerRoleId === runRoleId ? 'read_only' : 'write'))
    const runTurnWriteAccess =
      input.turnWriteAccess === 'read_only' || runRoleCapability === 'read_only'
        ? 'read_only'
        : (input.turnWriteAccess ?? 'write')
    const isAskOnlyReceived = receivedMeta?.replyIntentBasis?.kind === 'ask_only'
    const replyDecisionRunId =
      input.replyToDecision?.runId ??
      (input.collaboration?.stage === 'reply'
        ? collaborationInputProcessing(input.collaboration).decision?.runId
        : undefined)
    const replyDecisionStage = replyDecisionRunId
      ? transaction
          .select({ collaborationStage: agentRuns.collaborationStage })
          .from(agentRuns)
          .where(
            and(eq(agentRuns.id, replyDecisionRunId), eq(agentRuns.sessionId, input.sessionId)),
          )
          .get()?.collaborationStage
      : undefined
    const planReviewReply = isPlanReviewReplyTurn({
      targetRoleId: runRoleId,
      collaboration: input.collaboration,
      replyDecisionStage,
    })
    const isStrictFrozenRun =
      (session.parentSessionId !== null && runTurnWriteAccess === 'read_only') ||
      Boolean(
        input.collaboration &&
        (isAskOnlyReceived ||
          !['implement', 'repair', 'collaborate'].includes(input.collaboration.stage)),
      ) ||
      Boolean(input.delegationId && runRoleId === LEAD_ROLE_ID)
    if (
      independentReview &&
      (runRoleId === LEAD_ROLE_ID ||
        isExternalOrigin ||
        input.sourceMessageId ||
        input.delegationId ||
        commandPrefix.pact ||
        input.route?.type === 'all' ||
        input.replyToDecision)
    )
      throw new RunOperationConflictError('Independent review requires a direct read-only role.')
    const runExecutionPolicy = resolveRoleExecutionPolicy({
      roleId: runRoleId,
      capability: runRoleCapability,
      turnWriteAccess: runTurnWriteAccess,
      invocation: input.delegationId
        ? { kind: runRoleId === LEAD_ROLE_ID ? 'lead_clarification' : 'delegated' }
        : runRoleId === LEAD_ROLE_ID
          ? { kind: 'lead' }
          : {
              kind: 'direct',
              independentReview,
              resumeFromRunId: effectiveResumeFromRunId ?? undefined,
            },
      isSideChat: session.parentSessionId !== null,
      strictFrozenReadOnly: isStrictFrozenRun,
      collaborationStage: input.collaboration?.stage ?? null,
      planReviewReply,
    })
    if (!runExecutionPolicy.ok) {
      throw new RunOperationConflictError(runExecutionPolicy.message)
    }
    if (
      effectiveResumeFromRunId &&
      input.rolePersistence !== undefined &&
      input.rolePersistence !== runExecutionPolicy.rolePersistence
    ) {
      throw new RunOperationConflictError(
        'Resuming a read-only review thread requires an ephemeral read-only role.',
      )
    }
    const runRolePersistence = runExecutionPolicy.rolePersistence
    const nativeThreadPersisted =
      runRolePersistence === 'ephemeral_cold' ? runExecutionPolicy.persistNativeThread : false
    const targetContextRow =
      runRolePersistence === 'persistent'
        ? transaction
            .select({
              state: nativeAgentContexts.state,
              continuationState: nativeAgentContexts.continuationState,
              nativeSessionId: nativeAgentContexts.nativeSessionId,
              bindingGeneration: nativeAgentContexts.bindingGeneration,
              recoveryFailureKind: nativeAgentContexts.recoveryFailureKind,
              recoveryReason: nativeAgentContexts.recoveryReason,
              recoveryAction: nativeAgentContexts.recoveryAction,
            })
            .from(nativeAgentContexts)
            .where(
              and(
                eq(nativeAgentContexts.sessionId, input.sessionId),
                eq(nativeAgentContexts.roleId, runRoleId),
              ),
            )
            .get()
        : undefined
    const needsCarryoverHeal = targetContextRow?.state === 'missing'
    const missingBindingHasSession = needsCarryoverHeal && targetContextRow.nativeSessionId !== null
    const needsRecoveryReset = Boolean(
      !needsCarryoverHeal &&
      targetContextRow &&
      (targetContextRow.continuationState === 'recovery_required' ||
        targetContextRow.recoveryFailureKind !== null ||
        targetContextRow.recoveryReason !== null ||
        targetContextRow.recoveryAction !== null),
    )
    if (needsCarryoverHeal) {
      const dividerSequence = allocateSessionMessageSequence(transaction, input.sessionId)
      carryoverDividerId = randomUUID()
      transaction
        .insert(conversationMessages)
        .values({
          id: carryoverDividerId,
          sessionId: input.sessionId,
          role: 'system',
          agentId: input.agentId,
          roleId: runRoleId,
          ...inlineMessage(CONTEXT_CARRYOVER_MARKER),
          state: 'complete',
          isVisible: true,
          sequence: dividerSequence,
          createdAt,
          updatedAt: createdAt,
        })
        .run()
    }
    const messageSequence = allocateSessionMessageSequence(transaction, input.sessionId)
    const ongoingUnfinishedTask = ongoingTask?.status === 'complete' ? undefined : ongoingTask
    const inTaskReview =
      Boolean(receivedMeta?.inTaskReview) ||
      repo.isInTaskReviewCommand(ongoingUnfinishedTask, commandPrefix.pact)
    const isNewOrReplacementWorkflowStart =
      Boolean(commandPrefix.pact) &&
      !inTaskReview &&
      !input.collaborationActionReceiptId &&
      !input.sourceMessageId &&
      !input.replyToDecision
    const nonTaskOrQualifyingTaskTurn =
      !input.collaboration ||
      isNewOrReplacementWorkflowStart ||
      (Boolean(input.receivedInputId) &&
        !receivedMeta?.inTaskReview &&
        receivedMeta?.replyIntentBasis?.kind !== 'ask_only' &&
        input.collaboration.stage !== 'reply' &&
        input.collaboration.stage !== 'plan_review' &&
        input.collaboration.stage !== 'code_review')
    const independent =
      !session.parentSessionId &&
      !isExternalOrigin &&
      nonTaskOrQualifyingTaskTurn &&
      !inTaskReview &&
      !input.collaborationActionReceiptId &&
      !input.sourceMessageId &&
      !input.delegationId &&
      !input.resendFreshFromRunId &&
      !input.resendSourceMessageId &&
      !input.replyToDecision
    if (independent) advanceIntent(transaction, input.sessionId)
    const supersededDelegations = !independent
      ? undefined
      : input.receivedInputId
        ? verifiedSupersededDelegationsTx(transaction, input.sessionId, receivedMeta)
        : supersedeUnstartedWriteDelegationsForUserInputTx(
            repo,
            transaction,
            input.sessionId,
            createdAt,
          )?.supersededDelegations

    if (input.receivedInputId) {
      const received = repo.receivedCollaborationInput(input.sessionId)
      const currentReceivedMeta = received
        ? storedReceivedMetadata(received.metadataJson)
        : undefined
      const stopCheck = received
        ? verifyQueuedStopTargetSettledTx(repo, input.sessionId, received, currentReceivedMeta)
        : { hasTarget: false, settled: false }
      const dispatchAfterStopValid = hasValidDispatchAfterStop(
        currentReceivedMeta,
        received?.inputId,
        received?.digest,
      )
      const dispatchAfterStopSettled = dispatchAfterStopValid && stopCheck.settled
      const allowBackgroundDispatch = canAutoDispatchWhenQueueDisabled(
        currentReceivedMeta,
        received?.inputId,
        received?.digest,
        { dispatchAfterStopSettled },
      )
      if (
        !received ||
        received.id !== input.receivedInputId ||
        received.state !== 'accepted' ||
        received.queueState !== (consumedId ? 'dispatching' : 'queued') ||
        (currentReceivedMeta?.writeLeaseWait &&
          (received.actor !== input.agentId ||
            currentReceivedMeta.targetRoleId !== runRoleId ||
            runRoleCapability !== 'write' ||
            currentReceivedMeta.writeLeaseWait.checkoutId !== input.receivedCheckoutId ||
            !isDeepStrictEqual(
              currentReceivedMeta.writeLeaseWait,
              receivedMeta?.writeLeaseWait,
            ))) ||
        (input.expectedReceivedQueueRevision !== undefined &&
          received.queueRevision !== input.expectedReceivedQueueRevision) ||
        (input.expectedReceivedBodyInputId !== undefined &&
          received.inputId !== input.expectedReceivedBodyInputId) ||
        (stopCheck.hasTarget && !stopCheck.settled) ||
        (!consumedId &&
          !session.queueEnabled &&
          (Boolean(currentReceivedMeta?.disabledByQueueToggle) ||
            (!received.taskId && !effectiveOriginCrossSession && !allowBackgroundDispatch))) ||
        (!consumedId && session.queuePauseReason)
      )
        throw new RunOperationConflictError('This received input is no longer eligible.')
    }
    if (input.collaboration) {
      const task = collaborationTaskSchema.parse({ ...input.collaboration, runId })
      const current = repo.collaboration(input.sessionId)
      const withdrewBumpedRevision = Boolean(
        withdrewPendingReturnedBatch &&
        current &&
        taskRevisionBeforeConsume !== undefined &&
        current.revision === taskRevisionBeforeConsume + 1,
      )
      if (withdrewBumpedRevision && current?.id === task.id) {
        task.revision = current.revision + 1
      }
      const resuming = input.collaborationActionReceiptId
        ? transaction
            .select()
            .from(collaborationActionReceipts)
            .where(eq(collaborationActionReceipts.id, input.collaborationActionReceiptId))
            .get()
        : undefined
      const explicitResume = Boolean(
        resuming &&
        [
          'resume',
          'retry',
          'continue_plan_review',
          'rebind_plan_reviewer',
          'execute',
          'review_plan',
          'review_code',
          'fix',
        ].includes(resuming.action) &&
        resuming.state === 'available' &&
        resuming.active &&
        resuming.taskId === current?.id &&
        task.automation === 'active',
      )
      const explicitReviewerRebind = Boolean(
        explicitResume &&
        resuming?.action === 'rebind_plan_reviewer' &&
        current?.reviewerRebindRequired &&
        task.reviewerRoleId === BUILTIN_ADVISOR_ROLE_ID,
      )
      const openModeInTaskReview =
        isCollaborationOpenMode(task) &&
        task.stage === 'code_review' &&
        Boolean(input.receivedInputId)
      if (current?.id === task.id) {
        const expectedRevisionMatches =
          input.expectedCollaborationRevision !== undefined &&
          (current.revision === input.expectedCollaborationRevision ||
            (withdrewBumpedRevision &&
              taskRevisionBeforeConsume === input.expectedCollaborationRevision))
        if (
          !expectedRevisionMatches ||
          task.revision !== current.revision + 1 ||
          task.inputSequence !== current.inputSequence ||
          task.owner !== current.owner ||
          (!explicitReviewerRebind &&
            !openModeInTaskReview &&
            task.reviewer !== current.reviewer) ||
          !isDeepStrictEqual(task.planAcceptanceCoverage, current.planAcceptanceCoverage) ||
          !isDeepStrictEqual(task.reviewControlCoverage, current.reviewControlCoverage) ||
          !repo.planRevisionBasisMatches(current, task) ||
          (current.planRevision &&
            (task.status !== 'running' ||
              (task.stage !== 'reply' &&
                (task.actor !== collaborationActor(current, task.stage) ||
                  (task.stage !== 'implement' &&
                    task.stage !== collaborationNextStage(current)))))) ||
          current.status === 'running' ||
          (!['reply', 'collaborate'].includes(task.stage) &&
            !openModeInTaskReview &&
            current.automation !== 'active' &&
            !explicitResume) ||
          (!['reply', 'collaborate'].includes(task.stage) &&
            !(
              explicitReviewerRebind && collaborationRebindClearsRetiredReviewerDecision(current)
            ) &&
            Boolean(collaborationInputGate(current)))
        )
          throw new RunOperationConflictError(
            'The collaboration changed before this Turn was admitted.',
          )
        transaction
          .update(collaborationTasks)
          .set({ stateJson: JSON.stringify(task), updatedAt: createdAt })
          .where(eq(collaborationTasks.id, task.id))
          .run()
      } else {
        if (
          input.expectedCollaborationRevision !== undefined ||
          task.planAcceptanceCoverage ||
          task.reviewControlCoverage ||
          task.planRevision ||
          task.taskMessageId !== input.clientMessageId
        )
          throw new RunOperationConflictError('This workflow task is no longer current.')
        const unfinished = current && current.status !== 'complete' ? current : undefined
        if (unfinished) {
          const reference = input.replaceTask
          if (!reference || reference.taskId !== unfinished.id)
            throw new RunOperationConflictError(
              'The current task changed. Confirm replacing it before sending this command again.',
            )
          if (input.receivedInputId) {
            // The queued command re-proves only identity; the immutable receipt holds the revision.
            const received = repo.receivedCollaborationInput(input.sessionId)
            const saved = received && storedReceivedMetadata(received.metadataJson).replaceTask
            if (
              !received ||
              received.id !== input.receivedInputId ||
              !isDeepStrictEqual(saved, reference)
            )
              throw new RunOperationConflictError(
                'The original task replacement could not be verified.',
              )
          } else if (
            unfinished.revision !== reference.revision &&
            !(withdrewBumpedRevision && taskRevisionBeforeConsume === reference.revision)
          )
            throw new RunOperationConflictError(
              'The current task changed. Confirm replacing it before sending this command again.',
            )
          repo.replaceCollaborationTask(unfinished, {
            clientMessageId: input.clientMessageId,
            taskRevision: unfinished.revision,
          })
          replacedTaskRunId = unfinished.runId
        } else if (input.replaceTask && current?.id !== input.replaceTask.taskId)
          throw new RunOperationConflictError(
            'The confirmed task replacement is no longer current.',
          )
        transaction
          .update(collaborationTasks)
          .set({ active: false })
          .where(
            and(
              eq(collaborationTasks.sessionId, input.sessionId),
              eq(collaborationTasks.active, true),
            ),
          )
          .run()
        transaction
          .insert(collaborationTasks)
          .values({
            id: task.id,
            sessionId: task.sessionId,
            stateJson: JSON.stringify(task),
            active: true,
            updatedAt: createdAt,
          })
          .run()
      }
    } else {
      repo.registerWorkflowInput(input.sessionId, userMessageId)
    }
    transaction
      .insert(conversationMessages)
      .values({
        id: userMessageId,
        sessionId: input.sessionId,
        runId,
        role: 'user',
        routeKind: route.type,
        routeAgentsJson: JSON.stringify(routeAgents),
        skillInvocationJson: input.skillInvocation
          ? JSON.stringify(persistedSkillInvocationSchema.parse(input.skillInvocation))
          : null,
        routePendingAgentId: route.type === 'all' ? route.secondAgentId : null,
        sourceMessageId: input.sourceMessageId ?? null,
        originSideChatJson: effectiveOriginSideChat
          ? JSON.stringify(effectiveOriginSideChat)
          : null,
        originCrossSessionJson: effectiveOriginCrossSession
          ? JSON.stringify(effectiveOriginCrossSession)
          : null,
        terminalAttachmentsJson: effectiveTerminalAttachments?.length
          ? JSON.stringify(effectiveTerminalAttachments)
          : null,
        conversationAttachmentsJson: effectiveConversationAttachments?.length
          ? JSON.stringify(effectiveConversationAttachments)
          : null,
        contextMode: independentReview ? 'clean_brief' : null,
        ...inlineMessage(input.content),
        state: 'complete',
        sequence: messageSequence,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    for (const [ordinal, image] of images.entries()) {
      transaction
        .insert(conversationMessageImages)
        .values({ messageId: userMessageId, ordinal, imageId: image.id })
        .run()
      transaction
        .update(conversationImageAssets)
        .set({ committed: true, pendingReceiptId: null, updatedAt: createdAt })
        .where(eq(conversationImageAssets.id, image.id))
        .run()
    }
    if (
      runRoleId === LEAD_ROLE_ID &&
      revRowForAgents &&
      revRowForAgents.leadAgentId !== input.agentId
    ) {
      throw new RunOperationConflictError(
        'Lead role does not match the configured Lead Agent in this settings revision.',
      )
    }
    const wait = receivedMeta?.writeLeaseWait
    if (usesLiveSettings && runRoleId !== LEAD_ROLE_ID) {
      const liveRoleRow = transaction
        .select({
          agentId: sessionRoles.agentId,
          capability: sessionRoles.capability,
          revision: sessionRoles.definitionRevision,
        })
        .from(sessionRoles)
        .where(
          and(
            eq(sessionRoles.sessionId, input.sessionId),
            eq(sessionRoles.id, runRoleId),
            isNull(sessionRoles.retiredAt),
          ),
        )
        .get()
      if (
        !liveRoleRow ||
        liveRoleRow.agentId !== input.agentId ||
        (wait && liveRoleRow.revision !== wait.definitionRevision) ||
        liveRoleRow.capability !== runRoleCapability
      ) {
        throw new RunOperationConflictError(
          'The target role configuration changed before this Run started.',
        )
      }
    }
    const liveAgentModelSettings =
      Boolean(input.receivedInputId) && input.settingsRevision !== session.settingsRevision
        ? (() => {
            if (runRoleId !== LEAD_ROLE_ID) {
              const roleRow = transaction
                .select({ model: sessionRoles.model, effort: sessionRoles.effort })
                .from(sessionRoles)
                .where(
                  and(eq(sessionRoles.sessionId, input.sessionId), eq(sessionRoles.id, runRoleId)),
                )
                .get()
              return roleRow ? { model: roleRow.model, effort: roleRow.effort } : undefined
            }
            const revRow = transaction
              .select({
                leadModel: sessionSettingsRevisions.leadModel,
                leadEffort: sessionSettingsRevisions.leadEffort,
              })
              .from(sessionSettingsRevisions)
              .where(
                and(
                  eq(sessionSettingsRevisions.sessionId, input.sessionId),
                  eq(sessionSettingsRevisions.revision, session.settingsRevision),
                ),
              )
              .get()
            if (!revRow) return undefined
            return { model: revRow.leadModel, effort: revRow.leadEffort }
          })()
        : undefined
    const resolvedRunSettings = (() => {
      const resolved = repo.runSettingsAt(
        input.sessionId,
        input.agentId,
        effectiveSettingsRevision,
        runRoleId,
      )
      return {
        permissionMode: isStrictFrozenRun ? ('ask' as const) : resolved.permissionMode,
        speed: resolved.speed,
      }
    })()
    if (
      input.receivedInputId &&
      (effectiveOriginCrossSession?.sourcePermissionMode ||
        effectiveOriginCrossSession?.sourceReadOnly)
    ) {
      const hasManualResume = Boolean(
        transaction
          .select({ id: conversationQueueOperations.id })
          .from(conversationQueueOperations)
          .where(
            and(
              eq(conversationQueueOperations.sessionId, input.sessionId),
              eq(conversationQueueOperations.inputId, input.receivedInputId),
              eq(conversationQueueOperations.kind, 'resume'),
              eq(conversationQueueOperations.state, 'complete'),
            ),
          )
          .limit(1)
          .get(),
      )
      if (!hasManualResume) {
        const targetCanDelegateWrite =
          runRoleId === LEAD_ROLE_ID &&
          session.parentSessionId === null &&
          !isStrictFrozenRun &&
          !input.delegationId &&
          sessionHasActiveWritableRoleTx(transaction, input.sessionId)
        if (
          crossSessionReadOnlyEscalation({
            sourceReadOnly: effectiveOriginCrossSession.sourceReadOnly === true,
            targetReadOnly:
              (runRoleCapability === 'read_only' || runTurnWriteAccess === 'read_only') &&
              !targetCanDelegateWrite,
          })
        ) {
          throw new RunOperationConflictError(
            'Received from a lower-permission session. Resume in this session when ready.',
          )
        }
        if (!isStrictFrozenRun) {
          resolvedRunSettings.permissionMode = clampCrossSessionPermissionMode(
            resolvedRunSettings.permissionMode ?? 'ask',
            effectiveOriginCrossSession.sourcePermissionMode ?? 'ask',
          )
        }
      }
    }
    let resolvedDirectResumeRunId: string | null = null
    if (effectiveResumeFromRunId) {
      if (runRoleId === LEAD_ROLE_ID) {
        throw new RunOperationConflictError(
          'Resuming a read-only review thread requires an active read-only role.',
        )
      }
      const resolvedResume = resolveDelegationResumeTargetTx(transaction, {
        sessionId: input.sessionId,
        resumeFromRunId: effectiveResumeFromRunId,
        targetRole: {
          id: runRoleId,
          slug: input.roleSlug ?? runRoleId,
          agentId: input.agentId,
          capability: runRoleCapability,
        },
        excludeQueuedInputId: input.receivedInputId,
        checkActiveCollision: true,
      })
      if (!resolvedResume.ok) {
        throw new RunOperationConflictError(resolvedResume.message)
      }
      resolvedDirectResumeRunId = resolvedResume.sourceRunId
    }
    supersededHandoffRunIds = input.leadHandoffRunId
      ? handOffLeadHandoffProposalTx(transaction, input.sessionId, input.leadHandoffRunId)
      : supersedePendingLeadHandoffProposalsTx(transaction, input.sessionId)
    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        collaborationTaskId: input.collaboration?.id,
        collaborationKind: input.collaboration?.kind,
        collaborationStage: input.collaboration?.stage,
        sessionId: input.sessionId,
        workspaceGeneration: workspaceGenerationFor(input.sessionId),
        userMessageId,
        agentId: input.agentId,
        roleId: runRoleId,
        roleSlug: input.roleSlug ?? (runRoleId === LEAD_ROLE_ID ? LEAD_ROLE_ID : null),
        roleDisplayName: input.roleDisplayName ?? null,
        roleCapability: runRoleCapability,
        rolePersistence: runRolePersistence,
        turnWriteAccess: runTurnWriteAccess,
        contextMode: runExecutionPolicy.contextMode,
        delegationId: input.delegationId ?? null,
        resumeFromRunId: resolvedDirectResumeRunId,
        nativeThreadPersisted,
        fanoutBatchId: input.fanoutBatchId ?? null,
        status: 'starting',
        bindingGeneration:
          runRolePersistence === 'ephemeral_cold'
            ? 1
            : (repo.nativeContext(input.sessionId, input.agentId, runRoleId)?.bindingGeneration ??
                1) + (missingBindingHasSession ? 1 : 0),
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: effectiveSettingsRevision,
        permissionMode: resolvedRunSettings.permissionMode,
        speed: resolvedRunSettings.speed,
        model: liveAgentModelSettings ? liveAgentModelSettings.model : input.model,
        effort: liveAgentModelSettings ? liveAgentModelSettings.effort : input.effort,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    const admittedAction = repo.admitCollaborationAction(input, runId, currentTask)
    if (runRolePersistence === 'persistent') {
      supersedeUnconfirmedNativeRebuildsTx(transaction, input.sessionId, runRoleId, createdAt)
    }
    if (needsCarryoverHeal && targetContextRow) {
      const nextGeneration = targetContextRow.bindingGeneration + (missingBindingHasSession ? 1 : 0)
      transaction
        .update(nativeAgentContexts)
        .set(
          buildResetRoleNativeContextValues(input.agentId, nextGeneration, createdAt, {
            state: 'superseded',
          }),
        )
        .where(
          and(
            eq(nativeAgentContexts.sessionId, input.sessionId),
            eq(nativeAgentContexts.roleId, runRoleId),
          ),
        )
        .run()
    } else if (needsRecoveryReset && targetContextRow) {
      transaction
        .update(nativeAgentContexts)
        .set({
          ...(targetContextRow.continuationState === 'recovery_required'
            ? { continuationState: 'ready' as const }
            : {}),
          recoveryFailureKind: null,
          recoveryFailureMessage: null,
          recoveryReason: null,
          recoveryAction: null,
          updatedAt: createdAt,
        })
        .where(
          and(
            eq(nativeAgentContexts.sessionId, input.sessionId),
            eq(nativeAgentContexts.roleId, runRoleId),
          ),
        )
        .run()
    }
    const userAuthority = admittedAction?.userAuthority
    const received = input.receivedInputId
      ? repo.receivedCollaborationInput(input.sessionId)
      : undefined
    const askOnly =
      received?.id === input.receivedInputId &&
      received &&
      storedReceivedMetadata(received.metadataJson).replyIntentBasis?.kind === 'ask_only'
    let clonedResendCommentCount = 0
    if (input.resendSourceMessageId && !input.receivedInputId) {
      const origBatch = repo.inputBatchForMessage(input.sessionId, input.resendSourceMessageId)
      if (!origBatch) {
        throw new RunOperationConflictError(
          'The original review input Batch could not be verified for resending.',
        )
      }
      if (origBatch.memberCount > 0) {
        let nextPosition =
          (transaction
            .select({ maxPos: max(anchoredComments.position) })
            .from(anchoredComments)
            .where(eq(anchoredComments.sessionId, input.sessionId))
            .get()?.maxPos ?? -1) + 1
        let ordinal = -1
        const deadline = Date.now() + 10_000
        for (;;) {
          const page = transaction
            .select({ member: conversationInputBatchMembers, comment: anchoredComments })
            .from(conversationInputBatchMembers)
            .innerJoin(
              anchoredComments,
              eq(anchoredComments.id, conversationInputBatchMembers.commentId),
            )
            .where(
              and(
                eq(conversationInputBatchMembers.batchId, origBatch.id),
                gt(conversationInputBatchMembers.ordinal, ordinal),
              ),
            )
            .orderBy(asc(conversationInputBatchMembers.ordinal))
            .limit(COLLABORATION_INDEX_ITEMS)
            .all()
          if (!page.length) break
          if (Date.now() >= deadline) {
            throw new RunOperationConflictError(
              'The original review comments could not be copied before the deadline.',
            )
          }
          for (const { member, comment } of page) {
            if (
              comment.sessionId !== input.sessionId ||
              comment.draftRevision !== member.commentRevision ||
              comment.anchorJson !== member.anchorJson ||
              createHash('sha256').update(comment.body).digest('hex') !== member.bodySha256
            ) {
              throw new RunOperationConflictError(
                'A frozen review comment changed before resending.',
              )
            }
            storedCommentAnchor(JSON.parse(comment.anchorJson))
            transaction
              .insert(anchoredComments)
              .values({
                id: randomUUID(),
                sessionId: input.sessionId,
                anchorJson: comment.anchorJson,
                body: comment.body,
                draftRevision: comment.draftRevision,
                position: nextPosition++,
                sentWithMessageId: null,
                pendingReceiptId: userMessageId,
                createdAt,
                updatedAt: createdAt,
              })
              .run()
            clonedResendCommentCount += 1
          }
          ordinal = page.at(-1)!.member.ordinal
        }
        if (clonedResendCommentCount !== origBatch.memberCount) {
          throw new RunOperationConflictError(
            'The original review comment count did not match its frozen Batch.',
          )
        }
      }
    }
    const parallel = receivedMeta?.parallelTargets
    if (
      parallel &&
      (!input.fanoutBatchId ||
        runRoleCapability !== 'read_only' ||
        !parallel.some(
          (target) =>
            target.roleId === runRoleId &&
            target.roleSlug === input.roleSlug &&
            target.agentId === input.agentId,
        ))
    )
      throw new RunOperationConflictError(
        'The promoted reader is outside the frozen parallel targets.',
      )
    const batch = repo.freezeInputBatch({
      sessionId: input.sessionId,
      clientMessageId: input.clientMessageId,
      commentsRevision: session.commentsRevision,
      actor: parallel?.[0]?.agentId ?? input.agentId,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      ...(!askOnly &&
      input.collaboration &&
      (input.collaboration.taskMessageId === input.clientMessageId ||
        input.collaboration.stage === 'reply' ||
        input.collaboration.stage === 'collaborate' ||
        (input.collaboration.stage === 'code_review' && Boolean(input.receivedInputId)))
        ? { taskId: input.collaboration.id }
        : {}),
      runId,
      messageId: userMessageId,
      ...(input.receivedInputId
        ? { pendingReceiptId: input.receivedInputId }
        : clonedResendCommentCount > 0 || isExternalOrigin
          ? { pendingReceiptId: userMessageId }
          : {}),
      preserveDraftComments: clonedResendCommentCount > 0 ? false : !freezeDrafts,
    })
    if (supersededDelegations?.length && runRoleId === LEAD_ROLE_ID) {
      input.assertSupersededDelegationsFit?.(supersededDelegations, {
        id: batch.id,
        revision: batch.revision,
        memberCount: batch.memberCount,
      })
    }
    if (clonedResendCommentCount > 0) {
      transaction
        .update(anchoredComments)
        .set({ sentWithMessageId: userMessageId, pendingReceiptId: null, updatedAt: createdAt })
        .where(
          and(
            eq(anchoredComments.sessionId, input.sessionId),
            eq(anchoredComments.pendingReceiptId, userMessageId),
          ),
        )
        .run()
    }
    repo.sealInputBatchSources(batch.id, runId)
    repo.freezeRunSources(runId, input.handoffSourceRefs ?? [])
    if (input.collaboration)
      repo.freezeCollaborationAuthorization(
        {
          ...input.collaboration,
          runId,
          ...(currentTask?.planRevision && input.collaboration.stage === 'implement'
            ? { planRevision: undefined }
            : {}),
        },
        runId,
        batch,
        userAuthority,
        currentTask,
        admittedAction?.repairReviewRunId ||
          (admittedAction?.selectedFindingIds && admittedAction.targetedRepairRef)
          ? {
              ...(admittedAction.repairReviewRunId
                ? { repairReviewRunId: admittedAction.repairReviewRunId }
                : {}),
              ...(admittedAction.selectedFindingIds && admittedAction.targetedRepairRef
                ? {
                    selectedFindingIds: admittedAction.selectedFindingIds,
                    targetedRepairRef: admittedAction.targetedRepairRef,
                  }
                : {}),
            }
          : undefined,
      )
    if (userAuthority)
      appendAgentEvent(transaction, {
        sessionId: input.sessionId,
        runId,
        eventType: 'collaboration.action_admitted',
        payload: JSON.stringify(userAuthority),
        createdAt,
      })
    if (freezeDrafts && draftCount > 0)
      transaction
        .update(anchoredComments)
        .set({ sentWithMessageId: userMessageId, pendingReceiptId: null, updatedAt: createdAt })
        .where(draftsCondition)
        .run()
    if (input.receivedInputId) {
      transaction
        .update(collaborationInputs)
        .set({ state: 'materialized', materializedRunId: runId, queueState: 'delivered' })
        .where(eq(collaborationInputs.id, input.receivedInputId))
        .run()
      transaction
        .update(conversationBodyInputs)
        .set({ committedMessageId: userMessageId, pendingReceiptId: null })
        .where(
          and(
            eq(conversationBodyInputs.pendingReceiptId, input.receivedInputId),
            eq(
              conversationBodyInputs.id,
              transaction
                .select({ inputId: collaborationInputs.inputId })
                .from(collaborationInputs)
                .where(eq(collaborationInputs.id, input.receivedInputId))
                .get()!.inputId,
            ),
          ),
        )
        .run()
      transaction
        .update(conversationImageAssets)
        .set({ pendingReceiptId: null })
        .where(
          and(
            eq(conversationImageAssets.pendingReceiptId, input.receivedInputId),
            input.imageIds?.length ? inArray(conversationImageAssets.id, input.imageIds) : sql`0`,
          ),
        )
        .run()
    }
    transaction
      .update(sessions)
      .set({
        status: 'discussing',
        commentsRevision:
          freezeDrafts && !isExternalOrigin
            ? session.commentsRevision + 1
            : session.commentsRevision,
        ...(input.suggestedTitle
          ? { title: input.suggestedTitle, titleSource: 'local' as const }
          : {}),
        updatedAt: createdAt,
      })
      .where(eq(sessions.id, input.sessionId))
      .run()
    if (input.suggestedTitle) syncSessionSearchDocTx(transaction, input.sessionId)
    syncMessageSearchDocTx(transaction, userMessageId)
    if (input.syncMainOperationId && effectiveOriginSideChat) {
      finalizeMainSyncBackReceipt(transaction, {
        operationId: input.syncMainOperationId,
        sideChatId: effectiveOriginSideChat.sideChatId,
        parentSessionId: input.sessionId,
        cutoffId: effectiveOriginSideChat.cutoffId,
        disposition: 'sent',
        mainMessageId: userMessageId,
        queuedOperationId: null,
      })
    }
    appendAgentEvent(transaction, {
      sessionId: input.sessionId,
      runId,
      eventType: 'user.message',
      payload: JSON.stringify({
        message:
          Buffer.byteLength(input.content) <= CONVERSATION_PATCH_TEXT_BYTES
            ? { id: userMessageId, content: input.content }
            : {
                id: userMessageId,
                source: {
                  version: 1,
                  messageId: userMessageId,
                  revision: 0,
                  sha256: createHash('sha256').update(input.content).digest('hex'),
                  bytes: Buffer.byteLength(input.content),
                },
              },
        route,
        ...(images.length ? { images } : {}),
        sourceMessageId: input.sourceMessageId ?? null,
        comments: [],
        freezeDrafts,
        inputBatchRef: batch,
        ...(input.replyToDecision ? { replyToDecision: input.replyToDecision } : {}),
        ...(askOnly ? { askOnly: true } : {}),
        ...(input.replaceTask ? { replaceTask: input.replaceTask } : {}),
        ...(input.resendFreshFromRunId ? { resendFreshFromRunId: input.resendFreshFromRunId } : {}),
        ...(effectiveResumeFromRunId ? { resumeFromRunId: effectiveResumeFromRunId } : {}),
      }),
      createdAt,
    })
    const committedCommentsRevision =
      freezeDrafts && !isExternalOrigin ? session.commentsRevision + 1 : session.commentsRevision
    const run = findRun(repo, runId)
    if (!run) throw new Error('Agent Run was not created.')
    let deliveryBatchId: string | undefined
    if (ordinaryLead && independent && input.includeReadyResults) {
      const reports = new IncrementalTriageQueries(repo).claimReady(run.id, input.sessionId)
      deliveryBatchId = reports?.[0]?.delegation.fanoutBatchId ?? undefined
      if (reports)
        input.assertReadyResultsFit?.(
          run,
          { id: batch.id, revision: batch.revision, memberCount: batch.memberCount },
          supersededDelegations,
          reports,
        )
    }
    // The mounted footer of the replaced task re-reads its ended state from this related Run.
    const endedRun = replacedTaskRunId ? findRun(repo, replacedTaskRunId) : undefined
    const relatedRuns = [
      ...(endedRun ? [endedRun] : []),
      ...supersededHandoffRunIds
        .filter((id) => id !== run.id && id !== endedRun?.id)
        .map((id) => findRun(repo, id))
        .filter((entry): entry is AgentRun => Boolean(entry)),
    ]
    return {
      run,
      ...(supersededDelegations?.length ? { supersededDelegations } : {}),
      patch: repo.createPatch(input.sessionId, {
        resync: { messages: false, drafts: !isExternalOrigin, activityRunIds: [] },
        messages: [
          ...(carryoverDividerId
            ? [repo.messageChange(carryoverDividerId, 'replace', CONTEXT_CARRYOVER_MARKER)]
            : []),
          repo.messageChange(userMessageId, 'replace', input.content),
        ],
        fanoutBatchId: deliveryBatchId,
        runs: [run, ...relatedRuns],
        comments: {
          revision: committedCommentsRevision,
          upserts: [],
          removedIds: [],
          ...(freezeDrafts &&
          !isExternalOrigin &&
          input.commentIds.length > 0 &&
          input.commentIds.length <= MAX_COMMENTS_PER_MESSAGE
            ? { sent: { messageId: userMessageId, commentIds: input.commentIds } }
            : {}),
        },
      }),
      created: true,
    }
  })
}

export function beginRoutedContinuation(
  repo: ConversationRepositoryHost,
  input: BeginRoutedContinuationInput,
): BeginRunResult {
  const handoffSourceIds = JSON.stringify(input.handoffSourceRefs ?? [])
  if (Buffer.byteLength(handoffSourceIds, 'utf8') > HANDOFF_SOURCE_IDS_BYTES)
    throw new HandoffTooLargeError('The required Agent context is too large to save safely.')
  const runId = randomUUID()
  const createdAt = new Date().toISOString()
  repo.nativeMetadataTransaction(input.sessionId, (transaction) => {
    assertSessionAvailable(transaction, input.sessionId)
    const message = transaction
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.id, input.userMessageId),
          eq(conversationMessages.sessionId, input.sessionId),
          eq(conversationMessages.role, 'user'),
        ),
      )
      .get()
    const route = message ? toMessageRoute(message)?.route : undefined
    if (
      !message ||
      route?.type !== 'all' ||
      route.secondAgentId !== input.agentId ||
      message.routePendingAgentId !== input.agentId
    )
      throw new RunOperationConflictError('This routed request has no pending peer stage.')
    const activeRun = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.sessionId, input.sessionId),
          inArray(agentRuns.status, [...activeRunStatuses]),
          ne(agentRuns.controlDisposition, 'abandoned'),
          isNull(agentRuns.forkSourceRunId),
        ),
      )
      .get()
    if (activeRun) throw new RunOperationConflictError('This Session already has an active Run.')
    const first = transaction
      .select({ status: agentRuns.status })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.userMessageId, input.userMessageId),
          eq(agentRuns.agentId, route.firstAgentId),
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(sql`rowid`))
      .limit(1)
      .get()
    if (first?.status !== 'completed')
      throw new RunOperationConflictError('The Primary stage has not completed.')
    const priorSecond = transaction
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(eq(agentRuns.userMessageId, input.userMessageId), eq(agentRuns.agentId, input.agentId)),
      )
      .limit(1)
      .get()
    if (priorSecond) throw new RunOperationConflictError('The peer stage already exists.')

    const continuationRoleId =
      input.roleId ?? resolvePersistentRoleId(transaction, input.sessionId, input.agentId)
    if (!continuationRoleId)
      throw new RunOperationConflictError('The active role for this CLI is unavailable.')
    const continuationLeadCap =
      continuationRoleId === LEAD_ROLE_ID
        ? transaction
            .select({ leadCapability: sessionSettingsRevisions.leadCapability })
            .from(sessionSettingsRevisions)
            .where(
              and(
                eq(sessionSettingsRevisions.sessionId, input.sessionId),
                eq(sessionSettingsRevisions.revision, input.settingsRevision),
              ),
            )
            .get()?.leadCapability
        : undefined
    const continuationCapability =
      continuationRoleId === LEAD_ROLE_ID &&
      (continuationLeadCap === 'read_only' || input.roleCapability === 'read_only')
        ? 'read_only'
        : (input.roleCapability ?? 'write')
    const continuationPersistence = input.rolePersistence ?? 'persistent'
    const continuationWriteAccess =
      input.turnWriteAccess === 'read_only' || continuationCapability === 'read_only'
        ? 'read_only'
        : (input.turnWriteAccess ?? 'write')
    const continuationSession = transaction
      .select({ parentSessionId: sessions.parentSessionId })
      .from(sessions)
      .where(eq(sessions.id, input.sessionId))
      .get()
    const continuationSettings = repo.runSettingsAt(
      input.sessionId,
      input.agentId,
      input.settingsRevision,
      continuationRoleId,
    )
    transaction
      .insert(agentRuns)
      .values({
        id: runId,
        sessionId: input.sessionId,
        workspaceGeneration: workspaceGenerationFor(input.sessionId),
        userMessageId: input.userMessageId,
        agentId: input.agentId,
        roleId: continuationRoleId,
        roleSlug: input.roleSlug ?? null,
        roleDisplayName: input.roleDisplayName ?? null,
        roleCapability: continuationCapability,
        rolePersistence: continuationPersistence,
        turnWriteAccess: continuationWriteAccess,
        contextMode: 'incremental_handoff',
        delegationId: input.delegationId ?? null,
        fanoutBatchId: input.fanoutBatchId ?? null,
        status: 'starting',
        bindingGeneration:
          continuationPersistence === 'ephemeral_cold'
            ? 1
            : (repo.nativeContext(input.sessionId, input.agentId, continuationRoleId)
                ?.bindingGeneration ?? 1),
        nativeEffectsState: 'not_dispatched',
        attemptCount: 1,
        settingsRevision: input.settingsRevision,
        permissionMode:
          continuationSession?.parentSessionId !== null && continuationWriteAccess === 'read_only'
            ? 'ask'
            : continuationSettings.permissionMode,
        speed: continuationSettings.speed,
        model: input.model,
        effort: input.effort,
        handoffSourceIds,
        handoffMessageCount: input.handoffSourceRefs?.length ?? 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    repo.freezeRunSources(runId, input.handoffSourceRefs ?? [])
    const userSource = repo.quotedSource(input.sessionId, input.userMessageId)
    transaction
      .insert(conversationRunSourceRefs)
      .values({ runId, ...userSource })
      .onConflictDoNothing()
      .run()

    transaction
      .update(conversationMessages)
      .set({ routePendingAgentId: null, updatedAt: createdAt })
      .where(eq(conversationMessages.id, input.userMessageId))
      .run()
    transaction
      .update(sessions)
      .set({ status: 'discussing', updatedAt: createdAt })
      .where(eq(sessions.id, input.sessionId))
      .run()
    appendAgentEvent(transaction, {
      sessionId: input.sessionId,
      runId,
      eventType: 'routed.secondary_started',
      payload: JSON.stringify({ userMessageId: input.userMessageId, agentId: input.agentId }),
      createdAt,
    })
  })
  const run = findRun(repo, runId)
  if (!run) throw new Error('The routed peer Run was not created.')
  const message = repo.internalMessage(input.userMessageId, input.sessionId)
  if (!message) throw new Error('The routed User Message is unavailable.')
  return {
    run,
    patch: repo.createPatch(input.sessionId, {
      messages: [repo.messageChange(message.id, 'metadata')],
      runs: [run],
    }),
    created: true,
  }
}

export function pendingRoutedContinuations(
  repo: ConversationRepositoryHost,
  scope?: WorkspaceArchiveScope,
): Array<{
  sessionId: string
  userMessageId: string
  agentId: RuntimeAgentId
}> {
  const query = repo.database
    .select({
      sessionId: conversationMessages.sessionId,
      userMessageId: conversationMessages.id,
      agentId: conversationMessages.routePendingAgentId,
    })
    .from(conversationMessages)
    .innerJoin(sessions, eq(sessions.id, conversationMessages.sessionId))
    .where(
      and(
        isNotNull(conversationMessages.routePendingAgentId),
        liveSessions(),
        scope?.kind === 'session'
          ? or(eq(sessions.id, scope.sessionId), eq(sessions.parentSessionId, scope.sessionId))
          : scope?.kind === 'project'
            ? eq(sessions.projectId, scope.projectId)
            : undefined,
      ),
    )
    .orderBy(asc(conversationMessages.sessionId), asc(conversationMessages.sequence))
  return (scope ? query.limit(6).all() : query.all()).flatMap((row) =>
    row.agentId
      ? [{ sessionId: row.sessionId, userMessageId: row.userMessageId, agentId: row.agentId }]
      : [],
  )
}

export function hasPendingRoutedContinuation(
  repo: ConversationRepositoryHost,
  sessionId: string,
): boolean {
  return Boolean(
    repo.database
      .select({ id: conversationMessages.id })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.sessionId, sessionId),
          isNotNull(conversationMessages.routePendingAgentId),
        ),
      )
      .limit(1)
      .get(),
  )
}

export function cancelPendingRoutedContinuation(
  repo: ConversationRepositoryHost,
  sessionId: string,
  reason = 'user_cancelled',
): ConversationPatch {
  const { id, supersededHandoffRunIds } = repo.database.transaction((transaction) => ({
    id: retirePendingRoute(repo, sessionId, reason),
    supersededHandoffRunIds: supersedePendingLeadHandoffProposalsTx(transaction, sessionId),
  }))
  const runs = supersededHandoffRunIds
    .map((runId) => repo.findRun(runId))
    .filter((entry): entry is AgentRun => Boolean(entry))
  return repo.createPatch(sessionId, {
    messages: id ? [repo.messageChange(id, 'metadata')] : [],
    ...(runs.length > 0 ? { runs } : {}),
  })
}

/** Called inside the fact transaction: recovery must never leave queued User input behind. */
export function retirePendingRoute(
  repo: ConversationRepositoryHost,
  sessionId: string,
  reason: string,
): string | undefined {
  const pending = repo.database
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.sessionId, sessionId),
        isNotNull(conversationMessages.routePendingAgentId),
      ),
    )
    .orderBy(desc(conversationMessages.sequence))
    .limit(1)
    .get()
  if (!pending) return undefined
  const now = new Date().toISOString()
  const transaction = repo.database

  transaction
    .update(conversationMessages)
    .set({ routePendingAgentId: null, updatedAt: now })
    .where(eq(conversationMessages.id, pending.id))
    .run()
  appendAgentEvent(transaction, {
    sessionId,
    runId: `route:${pending.id}`,
    eventType: 'routed.secondary_cancelled',
    payload: JSON.stringify({ userMessageId: pending.id, reason }),
    createdAt: now,
  })
  transaction
    .update(sessions)
    .set({ status: 'paused', updatedAt: now })
    .where(eq(sessions.id, sessionId))
    .run()
  return pending.id
}

export function failPendingRoutedContinuation(
  repo: ConversationRepositoryHost,
  sessionId: string,
  userMessageId: string,
  agentId: RuntimeAgentId,
  message: string,
): ConversationPatch {
  const pending = repo.database
    .select({ agentId: conversationMessages.routePendingAgentId })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, userMessageId),
        eq(conversationMessages.sessionId, sessionId),
      ),
    )
    .get()
  if (pending?.agentId !== agentId) return repo.createPatch(sessionId)
  const now = new Date().toISOString()
  const systemMessageId = randomUUID()
  repo.database.transaction((transaction) => {
    const messageSequence = allocateSessionMessageSequence(transaction, sessionId)

    transaction
      .update(conversationMessages)
      .set({ routePendingAgentId: null, updatedAt: now })
      .where(eq(conversationMessages.id, userMessageId))
      .run()
    transaction
      .insert(conversationMessages)
      .values({
        id: systemMessageId,
        sessionId,
        role: 'system',
        ...inlineMessage(message),
        state: 'complete',
        sequence: messageSequence,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    syncMessageSearchDocTx(transaction, systemMessageId)
    appendAgentEvent(transaction, {
      sessionId,
      runId: `route:${userMessageId}`,
      eventType: 'routed.secondary_failed',
      payload: JSON.stringify({ userMessageId, agentId, message }),
      createdAt: now,
    })
    transaction
      .update(sessions)
      .set({ status: 'paused', updatedAt: now })
      .where(eq(sessions.id, sessionId))
      .run()
  })
  return repo.createPatch(sessionId, {
    messages: [
      repo.messageChange(userMessageId, 'metadata'),
      repo.messageChange(systemMessageId, 'replace', message),
    ],
  })
}

export function findRun(repo: ConversationRepositoryHost, runId: string): AgentRun | undefined {
  const run = repo.sourceQueries.run().get({ runId })
  return run ? repo.toRun(run) : undefined
}

export function recordWorkspaceChanges(
  repo: ConversationRepositoryHost,
  summary: WorkspaceChangeSet,
): ConversationPatch {
  const parsed = workspaceChangeSetSchema.parse(summary)
  const run = findRun(repo, parsed.runId)
  if (
    !run ||
    run.id !== parsed.id ||
    run.sessionId !== parsed.sessionId ||
    run.agentId !== parsed.agentId
  )
    throw new Error('Workspace changes do not belong to this Agent Run.')
  const payload = JSON.stringify(parsed)
  const extraAffectedRunIds = new Set<string>()
  repo.database.transaction((transaction) => {
    const stored = transaction
      .select()
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, parsed.id))
      .get()
    if (!stored) throw new Error('Workspace changes do not exist.')
    const authoritative = buildWorkspaceChangeSetSummary(transaction, stored)
    const expected: Record<string, unknown> = { ...authoritative }
    if (parsed.workspaceGeneration === undefined && stored.workspaceGeneration === 0)
      delete expected['workspaceGeneration']
    if (parsed.countsAvailable === undefined) delete expected['countsAvailable']
    if (parsed.undoUnavailableCode === undefined) delete expected['undoUnavailableCode']
    if (parsed.undoableFileCount === undefined) delete expected['undoableFileCount']
    if (parsed.preCheckpointId === undefined) delete expected['preCheckpointId']
    if (parsed.postCheckpointId === undefined) delete expected['postCheckpointId']
    if (JSON.stringify(workspaceChangeSetSchema.parse(expected)) !== payload)
      throw new Error('Workspace changes changed before publication.')
    const previous = transaction
      .select({ summary: agentRuns.workspaceChangesJson })
      .from(agentRuns)
      .where(eq(agentRuns.id, run.id))
      .get()
    transaction
      .update(workspaceChangeSets)
      .set({ projectionPending: false })
      .where(eq(workspaceChangeSets.id, parsed.id))
      .run()
    const taskId = run.collaboration?.taskId
    let collaborationChanged = false
    const latestMutation = latestEffectiveWorkspaceMutation(transaction, run.sessionId)
    const activeTaskBeforeRecompute = repo.collaboration(run.sessionId)
    if (
      activeTaskBeforeRecompute &&
      !activeTaskBeforeRecompute.ending &&
      activeTaskBeforeRecompute.review?.stage === 'code_review' &&
      (activeTaskBeforeRecompute.review.verdict === 'accepted' ||
        (activeTaskBeforeRecompute.review.verdict === 'changes_requested' &&
          !activeTaskBeforeRecompute.review.supersededByRestore)) &&
      latestMutation
    ) {
      const reviewRunId = activeTaskBeforeRecompute.review.runId
      const reviewTurn = transaction
        .select({ createdAt: workflowTurns.createdAt })
        .from(workflowTurns)
        .where(eq(workflowTurns.runId, reviewRunId))
        .get()
      if (
        isReviewSupersededByWorkspaceMutation(
          transaction,
          run.sessionId,
          reviewRunId,
          reviewTurn?.createdAt ?? '',
          latestMutation,
        )
      ) {
        for (const id of invalidateAcceptedCodeReviewInTx(repo, run.sessionId, 'undo')) {
          extraAffectedRunIds.add(id)
        }
        collaborationChanged = true
      }
    }
    if (taskId) {
      const task = repo.collaboration(run.sessionId)
      if (task && task.id === taskId) {
        const turns = transaction
          .select({
            runId: workflowTurns.runId,
            stage: workflowTurns.stage,
            actor: workflowTurns.actor,
            verdict: workflowTurns.verdict,
            verdictConflict: workflowTurns.verdictConflict,
            reportBodyId: workflowTurns.reportBodyId,
            createdAt: workflowTurns.createdAt,
            runStatus: agentRuns.status,
            recordingUnavailableReason: agentRuns.workspaceRecordingUnavailableReason,
            taskRevision: workflowTurns.taskRevision,
            changeState: workspaceChangeSets.state,
            fileCount: workspaceChangeSets.fileCount,
          })
          .from(workflowTurns)
          .innerJoin(agentRuns, eq(agentRuns.id, workflowTurns.runId))
          .leftJoin(workspaceChangeSets, eq(workspaceChangeSets.runId, workflowTurns.runId))
          .where(and(eq(workflowTurns.taskId, taskId), eq(workflowTurns.applied, true)))
          .orderBy(
            desc(workflowTurns.taskRevision),
            desc(workflowTurns.createdAt),
            desc(workflowTurns.runId),
          )
          .limit(256)
          .all()
          .toReversed()
        const latestSettledCodeReviewIndex = turns.findLastIndex(
          (entry) =>
            entry.stage === 'code_review' &&
            entry.runStatus === 'completed' &&
            !entry.verdictConflict &&
            entry.reportBodyId !== null &&
            (entry.verdict === 'accepted' || entry.verdict === 'changes_requested') &&
            !isReviewSupersededByWorkspaceMutation(
              transaction,
              run.sessionId,
              entry.runId,
              entry.createdAt,
              latestMutation,
            ),
        )
        let latestActiveCodeTurn: (typeof turns)[number] | undefined
        let latestActiveCodeTurnIndex = -1
        for (let index = turns.length - 1; index >= 0; index -= 1) {
          const entry = turns[index]!
          if (
            ['collaborate', 'implement', 'repair'].includes(entry.stage) &&
            ((entry.changeState &&
              entry.changeState !== 'undone' &&
              ((entry.fileCount ?? 0) > 0 ||
                repo.runHasRecordedCodeChanges(run.sessionId, entry.runId))) ||
              (isNonGitRecordingUnavailableReason(entry.recordingUnavailableReason) &&
                entry.runStatus === 'completed' &&
                (entry.stage === 'implement' ||
                  entry.stage === 'repair' ||
                  (entry.stage === 'collaborate' && isBoundNonGitCodeFixRun(repo, entry.runId)))))
          ) {
            latestActiveCodeTurn = entry
            latestActiveCodeTurnIndex = index
            break
          }
        }
        const nextCodeRunId = latestActiveCodeTurn?.runId
        const nextLastCodeActor = latestActiveCodeTurn?.actor ?? task.lastCodeActor
        const nextUnreviewedCodeActor =
          latestActiveCodeTurn && latestActiveCodeTurnIndex > latestSettledCodeReviewIndex
            ? latestActiveCodeTurn.actor
            : task.unreviewedCodeActor && latestMutation && latestSettledCodeReviewIndex < 0
              ? task.unreviewedCodeActor
              : undefined
        const nextOpenMode = isCollaborationOpenMode(task) || Boolean(nextCodeRunId)
        if (
          task.codeRunId !== nextCodeRunId ||
          task.lastCodeActor !== nextLastCodeActor ||
          task.unreviewedCodeActor !== nextUnreviewedCodeActor ||
          (nextOpenMode && !task.openMode)
        ) {
          if (nextOpenMode) task.openMode = true
          task.codeRunId = nextCodeRunId
          task.lastCodeActor = nextLastCodeActor
          task.unreviewedCodeActor = nextUnreviewedCodeActor
          task.revision++
          repo.saveCollaboration(task)
          extraAffectedRunIds.add(task.runId)
          collaborationChanged = true
          if (task.runId === run.id && task.status !== 'running') {
            transaction
              .update(workflowTurns)
              .set({ stateJson: JSON.stringify(repo.storedCollaboration(task)) })
              .where(eq(workflowTurns.runId, run.id))
              .run()
          }
        }
      }
    }
    const shouldRetractOrOmit = parsed.fileCount === 0 && parsed.state !== 'recovery_required'
    const rawNow = new Date().toISOString()
    const now = rawNow === run.updatedAt ? new Date(Date.parse(rawNow) + 1).toISOString() : rawNow
    if (shouldRetractOrOmit) {
      if (previous?.summary == null) {
        if (collaborationChanged) {
          transaction
            .update(agentRuns)
            .set({ updatedAt: now })
            .where(eq(agentRuns.id, run.id))
            .run()
        }
        return
      }
      appendAgentEvent(transaction, {
        sessionId: run.sessionId,
        runId: run.id,
        eventType: 'workspace.changes_updated',
        payload,
        createdAt: now,
      })
      transaction
        .update(agentRuns)
        .set({ workspaceChangesJson: null, updatedAt: now })
        .where(eq(agentRuns.id, run.id))
        .run()
      return
    }
    if (previous?.summary === payload && !collaborationChanged) return
    if (previous?.summary === payload) {
      transaction.update(agentRuns).set({ updatedAt: now }).where(eq(agentRuns.id, run.id)).run()
      return
    }

    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId: run.id,
      eventType: 'workspace.changes_updated',
      payload,
      createdAt: now,
    })
    transaction
      .update(agentRuns)
      .set({ workspaceChangesJson: payload, updatedAt: now })
      .where(eq(agentRuns.id, run.id))
      .run()
  })
  const updated = findRun(repo, run.id)
  if (!updated) throw new Error('Agent Run does not exist.')
  const runs: AgentRun[] = [updated]
  for (const affectedRunId of extraAffectedRunIds) {
    if (affectedRunId === updated.id) continue
    const affected = findRun(repo, affectedRunId)
    if (affected) runs.push(affected)
  }
  return repo.createPatch(run.sessionId, { runs })
}

export function latestEffectiveWorkspaceMutation(
  db: Pick<ConversationRepositoryHost['database'], 'select'>,
  sessionId: string,
): { sequence: number; createdAt: string } | undefined {
  const latestRestore = db
    .select({
      sequence: agentEventJournal.sequence,
      createdAt: agentEventJournal.createdAt,
    })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.sessionId, sessionId),
        sql`${agentEventJournal.eventType} IN ('workspace.checkpoint_restored', 'workspace.round_undone')`,
        sql`CAST(json_extract(${agentEventJournal.payload}, '$.appliedFileCount') AS INTEGER) > 0`,
      ),
    )
    .orderBy(desc(agentEventJournal.sequence))
    .limit(1)
    .get()
  const latestHunkReject = db
    .select({
      sequence: agentEventJournal.sequence,
      createdAt: agentEventJournal.createdAt,
    })
    .from(agentEventJournal)
    .where(
      and(
        eq(agentEventJournal.sessionId, sessionId),
        sql`${agentEventJournal.eventType} = 'workspace.hunk_rejected'`,
        sql`CAST(json_extract(${agentEventJournal.payload}, '$.appliedFileCount') AS INTEGER) > 0`,
      ),
    )
    .orderBy(desc(agentEventJournal.sequence))
    .limit(1)
    .get()
  if (!latestRestore) return latestHunkReject
  if (!latestHunkReject) return latestRestore
  return latestHunkReject.sequence > latestRestore.sequence ? latestHunkReject : latestRestore
}

function isReviewSupersededByWorkspaceMutation(
  db: Pick<ConversationRepositoryHost['database'], 'select'>,
  sessionId: string,
  reviewRunId: string,
  reviewCreatedAt: string,
  latestMutation: { sequence: number; createdAt: string } | undefined,
): boolean {
  if (!latestMutation) return false
  const settledSeq = db
    .select({ value: workflowReviewFindings.settledJournalSeq })
    .from(workflowReviewFindings)
    .where(eq(workflowReviewFindings.runId, reviewRunId))
    .get()?.value
  const baselineSeq =
    settledSeq !== null && settledSeq !== undefined
      ? settledSeq
      : db
          .select({ value: max(agentEventJournal.sequence) })
          .from(agentEventJournal)
          .where(
            and(
              eq(agentEventJournal.sessionId, sessionId),
              eq(agentEventJournal.runId, reviewRunId),
              inArray(agentEventJournal.eventType, ['workflow.review_observed', 'turn.completed']),
            ),
          )
          .get()?.value
  if (baselineSeq !== null && baselineSeq !== undefined) {
    return latestMutation.sequence > baselineSeq
  }
  return reviewCreatedAt ? latestMutation.createdAt >= reviewCreatedAt : true
}

export function invalidateAcceptedCodeReviewInTx(
  repo: ConversationRepositoryHost,
  sessionId: string,
  reasonKind: 'restore' | 'undo',
): string[] {
  const task = repo.collaboration(sessionId)
  if (!task || task.ending || task.review?.stage !== 'code_review') {
    return []
  }
  const previousReviewRunId = task.review.runId
  const previousReviewer = task.review.actor
  const isChangesRequested = task.review.verdict === 'changes_requested'
  const isAccepted = task.review.verdict === 'accepted'
  if (!isAccepted && !isChangesRequested) {
    return []
  }
  if (isChangesRequested && task.review.supersededByRestore) {
    return []
  }
  task.unreviewedCodeActor = task.lastCodeActor ?? counterpartAgent(task, previousReviewer)
  task.review = isChangesRequested ? { ...task.review, supersededByRestore: true } : undefined
  task.reviewControlCoverage = undefined
  task.openMode = true
  if (task.status === 'complete') task.status = 'waiting'
  task.notice = isChangesRequested
    ? reasonKind === 'undo'
      ? 'Workspace files were undone after the last code review. Review code again before continuing.'
      : 'Workspace files were restored after the last code review. Review code again before continuing.'
    : reasonKind === 'undo'
      ? 'Workspace files were undone after the last accepted code review. Review code again before treating these changes as accepted.'
      : 'Workspace files were restored after the last accepted code review. Review code again before treating these changes as accepted.'
  task.revision++
  repo.saveCollaboration(task)
  return previousReviewRunId !== task.runId ? [task.runId, previousReviewRunId] : [task.runId]
}

export interface WorkspaceRestoreOutcomeRecord {
  dividerId?: string | undefined
  invalidatedRunIds: string[]
}

export function recordWorkspaceRestoreOutcomeInTx(
  repo: ConversationRepositoryHost,
  transaction: Parameters<Parameters<ConversationRepositoryHost['database']['transaction']>[0]>[0],
  input: {
    sessionId: string
    targetCheckpointId: string
    protectiveCheckpointId: string | null
    appliedFileCount: number
    forkedSessionId?: string | undefined
    skipCollaborationInvalidation?: boolean | undefined
  },
): WorkspaceRestoreOutcomeRecord {
  if (input.appliedFileCount <= 0) return { invalidatedRunIds: [] }
  const dividerId = randomUUID()
  const now = new Date().toISOString()
  const countLabel = `${input.appliedFileCount} ${input.appliedFileCount === 1 ? 'file' : 'files'}`
  const content = input.forkedSessionId
    ? `Restored ${countLabel} & forked`
    : `Restored ${countLabel}`
  const meta = workspaceRestoreMessageMetaSchema.parse({
    targetCheckpointId: input.targetCheckpointId,
    protectiveCheckpointId: input.protectiveCheckpointId,
    appliedFileCount: input.appliedFileCount,
    ...(input.forkedSessionId ? { forkedSessionId: input.forkedSessionId } : {}),
  })
  const sequence = allocateSessionMessageSequence(transaction, input.sessionId)
  transaction
    .insert(conversationMessages)
    .values({
      id: dividerId,
      sessionId: input.sessionId,
      role: 'system',
      ...inlineMessage(content),
      workspaceRestoreJson: JSON.stringify(meta),
      state: 'complete',
      sequence,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  syncMessageSearchDocTx(transaction, dividerId)

  const invalidatedRunIds = input.skipCollaborationInvalidation
    ? []
    : invalidateAcceptedCodeReviewInTx(repo, input.sessionId, 'restore')
  return { dividerId, invalidatedRunIds }
}

export function createWorkspaceRestorePatch(
  repo: ConversationRepositoryHost,
  sessionId: string,
  outcome: WorkspaceRestoreOutcomeRecord,
): ConversationPatch | undefined {
  if (!outcome.dividerId && outcome.invalidatedRunIds.length === 0) return undefined
  const runs: AgentRun[] = []
  for (const runId of new Set(outcome.invalidatedRunIds)) {
    const run = findRun(repo, runId)
    if (run) runs.push(run)
  }
  return repo.createPatch(sessionId, {
    messages: outcome.dividerId ? [repo.messageChange(outcome.dividerId, 'replace')] : [],
    runs,
  })
}

export function recordWorkspaceRestoreOutcome(
  repo: ConversationRepositoryHost,
  input: {
    sessionId: string
    targetCheckpointId: string
    protectiveCheckpointId: string | null
    appliedFileCount: number
    forkedSessionId?: string | undefined
    extraInvalidatedRunIds?: readonly string[] | undefined
  },
): ConversationPatch | undefined {
  if (input.appliedFileCount <= 0 && !input.extraInvalidatedRunIds?.length) return undefined
  let outcome: WorkspaceRestoreOutcomeRecord = { invalidatedRunIds: [] }
  repo.database.transaction((transaction) => {
    outcome = recordWorkspaceRestoreOutcomeInTx(repo, transaction, input)
  })
  return createWorkspaceRestorePatch(repo, input.sessionId, {
    dividerId: outcome.dividerId,
    invalidatedRunIds: [...outcome.invalidatedRunIds, ...(input.extraInvalidatedRunIds ?? [])],
  })
}

export function recordWorkspaceRecordingUnavailable(
  repo: ConversationRepositoryHost,
  runId: string,
  reason: string,
): ConversationPatch {
  const run = findRun(repo, runId)
  if (!run) throw new RunOperationConflictError('The file recording owner is unavailable.')
  const message = reason.slice(0, 240)
  repo.database.transaction(() => {
    repo.database
      .update(agentRuns)
      .set({ workspaceRecordingUnavailableReason: message })
      .where(eq(agentRuns.id, runId))
      .run()
    repo.database
      .update(workspaceChangeSets)
      .set({ projectionPending: false })
      .where(eq(workspaceChangeSets.id, runId))
      .run()
    if (run.workspaceRecordingUnavailableReason !== message) {
      repo.nativeFact(runId, 'workspace.recording_unavailable', { reason: message })
    }
  })
  return repo.runPatch(runId)
}

export function updateAttempt(
  repo: ConversationRepositoryHost,
  runId: string,
  attemptCount: number,
  recovering: boolean,
): ConversationPatch {
  const updatedAt = new Date().toISOString()
  const run = findRun(repo, runId)
  if (!run) throw new Error('Agent Run does not exist.')
  repo.nativeMetadataTransaction(run.sessionId, (transaction) => {
    appendAgentEvent(transaction, {
      sessionId: run.sessionId,
      runId,
      eventType: 'run.attempt_started',
      payload: JSON.stringify({ attemptCount, recovering }),
      createdAt: updatedAt,
    })
    transaction
      .update(agentRuns)
      .set({
        attemptCount,
        status: recovering ? 'recovering' : 'running',
        ...(recovering ? { nativeTurnId: null } : {}),
        failureKind: null,
        failureMessage: null,
        updatedAt,
      })
      .where(eq(agentRuns.id, runId))
      .run()
    transaction.update(sessions).set({ updatedAt }).where(eq(sessions.id, run.sessionId)).run()
  })
  const updated = findRun(repo, runId)
  if (!updated) throw new Error('Agent Run does not exist.')
  return repo.createPatch(run.sessionId, { runs: [updated] })
}
